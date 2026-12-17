"""Write a totals-only copy of a Copilot OpenTelemetry JSONL export."""

import argparse
from dataclasses import dataclass
import hashlib
import json
import math
import os
from pathlib import Path
import sys
import tempfile


class CompactionError(Exception):
    pass


@dataclass(frozen=True)
class Summary:
    input_bytes: int
    output_bytes: int
    removed_points: int
    fragment_bytes: int


FRAGMENT = object()
POINT_TYPES = {0: "histogram", 1: "exponentialhistogram", 3: "sum"}


def canonical(value):
    return json.dumps(value, sort_keys=True, separators=(",", ":"))


def simple_attributes(attributes):
    # The dashboard preserves property order inside arrays. Only key flat attributes
    # and arrays of scalars, where sorting keys cannot merge distinct series.
    return isinstance(attributes, dict) and all(
        not isinstance(value, dict)
        and (not isinstance(value, list) or all(not isinstance(item, (dict, list)) for item in value))
        for value in attributes.values()
    )


def timestamp(value):
    if (isinstance(value, list) and len(value) == 2
            and all(type(part) is int for part in value)
            and value[0] >= 0 and 0 <= value[1] < 1_000_000_000):
        return value[0] * 1_000_000_000 + value[1]
    return None


def dashboard_ms(nanoseconds):
    # Same double-precision milliseconds as the dashboard's toMs, so the same point wins in both.
    seconds, fraction = divmod(nanoseconds, 1_000_000_000)
    return seconds * 1000 + fraction / 1e6


def resource_key(resource):
    if not isinstance(resource, dict) or resource.get("_asyncAttributesPending"):
        return None
    attributes = resource.get("attributes")
    if isinstance(attributes, list):
        return None
    if not isinstance(attributes, dict):
        attributes = resource.get("_memoizedAttributes")
    raw = not isinstance(attributes, dict) and isinstance(resource.get("_rawAttributes"), list)
    if raw:
        attributes = {}
        for pair in resource["_rawAttributes"]:
            if (not isinstance(pair, list) or len(pair) != 2 or not isinstance(pair[0], str)
                    or pair[0] in attributes or pair[1] is None or isinstance(pair[1], dict)):
                return None
            attributes[pair[0]] = pair[1]
    if not attributes or not simple_attributes(attributes):
        return None
    # Raw SDK attributes are filtered differently by the dashboard than resolved ones.
    return canonical([raw, attributes, resource.get("schemaUrl")])


def point_kind(point_type, value):
    if type(value) is int or (type(value) is float and math.isfinite(value)):
        return "sum" if point_type in (None, "sum") else None
    if isinstance(value, dict) and type(value.get("count")) is int and value["count"] >= 0:
        if point_type in ("histogram", "exponentialhistogram"):
            return point_type
        if point_type is None:
            return "exponentialhistogram" if "scale" in value else "histogram"
    return None


def cumulative_points(metric, flat, implicit_cumulative):
    points = metric.get("dataPoints")
    if not isinstance(points, list) or not points:
        return
    temporality = metric.get("aggregationTemporality")
    if not (type(temporality) is int and temporality == 1
            or flat and (temporality == "cumulative"
                         or "aggregationTemporality" not in metric and implicit_cumulative)):
        return
    descriptor = metric if flat else metric.get("descriptor")
    if not isinstance(descriptor, dict) or not isinstance(descriptor.get("name"), str) or not descriptor["name"]:
        return
    raw_type = metric.get("dataPointType")
    if type(raw_type) is int:
        point_type = POINT_TYPES.get(raw_type)
    elif flat and isinstance(raw_type, str):
        point_type = raw_type.lower()
    else:
        point_type = None
    if (point_type not in POINT_TYPES.values()
            and not (flat and "dataPointType" not in metric)):
        return
    metadata = canonical({
        key: value for key, value in metric.items()
        if key != "dataPoints" and (not flat or key not in ("resource", "instrumentationScope"))
    })
    for index, point in enumerate(points):
        if not isinstance(point, dict) or not simple_attributes(point.get("attributes")):
            continue
        start, end = timestamp(point.get("startTime")), timestamp(point.get("endTime"))
        kind = point_kind(point_type, point.get("value"))
        if start is not None and end is not None and end >= start and kind is not None:
            yield index, (metadata, kind, dashboard_ms(start), canonical(point["attributes"])), dashboard_ms(end)


def process_record(record, visit, rewrite):
    """Visit eligible points and, when rewriting, return (changed, retained record)."""
    if not isinstance(record, dict) or any(
        key in record for key in ("resourceMetrics", "resourceSpans", "resourceLogs")
    ):
        return False, record
    flat = record.get("type") == "metric" and "scopeMetrics" not in record
    if not flat and not isinstance(record.get("scopeMetrics"), list):
        return False, record
    resource = record.get("resource")
    identity = resource_key(resource)
    if identity is None:
        return False, record
    attributes = resource.get("attributes")
    implicit_cumulative = flat and isinstance(attributes, dict) and attributes.get("service.name") == "github-copilot"
    ordinal = 0

    def filter_metric(metric, scope):
        nonlocal ordinal
        if not isinstance(metric, dict):
            return False, metric
        removed = set()
        for index, point_key, end in cumulative_points(metric, flat, implicit_cumulative):
            keep = visit((flat, identity, scope, point_key), end, ordinal)
            ordinal += 1
            if rewrite and not keep:
                removed.add(index)
        if not removed:
            return False, metric
        kept = [point for index, point in enumerate(metric["dataPoints"]) if index not in removed]
        if not kept:
            return True, None
        metric["dataPoints"] = kept
        return True, metric

    if flat:
        scope = record.get("instrumentationScope")
        if scope is not None and not isinstance(scope, dict):
            return False, record
        return filter_metric(record, canonical(scope))

    changed = False
    scopes = []
    for scope in record["scopeMetrics"]:
        if (not isinstance(scope, dict) or not isinstance(scope.get("metrics"), list)
                or not isinstance(scope.get("scope"), dict)):
            scopes.append(scope)
            continue
        scope_key = canonical({key: value for key, value in scope.items() if key != "metrics"})
        metrics = []
        scope_changed = False
        for metric in scope["metrics"]:
            metric_changed, kept = filter_metric(metric, scope_key)
            scope_changed |= metric_changed
            if not metric_changed or kept is not None:
                metrics.append(kept)
        changed |= scope_changed
        if scope_changed:
            if not metrics and scope.keys() <= {"scope", "metrics"}:
                continue
            scope["metrics"] = metrics
        scopes.append(scope)
    if changed:
        if not scopes and record.keys() <= {"resource", "scopeMetrics"}:
            return True, None
        record["scopeMetrics"] = scopes
    return changed, record


def reject_non_json(_value):
    raise ValueError("Non-JSON numeric constant")


def read_snapshot(source, size, digest):
    remaining = size
    line = 0
    while remaining:
        raw = source.readline(remaining)
        if not raw:
            raise CompactionError("Input was truncated while reading the snapshot.")
        remaining -= len(raw)
        digest.update(raw)
        line += 1
        record = None
        if raw.strip(b" \t\r\n"):
            try:
                text = raw.decode("utf-8-sig" if line == 1 else "utf-8")
                record = json.loads(text, parse_constant=reject_non_json)
            except (ValueError, RecursionError) as error:
                if remaining or raw.endswith(b"\n"):
                    raise CompactionError(f"Invalid JSON on line {line}.") from error
                record = FRAGMENT
        yield line, raw, record


def compact(input_path, output_path):
    if os.path.lexists(output_path):
        raise CompactionError("Output already exists; choose a new path.")
    if not input_path.is_file():
        raise CompactionError("Input must be an existing regular file.")

    # Each series keeps its first point as well as its latest: the dashboard merges series in first-seen order.
    first = {}
    latest = {}
    eligible = 0
    fragment_bytes = 0
    first_digest = hashlib.sha256()
    second_digest = hashlib.sha256()

    with input_path.open("rb") as source:
        size = os.fstat(source.fileno()).st_size

        def remember(key, end, ordinal):
            nonlocal eligible
            eligible += 1
            first.setdefault(key, (line, ordinal))
            candidate = end, line, ordinal
            previous = latest.get(key)
            if previous is None or candidate > previous:
                latest[key] = candidate
            return True

        for line, raw, record in read_snapshot(source, size, first_digest):
            if record is FRAGMENT:
                fragment_bytes = len(raw)
            else:
                process_record(record, remember, rewrite=False)

        source.seek(0)
        temporary = None
        try:
            with tempfile.NamedTemporaryFile(mode="wb", dir=output_path.parent, delete=False) as target:
                temporary = Path(target.name)

                def is_retained(key, end, ordinal):
                    return latest.get(key) == (end, line, ordinal) or first.get(key) == (line, ordinal)

                for line, raw, record in read_snapshot(source, size, second_digest):
                    if record is FRAGMENT:
                        continue
                    changed, retained = process_record(record, is_retained, rewrite=True)
                    if not changed:
                        target.write(raw)
                    elif retained is not None:
                        newline = b"\r\n" if raw.endswith(b"\r\n") else b"\n" if raw.endswith(b"\n") else b""
                        try:
                            encoded = json.dumps(retained, separators=(",", ":"), allow_nan=False).encode("ascii")
                        except ValueError as error:
                            raise CompactionError(f"Cannot safely rewrite numeric data on line {line}.") from error
                        target.write(encoded + newline)
                output_bytes = target.tell()

            if first_digest.digest() != second_digest.digest():
                raise CompactionError("Input changed within the snapshot; retry with a stable export.")
            # Publishing a hard link is atomic and cannot clobber a destination created during the scan.
            os.link(temporary, output_path)
        finally:
            if temporary is not None:
                temporary.unlink()

    retained = len(latest) + sum(first[key] != latest[key][1:] for key in latest)
    return Summary(size, output_bytes, eligible - retained, fragment_bytes)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("input", type=Path, help="existing Copilot JSONL export")
    parser.add_argument("output", type=Path, help="new JSONL file (must not exist)")
    args = parser.parse_args(argv)
    try:
        summary = compact(args.input, args.output)
    except (OSError, CompactionError) as error:
        parser.exit(1, f"Compaction failed: {error}\n")
    if summary.fragment_bytes:
        print(f"Warning: skipped {summary.fragment_bytes:,} bytes at an incomplete final JSON line.",
              file=sys.stderr)
    print(f"Removed {summary.removed_points:,} cumulative points; "
          f"{summary.input_bytes:,} input bytes -> {summary.output_bytes:,} output bytes.")
    return 0


if __name__ == "__main__":
    sys.exit(main())

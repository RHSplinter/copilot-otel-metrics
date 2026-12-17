import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import compact_otel_metrics as compactor


START = 1_750_000_000
CLI_RESOURCE = {"attributes": {"service.name": "github-copilot"}}
SDK_RESOURCE = {"_rawAttributes": [["service.name", "copilot-chat"], ["session.id", "win-1"]]}
SDK_SCOPE = {"name": "copilot-chat", "version": "1"}


def point(value, end_ms=0, start=START, attributes=None):
    return {
        "attributes": {} if attributes is None else attributes,
        "startTime": [start, 0],
        "endTime": [START + 3, end_ms * 1_000_000],
        "value": value,
    }


def flat(*points, **fields):
    return {"type": "metric", "name": "count", "resource": CLI_RESOURCE, "dataPoints": points, **fields}


def sdk_metric(name, *points, **fields):
    return {
        "descriptor": {"name": name, "unit": "1"},
        "aggregationTemporality": 1,
        "dataPointType": 3,
        "dataPoints": points,
        **fields,
    }


def scope(*metrics, metadata=SDK_SCOPE):
    return {"scope": metadata, "metrics": metrics}


def batch(*scopes, resource=SDK_RESOURCE):
    return {"resource": resource, "scopeMetrics": scopes}


def line(record):
    return (json.dumps(record) + "\n").encode("utf-8")


class CompactionTest(unittest.TestCase):
    def setUp(self):
        work = tempfile.TemporaryDirectory()
        self.addCleanup(work.cleanup)
        self.source = Path(work.name, "raw.jsonl")
        self.target = Path(work.name, "compacted.jsonl")

    def run_compaction(self, *records):
        raw = b"".join(record if isinstance(record, bytes) else line(record) for record in records)
        self.source.write_bytes(raw)
        summary = compactor.compact(self.source, self.target)
        output = self.target.read_bytes()
        self.assertEqual(self.source.read_bytes(), raw)
        self.assertEqual((summary.input_bytes, summary.output_bytes), (len(raw), len(output)))
        return summary, output

    def test_latest_by_end_time_with_ties_resets_and_dimensions(self):
        keyed = {"region": "local", "worker": 1}
        other_epoch = point(7, start=START + 1, attributes=keyed)
        other_dimensions = point(0, attributes={"region": "local", "worker": 2})
        winning_point = point(12, 2, attributes=keyed)
        summary, output = self.run_compaction(
            flat(point(10, 2, attributes=keyed), other_epoch, other_dimensions),
            flat(winning_point),
            flat(point(99, 1, attributes={"worker": 1, "region": "local"})),
        )
        self.assertEqual(summary.removed_points, 1)
        first, winner = map(json.loads, output.splitlines())
        self.assertEqual(first["dataPoints"], [point(10, 2, attributes=keyed), other_epoch, other_dimensions])
        self.assertEqual(winner["dataPoints"], [winning_point])

    def test_first_point_is_kept_so_series_keep_their_first_seen_order(self):
        first, gauge, latest = flat(point(1)), flat(point(2, start=START + 1), dataPointType=2), flat(point(3, 2))
        summary, output = self.run_compaction(first, gauge, flat(point(2, 1)), latest)
        self.assertEqual(summary.removed_points, 1)
        self.assertEqual(output, line(first) + line(gauge) + line(latest))

    def test_sub_millisecond_end_times_tie_like_the_dashboard(self):
        first = flat(point(1))
        earlier = flat(point(12))
        earlier["dataPoints"][0]["endTime"][1] = 2
        later = flat(point(99))
        later["dataPoints"][0]["endTime"][1] = 1
        summary, output = self.run_compaction(first, earlier, later)
        self.assertEqual(summary.removed_points, 1)
        self.assertEqual(output, line(first) + line(later))

    def test_sdk_batches_drop_only_emptied_wrappers_and_keep_other_metadata(self):
        histogram = {"count": 3, "sum": 7, "min": 1, "max": 4, "buckets": {"counts": [2, 1]}}
        hist = sdk_metric("duration", point(histogram), dataPointType=0)
        delta = sdk_metric("delta", point(4), aggregationTemporality=0)
        first = batch(scope(sdk_metric("count", point(0))))
        old = scope(sdk_metric("count", point(1), point(2, 1)), hist, delta)
        duplicate = scope(sdk_metric("count", point(3, 2)), metadata={"name": "other"})
        preserved_scope = {"scope": {"name": "empty"}, "metrics": []}
        newest = batch(
            scope(sdk_metric("count", point(8, 3))),
            resource={"_rawAttributes": list(reversed(SDK_RESOURCE["_rawAttributes"]))},
        )
        summary, output = self.run_compaction(
            first, batch(old, duplicate, preserved_scope), batch(scope(sdk_metric("count", point(7, 2)))), newest
        )
        self.assertEqual(summary.removed_points, 3)
        kept, modified, final = output.splitlines(keepends=True)
        self.assertEqual(kept, line(first))
        self.assertEqual(json.loads(modified), json.loads(line(batch(scope(hist, delta), duplicate, preserved_scope))))
        self.assertEqual(final, line(newest))

    def test_series_do_not_merge_across_resources_scopes_or_instrument_identity(self):
        samples = (
            flat(point(1), unit="tokens", instrumentationScope={"name": "runtime"}),
            flat(point(2, 1), unit="lines", instrumentationScope={"name": "runtime"}),
            flat(point(3, 2), unit="tokens", instrumentationScope={"name": "other"}),
            flat(point(4, 3), unit="tokens", instrumentationScope={"name": "runtime"},
                 resource={"attributes": {"service.name": "github-copilot", "service.namespace": "host"}}),
        )
        summary, output = self.run_compaction(*samples)
        self.assertEqual(summary.removed_points, 0)
        self.assertEqual(output, b"".join(map(line, samples)))

    def test_structured_point_and_resource_attributes_are_not_compacted(self):
        a = [{"a": 1, "b": 2}]
        b = [{"b": 2, "a": 1}]
        samples = []
        for value, order in ((1, a), (10, b), (3, a)):
            samples.append(flat(point(value, attributes={"nested": order})))
            samples.append(flat(point(value), resource={
                "attributes": {"service.name": "github-copilot", "nested": order},
            }))
        summary, output = self.run_compaction(*samples)
        self.assertEqual(summary.removed_points, 0)
        self.assertEqual(output, b"".join(map(line, samples)))

    def test_raw_and_resolved_resource_attributes_are_not_combined(self):
        attributes = {"service.name": "copilot-chat", "labels": ["a", "b"]}
        raw = {"_rawAttributes": list(attributes.items())}
        resolved = {"attributes": attributes}
        first = batch(scope(sdk_metric("count", point(1))), resource=raw)
        other = batch(scope(sdk_metric("count", point(10))), resource=resolved)
        middle = batch(scope(sdk_metric("count", point(2, 1))), resource=raw)
        latest = batch(scope(sdk_metric("count", point(3, 2))), resource=raw)
        summary, output = self.run_compaction(first, other, middle, latest)
        self.assertEqual(summary.removed_points, 1)
        self.assertEqual(output, b"".join(map(line, (first, other, latest))))

    def test_non_cumulative_and_unknown_inputs_are_preserved_verbatim(self):
        unknown_point = {**point(1), "endTime": "unknown"}
        records = (
            b'{"type": "span", "attributes": {"content": "keep"}} \r\n',
            b' {"hrTime":[1,2],"body":"test"}\n',
            b"\r\n{}\n",
            flat(point(0), aggregationTemporality="delta"),
            flat(point(1), dataPointType=2),
            flat(unknown_point),
            flat(point(1), resource={"attributes": {"service.name": "unknown"}}),
            batch(scope(sdk_metric("unspecified", point(5), aggregationTemporality=None))),
            {"resourceMetrics": [{"scopeMetrics": []}], "resourceLogs": []},
            b'{"unknown": true}',
        )
        summary, output = self.run_compaction(*records)
        self.assertEqual(summary.removed_points, 0)
        self.assertEqual(output, b"".join(r if isinstance(r, bytes) else line(r) for r in records))

    def test_appends_after_cutoff_are_excluded_and_incomplete_tail_is_reported(self):
        tail = b'{"partial":'
        original_read = compactor.read_snapshot

        def append_after_pass(source, size, digest):
            yield from original_read(source, size, digest)
            if self.source.stat().st_size == size:
                with self.source.open("ab") as writer:
                    writer.write(b" true}\n" + line(flat(point(99, 4))))

        original = line(flat(point(0))) + line(flat(point(1))) + line(flat(point(5, 1))) + tail
        self.source.write_bytes(original)
        with patch.object(compactor, "read_snapshot", side_effect=append_after_pass):
            summary = compactor.compact(self.source, self.target)
        self.assertEqual(summary.input_bytes, len(original))
        self.assertEqual(summary.fragment_bytes, len(tail))
        self.assertEqual(summary.removed_points, 1)
        self.assertEqual(self.target.read_bytes(), line(flat(point(0))) + line(flat(point(5, 1))))
        self.assertGreater(self.source.stat().st_size, len(original))

    def test_malformed_line_and_existing_output_fail_without_writes(self):
        raw = line(flat(point(1))) + b'{"bad":}\n'
        self.source.write_bytes(raw)
        with self.assertRaisesRegex(compactor.CompactionError, "Invalid JSON on line 2"):
            compactor.compact(self.source, self.target)
        self.assertEqual(list(self.source.parent.iterdir()), [self.source])
        self.target.write_bytes(b"existing")
        for destination in (self.source, self.target):
            with self.assertRaisesRegex(compactor.CompactionError, "Output already exists"):
                compactor.compact(self.source, destination)
        self.assertEqual(self.source.read_bytes(), raw)
        self.assertEqual(self.target.read_bytes(), b"existing")

    def test_snapshot_mutation_is_detected_before_publication(self):
        self.source.write_bytes(line(flat(point(1))))
        original_read = compactor.read_snapshot
        changed = False

        def mutate_after_first_pass(source, size, digest):
            nonlocal changed
            yield from original_read(source, size, digest)
            if not changed:
                changed = True
                self.source.write_bytes(line(flat(point(3))))

        with patch.object(compactor, "read_snapshot", side_effect=mutate_after_first_pass):
            with self.assertRaisesRegex(compactor.CompactionError, "Input changed"):
                compactor.compact(self.source, self.target)
        self.assertEqual(list(self.source.parent.iterdir()), [self.source])

    def test_destination_created_during_scan_is_not_replaced(self):
        self.source.write_bytes(line(flat(point(1))))
        original_read = compactor.read_snapshot

        def create_after_first_pass(source, size, digest):
            yield from original_read(source, size, digest)
            if not self.target.exists():
                self.target.write_bytes(b"other writer")

        with patch.object(compactor, "read_snapshot", side_effect=create_after_first_pass):
            with self.assertRaises(FileExistsError):
                compactor.compact(self.source, self.target)
        self.assertEqual(self.target.read_bytes(), b"other writer")
        self.assertEqual(set(self.source.parent.iterdir()), {self.source, self.target})


if __name__ == "__main__":
    unittest.main()

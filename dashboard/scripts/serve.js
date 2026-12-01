#!/usr/bin/env node
/*
 * Minimal zero-dependency local server for the Copilot OTel dashboard.
 * Usage: node scripts/serve.js [path/to/copilot-otel.jsonl] [--port 4747]
 */
'use strict';

const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { pipeline } = require('node:stream/promises');
const { resolveDataFile } = require('./dataFile');
const { readMcpServerNames } = require('./mcpNames');
const { readCliSessions } = require('./cliSessions');

const args = process.argv.slice(2);
const portIdx = args.indexOf('--port');
const PORT = Number(portIdx >= 0 ? args[portIdx + 1] : process.env.PORT || 4747);
const fileArg = args.find((a, i) => !a.startsWith('--') && args[i - 1] !== '--port');
const DATA_FILE = resolveDataFile(fileArg);

const ROOT = path.join(__dirname, '..');
const ROUTES = {
  '/': path.join(ROOT, 'public', 'index.html'),
  '/styles.css': path.join(ROOT, 'public', 'styles.css'),
  '/charts.js': path.join(ROOT, 'public', 'charts.js'),
  '/app.js': path.join(ROOT, 'public', 'app.js'),
  '/otelParser.js': path.join(ROOT, 'src', 'parser', 'otelParser.js'),
};
const TYPES = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8' };

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname === '/api/source' || url.pathname === '/api/data') {
    try {
      if (url.pathname === '/api/source') {
        const stat = await fs.promises.stat(DATA_FILE);
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        return res.end(JSON.stringify({ path: DATA_FILE, name: path.basename(DATA_FILE), size: stat.size, modified: stat.mtimeMs }));
      }
      // Open before sending headers so missing files still produce a useful HTTP error.
      const file = await fs.promises.open(DATA_FILE, 'r');
      const stream = file.createReadStream();
      if (res.destroyed) {
        stream.destroy();
        return;
      }
      res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
      res.setHeader('Cache-Control', 'no-store');
      await pipeline(stream, res);
      return;
    } catch (error) {
      if (error.code === 'ERR_STREAM_PREMATURE_CLOSE' && res.destroyed) return;
      console.error(`Unable to read ${DATA_FILE}: ${error.message}`);
      if (res.destroyed) return;
      if (res.headersSent) return res.destroy(error);
      res.writeHead(error.code === 'ENOENT' ? 404 : 500, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end(`Unable to read the loaded data file: ${error.message}`);
    }
  }
  if (url.pathname === '/api/names') {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    return res.end(JSON.stringify({ mcpServers: readMcpServerNames() }));
  }
  if (url.pathname === '/api/sessions') {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    return res.end(JSON.stringify({ sessions: readCliSessions() }));
  }
  const file = ROUTES[url.pathname];
  if (!file) {
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    return res.end('Not found');
  }
  res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)], 'Cache-Control': 'no-store' });
  fs.createReadStream(file).pipe(res);
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`Copilot OTel dashboard: http://localhost:${server.address().port}`);
  console.log(`Serving data from: ${path.relative(process.cwd(), DATA_FILE) || DATA_FILE}`);
});

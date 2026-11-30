// Immaculate SDK agent builder — standalone host for the HTTP transport.
//
// NEW file (Lane B). Destination in repo: server/standalone.mjs
// Run:  node server/standalone.mjs            (PORT env, default 8788)
//       PORT=8080 HOST=0.0.0.0 node server/standalone.mjs
//
// Serves, from one zero-dependency Node 22 process:
//   /api/v1/sdk-mcp (canonical MCP; /mcp is an alias), /api/*, /health -> server/mcp-http-core.mjs
//   /        -> web/index.html (playground)
//   /try     -> web/try-it.html (10-second try-it)
//   /api     -> web/api.html (free public /api page)
//   /web/*   -> static files under web/
// Put it behind any reverse proxy / systemd unit / container; no build step.

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { handleRequest, MAX_BODY_BYTES } from './mcp-http-core.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_DIR = path.resolve(__dirname, '..', 'web');
const PORT = Number(process.env.PORT || process.env.IMMACULATE_API_PORT || 8788);
const HOST = process.env.HOST || '127.0.0.1';

const CONTENT_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.txt': 'text/plain; charset=utf-8',
};

function serveStatic(pathname) {
  let rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  if (rel === 'try') rel = 'try-it.html';
  if (rel === 'api') rel = 'api.html';
  if (rel.startsWith('web/')) rel = rel.slice(4);
  const resolved = path.resolve(WEB_DIR, rel);
  if (!resolved.startsWith(WEB_DIR + path.sep) && resolved !== WEB_DIR) return null;
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) return null;
  const ext = path.extname(resolved).toLowerCase();
  return {
    status: 200,
    headers: {
      'content-type': CONTENT_TYPES[ext] || 'application/octet-stream',
      'cache-control': ext === '.html' ? 'public, max-age=60' : 'public, max-age=3600',
    },
    body: fs.readFileSync(resolved),
  };
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  const pathname = url.pathname;
  const chunks = [];
  let size = 0;
  let tooLarge = false;
  req.on('data', (chunk) => {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) {
      tooLarge = true;
      return;
    }
    chunks.push(chunk);
  });
  req.on('end', async () => {
    try {
      if (tooLarge) {
        res.writeHead(413, { 'content-type': 'application/json', 'access-control-allow-origin': '*' });
        res.end(JSON.stringify({ ok: false, error: `Request body over ${MAX_BODY_BYTES} bytes` }));
        return;
      }
      const headers = {};
      for (const [k, v] of Object.entries(req.headers)) headers[k.toLowerCase()] = Array.isArray(v) ? v.join(', ') : v;
      const ip = (req.socket.remoteAddress || 'unknown').replace(/^::ffff:/, '');
      const isApiRoute =
        pathname === '/api/v1/sdk-mcp' ||
        pathname === '/mcp' ||
        pathname === '/health' ||
        pathname.startsWith('/api/') ||
        (pathname === '/api/status' || pathname === '/api/verify' || pathname === '/api/search' || pathname === '/api/passport' || pathname === '/api/checkpoint' || pathname === '/api/effect');
      if (isApiRoute) {
        const out = await handleRequest({
          method: req.method,
          path: pathname,
          query: url.searchParams,
          headers,
          bodyText: Buffer.concat(chunks).toString('utf8'),
          ip,
        });
        res.writeHead(out.status, out.headers);
        res.end(out.body);
        return;
      }
      const file = serveStatic(pathname);
      if (file) {
        res.writeHead(file.status, file.headers);
        res.end(file.body);
        return;
      }
      res.writeHead(404, { 'content-type': 'application/json', 'access-control-allow-origin': '*' });
      res.end(JSON.stringify({ ok: false, error: `No such route: ${req.method} ${pathname}` }));
    } catch (err) {
      res.writeHead(500, { 'content-type': 'application/json', 'access-control-allow-origin': '*' });
      res.end(JSON.stringify({ ok: false, error: String(err.message || err) }));
    }
  });
});

server.listen(PORT, HOST, () => {
  console.log(`immaculate-sdk-agent-mcp http listening on http://${HOST}:${PORT} (try /try, /api, /api/v1/sdk-mcp, /health)`);
});

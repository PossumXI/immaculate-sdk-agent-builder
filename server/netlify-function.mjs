// Immaculate SDK agent builder — Netlify Function adapter.
//
// NEW file (Lane B). Destination in repo: server/netlify-function.mjs
// Deploy with netlify.toml (same directory as this package):
//   [build]
//     functions = "server"
//   [[redirects]]
//     from = "/api/v1/sdk-mcp"
//     to = "/.netlify/functions/netlify-function"
//     status = 200
//   [[redirects]]
//     from = "/api/*"
//     to = "/.netlify/functions/netlify-function"
//     status = 200
// Static web/ ships as the site; the function serves /api/v1/sdk-mcp + /api/*.
// Env vars (same names as the standalone server): IMMACULATE_REALM,
// IMMACULATE_RPC, IMMACULATE_RATE_MCP_PER_MIN, IMMACULATE_RATE_API_PER_MIN,
// IMMACULATE_RATE_SEARCH_PER_MIN.

import { handleRequest, MAX_BODY_BYTES, securityHeaders } from './mcp-http-core.mjs';

export default async (req) => {
  const url = new URL(req.url);
  const headers = {};
  req.headers.forEach((v, k) => {
    headers[k.toLowerCase()] = v;
  });
  let bodyText = '';
  if (req.method !== 'GET' && req.method !== 'HEAD' && req.method !== 'OPTIONS') {
    const text = await req.text();
    if (text.length > MAX_BODY_BYTES) {
      return new Response(JSON.stringify({ ok: false, error: `Request body over ${MAX_BODY_BYTES} bytes` }), {
        status: 413,
        headers: { ...securityHeaders(), 'content-type': 'application/json', 'access-control-allow-origin': '*' },
      });
    }
    bodyText = text;
  }
  const out = await handleRequest({
    method: req.method,
    path: url.pathname,
    query: url.searchParams,
    headers,
    bodyText,
    ip: headers['x-nf-client-connection-ip'] || headers['x-forwarded-for']?.split(',')[0]?.trim() || 'unknown',
  });
  return new Response(out.body, { status: out.status, headers: out.headers });
};

export const config = { path: ['/api/v1/sdk-mcp', '/mcp', '/health', '/api/*'] };

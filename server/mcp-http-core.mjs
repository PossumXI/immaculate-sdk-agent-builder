// Immaculate SDK agent builder — Streamable-HTTP MCP transport + public /api.
//
// NEW file (Lane B, Gnome Tavern hackathon). Destination in repo:
//   server/mcp-http-core.mjs
//
// Host-agnostic core: pure request/response handler, no node:http import, so
// it runs on any host — `node server/standalone.mjs`, a Netlify Function
// (`server/netlify-function.mjs`), or any other adapter that can call
// handleRequest(). Zero dependencies (Node >= 22, global fetch only).
//
// What it serves (paths are host-relative; the host is the owner's choice):
//   POST /api/v1/sdk-mcp Streamable-HTTP MCP: initialize / ping / tools/list
//                        / tools/call (JSON-RPC 2.0, protocol 2024-11-05,
//                        same tools as the stdio server + gatahub_search).
//                        One JSON answer per POST; if the client sends
//                        `Accept: text/event-stream`, the same answer is sent
//                        as one SSE `message` event.
//                        GET /api/v1/sdk-mcp answers the server-contract JSON.
//   POST /mcp            Same MCP endpoint (local alias; GET /mcp answers 405).
//   GET  /health         { ok: true, service, version }
//   GET  /api/status     Live Onyx status + the four v2 paths (ACTIVE? +
//                        rendered title), cached 30 s server-side.
//   POST /api/verify     { bundle } -> verifyEvidenceBundle() verdict.
//   GET  /api/verify?b=  Same, bundle as base64url JSON (shareable link).
//   GET  /api/passport?agent=arobi-demo-agent
//   GET  /api/checkpoint?id=1
//   GET  /api/effect?id=1
//                        Live reads from the Onyx v2 realms (vm/qrender).
//   GET  /api/search?q=&net=test&kind=&n=   Gatahub search proxy.
//
// Safety, all enforced here (not left to the host):
//   - CORS open (Access-Control-Allow-Origin: *), no key, no signup.
//   - Per-IP fixed-window rate limits (defaults below, env-overridable).
//   - Request body cap 256 KiB; JSON-RPC parse errors are -32700.
//   - Writes are fail-closed: governed_execute uses the same allowlist +
//     budget cap as the stdio server; build_anchor_tx only BUILDS a tx, it
//     never submits one; there are no signing keys on the server at all —
//     wallet signing happens client-side (Adena / gnokey).
//   - Stateless per request: every /mcp call gets a FRESH governed state
//     (fresh accumulator, fresh MemoryVault). Evidence bundles are
//     self-verifying, so nothing is lost; nothing leaks across users.
//     Agents needing multi-turn continuity run the stdio server locally.
//
// One namespace (public copy + defaults): everything below points at the
// g1jkstuy... v2 set on Onyx. The short `r/arobi` path is NOT used here:
// its registration is wallet-signed and owner-only (see the record).

import { TOOLS, createGovernedState, handleToolCall } from '../mcp/governed-tools.mjs';
import { verifyEvidenceBundle } from '../verifier/verify-evidence.mjs';
import { decodeAbciResponse, renderQueryData } from '../scripts/check-onyx-status.mjs';
import { searchGatahub } from '../mcp/gatahub-search-tool.mjs';

export const SERVER_INFO = { name: 'immaculate-sdk-agent-mcp', version: '1.1.0' };
export const MCP_PROTOCOL_VERSION = '2024-11-05';

// Canonical public MCP path, hosted at https://sdk.ullumii.tech (its own site; owner 2026-12-01). /mcp is a
// local alias only: on aura-genesis.org and ullumii.tech, /mcp and /api/v1/mcp belong to the keyed Immaculate
// spine, so the hosted endpoint is /api/v1/sdk-mcp.
export const MCP_PATH = '/api/v1/sdk-mcp';
export const MCP_PATHS = ['/api/v1/sdk-mcp', '/mcp'];

// The one-namespace set (Onyx v2, live since 2026-11-27).
export const NAMESPACE = 'g1jkstuy23a8e44jvdjajc5gjjry9vwevmkvmdak';
export const REALM_ASSURANCE = `gno.land/r/${NAMESPACE}/assurance/v2`;
export const REALM_EFFECTS = `gno.land/r/${NAMESPACE}/effects/v2`;
export const PKG_ASSURANCE = `gno.land/p/${NAMESPACE}/assurance/v2`;
export const PKG_SIGNALS = `gno.land/p/${NAMESPACE}/signals/v2`;
export const GNOWEB_BASE = 'https://onyx.testnets.gno.land';
export const ONYX_RPC_DEFAULT = 'https://rpc.onyx.testnets.gno.land';
export const GATAHUB_BASE_DEFAULT = 'https://gnoland.gatahub.zone';

export const MAX_BODY_BYTES = 256 * 1024;
export const STATUS_CACHE_MS = 30 * 1000;

const envInt = (name, fallback) => {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && v > 0 ? v : fallback;
};

export function defaultLimits() {
  return {
    mcpPerMin: envInt('IMMACULATE_RATE_MCP_PER_MIN', 60),
    apiPerMin: envInt('IMMACULATE_RATE_API_PER_MIN', 120),
    searchPerMin: envInt('IMMACULATE_RATE_SEARCH_PER_MIN', 30),
  };
}

// --- CORS (open) & security headers ---------------------------------------
export const HSTS_HEADER = 'max-age=63072000; includeSubDomains; preload';
export const X_FRAME_OPTIONS_HEADER = 'DENY';
export const PERMISSIONS_POLICY_HEADER = 'camera=(), microphone=(), geolocation=(), payment=(), usb=()';
export const COOP_HEADER = 'same-origin';
export const API_CSP_HEADER = "default-src 'none'; frame-ancestors 'none'; base-uri 'none'";

export function securityHeaders() {
  return {
    'strict-transport-security': HSTS_HEADER,
    'x-content-type-options': 'nosniff',
    'x-frame-options': X_FRAME_OPTIONS_HEADER,
    'referrer-policy': 'strict-origin-when-cross-origin',
    'permissions-policy': PERMISSIONS_POLICY_HEADER,
    'cross-origin-opener-policy': COOP_HEADER,
    'content-security-policy': API_CSP_HEADER,
  };
}

export function corsHeaders() {
  return {
    ...securityHeaders(),
    'access-control-allow-origin': '*',
    'access-control-allow-methods': 'GET, POST, OPTIONS',
    'access-control-allow-headers': 'content-type, mcp-session-id, mcp-protocol-version',
    'access-control-max-age': '86400',
  };
}

function jsonResponse(status, obj, extraHeaders = {}) {
  return {
    status,
    headers: { ...corsHeaders(), 'content-type': 'application/json', ...extraHeaders },
    body: JSON.stringify(obj),
  };
}

function errorResponse(status, message, code = undefined) {
  const obj = { ok: false, error: message };
  if (code !== undefined) obj.code = code;
  return jsonResponse(status, obj);
}

// --- Rate limiting (per-IP fixed window, in-memory) -----------------------
const buckets = new Map(); // key -> { count, resetAt }
export function checkRateLimit(key, perMin, now = Date.now()) {
  const bucket = buckets.get(key);
  if (!bucket || now >= bucket.resetAt) {
    buckets.set(key, { count: 1, resetAt: now + 60_000 });
    return { allowed: true, remaining: perMin - 1 };
  }
  if (bucket.count >= perMin) return { allowed: false, remaining: 0, retryAfterSec: Math.ceil((bucket.resetAt - now) / 1000) };
  bucket.count += 1;
  return { allowed: true, remaining: perMin - bucket.count };
}

function rateLimitHeaders(remaining) {
  return { 'x-ratelimit-remaining': String(remaining) };
}

// --- Onyx reads (server-side, via the public RPC) -------------------------
async function abciQuery(rpc, fetchImpl, queryPath, dataStr = '') {
  const res = await fetchImpl(rpc, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'abci_query',
      params: { path: queryPath, data: Buffer.from(dataStr, 'utf8').toString('base64') },
    }),
  });
  if (!res.ok) throw new Error(`Onyx RPC answered HTTP ${res.status}`);
  return decodeAbciResponse(await res.json());
}

async function renderRealmPage(rpc, fetchImpl, realmPath, renderPath = '') {
  const answer = await abciQuery(rpc, fetchImpl, 'vm/qrender', renderQueryData(realmPath, renderPath));
  if (answer.error) throw new Error(`Onyx qrender error: ${JSON.stringify(answer.error).slice(0, 300)}`);
  return answer.data;
}

async function fileList(rpc, fetchImpl, path) {
  const answer = await abciQuery(rpc, fetchImpl, 'vm/qfile', path);
  if (answer.error) return { status: 'NOT_SUBMITTED', files: [] };
  const text = answer.data || '';
  if (text.includes('InvalidPackageError') || text.includes('is not available')) {
    return { status: 'NOT_SUBMITTED', files: [] };
  }
  const files = text.split(/\r?\n/).map((s) => s.trim()).filter((s) => s.endsWith('.gno') || s === 'gnomod.toml');
  return { status: 'ACTIVE', files };
}

function renderTitle(markdown) {
  const lines = String(markdown || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  const heading = lines.find((s) => s.startsWith('#'));
  return (heading || lines[0] || '').replace(/^#+\s*/, '');
}

let statusCache = { at: 0, body: null };
export async function getOnyxStatus({ rpc, fetchImpl, now = Date.now() }) {
  if (statusCache.body && now - statusCache.at < STATUS_CACHE_MS) return statusCache.body;
  const chainRes = await fetchImpl(`${String(rpc).replace(/\/$/, '')}/status`);
  if (!chainRes.ok) throw new Error(`Onyx RPC /status answered HTTP ${chainRes.status}`);
  const chainJson = await chainRes.json();
  const chain = {
    network: chainJson?.result?.node_info?.network || 'unknown',
    latestBlockHeight: Number(chainJson?.result?.sync_info?.latest_block_height || 0),
    latestBlockTime: chainJson?.result?.sync_info?.latest_block_time || null,
  };
  const paths = [PKG_SIGNALS, PKG_ASSURANCE, REALM_ASSURANCE, REALM_EFFECTS];
  const entries = [];
  for (const path of paths) {
    const entry = { path, ...(await fileList(rpc, fetchImpl, path)), gnoweb: `${GNOWEB_BASE}/${path.replace('gno.land/', '')}` };
    if (entry.status === 'ACTIVE' && path.includes('/r/')) {
      try {
        const md = await renderRealmPage(rpc, fetchImpl, path, '');
        entry.render = { ok: true, title: renderTitle(md), bytes: Buffer.byteLength(md, 'utf8') };
      } catch (err) {
        entry.render = { ok: false, error: String(err.message || err).slice(0, 300) };
      }
    }
    entries.push(entry);
  }
  const body = { ok: true, checkedAt: new Date(now).toISOString(), rpc, chain, namespace: NAMESPACE, paths: entries };
  statusCache = { at: now, body };
  return body;
}

// --- MCP over Streamable HTTP ---------------------------------------------
// One POST = one JSON-RPC request = one answer. Notifications (no id) get
// 202 with no body. If the client accepts SSE, the answer is wrapped in a
// single `message` event; otherwise it is plain JSON. This is the
// Streamable-HTTP shape MCP clients (Gnosh, Claude, mcp-remote) expect.

function rpcResult(id, result) {
  return { jsonrpc: '2.0', id, result };
}
function rpcError(id, code, message) {
  return { jsonrpc: '2.0', id: id === undefined ? null : id, error: { code, message } };
}

function wantsSse(headers) {
  return String(headers['accept'] || '').includes('text/event-stream');
}

function sendRpc(resObj, headers) {
  if (wantsSse(headers)) {
    return {
      status: 200,
      headers: { ...corsHeaders(), 'content-type': 'text/event-stream', 'cache-control': 'no-cache' },
      body: `event: message\ndata: ${JSON.stringify(resObj)}\n\n`,
    };
  }
  return jsonResponse(200, resObj);
}

async function handleMcp({ bodyText, headers, fetchImpl, limits, ip, now }) {
  let req;
  try {
    req = JSON.parse(bodyText || '');
  } catch (err) {
    return jsonResponse(200, rpcError(null, -32700, `Parse error: ${err.message}`));
  }
  if (!req || typeof req !== 'object' || typeof req.method !== 'string') {
    return jsonResponse(200, rpcError(req?.id ?? null, -32600, 'Invalid Request: expected a JSON-RPC 2.0 object with a method'));
  }
  const { id, method, params } = req;
  const isNotification = id === undefined || id === null;
  if (method.startsWith('notifications/')) {
    // Notifications are acknowledged with 202 and no body (Streamable HTTP).
    return { status: 202, headers: { ...corsHeaders() }, body: '' };
  }
  try {
    if (method === 'initialize') {
      const asked = params?.protocolVersion;
      return sendRpc(
        rpcResult(id, {
          protocolVersion: typeof asked === 'string' && asked ? asked : MCP_PROTOCOL_VERSION,
          serverInfo: SERVER_INFO,
          capabilities: { tools: {} },
        }),
        headers,
      );
    }
    if (method === 'ping') return sendRpc(rpcResult(id, {}), headers);
    if (method === 'tools/list') return sendRpc(rpcResult(id, { tools: TOOLS }), headers);
    if (method === 'tools/call') {
      const name = params?.name;
      const args = params?.arguments || {};
      if (typeof name !== 'string' || !name) {
        return sendRpc(rpcError(id, -32602, 'Invalid params: tools/call needs a tool name'), headers);
      }
      if (!TOOLS.some((t) => t.name === name)) {
        return sendRpc(rpcError(id, -32602, `Unknown tool: ${name}`), headers);
      }
      // Fresh governed state per request: no cross-user accumulator, vault,
      // or session state. Bundles are self-verifying, so nothing is lost.
      const state = createGovernedState({
        realm: process.env.IMMACULATE_REALM || REALM_ASSURANCE,
        agentId: process.env.IMMACULATE_AGENT_ID || 'immaculate-http',
        sessionId: `http-${now}-${Math.random().toString(36).slice(2, 8)}`,
        fetchImpl,
      });
      const data = await handleToolCall(state, name, args);
      return sendRpc(
        rpcResult(id, {
          content: [{ type: 'text', text: JSON.stringify(data) }],
          structuredContent: data,
        }),
        headers,
      );
    }
    return sendRpc(rpcError(id, -32601, `Method not found: ${method}`), headers);
  } catch (err) {
    return sendRpc(rpcError(id, -32000, String(err.message || err)), headers);
  }
}

// --- Public /api handlers --------------------------------------------------
async function handleVerify({ bodyText, query, method }) {
  let bundle;
  if (method === 'GET') {
    const b = query.get('b');
    if (!b) return errorResponse(400, 'GET /api/verify needs ?b=<base64url JSON bundle>');
    try {
      const raw = Buffer.from(b.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
      bundle = JSON.parse(raw);
    } catch {
      return errorResponse(400, 'Could not decode ?b= as base64url JSON');
    }
  } else {
    try {
      bundle = JSON.parse(bodyText || '').bundle;
    } catch {
      return errorResponse(400, 'POST /api/verify needs JSON { bundle }');
    }
    if (!bundle || typeof bundle !== 'object') {
      return errorResponse(400, 'POST /api/verify needs JSON { bundle } with an EvidenceBundle object');
    }
  }
  try {
    const result = verifyEvidenceBundle(bundle);
    return jsonResponse(200, { ok: true, verified: Boolean(result?.verified), result });
  } catch (err) {
    return jsonResponse(200, { ok: true, verified: false, error: String(err.message || err) });
  }
}

async function handleRealmRead({ query, rpc, fetchImpl, realm, param, renderPath, label }) {
  const value = (query.get(param) || '').trim();
  if (!value) return errorResponse(400, `Needs ?${param}=<id>`);
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value)) {
    return errorResponse(400, `Invalid ${param}: letters, digits, . _ - only`);
  }
  const path = `${realm}:${renderPath}/${value}`;
  try {
    const markdown = await renderRealmPage(rpc, fetchImpl, realm, `${renderPath}/${value}`);
    return jsonResponse(200, {
      ok: true,
      [label]: value,
      realm,
      gnoweb: `${GNOWEB_BASE}/${realm.replace('gno.land/', '')}:${renderPath}/${value}`,
      markdown,
    });
  } catch (err) {
    return errorResponse(502, `Onyx read failed for ${path}: ${String(err.message || err).slice(0, 300)}`);
  }
}

async function handleSearch({ query, fetchImpl }) {
  const q = (query.get('q') || '').trim();
  if (!q) return errorResponse(400, 'GET /api/search needs ?q=<words>');
  try {
    const data = await searchGatahub({
      q,
      kind: query.get('kind') || undefined,
      net: query.get('net') || 'test',
      n: Number(query.get('n') || 10),
      fetchImpl,
    });
    return jsonResponse(200, { ok: true, ...data });
  } catch (err) {
    return errorResponse(502, String(err.message || err));
  }
}

// Server-contract JSON for GET /api/v1/sdk-mcp (the hosted endpoint): the
// no-key, no-signup shape MCP clients show before connecting. Same pattern
// as the live mcp.aura-genesis.org GET.
function mcpServerContract() {
  return {
    ok: true,
    server: SERVER_INFO.name,
    version: SERVER_INFO.version,
    transport: 'streamable-http',
    endpoint: 'https://sdk.ullumii.tech/api/v1/sdk-mcp',
    docs: 'https://sdk.ullumii.tech/api',
    protocolVersions: [MCP_PROTOCOL_VERSION],
    authentication: { required: false, note: 'Free, open, no key, no signup. Writes are fail-closed; wallet signing happens client-side, never on the server.' },
    tools: TOOLS.map((t) => t.name),
  };
}

// --- Router ----------------------------------------------------------------
/**
 * Host-agnostic entry point.
 * req: { method, path, query (URLSearchParams), headers (lower-cased keys),
 *        bodyText (string, '' if none), ip, fetchImpl (default global fetch),
 *        now (default Date.now()) }
 * Returns { status, headers, body }.
 */
export async function handleRequest(req) {
  const method = String(req.method || 'GET').toUpperCase();
  const path = String(req.path || '/').replace(/\/+$/, '') || '/';
  const headers = req.headers || {};
  const fetchImpl = req.fetchImpl || globalThis.fetch;
  const now = req.now || Date.now();
  const ip = String(req.ip || 'unknown');
  const limits = defaultLimits();
  const rpc = process.env.IMMACULATE_RPC || process.env.GNO_REMOTE || ONYX_RPC_DEFAULT;

  if (method === 'OPTIONS') {
    return { status: 204, headers: { ...corsHeaders() }, body: '' };
  }

  if (path === '/health' && method === 'GET') {
    return jsonResponse(200, { ok: true, service: SERVER_INFO.name, version: SERVER_INFO.version, time: new Date(now).toISOString() });
  }

  if (MCP_PATHS.includes(path)) {
    if (method === 'GET') {
      if (path === MCP_PATH) return jsonResponse(200, mcpServerContract());
      return errorResponse(405, 'This endpoint speaks MCP over Streamable HTTP: POST a JSON-RPC 2.0 request. GET is not a session stream here.');
    }
    if (method !== 'POST') return errorResponse(405, `Only POST (and OPTIONS) is allowed on ${path}`);
    const rl = checkRateLimit(`mcp:${ip}`, limits.mcpPerMin, now);
    if (!rl.allowed) {
      return { ...errorResponse(429, `Rate limited: ${limits.mcpPerMin} MCP requests per minute per IP`), headers: { ...corsHeaders(), 'content-type': 'application/json', 'retry-after': String(rl.retryAfterSec || 60) } };
    }
    const res = await handleMcp({ bodyText: req.bodyText || '', headers, fetchImpl, limits, ip, now });
    if (res.status === 200 && !res.headers['x-ratelimit-remaining']) {
      res.headers = { ...res.headers, ...rateLimitHeaders(rl.remaining) };
    }
    return res;
  }

  if (path === '/api/status' && method === 'GET') {
    const rl = checkRateLimit(`api:${ip}`, limits.apiPerMin, now);
    if (!rl.allowed) return errorResponse(429, 'Rate limited: try again in a minute');
    try {
      const body = await getOnyxStatus({ rpc, fetchImpl, now });
      return jsonResponse(200, body, rateLimitHeaders(rl.remaining));
    } catch (err) {
      return errorResponse(502, `Onyx read failed: ${String(err.message || err).slice(0, 300)}`);
    }
  }

  if (path === '/api/verify' && (method === 'POST' || method === 'GET')) {
    const rl = checkRateLimit(`api:${ip}`, limits.apiPerMin, now);
    if (!rl.allowed) return errorResponse(429, 'Rate limited: try again in a minute');
    const res = await handleVerify({ bodyText: req.bodyText || '', query: req.query, method });
    if (res.status === 200) res.headers = { ...res.headers, ...rateLimitHeaders(rl.remaining) };
    return res;
  }

  if (path === '/api/passport' && method === 'GET') {
    return handleRealmRead({ query: req.query, rpc, fetchImpl, realm: REALM_ASSURANCE, param: 'agent', renderPath: 'agent', label: 'agent' });
  }
  if (path === '/api/checkpoint' && method === 'GET') {
    return handleRealmRead({ query: req.query, rpc, fetchImpl, realm: REALM_ASSURANCE, param: 'id', renderPath: 'checkpoint', label: 'checkpoint' });
  }
  if (path === '/api/effect' && method === 'GET') {
    return handleRealmRead({ query: req.query, rpc, fetchImpl, realm: REALM_EFFECTS, param: 'id', renderPath: 'effect', label: 'effect' });
  }

  if (path === '/api/search' && method === 'GET') {
    const rl = checkRateLimit(`search:${ip}`, limits.searchPerMin, now);
    if (!rl.allowed) return errorResponse(429, 'Rate limited: Gatahub search is 30/min per IP here');
    const res = await handleSearch({ query: req.query, fetchImpl });
    if (res.status === 200) res.headers = { ...res.headers, ...rateLimitHeaders(rl.remaining) };
    return res;
  }

  return errorResponse(404, `No such route: ${method} ${path}`);
}

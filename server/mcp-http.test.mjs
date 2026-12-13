// Tests for the Streamable-HTTP MCP transport + public /api (Lane B).
// NEW file (Lane B). Destination in repo: server/mcp-http.test.mjs
// Run: node --test server/mcp-http.test.mjs
// Offline by design: every test passes a stub fetchImpl; no live Onyx or
// Gatahub call is made. Live smoke coverage is scripts/smoke-http-live.mjs
// (NOT part of CI — run it once after deploy, see the record).

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { handleRequest, REALM_ASSURANCE } from './mcp-http-core.mjs';

const b64 = (s) => Buffer.from(s, 'utf8').toString('base64');

function req({ method = 'GET', path = '/', query = new URLSearchParams(), headers = {}, bodyText = '', ip = '10.0.0.1', fetchImpl } = {}) {
  return handleRequest({ method, path, query, headers, bodyText, ip, fetchImpl });
}

function mcpBody(method, params = {}, id = 1) {
  return JSON.stringify({ jsonrpc: '2.0', id, method, params });
}

async function mcp(method, params, ip = '10.0.0.1', headers = {}, path = '/mcp') {
  const res = await req({
    method: 'POST',
    path,
    headers: { 'content-type': 'application/json', accept: 'application/json', ...headers },
    bodyText: mcpBody(method, params),
    ip,
  });
  assert.equal(res.status, 200);
  assert.equal(res.headers['access-control-allow-origin'], '*');
  return JSON.parse(res.body);
}

let savedBundle = null;

test('GET /health reports the service and version', async () => {
  const res = await req({ path: '/health' });
  assert.equal(res.status, 200);
  const j = JSON.parse(res.body);
  assert.equal(j.ok, true);
  assert.equal(j.service, 'immaculate-sdk-agent-mcp');
  assert.equal(j.version, '1.1.0');
});

test('OPTIONS preflight answers 204 with open CORS', async () => {
  const res = await req({ method: 'OPTIONS', path: '/mcp' });
  assert.equal(res.status, 204);
  assert.equal(res.headers['access-control-allow-origin'], '*');
});

test('POST /mcp initialize negotiates the protocol version', async () => {
  const msg = await mcp('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '0' } });
  assert.equal(msg.result.protocolVersion, '2024-11-05');
  assert.equal(msg.result.serverInfo.name, 'immaculate-sdk-agent-mcp');
  assert.deepEqual(msg.result.capabilities, { tools: {} });
});

test('POST /mcp tools/list exposes the 12 governed tools plus gatahub_search', async () => {
  const msg = await mcp('tools/list');
  const names = msg.result.tools.map((t) => t.name);
  for (const expected of [
    'governed_execute', 'familiar_remember', 'familiar_recall', 'verify_evidence_bundle',
    'build_anchor_tx', 'export_whisper_handoff', 'estimate_context_budget', 'inspect_skill_preflight',
    'gnosh_peers_plan', 'verify_consistency_proof', 'verify_cross_chain_checkpoint', 'verify_effect_life',
    'gatahub_search',
  ]) {
    assert.ok(names.includes(expected), `tools/list is missing ${expected}`);
  }
  assert.equal(names.length, 13);
});

test('POST /mcp governed_execute ALLOWs an allowlisted action and the bundle self-verifies', async () => {
  const msg = await mcp('tools/call', {
    name: 'governed_execute',
    arguments: { action: 'query_balance', target: REALM_ASSURANCE, input: 'test', budgetUgnot: 1000 },
  });
  const data = msg.result.structuredContent;
  assert.equal(data.allowed, true);
  assert.equal(data.reasonCode, 'ALL_RULES_PASSED');
  assert.equal(data.verified, true);
  assert.ok(data.bundle);
  assert.ok(data.accumulatorRoot);
  savedBundle = data.bundle;
});

test('POST /mcp governed_execute DENYs a non-allowlisted action (fail-closed)', async () => {
  const msg = await mcp('tools/call', {
    name: 'governed_execute',
    arguments: { action: 'transfer', target: REALM_ASSURANCE, input: 'test', budgetUgnot: 1000 },
  });
  const data = msg.result.structuredContent;
  assert.equal(data.allowed, false);
  assert.equal(data.reasonCode, 'ACTION_NOT_ALLOWLISTED');
  assert.ok(data.bundle);
});

test('POST /mcp governed_execute DENYs an over-budget action (fail-closed)', async () => {
  const msg = await mcp('tools/call', {
    name: 'governed_execute',
    arguments: { action: 'query_balance', target: REALM_ASSURANCE, input: 'test', budgetUgnot: 999999999 },
  });
  assert.equal(msg.result.structuredContent.allowed, false);
  assert.equal(msg.result.structuredContent.reasonCode, 'BUDGET_CAP_EXCEEDED');
});

test('POST /mcp unknown tool is -32602, unknown method is -32601, bad JSON is -32700', async () => {
  const unknownTool = await mcp('tools/call', { name: 'no_such_tool', arguments: {} });
  assert.equal(unknownTool.error.code, -32602);
  const unknownMethod = await mcp('resources/list', {});
  assert.equal(unknownMethod.error.code, -32601);
  const res = await req({
    method: 'POST', path: '/mcp',
    headers: { 'content-type': 'application/json' },
    bodyText: '{not json',
  });
  assert.equal(JSON.parse(res.body).error.code, -32700);
});

test('POST /mcp with Accept: text/event-stream answers one SSE message event', async () => {
  const res = await req({
    method: 'POST', path: '/mcp',
    headers: { 'content-type': 'application/json', accept: 'text/event-stream' },
    bodyText: mcpBody('ping'),
  });
  assert.equal(res.status, 200);
  assert.equal(res.headers['content-type'], 'text/event-stream');
  assert.match(res.body, /^event: message\ndata: \{.*\}\n\n$/);
  assert.equal(JSON.parse(res.body.split('\n')[1].slice(6)).result !== undefined, true);
});

test('GET /mcp answers 405 (POST-only endpoint)', async () => {
  const res = await req({ path: '/mcp' });
  assert.equal(res.status, 405);
});

test('GET /api/v1/sdk-mcp answers the no-key server-contract JSON', async () => {
  const res = await req({ path: '/api/v1/sdk-mcp' });
  assert.equal(res.status, 200);
  const j = JSON.parse(res.body);
  assert.equal(j.ok, true);
  assert.equal(j.server, 'immaculate-sdk-agent-mcp');
  assert.equal(j.version, '1.1.0');
  assert.equal(j.transport, 'streamable-http');
  assert.equal(j.endpoint, 'https://sdk.ullumii.tech/api/v1/sdk-mcp');
  assert.equal(j.authentication.required, false);
  assert.equal(j.tools.length, 13);
  assert.ok(j.tools.includes('gatahub_search'));
  assert.ok(j.tools.includes('governed_execute'));
});

test('POST /api/v1/sdk-mcp initialize works (canonical path)', async () => {
  const msg = await mcp('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '0' } }, '10.0.0.1', {}, '/api/v1/sdk-mcp');
  assert.equal(msg.result.protocolVersion, '2024-11-05');
  assert.equal(msg.result.serverInfo.name, 'immaculate-sdk-agent-mcp');
});

test('POST /api/verify verifies a real bundle and rejects a tampered one', async () => {
  assert.ok(savedBundle, 'governed_execute test must run first and save a bundle');
  const good = await req({
    method: 'POST', path: '/api/verify',
    headers: { 'content-type': 'application/json' },
    bodyText: JSON.stringify({ bundle: savedBundle }),
  });
  assert.equal(good.status, 200);
  assert.equal(JSON.parse(good.body).verified, true);

  const tampered = JSON.parse(JSON.stringify(savedBundle));
  const s = JSON.stringify(tampered);
  const i = Math.floor(s.length / 2);
  const broken = JSON.parse(s.slice(0, i) + (s[i] === 'a' ? 'b' : 'a') + s.slice(i + 1));
  const bad = await req({
    method: 'POST', path: '/api/verify',
    headers: { 'content-type': 'application/json' },
    bodyText: JSON.stringify({ bundle: broken }),
  });
  assert.equal(JSON.parse(bad.body).verified, false);
});

test('GET /api/search proxies Gatahub results and fails closed when upstream dies', async () => {
  const stubOk = async () => ({
    ok: true,
    json: async () => ({
      results: [{ url: 'gno.land/p/g1x/test/v1', kind: 'pkg', title: 'Test', snippet: 'x', users: 3, imports: 2, links: 1, gnot: '0' }],
      more: false,
    }),
  });
  const res = await req({ path: '/api/search', query: new URLSearchParams({ q: 'test', net: 'test', n: '5' }), fetchImpl: stubOk });
  assert.equal(res.status, 200);
  const j = JSON.parse(res.body);
  assert.equal(j.ok, true);
  assert.equal(j.results[0].url, 'gno.land/p/g1x/test/v1');
  assert.equal(j.net, 'test');

  const stubDown = async () => { throw new Error('boom'); };
  const down = await req({ path: '/api/search', query: new URLSearchParams({ q: 'test' }), fetchImpl: stubDown, ip: '10.0.0.2' });
  assert.equal(down.status, 502);
});

test('GET /api/status reads Onyx through the stub RPC', async () => {
  const stubRpc = async (url, opts = {}) => {
    if (String(url).endsWith('/status')) {
      return {
        ok: true,
        json: async () => ({
          result: { node_info: { network: 'onyx-1' }, sync_info: { latest_block_height: '1471000', latest_block_time: '2026-11-30T00:00:00Z' } },
        }),
      };
    }
    const body = JSON.parse(opts.body || '{}');
    const data = body?.params?.path === 'vm/qrender'
      ? b64('# Arobi Assurance Agent SDK — Evidence Anchor\n\nbody')
      : b64('assurance.gno\ngnomod.toml\n');
    return {
      ok: true,
      json: async () => ({ result: { response: { ResponseBase: { Error: null, Data: data, Log: '' }, Value: null } } }),
    };
  };
  const res = await req({ path: '/api/status', fetchImpl: stubRpc, ip: '10.0.0.3' });
  assert.equal(res.status, 200);
  const j = JSON.parse(res.body);
  assert.equal(j.chain.network, 'onyx-1');
  assert.equal(j.paths.length, 4);
  assert.ok(j.paths.every((p) => p.status === 'ACTIVE'));
  const realm = j.paths.find((p) => p.path === REALM_ASSURANCE);
  assert.equal(realm.render.ok, true);
});

test('per-IP rate limit trips with 429 after the configured budget', async () => {
  process.env.IMMACULATE_RATE_MCP_PER_MIN = '3';
  try {
    const ip = '10.9.9.9';
    for (let i = 0; i < 3; i++) {
      const res = await req({ method: 'POST', path: '/mcp', headers: { 'content-type': 'application/json' }, bodyText: mcpBody('ping', {}, i + 1), ip });
      assert.equal(res.status, 200);
    }
    const limited = await req({ method: 'POST', path: '/mcp', headers: { 'content-type': 'application/json' }, bodyText: mcpBody('ping', {}, 99), ip });
    assert.equal(limited.status, 429);
  } finally {
    delete process.env.IMMACULATE_RATE_MCP_PER_MIN;
  }
});

test('unknown route is 404 JSON', async () => {
  const res = await req({ path: '/nope' });
  assert.equal(res.status, 404);
  assert.equal(JSON.parse(res.body).ok, false);
});

test('all HTTP responses include transport, clickjacking, and CSP hardening headers', async () => {
  const expectedHsts = 'max-age=63072000; includeSubDomains; preload';
  for (const res of [
    await req({ path: '/health' }),
    await req({ path: '/api/v1/sdk-mcp' }),
    await req({ method: 'OPTIONS', path: '/api/v1/sdk-mcp' }),
    await req({ path: '/nope' }),
    await req({
      method: 'POST', path: '/api/v1/sdk-mcp',
      headers: { 'content-type': 'application/json', accept: 'text/event-stream' },
      bodyText: mcpBody('ping'),
    }),
  ]) {
    assert.equal(res.headers['strict-transport-security'], expectedHsts);
    assert.equal(res.headers['x-content-type-options'], 'nosniff');
    assert.equal(res.headers['x-frame-options'], 'DENY');
    assert.equal(res.headers['referrer-policy'], 'strict-origin-when-cross-origin');
    assert.equal(res.headers['permissions-policy'], 'camera=(), microphone=(), geolocation=(), payment=(), usb=()');
    assert.equal(res.headers['cross-origin-opener-policy'], 'same-origin');
    assert.equal(res.headers['content-security-policy'], "default-src 'none'; frame-ancestors 'none'; base-uri 'none'");
  }
});

test('netlify.toml pins hardened security headers for sdk.ullumii.tech static pages', () => {
  const toml = readFileSync(fileURLToPath(new URL('../netlify.toml', import.meta.url)), 'utf8');
  assert.match(toml, /Strict-Transport-Security\s*=\s*"max-age=63072000; includeSubDomains; preload"/);
  assert.match(toml, /X-Content-Type-Options\s*=\s*"nosniff"/);
  assert.match(toml, /X-Frame-Options\s*=\s*"DENY"/);
  assert.match(toml, /Referrer-Policy\s*=\s*"strict-origin-when-cross-origin"/);
  assert.match(toml, /Permissions-Policy\s*=\s*"camera=\(\), microphone=\(\), geolocation=\(\), payment=\(\), usb=\(\)"/);
  assert.match(toml, /Cross-Origin-Opener-Policy\s*=\s*"same-origin"/);
  assert.match(toml, /Content-Security-Policy\s*=\s*"[^"]*frame-ancestors 'none'[^"]*"/);
  assert.match(toml, /Content-Security-Policy\s*=\s*"[^"]*object-src 'none'[^"]*"/);
  assert.match(toml, /Content-Security-Policy\s*=\s*"[^"]*https:\/\/rpc\.onyx\.testnets\.gno\.land[^"]*"/);
  assert.match(toml, /Content-Security-Policy\s*=\s*"[^"]*https:\/\/rpc\.gno\.land[^"]*"/);
});

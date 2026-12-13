// Live smoke checks for the hosted Immaculate SDK HTTP surface (Lane B).
// NEW file (Lane B). Destination in repo: scripts/smoke-http-live.mjs
// NOT part of CI. Run once, after deploy, against the live host:
//   node scripts/smoke-http-live.mjs https://sdk.ullumii.tech
//   node scripts/smoke-http-live.mjs http://127.0.0.1:8788
// Exits non-zero on any failure. Hits the live Onyx RPC and Gatahub, so it
// needs the network and takes ~10-20 s. Every check prints PASS/FAIL.

const BASE = (process.argv[2] || 'http://127.0.0.1:8788').replace(/\/$/, '');
const REALM = 'gno.land/r/g1jkstuy23a8e44jvdjajc5gjjry9vwevmkvmdak/assurance/v2';

let failures = 0;
function check(name, ok, extra = '') {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? ` — ${extra}` : ''}`);
  if (!ok) failures += 1;
}

async function fetchJson(url, opts = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 30000);
  try {
    const res = await fetch(url, { ...opts, signal: ctrl.signal });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* not JSON */ }
    return { status: res.status, headers: res.headers, text, json };
  } finally {
    clearTimeout(timer);
  }
}

async function mcpCall(method, params = {}) {
  return fetchJson(`${BASE}/api/v1/sdk-mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
}

const health = await fetchJson(`${BASE}/health`);
check('GET /health is 200 + ok', health.status === 200 && health.json?.ok === true, `HTTP ${health.status}`);

const contract = await fetchJson(`${BASE}/api/v1/sdk-mcp`);
check('GET /api/v1/sdk-mcp answers the no-key server contract', contract.status === 200 && contract.json?.server === 'immaculate-sdk-agent-mcp' && contract.json?.authentication?.required === false && Array.isArray(contract.json?.tools) && contract.json.tools.length === 13, `HTTP ${contract.status}`);

const init = await mcpCall('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'smoke', version: '0' } });
check('POST /api/v1/sdk-mcp initialize answers 2024-11-05', init.status === 200 && init.json?.result?.protocolVersion === '2024-11-05');

const list = await mcpCall('tools/list');
const names = (list.json?.result?.tools || []).map((t) => t.name);
check('tools/list has 13 tools incl. gatahub_search', names.length === 13 && names.includes('gatahub_search') && names.includes('governed_execute'), names.join(','));

const allow = await mcpCall('tools/call', { name: 'governed_execute', arguments: { action: 'query_balance', target: REALM, input: 'smoke check', budgetUgnot: 1000 } });
const allowData = allow.json?.result?.structuredContent;
check('governed_execute ALLOWs query_balance', allowData?.allowed === true && allowData?.verified === true);
const bundle = allowData?.bundle || null;

const deny = await mcpCall('tools/call', { name: 'governed_execute', arguments: { action: 'transfer', target: REALM, input: 'smoke check', budgetUgnot: 1000 } });
check('governed_execute DENYs transfer (fail-closed)', deny.json?.result?.structuredContent?.allowed === false);

if (bundle) {
  const verify = await fetchJson(`${BASE}/api/verify`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ bundle }),
  });
  check('POST /api/verify verifies the live bundle', verify.json?.verified === true);
} else {
  check('POST /api/verify verifies the live bundle', false, 'no bundle from governed_execute');
}

const search = await mcpCall('tools/call', { name: 'gatahub_search', arguments: { query: 'assurance', net: 'test', n: 3 } });
const searchData = search.json?.result?.structuredContent;
check('gatahub_search returns live Gatahub results (net=test)', Array.isArray(searchData?.results) && searchData.results.length > 0, `${searchData?.results?.length ?? 0} results`);

const status = await fetchJson(`${BASE}/api/status`);
check('GET /api/status reads live Onyx', status.json?.ok === true && Array.isArray(status.json?.paths), `HTTP ${status.status}`);

const passport = await fetchJson(`${BASE}/api/passport?agent=arobi-demo-agent`);
check('GET /api/passport reads the demo passport', passport.status === 200 && typeof passport.json?.markdown === 'string' && passport.json.markdown.length > 0, `HTTP ${passport.status}`);

const checkpoint = await fetchJson(`${BASE}/api/checkpoint?id=1`);
check('GET /api/checkpoint?id=1 reads checkpoint #1', checkpoint.status === 200 && typeof checkpoint.json?.markdown === 'string', `HTTP ${checkpoint.status}`);

for (const page of ['/', '/try', '/api']) {
  const res = await fetchJson(`${BASE}${page}`);
  check(`GET ${page} serves HTML`, res.status === 200 && res.text.includes('<html'), `HTTP ${res.status}`);
  if (page === '/') {
    const hsts = res.headers.get('strict-transport-security') || '';
    const xfo = (res.headers.get('x-frame-options') || '').toUpperCase();
    const csp = res.headers.get('content-security-policy') || '';
    const nosniff = (res.headers.get('x-content-type-options') || '').toLowerCase();
    const ref = res.headers.get('referrer-policy') || '';
    const perms = res.headers.get('permissions-policy') || '';
    const coop = res.headers.get('cross-origin-opener-policy') || '';
    check(
      'GET / carries hardened security headers (HSTS, nosniff, XFO, CSP, Referrer, Permissions, COOP)',
      hsts.includes('max-age=63072000')
        && nosniff === 'nosniff'
        && xfo === 'DENY'
        && csp.includes("frame-ancestors 'none'")
        && csp.includes("object-src 'none'")
        && ref === 'strict-origin-when-cross-origin'
        && perms.includes('camera=()')
        && coop === 'same-origin',
      `xfo=${xfo || 'MISSING'} csp=${csp ? 'present' : 'MISSING'} perms=${perms ? 'present' : 'MISSING'} coop=${coop || 'MISSING'}`,
    );
  }
}

if (failures) {
  console.error(`\n${failures} smoke check(s) FAILED against ${BASE}`);
  process.exit(1);
}
console.log(`\nAll smoke checks passed against ${BASE}`);

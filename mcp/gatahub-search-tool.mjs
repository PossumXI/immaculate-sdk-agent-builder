// Gatahub discovery tool for the Immaculate SDK agent builder MCP server.
//
// NEW file (Lane B, Gnome Tavern hackathon). Destination in repo:
//   mcp/gatahub-search-tool.mjs
//
// Wires Gatahub's search MCP/HTTP API in as a discovery tool. It does NOT
// re-implement search: it calls Gatahub's free, CORS-open, no-key endpoint
// (https://gnoland.gatahub.zone/api/search) server-side and returns the
// results with source attribution. The agent flow is then:
//   1. gatahub_search  -> find a package by real on-chain use
//   2. governed_execute -> wrap the check in Immaculate policy + evidence
//   3. verify_evidence_bundle -> prove the bundle verifies
//
// Fail-closed: any upstream error, timeout, or malformed response is a tool
// error. Results are never fabricated, never ranked locally, never cached
// across requests. `net` defaults to `test` because this builder's realms
// live on Onyx (onyx-1); pass net=main for gno.land mainnet.
// Gatahub asks for ~8 searches/second per user; the server-side bucket below
// (min 200 ms between upstream calls) stays under that.

export const GATAHUB_BASE_DEFAULT = 'https://gnoland.gatahub.zone';
export const GATAHUB_SEARCH_TIMEOUT_MS = 8000;
// Minimum gap between upstream Gatahub calls from this process (5/sec max).
export const GATAHUB_MIN_INTERVAL_MS = 200;

export const GATAHUB_TOOL = {
  name: 'gatahub_search',
  description:
    'Search gno.land by real on-chain use via Gatahub (free, no key): find the packages people actually use, then wrap the check in Immaculate policy with governed_execute. Defaults to Onyx testnet (net=test), where the assurance/v2 and effects/v2 realms live.',
  inputSchema: {
    type: 'object',
    required: ['query'],
    properties: {
      query: { type: 'string' },
      kind: { type: 'string' },
      net: { type: 'string' },
      n: { type: 'number' },
    },
  },
};

// Process-wide throttle so one host never hammers Gatahub.
let lastUpstreamAt = 0;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Call Gatahub search. `fetchImpl` is injectable for tests (defaults to the
 * global fetch). Throws on timeout / HTTP error / malformed payload.
 */
export async function searchGatahub({
  q,
  kind,
  net = 'test',
  n = 10,
  offset = 0,
  base = process.env.IMMACULATE_GATAHUB_BASE || GATAHUB_BASE_DEFAULT,
  fetchImpl = globalThis.fetch,
  timeoutMs = GATAHUB_SEARCH_TIMEOUT_MS,
} = {}) {
  const query = String(q || '').trim().slice(0, 200);
  if (!query) throw new Error('gatahub_search: query is required');
  if (net !== 'test' && net !== 'main') throw new Error("gatahub_search: net must be 'test' or 'main'");
  const count = Math.min(50, Math.max(1, Number(n) || 10));
  const off = Math.max(0, Number(offset) || 0);
  const kinds = new Set(['realm', 'pkg', 'code', 'user', 'token', 'tx']);
  const params = new URLSearchParams({ q: query, net, n: String(count), offset: String(off) });
  if (kind && kinds.has(String(kind))) params.set('kind', String(kind));
  const url = `${String(base).replace(/\/$/, '')}/api/search?${params.toString()}`;

  const gap = Date.now() - lastUpstreamAt;
  if (gap < GATAHUB_MIN_INTERVAL_MS) await sleep(GATAHUB_MIN_INTERVAL_MS - gap);
  lastUpstreamAt = Date.now();

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  let res;
  try {
    res = await fetchImpl(url, { signal: ctrl.signal, headers: { accept: 'application/json' } });
  } catch (err) {
    throw new Error(`gatahub_search: upstream request failed: ${err.message || err}`);
  } finally {
    clearTimeout(timer);
  }
  if (!res || !res.ok) {
    throw new Error(`gatahub_search: Gatahub answered HTTP ${res ? res.status : 'no-response'}`);
  }
  let json;
  try {
    json = await res.json();
  } catch {
    throw new Error('gatahub_search: Gatahub answered with malformed JSON');
  }
  const results = Array.isArray(json?.results) ? json.results : Array.isArray(json) ? json : null;
  if (!results) throw new Error('gatahub_search: unexpected Gatahub response shape');
  return {
    query,
    net,
    results: results.map((r) => ({
      url: String(r.url || ''),
      kind: String(r.kind || ''),
      title: String(r.title || ''),
      snippet: String(r.snippet || ''),
      users: r.users ?? null,
      imports: r.imports ?? null,
      links: r.links ?? null,
      gnot: r.gnot ?? null,
    })),
    more: Boolean(json?.more),
    source: url,
    attribution: 'Search by Gatahub (gnoland.gatahub.zone) — ranked by real on-chain use.',
  };
}

/**
 * MCP tool handler: validate args, run the search, return results plus the
 * exact next step (governed_execute) so an agent can wrap a found package
 * in policy + evidence without guessing the call shape.
 */
export async function handleGatahubSearch(state, args = {}) {
  const data = await searchGatahub({
    q: args.query,
    kind: args.kind,
    net: args.net,
    n: args.n,
    fetchImpl: state?.fetchImpl || globalThis.fetch,
  });
  return {
    ...data,
    nextStep: {
      tool: 'governed_execute',
      hint: 'Wrap a check on a found package in policy + evidence, e.g. { action: "query_balance", target: "<package path from results[].url>", budgetUgnot: 1000 }.',
    },
  };
}

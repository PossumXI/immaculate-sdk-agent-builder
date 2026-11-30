#!/usr/bin/env node
/**
 * Zero-dependency Gno.land Onyx (onyx-1) on-chain deployment & inert-queue verifier.
 *
 * Usage:
 *   node scripts/check-onyx-status.mjs [--namespace <g1...>] [--remote https://rpc.onyx.testnets.gno.land]
 *   node scripts/check-onyx-status.mjs --offline-self-test
 *
 * Distinguishes between:
 *   1. ACTIVE packages/realms (queryable via `vm/qfile` / `vm/qrender` on Onyx). Each ACTIVE realm's home page is
 *      also rendered (`vm/qrender`), so a realm that deploys but cannot render shows up here.
 *   2. SUBMITTED_INERT packages/realms (recorded on-chain in `vm/qinertpaths`, awaiting Onyx approver `enablepkg`).
 *   3. NOT_SUBMITTED paths (not yet broadcast at that versioned path).
 *
 * Query shapes the Gno v1.8.0 node accepts (gno.land/pkg/sdk/vm/handler.go). A malformed query is not refused with
 * an error: the handler panics, and Onyx answers `std.InternalError`. That is what "vm/qrender panics the node" was:
 *   - the query path has no leading slash: `vm/qrender`, `vm/qfile`. `/vm/...` makes the endpoint lookup fail and the
 *     handler panics "should not happen" (handler.go:145);
 *   - `vm/qrender` data is `<pkgpath>:<render path>`, with the `:` even for the home page (`gno.land/r/x/realm:`).
 *     Without it the handler panics "expected <pkgpath>:<path> syntax in query input data" (handler.go:207).
 * `renderQueryData` and `assertQueryPath` build and check both, so this script never sends either shape.
 */

import assert from 'node:assert/strict';

/** `vm/qrender` input data: `<pkgpath>:<render path>`. The `:` is required, even for the home page. */
export function renderQueryData(pkgPath, renderPath = '') {
  const pkg = String(pkgPath || '');
  if (!/^gno\.land\/r\/[a-z0-9_/]+$/i.test(pkg)) {
    throw new Error(`renderQueryData: "${pkg}" is not a realm path (gno.land/r/...); only realms declare Render`);
  }
  const page = String(renderPath ?? '');
  if (/[\r\n]/.test(page)) throw new Error('renderQueryData: the render path must be one line');
  return `${pkg}:${page}`;
}

/** ABCI query paths are `vm/<endpoint>`; a leading slash makes the Gno node panic instead of answering. */
export function assertQueryPath(queryPath) {
  if (!/^vm\/[a-z_]+$/.test(String(queryPath))) {
    throw new Error(`abci query path "${queryPath}" must look like vm/qfile or vm/qrender (no leading slash)`);
  }
  return queryPath;
}

/** First Markdown heading of a rendered page, or its first non-empty line. */
export function renderTitle(markdown) {
  const lines = String(markdown || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  const heading = lines.find((s) => s.startsWith('#'));
  return (heading || lines[0] || '').replace(/^#+\s*/, '');
}

export function classifyOnyxPathState({ path, qfileData, inertPaths }) {
  const inertSet = new Set(
    String(inertPaths || '')
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean)
  );
  if (qfileData && !String(qfileData).includes('InvalidPackageError') && !String(qfileData).includes('is not available')) {
    const files = String(qfileData)
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter((s) => s.endsWith('.gno') || s === 'gnomod.toml');
    return { path, status: 'ACTIVE', files };
  }
  if (inertSet.has(path)) {
    return { path, status: 'SUBMITTED_INERT', files: [] };
  }
  return { path, status: 'NOT_SUBMITTED', files: [] };
}

async function abciQuery(remote, queryPath, dataStr = '') {
  const body = {
    jsonrpc: '2.0',
    id: 1,
    method: 'abci_query',
    params: {
      path: assertQueryPath(queryPath),
      data: Buffer.from(dataStr, 'utf8').toString('base64'),
    },
  };
  const res = await fetch(remote, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} from ${remote}`);
  return decodeAbciResponse(await res.json());
}

/**
 * One abci_query answer, in either shape: gno.land (tm2) nests its fields as result.response.ResponseBase.{Data, Error,
 * Log} beside response.Value; other nodes use lowercase result.response.{data, error, log, value}. Reading only the
 * lowercase shape made every live Onyx path read as NOT_SUBMITTED (fixed 2026-11-28).
 */
export function decodeAbciResponse(json) {
  const resp = json?.result?.response || {};
  const base = resp.ResponseBase || {};
  const raw = base.Data ?? resp.data ?? resp.Value ?? resp.value;
  const error = base.Error ?? resp.error ?? null;
  return {
    code: resp.code ?? 0,
    error: error && (typeof error !== 'object' || Object.keys(error).length) ? error : null,
    log: base.Log ?? resp.log ?? '',
    data: raw ? Buffer.from(raw, 'base64').toString('utf8') : '',
  };
}

async function main(argv = process.argv.slice(2)) {
  if (argv.includes('--offline-self-test')) {
    const active = classifyOnyxPathState({
      path: 'gno.land/p/g1example/signals',
      qfileData: 'coherence.gno\ndrift.gno\ngnomod.toml\nmath.gno\n',
      inertPaths: 'gno.land/p/g1example/assurance\n',
    });
    assert.equal(active.status, 'ACTIVE');
    assert.deepEqual(active.files, ['coherence.gno', 'drift.gno', 'gnomod.toml', 'math.gno']);

    const inert = classifyOnyxPathState({
      path: 'gno.land/p/g1example/assurance',
      qfileData: 'InvalidPackageError: package is not available',
      inertPaths: 'gno.land/p/g1example/assurance\ngno.land/r/g1example/assurance\n',
    });
    assert.equal(inert.status, 'SUBMITTED_INERT');

    const missing = classifyOnyxPathState({
      path: 'gno.land/r/g1example/effects/v2',
      qfileData: '',
      inertPaths: 'gno.land/p/g1example/assurance\n',
    });
    assert.equal(missing.status, 'NOT_SUBMITTED');

    // Both answer shapes decode: gno.land's ResponseBase (Onyx) and the lowercase one.
    const files = Buffer.from('coherence.gno\ngnomod.toml\n').toString('base64');
    const tm2 = decodeAbciResponse({ result: { response: { ResponseBase: { Error: null, Data: files, Log: '' }, Value: null } } });
    assert.equal(tm2.data, 'coherence.gno\ngnomod.toml\n');
    assert.equal(tm2.error, null);
    const lower = decodeAbciResponse({ result: { response: { data: files, log: '' } } });
    assert.equal(lower.data, tm2.data);
    const failed = decodeAbciResponse({ result: { response: { ResponseBase: { Error: { msg: 'not found' }, Data: null, Log: 'package not found' } } } });
    assert.equal(failed.data, '');
    assert.equal(failed.log, 'package not found');
    assert.ok(failed.error);

    // vm/qrender data always carries the ':' (the node panics without it), and only realms render.
    assert.equal(renderQueryData('gno.land/r/g1example/assurance/v2'), 'gno.land/r/g1example/assurance/v2:');
    assert.equal(renderQueryData('gno.land/r/g1example/assurance/v2', 'agent/a1'), 'gno.land/r/g1example/assurance/v2:agent/a1');
    assert.throws(() => renderQueryData('gno.land/p/g1example/assurance/v2'), /not a realm path/);
    assert.throws(() => renderQueryData('gno.land/r/g1example/assurance:agent/a1'), /not a realm path/);
    assert.throws(() => renderQueryData(''), /not a realm path/);
    assert.throws(() => renderQueryData('gno.land/r/g1example/assurance', 'a\nb'), /one line/);
    // Query paths never start with a slash ('/vm/qfile' makes the node panic "should not happen").
    assert.equal(assertQueryPath('vm/qrender'), 'vm/qrender');
    assert.equal(assertQueryPath('vm/qinertpaths'), 'vm/qinertpaths');
    assert.throws(() => assertQueryPath('/vm/qfile'), /no leading slash/);
    assert.throws(() => assertQueryPath('vm/qrender/'), /no leading slash/);
    assert.equal(renderTitle('\n# Arobi Assurance Agent SDK — Evidence Anchor\n\nbody'), 'Arobi Assurance Agent SDK — Evidence Anchor');
    assert.equal(renderTitle('plain first line\nmore'), 'plain first line');
    console.log(JSON.stringify({ ok: true, selfTest: 'PASS' }));
    return;
  }

  let remote = process.env.GNO_REMOTE || 'https://rpc.onyx.testnets.gno.land';
  let namespace = process.env.GNO_ONYX_NAMESPACE || '';
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--remote' && argv[i + 1]) remote = argv[++i];
    else if (argv[i] === '--namespace' && argv[i + 1]) namespace = argv[++i];
  }

  const statusRes = await (await fetch(`${remote.replace(/\/$/, '')}/status`)).json();
  const chainStatus = {
    network: statusRes?.result?.node_info?.network || 'unknown',
    latestBlockHeight: Number(statusRes?.result?.sync_info?.latest_block_height || 0),
    latestBlockTime: statusRes?.result?.sync_info?.latest_block_time || null,
  };

  const inertResp = await abciQuery(remote, 'vm/qinertpaths', namespace);
  const inertLines = inertResp.data.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);

  let packages = [];
  if (namespace) {
    const candidates = [
      `gno.land/p/${namespace}/signals`,
      `gno.land/p/${namespace}/assurance`,
      `gno.land/r/${namespace}/assurance`,
      `gno.land/p/${namespace}/signals/v2`,
      `gno.land/p/${namespace}/assurance/v2`,
      `gno.land/r/${namespace}/assurance/v2`,
      `gno.land/r/${namespace}/effects/v2`,
    ];
    for (const path of candidates) {
      const qf = await abciQuery(remote, 'vm/qfile', path);
      const entry = classifyOnyxPathState({ path, qfileData: qf.error ? qf.log : qf.data, inertPaths: inertResp.data });
      if (entry.status === 'ACTIVE' && path.includes('/r/')) {
        // Render the realm's home page the way gnoweb does: vm/qrender with "<realm>:".
        const page = await abciQuery(remote, 'vm/qrender', renderQueryData(path, ''));
        entry.render = page.error
          ? { ok: false, error: JSON.stringify(page.error), log: String(page.log).split(/\r?\n/).slice(0, 3).join(' / ') }
          : { ok: true, title: renderTitle(page.data), bytes: Buffer.byteLength(page.data, 'utf8') };
      }
      packages.push(entry);
    }
  }
  const renderFailures = packages.filter((p) => p.render && !p.render.ok).map((p) => p.path);

  console.log(
    JSON.stringify(
      {
        checkedAt: new Date().toISOString(),
        remote,
        chain: chainStatus,
        totalInertQueueCount: inertLines.length,
        namespace: namespace || '(pass --namespace <g1...> to inspect specific submitted paths)',
        packages,
        renderFailures,
      },
      null,
      2
    )
  );
  // A realm that is ACTIVE but cannot render its home page fails the check.
  if (renderFailures.length) process.exitCode = 1;
}

if (import.meta.url === `file://${process.argv[1]?.replace(/\\/g, '/')}` || process.argv[1]?.endsWith('check-onyx-status.mjs')) {
  main().catch((err) => {
    console.error(err.message || err);
    process.exit(1);
  });
}

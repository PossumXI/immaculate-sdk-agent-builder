#!/usr/bin/env node
/**
 * Live-realm source check (issue #22).
 *
 *   node scripts/check-onyx-source.mjs --namespace g1jkstuy23a8e44jvdjajc5gjjry9vwevmkvmdak \
 *                                     --commit <sha> --suffix /v2
 *   (v1, 2026-11-23 submission - historical:)
 *   node scripts/check-onyx-source.mjs --namespace g1jdc6h96he7wf7xfycu6u7wqhv5j762qtxu5k5t \
 *                                     --commit 7ecbfa4e076f71f284a547487e1fab70eb494454
 *
 * Pulls the realm and package source files from the live chain over RPC
 * (`vm/qfile`) and confirms the bytes on chain are the bytes of a commit in this
 * repo — so "what is deployed" is pinned to a revision, not asserted.
 *
 * Two normalisations are applied before comparing, and neither can mask a real
 * difference: the deployed namespace (`g1...`) is rewritten back to `arobi`, and
 * CRLF is folded to LF (a Windows checkout of the repo otherwise differs on every
 * line).
 *
 * Query paths are `vm/qfile` with no leading slash; `/vm/qfile` panics the node
 * (recovered InternalError, handler.go:145). The same goes for `vm/qrender`, whose
 * data also needs the `<realm>:<path>` separator; check-onyx-status.mjs renders each
 * live realm that way, so this script only has to pin the source.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(here, '..');

const REMOTE = 'https://rpc.onyx.testnets.gno.land';

/** ABCI query. `queryPath` is `vm/...` — the node rejects a leading slash. */
async function abciQuery(queryPath, dataStr = '') {
  const res = await fetch(REMOTE, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'abci_query',
      params: { path: queryPath, data: Buffer.from(dataStr, 'utf8').toString('base64') },
    }),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} from ${REMOTE}`);
  const json = await res.json();
  const resp = json?.result?.response || {};
  const base = resp.ResponseBase || {};
  const raw = base.Data ?? resp.data ?? null;
  return {
    error: base.Error ?? resp.error ?? null,
    log: base.Log ?? resp.log ?? '',
    data: raw ? Buffer.from(raw, 'base64').toString('utf8') : '',
  };
}

const listFiles = async (pkgPath) => {
  const r = await abciQuery('vm/qfile', pkgPath);
  if (r.error) throw new Error(`${pkgPath}: ${JSON.stringify(r.error)} ${r.log}`);
  return r.data.split('\n').map((s) => s.trim()).filter(Boolean);
};

const fetchFile = async (pkgPath, file) => {
  const r = await abciQuery('vm/qfile', `${pkgPath}/${file}`);
  if (r.error) throw new Error(`${pkgPath}/${file}: ${JSON.stringify(r.error)} ${r.log}`);
  return r.data;
};

const gitShow = (commit, relPath) =>
  execFileSync('git', ['-C', REPO, 'show', `${commit}:${relPath}`], { encoding: 'utf8' });

const fold = (s) => s.replace(/\r\n/g, '\n');

// Deployment appends an `[addpkg]` block (creator, height, max_deposit) to
// gnomod.toml. That is transaction metadata, not source, so it is not compared.
const stripDeployMeta = (file, s) =>
  file === 'gnomod.toml' ? s.replace(/\n*\[addpkg\][\s\S]*$/, '\n') : s;

async function main(argv = process.argv.slice(2)) {
  let namespace = '';
  let commit = '';
  let suffix = '';
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--namespace') namespace = argv[++i];
    else if (argv[i] === '--commit') commit = argv[++i];
    else if (argv[i] === '--suffix') suffix = argv[++i];
  }
  assert.ok(namespace, 'pass --namespace <g1...>');
  assert.ok(commit, 'pass --commit <sha>');
  assert.match(namespace, /^g1[a-z0-9]{38}$/, 'namespace must be a g1 address');

  const realmPath = `gno.land/r/${namespace}/assurance${suffix}`;
  const pkgPath = `gno.land/p/${namespace}/assurance${suffix}`;
  const realmRel = 'gno.land/r/arobi/assurance';
  const pkgRel = 'gno.land/p/arobi/assurance';

  const results = [];
  for (const [chainPath, relBase] of [[realmPath, realmRel], [pkgPath, pkgRel]]) {
    const files = await listFiles(chainPath);
    for (const file of files) {
      if (!file.endsWith('.gno') && file !== 'gnomod.toml') continue;
      // The deploy script rewrites `gno.land/{p,r}/arobi/<x>` to
      // `gno.land/{p,r}/<namespace>/<x>/<version>` and drops *_test.gno. Undo both
      // on the on-chain text so a deployed tree compares equal to a checkout.
      const normalize = (s) => {
        let t = stripDeployMeta(file, fold(s)).split(namespace).join('arobi');
        return suffix ? t.split(suffix).join('') : t;
      };
      const onChain = normalize(await fetchFile(chainPath, file));
      const inRepo = normalize(gitShow(commit, path.posix.join(relBase, file)));
      results.push({
        path: `${chainPath}/${file}`,
        bytes: Buffer.byteLength(onChain),
        match: onChain === inRepo,
      });
    }
  }

  const missing = results.filter((r) => !r.match);
  const report = {
    checkedAt: new Date().toISOString(),
    remote: REMOTE,
    commit,
    namespace,
    files: results.length,
    matched: results.length - missing.length,
    missing: missing.map((r) => r.path),
  };
  console.log(JSON.stringify(report, null, 2));
  for (const r of results) {
    console.log(`${r.match ? 'MATCH' : 'DIFF '}  ${r.path}  (${r.bytes} bytes)`);
  }
  assert.deepEqual(missing, [], `${missing.length} on-chain files differ from ${commit}`);
  console.log(`OK: every on-chain file is byte-identical to ${commit}`);
}

if (process.argv[1]?.endsWith('check-onyx-source.mjs')) {
  main().catch((e) => {
    console.error(e.message || e);
    process.exit(1);
  });
}

export { abciQuery };

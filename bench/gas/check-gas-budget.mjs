#!/usr/bin/env node
// Enforces a deterministic GnoVM gas regression budget against bench/gas/results/gas-budget-baseline.json.
// Covers Geometric Median, Batch Purge, Anchor/Accumulator, and r/arobi/effects lifecycle benchmarks.
//
// Usage:
//   GNO_SRC=/tmp/gno-v1.8.0 node bench/gas/check-gas-budget.mjs
//   node bench/gas/check-gas-budget.mjs --gno-src /tmp/gno-v1.8.0 --baseline bench/gas/results/gas-budget-baseline.json
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const DEFAULT_BASELINE = path.join(REPO, 'bench/gas/results/gas-budget-baseline.json');

const TRACKED_PKGS = [
  'p/arobi/signals',
  'p/arobi/assurance',
  'r/arobi/assurance',
  'r/arobi/effects',
];

export function parseGnoTestGas(relPkg, output) {
  const map = {};
  let currentTest = null;
  for (const line of output.split(/\r?\n/)) {
    const mRun = /^=== RUN\s+(\S+)/.exec(line);
    if (mRun) currentTest = mRun[1];
    const mGas = /^--- GAS:\s+(\d+)/.exec(line);
    if (mGas && currentTest) {
      map[`${relPkg}::${currentTest}`] = Number(mGas[1]);
    }
  }
  return map;
}

export function evaluateGasBudget(actualByKey, baselineDoc) {
  const maxPct = Number(baselineDoc.maxRegressionPct);
  if (!Number.isFinite(maxPct) || maxPct < 0) {
    throw new Error(`invalid maxRegressionPct: ${baselineDoc.maxRegressionPct}`);
  }
  const rows = [];
  const failures = [];
  for (const [key, spec] of Object.entries(baselineDoc.benchmarks)) {
    const baseline = Number(spec.baselineGas);
    const maxAllowed = Math.floor(baseline * (1 + maxPct / 100));
    const actual = actualByKey[key];
    if (!Number.isFinite(actual) || actual <= 0) {
      rows.push({ key, category: spec.category, baseline, actual: null, deltaPct: null, maxAllowed, ok: false });
      failures.push(`missing or invalid gas measurement for ${key}`);
      continue;
    }
    const deltaPct = ((actual - baseline) / baseline) * 100;
    const ok = actual <= maxAllowed;
    rows.push({ key, category: spec.category, baseline, actual, deltaPct, maxAllowed, ok });
    if (!ok) {
      failures.push(
        `${key} regressed by +${deltaPct.toFixed(2)}% (${actual} > budget ${maxAllowed}, baseline ${baseline}, limit +${maxPct}%)`,
      );
    }
  }
  return { ok: failures.length === 0, maxRegressionPct: maxPct, rows, failures };
}

export function verifyAnchorCurveResults(repoRoot, invariant) {
  if (!invariant) return { ok: true };
  const before = JSON.parse(fs.readFileSync(path.join(repoRoot, invariant.beforeFile), 'utf8'));
  const after = JSON.parse(fs.readFileSync(path.join(repoRoot, invariant.afterFile), 'utf8'));
  const tailBefore = before.gas?.[before.gas.length - 1];
  const tailAfter = after.gas?.[after.gas.length - 1];
  if (!Number.isFinite(tailBefore) || !Number.isFinite(tailAfter)) {
    return { ok: false, error: 'invalid anchor curve JSON tail' };
  }
  const speedup = tailBefore / tailAfter;
  if (tailAfter > invariant.maxTailGasAfter || speedup < invariant.minTailSpeedupX) {
    return {
      ok: false,
      error: `anchor curve invariant violated: tailAfter=${tailAfter}, speedup=${speedup.toFixed(2)}x`,
    };
  }
  return { ok: true, tailAfter, speedup };
}

function resolveGno(gnoSrc) {
  if (process.env.GNO_BIN && fs.existsSync(process.env.GNO_BIN)) return process.env.GNO_BIN;
  const binName = process.platform === 'win32' ? 'gno.exe' : 'gno';
  const built = path.join(gnoSrc, 'build', binName);
  if (fs.existsSync(built)) return built;
  return 'gno';
}

function runTrackedGasTests(gnoSrc) {
  const gnoBin = resolveGno(gnoSrc);
  const env = { ...process.env, GOWORK: 'off' };
  if (fs.existsSync(gnoSrc)) env.GNOROOT = gnoSrc;

  // Prefer direct workspace mode when root gnowork.toml is supported; otherwise sync into GNO_SRC/examples/gno.land.
  const useExamples = fs.existsSync(path.join(gnoSrc, 'examples/gno.land/p/nt'));
  if (useExamples) {
    for (const rel of TRACKED_PKGS) {
      const dst = path.join(gnoSrc, 'examples/gno.land', rel);
      fs.rmSync(dst, { recursive: true, force: true });
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.cpSync(path.join(REPO, 'gno.land', rel), dst, { recursive: true });
    }
  }

  const combined = {};
  for (const rel of TRACKED_PKGS) {
    const cwd = useExamples ? path.join(gnoSrc, 'examples/gno.land', rel) : path.join(REPO, 'gno.land', rel);
    const r = spawnSync(gnoBin, ['test', '-v', '.'], { cwd, env, encoding: 'utf8' });
    if (r.status !== 0) {
      throw new Error(`gno test failed in ${rel} (status ${r.status}):\n${r.stdout || ''}\n${r.stderr || ''}`);
    }
    Object.assign(combined, parseGnoTestGas(rel, `${r.stdout || ''}\n${r.stderr || ''}`));
  }
  return combined;
}

function parseArgs(argv) {
  const out = { gnoSrc: process.env.GNO_SRC || '/tmp/gno-v1.8.0', baseline: DEFAULT_BASELINE, gasJson: null };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--gno-src' && argv[i + 1]) out.gnoSrc = path.resolve(argv[++i]);
    else if (argv[i] === '--baseline' && argv[i + 1]) out.baseline = path.resolve(argv[++i]);
    else if (argv[i] === '--gas-json' && argv[i + 1]) out.gasJson = path.resolve(argv[++i]);
  }
  return out;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = parseArgs(process.argv.slice(2));
  const baselineDoc = JSON.parse(fs.readFileSync(args.baseline, 'utf8'));
  const actualByKey = args.gasJson
    ? JSON.parse(fs.readFileSync(args.gasJson, 'utf8'))
    : runTrackedGasTests(args.gnoSrc);

  const report = evaluateGasBudget(actualByKey, baselineDoc);
  const curve = verifyAnchorCurveResults(REPO, baselineDoc.anchorCurveInvariant);

  console.log(`CI Gas Budget Check (max regression: +${report.maxRegressionPct.toFixed(1)}%)`);
  console.log('Category         | Benchmark                                                        |    Baseline |      Actual |  Delta % | Status');
  console.log('-----------------+------------------------------------------------------------------+-------------+-------------+----------+-------');
  for (const r of report.rows) {
    const cat = r.category.padEnd(16);
    const name = r.key.padEnd(64);
    const base = String(r.baseline).padStart(11);
    const act = (r.actual == null ? 'MISSING' : String(r.actual)).padStart(11);
    const del = (r.deltaPct == null ? 'n/a' : `${r.deltaPct >= 0 ? '+' : ''}${r.deltaPct.toFixed(2)}%`).padStart(8);
    console.log(`${cat} | ${name} | ${base} | ${act} | ${del} | ${r.ok ? 'PASS' : 'FAIL'}`);
  }
  if (curve.tailAfter) {
    console.log(`Anchor Curve Invariant (sdk-anchor-gas-after.json): tail=${curve.tailAfter} (${curve.speedup.toFixed(1)}x vs before) -> ${curve.ok ? 'PASS' : 'FAIL'}`);
  }
  if (!report.ok || !curve.ok) {
    for (const f of report.failures) console.error(`ERROR: ${f}`);
    if (!curve.ok) console.error(`ERROR: ${curve.error}`);
    process.exit(1);
  }
}

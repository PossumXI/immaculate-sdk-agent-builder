import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { evaluateGasBudget, parseGnoTestGas, verifyAnchorCurveResults } from './check-gas-budget.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const BASELINE_PATH = path.join(REPO, 'bench/gas/results/gas-budget-baseline.json');

test('parseGnoTestGas extracts package-qualified gas totals', () => {
  const sample = [
    '=== RUN   TestBenchGeometricMedian16x8NormalizedGas',
    '--- PASS: TestBenchGeometricMedian16x8NormalizedGas (0.01s)',
    '--- GAS:  28818316',
    '=== RUN   TestMemoryVaultGeometricMedianBatchPurgeAndTrustAutoHalt',
    '--- PASS: TestMemoryVaultGeometricMedianBatchPurgeAndTrustAutoHalt (0.00s)',
    '--- GAS:  11396488',
  ].join('\n');
  assert.deepEqual(parseGnoTestGas('p/arobi/assurance', sample), {
    'p/arobi/assurance::TestBenchGeometricMedian16x8NormalizedGas': 28818316,
    'p/arobi/assurance::TestMemoryVaultGeometricMedianBatchPurgeAndTrustAutoHalt': 11396488,
  });
});

test('evaluateGasBudget passes at baseline and +2.9%, fails on +3.1% regression or missing test', () => {
  const baselineDoc = JSON.parse(fs.readFileSync(BASELINE_PATH, 'utf8'));
  const exact = {};
  for (const [k, v] of Object.entries(baselineDoc.benchmarks)) exact[k] = v.baselineGas;
  assert.equal(evaluateGasBudget(exact, baselineDoc).ok, true);

  const withinBudget = { ...exact };
  for (const k of Object.keys(withinBudget)) withinBudget[k] = Math.floor(withinBudget[k] * 1.029);
  assert.equal(evaluateGasBudget(withinBudget, baselineDoc).ok, true);

  const regressedBatchPurge = {
    ...exact,
    'p/arobi/assurance::TestMemoryVaultGeometricMedianBatchPurgeAndTrustAutoHalt': 11910199, // pre-#18 (+4.5%)
  };
  const failReport = evaluateGasBudget(regressedBatchPurge, baselineDoc);
  assert.equal(failReport.ok, false);
  assert.match(failReport.failures[0], /TestMemoryVaultGeometricMedianBatchPurgeAndTrustAutoHalt regressed/);

  const missingAnchor = { ...exact };
  delete missingAnchor['r/arobi/assurance::TestBenchAnchorCheckpoint20Gas'];
  const missingReport = evaluateGasBudget(missingAnchor, baselineDoc);
  assert.equal(missingReport.ok, false);
  assert.match(missingReport.failures[0], /missing or invalid gas measurement/);

  assert.equal(verifyAnchorCurveResults(REPO, baselineDoc.anchorCurveInvariant).ok, true);
});

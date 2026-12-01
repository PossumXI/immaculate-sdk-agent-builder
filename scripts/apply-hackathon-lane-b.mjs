// Apply the Lane B (Gnome Tavern hackathon) try-it package to a checkout of
// PossumXI/immaculate-sdk-agent-builder.
//
// NEW file (Lane B). Run it from the package directory on knightly AFTER the
// owner gives the explicit go-ahead to run repo code and git in the clone
// (the clone tripped an execution-risk check, so NOTHING here runs repo code
// or git in --check mode — it only reads and parses).
//
//   --check   (default)  Parse the stdio server, assert every anchor the
//                        refactor needs, report what would change. No writes,
//                        no repo code executed, no git.
//   --apply              Do the refactor + copy the new files + run the
//                        offline test suite + the Onyx offline self-test.
//                        Prints the git commands at the end; runs no git.
//   --commit             --apply, then create branch hackathon/lane-b-try-it
//                        and commit the change locally (NO push).
//   --repo <dir>         Repo checkout (default: current directory).
//   --pkg <dir>          This package directory (default: this script's
//                        parent's parent — i.e. the lane-b work dir).
//   --force              Overwrite target files that already exist.
//
// What the refactor does (mechanical, anchor-checked, aborts on mismatch):
//   1. Extracts TOOLS, the governed state, the helpers, the consts, and
//      handleToolCall from mcp/immaculate-mcp-server.mjs into the new
//      mcp/governed-tools.mjs (exports TOOLS, createGovernedState(options),
//      handleToolCall(state, name, args)). The stdio server becomes a thin
//      entry point: same file, same CLI, same protocol, same exit-0
//      shutdown — the existing spawn-based tests cover it unchanged.
//   2. Adds the gatahub_search tool (13th tool) to TOOLS + its case.
//   3. Copies the new files: mcp/gatahub-search-tool.mjs, server/*,
//      web/try-it.html, web/api.html, scripts/smoke-http-live.mjs,
//      netlify.toml, and this script itself (provenance).
// Behaviour for the stdio server is unchanged by construction: the moved
// code is byte-identical except the factory wrapper, the async signature,
// and the added tool. The test suite proves it.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const argv = process.argv.slice(2);
const opt = (name, fallback = undefined) => {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback;
};
const has = (name) => argv.includes(name);

const repoRoot = path.resolve(opt('--repo', process.cwd()));
const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const pkgRoot = path.resolve(opt('--pkg', path.resolve(scriptDir, '..')));
const APPLY = has('--apply') || has('--commit');
const COMMIT = has('--commit');
const FORCE = has('--force');

const major = Number(process.version.slice(1).split('.')[0]);
if (major < 22) {
  console.error(`Node >= 22 required (have ${process.version})`);
  process.exit(2);
}

function fail(msg) {
  console.error(`ABORT: ${msg}`);
  process.exit(1);
}

function assertOnce(text, needle, label) {
  const first = text.indexOf(needle);
  if (first < 0) fail(`anchor not found: ${label} (${JSON.stringify(needle)})`);
  if (text.indexOf(needle, first + 1) >= 0) fail(`anchor not unique: ${label}`);
  return first;
}

// Match the bracket/brace opened at `openIdx` (which must be [ or {).
function matchClose(text, openIdx) {
  const open = text[openIdx];
  const close = open === '[' ? ']' : '}';
  let depth = 0;
  let inStr = null;
  let escaped = false;
  let inLineComment = false;
  let inBlockComment = false;
  for (let i = openIdx; i < text.length; i++) {
    const ch = text[i];
    const next = text[i + 1];
    if (inLineComment) {
      if (ch === '\n') inLineComment = false;
      continue;
    }
    if (inBlockComment) {
      if (ch === '*' && next === '/') { inBlockComment = false; i += 1; }
      continue;
    }
    if (!inStr && ch === '/' && next === '/') { inLineComment = true; i += 1; continue; }
    if (!inStr && ch === '/' && next === '*') { inBlockComment = true; i += 1; continue; }
    if (inStr) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === inStr) inStr = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') { inStr = ch; continue; }
    if (ch === '[' || ch === '{') depth += 1;
    else if (ch === ']' || ch === '}') {
      depth -= 1;
      if (depth === 0) {
        if (ch !== close) fail(`mismatched closer at ${i}: expected ${close}, got ${ch}`);
        return i;
      }
    }
  }
  fail(`no matching closer for ${open} at ${openIdx}`);
  return -1;
}

function spanOf(text, startIdx, endIdxInclusive) {
  return { start: startIdx, end: endIdxInclusive + 1, text: text.slice(startIdx, endIdxInclusive + 1) };
}

const SERVER = path.join(repoRoot, 'mcp', 'immaculate-mcp-server.mjs');
if (!fs.existsSync(SERVER)) fail(`not a repo checkout (no ${SERVER})`);
const rawSrc = fs.readFileSync(SERVER, 'utf8');
// Repo sources are committed with CRLF: parse on normalized LF, and write
// every file back with the repo's own line endings so the diff stays clean.
const EOL = rawSrc.includes('\r\n') ? '\r\n' : '\n';
const toEol = (s) => s.replace(/\r\n/g, '\n').replace(/\n/g, EOL);
const src = rawSrc.replace(/\r\n/g, '\n');

// ---- Locate the regions to move -------------------------------------------
const toolsOpen = assertOnce(src, 'const TOOLS = [', 'TOOLS array');
const toolsBracket = src.indexOf('[', toolsOpen);
const toolsClose = matchClose(src, toolsBracket);
const toolsSpan = spanOf(src, toolsOpen, toolsClose + (src[toolsClose + 1] === ';' ? 1 : 0));

const fnIdx = assertOnce(src, 'function handleToolCall(name, args = {}) {', 'handleToolCall');
// The signature itself contains `args = {}` — the body brace is the `{`
// AFTER the parameter list's closing paren, not the first `{` in the line.
const fnParen = src.indexOf(') {', fnIdx);
if (fnParen < 0) fail('handleToolCall signature has no ") {" body brace');
const fnBrace = fnParen + 2;
if (src[fnBrace] !== '{') fail('handleToolCall body brace is not where expected');
const fnClose = matchClose(src, fnBrace);
const fnSpan = spanOf(src, fnIdx, fnClose);

const stateIdx = assertOnce(src, 'const state = {', 'governed state');
const stateBrace = src.indexOf('{', stateIdx);
const stateClose = matchClose(src, stateBrace);
const stateSpan = spanOf(src, stateIdx, stateClose + (src[stateClose + 1] === ';' ? 1 : 0));

const helperSpans = [];
for (const name of ['function normVec(v) {', 'function dot(a, b) {', 'function tokenize(text) {', 'function lexicalCoverage(qTerms, docTerms) {']) {
  const i = assertOnce(src, name, `helper ${name}`);
  const b = src.indexOf('{', i);
  helperSpans.push(spanOf(src, i, matchClose(src, b)));
}
const constSpans = [];
for (const line of ['const SCALE = 1_000_000;', 'const QUARANTINE_COS = 0.55;', 'const RRF_K = 60;']) {
  const i = assertOnce(src, line, `const ${line}`);
  constSpans.push({ start: i, end: i + line.length, text: line });
}

// Call-site + loop anchors (must exist exactly once).
assertOnce(src, 'handleToolCall(params?.name, params?.arguments || {})', 'tools/call call-site');
assertOnce(src, "rl.on('line', (line) => {", 'readline loop');

// The four import blocks that move to governed-tools.mjs (exact text).
const IMPORT_BLOCKS = [
  "import {\n  GnoshAssuranceSession,\n  estimateGnoshContextBudget,\n  inspectSkillPreflight,\n  buildGnoshPeersPlanGno,\n} from '../adapters/gnosh-adapter.mjs';",
  "import { UllumiiAssuranceBridge } from '../adapters/ullumii-adapter.mjs';",
  "import {\n  verifyEvidenceBundle,\n  verifyCrossChainCheckpoint,\n  consistencyProof,\n  verifyConsistencyProof,\n  merkleTreeHead,\n  sha256Hex,\n} from '../verifier/verify-evidence.mjs';",
  "import { parseEffectJson, verifyEffect } from '../verifier/verify-effect.mjs';",
];
for (const block of IMPORT_BLOCKS) assertOnce(src, block, `import block ${block.slice(0, 60)}...`);

// ---- Safety: moved code must not reference stdio-only names --------------
const movedText = [toolsSpan.text, fnSpan.text, stateSpan.text, ...helperSpans.map((s) => s.text)].join('\n');
for (const bad of ['readline', 'process.stdout', 'process.stdin', 'SERVER_INFO', 'gracefulShutdown']) {
  if (new RegExp(`\\b${bad}\\b`).test(movedText)) fail(`moved code references stdio-only name ${bad} — manual port needed`);
}
const needsCryptoImport = /\bcrypto\s*\./.test(movedText);

// ---- Safety: nothing left behind may reference moved names ---------------
const spans = [toolsSpan, fnSpan, stateSpan, ...helperSpans, ...constSpans].sort((a, b) => b.start - a.start);
let remainder = src;
for (const s of spans) remainder = remainder.slice(0, s.start) + remainder.slice(s.end);
for (const name of ['TOOLS', 'normVec', 'dot', 'tokenize', 'lexicalCoverage', 'SCALE', 'QUARANTINE_COS', 'RRF_K']) {
  // tools/list still needs TOOLS — via the new import, not the moved array.
  if (name === 'TOOLS') continue;
  if (new RegExp(`\\b${name}\\b`).test(remainder)) fail(`remainder still references moved name ${name}`);
}
if (!/\bTOOLS\b/.test(remainder)) fail('remainder does not reference TOOLS (expected tools/list to use it)');

// ---- Build governed-tools.mjs ----------------------------------------------
let toolsText = toolsSpan.text;
if (!toolsText.trimEnd().endsWith('];')) fail('TOOLS array does not end with ];');
toolsText = toolsText.slice(0, toolsText.lastIndexOf('];')) + '  GATAHUB_TOOL,\n];';
// The transports import TOOLS from governed-tools.mjs, so the array must be
// exported (it is a plain const in the stdio server). Missing this export
// made the first --apply fail all three test files at import time.
if (!toolsText.startsWith('const TOOLS = [')) fail('TOOLS array does not start with const TOOLS = [');
toolsText = toolsText.replace('const TOOLS = [', 'export const TOOLS = [');

let stateText = stateSpan.text;
const envReplacements = [
  ["process.env.IMMACULATE_AGENT_ID || 'immaculate-mcp-familiar'", "(options.agentId ?? process.env.IMMACULATE_AGENT_ID ?? 'immaculate-mcp-familiar')", 2],
  ["process.env.IMMACULATE_PRINCIPAL || 'g1principal000000000000000000000000000000'", "(options.principal ?? process.env.IMMACULATE_PRINCIPAL ?? 'g1principal000000000000000000000000000000')", 2],
  ["process.env.IMMACULATE_CALLER || 'g1operator0000000000000000000000000000000'", "(options.caller ?? process.env.IMMACULATE_CALLER ?? 'g1operator0000000000000000000000000000000')", 2],
  ["process.env.IMMACULATE_SESSION_ID || 'mcp-session-1'", "(options.sessionId ?? process.env.IMMACULATE_SESSION_ID ?? 'mcp-session-1')", 2],
  ["process.env.IMMACULATE_REALM || 'gno.land/r/arobi/assurance'", "(options.realm ?? process.env.IMMACULATE_REALM ?? 'gno.land/r/arobi/assurance')", 2],
  ['Number(process.env.IMMACULATE_MAX_BUDGET_UGNOT || 5000)', 'Number(options.maxBudgetUgnot ?? process.env.IMMACULATE_MAX_BUDGET_UGNOT ?? 5000)', 1],
];
for (const [from, to, count] of envReplacements) {
  const found = stateText.split(from).length - 1;
  if (found !== count) fail(`state env replacement: expected ${count}x ${from}, found ${found}x`);
  stateText = stateText.split(from).join(to);
}
if (!stateText.includes('frameSeq: 0,')) fail('state block has no "frameSeq: 0," anchor');
stateText = stateText.replace('frameSeq: 0,', 'frameSeq: 0,\n  fetchImpl: options.fetchImpl || globalThis.fetch,');
stateText = stateText
  .replace('const state = {', 'export function createGovernedState(options = {}) {\n  return {')
  .replace(/\};\s*$/, '  };\n}');
if (!stateText.startsWith('export function createGovernedState')) fail('state -> factory transform failed');

let fnText = fnSpan.text.replace(
  'function handleToolCall(name, args = {}) {',
  'export async function handleToolCall(state, name, args = {}) {',
);
// Insert the gatahub_search case after the last case block.
const caseRe = /case '([A-Za-z0-9_]+)': \{/g;
let lastCase = null;
let m;
while ((m = caseRe.exec(fnText)) !== null) lastCase = { name: m[1], brace: fnText.indexOf('{', m.index) };
if (!lastCase) fail('no case blocks found in handleToolCall');
const lastCaseEnd = matchClose(fnText, lastCase.brace);
const afterLast = fnText.slice(lastCaseEnd + 1);
// After the last case comes either the switch/function closers, or a
// `default:` label (this server has one: it throws `Unknown MCP tool`).
// The new case goes BEFORE the default, so default stays last.
if (!/^\s*default:/.test(afterLast) && !/^\s*\}\s*\}\s*$/.test(afterLast)) {
  fail(`last case (${lastCase.name}) is not followed by default:/closers — trailing text: ${JSON.stringify(afterLast.slice(0, 120))}`);
}
fnText = fnText.slice(0, lastCaseEnd + 1)
  + "\n    case 'gatahub_search': {\n      return handleGatahubSearch(state, args);\n    }"
  + fnText.slice(lastCaseEnd + 1);

const governedTools = `// Immaculate SDK agent builder — governed MCP tools, shared by transports.
//
// Extracted from mcp/immaculate-mcp-server.mjs by scripts/apply-hackathon-lane-b.mjs
// (Lane B, Gnome Tavern hackathon). The stdio server and the Streamable-HTTP
// transport (server/mcp-http-core.mjs) both import this module, so the tool
// list and the fail-closed policy are identical on every transport.
// The code below is the stdio server's, moved verbatim, except:
//   - the module-level state became createGovernedState(options) so the HTTP
//     transport can mint a FRESH state per request (no cross-user state);
//   - handleToolCall became async (the gatahub_search tool fetches upstream);
//   - the gatahub_search tool was added (13th tool; see
//     mcp/gatahub-search-tool.mjs).

${IMPORT_BLOCKS.join('\n')}
import { GATAHUB_TOOL, handleGatahubSearch } from './gatahub-search-tool.mjs';
${needsCryptoImport ? "import crypto from 'node:crypto';\n" : ''}
${constSpans.map((s) => s.text).join('\n')}

${helperSpans.map((s) => s.text).join('\n\n')}

${toolsText}

${stateText}

${fnText}
`;

// The two transports import TOOLS, createGovernedState, handleToolCall from
// governed-tools.mjs — assert the exports exist in the generated text.
// A parse check alone cannot catch a missing export; that exact bug cost
// a failed --apply (all three test files died at import time).
for (const exp of ['export const TOOLS = [', 'export function createGovernedState(options = {}) {', 'export async function handleToolCall(state, name, args = {}) {']) {
  if (!governedTools.includes(exp)) fail(`generated governed-tools.mjs is missing: ${exp}`);
}
// The recall case writes `crypto` at the end of a line and `.createHash` on
// the next, so the crypto test must allow whitespace between them (the
// adjacent-only regex missed it once and the recall broke at runtime).
if (/\bcrypto\s*\./.test(governedTools) && !governedTools.includes("import crypto from 'node:crypto';")) {
  fail('generated governed-tools.mjs uses crypto but has no node:crypto import');
}

// ---- Build the new stdio entry point ---------------------------------------
let stdio = src;
for (const s of spans) stdio = stdio.slice(0, s.start) + stdio.slice(s.end);
// Replace the first moved import block with the governed-tools import.
stdio = stdio.replace(
  IMPORT_BLOCKS[0],
  "import { TOOLS, createGovernedState, handleToolCall } from './governed-tools.mjs';",
);
// Drop the other three moved import blocks.
for (const block of IMPORT_BLOCKS.slice(1)) stdio = stdio.replace(block, '');
// The state span was removed above; insert the fresh creation after the import.
stdio = stdio.replace(
  "import { TOOLS, createGovernedState, handleToolCall } from './governed-tools.mjs';",
  "import { TOOLS, createGovernedState, handleToolCall } from './governed-tools.mjs';\n\nconst state = createGovernedState();",
);
stdio = stdio.replace(
  'handleToolCall(params?.name, params?.arguments || {})',
  'await handleToolCall(state, params?.name, params?.arguments || {})',
);
stdio = stdio.replace("rl.on('line', (line) => {", "rl.on('line', async (line) => {");
if (/\bcreateGovernedState\(\)/.test(stdio) === false) fail('stdio rewrite lost the state creation');
if (stdio.includes('handleToolCall(params?.name')) fail('stdio rewrite lost the call-site update');

// ---- New files to copy ------------------------------------------------------
const COPIES = [
  ['mcp/gatahub-search-tool.mjs', 'mcp/gatahub-search-tool.mjs'],
  ['server/mcp-http-core.mjs', 'server/mcp-http-core.mjs'],
  ['server/standalone.mjs', 'server/standalone.mjs'],
  ['server/netlify-function.mjs', 'server/netlify-function.mjs'],
  ['server/mcp-http.test.mjs', 'server/mcp-http.test.mjs'],
  ['scripts/smoke-http-live.mjs', 'scripts/smoke-http-live.mjs'],
  ['scripts/apply-hackathon-lane-b.mjs', 'scripts/apply-hackathon-lane-b.mjs'],
  ['web/try-it.html', 'web/try-it.html'],
  ['web/api.html', 'web/api.html'],
  ['netlify.toml', 'netlify.toml'],
];
for (const [from] of COPIES) {
  if (!fs.existsSync(path.join(pkgRoot, from))) fail(`package file missing: ${path.join(pkgRoot, from)}`);
}

console.log(`--check OK: repo=${repoRoot} pkg=${pkgRoot}`);
console.log(`  refactor: TOOLS (12 tools + GATAHUB_TOOL), state -> createGovernedState, handleToolCall -> async(state, name, args), last case was '${lastCase.name}', crypto import needed: ${needsCryptoImport}`);
console.log(`  files to copy: ${COPIES.map(([f]) => f).join(', ')}`);
console.log(`  stdio entry keeps: same file, same CLI, same protocol, exit-0 shutdown`);

// Parse-check the two generated files (node --check parses only — it does
// not execute anything). Catches transform syntax errors before --apply.
{
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lane-b-check-'));
  const genTools = path.join(tmp, 'governed-tools.mjs');
  const genStdio = path.join(tmp, 'immaculate-mcp-server.mjs');
  fs.writeFileSync(genTools, governedTools);
  fs.writeFileSync(genStdio, stdio);
  try {
    execFileSync('node', ['--check', genTools], { stdio: 'pipe' });
    execFileSync('node', ['--check', genStdio], { stdio: 'pipe' });
    console.log('  parse check: generated governed-tools.mjs + stdio entry both parse OK');
  } catch (err) {
    console.error(`  parse check FAILED: ${err.stderr?.toString() || err.message}`);
    fail('generated files do not parse — fix the transform before --apply');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

if (!APPLY) {
  console.log('\nDry run only (--check). Re-run with --apply to write files and run tests (needs the owner go-ahead to run repo code).');
  process.exit(0);
}

console.log('\n--apply: writing files...');
fs.mkdirSync(path.join(repoRoot, 'mcp'), { recursive: true });
fs.mkdirSync(path.join(repoRoot, 'server'), { recursive: true });
fs.mkdirSync(path.join(repoRoot, 'scripts'), { recursive: true });
fs.mkdirSync(path.join(repoRoot, 'web'), { recursive: true });
fs.writeFileSync(path.join(repoRoot, 'mcp', 'governed-tools.mjs'), toEol(governedTools));
fs.writeFileSync(SERVER, toEol(stdio));
for (const [from, to] of COPIES) {
  const dest = path.join(repoRoot, to);
  if (fs.existsSync(dest) && !FORCE) fail(`target already exists (re-run with --force to overwrite): ${dest}`);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.writeFileSync(dest, toEol(fs.readFileSync(path.join(pkgRoot, from), 'utf8')));
  console.log(`  copied ${from} -> ${to}`);
}
console.log('  wrote mcp/governed-tools.mjs + rewrote mcp/immaculate-mcp-server.mjs');

console.log('\n--apply: running offline tests (this executes repo code — owner go-ahead required)...');
try {
  execFileSync('node', ['--test', 'verifier/verify-evidence.test.mjs', 'verifier/verify-effect.test.mjs', 'adapters/adapters.test.mjs', 'mcp/immaculate-mcp-server.test.mjs', 'server/mcp-http.test.mjs'], { cwd: repoRoot, stdio: 'inherit' });
  execFileSync('node', ['scripts/check-onyx-status.mjs', '--offline-self-test'], { cwd: repoRoot, stdio: 'inherit' });
} catch {
  console.error('\nTESTS FAILED — do NOT commit. Inspect the failure, fix, and re-run.');
  process.exit(1);
}
console.log('\nAll offline tests pass.');

const branch = 'hackathon/lane-b-try-it';
console.log('\nGit commands (run from the repo root):');
console.log(`  git checkout -b ${branch}`);
console.log('  git add mcp/governed-tools.mjs mcp/immaculate-mcp-server.mjs mcp/gatahub-search-tool.mjs server/mcp-http-core.mjs server/standalone.mjs server/netlify-function.mjs server/mcp-http.test.mjs scripts/smoke-http-live.mjs scripts/apply-hackathon-lane-b.mjs web/try-it.html web/api.html netlify.toml');
console.log("  git commit -m \"feat(http,try-it): Streamable-HTTP MCP transport, public /api page, gno.land-first try-it, Gatahub discovery\" -m \"Host-agnostic zero-dep transport (same 12 governed tools + gatahub_search = 13). Writes fail-closed, wallet signing off-server, rate-limited, no key. Try-it governs one action on the live Onyx assurance/v2 realm and returns a self-verifying evidence bundle. No on-chain deploy.\"");
console.log(`  git log --oneline -1   # record the SHA`);
console.log(`  git push -u origin ${branch}   # ONLY when the GitHub 429 has cleared`);

if (COMMIT) {
  console.log('\n--commit: creating branch + committing locally (no push)...');
  execFileSync('git', ['checkout', '-b', branch], { cwd: repoRoot, stdio: 'inherit' });
  execFileSync('git', ['add', 'mcp/governed-tools.mjs', 'mcp/immaculate-mcp-server.mjs', 'mcp/gatahub-search-tool.mjs', 'server/mcp-http-core.mjs', 'server/standalone.mjs', 'server/netlify-function.mjs', 'server/mcp-http.test.mjs', 'scripts/smoke-http-live.mjs', 'scripts/apply-hackathon-lane-b.mjs', 'web/try-it.html', 'web/api.html', 'netlify.toml'], { cwd: repoRoot, stdio: 'inherit' });
  execFileSync('git', ['commit', '-m', 'feat(http,try-it): Streamable-HTTP MCP transport, public /api page, gno.land-first try-it, Gatahub discovery', '-m', 'Host-agnostic zero-dep transport (same 12 governed tools + gatahub_search = 13). Writes fail-closed, wallet signing off-server, rate-limited, no key. Try-it governs one action on the live Onyx assurance/v2 realm and returns a self-verifying evidence bundle. No on-chain deploy.'], { cwd: repoRoot, stdio: 'inherit' });
  const sha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoRoot, encoding: 'utf8' }).trim();
  console.log(`\nCommitted locally on ${branch}: ${sha}`);
  console.log(`Push when the 429 clears: git push -u origin ${branch}`);
}

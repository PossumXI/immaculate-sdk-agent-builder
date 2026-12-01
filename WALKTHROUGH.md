# Technical Walkthrough & Independent Reproduction Guide

This guide documents how Gno.land developers, judges, and external evaluators can reproduce every test, deterministic signal benchmark, flat-gas storage curve, and partial-effect proof in **`immaculate-sdk-agent-builder`**, along with the exact live status on the **Gno.land Onyx (`onyx-1`)** testnet and clear scope boundaries.

---

## 1. One-Command Reproduction (Linux, macOS, Windows Git-Bash, or Docker)

No API keys, cloud accounts, or external model endpoints are required:

```bash
# Option A — Host reproduction (clones & builds Gno v1.8.0 if GNO_BIN is unset)
bash scripts/reproduce.sh

# Option B — Hermetic Linux container reproduction
docker build -t immaculate-verify .
docker run --rm immaculate-verify

# Option C — Clean machine: --no-cache build (Gno v1.8.0 compiled from source),
# pinned Node, and the commit/versions/results hash recorded for the record
scripts/reproduce-clean-machine.sh
```

### What `reproduce.sh` Runs & Checks
1. **Zero-dependency Node.js verifiers, harness adapters, & stdio MCP server (`19/19` tests):**
   - `node --test verifier/verify-evidence.test.mjs verifier/verify-effect.test.mjs adapters/adapters.test.mjs mcp/immaculate-mcp-server.test.mjs`
   - Includes replay of a real scrubbed `gnosh.ai` `stream-json` capture (`adapters/fixtures/gnosh-live-stream.ndjson`), RFC 6962 inclusion + `SUBPROOF` consistency verification, tampered-effect rejection, and clean stdio MCP shutdown (`exit 0`).
2. **Gno v1.8.0 Lint, Unit Tests, & Effect-Lifecycle Acceptance Txtars:**
   - `bash scripts/run-gno-tests.sh` (`gno lint` = 0 diagnostics across all packages/realms; unit tests across `p/arobi/signals`, `p/arobi/assurance`, `r/arobi/assurance`, `r/arobi/effects`, and `examples/`).
   - `node scripts/run-effects-txtars.mjs` (runs the 6 end-to-end `testdata/*.txtar` partial-effect scenarios on `gno`, verifying computed closes, single-use `IRREVERSIBLE` human holds, retry idempotence, and read-back compensation).
3. **Pre-Registered Deterministic Benchmarks (`E1–E14`, `27/27` verdicts):**
   - `node experiments/run_experiments.mjs && node experiments/check-verdicts.mjs` (needs a `gno` binary — put it on `PATH` or set `GNO_BIN`/`GNO_SRC`; `scripts/reproduce.sh` sets this up)
   - Confirms bit-exact cross-language RFC 6962 `GOLDEN_ROOT = 0063b52374e4586986e90d50fd5b6cdd3615a94b63d98cd639fa1ee771555443`.
4. **AVL Flat-Gas Anchor Curve (`17.8×` gas reduction at `1,000` anchors):**
   - `node bench/gas/gas-curve.mjs run.log after.json` (re-derives the `523.9M → 29.5M` gas improvement from replacing flat slices with Gno AVL trees and running counters). `run.log` is the `-test.v` output described in `bench/gas/README.md`, which also covers regenerating the `.txtar` it reads.

Both **Ubuntu (`gno-tests`)** and **Windows (`gno-tests-windows`)** GitHub Actions jobs run this exact pipeline on every push and pull request (`.github/workflows/verify.yml`).

---

## 2. Live Gno.land Onyx (`onyx-1`) Deployment Status

Onyx (`onyx-1`) places newly uploaded packages/realms that depend on cross-package imports or realm state into its `inert` approval queue (`vm/qinertpaths`) until an Onyx network approver executes `gnokey maketx enablepkg`.

You can inspect live `onyx-1` block height, active package files, and `vm/qinertpaths` status at any time with:

```bash
node scripts/check-onyx-status.mjs --offline-self-test
node scripts/check-onyx-status.mjs --namespace g1jkstuy23a8e44jvdjajc5gjjry9vwevmkvmdak
```

### Verified on-chain state (checked 2026-11-28 00:23 UTC)
- `gno.land/p/g1jkstuy23a8e44jvdjajc5gjjry9vwevmkvmdak/signals/v2`: `ACTIVE` (package, deployed at height 1,450,918): https://onyx.testnets.gno.land/p/g1jkstuy23a8e44jvdjajc5gjjry9vwevmkvmdak/signals/v2
- `gno.land/p/g1jkstuy23a8e44jvdjajc5gjjry9vwevmkvmdak/assurance/v2`: `ACTIVE` (package, deployed at height 1,450,922): https://onyx.testnets.gno.land/p/g1jkstuy23a8e44jvdjajc5gjjry9vwevmkvmdak/assurance/v2
- `gno.land/r/g1jkstuy23a8e44jvdjajc5gjjry9vwevmkvmdak/assurance/v2`: `ACTIVE` (realm, deployed at height 1,450,924): https://onyx.testnets.gno.land/r/g1jkstuy23a8e44jvdjajc5gjjry9vwevmkvmdak/assurance/v2
- `gno.land/r/g1jkstuy23a8e44jvdjajc5gjjry9vwevmkvmdak/effects/v2`: `ACTIVE` (realm, deployed at height 1,450,926): https://onyx.testnets.gno.land/r/g1jkstuy23a8e44jvdjajc5gjjry9vwevmkvmdak/effects/v2
- The first submission (the 2026-11-23 code, unversioned paths) stays live under an earlier namespace. A Gno path is
  immutable once submitted, so the current code is the `/v2` set above (`scripts/deploy-onyx.sh`).

### Rendering the live realms (`vm/qrender`)

`vm/qrender` works on Onyx. Its input data must be `<realm path>:<render path>`, and the `:` is required even for the
home page:

```bash
gnokey query vm/qrender --data "gno.land/r/g1jkstuy23a8e44jvdjajc5gjjry9vwevmkvmdak/assurance/v2:" \
  --remote https://rpc.onyx.testnets.gno.land
gnokey query vm/qrender --data "gno.land/r/g1jkstuy23a8e44jvdjajc5gjjry9vwevmkvmdak/assurance/v2:agent/arobi-demo-agent" \
  --remote https://rpc.onyx.testnets.gno.land
```

The earlier note here said `vm/qrender` panics the Onyx node. Both cases traced to the query's shape, not to the
realms. Gno v1.8.0 (`gno.land/pkg/sdk/vm/handler.go`) panics on a malformed query instead of returning an error, and
the node answers `std.InternalError`:

| Query | Node | Why |
| --- | --- | --- |
| `vm/qrender`, data `gno.land/r/…/assurance/v2:` | renders | the documented shape |
| `vm/qrender`, data `gno.land/r/…/assurance/v2` (no `:`) | `std.InternalError` | `panic("expected <pkgpath>:<path> syntax in query input data")`, handler.go:207 |
| `/vm/qrender` or `/vm/qfile` (leading slash) | `std.InternalError` | the endpoint lookup fails and `Query` panics `"should not happen"`, handler.go:145 |
| `vm/qrender`, data `gno.land/p/…:` (a package) | `vm.NoRenderDeclError` | only realms declare `Render` |

`scripts/check-onyx-status.mjs` now renders the home page of every `ACTIVE` realm with the right shape, and exits
non-zero if one fails. Its query helpers refuse both malformed shapes (`--offline-self-test` covers them).
Checked 2026-11-30, block 1,514,634: `r/assurance/v2` and `r/effects/v2` under `g1jkstuy…`, and the 11-23 `r/assurance`
under `g1jdc6…`, all render.

### Pinning the deployed source to a commit

A rendered page shows the realm runs; the source pin shows which commit it runs. `vm/qfile` returns each file, and
`scripts/check-onyx-source.mjs` diffs it against a commit, rewriting the deployed namespace back to `arobi`, folding
CRLF, and ignoring the deployment's `[addpkg]` metadata block.

```bash
node scripts/check-onyx-status.mjs --namespace g1jkstuy23a8e44jvdjajc5gjjry9vwevmkvmdak
node scripts/check-onyx-source.mjs --namespace g1jkstuy23a8e44jvdjajc5gjjry9vwevmkvmdak \
                                  --commit <sha> --suffix /v2
```

Checked 2026-11-29: all 14 on-chain files (`r/assurance` + `p/assurance`) are byte-identical to `7ecbfa4`, the
2026-11-23 submission. The ABCI query path is `vm/qfile`, with no leading slash.

The v1 commands (2026-11-23 submission) that produced that check:

```bash
node scripts/check-onyx-status.mjs --namespace g1jdc6h96he7wf7xfycu6u7wqhv5j762qtxu5k5t
node scripts/check-onyx-source.mjs --namespace g1jdc6h96he7wf7xfycu6u7wqhv5j762qtxu5k5t \
                                  --commit 7ecbfa4e076f71f284a547487e1fab70eb494454
```


The `/v2` set under `g1jkstuy23a8e44jvdjajc5gjjry9vwevmkvmdak` is `ACTIVE` (block 1,488,491). All 17 of its files match
the current `main` with `--suffix /v2`, which undoes the `deploy-onyx.sh` path rewrites.

---

## 3. Scope, Attribution, & Product Boundaries

To keep evaluation crisp for Gno developers, judges, and auditors:

1. **First-Party Benchmark Attribution:** The public dataset and interactive viewer at `huggingface.co/datasets/TruLumecreator/immaculate-agent-gno-benchmarks` and `huggingface.co/spaces/TruLumecreator/immaculate-agent-gno-benchmarks` are published by Arobi's founder (`TruLumecreator`) so anyone can inspect raw outputs and re-run scorers; they are first-party reproducible artifacts, not an independent third-party audit.
2. **Software Agent SDK vs. Robot Assurance Passport:** `immaculate-sdk-agent-builder` is an open-source (MIT) **software-agent governance and cryptographic evidence SDK in Gno** (for DeFi agents, coding harnesses like `gnosh.ai` and `Ullumii`, and multi-agent workflows). It is distinct from Arobi's **Robot Assurance Passport** (an R&D hardware/robotics release-evidence system under separate development) — they share RFC 6962 cryptographic principles, but this repository makes zero claims of physical robotics qualification or safety certification.
3. **3-Month & 6-Month Gnome Tavern Roadmap:**
   - **Month 1–3:** Complete `onyx-1` `/v2` `enablepkg` activation (`assurance/v2` + `effects/v2`), publish standalone Gno package imports for external Gno DeFi/DAO realms, and expand live cross-harness `gnosh.ai` ↔ `Ullumii` ↔ `arobi-whisper` multi-agent sessions.
   - **Month 3–6:** Ship Gno.land mainnet realms upon mainnet launch, add multi-approver threshold governance for `IRREVERSIBLE` effects in `r/arobi/effects`, and onboard external Gno builder integrations.

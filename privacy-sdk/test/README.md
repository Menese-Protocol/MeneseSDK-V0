# The SDK's tests

Install once from `privacy-sdk/`: `npm install` (the SDK's dependencies and the test tools in
`package.json`; nothing here is needed by an app).

## Unit tests

```
npm test
```

| File | What it checks |
|---|---|
| `unit/poolInterface.test.ts` | which bindings a published interface calls for; the pool actor keeps its id and exposes both interfaces' methods |
| `unit/declarations.test.ts` | the bindings are the recorded files; the hardening bindings take `nat64` where the release changed `nat`, and carry `work`; each set against the interface it was made from; the receive release publishes every hardening method with the same type |
| `unit/proofWork.test.ts` | the gate's argument digests, work hashes, leading-zero counts and solutions against values the ledger's own `ProofGate.mo` computed (`fixtures/proof-gate-oracle.json`) |
| `unit/proofWork.gate.test.ts` | the send path on a hardening pool: no work at difficulty 0, work that meets the difficulty above it, exactly one resend after `REJECT:work` or an ingress refusal, and none after any other answer |
| `../src/engine/plan.test.ts` | the action planner |

## Planted faults

```
npm run test:planted
```

Copies `src/`, plants one fault per copy, and requires the named test to fail for each: the interface
classifier's two patterns swapped, one hardening declaration put back to `nat`, one field left out of the
transfer digest, and a resend allowed after an answer other than `REJECT:work` or an ingress refusal. The
unedited copy runs first and must pass.

## PocketIC acceptance

```
POOL_LIVE_WASM=… POOL_H_WASM=… DIRECTORY_WASM=… TREE_ORACLE_WASM=… TREE_ORACLE_SHA256=… KEYS=… LOG_DIR=… \
  npm run test:pocketic
```

Runs this SDK, as an app runs it, against the real modules on PocketIC through its HTTP gateway:

1. The ICP pool at the module it ran before the hardening release (`df8453a9…`), set up as the mainnet
   ICP pool is; open, sync, deposit, private send, claimable send and claim, receipt checks and
   withdrawal, with exact balances and the pool's books after each step (the pool's ICP = custody =
   value + revenue). Then the pool is upgraded to the hardening release (`96eaf303…`, as MPV proposal 8
   did) under the open sessions, and the same steps run again in them. With `POOL_RECEIVE_WASM`
   (`01691ae5…`) they run a third time on the receive release; with `POOL_CHECKPOINTS_WASM` as well
   (`c90ee206…`), a fourth time on the tree checkpoint release. There the pool's first checkpoint is
   checked against the chain with the SDK's own prover, and an account made after it sends from its
   first device (the whole log, no birthday yet) and from a second device whose copy of the log starts
   at the checkpoint.
2. The release before this one (`c87fa72`, extracted from this repository's history) as the control: it
   passes on the module before the hardening release and fails at sync on the hardening release.
3. A pool that publishes an interface the SDK does not know: refused before any call to the pool or the
   ICP ledger.
4. With the gate's difficulty raised to 10 bits: deposit, private send and withdrawal carry work that
   meets it; with the gate's epoch moved between the read and the call, exactly one resend is made and
   accepted; a deposit without work, in the earlier release's encoding, is refused at ingress and nothing
   moves.

| Variable | What |
|---|---|
| `POOL_LIVE_WASM` | the ICP pool's module before the hardening release (`.wasm`, SHA-256 `df8453a9…`) |
| `POOL_H_WASM` | the hardening release for the ICP pool (`.wasm.gz`, `96eaf303…`) |
| `POOL_RECEIVE_WASM` | optional: the receive release for the ICP pool (`.wasm.gz`, `01691ae5…`) |
| `POOL_CHECKPOINTS_WASM` | optional, with `POOL_RECEIVE_WASM`: the tree checkpoint release for the ICP pool (`.wasm.gz`, `c90ee206…`) |
| `DIRECTORY_WASM` | the shielded directory (`.wasm`, `b052e46a…`) |
| `TREE_ORACLE_WASM`, `TREE_ORACLE_SHA256` | the tree oracle of the shielded-ledger release, and its hash from that release's `SHA256SUMS` |
| `KEYS` | the proving keyset (`transfer_vk.hex`, `deposit_vk.hex` and the proving keys) |
| `LIVE_READS` | optional: anonymous `dfx` reads of the mainnet ICP pool (`atomicity_status.txt`, `tree_frontier_status.txt`, `get_note_shape.txt`, `claim_status.txt`, `verifying_key_anchor.txt`, `protocol_fee_status.txt`, `forged_proof_guard_status.txt`) that the set-up pool must match |
| `LOG_DIR` | where `acceptance.log` is written |
| `PIC_START_MAX`, `PIC_DANGER` | optional: start PocketIC only while the cgroup runs fewer threads than this, and stop it at that many |

The three pool modules are built reproducibly from
[Menese-Protocol/Menese-Private-Swaps](https://github.com/Menese-Protocol/Menese-Private-Swaps): its
`MODULE-HASHES.txt` lists `df8453a9…` (`upstream-icp.wasm`), `96eaf303…` (`hardening-icp.wasm.gz`) and
`01691ae5…` (`receive-icp.wasm.gz`), and `verify-build.sh` rebuilds them.

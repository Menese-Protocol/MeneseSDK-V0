# Changelog

## 1.1.0

Works with the shielded ledger's hardening release (MPV proposals 8 and 9) and its receive release
(MPV proposals 12 and 13), and with the release before them.

**Update from any earlier release.** Since 29 Nov 2026, 05:41 UTC, the ICP pool
(`3pwrb-oiaaa-aaaao-bbqba-cai`) runs the hardening release. Two reads that sync needs,
`claim_envelopes` and `detection_stream`, now take `nat64` where earlier releases of this SDK send
`nat`. The pool refuses those calls while decoding them, so an app on an earlier release cannot sync:
it shows no balance and finds no incoming payment. Nothing is moved or put at risk: notes stay on the
ledger, their keys come from the user's identity, and this release spends them as before.

- **The pool's interface is read, not assumed.** The client reads the interface the pool publishes
  (its `candid:service` metadata, read through `read_state` and certified by the subnet) and encodes
  every call for it: the interface before the hardening release, or the hardening release's. A pool
  upgraded while an app is open is read again after the first call it refuses while decoding. An
  interface the client does not know is refused before any call is made (`src/zk/poolInterface.js`).
- **The proof gate's work.** The hardening release checks a deposit or private send sent without
  cycles only if it carries work once forged proofs have failed on the free path. The client reads
  the gate (`forged_proof_guard_status`) before each deposit, private send, claim and move out,
  attaches no work while the difficulty is 0, and computes it when the difficulty is higher
  (`src/zk/proofWork.js`, byte for byte with the ledger's `ProofGate.mo`). A call is sent a second
  time only when the pool's answer shows the first one never ran (the gate moved between the read and
  the call, or the ledger's ingress filter refused it), and then only once.
- **The hardening release's bindings** are in `src/zk/declarations/zk_ledger_h.did.js`, generated with
  `didc bind -t js` (didc 0.5.4) from `zk_ledger_h.did`, the interface the hardening modules publish.
  `src/zk/declarations/SHA256SUMS` records both, and the earlier bindings.
- **New dependency:** `@noble/hashes@^1.8.0` (SHA-256 for the work), already installed with
  `@dfinity/agent` 3.4.
- **Tests:** `npm test` (unit tests: interface choice, bindings, the gate's digests and work against the
  ledger's own values, the resend rule), `npm run test:pocketic` (the SDK against the real modules on
  PocketIC: the pool before and after the hardening upgrade in the same sessions, the earlier release as
  a control, an unknown interface, work at a raised difficulty) and `npm run test:planted` (faults each
  named test must catch). See [`test/README.md`](./test/README.md).

## Earlier releases

Earlier releases carried no version number: `c87fa72` (payment references, order ids, the shop inbox and
receipts), `168ad55` (agent skill file) and `50d540c` (private ICP balances). They work only with the
ledger as it was before the hardening release.

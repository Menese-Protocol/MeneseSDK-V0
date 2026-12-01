# Privacy SDK

Private ICP balances for any app on the Internet Computer. Your users can move ICP into a private
balance, send it privately, send a payment someone can claim later, and move it back out. Proofs
are made in the user's browser; keys and notes never leave it.

The SDK talks to the live shielded ledger. Its source, the trusted-setup ceremony and the full
ceremony record are public in
[Menese-Protocol/Shielded-Ledger-Hivemind](https://github.com/Menese-Protocol/Shielded-Ledger-Hivemind).

| Canister | ID |
|---|---|
| shielded ledger | `3pwrb-oiaaa-aaaao-bbqba-cai` |
| shielded directory | `3gv25-yaaaa-aaaao-bbqaq-cai` |
| token (ICP) | `ryjl3-tyaaa-aaaaa-aaaba-cai` |

## Fees

The ledger charges the same fees to every app that uses it:

| Action | Fee |
|---|---|
| make private (shield) | free (only the ICP ledger's own fees) |
| private send | 0.1 ICP |
| claimable payment | 0.3 ICP in total, paid by the sender (it is two private transfers, plus the recipient's claim) |
| move out (unshield) | ICP network fee + 0.3% of the amount |

`engine.quote(...)` returns the exact cost of an action before the user confirms it.

## The ledger's proof gate

Since the hardening release (MPV proposals 8 and 9, 29 Nov 2026), the ledger guards the proof checks it
makes for free. While no forged proof fails, a deposit or private send needs nothing more than its proof.
When forged proofs fail, the ledger asks each new deposit and private send to carry a small proof of
work: a counter whose SHA-256 hash, together with the call and the gate's current count of failures, has
a given number of leading zero bits. The difficulty starts at 0 and rises one bit for every 4 failures in
a minute, up to 24 bits (about 16.8 million hashes on average at 24 bits); it falls one bit for each quiet minute.

The engine reads the gate before each action and does the work itself, so an app has nothing to add. If
the ledger has spent its allowance of failed checks for the current minute, the action stops before
anything is sent, with the message `The pool is refusing free proofs for the rest of this minute after
failed ones; try again in a minute.`

Earlier releases of this SDK cannot sync with the ledger since that upgrade: see
[`CHANGELOG.md`](./CHANGELOG.md).

## What is in this folder

| Path | What it does |
|---|---|
| `src/engine/core.ts` | `PrivateEngine`: the high-level API, with progress reporting and fee quotes |
| `src/engine/plan.ts` | plans the steps an action needs (each transfer spends two notes, so small top-ups and merges are added and quoted up front) |
| `src/types.ts` | data types (progress, fees, quotes, activity) and ICP amount helpers |
| `src/enabled.ts` | one anonymous query: has this principal turned on private balance? |
| `src/receipt.ts` | `verifyReceipt`: checks a payment receipt with anonymous reads and no keys |
| `src/node.js` | the same engine in Node, for a shop's server: worker threads, wasm and keys from disk, cache in files |
| `src/mainnet.ts` | the mainnet network settings |
| `src/zk/` | the client underneath: notes, proofs, transfers, claim envelopes, key loading |
| `src/zk/poolInterface.js` | reads the interface the ledger publishes (certified) and encodes each call for it |
| `src/zk/proofWork.js` | the work a deposit or private send carries when the ledger's proof gate asks for it |
| `src/zk/declarations/` | the ledger's bindings (before and since the hardening release), the interface they were generated from, and their SHA-256 |
| `src/zk/prover-pkg/` | the prover, compiled to wasm from `demo-frontend/prover-wasm` in the ledger repository |
| `claim-scan-wasm/` | source of the claim scanner (`src/zk/claim-scan-pkg/` is its wasm build) |
| `tools/split-zk-keys.mjs` | prepares the proving keys for your app to serve |
| `tools/build-wasm.sh` | rebuilds both wasm modules from source, byte for byte |
| `CLAIMABLE-PAYMENTS.md` | how claimable payments work: envelopes, claiming, taking back, finding a payment |
| `PAYMENTS.md` | payment references, order ids, the shop inbox and receipts |
| `examples/shop-inbox/` | a Node shop that marks orders paid as their payments arrive |
| `test/` | the SDK's own tests: unit tests, the PocketIC acceptance against the real modules, planted faults |
| `CHANGELOG.md` | what changed in each release |

## Install

```
npm install @dfinity/agent@^3.4.3 @dfinity/principal@^3.4.3 @dfinity/identity@^3.4.3 \
    @dfinity/auth-client@^3.4.3 @dfinity/candid@^3.4.3 @dfinity/vetkeys@^0.4.0 tweetnacl@^1.0.3 \
    @noble/hashes@^1.8.0
```

Copy `src/` into your app. The workers are ES modules, so your bundler must support
`new Worker(new URL(...), { type: "module" })` (Vite does). In a new Vite TypeScript project, set
`"erasableSyntaxOnly": false` and `"noImplicitAny": false` in `tsconfig.app.json`, because `src/zk/` is
plain JavaScript.

Using an AI coding agent? Give it [`SKILL.md`](./SKILL.md): it covers the whole setup step by step.

## Serve the proving keys

Proofs need the ceremony's proving keys (8.9 MB). Take them from `ceremony-launch-p14/final/` in
the ledger repository and split them for serving:

```
node tools/split-zk-keys.mjs <ledger repo>/ceremony-launch-p14/final public/zk-keys
```

The script checks every file against the ceremony manifest. The client checks them again before
use, against the manifest and against the verifying keys the ledger certifies on chain, so a
changed key file is refused rather than used.

## Use it

```ts
import { PrivateEngine } from "./engine/core";
import { mainnet } from "./mainnet";

const engine = new PrivateEngine(
  mainnet("/zk-keys"),
  identity, // the user's signed-in identity (e.g. from @dfinity/auth-client)
  () => new Worker(new URL("./zk/prover-worker.js", import.meta.url), { type: "module" }),
  () => new Worker(new URL("./zk/claim-scan-worker.js", import.meta.url), { type: "module" }),
);

await engine.open();              // derive this account's keys (vetKeys)
await engine.enable();            // once per account: publish its private address
const lastSeen = await engine.lastSeen(); // what this device saw last time, no network call (or null)
const snapshot = await engine.sync();

await engine.makePrivate(100_000_000n, onProgress);                  // 1 ICP in
const quote = await engine.quote("send", 50_000_000n, recipient);    // exact cost first
await engine.sendPrivately(recipient, 50_000_000n, onProgress);      // 0.5 ICP, private
await engine.moveOut(25_000_000n, onProgress);                       // back to public ICP
```

`sendPrivately` to a principal that has not turned on private balance sends a claimable payment:
the recipient finds it after signing in (`snapshot.incoming`) and calls `engine.claim(id)`; until
then the sender can take it back with `engine.takeBack(id)`. Payments never expire. How it works
is described in [CLAIMABLE-PAYMENTS.md](./CLAIMABLE-PAYMENTS.md).

`onProgress` receives each step (`keys`, `prepare`, `approve`, `prove`, `submit`, `confirm`) with
real progress, so you can show the user where the action is.

## Accept payments in a shop

1. **Checkout.** The customer pays with the order id; it is sealed so only the shop can read it,
   and bound to the payment so nobody can change it later:
   ```ts
   const { reference } = await engine.sendPrivately(shop, price, onProgress, { orderId: "ORD-10023" });
   ```
   Every payment returns a `reference` (`48213-0-7`, or `6-1-9` for a claimable payment) with a
   check digit. It shows no amount and opens nothing, so it can go in an email or a chat.
2. **Inbox.** The shop runs its own engine with its own identity, in the browser or on its server
   (`createNodeEngine` in `src/node.js`), and turns on private balance once with `enable()`.
   `snapshot.received` lists each payment with its `reference`, `amountE8s`, `orderId`,
   `receivedAt` and `status`; `engine.onPayment(listener)` fires once per payment when it is in the
   shop's private balance.
3. **Release the order** when the payment's `status` is `"paid"` and its amount covers the price.
   A `"claimable"` payment (sent before the shop turned on private balance) is claimed with
   `engine.claim(claimId)` first; until then the payer can still take it back.
4. **Receipt for disputes.** `engine.receipt(reference)` (payer or shop) exports that one
   payment's opening as JSON. `verifyReceipt(receipt)` checks it for anyone, with anonymous reads
   and no keys: amount, principal paid, order id and reference must all match the ledger. It
   reveals that payment and nothing else.

[`examples/shop-inbox`](./examples/shop-inbox) does all four in Node. How it works:
[PAYMENTS.md](./PAYMENTS.md).

## Rebuild the wasm yourself

The two wasm modules are reproducible builds. With rustc 1.95.0, wasm-pack 0.13.1 and wasm-opt 123:

```
git clone https://github.com/Menese-Protocol/Shielded-Ledger-Hivemind.git
tools/build-wasm.sh Shielded-Ledger-Hivemind
```

The script stages the sources at `/src` (set `PRIVACY_SDK_CANONICAL_SRC` to change it; the path is
part of the hash) and prints:

```
69b377d56c8b4163f84464ca72b6cfb851957193901f71b01101ba3ea32cb37d  src/zk/prover-pkg/pool_prover_wasm_bg.wasm
83d00feeca0ac3a3d8a5cf24c989de2ce1aae85582d83897d86ce12f44d86b98  src/zk/claim-scan-pkg/claim_scan_wasm_bg.wasm
```

## Run the tests

```
npm install
npm test                 # unit tests
npm run test:planted     # each planted fault must be caught by its named test
npm run test:pocketic    # the real modules on PocketIC; see test/README.md for the modules it needs
```

## What the client does for privacy

- Private transfers are sent from a fresh one-time identity each time, so the network does not see
  which user made them.
- Address lookups and ledger reads are made anonymously.
- Only "make private" and "move out" are signed by the user's own principal, because they move
  public ICP, which the ICP ledger shows anyway.
- Notes and activity stored in the browser are encrypted with a key derived from the user's vetKey.
- The client refuses to prove against a ledger whose verifying keys are not frozen.

## What a new device reads

Proofs need the root of the note tree and the path of each note spent, and the spent set needs every
nullifier. The client reads the note log whole for them, on purpose: asking for one position would tell
whoever answers which note the client cares about.

A pool on the tree checkpoint release (`note_tree_checkpoint`: the tree's frontier for each page of 512
notes) lets the engine start its copy of the log at the account's birthday instead of at the first page.
The note scan already reads from the birthday, and every note the account owns, and every spend of one,
is at or after it. The engine takes the pool's checkpoint whose tree holds at most that many notes, reads
from that checkpoint's page to the tip, and proves from the checkpoint and the leaves after it
(`src/zk/logCopy.js`). It uses a checkpoint only when the root that checkpoint gives with those leaves
equals the root the chain's latest block records; otherwise, or on a pool without checkpoints, it reads
the whole log.

- An account's first device has no birthday yet (the directory holds none until its first scan), so it
  reads the whole log; a later device recovers the birthday and starts at the checkpoint for it.
- A claimable payment sent before the account's birthday lowers the copy to the first page, not to the
  payment's page: the claim search reads every envelope, and a read starting at the payment's page
  would point at it.
- `engine.logStart` is the first note position the copy holds for proofs: 0 for the whole log.

## What a return visit reads

For an account with vetKey custody, the engine keeps on the device, sealed under the account's cache key
and bound to the pool and host: the notes found at the last sync, where the payment search got to and what
it found, and its copy of the note log in full pages of 512 records. A return visit reads the last stored
page again from the chain and uses the stored copy only if that page is the chain's; it then reads only
the records after it. The payment search checks the last envelope it searched and reads only the envelopes
after it. Anything that does not match is dropped and read again from the chain. Nothing is kept for an
account with any other custody.

## License

MIT, see [LICENSE](../LICENSE).

// Planted faults: each is one exact edit to a copy of src/ (with test/ beside it), and each must be caught by the named unit test
// (that test fails, the run fails). The unedited copy runs first as the control and must pass in full.
//
//   node test/planted-faults.mjs
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const FAULTS = [
  {
    id: "sent-payment-copy-not-awaited",
    what: "a sender's claimable payment rebuilt without awaiting the copy's lookup",
    file: "zk/claims.js",
    from: "    const block = await blocks.get(change.position - 1);",
    to: "    const block = blocks.get(change.position - 1);",
    caughtBy: ["pendingFromMemos with the engine's copy of the log > finds the same payment as from the log read directly, both parts"],
  },
  {
    id: "found-payment-copy-not-awaited",
    what: "a found payment rebuilt without awaiting the copy's lookup",
    file: "zk/claims.js",
    from: "    const block = await blocks.get(position); // the copy may read it back from the device",
    to: "    const block = blocks.get(position);",
    caughtBy: ["pendingFromMemos with the engine's copy of the log > a payment found in the claim log is rebuilt the same from the copy as from the log read directly"],
  },
  {
    id: "claims-saved-for-any-pool",
    what: "the payment search saved on the device is used for any pool",
    file: "zk/claims.js",
    from: "  if (record.canisterId !== CANISTERS.zk_ledger || record.host !== HOST) return null;",
    to: "",
    caughtBy: ["the search kept on this device > is nothing under another key, for another pool, or damaged; an account without vetKey custody saves nothing"],
  },
  {
    id: "last-seen-for-any-pool",
    what: "the last balance seen is read from another pool's saved notes",
    file: "zk/wallet.js",
    from: "    if (record.canisterId !== CANISTERS.zk_ledger || record.host !== HOST || !Array.isArray(record.notes)) return null;\n    return { notes: record.notes.map(deserializeNote), cursor: record.cursor };",
    to: "    if (!Array.isArray(record.notes)) return null;\n    return { notes: record.notes.map(deserializeNote), cursor: record.cursor };",
    caughtBy: ["the last balance seen, and filing the birthday > the notes saved at the last sync are read with no network call"],
  },
  {
    id: "birthday-filing-awaited",
    what: "the sync waits for the birthday filing even when asked not to",
    file: "zk/wallet.js",
    from: "  const publish = (b) => (publishInBackground ? void publishBirthday(actors, account, b) : publishBirthday(actors, account, b));",
    to: "  const publish = (b) => publishBirthday(actors, account, b);",
    caughtBy: ["the last balance seen, and filing the birthday > the sync returns its notes while the birthday is still being filed, and files it"],
  },
  {
    id: "payment-search-after-notes",
    what: "the payment search starts only after the notes are read",
    file: "engine/core.ts",
    from: "    const claimSearch = this.searchClaims(store, onScan);",
    to: "    const claimSearch = new Promise((r) => setTimeout(r, 20)).then(() => this.searchClaims(store, onScan));",
    caughtBy: ["the payment search on a return visit > the search starts while the notes are still being read"],
  },
  {
    id: "payment-search-not-saved",
    what: "where the payment search got to is not saved on the device",
    file: "engine/core.ts",
    from: "    void C.saveClaimsCache(this.actors, this.account, { cursor: this.claimsCursor, claims: this.claimsFound, lastHash: this.claimsLastHash }, store).catch(() => undefined);",
    to: "",
    caughtBy: ["the payment search on a return visit > goes on from the search saved on this device, checked where it was left, and saves where it got to"],
  },
  {
    id: "log-copy-never-stored-late",
    what: "a copy read before the account was known is never stored",
    file: "zk/logCopy.js",
    from: "else if (p) flush();",
    to: "else if (p) undefined;",
    caughtBy: ["the log copy kept on the device > an account not known yet at the first read: what was read is kept, and stored once the account is known"],
  },
  {
    id: "low-order-key-not-handed-back",
    what: "a key Web Crypto refuses (low order) gets no box key instead of tweetnacl's",
    file: "zk/x25519.js",
    from: "    } catch {\n      out[i] = nacl.box.before(ephPks[i], sk);\n    }",
    to: "    } catch {\n      out[i] = new Uint8Array(32);\n    }",
    caughtBy: ["box keys by Web Crypto equal tweetnacl's > for random keys, and for every low-order and non-canonical public key"],
  },
  {
    id: "classifier-swapped",
    what: "the classifier's two patterns swapped",
    file: "zk/poolInterface.js",
    from: "  if (HARDENING_SIG.test(text)) return HARDENING;\n  if (LIVE_SIG.test(text)) return LIVE;",
    to: "  if (HARDENING_SIG.test(text)) return LIVE;\n  if (LIVE_SIG.test(text)) return HARDENING;",
    caughtBy: ["classifyCandid > today's pools → the live bindings", "classifyCandid > the hardening release → its bindings"],
  },
  {
    id: "h-declaration-nat",
    what: "one hardening declaration put back to nat (detection_stream)",
    file: "zk/declarations/zk_ledger_h.did.js",
    from: "'detection_stream' : IDL.Func(\n        [IDL.Nat64, IDL.Nat64],",
    to: "'detection_stream' : IDL.Func(\n        [IDL.Nat, IDL.Nat],",
    caughtBy: [
      "pool bindings > the hardening bindings and their source are the recorded files",
      "pool bindings > the hardening bindings take nat64 where the release changed nat, and the live bindings take nat",
    ],
  },
  {
    id: "digest-field-left-out",
    what: "one field left out of the transfer digest (v_pub_out)",
    file: "zk/proofWork.js",
    from: "  w.u64(a.fee).u64(a.v_pub_out);",
    to: "  w.u64(a.fee);",
    caughtBy: ["proof gate: the pool's own answers > transfer digests (no recipient, recipient without and with subaccount, envelope present and absent)"],
  },
  {
    id: "resend-after-other-answer",
    what: "the resend allowed after an answer other than REJECT:work or an inspect refusal",
    file: "zk/proofWork.js",
    from: "    if (attempt === 0 && workRefused(res)) continue;",
    to: "    if (attempt === 0 && res?.outcome !== \"ACCEPT\") continue;",
    caughtBy: ["sendWithWork on a hardening pool > REJECT:pairing-check: returned as it is, never sent again"],
  },
  {
    id: "checkpoint-unchecked",
    what: "a checkpoint used without its root check",
    file: "zk/logCopy.js",
    from: "      return rootFrom({ start: s, leaves: leaves.slice(s.next_index - base()) }) === lastRoot;",
    to: "      return rootFrom({ start: s, leaves: leaves.slice(s.next_index - base()) }) !== null;",
    caughtBy: ["the log copy from a tree checkpoint > a checkpoint whose frontier does not give the chain's root is not used: the whole log is read"],
  },
  {
    id: "checkpoint-page-of-next",
    what: "the copy read from the checkpoint's next note's page, not its last note's",
    file: "zk/logCopy.js",
    from: "Math.floor((start.next_index - 1) / BLOCKS_PER_PAGE)",
    to: "Math.floor(start.next_index / BLOCKS_PER_PAGE)",
    caughtBy: ["the log copy from a tree checkpoint > a checkpoint at the first note of its page is checked from the page before (its last note's block)"],
  },
  {
    id: "checkpoint-no-descent",
    what: "a checkpoint above the birthday taken as it is",
    file: "zk/logCopy.js",
    from: "      if (c === null || c.next_index <= position) return c;",
    to: "      if (c === null || c.next_index > 0) return c;",
    caughtBy: ["the log copy from a tree checkpoint > a birthday before its page's first commit takes the checkpoint below (each query names a page the reads show)"],
  },
  {
    id: "lower-not-to-zero",
    what: "a lower position left at the copy's start",
    file: "zk/logCopy.js",
    from: "    if (floor !== null && floor < origin()) await lower({ actor, position: floor });",
    to: "    if (floor !== null && floor < 0) await lower({ actor, position: floor });",
    caughtBy: ["the log copy from a tree checkpoint > covering a lower position reads only the pages below the copy, to the checkpoint for it", "spendTree > a note below the copy's start lowers it to the first page, not to the note's page"],
  },
  {
    id: "prepend-no-spent-at",
    what: "spends below the copy not placed at their positions",
    file: "zk/logCopy.js",
    from: "          spentAt.set(nf, r.position);\n",
    to: "",
    caughtBy: ["the log copy from a tree checkpoint > covering a lower position reads only the pages below the copy, to the checkpoint for it"],
  },
  {
    id: "spend-relative-positions",
    what: "spend positions counted from the checkpoint, not absolute",
    file: "zk/wallet.js",
    from: "  return { ...tree, positions: found.map((i) => from + i) };",
    to: "  return { ...tree, positions: found.map((i) => i + 0 * from) };",
    caughtBy: ["spendTree > proves from the copy's checkpoint, at absolute positions"],
  },
  {
    id: "spend-lowers-to-note-page",
    what: "a note below the start lowers the copy to its own page",
    file: "zk/wallet.js",
    from: "  if (found.some((i) => i < 0) && actors.log && tree.start !== null) {\n    await actors.log.cover(0);",
    to: "  if (found.some((i) => i < 0) && actors.log && tree.start !== null) {\n    await actors.log.cover(tree.start.next_index - 1);",
    caughtBy: ["spendTree > a note below the copy's start lowers it to the first page, not to the note's page"],
  },
  {
    id: "checkpoint-binding-nat",
    what: "the checkpoint query's page bound as nat",
    file: "zk/ic.js",
    from: "note_tree_checkpoint: IDL.Func([IDL.Nat64]",
    to: "note_tree_checkpoint: IDL.Func([IDL.Nat]",
    caughtBy: ["the tree checkpoint release (ICP pool module .wasm.gz c90ee206…) > the client's binding of note_tree_checkpoint is the type the release publishes"],
  },
];

function run(dir) {
  const out = join(dir, "vitest.json");
  const r = spawnSync("npx", ["vitest", "run", "--pool=forks", "--maxWorkers=1", "--no-file-parallelism", "--reporter=json", `--outputFile=${out}`, dir], {
    cwd: root,
    encoding: "utf8",
    env: { ...process.env, UV_THREADPOOL_SIZE: "2" },
  });
  const report = JSON.parse(readFileSync(out, "utf8"));
  const failed = report.testResults.flatMap((f) => f.assertionResults.filter((a) => a.status === "failed").map((a) => [...a.ancestorTitles, a.title].join(" > ")));
  return { status: r.status, total: report.numTotalTests, passed: report.numPassedTests, failed };
}

const base = join(root, ".planted");
rmSync(base, { recursive: true, force: true });
let bad = 0;
// a copy keeps the layout: <copy>/src and <copy>/test (the tests import ../../src)
const copy = (id) => {
  const dir = join(base, id);
  mkdirSync(dir, { recursive: true });
  cpSync(join(root, "src"), join(dir, "src"), { recursive: true });
  cpSync(join(root, "test"), join(dir, "test"), { recursive: true });
  return dir;
};
const control = run(copy("control"));
console.log(`control: ${control.passed}/${control.total} passed, exit ${control.status}`);
if (control.status !== 0 || control.failed.length) {
  console.log(`FAIL: the unedited copy does not pass: ${control.failed.join("; ")}`);
  process.exit(1);
}
for (const f of FAULTS) {
  const dir = copy(f.id);
  const file = join(dir, "src", f.file);
  const text = readFileSync(file, "utf8");
  const n = text.split(f.from).length - 1;
  if (n !== 1) {
    console.log(`FAIL ${f.id}: the edit's text occurs ${n} times in ${f.file}`);
    bad++;
    continue;
  }
  writeFileSync(file, text.replace(f.from, f.to));
  const r = run(dir);
  const missed = f.caughtBy.filter((t) => !r.failed.includes(t));
  const caught = r.status !== 0 && missed.length === 0;
  console.log(`${caught ? "caught" : "MISSED"} ${f.id} (${f.what}): exit ${r.status}; failed: ${r.failed.join("; ") || "none"}`);
  if (!caught) {
    console.log(`  expected to fail: ${missed.join("; ")}`);
    bad++;
  }
}
rmSync(base, { recursive: true, force: true });
console.log(bad ? `PLANTED FAULTS: ${bad} not caught` : `PLANTED FAULTS: all ${FAULTS.length} caught`);
process.exit(bad ? 1 : 0);

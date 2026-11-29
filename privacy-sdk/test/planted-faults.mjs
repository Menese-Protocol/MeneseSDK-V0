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

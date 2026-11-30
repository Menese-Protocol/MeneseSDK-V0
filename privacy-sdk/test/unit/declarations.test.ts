// The two sets of pool bindings against the interfaces they were made from: the recorded hashes, the integer
// arguments that tell the live pools and the hardening release apart, and the later receive release.
import { describe, it, expect } from "vitest";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { IDL } from "@dfinity/candid";
import liveDid from "../fixtures/pool-live.did?raw";
import hardeningDid from "../fixtures/pool-hardening.did?raw";
import receiveDid from "../fixtures/pool-receive.did?raw";
import { idlFactory as liveIdl } from "../../src/zk/declarations/zk_ledger.did.js";
import { idlFactory as hardeningIdl } from "../../src/zk/declarations/zk_ledger_h.did.js";
import { idlFactory as receiveIdl } from "../fixtures/pool-receive.did.js";
import checkpointsDid from "../fixtures/pool-checkpoints.did?raw";
import { idlFactory as checkpointsIdl } from "../fixtures/pool-checkpoints.did.js";
import { checkpointIdl } from "../../src/zk/ic.js";
import { idlFactory as publishedLiveIdl } from "../fixtures/pool-live.did.js";
import { classifyCandid, HARDENING } from "../../src/zk/poolInterface.js";

const here = (f: string) => new URL(f, import.meta.url);
const sha = (f: string) => createHash("sha256").update(readFileSync(here(f))).digest("hex");
const recorded = Object.fromEntries(
  readFileSync(here("../../src/zk/declarations/SHA256SUMS"), "utf8")
    .split("\n")
    .filter((l) => l && !l.startsWith("#"))
    .map((l) => l.split(/\s+/).reverse()),
);

// Each method as text, every type alias expanded; recursion variables renumbered in order of appearance,
// so two equal types print the same whatever order their definitions came in.
const methods = (idl) =>
  Object.fromEntries(
    idl({ IDL })._fields.map(([name, f]) => {
      const text = `(${f.argTypes.map((t) => t.display()).join(", ")}) -> (${f.retTypes.map((t) => t.display()).join(", ")}) ${f.annotations.join(" ")}`;
      const seen = new Map<string, string>();
      return [name, text.replace(/rec_\d+/g, (r) => (seen.has(r) ? seen.get(r)! : (seen.set(r, `rec_${seen.size}`), seen.get(r)!)))];
    }),
  );
const live = methods(liveIdl);
const hardening = methods(hardeningIdl);

// The methods whose integer arguments the hardening release changes from nat to nat64
// (the swap repository's CLIENT-MIGRATION-H.md, "Integer arguments").
const NAT64_METHODS = [
  "claim_envelopes",
  "detect_boundary_proof",
  "detection_stream",
  "pir2_enable",
  "pir2_hint_chunk",
  "pir2_query",
  "pir2_record_stream",
  "pir2_reindex",
  "validate_stable_state_range",
];
const args = (m: string) => m.slice(1, m.indexOf(") ->"));

describe("pool bindings", () => {
  it("the hardening bindings and their source are the recorded files", () => {
    expect(sha("../../src/zk/declarations/zk_ledger_h.did")).toBe(recorded["zk_ledger_h.did"]);
    expect(sha("../../src/zk/declarations/zk_ledger_h.did.js")).toBe(recorded["zk_ledger_h.did.js"]);
    expect(sha("../../src/zk/declarations/zk_ledger.did.js")).toBe(recorded["zk_ledger.did.js"]);
    expect(readFileSync(here("../../src/zk/declarations/zk_ledger_h.did"), "utf8")).toBe(hardeningDid);
  });
  it("the hardening bindings take nat64 where the release changed nat, and the live bindings take nat", () => {
    for (const m of NAT64_METHODS) {
      expect(args(hardening[m]), `hardening ${m}`).not.toMatch(/\bnat\b/);
      expect(args(hardening[m]), `hardening ${m}`).toMatch(/\bnat64\b/);
      expect(args(live[m]), `live ${m}`).toMatch(/\bnat\b/);
    }
  });
  it("shield and confidential_transfer carry work in the hardening bindings only", () => {
    for (const m of ["shield", "confidential_transfer"]) {
      expect(args(hardening[m])).toMatch(/\bwork:opt vec nat8\b/);
      expect(args(live[m])).not.toMatch(/\bwork\b/);
    }
  });
  it("the hardening bindings declare exactly the methods the hardening release publishes", () => {
    const names = (did: string) => [...did.matchAll(/^\s{2}([a-z_0-9]+):/gm)].map((m) => m[1]).sort();
    expect(Object.keys(hardening).sort()).toEqual(names(hardeningDid));
  });
  it("every method the live bindings declare, the live pools publish with the same arguments", () => {
    // The live bindings are older than the live pools' last interface: ten administrator and DAO methods
    // are not declared, and two replies (atomicity_status, configure_token_ledger) gained a field
    // (icp_history) that a decoder of the declared record ignores. Arguments decide whether a call is
    // accepted, so each declared method's arguments must be the published ones.
    const published = methods(publishedLiveIdl);
    for (const m of Object.keys(live)) {
      expect(published[m], m).toBeDefined();
      expect(args(live[m]), m).toBe(args(published[m]));
    }
    const replyDiffers = Object.keys(live).filter((m) => live[m] !== published[m]).sort();
    expect(replyDiffers).toEqual(["atomicity_status", "configure_token_ledger"]);
  });
});

describe("the receive release (MPV proposals 12 and 13: ICP pool module .wasm.gz 01691ae5…)", () => {
  it("is classified as the hardening interface", () => expect(classifyCandid(receiveDid)).toBe(HARDENING));
  it("publishes every method of the hardening bindings with the same type, and adds four", () => {
    const receive = methods(receiveIdl);
    for (const m of Object.keys(hardening)) expect(receive[m], m).toBe(hardening[m]);
    expect(Object.keys(receive).filter((m) => !(m in hardening)).sort()).toEqual(["claim_receive", "receive_account", "receive_status", "resume_receive"]);
    const receiveNames = [...receiveDid.matchAll(/^\s{2}([a-z_0-9]+):/gm)].map((m) => m[1]).sort();
    expect(Object.keys(receive).sort()).toEqual(receiveNames);
  });
});

describe("the tree checkpoint release (ICP pool module .wasm.gz c90ee206…)", () => {
  it("is classified as the hardening interface", () => expect(classifyCandid(checkpointsDid)).toBe(HARDENING));
  it("publishes every method of the receive release with the same type, and adds note_tree_checkpoint", () => {
    const receive = methods(receiveIdl);
    const checkpoints = methods(checkpointsIdl);
    for (const m of Object.keys(receive)) expect(checkpoints[m], m).toBe(receive[m]);
    expect(Object.keys(checkpoints).filter((m) => !(m in receive))).toEqual(["note_tree_checkpoint"]);
    const names = [...checkpointsDid.matchAll(/^\s{2}([a-z_0-9]+):/gm)].map((m) => m[1]).sort();
    expect(Object.keys(checkpoints).sort()).toEqual(names);
  });
  it("the client's binding of note_tree_checkpoint is the type the release publishes", () => {
    expect(methods(checkpointIdl).note_tree_checkpoint).toBe(methods(checkpointsIdl).note_tree_checkpoint);
  });
});

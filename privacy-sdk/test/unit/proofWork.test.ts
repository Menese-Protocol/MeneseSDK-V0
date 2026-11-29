// The client's proof-gate digests and work against the pool's own ProofGate.mo (fixture: the answers of
// the H1/H2 source, compiled and run outside this repository), and the send path's choices.
import { describe, it, expect, vi } from "vitest";
import { Principal } from "@dfinity/principal";
import oracleJson from "../fixtures/proof-gate-oracle.json";
import { shieldDigest, transferDigest, workHash, leadingZeroBits, solveWork, sendWithWork, GATE_BUSY } from "../../src/zk/proofWork.js";

// The fixture mixes tuple shapes JSON typing cannot express; its shape is the generator's.
const oracle: any = oracleJson;
const hex = (b) => Buffer.from(b).toString("hex");
const un = (h) => Uint8Array.from(Buffer.from(h, "hex"));
// The fixture's JSON form → the argument shape the Candid client builds (opt = [] or [v]).
const val = (x) => (x && typeof x === "object" && "hex" in x ? un(x.hex) : x);
const opt = (x) => (x == null ? [] : [val(x)]);
const shieldArgs = (s) => ({
  value: BigInt(s.value),
  from_subaccount: opt(s.from_subaccount),
  created_at_time: BigInt(s.created_at_time),
  client_nonce: val(s.client_nonce),
  commitment: val(s.commitment),
  ephemeral_key: val(s.ephemeral_key),
  note_ciphertext: val(s.note_ciphertext),
  proof_hex: s.proof_hex,
});
const out = (o) => ({ commitment: val(o.commitment), ephemeral_key: val(o.ephemeral_key), note_ciphertext: val(o.note_ciphertext) });
const transferArgs = (t) => ({
  anchor: val(t.anchor),
  nullifier_1: val(t.nullifier_1),
  nullifier_2: val(t.nullifier_2),
  output_1: out(t.output_1),
  output_2: out(t.output_2),
  fee: BigInt(t.fee),
  v_pub_out: BigInt(t.v_pub_out),
  recipient: t.recipient ? [{ owner: Principal.fromText(t.recipient.owner), subaccount: opt(t.recipient.subaccount) }] : [],
  created_at_time: t.created_at_time == null ? [] : [BigInt(t.created_at_time)],
  proof_hex: t.proof_hex,
  claim_envelope: opt(t.claim_envelope),
});
const digestOf = ([kind, i]) => (kind === "s" ? shieldDigest(shieldArgs(oracle.shields[i])) : transferDigest(transferArgs(oracle.transfers[i])));

describe("proof gate: the pool's own answers", () => {
  it("shield digests", () => {
    oracle.shields.forEach((s, i) => expect(hex(shieldDigest(shieldArgs(s)))).toBe(oracle.expected[`shield${i}`]));
  });
  it("transfer digests (no recipient, recipient without and with subaccount, envelope present and absent)", () => {
    oracle.transfers.forEach((t, i) => expect(hex(transferDigest(transferArgs(t)))).toBe(oracle.expected[`transfer${i}`]));
  });
  it("work hashes (empty work, an 8-byte counter, 32 bytes at the largest epoch)", () => {
    oracle.works.forEach(([pool, epoch, which, work], i) =>
      expect(hex(workHash(pool, BigInt(epoch), digestOf(which), un(work)))).toBe(oracle.expected[`work${i}`]),
    );
  });
  it("leading zero bits", () => {
    oracle.lzb.forEach((b, i) => expect(String(leadingZeroBits(un(b)))).toBe(oracle.expected[`lzb${i}`]));
  });
  it("solveWork finds the same smallest counter the pool's own search finds, and the pool's rule passes it", async () => {
    for (const [i, [pool, epoch, which, d]] of oracle.solves.entries()) {
      const work = await solveWork(pool, BigInt(epoch), digestOf(which), d, { yieldEvery: 1_000 });
      expect(work.length).toBe(8);
      expect(Buffer.from(work).readBigUInt64BE(0).toString()).toBe(oracle.expected[`solve${i}`]);
      expect(leadingZeroBits(workHash(pool, BigInt(epoch), digestOf(which), work))).toBeGreaterThanOrEqual(d);
    }
  });
  it("a changed field changes the digest (every field is covered)", () => {
    const base = transferArgs(oracle.transfers[1]);
    const d0 = hex(transferDigest(base));
    const variants = [
      { ...base, fee: base.fee + 1n },
      { ...base, v_pub_out: base.v_pub_out + 1n },
      { ...base, recipient: [] },
      { ...base, created_at_time: [] },
      { ...base, proof_hex: base.proof_hex + "0" },
      { ...base, claim_envelope: [Uint8Array.of(1)] },
      { ...base, output_2: { ...base.output_2, note_ciphertext: Uint8Array.of(1) } },
    ];
    for (const v of variants) expect(hex(transferDigest(v))).not.toBe(d0);
  });
  it("difficulty 0 needs no work", async () => {
    expect((await solveWork("3pwrb-oiaaa-aaaao-bbqba-cai", 0n, new Uint8Array(32), 0)).length).toBe(0);
  });
});

describe("sendWithWork on an object that is not a pool actor", () => {
  it("sends the argument exactly as given (the live behaviour)", async () => {
    const ledger = { shield: vi.fn(async (a) => ({ outcome: "ACCEPT", a })) };
    const args = shieldArgs(oracle.shields[0]);
    const res = await sendWithWork(ledger, "shield", args);
    expect(ledger.shield).toHaveBeenCalledTimes(1);
    expect(ledger.shield.mock.calls[0][0]).toBe(args);
    expect(res.outcome).toBe("ACCEPT");
  });
  it("refuses a method the gate does not cover", async () => {
    await expect(sendWithWork({}, "claim_envelopes", {})).rejects.toThrow(/no proof gate/);
  });
  it("exports the busy message", () => {
    expect(GATE_BUSY).toMatch(/minute/);
  });
});

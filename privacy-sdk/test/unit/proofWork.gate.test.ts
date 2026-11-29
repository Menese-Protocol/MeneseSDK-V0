// sendWithWork on a pool that runs the hardening release: when it attaches work, and the one resend it
// allows. A resend is safe only after an answer that proves the call never ran: REJECT:work (the gate's
// epoch moved between the read and the call) or a refusal by the pool's inspect. Every other answer is
// returned as it is, and nothing is sent again.
import { describe, it, expect, vi, beforeEach } from "vitest";
import { Principal } from "@dfinity/principal";
import oracleJson from "../fixtures/proof-gate-oracle.json";

const POOL = "3pwrb-oiaaa-aaaao-bbqba-cai";
vi.mock("../../src/zk/poolInterface.js", async (original) => ({ ...(await original<any>()), poolInterfaceOf: async () => "hardening" }));
vi.mock("@dfinity/agent", async (original) => {
  const real = await original<any>();
  return { ...real, Actor: { ...real.Actor, canisterIdOf: () => Principal.fromText(POOL) } };
});
const { sendWithWork, shieldDigest, workHash, leadingZeroBits, GATE_BUSY } = await import("../../src/zk/proofWork.js");

const oracle: any = oracleJson;
const un = (h) => Uint8Array.from(Buffer.from(h, "hex"));
const val = (x) => (x && typeof x === "object" && "hex" in x ? un(x.hex) : x);
const s0 = oracle.shields[0];
const args = {
  value: BigInt(s0.value),
  from_subaccount: s0.from_subaccount == null ? [] : [val(s0.from_subaccount)],
  created_at_time: BigInt(s0.created_at_time),
  client_nonce: val(s0.client_nonce),
  commitment: val(s0.commitment),
  ephemeral_key: val(s0.ephemeral_key),
  note_ciphertext: val(s0.note_ciphertext),
  proof_hex: s0.proof_hex,
};
const INSPECT = "Call failed: canister_inspect_message explicitly refused message";

/// A pool double: the gate reads it answers in turn, and the answers its `shield` gives in turn (an
/// Error is thrown, anything else returned).
function pool(gates: { difficulty: number; epoch: number; budget_spent?: boolean }[], answers: any[]) {
  let g = 0;
  const ledger = {
    forged_proof_guard_status: vi.fn(async () => {
      const x = gates[Math.min(g++, gates.length - 1)];
      return { difficulty: BigInt(x.difficulty), epoch: BigInt(x.epoch), budget_spent: !!x.budget_spent };
    }),
    shield: vi.fn(async (_a) => {
      const a = answers.shift();
      if (a instanceof Error) throw a;
      return a;
    }),
  };
  return ledger;
}
const sent = (ledger) => ledger.shield.mock.calls.map((c) => c[0].work);
const meets = (work: Uint8Array, epoch: number, d: number) => leadingZeroBits(workHash(POOL, BigInt(epoch), shieldDigest(args), work)) >= d;

describe("sendWithWork on a hardening pool", () => {
  beforeEach(() => vi.clearAllMocks());

  it("difficulty 0: one call, work empty", async () => {
    const l = pool([{ difficulty: 0, epoch: 3 }], [{ outcome: "ACCEPT" }]);
    expect((await sendWithWork(l, "shield", args)).outcome).toBe("ACCEPT");
    expect(sent(l)).toEqual([[]]);
  });

  it("difficulty above 0: one call with work that meets it at the gate's epoch", async () => {
    const l = pool([{ difficulty: 6, epoch: 5 }], [{ outcome: "ACCEPT" }]);
    await sendWithWork(l, "shield", args);
    const [w] = sent(l);
    expect(w).toHaveLength(1);
    expect(w[0]).toHaveLength(8);
    expect(meets(w[0], 5, 6)).toBe(true);
    // the argument itself is the one given, with work added
    expect({ ...l.shield.mock.calls[0][0], work: undefined }).toEqual({ ...args, work: undefined });
  });

  it("REJECT:work once: the gate is read again and exactly one resend carries work for the new epoch", async () => {
    const l = pool([{ difficulty: 6, epoch: 5 }, { difficulty: 6, epoch: 6 }], [{ outcome: "REJECT:work" }, { outcome: "ACCEPT" }]);
    expect((await sendWithWork(l, "shield", args)).outcome).toBe("ACCEPT");
    expect(l.shield).toHaveBeenCalledTimes(2);
    expect(l.forged_proof_guard_status).toHaveBeenCalledTimes(2);
    expect(meets(sent(l)[1][0], 6, 6)).toBe(true);
  });

  it("REJECT:work twice: the second answer is returned, no third call", async () => {
    const l = pool([{ difficulty: 2, epoch: 1 }], [{ outcome: "REJECT:work" }, { outcome: "REJECT:work" }, { outcome: "ACCEPT" }]);
    expect((await sendWithWork(l, "shield", args)).outcome).toBe("REJECT:work");
    expect(l.shield).toHaveBeenCalledTimes(2);
  });

  for (const outcome of ["REJECT:pairing-check", "REJECT:nullifier-spent", "REJECT:pending-token-mutation", "ACCEPT:already-finalized", "ACCEPT"]) {
    it(`${outcome}: returned as it is, never sent again`, async () => {
      const l = pool([{ difficulty: 0, epoch: 1 }], [{ outcome }, { outcome: "ACCEPT" }]);
      expect((await sendWithWork(l, "shield", args)).outcome).toBe(outcome);
      expect(l.shield).toHaveBeenCalledTimes(1);
    });
  }

  it("refused by inspect once: one resend", async () => {
    const l = pool([{ difficulty: 0, epoch: 1 }], [new Error(INSPECT), { outcome: "ACCEPT" }]);
    expect((await sendWithWork(l, "shield", args)).outcome).toBe("ACCEPT");
    expect(l.shield).toHaveBeenCalledTimes(2);
  });

  it("refused by inspect twice: the refusal is thrown, no third call", async () => {
    const l = pool([{ difficulty: 0, epoch: 1 }], [new Error(INSPECT), new Error(INSPECT), { outcome: "ACCEPT" }]);
    await expect(sendWithWork(l, "shield", args)).rejects.toThrow(/inspect/);
    expect(l.shield).toHaveBeenCalledTimes(2);
  });

  it("any other error (the call may have run): thrown, never sent again", async () => {
    const l = pool([{ difficulty: 0, epoch: 1 }], [new Error("Request timed out after 300000 msec"), { outcome: "ACCEPT" }]);
    await expect(sendWithWork(l, "shield", args)).rejects.toThrow(/timed out/);
    expect(l.shield).toHaveBeenCalledTimes(1);
  });

  it("the gate's budget is spent: nothing is sent", async () => {
    const l = pool([{ difficulty: 0, epoch: 1, budget_spent: true }], [{ outcome: "ACCEPT" }]);
    await expect(sendWithWork(l, "shield", args)).rejects.toThrow(GATE_BUSY);
    expect(l.shield).toHaveBeenCalledTimes(0);
  });

  it("REJECT:proof-budget-spent: the busy message, never sent again", async () => {
    const l = pool([{ difficulty: 0, epoch: 1 }], [{ outcome: "REJECT:proof-budget-spent" }, { outcome: "ACCEPT" }]);
    await expect(sendWithWork(l, "shield", args)).rejects.toThrow(GATE_BUSY);
    expect(l.shield).toHaveBeenCalledTimes(1);
  });
});

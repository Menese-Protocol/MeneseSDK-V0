// The sender's claimable payments rebuilt from the memos in its change notes (pendingFromMemos) with the engine's
// copy of the log, whose blockAt answers asynchronously (it may read a record back from the device): the same
// payments as from the whole log read directly, the memo's own part and the earlier parts found by the sender's key.
import { describe, expect, it, vi } from "vitest";

const plain = vi.hoisted(() => ({ blocks: [] as any[] }));
vi.mock("@dfinity/vetkeys", () => ({ IbeCiphertext: { deserialize: () => ({ decrypt: () => new Uint8Array() }) } }));
vi.mock("../../src/zk/ic.js", async (orig) => ({ ...(await orig<object>()), anonymousLedger: async () => ({}) }));
vi.mock("../../src/zk/wallet.js", async (orig) => ({ ...(await orig<object>()), readNotes: async () => plain.blocks }));

const { pendingFromMemos, claimRcm, rebuildClaims } = await import("../../src/zk/claims.js");

const wasm = {
  shielded_address: (nk: string) => `pk:${nk}`,
  note_commitment_hex: (v: bigint, pk: string, rho: string, rcm: string) => `cm:${v}:${pk}:${rho}:${rcm}`,
  note_nullifier_hex: (nk: string, rho: string) => `nf:${nk}:${rho}`,
  field_from_seed: (seed: Uint8Array) => `f:${Array.from(seed.slice(0, 6)).join(".")}`,
};
const SENDER = "aa".repeat(32);
const OTK = "bb".repeat(32);
const rhoAt = (p: number) => (p + 1).toString(16).padStart(64, "0");

// a two-part payment of 7 + 5: part 0's claim note at 10 (its change, memo now spent, at 11), part 1's at 20,
// its change at 21 carrying the memo that names both values; other blocks around them
function chain() {
  const blocks: any[] = [];
  for (let p = 0; p < 24; p++) blocks.push({ position: p, nullifiers: [rhoAt(p)], commitment: `other:${p}`, ciphertext: "00" });
  const rcm0 = claimRcm(wasm, SENDER, rhoAt(10));
  blocks[10].commitment = wasm.note_commitment_hex(7n, wasm.shielded_address(OTK), rhoAt(10), rcm0);
  blocks[20].commitment = wasm.note_commitment_hex(5n, wasm.shielded_address(OTK), rhoAt(20), "rcm1");
  return blocks;
}
const change = { position: 21, v: 1n, rho: "c", rcm: "c", cm: "c", claim: { kind: "claimable", otk_nk: OTK, v: "5", rcm: "rcm1", to: "recipient", part: 1, parts: 2, w: ["7", "5"] } };

describe("pendingFromMemos with the engine's copy of the log", () => {
  it("finds the same payment as from the log read directly, both parts", async () => {
    const blocks = chain();
    plain.blocks = blocks;
    const direct = await pendingFromMemos({}, wasm, [change], new Set(), SENDER);
    expect(direct).toHaveLength(1);
    expect(direct[0].notes.map((n: any) => [n.part, n.v, n.position])).toEqual([[0, 7n, 10], [1, 5n, 20]]);

    const log = { origin: 0, cover: vi.fn(async () => {}), sync: vi.fn(async () => {}), blockAt: async (p: number) => { await Promise.resolve(); return blocks[p]; } };
    const copied = await pendingFromMemos({ log }, wasm, [change], new Set(), SENDER);
    expect(copied).toEqual(direct);
    expect(log.sync).toHaveBeenCalled();
  });

  it("a block the copy cannot give back is passed over, as a missing one is", async () => {
    const blocks = chain();
    const log = { origin: 0, cover: async () => {}, sync: async () => {}, blockAt: async (p: number) => (p === 10 ? undefined : blocks[p]) };
    const copied = await pendingFromMemos({ log }, wasm, [change], new Set(), SENDER);
    expect(copied[0].notes.map((n: any) => n.part)).toEqual([1]);
  });

  it("a payment found in the claim log is rebuilt the same from the copy as from the log read directly", async () => {
    const blocks = chain();
    plain.blocks = blocks;
    // an envelope that opened: part 1 of the payment whose claim note is at 20
    const opened = [{ p: { part: 0, parts: 1, v: 5n, rcm: "rcm1", otkNk: OTK }, r: { note_position: 20n, index: 3n, time: 9n } }];
    const direct = await rebuildClaims({}, wasm, opened, new Set());
    expect(direct.map((c: any) => [c.position, c.note.v, c.note.cm])).toEqual([[20, 5n, blocks[20].commitment]]);
    const log = { origin: 0, cover: async () => {}, sync: async () => {}, blockAt: async (p: number) => { await Promise.resolve(); return blocks[p]; } };
    expect(await rebuildClaims({ log }, wasm, opened, new Set())).toEqual(direct);
  });
});

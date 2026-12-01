// The SDK engine's payment search on a return visit (src/engine/core.ts searchClaims): it starts from the search saved
// on this device and checks it where it was left; a claim log that changed under it drops what was saved
// and searches again from the first envelope; later syncs of the same visit go on from where the last
// one got to; and the search runs while the notes are read, not after.
import { beforeEach, describe, expect, it, vi } from "vitest";

const pool = vi.hoisted(() => ({
  saved: null as null | { cursor: number; claims: any[]; check: { index: number; hash: string } | null },
  total: 0,
  hashes: [] as string[], // the hash of each envelope in the claim log as it is now
  mineAt: [] as number[], // the envelopes addressed to this account
  finds: [] as { from: number; check: any; notesDone: boolean }[],
  saves: [] as any[],
  forgets: 0,
  notesDone: false,
  notesGate: null as null | Promise<void>,
}));
const claimAt = (i: number) => ({ part: 0, parts: 1, v: BigInt(i), otkNk: `otk${i}`, position: i, time: BigInt(i), note: { v: BigInt(i), rho: `rho${i}`, rcm: `rcm${i}`, cm: `cm${i}` }, nk: `otk${i}`, spent: false });

vi.mock("../../src/zk/wallet.js", () => ({
  indexedDbStore: () => ({}),
  async syncWallet() {
    pool.notesDone = false;
    if (pool.notesGate) await pool.notesGate;
    pool.notesDone = true;
    return { notes: [], received: [], birthday: 0 };
  },
  tokenBalance: async () => 0n,
  readNotes: async () => [],
  peekCache: async () => null,
}));
vi.mock("../../src/zk/claims.js", () => {
  class ClaimLogChanged extends Error {}
  return {
    ClaimLogChanged,
    loadClaimsCache: async () => pool.saved,
    saveClaimsCache: async (_a: any, _acc: any, s: any) => {
      pool.saves.push(s);
      return true;
    },
    forgetClaimsCache: async () => {
      pool.forgets++;
      pool.saved = null;
    },
    async findClaims(_a: any, _k: any, { from, check }: any) {
      pool.finds.push({ from, check, notesDone: pool.notesDone });
      if (pool.total < from) throw new ClaimLogChanged("shorter");
      if (check && pool.hashes[check.index] !== check.hash) throw new ClaimLogChanged("changed");
      const opened = pool.mineAt.filter((i) => i >= from).reverse().map((i) => ({ i }));
      return { opened, cursor: pool.total, lastHash: pool.total > from || check ? pool.hashes[pool.total - 1] : null };
    },
    rebuildClaims: async (_a: any, _w: any, opened: any[]) => opened.map(({ i }) => claimAt(i)),
    groupPayments: () => [],
    pendingFromMemos: async () => [],
  };
});
vi.mock("../../src/zk/auth.js", () => ({ encPkHex: () => "enc" }));
vi.mock("../../src/zk/ic.js", () => ({}));
vi.mock("../../src/zk/config.js", () => ({ configureZk: () => undefined, CANISTERS: { zk_ledger: "pool" }, HOST: "https://h", BLOCKS_PER_PAGE: 512 }));
vi.mock("../../src/zk/receipt.js", () => ({}));
vi.mock("../../src/zk/envelope.js", () => ({}));
vi.mock("../../src/zk/keyset.js", () => ({}));
vi.mock("../../src/zk/keysetCache.js", () => ({}));
vi.mock("../../src/zk/claimScan.js", () => ({}));
vi.mock("../../src/zk/prover-pkg/pool_prover_wasm.js", () => ({ default: async () => undefined }));

import { PrivateEngine } from "../../src/engine/core";
import { createLogCopy } from "../../src/zk/logCopy.js";

function engine(): PrivateEngine {
  const m = new Map<string, any>();
  const store = { get: async (k: string) => m.get(k), set: async (k: string, v: any) => void m.set(k, v), delete: async (k: string) => void m.delete(k) };
  const e = new PrivateEngine({ zkLedger: "pool" } as any, null, () => null as any, () => null as any, { store });
  const x = e as any;
  x.actors = { principal: { toText: () => "me" }, ledger: { status: async () => ({ log_length: 0n }) } };
  x.log = createLogCopy({ ledger: async () => x.actors.ledger, checkpoint: async () => null });
  x.account = { pk: "me-pk", encPk: new Uint8Array(), nk: "nk", vetKey: new Uint8Array(), custody: "ii-vetkey" };
  x.wasm = { note_nullifier_hex: (nk: string, rho: string) => `nf-${nk}-${rho}` };
  x.prover = {};
  x.scanPool = {};
  x.scanPoolReady = Promise.resolve(x.scanPool);
  return e;
}
const found = (e: PrivateEngine) => ((e as any).claimsFound as any[]).map((c) => c.position).sort((a, b) => a - b);
const log = (n: number) => Array.from({ length: n }, (_, i) => `h${i}`);

beforeEach(() => {
  Object.assign(pool, { saved: null, total: 0, hashes: [], mineAt: [], finds: [], saves: [], forgets: 0, notesDone: false, notesGate: null });
});

describe("the payment search on a return visit", () => {
  it("goes on from the search saved on this device, checked where it was left, and saves where it got to", async () => {
    pool.total = 60;
    pool.hashes = log(60);
    pool.mineAt = [5, 30, 52];
    pool.saved = { cursor: 40, claims: [claimAt(5), claimAt(30)], check: { index: 39, hash: "h39" } };
    const e = engine();
    await e.sync();
    expect(pool.finds.map((f) => [f.from, f.check])).toEqual([[40, { index: 39, hash: "h39" }]]);
    expect(found(e)).toEqual([5, 30, 52]);
    await new Promise((r) => setTimeout(r, 0));
    expect(pool.saves.at(-1)).toMatchObject({ cursor: 60, lastHash: "h59" });
    expect(pool.saves.at(-1).claims.map((c: any) => c.position).sort((a: number, b: number) => a - b)).toEqual([5, 30, 52]);

    // a later sync in the same visit: from where the last one got to, nothing to check again
    pool.total = 70;
    pool.hashes = log(70);
    pool.mineAt = [5, 30, 52, 66];
    await e.sync();
    expect([pool.finds.at(-1)!.from, pool.finds.at(-1)!.check]).toEqual([60, null]);
    expect(found(e)).toEqual([5, 30, 52, 66]);
  });

  it("a claim log that changed where the search was left: what was saved is dropped and the search starts again", async () => {
    pool.total = 60;
    pool.hashes = log(60).map((h, i) => (i === 39 ? "other" : h));
    pool.mineAt = [12, 52];
    // the saved search holds a payment the log no longer has (30)
    pool.saved = { cursor: 40, claims: [claimAt(30)], check: { index: 39, hash: "h39" } };
    const e = engine();
    await e.sync();
    expect(pool.finds.map((f) => [f.from, f.check])).toEqual([[40, { index: 39, hash: "h39" }], [0, null]]);
    expect(pool.forgets).toBe(1);
    expect(found(e)).toEqual([12, 52]);
  });

  it("a claim log shorter than the saved search is treated the same way", async () => {
    pool.total = 20;
    pool.hashes = log(20);
    pool.mineAt = [3];
    pool.saved = { cursor: 40, claims: [claimAt(30)], check: { index: 39, hash: "h39" } };
    const e = engine();
    await e.sync();
    expect(pool.finds.map((f) => f.from)).toEqual([40, 0]);
    expect(found(e)).toEqual([3]);
  });

  it("nothing saved: the search starts at the first envelope", async () => {
    pool.total = 10;
    pool.hashes = log(10);
    pool.mineAt = [4];
    const e = engine();
    await e.sync();
    expect(pool.finds.map((f) => [f.from, f.check])).toEqual([[0, null]]);
    expect(found(e)).toEqual([4]);
  });

  it("the search starts while the notes are still being read", async () => {
    let release!: () => void;
    pool.notesGate = new Promise<void>((r) => (release = r));
    pool.total = 10;
    pool.hashes = log(10);
    const e = engine();
    const done = e.sync();
    await new Promise((r) => setTimeout(r, 0));
    expect(pool.finds.length).toBe(1);
    expect(pool.notesDone).toBe(false);
    release();
    await done;
  });
});

// @vitest-environment node
// The copy of the note log kept on the device (logCopy.js `device`): a later page load reads back the
// stored pages and reads from the network only the last stored page (to check it) and what follows it;
// it holds exactly what a copy read from the network holds; a stored copy that no longer matches the
// chain, another account's, another pool's, or a damaged one is not used; nothing is kept for an account
// without vetKey custody; and writing never holds a read back.
import nacl from "tweetnacl";
import { describe, expect, it } from "vitest";
import { BLOCKS_PER_PAGE } from "../../src/zk/config.js";
import { createLogCopy } from "../../src/zk/logCopy.js";

const P = BLOCKS_PER_PAGE;
const hex32 = (tag: string, n: number): string => `${tag}${n.toString(16)}`.padEnd(64, "0").slice(0, 64);
const bytes = (h: string) => Uint8Array.from(Buffer.from(h, "hex"));

// One block; even positions carry two nullifiers. `fork` changes the chain's commitments from that position on.
const block = (position: number, fork: number) => {
  const tag = position >= fork ? "d" : "c";
  return {
    id: BigInt(position),
    block: {
      Map: [
        ["note_position", { Nat: BigInt(position) }],
        ["commitment", { Blob: bytes(hex32(tag, position)) }],
        ["origin", { Text: "transfer" }],
        ["note_ciphertext", { Blob: new Uint8Array([position % 256, 1, 2]) }],
        ["nullifiers", { Array: position % 2 === 0 ? [{ Blob: bytes(hex32("a", position)) }, { Blob: bytes(hex32("b", position)) }] : [] }],
        ["note_root_after", { Blob: bytes(hex32(position >= fork ? "f" : "e", position)) }],
      ],
    },
  };
};
const chainOf = (state: { length: number; fork?: number }) => {
  const sent = { blocks: 0, reads: [] as number[] };
  const actor = {
    status: async () => ({ log_length: BigInt(state.length) }),
    icrc3_get_blocks: async ([{ start, length }]: { start: bigint; length: bigint }[]) => {
      const from = Number(start);
      const to = Math.min(state.length, from + Number(length));
      sent.reads.push(from);
      sent.blocks += to - from;
      return { log_length: BigInt(state.length), blocks: Array.from({ length: to - from }, (_, i) => block(from + i, state.fork ?? Infinity)), archived_blocks: [] };
    },
  };
  return { ledger: async () => actor, sent };
};
const memoryStore = () => {
  const m = new Map<string, Uint8Array>();
  const ops = { sets: 0, gets: 0 };
  return { m, ops, get: async (k: string) => (ops.gets++, m.get(k)), set: async (k: string, v: Uint8Array) => void (ops.sets++, m.set(k, v)), delete: async (k: string) => void m.delete(k) };
};
const vetkeyAccount = () => ({ custody: "ii-vetkey", cacheKey: nacl.randomBytes(32) });
const ctx = { zkLedger: "pool-a", host: "https://h" };

// what a copy holds: everything the engine reads from it
async function contents(log: any, length: number) {
  const blocks = [];
  for (let p = 0; p < length; p++) blocks.push(await log.blockAt(p));
  return {
    cursor: log.cursor,
    origin: log.origin,
    tree: log.tree(),
    spent: [...log.spent].sort(),
    spentAt: [...log.spentAt.entries()].sort(),
    blocks,
  };
}
const copyFor = (chain: ReturnType<typeof chainOf>, account: any, store: any, c = ctx) =>
  createLogCopy({ ledger: chain.ledger, checkpoint: async () => null, device: () => ({ account, store, ctx: c }) });

describe("the log copy kept on the device", () => {
  it("a later page load reads only the last stored page and what follows, and holds what a network read holds", async () => {
    const state = { length: 4 * P + 37 };
    const store = memoryStore();
    const account = vetkeyAccount();
    const first = copyFor(chainOf(state), account, store);
    await first.cover(0);
    await first.saved();
    expect(store.m.size).toBe(1 + 2 * 4); // the head, and two chunks for each full page

    state.length = 5 * P + 10; // the log grew between visits
    const chain = chainOf(state);
    const again = copyFor(chain, account, store);
    await again.cover(0);
    expect(chain.sent.reads).toEqual([3 * P, 4 * P, 5 * P]); // the last stored page, then the rest
    expect(chain.sent.blocks).toBe(5 * P + 10 - 3 * P);

    const fresh = createLogCopy({ ledger: chainOf(state).ledger, checkpoint: async () => null });
    await fresh.cover(0);
    expect(await contents(again, state.length)).toEqual(await contents(fresh, state.length));
  });

  it("the next visit stores the new full pages too, and reads back only from them on", async () => {
    const state = { length: 2 * P + 5 };
    const store = memoryStore();
    const account = vetkeyAccount();
    const a = copyFor(chainOf(state), account, store);
    await a.cover(0);
    await a.saved();
    state.length = 4 * P + 1;
    const b = copyFor(chainOf(state), account, store);
    await b.cover(0);
    await b.saved();
    const chain = chainOf(state);
    const c = copyFor(chain, account, store);
    await c.cover(0);
    expect(chain.sent.reads).toEqual([3 * P, 4 * P]);
  });

  it("a stored copy that is no longer the chain's is dropped, and the log is read again", async () => {
    const state: { length: number; fork?: number } = { length: 3 * P + 7 };
    const store = memoryStore();
    const account = vetkeyAccount();
    const a = copyFor(chainOf(state), account, store);
    await a.cover(0);
    await a.saved();
    state.fork = 2 * P + 100; // the chain now differs inside the last stored page
    const chain = chainOf(state);
    const b = copyFor(chain, account, store);
    await b.cover(0);
    expect(chain.sent.reads).toContain(0);
    const fresh = createLogCopy({ ledger: chainOf(state).ledger, checkpoint: async () => null });
    await fresh.cover(0);
    expect(await contents(b, state.length)).toEqual(await contents(fresh, state.length));
  });

  it("a log now shorter than the stored copy is read again", async () => {
    const state = { length: 3 * P + 7 };
    const store = memoryStore();
    const account = vetkeyAccount();
    const a = copyFor(chainOf(state), account, store);
    await a.cover(0);
    await a.saved();
    state.length = 2 * P + 3;
    const chain = chainOf(state);
    const b = copyFor(chain, account, store);
    await b.cover(0);
    expect(chain.sent.reads[0]).toBe(0);
    expect(b.cursor).toBe(2 * P + 3);
  });

  it("another account, another pool, or a damaged copy is not used", async () => {
    const state = { length: 2 * P + 7 };
    const store = memoryStore();
    const account = vetkeyAccount();
    const a = copyFor(chainOf(state), account, store);
    await a.cover(0);
    await a.saved();
    for (const [acc, c] of [[vetkeyAccount(), ctx], [account, { zkLedger: "pool-b", host: "https://h" }], [account, { zkLedger: "pool-a", host: "https://other" }]] as const) {
      const chain = chainOf(state);
      const b = copyFor(chain, acc, store, c);
      await b.cover(0);
      expect(chain.sent.reads[0]).toBe(0);
    }
    // a damaged page index: the stored copy stops before it, so nothing of it is used
    const idx0 = [...store.m.keys()].find((k) => k.endsWith("/idx/0"))!;
    const bad = store.m.get(idx0)!.slice();
    bad[bad.length - 1] ^= 1;
    store.m.set(idx0, bad);
    const chain = chainOf(state);
    const b = copyFor(chain, account, store);
    await b.cover(0);
    expect(chain.sent.reads[0]).toBe(0);
    expect(b.cursor).toBe(2 * P + 7);
  });

  it("a damaged stored page of records: its blocks are not given, the rest are", async () => {
    const state = { length: 2 * P + 7 };
    const store = memoryStore();
    const account = vetkeyAccount();
    const a = copyFor(chainOf(state), account, store);
    await a.cover(0);
    await a.saved();
    const rec0 = [...store.m.keys()].find((k) => k.endsWith("/rec/0"))!;
    const bad = store.m.get(rec0)!.slice();
    bad[30] ^= 1;
    store.m.set(rec0, bad);
    const b = copyFor(chainOf(state), account, store);
    await b.cover(0);
    expect(await b.blockAt(5)).toBeUndefined();
    expect(await b.blockAt(P + 5)).toMatchObject({ position: P + 5, commitment: hex32("c", P + 5) });
  });

  it("an account without vetKey custody keeps nothing on the device", async () => {
    const store = memoryStore();
    const log = copyFor(chainOf({ length: 2 * P + 7 }), { custody: "throwaway-memory", cacheKey: nacl.randomBytes(32) }, store);
    await log.cover(0);
    await log.saved();
    expect(store.m.size).toBe(0);
  });

  it("an account not known yet at the first read: what was read is kept, and stored once the account is known", async () => {
    const store = memoryStore();
    const holder: { account: any } = { account: null };
    const log = createLogCopy({
      ledger: chainOf({ length: 2 * P + 7 }).ledger,
      checkpoint: async () => null,
      device: () => (holder.account ? { account: holder.account, store, ctx } : null),
    });
    await log.cover(0);
    expect(store.m.size).toBe(0);
    holder.account = vetkeyAccount();
    await log.sync();
    await log.saved();
    expect(store.m.size).toBe(1 + 2 * 2);
  });

  it("writing never holds a read back: a store that never answers does not stop the copy", async () => {
    const stuck = { get: async () => undefined, set: () => new Promise<void>(() => undefined), delete: async () => undefined };
    const log = copyFor(chainOf({ length: 3 * P + 7 }), vetkeyAccount(), stuck);
    await log.cover(0);
    expect(log.cursor).toBe(3 * P + 7);
    expect(await log.blockAt(P + 1)).toMatchObject({ position: P + 1 });
  });

  it("a copy started at a pool checkpoint is kept with its start, checked again, and lowered on the device", async () => {
    type Start = { filled: string[]; root: string; next_index: number };
    const startAt = (n: number): Start => ({ filled: Array.from({ length: 64 }, (_, i) => `f${n}-${i}`), root: hex32("e", n - 1), next_index: n });
    const state = { length: 5 * P + 40 };
    const checkpoint = async (page: number) => {
      for (let k = page; k >= 1; k--) if (k * P + 3 <= state.length) return startAt(k * P + 3);
      return null;
    };
    const rootFrom = ({ start, leaves }: { start: Start; leaves: string[] }) => {
      const n = start.next_index;
      const honest = start.filled.every((f, i) => f === `f${n}-${i}`) && leaves.every((l, i) => l === hex32("c", n + i));
      return honest ? hex32("e", n + leaves.length - 1) : "dd".repeat(32);
    };
    const store = memoryStore();
    const account = vetkeyAccount();
    const make = (chain: ReturnType<typeof chainOf>) => createLogCopy({ ledger: chain.ledger, checkpoint, rootFrom, device: () => ({ account, store, ctx }) });
    const birthday = 3 * P + 100;

    const a = make(chainOf(state));
    await a.cover(birthday);
    await a.saved();
    expect(a.origin).toBe(3 * P + 3);

    const c1 = chainOf(state);
    const b = make(c1);
    await b.cover(birthday);
    expect(b.origin).toBe(3 * P + 3); // the stored start, checked again against the chain's root
    expect(c1.sent.reads).toEqual([4 * P, 5 * P]);
    await b.cover(0); // a payment from before the birthday: the copy goes down to the first page
    await b.saved();
    expect(b.origin).toBe(0);

    const c2 = chainOf(state);
    const c = make(c2);
    await c.cover(0);
    expect(c2.sent.reads).toEqual([4 * P, 5 * P]); // the lowered copy came back from the device
    const fresh = createLogCopy({ ledger: chainOf(state).ledger, checkpoint: async () => null });
    await fresh.cover(0);
    expect(await contents(c, state.length)).toEqual(await contents(fresh, state.length));
  });

  it("two accounts, and two pools, on one device each keep their own copy", async () => {
    const state = { length: 3 * P + 7 };
    const store = memoryStore();
    const alice = vetkeyAccount();
    const bob = vetkeyAccount();
    const poolB = { zkLedger: "pool-b", host: "https://h" };
    for (const [acc, c] of [[alice, ctx], [bob, ctx], [alice, poolB]] as const) {
      const l = copyFor(chainOf(state), acc, store, c);
      await l.cover(0);
      await l.saved();
    }
    for (const [acc, c] of [[alice, ctx], [bob, ctx], [alice, poolB]] as const) {
      const chain = chainOf(state);
      await copyFor(chain, acc, store, c).cover(0);
      expect(chain.sent.reads).toEqual([2 * P, 3 * P]);
    }
  });

  it("the last stored page, read again to check it, gives its blocks with no read back from the device", async () => {
    const state = { length: 3 * P + 7 };
    const store = memoryStore();
    const account = vetkeyAccount();
    const a = copyFor(chainOf(state), account, store);
    await a.cover(0);
    await a.saved();
    const b = copyFor(chainOf(state), account, store);
    await b.cover(0);
    const before = store.ops.gets;
    expect(await b.blockAt(2 * P + 9)).toMatchObject({ position: 2 * P + 9 });
    expect(await b.blockAt(3 * P + 1)).toMatchObject({ position: 3 * P + 1 });
    expect(store.ops.gets).toBe(before);
    expect(await b.blockAt(P + 9)).toMatchObject({ position: P + 9 }); // an older page: read back once
    expect(store.ops.gets).toBe(before + 1);
  });

  it("a stored checkpoint start that no longer gives the chain's root is not used", async () => {
    type Start = { filled: string[]; root: string; next_index: number };
    const startAt = (n: number): Start => ({ filled: Array.from({ length: 64 }, (_, i) => `f${n}-${i}`), root: hex32("e", n - 1), next_index: n });
    const state = { length: 5 * P + 40 };
    const checkpoint = async (page: number) => {
      for (let k = page; k >= 1; k--) if (k * P + 3 <= state.length) return startAt(k * P + 3);
      return null;
    };
    const honest = ({ start, leaves }: { start: Start; leaves: string[] }) => hex32("e", start.next_index + leaves.length - 1);
    const store = memoryStore();
    const account = vetkeyAccount();
    const a = createLogCopy({ ledger: chainOf(state).ledger, checkpoint, rootFrom: honest, device: () => ({ account, store, ctx }) });
    await a.cover(3 * P + 100);
    await a.saved();
    expect(a.origin).toBe(3 * P + 3);
    // the same stored copy, where the checkpoint's tree no longer gives the chain's root
    const chain = chainOf(state);
    const b = createLogCopy({ ledger: chain.ledger, checkpoint, rootFrom: () => "dd".repeat(32), device: () => ({ account, store, ctx }) });
    await b.cover(3 * P + 100);
    expect(b.origin).toBe(0);
    expect(chain.sent.reads).toContain(0);
  });
});

// The engine's copy of the note log started at a pool's tree checkpoint (src/zk/logCopy.js): it reads
// from the page of the checkpoint for the account's birthday instead of from the first page; a
// checkpoint is used only when the root it gives with the leaves after it is the chain's; a lower
// position lowers the start, reading only the pages below it; a pool without checkpoints, or a
// checkpoint that does not check, falls back to the whole log. And a spend is proven from the
// checkpoint and the leaves after it, at the notes' absolute positions (src/zk/wallet.js spendTree).
import { describe, expect, it } from "vitest";
import { BLOCKS_PER_PAGE } from "../../src/zk/config.js";
import { createLogCopy, treeStartOf } from "../../src/zk/logCopy.js";
import { spendTree } from "../../src/zk/wallet.js";

const P = BLOCKS_PER_PAGE;
const hex32 = (tag: string, n: number): string => `${tag}${n.toString(16)}`.padEnd(64, "0").slice(0, 64);
const bytes = (h: string) => Uint8Array.from(Buffer.from(h, "hex"));

// One block in the ledger's ICRC-3 shape; even positions carry two nullifiers.
const block = (position: number) => ({
  id: BigInt(position),
  block: {
    Map: [
      ["note_position", { Nat: BigInt(position) }],
      ["commitment", { Blob: bytes(hex32("c", position)) }],
      ["origin", { Text: "transfer" }],
      ["note_ciphertext", { Blob: new Uint8Array([position % 256, 1, 2]) }],
      ["nullifiers", { Array: position % 2 === 0 ? [{ Blob: bytes(hex32("a", position)) }, { Blob: bytes(hex32("b", position)) }] : [] }],
      ["note_root_after", { Blob: bytes(hex32("e", position)) }],
    ],
  },
});

// A ledger serving `length` blocks; records every read's start and the blocks it sends.
const ledgerOf = (state: { length: number }) => {
  const sent = { blocks: 0, reads: [] as number[] };
  const actor = {
    status: async () => ({ log_length: BigInt(state.length) }),
    icrc3_get_blocks: async ([{ start, length }]: { start: bigint; length: bigint }[]) => {
      const from = Number(start);
      const to = Math.min(state.length, from + Number(length));
      sent.reads.push(from);
      sent.blocks += to - from;
      return { log_length: BigInt(state.length), blocks: Array.from({ length: to - from }, (_, i) => block(from + i)), archived_blocks: [] };
    },
  };
  return { ledger: async () => actor, sent };
};

type Start = { filled: string[]; root: string; next_index: number };
// A checkpoint for `n` notes: the frontier lanes name the note count they hold.
const startAt = (n: number, lane = (i: number) => `f${n}-${i}`): Start => ({
  filled: Array.from({ length: 64 }, (_, i) => lane(i)),
  root: hex32("e", n - 1),
  next_index: n,
});

// The pool keeps a checkpoint for each page from page 1 on (it upgraded on page 0), at the first commit
// on the page: note count k * P + offset. It answers the one at or below the page asked.
const poolOf = (state: { length: number }, { offset = 3, lane }: { offset?: number; lane?: (i: number) => string } = {}) => {
  const asked: number[] = [];
  const checkpoint = async (page: number): Promise<Start | null> => {
    asked.push(page);
    for (let k = page; k >= 1; k--) if (k * P + offset <= state.length) return startAt(k * P + offset, lane);
    return null;
  };
  return { checkpoint, asked };
};

// The tree's root as the prover computes it, modelled: the chain's root after the last leaf when the
// frontier is the honest one for its note count and the leaves are the chain's; any other input gives
// a root the chain never had.
const rootFrom = ({ start, leaves }: { start: Start; leaves: string[] }): string => {
  const n = start.next_index;
  const honest = start.filled.every((f, i) => f === `f${n}-${i}`) && leaves.every((l, i) => l === hex32("c", n + i));
  return honest ? hex32("e", n + leaves.length - 1) : "dd".repeat(32);
};

const range = (from: number, to: number, tag = "c") => Array.from({ length: to - from }, (_, i) => hex32(tag, from + i));

describe("the log copy from a tree checkpoint", () => {
  it("covering a birthday reads from the page of its checkpoint, not from the first page", async () => {
    const state = { length: 5 * P + 40 };
    const { ledger, sent } = ledgerOf(state);
    const { checkpoint, asked } = poolOf(state);
    const log = createLogCopy({ ledger, checkpoint, rootFrom });
    await log.cover(4 * P + 100);
    // page 4's checkpoint holds 4P+3 notes; its last note is on page 4, read from there
    expect(log.origin).toBe(4 * P + 3);
    expect(Math.min(...sent.reads)).toBe(4 * P);
    expect(sent.blocks).toBe(state.length - 4 * P);
    expect(asked).toEqual([4]);
    const tree = log.tree();
    expect(tree.start?.next_index).toBe(4 * P + 3);
    expect(tree.leaves).toEqual(range(4 * P + 3, state.length));
    expect(log.cursor).toBe(state.length);
    // the spent set holds every spend from the copy's first page on, at its position
    expect(log.spent.has(hex32("a", 4 * P + 2))).toBe(true);
    expect(log.spentAt.get(hex32("b", 5 * P))).toBe(5 * P);
    expect(log.spent.has(hex32("a", 4 * P - 2))).toBe(false);
    expect(log.leafAt(4 * P)).toBe(hex32("c", 4 * P));
    expect(log.leafAt(4 * P - 1)).toBeUndefined();
    // the blocks behind claimable payments come from the copy: the record as readNotes gives it
    expect(await log.blockAt(4 * P + 2)).toMatchObject({ position: 4 * P + 2, commitment: hex32("c", 4 * P + 2), nullifiers: [hex32("a", 4 * P + 2), hex32("b", 4 * P + 2)], ciphertext: "020102" });
    expect(await log.blockAt(4 * P - 1)).toBeUndefined();
    expect(await log.blockAt(state.length)).toBeUndefined();
  });

  it("a birthday before its page's first commit takes the checkpoint below (each query names a page the reads show)", async () => {
    const state = { length: 5 * P + 40 };
    const { ledger, sent } = ledgerOf(state);
    const { checkpoint, asked } = poolOf(state);
    const log = createLogCopy({ ledger, checkpoint, rootFrom });
    // 4P+1: page 4's checkpoint (4P+3 notes) holds more than the birthday; page 3's is taken
    await log.cover(4 * P + 1);
    expect(log.origin).toBe(3 * P + 3);
    expect(asked).toEqual([4, 3]);
    expect(Math.min(...sent.reads)).toBe(3 * P);
  });

  it("a checkpoint at the first note of its page is checked from the page before (its last note's block)", async () => {
    const state = { length: 3 * P + 10 };
    const { ledger, sent } = ledgerOf(state);
    const { checkpoint } = poolOf(state, { offset: 0 });
    const log = createLogCopy({ ledger, checkpoint, rootFrom });
    await log.cover(2 * P + 5);
    expect(log.origin).toBe(2 * P);
    expect(Math.min(...sent.reads)).toBe(P);
    expect(log.tree().leaves).toEqual(range(2 * P, state.length));
  });

  it("a checkpoint whose frontier does not give the chain's root is not used: the whole log is read", async () => {
    const state = { length: 3 * P + 10 };
    const { ledger } = ledgerOf(state);
    const { checkpoint } = poolOf(state, { lane: (i) => `forged-${i}` });
    const log = createLogCopy({ ledger, checkpoint, rootFrom });
    await log.cover(2 * P + 50);
    expect(log.origin).toBe(0);
    expect(log.tree().start).toBeNull();
    expect(log.tree().leaves).toEqual(range(0, state.length));
    expect(log.spent.has(hex32("a", 0))).toBe(true);
  });

  it("a pool without checkpoints (the method refused), or no root check, reads the whole log", async () => {
    const state = { length: 2 * P + 7 };
    const { ledger, sent } = ledgerOf(state);
    const refused = createLogCopy({ ledger, checkpoint: async () => Promise.reject(new Error("no such method")), rootFrom });
    await refused.cover(2 * P);
    expect(refused.origin).toBe(0);
    expect(refused.tree().leaves).toEqual(range(0, state.length));
    expect(Math.min(...sent.reads)).toBe(0);
    const { checkpoint, asked } = poolOf(state);
    const unchecked = createLogCopy({ ledger, checkpoint });
    await unchecked.cover(2 * P);
    expect(unchecked.origin).toBe(0);
    expect(asked).toEqual([]);
  });

  it("covering a lower position reads only the pages below the copy, to the checkpoint for it", async () => {
    const state = { length: 5 * P + 40 };
    const { ledger, sent } = ledgerOf(state);
    const { checkpoint } = poolOf(state);
    const log = createLogCopy({ ledger, checkpoint, rootFrom });
    await log.cover(4 * P + 100);
    const before = sent.blocks;
    await log.cover(2 * P + 200);
    expect(log.origin).toBe(2 * P + 3);
    // pages 2 and 3 only (the tip has not moved)
    expect(sent.blocks - before).toBe(2 * P);
    expect(log.tree().leaves).toEqual(range(2 * P + 3, state.length));
    // a spend first seen below what was held is placed at its own position
    expect(log.spentAt.get(hex32("a", 2 * P + 4))).toBe(2 * P + 4);
    await log.cover(0);
    expect(log.origin).toBe(0);
    expect(log.tree().start).toBeNull();
    expect(log.tree().leaves).toEqual(range(0, state.length));
    // covering a higher position never raises the start again
    await log.cover(4 * P + 100);
    expect(log.origin).toBe(0);
  });

  it("new blocks are taken as they come, and a shorter log starts the copy again", async () => {
    const state = { length: 3 * P + 10 };
    const { ledger } = ledgerOf(state);
    const { checkpoint } = poolOf(state);
    const log = createLogCopy({ ledger, checkpoint, rootFrom });
    await log.cover(2 * P + 50);
    state.length += 30;
    expect(await log.sync()).toBe(state.length);
    expect(log.tree().leaves).toEqual(range(2 * P + 3, state.length));
    expect(rootFrom(log.tree() as any)).toBe(hex32("e", state.length - 1));
    state.length = 2 * P + 60;
    await log.sync();
    expect(log.cursor).toBe(state.length);
    expect(log.tree().leaves).toEqual(range(log.origin, state.length));
  });

  it("treeStartOf refuses what is not a 64-lane checkpoint", () => {
    expect(treeStartOf(startAt(7))).toEqual(startAt(7));
    expect(treeStartOf({ ...startAt(7), filled: startAt(7).filled.slice(1) })).toBeNull();
    expect(treeStartOf({ ...startAt(7), next_index: 0 })).toBeNull();
    expect(treeStartOf({ ...startAt(7), next_index: 7n })).toBeNull();
    expect(treeStartOf(null)).toBeNull();
  });
});

describe("spendTree", () => {
  it("proves from the copy's checkpoint, at absolute positions", async () => {
    const state = { length: 3 * P + 10 };
    const { ledger } = ledgerOf(state);
    const { checkpoint } = poolOf(state);
    const log = createLogCopy({ ledger, checkpoint, rootFrom });
    await log.cover(2 * P + 50);
    const t = await spendTree({ log }, [hex32("c", 2 * P + 60), hex32("c", 3 * P + 2)]);
    expect(t.start?.next_index).toBe(2 * P + 3);
    expect(t.positions).toEqual([2 * P + 60, 3 * P + 2]);
    expect(t.leaves[t.positions[0] - t.start!.next_index]).toBe(hex32("c", 2 * P + 60));
  });

  it("a note below the copy's start lowers it to the first page, not to the note's page", async () => {
    const state = { length: 3 * P + 10 };
    const { ledger, sent } = ledgerOf(state);
    const { checkpoint } = poolOf(state);
    const log = createLogCopy({ ledger, checkpoint, rootFrom });
    await log.cover(2 * P + 50);
    const t = await spendTree({ log }, [hex32("c", P + 9), hex32("c", 3 * P + 2)]);
    expect(t.start).toBeNull();
    expect(log.origin).toBe(0);
    expect(t.positions).toEqual([P + 9, 3 * P + 2]);
    expect(sent.reads).toContain(0);
  });

  it("a note the log does not hold is refused", async () => {
    const state = { length: P + 10 };
    const { ledger } = ledgerOf(state);
    const log = createLogCopy({ ledger, checkpoint: async () => null, rootFrom });
    await expect(spendTree({ log }, [hex32("c", 3), hex32("9", 1)])).rejects.toThrow("input note not found in public log");
  });
});

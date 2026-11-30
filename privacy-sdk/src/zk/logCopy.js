// The public note log as the engine needs it, held in memory: the spent set (which notes are spent),
// the commitment leaves (the Merkle tree of every proof) and the blocks behind claimable payments.
// All are read whole on purpose: asking for one position tells whoever answers which note the client
// cares about.
//
// A pool that keeps tree checkpoints (`note_tree_checkpoint`) lets the copy start part-way through the
// log instead of at its first page. Given a position the reads already show (the account's birthday,
// where the note scan reads from), the copy takes the pool's checkpoint whose tree holds at most that
// many notes, and holds the tree from it and every block from its page on. The checkpoint is used only
// once the root it gives with the leaves after it equals the root the chain's last block records;
// otherwise, or when the pool keeps no checkpoints, the copy holds the whole log. A position below the
// start is reached only by lowering it, to a position the reads already show or to the first page.
// Every read is anonymous and starts at a page boundary.
import { BLOCKS_PER_PAGE } from "./config.js";
import { readNotes } from "./wallet.js";

/// The tree's frontier: 16 levels of 4 lanes, level by level (the pool and the prover agree on it).
const TREE_LANES = 64;

/// The value as a pool's tree checkpoint ({ filled, root, next_index }), or null.
export function treeStartOf(v) {
  if (typeof v !== "object" || v === null) return null;
  const { filled, root, next_index } = v;
  if (
    !Array.isArray(filled) ||
    filled.length !== TREE_LANES ||
    !filled.every((x) => typeof x === "string") ||
    typeof root !== "string" ||
    typeof next_index !== "number" ||
    !Number.isSafeInteger(next_index) ||
    next_index <= 0
  ) {
    return null;
  }
  return { filled: [...filled], root, next_index };
}

/// The page the copy starts at for a checkpoint: the one holding the checkpoint's last note, so the
/// block whose root the checkpoint ends at is held, and the checkpoint can be checked with no note after it.
const firstPageOf = (start) => (start === null ? 0 : Math.floor((start.next_index - 1) / BLOCKS_PER_PAGE));

/// `ledger`: the actor the log is read with (anonymous: the log is public). `checkpoint(page)`: the
/// pool's checkpoint at or below a page, or null. `rootFrom({ start, leaves })`: the root of the tree
/// from a checkpoint and the leaves after it (the prover's tree_root_from); it is how a checkpoint is
/// checked, and without it none is used.
export function createLogCopy({ ledger, checkpoint, rootFrom = null }) {
  // The first page held, and the checkpoint the tree starts at (null: the empty tree, page 0).
  let first = 0;
  let start = null;
  // The blocks (readNotes records) of positions [first * BLOCKS_PER_PAGE, cursor).
  const blocks = [];
  const base = () => first * BLOCKS_PER_PAGE;
  const cursorOf = () => base() + blocks.length;
  const leavesFrom = (position) => blocks.slice(position - base()).map((r) => r.commitment);
  const origin = () => (start === null ? 0 : start.next_index);
  // The root the chain records after the block before the cursor.
  let lastRoot = null;
  const spent = new Set();
  const spentAt = new Map();
  // The lowest position asked for with `cover`: where an empty copy starts.
  let floor = null;
  let filling = null;

  const take = (records) => {
    for (const r of records) {
      if (r.position !== cursorOf()) throw new Error("note log read is not contiguous");
      blocks.push(r);
      lastRoot = r.noteRootAfter;
      for (const nf of r.nullifiers) {
        spent.add(nf);
        if (!spentAt.has(nf)) spentAt.set(nf, r.position); // output 1 comes first
      }
    }
  };

  const reset = () => {
    first = 0;
    start = null;
    lastRoot = null;
    blocks.length = 0;
    spent.clear();
    spentAt.clear();
  };

  // A checkpoint is used only when the root it gives with the leaves after it is the chain's.
  const checks = (s) => {
    if (rootFrom === null || lastRoot === null || s.next_index < base() || s.next_index > cursorOf()) return false;
    try {
      return rootFrom({ start: s, leaves: leavesFrom(s.next_index) }) === lastRoot;
    } catch {
      return false;
    }
  };

  // The pool's checkpoint whose tree holds at most `position` notes, or null. Each query names
  // `position`'s page or a page below a checkpoint the pool gave: nothing the reads do not show.
  const checkpointFor = async (position) => {
    if (rootFrom === null || position <= 0) return null;
    let page = Math.floor(position / BLOCKS_PER_PAGE);
    for (;;) {
      const c = treeStartOf(await checkpoint(page).catch(() => null));
      if (c === null || c.next_index <= position) return c;
      page = Math.floor(c.next_index / BLOCKS_PER_PAGE) - 1;
      if (page < 0) return null;
    }
  };

  // Reads from the start of `page` to the tip, into an empty copy.
  const readFrom = async ({ actor, page, total }) => {
    first = page;
    take(await readNotes({ ledger: actor }, { from: page * BLOCKS_PER_PAGE, to: total }));
  };

  // Fills an empty copy from the checkpoint for `position` (once checked), else from the first page.
  const begin = async ({ actor, position, total }) => {
    const c = await checkpointFor(position);
    if (c !== null) {
      await readFrom({ actor, page: firstPageOf(c), total });
      if (checks(c)) {
        start = c;
        return;
      }
      reset();
    }
    await readFrom({ actor, page: 0, total });
  };

  // The records of pages [page, first), put before what the copy holds.
  const prepend = async ({ actor, page }) => {
    if (page >= first) return;
    const from = page * BLOCKS_PER_PAGE;
    const records = await readNotes({ ledger: actor }, { from, to: base() });
    if (records.length !== base() - from || records.some((r, i) => r.position !== from + i)) {
      throw new Error("note log read is not contiguous");
    }
    // a nullifier in these records was first spent here, below everything held
    const seen = new Set();
    for (const r of records) {
      for (const nf of r.nullifiers) {
        spent.add(nf);
        if (!seen.has(nf)) {
          seen.add(nf);
          spentAt.set(nf, r.position);
        }
      }
    }
    blocks.unshift(...records);
    first = page;
  };

  // Lowers the start so the copy holds `position`: to the checkpoint for it (once checked), else to
  // the first page with the empty tree.
  const lower = async ({ actor, position }) => {
    if (start === null || start.next_index <= position) return;
    const c = await checkpointFor(position);
    if (c !== null) {
      await prepend({ actor, page: firstPageOf(c) });
      if (checks(c)) {
        start = c;
        return;
      }
    }
    await prepend({ actor, page: 0 });
    start = null;
  };

  const fill = async () => {
    const actor = await ledger();
    const total = Number((await actor.status()).log_length);
    if (total < cursorOf()) reset();
    if (blocks.length === 0) {
      await begin({ actor, position: floor ?? 0, total });
      return total;
    }
    if (floor !== null && floor < origin()) await lower({ actor, position: floor });
    if (total > cursorOf()) take(await readNotes({ ledger: actor }, { from: cursorOf(), to: total }));
    return total;
  };

  // one read at a time: a second caller waits for the first, then reads only what is new
  const sync = async () => {
    while (filling !== null) await filling.catch(() => undefined);
    const next = fill();
    filling = next.finally(() => {
      filling = null;
    });
    return await next;
  };

  return {
    /// Records [origin's page, cursor) are known.
    get cursor() {
      return cursorOf();
    },
    /// The first position held for proofs and the spent set: the start checkpoint's note count, or 0.
    get origin() {
      return origin();
    },
    spent,
    spentAt,
    /// Brings the copy to the ledger's tip; returns the tip it reached.
    sync,
    /// Makes the copy hold every position from `position` on, lowering its start when needed, and brings
    /// it to the tip. `position` must be one the reads already show: the account's birthday, or 0.
    async cover(position) {
      if (!Number.isSafeInteger(position) || position < 0) throw new Error("a position to cover is a non-negative integer");
      floor = floor === null ? position : Math.min(floor, position);
      await sync();
    },
    /// The tree a proof is made from: the checkpoint it starts at (null: the empty tree) and the leaves after it.
    tree: () => ({ start: start === null ? null : { ...start, filled: [...start.filled] }, leaves: leavesFrom(origin()) }),
    /// The block at a position the copy holds ({ position, commitment, nullifiers, ciphertext, ... } as
    /// readNotes gives it), else undefined.
    blockAt: (position) => (position >= base() && position < cursorOf() ? blocks[position - base()] : undefined),
    /// The commitment at a position the copy holds, else undefined.
    leafAt: (position) => (position >= base() && position < cursorOf() ? blocks[position - base()].commitment : undefined),
  };
}

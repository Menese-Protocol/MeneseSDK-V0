// The public note log as the engine needs it: the spent set (which notes are spent), the commitment
// leaves (the Merkle tree of every proof) and the blocks behind claimable payments. All are read whole
// on purpose: asking for one position tells whoever answers which note the client cares about.
//
// A pool that keeps tree checkpoints (`note_tree_checkpoint`) lets the copy start part-way through the
// log instead of at its first page. Given a position the reads already show (the account's birthday,
// where the note scan reads from), the copy takes the pool's checkpoint whose tree holds at most that
// many notes, and holds the tree from it and every block from its page on. The checkpoint is used only
// once the root it gives with the leaves after it equals the root the chain's last block records;
// otherwise, or when the pool keeps no checkpoints, the copy holds the whole log. A position below the
// start is reached only by lowering it, to a position the reads already show or to the first page.
// Every read is anonymous and starts at a page boundary.
//
// Kept on the device (an account with vetKey custody and a cache key, given `device`): every full page
// of BLOCKS_PER_PAGE records is written as two sealed chunks that never change (the log is append-only):
// the page's records, and its compact form (commitments, nullifiers, roots after). A later page load
// reads the compact pages back, reads from the network only the last stored page (to check the copy is
// still the chain's) and what follows it, and reads a stored page's records back only when a block of
// it is asked for. Pages are written behind the reads, so writing never holds a read back. A stored
// copy that does not match the chain is discarded for a fresh read. Port of the package's log-mirror.ts
// (menese-shielded-icp), with this session's records kept in memory, so a first open reads nothing back.
//
// Every chunk is sealed with the account's cache key and names the pool and the page it holds. A proof
// built on a wrong copy fails closed (the ledger refuses an anchor it never had), so a wrong copy can
// cost a read, never value.
import nacl from "tweetnacl";
import { BLOCKS_PER_PAGE } from "./config.js";
import { readNotes } from "./wallet.js";

/// The tree's frontier: 16 levels of 4 lanes, level by level (the pool and the prover agree on it).
const TREE_LANES = 64;
const PREFIX = "picp-log/v1";
/// Full pages read back from the device kept in memory (a walk over the log reads one page at a time).
const RECENT_PAGES = 4;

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

const isStrings = (v) => Array.isArray(v) && v.every((x) => typeof x === "string");
const hex = (b) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");

/// The store keys of an account's copy: an opaque tag from its cache key (two accounts on one device keep
/// a copy each), and the pool (each pool's log is its own).
const tagOf = (cacheKey) => hex(nacl.hash(new Uint8Array([...new TextEncoder().encode("picp-log-mirror/v1"), ...cacheKey])).subarray(0, 12));

const compactOf = ({ canisterId, page, records }) => ({
  canisterId,
  page,
  commitments: records.map((r) => r.commitment),
  nullifiers: records.map((r) => r.nullifiers),
  roots: records.map((r) => r.noteRootAfter),
});

const sameCompact = (a, b) =>
  a.commitments.every((c, i) => c === b.commitments[i]) &&
  a.nullifiers.every((n, i) => n.join() === b.nullifiers[i].join()) &&
  a.roots.every((r, i) => r === b.roots[i]);

/// `ledger`: the actor the log is read with (anonymous: the log is public). `checkpoint(page)`: the
/// pool's checkpoint at or below a page, or null. `rootFrom({ start, leaves })`: the root of the tree
/// from a checkpoint and the leaves after it (the prover's tree_root_from); it is how a checkpoint is
/// checked, and without it none is used. `device()`: { account, store, ctx } once the account is known
/// (read at the first fill), or null; without it, or for an account that keeps nothing on the device,
/// the copy is held in memory only.
export function createLogCopy({ ledger, checkpoint, rootFrom = null, device = null }) {
  // The first page held, and the checkpoint the tree starts at (null: the empty tree, page 0).
  let first = 0;
  let start = null;
  // Commitments of positions [first * BLOCKS_PER_PAGE, cursor).
  const leaves = [];
  const base = () => first * BLOCKS_PER_PAGE;
  const cursorOf = () => base() + leaves.length;
  const origin = () => (start === null ? 0 : start.next_index);
  // The root the chain records after the block before the cursor.
  let lastRoot = null;
  const spent = new Set();
  const spentAt = new Map();
  // Full records read this session (readNotes records), by position.
  const held = new Map();
  // Pages [first, storedEnd) are on the device and checked against the chain.
  let storedEnd = 0;
  const recent = new Map();
  // The lowest position asked for with `cover`: where an empty copy starts.
  let floor = null;
  let filling = null;
  let loaded = false;
  // Writing to the device runs behind the reads, one write at a time; `generation` changes when the
  // copy is reset, and a write queued before stops.
  let saving = Promise.resolve();
  let generation = 0;
  let persist; // undefined: not looked at yet; null: nothing kept on the device

  // undefined while the account is not known yet (asked again at the next fill)
  const persistOf = () => {
    if (persist !== undefined) return persist;
    const d = device ? device() : null;
    if (device && d === null) return undefined;
    const ok = d && d.store && d.ctx && d.account && d.account.custody === "ii-vetkey" && d.account.cacheKey instanceof Uint8Array && d.account.cacheKey.length === 32;
    persist = ok ? { store: d.store, key: d.account.cacheKey, canisterId: d.ctx.zkLedger, host: d.ctx.host, tag: tagOf(d.account.cacheKey) } : null;
    return persist;
  };
  const keyOf = (name) => `${PREFIX}/${persist.canisterId}/${persist.tag}/${name}`;
  const write = async (name, record) => {
    const nonce = nacl.randomBytes(24);
    const boxed = nacl.secretbox(new TextEncoder().encode(JSON.stringify(record)), nonce, persist.key);
    const blob = new Uint8Array(24 + boxed.length);
    blob.set(nonce, 0);
    blob.set(boxed, 24);
    await persist.store.set(keyOf(name), blob);
  };
  const read = async (name) => {
    const blob = await persist.store.get(keyOf(name));
    if (!(blob instanceof Uint8Array) || blob.length < 24 + 16) return null;
    const opened = nacl.secretbox.open(blob.subarray(24), blob.subarray(0, 24), persist.key);
    if (!opened) return null;
    try {
      return JSON.parse(new TextDecoder().decode(opened));
    } catch {
      return null;
    }
  };

  // A stored record of this pool at `page`, or null.
  const compactPageOf = (r, page) =>
    r && r.canisterId === persist.canisterId && r.page === page &&
    isStrings(r.commitments) && r.commitments.length === BLOCKS_PER_PAGE &&
    Array.isArray(r.nullifiers) && r.nullifiers.length === BLOCKS_PER_PAGE && r.nullifiers.every(isStrings) &&
    Array.isArray(r.roots) && r.roots.length === BLOCKS_PER_PAGE && r.roots.every((x) => x === null || typeof x === "string")
      ? r
      : null;
  const fullPageOf = (r, page) =>
    r && r.canisterId === persist.canisterId && r.page === page && Array.isArray(r.records) && r.records.length === BLOCKS_PER_PAGE &&
    r.records.every((x, i) => x && x.position === page * BLOCKS_PER_PAGE + i)
      ? r
      : null;
  // The stored head ({ pages, origin, start }) of this pool and host, or null. A head whose first page is
  // not its start's page is refused.
  const headOf = (r) => {
    if (!r || r.canisterId !== persist.canisterId || r.host !== persist.host || !Number.isSafeInteger(r.pages) || r.pages < 0) return null;
    const s = r.start == null ? null : treeStartOf(r.start);
    if (r.start != null && s === null) return null;
    const o = r.origin ?? 0;
    return Number.isSafeInteger(o) && o === firstPageOf(s) ? { pages: r.pages, origin: o, start: s } : null;
  };

  const take = (records) => {
    for (const r of records) {
      if (r.position !== cursorOf()) throw new Error("note log read is not contiguous");
      leaves.push(r.commitment);
      lastRoot = r.noteRootAfter;
      for (const nf of r.nullifiers) {
        spent.add(nf);
        if (!spentAt.has(nf)) spentAt.set(nf, r.position); // output 1 comes first
      }
      held.set(r.position, r);
    }
  };

  const reset = () => {
    generation++;
    first = 0;
    start = null;
    lastRoot = null;
    leaves.length = 0;
    spent.clear();
    spentAt.clear();
    held.clear();
    recent.clear();
    storedEnd = 0;
  };

  // A checkpoint is used only when the root it gives with the leaves after it is the chain's.
  const checks = (s) => {
    if (rootFrom === null || lastRoot === null || s.next_index < base() || s.next_index > cursorOf()) return false;
    try {
      return rootFrom({ start: s, leaves: leaves.slice(s.next_index - base()) }) === lastRoot;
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

  const writePage = async (page, records) => {
    await write(`rec/${page}`, { canisterId: persist.canisterId, page, records });
    await write(`idx/${page}`, compactOf({ canisterId: persist.canisterId, page, records }));
  };
  const writeHead = () => write("head", { canisterId: persist.canisterId, host: persist.host, pages: storedEnd - first, origin: first, start });

  // Queues writing the full pages held in memory and not yet stored, then the head. A write never
  // holds a read back; a failed write leaves the copy in memory as it is (the next sync tries again).
  const flush = () => {
    if (!persist) return;
    const gen = generation;
    saving = saving
      .then(async () => {
        if (gen !== generation) return;
        const complete = Math.floor(cursorOf() / BLOCKS_PER_PAGE);
        const before = storedEnd;
        try {
          for (let p = storedEnd; p < complete && gen === generation; p++) {
            const records = [];
            for (let i = 0; i < BLOCKS_PER_PAGE; i++) {
              const r = held.get(p * BLOCKS_PER_PAGE + i);
              if (r === undefined) return; // not held this session: stored already, or never read
              records.push(r);
            }
            await writePage(p, records);
            // stop if the copy changed under the write (reset, or pages put before it): the next flush goes on
            if (gen !== generation || storedEnd !== p) return;
            storedEnd = p + 1;
          }
        } finally {
          if (gen === generation && storedEnd > before) await writeHead();
        }
      })
      .catch(() => undefined);
  };

  // Reads from the start of `page` to the tip, into an empty copy.
  const readFrom = async ({ actor, page, total }) => {
    first = page;
    storedEnd = page;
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

  // The records of pages [page, first), put before what the copy holds (and on the device, when the
  // pages after them are there).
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
      held.set(r.position, r);
    }
    leaves.unshift(...records.map((r) => r.commitment));
    const oldFirst = first;
    const onDevice = !!persist && storedEnd > oldFirst;
    first = page;
    // nothing stored yet: the pages are stored from the new first page on, by the next flush
    if (!onDevice) storedEnd = first;
    else {
      // the new pages go on the device before the head that names them
      const gen = generation;
      saving = saving
        .then(async () => {
          for (let p = page; p < oldFirst && gen === generation; p++) {
            const at = (p - page) * BLOCKS_PER_PAGE;
            await writePage(p, records.slice(at, at + BLOCKS_PER_PAGE));
          }
          if (gen === generation) await writeHead();
        })
        .catch(() => undefined);
    }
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
        flush();
        return;
      }
    }
    await prepend({ actor, page: 0 });
    start = null;
    flush();
  };

  // The stored copy, read once a page load: used when its last page is still the chain's (and, when it
  // starts at a checkpoint, that checkpoint still gives the chain's root); otherwise dropped.
  const loadFromDevice = async ({ actor, total }) => {
    const head = headOf(await read("head").catch(() => null));
    if (head === null) return;
    const pages = [];
    for (let p = head.origin; p < head.origin + head.pages; p++) {
      const c = compactPageOf(await read(`idx/${p}`).catch(() => null), p);
      if (c === null) break;
      pages.push(c);
    }
    if (pages.length === 0) return;
    const last = pages[pages.length - 1];
    const fresh = total >= (last.page + 1) * BLOCKS_PER_PAGE ? await readNotes({ ledger: actor }, { from: last.page * BLOCKS_PER_PAGE, to: total }) : [];
    const check = fresh.slice(0, BLOCKS_PER_PAGE);
    if (check.length === BLOCKS_PER_PAGE && sameCompact(compactOf({ canisterId: persist.canisterId, page: last.page, records: check }), last)) {
      first = pages[0].page;
      for (const page of pages) {
        page.commitments.forEach((cm, i) => {
          const position = page.page * BLOCKS_PER_PAGE + i;
          leaves.push(cm);
          lastRoot = page.roots[i];
          for (const nf of page.nullifiers[i]) {
            spent.add(nf);
            if (!spentAt.has(nf)) spentAt.set(nf, position);
          }
        });
      }
      storedEnd = last.page + 1;
      // the checked page's records came from the network: held, so its blocks need no read back
      for (const r of check) held.set(r.position, r);
      take(fresh.slice(BLOCKS_PER_PAGE));
      if (head.start === null || checks(head.start)) {
        start = head.start;
        flush();
        return;
      }
    }
    // not this chain's log any more: start again, and say so on the device first
    reset();
    await write("head", { canisterId: persist.canisterId, host: persist.host, pages: 0 }).catch(() => undefined);
  };

  const fill = async () => {
    const actor = await ledger();
    const total = Number((await actor.status()).log_length);
    if (!loaded) {
      const p = persistOf();
      if (p !== undefined) {
        loaded = true;
        // a stored copy is taken only into an empty one (a copy filled before the account was known keeps
        // what it read, and stores it from here on)
        if (p && leaves.length === 0) await loadFromDevice({ actor, total });
        else if (p) flush();
      }
    }
    if (total < cursorOf()) reset();
    if (leaves.length === 0) {
      await begin({ actor, position: floor ?? 0, total });
      flush();
      return total;
    }
    if (floor !== null && floor < origin()) await lower({ actor, position: floor });
    if (total > cursorOf()) {
      take(await readNotes({ ledger: actor }, { from: cursorOf(), to: total }));
      flush();
    }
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
    tree: () => ({ start: start === null ? null : { ...start, filled: [...start.filled] }, leaves: leaves.slice(origin() - base()) }),
    /// The block at a position the copy holds ({ position, commitment, nullifiers, ciphertext, ... } as
    /// readNotes gives it): from this session's reads, else read back from the device a page at a time;
    /// undefined when neither holds it.
    async blockAt(position) {
      const r = held.get(position);
      if (r !== undefined || !persist || position < base() || position >= storedEnd * BLOCKS_PER_PAGE) return r;
      const p = Math.floor(position / BLOCKS_PER_PAGE);
      let page = recent.get(p);
      if (page === undefined) {
        page = fullPageOf(await read(`rec/${p}`).catch(() => null), p) ?? undefined;
        if (page === undefined) return undefined;
        recent.set(p, page);
        if (recent.size > RECENT_PAGES) recent.delete(recent.keys().next().value);
      }
      return page.records[position - p * BLOCKS_PER_PAGE];
    },
    /// The commitment at a position the copy holds, else undefined.
    leafAt: (position) => (position >= base() && position < cursorOf() ? leaves[position - base()] : undefined),
    /// Resolves once every page queued for the device is written (or its write failed).
    saved: () => saving,
  };
}

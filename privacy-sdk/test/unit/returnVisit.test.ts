// @vitest-environment node
// A return visit's balance: the payment search reads its pages several at once and from where this device
// got to (claims.js findClaims), what it found is kept sealed on the device and checked where it was left
// (saveClaimsCache / loadClaimsCache); the notes saved at the last sync can be read with no network call to
// show meanwhile (wallet.peekCache, which takes no network actor at all); and filing the birthday does not hold the balance back (syncWallet).
import nacl from "tweetnacl";
import { describe, expect, it, vi } from "vitest";

// An envelope "opens" for the key when its first byte is 1; the payload follows it.
vi.mock("@dfinity/vetkeys", () => ({
  IbeCiphertext: {
    deserialize: (e: Uint8Array) => ({
      decrypt: () => {
        if (e[0] !== 1) throw new Error("not addressed to this key");
        return e.slice(1, 81);
      },
    }),
  },
}));
const anon = { current: null as any };
vi.mock("../../src/zk/ic.js", async (original) => ({ ...(await original<any>()), anonymousLedger: async () => anon.current }));

const { encodePayload, findClaims, ClaimLogChanged, saveClaimsCache, loadClaimsCache } = await import("../../src/zk/claims.js");
const { saveCache, peekCache, syncWallet } = await import("../../src/zk/wallet.js");

const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");
const hex32 = (n: number) => n.toString(16).padStart(64, "0");
const hashOf = (e: Uint8Array) => hex(nacl.hash(e).slice(0, 32));
const mine = (i: number) => i % 5 === 0;

function claimLog(length: number) {
  const envelopes = Array.from({ length }, (_, i) => {
    const e = new Uint8Array(216);
    if (mine(i)) {
      e[0] = 1;
      e.set(encodePayload({ part: 0, parts: 1, v: BigInt(i + 1), rcm: hex32(i), otkNk: hex32(1000 + i) }), 1);
    } else {
      e[0] = 2;
      e[1] = i % 256;
      e[2] = i >> 8;
    }
    return e;
  });
  const seen = { reads: [] as number[], inFlight: 0, most: 0 };
  const actor = {
    claim_status: async () => ({ total: BigInt(envelopes.length), envelope_len: 216n }),
    claim_envelopes: async (start: bigint, count: bigint) => {
      seen.inFlight++;
      seen.most = Math.max(seen.most, seen.inFlight);
      await new Promise((r) => setTimeout(r, 5));
      seen.inFlight--;
      const s = Number(start);
      seen.reads.push(s);
      const records = envelopes.slice(s, Math.min(envelopes.length, s + Number(count))).map((envelope, j) => ({
        envelope,
        time: BigInt(s + j),
        index: BigInt(s + j),
        note_position: BigInt(s + j),
      }));
      return { total: BigInt(envelopes.length), records };
    },
  };
  return { envelopes, seen, actor };
}
// the SDK binds what it saves to the pool and host it is configured with (configureZk)
const { configureZk } = await import("../../src/zk/config.js");
const pool = (zkLedger: string) => configureZk({ host: "https://h", zkLedger, token: "t", directory: "d" });
pool("pool-a");
const actors = {};
const vetKey = {};

describe("the payment search", () => {
  it("finds every envelope addressed to the key, newest first, reading its pages several at once", async () => {
    const log = claimLog(47);
    anon.current = log.actor;
    const found = await findClaims(actors, vetKey, { pageSize: 10 });
    expect(found.opened.map((o: any) => Number(o.r.index))).toEqual([45, 40, 35, 30, 25, 20, 15, 10, 5, 0]);
    expect(found.opened.map((o: any) => o.p.v)).toEqual([46n, 41n, 36n, 31n, 26n, 21n, 16n, 11n, 6n, 1n]);
    expect([...log.seen.reads].sort((a, b) => a - b)).toEqual([0, 10, 20, 30, 40]);
    expect(log.seen.most).toBeGreaterThan(1);
    expect(found.cursor).toBe(47);
    expect(found.lastHash).toBe(hashOf(log.envelopes[46]));
  });

  it("from where this device got to, reads only from that page on and returns only what is new", async () => {
    const log = claimLog(47);
    anon.current = log.actor;
    const found = await findClaims(actors, vetKey, { pageSize: 10, from: 23, check: { index: 22, hash: hashOf(log.envelopes[22]) } });
    expect(found.opened.map((o: any) => Number(o.r.index))).toEqual([45, 40, 35, 30, 25]);
    expect([...log.seen.reads].sort((a, b) => a - b)).toEqual([20, 30, 40]);
  });

  it("nothing new: no page is read without a check, and the check's page with one", async () => {
    const log = claimLog(47);
    anon.current = log.actor;
    const none = await findClaims(actors, vetKey, { pageSize: 10, from: 47 });
    expect(none.opened).toEqual([]);
    expect(log.seen.reads).toEqual([]);
    const checked = await findClaims(actors, vetKey, { pageSize: 10, from: 47, check: { index: 46, hash: hashOf(log.envelopes[46]) } });
    expect(checked.lastHash).toBe(hashOf(log.envelopes[46]));
    expect(log.seen.reads).toEqual([40]);
  });

  it("a log that changed where the search was left, or got shorter, is refused", async () => {
    const log = claimLog(47);
    anon.current = log.actor;
    await expect(findClaims(actors, vetKey, { pageSize: 10, from: 23, check: { index: 22, hash: hashOf(log.envelopes[21]) } })).rejects.toBeInstanceOf(ClaimLogChanged);
    anon.current = claimLog(20).actor;
    await expect(findClaims(actors, vetKey, { pageSize: 10, from: 23, check: { index: 22, hash: hashOf(log.envelopes[22]) } })).rejects.toBeInstanceOf(ClaimLogChanged);
  });
});

const memoryStore = () => {
  const m = new Map<string, Uint8Array>();
  return { m, get: async (k: string) => m.get(k), set: async (k: string, v: Uint8Array) => void m.set(k, v), delete: async (k: string) => void m.delete(k) };
};
const vetkeyAccount = () => {
  const kp = nacl.box.keyPair();
  return { custody: "ii-vetkey", cacheKey: nacl.randomBytes(32), birthdayKey: nacl.randomBytes(32), nk: "nk", pk: "pk", encSk: kp.secretKey, encPk: kp.publicKey };
};

describe("the search kept on this device", () => {
  const claims = [{ part: 0, parts: 1, v: 5n, otkNk: "ab", position: 3, time: 7n, note: { v: 5n, rho: "r", rcm: "c", cm: "m" }, nk: "ab", spent: false }];

  it("comes back as saved, with where it was left to check, amounts as BigInts even when the page gives BigInt a toJSON", async () => {
    // as a page that uses the SDK may have done: a toJSON on BigInt (a JSON replacer then sees strings)
    const had = Object.getOwnPropertyDescriptor(BigInt.prototype, "toJSON");
    Object.defineProperty(BigInt.prototype, "toJSON", { value: function (this: bigint) { return this.toString(); }, configurable: true, writable: true });
    try {
      const store = memoryStore();
      const account = vetkeyAccount();
      expect(await saveClaimsCache(actors, account, { cursor: 47, claims, lastHash: "h46" }, store)).toBe(true);
      const back = await loadClaimsCache(actors, account, store);
      expect(back).toEqual({ cursor: 47, claims, check: { index: 46, hash: "h46" } });
    } finally {
      if (had) Object.defineProperty(BigInt.prototype, "toJSON", had);
      else delete (BigInt.prototype as any).toJSON;
    }
  });

  it("is nothing under another key, for another pool, or damaged; an account without vetKey custody saves nothing", async () => {
    const store = memoryStore();
    const account = vetkeyAccount();
    await saveClaimsCache(actors, account, { cursor: 47, claims, lastHash: "h46" }, store);
    expect(await loadClaimsCache(actors, vetkeyAccount(), store)).toBeNull();
    pool("pool-b");
    expect(await loadClaimsCache(actors, account, store)).toBeNull();
    // and pool a's record put where pool b's would be is still not pool b's: the record names its pool
    store.m.set("picp-claims-cache/v1/pool-b", store.m.get("picp-claims-cache/v1/pool-a"));
    expect(await loadClaimsCache(actors, account, store)).toBeNull();
    store.m.delete("picp-claims-cache/v1/pool-b");
    pool("pool-a");
    expect(await loadClaimsCache(actors, account, store)).not.toBeNull();
    const [k, blob] = [...store.m.entries()][0];
    const bad = blob.slice();
    bad[bad.length - 1] ^= 1;
    store.m.set(k, bad);
    expect(await loadClaimsCache(actors, account, store)).toBeNull();
    const other = memoryStore();
    expect(await saveClaimsCache(actors, { ...account, custody: "throwaway-memory" }, { cursor: 47, claims, lastHash: "h46" }, other)).toBe(false);
    expect(other.m.size).toBe(0);
  });
});

// A note log of `length` blocks, none of them this account's.
const noteLedger = (length: number) => ({
  status: async () => ({ log_length: BigInt(length) }),
  icrc3_get_blocks: async ([{ start, length: n }]: { start: bigint; length: bigint }[]) => {
    const s = Number(start);
    const blocks = Array.from({ length: Math.max(0, Math.min(length, s + Number(n)) - s) }, (_, i) => ({
      id: BigInt(s + i),
      block: {
        Map: [
          ["note_position", { Nat: BigInt(s + i) }],
          ["commitment", { Blob: nacl.hash(new Uint8Array([s + i])).slice(0, 32) }],
          ["origin", { Text: "transfer" }],
          ["note_ciphertext", { Blob: nacl.randomBytes(120) }],
          ["nullifiers", { Array: [] }],
          ["note_root_after", { Blob: nacl.hash(new Uint8Array([s + i, 1])).slice(0, 32) }],
        ],
      },
    }));
    return { log_length: BigInt(length), blocks, archived_blocks: [] };
  },
});
const fakeWasm = { note_commitment_hex: () => "none", note_nullifier_hex: () => "none" };

describe("the last balance seen, and filing the birthday", () => {
  it("the notes saved at the last sync are read with no network call", async () => {
    const store = memoryStore();
    const account = vetkeyAccount();
    const notes = [{ v: 5n, rho: "r1", rcm: "c1", cm: "m1", position: 1 }, { v: 7n, rho: "r2", rcm: "c2", cm: "m2", position: 2 }];
    await saveCache({ ...actors, ledger: noteLedger(4) }, account, { notes, cursor: 4, birthday: 0 }, store);
    const offline = new Proxy({}, { get: () => () => { throw new Error("no network call may be made"); } });
    const seen = await peekCache(account, store);
    expect(seen).toEqual({ notes, cursor: 4 });
    expect(await peekCache(vetkeyAccount(), store)).toBeNull();
    // nor what was saved for another pool
    pool("pool-b");
    expect(await peekCache(account, store)).toBeNull();
    pool("pool-a");
  });

  it("the sync returns its notes while the birthday is still being filed, and files it", async () => {
    const filed: Uint8Array[] = [];
    const directory = {
      get_birthday: async () => [],
      set_birthday: (ct: Uint8Array) => {
        filed.push(ct);
        return new Promise(() => undefined); // the directory never answers
      },
    };
    const a = { ...actors, ledger: noteLedger(6), directory };
    const r = await syncWallet(a, fakeWasm, vetkeyAccount(), { birthdayRecovery: true, publishInBackground: true });
    expect(r.cursor).toBe(6);
    expect(filed.length).toBe(0); // returned before the filing reached the directory
    await new Promise((res) => setTimeout(res, 50));
    expect(filed.length).toBe(1); // and it is still filed

    // without it, the sync waits for the directory (what the engine no longer asks for)
    const waited = await Promise.race([
      syncWallet(a, fakeWasm, vetkeyAccount(), { birthdayRecovery: true }).then(() => "returned"),
      new Promise((r) => setTimeout(() => r("still waiting"), 300)),
    ]);
    expect(waited).toBe("still waiting");
  });
});

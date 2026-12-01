// @vitest-environment node
// A first open's balance: the X25519 of each note done by Web Crypto gives exactly tweetnacl's box key
// (x25519.js), so envelopes open exactly as before (wallet.openEnvelopes); and the note search reads the
// engine's copy of the log, so the log is read once, not twice, with the same notes found.
import { webcrypto } from "node:crypto";
import nacl from "tweetnacl";
import { describe, expect, it } from "vitest";
import { BLOCKS_PER_PAGE } from "../../src/zk/config.js";
import { createLogCopy } from "../../src/zk/logCopy.js";
import { boxKeys } from "../../src/zk/x25519.js";
import { openEnvelope, openEnvelopes, scanNotes, sealNote } from "../../src/zk/wallet.js";

const subtle = webcrypto.subtle as unknown as SubtleCrypto;
const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");
const fromHex = (h: string) => Uint8Array.from(Buffer.from(h, "hex"));

// Low-order and non-canonical u-coordinates (libsodium's blocklist), with and without the top bit set.
const EDGE = [
  "0000000000000000000000000000000000000000000000000000000000000000",
  "0100000000000000000000000000000000000000000000000000000000000000",
  "e0eb7a7c3b41b8ae1656e3faf19fc46ada098deb9c32b1fd866205165f49b800",
  "5f9c95bca3508c24b1d0b1559c83ef5b04445cc4581c8e86d8224eddd09f1157",
  "ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
  "edffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
  "eeffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
].flatMap((h) => [h, h.slice(0, 62) + (parseInt(h.slice(62), 16) | 0x80).toString(16)]);

// A Web Crypto that counts the X25519 it does, optionally with one output bit flipped (a planted fault).
const counting = (flip = false) => {
  const n = { derived: 0 };
  const s = {
    importKey: (...a: any[]) => (subtle.importKey as any)(...a),
    deriveBits: async (...a: any[]) => {
      const bits = new Uint8Array(await (subtle.deriveBits as any)(...a));
      n.derived++;
      if (flip) bits[0] ^= 1;
      return bits.buffer;
    },
  } as unknown as SubtleCrypto;
  return { s, n };
};

describe("box keys by Web Crypto equal tweetnacl's", () => {
  it("for random keys, and for every low-order and non-canonical public key", async () => {
    for (let round = 0; round < 4; round++) {
      const sk = nacl.box.keyPair().secretKey;
      const pks = [...Array.from({ length: 500 }, () => nacl.randomBytes(32)), ...EDGE.map(fromHex)];
      const { s, n } = counting();
      const got = await boxKeys(pks, sk, { subtle: s });
      expect(got.map(hex)).toEqual(pks.map((pk) => hex(nacl.box.before(pk, sk))));
      expect(n.derived).toBeGreaterThanOrEqual(500); // the native path did the work
    }
  });

  it("without Web Crypto X25519, tweetnacl does all of it", async () => {
    const sk = nacl.box.keyPair().secretKey;
    const pks = Array.from({ length: 50 }, () => nacl.randomBytes(32));
    const got = await boxKeys(pks, sk, { subtle: undefined as unknown as SubtleCrypto });
    expect(got.map(hex)).toEqual(pks.map((pk) => hex(nacl.box.before(pk, sk))));
  });

  it("a wrong native output is caught by the comparison (planted fault)", async () => {
    const sk = nacl.box.keyPair().secretKey;
    const pks = Array.from({ length: 20 }, () => nacl.randomBytes(32));
    const got = await boxKeys(pks, sk, { subtle: counting(true).s });
    expect(got.map(hex)).not.toEqual(pks.map((pk) => hex(nacl.box.before(pk, sk))));
  });
});

describe("openEnvelopes is openEnvelope, envelope by envelope", () => {
  it("own notes (tagged and untagged), others' notes, corrupt, short and low-order envelopes", async () => {
    const me = nacl.box.keyPair();
    const other = nacl.box.keyPair();
    const envs: Uint8Array[] = [];
    for (let i = 0; i < 60; i++) {
      const note = { v: BigInt(1000 + i), rho: `rho${i}`, rcm: `rcm${i}` };
      envs.push(sealNote(i % 3 === 0 ? me.publicKey : other.publicKey, note, { viewTag: i % 2 === 0 }));
    }
    const corrupt = envs[0].slice();
    corrupt[corrupt.length - 1] ^= 1;
    envs.push(corrupt, new Uint8Array(40), ...EDGE.map((h) => { const e = envs[3].slice(); e.set(fromHex(h), 0); return e; }));
    const got = await openEnvelopes(me.secretKey, envs);
    expect(got).toEqual(envs.map((e) => openEnvelope(me.secretKey, e)));
    expect(got.filter(Boolean).length).toBe(20);
  });
});

// A ledger of notes: every 7th is the account's, and every other one of those is spent 3 notes later.
const fakeWasm = {
  note_commitment_hex: (v: bigint, pk: string, rho: string, rcm: string) => hex(nacl.hash(new TextEncoder().encode(`cm|${v}|${pk}|${rho}|${rcm}`)).slice(0, 32)),
  note_nullifier_hex: (nk: string, rho: string) => hex(nacl.hash(new TextEncoder().encode(`nf|${nk}|${rho}`)).slice(0, 32)),
};
const me = nacl.box.keyPair();
const account = { nk: "nk-me", pk: "pk-me", encSk: me.secretKey, encPk: me.publicKey };
const someone = nacl.box.keyPair();
const LENGTH = 2 * BLOCKS_PER_PAGE + 100;
const blocks = Array.from({ length: LENGTH }, (_, i) => {
  const mine = i % 7 === 0;
  const note = { v: BigInt(i + 1), rho: `rho-${i}`, rcm: `rcm-${i}` };
  const cm = fakeWasm.note_commitment_hex(note.v, mine ? account.pk : "pk-someone", note.rho, note.rcm);
  const nullifiers = i % 14 === 3 ? [fakeWasm.note_nullifier_hex(account.nk, `rho-${i - 3}`)] : [];
  return {
    id: BigInt(i),
    block: {
      Map: [
        ["note_position", { Nat: BigInt(i) }],
        ["commitment", { Blob: fromHex(cm) }],
        ["origin", { Text: "transfer" }],
        ["note_ciphertext", { Blob: sealNote(mine ? me.publicKey : someone.publicKey, note) }],
        ["nullifiers", { Array: nullifiers.map((nf) => ({ Blob: fromHex(nf) })) }],
        ["note_root_after", { Blob: fromHex(cm) }],
      ],
    },
  };
});
const ledgerOf = () => {
  const sent = { blocks: 0 };
  const ledger = {
    status: async () => ({ log_length: BigInt(LENGTH) }),
    icrc3_get_blocks: async ([{ start, length }]: { start: bigint; length: bigint }[]) => {
      const from = Number(start);
      const to = Math.min(LENGTH, from + Number(length));
      sent.blocks += to - from;
      return { log_length: BigInt(LENGTH), blocks: blocks.slice(from, to), archived_blocks: [] };
    },
  };
  return { ledger, sent };
};

describe("the note search reads the engine's copy of the log", () => {
  for (const birthday of [0, BLOCKS_PER_PAGE + 40]) {
    it(`finds the same notes and reads each block once, not twice (birthday ${birthday})`, async () => {
      const plain = ledgerOf();
      const before = await scanNotes({ ledger: plain.ledger }, fakeWasm, account, { birthday });
      // what the engine did before: the search's own read, then its copy of the log from the birthday
      await createLogCopy({ ledger: async () => plain.ledger, checkpoint: async () => null }).cover(birthday);

      const withCopy = ledgerOf();
      const log = createLogCopy({ ledger: async () => withCopy.ledger, checkpoint: async () => null });
      const after = await scanNotes({ ledger: withCopy.ledger, log }, fakeWasm, account, { birthday });
      await log.cover(birthday); // the engine's own cover after the search: nothing left to read

      expect(after).toEqual(before);
      expect(after.notes.length).toBeGreaterThan(0);
      expect(after.notes.every((n: any) => n.position % 14 === 7)).toBe(true); // spent ones are out
      // before: the search read from its birthday's page, and the copy (no pool checkpoints) the whole log
      expect(plain.sent.blocks).toBe(LENGTH - Math.floor(birthday / BLOCKS_PER_PAGE) * BLOCKS_PER_PAGE + LENGTH);
      expect(withCopy.sent.blocks).toBe(LENGTH);
    });
  }

  it("a cached cursor still searches only the tail, from the copy", async () => {
    const { ledger, sent } = ledgerOf();
    const log = createLogCopy({ ledger: async () => ledger, checkpoint: async () => null });
    const cursor = LENGTH - 50;
    const tail = await scanNotes({ ledger, log }, fakeWasm, account, { birthday: 0, cursor });
    const direct = await scanNotes({ ledger: ledgerOf().ledger }, fakeWasm, account, { birthday: 0, cursor });
    expect(tail).toEqual(direct);
    expect(tail.scanned).toBe(50);
    expect(sent.blocks).toBe(LENGTH);
  });
});

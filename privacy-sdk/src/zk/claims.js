// Claimable private payments, client half — Menese DeFi Team.
//
// A payment to an ICP principal that has never used the shielded ledger. The value is locked to a
// ONE-TIME key derived from the sender's own key; the one-time key and each note's opening travel
// to the recipient's principal in a vetKeys IBE ciphertext (the "envelope"), which the ledger binds
// to the proof and logs. The recipient's normal sign-in vetKey decrypts it. The sender can take an
// unclaimed payment back at any time; whoever spends the one-time notes first wins.
//
// The transfer statement spends exactly two notes, so a claimable payment is two transfers, each
// creating one note for the same one-time key, and is claimed (or cancelled) in one transfer.
import nacl from "tweetnacl";
import { IbeCiphertext } from "@dfinity/vetkeys";
import { Principal } from "@dfinity/principal";
import { hexToBytes, bytesToHex, anonymousLedger } from "./ic.js";
import { privateTransferEx, readNotes, openEnvelope, newPayment, orderIdBytes, boundOrderId, ZERO_FIELD } from "./wallet.js";
import { CLAIM_PAYLOAD_LEN, concat, sealClaim, claimBinding } from "./envelope.js";
import { CANISTERS, HOST } from "./config.js";

export { CLAIM_PAYLOAD_LEN, CLAIM_ENVELOPE_LEN, sealClaim, decoyEnvelope, claimBinding, decoyFor } from "./envelope.js";
const PAYLOAD_VERSION = 1;
const enc = new TextEncoder();

/// The one-time key for a claimable payment: deterministic in the sender's spend key and the first
/// input nullifier of the payment's FIRST transfer, so the sender can always recompute it.
/// SHA-512 output (64 B) is reduced into the scalar field by the prover's field_from_seed.
export function oneTimeKey(wasm, senderNkHex, firstNfHex) {
  const seed = nacl.hash(concat(enc.encode("picp-claim-otk/v1"), hexToBytes(senderNkHex), hexToBytes(firstNfHex)));
  const nk = wasm.field_from_seed(seed);
  return { nk, pk: wasm.shielded_address(nk) };
}

/// The commitment randomness of one claimable note written by earlier client versions,
/// deterministic in the sender's key and that transfer's first input nullifier.
export function claimRcm(wasm, senderNkHex, nfHex) {
  return wasm.field_from_seed(nacl.hash(concat(enc.encode("picp-claim-rcm/v1"), hexToBytes(senderNkHex), hexToBytes(nfHex))));
}

/// The payment seed of one claimable note (wallet.js newPayment): deterministic in the sender's key
/// and that transfer's first input nullifier, so the sender can always recompute it. Revealing it
/// in a receipt reveals nothing about the sender's key (it is a hash output).
export function claimPaySeed(senderNkHex, nfHex) {
  return bytesToHex(nacl.hash(concat(enc.encode("picp-claim-pay-seed/v1"), hexToBytes(senderNkHex), hexToBytes(nfHex))).slice(0, 32));
}

/// The X25519 key a claimable note's own ciphertext is sealed to, derived from the payment's
/// one-time key. Whoever can open the envelope (the recipient) or wrote it (the sender) knows the
/// one-time key, and so can read the note's sealed payment fields (the order id); nobody else can.
/// Earlier client versions sealed this ciphertext to a throwaway key; it is the same length either way.
export function claimNoteBox(otkNkHex) {
  return nacl.box.keyPair.fromSecretKey(nacl.hash(concat(enc.encode("picp-claim-note-box/v1"), hexToBytes(otkNkHex))).slice(0, 32));
}

/// The commitment randomness of the note a claim (or a take-back) creates for the full amount:
/// deterministic in the payment's one-time key, so the sender of a claimed payment can also show
/// where it landed (receipt.js). Each one-time key is spent exactly once.
export function sweepRcm(wasm, otkNkHex) {
  return wasm.field_from_seed(nacl.hash(concat(enc.encode("picp-claim-sweep-rcm/v1"), hexToBytes(otkNkHex))));
}

export function encodePayload({ part, parts, v, rcm, otkNk }) {
  const b = new Uint8Array(CLAIM_PAYLOAD_LEN);
  b[0] = PAYLOAD_VERSION; b[1] = part; b[2] = parts;
  new DataView(b.buffer).setBigUint64(8, BigInt(v), true);
  b.set(hexToBytes(rcm), 16);
  b.set(hexToBytes(otkNk), 48);
  return b;
}

export function decodePayload(b) {
  if (b.length !== CLAIM_PAYLOAD_LEN || b[0] !== PAYLOAD_VERSION) return null;
  if (b[2] < 1 || b[1] >= b[2]) return null;
  // the five reserved bytes are zero (the same rule as claim-scan-wasm plausible_payload)
  if (b.subarray(3, 8).some((x) => x !== 0)) return null;
  return {
    part: b[1],
    parts: b[2],
    v: new DataView(b.buffer, b.byteOffset).getBigUint64(8, true),
    rcm: bytesToHex(b.slice(16, 48)),
    otkNk: bytesToHex(b.slice(48, 80)),
  };
}

/// Open an envelope with the caller's vetKey; null if it is not addressed to them.
export function openClaim(vetKey, envelope) {
  try {
    return decodePayload(IbeCiphertext.deserialize(envelope).decrypt(vetKey));
  } catch {
    return null;
  }
}

// ---- payment references ----
// A claimable payment's reference is the claim-log index of its first envelope, the offsets of its
// other parts, and a Damm check digit (catches every single-digit error and every adjacent
// transposition): "48213-2-6". It is not a secret: it opens nothing without the recipient's vetKey,
// and it shows no amount. With it the recipient reads one page of envelopes instead of searching.

const DAMM = [
  [0, 3, 1, 7, 5, 9, 8, 6, 4, 2], [7, 0, 9, 2, 1, 5, 4, 8, 6, 3], [4, 2, 0, 6, 8, 7, 1, 3, 5, 9],
  [1, 7, 5, 0, 9, 8, 3, 4, 2, 6], [6, 1, 2, 3, 0, 4, 5, 9, 7, 8], [3, 6, 7, 4, 2, 0, 9, 5, 8, 1],
  [5, 8, 6, 9, 7, 2, 0, 1, 3, 4], [8, 9, 4, 5, 3, 6, 2, 0, 1, 7], [9, 4, 3, 8, 6, 1, 7, 2, 0, 5],
  [2, 5, 8, 1, 4, 3, 6, 7, 9, 0],
];
const damm = (digits) => [...digits].reduce((i, d) => DAMM[i][Number(d)], 0);
// Each number is length-prefixed so different splits of the same digits check differently.
const checkDigits = (numbers) => numbers.map((n) => `${String(n).length}${n}`).join("");

/// "48213-2-6" for a first envelope at index 48213 and a second part 2 envelopes later.
/// (The reference of a claimable payment.)
export function formatReference(indices) {
  const [first, ...rest] = indices;
  const numbers = [first, ...rest.map((i) => i - first)];
  if (numbers.some((n, k) => !Number.isSafeInteger(n) || n < 0 || (k > 0 && n === 0))) throw new Error("bad reference indices");
  return [...numbers, damm(checkDigits(numbers))].join("-");
}

/// The claim-log indices in a reference, or null when it is malformed or its check digit fails.
// A number in a reference is written without leading zeros. A typed 0 in front of a number would
// change its length, which the length-prefixed check string would see as more than one changed
// digit, so it is refused outright rather than left to the check digit.
const REF_NUMBER = /^(0|[1-9]\d{0,14})$/;

export function parseReference(text) {
  const fields = String(text).trim().replace(/^PAY\s*/i, "").split(/[-\s]+/).filter(Boolean);
  if (fields.length < 2 || !fields.every((f) => REF_NUMBER.test(f))) return null;
  const numbers = fields.slice(0, -1).map(Number);
  if (numbers.slice(1).some((n) => n === 0) || damm(checkDigits(numbers)) !== Number(fields.at(-1))) return null;
  return [numbers[0], ...numbers.slice(1).map((d) => numbers[0] + d)];
}

/// The reference of a payment straight into a private balance: the log position of the transfer
/// that made it, the output slot (0, the payment note) and the check digit, "48213-0-7". A
/// claimable reference never has a 0 after its first number, so the two kinds cannot be confused.
/// Like a claimable reference it is not a secret: the public log already shows that a transfer
/// sits at that position, and the reference opens nothing.
export function formatNoteReference(position) {
  if (!Number.isSafeInteger(position) || position < 0) throw new Error("bad note position");
  const numbers = [position, 0];
  return [...numbers, damm(checkDigits(numbers))].join("-");
}

/// Any payment reference: { kind: "direct", position } or { kind: "claimable", indices }, or null
/// when it is malformed or its check digit fails.
export function parsePaymentReference(text) {
  const fields = String(text).trim().replace(/^PAY\s*/i, "").split(/[-\s]+/).filter(Boolean);
  if (fields.length === 3 && fields.every((f) => REF_NUMBER.test(f)) && fields[1] === "0") {
    const numbers = [Number(fields[0]), 0];
    if (damm(checkDigits(numbers)) !== Number(fields[2])) return null;
    return { kind: "direct", position: numbers[0] };
  }
  const indices = parseReference(text);
  return indices ? { kind: "claimable", indices } : null;
}

const sameBytes = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);

/// The sender's side: find its own envelopes in the claim log (read anonymously, from `fromIndex`)
/// by their bytes, and format the reference.
async function referenceFor(anon, envelopes, fromIndex) {
  const indices = new Array(envelopes.length).fill(null);
  const total = Number((await anon.claim_status()).total);
  for (let start = fromIndex; start < total && indices.includes(null); start += CLAIM_PAGE) {
    const page = await anon.claim_envelopes(BigInt(start), BigInt(CLAIM_PAGE));
    for (const r of page.records) {
      const k = envelopes.findIndex((e, j) => indices[j] === null && sameBytes(e, new Uint8Array(r.envelope)));
      if (k >= 0) indices[k] = Number(r.index);
    }
    if (page.records.length === 0) break;
  }
  return indices.includes(null) ? null : formatReference(indices);
}

const CLAIM_PAGE = 100;

/// Send `parts.length` transfers that together pay sum(parts) to `recipient` (a Principal) as a
/// claimable payment. `spends` is one pair of the sender's own notes per transfer. Each transfer's
/// first output is a one-time-key note with a real envelope; its second output is the sender's
/// change, sealed to the sender, carrying a memo (the one-time key + this part) so the sender's
/// client can show and cancel the pending payment from its own history. Returns the payment
/// reference to give the recipient once every part is accepted. A later part's pair may be given as
/// a function, called once the part before it is accepted: it can then spend that part's change.
export async function sendClaimable(actors, wasm, keys, account, { dpk, poolPrincipal, recipient, parts, spends, fee, orderId = null }) {
  if (parts.length !== spends.length || parts.length < 1 || parts.length > 255) throw new Error("one spend pair per part");
  const anon = await anonymousLedger();
  const fromIndex = Number((await anon.claim_status()).total);
  const firstNf = wasm.note_nullifier_hex(account.nk, spends[0][0].rho);
  const otk = oneTimeKey(wasm, account.nk, firstNf);
  const order = orderIdBytes(orderId);
  const box = claimNoteBox(otk.nk);
  const results = [];
  const senders = []; // the one-time identity each part was submitted from
  const envelopes = [];
  const priorValues = []; // the values of the parts already accepted, carried in later parts' memos
  for (let k = 0; k < parts.length; k++) {
    const [a, b] = typeof spends[k] === "function" ? await spends[k]() : spends[k];
    const nf1 = wasm.note_nullifier_hex(account.nk, a.rho);
    // the order id rides in the claim note's own ciphertext (sealed to the one-time key's box key)
    // and is bound to its commitment through rcm, exactly as in a direct payment note
    const { pay, rcm } = newPayment(wasm, order, claimPaySeed(account.nk, nf1));
    const v = BigInt(parts[k]);
    const change = a.v + b.v - v - BigInt(fee);
    if (change < 0n) throw new Error(`part ${k}: inputs ${a.v + b.v} do not cover ${v} + fee ${fee}`);
    const envelope = sealClaim(dpk, recipient, encodePayload({ part: k, parts: parts.length, v, rcm, otkNk: otk.nk }));
    envelopes.push(envelope);
    const memo = { kind: "claimable", to: recipient.toText(), otk_nk: otk.nk, part: k, parts: parts.length, v: v.toString(), rcm };
    // A later part may spend an earlier part's change note, and that change note carried the earlier
    // part's memo. So each later memo also names the earlier parts' values; with the sender's key
    // that is enough to find their claim notes again (pendingFromMemos). ~20 B, inside the note size.
    if (priorValues.length) memo.w = priorValues.slice();
    const { res, sender } = await privateTransferEx(actors, wasm, keys, {
      inputs: [{ note: a, nk: account.nk }, { note: b, nk: account.nk }],
      outputs: [
        { v, pk: otk.pk, rcm, sealTo: box.publicKey, pay },
        { v: change, pk: account.pk, rcm: wasm.random_field(), sealTo: account.encPk, memo },
      ],
      fee: BigInt(fee),
      envelope,
      bindingHex: await claimBinding(poolPrincipal, envelope),
    });
    results.push(res);
    senders.push(sender);
    if (res.outcome !== "ACCEPT") break;
    priorValues.push(v.toString());
  }
  const complete = results.length === parts.length && results.every((r) => r.outcome === "ACCEPT");
  return { otk, results, senders, reference: complete ? await referenceFor(anon, envelopes, fromIndex) : null };
}

/// The note log by position, read in ONE bulk read, anonymously. Reading a single position would
/// tell whoever answers the query which note the client cares about; reading the whole log tells
/// them nothing (and the claim that follows reads it in full anyway, for its Merkle path).
async function notesByPosition(anon) {
  return new Map((await readNotes({ ledger: anon })).map((b) => [b.position, b]));
}

/// The blocks at `positions` and around them, by position. With the engine's copy of the log
/// (logCopy.js) they come from it, brought to the tip; a position below the copy's start lowers it to
/// the first page, never to that position's page (a read starting there would point at the note).
/// Without a copy, the whole log is read.
async function blocksFor(log, anon, positions) {
  if (!log) return notesByPosition(anon);
  if (positions.some((p) => p < log.origin)) await log.cover(0);
  else await log.sync();
  return { get: (position) => log.blockAt(position) };
}

/// Rebuild opened envelopes into spendable notes, each checked against the public log.
async function rebuild(anon, wasm, opened, spent, log = null) {
  const found = [];
  if (opened.length === 0) return found;
  const blocks = await blocksFor(log, anon, opened.map(({ r }) => Number(r.note_position)));
  for (const { p, r } of opened) {
    const position = Number(r.note_position);
    const block = await blocks.get(position); // the copy may read it back from the device
    if (!block) continue;
    const rho = block.nullifiers[0]; // output_1's rho is the transfer's first nullifier
    const pk = wasm.shielded_address(p.otkNk);
    const cm = wasm.note_commitment_hex(p.v, pk, rho, p.rcm);
    if (cm !== block.commitment) continue; // an envelope that does not open the note it claims to: ignore
    const nf = wasm.note_nullifier_hex(p.otkNk, rho);
    // the claim note's sealed payment fields (written by this client version), checked against rcm
    const sealed = openEnvelope(claimNoteBox(p.otkNk).secretKey, hexToBytes(block.ciphertext));
    const pay = sealed && sealed.v === p.v && sealed.rcm === p.rcm && boundOrderId(wasm, sealed).bound ? sealed.pay : null;
    found.push({ ...p, position, index: Number(r.index), time: r.time, note: { v: p.v, rho, rcm: p.rcm, cm }, nk: p.otkNk, nf, spent: spent.has(nf), ...(pay ? { pay } : {}) });
  }
  return found;
}

/// Search envelopes [from, total), NEWEST FIRST (a payment the recipient was just told about is
/// found first), for those addressed to this vetKey. All reads are anonymous. `onProgress(done,
/// total)` reports the search; `spent` is the locally-built nullifier set. `scanner` (claimScan.js
/// createScanPool, or anything with `scan(envelopes) -> Promise<indices>`) does the search at
/// native speed across the device's cores; without one it runs here in JavaScript. Either way
/// every match is decrypted in full by @dfinity/vetkeys before it is used.
export async function scanClaims(actors, wasm, vetKey, { from = 0, pageSize = 500, spent = new Set(), onProgress = null, scanner = null } = {}) {
  const found = await findClaims(actors, vetKey, { from, pageSize, onProgress, scanner });
  return { claims: await rebuildClaims(actors, wasm, found.opened, spent), cursor: found.cursor };
}

/// The claim log changed under what this device read before (shorter, or a different envelope where one
/// was read): what was saved is dropped and the search starts again from the first envelope.
export class ClaimLogChanged extends Error {}

// Claim pages read at once.
const CLAIM_READS_AT_ONCE = 8;
const envelopeHash = (envelope) => bytesToHex(nacl.hash(envelope).slice(0, 32));

/// The search half of scanClaims: the envelopes [from, total) that open with this vetKey, as
/// { opened, cursor: total, lastHash } (lastHash: of envelope total - 1, for `check` next time; null when
/// nothing new was read and no `check` was given). The log is
/// read in pages of `pageSize` from the first envelope's page on (pages at fixed places, so a read names
/// no position of this account's), several at a time, each searched as it arrives; the result is in the
/// same order as reading newest first. `check` ({ index, hash }: an envelope read before) is compared
/// where it is read; a different envelope there, or a log shorter than `from`, throws ClaimLogChanged.
export async function findClaims(actors, vetKey, { from = 0, pageSize = 500, onProgress = null, scanner = null, check = null } = {}) {
  const anon = await anonymousLedger();
  const total = Number((await anon.claim_status()).total);
  if (total < from) throw new ClaimLogChanged("the claim log is shorter than the search saved on this device");
  const low = check !== null && check.index < from ? check.index : from;
  const starts = [];
  // nothing new and nothing to check: no page to read
  if (low < total) for (let s = Math.floor(low / pageSize) * pageSize; s < total; s += pageSize) starts.push(s);
  const perPage = new Array(starts.length);
  let lastHash = check !== null && total === from ? check.hash : null;
  let done = 0;
  const one = async (i) => {
    const s = starts[i];
    const page = await anon.claim_envelopes(BigInt(s), BigInt(Math.min(pageSize, total - s)));
    if (check !== null) {
      const at = page.records.find((r) => Number(r.index) === check.index);
      if (at !== undefined && envelopeHash(new Uint8Array(at.envelope)) !== check.hash) throw new ClaimLogChanged("the claim log changed under the search saved on this device");
    }
    const last = page.records.find((r) => Number(r.index) === total - 1);
    if (last !== undefined) lastHash = envelopeHash(new Uint8Array(last.envelope));
    const records = page.records.filter((r) => Number(r.index) >= from).reverse();
    const tryAt = scanner
      ? await scanner.scan(records.map((r) => new Uint8Array(r.envelope)))
      : records.map((_, j) => j);
    const opened = [];
    for (const j of tryAt) {
      const r = records[j];
      const p = openClaim(vetKey, new Uint8Array(r.envelope));
      if (p) opened.push({ p, r });
    }
    perPage[i] = opened;
    done += records.length;
    if (onProgress) onProgress(done, total - from);
  };
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(CLAIM_READS_AT_ONCE, starts.length) }, async () => {
      while (next < starts.length) await one(next++);
    }),
  );
  return { opened: perPage.reverse().flat(), cursor: total, lastHash };
}

/// The rebuild half of scanClaims: found envelopes as spendable notes, each checked against the public log.
export async function rebuildClaims(actors, wasm, opened, spent = new Set()) {
  const anon = await anonymousLedger();
  return rebuild(anon, wasm, opened, spent, actors.log ?? null);
}

// ---- the search saved on this device ----
// Where the payment search got to and what it found, sealed (XSalsa20-Poly1305) under the account's
// cache key (auth.js: from the vetKey, as the note cache in wallet.js), one record per pool. Accounts
// without vetKey custody save nothing. Bound to the pool and host, and to the last envelope read: a log
// that is shorter, or holds another envelope there, drops it (ClaimLogChanged) and the search starts over.
const CLAIMS_CACHE = "picp-claims-cache/v1";
const claimsKey = () => `${CLAIMS_CACHE}/${CANISTERS.zk_ledger}`;
const canSave = (account) => account.custody === "ii-vetkey" && account.cacheKey instanceof Uint8Array && account.cacheKey.length === 32;
// Amounts and times are BigInts. They are written out by an explicit walk, not a JSON.stringify replacer:
// a replacer sees a value only after its toJSON, and a page that adds BigInt.prototype.toJSON would
// otherwise save them as plain strings.
const encodeBig = (v) =>
  typeof v === "bigint"
    ? { $big: v.toString() }
    : Array.isArray(v)
      ? v.map(encodeBig)
      : v !== null && typeof v === "object"
        ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, encodeBig(x)]))
        : v;
const fromJson = (_k, v) => (v !== null && typeof v === "object" && typeof v.$big === "string" && Object.keys(v).length === 1 ? BigInt(v.$big) : v);

export async function saveClaimsCache(actors, account, { cursor, claims, lastHash }, store) {
  if (!canSave(account) || !store || (cursor > 0 && !lastHash)) return false;
  const record = { canisterId: CANISTERS.zk_ledger, host: HOST, cursor, lastHash, claims };
  const nonce = nacl.randomBytes(24);
  const boxed = nacl.secretbox(new TextEncoder().encode(JSON.stringify(encodeBig(record))), nonce, account.cacheKey);
  const blob = new Uint8Array(24 + boxed.length);
  blob.set(nonce, 0);
  blob.set(boxed, 24);
  await store.set(claimsKey(), blob);
  return true;
}

/// { cursor, claims, check } as saved, or null (nothing saved, another key, another pool or host, damaged).
export async function loadClaimsCache(actors, account, store) {
  if (!canSave(account) || !store) return null;
  const blob = await store.get(claimsKey());
  if (!blob || blob.length < 24 + 16) return null;
  const opened = nacl.secretbox.open(blob.slice(24), blob.slice(0, 24), account.cacheKey);
  if (!opened) return null;
  let record;
  try {
    record = JSON.parse(new TextDecoder().decode(opened), fromJson);
  } catch {
    return null;
  }
  if (record.canisterId !== CANISTERS.zk_ledger || record.host !== HOST) return null;
  if (!Number.isSafeInteger(record.cursor) || record.cursor < 0 || !Array.isArray(record.claims)) return null;
  if (record.cursor > 0 && typeof record.lastHash !== "string") return null;
  return { cursor: record.cursor, claims: record.claims, check: record.cursor > 0 ? { index: record.cursor - 1, hash: record.lastHash } : null };
}

export async function forgetClaimsCache(actors, store) {
  if (store) await store.delete(claimsKey());
}

/// Find a payment by its reference: read the page(s) of 100 envelopes holding the referenced
/// indices (whoever answers learns only the pages) and open just those envelopes. Returns the
/// claims, or { error } when the reference is malformed or nothing there opens with this vetKey.
export async function claimsByReference(actors, wasm, vetKey, reference, { spent = new Set() } = {}) {
  const indices = parseReference(reference);
  if (!indices) return { error: "reference-invalid" };
  const anon = await anonymousLedger();
  const pages = [...new Set(indices.map((i) => Math.floor(i / CLAIM_PAGE) * CLAIM_PAGE))];
  const records = new Map();
  for (const start of pages) {
    const page = await anon.claim_envelopes(BigInt(start), BigInt(CLAIM_PAGE));
    for (const r of page.records) records.set(Number(r.index), r);
  }
  const opened = [];
  for (const i of indices) {
    const r = records.get(i);
    const p = r ? openClaim(vetKey, new Uint8Array(r.envelope)) : null;
    if (p) opened.push({ p, r });
  }
  if (opened.length === 0) return { error: "reference-not-found" };
  return { claims: await rebuild(anon, wasm, opened, spent, actors.log ?? null) };
}

/// Group found claims by one-time key into payments; a payment is claimable once all its parts are
/// present and unspent.
export function groupPayments(claims) {
  const byKey = new Map();
  for (const c of claims) {
    const g = byKey.get(c.otkNk) ?? { otkNk: c.otkNk, parts: c.parts, notes: [] };
    g.notes.push(c);
    byKey.set(c.otkNk, g);
  }
  return [...byKey.values()].map((g) => {
    const notes = [...g.notes].sort((a, b) => a.part - b.part);
    const all = notes.length === g.parts && notes.every((c, k) => c.part === k);
    return {
      ...g,
      notes,
      total: notes.reduce((s, c) => s + c.v, 0n),
      complete: all && notes.every((c) => !c.spent),
      // every part present: the payment's reference, as the sender was given it
      reference: all && notes.every((c) => Number.isSafeInteger(c.index)) ? formatReference(notes.map((c) => c.index)) : null,
      // the order id, when the payer bound one (every part carries the same)
      pay: notes.find((c) => c.pay)?.pay ?? null,
    };
  });
}

/// Spend two one-time notes into `to` (the claimer's own account, or the sender's when
/// cancelling). The full value minus the fee lands in one note; the second output is zero.
/// With no envelope given, privateTransferEx attaches a decoy, as on every private transfer.
export async function sweepOneTime(actors, wasm, keys, to, notes, { fee, envelope = null, bindingHex = ZERO_FIELD }) {
  if (notes.length !== 2) throw new Error("a sweep spends exactly two one-time notes");
  const total = notes[0].note.v + notes[1].note.v;
  if (total < BigInt(fee)) throw new Error("payment smaller than the fee");
  return privateTransferEx(actors, wasm, keys, {
    inputs: notes.map((c) => ({ note: c.note, nk: c.nk })),
    outputs: [
      { v: total - BigInt(fee), pk: to.pk, rcm: sweepRcm(wasm, notes[0].nk), sealTo: to.encPk },
      { v: 0n, pk: to.pk, rcm: wasm.random_field(), sealTo: to.encPk },
    ],
    fee: BigInt(fee),
    envelope,
    bindingHex,
  });
}

/// The sender's side: rebuild pending claimable payments from the memos in the sender's own change
/// notes (`owned` = scanNotes output, which carries each note's position and decoded memo). The
/// claim note is output_1 of the same transfer, one position before the change note, and its rho
/// is that transfer's first nullifier.
/// `senderNk` (the sender's own nk) lets a later part's memo restore the earlier parts whose change
/// notes, and memos, have been spent since: an earlier part's claim note has rho = its transfer's
/// first nullifier and rcm = claimRcm(senderNk, that nullifier), so it is the block whose commitment
/// matches those values for the amount named in the memo.
export async function pendingFromMemos(actors, wasm, owned, spent = new Set(), senderNk = null) {
  const notes = [];
  const memos = owned.filter((change) => change.claim && change.claim.kind === "claimable");
  if (memos.length === 0) return [];
  // the memos are this account's own change notes, so every block they name is at or after its birthday
  const blocks = await blocksFor(actors.log ?? null, await anonymousLedger(), memos.map((change) => change.position - 1));
  const seen = new Set();
  const add = (n) => {
    const key = `${n.otkNk}:${n.part}`;
    if (seen.has(key)) return;
    seen.add(key);
    notes.push(n);
  };
  for (const change of memos) {
    const m = change.claim;
    if (senderNk && Array.isArray(m.w)) {
      const pk = wasm.shielded_address(m.otk_nk);
      // in order, one at a time: the copy's blockAt answers asynchronously (it may read a record back from the device)
      for (const [part, value] of m.w.entries()) {
        if (seen.has(`${m.otk_nk}:${part}`)) continue;
        const v = BigInt(value);
        const box = claimNoteBox(m.otk_nk);
        for (let position = change.position - 2; position >= 0; position--) {
          const b = await blocks.get(position);
          if (!b || !b.nullifiers.length) continue;
          const rho = b.nullifiers[0];
          // this client version seals the claim note to the one-time key's box key; earlier ones
          // derived its rcm from the sender's key
          const sealed = openEnvelope(box.secretKey, hexToBytes(b.ciphertext));
          const rcm = sealed && sealed.v === v ? sealed.rcm : claimRcm(wasm, senderNk, rho);
          if (wasm.note_commitment_hex(v, pk, rho, rcm) !== b.commitment) continue;
          const nf = wasm.note_nullifier_hex(m.otk_nk, rho);
          add({ otkNk: m.otk_nk, part, parts: m.parts, v, rcm, to: m.to, position, note: { v, rho, rcm, cm: b.commitment }, nk: m.otk_nk, spent: spent.has(nf) });
          break;
        }
      }
    }
    const block = await blocks.get(change.position - 1);
    if (!block) continue;
    const rho = block.nullifiers[0];
    const pk = wasm.shielded_address(m.otk_nk);
    const cm = wasm.note_commitment_hex(BigInt(m.v), pk, rho, m.rcm);
    if (cm !== block.commitment) continue;
    const nf = wasm.note_nullifier_hex(m.otk_nk, rho);
    add({
      otkNk: m.otk_nk, part: m.part, parts: m.parts, v: BigInt(m.v), rcm: m.rcm, to: m.to,
      position: change.position - 1, note: { v: BigInt(m.v), rho, rcm: m.rcm, cm }, nk: m.otk_nk, spent: spent.has(nf),
    });
  }
  return groupPayments(notes).map((g) => ({ ...g, to: g.notes[0].to }));
}

export const recipientPrincipal = (text) => Principal.fromText(text);

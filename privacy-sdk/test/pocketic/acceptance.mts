// Acceptance of the SDK on the pools' hardening release (H), on PocketIC, with the real modules.
//
// The ICP pool is installed at the module the ICP pool ran before H, set up as it is on mainnet, and driven
// by this SDK (src/) through PocketIC's HTTP gateway, as an app drives it. Then it is upgraded to H as MPV
// proposal H1 did, under the open sessions, and the same steps run again. The released SDK (the last
// commit that changed privacy-sdk/src before this one) runs beside it as the control. Every module is
// checked by its SHA-256 before use.
//
//   1. Both interfaces, one build: open, sync, deposit, private send, claimable send and claim, receipt
//      checks, withdrawal, with exact balances and the pool's books after each step; on the live module,
//      then on H in the same sessions. With POOL_RECEIVE_WASM, the steps run a third time on the later
//      receive release; with POOL_CHECKPOINTS_WASM as well, a fourth time on the tree checkpoint release,
//      then an account made after the pool's first checkpoint sends from its first device and from a
//      second device whose copy of the note log starts at the checkpoint.
//   2. The control: the released SDK passes on the live module and fails at sync on H with the decode error.
//   3. An unknown interface: a pool that publishes one is refused before any call that moves value.
//   4. Work: with the gate's difficulty raised, deposit, private send and withdrawal carry work and are
//      accepted; with the epoch moved between the gate read and the call, exactly one resend is made and
//      accepted; a call without work (the released SDK's encoding) is refused at ingress, nothing moved.
//
// Environment (no defaults; every path is the caller's):
//   POOL_LIVE_WASM     the ICP pool's module before H (.wasm, sha256 df8453a9…)
//   POOL_H_WASM        H for the ICP pool (.wasm.gz, sha256 96eaf303…)
//   POOL_RECEIVE_WASM  optional: the receive release for the ICP pool (.wasm.gz, sha256 01691ae5…)
//   POOL_CHECKPOINTS_WASM  optional, with POOL_RECEIVE_WASM: the tree checkpoint release for the ICP pool
//                      (.wasm.gz, sha256 c90ee206…)
//   DIRECTORY_WASM     the shielded directory (.wasm, sha256 b052e46a…)
//   TREE_ORACLE_WASM, TREE_ORACLE_SHA256   the tree oracle of the shielded-ledger release
//   KEYS               the proving keyset (transfer_vk.hex, deposit_vk.hex, the proving keys)
//   LIVE_READS         optional: a folder of anonymous reads of the mainnet ICP pool (dfx text output)
//                      that the set-up pool is compared with
//   LOG_DIR            where acceptance.log is written
//   PIC_START_MAX, PIC_DANGER   optional: start PocketIC only below PIC_START_MAX threads in this cgroup, and
//                      stop it at PIC_DANGER
//
//   node --import tsx test/pocketic/acceptance.mts
import { readFileSync, writeFileSync, mkdirSync, mkdtempSync, existsSync, rmSync, appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { createHash, randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { gunzipSync } from "node:zlib";
import { decode as cborDecode } from "@dfinity/cbor";
import { Principal } from "@dfinity/principal";
import { IDL } from "@dfinity/candid";
import { HttpAgent, Actor } from "@dfinity/agent";
import { Ed25519KeyIdentity } from "@dfinity/identity";

const here = dirname(fileURLToPath(import.meta.url));
const SDK_ROOT = join(here, "../..");
const REPO = join(SDK_ROOT, "..");
const SRC = join(SDK_ROOT, "src");
/// The released SDK: the last commit that changed privacy-sdk/src before this change.
const RELEASED = "c87fa72e15474ac49b67efe5044115b7513d92a2";
const env = (k: string, optional = false) => {
  const v = process.env[k];
  if (!v && !optional) throw new Error(`${k} is not set`);
  return v ?? null;
};

// ---- the log ----
const LOG_DIR = env("LOG_DIR")!;
mkdirSync(LOG_DIR, { recursive: true });
const LOG = join(LOG_DIR, "acceptance.log");
writeFileSync(LOG, "");
const show = (x: unknown) =>
  JSON.stringify(x, (_, v) => (typeof v === "bigint" ? `${v}` : v instanceof Uint8Array ? `0x${Buffer.from(v).toString("hex").slice(0, 32)}` : v && typeof v === "object" && typeof v.toText === "function" && v._isPrincipal ? v.toText() : v));
const log = (l: string) => {
  const line = `${new Date().toISOString()} ${l}`;
  console.log(line);
  appendFileSync(LOG, line + "\n");
};
let passed = 0;
const fail = (what: string): never => {
  log(`FAIL: ${what}`);
  throw new Error(`acceptance failed: ${what}`);
};
const check = (ok: boolean, what: string) => {
  if (!ok) fail(what);
  passed++;
  log(`ok: ${what}`);
};
const section = (s: string) => log(`==== ${s}`);

// ---- the call log: every request any agent in this process sends, read from the request itself ----
interface Seen { kind: "call" | "query" | "read_state"; canister: string; method?: string; sender?: string; arg?: Uint8Array }
const seen: Seen[] = [];
let beforeCall: ((s: Seen) => Promise<void>) | null = null;
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: any, init?: any) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  let path = "";
  try {
    path = new URL(url, "http://relative").pathname;
  } catch {
    /* not a URL the agents send */
  }
  const m = /\/api\/v\d\/canister\/([^/]+)\/(call|query|read_state)$/.exec(path);
  if (m) {
    const s: Seen = { kind: m[2] as Seen["kind"], canister: m[1] };
    if (s.kind !== "read_state" && init?.body) {
      const env: any = cborDecode(new Uint8Array(init.body));
      s.method = env.content.method_name;
      s.sender = Principal.fromUint8Array(new Uint8Array(env.content.sender)).toText();
      s.arg = new Uint8Array(env.content.arg);
    }
    seen.push(s);
    if (s.kind === "call" && beforeCall) await beforeCall(s);
  }
  return realFetch(input, init);
}) as typeof fetch;
const callsBy = (sender: string, canister: string, method?: string, from = 0) =>
  seen.slice(from).filter((s) => s.kind === "call" && s.sender === sender && s.canister === canister && (!method || s.method === method));

// ---- modules ----
const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
const moduleBytes = (k: string, path: string, want: string) => {
  const b = new Uint8Array(readFileSync(path));
  check(sha(b) === want, `${k}: sha256 ${sha(b).slice(0, 16)}… is ${want.slice(0, 16)}…`);
  return b;
};
const LIVE_WASM = moduleBytes("pool, live module", env("POOL_LIVE_WASM")!, "df8453a91cda7dc894024219ecfcabdbc1dc6660b37138d551eca4a24e52be6e");
const H_WASM = moduleBytes("pool, H", env("POOL_H_WASM")!, "96eaf303ad2eefb3ddee0c0eabeadf2a49af6ddcf00688ca351f0af4d6d6252e");
const RECEIVE_WASM = env("POOL_RECEIVE_WASM", true) ? moduleBytes("pool, receive release", env("POOL_RECEIVE_WASM")!, "01691ae556383f03f0a664cc1be850536f6bac64fa42f64a22677051b97c904a") : null;
const CHECKPOINTS_WASM = env("POOL_CHECKPOINTS_WASM", true) ? moduleBytes("pool, tree checkpoint release", env("POOL_CHECKPOINTS_WASM")!, "c90ee2069df11d1749dfb66607d28a69c24cedf03976c147747ea1d7e6412f50") : null;
if (CHECKPOINTS_WASM && !RECEIVE_WASM) throw new Error("POOL_CHECKPOINTS_WASM is applied after the receive release: give POOL_RECEIVE_WASM as well");
const DIRECTORY_WASM = moduleBytes("directory", env("DIRECTORY_WASM")!, "b052e46a1c54043a985e4f92352f04684f123622ad86232764d4ae4a9c4f0771");
const ORACLE_WASM = moduleBytes("tree oracle", env("TREE_ORACLE_WASM")!, env("TREE_ORACLE_SHA256")!);
const KEYS = env("KEYS")!;
const LIVE_READS = env("LIVE_READS", true);
const TVK = readFileSync(join(KEYS, "transfer_vk.hex"), "utf8").trim();
const DVK = readFileSync(join(KEYS, "deposit_vk.hex"), "utf8").trim();

/// A module with its published interface (the `icp:public candid:service` custom section) replaced.
function withInterface(wasm: Uint8Array, change: (did: string) => string): Uint8Array {
  const leb = (b: Uint8Array, i: number): [number, number] => {
    let r = 0, s = 0, x;
    do {
      x = b[i++];
      r += (x & 0x7f) * 2 ** s;
      s += 7;
    } while (x & 0x80);
    return [r, i];
  };
  const enc = (n: number) => {
    const o: number[] = [];
    do {
      let x = n % 128;
      n = Math.floor(n / 128);
      if (n) x |= 0x80;
      o.push(x);
    } while (n);
    return Buffer.from(o);
  };
  const parts: Buffer[] = [Buffer.from(wasm.subarray(0, 8))];
  let i = 8, found = 0;
  while (i < wasm.length) {
    const id = wasm[i];
    const [n, j] = leb(wasm, i + 1);
    const end = j + n;
    let body = Buffer.from(wasm.subarray(j, end));
    if (id === 0) {
      const [nl, k] = leb(body, 0);
      const name = body.subarray(k, k + nl).toString("utf8");
      if (name === "icp:public candid:service") {
        const text = change(body.subarray(k + nl).toString("utf8"));
        body = Buffer.concat([body.subarray(0, k + nl), Buffer.from(text, "utf8")]);
        found++;
      }
    }
    parts.push(Buffer.from([id]), enc(body.length), body);
    i = end;
  }
  if (found !== 1) throw new Error(`candid:service sections: ${found}`);
  return new Uint8Array(Buffer.concat(parts));
}

// ---- the SDK under test, and the released one ----
const sdk = await import(pathToFileURL(join(SRC, "node.js")).href);
const sdkPool = await import(pathToFileURL(join(SRC, "zk/poolInterface.js")).href);
const proofWork = await import(pathToFileURL(join(SRC, "zk/proofWork.js")).href);
const { idlFactory: hIdl } = await import(pathToFileURL(join(SRC, "zk/declarations/zk_ledger_h.did.js")).href);
const { idlFactory: liveIdl } = await import(pathToFileURL(join(SRC, "zk/declarations/zk_ledger.did.js")).href);
const { idlFactory: publishedLiveIdl } = await import(pathToFileURL(join(SDK_ROOT, "test/fixtures/pool-live.did.js")).href);
// the released SDK, extracted from this repository's history into a folder that resolves the same packages
const RELEASED_DIR = join(SDK_ROOT, ".control", RELEASED.slice(0, 7));
rmSync(RELEASED_DIR, { recursive: true, force: true });
mkdirSync(RELEASED_DIR, { recursive: true });
execFileSync("tar", ["-x", "--strip-components=1", "-C", RELEASED_DIR], { input: execFileSync("git", ["-C", REPO, "archive", RELEASED, "privacy-sdk/src"], { maxBuffer: 1 << 30 }) });
const released = await import(pathToFileURL(join(RELEASED_DIR, "src/node.js")).href);
check(!existsSync(join(RELEASED_DIR, "src/zk/poolInterface.js")) && existsSync(join(RELEASED_DIR, "src/node.js")), `the released SDK (${RELEASED.slice(0, 7)}) extracted, without this change's modules`);

// ---- PocketIC, within the thread ceiling ----
const { PocketIcServer, PocketIc, SubnetStateType, IcpFeaturesConfig } = await import("@dfinity/pic");
const { Ed25519KeyIdentity: PicIdentity } = await import("@icp-sdk/core/identity");
const { Principal: PicPrincipal } = await import("@icp-sdk/core/principal");
const PIDS = "/sys/fs/cgroup/pids.current";
const threads = () => (existsSync(PIDS) ? Number(readFileSync(PIDS, "utf8").trim()) : 0);
const START_MAX = Number(env("PIC_START_MAX", true) ?? 0);
const DANGER = Number(env("PIC_DANGER", true) ?? 0);
if (START_MAX) {
  for (let waited = 0; threads() >= START_MAX; waited += 2) {
    if (waited > 900) fail(`thread ceiling: ${threads()} in use, PocketIC starts below ${START_MAX}`);
    await new Promise((r) => setTimeout(r, 2000));
  }
}
process.env.TOKIO_WORKER_THREADS ??= "2";
process.env.RAYON_NUM_THREADS ??= "1";
const server = await PocketIcServer.start({ ttl: 3600 });
let aborted: string | null = null;
const watchdog = DANGER
  ? setInterval(() => {
      if (threads() >= DANGER && !aborted) {
        aborted = `stopped this run's PocketIC: ${threads()} threads in this cgroup reached ${DANGER}`;
        void server.stop();
      }
    }, 500)
  : null;
watchdog?.unref();

try {
  const pic = await PocketIc.create(server.getUrl(), {
    nns: { state: { type: SubnetStateType.New } },
    fiduciary: { state: { type: SubnetStateType.New } },
    application: [{ state: { type: SubnetStateType.New } }],
    icpFeatures: { icpToken: IcpFeaturesConfig.DefaultConfig, registry: IcpFeaturesConfig.DefaultConfig },
    httpGateway: {},
  });
  const admin = PicIdentity.generate();
  const A = admin.getPrincipal();
  const ICP_LEDGER = "ryjl3-tyaaa-aaaaa-aaaba-cai";
  const FEE_RECIPIENT = "2t23t-taaaa-aaaae-ahfoa-cai"; // the mainnet pool's fee recipient (an account here)
  const POCKETIC_KEY_1 =
    "8c800b5cff00463d26e8167369168827f1e48f4d8d60f71dd6a295580f65275b5f5f8e6a792c876b2c72492136530d0710a27522ee63977a76216c3cef9e70bfcb45b88736fc62142e7e0737848ce06cbb1f45a4a6a349b142ae5cf7853561e0";
  const SEND_FEE = 10_000_000n;
  const BPS = 30n;
  const LEDGER_FEE = 10_000n;
  const none = new Uint8Array(IDL.encode([], []));
  const create = () => pic.createCanister({ sender: A, controllers: [A], cycles: 10n ** 14n });
  const ok = (r: any, what: string) => {
    if (r && typeof r === "object" && "ok" in r) {
      passed++;
      log(`ok: ${what}`);
      return r.ok;
    }
    return fail(`${what}: ${show(r)}`);
  };
  const actor = (idl: any, id: any, signed = true) => {
    const a = pic.createActor<any>({ idlFactory: idl, canisterId: id });
    if (signed) a.setIdentity(admin as any);
    return a;
  };

  // ICP (the NNS ledger at its mainnet id)
  const icrcIdl = ({ IDL: I }: any) => {
    const Account = I.Record({ owner: I.Principal, subaccount: I.Opt(I.Vec(I.Nat8)) });
    return I.Service({
      icrc1_balance_of: I.Func([Account], [I.Nat], ["query"]),
      icrc1_transfer: I.Func(
        [I.Record({ to: Account, amount: I.Nat, fee: I.Opt(I.Nat), memo: I.Opt(I.Vec(I.Nat8)), from_subaccount: I.Opt(I.Vec(I.Nat8)), created_at_time: I.Opt(I.Nat64) })],
        [I.Variant({ Ok: I.Nat, Err: I.Reserved })],
        [],
      ),
    });
  };
  const icp = actor(icrcIdl, PicPrincipal.fromText(ICP_LEDGER), false);
  const balance = async (p: string) => BigInt(await icp.icrc1_balance_of({ owner: PicPrincipal.fromText(p), subaccount: [] }));
  const fund = async (p: string, e8s: bigint) => {
    const r = await icp.icrc1_transfer({ to: { owner: PicPrincipal.fromText(p), subaccount: [] }, amount: e8s, fee: [], memo: [], from_subaccount: [], created_at_time: [] });
    if (!("Ok" in r)) fail(`fund ${p}: ${show(r)}`);
  };

  // the tree oracle, the directory, and a pool set up as the mainnet ICP pool is
  const oracle = await create();
  await pic.installCode({ canisterId: oracle, sender: A, wasm: ORACLE_WASM, arg: none });
  const directory = await create();
  await pic.installCode({
    canisterId: directory,
    sender: A,
    wasm: DIRECTORY_WASM,
    arg: new Uint8Array(IDL.encode([IDL.Opt(IDL.Record({ administrator: IDL.Principal, vetkd_key_name: IDL.Text }))], [[{ administrator: Principal.fromText(A.toText()), vetkd_key_name: "key_1" }]])),
  });
  const D = actor(({ IDL: I }: any) => I.Service({ set_legacy_pool: I.Func([I.Principal], [I.Variant({ ok: I.Null, err: I.Text })], []) }), directory);
  const anchor = () => {
    const digest = createHash("sha256").update("zk-ledger/vk-anchor/v1").update(TVK).update(DVK).digest();
    const e = Buffer.alloc(8);
    e.writeBigUInt64BE(1n);
    return new Uint8Array([...digest, ...e]);
  };
  const setUpPool = async (label: string) => {
    const pool = await create();
    await pic.installCode({ canisterId: pool, sender: A, wasm: LIVE_WASM, arg: none });
    const L = actor(publishedLiveIdl, pool);
    ok(await L.configure(pool, oracle, TVK, DVK), `${label}: configure (its own verifier, the tree oracle, the ceremony keys)`);
    ok(await L.configure_icp_token_ledger(PicPrincipal.fromText(ICP_LEDGER), []), `${label}: configure_icp_token_ledger (the ICP ledger, its own block log)`);
    ok(await L.set_tree_frontier(true), `${label}: set_tree_frontier(true)`);
    ok(await L.set_tree_oracle([]), `${label}: set_tree_oracle(null)`);
    ok(await L.set_protocol_fee({ send_fee: SEND_FEE, unshield_bps: BPS, recipient: [{ owner: PicPrincipal.fromText(FEE_RECIPIENT), subaccount: [] }] }), `${label}: set_protocol_fee (0.1 ICP, 30 bps)`);
    ok(await L.set_claim_envelopes_required(true), `${label}: set_claim_envelopes_required(true)`);
    ok(await L.set_note_shape([{ ephemeral_key_len: 32n, note_ciphertext_len: 584n }]), `${label}: set_note_shape(32, 584)`);
    ok(await L.freeze_verifying_keys(anchor()), `${label}: freeze_verifying_keys at the ceremony keys' anchor, epoch 1`);
    return pool;
  };
  const upgrade = async (pool: any, wasm: Uint8Array, what: string) => {
    await pic.upgradeCanister({ canisterId: pool, sender: A, wasm, arg: none, upgradeModeOptions: { skip_pre_upgrade: [], wasm_memory_persistence: [{ keep: null }] } });
    log(`upgraded to ${what}: mode upgrade, Wasm memory kept, no argument`);
  };

  section("the pool, set up as the mainnet ICP pool");
  const P = await setUpPool("pool");
  const POOL = P.toText();
  ok(await D.set_legacy_pool(P), "directory: the pool's addresses use the original methods (set_legacy_pool), as on mainnet");
  const reads = (idl: any) => actor(idl, P, false);
  const books = async (what: string, idl: any) => {
    const R = reads(idl);
    const [st, fee, held] = await Promise.all([R.status(), R.protocol_fee_status(), balance(POOL)]);
    check(held === fee.pool_custody_at_rest && fee.pool_custody_at_rest === st.pool_value + fee.revenue, `${what}: books (the pool's ICP ${held} = custody ${fee.pool_custody_at_rest} = value ${st.pool_value} + revenue ${fee.revenue})`);
    return { value: st.pool_value as bigint, revenue: fee.revenue as bigint, notes: st.note_count as bigint };
  };

  // ---- parties ----
  const net = { host: `http://localhost:${await pic.makeLive()}`, zkLedger: POOL, token: ICP_LEDGER, directory: directory.toText(), vetkdMasterKey: POCKETIC_KEY_1, keysBase: "/zk-keys", requireFrozenKeys: true };
  const party = async (name: string, publicE8s: bigint, kit = sdk) => {
    const identity = Ed25519KeyIdentity.generate();
    const principal = identity.getPrincipal().toText();
    if (publicE8s) await fund(principal, publicE8s);
    const engine = kit.createNodeEngine({ ...net }, identity, { keysDir: KEYS, scanWorkers: 1 });
    log(`${name}: ${principal}`);
    return { name, identity, principal, engine };
  };
  const nothing = () => {};
  const snap = async (p: any) => {
    const s = await p.engine.sync();
    return { private: s.privateE8s as bigint, public: s.publicE8s as bigint, s };
  };
  const moveOutFee = (x: bigint) => LEDGER_FEE + (x * BPS + 9_999n) / 10_000n;
  const kindNow = () => sdkPool.poolInterface(HttpAgent.createSync({ host: net.host }), POOL);

  // the steps of criterion 1, on whatever module the pool runs now, in the given sessions
  const steps = async (phase: string, a: any, b: any, claimer: any, idl: any, amounts: { deposit: bigint; direct: bigint; claimable: bigint; out: bigint }, first: boolean) => {
    section(`criterion 1, ${phase}`);
    let k = await books(`${phase}, start`, idl);
    // deposit
    const a0 = await snap(a);
    await a.engine.makePrivate(amounts.deposit, nothing);
    const a1 = await snap(a);
    const top = first ? 1n : 0n;
    check(a1.private - a0.private === amounts.deposit + top, `${phase} deposit: private +${amounts.deposit + top}${first ? " (the first deposit adds its 1-unit note)" : ""}`);
    check(a0.public - a1.public === amounts.deposit + top + (first ? 4n : 2n) * LEDGER_FEE, `${phase} deposit: public -${amounts.deposit + top} and ${first ? 4 : 2} ledger fees`);
    let k1 = await books(`${phase} deposit`, idl);
    check(k1.value - k.value === amounts.deposit + top && k1.revenue === k.revenue, `${phase} deposit: pool value +${amounts.deposit + top}, revenue unchanged`);
    k = k1;
    // private send to a registered account, with an order id, and its receipt
    const order = `order-${createHash("sha256").update(phase).digest("hex").slice(0, 12)}`; // at most 32 bytes
    const b0 = await snap(b);
    const q = await a.engine.quote("send", amounts.direct, b.principal);
    check(q.possible && !q.claimable && q.privateFeesE8s === SEND_FEE && q.publicFeesE8s === 0n && !q.steps.includes("prepare"), `${phase} send: quoted direct, fee ${q.privateFeesE8s}, nothing to prepare`);
    const sent = await a.engine.sendPrivately(b.principal, amounts.direct, nothing, { orderId: order });
    check(!sent.claimable && /^\d+-0-\d$/.test(sent.reference), `${phase} send: direct, reference ${sent.reference}`);
    const a2 = await snap(a);
    const b1 = await snap(b);
    check(a1.private - a2.private === amounts.direct + SEND_FEE && a2.public === a1.public, `${phase} send: sender private -${amounts.direct + SEND_FEE}, public unchanged`);
    check(b1.private - b0.private === amounts.direct && b1.s.received.some((r: any) => r.reference === sent.reference), `${phase} send: recipient private +${amounts.direct}, the payment listed under its reference`);
    k1 = await books(`${phase} send`, idl);
    check(k1.revenue - k.revenue === SEND_FEE && k.value - k1.value === SEND_FEE, `${phase} send: revenue +${SEND_FEE}, value -${SEND_FEE}`);
    k = k1;
    const receipt = await a.engine.receipt(sent.reference);
    const rc = await sdk.checkReceipt(receipt, { ...net });
    check(rc.valid && rc.payment.amountE8s === amounts.direct && rc.payment.recipient === b.principal && rc.payment.orderId === order && rc.payment.kind === "direct", `${phase} receipt: valid, ${rc.payment?.amountE8s} to the recipient, order id ${rc.payment?.orderId}`);
    const forged = await sdk.checkReceipt({ ...receipt, amountE8s: String(amounts.direct + 1n) }, { ...net });
    check(!forged.valid, `${phase} receipt with the amount raised by one: invalid (${forged.reason})`);
    // a claimable payment to an account that has never used a private balance, and its claim
    const qc = await a.engine.quote("send", amounts.claimable, claimer.principal);
    check(qc.possible && qc.claimable && qc.privateFeesE8s === 3n * SEND_FEE, `${phase} claimable send: quoted claimable, fees ${qc.privateFeesE8s} (the claim fee and two transfers)`);
    const sc = await a.engine.sendPrivately(claimer.principal, amounts.claimable, nothing);
    check(sc.claimable && /^\d+-\d+-\d$/.test(sc.reference), `${phase} claimable send: reference ${sc.reference}`);
    const a3 = await snap(a);
    log(`${phase} claimable send: quote ${show(qc)}; sender private ${a2.private} -> ${a3.private}, public ${a2.public} -> ${a3.public}`);
    // a "prepare" step tops the notes up from the public balance: each top-up is a 1-unit shield at two ledger fees
    const topUps = qc.publicFeesE8s / (2n * LEDGER_FEE);
    check(qc.publicFeesE8s === topUps * 2n * LEDGER_FEE && (topUps > 0n) === qc.steps.includes("prepare"), `${phase} claimable send: ${topUps} top-up(s) quoted (public fees ${qc.publicFeesE8s})`);
    check(a2.private - a3.private === amounts.claimable + qc.privateFeesE8s - topUps, `${phase} claimable send: sender private -${amounts.claimable + qc.privateFeesE8s - topUps} (the amount and the quoted fees, less the top-ups)`);
    check(a2.public - a3.public === qc.publicFeesE8s + topUps, `${phase} claimable send: sender public -${qc.publicFeesE8s + topUps} (the quoted public fees and the top-ups)`);
    await claimer.engine.open();
    const c0 = await snap(claimer);
    const inc = c0.s.incoming.find((x: any) => x.reference === sc.reference);
    check(!!inc && inc.amountE8s === amounts.claimable && c0.private === 0n, `${phase} claim: the payment of ${inc?.amountE8s} is waiting for the claimer`);
    await claimer.engine.claim(inc.id, nothing);
    const c1 = await snap(claimer);
    check(c1.private === amounts.claimable && c1.s.incoming.length === 0, `${phase} claim: claimer private ${c1.private}`);
    const rcc = await sdk.checkReceipt(await claimer.engine.receipt(sc.reference), { ...net });
    check(rcc.valid && rcc.payment.kind === "claimable" && rcc.payment.amountE8s === amounts.claimable, `${phase} claimable receipt: valid, ${rcc.payment?.amountE8s}`);
    k1 = await books(`${phase} claimable send and claim`, idl);
    check(k1.revenue - k.revenue === 3n * SEND_FEE, `${phase} claimable send and claim: revenue +${3n * SEND_FEE}`);
    k = k1;
    // withdrawal
    const b2 = await snap(b);
    const fee = moveOutFee(amounts.out);
    check(b.engine.moveOutFee(amounts.out) === fee, `${phase} withdrawal: fee ${fee}`);
    const qo = await b.engine.quote("moveOut", amounts.out);
    const outTopUps = qo.publicFeesE8s / (2n * LEDGER_FEE);
    check(qo.possible && qo.privateFeesE8s >= fee && qo.publicFeesE8s === outTopUps * 2n * LEDGER_FEE && (outTopUps > 0n) === qo.steps.includes("prepare"), `${phase} withdrawal: quoted, private fees ${qo.privateFeesE8s}, ${outTopUps} top-up(s)`);
    await b.engine.moveOut(amounts.out, nothing);
    const b3 = await snap(b);
    log(`${phase} withdrawal: quote ${show(qo)}; private ${b2.private} -> ${b3.private}, public ${b2.public} -> ${b3.public}`);
    check(b2.private - b3.private === amounts.out + qo.privateFeesE8s - outTopUps, `${phase} withdrawal: private -${amounts.out + qo.privateFeesE8s - outTopUps} (the amount and the quoted fees, less the top-ups)`);
    check(b3.public - b2.public === amounts.out - qo.publicFeesE8s - outTopUps, `${phase} withdrawal: public +${amounts.out - qo.publicFeesE8s - outTopUps} (the amount, less the quoted public fees and the top-ups)`);
    k1 = await books(`${phase} withdrawal`, idl);
    // the private fees beyond the withdrawal's own are merges (one send fee each, to revenue)
    const merges = (qo.privateFeesE8s - fee) / SEND_FEE;
    check(merges * SEND_FEE === qo.privateFeesE8s - fee, `${phase} withdrawal: ${merges} merge(s) quoted`);
    check(k1.revenue - k.revenue === fee - LEDGER_FEE + merges * SEND_FEE && k.value - k1.value === amounts.out + qo.privateFeesE8s - outTopUps, `${phase} withdrawal: revenue +${fee - LEDGER_FEE + merges * SEND_FEE}, value -${amounts.out + qo.privateFeesE8s - outTopUps}`);
  };

  // ---- the live module ----
  const alice = await party("A (pays)", 300_000_000n);
  const bob = await party("B (registered recipient)", 1_000_000n);
  const carol = await party("C1 (claims, live)", 0n);
  const dave = await party("C2 (claims, H)", 0n);
  const rel = await party("E (the released SDK)", 50_000_000n, released);
  await alice.engine.open();
  await bob.engine.open();
  await bob.engine.enable();
  check((await kindNow()) === sdkPool.LIVE, "the SDK reads the pool's published interface: live");
  await steps("live module", alice, bob, carol, publishedLiveIdl, { deposit: 100_000_000n, direct: 20_000_000n, claimable: 15_000_000n, out: 10_000_000n }, true);

  section("criterion 2, the released SDK on the live module");
  await rel.engine.open();
  const e0 = await snap(rel);
  await rel.engine.makePrivate(10_000_000n, nothing);
  const e1 = await snap(rel);
  check(e1.private - e0.private === 10_000_001n, `the released SDK on the live module: open, sync, deposit (private ${e1.private})`);
  await books("released SDK's deposit", publishedLiveIdl);

  // ---- H, under the open sessions ----
  section("upgrade to H under the open sessions");
  await upgrade(P, H_WASM, "H (96eaf303)");
  if (LIVE_READS) {
    section("the set-up pool against the mainnet ICP pool's reads");
    const live = (f: string) => readFileSync(join(LIVE_READS, f), "utf8");
    const num = (text: string, field: string) => BigInt((text.match(new RegExp(`${field} = ([0-9_]+)`)) ?? fail(`${field} not in the read`))[1].replaceAll("_", ""));
    const R = reads(hIdl);
    const at = await R.atomicity_status();
    const la = live("atomicity_status.txt");
    check(at.token_configured && at.icp_history && /icp_history = true/.test(la) && at.transparent_ledger_fee === num(la, "transparent_ledger_fee"), `atomicity as mainnet: ICP history, ledger fee ${at.transparent_ledger_fee}`);
    const tf = await R.tree_frontier_status();
    check(tf.enabled && tf.tree_oracle.length === 0 && /enabled = true; tree_oracle = null/.test(live("tree_frontier_status.txt")), "tree frontier as mainnet: in-canister, no oracle");
    const ns = await R.get_note_shape();
    check(ns[0]?.ephemeral_key_len === 32n && ns[0]?.note_ciphertext_len === 584n && /note_ciphertext_len = 584 : nat; ephemeral_key_len = 32 : nat/.test(live("get_note_shape.txt")), "note shape as mainnet: 32, 584");
    const cs = await R.claim_status();
    check(cs.required && cs.envelope_len === num(live("claim_status.txt"), "envelope_len"), `claim envelopes required, length ${cs.envelope_len}, as mainnet`);
    const va = await R.verifying_key_anchor();
    const lv = live("verifying_key_anchor.txt");
    check(va.frozen && va.epoch === 1n && lv.includes(`deposit_vk_hex = "${va.deposit_vk_hex}"`) && lv.includes(`transfer_vk_hex = "${va.transfer_vk_hex}"`) && /frozen = true/.test(lv), "verifying keys: the mainnet pool's, frozen at epoch 1");
    const pf = await R.protocol_fee_status();
    const lf = live("protocol_fee_status.txt");
    check(pf.send_fee === num(lf, "send_fee") && pf.unshield_bps === num(lf, "unshield_bps") && pf.transparent_ledger_fee === num(lf, "transparent_ledger_fee") && lf.includes(`principal "${FEE_RECIPIENT}"`) && pf.recipient[0].owner.toText() === FEE_RECIPIENT, `fees as mainnet: send ${pf.send_fee}, ${pf.unshield_bps} bps, ledger ${pf.transparent_ledger_fee}, recipient ${FEE_RECIPIENT}`);
    const pg = await R.forged_proof_guard_status();
    const lg = live("forged_proof_guard_status.txt");
    check(pg.difficulty === 0n && (["fail_budget", "verify_price", "work_d_base", "work_d_max", "work_step", "work_window_s"] as const).every((x) => pg.settings[x] === num(lg, x)), `proof gate as mainnet: difficulty 0, ${show(pg.settings)}`);
  }
  section("criterion 2, the released SDK on H");
  // an open session syncs incrementally: with nothing new on the pool it reads neither refused method
  let quiet = "";
  try {
    await rel.engine.sync();
  } catch (e: any) {
    quiet = String(e?.message ?? e);
  }
  log(`the released SDK's open session, first sync on H with nothing new on the pool: ${quiet ? `refused: ${quiet.slice(0, 120)}` : "returned"}`);
  const rel2 = await party("E2 (the released SDK, new session)", 0n, released);
  let refused2 = "";
  try {
    await rel2.engine.open();
    await rel2.engine.sync();
  } catch (e: any) {
    refused2 = String(e?.message ?? e);
  }
  check(/IDL error|Nat64|nat64/.test(refused2), `a new released SDK session fails on H: ${refused2.slice(0, 160)}`);
  rel2.engine.close();

  await steps("H, the same sessions", alice, bob, dave, hIdl, { deposit: 50_000_000n, direct: 10_000_000n, claimable: 12_000_000n, out: 10_000_000n }, false);
  let refused = "";
  try {
    await rel.engine.sync();
  } catch (e: any) {
    refused = String(e?.message ?? e);
  }
  check(/IDL error|Nat64|nat64/.test(refused), `the released SDK's open session fails at sync on H once the pool has new notes and claims: ${refused.slice(0, 160)}`);
  rel.engine.close();
  check((await kindNow()) === sdkPool.HARDENING, "the sessions now speak the hardening interface (read again after the first refused call)");

  // ---- criterion 4: work ----
  section("criterion 4, work");
  const H = actor(hIdl, P);
  const settings = { fail_budget: 4n, verify_price: 30_000_000_000n, work_d_base: 10n, work_d_max: 24n, work_step: 4n, work_window_s: 60n };
  ok(await H.set_proof_guard(settings), "set_proof_guard: work_d_base 10 bits (administrator, rehearsal only)");
  const gate = () => reads(hIdl).forged_proof_guard_status();
  const g0 = await gate();
  check(g0.difficulty === 10n, `the gate's difficulty is ${g0.difficulty}`);
  const shieldType = hIdl({ IDL })._fields.find(([n]: any) => n === "shield")[1].argTypes;
  const transferType = hIdl({ IDL })._fields.find(([n]: any) => n === "confidential_transfer")[1].argTypes;
  const forger = Ed25519KeyIdentity.generate();
  const forgerAgent = await HttpAgent.create({ host: net.host, identity: forger, shouldFetchRootKey: true });
  const forgerPool = Actor.createActor(hIdl, { agent: forgerAgent, canisterId: POOL });
  let captured: any = null;
  let forgedOutcome = "";
  // the epoch moved between the SDK's gate read and its call: one failed free proof, sent just before the
  // SDK's shield reaches the pool, with valid work so that it is verified (and fails)
  beforeCall = async (s) => {
    if (!(s.method === "shield" && s.canister === POOL && s.sender === alice.principal)) return;
    beforeCall = null;
    captured = IDL.decode(shieldType, s.arg!)[0];
    const g = await gate();
    const fake = { ...captured, value: captured.value + 1n, client_nonce: new Uint8Array(randomBytes(32)), work: [] as any[] };
    fake.work = [await proofWork.solveWork(POOL, g.epoch, proofWork.shieldDigest(fake), Number(g.difficulty))];
    const r: any = await forgerPool.shield(fake);
    forgedOutcome = r.outcome;
  };
  const from = seen.length;
  const a0 = await snap(alice);
  const k0 = await books("criterion 4, start", hIdl);
  await alice.engine.makePrivate(30_000_000n, nothing);
  const a1 = await snap(alice);
  check(captured && captured.work.length === 1 && captured.work[0].length === 8, `the SDK's first shield carried work (${captured?.work?.[0]?.length} bytes)`);
  check(/^REJECT:/.test(forgedOutcome), `the forged shield was verified and failed (${forgedOutcome})`);
  const g1 = await gate();
  check(g1.epoch === g0.epoch + 1n, `the gate's epoch moved by one (${g0.epoch} -> ${g1.epoch})`);
  const shields = callsBy(alice.principal, POOL, "shield", from);
  check(shields.length === 2, `exactly one resend: ${shields.length} shield calls from the SDK for one deposit`);
  const lastShield = IDL.decode(shieldType, shields[1].arg!)[0] as any;
  check(proofWork.leadingZeroBits(proofWork.workHash(POOL, g1.epoch, proofWork.shieldDigest(lastShield), lastShield.work[0])) >= 10, "the resend's work meets the difficulty at the new epoch");
  check(a1.private - a0.private === 30_000_000n && a0.public - a1.public === 30_000_000n + 2n * LEDGER_FEE, "the deposit at difficulty 10 landed once: private +30,000,000");
  const k1 = await books("criterion 4 deposit", hIdl);
  check(k1.value - k0.value === 30_000_000n, "the pool's value rose by the deposit once");
  // a private send and a withdrawal carry work
  const from2 = seen.length;
  const sent = await alice.engine.sendPrivately(bob.principal, 1_000_000n, nothing);
  await bob.engine.moveOut(1_000_000n, nothing);
  const transfers = seen.slice(from2).filter((s) => s.kind === "call" && s.canister === POOL && s.method === "confidential_transfer");
  check(transfers.length === 2, `private send (${sent.reference}) and withdrawal at difficulty 10: ${transfers.length} transfers, each sent once`);
  for (const t of transfers) {
    const a: any = IDL.decode(transferType, t.arg!)[0];
    const g = await gate();
    check(a.work.length === 1 && proofWork.leadingZeroBits(proofWork.workHash(POOL, g.epoch, proofWork.transferDigest(a), a.work[0])) >= 10, `confidential_transfer (v_pub_out ${a.v_pub_out}) carried work that meets 10 bits`);
  }
  await books("criterion 4 send and withdrawal", hIdl);
  // the released SDK's encoding (no work field) at the same difficulty: refused at ingress
  const plainAgent = await HttpAgent.create({ host: net.host, identity: Ed25519KeyIdentity.generate(), shouldFetchRootKey: true });
  const plainPool = Actor.createActor(liveIdl, { agent: plainAgent, canisterId: POOL });
  const { work: _w, ...noWork } = { ...captured, client_nonce: new Uint8Array(randomBytes(32)) };
  const before = await books("before the call without work", hIdl);
  let ingress = "";
  try {
    await (plainPool as any).shield(noWork);
  } catch (e: any) {
    ingress = String(e?.message ?? e);
  }
  check(/inspect/i.test(ingress), `a shield without work (the released SDK's bindings) at difficulty 10: refused at ingress (${ingress.slice(0, 100)})`);
  const after = await books("after the call without work", hIdl);
  check(after.value === before.value && after.revenue === before.revenue && after.notes === before.notes, "nothing moved");
  ok(await H.set_proof_guard({ ...settings, work_d_base: 0n }), "set_proof_guard: work_d_base back to 0");

  // ---- the receive release, if given ----
  if (RECEIVE_WASM) {
    await upgrade(P, RECEIVE_WASM, "the receive release (01691ae5)");
    const { idlFactory: receiveIdl } = await import(pathToFileURL(join(SDK_ROOT, "test/fixtures/pool-receive.did.js")).href);
    const erin = await party("C3 (claims, receive release)", 0n);
    await steps("receive release, the same sessions", alice, bob, erin, receiveIdl, { deposit: 50_000_000n, direct: 5_000_000n, claimable: 6_000_000n, out: 5_000_000n }, false);
    check((await kindNow()) === sdkPool.HARDENING, "the receive release is spoken with the hardening bindings");
    erin.engine.close();

    // ---- the tree checkpoint release, if given ----
    if (CHECKPOINTS_WASM) {
      const { idlFactory: checkpointsIdl } = await import(pathToFileURL(join(SDK_ROOT, "test/fixtures/pool-checkpoints.did.js")).href);
      const tip = Number((await reads(receiveIdl).status()).log_length);
      await upgrade(P, CHECKPOINTS_WASM, "the tree checkpoint release (c90ee206)");
      const cp = reads(checkpointsIdl);
      check((await cp.note_tree_checkpoint(0n)).length === 0 && (await cp.note_tree_checkpoint(1_000_000n)).length === 0, "tree checkpoints: none before the first commit after the upgrade");
      const gina = await party("C4 (claims, tree checkpoints)", 0n);
      await steps("tree checkpoints, the same sessions", alice, bob, gina, checkpointsIdl, { deposit: 40_000_000n, direct: 4_000_000n, claimable: 5_000_000n, out: 4_000_000n }, false);
      check((await kindNow()) === sdkPool.HARDENING, "the tree checkpoint release is spoken with the hardening bindings");
      gina.engine.close();
      // the first commit after the upgrade (the steps' deposit) left page 0's checkpoint: its tree, checked
      // here with the package's own prover against the root the chain recorded after its last note
      const [c] = await cp.note_tree_checkpoint(0n);
      check(c !== undefined && Number(c.next_index) > tip && c.filled.length === 64, `tree checkpoints: page 0 holds the tree after the first commit (${c ? c.next_index : "none"} notes; the upgrade was at ${tip})`);
      const st = await cp.status();
      const prover = await import(pathToFileURL(join(SRC, "zk/prover-pkg/pool_prover_wasm.js")).href);
      prover.initSync({ module: readFileSync(join(SRC, "zk/prover-pkg/pool_prover_wasm_bg.wasm")) });
      const notesAt = async (from: number, to: number) => {
        const r = await cp.icrc3_get_blocks([{ start: BigInt(from), length: BigInt(to - from) }]);
        return r.blocks.map((b: any) => Object.fromEntries(b.block.Map));
      };
      const hex = (v: any) => Buffer.from(v.Blob).toString("hex");
      const after = await notesAt(Number(c.next_index), Number(st.log_length));
      const [last] = await notesAt(Number(c.next_index) - 1, Number(c.next_index));
      const start = JSON.stringify({ filled: c.filled, next_index: Number(c.next_index) });
      check(c.root === hex(last.note_root_after) && prover.tree_root_from(start, "[]") === c.root, "tree checkpoints: the checkpoint's own root is the chain's after its last note, and its frontier gives it");
      check(prover.tree_root_from(start, JSON.stringify(after.map((b: any) => hex(b.commitment)))) === st.tree_state[0].root, `tree checkpoints: its frontier and the ${after.length} notes after it give the pool's current root`);
      // an account made after the checkpoint: its copy of the log starts there, and its sends are proven from it
      check(alice.engine.logStart === 0, `tree checkpoints: an account older than every checkpoint holds the whole log (log start ${alice.engine.logStart})`);
      const hana = await party("F (made after the checkpoint)", 80_000_000n);
      await hana.engine.open();
      const h0 = await snap(hana);
      // its first sync has no birthday yet (the directory holds none): it reads the whole log, then records
      // its birthday, the tip it scanned to
      check(hana.engine.logStart === 0, `tree checkpoints: a new account's first device, with no birthday yet, holds the whole log (log start ${hana.engine.logStart})`);
      await hana.engine.makePrivate(30_000_000n, nothing);
      const h1 = await snap(hana);
      // a first deposit adds its 1-unit second note
      check(h1.private - h0.private === 30_000_001n, `tree checkpoints: the new account's deposit: private +${h1.private - h0.private} (30000000 and the first deposit's 1-unit note)`);
      // a direct send; a "prepare" step tops a one-note balance up from the public balance (1 unit, two ledger fees)
      const sendFrom = async (who: any, what: string) => {
        const before = await snap(who);
        const b0 = await snap(bob);
        const q = await who.engine.quote("send", 3_000_000n, bob.principal);
        const topUps = q.publicFeesE8s / (2n * LEDGER_FEE);
        check(q.possible && !q.claimable && q.privateFeesE8s === SEND_FEE && q.publicFeesE8s === topUps * 2n * LEDGER_FEE, `tree checkpoints: ${what}: quoted direct, fee ${q.privateFeesE8s}, ${topUps} top-up(s)`);
        const sent = await who.engine.sendPrivately(bob.principal, 3_000_000n, nothing);
        const after = await snap(who);
        const b1 = await snap(bob);
        const spent = before.private - after.private;
        check(!sent.claimable && spent === 3_000_000n + SEND_FEE - topUps && before.public - after.public === q.publicFeesE8s + topUps && b1.private - b0.private === 3_000_000n, `tree checkpoints: ${what}: a private send is accepted (sender private -${spent}, public -${before.public - after.public}; recipient +${b1.private - b0.private})`);
      };
      await sendFrom(hana, "the new account's first device (the whole log)");
      // a second device of the same account, with nothing stored: its birthday comes from the directory,
      // and its copy of the log starts at the checkpoint for it
      const second = { ...hana, engine: sdk.createNodeEngine({ ...net }, hana.identity, { keysDir: KEYS, scanWorkers: 1, cacheDir: mkdtempSync(join(tmpdir(), "log-copy-")) }) };
      await second.engine.open();
      const s0 = await snap(second);
      check(second.engine.logStart === Number(c.next_index) && s0.private === (await snap(hana)).private, `tree checkpoints: a second device with nothing stored starts at the checkpoint (log start ${second.engine.logStart}) and finds the same balance (${s0.private})`);
      hana.engine.close();
      await sendFrom(second, "the second device, from the checkpoint");
      check(second.engine.logStart === Number(c.next_index), `tree checkpoints: the second device's send left its copy at the checkpoint (log start ${second.engine.logStart})`);
      await books("tree checkpoints, after the new account's sends", checkpointsIdl);
      second.engine.close();
    }
  }
  for (const p of [alice, bob, carol, dave]) p.engine.close();

  // ---- criterion 3: an unknown interface ----
  section("criterion 3, an unknown interface");
  const Q = await setUpPool("pool Q");
  const unknown = withInterface(new Uint8Array(gunzipSync(H_WASM)), (did) => {
    const t = did.replace(/claim_envelopes: \(start64: nat64, count64: nat64\)/, "claim_envelopes: (start64: int64, count64: int64)");
    if (t === did) fail("the H interface text has no claim_envelopes to change");
    return t;
  });
  await upgrade(Q, unknown, "H with its published claim_envelopes changed to int64 (pool Q)");
  const frank = Ed25519KeyIdentity.generate();
  const fp = frank.getPrincipal().toText();
  await fund(fp, 50_000_000n);
  const fq = sdk.createNodeEngine({ ...net, zkLedger: Q.toText() }, frank, { keysDir: KEYS, scanWorkers: 1 });
  const from3 = seen.length;
  let unknownRefusal = "";
  try {
    await fq.open();
    await fq.makePrivate(10_000_000n, nothing);
  } catch (e: any) {
    unknownRefusal = String(e?.message ?? e);
  }
  check(/not one this client knows/.test(unknownRefusal), `the SDK refuses the pool: ${unknownRefusal.slice(0, 120)}`);
  const moved = seen.slice(from3).filter((s) => s.kind === "call" && s.sender === fp && (s.canister === Q.toText() || s.canister === ICP_LEDGER));
  check(moved.length === 0, `no call to the pool or the ICP ledger was sent (${moved.length})`);
  check((await balance(fp)) === 50_000_000n, "the account's ICP is untouched");
  fq.close();

  log(`ACCEPTANCE PASS: ${passed} checks`);
} finally {
  if (aborted) log(aborted);
  if (watchdog) clearInterval(watchdog);
  await server.stop();
}
process.exit(0);

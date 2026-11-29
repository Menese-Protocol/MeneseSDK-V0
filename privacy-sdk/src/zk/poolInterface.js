// Which interface a shielded pool runs, and an actor that speaks it (Menese DeFi Team).
//
// The pools' hardening release (MPV proposals H1 and H2) changes the integer arguments of several pool
// methods from `nat` to `nat64`; a call encoded with the other set of types is refused while decoding. The
// client therefore reads the interface each pool publishes (its `candid:service` metadata, a certified
// read_state answer) and encodes every call with the matching bindings, so the same build works before
// and after the upgrade executes.
import { Actor, CanisterStatus } from "@dfinity/agent";
import { IDL } from "@dfinity/candid";
import { Principal } from "@dfinity/principal";
// A principal from its text or from a Principal (this @dfinity/principal has no Principal.from).
const toPrincipal = (p) => (typeof p === "string" ? Principal.fromText(p) : Principal.fromText(p.toText()));
import { idlFactory as liveIdl } from "./declarations/zk_ledger.did.js";
import { idlFactory as hardeningIdl } from "./declarations/zk_ledger_h.did.js";

export const LIVE = "live";
export const HARDENING = "hardening";

// `claim_envelopes` is one of the methods whose arguments changed; its signature tells the two apart.
// `\bnat\b` does not match `nat64` (no word boundary between "t" and "6").
const HARDENING_SIG = /\bclaim_envelopes\s*:\s*\([^)]*\bnat64\b/;
const LIVE_SIG = /\bclaim_envelopes\s*:\s*\([^)]*\bnat\b/;

/// The bindings a published `candid:service` text calls for. Throws on an interface this client does not
/// know, rather than guessing.
export function classifyCandid(text) {
  if (typeof text !== "string" || text.length === 0) throw new Error("the pool publishes no interface");
  if (HARDENING_SIG.test(text)) return HARDENING;
  if (LIVE_SIG.test(text)) return LIVE;
  throw new Error("the pool's interface is not one this client knows");
}

// One read per pool per session; a failed read is not kept, so the next call reads again.
const kinds = new Map();

/// The interface `canisterId` runs, read from its `candid:service` metadata. `refresh` reads it again
/// (after the pool was upgraded under an open session).
export function poolInterface(agent, canisterId, { refresh = false } = {}) {
  const id = toPrincipal(canisterId);
  const key = id.toText();
  if (refresh) kinds.delete(key);
  let kind = kinds.get(key);
  if (!kind) {
    kind = CanisterStatus.request({ agent, canisterId: id, paths: ["candid"] }).then((m) => classifyCandid(m.get("candid")));
    kind.catch(() => {
      if (kinds.get(key) === kind) kinds.delete(key);
    });
    kinds.set(key, kind);
  }
  return kind;
}

const methodsOf = (idl) => idl({ IDL })._fields.map(([name]) => name);
const METHODS = new Set([...methodsOf(liveIdl), ...methodsOf(hardeningIdl)]);

// What the agent reports when a canister refused a call's argument while decoding it. Such a call never
// ran, so sending it again with the other bindings is safe.
const DECODE_REFUSAL = /IDL error|failed to decode|Deserialize error|decoding|invalid type/i;

const registry = new WeakMap();

/// An actor for the pool `canisterId` that encodes each call with the bindings of the interface the pool
/// publishes. Every other property (Actor.canisterIdOf among them) is the actor's own.
export function poolActor(agent, canisterId) {
  const actors = {
    [LIVE]: Actor.createActor(liveIdl, { agent, canisterId }),
    [HARDENING]: Actor.createActor(hardeningIdl, { agent, canisterId }),
  };
  const call = (kind, method, args) => {
    const f = actors[kind][method];
    if (typeof f !== "function") throw new Error(`the pool's ${kind} interface has no method ${method}`);
    return f(...args);
  };
  const proxy = new Proxy(actors[LIVE], {
    get(target, prop, receiver) {
      if (typeof prop !== "string" || !METHODS.has(prop)) return Reflect.get(target, prop, receiver);
      return async (...args) => {
        const kind = await poolInterface(agent, canisterId);
        try {
          return await call(kind, prop, args);
        } catch (e) {
          if (!DECODE_REFUSAL.test(String(e?.message ?? e))) throw e;
          // The pool may have been upgraded since the interface was read: read it again, once.
          const now = await poolInterface(agent, canisterId, { refresh: true });
          if (now === kind) throw e;
          return call(now, prop, args);
        }
      };
    },
  });
  registry.set(proxy, { agent, canisterId: toPrincipal(canisterId) });
  return proxy;
}

/// The interface the pool behind a `poolActor` runs; null for any other object (a test double), which is
/// then called exactly as given.
export async function poolInterfaceOf(ledger) {
  const r = registry.get(ledger);
  return r ? poolInterface(r.agent, r.canisterId) : null;
}

/// Test hook: forget every interface read.
export function forgetPoolInterfaces() {
  kinds.clear();
}

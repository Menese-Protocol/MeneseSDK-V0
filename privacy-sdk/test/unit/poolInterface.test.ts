// Which bindings a pool's published interface calls for, and the pool actor's pass-through.
/// <reference types="vite/client" />
import { describe, it, expect } from "vitest";
import liveDid from "../fixtures/pool-live.did?raw";
import hardeningDid from "../fixtures/pool-hardening.did?raw";
import { HttpAgent, Actor } from "@dfinity/agent";
import { classifyCandid, poolActor, LIVE, HARDENING } from "../../src/zk/poolInterface.js";

// pool-live.did: what 3pwrb and g5hy5 publish today (read from mainnet, equal to the live modules'
// candid:service). pool-hardening.did: what the H1/H2 modules publish (96eaf303… / a608cb55…).
const did = (f: string) => (f === "pool-live.did" ? liveDid : hardeningDid);

describe("classifyCandid", () => {
  it("today's pools → the live bindings", () => expect(classifyCandid(did("pool-live.did"))).toBe(LIVE));
  it("the hardening release → its bindings", () => expect(classifyCandid(did("pool-hardening.did"))).toBe(HARDENING));
  it("refuses an interface it does not know, or none", () => {
    expect(() => classifyCandid("service : { foo : () -> () }")).toThrow(/not one this client knows/);
    expect(() => classifyCandid("")).toThrow(/no interface/);
    expect(() => classifyCandid(undefined)).toThrow(/no interface/);
  });
});

describe("poolActor", () => {
  const agent = HttpAgent.createSync({ host: "http://127.0.0.1:1", shouldFetchRootKey: false });
  const id = "3pwrb-oiaaa-aaaao-bbqba-cai";
  it("keeps the pool's canister id (envelope.js reads it with Actor.canisterIdOf)", () => {
    expect(Actor.canisterIdOf(poolActor(agent, id)).toText()).toBe(id);
  });
  it("is not a thenable (async functions return it)", () => {
    expect(poolActor(agent, id).then).toBeUndefined();
  });
  it("exposes every method of both interfaces, and nothing else, as a call", () => {
    const a = poolActor(agent, id);
    for (const m of ["claim_envelopes", "detection_stream", "shield", "confidential_transfer", "forged_proof_guard_status"]) expect(typeof a[m]).toBe("function");
    expect(a.no_such_method).toBeUndefined();
  });
});

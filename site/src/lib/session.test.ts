import { describe, expect, it } from "vitest";
import { buildCreateSessionMessage, sessionKeyFromGpub } from "./session";

// A fresh key printed by gno's crypto.PubKeyToBech32, with its raw 33 bytes.
const GPUB =
  "gpub1pgfj7ard9eg82cjtv4u4xetrwqer2dntxyfzxz3pq2z57rnj3r4kk0lj06udy7w9c88plrpx9dzghlcv7luyzs009jehgcqddjw";
const KEY_HEX = "02854f0e7288eb6b3ff27eb8d279c5c1ce1f8c262b448bff0cf7f84141ef2cb374";

function hex(bytes: number[]): string {
  return bytes.map((b) => b.toString(16).padStart(2, "0")).join("");
}

describe("sessionKeyFromGpub", () => {
  it("returns the key as the field the chain expects", () => {
    expect(hex(sessionKeyFromGpub(GPUB))).toBe(`0a21${KEY_HEX}`);
  });

  it("refuses a changed key", () => {
    const changed = GPUB.slice(0, -1) + (GPUB.endsWith("w") ? "q" : "w");
    expect(() => sessionKeyFromGpub(changed)).toThrow();
  });

  it("refuses an address", () => {
    expect(() => sessionKeyFromGpub("g1jg8mtutu9khhfwc4nxmuhcpftf0pajdhfvsqf5")).toThrow();
  });
});

describe("buildCreateSessionMessage", () => {
  it("limits the session to the realm and the spend limit", () => {
    const msg = buildCreateSessionMessage({
      creator: "g1jg8mtutu9khhfwc4nxmuhcpftf0pajdhfvsqf5",
      gpub: GPUB,
      expiresAt: 1_800_000_000,
      realmPath: "gno.land/r/example/chit/v1",
      spendLimitUgnot: 10_000_000n,
    });
    expect(msg.type).toBe("/auth.m_create_session");
    expect(msg.value.allow_paths).toEqual(["vm/exec:gno.land/r/example/chit/v1"]);
    expect(msg.value.spend_limit).toBe("10000000ugnot");
    expect(msg.value.session_key.type_url).toBe("/tm.PubKeySecp256k1");
    expect(msg.value.expires_at).toBe(1_800_000_000);
  });
});

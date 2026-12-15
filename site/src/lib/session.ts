import { bech32 } from "@scure/base";

const SECP256K1_TYPE = "/tm.PubKeySecp256k1";
const SECP256K1_SIZE = 33;
// gpub1 keys are longer than the 90 characters plain bech32 allows
const GPUB_MAX_LENGTH = 200;

export interface CreateSessionMessage {
  type: "/auth.m_create_session";
  value: {
    creator: string;
    session_key: { type_url: string; value: number[] };
    expires_at: number;
    allow_paths: string[];
    spend_limit: string;
    spend_period: number;
  };
}

/**
 * Reads a gpub1 key as gnokey prints it: an Any holding a secp256k1 key.
 * Returns the Any's value (field 1, the 33 key bytes) or throws.
 */
export function sessionKeyFromGpub(gpub: string): number[] {
  const decoded = bech32.decode(gpub.trim() as `${string}1${string}`, GPUB_MAX_LENGTH);
  if (decoded.prefix !== "gpub") {
    throw new Error("The session key must start with gpub1.");
  }
  const raw = bech32.fromWords(decoded.words);
  const typeBytes = new TextEncoder().encode(SECP256K1_TYPE);
  const head = [0x0a, typeBytes.length, ...typeBytes, 0x12, 2 + SECP256K1_SIZE];
  const value = raw.slice(head.length);
  const ok =
    raw.length === head.length + 2 + SECP256K1_SIZE &&
    head.every((b, i) => raw[i] === b) &&
    value[0] === 0x0a &&
    value[1] === SECP256K1_SIZE;
  if (!ok) {
    throw new Error("Only secp256k1 session keys made by gnokey add are supported.");
  }
  return Array.from(value);
}

export function buildCreateSessionMessage(params: {
  creator: string;
  gpub: string;
  expiresAt: number;
  realmPath: string;
  spendLimitUgnot: bigint;
}): CreateSessionMessage {
  return {
    type: "/auth.m_create_session",
    value: {
      creator: params.creator,
      session_key: { type_url: SECP256K1_TYPE, value: sessionKeyFromGpub(params.gpub) },
      expires_at: params.expiresAt,
      allow_paths: [`vm/exec:${params.realmPath}`],
      spend_limit: `${params.spendLimitUgnot.toString()}ugnot`,
      // a lifetime cap: the limit is all the agent may ever spend
      spend_period: 0,
    },
  };
}

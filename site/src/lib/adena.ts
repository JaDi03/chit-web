import { base64ToUtf8, bytesToBase64, utf8ToBase64 } from "./format";
import type { CreateSessionMessage } from "./session";

// The realm takes a [64]byte signature; it is not checked when the total is
// not above what was already settled, which is what the owner sends.
const NO_RECEIPT_SIG = bytesToBase64(new Uint8Array(64));

export interface AdenaAccountInfo {
  address: string;
  chainId: string;
  status: string;
}

export interface AdenaContractMessage {
  type: "/vm.m_call";
  value: {
    caller: string;
    send: string;
    pkg_path: string;
    func: string;
    args: string[];
  };
}

export interface AdenaResponse<T = unknown> {
  code: number;
  status: string;
  type: string;
  message: string;
  data?: T;
}

interface AdenaProvider {
  AddEstablish(name: string): Promise<AdenaResponse>;
  GetAccount(): Promise<AdenaResponse<AdenaAccountInfo>>;
  DoContract(params: {
    messages: (AdenaContractMessage | CreateSessionMessage)[];
    gasFee?: number;
    gasWanted?: number;
    memo?: string;
  }): Promise<AdenaResponse<{ hash?: string }>>;
}

declare global {
  interface Window {
    adena?: AdenaProvider;
  }
}

export function isAdenaInstalled(): boolean {
  return typeof window !== "undefined" && typeof window.adena !== "undefined";
}

export async function connectAdena(): Promise<AdenaAccountInfo> {
  if (!window.adena) {
    throw new Error("Adena wallet extension was not found in this browser.");
  }
  const established = await window.adena.AddEstablish("Chit");
  if (established.code !== 0 && established.type !== "ALREADY_CONNECTED") {
    throw new Error(established.message || "Adena connection was declined.");
  }
  const account = await window.adena.GetAccount();
  if (account.code !== 0 || !account.data?.address) {
    throw new Error(account.message || "Unable to read your Adena account.");
  }
  return account.data;
}

export function isValidGnoAddress(addr: string): boolean {
  return /^g1[0-9a-z]{38}$/.test(addr.trim());
}

export function isValidSessionPubKey(pubkey: string): boolean {
  return /^gpub1[0-9a-z]{20,120}$/.test(pubkey.trim());
}

export function gnotInputToUgnot(input: string): bigint | null {
  const trimmed = input.trim();
  if (!/^\d+(\.\d{1,6})?$/.test(trimmed)) {
    return null;
  }
  const [whole, frac = ""] = trimmed.split(".");
  const padded = frac.padEnd(6, "0");
  const value = BigInt(whole) * 1_000_000n + BigInt(padded);
  return value > 0n ? value : null;
}

export interface ChannelSummary {
  id: bigint;
  depositUgnot: bigint;
  settledUgnot: bigint;
  status: "open" | "closing" | "reclaimable";
  endsLabel: string;
  splits: string;
}

export function parseOwnerRender(markdown: string): ChannelSummary[] {
  if (!markdown || markdown.includes("No channels.") || markdown.includes("Invalid address.")) {
    return [];
  }

  const blocks = markdown.split(/^## Channel /m).slice(1);
  const out: ChannelSummary[] = [];

  for (const block of blocks) {
    const lines = block.split(/\r?\n/);
    const idText = lines[0]?.trim() ?? "";
    if (!/^\d+$/.test(idText)) {
      continue;
    }

    let splits = "";
    let depositUgnot = 0n;
    let settledUgnot = 0n;
    let endsLabel = "";
    let status: ChannelSummary["status"] = "open";

    for (const line of lines.slice(1)) {
      const trimmed = line.trim();
      if (trimmed.startsWith("- Receivers:")) {
        splits = trimmed.slice("- Receivers:".length).trim();
      } else if (trimmed.startsWith("- Capacity:")) {
        const m = trimmed.match(/^- Capacity:\s*(\d+)\s*ugnot$/);
        if (m) {
          depositUgnot = BigInt(m[1]);
        }
      } else if (trimmed.startsWith("- Spent:")) {
        const m = trimmed.match(/^- Spent:\s*(\d+)\s*ugnot$/);
        if (m) {
          settledUgnot = BigInt(m[1]);
        }
      } else if (trimmed.startsWith("- Expires:")) {
        endsLabel = trimmed.slice("- Expires:".length).trim();
      } else if (trimmed.startsWith("- Status:")) {
        const rawStatus = trimmed.slice("- Status:".length).trim();
        if (rawStatus.startsWith("ended,")) {
          status = "reclaimable";
        } else if (rawStatus.startsWith("closed,") || rawStatus.startsWith("expired,")) {
          status = "closing";
        } else {
          status = "open";
        }
      }
    }

    out.push({
      id: BigInt(idText),
      depositUgnot,
      settledUgnot,
      status,
      endsLabel,
      splits,
    });
  }

  return out;
}

export async function fetchOwnerChannels(
  rpcUrl: string,
  realmPath: string,
  ownerAddress: string,
): Promise<ChannelSummary[]> {
  if (!isValidGnoAddress(ownerAddress)) {
    throw new Error("Invalid Gno owner address.");
  }
  const query = `${realmPath}:owner/${ownerAddress.trim()}`;
  const res = await fetch(rpcUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "abci_query",
      params: {
        path: "vm/qrender",
        data: utf8ToBase64(query),
      },
    }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) {
    throw new Error(`RPC returned status ${res.status} while loading channels.`);
  }
  const json = (await res.json()) as {
    error?: { message?: string };
    result?: {
      response?: {
        ResponseBase?: {
          Error?: unknown;
          Data?: string | null;
          Log?: string;
        };
      };
    };
  };
  if (json.error?.message) {
    throw new Error(json.error.message);
  }
  const base = json.result?.response?.ResponseBase;
  if (base?.Error) {
    throw new Error("Realm query returned an error while loading channels.");
  }
  if (!base?.Data) {
    return [];
  }
  return parseOwnerRender(base64ToUtf8(base.Data));
}

// The owner's browser does not hold the agent's receipts: it sends the total
// already settled, so the realm pays nothing more in this call.
function ownerChannelMessage(
  func: "Close" | "Reclaim",
  caller: string,
  realmPath: string,
  channelId: bigint,
  settledUgnot: bigint,
): AdenaContractMessage {
  return {
    type: "/vm.m_call",
    value: {
      caller,
      send: "",
      pkg_path: realmPath,
      func,
      args: [channelId.toString(), settledUgnot.toString(), NO_RECEIPT_SIG],
    },
  };
}

export function buildCloseChannelMessage(
  caller: string,
  realmPath: string,
  channelId: bigint,
  settledUgnot: bigint,
): AdenaContractMessage {
  return ownerChannelMessage("Close", caller, realmPath, channelId, settledUgnot);
}

export function buildReclaimChannelMessage(
  caller: string,
  realmPath: string,
  channelId: bigint,
  settledUgnot: bigint,
): AdenaContractMessage {
  return ownerChannelMessage("Reclaim", caller, realmPath, channelId, settledUgnot);
}

export async function submitCloseOrReclaim(
  action: "Close" | "Reclaim",
  caller: string,
  realmPath: string,
  channelId: bigint,
  settledUgnot: bigint,
): Promise<{ hash?: string }> {
  if (!window.adena) {
    throw new Error("Adena wallet extension is required to sign this transaction.");
  }
  const msg =
    action === "Close"
      ? buildCloseChannelMessage(caller, realmPath, channelId, settledUgnot)
      : buildReclaimChannelMessage(caller, realmPath, channelId, settledUgnot);

  const res = await window.adena.DoContract({
    messages: [msg],
    memo: `Chit ${action.toLowerCase()} channel #${channelId.toString()}`,
  });
  if (res.code !== 0) {
    throw new Error(res.message || `${action} transaction failed.`);
  }
  return { hash: res.data?.hash };
}

export async function submitCreateSession(msg: CreateSessionMessage): Promise<{ hash?: string }> {
  if (!window.adena) {
    throw new Error("Adena wallet extension is required to sign this transaction.");
  }
  const res = await window.adena.DoContract({
    messages: [msg],
    memo: "Chit agent session",
  });
  if (res.code !== 0) {
    throw new Error(res.message || "Adena did not create the session.");
  }
  return { hash: res.data?.hash };
}

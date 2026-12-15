// Client of this site's sandbox server. The server opens, pays and closes
// real channels with the site's own session account; the page only shows
// what it answered.

export interface SandboxApiResult {
  name: string;
  channelId?: number;
  deposit?: number;
  splits?: string;
  price?: number;
  total?: number;
  signature?: string;
  status?: number;
  answer?: unknown;
  tx?: string;
  txUrl?: string;
  channelUrl?: string;
  error?: string;
}

export interface SandboxAnswer {
  token?: string;
  network: string;
  pays: number;
  paysLeft: number;
  apis: SandboxApiResult[];
  closed?: boolean;
  reclaimAt?: number;
}

export class SandboxError extends Error {
  readonly status: number;
  readonly answer?: SandboxAnswer;

  constructor(message: string, status: number, answer?: SandboxAnswer) {
    super(message);
    this.status = status;
    this.answer = answer;
  }
}

// an opening waits for the chain; the server gives up before this
const REQUEST_TIMEOUT_MS = 180_000;

async function post(path: string, body: object): Promise<SandboxAnswer> {
  let res: Response;
  try {
    res = await fetch(path, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch {
    throw new SandboxError("The sandbox did not answer. Check your connection and try again.", 0);
  }
  let data: unknown = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  }
  const obj = (data && typeof data === "object" ? data : {}) as Record<string, unknown>;
  if (Array.isArray(obj.apis)) {
    const answer = readAnswer(obj);
    if (!res.ok) {
      throw new SandboxError(firstError(answer) ?? "The sandbox could not finish.", res.status, answer);
    }
    return answer;
  }
  const message = typeof obj.error === "string" ? obj.error : "The sandbox could not finish. Try again.";
  throw new SandboxError(message, res.status);
}

function num(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

function str(v: unknown): string | undefined {
  return typeof v === "string" && v !== "" ? v : undefined;
}

// only GnoScan links are shown as links
function gnoscanUrl(v: unknown): string | undefined {
  const s = str(v);
  if (!s) {
    return undefined;
  }
  try {
    const u = new URL(s);
    return u.protocol === "https:" && u.hostname === "gnoscan.io" ? u.toString() : undefined;
  } catch {
    return undefined;
  }
}

// only official gnoweb channel links are shown as links
function gnowebChannelUrl(v: unknown): string | undefined {
  const s = str(v);
  if (!s) {
    return undefined;
  }
  try {
    const u = new URL(s);
    const allowed = u.hostname === "onyx.testnets.gno.land" || u.hostname === "gno.land";
    return u.protocol === "https:" && allowed ? u.toString() : undefined;
  } catch {
    return undefined;
  }
}

export function readAnswer(obj: Record<string, unknown>): SandboxAnswer {
  const apis = (Array.isArray(obj.apis) ? obj.apis : []).map((raw: unknown) => {
    const a = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
    const result: SandboxApiResult = {
      name: str(a.name) ?? "",
      channelId: num(a.channelId),
      deposit: num(a.deposit),
      splits: str(a.splits),
      price: num(a.price),
      total: num(a.total),
      signature: str(a.signature),
      status: num(a.status),
      answer: a.answer,
      tx: str(a.tx),
      txUrl: gnoscanUrl(a.txUrl),
      channelUrl: gnowebChannelUrl(a.channelUrl),
      error: str(a.error),
    };
    return result;
  });
  return {
    token: str(obj.token),
    network: str(obj.network) ?? "",
    pays: num(obj.pays) ?? 0,
    paysLeft: num(obj.paysLeft) ?? 0,
    apis,
    closed: obj.closed === true,
    reclaimAt: num(obj.reclaimAt),
  };
}

function firstError(answer: SandboxAnswer): string | undefined {
  return answer.apis.find((a) => a.error)?.error;
}

export function openSandbox(): Promise<SandboxAnswer> {
  return post("/api/sandbox/open", {});
}

export function paySandbox(token: string): Promise<SandboxAnswer> {
  return post("/api/sandbox/pay", { token });
}

export function closeSandbox(token: string): Promise<SandboxAnswer> {
  return post("/api/sandbox/close", { token });
}

/** A short line of what the API returned, from its JSON as it came. */
export function describeAnswer(answer: unknown): string {
  if (answer === undefined || answer === null) {
    return "";
  }
  const text = JSON.stringify(answer);
  return text.length > 160 ? `${text.slice(0, 157)}...` : text;
}

/** The receivers of a channel with basis points and percent, from its splits. */
export function parseSplits(splits: string): Array<{ address: string; bps: number; percent: number }> {
  return splits
    .split(",")
    .map((p) => p.trim().split(":"))
    .filter(([address, bps]) => !!address && /^\d+$/.test(bps ?? ""))
    .map(([address, bps]) => {
      const value = Number(bps);
      return { address, bps: value, percent: value / 100 };
    });
}

/** The receivers of a channel and each one's percent, from its splits. */
export function splitReceivers(splits: string): Array<{ address: string; percent: number }> {
  return parseSplits(splits).map(({ address, percent }) => ({ address, percent }));
}

/** Splits total across receivers in basis points, giving any remainder to the first. */
export function distributeAmount(total: bigint, bpsList: readonly number[]): bigint[] {
  if (bpsList.length === 0) {
    return [];
  }
  if (total <= 0n) {
    return bpsList.map(() => 0n);
  }
  const shares = bpsList.map((bps) => (total * BigInt(bps)) / 10_000n);
  const allocated = shares.reduce((acc, share) => acc + share, 0n);
  shares[0] += total - allocated;
  return shares;
}

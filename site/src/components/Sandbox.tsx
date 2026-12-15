import { useMemo, useState } from "react";
import { realmWebUrl, type AppConfig } from "../lib/config";
import { formatGnot } from "../lib/format";
import {
  closeSandbox,
  describeAnswer,
  distributeAmount,
  openSandbox,
  parseSplits,
  paySandbox,
  SandboxError,
  type SandboxAnswer,
  type SandboxApiResult,
} from "../lib/sandbox";

interface SandboxProps {
  config: AppConfig;
}

type SandboxApiId = "weather" | "doc";

interface ApiProfile {
  id: SandboxApiId;
  name: string;
  priceUgnot: bigint;
  capacityUgnot: bigint;
  splits: readonly { label: string; bps: number }[];
}

const API_ORDER: readonly SandboxApiId[] = ["weather", "doc"];

const API_PROFILES: Record<SandboxApiId, ApiProfile> = {
  weather: {
    id: "weather",
    name: "Weather API",
    priceUgnot: 1_000n,
    capacityUgnot: 200_000n,
    splits: [{ label: "Weather Operator", bps: 10_000 }],
  },
  doc: {
    id: "doc",
    name: "Document API",
    priceUgnot: 2_000n,
    capacityUgnot: 200_000n,
    splits: [
      { label: "API Operator", bps: 7_000 },
      { label: "Data Source", bps: 1_500 },
      { label: "Server", bps: 1_000 },
      { label: "Referrer", bps: 500 },
    ],
  },
};

interface ApiView {
  name: SandboxApiId;
  channelId?: number;
  deposit?: number;
  splits?: string;
  price?: number;
  total: number;
  previousTotal?: number;
  calls: number;
  signature?: string;
  answer?: unknown;
  openTx?: string;
  openTxUrl?: string;
  closeTx?: string;
  closeTxUrl?: string;
  channelUrl?: string;
  error?: string;
}

const EMPTY_VIEWS: Record<SandboxApiId, ApiView | null> = {
  weather: null,
  doc: null,
};

function shortHash(s: string): string {
  return s.length > 18 ? `${s.slice(0, 10)}...${s.slice(-6)}` : s;
}

function isSandboxApiId(name: string): name is SandboxApiId {
  return name === "weather" || name === "doc";
}

function mergeViews(
  prev: Record<SandboxApiId, ApiView | null>,
  apis: SandboxApiResult[],
  step: "open" | "pay" | "close",
): Record<SandboxApiId, ApiView | null> {
  const next: Record<SandboxApiId, ApiView | null> =
    step === "open" ? { weather: null, doc: null } : { ...prev };

  for (const a of apis) {
    if (!isSandboxApiId(a.name)) {
      continue;
    }
    const old = step === "open" ? null : prev[a.name];
    const prevTotal = old?.total ?? 0;
    const total = a.total ?? prevTotal;
    const paidThisStep = !a.error && a.total !== undefined && (step === "open" ? a.total > 0 : a.total > prevTotal);

    const view: ApiView = {
      name: a.name,
      channelId: a.channelId ?? old?.channelId,
      deposit: a.deposit ?? old?.deposit,
      splits: a.splits ?? old?.splits,
      price: a.price ?? old?.price,
      total,
      previousTotal:
        step === "pay" && paidThisStep && prevTotal > 0 ? prevTotal : old?.previousTotal,
      calls: step === "open" ? (paidThisStep ? 1 : 0) : (old?.calls ?? 0) + (paidThisStep ? 1 : 0),
      signature: a.signature ?? old?.signature,
      answer: a.answer ?? old?.answer,
      openTx: step === "open" ? a.tx : old?.openTx,
      openTxUrl: step === "open" ? a.txUrl : old?.openTxUrl,
      closeTx: step === "close" ? a.tx : old?.closeTx,
      closeTxUrl: step === "close" ? a.txUrl : old?.closeTxUrl,
      channelUrl: a.channelUrl ?? old?.channelUrl,
      error: a.error,
    };
    next[a.name] = view;
  }

  return next;
}

export function Sandbox({ config }: SandboxProps) {
  const [activeApi, setActiveApi] = useState<SandboxApiId>("weather");
  const [views, setViews] = useState<Record<SandboxApiId, ApiView | null>>(EMPTY_VIEWS);
  const [network, setNetwork] = useState("onyx-1");
  const [token, setToken] = useState("");
  const [paysLeft, setPaysLeft] = useState(0);
  const [closed, setClosed] = useState(false);
  const [busy, setBusy] = useState<"open" | "pay" | "close" | null>(null);
  const [errorMsg, setErrorMsg] = useState("");
  const [announce, setAnnounce] = useState("");

  const mainnetHref = config.isMainnetConfigured
    ? realmWebUrl("gnoland-1", config.mainnetRealmPath)
    : "";

  const profile = API_PROFILES[activeApi];
  const currentView = views[activeApi];

  const activeChannelCount = API_ORDER.filter((id) => {
    const v = views[id];
    return v !== null && v.channelId !== undefined && !v.closeTx;
  }).length;

  const closedChannelCount = API_ORDER.filter((id) => {
    const v = views[id];
    return v !== null && Boolean(v.closeTx);
  }).length;

  const txCount = API_ORDER.reduce((sum, id) => {
    const v = views[id];
    if (!v) {
      return sum;
    }
    return sum + (v.openTx ? 1 : 0) + (v.closeTx ? 1 : 0);
  }, 0);

  const capacityUgnot =
    currentView?.deposit !== undefined ? BigInt(currentView.deposit) : profile.capacityUgnot;
  const totalUgnot = currentView ? BigInt(currentView.total) : 0n;
  const capacityRatio =
    capacityUgnot > 0n ? Math.min(1, Number(totalUgnot) / Number(capacityUgnot)) : 0;

  const parsedReceivers = useMemo(
    () => (currentView?.splits ? parseSplits(currentView.splits) : []),
    [currentView?.splits],
  );

  const splitAmounts = useMemo(() => {
    const bpsList =
      parsedReceivers.length > 0
        ? parsedReceivers.map((r) => r.bps)
        : profile.splits.map((s) => s.bps);
    return distributeAmount(totalUgnot, bpsList);
  }, [parsedReceivers, profile.splits, totalUgnot]);

  const hasOpen = token !== "" && !closed;
  const canPay = hasOpen && busy === null && paysLeft > 0;
  const canClose = hasOpen && busy === null;
  const primaryStep = closed
    ? "reset"
    : !hasOpen
      ? "open"
      : canPay
        ? "pay"
        : "close";

  async function run(step: "open" | "pay" | "close", call: () => Promise<SandboxAnswer>) {
    setBusy(step);
    setErrorMsg("");
    try {
      const ans = await call();
      setViews((prev) => mergeViews(prev, ans.apis, step));
      if (ans.network) {
        setNetwork(ans.network);
      }
      if (step === "open" && ans.token) {
        setToken(ans.token);
        setClosed(false);
      }
      if (step !== "close") {
        setPaysLeft(ans.paysLeft);
      }
      if (step === "close") {
        setClosed(true);
      }
      const problem = ans.apis.find((a) => a.error)?.error;
      if (problem) {
        setErrorMsg(problem);
      }
      setAnnounce(
        step === "open"
          ? "Two channels opened on chain; each API served its first paid call."
          : step === "pay"
            ? "Both APIs paid off-chain with new receipts."
            : "Both channels closed on chain.",
      );
    } catch (err) {
      if (err instanceof SandboxError && err.answer) {
        setViews((prev) => mergeViews(prev, err.answer!.apis, step));
        if (err.answer.network) {
          setNetwork(err.answer.network);
        }
      }
      setErrorMsg(err instanceof Error ? err.message : "The sandbox could not finish. Try again.");
    } finally {
      setBusy(null);
    }
  }

  function handleReset() {
    setViews(EMPTY_VIEWS);
    setToken("");
    setPaysLeft(0);
    setClosed(false);
    setErrorMsg("");
    setAnnounce("Sandbox reset for a new round.");
  }

  return (
    <section id="sandbox" className="section-block" aria-labelledby="sandbox-heading">
      <div className="container">
        <h2 id="sandbox-heading" className="section-heading">
          Try a payment channel without a wallet
        </h2>
        <p className="section-lead">
          {config.isMainnetConfigured ? (
            <>
              This free sandbox runs real Chit channels on Onyx Testnet (onyx-1) against two live
              APIs using the Go agent and a capped site session. The same contract is live on{" "}
              <a href={mainnetHref} target="_blank" rel="noopener noreferrer">
                Gno.land Mainnet (gnoland-1)
              </a>
              .
            </>
          ) : (
            "This free sandbox runs real Chit channels on Onyx Testnet (onyx-1) against two live APIs using the Go agent and a capped site session, so you can inspect signed receipts and on-chain splits without spending GNOT. The same contract targets Gno.land Mainnet (gnoland-1)."
          )}
        </p>

        <div className="sandbox-grid">
          <div className="surface-panel">
            <div className="panel-header">
              <h3 className="panel-title">Channel controls</h3>
              <span className="status-badge status-badge-ok">Onyx Testnet live</span>
            </div>

            <div className="session-summary tabular">
              <span>Shared owner session</span>
              <strong>
                Active provider channels: {activeChannelCount} / {API_ORDER.length}
                {closedChannelCount > 0 ? ` (${closedChannelCount} closed)` : ""}
              </strong>
            </div>

            <div className="provider-switcher" role="group" aria-label="Paid API provider">
              {API_ORDER.map((id) => {
                const item = API_PROFILES[id];
                const slot = views[id];
                const pillSplits = slot?.splits ? parseSplits(slot.splits) : item.splits;
                const splitTag =
                  pillSplits.length > 1
                    ? ` · ${pillSplits.map((s) => `${Math.round(s.bps / 100)}`).join("/")} split`
                    : "";
                const price = slot?.price !== undefined ? BigInt(slot.price) : item.priceUgnot;
                const pillStatus =
                  slot === null
                    ? "Idle"
                    : slot.closeTx
                      ? "Closed"
                      : slot.channelId
                        ? `#${slot.channelId}`
                        : "Error";
                return (
                  <button
                    key={id}
                    type="button"
                    className="provider-pill"
                    aria-pressed={activeApi === id}
                    onClick={() => setActiveApi(id)}
                    disabled={busy !== null}
                  >
                    <span className="provider-pill-top">
                      <strong>{item.name}</strong>
                      <span className="status-badge">{pillStatus}</span>
                    </span>
                    <span className="provider-pill-meta tabular">
                      {formatGnot(price)} GNOT{splitTag}
                      {slot !== null ? ` · ${formatGnot(BigInt(slot.total))} GNOT` : ""}
                    </span>
                  </button>
                );
              })}
            </div>

            <div className="meter-block">
              <div className="meter-row tabular">
                <span>Channel capacity used</span>
                <strong>
                  {formatGnot(totalUgnot)} / {formatGnot(capacityUgnot)} GNOT
                </strong>
              </div>
              <div
                className="meter-track"
                role="progressbar"
                aria-label="Channel capacity used"
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={Math.round(capacityRatio * 100)}
              >
                <div
                  className="meter-fill"
                  style={{ transform: `scaleX(${capacityRatio})` }}
                />
              </div>
              <div className="meter-stats tabular">
                <span>
                  Calls served:{" "}
                  <strong className="meter-stat-value">{currentView ? currentView.calls : 0}</strong>
                </span>
                <span>
                  On-chain txs (both APIs):{" "}
                  <strong className="meter-stat-value">{txCount}</strong>
                </span>
              </div>
            </div>

            <div className="action-stack">
              <button
                type="button"
                className={`btn ${primaryStep === "open" ? "btn-primary" : "btn-secondary"}`}
                onClick={() => void run("open", openSandbox)}
                disabled={busy !== null || hasOpen || closed}
              >
                {busy === "open"
                  ? "Opening 2 channels on chain..."
                  : "1. Open both channels & pay call #1"}
              </button>

              <button
                type="button"
                className={`btn ${primaryStep === "pay" ? "btn-primary" : "btn-secondary"}`}
                onClick={() => void run("pay", () => paySandbox(token))}
                disabled={!canPay}
              >
                {busy === "pay"
                  ? "Signing off-chain receipts..."
                  : hasOpen
                    ? `2. Pay both APIs off-chain (${paysLeft} left)`
                    : "2. Pay both APIs off-chain"}
              </button>

              <button
                type="button"
                className={`btn ${primaryStep === "close" ? "btn-primary" : "btn-secondary"}`}
                onClick={() => void run("close", () => closeSandbox(token))}
                disabled={!canClose}
              >
                {busy === "close" ? "Closing on chain..." : "3. Close both channels & collect"}
              </button>

              {closed && (
                <button
                  type="button"
                  className="btn btn-primary"
                  onClick={handleReset}
                  disabled={busy !== null}
                >
                  Start new round
                </button>
              )}
            </div>

            {busy === "open" && (
              <p className="field-hint" style={{ marginBlockStart: "0.75rem" }}>
                Opening sends 2 transactions and waits for their blocks. It can take up to a minute.
              </p>
            )}

            {closed && (
              <p className="field-hint" style={{ marginBlockStart: "0.75rem" }}>
                Close paid each receiver what the APIs served, in one transaction per channel. The
                unspent deposit returns to the site account 24 hours later with Reclaim.
              </p>
            )}

            {errorMsg && (
              <p className="feedback-banner feedback-banner-error" role="alert">
                {errorMsg}
              </p>
            )}

            <div className="sr-only" role="status" aria-live="polite">
              {announce}
            </div>
          </div>

          <article className="chit-slip" aria-label="Latest signed Chit receipt">
            <div className="slip-header">
              <h3 className="slip-title">Latest Chit Receipt</h3>
              <span
                className={`status-badge ${
                  currentView?.closeTx
                    ? "status-badge-paper-ok"
                    : currentView?.signature
                      ? "status-badge-paper"
                      : ""
                }`}
              >
                {currentView === null
                  ? "No active channel"
                  : currentView.closeTx
                    ? "Closed"
                    : currentView.signature
                      ? "Signed off-chain"
                      : currentView.channelId
                        ? "Channel open"
                        : "Error"}
              </span>
            </div>

            <div className="slip-rows tabular">
              <div className="slip-row">
                <span className="slip-key">Provider</span>
                <span className="slip-val">{profile.name}</span>
              </div>
              <div className="slip-row">
                <span className="slip-key">Channel ID</span>
                <span className="slip-val">
                  {currentView?.channelId ? `#${currentView.channelId}` : "Pending open"}
                </span>
              </div>
              <div className="slip-row">
                <span className="slip-key">Network</span>
                <span className="slip-val">{network}</span>
              </div>
              <div className="slip-row">
                <span className="slip-key">Cumulative total</span>
                <span className="slip-val">
                  {currentView?.previousTotal !== undefined && (
                    <span className="slip-superseded">
                      {formatGnot(BigInt(currentView.previousTotal))} GNOT
                    </span>
                  )}
                  <span className="slip-amount-big">{formatGnot(totalUgnot)} GNOT</span>
                </span>
              </div>
              {currentView?.answer !== undefined && (
                <div className="slip-row">
                  <span className="slip-key">API response</span>
                  <span className="slip-val">{describeAnswer(currentView.answer)}</span>
                </div>
              )}
              {currentView?.error && (
                <div className="slip-row">
                  <span className="slip-key">Problem</span>
                  <span className="slip-val">{currentView.error}</span>
                </div>
              )}
            </div>

            <div className="slip-splits tabular">
              <span className="slip-splits-title">
                {currentView?.closeTx || closed
                  ? "Paid in 1 Close transaction"
                  : "Settlement split (1 tx on close)"}
              </span>
              {parsedReceivers.length > 0
                ? parsedReceivers.map((receiver, index) => (
                    <div key={receiver.address} className="slip-split-row">
                      <span className="slip-key mono-value">
                        {shortHash(receiver.address)} ({receiver.percent}%)
                      </span>
                      <span className="slip-val">
                        {formatGnot(splitAmounts[index] ?? 0n)} GNOT
                      </span>
                    </div>
                  ))
                : profile.splits.map((receiver, index) => (
                    <div key={receiver.label} className="slip-split-row">
                      <span className="slip-key">
                        {receiver.label} ({Math.round(receiver.bps / 100)}%)
                      </span>
                      <span className="slip-val">
                        {formatGnot(splitAmounts[index] ?? 0n)} GNOT
                      </span>
                    </div>
                  ))}
            </div>

            <div className="slip-code-block">
              <span className="slip-code-label">Ed25519 signature (64 bytes, base64)</span>
              <span>
                {currentView?.signature ||
                  "Open both channels to sign your first off-chain receipt."}
              </span>
            </div>

            <div className="slip-footer">
              <span className={currentView?.signature || currentView?.closeTx ? "slip-verify-ok" : ""}>
                {currentView === null
                  ? "Real Go agent & Ed25519 receipts on Onyx"
                  : currentView.closeTx
                    ? "Closed and settled on chain"
                    : currentView.signature
                      ? "Verified against CHIT_V1/receipt bytes"
                      : currentView.channelId
                        ? "Channel opened on onyx-1"
                        : "Request did not complete"}
              </span>

              {(currentView?.openTxUrl || currentView?.closeTxUrl || currentView?.channelUrl) && (
                <div className="slip-links">
                  {currentView.openTxUrl && (
                    <a
                      className="slip-link"
                      href={currentView.openTxUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                    >
                      Open tx
                    </a>
                  )}
                  {currentView.closeTxUrl && (
                    <a
                      className="slip-link"
                      href={currentView.closeTxUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                    >
                      Close tx
                    </a>
                  )}
                  {currentView.channelUrl && (
                    <a
                      className="slip-link"
                      href={currentView.channelUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                    >
                      Channel on gno.land
                    </a>
                  )}
                </div>
              )}
            </div>
          </article>
        </div>
      </div>
    </section>
  );
}

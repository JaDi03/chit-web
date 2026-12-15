import { useCallback, useEffect, useRef, useState } from "react";
import {
  connectAdena,
  fetchOwnerChannels,
  gnotInputToUgnot,
  isAdenaInstalled,
  isValidSessionPubKey,
  submitCloseOrReclaim,
  submitCreateSession,
  type AdenaAccountInfo,
  type ChannelSummary,
} from "../lib/adena";
import { NETWORKS, realmWebUrl, type AppConfig, type NetworkId } from "../lib/config";
import { formatGnot } from "../lib/format";
import { buildCreateSessionMessage, sessionKeyFromGpub } from "../lib/session";

interface OwnerConsoleProps {
  config: AppConfig;
}

export function OwnerConsole({ config }: OwnerConsoleProps) {
  const [account, setAccount] = useState<AdenaAccountInfo | null>(null);
  const [connecting, setConnecting] = useState(false);
  const [connectError, setConnectError] = useState("");

  const [pubKey, setPubKey] = useState<string>(() => {
    if (typeof window === "undefined") {
      return "";
    }
    return new URLSearchParams(window.location.search).get("pubkey") ?? "";
  });
  const [limitGnot, setLimitGnot] = useState("10");
  const [expiryDays, setExpiryDays] = useState("30");
  const [formError, setFormError] = useState("");
  const [pubKeyInvalid, setPubKeyInvalid] = useState(false);
  const [limitInvalid, setLimitInvalid] = useState(false);
  const [sessionCommand, setSessionCommand] = useState("");
  const [copiedCmd, setCopiedCmd] = useState(false);
  const [sessionStatus, setSessionStatus] = useState("");
  const [sessionSigning, setSessionSigning] = useState(false);

  const [channelsLoading, setChannelsLoading] = useState(false);
  const [channelsError, setChannelsError] = useState("");
  const [channels, setChannels] = useState<ChannelSummary[]>([]);
  const [txStatus, setTxStatus] = useState("");
  const [txError, setTxError] = useState("");
  const [pendingAction, setPendingAction] = useState<{
    action: "Close" | "Reclaim";
    channelId: bigint;
    settledUgnot: bigint;
  } | null>(null);

  const pubKeyRef = useRef<HTMLInputElement>(null);
  const limitRef = useRef<HTMLInputElement>(null);
  const dialogRef = useRef<HTMLDialogElement>(null);

  const detectedNetwork: NetworkId =
    account?.chainId === "gnoland-1" ? "gnoland-1" : config.defaultNetwork;
  const networkInfo = NETWORKS[detectedNetwork];
  const activeRealmPath =
    detectedNetwork === "gnoland-1" && config.isMainnetConfigured
      ? config.mainnetRealmPath
      : config.realmPath;
  const canQueryRealm =
    detectedNetwork === "gnoland-1" ? config.isMainnetConfigured : config.isRealmConfigured;
  const ownerPageUrl =
    account && canQueryRealm
      ? `${realmWebUrl(detectedNetwork, activeRealmPath)}:owner/${account.address}`
      : "";

  const loadChannels = useCallback(async () => {
    if (!account || !canQueryRealm) {
      setChannels([]);
      setChannelsError("");
      return;
    }
    setChannelsLoading(true);
    setChannelsError("");
    try {
      const list = await fetchOwnerChannels(
        networkInfo.rpcUrl,
        activeRealmPath,
        account.address,
      );
      setChannels(list);
    } catch (err) {
      setChannelsError(
        err instanceof Error ? err.message : "Unable to load channels from the chain.",
      );
    } finally {
      setChannelsLoading(false);
    }
  }, [account, activeRealmPath, canQueryRealm, networkInfo.rpcUrl]);

  useEffect(() => {
    void loadChannels();
  }, [loadChannels]);

  useEffect(() => {
    if (pendingAction && dialogRef.current && !dialogRef.current.open) {
      dialogRef.current.showModal();
    }
  }, [pendingAction]);

  async function handleConnect() {
    setConnecting(true);
    setConnectError("");
    try {
      const info = await connectAdena();
      setAccount(info);
    } catch (err) {
      setConnectError(err instanceof Error ? err.message : "Unable to connect Adena.");
    } finally {
      setConnecting(false);
    }
  }

  // checks the form; returns the spend limit and the days, or null after
  // showing what to fix
  function readSessionForm(): { ugnot: bigint; days: number } | null {
    setFormError("");
    setPubKeyInvalid(false);
    setLimitInvalid(false);

    let keyOk = isValidSessionPubKey(pubKey);
    if (keyOk) {
      try {
        sessionKeyFromGpub(pubKey);
      } catch {
        keyOk = false;
      }
    }
    if (!keyOk) {
      setPubKeyInvalid(true);
      setFormError("Enter the gpub1... public key that gnokey list shows for the session key.");
      pubKeyRef.current?.focus();
      return null;
    }

    const ugnot = gnotInputToUgnot(limitGnot);
    if (!ugnot) {
      setLimitInvalid(true);
      setFormError("Enter a positive spending limit in GNOT (up to 6 decimals).");
      limitRef.current?.focus();
      return null;
    }

    const parsed = Number.parseInt(expiryDays, 10);
    const days = Number.isFinite(parsed) && parsed >= 1 && parsed <= 1460 ? parsed : 30;
    return { ugnot, days };
  }

  async function handleSignSession() {
    const form = readSessionForm();
    if (!form || !account) {
      return;
    }
    setSessionSigning(true);
    setSessionStatus("Waiting for your signature in Adena...");
    try {
      const msg = buildCreateSessionMessage({
        creator: account.address,
        gpub: pubKey,
        expiresAt: Math.floor(Date.now() / 1000) + form.days * 86_400,
        realmPath: activeRealmPath,
        spendLimitUgnot: form.ugnot,
      });
      const res = await submitCreateSession(msg);
      setSessionStatus(
        res.hash
          ? `Session created (tx ${res.hash}). Your agent can open channels now.`
          : "Session created. Your agent can open channels now.",
      );
    } catch (err) {
      setSessionStatus("");
      setFormError(
        `${err instanceof Error ? err.message : "Adena did not create the session."} You can run the gnokey command below instead.`,
      );
      buildSessionCommand(form.ugnot, form.days);
    } finally {
      setSessionSigning(false);
    }
  }

  function handleBuildSessionCommand(e: React.FormEvent) {
    e.preventDefault();
    const form = readSessionForm();
    if (form) {
      buildSessionCommand(form.ugnot, form.days);
    }
  }

  function buildSessionCommand(ugnot: bigint, cleanDays: number) {
    const ownerLabel = account?.address || "<your-owner-key>";

    const cmd = [
      `gnokey maketx session create`,
      `  -pubkey ${pubKey.trim()}`,
      `  -expires-at ${cleanDays}d`,
      `  -allow-paths vm/exec:${activeRealmPath}`,
      `  -spend-limit ${ugnot.toString()}ugnot`,
      `  -gas-fee 1000000ugnot -gas-wanted 3000000`,
      `  -broadcast -chainid ${detectedNetwork}`,
      `  -remote ${networkInfo.rpcUrl}:443`,
      `  ${ownerLabel}`,
    ].join(" \\\n");

    setSessionCommand(cmd);
    setCopiedCmd(false);
  }

  async function handleCopyCommand() {
    if (!sessionCommand) {
      return;
    }
    try {
      await navigator.clipboard.writeText(sessionCommand);
      setCopiedCmd(true);
      window.setTimeout(() => setCopiedCmd(false), 2000);
    } catch {
      setCopiedCmd(false);
    }
  }

  async function handleConfirmChannelAction() {
    if (!pendingAction || !account) {
      return;
    }
    const target = pendingAction;
    dialogRef.current?.close();
    setPendingAction(null);
    setTxError("");
    setTxStatus(`Sending ${target.action} for channel #${target.channelId.toString()} to Adena...`);
    try {
      const res = await submitCloseOrReclaim(
        target.action,
        account.address,
        activeRealmPath,
        target.channelId,
        target.settledUgnot,
      );
      setTxStatus(
        res.hash
          ? `${target.action} submitted for channel #${target.channelId.toString()} (tx ${res.hash}).`
          : `${target.action} submitted for channel #${target.channelId.toString()}.`,
      );
      await loadChannels();
    } catch (err) {
      setTxStatus("");
      setTxError(err instanceof Error ? err.message : `${target.action} failed.`);
    }
  }

  return (
    <section id="console" className="section-block" aria-labelledby="console-heading">
      <div className="container">
        <h2 id="console-heading" className="section-heading">
          Owner console
        </h2>
        <p className="section-lead">
          Authorize a realm-scoped session key for your AI agent and manage open channels with Adena.
        </p>

        <div className="surface-panel" style={{ marginBlockEnd: "1.5rem" }}>
          <div className="panel-header">
            <h3 className="panel-title">Wallet connection</h3>
            <span className={`status-badge ${account ? "status-badge-ok" : ""}`}>
              {account ? `${networkInfo.label} (${account.chainId})` : "Disconnected"}
            </span>
          </div>

          {account ? (
            <div className="inline-actions" style={{ alignItems: "center" }}>
              <span className="mono-value">{account.address}</span>
              <span className="field-hint">
                Network read from Adena automatically.
              </span>
            </div>
          ) : (
            <div className="inline-actions" style={{ alignItems: "center" }}>
              <button
                type="button"
                className="btn btn-primary"
                onClick={handleConnect}
                disabled={connecting}
              >
                {connecting ? "Connecting Adena..." : "Connect Adena"}
              </button>
              {!isAdenaInstalled() && (
                <a
                  className="btn btn-secondary"
                  href="https://adena.app/"
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  Install Adena extension
                </a>
              )}
            </div>
          )}

          {connectError && (
            <p className="feedback-banner feedback-banner-error" role="alert">
              {connectError}
            </p>
          )}
        </div>

        <div className="console-grid">
          <div className="surface-panel">
            <div className="panel-header">
              <h3 className="panel-title">Create agent session</h3>
            </div>

            <p className="field-hint" style={{ marginBlockEnd: "0.75rem" }}>
              Generate the local session key once on the computer where your agent or{" "}
              <span className="mono-value">chit mcp</span> runs, then paste its{" "}
              <span className="mono-value">gpub1...</span> public key below:
            </p>
            <pre className="code-pre" style={{ marginBlockEnd: "1rem" }}>
              <code>{`gnokey add agent-session\ngnokey list   # copy the gpub1... public key`}</code>
            </pre>

            <form onSubmit={handleBuildSessionCommand} noValidate>
              <div className="field-group">
                <label className="field-label" htmlFor="session-pubkey">
                  Agent session public key
                </label>
                <input
                  ref={pubKeyRef}
                  id="session-pubkey"
                  name="pubkey"
                  type="text"
                  className="text-input mono-value"
                  placeholder="gpub1..."
                  value={pubKey}
                  onChange={(e) => setPubKey(e.target.value)}
                  aria-invalid={pubKeyInvalid || undefined}
                  aria-describedby={formError ? "session-form-error" : "session-pubkey-hint"}
                />
                <p id="session-pubkey-hint" className="field-hint">
                  Generated locally by gnokey on the machine running your agent.
                </p>
              </div>

              <div className="field-group">
                <label className="field-label" htmlFor="session-limit">
                  Spending limit (GNOT)
                </label>
                <input
                  ref={limitRef}
                  id="session-limit"
                  name="limit"
                  type="text"
                  inputMode="decimal"
                  className="text-input tabular"
                  placeholder="10"
                  value={limitGnot}
                  onChange={(e) => setLimitGnot(e.target.value)}
                  aria-invalid={limitInvalid || undefined}
                  aria-describedby={formError ? "session-form-error" : undefined}
                />
              </div>

              <div className="field-group">
                <label className="field-label" htmlFor="session-expiry">
                  Expiry (days)
                </label>
                <input
                  id="session-expiry"
                  name="expiryDays"
                  type="number"
                  min={1}
                  max={1460}
                  className="text-input tabular"
                  value={expiryDays}
                  onChange={(e) => setExpiryDays(e.target.value)}
                />
              </div>

              <p className="field-hint" style={{ marginBlockEnd: "1rem" }}>
                Fixed permission scope:{" "}
                <span className="mono-value">vm/exec:{activeRealmPath}</span>
              </p>

              {formError && (
                <p id="session-form-error" className="field-error" role="alert" style={{ marginBlockEnd: "1rem" }}>
                  {formError}
                </p>
              )}

              <div className="inline-actions">
                {account && (
                  <button
                    type="button"
                    className="btn btn-primary"
                    onClick={() => void handleSignSession()}
                    disabled={sessionSigning}
                  >
                    {sessionSigning ? "Signing in Adena..." : "Create session with Adena"}
                  </button>
                )}
                <button type="submit" className={`btn ${account ? "btn-secondary" : "btn-primary"}`}>
                  Show gnokey command
                </button>
              </div>
              {sessionStatus && (
                <p className="feedback-banner" role="status">
                  {sessionStatus}
                </p>
              )}
            </form>

            {sessionCommand && (
              <div style={{ marginBlockStart: "1.25rem" }}>
                <div className="code-panel-bar">
                  <span className="field-hint">Run with your owner key to authorize on chain</span>
                  <button
                    type="button"
                    className="btn btn-secondary btn-compact"
                    onClick={handleCopyCommand}
                  >
                    {copiedCmd ? "Copied" : "Copy command"}
                  </button>
                </div>
                <pre className="code-pre">
                  <code>{sessionCommand}</code>
                </pre>
              </div>
            )}
          </div>

          <div className="surface-panel">
            <div className="panel-header">
              <h3 className="panel-title">Your channels</h3>
              {account && canQueryRealm && (
                <button
                  type="button"
                  className="btn btn-secondary btn-compact"
                  onClick={() => void loadChannels()}
                  disabled={channelsLoading}
                >
                  {channelsLoading ? "Loading..." : "Refresh"}
                </button>
              )}
            </div>

            {!account ? (
              <p className="field-hint">
                Connect Adena above to load your channels from the realm automatically, or inspect
                them from your terminal with <span className="mono-value">chit channels</span>.
              </p>
            ) : !canQueryRealm ? (
              <p className="field-hint">
                Channels load automatically here once the realm is deployed and configured for{" "}
                <span className="mono-value">{detectedNetwork}</span>.
              </p>
            ) : channelsLoading ? (
              <div className="channel-list" aria-busy="true">
                <div className="skeleton-line" />
                <div className="skeleton-line" />
              </div>
            ) : channelsError ? (
              <p className="feedback-banner feedback-banner-error" role="alert">
                {channelsError}
              </p>
            ) : channels.length === 0 ? (
              <p className="field-hint">
                No open channels found for this wallet on {networkInfo.label}.
                {ownerPageUrl && (
                  <>
                    {" "}
                    <a href={ownerPageUrl} target="_blank" rel="noopener noreferrer">
                      View on gno.land
                    </a>
                    .
                  </>
                )}
              </p>
            ) : (
              <>
                <ul className="channel-list">
                  {channels.map((ch) => {
                    const ratio =
                      ch.depositUgnot > 0n
                        ? Math.min(1, Number(ch.settledUgnot) / Number(ch.depositUgnot))
                        : 0;
                    return (
                      <li key={ch.id.toString()} className="channel-card">
                        <div className="channel-top">
                          <strong className="tabular">Channel #{ch.id.toString()}</strong>
                          <span className="status-badge">{ch.status}</span>
                        </div>
                        <div className="meter-track" aria-hidden="true">
                          <div
                            className="meter-fill"
                            style={{ transform: `scaleX(${ratio})` }}
                          />
                        </div>
                        <div className="slip-row tabular" style={{ fontSize: "0.875rem" }}>
                          <span>Deposit: {formatGnot(ch.depositUgnot)} GNOT</span>
                          <span>Spent: {formatGnot(ch.settledUgnot)} GNOT</span>
                        </div>
                        {ch.endsLabel && (
                          <p className="field-hint">Expires: {ch.endsLabel}</p>
                        )}
                        <div className="inline-actions">
                          {ch.status === "open" && (
                            <button
                              type="button"
                              className="btn btn-secondary btn-compact"
                              onClick={() =>
                                setPendingAction({
                                  action: "Close",
                                  channelId: ch.id,
                                  settledUgnot: ch.settledUgnot,
                                })
                              }
                            >
                              Close channel
                            </button>
                          )}
                          {ch.status === "reclaimable" && (
                            <button
                              type="button"
                              className="btn btn-primary btn-compact"
                              onClick={() =>
                                setPendingAction({
                                  action: "Reclaim",
                                  channelId: ch.id,
                                  settledUgnot: ch.settledUgnot,
                                })
                              }
                            >
                              Reclaim funds
                            </button>
                          )}
                        </div>
                      </li>
                    );
                  })}
                </ul>
                {ownerPageUrl && (
                  <p className="field-hint" style={{ marginBlockStart: "1rem" }}>
                    <a href={ownerPageUrl} target="_blank" rel="noopener noreferrer">
                      Inspect full channel list on gno.land
                    </a>
                  </p>
                )}
              </>
            )}

            {txStatus && (
              <p className="feedback-banner" role="status">
                {txStatus}
              </p>
            )}
            {txError && (
              <p className="feedback-banner feedback-banner-error" role="alert">
                {txError}
              </p>
            )}
          </div>
        </div>

        <dialog
          ref={dialogRef}
          className="confirm-dialog"
          onCancel={() => setPendingAction(null)}
        >
          {pendingAction && (
            <>
              <h3 className="dialog-title">
                {pendingAction.action} channel #{pendingAction.channelId.toString()}?
              </h3>
              <p className="dialog-body">
                {pendingAction.action === "Close"
                  ? "Closing stops payments on this channel now. The API provider then has 24 hours to collect the calls it already served. After that, Reclaim returns the unspent GNOT to your wallet."
                  : "Reclaiming deletes the channel on chain and returns the unspent GNOT to your wallet."}
              </p>
              <div className="dialog-actions">
                <button
                  type="button"
                  className="btn btn-ghost"
                  onClick={() => {
                    dialogRef.current?.close();
                    setPendingAction(null);
                  }}
                >
                  Cancel
                </button>
                <button
                  type="button"
                  className="btn btn-primary"
                  onClick={handleConfirmChannelAction}
                >
                  {pendingAction.action} channel
                </button>
              </div>
            </>
          )}
        </dialog>
      </div>
    </section>
  );
}

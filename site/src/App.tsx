import { useState } from "react";
import { Header, type AppView } from "./components/Header";
import { IntegrationTabs } from "./components/IntegrationTabs";
import { OwnerConsole } from "./components/OwnerConsole";
import { Sandbox } from "./components/Sandbox";
import { getConfig, realmWebUrl } from "./lib/config";

export function App() {
  const config = getConfig();
  const [view, setView] = useState<AppView>("overview");
  const displayNetwork = config.isMainnetConfigured ? "gnoland-1" : config.defaultNetwork;
  const displayRealm = config.isMainnetConfigured ? config.mainnetRealmPath : config.realmPath;
  const realmHref =
    config.isMainnetConfigured || config.isRealmConfigured
      ? realmWebUrl(displayNetwork, displayRealm)
      : "";

  return (
    <>
      <Header activeView={view} onSelectView={setView} repoUrl={config.repoUrl} />

      <main id="main-content" className="page-main">
        {view === "console" ? (
          <OwnerConsole config={config} />
        ) : (
          <>
            <section id="overview" className="hero-section" aria-labelledby="hero-title">
              <div className="container">
                <h1 id="hero-title" className="hero-title">
                  Hundreds of payments off-chain, two transactions on chain
                </h1>
                <p className="hero-copy">
                  Chit lets an AI agent pay any x402 API on Gno.land call by call, without a
                  transaction per call. The owner gives the agent a session account with a spending
                  cap. The chain sees one transaction to open a channel and one to collect, and that
                  collect pays up to four receivers at once, or none of them. The agent pays from a
                  desktop chatbot (MCP), the terminal (chit pay) or Go code.
                </p>

                <div className="hero-actions">
                  <a className="btn btn-primary" href="#sandbox">
                    Try live without a wallet
                  </a>
                  <button
                    type="button"
                    className="btn btn-secondary"
                    onClick={() => setView("console")}
                  >
                    Open owner console
                  </button>
                </div>

                <ul className="ways-grid">
                  <li className="step-card">
                    <span className="step-num tabular">2 tx</span>
                    <h3 className="step-title">Open once, collect once</h3>
                    <p className="step-copy">
                      Every call in between is a signed receipt sent with the HTTP request. No
                      fee and no block to wait for.
                    </p>
                  </li>
                  <li className="step-card">
                    <span className="step-num tabular">4</span>
                    <h3 className="step-title">Receivers paid in one atomic transaction</h3>
                    <p className="step-copy">
                      An API operator, its data source, a server and a referrer each get their
                      share in the same settle, such as 70%, 15%, 10% and 5%.
                    </p>
                  </li>
                  <li className="step-card">
                    <span className="step-num tabular">0</span>
                    <h3 className="step-title">Fees taken by Chit</h3>
                    <p className="step-copy">
                      Coins stay in the owner's wallet until a channel opens, then only the realm
                      holds them. Providers deploy nothing and sign up nowhere.
                    </p>
                  </li>
                </ul>

                <div className="verify-strip">
                  {config.isMainnetConfigured ? (
                    <div className="verify-item">
                      <strong>Live on Gno.land mainnet</strong>
                      <span className="mono-value">({displayNetwork})</span>
                    </div>
                  ) : (
                    <div className="verify-item">
                      <span>Network:</span>
                      <strong className="mono-value">{displayNetwork}</strong>
                    </div>
                  )}
                  <div className="verify-item">
                    <span>Realm:</span>
                    {realmHref ? (
                      <a
                        className="mono-value"
                        href={realmHref}
                        target="_blank"
                        rel="noopener noreferrer"
                      >
                        {displayRealm}
                      </a>
                    ) : (
                      <span className="mono-value">{displayRealm} (pending deploy)</span>
                    )}
                  </div>
                </div>
              </div>
            </section>

            <Sandbox config={config} />

            <section id="demo-video" className="section-block" aria-labelledby="video-heading">
              <div className="container">
                <h2 id="video-heading" className="section-heading">
                  See how it works
                </h2>
                <p className="section-lead">
                  A short video: an agent opens a channel with each API, pays every call
                  off-chain, and one transaction pays all the receivers.
                </p>

                <div className="video-stage">
                  {config.demoVideoEmbedUrl ? (
                    <iframe
                      className="video-player"
                      src={config.demoVideoEmbedUrl}
                      title="Chit demo video"
                      loading="lazy"
                      referrerPolicy="strict-origin-when-cross-origin"
                      allow="encrypted-media; picture-in-picture; fullscreen"
                      allowFullScreen
                    />
                  ) : config.demoVideoUrl ? (
                    <video className="video-player" controls preload="metadata">
                      <source src={config.demoVideoUrl} />
                      Your browser does not support embedded video.
                    </video>
                  ) : (
                    <div className="video-empty">
                      <h3 className="video-empty-title">The recording is not up yet</h3>
                      <p className="video-empty-copy">
                        Meanwhile, the sandbox above runs the same flow on the test network.
                      </p>
                      <a
                        className="btn btn-secondary btn-compact"
                        href={config.repoUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                      >
                        Inspect repository on GitHub
                      </a>
                    </div>
                  )}
                </div>
              </div>
            </section>

            <section id="how-it-works" className="section-block" aria-labelledby="steps-heading">
              <div className="container">
                <h2 id="steps-heading" className="section-heading">
                  How a channel settles
                </h2>
                <p className="section-lead">
                  Four steps keep funds capped by the owner while letting APIs verify calls locally
                  without waiting for blocks.
                </p>

                <ol className="steps-grid">
                  <li className="step-card">
                    <span className="step-num tabular">01</span>
                    <h3 className="step-title">Owner authorizes one session</h3>
                    <p className="step-copy">
                      One session account with a spending cap, expiry, and realm lock covers every API
                      the agent needs. No per-provider accounts or API keys; coins stay in your
                      wallet until needed.
                    </p>
                  </li>
                  <li className="step-card">
                    <span className="step-num tabular">02</span>
                    <h3 className="step-title">Agent opens one channel per provider</h3>
                    <p className="step-copy">
                      On the first HTTP 402 from any API, the agent locks a bounded deposit into
                      r/chit/v1 for that provider with a fresh Ed25519 receipt key.
                    </p>
                  </li>
                  <li className="step-card">
                    <span className="step-num tabular">03</span>
                    <h3 className="step-title">Every call signs a cumulative chit</h3>
                    <p className="step-copy">
                      Each request adds the call price to the cumulative total and signs
                      CHIT_V1/receipt off-chain. Only responses below HTTP 400 count.
                    </p>
                  </li>
                  <li className="step-card">
                    <span className="step-num tabular">04</span>
                    <h3 className="step-title">One Settle splits payouts on chain</h3>
                    <p className="step-copy">
                      The provider submits the highest confirmed receipt to split payouts among up
                      to four receivers atomically, such as 70%, 15%, 10% and 5%. Unspent
                      funds return via Reclaim.
                    </p>
                  </li>
                </ol>
              </div>
            </section>

            <section id="connect" className="section-block" aria-labelledby="connect-heading">
              <div className="container">
                <h2 id="connect-heading" className="section-heading">
                  Connect from chat, terminal, or Go
                </h2>
                <p className="section-lead">
                  Use the same capped owner session across every tool without creating accounts or
                  API keys per provider.
                </p>

                <ul className="ways-grid">
                  <li className="step-card">
                    <span className="step-num tabular">MCP</span>
                    <h3 className="step-title">Desktop chatbots (chit mcp)</h3>
                    <p className="step-copy">
                      Add Chit once in your chatbot MCP config. The model checks prices with
                      chit_quote and pays GET APIs with chit_pay under your spending cap.
                    </p>
                  </li>
                  <li className="step-card">
                    <span className="step-num tabular">CLI</span>
                    <h3 className="step-title">Terminal and scripts (chit pay)</h3>
                    <p className="step-copy">
                      Pay GET or POST APIs in one command and pipe the response straight into shell
                      scripts, pipelines, or local automations.
                    </p>
                  </li>
                  <li className="step-card">
                    <span className="step-num tabular">SDK</span>
                    <h3 className="step-title">Go agents and APIs</h3>
                    <p className="step-copy">
                      Use agent.Pay in custom Go services, or wrap any Go HTTP handler with
                      provider.Protect and optional revenue splits up to four receivers.
                    </p>
                  </li>
                </ul>
              </div>
            </section>

            <IntegrationTabs config={config} />
          </>
        )}
      </main>

      <footer className="site-footer">
        <div className="container footer-inner">
          <span>Chit pay-per-call channels on Gno.land</span>
          <a href={config.repoUrl} target="_blank" rel="noopener noreferrer">
            Source code
          </a>
        </div>
      </footer>
    </>
  );
}

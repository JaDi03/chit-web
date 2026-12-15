import { useRef, useState } from "react";
import { NETWORKS, type AppConfig } from "../lib/config";

interface IntegrationTabsProps {
  config: AppConfig;
}

interface TabItem {
  id: "mcp" | "terminal" | "provider" | "cli";
  label: string;
  description: string;
  code: string;
}

export function IntegrationTabs({ config }: IntegrationTabsProps) {
  const [activeId, setActiveId] = useState<TabItem["id"]>("mcp");
  const [copiedId, setCopiedId] = useState<TabItem["id"] | null>(null);
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);

  const tabs: TabItem[] = [
    {
      id: "mcp",
      label: "Chatbot (MCP)",
      description:
        "Add Chit to any desktop MCP chatbot once. One capped session pays GET requests to any Chit-enabled API via chit_quote and chit_pay.",
      code: `{
  "mcpServers": {
    "chit": {
      "command": "chit",
      "args": [
        "-network", "${config.defaultNetwork}",
        "-key", "agent-session",
        "-owner", "g1...",
        "-max-price", "5000",
        "-deposit", "100000",
        "mcp"
      ],
      "env": {
        "CHIT_KEY_PASSWORD": "your-session-key-password"
      }
    }
  }
}`,
    },
    {
      id: "terminal",
      label: "Terminal (chit pay)",
      description:
        "Pay GET or POST APIs from the terminal and pipe stdout into scripts. Channel receipts persist in agent.db.",
      code: `go install github.com/JaDi03/chit/cmd/chit@latest
export CHIT_KEY_PASSWORD="your-session-key-password"

chit -network ${config.defaultNetwork} -key agent-session -owner g1... \\
  -max-price 5000 -deposit 100000 pay https://api.example.com/weather

chit -network ${config.defaultNetwork} -key agent-session -owner g1... \\
  -max-price 5000 -deposit 100000 pay -method POST -body '{"query":"gno"}' https://api.example.com/search`,
    },
    {
      id: "provider",
      label: "Provider (Go)",
      description:
        "Wrap any Go HTTP handler with a price in ugnot and optional multi-receiver revenue splits (up to 4). No contract deploy needed.",
      code: `net, _ := chain.LookupNetwork("${config.defaultNetwork}")
reader, _ := chain.Dial(net, nil, 10*time.Second)
store, _ := provider.OpenStore("chit.db")

p, _ := provider.New(provider.Config{
    Network: net,
    Splits:  "g1author...:8000,g1host...:2000", // 80% author, 20% API host
}, store, reader)

mux.Handle("/weather", p.Protect(1000, weatherHandler))`,
    },
    {
      id: "cli",
      label: "Owner CLI",
      description:
        "Create a realm-scoped session once, then inspect, close, or reclaim channels from your terminal.",
      code: `gnokey maketx session create -pubkey <gpub1...> -expires-at 30d \\
  -allow-paths vm/exec:${config.realmPath} \\
  -spend-limit 50000000ugnot -gas-fee 1000000ugnot -gas-wanted 3000000 \\
  -broadcast -chainid ${config.defaultNetwork} -remote ${NETWORKS[config.defaultNetwork].rpcUrl}:443 owner

chit -network ${config.defaultNetwork} -key agent-session -owner g1... channels
chit -network ${config.defaultNetwork} -key agent-session -owner g1... close 12
chit -network ${config.defaultNetwork} -key agent-session -owner g1... reclaim`,
    },
  ];

  const current = tabs.find((t) => t.id === activeId) ?? tabs[0];

  function handleKeyDown(e: React.KeyboardEvent, index: number) {
    let next = index;
    if (e.key === "ArrowRight") {
      next = (index + 1) % tabs.length;
    } else if (e.key === "ArrowLeft") {
      next = (index - 1 + tabs.length) % tabs.length;
    } else if (e.key === "Home") {
      next = 0;
    } else if (e.key === "End") {
      next = tabs.length - 1;
    } else {
      return;
    }
    e.preventDefault();
    setActiveId(tabs[next].id);
    tabRefs.current[next]?.focus();
  }

  async function handleCopy(item: TabItem) {
    try {
      await navigator.clipboard.writeText(item.code);
      setCopiedId(item.id);
      window.setTimeout(() => setCopiedId((prev) => (prev === item.id ? null : prev)), 2000);
    } catch {
      setCopiedId(null);
    }
  }

  return (
    <section id="integrate" className="section-block" aria-labelledby="integrate-heading">
      <div className="container">
        <h2 id="integrate-heading" className="section-heading">
          Integrate in minutes
        </h2>
        <p className="section-lead">
          One Go module for API providers and agent tooling. Choose a role to copy the setup.
        </p>

        <div className="tablist" role="tablist" aria-label="Integration options">
          {tabs.map((tab, index) => (
            <button
              key={tab.id}
              ref={(el) => {
                tabRefs.current[index] = el;
              }}
              type="button"
              role="tab"
              id={`tab-${tab.id}`}
              aria-selected={activeId === tab.id}
              aria-controls={`panel-${tab.id}`}
              tabIndex={activeId === tab.id ? 0 : -1}
              className="tab-btn"
              onClick={() => setActiveId(tab.id)}
              onKeyDown={(e) => handleKeyDown(e, index)}
            >
              {tab.label}
            </button>
          ))}
        </div>

        <div
          role="tabpanel"
          id={`panel-${current.id}`}
          aria-labelledby={`tab-${current.id}`}
          className="code-panel"
        >
          <div className="code-panel-bar">
            <p className="field-hint">{current.description}</p>
            <button
              type="button"
              className="btn btn-secondary btn-compact"
              onClick={() => handleCopy(current)}
            >
              {copiedId === current.id ? "Copied" : "Copy snippet"}
            </button>
          </div>
          <pre className="code-pre">
            <code>{current.code}</code>
          </pre>
        </div>
      </div>
    </section>
  );
}

export type NetworkId = "onyx-1" | "gnoland-1";

export interface NetworkPreset {
  chainId: NetworkId;
  label: string;
  rpcUrl: string;
  gnowebUrl: string;
  explorerUrl: string;
}

export const NETWORKS: Record<NetworkId, NetworkPreset> = {
  "onyx-1": {
    chainId: "onyx-1",
    label: "Onyx Testnet",
    rpcUrl: "https://rpc.onyx.testnets.gno.land",
    gnowebUrl: "https://onyx.testnets.gno.land",
    explorerUrl: "https://gnoscan.io",
  },
  "gnoland-1": {
    chainId: "gnoland-1",
    label: "Gno.land Mainnet",
    rpcUrl: "https://rpc.gno.land",
    gnowebUrl: "https://gno.land",
    explorerUrl: "https://gnoscan.io",
  },
};

export const PLACEHOLDER_REALM = "gno.land/r/<deployer>/chit/v1";

export interface AppConfig {
  defaultNetwork: NetworkId;
  demoVideoUrl: string;
  demoVideoEmbedUrl: string;
  realmPath: string;
  isRealmConfigured: boolean;
  mainnetRealmPath: string;
  isMainnetConfigured: boolean;
  repoUrl: string;
}

export function sanitizeExternalUrl(raw: string | undefined): string {
  const value = (raw ?? "").trim();
  if (!value) {
    return "";
  }
  try {
    const parsed = new URL(value);
    if (parsed.protocol === "https:") {
      return parsed.toString().replace(/\/$/, "");
    }
    if (
      parsed.protocol === "http:" &&
      (parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1")
    ) {
      return parsed.toString().replace(/\/$/, "");
    }
    return "";
  } catch {
    return "";
  }
}

// A YouTube link plays through the privacy-enhanced embed host, the only frame
// source the page's CSP allows; any other value is not embedded.
export function youtubeEmbedUrl(url: string): string {
  try {
    const parsed = new URL(url);
    const host = parsed.hostname.replace(/^(www|m)\./, "");
    let id = "";
    if (host === "youtube.com" && parsed.pathname === "/watch") {
      id = parsed.searchParams.get("v") ?? "";
    } else if (host === "youtu.be") {
      id = parsed.pathname.slice(1);
    }
    return /^[A-Za-z0-9_-]{11}$/.test(id) ? `https://www.youtube-nocookie.com/embed/${id}` : "";
  } catch {
    return "";
  }
}

export function getConfig(): AppConfig {
  const envNet = import.meta.env.VITE_DEFAULT_NETWORK;
  const defaultNetwork: NetworkId = envNet === "gnoland-1" ? "gnoland-1" : "onyx-1";
  const rawRealm = (import.meta.env.VITE_REALM_PATH ?? "").trim();
  const isRealmConfigured = rawRealm.startsWith("gno.land/r/") && !rawRealm.includes("<");
  const rawMainnet = (import.meta.env.VITE_MAINNET_REALM_PATH ?? "").trim();
  const isMainnetConfigured = rawMainnet.startsWith("gno.land/r/") && !rawMainnet.includes("<");

  const demoVideoUrl = sanitizeExternalUrl(import.meta.env.VITE_DEMO_VIDEO_URL);

  return {
    defaultNetwork,
    demoVideoUrl,
    demoVideoEmbedUrl: demoVideoUrl ? youtubeEmbedUrl(demoVideoUrl) : "",
    realmPath: isRealmConfigured ? rawRealm : PLACEHOLDER_REALM,
    isRealmConfigured,
    mainnetRealmPath: isMainnetConfigured ? rawMainnet : PLACEHOLDER_REALM,
    isMainnetConfigured,
    repoUrl: sanitizeExternalUrl(import.meta.env.VITE_REPO_URL) || "https://github.com/JaDi03/chit",
  };
}

export function realmWebUrl(network: NetworkId, realmPath: string): string {
  const preset = NETWORKS[network];
  const suffix = realmPath.replace(/^gno\.land/, "");
  return `${preset.gnowebUrl}${suffix}`;
}

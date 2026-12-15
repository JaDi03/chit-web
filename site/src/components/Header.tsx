import { ChitLogo } from "./ChitLogo";

export type AppView = "overview" | "console";

interface HeaderProps {
  activeView: AppView;
  onSelectView: (view: AppView) => void;
  repoUrl: string;
}

export function Header({ activeView, onSelectView, repoUrl }: HeaderProps) {
  return (
    <>
      <a className="skip-link" href="#main-content">
        Skip to content
      </a>
      <header className="site-header">
        <div className="container header-inner">
          <a
            href="#overview"
            className="brand-link"
            aria-label="Chit home"
            onClick={(e) => {
              e.preventDefault();
              onSelectView("overview");
              window.scrollTo({ top: 0, behavior: "auto" });
            }}
          >
            <ChitLogo height={34} className="brand-logo" />
          </a>

          <nav className="header-nav" aria-label="Primary">
            <button
              type="button"
              className="nav-pill"
              aria-current={activeView === "overview" ? "page" : undefined}
              onClick={() => onSelectView("overview")}
            >
              Overview
            </button>
            <button
              type="button"
              className="nav-pill"
              aria-current={activeView === "console" ? "page" : undefined}
              onClick={() => onSelectView("console")}
            >
              Owner console
            </button>
            <a
              className="nav-pill"
              href={repoUrl}
              target="_blank"
              rel="noopener noreferrer"
            >
              GitHub
            </a>
          </nav>
        </div>
      </header>
    </>
  );
}

// Command chit-web serves the Chit website and its sandbox: a visitor without
// a wallet opens, pays and closes real channels on a test network, paid by the
// site's own session account.
package main

import (
	"bytes"
	"context"
	"embed"
	"errors"
	"fmt"
	"io/fs"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/JaDi03/chit/agent"
	"github.com/JaDi03/chit/chain"
)

//go:embed all:site/dist
var siteFiles embed.FS

func bytesReader(b []byte) *bytes.Reader { return bytes.NewReader(b) }

func main() {
	logger := slog.New(slog.NewTextHandler(os.Stderr, nil))
	if err := run(logger); err != nil {
		logger.Error("chit-web", "err", err)
		os.Exit(1)
	}
}

func env(name, def string) string {
	if v := strings.TrimSpace(os.Getenv(name)); v != "" {
		return v
	}
	return def
}

func envInt(name string, def int64) (int64, error) {
	v := env(name, "")
	if v == "" {
		return def, nil
	}
	n, err := strconv.ParseInt(v, 10, 64)
	if err != nil || n <= 0 {
		return 0, fmt.Errorf("%s must be a positive whole number", name)
	}
	return n, nil
}

func run(logger *slog.Logger) error {
	dist, err := fs.Sub(siteFiles, "site/dist")
	if err != nil {
		return err
	}
	mux := http.NewServeMux()
	mux.Handle("/", staticHandler(dist))

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	sb, err := sandboxFromEnv(logger)
	if err != nil {
		return err
	}
	if sb != nil {
		sb.register(mux)
		go sb.runTidy(ctx)
	} else {
		logger.Info("chit-web: sandbox off (SANDBOX_KEY_NAME is empty)")
		mux.HandleFunc("/api/sandbox/", func(w http.ResponseWriter, _ *http.Request) {
			sandboxError(w, http.StatusServiceUnavailable, "the sandbox is not running on this site")
		})
	}

	srv := &http.Server{
		Addr:              env("LISTEN_ADDR", "127.0.0.1:8183"),
		Handler:           securityHeaders(mux),
		ReadHeaderTimeout: 10 * time.Second,
		ReadTimeout:       15 * time.Second,
		// an opening waits for other visits' transactions and its own blocks
		WriteTimeout:   3 * time.Minute,
		IdleTimeout:    60 * time.Second,
		MaxHeaderBytes: 16 << 10,
	}
	errc := make(chan error, 1)
	go func() { errc <- srv.ListenAndServe() }()
	logger.Info("chit-web: listening", "addr", srv.Addr)
	select {
	case err := <-errc:
		return err
	case <-ctx.Done():
	}
	shut, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	return srv.Shutdown(shut)
}

// sandboxFromEnv builds the sandbox, or returns nil when no session key is set.
func sandboxFromEnv(logger *slog.Logger) (*sandbox, error) {
	keyName := env("SANDBOX_KEY_NAME", "")
	if keyName == "" {
		return nil, nil
	}
	net, err := chain.LookupNetwork(env("SANDBOX_NETWORK", "onyx-1"))
	if err != nil {
		return nil, err
	}
	if v := env("SANDBOX_REALM", ""); v != "" {
		net.Realm = v
	}
	if v := env("SANDBOX_RPC_URL", ""); v != "" {
		net.RPCURL = v
	}
	if net.ChainID == "gnoland-1" {
		// the sandbox gives away calls: it never spends real GNOT
		return nil, errors.New("SANDBOX_NETWORK must be a test network")
	}
	owner := env("SANDBOX_OWNER", "")
	weather, doc := env("SANDBOX_WEATHER_URL", ""), env("SANDBOX_DOC_URL", "")
	if owner == "" || weather == "" || doc == "" {
		return nil, errors.New("SANDBOX_OWNER, SANDBOX_WEATHER_URL and SANDBOX_DOC_URL are required with SANDBOX_KEY_NAME")
	}
	signer, err := agent.SessionSigner(env("SANDBOX_KEY_HOME", ""), keyName, os.Getenv("CHIT_KEY_PASSWORD"), owner, net.ChainID)
	if err != nil {
		return nil, err
	}
	if err := signer.Validate(); err != nil {
		return nil, fmt.Errorf("session key %q: %w", keyName, err)
	}
	client, err := chain.Dial(net, signer, 60*time.Second)
	if err != nil {
		return nil, err
	}
	trusted, err := parseTrusted(env("TRUSTED_PROXIES", ""))
	if err != nil {
		return nil, err
	}
	dataDir := env("DATA_DIR", "data")
	if err := os.MkdirAll(dataDir, 0o700); err != nil {
		return nil, err
	}
	db, err := openSandboxDB(filepath.Join(dataDir, "sandbox.db"))
	if err != nil {
		return nil, err
	}
	deposit, err := envInt("SANDBOX_DEPOSIT", 200000)
	if err != nil {
		return nil, err
	}
	maxPrice, err := envInt("SANDBOX_MAX_PRICE", 2000)
	if err != nil {
		return nil, err
	}
	perDay, err := envInt("SANDBOX_VISITS_PER_DAY", 12)
	if err != nil {
		return nil, err
	}
	return newSandbox(sandboxConfig{
		Network: net,
		Chain:   newSerialChain(client, txWait),
		APIs:    []sandboxAPI{{Name: "weather", URL: weather}, {Name: "doc", URL: doc}},
		Dir:     filepath.Join(dataDir, "visits"),
		DB:      db,
		Deposit: deposit, MaxPrice: maxPrice,
		Life:  3 * time.Hour,
		PerIP: 3, PerDay: int(perDay),
		MaxPays: 99, PayGap: 500 * time.Millisecond,
		ClientIP: clientIPFrom(trusted),
		Logger:   logger,
	})
}

// staticHandler serves the built site; unknown paths get the page itself.
func staticHandler(dist fs.FS) http.Handler {
	files := http.FileServerFS(dist)
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet && r.Method != http.MethodHead {
			w.Header().Set("Allow", "GET, HEAD")
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		name := strings.TrimPrefix(r.URL.Path, "/")
		if name != "" {
			if _, err := fs.Stat(dist, name); err != nil {
				r = r.Clone(r.Context())
				r.URL.Path = "/"
			}
		}
		if strings.HasPrefix(r.URL.Path, "/assets/") {
			w.Header().Set("Cache-Control", "public, max-age=31536000, immutable")
		} else {
			w.Header().Set("Cache-Control", "no-cache")
		}
		files.ServeHTTP(w, r)
	})
}

// contentSecurityPolicy allows only this site's own scripts and styles; the
// owner console reads the chain from the two public RPC endpoints. The Adena
// wallet runs WebAssembly in the page, which 'wasm-unsafe-eval' allows without
// allowing eval. The demo video plays only from YouTube's privacy-enhanced host.
const contentSecurityPolicy = "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self'; " +
	"img-src 'self' data:; font-src 'self'; " +
	"connect-src 'self' https://rpc.onyx.testnets.gno.land https://rpc.gno.land; " +
	"media-src 'self' https:; frame-src https://www.youtube-nocookie.com; " +
	"object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"

func securityHeaders(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		h := w.Header()
		h.Set("Content-Security-Policy", contentSecurityPolicy)
		h.Set("X-Content-Type-Options", "nosniff")
		h.Set("Referrer-Policy", "strict-origin-when-cross-origin")
		h.Set("X-Frame-Options", "DENY")
		h.Set("Cross-Origin-Opener-Policy", "same-origin")
		next.ServeHTTP(w, r)
	})
}

package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"testing/fstest"
	"time"

	"github.com/gnolang/gno/gnovm/pkg/gnolang"

	"github.com/JaDi03/chit/chain"
	"github.com/JaDi03/chit/provider"
	"github.com/JaDi03/chit/receipt"
)

const (
	testChain = "dev"
	testRealm = "gno.land/r/test/chit/v1"
	testOwner = "g1jg8mtutu9khhfwc4nxmuhcpftf0pajdhfvsqf5"
)

var testNet = chain.Network{ChainID: testChain, Realm: testRealm, CloseGasWanted: 1, CloseGasFee: "1ugnot", OpenGasWanted: 1, OpenGasFee: "1ugnot"}

func quiet() *slog.Logger { return slog.New(slog.NewTextHandler(io.Discard, nil)) }

func receiver(name string) string {
	return gnolang.DerivePkgBech32Addr("gno.land/r/test/" + name).String()
}

// fakeChain is the realm as the sandbox's agents and the APIs see it.
type fakeChain struct {
	mu       sync.Mutex
	channels map[uint64]chain.Channel
	byTx     map[string]uint64
	next     uint64
	opens    atomic.Int32
	closes   atomic.Int32
	reclaims atomic.Int32
	// openErr, when set, is what OpenChannel answers before anything is sent
	openErr error
	// gate, when set, holds OpenChannel until it is closed
	gate    chan struct{}
	entered chan struct{}
}

func newFakeChain() *fakeChain {
	return &fakeChain{channels: map[uint64]chain.Channel{}, byTx: map[string]uint64{}}
}

func (f *fakeChain) GetChannel(id uint64) (chain.Channel, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	ch, ok := f.channels[id]
	if !ok {
		return chain.Channel{}, chain.ErrNotFound
	}
	return ch, nil
}

func (f *fakeChain) OpenChannel(pub []byte, splits string, expiresAt, deposit int64, onSigned func(string) error) (uint64, error) {
	if f.gate != nil {
		f.entered <- struct{}{}
		<-f.gate
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.openErr != nil {
		return 0, f.openErr
	}
	f.opens.Add(1)
	f.next++
	tx := "tx" + strconv.FormatUint(f.next, 10)
	if err := onSigned(tx); err != nil {
		return 0, err
	}
	id := f.next
	f.channels[id] = chain.Channel{ID: id, Owner: testOwner, PubKey: pub, Splits: splits, Capacity: deposit,
		ExpiresAt: expiresAt, Deadline: receipt.Deadline(expiresAt, 0)}
	f.byTx[tx] = id
	return id, nil
}

func (f *fakeChain) OpenedChannel(tx string) (uint64, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	id, ok := f.byTx[tx]
	if !ok {
		return 0, chain.ErrTxNotFound
	}
	return id, nil
}

func (f *fakeChain) pay(id uint64, total int64, sig []byte) error {
	ch := f.channels[id]
	if total > ch.Settled {
		if err := receipt.Verify(ch.PubKey, testChain, testRealm, id, total, sig); err != nil {
			return err
		}
		ch.Settled = total
	}
	f.channels[id] = ch
	return nil
}

func (f *fakeChain) Close(id uint64, total int64, sig []byte) (string, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if err := f.pay(id, total, sig); err != nil {
		return "", err
	}
	ch := f.channels[id]
	ch.ClosedAt = time.Now().Unix()
	ch.Deadline = receipt.Deadline(ch.ExpiresAt, ch.ClosedAt)
	f.channels[id] = ch
	f.closes.Add(1)
	return "close" + strconv.FormatUint(id, 10), nil
}

func (f *fakeChain) Reclaim(id uint64, total int64, sig []byte) (string, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if err := f.pay(id, total, sig); err != nil {
		return "", err
	}
	delete(f.channels, id)
	f.reclaims.Add(1)
	return "reclaim" + strconv.FormatUint(id, 10), nil
}

func (f *fakeChain) settled(id uint64) int64 {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.channels[id].Settled
}

// testAPI runs a real Chit provider that charges price.
func testAPI(t *testing.T, fc *fakeChain, splits string, price int64, body string) string {
	t.Helper()
	st, err := provider.OpenStore(filepath.Join(t.TempDir(), "chit.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = st.Close() })
	p, err := provider.New(provider.Config{Network: testNet, Splits: splits, Logger: quiet()}, st, fc)
	if err != nil {
		t.Fatal(err)
	}
	srv := httptest.NewServer(p.Protect(price, http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, body)
	})))
	t.Cleanup(srv.Close)
	return srv.URL
}

type testEnv struct {
	t     *testing.T
	chain *fakeChain
	sb    *sandbox
	mux   *http.ServeMux
	now   atomic.Int64
}

func newTestEnv(t *testing.T, edit func(*sandboxConfig)) *testEnv {
	t.Helper()
	e := &testEnv{t: t, chain: newFakeChain()}
	e.now.Store(time.Now().Unix())
	weather := testAPI(t, e.chain, receiver("weather")+":10000", 100, `{"city":"Lima","tempC":19}`)
	doc := testAPI(t, e.chain, receiver("author")+":8000,"+receiver("host")+":2000", 200, `{"title":"Gno"}`)
	dir := t.TempDir()
	db, err := openSandboxDB(filepath.Join(dir, "sandbox.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = db.Close() })
	cfg := sandboxConfig{
		Network: testNet, Chain: e.chain,
		APIs: []sandboxAPI{{Name: "weather", URL: weather}, {Name: "doc", URL: doc}},
		Dir:  filepath.Join(dir, "visits"), DB: db,
		Deposit: 1000, MaxPrice: 200, Life: 3 * time.Hour,
		PerIP: 3, PerDay: 12, MaxPays: 4,
		ClientIP: func(r *http.Request) string { return r.Header.Get("Test-IP") },
		Logger:   quiet(),
		Now:      func() time.Time { return time.Unix(e.now.Load(), 0) },
	}
	if edit != nil {
		edit(&cfg)
	}
	e.sb, err = newSandbox(cfg)
	if err != nil {
		t.Fatal(err)
	}
	e.mux = http.NewServeMux()
	e.sb.register(e.mux)
	return e
}

func (e *testEnv) post(path, ip, body string) (int, visitAnswer, string) {
	e.t.Helper()
	req := httptest.NewRequest(http.MethodPost, path, strings.NewReader(body))
	req.Header.Set("Test-IP", ip)
	rec := httptest.NewRecorder()
	e.mux.ServeHTTP(rec, req)
	var ans visitAnswer
	_ = json.Unmarshal(rec.Body.Bytes(), &ans)
	return rec.Code, ans, rec.Body.String()
}

func (e *testEnv) open(ip string) visitAnswer {
	e.t.Helper()
	code, ans, raw := e.post("/api/sandbox/open", ip, "")
	if code != http.StatusOK {
		e.t.Fatalf("open: %d %s", code, raw)
	}
	return ans
}

func tokenBody(token string) string { return `{"token":"` + token + `"}` }

func TestOpenPayClose(t *testing.T) {
	e := newTestEnv(t, nil)
	ans := e.open("192.0.2.1")
	if ans.Token == "" || len(ans.APIs) != 2 || ans.PaysLeft != 4 {
		t.Fatalf("open answer: %+v", ans)
	}
	for _, a := range ans.APIs {
		if a.ChannelID == 0 || a.Tx == "" || !strings.HasPrefix(a.TxURL, "https://gnoscan.io/transactions/details?txhash=") ||
			a.Deposit != 1000 || a.Total != a.Price || a.Signature == "" || len(a.Answer) == 0 || a.Error != "" {
			t.Fatalf("api after open: %+v", a)
		}
	}
	code, pay, raw := e.post("/api/sandbox/pay", "192.0.2.1", tokenBody(ans.Token))
	if code != http.StatusOK || pay.Pays != 1 || pay.APIs[0].Total != 200 || pay.APIs[1].Total != 400 {
		t.Fatalf("pay: %d %s", code, raw)
	}
	if n := e.chain.opens.Load(); n != 2 {
		t.Fatalf("paying opened channels: %d opens", n)
	}
	code, cl, raw := e.post("/api/sandbox/close", "192.0.2.1", tokenBody(ans.Token))
	if code != http.StatusOK || !cl.Closed || len(cl.APIs) != 2 {
		t.Fatalf("close: %d %s", code, raw)
	}
	for _, a := range cl.APIs {
		if a.Tx == "" || a.Name == "" || a.Deposit != 1000 || e.chain.settled(a.ChannelID) != a.Total {
			t.Fatalf("close did not pay what was served: %+v settled %d", a, e.chain.settled(a.ChannelID))
		}
	}
	// a second press shows the same close and sends nothing
	code, again, _ := e.post("/api/sandbox/close", "192.0.2.1", tokenBody(ans.Token))
	if code != http.StatusOK || e.chain.closes.Load() != 2 || again.APIs[0].Tx != cl.APIs[0].Tx {
		t.Fatalf("second close: %d, %d closes", code, e.chain.closes.Load())
	}
	if code, _, _ := e.post("/api/sandbox/pay", "192.0.2.1", tokenBody(ans.Token)); code != http.StatusConflict {
		t.Fatalf("pay after close: %d", code)
	}
}

func TestPayCap(t *testing.T) {
	e := newTestEnv(t, func(c *sandboxConfig) { c.MaxPays = 2 })
	tok := e.open("192.0.2.1").Token
	for i := range 2 {
		if code, _, raw := e.post("/api/sandbox/pay", "192.0.2.1", tokenBody(tok)); code != http.StatusOK {
			t.Fatalf("pay %d: %d %s", i, code, raw)
		}
	}
	if code, _, _ := e.post("/api/sandbox/pay", "192.0.2.1", tokenBody(tok)); code != http.StatusConflict {
		t.Fatalf("pay over the cap: %d", code)
	}
}

func TestPayGap(t *testing.T) {
	e := newTestEnv(t, func(c *sandboxConfig) { c.PayGap = time.Hour })
	tok := e.open("192.0.2.1").Token
	if code, _, _ := e.post("/api/sandbox/pay", "192.0.2.1", tokenBody(tok)); code != http.StatusOK {
		t.Fatalf("first pay: %d", code)
	}
	if code, _, _ := e.post("/api/sandbox/pay", "192.0.2.1", tokenBody(tok)); code != http.StatusTooManyRequests {
		t.Fatalf("pay inside the gap: %d", code)
	}
}

// A full channel never makes the agent open another one.
func TestFullChannelOpensNothing(t *testing.T) {
	e := newTestEnv(t, func(c *sandboxConfig) { c.Deposit = 400; c.MaxPays = 10 })
	tok := e.open("192.0.2.1").Token
	var last visitAnswer
	for range 5 {
		_, last, _ = e.post("/api/sandbox/pay", "192.0.2.1", tokenBody(tok))
	}
	if n := e.chain.opens.Load(); n != 2 {
		t.Fatalf("a full channel opened another: %d opens", n)
	}
	for _, a := range last.APIs {
		if !strings.Contains(a.Error, "deposit is used up") {
			t.Fatalf("full channel answer: %+v", a)
		}
	}
}

func TestCallerCaps(t *testing.T) {
	e := newTestEnv(t, nil)
	for range 3 {
		e.open("192.0.2.1")
	}
	if code, _, _ := e.post("/api/sandbox/open", "192.0.2.1", ""); code != http.StatusTooManyRequests {
		t.Fatalf("4th open of one address: %d", code)
	}
	// the same /64 counts as one client
	e.open("2001:db8::1")
	e.open("2001:db8::2")
	e.open("2001:db8::3")
	if code, _, _ := e.post("/api/sandbox/open", "2001:db8::ffff", ""); code != http.StatusTooManyRequests {
		t.Fatalf("4th open of one /64: %d", code)
	}
	e.open("198.51.100.7")
	// an hour later the address may open again
	e.now.Add(3601)
	e.open("192.0.2.1")
}

func TestDailyCap(t *testing.T) {
	e := newTestEnv(t, func(c *sandboxConfig) { c.PerDay = 2 })
	e.open("192.0.2.1")
	e.open("192.0.2.2")
	if code, _, _ := e.post("/api/sandbox/open", "192.0.2.3", ""); code != http.StatusTooManyRequests {
		t.Fatalf("open over the daily cap: %d", code)
	}
	e.now.Add(24*3600 + 1)
	e.open("192.0.2.3")
}

// An opening the chain refused costs nothing and takes no place.
func TestRefusedOpenTakesNoPlace(t *testing.T) {
	e := newTestEnv(t, func(c *sandboxConfig) { c.PerDay = 1 })
	e.chain.openErr = errors.Join(chain.ErrTxFailed, chain.ErrTxRejected)
	code, ans, raw := e.post("/api/sandbox/open", "192.0.2.1", "")
	if code != http.StatusServiceUnavailable || ans.Token != "" || !strings.Contains(ans.APIs[0].Error, "budget") {
		t.Fatalf("refused open: %d %s", code, raw)
	}
	entries, _ := os.ReadDir(e.sb.cfg.Dir)
	if len(entries) != 0 {
		t.Fatalf("a refused visit left %d files", len(entries))
	}
	e.chain.openErr = nil
	e.open("192.0.2.1")
}

func TestOneOpeningPerClient(t *testing.T) {
	e := newTestEnv(t, nil)
	e.chain.gate, e.chain.entered = make(chan struct{}), make(chan struct{}, 4)
	done := make(chan int, 1)
	go func() {
		code, _, _ := e.post("/api/sandbox/open", "192.0.2.1", "")
		done <- code
	}()
	<-e.chain.entered
	if code, _, _ := e.post("/api/sandbox/open", "192.0.2.1", ""); code != http.StatusConflict {
		t.Fatalf("second opening at once: %d", code)
	}
	close(e.chain.gate)
	if code := <-done; code != http.StatusOK {
		t.Fatalf("first opening: %d", code)
	}
}

func TestBadRequests(t *testing.T) {
	e := newTestEnv(t, nil)
	tok := e.open("192.0.2.1").Token
	other := strings.Repeat("A", len(tok))
	cases := []struct {
		name, path, body string
		want             int
	}{
		{"unknown token", "/api/sandbox/pay", tokenBody(other), http.StatusNotFound},
		{"bad token", "/api/sandbox/close", tokenBody("x"), http.StatusNotFound},
		{"extra field", "/api/sandbox/pay", `{"token":"` + tok + `","total":5}`, http.StatusBadRequest},
		{"two objects", "/api/sandbox/pay", tokenBody(tok) + "{}", http.StatusBadRequest},
		{"field on open", "/api/sandbox/open", `{"deposit":1}`, http.StatusBadRequest},
		{"too large", "/api/sandbox/pay", `{"token":"` + strings.Repeat("a", 2048) + `"}`, http.StatusRequestEntityTooLarge},
	}
	for _, c := range cases {
		if code, _, raw := e.post(c.path, "192.0.2.9", c.body); code != c.want {
			t.Errorf("%s: %d %s", c.name, code, raw)
		}
	}
	req := httptest.NewRequest(http.MethodGet, "/api/sandbox/open", nil)
	rec := httptest.NewRecorder()
	e.mux.ServeHTTP(rec, req)
	if rec.Code != http.StatusMethodNotAllowed {
		t.Errorf("GET open: %d", rec.Code)
	}
	if n := e.chain.opens.Load(); n != 2 {
		t.Errorf("bad requests opened channels: %d", n)
	}
}

func TestTidyReclaimsAndRemovesFiles(t *testing.T) {
	e := newTestEnv(t, nil)
	tok := e.open("192.0.2.1").Token
	e.post("/api/sandbox/pay", "192.0.2.1", tokenBody(tok))
	if code, _, _ := e.post("/api/sandbox/close", "192.0.2.1", tokenBody(tok)); code != http.StatusOK {
		t.Fatal("close failed")
	}
	// before the deadline nothing is reclaimed
	e.sb.tidy(context.Background())
	if e.chain.reclaims.Load() != 0 {
		t.Fatal("reclaimed before the deadline")
	}
	e.now.Add(25 * 3600)
	e.sb.tidy(context.Background())
	if n := e.chain.reclaims.Load(); n != 2 {
		t.Fatalf("reclaims: %d", n)
	}
	entries, _ := os.ReadDir(e.sb.cfg.Dir)
	if len(entries) != 0 {
		t.Fatalf("files left after reclaim: %d", len(entries))
	}
	var state string
	_ = e.sb.cfg.DB.QueryRow(`SELECT state FROM visits`).Scan(&state)
	if state != vDone {
		t.Fatalf("visit state: %s", state)
	}
	// the finished visit still counts for the daily cap
	var n int
	_ = e.sb.cfg.DB.QueryRow(`SELECT COUNT(*) FROM visits`).Scan(&n)
	if n != 1 {
		t.Fatalf("visits kept: %d", n)
	}
}

// A visit never closed is reclaimed once its channels expire.
func TestTidyReclaimsAbandonedVisit(t *testing.T) {
	e := newTestEnv(t, nil)
	e.open("192.0.2.1")
	e.now.Add(int64((3*time.Hour + receipt.DisputeWindow*time.Second + time.Minute) / time.Second))
	e.sb.tidy(context.Background())
	if n := e.chain.reclaims.Load(); n != 2 {
		t.Fatalf("reclaims: %d", n)
	}
}

func TestSerialChainWaits(t *testing.T) {
	c := newSerialChain(newFakeChain(), 50*time.Millisecond)
	if err := c.take(); err != nil {
		t.Fatal(err)
	}
	start := time.Now()
	if _, err := c.Close(1, 0, make([]byte, 64)); !errors.Is(err, errBusy) {
		t.Fatalf("second transaction at once: %v", err)
	}
	if time.Since(start) < 50*time.Millisecond {
		t.Fatal("did not wait")
	}
	c.give()
	if err := c.take(); err != nil {
		t.Fatalf("free slot: %v", err)
	}
}

func TestClientIP(t *testing.T) {
	trusted, err := parseTrusted("127.0.0.1, 10.0.0.0/8")
	if err != nil {
		t.Fatal(err)
	}
	ip := clientIPFrom(trusted)
	req := func(remote, xff string) *http.Request {
		r := httptest.NewRequest(http.MethodPost, "/", nil)
		r.RemoteAddr = remote
		if xff != "" {
			r.Header.Set("X-Forwarded-For", xff)
		}
		return r
	}
	if got := ip(req("127.0.0.1:5000", "203.0.113.9, 198.51.100.4")); got != "198.51.100.4" {
		t.Errorf("behind the proxy: %s", got)
	}
	if got := ip(req("192.0.2.1:5000", "198.51.100.4")); got != "192.0.2.1" {
		t.Errorf("forged header from outside: %s", got)
	}
	if got := ip(req("127.0.0.1:5000", "not-an-ip")); got != "127.0.0.1" {
		t.Errorf("bad header: %s", got)
	}
	if got := clientKey("2001:db8:1:2:3:4:5:6"); got != "2001:db8:1:2::/64" {
		t.Errorf("ipv6 key: %s", got)
	}
	if _, err := parseTrusted("nope"); err == nil {
		t.Error("bad TRUSTED_PROXIES accepted")
	}
}

func TestStaticAndHeaders(t *testing.T) {
	dist := fstest.MapFS{
		"index.html":    {Data: []byte("<!doctype html><title>Chit</title>")},
		"assets/app.js": {Data: []byte("console.log(1)")},
	}
	h := securityHeaders(staticHandler(dist))
	get := func(method, path string) *httptest.ResponseRecorder {
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, httptest.NewRequest(method, path, nil))
		return rec
	}
	rec := get(http.MethodGet, "/")
	csp := rec.Header().Get("Content-Security-Policy")
	if rec.Code != http.StatusOK || !strings.Contains(csp, "frame-ancestors 'none'") ||
		!strings.Contains(csp, "script-src 'self' 'wasm-unsafe-eval';") ||
		!strings.Contains(csp, "frame-src https://www.youtube-nocookie.com;") ||
		strings.Contains(csp, "'unsafe-inline'") || strings.Contains(csp, "'unsafe-eval'") ||
		rec.Header().Get("X-Content-Type-Options") != "nosniff" {
		t.Fatalf("index: %d %q", rec.Code, csp)
	}
	if rec := get(http.MethodGet, "/some/page"); rec.Code != http.StatusOK || !bytes.Contains(rec.Body.Bytes(), []byte("<title>Chit")) {
		t.Fatalf("unknown path: %d", rec.Code)
	}
	if rec := get(http.MethodGet, "/assets/app.js"); !strings.Contains(rec.Header().Get("Cache-Control"), "immutable") {
		t.Fatal("assets are not cached")
	}
	if rec := get(http.MethodPost, "/"); rec.Code != http.StatusMethodNotAllowed {
		t.Fatalf("POST to the site: %d", rec.Code)
	}
}

func TestChannelURL(t *testing.T) {
	sb := &sandbox{cfg: sandboxConfig{Network: chain.Network{ChainID: "onyx-1", Realm: "gno.land/r/test/chit/v1"}}}
	if got := sb.channelURL(7); got != "https://onyx.testnets.gno.land/r/test/chit/v1:channel/7" {
		t.Fatalf("onyx channelURL: %q", got)
	}
	if got := sb.channelURL(0); got != "" {
		t.Fatalf("zero channelURL: %q", got)
	}
	sb.cfg.Network.ChainID = "gnoland-1"
	if got := sb.channelURL(12); got != "https://gno.land/r/test/chit/v1:channel/12" {
		t.Fatalf("mainnet channelURL: %q", got)
	}
	sb.cfg.Network.ChainID = "dev"
	if got := sb.channelURL(12); got != "" {
		t.Fatalf("dev channelURL: %q", got)
	}
}

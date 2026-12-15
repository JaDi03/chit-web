package main

import (
	"context"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"database/sql"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"

	// registers the "sqlite" driver: pure Go, no cgo
	_ "modernc.org/sqlite"

	"github.com/JaDi03/chit/agent"
	"github.com/JaDi03/chit/chain"
)

// The sandbox lets a visitor without a wallet watch Chit work: the server is
// an agent of its own, one per visit, that opens a channel with each example
// API, pays them with receipts and closes the channels. It pays from the
// project's session account, which the chain stops at its daily spend limit;
// the caps below keep one visitor from using all of it.

const (
	sandboxBodyLimit = 1 << 10
	// how much of an API answer is passed on to the page
	apiAnswerLimit = 16 << 10
	// how long a visit waits for the transactions of other visits
	txWait = 30 * time.Second
	// how often ended channels are reclaimed
	tidyEvery = time.Hour
	// a session whose opening never finished is given up after this
	staleOpening = time.Hour
	tokenBytes   = 32
)

// sandboxAPI is one example API the visitor pays.
type sandboxAPI struct {
	Name string
	URL  string
}

type sandboxConfig struct {
	Network    chain.Network
	Chain      agent.Chain
	APIs       []sandboxAPI
	Dir        string // one agent.db per visit
	DB         *sql.DB
	Deposit    int64
	MaxPrice   int64
	Life       time.Duration
	PerIP      int // visits one client may start per hour
	PerDay     int // visits started in total per 24 hours
	MaxPays    int // paid rounds after the opening one
	PayGap     time.Duration
	HTTPClient *http.Client
	ClientIP   func(*http.Request) string
	Logger     *slog.Logger
	Now        func() time.Time
}

type sandbox struct {
	cfg  sandboxConfig
	salt []byte

	mu       sync.Mutex
	opening  map[string]bool        // client keys with a visit being opened
	sessions map[string]*sync.Mutex // one request or tidy per visit at a time
}

const sandboxSchema = `
CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v BLOB NOT NULL);
CREATE TABLE IF NOT EXISTS visits (
	id          TEXT PRIMARY KEY,
	token_hash  BLOB NOT NULL UNIQUE,
	client      BLOB NOT NULL,
	state       TEXT NOT NULL,
	created_at  INTEGER NOT NULL,
	pays        INTEGER NOT NULL DEFAULT 0,
	last_pay_at INTEGER NOT NULL DEFAULT 0,
	closed      TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS visits_created ON visits(created_at);
CREATE TABLE IF NOT EXISTS visit_channels (
	visit      TEXT NOT NULL,
	api        TEXT NOT NULL,
	channel_id TEXT NOT NULL,
	PRIMARY KEY (visit, api)
);`

// Visit states.
const (
	vOpening = "opening"
	vOpen    = "open"
	vClosed  = "closed"
	vEmpty   = "empty" // opened nothing: no cost, not counted
	vDone    = "done"  // every channel reclaimed, its agent.db removed
)

func openSandboxDB(path string) (*sql.DB, error) {
	db, err := sql.Open("sqlite", path+"?_busy_timeout=2000&_journal_mode=WAL&_synchronous=FULL&_txlock=immediate")
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(1)
	if _, err := db.Exec(sandboxSchema); err != nil {
		_ = db.Close()
		return nil, err
	}
	return db, nil
}

func newSandbox(cfg sandboxConfig) (*sandbox, error) {
	if cfg.Chain == nil || cfg.DB == nil || len(cfg.APIs) == 0 || cfg.Dir == "" {
		return nil, errors.New("sandbox: chain, db, APIs and dir are required")
	}
	if cfg.Deposit <= 0 || cfg.MaxPrice <= 0 || cfg.PerIP <= 0 || cfg.PerDay <= 0 || cfg.MaxPays <= 0 {
		return nil, errors.New("sandbox: deposit, price and caps must be positive")
	}
	if cfg.ClientIP == nil {
		cfg.ClientIP = remoteIP
	}
	if cfg.Logger == nil {
		cfg.Logger = slog.Default()
	}
	if cfg.Now == nil {
		cfg.Now = time.Now
	}
	if cfg.HTTPClient == nil {
		cfg.HTTPClient = &http.Client{Timeout: 15 * time.Second}
	}
	if err := os.MkdirAll(cfg.Dir, 0o700); err != nil {
		return nil, err
	}
	salt, err := loadSalt(cfg.DB)
	if err != nil {
		return nil, err
	}
	return &sandbox{cfg: cfg, salt: salt, opening: map[string]bool{}, sessions: map[string]*sync.Mutex{}}, nil
}

// loadSalt keeps client addresses out of sandbox.db: only a keyed hash is
// stored, with a key made once per install.
func loadSalt(db *sql.DB) ([]byte, error) {
	var salt []byte
	err := db.QueryRow(`SELECT v FROM meta WHERE k = 'salt'`).Scan(&salt)
	if err == nil {
		return salt, nil
	}
	if !errors.Is(err, sql.ErrNoRows) {
		return nil, err
	}
	salt = make([]byte, 32)
	if _, err := rand.Read(salt); err != nil {
		return nil, err
	}
	_, err = db.Exec(`INSERT INTO meta (k, v) VALUES ('salt', ?)`, salt)
	return salt, err
}

func (s *sandbox) clientHash(r *http.Request) []byte {
	m := hmac.New(sha256.New, s.salt)
	m.Write([]byte(clientKey(s.cfg.ClientIP(r))))
	return m.Sum(nil)
}

func (s *sandbox) visitLock(id string) *sync.Mutex {
	s.mu.Lock()
	defer s.mu.Unlock()
	l, ok := s.sessions[id]
	if !ok {
		l = &sync.Mutex{}
		s.sessions[id] = l
	}
	return l
}

func (s *sandbox) dbPath(id string) string { return filepath.Join(s.cfg.Dir, id+".db") }

func (s *sandbox) agentConfig() agent.Config {
	return agent.Config{
		Network: s.cfg.Network, MaxPrice: s.cfg.MaxPrice, ChannelDeposit: s.cfg.Deposit,
		// one channel per API: a full channel never makes the agent open another
		MaxChannels: len(s.cfg.APIs),
		ChannelLife: s.cfg.Life, HTTPClient: s.cfg.HTTPClient, Logger: s.cfg.Logger, Now: s.cfg.Now,
	}
}

// apiResult is what one API did in one step, for the page.
type apiResult struct {
	Name       string          `json:"name"`
	ChannelID  uint64          `json:"channelId,omitempty"`
	Deposit    int64           `json:"deposit,omitempty"`
	Splits     string          `json:"splits,omitempty"`
	Price      int64           `json:"price,omitempty"`
	Total      int64           `json:"total,omitempty"`
	Signature  string          `json:"signature,omitempty"`
	Status     int             `json:"status,omitempty"`
	Answer     json.RawMessage `json:"answer,omitempty"`
	Tx         string          `json:"tx,omitempty"`
	TxURL      string          `json:"txUrl,omitempty"`
	ChannelURL string          `json:"channelUrl,omitempty"`
	Error      string          `json:"error,omitempty"`
}

type visitAnswer struct {
	Token     string      `json:"token,omitempty"`
	Network   string      `json:"network"`
	Pays      int         `json:"pays"`
	PaysLeft  int         `json:"paysLeft"`
	APIs      []apiResult `json:"apis"`
	Closed    bool        `json:"closed,omitempty"`
	ReclaimAt int64       `json:"reclaimAt,omitempty"`
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

func sandboxError(w http.ResponseWriter, status int, msg string) {
	writeJSON(w, status, map[string]string{"error": msg})
}

// readBody reads one small JSON object with only the allowed fields; an empty
// body counts as {}.
func readBody(w http.ResponseWriter, r *http.Request, v any) bool {
	if r.Method != http.MethodPost {
		w.Header().Set("Allow", http.MethodPost)
		sandboxError(w, http.StatusMethodNotAllowed, "method not allowed")
		return false
	}
	raw, err := io.ReadAll(http.MaxBytesReader(w, r.Body, sandboxBodyLimit))
	if err != nil {
		sandboxError(w, http.StatusRequestEntityTooLarge, "request too large")
		return false
	}
	if len(raw) == 0 {
		raw = []byte("{}")
	}
	dec := json.NewDecoder(bytesReader(raw))
	dec.DisallowUnknownFields()
	if err := dec.Decode(v); err != nil {
		sandboxError(w, http.StatusBadRequest, "invalid request")
		return false
	}
	if _, err := dec.Token(); !errors.Is(err, io.EOF) {
		sandboxError(w, http.StatusBadRequest, "invalid request")
		return false
	}
	return true
}

func (s *sandbox) handleOpen(w http.ResponseWriter, r *http.Request) {
	var req struct{}
	if !readBody(w, r, &req) {
		return
	}
	ctx := r.Context()
	client := s.clientHash(r)
	ck := string(client)

	s.mu.Lock()
	if s.opening[ck] {
		s.mu.Unlock()
		sandboxError(w, http.StatusConflict, "a sandbox for your address is already opening; wait for it")
		return
	}
	s.opening[ck] = true
	s.mu.Unlock()
	defer func() {
		s.mu.Lock()
		delete(s.opening, ck)
		s.mu.Unlock()
	}()

	now := s.cfg.Now()
	var perIP, perDay int
	err := s.cfg.DB.QueryRowContext(ctx, `SELECT
		COALESCE(SUM(CASE WHEN client = ? AND created_at > ? THEN 1 ELSE 0 END), 0),
		COUNT(*) FROM visits WHERE created_at > ? AND state != ?`,
		client, now.Add(-time.Hour).Unix(), now.Add(-24*time.Hour).Unix(), vEmpty).Scan(&perIP, &perDay)
	if err != nil {
		s.cfg.Logger.Error("sandbox: count", "err", err)
		sandboxError(w, http.StatusInternalServerError, "internal error")
		return
	}
	if perDay >= s.cfg.PerDay {
		sandboxError(w, http.StatusTooManyRequests, "the sandbox used all of today's channels; come back tomorrow")
		return
	}
	if perIP >= s.cfg.PerIP {
		sandboxError(w, http.StatusTooManyRequests, "your address already opened three sandboxes this hour; try again later")
		return
	}

	id, token, err := newVisitID()
	if err != nil {
		sandboxError(w, http.StatusInternalServerError, "internal error")
		return
	}
	hash := sha256.Sum256(token)
	if _, err := s.cfg.DB.ExecContext(context.WithoutCancel(ctx), `INSERT INTO visits (id, token_hash, client, state, created_at) VALUES (?, ?, ?, ?, ?)`,
		id, hash[:], client, vOpening, now.Unix()); err != nil {
		s.cfg.Logger.Error("sandbox: insert", "err", err)
		sandboxError(w, http.StatusInternalServerError, "internal error")
		return
	}

	l := s.visitLock(id)
	l.Lock()
	defer l.Unlock()
	results, opened := s.payAll(context.WithoutCancel(ctx), id, true)
	state := vOpen
	if !opened {
		state = vEmpty
	}
	_, _ = s.cfg.DB.ExecContext(context.WithoutCancel(ctx), `UPDATE visits SET state = ? WHERE id = ?`, state, id)
	if !opened {
		_ = s.removeFiles(id)
		writeJSON(w, http.StatusServiceUnavailable, visitAnswer{Network: s.cfg.Network.ChainID, APIs: results})
		return
	}
	s.cfg.Logger.Info("sandbox: visit opened", "visit", id[:8])
	writeJSON(w, http.StatusOK, visitAnswer{
		Token: base64.RawURLEncoding.EncodeToString(token), Network: s.cfg.Network.ChainID,
		PaysLeft: s.cfg.MaxPays, APIs: results,
	})
}

func newVisitID() (string, []byte, error) {
	idb := make([]byte, 16)
	token := make([]byte, tokenBytes)
	if _, err := rand.Read(idb); err != nil {
		return "", nil, err
	}
	if _, err := rand.Read(token); err != nil {
		return "", nil, err
	}
	return hex.EncodeToString(idb), token, nil
}

// payAll pays one call to each API with the visit's own agent. With withTx it
// also reports each channel's opening transaction. opened says whether any
// channel exists for the visit.
func (s *sandbox) payAll(ctx context.Context, id string, withTx bool) ([]apiResult, bool) {
	path := s.dbPath(id)
	store, err := agent.OpenStore(path)
	if err != nil {
		s.cfg.Logger.Error("sandbox: store", "err", err)
		return s.allFailed("the sandbox could not start; try again later"), false
	}
	defer func() { _ = store.Close() }()
	ag, err := agent.New(s.agentConfig(), store, s.cfg.Chain, path)
	if err != nil {
		s.cfg.Logger.Error("sandbox: agent", "err", err)
		return s.allFailed("the sandbox could not start; try again later"), false
	}
	defer func() { _ = ag.Close() }()

	out := make([]apiResult, 0, len(s.cfg.APIs))
	for _, api := range s.cfg.APIs {
		out = append(out, s.payOne(ctx, ag, store, id, api, withTx))
	}
	// an opening that never reached the chain has no transaction and cost nothing
	rows, err := store.Rows(ctx, s.cfg.Network.ChainID, s.cfg.Network.Realm)
	opened := err != nil
	for _, r := range rows {
		opened = opened || r.OpenTx != ""
	}
	return out, opened
}

func (s *sandbox) allFailed(msg string) []apiResult {
	out := make([]apiResult, 0, len(s.cfg.APIs))
	for _, api := range s.cfg.APIs {
		out = append(out, apiResult{Name: api.Name, Error: msg})
	}
	return out
}

// channelOf returns the channel the visit opened with an API, 0 for none.
func (s *sandbox) channelOf(ctx context.Context, visit, api string) uint64 {
	var raw string
	if err := s.cfg.DB.QueryRowContext(ctx, `SELECT channel_id FROM visit_channels WHERE visit = ? AND api = ?`, visit, api).Scan(&raw); err != nil {
		return 0
	}
	id, err := strconv.ParseUint(raw, 10, 64)
	if err != nil {
		return 0
	}
	return id
}

func (s *sandbox) payOne(ctx context.Context, ag *agent.Agent, store *agent.Store, visit string, api sandboxAPI, withTx bool) apiResult {
	res := apiResult{Name: api.Name}
	// a call that no longer fits the deposit would make the agent open a new
	// channel (a full one leaves MaxChannels): it is never sent
	if id := s.channelOf(ctx, visit, api.Name); id != 0 {
		row, err := store.ByChannel(ctx, s.cfg.Network.ChainID, s.cfg.Network.Realm, id)
		if err == nil && (row.State != agent.StateOpen || max(row.Signed, row.Acked)+s.cfg.MaxPrice > row.Deposit) {
			res.ChannelID, res.Deposit, res.Splits, res.Total = id, row.Deposit, row.Splits, row.Acked
			res.ChannelURL = s.channelURL(id)
			res.Error = "this channel's deposit is used up; close the channels to collect"
			return res
		}
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, api.URL, nil)
	if err != nil {
		res.Error = "internal error"
		return res
	}
	resp, pay, err := ag.PayUpTo(ctx, req, s.cfg.MaxPrice)
	res.ChannelID, res.Splits, res.Price, res.Total = pay.ChannelID, pay.Receivers, pay.Price, pay.Total
	if pay.ChannelID != 0 {
		_, _ = s.cfg.DB.ExecContext(ctx, `INSERT OR IGNORE INTO visit_channels (visit, api, channel_id) VALUES (?, ?, ?)`, visit, api.Name, strconv.FormatUint(pay.ChannelID, 10))
		res.ChannelURL = s.channelURL(pay.ChannelID)
		if row, rerr := store.ByChannel(ctx, s.cfg.Network.ChainID, s.cfg.Network.Realm, pay.ChannelID); rerr == nil {
			res.Deposit = row.Deposit
			if len(row.AckedSig) > 0 {
				res.Signature = base64.StdEncoding.EncodeToString(row.AckedSig)
			}
			if withTx {
				res.Tx, res.TxURL = row.OpenTx, s.txURL(row.OpenTx)
			}
		}
	}
	if err != nil {
		s.cfg.Logger.Warn("sandbox: payment failed", "api", api.Name, "err", err)
		res.Error = payError(err)
		return res
	}
	defer func() { _ = resp.Body.Close() }()
	res.Status = resp.StatusCode
	body, _ := io.ReadAll(io.LimitReader(resp.Body, apiAnswerLimit+1))
	if len(body) <= apiAnswerLimit && json.Valid(body) {
		res.Answer = body
	}
	if resp.StatusCode >= 400 {
		res.Error = "the API answered with an error; this call was not charged"
	}
	return res
}

// payError turns an agent error into words for the visitor.
func payError(err error) string {
	switch {
	case errors.Is(err, errBusy):
		return "the sandbox is busy with other visitors; try again in a minute"
	case errors.Is(err, chain.ErrTxRejected):
		return "the sandbox used its budget for today; come back tomorrow"
	case errors.Is(err, agent.ErrTooManyChannels):
		return "this channel's deposit is used up; close the channels to collect"
	case errors.Is(err, agent.ErrOpenPending):
		return "the channel is still opening; try again in a minute"
	default:
		return "the payment did not go through; try again in a minute"
	}
}

// txURL links a transaction on GnoScan, which takes the base64 hash.
func (s *sandbox) txURL(tx string) string {
	if tx == "" {
		return ""
	}
	return "https://gnoscan.io/transactions/details?txhash=" + url.QueryEscape(tx) + "&chainId=" + url.QueryEscape(s.cfg.Network.ChainID)
}

// channelURL links a channel on gnoweb for public networks.
func (s *sandbox) channelURL(id uint64) string {
	if id == 0 {
		return ""
	}
	var base string
	switch s.cfg.Network.ChainID {
	case "onyx-1":
		base = "https://onyx.testnets.gno.land"
	case "gnoland-1":
		base = "https://gno.land"
	default:
		return ""
	}
	suffix := strings.TrimPrefix(s.cfg.Network.Realm, "gno.land")
	return base + suffix + ":channel/" + strconv.FormatUint(id, 10)
}

type visitRow struct {
	id      string
	state   string
	pays    int
	lastPay int64
	created int64
	closed  string
}

// visitFor finds the visit of a token; any other token gets nothing.
func (s *sandbox) visitFor(ctx context.Context, token string) (visitRow, bool) {
	raw, err := base64.RawURLEncoding.DecodeString(token)
	if err != nil || len(raw) != tokenBytes {
		return visitRow{}, false
	}
	hash := sha256.Sum256(raw)
	var v visitRow
	var stored []byte
	err = s.cfg.DB.QueryRowContext(ctx, `SELECT id, token_hash, state, pays, last_pay_at, created_at, closed FROM visits WHERE token_hash = ?`, hash[:]).
		Scan(&v.id, &stored, &v.state, &v.pays, &v.lastPay, &v.created, &v.closed)
	if err != nil || subtle.ConstantTimeCompare(stored, hash[:]) != 1 {
		return visitRow{}, false
	}
	return v, true
}

func (s *sandbox) handlePay(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Token string `json:"token"`
	}
	if !readBody(w, r, &req) {
		return
	}
	ctx := r.Context()
	v, ok := s.visitFor(ctx, req.Token)
	if !ok {
		sandboxError(w, http.StatusNotFound, "this sandbox is not open; open a new one")
		return
	}
	l := s.visitLock(v.id)
	l.Lock()
	defer l.Unlock()
	if v, ok = s.visitFor(ctx, req.Token); !ok || v.state != vOpen {
		sandboxError(w, http.StatusConflict, "this sandbox is closed; open a new one")
		return
	}
	if v.pays >= s.cfg.MaxPays {
		sandboxError(w, http.StatusConflict, "this sandbox used all its calls; close the channels to collect")
		return
	}
	now := s.cfg.Now()
	if now.Sub(time.UnixMilli(v.lastPay)) < s.cfg.PayGap {
		sandboxError(w, http.StatusTooManyRequests, "one call at a time, please")
		return
	}
	if _, err := s.cfg.DB.ExecContext(context.WithoutCancel(ctx), `UPDATE visits SET pays = pays + 1, last_pay_at = ? WHERE id = ?`, now.UnixMilli(), v.id); err != nil {
		sandboxError(w, http.StatusInternalServerError, "internal error")
		return
	}
	results, _ := s.payAll(context.WithoutCancel(ctx), v.id, false)
	writeJSON(w, http.StatusOK, visitAnswer{Network: s.cfg.Network.ChainID, Pays: v.pays + 1, PaysLeft: s.cfg.MaxPays - v.pays - 1, APIs: results})
}

func (s *sandbox) handleClose(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Token string `json:"token"`
	}
	if !readBody(w, r, &req) {
		return
	}
	ctx := r.Context()
	v, ok := s.visitFor(ctx, req.Token)
	if !ok {
		sandboxError(w, http.StatusNotFound, "this sandbox is not open; open a new one")
		return
	}
	l := s.visitLock(v.id)
	l.Lock()
	defer l.Unlock()
	if v, ok = s.visitFor(ctx, req.Token); !ok {
		sandboxError(w, http.StatusNotFound, "this sandbox is not open; open a new one")
		return
	}
	if v.state != vOpen {
		var ans visitAnswer
		if v.closed != "" && json.Unmarshal([]byte(v.closed), &ans) == nil {
			writeJSON(w, http.StatusOK, ans)
			return
		}
		sandboxError(w, http.StatusConflict, "this sandbox is already closed")
		return
	}

	store, err := agent.OpenStore(s.dbPath(v.id))
	if err != nil {
		sandboxError(w, http.StatusInternalServerError, "internal error")
		return
	}
	defer func() { _ = store.Close() }()
	rows, err := store.Rows(ctx, s.cfg.Network.ChainID, s.cfg.Network.Realm)
	if err != nil {
		sandboxError(w, http.StatusInternalServerError, "internal error")
		return
	}
	owner := &agent.Owner{Network: s.cfg.Network, Store: store, Chain: s.cfg.Chain, Logger: s.cfg.Logger, Now: s.cfg.Now}
	ans := visitAnswer{Network: s.cfg.Network.ChainID, Pays: v.pays, Closed: true}
	failed := false
	names := map[uint64]string{}
	for _, api := range s.cfg.APIs {
		if id := s.channelOf(ctx, v.id, api.Name); id != 0 {
			names[id] = api.Name
		}
	}
	for _, row := range rows {
		switch row.State {
		case agent.StateOpen, agent.StateEnded, agent.StateClosing:
		default:
			// never opened, already closed or reclaimed: nothing to send
			continue
		}
		res := apiResult{
			Name:       names[row.ChannelID],
			ChannelID:  row.ChannelID,
			Deposit:    row.Deposit,
			Splits:     row.Splits,
			Total:      row.Acked,
			ChannelURL: s.channelURL(row.ChannelID),
		}
		tx, err := owner.CloseChannel(context.WithoutCancel(ctx), row.ChannelID)
		if err != nil {
			s.cfg.Logger.Warn("sandbox: close failed", "channel", row.ChannelID, "err", err)
			res.Error = payError(err)
			failed = true
		}
		res.Tx, res.TxURL = tx, s.txURL(tx)
		ans.APIs = append(ans.APIs, res)
	}
	ans.ReclaimAt = s.cfg.Now().Add(24 * time.Hour).Unix()
	if failed {
		// what did close stays closed; the visitor may press close again
		writeJSON(w, http.StatusServiceUnavailable, ans)
		return
	}
	saved, _ := json.Marshal(ans)
	_, _ = s.cfg.DB.ExecContext(context.WithoutCancel(ctx), `UPDATE visits SET state = ?, closed = ? WHERE id = ?`, vClosed, string(saved), v.id)
	s.cfg.Logger.Info("sandbox: visit closed", "visit", v.id[:8])
	writeJSON(w, http.StatusOK, ans)
}

// tidy reclaims the channels of every visit past their deadline and removes
// a visit's agent.db once all its channels are gone from the chain.
func (s *sandbox) tidy(ctx context.Context) {
	rows, err := s.cfg.DB.QueryContext(ctx, `SELECT id, state, created_at FROM visits WHERE state IN (?, ?, ?)`, vOpening, vOpen, vClosed)
	if err != nil {
		s.cfg.Logger.Error("sandbox: tidy", "err", err)
		return
	}
	type item struct {
		id, state string
		created   int64
	}
	var list []item
	for rows.Next() {
		var it item
		if rows.Scan(&it.id, &it.state, &it.created) == nil {
			list = append(list, it)
		}
	}
	_ = rows.Close()
	for _, it := range list {
		if ctx.Err() != nil {
			return
		}
		s.tidyVisit(ctx, it.id, it.state, it.created)
	}
}

func (s *sandbox) tidyVisit(ctx context.Context, id, state string, created int64) {
	l := s.visitLock(id)
	l.Lock()
	defer l.Unlock()
	path := s.dbPath(id)
	if _, err := os.Stat(path); errors.Is(err, os.ErrNotExist) {
		if state == vOpening && s.cfg.Now().Unix()-created > int64(staleOpening/time.Second) {
			_, _ = s.cfg.DB.ExecContext(ctx, `UPDATE visits SET state = ? WHERE id = ?`, vEmpty, id)
		}
		return
	}
	store, err := agent.OpenStore(path)
	if err != nil {
		return
	}
	owner := &agent.Owner{Network: s.cfg.Network, Store: store, Chain: s.cfg.Chain, Logger: s.cfg.Logger, Now: s.cfg.Now}
	results, err := owner.ReclaimDue(ctx)
	for _, res := range results {
		if res.Tx != "" {
			s.cfg.Logger.Info("sandbox: channel reclaimed", "channel", res.ChannelID, "tx", res.Tx)
		}
	}
	done := false
	if err == nil {
		rows, rerr := store.Rows(ctx, s.cfg.Network.ChainID, s.cfg.Network.Realm)
		done = rerr == nil && allGone(rows)
	}
	_ = store.Close()
	if done && state != vOpening {
		if s.removeFiles(id) == nil {
			_, _ = s.cfg.DB.ExecContext(ctx, `UPDATE visits SET state = ? WHERE id = ?`, vDone, id)
		}
	}
}

// allGone says whether no channel of the visit can still hold money.
func allGone(rows []agent.Row) bool {
	for _, r := range rows {
		if r.State != agent.StateReclaimed && r.State != agent.StateFailed {
			return false
		}
	}
	return true
}

// removeFiles deletes a finished visit's agent.db and its SQLite and lock
// files: they hold only channel keys that can no longer move money.
func (s *sandbox) removeFiles(id string) error {
	base := s.dbPath(id)
	var first error
	for _, p := range []string{base, base + "-wal", base + "-shm", base + ".lock"} {
		if err := os.Remove(p); err != nil && !errors.Is(err, os.ErrNotExist) && first == nil {
			first = err
		}
	}
	return first
}

func (s *sandbox) runTidy(ctx context.Context) {
	t := time.NewTicker(tidyEvery)
	defer t.Stop()
	for {
		s.tidy(ctx)
		select {
		case <-ctx.Done():
			return
		case <-t.C:
		}
	}
}

func (s *sandbox) register(mux *http.ServeMux) {
	mux.HandleFunc("/api/sandbox/open", s.handleOpen)
	mux.HandleFunc("/api/sandbox/pay", s.handlePay)
	mux.HandleFunc("/api/sandbox/close", s.handleClose)
}

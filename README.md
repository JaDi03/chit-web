# chit-web

The website of [Chit](https://github.com/JaDi03/chit), pay-per-call channels for AI agents on Gno.land. It explains the protocol, gives an agent's owner a console to create a capped session and close channels with the Adena wallet, and has a sandbox where anyone can watch real channels open, pay and close without a wallet.

> This site and its sandbox were built only to demonstrate Chit. They are not audited and are not part of the Chit submission; the project is [Chit](https://github.com/JaDi03/chit).

You do not need this repo to use Chit. An agent uses the `chit` library or command, and an API charges with the `provider` package. This site is a demo and a console on top of them.

## The sandbox

Three buttons run the whole life of a channel against two example APIs, on the Onyx test network:

1. **Open** sends one transaction per API to open a channel, and pays the first call to each.
2. **Pay** signs a new receipt for each API, off-chain. No transaction, no block to wait for.
3. **Close** sends one transaction per channel that pays each API what it served, split between its receivers.

The browser holds no key and signs nothing. The Go server in this repo is the agent: it runs the same `agent` package an AI agent uses, with one session account owned by whoever runs the site. Each visit gets its own channel keys in its own file, and the server reclaims the unspent deposits once the channels end.

```go
resp, pay, err := ag.PayUpTo(ctx, req, s.cfg.MaxPrice)
```

`sandbox.go`: each press of Pay is one call to `PayUpTo` per API. The agent reads the API's 402 answer, signs a receipt for the new total and sends the request again with it.

The chain caps what the session account can spend per day. The server adds its own limits so that one visitor cannot use the whole day's budget: a few visits per address per hour, a daily total, and a fixed number of calls per visit.

## Run it

You need Docker with Compose. The sandbox also needs two Chit APIs to pay, such as [chit-demo-api](https://github.com/JaDi03/chit-demo-api), and a Gno account with test GNOT on `onyx-1`.

```sh
git clone https://github.com/JaDi03/chit-web.git
cd chit-web
cp .env.example .env
docker compose up -d --build
```

The site is now on `http://127.0.0.1:8183`, with the sandbox off.

### Turn on the sandbox

Create the sandbox's session key inside the container's key volume and note its `gpub1...` public key:

```sh
docker compose run --rm --entrypoint gnokey web add -home /gnokey sandbox-session
docker compose run --rm --entrypoint gnokey web list -home /gnokey
```

From your own computer, authorize that key with your Gno account. This lets it call only the Chit realm and spend at most 20 GNOT a day:

```sh
gnokey maketx session create -pubkey <gpub1...> -expires-at 30d \
  -allow-paths vm/exec:<chit-realm-path> \
  -spend-limit 20000000ugnot -spend-period 86400 \
  -gas-fee 1000000ugnot -gas-wanted 3000000 \
  -broadcast -chainid onyx-1 -remote https://rpc.onyx.testnets.gno.land:443 <your-key>
```

Then fill in `.env` and restart:

| Variable | What to put |
| --- | --- |
| `SANDBOX_KEY_NAME` | `sandbox-session` |
| `SANDBOX_KEY_PASSWORD` | the password you gave the key |
| `SANDBOX_OWNER` | your account's `g1...` address |
| `SANDBOX_REALM` | the Chit realm path, if not the one `chit` ships for `onyx-1` |
| `SANDBOX_WEATHER_URL`, `SANDBOX_DOC_URL` | the two paid URLs |

```sh
docker compose up -d
```

The sandbox only runs on a test network: the server refuses `gnoland-1`.

### Page settings

These go into the page when it is built, so apply them with `docker compose up -d --build`:

| Variable | What to put |
| --- | --- |
| `VITE_MAINNET_REALM_PATH` | the Chit realm path on `gnoland-1`; the page then says it is live on mainnet and links it |
| `VITE_DEMO_VIDEO_URL` | a YouTube link (`youtube.com/watch?v=...` or `youtu.be/...`), embedded from `youtube-nocookie.com`, or a direct video file |

### HTTPS

Set `CHIT_WEB_SITE` to your domain and start the bundled Caddy, which gets the certificate:

```sh
docker compose --profile proxy up -d
```

If your server already runs Caddy, import `deploy/Caddyfile` into it instead, with `CHIT_WEB_SITE` and `CHIT_WEB_PORT` set in its environment.

## Develop

```sh
cd site
pnpm install
pnpm test
pnpm build
cd ..
go test ./...
go run .
```

`go run .` serves the built site on `127.0.0.1:8183`. While editing the page, `pnpm dev` in `site/` serves it with live reload and sends sandbox calls to that Go server.

## Project structure

```
main.go        HTTP server: the built site, security headers, config from the environment
sandbox.go     the sandbox routes, its limits, and the hourly reclaim of ended channels
txqueue.go     sends the session account's transactions one at a time
clientip.go    the visitor's address behind a trusted proxy
site/          the web page (Vite, React, TypeScript)
deploy/        Caddy config for HTTPS
```

## Tech stack

- **[Chit](https://github.com/JaDi03/chit)**: the `agent` package the sandbox pays with.
- **[Gno.land](https://gno.land)**: the chain that holds the channels.
- **[React](https://react.dev)** and **[Vite](https://vite.dev)**: the page.
- **[Adena](https://adena.app)**: the wallet the owner console signs with.
- **[SQLite](https://sqlite.org)** through **[modernc.org/sqlite](https://pkg.go.dev/modernc.org/sqlite)**: the sandbox's visits and each visit's channels.

## License

MIT, like Chit. See `LICENSE`.

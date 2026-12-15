FROM node:24-alpine AS site

WORKDIR /src/site
RUN corepack enable && corepack prepare pnpm@11.2.2 --activate
COPY site/package.json site/pnpm-lock.yaml site/pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile

ARG VITE_DEFAULT_NETWORK=onyx-1
ARG VITE_REALM_PATH=
ARG VITE_MAINNET_REALM_PATH=
ARG VITE_DEMO_VIDEO_URL=
ARG VITE_REPO_URL=https://github.com/JaDi03/chit
COPY site/ ./
RUN pnpm build

FROM golang:1.26.12 AS builder

ENV CGO_ENABLED=0

WORKDIR /src/app
COPY go.mod go.sum ./
RUN go mod download

COPY *.go ./
COPY --from=site /src/site/dist ./site/dist
RUN go build -p 2 -trimpath -o /out/chit-web .

RUN git clone --depth 1 --branch v1.9.0 https://github.com/gnolang/gno.git /src/gno && \
    cd /src/gno && \
    go build -p 2 -trimpath -o /out/gnokey ./gno.land/cmd/gnokey

FROM alpine:3.25

RUN apk add --no-cache ca-certificates && \
    adduser -D -u 10001 -H app && \
    mkdir -p /data /gnokey && \
    chown 10001:10001 /data /gnokey

COPY --from=builder /out/chit-web /usr/local/bin/chit-web
COPY --from=builder /out/gnokey /usr/local/bin/gnokey

USER 10001:10001
ENV LISTEN_ADDR=0.0.0.0:8080 DATA_DIR=/data SANDBOX_KEY_HOME=/gnokey
EXPOSE 8080

ENTRYPOINT ["/usr/local/bin/chit-web"]

# PerByte server images, built from the repository root:
#   docker build -f deploy/Dockerfile --target gateway .
#   docker build -f deploy/Dockerfile --target web .
#   docker build -f deploy/Dockerfile --target fnn .

# ── Workspace install (cached on lockfile + manifests) ───────────────────────
FROM node:24-bookworm-slim AS deps
WORKDIR /app
COPY package.json package-lock.json ./
COPY packages/fiber/package.json packages/fiber/
COPY packages/protocol/package.json packages/protocol/
COPY apps/gateway/package.json apps/gateway/
COPY apps/sharer-agent/package.json apps/sharer-agent/
COPY apps/web/package.json apps/web/
COPY apps/sharer-extension/package.json apps/sharer-extension/
RUN npm ci --no-audit --no-fund

# ── Typecheck everything and build the web app ───────────────────────────────
FROM deps AS build
COPY . .
RUN npm run typecheck && npm run build -w @perbyte/web
# The browser sharer, built for this deployment's gateway and served by the website for download.
ARG PERBYTE_PUBLIC_URL=
RUN if [ -n "$PERBYTE_PUBLIC_URL" ]; then \
      PERBYTE_GATEWAY_URL="$PERBYTE_PUBLIC_URL" PERBYTE_ZIP=/app/apps/web/dist/downloads/perbyte-sharer-extension.zip npm run build -w @perbyte/sharer-extension; \
    fi

# ── Gateway: buyer proxy, sharer tunnel, API, paymaster ──────────────────────
FROM node:24-bookworm-slim AS gateway
WORKDIR /app
ENV NODE_ENV=production PERBYTE_ENV=production
COPY --from=build /app/package.json /app/package-lock.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/packages ./packages
COPY --from=build /app/apps/gateway ./apps/gateway
COPY deploy/gateway-entrypoint.sh /usr/local/bin/gateway-entrypoint
RUN chmod 755 /usr/local/bin/gateway-entrypoint && mkdir -p /app/data && chown node:node /app/data
USER node
ENTRYPOINT ["gateway-entrypoint"]
CMD ["node", "--import", "tsx", "apps/gateway/src/index.ts"]

# ── Web: static site + HTTPS reverse proxy (Caddy obtains certificates) ──────
FROM caddy:2.10-alpine AS web
COPY --from=build /app/apps/web/dist /srv
COPY deploy/Caddyfile /etc/caddy/Caddyfile
# Run as uid 1000 (the gateway image's `node` user) so the gateway can read the certificate key
# Caddy writes (mode 0600). The official binary has cap_net_bind_service, so 80/443 still bind.
RUN mkdir -p /data /config && chown -R 1000:1000 /data /config
USER 1000:1000

# ── Fiber node (fnn), official release, checksum-verified ────────────────────
FROM debian:bookworm-slim AS fnn
ARG FNN_VERSION=v0.10.1
# Official portable builds; sha256 as published with the release on github.com/nervosnetwork/fiber
ARG FNN_SHA256_AMD64=a60206ba5f7056ba939cb889c9468f9892f9279c4e735ff3cdd555a692586bd7
ARG FNN_SHA256_ARM64=015241859f52abfd3d3c3debb4081f879b97fca73700ec007488c1468e34e06b
ARG TARGETARCH
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl \
 && rm -rf /var/lib/apt/lists/* \
 && case "${TARGETARCH:-$(dpkg --print-architecture)}" in \
      amd64) FNN_ARCH=x86_64; FNN_SHA256="$FNN_SHA256_AMD64" ;; \
      arm64) FNN_ARCH=aarch64; FNN_SHA256="$FNN_SHA256_ARM64" ;; \
      *) echo "unsupported architecture" >&2; exit 1 ;; \
    esac \
 && curl -fsSL -o /tmp/fnn.tgz "https://github.com/nervosnetwork/fiber/releases/download/${FNN_VERSION}/fnn_${FNN_VERSION}-${FNN_ARCH}-linux-portable.tar.gz" \
 && echo "${FNN_SHA256}  /tmp/fnn.tgz" | sha256sum -c - \
 && mkdir -p /opt/fnn && tar -xzf /tmp/fnn.tgz -C /opt/fnn && rm /tmp/fnn.tgz \
 && FNN_BIN="$(find /opt/fnn -type f -name fnn | head -n1)" && ln -s "$FNN_BIN" /usr/local/bin/fnn \
 && TEMPLATE="$(find /opt/fnn -path '*config/testnet/config.yml' | head -n1)" && ln -s "$TEMPLATE" /opt/fnn-testnet-config.yml \
 && fnn --version
COPY deploy/fnn-entrypoint.sh /usr/local/bin/fnn-entrypoint
RUN chmod 755 /usr/local/bin/fnn-entrypoint
ENTRYPOINT ["fnn-entrypoint"]

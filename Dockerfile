# Standalone reproducible build fusing upstream:
#   1. m1k1o/neko v3 base runtime (ghcr.io/m1k1o/neko/base)
#   2. daijro/camoucat (formerly daijro/camoufox) anti-detect Firefox engine
#   3. apify/camoufox-js fingerprint generator
#
# All upstream versions are tracked in versions.json and updated automatically via GitHub Actions.

ARG NEKO_BASE_IMAGE=ghcr.io/m1k1o/neko/base:latest
ARG NODE_VERSION=22.14.0
ARG CAMOUFOX_REPO=daijro/camoucat
ARG CAMOUFOX_TAG=v159.0-beta.54
ARG CAMOUFOX_JS_VERSION=0.14.0

FROM ${NEKO_BASE_IMAGE}

ARG NODE_VERSION
ARG CAMOUFOX_REPO
ARG CAMOUFOX_TAG
ARG CAMOUFOX_JS_VERSION

USER root

ENV DEBIAN_FRONTEND=noninteractive

# 1. Install GUI/Firefox runtime libs + tools
RUN set -eux; \
    apt-get update; \
    apt-get install -y --no-install-recommends \
        openbox \
        x11-xserver-utils \
        unzip \
        xz-utils \
        ca-certificates \
        curl \
        jq \
        procps \
        iproute2 \
        net-tools \
        fontconfig \
        libdbus-glib-1-2 \
        libxt6t64 \
        libpci3 \
        libasound2t64 \
        libatk1.0-0t64 \
        libatk-bridge2.0-0t64 \
        libcups2t64 \
        libdrm2 \
        libgbm1 \
        libpango-1.0-0 \
        libpangocairo-1.0-0 \
        libxcomposite1 \
        libxdamage1 \
        libxfixes3 \
        libxshmfence1 \
        python3 \
        make \
        g++; \
    apt-get clean -y; \
    rm -rf /var/lib/apt/lists/* /var/cache/apt/*

# 2. Install official Node.js LTS matching container architecture (amd64 / arm64)
RUN set -eux; \
    DPKG_ARCH="$(dpkg --print-architecture)"; \
    case "$DPKG_ARCH" in \
      amd64) NODE_ARCH="x64" ;; \
      arm64) NODE_ARCH="arm64" ;; \
      *) echo "Unsupported arch: $DPKG_ARCH" >&2; exit 1 ;; \
    esac; \
    curl -fsSL "https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-${NODE_ARCH}.tar.xz" -o /tmp/node.tar.xz; \
    tar -xJf /tmp/node.tar.xz -C /usr/local --strip-components=1; \
    rm -f /tmp/node.tar.xz; \
    node -v; npm -v

# 3. Install camoufox-js fingerprint engine in /app (then remove build toolchain to keep image slim)
WORKDIR /app
RUN set -eux; \
    printf '{"name":"camoufox-neko-runtime","private":true,"type":"module"}\n' > /app/package.json; \
    npm install --omit=dev --no-audit --no-fund "camoufox-js@${CAMOUFOX_JS_VERSION}"; \
    npm cache clean --force; \
    apt-get purge -y --auto-remove g++ make; \
    rm -rf /var/lib/apt/lists/* /var/cache/apt/* /root/.npm

# 4. Download & unpack pinned upstream Camoufox / Camoucat Linux release archive
RUN set -eux; \
    DPKG_ARCH="$(dpkg --print-architecture)"; \
    case "$DPKG_ARCH" in \
      amd64) FOX_ARCH="x86_64" ;; \
      arm64) FOX_ARCH="arm64" ;; \
      *) echo "Unsupported arch: $DPKG_ARCH" >&2; exit 1 ;; \
    esac; \
    API_URL="https://api.github.com/repos/${CAMOUFOX_REPO}/releases/tags/${CAMOUFOX_TAG}"; \
    ASSET_URL="$(curl -fsSL -H 'Accept: application/vnd.github+json' "$API_URL" | jq -r --arg a "lin.${FOX_ARCH}.zip" '.assets[] | select(.name | endswith($a)) | .browser_download_url' | head -n 1)"; \
    test -n "$ASSET_URL"; \
    echo "Downloading Camoufox/Camoucat from: $ASSET_URL"; \
    mkdir -p /opt/camoufox-cache/camoufox; \
    curl -fsSL "$ASSET_URL" -o /tmp/camoufox.zip; \
    unzip -q /tmp/camoufox.zip -d /opt/camoufox-cache/camoufox; \
    rm -f /tmp/camoufox.zip; \
    # Ensure a consistent version.json exists even if upstream ships manifest.json
    if [ ! -f /opt/camoufox-cache/camoufox/version.json ]; then \
      RAW_VER="${CAMOUFOX_TAG#v}"; \
      BASE_VER="${RAW_VER%%-*}"; \
      REL_VER="${RAW_VER#*-}"; \
      printf '{"version":"%s","release":"%s"}\n' "$BASE_VER" "$REL_VER" > /opt/camoufox-cache/camoufox/version.json; \
    fi; \
    chown -R neko:neko /opt/camoufox-cache

# 5. Copy dual-mode runtime scripts & configs
COPY container/proxy-relay.js /usr/local/bin/proxy-relay.js
COPY container/tcp-forward.js /usr/local/bin/tcp-forward.js
COPY container/gen-camoufox-env.mjs /usr/local/bin/gen-camoufox-env.mjs
COPY container/camoufox-launch.sh /usr/local/bin/camoufox-launch.sh
COPY container/camoufox-mode.sh /usr/local/bin/camoufox-mode
COPY container/openbox.xml /etc/neko/openbox.xml
COPY container/supervisord-camoufox.conf /etc/neko/supervisord/camoufox.conf

RUN chmod +x /usr/local/bin/camoufox-launch.sh /usr/local/bin/camoufox-mode && \
    mkdir -p /profile /exchange/downloads /var/log/neko && \
    chown -R neko:neko /profile /exchange /var/log/neko

LABEL org.opencontainers.image.title="camoufox-neko" \
      org.opencontainers.image.description="Dual-mode anti-detect browser combining Camoufox/Camoucat + m1k1o/neko v3 WebRTC" \
      org.opencontainers.image.source="https://github.com/wushap/camoufox-neko" \
      camoufox.upstream.repo="${CAMOUFOX_REPO}" \
      camoufox.upstream.tag="${CAMOUFOX_TAG}" \
      camoufox.js.version="${CAMOUFOX_JS_VERSION}"

ENV CAMOUFOX_INSTALL_DIR=/opt/camoufox-cache/camoufox \
    CAMOFOX_PROFILE_DIR=/profile \
    BIDI_PORT=9222 \
    BIDI_PROXY_PORT=19222 \
    RDP_PORT=6000 \
    RDP_PROXY_PORT=16000 \
    NEKO_CAPTURE_SCREENCAST_ENABLED=true \
    NEKO_DESKTOP_SCREEN=1920x1080@30

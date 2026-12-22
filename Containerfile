FROM docker.io/oven/bun:1.4.5 AS build
WORKDIR /src
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --ignore-scripts
COPY tsconfig.json ./
COPY scripts scripts
COPY src src
COPY ui ui
RUN bun run build

FROM docker.io/library/node:24-trixie-slim
ARG CLAUDE_CODE_VERSION=2.1.356
ARG CODEX_VERSION=0.179.0
ARG GITLEAKS_VERSION=8.30.1
ARG OSV_SCANNER_VERSION=2.8.1

RUN apt-get update \
    && apt-get install -y --no-install-recommends \
        bubblewrap ca-certificates chromium curl git openssh-client \
    && curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg \
        -o /usr/share/keyrings/githubcli.gpg \
    && echo "deb [signed-by=/usr/share/keyrings/githubcli.gpg] https://cli.github.com/packages stable main" \
        > /etc/apt/sources.list.d/githubcli.list \
    && apt-get update \
    && apt-get install -y --no-install-recommends gh \
    && rm -rf /var/lib/apt/lists/*

RUN set -eu; arch="$(dpkg --print-architecture)"; \
    case "$arch" in amd64) leaks=x64 ;; *) leaks="$arch" ;; esac; \
    curl -fsSL "https://github.com/gitleaks/gitleaks/releases/download/v${GITLEAKS_VERSION}/gitleaks_${GITLEAKS_VERSION}_linux_${leaks}.tar.gz" \
        | tar -xz -C /usr/local/bin gitleaks; \
    curl -fsSL "https://github.com/google/osv-scanner/releases/download/v${OSV_SCANNER_VERSION}/osv-scanner_linux_${arch}" \
        -o /usr/local/bin/osv-scanner; \
    chmod +x /usr/local/bin/osv-scanner

RUN npm install -g \
    "@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}" \
    "@openai/codex@${CODEX_VERSION}"

COPY --from=build /usr/local/bin/bun /usr/local/bin/bun
COPY --from=build /src/dist/maintain /usr/local/bin/maintain

RUN mkdir /data && chown node:node /data
USER node
ENV MAINTAIN_DATA=/data \
    MAINTAIN_HOME=/data/state \
    XDG_CONFIG_HOME=/data/config \
    HOME=/data/home
VOLUME /data
WORKDIR /data
EXPOSE 4680
ENTRYPOINT ["maintain"]
CMD ["start", "--host", "0.0.0.0", "--no-open"]

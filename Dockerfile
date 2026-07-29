FROM node:22-bookworm-slim AS web-builder
WORKDIR /build
COPY package.json package-lock.json ./
RUN npm ci
COPY index.html vite.config.ts tsconfig*.json components.json .env.web ./
COPY src ./src
COPY scripts ./scripts
RUN npm run build:web

FROM rust:1-bookworm AS rust-builder
RUN apt-get update && apt-get install -y --no-install-recommends \
    build-essential pkg-config libssl-dev protobuf-compiler libgtk-3-dev \
    libwebkit2gtk-4.1-dev libayatana-appindicator3-dev librsvg2-dev \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /build
COPY src-tauri ./src-tauri
COPY --from=web-builder /build/dist ./dist
RUN TAURI_CONFIG='{"bundle":{"resources":null}}' \
    cargo build --manifest-path src-tauri/Cargo.toml --release --bin llm-wiki-server

FROM debian:bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates curl libgtk-3-0 libwebkit2gtk-4.1-0 \
    libayatana-appindicator3-1 librsvg2-2 \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY --from=web-builder /build/dist ./dist
COPY --from=rust-builder /build/src-tauri/target/release/llm-wiki-server /usr/local/bin/llm-wiki-server
COPY src-tauri/pdfium/libpdfium.so ./pdfium/libpdfium.so

ENV LLM_WIKI_BIND=0.0.0.0:8080 \
    LLM_WIKI_PROJECTS_ROOT=/data/projects \
    LLM_WIKI_CONFIG_ROOT=/data/config \
    LLM_WIKI_WEB_DIST=/app/dist \
    LLM_WIKI_RESOURCE_DIR=/app
VOLUME ["/data/projects", "/data/config"]
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD curl --fail --silent http://127.0.0.1:8080/health || exit 1
CMD ["llm-wiki-server"]

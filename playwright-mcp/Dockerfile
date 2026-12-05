# チャット用の依存（@google/genai）だけ別ステージで入れる
FROM node:22-slim AS deps
WORKDIR /viewer
COPY viewer/package.json viewer/package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund

# 公式 Playwright MCP イメージ（headless Chromium 同梱）
FROM mcr.microsoft.com/playwright/mcp:v0.0.85
USER root
# 出力（スクショ等）は /output/<ユーザー>/ に保存。Cloud Run では GCS バケットをここにマウントする
RUN mkdir -p /output && chown node:node /output
# ユーザー振り分け + ライブビュー + チャット（/view）
COPY viewer/server.mjs viewer/chat.mjs viewer/creds.mjs viewer/page.html viewer/start.sh /viewer/
COPY --from=deps /viewer/node_modules /viewer/node_modules
RUN chmod +x /viewer/start.sh
USER node
WORKDIR /output
ENTRYPOINT ["/usr/bin/tini", "-s", "--", "/viewer/start.sh"]
# 全ユーザー共通の MCP 引数（Cloud Run の --args で上書き）
CMD ["--viewport-size", "1440,900"]

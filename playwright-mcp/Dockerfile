# 公式 Playwright MCP イメージ（headless Chromium 同梱）
FROM mcr.microsoft.com/playwright/mcp:v0.0.85
USER root
# 出力（スクショ等）は /output/<ユーザー>/ に保存。Cloud Run では GCS バケットをここにマウントする
RUN mkdir -p /output && chown node:node /output
# ユーザー振り分け + 閲覧専用ライブビュー（/view）
COPY viewer/ /viewer/
RUN chmod +x /viewer/start.sh
USER node
WORKDIR /output
ENTRYPOINT ["/usr/bin/tini", "-s", "--", "/viewer/start.sh"]
# 全ユーザー共通の MCP 引数（Cloud Run の --args で上書き）
CMD ["--viewport-size", "1440,900"]

#!/bin/sh
# ユーザー振り分けサーバー（:8080）。ユーザーごとの Playwright MCP はこのサーバーが起動する
exec node /viewer/server.mjs "$@"

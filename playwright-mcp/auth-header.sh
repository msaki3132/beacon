#!/usr/bin/env bash
# Claude Code の headersHelper: IAP を通すための Authorization ヘッダーを返す
# 自分専用のサービスアカウント（mcp-<名前>）として署名した JWT（有効 1 時間）を使う。鍵ファイルは使わない。
set -euo pipefail
cd "$(dirname "$0")"; source ./config.sh
ME="$(me)"; SA="$(user_sa "$ME")"
HOST="$(sed -E 's#^https://([^/]+).*#\1#' .service_url)"
TMP="$(mktemp -d)"; trap 'rm -rf "$TMP"' EXIT
NOW="$(date +%s)"
printf '{"iss":"%s","sub":"%s","aud":"https://%s/*","iat":%d,"exp":%d}' \
  "$SA" "$SA" "$HOST" "$NOW" "$((NOW + 3600))" > "$TMP/claims.json"
gcloud iam service-accounts sign-jwt "$TMP/claims.json" "$TMP/jwt" --iam-account "$SA" --account "$ME" --quiet 2>/dev/null
printf '{"Authorization": "Bearer %s"}\n' "$(cat "$TMP/jwt")"

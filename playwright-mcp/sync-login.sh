#!/usr/bin/env bash
# （任意）自分の Google ログイン状態を Cloud Run 上の自分のブラウザに渡す
#   手元の Chrome でログイン → Secret Manager の mcp-storage-state-<自分> に保存 → 自分のブラウザを再起動
#   ログイン状態は Cookie を含むため、ローカルには残さない（一時プロファイルを使い、終了後に削除）
set -euo pipefail
cd "$(dirname "$0")"; source ./config.sh
ME="$(me)"; SECRET="mcp-storage-state-$(user_key "$ME")"

[ -d login/node_modules ] || npm install --prefix login --no-audit --no-fund
TMP="$(mktemp -d)"; trap 'rm -rf "$TMP"' EXIT
PROFILE_DIR="$TMP/profile" node login/login.mjs "$TMP/state.json"

gcloud secrets describe "$SECRET" >/dev/null 2>&1 || \
  gcloud secrets create "$SECRET" --replication-policy automatic --labels "purpose=mcp-storage-state"
gcloud secrets versions add "$SECRET" --data-file "$TMP/state.json"
gcloud secrets add-iam-policy-binding "$SECRET" \
  --member "serviceAccount:$(run_sa)" --role roles/secretmanager.secretAccessor >/dev/null

# 自分のブラウザを終了 → 次の操作で新しいログイン状態を読み込む
curl -s -X POST -H "$(./auth-header.sh | node -pe '"Authorization: " + JSON.parse(require("fs").readFileSync(0)).Authorization')" \
  "$(cat .service_url)/view/reset" >/dev/null || true
echo "ログイン状態を保存しました（$SECRET）。次の操作から反映されます"

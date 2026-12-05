#!/usr/bin/env bash
# ユーザーを追加する: IAP 許可 + MCP 接続用サービスアカウント（本人だけがトークン発行可）
#   ./add-user.sh alice@example.com
set -euo pipefail
cd "$(dirname "$0")"; source ./config.sh
USER_EMAIL="${1:?使い方: ./add-user.sh user@example.com}"
SA="$(user_sa "$USER_EMAIL")"

gcloud services enable iamcredentials.googleapis.com iam.googleapis.com secretmanager.googleapis.com >/dev/null
gcloud iam service-accounts describe "$SA" >/dev/null 2>&1 || \
  gcloud iam service-accounts create "${SA%%@*}" --display-name "MCP client for $USER_EMAIL"
gcloud iam service-accounts add-iam-policy-binding "$SA" \
  --member "user:$USER_EMAIL" --role roles/iam.serviceAccountTokenCreator >/dev/null
for m in "user:$USER_EMAIL" "serviceAccount:$SA"; do
  gcloud iap web add-iam-policy-binding --region "$REGION" --resource-type cloud-run --service "$SERVICE" \
    --member "$m" --role roles/iap.httpsResourceAccessor >/dev/null
done
# /view/ の「ログイン情報」の保存先（本人専用）。実行 SA には読み取りとバージョン管理だけを付ける
CRED_SECRET="mcp-credentials-$(user_key "$USER_EMAIL")"
gcloud secrets describe "$CRED_SECRET" >/dev/null 2>&1 || \
  gcloud secrets create "$CRED_SECRET" --replication-policy automatic --labels "purpose=mcp-credentials" >/dev/null
for role in roles/secretmanager.secretAccessor roles/secretmanager.secretVersionManager; do
  gcloud secrets add-iam-policy-binding "$CRED_SECRET" --member "serviceAccount:$(run_sa)" --role "$role" >/dev/null
done
grep -qxF "$USER_EMAIL" "$USERS_FILE" 2>/dev/null || echo "$USER_EMAIL" >> "$USERS_FILE"
echo "追加しました: ${USER_EMAIL}（MCP 接続用 SA: ${SA}）"

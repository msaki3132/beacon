#!/usr/bin/env bash
# Playwright MCP（ユーザーごとに独立）を Cloud Run + IAP にデプロイする
#   事前: cp .env.example .env して編集 / users.txt に利用者を 1 行ずつ（./add-user.sh でも追加可）
set -euo pipefail
cd "$(dirname "$0")"; source ./config.sh
PROJECT_NUMBER="$(gcloud projects describe "$PROJECT_ID" --format 'value(projectNumber)')"

gcloud services enable run.googleapis.com cloudbuild.googleapis.com artifactregistry.googleapis.com \
  iap.googleapis.com secretmanager.googleapis.com aiplatform.googleapis.com storage.googleapis.com iamcredentials.googleapis.com

# 出力用バケット（公開不可）。Cloud Run の実行 SA だけが読み書きできる
gcloud storage buckets describe "gs://$BUCKET" >/dev/null 2>&1 || \
  gcloud storage buckets create "gs://$BUCKET" --location "$REGION" \
    --uniform-bucket-level-access --public-access-prevention
RUN_SA="$(run_sa)"
gcloud storage buckets add-iam-policy-binding "gs://$BUCKET" \
  --member "serviceAccount:$RUN_SA" --role roles/storage.objectUser >/dev/null

# イメージをビルド（--source だと既定 SA の権限問題で失敗することがあるため分けている）
IMAGE="${REGION}-docker.pkg.dev/${PROJECT_ID}/cloud-run-source-deploy/${SERVICE}:$(date +%Y%m%d%H%M%S)"
gcloud artifacts repositories describe cloud-run-source-deploy --location "$REGION" >/dev/null 2>&1 || \
  gcloud artifacts repositories create cloud-run-source-deploy --location "$REGION" --repository-format docker
gcloud builds submit --region "$REGION" --tag "$IMAGE" .

# /view/ のチャットは実行 SA で Vertex AI の Gemini を呼ぶ（API キー不要）
# プロジェクトの IAM は同時更新で競合しやすい（API 有効化直後など）ので、少し待ってやり直す
for i in 1 2 3 4 5; do
  gcloud projects add-iam-policy-binding "$PROJECT_ID" \
    --member "serviceAccount:$RUN_SA" --role roles/aiplatform.user --condition None >/dev/null && break
  [ "$i" = 5 ] && exit 1
  echo "IAM の更新が競合したので ${i}0 秒後にやり直します"; sleep "${i}0"
done

# 1 インスタンスの中でユーザーごとに MCP + Chromium を起動する（MAX_USERS 人まで）
gcloud run deploy "$SERVICE" --region "$REGION" \
  --image "$IMAGE" \
  --iap --no-allow-unauthenticated \
  --port 8080 --cpu 2 --memory 4Gi \
  --min-instances 0 --max-instances 1 --concurrency 80 \
  --no-cpu-throttling --session-affinity --timeout 3600 \
  --execution-environment gen2 \
  --add-volume "name=output,type=cloud-storage,bucket=${BUCKET},mount-options=uid=1000;gid=1000" \
  --add-volume-mount "volume=output,mount-path=/output" \
  --set-env-vars "MAX_USERS=${MAX_USERS},CHAT_MODEL=${CHAT_MODEL},GOOGLE_CLOUD_PROJECT=${PROJECT_ID},GOOGLE_CLOUD_LOCATION=${CHAT_LOCATION},IAP_AUDIENCE=/projects/${PROJECT_NUMBER}/locations/${REGION}/services/${SERVICE}" \
  --clear-secrets \
  --args "^;^${MCP_BASE_ARGS}"

# IAP → Cloud Run の呼び出しを許可（IAP サービスエージェントだけが invoker）
gcloud beta services identity create --service iap.googleapis.com >/dev/null
gcloud run services add-iam-policy-binding "$SERVICE" --region "$REGION" \
  --member "serviceAccount:service-${PROJECT_NUMBER}@gcp-sa-iap.iam.gserviceaccount.com" \
  --role roles/run.invoker >/dev/null

URL="$(gcloud run services describe "$SERVICE" --region "$REGION" --format 'value(status.url)')"
echo "$URL" > .service_url
echo "Cloud Run URL: $URL"
echo "ライブ画面: $URL/view/"

# 利用者の追加（IAP 許可 + MCP 接続用 SA）
if [ -f "$USERS_FILE" ]; then
  while read -r U; do [ -n "$U" ] && ./add-user.sh "$U"; done < "$USERS_FILE"
fi

# プロジェクトの .mcp.json に登録
ROOT="$(git rev-parse --show-toplevel)"
node - "$ROOT/.mcp.json" "$MCP_NAME" "$URL/mcp" "$(pwd)/auth-header.sh" <<'JS'
const fs = require("fs");
const [path, name, url, helper] = process.argv.slice(2);
const cfg = fs.existsSync(path) ? JSON.parse(fs.readFileSync(path, "utf8")) : {};
(cfg.mcpServers ??= {})[name] = { type: "http", url, headersHelper: helper };
fs.writeFileSync(path, JSON.stringify(cfg, null, 2) + "\n");
console.log("updated", path);
JS

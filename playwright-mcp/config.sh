# 共通設定。環境ごとの値は .env（.env.example をコピー）に書く
_here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
[ -f "$_here/.env" ] && set -a && . "$_here/.env" && set +a
: "${PROJECT_ID:?.env に PROJECT_ID を設定してください（.env.example 参照）}"
REGION="${REGION:-asia-northeast1}"
SERVICE="${SERVICE:-google-ad-operation-server}"     # Cloud Run 名（_ 不可）
MCP_NAME="${MCP_NAME:-google_ad_operation_server}"   # .mcp.json 上の名前
MAX_USERS="${MAX_USERS:-4}"
BUCKET="${BUCKET:-${PROJECT_ID}-ad-mcp-output}"      # スクショ等の出力先（/output にマウント）
CHAT_MODEL="${CHAT_MODEL:-gemini-3.8-flash}"              # /view/ のチャットで使う Gemini（Vertex AI）
CHAT_LOCATION="${CHAT_LOCATION:-global}"                 # Vertex AI のロケーション（Gemini 3 系は global）
USERS_FILE="$_here/users.txt"                        # IAP で許可するユーザー（1 行 1 件）

export CLOUDSDK_CORE_PROJECT="$PROJECT_ID" CLOUDSDK_BILLING_QUOTA_PROJECT="$PROJECT_ID" CLOUDSDK_CORE_DISABLE_PROMPTS=1

# 全ユーザー共通の MCP 引数（Cloud Run の --args 用、; 区切り）
MCP_BASE_ARGS="--viewport-size;1440,900"

# 自分（このマシンの gcloud アカウント）
me() { echo "${MCP_USER:-$(gcloud config get-value account 2>/dev/null)}"; }
# alice@example.com → alice（サーバー側の userKey と同じ規則）
user_key() { echo "${1%%@*}" | tr 'A-Z' 'a-z' | sed 's/[^a-z0-9-]/-/g' | cut -c1-40; }
# MCP 接続用のユーザー別サービスアカウント
user_sa() { echo "mcp-$(user_key "$1" | cut -c1-26)@${PROJECT_ID}.iam.gserviceaccount.com"; }

run_sa() {
  local sa
  sa="$(gcloud run services describe "$SERVICE" --region "$REGION" --format 'value(spec.template.spec.serviceAccountName)' 2>/dev/null || true)"
  [ -n "$sa" ] || sa="$(gcloud projects describe "$PROJECT_ID" --format 'value(projectNumber)')-compute@developer.gserviceaccount.com"
  echo "$sa"
}

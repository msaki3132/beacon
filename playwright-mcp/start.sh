#!/usr/bin/env bash
# 停止した Cloud Run を再開（自動スケール 0〜1 台。最初のアクセスで起動）
set -euo pipefail
cd "$(dirname "$0")"; source ./config.sh
gcloud run services update "$SERVICE" --region "$REGION" --scaling auto --min-instances 0 --max-instances 1

#!/usr/bin/env bash
# Cloud Run を停止（インスタンス 0 台に固定。設定・GCS はそのまま）
set -euo pipefail
cd "$(dirname "$0")"; source ./config.sh
gcloud run services update "$SERVICE" --region "$REGION" --scaling 0

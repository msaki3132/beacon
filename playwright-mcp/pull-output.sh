#!/usr/bin/env bash
# Cloud Run 上で作られた自分のスクショ等（GCS の <自分>/ 以下）を ./output に同期する
#   ./pull-output.sh            一度だけ同期
#   ./pull-output.sh --watch    5 秒ごとに同期し続ける
set -euo pipefail
cd "$(dirname "$0")"; source ./config.sh
SRC="gs://$BUCKET/$(user_key "$(me)")"
mkdir -p output
sync_once() { gcloud storage rsync -r "$SRC" output --quiet 2>/dev/null || true; }
if [ "${1:-}" = "--watch" ]; then
  echo "$SRC → $(pwd)/output を 5 秒ごとに同期中（Ctrl-C で終了）"
  while true; do sync_once; sleep 5; done
else
  sync_once && echo "同期しました: $(pwd)/output" && ls -t output | head
fi

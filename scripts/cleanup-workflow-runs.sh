#!/usr/bin/env bash
# 清理 30 天前的 GitHub Actions workflow run（避免 run 日志/产物占用存储配额）。
# 用法：GH_TOKEN=... bash scripts/cleanup-workflow-runs.sh [owner/repo] [days]
set -euo pipefail
REPO="${1:-FuJS534/dsh-go-purge-full}"
DAYS="${2:-30}"
CUTOFF="$(date -u -d "${DAYS} days ago" +%Y-%m-%dT%H:%M:%SZ)"
gh api --paginate "repos/${REPO}/actions/runs?per_page=100&created=<${CUTOFF}" \
  --jq '.workflow_runs[] | "\(.id)\t\(.created_at)\t\(.name)"' |
while IFS=$'\t' read -r id created name; do
  [ -n "${id}" ] || continue
  echo "delete ${id} (${created}) ${name}"
  gh api -X DELETE "repos/${REPO}/actions/runs/${id}" >/dev/null
done

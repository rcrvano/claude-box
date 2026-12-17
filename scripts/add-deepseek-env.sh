#!/usr/bin/env bash
# One-shot: add the DeepSeek provider block to .env.example of a claude-box checkout,
# commit and push. Idempotent — running it twice changes nothing the second time.
#
# Usage (on the HOST, not inside the container):
#   bash scripts/add-deepseek-env.sh [repo-folder]     # default: this script's own repo
set -euo pipefail

repo="${1:-}"
if [ -z "$repo" ]; then
  repo="$(cd "$(dirname "$(readlink -f "$0" 2>/dev/null || echo "$0")")/.." && pwd -P)"
fi
# a folder named differently (e.g. the box at :8443 lives elsewhere): take it from the container
if [ ! -f "$repo/.env.example" ]; then
  cand="$(docker inspect claude-box-web --format '{{index .Config.Labels "com.docker.compose.project.working_dir"}}' 2>/dev/null || true)"
  [ -n "$cand" ] && repo="$cand"
fi
[ -f "$repo/.env.example" ] || { echo "✗ .env.example not found under $repo (pass the folder: bash $0 /path/to/claude-box)" >&2; exit 1; }
cd "$repo"

if grep -q "api.deepseek.com" .env.example; then
  echo "Already there — nothing to do."
  exit 0
fi

cat >> .env.example <<'EOF'

# --- Model provider: DeepSeek ------------------------------------------------------------------
# Uncomment and fill in for DeepSeek (V4.1 Flash, 1M context). Works in the web chat and the
# console alike. CLAUDE_CODE_OAUTH_TOKEN above must stay EMPTY in this mode.
# ANTHROPIC_BASE_URL=https://api.deepseek.com/anthropic
# ANTHROPIC_AUTH_TOKEN=
# ANTHROPIC_MODEL=deepseek-flash[1m]
# ANTHROPIC_DEFAULT_OPUS_MODEL=deepseek-flash[1m]
# ANTHROPIC_DEFAULT_SONNET_MODEL=deepseek-flash[1m]
# ANTHROPIC_DEFAULT_HAIKU_MODEL=deepseek-flash
# CLAUDE_CODE_EFFORT_LEVEL=max
# CLAUDE_CODE_AUTO_COMPACT_WINDOW=786432
EOF

grep -q "api.deepseek.com" .env.example || { echo "✗ append failed"; exit 1; }
echo "Added the DeepSeek block to $repo/.env.example"

git add .env.example
if git commit -m "env template: DeepSeek provider block"; then
  git push origin "$(git rev-parse --abbrev-ref HEAD)" || { echo "✗ push failed — run 'git push' yourself and check auth" >&2; exit 1; }
  echo "Pushed: $(git log --oneline -1)"
else
  echo "Nothing to commit (someone already did it)."
fi

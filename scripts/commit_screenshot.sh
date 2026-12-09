#!/bin/sh
# Commit screenshots/ when the Discord post produced one.
# Container jobs run this under sh -e. dash rejects `set -o pipefail`, which
# used to abort the step with exit 2 before its error trap was installed.
# Git write-back must not fail the job: any error prints a warning and exits 0.

warn() {
  echo "::warning::Failed to save screenshot to git (Discord post is unchanged)"
  exit 0
}

set -e

export GIT_TERMINAL_PROMPT=0

if [ ! -d screenshots ]; then
  echo "No screenshot PNG to commit"
  exit 0
fi

set -- screenshots/*.png
if [ ! -e "$1" ]; then
  echo "No screenshot PNG to commit"
  exit 0
fi

git config --global --add safe.directory "${GITHUB_WORKSPACE:-$(pwd)}" || warn
git config user.name "github-actions[bot]" || warn
git config user.email "41898282+github-actions[bot]@users.noreply.github.com" || warn
git add -- "$@" || warn

if git diff --cached --quiet; then
  echo "Screenshot files unchanged"
  exit 0
fi

git commit -m "Save StockCharts screenshot $(TZ=Asia/Hong_Kong date +%F)" || warn
git push origin "HEAD:${GITHUB_REF_NAME}" || warn
exit 0

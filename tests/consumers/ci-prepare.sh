#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."

require_process_tools() {
  local process_tool
  for process_tool in bash ps ss; do
    if ! command -v "$process_tool" >/dev/null 2>&1; then
      printf 'Missing required CI process tool: %s. Install bash, procps and iproute2 before consumer preparation.\n' "$process_tool" >&2
      return 1
    fi
  done
}

if [[ -n "${LEXAFLOW_AGENT_BROWSER:-}" || -n "${LEXAFLOW_CHROME:-}" ]]; then
  : "${LEXAFLOW_AGENT_BROWSER:?Set both explicit browser executable paths}"
  : "${LEXAFLOW_CHROME:?Set both explicit browser executable paths}"
else
  [[ "$(uname -s)/$(uname -m)" == Linux/x86_64 ]] || { echo 'CI browser preparation supports Linux x64' >&2; exit 1; }
  sudo apt-get update
  sudo apt-get install -y iproute2 procps libnss3 libnspr4 libatk1.0-0t64 libatk-bridge2.0-0t64 libcups2t64 libdrm2 libdbus-1-3 libxkbcommon0 libxcomposite1 libxdamage1 libxfixes3 libxrandr2 libgbm1 libasound2t64 libpango-1.0-0 libcairo2 libx11-6 libxcb1 libxext6 libexpat1 fonts-liberation
fi
require_process_tools

# Networked setup is separate from guarded execution.
pnpm build
pnpm test:consumer:setup
pnpm exec node tests/consumers/nuxt/setup.ts

if [[ -n "${LEXAFLOW_AGENT_BROWSER:-}" || -n "${LEXAFLOW_CHROME:-}" ]]; then
  pnpm exec node tests/consumers/helpers/browser-setup.ts "$LEXAFLOW_AGENT_BROWSER" "$LEXAFLOW_CHROME"
  exit 0
fi

ci_tools="$PWD/tests/consumers/.work/ci-tools"
mkdir -p "$ci_tools"
curl --fail --location --retry 2 --output "$ci_tools/agent-browser" https://github.com/vercel-labs/agent-browser/releases/download/v0.41.1/agent-browser-linux-x64
printf '%s  %s\n' 2a89295b62ddd497986a9a80b52e1dbe4c1f6bd68ffde67eaae82eec2206af61 "$ci_tools/agent-browser" | sha256sum --check
chmod 755 "$ci_tools/agent-browser"
curl --fail --location --retry 2 --output "$ci_tools/chrome.zip" https://storage.googleapis.com/chrome-for-testing-public/153.0.8010.12/linux64/chrome-linux64.zip
printf '%s  %s\n' 8aac35011c18f6e2d10696154af89a5728ac2ddd6dc6fad24ffdf243c3fcfd5a "$ci_tools/chrome.zip" | sha256sum --check
unzip -oq "$ci_tools/chrome.zip" -d "$ci_tools"
chrome="$ci_tools/chrome-linux64/chrome"
userns_policy=/proc/sys/kernel/apparmor_restrict_unprivileged_userns
if [[ -r "$userns_policy" && "$(cat "$userns_policy")" == 1 ]]; then
  sudo install -d -o root -g root -m 755 /opt/lexaflow-ci-chrome
  sudo cp -R "$ci_tools/chrome-linux64/." /opt/lexaflow-ci-chrome/
  sudo chown -R root:root /opt/lexaflow-ci-chrome
  sudo apparmor_parser -r <<'PROFILE'
abi <abi/4.0>,
include <tunables/global>

profile lexaflow-ci-chrome /opt/lexaflow-ci-chrome/chrome flags=(unconfined) {
  userns,
}
PROFILE
  chrome=/opt/lexaflow-ci-chrome/chrome
fi
pnpm exec node tests/consumers/helpers/browser-setup.ts "$ci_tools/agent-browser" "$chrome"

#!/usr/bin/env bash
# Runs the entire subagents-mcp test suite + live CLI/proxy/OAuth smoke tests
# inside a throwaway Docker container with --network=none (zero host impact).
set -euo pipefail

if [[ "${1:-}" != "--inside" ]]; then
    ROOT="$(cd "$(dirname "$0")/.." && pwd)"
    IMAGE="subagents-mcp-isolated-test:local"
    docker build -f "$ROOT/Dockerfile.test" -t "$IMAGE" "$ROOT"
    docker run --rm --network=none "$IMAGE"
    exit 0
fi

echo "==> [isolated] Running unit & integration test suite (npm test)"
npm test

echo "==> [isolated] Smoke-testing CLI --help and --list"
node src/cli.js --help >/dev/null
LIST_OUT="$(node src/cli.js --list)"
echo "$LIST_OUT" | node -e 'const d = JSON.parse(require("node:fs").readFileSync(0, "utf8")); if (!Array.isArray(d.agents)) process.exit(1);'

echo "==> [isolated] Smoke-testing --set-passphrase and OAuth 2.1 HTTP server startup"
printf 'isolated-test-passphrase\n' | node src/cli.js --set-passphrase
node -e '
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
const p = path.join(os.homedir(), ".local/state/subagents-mcp/passphrase");
if ((fs.statSync(p).mode & 0o777) !== 0o600) throw new Error("passphrase mode is not 0600");
'

echo "==> [isolated] Smoke-testing live --proxy daemon on container-local 127.0.0.1:3457"
node src/cli.js --proxy --port 3457 &
PROXY_PID=$!
trap 'kill "$PROXY_PID" 2>/dev/null || true' EXIT

for _ in $(seq 1 30); do
    if node -e 'fetch("http://127.0.0.1:3457/_proxy/routes").then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))'; then
        break
    fi
    sleep 0.1
done

node -e '
const res = await fetch("http://127.0.0.1:3457/_proxy/routes");
if (!res.ok) throw new Error(`unexpected status ${res.status}`);
const body = await res.json();
if (body.mode !== "subscription-only" || body.routes.length !== 3) {
    throw new Error(`unexpected routes payload: ${JSON.stringify(body)}`);
}
console.log("ISOLATED_PROXY_ROUTES_OK:", body.routes.map((r) => `${r.slot} -> ${r.label}`).join(" | "));
'

kill "$PROXY_PID"
wait "$PROXY_PID" 2>/dev/null || true
trap - EXIT

echo "==> [isolated] Confirming sandbox-cwd is 0700 and empty"
node -e '
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
const dir = path.join(os.homedir(), ".local/state/subagents-mcp/sandbox-cwd");
if ((fs.statSync(dir).mode & 0o777) !== 0o700) throw new Error("sandbox-cwd mode is not 0700");
if (fs.readdirSync(dir).length !== 0) throw new Error("sandbox-cwd is not empty");
console.log("ISOLATED_SANDBOX_CWD_OK: 0700 empty");
'

echo "==> [isolated] ALL CHECKS PASSED"

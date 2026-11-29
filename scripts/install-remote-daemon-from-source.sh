#!/usr/bin/env bash

set -euo pipefail

usage() {
  cat <<'EOF'
Build and install the Paseo daemon from this checkout on a remote SSH server.

Usage:
  mise run install:remote-daemon -- <ssh-target>

The SSH target may be a host alias or user@host from ~/.ssh/config. The remote
server must already have Node.js, npm, and an npm-installed Paseo daemon.
EOF
}

if [[ "${1:-}" == "--help" || "${1:-}" == "-h" ]]; then
  usage
  exit 0
fi

if [[ $# -ne 1 ]]; then
  usage >&2
  exit 2
fi

ssh_target="$1"
if [[ "$ssh_target" == -* || ! "$ssh_target" =~ ^[A-Za-z0-9_.@:-]+$ ]]; then
  echo "Invalid SSH target: $ssh_target" >&2
  exit 2
fi

target_host="${ssh_target##*@}"
case "$target_host" in
  localhost | localhost.* | 127.0.0.1 | ::1 | "[::1]")
    echo "install:remote-daemon refuses local SSH targets." >&2
    exit 2
    ;;
esac

for command_name in node npm ssh scp; do
  if ! command -v "$command_name" >/dev/null 2>&1; then
    echo "Required command not found: $command_name" >&2
    exit 1
  fi
done

repo_root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
if [[ ! -d "$repo_root/node_modules" ]]; then
  echo "Dependencies are not installed. Run npm ci before this task." >&2
  exit 1
fi

expected_version="$(cd "$repo_root" && node -p 'require("./package.json").version')"
tmp_root="${TMPDIR:-/tmp}"
tmp_root="${tmp_root%/}"
pack_dir="$(mktemp -d "$tmp_root/paseo-remote-daemon-packs.XXXXXX")"
remote_dir=""

cleanup() {
  local exit_status=$?

  if [[ -n "$remote_dir" && "$remote_dir" == /tmp/paseo-source-install.* ]]; then
    ssh "$ssh_target" /bin/rm -rf -- "$remote_dir" >/dev/null 2>&1 || true
  fi

  if [[ -n "$pack_dir" && "$pack_dir" == "$tmp_root"/paseo-remote-daemon-packs.* ]]; then
    rm -rf -- "$pack_dir"
  fi

  return "$exit_status"
}
trap cleanup EXIT

# The package build can take hours on a loaded machine. An SSH connection multiplexed through
# a ControlMaster can die in that time, and the next ssh fails with "mux_client_request_session:
# read from master failed: Broken pipe". ssh and scp exit 255 on connection errors, so retry
# those after closing the stale master. Every remote step is safe to rerun.
ssh_attempts=3

with_ssh_retry() {
  local attempt=1
  local status
  while true; do
    "$@" && return 0
    status=$?
    if [[ "$status" -ne 255 || "$attempt" -ge "$ssh_attempts" ]]; then
      return "$status"
    fi
    echo "SSH connection to $ssh_target failed (attempt $attempt of $ssh_attempts); retrying" >&2
    ssh -O exit "$ssh_target" >/dev/null 2>&1 || true
    sleep $((attempt * 5))
    attempt=$((attempt + 1))
  done
}

ssh_remote_script() {
  local script="$1"
  shift
  ssh "$ssh_target" /bin/bash -s -- "$@" <<<"$script"
}

# A retry has to feed the script on stdin again, so remote scripts are held in variables.
run_remote_script() {
  with_ssh_retry ssh_remote_script "$@"
}

echo "Checking remote prerequisites on $ssh_target"
IFS= read -r -d '' remote_preflight_script <<'REMOTE_PREFLIGHT' || true
set -euo pipefail

load_remote_profile() {
  if [[ -r "$HOME/.profile" ]]; then
    # Non-interactive SSH does not load the account's login environment.
    # Profile scripts are not required to support the installer's nounset mode.
    # shellcheck disable=SC1090
    set +u
    source "$HOME/.profile"
    set -u
  fi
}

load_remote_profile

for command_name in node npm paseo; do
  if ! command -v "$command_name" >/dev/null 2>&1; then
    echo "Remote prerequisite not found after loading ~/.profile: $command_name" >&2
    exit 1
  fi
done

echo "Remote Node:  $(command -v node) ($(node --version))"
echo "Remote npm:   $(command -v npm) ($(npm --version))"
echo "Remote Paseo: $(command -v paseo) ($(paseo --version))"
paseo daemon status --json >/dev/null
REMOTE_PREFLIGHT
run_remote_script "$remote_preflight_script"

echo "Building Paseo $expected_version source packages"
workspaces=(
  @getpaseo/highlight
  @getpaseo/relay
  @getpaseo/protocol
  @getpaseo/client
  @getpaseo/plugin
  @getpaseo/server
  @getpaseo/cli
)

for workspace in "${workspaces[@]}"; do
  (
    cd "$repo_root"
    npm pack \
      --workspace="$workspace" \
      --pack-destination "$pack_dir"
  )
done

remote_dir="$(with_ssh_retry ssh "$ssh_target" mktemp -d /tmp/paseo-source-install.XXXXXX)"
if [[ "$remote_dir" != /tmp/paseo-source-install.* ]]; then
  echo "Remote mktemp returned an unexpected path: $remote_dir" >&2
  remote_dir=""
  exit 1
fi

echo "Transferring source packages to $ssh_target"
with_ssh_retry scp "$pack_dir"/*.tgz "$ssh_target:$remote_dir/"

echo "Installing and starting the remote Paseo daemon"
IFS= read -r -d '' remote_install_script <<'REMOTE_SCRIPT' || true
set -euo pipefail

pack_dir="$1"
expected_version="$2"

load_remote_profile() {
  if [[ -r "$HOME/.profile" ]]; then
    # shellcheck disable=SC1090
    set +u
    source "$HOME/.profile"
    set -u
  fi
}

load_remote_profile

if [[ "$pack_dir" != /tmp/paseo-source-install.* ]]; then
  echo "Unexpected remote package directory: $pack_dir" >&2
  exit 1
fi

before_status="$(paseo daemon status --json)"
daemon_home="$(printf '%s' "$before_status" | node -e '
  let input = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => { input += chunk; });
  process.stdin.on("end", () => {
    const value = JSON.parse(input).home;
    if (typeof value !== "string" || value.length === 0) process.exit(1);
    process.stdout.write(value);
  });
')"
daemon_state="$(printf '%s' "$before_status" | node -e '
  let input = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => { input += chunk; });
  process.stdin.on("end", () => {
    const status = JSON.parse(input);
    if (status.desktopManaged !== false) {
      console.error("install:remote-daemon cannot replace a desktop-managed daemon.");
      process.exit(1);
    }
    if (status.localDaemon !== "running" && status.localDaemon !== "stopped") {
      console.error(`Unexpected remote daemon state: ${status.localDaemon}`);
      process.exit(1);
    }
    if (status.localDaemon === "running" && status.connectedDaemon !== "reachable") {
      console.error("The remote daemon is running but could not be verified as reachable.");
      process.exit(1);
    }
    if (typeof status.configuredListen !== "string" || status.configuredListen.length === 0) {
      console.error("The remote daemon has no configured listen address.");
      process.exit(1);
    }
    process.stdout.write(status.localDaemon);
  });
')"

echo "Installing source packages with the remote npm prefix"
npm install -g "$pack_dir"/*.tgz
hash -r

installed_version="$(paseo --version)"
if [[ "$installed_version" != "$expected_version" ]]; then
  echo "Installed CLI version $installed_version does not match $expected_version; daemon was not started." >&2
  exit 1
fi

if [[ "$daemon_state" == "running" ]]; then
  paseo daemon stop --home "$daemon_home"
fi
PASEO_DESKTOP_MANAGED=0 paseo daemon start --home "$daemon_home"

after_status=""
for retry_delay in 0 1 2 4 8; do
  if [[ "$retry_delay" -gt 0 ]]; then
    sleep "$retry_delay"
  fi
  if after_status="$(paseo daemon status --home "$daemon_home" --json 2>/dev/null)" && \
    printf '%s' "$after_status" | node -e '
      let input = "";
      process.stdin.setEncoding("utf8");
      process.stdin.on("data", (chunk) => { input += chunk; });
      process.stdin.on("end", () => {
        const status = JSON.parse(input);
        process.exit(
          status.localDaemon === "running" &&
          status.connectedDaemon === "reachable" &&
          status.desktopManaged === false
            ? 0
            : 1,
        );
      });
    '
  then
    break
  fi
  after_status=""
done

if [[ -z "$after_status" ]]; then
  echo "The remote daemon did not become reachable after start." >&2
  exit 1
fi

printf '%s' "$after_status" | node -e '
  let input = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => { input += chunk; });
  process.stdin.on("end", () => {
    const status = JSON.parse(input);
    const expectedVersion = process.argv[1];
    if (status.daemonVersion !== expectedVersion) {
      console.error(
        `Remote daemon reported ${status.daemonVersion ?? "unknown"}; expected ${expectedVersion}.`,
      );
      process.exit(1);
    }
    console.log(
      `Remote daemon ${status.daemonVersion} is reachable at ${status.listen} (PID ${status.pid}).`,
    );
  });
' "$expected_version"
REMOTE_SCRIPT
run_remote_script "$remote_install_script" "$remote_dir" "$expected_version"

echo "Installed Paseo $expected_version on remote server $ssh_target"

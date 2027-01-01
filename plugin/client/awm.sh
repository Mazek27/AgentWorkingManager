#!/bin/sh
# Runs the plugin's native client, `awm-client <args>`, on a machine without Node (Linux, macOS, Git Bash on Windows;
# awm.ps1 is the same for PowerShell: change both). manifest.txt pins the release and the SHA-256 of each binary.
# Only `session-start` and `install` (this alone, for `awm init --hooks` sets without session-start) download. Without a
# usable binary every hook exits 0, so none blocks the session; a skill command (awm-*) exits 2: 0 would say that it did
# its work.
here=${0%/*}

off() {
  # The user sees systemMessage. $1 must need no JSON escaping.
  case $cmd in
    session-start | install) printf '{"systemMessage":"AWM hooks are off: %s"}\n' "$1" ;;
    push-gate)
      # It runs before every shell command; only a push or PR that goes unchecked is worth a message.
      case $(cat) in
        *git*push* | *gh*pr*create* | *gh*pr*merge*)
          printf '{"systemMessage":"The AWM push gate did not check this command: %s"}\n' "$1"
          ;;
      esac
      ;;
    awm-status) ;; # the statusline: always exit 0, no noise
    awm-*)
      printf 'awm: %s did not run: %s\n' "$cmd" "$1" >&2
      exit 2
      ;;
    *) printf 'awm: hooks are off: %s\n' "$1" >&2 ;;
  esac
  exit 0
}

# Checked on every start (about 2 ms), not only after the download.
verified() {
  [ -f "$1" ] || return 1
  sum=$(sha256sum <"$1" 2>/dev/null) || sum=$(shasum -a 256 <"$1" 2>/dev/null) || return 1
  [ "${sum%% *}" = "$want" ]
}

cmd=${1:-}
os=$(uname -s)
arch=$(uname -m)
ext=
case $os in
  Linux) os=linux ;;
  Darwin) os=macos ;;
  MINGW* | MSYS* | CYGWIN*) os=windows arch=x86_64 ext=.exe ;; # Windows on ARM emulates x86_64
esac
case $arch in
  amd64) arch=x86_64 ;;
  aarch64) arch=arm64 ;;
esac
file=awm-client-$os-$arch$ext

tag=
want=
while read -r a b; do
  if [ "$a" = tag ]; then tag=$b; fi
  if [ "$b" = "$file" ]; then want=$a; fi
done <"$here/manifest.txt"
[ -n "$want" ] || off "there is no AWM client for this platform ($os $arch)."

dir=${AWM_HOME:-${HOME:-}/.awm}/client/$tag
bin=$dir/$file

if ! verified "$bin"; then
  case $cmd in
    session-start | install) ;;
    *) off "the AWM client is not installed; a new Claude Code session downloads it." ;;
  esac
  command -v sha256sum >/dev/null || command -v shasum >/dev/null ||
    off "sha256sum or shasum is needed to check the AWM client."
  command -v curl >/dev/null || off "curl is needed to download the AWM client."
  tmp=
  mkdir -p "$dir" && tmp=$(mktemp "$dir/.download.XXXXXX") || off "cannot write to the AWM folder (~/.awm/client)."
  trap 'rm -f "$tmp"' EXIT
  trap 'exit 0' HUP INT TERM
  # The SessionStart hook has 20 s in all.
  curl -fsSL --proto '=https' --proto-redir '=https' --connect-timeout 4 --max-time 8 -o "$tmp" \
    "https://github.com/Mazek27/AgentWorkingManager/releases/download/$tag/$file" </dev/null ||
    off "the AWM client could not be downloaded from github.com (curl error $?). The next session tries again."
  verified "$tmp" || off "the downloaded AWM client does not match its pinned checksum, so it was not run."
  # Atomic; on Windows it fails while a parallel session runs the same, already verified file.
  chmod 755 "$tmp" && mv -f "$tmp" "$bin" || verified "$bin" || off "cannot write to the AWM folder (~/.awm/client)."
  rm -f "$tmp"
  trap - EXIT HUP INT TERM
fi

[ "$cmd" != install ] || exit 0
# The binary is outside the plugin; skills and the statusline run without this variable.
# The marker keeps a root set here out of the commands that awm-test and awm-gate run.
if [ -z "${CLAUDE_PLUGIN_ROOT:-}" ]; then
  CLAUDE_PLUGIN_ROOT=$(cd "$here/.." && pwd)
  export AWM_OWN_PLUGIN_ROOT="$CLAUDE_PLUGIN_ROOT"
fi
export CLAUDE_PLUGIN_ROOT
exec "$bin" "$@"

#!/bin/sh
# Installs one release of the daemon (run over ssh by client/client.mjs, from inside
# ~/.iro-coding/releases/r<time>/). Running daemons are not touched: each keeps its own release until it
# hands its sessions over and exits.
set -e
REL=$(cd "$(dirname "$0")" && pwd)
ROOT=$(cd "$REL/../.." && pwd)
cd "$REL"
# A failed install leaves nothing behind: its release folder holds a copy of every package (~300 MB), and a
# failed update is tried again, and again. (Only a release folder: never a checkout's server/.) Quietly: the
# client shows the last line, which must say why the install failed. On an NFS home rm can fail ("Directory
# not empty": files still held open); what is left is moved aside, and the daemon removes it later.
trap 'status=$?; case "$REL" in "$ROOT"/releases/r[0-9]*) [ $status -eq 0 ] || { cd "$ROOT" && { rm -rf "$REL" 2>/dev/null || mv "$REL" "$ROOT/releases/failed-${REL##*/}" 2>/dev/null; }; };; esac' EXIT
# The node that will run the daemon must be 18 or newer (the Agent SDK's minimum; an older one can't
# even parse daemon.mjs). The client shows the last line of a failed install, so that line says why.
NODE=${IRO_NODE:-node}
if ! command -v "$NODE" >/dev/null 2>&1; then
  echo "no Node on this host (\"$NODE\" is not on the login shell's PATH): install Node 18 or newer, or pass --remote-node /path/to/node" >&2; exit 1
fi
if ! "$NODE" -e 'process.exit(Number(process.versions.node.split(".")[0]) < 18 ? 1 : 0)'; then
  echo "this host's Node is $("$NODE" --version) ($(command -v "$NODE")), IroWell needs 18 or newer: install a newer one, or pass --remote-node /path/to/node" >&2; exit 1
fi
# A node named by --remote-node (one the login shell's PATH may not have: set up in .bashrc only, say): its
# folder first on PATH, so npm (the one beside it) runs under it. With the default, PATH stays as it is.
if [ "$NODE" != node ]; then
  PATH="$(dirname "$(command -v "$NODE")"):$PATH"
  export PATH
fi
packages() {
  npm install --omit=dev --no-audit --no-fund # (an engine's packages are optional: npm goes on without them where they fail)
  # The newest of the packages that are engines' runtimes (Claude Code's: the Agent SDK): they don't update themselves.
  # Offline, keep the pinned ones.
  latest=$("$NODE" daemon.mjs --engine-packages | sed 's/$/@latest/' | tr '\n' ' ' | sed 's/ $//') || latest=''
  if [ -n "$latest" ]; then
    # shellcheck disable=SC2086 # (one word a package)
    npm install --omit=dev --no-audit --no-fund --save-optional $latest || echo "could not fetch the newest engine packages ($latest); keeping the pinned ones" >&2
  fi
}
# Start from the packages of the release in use: npm then only fetches what changed.
if [ ! -e node_modules ] && [ -d "$ROOT/current/node_modules" ]; then cp -R "$ROOT/current/node_modules" ./node_modules; fi
packages
# The engines that come in these packages must run. Claude Code's ~250 MB binary can come out of a copy damaged with
# no error from cp or npm (on an NFS home, 4 MB of one came out as zeros, and every session then failed), and npm,
# which only compares version numbers, would never fetch it again. So a release whose packaged engine doesn't run
# gets its packages again from scratch, and if it still doesn't run, the install fails with why. (One whose packages
# npm skipped is no engine here at all, and isn't checked.)
if ! "$NODE" daemon.mjs --check-packages; then
  echo "fetching the packages again" >&2
  rm -rf node_modules
  packages
  "$NODE" daemon.mjs --check-packages
fi
# The runtimes of engines that install their own, this release's version where one was installed before (offline,
# say: the account panel offers it again). One that can't is said; the others remain available.
IRO_DIR="$ROOT" "$NODE" daemon.mjs --prepare-engines || :
# The release new daemons start from (`current`) and the attach.mjs clients run: this one, on a host that
# has none yet (a fresh install). An update becomes them once its daemon has taken over (daemon.mjs,
# makeCurrent): a release only prepared, perhaps never switched to, must not be what a daemon started after
# a reboot, a crash or an idle exit runs.
if [ ! -e "$ROOT/current/daemon.mjs" ] || [ ! -e "$ROOT/attach.mjs" ]; then
  ln -sfn "releases/$(basename "$REL")" "$ROOT/current"
  cp attach.mjs "$ROOT/attach.mjs.tmp" && mv -f "$ROOT/attach.mjs.tmp" "$ROOT/attach.mjs"
fi

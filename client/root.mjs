// Which folder holds IroWell's state on a machine: ~/.iro-coding. Where machines share their home over the network (NFS,
// as a lab's do), each of them has ~/.iro-coding/hosts/<name>, with its own daemon, releases and sessions: to IroWell they
// are different machines. (A daemon's socket and pids mean nothing on another machine, so one folder can't serve two.)
// All that is beside hosts/ then is `machine`, the id of the home (server/daemon.mjs, MACHINE_FILE).
import { execFileSync } from 'node:child_process';

// For any POSIX sh, in one line; it leaves the folder in $IRO_ROOT, exported: attach.mjs, the daemon and what the
// daemon starts read it (after IRO_DIR). Only on a network filesystem does the machine's name count: a laptop's
// changes with the network it is on, a container's at every start. (A folder hosts/<name> that is there is used anyway.)
const FIND = [
  'R="$HOME/.iro-coding"; N=$(uname -n); H="$R/hosts/$N"; M="$R/hosts/.moving-$N";',
  'if [ -d "$H" ]; then R="$H"; else',
  'case "$(stat -f -c %T "$R" 2>/dev/null || stat -f -c %T "$HOME" 2>/dev/null)" in nfs*|cifs|smb*|afs|lustre|gpfs|ceph|beegfs|fhgfs|panfs|fuse)',
  // State from before hosts/ lies in ~/.iro-coding itself. It is the machine's whose daemon ran there last (daemon.host; a
  // daemon that stops takes that away, so the name is kept in `host` until the state has moved; none: whoever comes first).
  'if [ -e "$R/attach.mjs" ] || [ -e "$R/daemon.log" ] || [ -d "$M" ]; then',
  'if [ ! -s "$R/host" ]; then O=$(sed -n \'s/.*"host":"\\([^"]*\\)".*/\\1/p\' "$R/daemon.host" 2>/dev/null); (set -C; echo "${O:-$N}" > "$R/host") 2>/dev/null; fi;',
  'O=$(cat "$R/host" 2>/dev/null);',
  'if [ "${O:-$N}" = "$N" ]; then',
  // It moves once no daemon runs from it; until then that machine goes on there. (By its releases, a retiring one too; or
  // by the lock.) Entry by entry into a folder beside, named hosts/<name> at the end: cut short, the
  // next one to come goes on with it; two at once move what each finds.
  'D=$(cd -P "$R" && pwd -P); L=$(cat "$R/daemon.lock" 2>/dev/null); P=$(ps -u "$(id -u)" -o args= 2>/dev/null); kill -0 "${L:-x}" 2>/dev/null && P="$D/releases//daemon.mjs";',
  'case "$P" in *"$D/releases/"*/daemon.mjs*) H="$R";; *)',
  '(umask 077; mkdir -p "$M"; for f in "$R"/* "$R"/.[!.]*; do case "$f" in "$R/hosts"|"$R/machine"|"$R/host"|"$R/daemon.host"|"$R/daemon.lock"|*.sock) ;; *) [ ! -e "$f" ] && [ ! -h "$f" ] || mv "$f" "$M/";; esac; done; if [ -d "$H" ]; then rmdir "$M"; else mv "$M" "$H"; fi && rm -f "$R/host" "$R/daemon.host" "$R/daemon.lock" "$R"/*.sock) >/dev/null 2>&1;;',
  'esac; fi; fi; R="$H";;',
  'esac; fi; export IRO_ROOT="$R"',
].join(' ');

// `s` as one word for a shell, nothing in it expanded: as it is when nothing in it needs quotes, else single-quoted
// ('"'"' for a quote rather than '\'': fish reads a backslash inside single quotes too).
export const shq = (s) => (/^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'"'"'`)}'`);

// The ssh command that runs the sh `script` on a host with its folder in $IRO_ROOT, whatever the login shell is.
export const onHost = (script) => `exec sh -c ${shq(`${FIND}; ${script}`)}`;

// This machine's folder. (Windows has no sh: ~/.iro-coding.)
export function ownRoot(dflt) {
  if (process.platform === 'win32') return dflt;
  try { return execFileSync('sh', ['-c', `${FIND}; printf %s "$IRO_ROOT"`], { encoding: 'utf8', timeout: 10000, stdio: ['ignore', 'pipe', 'ignore'] }) || dflt; } catch { return dflt; }
}

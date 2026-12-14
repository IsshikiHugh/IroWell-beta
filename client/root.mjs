// Which folder holds IroWell's state on a machine: ~/.iro-coding, except on machines that share their home over the
// network (NFS, as a lab's do). There it belongs to one of them, the first to have used it (its name is in
// ~/.iro-coding/host), and every other one has a folder of its own in it, ~/.iro-coding/hosts/<name>, with its own
// daemon, releases and sessions. (A daemon's socket and pids mean nothing on another machine, so one folder can't
// serve two.) A machine keeps its folder once it has one.
import { execFileSync } from 'node:child_process';

// For any POSIX sh, in one line; it leaves the folder in $IRO_ROOT, exported: attach.mjs, the daemon and what the
// daemon starts read it (after IRO_DIR). Only on a network filesystem does the machine's name count: a laptop's
// changes with the network it is on, a container's at every start, and their folder stays theirs.
// (daemon.host: where a daemon from before this says it runs.)
const FIND = [
  'R="$HOME/.iro-coding"; N=$(uname -n);',
  'if [ -d "$R/hosts/$N" ]; then R="$R/hosts/$N"; else',
  'case "$(stat -f -c %T "$R" 2>/dev/null || stat -f -c %T "$HOME" 2>/dev/null)" in nfs*|cifs|smb*|afs|lustre|gpfs|ceph|beegfs|fhgfs|panfs|fuse)',
  'if [ ! -s "$R/host" ]; then O=$(sed -n \'s/.*"host":"\\([^"]*\\)".*/\\1/p\' "$R/daemon.host" 2>/dev/null); (umask 077; mkdir -p "$R"; set -C; echo "${O:-$N}" > "$R/host") 2>/dev/null; fi;',
  'O=$(cat "$R/host" 2>/dev/null); [ "${O:-$N}" = "$N" ] || R="$R/hosts/$N";;',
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

// Workspace opt-in gate — decides whether a folder is a mySecond workspace.
//
// WHY THIS EXISTS. The pm-os plugin's hooks (SessionStart `mysecond sync`,
// PostToolUse `artifact-sync`, Stop `push`, `emit-event`) fire in EVERY Claude
// Code project once the plugin is installed at user scope, and since v1.12.0
// the machine-wide `~/.mysecond/credentials` file hands every folder a valid
// token. Together that let `mysecond sync` run in unrelated projects (e.g. a
// side project's repo): it pulled mySecond context/ files over the folder's
// own files, edited its CLAUDE.md, wrote .claude/settings.json and
// sync-state.json, and pushed the folder's context/ files UP to mySecond.
//
// THE RULE. A folder is a mySecond workspace only after an explicit opt-in:
// `mysecond init` or `mysecond link` run in that folder (the plugin's /mysecond
// login flow never runs init, so it runs link after asking the user). Both
// record the folder in the user's home folder (`linked.json`, below) and write
// `.claude/mysecond-workspace.json` in the folder as a visible note.
//
// The folder's own files are never enough: a folder can come from someone else,
// with the note already in it. The home record is what counts.
// Every sync/push/event path checks this first and does nothing — no reads of
// workspace files, no writes, no network — anywhere else.
//
// Folders that already synced before this gate existed keep syncing, so no
// customer's workspace goes quiet on upgrade. That covers:
//   - `init` installs: `customerSlug` (step 4) or a non-empty
//     `initCompletedSteps` ledger in `.claude/sync-state.json`;
//   - plugin `/mysecond` installs, which never run init: a completed pull
//     (`lastSyncedAt`, written only at the end of a successful full sync —
//     never by `push` or `artifact-sync`). Since the gate, a full sync only
//     ever runs in an opted-in folder, so this can't grandfather new folders.
// Both also need a trace of an earlier sync in the home folder (`credentials` or
// `install-state.json` under ~/.mysecond/projects/<hash>/), and so does a marker
// written before `linked.json` existed. On first sight `sync` records the folder,
// making the opt-in explicit. Folders the OLD ungated sync polluted look the
// same, so `mysecond unlink` writes an opted-out marker, which always wins.
// The home directory never counts without an explicit `link`/`init`.

import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, posix, resolve } from 'node:path';

import { atomicWriteFile } from './atomic-write.js';
import { getProjectScopedCredsDir } from './creds-path.js';
import { leavesProject, projectPaths } from './files.js';

export const WORKSPACE_MARKER_REL = join('.claude', 'mysecond-workspace.json');

export function workspaceMarkerPath(rootDir: string): string {
  return join(rootDir, WORKSPACE_MARKER_REL);
}

type MarkerState = 'absent' | 'linked' | 'opted-out';

function readMarker(rootDir: string): MarkerState {
  const path = workspaceMarkerPath(rootDir);
  if (!existsSync(path)) return 'absent';
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as { opted_out?: unknown };
    return parsed.opted_out === true ? 'opted-out' : 'linked';
  } catch {
    // Present but unreadable: someone put it there on purpose. Treat as linked
    // (the conservative read for an explicit file is "they meant to opt in").
    return 'linked';
  }
}

// The folder's real path, so a symlink and its target are one workspace.
function realRoot(rootDir: string): string {
  try {
    return realpathSync.native(rootDir);
  } catch {
    return resolve(rootDir);
  }
}

// Also true for a symlink to the home folder.
function isHomeDir(dir: string): boolean {
  return resolve(dir) === resolve(homedir()) || realRoot(dir) === realRoot(homedir());
}

/** `~/.mysecond/projects/<hash>/linked.json`: the opt-in record that counts. */
export function linkRecordPath(rootDir: string): string {
  return join(getProjectScopedCredsDir(realRoot(rootDir)), 'linked.json');
}

function hasLinkRecord(rootDir: string): boolean {
  try {
    const parsed = JSON.parse(readFileSync(linkRecordPath(rootDir), 'utf8')) as { folder?: unknown };
    return parsed.folder === realRoot(rootDir);
  } catch {
    return false;
  }
}

function writeLinkRecord(rootDir: string, linkedBy: string): void {
  if (hasLinkRecord(rootDir)) return;
  const path = linkRecordPath(rootDir);
  mkdirSync(dirname(path), { recursive: true });
  atomicWriteFile(
    path,
    JSON.stringify(
      { schema_version: 1, folder: realRoot(rootDir), linkedAt: new Date().toISOString(), linkedBy },
      null,
      2
    ) + '\n',
    { mode: 0o600 }
  );
}

// Every spelling an earlier version may have hashed for this folder. They hashed
// the path exactly as given, so a trailing slash, or on Windows forward slashes
// or another drive-letter case, gave the same folder a different hash.
export function earlierPathSpellings(rootDir: string, platform: string = process.platform): string[] {
  const bases = [rootDir, resolve(rootDir), realRoot(rootDir)];
  const out = new Set<string>();
  for (const base of bases) {
    const bare = base.length > 1 ? base.replace(/[\\/]+$/, '') : base;
    const slashed =
      platform === 'win32'
        ? [bare, bare.replace(/\//g, '\\'), bare.replace(/\\/g, '/')]
        : [bare];
    for (const path of slashed) {
      const cased =
        platform === 'win32' && /^[a-z]:/i.test(path)
          ? [path, path[0]!.toUpperCase() + path.slice(1), path[0]!.toLowerCase() + path.slice(1)]
          : [path];
      for (const c of cased) {
        out.add(c);
        out.add(`${c}/`);
        if (platform === 'win32') out.add(`${c}\\`);
      }
    }
    out.add(base);
  }
  return [...out];
}

// An earlier version already installed or synced this folder on this computer.
function hasHomeEvidence(rootDir: string): boolean {
  return earlierPathSpellings(rootDir).some((dir) =>
    ['install-state.json', 'credentials'].some((name) =>
      existsSync(join(getProjectScopedCredsDir(dir), name))
    )
  );
}

// Evidence that this folder synced before the marker existed (see header).
// Reads the raw file (not readSyncState) so absent fields stay absent.
function hasLegacyEvidence(rootDir: string): boolean {
  if (isHomeDir(rootDir)) return false;
  try {
    const raw = readFileSync(projectPaths(rootDir).syncStatePath, 'utf8');
    const parsed = JSON.parse(raw) as {
      customerSlug?: unknown;
      initCompletedSteps?: unknown;
      lastSyncedAt?: unknown;
    };
    if (typeof parsed.customerSlug === 'string' && parsed.customerSlug.length > 0) {
      return true;
    }
    if (Array.isArray(parsed.initCompletedSteps) && parsed.initCompletedSteps.length > 0) {
      return true;
    }
    if (typeof parsed.lastSyncedAt === 'string' && parsed.lastSyncedAt.length > 0) {
      return true;
    }
  } catch {
    // Missing / unreadable / corrupt → no evidence.
  }
  return false;
}

/** `.claude` is a link to somewhere outside the folder, so nothing may be written there. */
export function claudeDirLeavesProject(rootDir: string): boolean {
  return leavesProject(rootDir, join(rootDir, '.claude'));
}

const SYNCED_DIRS = ['context', 'work', 'workflows', '.claude/skills', '.claude/agents', '.claude/workflows'];

/** One line for folders sync skips because they link outside the project, or null. */
export function linkedOutsideNotice(rootDir: string): string | null {
  const dirs = claudeDirLeavesProject(rootDir)
    ? ['.claude']
    : SYNCED_DIRS.filter((d) => leavesProject(rootDir, join(rootDir, d)));
  if (dirs.length === 0) return null;
  const what = dirs[0] === '.claude' ? 'nothing in this folder is synced' : 'mySecond skips what is in it';
  return `mysecond: ${dirs.join(', ')} links to a place outside this folder, so ${what}. To sync it, replace the link with a real folder.\n`;
}

/**
 * True only when `rootDir` says it is a workspace (a marker or legacy sync state)
 * and this computer agrees (a link record, or an earlier sync in the home folder).
 * An opted-out marker always wins.
 */
export function isMysecondWorkspace(rootDir: string): boolean {
  // Never the home folder, even with a marker (see isForbiddenProjectDir).
  if (isHomeDir(rootDir)) return false;
  if (claudeDirLeavesProject(rootDir)) return false;
  const marker = readMarker(rootDir);
  if (marker === 'opted-out') return false;
  // The folder must still say so itself: a new folder made at an old
  // workspace's path isn't one.
  if (marker !== 'linked' && !hasLegacyEvidence(rootDir)) return false;
  return hasLinkRecord(rootDir) || hasHomeEvidence(rootDir);
}

/**
 * The folder says it is a mySecond workspace, but it was never linked on this
 * computer: copied from another machine, moved, or made by someone else.
 */
export function claimsLinkFromElsewhere(rootDir: string): boolean {
  if (isHomeDir(rootDir) || claudeDirLeavesProject(rootDir) || isMysecondWorkspace(rootDir)) return false;
  return claimsMysecond(rootDir);
}

/**
 * Record a folder that qualified through older state only, so its opt-in is
 * explicit from now on. Best-effort. Called by `sync` once it has decided to run.
 */
export function migrateLegacyWorkspace(rootDir: string, version: string): void {
  try {
    writeLinkRecord(rootDir, `migrated (synced before cli ${version})`);
    if (readMarker(rootDir) !== 'absent') return;
    writeMarker(rootDir, {
      schema_version: 1,
      linkedAt: new Date().toISOString(),
      linkedBy: `migrated (synced before cli ${version})`,
      note: MARKER_NOTE,
    });
  } catch {
    // Legacy evidence keeps counting, so a failed write changes nothing.
  }
}

/** The folder carries a mySecond marker or earlier sync state. */
export function claimsMysecond(rootDir: string): boolean {
  const marker = readMarker(rootDir);
  return marker === 'linked' || (marker === 'absent' && hasLegacyEvidence(rootDir));
}

/** `mysecond unlink`: stop mySecond syncing this folder, even with legacy state. */
export function unlinkMysecondWorkspace(rootDir: string, version: string): void {
  writeMarker(rootDir, {
    schema_version: 1,
    opted_out: true,
    unlinkedAt: new Date().toISOString(),
    unlinkedBy: `mysecond unlink (cli ${version})`,
    note: 'mySecond will not sync this folder. Run `mysecond link` here to turn sync back on.',
  });
  rmSync(linkRecordPath(rootDir), { force: true });
}

const MARKER_NOTE =
  'This folder opted in to mySecond sync. Run `mysecond unlink` here to stop it.';

function writeMarker(rootDir: string, body: Record<string, unknown>): void {
  const path = workspaceMarkerPath(rootDir);
  if (claudeDirLeavesProject(rootDir)) throw new Error('.claude links to a place outside this folder');
  mkdirSync(dirname(path), { recursive: true });
  atomicWriteFile(path, JSON.stringify(body, null, 2) + '\n');
}

/**
 * Walk up from `startDir` to the filesystem root; returns the first opted-in
 * workspace root, or null. Used by hooks that receive a tool's cwd, which may
 * be a subfolder of the workspace.
 */
export function findMysecondWorkspace(startDir: string): string | null {
  let dir = resolve(startDir);
  for (;;) {
    if (isMysecondWorkspace(dir)) return dir;
    // An opted-out folder stops the walk: `mysecond unlink` in a subfolder
    // wins over a linked parent.
    if (readMarker(dir) === 'opted-out') return null;
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/**
 * Record the explicit opt-in. Called by `mysecond init` and `mysecond link`. Idempotent:
 * keeps the original `linkedAt` when the marker already exists.
 */
export function markMysecondWorkspace(
  rootDir: string,
  version: string,
  via: 'init' | 'link' = 'init'
): void {
  writeLinkRecord(rootDir, `mysecond ${via} (cli ${version})`);
  if (readMarker(rootDir) === 'linked') return;
  writeMarker(rootDir, {
    schema_version: 1,
    linkedAt: new Date().toISOString(),
    linkedBy: `mysecond ${via} (cli ${version})`,
    note: MARKER_NOTE,
  });
}

export const NOT_A_WORKSPACE_MESSAGE =
  "mysecond: this folder isn't a mySecond workspace, so nothing was synced.\n" +
  '  To use mySecond here, run `mysecond link` (or `npx @mysecond/cli link`) in this folder.\n';

export const LINKED_ELSEWHERE_MESSAGE =
  "mysecond: this folder has mySecond's link file, but this computer has no record of linking it, so nothing was synced.\n" +
  '  If it is your own mySecond folder, run `npx -y @mysecond/cli@latest link` in it.\n' +
  '  If someone else sent it, run `npx -y @mysecond/cli@latest unlink` in it to stop this message.\n';

/**
 * Paths the server may NEVER write or delete through the context-file channel,
 * whatever it returns. CLAUDE.md is owned by the customer (sync only edits
 * the mySecond-marked blocks inside it); settings/env files carry hooks and
 * secrets. Compared on the POSIX, case-folded path.
 */
export function isProtectedSyncPath(filePath: string): boolean {
  // Normalize the way safePath does before writing, so `.claude//settings.json`
  // or `.claude/./settings.json` can't slip past the checks below.
  const p = posix
    .normalize(filePath.replace(/\\/g, '/'))
    .replace(/^(\.\/)+/, '')
    .replace(/\/+$/, '')
    .toLowerCase();
  // Windows drops trailing dots and spaces from names (`CLAUDE.md.` is CLAUDE.md).
  const segments = p.split('/').map((seg) => (seg === '.' || seg === '..' ? seg : seg.replace(/[. ]+$/, '')));
  const base = segments[segments.length - 1] ?? p;
  if (base === 'claude.md' || base === 'claude.local.md' || base === 'agents.md') return true;
  if (base === '.env' || base.startsWith('.env.')) return true;
  if (base === '.mcp.json') return true;
  if (segments[0] === '.claude' && (segments[1] ?? '').startsWith('settings')) return true;
  const rel = segments.join('/');
  if (rel === '.claude/sync-state.json' || rel === '.claude/mysecond-workspace.json') return true;
  return false;
}

const SYNCED_TOP_DIRS = new Set([
  'context', 'work', 'workflows', 'decisions', 'specs', 'discovery', 'strategy',
  'launch', 'launches', 'analytics', 'artifacts',
]);
const AGENT_FILE_NAMES = new Set(['claude.md', 'claude.local.md', 'agents.md']);
const MAX_SYNC_PATH_LENGTH = 1024;

/**
 * Whether a team file from the server may be written or deleted here: markdown
 * only, in the folders mySecond uses. Same rules as the app's own check. Stock
 * files (base_*) come from mySecond itself and don't go through this.
 */
export function isAllowedTeamFile(filePath: string, platform: NodeJS.Platform = process.platform): boolean {
  const path = filePath.replace(/\\/g, '/').normalize('NFKC');
  if (path.length === 0 || path.length > MAX_SYNC_PATH_LENGTH) return false;
  // Fine on Mac and Linux ("Q3: plan.md"); on Windows it names a hidden stream.
  if (platform === 'win32' && path.includes(':')) return false;
  if (/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(path)) return false;
  // NFKC can turn a look-alike into a real backslash.
  if (path.includes('\\')) return false;
  if (!path.toLowerCase().endsWith('.md')) return false;

  const inClaude = /^\.claude\/(skills|agents|workflows)\//.test(path);
  const parts = path.split('/');
  const rest = inClaude ? parts.slice(1) : parts;
  if (!rest.every((p) => p !== '' && !p.startsWith('.') && !/^\s|[\s.]$/.test(p))) return false;
  if (inClaude) return true;
  return (
    rest.length > 1 &&
    SYNCED_TOP_DIRS.has((rest[0] ?? '').toLowerCase()) &&
    !AGENT_FILE_NAMES.has((rest[rest.length - 1] ?? '').toLowerCase())
  );
}

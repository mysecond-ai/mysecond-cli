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
// write `.claude/mysecond-workspace.json`.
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
// On first sight such a folder gets the marker written (`linkedBy: migrated`),
// making the opt-in explicit. Folders the OLD ungated sync polluted look the
// same, so `mysecond unlink` writes an opted-out marker, which always wins.
// The home directory never counts without an explicit `link`/`init`.

import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, posix, resolve } from 'node:path';

import { atomicWriteFile } from './atomic-write.js';
import { projectPaths } from './files.js';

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

// Evidence that this folder synced before the marker existed (see header).
// Reads the raw file (not readSyncState) so absent fields stay absent.
function hasLegacyEvidence(rootDir: string): boolean {
  if (resolve(rootDir) === resolve(homedir())) return false;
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

/**
 * True only when `rootDir` itself has opted in: a linked marker, or (with no
 * marker at all) legacy sync state. An opted-out marker always wins.
 */
export function isMysecondWorkspace(rootDir: string): boolean {
  // Never the home folder, even with a marker (see isForbiddenProjectDir).
  if (resolve(rootDir) === resolve(homedir())) return false;
  const marker = readMarker(rootDir);
  if (marker !== 'absent') return marker === 'linked';
  return hasLegacyEvidence(rootDir);
}

/**
 * Write the marker for a folder that qualified through legacy state only, so
 * its opt-in is explicit from now on. Best-effort; no-op when any marker
 * exists. Called by `sync` once it has decided to run.
 */
export function migrateLegacyWorkspace(rootDir: string, version: string): void {
  if (readMarker(rootDir) !== 'absent') return;
  try {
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

/** `mysecond unlink`: stop mySecond syncing this folder, even with legacy state. */
export function unlinkMysecondWorkspace(rootDir: string, version: string): void {
  writeMarker(rootDir, {
    schema_version: 1,
    opted_out: true,
    unlinkedAt: new Date().toISOString(),
    unlinkedBy: `mysecond unlink (cli ${version})`,
    note: 'mySecond will not sync this folder. Run `mysecond link` here to turn sync back on.',
  });
}

const MARKER_NOTE =
  'This folder opted in to mySecond sync. Run `mysecond unlink` here to stop it.';

function writeMarker(rootDir: string, body: Record<string, unknown>): void {
  const path = workspaceMarkerPath(rootDir);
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

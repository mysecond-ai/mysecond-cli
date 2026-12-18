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
// Legacy installs (init ran before this marker existed) are recognized by the
// fields only `mysecond init` ever writes into `.claude/sync-state.json`:
// `customerSlug` (step 4) or a non-empty `initCompletedSteps` ledger. A
// sync-state.json written by the old, ungated `mysecond sync` in a stray
// folder has neither, so it does NOT count as an opt-in.

import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

import { atomicWriteFile } from './atomic-write.js';
import { projectPaths } from './files.js';

export const WORKSPACE_MARKER_REL = join('.claude', 'mysecond-workspace.json');

export function workspaceMarkerPath(rootDir: string): string {
  return join(rootDir, WORKSPACE_MARKER_REL);
}

function hasMarker(rootDir: string): boolean {
  return existsSync(workspaceMarkerPath(rootDir));
}

// Evidence that `mysecond init` ran here before the marker existed. Reads the
// raw file (not readSyncState) so absent fields stay absent.
function hasLegacyInitEvidence(rootDir: string): boolean {
  try {
    const raw = readFileSync(projectPaths(rootDir).syncStatePath, 'utf8');
    const parsed = JSON.parse(raw) as {
      customerSlug?: unknown;
      initCompletedSteps?: unknown;
    };
    if (typeof parsed.customerSlug === 'string' && parsed.customerSlug.length > 0) {
      return true;
    }
    if (Array.isArray(parsed.initCompletedSteps) && parsed.initCompletedSteps.length > 0) {
      return true;
    }
  } catch {
    // Missing / unreadable / corrupt → no evidence.
  }
  return false;
}

/** True only when `rootDir` itself has opted in (marker or legacy init state). */
export function isMysecondWorkspace(rootDir: string): boolean {
  return hasMarker(rootDir) || hasLegacyInitEvidence(rootDir);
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
  const path = workspaceMarkerPath(rootDir);
  if (existsSync(path)) return;
  const body = {
    schema_version: 1,
    linkedAt: new Date().toISOString(),
    linkedBy: `mysecond ${via} (cli ${version})`,
    note: 'This folder opted in to mySecond sync. Delete this file to stop mySecond from syncing here.',
  };
  mkdirSync(dirname(path), { recursive: true });
  atomicWriteFile(path, JSON.stringify(body, null, 2) + '\n');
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
  const p = filePath.replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase();
  const base = p.split('/').pop() ?? p;
  if (base === 'claude.md' || base === 'claude.local.md' || base === 'agents.md') return true;
  if (base === '.env' || base.startsWith('.env.')) return true;
  if (base === '.mcp.json') return true;
  if (p.startsWith('.claude/settings')) return true;
  if (p === '.claude/sync-state.json' || p === '.claude/mysecond-workspace.json') return true;
  return false;
}

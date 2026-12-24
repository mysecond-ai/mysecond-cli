// File utilities — sha256, safe path resolution, atomic-style local I/O.

import { createHash } from 'node:crypto';
import {
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, join, normalize, relative, resolve, sep } from 'node:path';

export function sha256(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex');
}

export function shortHash(content: string): string {
  return sha256(content).slice(0, 12);
}

// safePath — resolve a relative path under baseDir, refusing path traversal,
// absolute paths, and any resolved location that escapes baseDir. Threat model:
// a compromised server returning "../../etc/passwd" or "/etc/passwd" would
// otherwise let writeLocalFile clobber arbitrary files.
export function safePath(baseDir: string, filePath: string): string | null {
  const normalized = normalize(filePath);
  if (isAbsolute(normalized) || normalized.startsWith('..') || normalized.includes('/../')) {
    return null;
  }
  const resolved = resolve(baseDir, normalized);
  const rel = relative(baseDir, resolved);
  if (rel.startsWith('..') || isAbsolute(rel)) {
    return null;
  }
  return resolved;
}

// True when `path` really lives outside `rootDir` because it, or a folder on the
// way to it, is a link. safePath only compares names, so without this a project
// folder that ships such a link could have sync write, read or upload files
// elsewhere on the computer. Links that stay inside the project are fine. A path
// that doesn't exist yet is judged by its nearest existing parent; a link whose
// target is missing counts as outside, because writing to it creates the target.
export function leavesProject(rootDir: string, path: string): boolean {
  let realRoot: string;
  try {
    realRoot = realpathSync.native(rootDir);
  } catch {
    return false; // no project folder yet, so nothing in it can be a link
  }
  let current = resolve(path);
  for (;;) {
    try {
      lstatSync(current);
      break;
    } catch {
      const parent = dirname(current);
      if (parent === current) return true;
      current = parent;
    }
  }
  try {
    const rel = relative(realRoot, realpathSync.native(current));
    return rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel);
  } catch {
    return true;
  }
}

// Project-relative path in POSIX form — the wire/state contract. The server's
// file_path validators, sync-state keys, and the customs classifiers are all
// forward-slash-only (payload.ts regexes; sync.ts state keys), and POSIX
// teammates must see identical keys for the same file. On win32,
// path.relative() emits backslashes — the single root cause behind all 37
// win32 product-class test failures (2026-07 triage): the realtime hook
// dropped every write, the customs sweep returned [], and any backslash
// file_path that DID push would fork server rows against mac teammates.
// split(sep) is a no-op on POSIX. Local path RESOLUTION stays native —
// safePath/normalize accept '/' on every platform.
export function toPosixRel(rootDir: string, fullPath: string): string {
  return relative(rootDir, fullPath).split(sep).join('/');
}

// Convert an absolute path back to a project-relative one if it lives inside
// rootDir. Returns null for paths outside the project tree, or for relative
// inputs that aren't already within a recognized project layout. The return
// is ALWAYS POSIX-form (see toPosixRel — it feeds wire file_paths and
// sync-state keys via the realtime hook); relative inputs are normalized the
// same way since a win32 hook hands us backslash paths.
export function relativeFromRoot(rootDir: string, filePath: string): string | null {
  if (isAbsolute(filePath)) {
    // resolve() both sides before containment (stack review P2): a raw
    // prefix check broke on a trailing-sep rootDir (CLAUDE_PROJECT_DIR of
    // "C:\repo\" looked for "C:\repo\\") and on win32 drive-letter casing.
    const rel = relative(resolve(rootDir), resolve(filePath));
    if (rel === '') return null;
    if (rel.startsWith('..') || isAbsolute(rel)) return null;
    return rel.split(sep).join('/');
  }
  // Relative input — accept (normalized); downstream callers re-validate via
  // safePath, which handles '/' on every platform.
  return filePath.split(sep).join('/');
}

export function readLocalFile(baseDir: string, filePath: string): string | null {
  const safe = safePath(baseDir, filePath);
  if (safe === null || leavesProject(baseDir, safe)) return null;
  try {
    return readFileSync(safe, 'utf8');
  } catch {
    return null;
  }
}

export function writeLocalFile(baseDir: string, filePath: string, content: string): boolean {
  const safe = safePath(baseDir, filePath);
  if (safe === null) {
    process.stderr.write(`mysecond: skipped suspicious path: ${filePath}\n`);
    return false;
  }
  if (leavesProject(baseDir, safe)) {
    process.stderr.write(`mysecond: skipped ${filePath}: it links outside this folder\n`);
    return false;
  }
  // mkdirSync({ recursive: true }) is a no-op if the directory exists; the
  // existsSync pre-check was redundant.
  mkdirSync(dirname(safe), { recursive: true });
  writeFileSync(safe, content);
  return true;
}

export function deleteLocalFile(baseDir: string, filePath: string): boolean {
  const safe = safePath(baseDir, filePath);
  if (safe === null || leavesProject(baseDir, safe)) return false;
  try {
    unlinkSync(safe);
  } catch {
    return false;
  }
  // Clean up empty parent directories up to (but not including) baseDir. Use
  // path.sep so the containment check works on Windows where sep === '\\'.
  let dir = dirname(safe);
  while (dir !== baseDir && dir.startsWith(baseDir + sep)) {
    try {
      const entries = readdirSync(dir);
      if (entries.length > 0) break;
      rmdirSync(dir);
    } catch {
      break;
    }
    dir = dirname(dir);
  }
  return true;
}

export interface ProjectPaths {
  contextDir: string;
  skillsDir: string;
  agentsDir: string;
  workflowsDir: string;
  claudeMdPath: string;
  syncStatePath: string;
  settingsPath: string;
  conflictsDir: string;
}

export function projectPaths(rootDir: string): ProjectPaths {
  return {
    contextDir: join(rootDir, 'context'),
    skillsDir: join(rootDir, '.claude', 'skills'),
    agentsDir: join(rootDir, '.claude', 'agents'),
    workflowsDir: join(rootDir, 'workflows'),
    claudeMdPath: join(rootDir, 'CLAUDE.md'),
    syncStatePath: join(rootDir, '.claude', 'sync-state.json'),
    settingsPath: join(rootDir, '.claude', 'settings.json'),
    conflictsDir: join(rootDir, '.claude', 'sync-conflicts'),
  };
}

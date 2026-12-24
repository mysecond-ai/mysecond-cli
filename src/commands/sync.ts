// `mysecond sync` — pull context/skills/agents/workflows from mysecond.ai,
// push local artifacts back up. EDD §5.

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, posix } from 'node:path';

import {
  cliSync,
  artifactsSync,
  contextFilesPush,
  confirmFirstSetup,
  emitTelemetry,
} from '../lib/api.js';
import { ensureCompanionHooks } from '../lib/companion-hooks.js';
import type { CommandContext } from '../lib/context.js';
import { resolveConflict, type ConflictOutcome } from '../lib/conflict.js';
import { getProjectScopedCredsPath } from '../lib/creds-path.js';
import { MysecondError } from '../lib/errors.js';
import {
  leavesProject,
  projectPaths,
  readLocalFile,
  shortHash,
  writeLocalFile,
  deleteLocalFile,
} from '../lib/files.js';
import {
  readInstallState,
  writeInstallState,
  type InstallState,
} from '../lib/install-state.js';
import {
  fetchLatestNpmVersion,
  markNpmUpdated,
  maybePrintUpgradeNag,
  shouldRunNpmUpdate,
} from '../lib/npm.js';
import { maybePrintPluginRefreshNudge } from '../lib/plugin-refresh-nag.js';
import {
  scanArtifacts,
  scanContextFiles,
  scanCustoms,
  type BasePluginFile,
  type CompanionFile,
  type ContextFile,
  type ContextFilePayload,
} from '../lib/payload.js';
import {
  CLAUDE_MD_MARKER_END,
  CLAUDE_MD_MARKER_START,
  claudeMdBlock,
  isValidImportPath,
  spliceBetweenMarkers,
} from '../lib/copy.js';
import { pruneStalePlugins } from '../lib/prune-stale-plugins.js';
import {
  readSyncState,
  updateSyncState,
  writeSyncState,
  type SyncState,
  type SyncStateArtifactEntry,
  type SyncStateContextEntry,
} from '../lib/sync-state.js';
import {
  NOT_A_WORKSPACE_MESSAGE,
  claimsLinkFromElsewhere,
  claimsMysecond,
  claudeDirLeavesProject,
  isAllowedTeamFile,
  isMysecondWorkspace,
  isProtectedSyncPath,
  LINKED_ELSEWHERE_MESSAGE,
  linkedOutsideNotice,
  migrateLegacyWorkspace,
} from '../lib/workspace.js';

// esbuild injects __VERSION__ at build time; vitest defines it from package.json.
declare const __VERSION__: string;

const TEAM_OVERRIDE_START = '<!-- TEAM_OVERRIDE:START -->';
const TEAM_OVERRIDE_END = '<!-- TEAM_OVERRIDE:END -->';

// CAIO finding: SessionStart hooks shouldn't block session start visibly. Tighten
// the cliSync timeout when running silently (hook path); keep the longer default
// for manual sync runs where the customer expects a live operation.
const SILENT_SYNC_TIMEOUT_MS = 8_000;

interface SyncSummary {
  created: number;
  updatedFromCloud: number;
  keptLocal: number;
  conflictsCloudKept: number;
  conflictsLocalKept: number;
  conflictsSkipped: number;
  unchanged: number;
  deleted: number;
  skillsUpdated: number;
  agentsUpdated: number;
  workflowsUpdated: number;
  artifactsPushed: number;
  contextFilesPushed: number;
  // Customs catch-up sweep — count of .claude/{agents,skills,workflows} the
  // sweep pushed UP this run (team-shared tools authored/edited locally).
  customsPushed: number;
  claudeMdUpdated: boolean;
  npmUpdateRan: boolean;
  // Workstream H — base plugin update counters. baseSkippedDueToCustomization
  // is telemetry-only; never surfaced to the customer per locked product
  // decision (customizations are invisible to mySecond).
  baseSkillsUpdated: number;
  baseAgentsUpdated: number;
  baseWorkflowsUpdated: number;
  baseSkippedDueToCustomization: number;
  // Local copies saved before overwriting a base file sync had no
  // install-state record for (see backupLocalFile). Unlike skips, these are
  // surfaced: we changed the customer's file, so they need to know where the
  // old copy went.
  baseBackedUp: number;
  baseBackupDir: string | null;
  // The product-manager-os base SHA this project is now synced to. Surfaced
  // so a customer/support can see which base a session is running — a cheap
  // substitute for version pinning, and the signal for spotting a base-SHA
  // shift mid-workflow. Null when the server didn't return one this round.
  basePluginVersion: string | null;
}

function emptySummary(): SyncSummary {
  return {
    created: 0,
    updatedFromCloud: 0,
    keptLocal: 0,
    conflictsCloudKept: 0,
    conflictsLocalKept: 0,
    conflictsSkipped: 0,
    unchanged: 0,
    deleted: 0,
    skillsUpdated: 0,
    agentsUpdated: 0,
    workflowsUpdated: 0,
    artifactsPushed: 0,
    contextFilesPushed: 0,
    customsPushed: 0,
    claudeMdUpdated: false,
    npmUpdateRan: false,
    baseSkillsUpdated: 0,
    baseAgentsUpdated: 0,
    baseWorkflowsUpdated: 0,
    baseSkippedDueToCustomization: 0,
    baseBackedUp: 0,
    baseBackupDir: null,
    basePluginVersion: null,
  };
}

function tally(summary: SyncSummary, outcome: ConflictOutcome): void {
  switch (outcome.kind) {
    case 'created':
      summary.created++;
      break;
    case 'updated-from-cloud':
      summary.updatedFromCloud++;
      break;
    case 'kept-local':
      summary.keptLocal++;
      break;
    case 'conflict-cloud-kept':
      summary.conflictsCloudKept++;
      break;
    case 'conflict-local-kept':
      summary.conflictsLocalKept++;
      break;
    case 'conflict-skipped':
      summary.conflictsSkipped++;
      break;
    case 'unchanged':
      summary.unchanged++;
      break;
  }
}

function syncCompanionFile(rootDir: string, baseDir: string, file: CompanionFile): boolean {
  if (leavesProject(rootDir, baseDir)) return false;
  const local = readLocalFile(baseDir, file.file_path);
  if (local === file.content) return false;
  return writeLocalFile(baseDir, file.file_path, file.content);
}

// Record a custom_* file the server just sent, so the catch-up sweep in this
// same run doesn't take it for something the customer wrote and push it
// straight back as a "team tool". Recorded only when the file on disk really
// holds the server's content. `dir` is the POSIX project-relative folder, to
// match the paths scanCustoms emits.
function recordDownSyncedCustom(
  ctx: CommandContext,
  state: SyncState,
  dir: '.claude/skills' | '.claude/agents',
  file: CompanionFile
): void {
  const path = posix.normalize(`${dir}/${file.file_path.replace(/\\/g, '/')}`);
  if (!path.startsWith(`${dir}/`)) return;
  const hash = shortHash(file.content);
  const local = readLocalFile(ctx.rootDir, path);
  if (local === null || shortHash(local) !== hash) return;
  if (state.customs[path]?.hash === hash) return;
  state.customs[path] = { hash, pushedAt: new Date().toISOString() };
}

// Where sync keeps a customer's copy of a base file before overwriting it
// without an install-state record. Under .claude/ next to sync-conflicts/, but
// the copied path drops its leading `.claude/` so a backup never sits in a
// nested `.claude/skills/` that Claude Code could load as a live skill.
export const BASE_BACKUPS_DIR = '.claude/sync-backups';

// One backup folder per sync run, named by UTC time (YYYYMMDD-HHMMSS).
interface BaseBackupRun {
  stamp: string;
  count: number;
}

function newBaseBackupRun(now: Date = new Date()): BaseBackupRun {
  const stamp = now.toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
  return { stamp, count: 0 };
}

function baseBackupDir(run: BaseBackupRun): string {
  return `${BASE_BACKUPS_DIR}/${run.stamp}`;
}

// Copy `content` (the current local file) into this run's backup folder.
// Returns false on any failure; the caller must then leave the file alone.
function backupLocalFile(
  rootDir: string,
  filePath: string,
  content: string,
  run: BaseBackupRun
): boolean {
  const backupPath = `${baseBackupDir(run)}/${filePath.replace(/^\.claude\//, '')}`;
  try {
    if (!writeLocalFile(rootDir, backupPath, content)) return false;
  } catch {
    return false;
  }
  run.count++;
  return true;
}

// Workstream H: write a single base plugin file (skill/agent/workflow) into
// the project, but ONLY if the customer hasn't customized it. Customization
// detection: compare the local SHA to the SHA we recorded in install-state
// the last time WE wrote the file. If they match → safe overwrite. If they
// differ → SILENTLY skip per locked product decision; bump telemetry counter
// for ops visibility.
//
// Returns 'updated' if we wrote, 'skipped-customized' if the local file
// diverged from our last write, 'skipped-backup-failed' if a needed backup
// could not be saved, or 'unchanged' if local already matches the new content.
function syncBasePluginFile(
  ctx: CommandContext,
  file: BasePluginFile,
  installState: InstallState,
  backups: BaseBackupRun
): 'updated' | 'skipped-customized' | 'skipped-backup-failed' | 'unchanged' {
  const local = readLocalFile(ctx.rootDir, file.file_path);
  const installTimeHash = installState.files[file.file_path];

  // Fresh install OR file we've never seen — always write. The first time we
  // touch a file, install-time hash IS the cloud hash (no customization
  // possible yet). Same path serves the new-customer "no install-state.json
  // yet" graceful initialization.
  if (local === null || installTimeHash === undefined) {
    if (local === file.content) {
      installState.files[file.file_path] = file.current_hash;
      return 'unchanged';
    }
    // A local file we have no record of may hold the customer's edits:
    // install-state is keyed by the project's absolute path, so moving or
    // renaming the folder loses it. Keep a copy before overwriting; if the
    // copy fails, leave the file alone and try again next sync.
    if (local !== null && !backupLocalFile(ctx.rootDir, file.file_path, local, backups)) {
      return 'skipped-backup-failed';
    }
    if (writeLocalFile(ctx.rootDir, file.file_path, file.content)) {
      installState.files[file.file_path] = file.current_hash;
      return 'updated';
    }
    return 'unchanged';
  }

  // Customization detection: did the customer edit our last-written copy?
  const localHash = shortHash(local);
  if (localHash !== installTimeHash) {
    // Customer forked this skill — leave their edits alone. No notification,
    // no log surfaced, no mention in printSummary. Bump the telemetry-only
    // counter so we can see drift in aggregate without exposing it to
    // individual customers.
    return 'skipped-customized';
  }

  // Customer hasn't touched it. Safe to overwrite.
  if (local === file.content) return 'unchanged';
  if (writeLocalFile(ctx.rootDir, file.file_path, file.content)) {
    installState.files[file.file_path] = file.current_hash;
    return 'updated';
  }
  return 'unchanged';
}

function syncBaseTree(
  ctx: CommandContext,
  files: readonly BasePluginFile[] | undefined,
  installState: InstallState,
  backups: BaseBackupRun
): { updated: number; skipped: number } {
  if (!files || files.length === 0) return { updated: 0, skipped: 0 };
  let updated = 0;
  let skipped = 0;
  for (const f of files) {
    const outcome = syncBasePluginFile(ctx, f, installState, backups);
    if (outcome === 'updated') updated++;
    else if (outcome === 'skipped-customized' || outcome === 'skipped-backup-failed') skipped++;
  }
  return { updated, skipped };
}

// Extract companyName from the first line of the existing mySecond block.
// Format: "# mySecond PM OS — <companyName>"
// CRLF-tolerant: trailing \r / whitespace is trimmed before matching.
// Returns null if the line is absent or doesn't match the expected pattern.
function extractCompanyName(blockContent: string): string | null {
  const firstLine = (blockContent.split('\n')[0] ?? '').replace(/\r$/, '');
  const match = firstLine.match(/^# mySecond PM OS — (.+)$/);
  return match?.[1]?.trim() ?? null;
}

// Extract pmName from the second non-empty paragraph of the existing mySecond block.
// Format: "This workspace has a mySecond PM OS installed for <pmName> at <companyName>."
// CRLF-tolerant: trailing \r is trimmed before matching.
// Returns null if the line is absent or doesn't match.
function extractPmName(blockContent: string): string | null {
  for (const rawLine of blockContent.split('\n')) {
    const line = rawLine.replace(/\r$/, '');
    const match = line.match(/^This workspace has a mySecond PM OS installed for (.+?) at .+\.$/);
    if (match?.[1]) return match[1].trim();
  }
  return null;
}

// Workstream B Phase 2, Track C: re-splice the mysecond block in CLAUDE.md
// from `resolvedImports` whenever the server returns them.
//
// Fail-closed contract (delegates to spliceBetweenMarkers):
//   - If the CLAUDE.md file is missing, no-op + warn (sync never creates on
//     sync — only init writes it the first time).
//   - If markers are absent, duplicated, nested, or reversed, leave the file
//     untouched and warn. Never append on sync.
//   - Codex P1: every import path is validated; hostile/malformed entries are
//     dropped (with a warning) before rendering and before any disk check.
//   - If we cannot read the existing company/PM names from the block, fall
//     back to "your company"/"you" rather than failing.
//
// Returns `true` only when the file was actually rewritten; `false` on any
// fail-closed path (missing file, corrupt markers). Codex P5 — the caller
// uses this to set the "CLAUDE.md updated" summary flag accurately.
export function regenerateMysecondBlock(
  claudeMdPath: string,
  rootDir: string,
  resolvedImports: readonly string[]
): boolean {
  if (!existsSync(claudeMdPath)) {
    process.stderr.write(
      '[mysecond] CLAUDE.md not found — skipping mysecond-block regeneration. Re-run `mysecond init` to restore it.\n'
    );
    return false;
  }

  const base = readFileSync(claudeMdPath, 'utf8');

  // Codex P1: validate every server-provided import path before it is
  // rendered into CLAUDE.md or used in a filesystem lookup. Drop + warn on any
  // entry that fails (control chars, traversal, absolute path, non-context,
  // non-.md). A raw `@import` line is otherwise an injection vector.
  const validImports: string[] = [];
  for (const importPath of resolvedImports) {
    if (isValidImportPath(importPath)) {
      validImports.push(importPath);
    } else {
      process.stderr.write(
        `[mysecond] Warning: ignoring invalid @import path from server: ${JSON.stringify(importPath)} — must be a project-relative context/*.md path.\n`
      );
    }
  }

  // Extract the existing block so we can read the company/pm names from it.
  // CRLF-tolerant: the marker may be followed by \r\n or trailing whitespace.
  const startIdx = base.indexOf(CLAUDE_MD_MARKER_START);
  const endIdx = base.indexOf(CLAUDE_MD_MARKER_END);
  let companyName = 'your company';
  let pmName = 'you';
  if (startIdx !== -1 && endIdx !== -1 && endIdx > startIdx) {
    // Slice from just after the start marker; extractCompanyName/extractPmName
    // each trim trailing \r per line, so a \r\n or trailing-space after the
    // marker no longer breaks extraction.
    const existingBlock = base.slice(
      startIdx + CLAUDE_MD_MARKER_START.length,
      endIdx
    );
    companyName = extractCompanyName(existingBlock.replace(/^[ \t\r]*\n/, '')) ?? companyName;
    pmName = extractPmName(existingBlock) ?? pmName;
  }

  const newBlock = claudeMdBlock(companyName, pmName, validImports);
  const spliced = spliceBetweenMarkers(
    base,
    CLAUDE_MD_MARKER_START,
    CLAUDE_MD_MARKER_END,
    newBlock
  );

  if (spliced === null) {
    process.stderr.write(
      '[mysecond] CLAUDE.md mysecond markers are missing, duplicated, or reversed — skipping regeneration to avoid corrupting the file. Re-run `mysecond init` to restore them.\n'
    );
    return false;
  }

  if (leavesProject(rootDir, claudeMdPath)) return false;
  writeFileSync(claudeMdPath, spliced);

  // Warn for any (already-validated) @import target that doesn't exist on
  // disk. A broken @import is silent — the user just sees a generic agent
  // instead of their context.
  for (const importPath of validImports) {
    const fullPath = join(rootDir, importPath);
    if (!existsSync(fullPath)) {
      process.stderr.write(
        `[mysecond] Warning: @import target not found on disk: ${importPath} — sync the project to download the missing file.\n`
      );
    }
  }
  return true;
}

// Splice the team override into CLAUDE.md. Never creates CLAUDE.md, and never
// edits one that mySecond doesn't already own a block in: the file must carry
// the init-written `<!-- mysecond-start -->` block or an earlier
// TEAM_OVERRIDE block. Everything outside those markers is left byte-for-byte
// as the customer wrote it. Returns true only when it wrote.
export function mergeClaudeMdOverride(claudeMdPath: string, override: string): boolean {
  if (!existsSync(claudeMdPath) || leavesProject(dirname(claudeMdPath), claudeMdPath)) return false;
  const base = readFileSync(claudeMdPath, 'utf8');
  const ownsBlock =
    (base.includes(CLAUDE_MD_MARKER_START) && base.includes(CLAUDE_MD_MARKER_END)) ||
    (base.includes(TEAM_OVERRIDE_START) && base.includes(TEAM_OVERRIDE_END));
  if (!ownsBlock) return false;

  const startIdx = base.indexOf(TEAM_OVERRIDE_START);
  const endIdx = base.indexOf(TEAM_OVERRIDE_END);
  const block = `${TEAM_OVERRIDE_START}\n${override}\n${TEAM_OVERRIDE_END}`;

  let next: string;
  if (startIdx !== -1 && endIdx !== -1) {
    next = base.slice(0, startIdx) + block + base.slice(endIdx + TEAM_OVERRIDE_END.length);
  } else {
    let separator = '';
    if (base.length > 0) {
      separator = base.endsWith('\n') ? '\n' : '\n\n';
    }
    next = `${base}${separator}${block}\n`;
  }

  if (next === base) return false;
  writeFileSync(claudeMdPath, next);
  return true;
}

// Timeout opts for SessionStart-context up-syncs. Silent mode = fast-fail at
// 8s so a slow server doesn't stall Claude Code Desktop launch. Non-silent
// callers fall through to the 30s default in companionFetch.
function silentSyncOpts(ctx: CommandContext): { timeoutMs?: number } {
  return ctx.silent ? { timeoutMs: SILENT_SYNC_TIMEOUT_MS } : {};
}

async function upSyncArtifacts(
  ctx: CommandContext,
  state: SyncState
): Promise<number> {
  const artifacts = scanArtifacts(ctx.rootDir);
  const toSync = artifacts.filter((a) => {
    const last = state.artifacts[a.file_path];
    return !last || last.hash !== a.current_hash;
  });
  if (toSync.length === 0) return 0;

  const result = await artifactsSync(ctx, toSync, silentSyncOpts(ctx));
  if (result.synced > 0) {
    const now = new Date().toISOString();
    for (const a of toSync) {
      state.artifacts[a.file_path] = { hash: a.current_hash, pushedAt: now };
    }
  }
  return result.synced;
}

async function upSyncContextFiles(
  ctx: CommandContext,
  state: SyncState
): Promise<number> {
  const files = scanContextFiles(ctx.rootDir);
  const toSync = files.filter((f) => {
    const last = state.contextFiles[f.file_path];
    return !last || last.hash !== f.current_hash;
  });
  if (toSync.length === 0) return 0;

  const result = await contextFilesPush(ctx, toSync, silentSyncOpts(ctx));
  if (result.synced > 0 || result.skipped > 0) {
    const now = new Date().toISOString();
    for (const f of toSync) {
      state.contextFiles[f.file_path] = { hash: f.current_hash, pushedAt: now };
    }
  }
  return result.synced;
}

// Customs catch-up sweep. The realtime `artifact-sync` hook pushes customs the
// instant they're written; this sweep reconciles anything that hook missed
// (created before the hook installed, an older CLI, a non-Write creation path,
// a transient failure). Same endpoint as context files (POST
// /api/companion/files); the Part-A receiver lands them team-shared.
//
// Fail CLOSED to avoid flooding context_files with the entire stock catalog as
// per-team rows. A custom is pushed ONLY when its content matches NOTHING the
// server is known to have for that path — not the install-state base hash
// (pristine stock we wrote), not the context_files channel's last cloud/local
// hash (team customs + Part-A `origin='created'` rows arrive that way), and not
// a prior sweep push. A file we have NEVER tracked is treated as a net-new
// local custom and pushed — EXCEPT when install-state is empty (cold/never
// base-synced), where we can't tell a hand-authored custom from un-recorded
// stock, so we skip. The realtime hook still covers fresh authoring there.
// Flood backstop for the never-tracked bucket. Hand-authored customs come in
// handfuls; an un-recorded slice of the stock catalog (a partial/interrupted
// base sync) is large. Above this many UNTRACKED files we treat the batch as a
// likely stock flood and skip the untracked bucket rather than risk seeding the
// stock catalog as per-team context_files rows. Set well above any realistic
// hand-authored customs set, below a catalog flood. Edits to ALREADY-tracked
// files are never capped (bounded by real customizations) and always push.
const MAX_UNTRACKED_CUSTOMS_PER_SWEEP = 100;

export function selectCustomsToSync(
  rootDir: string,
  state: SyncState,
  installState: InstallState
): ContextFilePayload[] {
  const customs = scanCustoms(rootDir);
  if (customs.length === 0) return [];
  const installEmpty = Object.keys(installState.files).length === 0;

  const knownOnServer = (f: ContextFilePayload): boolean => {
    // Already on the server with this exact content (pristine stock,
    // just-downsynced custom, or already pushed by a prior sweep).
    if (installState.files[f.file_path] === f.current_hash) return true;
    const cf = state.files[f.file_path];
    if (cf && (cf.cloudHash === f.current_hash || cf.localHash === f.current_hash)) return true;
    const c = state.customs[f.file_path];
    if (c && c.hash === f.current_hash) return true;
    return false;
  };
  const isUntracked = (f: ContextFilePayload): boolean =>
    installState.files[f.file_path] === undefined &&
    state.files[f.file_path] === undefined &&
    state.customs[f.file_path] === undefined;

  // Content diverges from everything known-on-server → a user edit OR a net-new
  // custom. Split so the flood backstop only ever gates the ambiguous bucket.
  const candidates = customs.filter((f) => !knownOnServer(f));
  const trackedEdits = candidates.filter((f) => !isUntracked(f)); // edits to known files — bounded
  const untracked = candidates.filter(isUntracked); // net-new local custom OR un-recorded stock

  // Cold/partial-state flood guard: an empty install-state can't tell a
  // hand-authored custom from un-recorded stock at all; a too-large untracked
  // batch under a non-empty install-state looks like a catalog flood, not
  // hand-authored customs. In either case skip the untracked bucket — the
  // realtime hook still covers genuine fresh authoring on the next edit.
  const floodRisk =
    installEmpty || untracked.length > MAX_UNTRACKED_CUSTOMS_PER_SWEEP;
  return floodRisk ? trackedEdits : [...trackedEdits, ...untracked];
}

// Returns the synced count plus the ledger entries to persist — the caller
// merges `pushed` into sync-state (under a lock where concurrency matters).
// Pure w.r.t. `state`: it does NOT mutate it, so the same selection logic is
// safe across runSync / --push-all / --push-only without surprise side effects.
async function upSyncCustoms(
  ctx: CommandContext,
  state: SyncState,
  installState: InstallState
): Promise<{ synced: number; pushed: Record<string, SyncStateContextEntry> }> {
  const pushed: Record<string, SyncStateContextEntry> = {};
  const toSync = selectCustomsToSync(ctx.rootDir, state, installState);
  if (toSync.length === 0) return { synced: 0, pushed };

  const result = await contextFilesPush(ctx, toSync, silentSyncOpts(ctx));
  // Record once the server returns a per-file VERDICT — accepted (synced),
  // already-current (skipped), OR a per-file rejection in errors[] (e.g.
  // cannot_overwrite_stock for a non-admin shadowing a stock slug). Recording
  // rejections too stops them re-pushing every sweep AND stops a mixed batch
  // re-sending its accepted files; a future CONTENT change (hash) re-attempts.
  // A transient whole-request failure returns {synced:0,skipped:0,errors:[]}
  // (contextFilesPush maps HTTP>=400 to that) or THROWS — neither records, so
  // those genuinely retry.
  const gotVerdict =
    result.synced > 0 || result.skipped > 0 || (result.errors?.length ?? 0) > 0;
  if (gotVerdict) {
    const now = new Date().toISOString();
    for (const f of toSync) {
      pushed[f.file_path] = { hash: f.current_hash, pushedAt: now };
    }
  }
  return { synced: result.synced, pushed };
}

function printSummary(summary: SyncSummary, ctx: CommandContext): void {
  // CAIO finding: stderr from SessionStart hooks is silently dropped on exit 0.
  // Customer-relevant messages MUST go to stdout when ctx.silent so Claude sees
  // them as session-start context and can mention them to the customer.
  const out = ctx.silent ? process.stdout : process.stdout;

  if (ctx.silent) {
    const parts: string[] = [];
    const contextChanges =
      summary.created + summary.updatedFromCloud + summary.conflictsCloudKept;
    if (contextChanges > 0) parts.push(`${contextChanges} context updates`);
    if (summary.skillsUpdated > 0) parts.push(`${summary.skillsUpdated} skills`);
    if (summary.agentsUpdated > 0) parts.push(`${summary.agentsUpdated} agents`);
    if (summary.workflowsUpdated > 0) parts.push(`${summary.workflowsUpdated} workflows`);
    if (summary.artifactsPushed > 0) parts.push(`${summary.artifactsPushed} artifacts pushed`);
    if (summary.contextFilesPushed > 0) parts.push(`${summary.contextFilesPushed} context files pushed`);
    if (summary.customsPushed > 0) parts.push(`${summary.customsPushed} team tools shared`);
    const conflicts =
      summary.conflictsCloudKept + summary.conflictsLocalKept + summary.conflictsSkipped;
    if (conflicts > 0) parts.push(`${conflicts} conflicts (see .claude/sync-conflicts/)`);
    if (parts.length > 0) {
      out.write(`mysecond: ${parts.join(', ')}\n`);
    }
    // Workstream H: separate one-liner for base plugin updates so Claude (which
    // reads this as session-start context) clearly distinguishes "your customs
    // synced" from "mySecond shipped improvements." Customizations skipped
    // silently — never mentioned. Link to /changelog so the customer can dig in.
    const baseTotal =
      summary.baseSkillsUpdated + summary.baseAgentsUpdated + summary.baseWorkflowsUpdated;
    if (baseTotal > 0) {
      const baseParts: string[] = [];
      if (summary.baseSkillsUpdated > 0) baseParts.push(`${summary.baseSkillsUpdated} skills`);
      if (summary.baseAgentsUpdated > 0) baseParts.push(`${summary.baseAgentsUpdated} agents`);
      if (summary.baseWorkflowsUpdated > 0) baseParts.push(`${summary.baseWorkflowsUpdated} workflows`);
      // Tag the new base SHA — this is the signal for spotting a base-SHA
      // shift between sessions (a multi-session workflow can otherwise observe
      // steps written by different base versions with no way to tell).
      const baseTag = summary.basePluginVersion
        ? ` (base ${summary.basePluginVersion.slice(0, 7)})`
        : '';
      out.write(
        `mysecond: ${baseParts.join(', ')} updated${baseTag} — see https://app.mysecond.ai/changelog\n`,
      );
    }
    if (summary.baseBackedUp > 0 && summary.baseBackupDir) {
      out.write(
        `mysecond: kept a copy of ${summary.baseBackedUp} file(s) in ${summary.baseBackupDir}/ before updating them (sync had no record of these files, so they may hold your edits)\n`,
      );
    }
    return;
  }

  const parts: string[] = [];
  if (summary.created) parts.push(`${summary.created} new`);
  if (summary.updatedFromCloud) parts.push(`${summary.updatedFromCloud} updated`);
  const conflicts =
    summary.conflictsCloudKept + summary.conflictsLocalKept + summary.conflictsSkipped;
  if (conflicts) parts.push(`${conflicts} conflicts handled`);
  if (summary.deleted) parts.push(`${summary.deleted} removed`);
  if (summary.unchanged) parts.push(`${summary.unchanged} unchanged`);
  if (summary.skillsUpdated) parts.push(`${summary.skillsUpdated} skills`);
  if (summary.agentsUpdated) parts.push(`${summary.agentsUpdated} agents`);
  if (summary.workflowsUpdated) parts.push(`${summary.workflowsUpdated} workflows`);
  if (summary.artifactsPushed) parts.push(`${summary.artifactsPushed} artifacts pushed`);
  if (summary.contextFilesPushed) parts.push(`${summary.contextFilesPushed} context files pushed`);
  if (summary.customsPushed)
    parts.push(`${summary.customsPushed} team tool(s) shared (visible to your whole team)`);
  if (summary.claudeMdUpdated) parts.push('CLAUDE.md updated');
  if (summary.baseSkillsUpdated)
    parts.push(`${summary.baseSkillsUpdated} skills updated from mysecond.ai`);
  if (summary.baseAgentsUpdated)
    parts.push(`${summary.baseAgentsUpdated} agents updated from mysecond.ai`);
  if (summary.baseWorkflowsUpdated)
    parts.push(`${summary.baseWorkflowsUpdated} workflows updated from mysecond.ai`);
  if (parts.length === 0) parts.push('nothing changed');

  out.write(`✓ Sync complete: ${parts.join(', ')}.\n`);
  if (summary.basePluginVersion) {
    // Short SHA — which product-manager-os base this project is synced to.
    out.write(`  Base plugin: ${summary.basePluginVersion.slice(0, 7)} (mysecond.ai)\n`);
  }
  if (summary.conflictsCloudKept > 0 || summary.conflictsLocalKept > 0) {
    out.write(`  Recover backed-up versions from .claude/sync-conflicts/ if needed.\n`);
  }
  if (summary.baseBackedUp > 0 && summary.baseBackupDir) {
    out.write(
      `  Kept a copy of ${summary.baseBackedUp} file(s) in ${summary.baseBackupDir}/ before updating them. Sync had no record of these files, so they may hold your edits.\n`,
    );
  }
  if (
    summary.baseSkillsUpdated > 0 ||
    summary.baseAgentsUpdated > 0 ||
    summary.baseWorkflowsUpdated > 0
  ) {
    out.write(`  See what changed: https://app.mysecond.ai/changelog\n`);
  }
}

/**
 * Migration nudge for install-once customers who never re-ran `mysecond
 * init` after v1.3.4 shipped, so step-5b never migrated their .env key
 * into the project-scoped global path. Surface a one-liner so the
 * customer's next routine `sync` produces a remediation prompt without
 * forcing it. Cheap, idempotent, doesn't block the sync.
 *
 * Skipped on Windows (step-5b doesn't run there in v1.3.4) and when
 * `--silent` is set (used by the SessionStart hook — don't pollute logs).
 */
function maybeNudgeCredsMigration(ctx: CommandContext): void {
  if (process.platform === 'win32') return;
  if (ctx.silent) return;
  const projectScoped = getProjectScopedCredsPath(ctx.rootDir);
  const envPath = `${ctx.rootDir}/.env`;
  if (existsSync(projectScoped)) return; // already migrated
  if (!existsSync(envPath)) return;       // no .env to migrate
  // Cheap content check — only nudge if .env actually has the key.
  try {
    const raw = readFileSync(envPath, 'utf8');
    if (!/^(?:export\s+)?COMPANION_API_KEY=/m.test(raw)) return;
  } catch {
    return;
  }
  process.stderr.write(
    '[mysecond] 💡 Your COMPANION_API_KEY only lives in .env, which can be committed to git.\n' +
    '   Run `mysecond init` to migrate it into a project-scoped global file. (One-time, ~2 sec.)\n'
  );
}

/**
 * Reads `MYSECOND_TEAM_ID` from the project-scoped credentials file, if
 * present. step-5b writes this line for invited-PM team-joins; it is absent
 * for Solo customers, team owners, and upgrade customers whose creds file
 * predates the team-id write. When absent we return null and `cliSync` omits
 * `team_id` — the server auto-derives it from the credential, so omitting it
 * is a safe no-op. Synchronous, local-only read; no network.
 *
 * Parsing mirrors step-5b's `readProjectScopedCreds` (same trim + quote-strip).
 */
export function readTeamIdFromCreds(rootDir: string): string | null {
  const credsPath = getProjectScopedCredsPath(rootDir);
  if (!existsSync(credsPath)) return null;
  try {
    const raw = readFileSync(credsPath, 'utf8');
    for (const line of raw.split('\n')) {
      const trimmed = line.trim();
      if (trimmed.startsWith('MYSECOND_TEAM_ID=')) {
        const eqIdx = trimmed.indexOf('=');
        const value = trimmed
          .slice(eqIdx + 1)
          .replace(/^["']|["']$/g, '')
          .trim();
        return value.length > 0 ? value : null;
      }
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * `mysecond sync --push-all` — the deterministic repair. Normal `sync` only
 * pulls; the PostToolUse `artifact-sync` hook only fires on an editor write;
 * and the SessionStart sweep silently no-ops when it can't find a credential.
 * So a customer whose context never reached the server (empty `context_files`,
 * "Install PM OS" screen despite being installed) has no in-product way to
 * catch up. This scans local context/ + work outputs and pushes them UP using
 * the resolved credential (admin-capable device token via buildContext).
 *
 * Crucially it SURFACES failure: `/api/companion/files` can return
 * `200 {synced:0, errors:[...]}` (e.g. `cannot_create_protected_file_as_pm`
 * when the credential resolved as a PM). We treat synced===0 / errors[] as a
 * failure and print actionable guidance instead of a silent success.
 */
async function runPushAll(ctx: CommandContext): Promise<number> {
  const contextFiles = scanContextFiles(ctx.rootDir);
  const artifacts = scanArtifacts(ctx.rootDir);

  // Customs (.claude/{agents,skills,workflows}) — run FIRST so a customs-only
  // repair (no context/ or work outputs) still pushes instead of no-op'ing on
  // the empty-files early return below. Same fail-closed selection as the
  // SessionStart sweep; pristine stock is never re-uploaded. Best-effort — a
  // customs failure never changes the context-file exit gate.
  let customsSynced = 0;
  try {
    const state = readSyncState(ctx.rootDir);
    const installState = readInstallState(ctx.rootDir);
    const r = await upSyncCustoms(ctx, state, installState);
    if (Object.keys(r.pushed).length > 0) {
      // Locked read-modify-write: never clobber a concurrent hook's sync-state
      // keys (mirrors runPushOnly). Persists skipped/rejected verdicts too.
      await updateSyncState(ctx.rootDir, (s) => {
        Object.assign((s.customs ??= {}), r.pushed);
      });
    }
    customsSynced = r.synced;
    if (r.synced > 0) {
      process.stdout.write(
        `mysecond: pushed ${r.synced} team tool(s) (visible to your whole team).\n`
      );
    }
  } catch (err) {
    if (!ctx.silent) {
      process.stderr.write(
        `mysecond: customs push failed (${err instanceof Error ? err.message : String(err)}).\n`
      );
    }
  }

  if (contextFiles.length === 0 && artifacts.length === 0) {
    if (customsSynced === 0) {
      process.stdout.write(
        'mysecond: no local context/ or work output files found to push.\n' +
          '  Run /welcome in Claude Code to create your context files first.\n'
      );
    }
    return 0;
  }

  let failed = false;

  if (contextFiles.length > 0) {
    const res = await contextFilesPush(ctx, contextFiles);
    const errors = res.errors ?? [];
    const accepted = res.synced + res.skipped;
    if (errors.length > 0 || accepted === 0) {
      failed = true;
      process.stderr.write(
        `mysecond: sent ${contextFiles.length} context file(s); server accepted ${res.synced}.\n`
      );
      if (errors.length > 0) {
        for (const e of errors.slice(0, 10)) process.stderr.write(`  - ${e}\n`);
        if (errors.some((e) => e.includes('cannot_create_protected_file_as_pm'))) {
          process.stderr.write(
            '  Your credential resolved as a PM (no admin user), so protected context/ files\n' +
              '  cannot be created. Re-authenticate with an admin device token: `mysecond init --resume`.\n'
          );
        }
      } else {
        process.stderr.write(
          '  The server accepted nothing. Check `mysecond doctor` and that your credential is valid.\n'
        );
      }
    } else {
      // accepted === synced + skipped; report both so a `synced:0, skipped:N`
      // (everything already up to date) success doesn't read as "pushed 0".
      const upToDate = res.skipped > 0 ? `, ${res.skipped} already up to date` : '';
      process.stdout.write(
        `mysecond: pushed ${res.synced} context file(s)${upToDate}.\n`
      );
    }
  }

  if (artifacts.length > 0) {
    const ares = await artifactsSync(ctx, artifacts);
    if (ares.synced > 0) {
      process.stdout.write(`mysecond: pushed ${ares.synced} work artifact(s).\n`);
    } else {
      // ArtifactsResponse carries only { synced } — no errors[]/skipped — so we
      // can't tell "already up to date" from "rejected". Don't hard-fail (that
      // would false-fail on a re-run where artifacts are already synced), but
      // don't claim success either: surface it neutrally. Context-file
      // failures above remain the hard exit-1 gate (that's what strands users).
      process.stderr.write(
        `mysecond: 0 of ${artifacts.length} work artifact(s) were accepted — ` +
          'they may already be up to date, or the push was rejected. ' +
          'Run `mysecond doctor` if you expected them to sync.\n'
      );
    }
  }

  return failed ? 1 : 0;
}

/**
 * `mysecond sync --push-only` — the once-per-turn realtime push used by the
 * Stop / SubagentStop hook. Scans local artifacts + context files and pushes
 * only those whose hash changed since the last recorded push (incremental —
 * the same hash-gating as the SessionStart up-sync). It does NOT pull,
 * reconcile, touch CLAUDE.md, pull base-plugin updates, or run the npm-nag —
 * those belong to the full SessionStart sync, not every turn.
 *
 * It persists ONLY the keys it actually pushed, via the locked updateSyncState,
 * so it never clobbers a concurrent PostToolUse `artifact-sync` write.
 *
 * Best-effort + silent-safe: a push failure is swallowed under --silent (the
 * hook path) and surfaced in interactive mode; the command always returns 0.
 */
export async function runPushOnly(ctx: CommandContext): Promise<number> {
  // No credential → silent skip, zero network (mirror artifact-sync /
  // emit-event's first guard). The realtime hook reaches here via the `push`
  // SUBCOMMAND, which dispatches straight to runPushOnly — runSync's
  // COMPANION_API_KEY check is never on that path. Without this preflight, an
  // installed-but-never-connected machine would still collect changed
  // workspace files and POST their paths/contents to the server with an
  // empty bearer — the server rejects it, but the data has already left the
  // machine (privacy defect; also falsifies the plugin README's "sends
  // nothing without a credential" claim). Guard BEFORE any scan: when there
  // is no one to send to, workspace contents are never even read.
  if (ctx.apiKey.length === 0) return 0;
  // Opt-in gate: the Stop hook fires in every project once the plugin is
  // installed. Outside a mySecond workspace, read nothing and send nothing.
  if (!isMysecondWorkspace(ctx.rootDir)) return 0;

  const state = readSyncState(ctx.rootDir);
  const installState = readInstallState(ctx.rootDir);
  const opts = silentSyncOpts(ctx);

  const pushedArtifacts: Record<string, SyncStateArtifactEntry> = {};
  const pushedContext: Record<string, SyncStateContextEntry> = {};
  const pushedCustoms: Record<string, SyncStateContextEntry> = {};

  // Artifacts (work outputs). scanArtifacts is hardened (size-capped + skips
  // unreadable files) so a single bad file can't fail the whole turn sweep.
  try {
    const artifacts = scanArtifacts(ctx.rootDir);
    const toSync = artifacts.filter((a) => {
      const last = state.artifacts[a.file_path];
      return !last || last.hash !== a.current_hash;
    });
    if (toSync.length > 0) {
      const res = await artifactsSync(ctx, toSync, opts);
      // Record hashes ONLY on a full accept. The artifacts response carries
      // just { synced } (no per-file errors), so a partial accept
      // (synced < count) must not mark un-accepted files as pushed — that would
      // suppress retry until the file changes again. On a partial/failed push
      // we record nothing and the next turn retries.
      //
      // No "already-current → synced:0 → re-push forever" loop: the artifacts
      // endpoint UPSERTS every accepted file (it has no unchanged-skip path), so
      // synced === count on a clean accept. A synced < count therefore means a
      // genuine conflict/error on those files — correct to retry, not record.
      if (res.synced >= toSync.length) {
        const now = new Date().toISOString();
        for (const a of toSync) {
          pushedArtifacts[a.file_path] = { hash: a.current_hash, pushedAt: now };
        }
      }
    }
  } catch (err) {
    if (!ctx.silent) {
      process.stderr.write(
        `mysecond: artifact push-only failed (${err instanceof Error ? err.message : String(err)}).\n`
      );
    }
  }

  // Context files.
  try {
    const files = scanContextFiles(ctx.rootDir);
    const toSync = files.filter((f) => {
      const last = state.contextFiles[f.file_path];
      return !last || last.hash !== f.current_hash;
    });
    if (toSync.length > 0) {
      const res = await contextFilesPush(ctx, toSync, opts);
      // Record only on a clean accept (no per-file errors). synced + skipped =
      // accepted (new/updated + already-current); a non-empty errors[] means
      // the server rejected some, so record nothing and retry next turn rather
      // than marking a rejected file as pushed.
      const errs = res.errors ?? [];
      if (errs.length === 0 && (res.synced > 0 || res.skipped > 0)) {
        const now = new Date().toISOString();
        for (const f of toSync) {
          pushedContext[f.file_path] = { hash: f.current_hash, pushedAt: now };
        }
      }
    }
  } catch (err) {
    if (!ctx.silent) {
      process.stderr.write(
        `mysecond: context push-only failed (${err instanceof Error ? err.message : String(err)}).\n`
      );
    }
  }

  // Customs (.claude/{agents,skills,workflows}). Redundant with the per-Write
  // `artifact-sync` hook in the common case, but catches a custom written in a
  // turn that didn't fire that hook. Same fail-closed selection + record-on-
  // verdict semantics as the SessionStart sweep (shared upSyncCustoms).
  try {
    const r = await upSyncCustoms(ctx, state, installState);
    Object.assign(pushedCustoms, r.pushed);
  } catch (err) {
    if (!ctx.silent) {
      process.stderr.write(
        `mysecond: customs push-only failed (${err instanceof Error ? err.message : String(err)}).\n`
      );
    }
  }

  const artifactCount = Object.keys(pushedArtifacts).length;
  const contextCount = Object.keys(pushedContext).length;
  const customsCount = Object.keys(pushedCustoms).length;
  if (artifactCount > 0 || contextCount > 0 || customsCount > 0) {
    // Persist ONLY the keys we pushed, merged onto a freshly-read state under
    // lock — never overwrite hashes a concurrent writer recorded.
    await updateSyncState(ctx.rootDir, (s) => {
      Object.assign(s.artifacts, pushedArtifacts);
      Object.assign(s.contextFiles, pushedContext);
      Object.assign((s.customs ??= {}), pushedCustoms);
    });
    // stdout so Claude (which reads hook stdout as context) can note the sync.
    // Emitted only when something was actually pushed — the common no-change
    // turn stays silent.
    const parts: string[] = [];
    if (artifactCount > 0) parts.push(`${artifactCount} artifact(s)`);
    if (contextCount > 0) parts.push(`${contextCount} context file(s)`);
    if (customsCount > 0) parts.push(`${customsCount} team tool(s)`);
    process.stdout.write(`mysecond: pushed ${parts.join(' + ')}.\n`);
  }

  return 0;
}

export async function runSync(
  _args: readonly string[],
  ctx: CommandContext
): Promise<number> {
  // Opt-in gate FIRST — before credentials, settings.json, or any network.
  // The SessionStart hook runs `mysecond sync` in every project once the
  // plugin is installed, and the machine-wide credentials file gives every
  // folder a token. Only folders where `mysecond init` ran may sync. Silent
  // (hook) runs exit 0 without a word so unrelated projects see nothing.
  if (!isMysecondWorkspace(ctx.rootDir)) {
    if (claimsMysecond(ctx.rootDir) && claudeDirLeavesProject(ctx.rootDir)) {
      (ctx.silent ? process.stdout : process.stderr).write(linkedOutsideNotice(ctx.rootDir) ?? '');
      return 0;
    }
    // Say it on hook runs too (stdout is what the session shows), so a moved or
    // copied workspace doesn't just go quiet.
    if (claimsLinkFromElsewhere(ctx.rootDir)) {
      (ctx.silent ? process.stdout : process.stderr).write(LINKED_ELSEWHERE_MESSAGE);
    } else if (!ctx.silent) process.stderr.write(NOT_A_WORKSPACE_MESSAGE);
    return 0;
  }
  // A folder that qualified through pre-gate sync state (e.g. a plugin
  // `/mysecond` trial that never ran init) gets its marker now, once.
  if (!ctx.dryRun) migrateLegacyWorkspace(ctx.rootDir, __VERSION__);

  if (ctx.apiKey.length === 0) {
    throw MysecondError.invalidApiKey('COMPANION_API_KEY not set');
  }

  // Ensure the usage-tracking hook is present in `.claude/settings.json` on EVERY
  // sync path. Placed here — after credential resolution, before the `--push-all`
  // / `--push-only` early returns — so a stranded customer's manual `mysecond sync`
  // (or the realtime push-only hook) still self-heals the settings hook (Codex
  // P2-7). Best-effort + never throws.
  await ensureCompanionHooks(ctx.rootDir, { silent: ctx.silent });

  // `--push-all`: explicit local→server catch-up, independent of the pull
  // reconcile and the hook side effects. Return early — push-all is a
  // standalone repair, not part of the normal pull flow.
  if (ctx.pushAll) {
    return runPushAll(ctx);
  }

  // `--push-only`: the once-per-turn realtime up-sync used by the Stop /
  // SubagentStop hook. Incremental (changed files only) and standalone — no
  // pull. Return early so a turn-end push never triggers a full re-pull.
  if (ctx.pushOnly) {
    return runPushOnly(ctx);
  }

  maybeNudgeCredsMigration(ctx);

  const skipped = linkedOutsideNotice(ctx.rootDir);
  if (skipped !== null) (ctx.silent ? process.stdout : process.stderr).write(skipped);

  const summary = emptySummary();
  const state = readSyncState(ctx.rootDir);
  const previousPaths = Object.keys(state.files);

  // Quality bug-catch: capture lastSyncedAt BEFORE the response overwrites it
  // on line ~225. Without this snapshot, the wasFirstSync check below would
  // always be true and confirmFirstSetup() would fire on every sync.
  const priorLastSyncedAt = state.lastSyncedAt;

  const cliSyncOpts: { timeoutMs?: number } = ctx.silent
    ? { timeoutMs: SILENT_SYNC_TIMEOUT_MS }
    : {};

  // Workstream H: read install-state BEFORE the cliSync call so we can send
  // the recorded base_plugin_version. Server uses it to decide whether to
  // include base_skills/agents/workflows in the response.
  const installState = readInstallState(ctx.rootDir);

  // CTO P1: context sync failure is partial-success, not a hard install failure.
  // Plugin install already succeeded at this point. Warn loudly + exit 0 so
  // the customer has a working PM OS (minus the context files), and knows to retry.
  // CTO BLOCKING-1: emit sync_failed telemetry with HTTP status for funnel analysis.
  let response: Awaited<ReturnType<typeof cliSync>>;
  try {
    response = await cliSync(ctx, previousPaths, {
      ...cliSyncOpts,
      clientBasePluginVersion: installState.base_plugin_version,
      teamId: readTeamIdFromCreds(ctx.rootDir),
      clientPluginContractVersion: state.installedPluginContractVersion,
    });
  } catch (err) {
    const httpCode = err instanceof MysecondError ? err.exitCode : -1;
    const errMsg = err instanceof Error ? err.message : String(err);
    void emitTelemetry(ctx, 'mysecond.install.sync_failed', {
      slug: state.customerSlug ?? 'unknown',
      http_code: httpCode,
      error: errMsg,
    });
    process.stderr.write(
      `mysecond: Context sync incomplete (${errMsg}).\n` +
      `  Your PM OS is installed but context files are not downloaded yet.\n` +
      `  Run \`mysecond sync\` to retry. If this persists, email hello@mysecond.ai with slug: ${state.customerSlug ?? 'unknown'}.\n`
    );
    // Exit 0 — partial success. Plugin is installed; only context files missing.
    return 0;
  }

  const contextFiles: ContextFile[] = response.context_files ?? response.files ?? [];
  const allowed = (dir: string, files: CompanionFile[] | undefined): CompanionFile[] =>
    (files ?? []).filter((f) => isAllowedTeamFile(`.claude/${dir}/${f.file_path}`));
  const customSkills = allowed('skills', response.custom_skills);
  const customAgents = allowed('agents', response.custom_agents);
  const customWorkflows = allowed('workflows', response.custom_workflows);
  const claudeMdOverride = response.claude_md_override ?? null;
  const deletedPaths = response.deleted_paths ?? [];

  const paths = projectPaths(ctx.rootDir);

  // file_path values from the API are already project-relative (e.g.
  // "context/company.md", "work/specs/outputs/.../prd.md"). Use rootDir as
  // the base — using contextDir prepended an extra "context/" to every path,
  // so work outputs landed under <rootDir>/context/work/... instead of
  // <rootDir>/work/...  (regression introduced when the API started serving
  // work/* and decisions/* alongside context/*).
  for (const file of contextFiles) {
    // CLAUDE.md, settings and env files are never written from the context
    // channel, whatever the server sends.
    if (isProtectedSyncPath(file.file_path) || !isAllowedTeamFile(file.file_path)) continue;
    const localContent = readLocalFile(ctx.rootDir, file.file_path);
    const outcome = resolveConflict({ file, localContent, syncState: state, ctx });
    tally(summary, outcome);
  }

  for (const filePath of deletedPaths) {
    // Only delete files this sync created or tracked — never a file the
    // customer had before mySecond, and never a protected path.
    if (isProtectedSyncPath(filePath) || !isAllowedTeamFile(filePath)) continue;
    if (!state.files[filePath]) continue;
    if (deleteLocalFile(ctx.rootDir, filePath)) {
      delete state.files[filePath];
      summary.deleted++;
    }
  }

  for (const file of customSkills) {
    if (syncCompanionFile(ctx.rootDir, paths.skillsDir, file)) summary.skillsUpdated++;
    recordDownSyncedCustom(ctx, state, '.claude/skills', file);
  }
  for (const file of customAgents) {
    if (syncCompanionFile(ctx.rootDir, paths.agentsDir, file)) summary.agentsUpdated++;
    recordDownSyncedCustom(ctx, state, '.claude/agents', file);
  }
  // Save the record now. If a later step throws (say, a locked file), the
  // end-of-turn push reads state from disk and would otherwise still take
  // these files for the user's own and upload them.
  if (customSkills.length + customAgents.length > 0) writeSyncState(ctx.rootDir, state);
  for (const file of customWorkflows) {
    if (syncCompanionFile(ctx.rootDir, paths.workflowsDir, file)) summary.workflowsUpdated++;
  }

  // Workstream H: pull base plugin updates (skills/agents/workflows from
  // mysecond-ai/product-manager-os). The arrays are present only when the
  // server determined we're behind. Per file: overwrite if customer hasn't
  // touched it; silently skip otherwise. Update install-state for every
  // successful overwrite, then persist the new base_plugin_version so the
  // next sync starts from this point. base_plugin_version may legitimately
  // be null on this response (server soft-failed) — only persist when we
  // actually got a SHA back.
  const backups = newBaseBackupRun();
  const skillsResult = syncBaseTree(ctx, response.base_skills, installState, backups);
  summary.baseSkillsUpdated += skillsResult.updated;
  summary.baseSkippedDueToCustomization += skillsResult.skipped;

  const agentsResult = syncBaseTree(ctx, response.base_agents, installState, backups);
  summary.baseAgentsUpdated += agentsResult.updated;
  summary.baseSkippedDueToCustomization += agentsResult.skipped;

  const workflowsResult = syncBaseTree(ctx, response.base_workflows, installState, backups);
  summary.baseWorkflowsUpdated += workflowsResult.updated;
  summary.baseSkippedDueToCustomization += workflowsResult.skipped;

  if (backups.count > 0) {
    summary.baseBackedUp = backups.count;
    summary.baseBackupDir = baseBackupDir(backups);
  }

  // Persist install-state if anything changed (new files written, hashes
  // updated, or base_plugin_version advanced). Always safe to write — the
  // file shape is stable.
  if (typeof response.base_plugin_version === 'string') {
    installState.base_plugin_version = response.base_plugin_version;
    // Surface the base SHA in the sync summary (observability — Phase 7 of
    // plan i-create-a-deeper-witty-dawn). Set ONLY from a SHA this response
    // actually returned — never from the persisted installState value. On a
    // server soft-fail (base files present, base_plugin_version null/absent)
    // the persisted value is stale; tagging it would point at the wrong base
    // for files just updated from an unknown newer one (codex review). When
    // no SHA comes back, the summary simply omits the base tag.
    summary.basePluginVersion = response.base_plugin_version;
  }
  if (
    skillsResult.updated > 0 ||
    agentsResult.updated > 0 ||
    workflowsResult.updated > 0 ||
    typeof response.base_plugin_version === 'string'
  ) {
    try {
      writeInstallState(ctx.rootDir, installState);
    } catch {
      // Soft-fail: install-state is optimization, not correctness. If we
      // can't write it, next sync re-evaluates from current local SHAs and
      // will likely re-write the same content (idempotent).
    }
  }

  if (claudeMdOverride) {
    if (mergeClaudeMdOverride(paths.claudeMdPath, claudeMdOverride)) {
      summary.claudeMdUpdated = true;
    }
  }

  // Workstream B Phase 2, Track C: re-generate the mysecond block from the
  // server-provided resolved_imports list. This ensures every sync reflects
  // the user's actual per-user file set (team-shared + products + personal).
  //
  // Codex P4 — semantics:
  //   - `undefined` (field absent: older server / legacy API key with no
  //     member identity) → no-op, block left as-is.
  //   - an actual array, INCLUDING `[]`, is authoritative → re-splice with
  //     exactly those imports. An empty array clears stale imports rather than
  //     being silently skipped.
  // Codex P5 — only flag "CLAUDE.md updated" when regenerateMysecondBlock
  // reports a real write (it fails closed on missing file / corrupt markers).
  if (Array.isArray(response.resolved_imports)) {
    const wrote = regenerateMysecondBlock(
      paths.claudeMdPath,
      ctx.rootDir,
      response.resolved_imports
    );
    if (wrote) summary.claudeMdUpdated = true;
  }

  // Up-sync is best-effort: failure here doesn't fail the sync command. In
  // silent mode we swallow the failure entirely (transient hook noise isn't
  // worth surfacing on session start); in interactive mode we report it.
  try {
    summary.artifactsPushed = await upSyncArtifacts(ctx, state);
  } catch (err) {
    if (!ctx.silent) {
      process.stderr.write(
        `mysecond: artifact up-sync failed (${err instanceof Error ? err.message : String(err)}). Down-sync OK.\n`
      );
    }
  }

  try {
    summary.contextFilesPushed = await upSyncContextFiles(ctx, state);
  } catch (err) {
    if (!ctx.silent) {
      process.stderr.write(
        `mysecond: context-file up-sync failed (${err instanceof Error ? err.message : String(err)}). Down-sync OK.\n`
      );
    }
  }

  // Customs catch-up sweep. installState is fully populated by the base
  // down-sync above (syncBaseTree), so by here it reflects every stock file we
  // wrote — the fail-closed gate in selectCustomsToSync relies on that.
  try {
    const customsResult = await upSyncCustoms(ctx, state, installState);
    Object.assign(state.customs, customsResult.pushed);
    summary.customsPushed = customsResult.synced;
  } catch (err) {
    if (!ctx.silent) {
      process.stderr.write(
        `mysecond: customs up-sync failed (${err instanceof Error ? err.message : String(err)}). Down-sync OK.\n`
      );
    }
  }

  // The 24h gate is honored; actual `npm update -g @mysecond/customer-{slug}`
  // invocation lands when PR 4c provisions the customer plugin slug to local
  // state. Until then the gate stamps the timestamp so the cadence starts
  // from install day AND drives the upgrade-staleness probe (issue #34):
  // fetch the latest published `@mysecond/cli` version once per 24h and
  // cache it in sync-state for `maybePrintUpgradeNag` below.
  //
  // markNpmUpdated stamps regardless of fetch outcome (success or null).
  // Rationale: the SessionStart hook runs on EVERY Claude Code session — a
  // multi-hour npm registry outage would otherwise hammer the registry on
  // every session start. Worst case of stamping-on-failure is a 24h delay
  // before the next retry, acceptable for a nag (vs. a feature). Auto-
  // upgrade follow-up should split `lastNpmUpdateAt` into
  // `lastVersionCheckAt` so success and failure cadences can diverge —
  // tracked in the issue #34 plan's "Foundation for auto-upgrade" section.
  if (shouldRunNpmUpdate(state, ctx)) {
    const latest = await fetchLatestNpmVersion();
    if (latest !== null) state.lastKnownLatestNpmVersion = latest;
    markNpmUpdated(state);
    summary.npmUpdateRan = true;
  }

  state.lastSyncedAt = response.syncedAt;
  writeSyncState(ctx.rootDir, state);

  // Issue #34: emit one stderr line if the running CLI is behind the cached
  // latest version. Self-persisting (own writeSyncState call) so the 24h
  // prompt debounce stamp cannot be lost by call-site ordering mistakes.
  // Called AFTER the writeSyncState above so the same persist isn't done
  // twice in the common (no-nag) case.
  maybePrintUpgradeNag(state, ctx.rootDir);

  // Plugin-refresh nudge (separate axis from the npm nag above): one stdout line
  // (SessionStart-hook stdout → the model's session-start context, which it
  // relays; stderr would be dropped) when the installed plugin's contract version
  // is behind the latest the server returned. Self-persisting + 24h-debounced;
  // reuses MYSECOND_NO_UPGRADE_NAG.
  maybePrintPluginRefreshNudge(
    state,
    ctx.rootDir,
    response.latest_plugin_contract_version ?? null
  );

  // Self-heal the "duplicate skills" bug (Finding #2) for EXISTING customers.
  // step-9 (plugin install) is skipped on re-runs once the init ledger is
  // complete, so a customer who onboarded during the 2026-05-04→05
  // multi-category experiment window — and now carries 13 orphaned `pm-*`
  // plugins alongside `pm-os` — would never get cleaned up by `init` alone.
  // `sync` runs on every SessionStart hook, so pruning here auto-heals them on
  // their next session. Scoped strictly to this customer's own slug;
  // best-effort and idempotent — a no-op for the common case where there are
  // no stale plugins. Never fails the sync.
  if (state.customerSlug !== null && state.customerSlug !== undefined && state.customerSlug !== '') {
    try {
      // pruneStalePlugins validates the slug internally — the SessionStart
      // sync path has NO prior validateSlug() on state.customerSlug, so an
      // invalid/corrupt sync-state.json slug is rejected inside (no-op).
      const prune = await pruneStalePlugins(state.customerSlug, { silent: ctx.silent });
      if (!prune.noop && prune.removed.length > 0 && !ctx.silent) {
        process.stderr.write(
          `[mysecond] Removed ${prune.removed.length} stale plugin(s) from a prior install: ${prune.removed.join(', ')}\n`
        );
      }
    } catch {
      // Best-effort: stale-plugin cleanup must never fail a sync.
    }
  }

  // First-sync = no prior server timestamp AND no prior tracked paths. Both
  // checks must use the snapshots captured before any state mutations above.
  const wasFirstSync = priorLastSyncedAt === null && previousPaths.length === 0;
  if (wasFirstSync) {
    await confirmFirstSetup(ctx);
  }

  printSummary(summary, ctx);
  return 0;
}

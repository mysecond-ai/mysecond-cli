// Workspace opt-in gate (src/lib/workspace.ts).
//
// Regression for: the pm-os plugin's hooks fire in EVERY Claude Code project,
// and the machine-wide ~/.mysecond/credentials file gives every folder a
// token — so `mysecond sync` ran in unrelated projects, overwrote their
// CLAUDE.md / context files with mySecond copies, and pushed their files up.
//
// The rules under test:
//   1. Only a folder where `mysecond init` ran (marker, or legacy init state)
//      is a workspace. A stray sync-state.json from the old ungated sync is not.
//   2. Outside a workspace, sync / push / push-all / artifact-sync / emit-event
//      make no network call and write nothing.
//   3. Inside a workspace, sync never creates or rewrites CLAUDE.md outside the
//      mySecond-marked blocks, never writes or deletes CLAUDE.md / settings via
//      the context channel, never loses a pre-existing local file (it is backed
//      up before the workspace copy lands), and never deletes a file it didn't
//      track.

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { runArtifactSync } from '../../src/commands/artifact-sync.js';
import { runEmitEvent } from '../../src/commands/emit-event.js';
import { runPushOnly, runSync } from '../../src/commands/sync.js';
import type { CommandContext } from '../../src/lib/context.js';
import { sha256 } from '../../src/lib/files.js';
import {
  earlierPathSpellings,
  findMysecondWorkspace,
  isMysecondWorkspace,
  isProtectedSyncPath,
  linkRecordPath,
  markMysecondWorkspace,
  workspaceMarkerPath,
} from '../../src/lib/workspace.js';
import { writeInstallState } from '../../src/lib/install-state.js';
import { optInWorkspace, plantEarlierSync } from '../helpers/workspace.js';

const OTHER_CLAUDE_MD = '# Side project\n\nThese are my own instructions. Do not touch.\n';
const OTHER_COMPANY_MD = '# Side project company\n\nNot a mySecond file.\n';

function tmp(prefix: string): string {
  return mkdtempSync(join(tmpdir(), `mysecond-optin-${prefix}-`));
}

// An unrelated project that looks like the reported case: its own CLAUDE.md
// and context/ folder, never initialized for mySecond.
function otherProject(): string {
  const root = tmp('other');
  writeFileSync(join(root, 'CLAUDE.md'), OTHER_CLAUDE_MD);
  mkdirSync(join(root, 'context'), { recursive: true });
  writeFileSync(join(root, 'context/company.md'), OTHER_COMPANY_MD);
  mkdirSync(join(root, 'work/specs/outputs'), { recursive: true });
  writeFileSync(join(root, 'work/specs/outputs/prd-thing-2026-01-01.md'), '# PRD\n');
  return root;
}

function ctx(rootDir: string, overrides: Partial<CommandContext> = {}): CommandContext {
  return {
    apiBase: 'https://app.mysecond.ai',
    apiKey: 'msd_test_token',
    rootDir,
    silent: true,
    dryRun: false,
    forceUpdate: false,
    fix: false,
    resume: false,
    authOnly: false,
    pushAll: false,
    pushOnly: false,
    strategy: 'cloud-wins',
    ...overrides,
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function stubStdin(payload: string): void {
  const stream = Readable.from([payload]);
  (stream as unknown as { setEncoding: (e: string) => void }).setEncoding = () => {};
  Object.defineProperty(process, 'stdin', { value: stream, configurable: true });
}

function snapshot(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (dir: string, rel: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const r = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(join(dir, entry.name), r);
      else out[r] = readFileSync(join(dir, entry.name), 'utf8');
    }
  };
  walk(root, '');
  return out;
}

let originalFetch: typeof fetch;
let fetchMock: ReturnType<typeof vi.fn>;
let originalStdin: NodeJS.ReadStream;
let originalHome: string | undefined;
let stderrSpy: ReturnType<typeof vi.spyOn>;
let stdoutSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  originalFetch = globalThis.fetch;
  fetchMock = vi.fn().mockResolvedValue(jsonResponse({ synced: 0 }));
  globalThis.fetch = fetchMock as unknown as typeof fetch;
  originalStdin = process.stdin;
  originalHome = process.env.HOME;
  process.env.HOME = tmp('home');
  stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  Object.defineProperty(process, 'stdin', { value: originalStdin, configurable: true });
  if (originalHome === undefined) delete process.env.HOME;
  else process.env.HOME = originalHome;
  stderrSpy.mockRestore();
  stdoutSpy.mockRestore();
});

describe('isMysecondWorkspace — explicit opt-in only', () => {
  it('a plain folder is not a workspace', () => {
    expect(isMysecondWorkspace(otherProject())).toBe(false);
  });

  it('a sync-state.json with no completed pull (push / artifact-sync only) does NOT opt a folder in', () => {
    const root = otherProject();
    mkdirSync(join(root, '.claude'), { recursive: true });
    // push / artifact-sync write sync-state via updateSyncState but never
    // lastSyncedAt; customerId defaults to null.
    writeFileSync(
      join(root, '.claude/sync-state.json'),
      JSON.stringify({
        artifacts: { 'work/specs/outputs/prd-thing-2026-01-01.md': { hash: 'a', pushedAt: 'x' } },
        lastSyncedAt: null,
        initCompletedSteps: [],
        customerId: null,
        customerSlug: null,
      })
    );
    expect(isMysecondWorkspace(root)).toBe(false);
  });

  it('the init marker opts a folder in, and marking is idempotent', () => {
    const root = tmp('marked');
    markMysecondWorkspace(root, '9.9.9');
    const first = readFileSync(workspaceMarkerPath(root), 'utf8');
    markMysecondWorkspace(root, '9.9.10');
    expect(readFileSync(workspaceMarkerPath(root), 'utf8')).toBe(first);
    expect(isMysecondWorkspace(root)).toBe(true);
  });

  it('legacy installs (init ran before the marker existed) still count', () => {
    const bySlug = tmp('legacy-slug');
    mkdirSync(join(bySlug, '.claude'), { recursive: true });
    writeFileSync(
      join(bySlug, '.claude/sync-state.json'),
      JSON.stringify({ customerSlug: 'acme-x1', initCompletedSteps: [] })
    );
    expect(isMysecondWorkspace(plantEarlierSync(bySlug))).toBe(true);

    const byLedger = tmp('legacy-ledger');
    mkdirSync(join(byLedger, '.claude'), { recursive: true });
    writeFileSync(
      join(byLedger, '.claude/sync-state.json'),
      JSON.stringify({ customerSlug: null, initCompletedSteps: [1, 2, 3] })
    );
    expect(isMysecondWorkspace(plantEarlierSync(byLedger))).toBe(true);
  });

  it('findMysecondWorkspace walks up from a subfolder, and returns null outside', () => {
    const root = optInWorkspace(tmp('walk'));
    const sub = join(root, 'work/specs');
    mkdirSync(sub, { recursive: true });
    expect(findMysecondWorkspace(sub)).toBe(root);
    expect(findMysecondWorkspace(otherProject())).toBeNull();
  });

  it('protects CLAUDE.md, settings, env and state files from the context channel', () => {
    for (const p of [
      'CLAUDE.md',
      'claude.md',
      'context/CLAUDE.md',
      '.claude/CLAUDE.md',
      'CLAUDE.local.md',
      'AGENTS.md',
      '.env',
      '.env.local',
      '.mcp.json',
      '.claude/settings.json',
      '.claude/settings.local.json',
      '.claude/sync-state.json',
      '.claude/mysecond-workspace.json',
    ]) {
      expect(isProtectedSyncPath(p), p).toBe(true);
    }
    // Spellings that normalize to a protected file before the write.
    for (const p of [
      '.claude//settings.json',
      '.claude/./settings.json',
      './.claude/settings.json',
      '.claude/./mysecond-workspace.json',
      'context/../CLAUDE.md',
      '.claude\\settings.json',
      'CLAUDE.md.',
      'CLAUDE.md ',
      '.CLAUDE/Settings.json',
    ]) {
      expect(isProtectedSyncPath(p), p).toBe(true);
    }
    for (const p of ['context/company.md', 'work/specs/outputs/prd-x.md', 'decisions/0001.md']) {
      expect(isProtectedSyncPath(p), p).toBe(false);
    }
  });
});

describe('outside a workspace: nothing runs, nothing is sent, nothing is written', () => {
  it('SessionStart `sync --silent` exits 0 with no network and leaves every file untouched', async () => {
    const root = otherProject();
    const before = snapshot(root);
    const code = await runSync([], ctx(root));
    expect(code).toBe(0);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(snapshot(root)).toEqual(before);
    expect(existsSync(join(root, '.claude'))).toBe(false); // no settings.json, no sync-state
    expect(stdoutSpy).not.toHaveBeenCalled(); // nothing injected into the other project's session
  });

  it('a manual `mysecond sync` explains how to opt in instead of syncing', async () => {
    const root = otherProject();
    const code = await runSync([], ctx(root, { silent: false }));
    expect(code).toBe(0);
    expect(fetchMock).not.toHaveBeenCalled();
    const err = stderrSpy.mock.calls.map((c) => String(c[0])).join('');
    expect(err).toContain("isn't a mySecond workspace");
    expect(err).toContain('mysecond link');
  });

  it('still refuses when only a push-written sync-state.json is present', async () => {
    const root = otherProject();
    mkdirSync(join(root, '.claude'), { recursive: true });
    writeFileSync(
      join(root, '.claude/sync-state.json'),
      JSON.stringify({ files: {}, customerId: null, customerSlug: null, initCompletedSteps: [] })
    );
    const before = snapshot(root);
    expect(await runSync([], ctx(root))).toBe(0);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(snapshot(root)).toEqual(before);
  });

  it('`sync --push-all` does not push the folder\'s files', async () => {
    const root = otherProject();
    expect(await runSync([], ctx(root, { pushAll: true, silent: false }))).toBe(0);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('the turn-end `push` hook does not push the folder\'s files', async () => {
    const root = otherProject();
    const before = snapshot(root);
    expect(await runPushOnly(ctx(root))).toBe(0);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(snapshot(root)).toEqual(before);
  });

  it('the PostToolUse `artifact-sync` hook does not push a written context file', async () => {
    const root = otherProject();
    stubStdin(
      JSON.stringify({
        tool_name: 'Write',
        tool_input: { file_path: join(root, 'context/company.md') },
      })
    );
    expect(await runArtifactSync([], ctx(root))).toBe(0);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('`emit-event` sends nothing, even with a stray sync-state.json carrying "customerId"', async () => {
    const root = otherProject();
    mkdirSync(join(root, '.claude'), { recursive: true });
    writeFileSync(join(root, '.claude/sync-state.json'), JSON.stringify({ customerId: null }));
    stubStdin(
      JSON.stringify({
        hook_event_name: 'PostToolUse',
        tool_name: 'Skill',
        tool_input: { skill: 'prd-generator' },
        session_id: `sess_${Date.now()}`,
        cwd: root,
      })
    );
    expect(await runEmitEvent([], ctx(root))).toBe(0);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('inside a workspace: sync never clobbers the customer\'s own files', () => {
  function workspace(): string {
    const root = optInWorkspace(tmp('ws'));
    // Pre-seed sync-state so the npm registry probe stays closed and no
    // stale-plugin prune runs (customerSlug null).
    writeFileSync(
      join(root, '.claude/sync-state.json'),
      JSON.stringify({
        files: {},
        artifacts: {},
        contextFiles: {},
        lastSyncedAt: '2026-11-01T00:00:00.000Z',
        lastNpmUpdateAt: new Date().toISOString(),
        initCompletedSteps: [],
        customerSlug: null,
      })
    );
    return root;
  }

  function serveSync(body: Record<string, unknown>): void {
    fetchMock.mockImplementation(async (url: string | URL) => {
      if (String(url).includes('/cli-sync')) {
        return jsonResponse({
          context_files: [],
          custom_skills: [],
          custom_agents: [],
          custom_workflows: [],
          claude_md_override: null,
          deleted_paths: [],
          syncedAt: new Date().toISOString(),
          ...body,
        });
      }
      return jsonResponse({ synced: 0, skipped: 0 });
    });
  }

  function cloudFile(file_path: string, content: string): Record<string, unknown> {
    return {
      file_path,
      content,
      current_hash: sha256(content),
      last_edited_at: new Date().toISOString(),
    };
  }

  it('never writes CLAUDE.md (or settings) sent through context_files', async () => {
    const root = workspace();
    writeFileSync(join(root, 'CLAUDE.md'), OTHER_CLAUDE_MD);
    serveSync({
      context_files: [
        cloudFile('CLAUDE.md', '# mySecond CLAUDE.md\n'),
        cloudFile('.claude/settings.json', '{"hooks":{}}'),
        cloudFile('context/product.md', '# Product\n'),
      ],
    });
    expect(await runSync([], ctx(root))).toBe(0);
    expect(readFileSync(join(root, 'CLAUDE.md'), 'utf8')).toBe(OTHER_CLAUDE_MD);
    expect(readFileSync(join(root, 'context/product.md'), 'utf8')).toBe('# Product\n');
    const settings = readFileSync(join(root, '.claude/settings.json'), 'utf8');
    expect(settings).not.toBe('{"hooks":{}}');
  });

  it('a pre-existing local context file is never lost: it is saved before the workspace copy lands', async () => {
    // Inside an opted-in workspace the team's version is used (the /mysecond
    // flow tells the user so), and the user's own copy is kept in
    // .claude/sync-conflicts/.
    const root = workspace();
    mkdirSync(join(root, 'context'), { recursive: true });
    writeFileSync(join(root, 'context/company.md'), OTHER_COMPANY_MD);
    serveSync({ context_files: [cloudFile('context/company.md', '# mySecond company\n')] });

    expect(await runSync([], ctx(root, { strategy: 'cloud-wins' }))).toBe(0);
    expect(readFileSync(join(root, 'context/company.md'), 'utf8')).toBe('# mySecond company\n');
    const copies = readdirSync(join(root, '.claude/sync-conflicts'));
    expect(copies).toHaveLength(1);
    expect(readFileSync(join(root, '.claude/sync-conflicts', copies[0]!), 'utf8')).toBe(
      OTHER_COMPANY_MD
    );
  });

  it('never deletes CLAUDE.md or a file sync did not create', async () => {
    const root = workspace();
    writeFileSync(join(root, 'CLAUDE.md'), OTHER_CLAUDE_MD);
    mkdirSync(join(root, 'context'), { recursive: true });
    writeFileSync(join(root, 'context/mine.md'), 'mine\n');
    serveSync({ deleted_paths: ['CLAUDE.md', 'context/mine.md'] });
    expect(await runSync([], ctx(root))).toBe(0);
    expect(readFileSync(join(root, 'CLAUDE.md'), 'utf8')).toBe(OTHER_CLAUDE_MD);
    expect(readFileSync(join(root, 'context/mine.md'), 'utf8')).toBe('mine\n');
  });

  it('team override: never creates CLAUDE.md', async () => {
    const root = workspace();
    serveSync({ claude_md_override: 'Team rule: be brief.' });
    expect(await runSync([], ctx(root))).toBe(0);
    expect(existsSync(join(root, 'CLAUDE.md'))).toBe(false);
  });

  it('team override: leaves a CLAUDE.md with no mySecond markers byte-for-byte alone', async () => {
    const root = workspace();
    writeFileSync(join(root, 'CLAUDE.md'), OTHER_CLAUDE_MD);
    serveSync({ claude_md_override: 'Team rule: be brief.' });
    expect(await runSync([], ctx(root))).toBe(0);
    expect(readFileSync(join(root, 'CLAUDE.md'), 'utf8')).toBe(OTHER_CLAUDE_MD);
  });

  it('team override: splices into a mySecond-marked CLAUDE.md and keeps the rest', async () => {
    const root = workspace();
    const base =
      '# My notes\n\nKeep me.\n\n<!-- mysecond-start -->\n@context/company.md\n<!-- mysecond-end -->\n';
    writeFileSync(join(root, 'CLAUDE.md'), base);
    serveSync({ claude_md_override: 'Team rule: be brief.' });
    expect(await runSync([], ctx(root))).toBe(0);
    const after = readFileSync(join(root, 'CLAUDE.md'), 'utf8');
    expect(after.startsWith(base)).toBe(true);
    expect(after).toContain('<!-- TEAM_OVERRIDE:START -->\nTeam rule: be brief.\n<!-- TEAM_OVERRIDE:END -->');
  });
});

describe('`mysecond link` — opt-in without init (plugin /mysecond login flow)', () => {
  it('links a folder so sync then runs there', async () => {
    const { runLink } = await import('../../src/commands/link.js');
    const root = otherProject();
    expect(isMysecondWorkspace(root)).toBe(false);
    expect(await runLink([], ctx(root, { silent: false }))).toBe(0);
    expect(isMysecondWorkspace(root)).toBe(true);
    expect(readFileSync(workspaceMarkerPath(root), 'utf8')).toContain('mysecond link');
    // Linking writes only the marker: the folder's own files are untouched.
    expect(readFileSync(join(root, 'CLAUDE.md'), 'utf8')).toBe(OTHER_CLAUDE_MD);
    expect(readFileSync(join(root, 'context/company.md'), 'utf8')).toBe(OTHER_COMPANY_MD);

    fetchMock.mockImplementation(async (url: string | URL) =>
      String(url).includes('/cli-sync')
        ? jsonResponse({ context_files: [], deleted_paths: [], syncedAt: new Date().toISOString() })
        : jsonResponse({ synced: 0, skipped: 0 })
    );
    expect(await runSync([], ctx(root))).toBe(0);
    expect(fetchMock.mock.calls.some((c) => String(c[0]).includes('/cli-sync'))).toBe(true);
  });

  it('is idempotent and writes nothing on --dry-run', async () => {
    const { runLink } = await import('../../src/commands/link.js');
    const dry = otherProject();
    expect(await runLink([], ctx(dry, { dryRun: true }))).toBe(0);
    expect(isMysecondWorkspace(dry)).toBe(false);

    const root = otherProject();
    await runLink([], ctx(root));
    const first = readFileSync(workspaceMarkerPath(root), 'utf8');
    expect(await runLink([], ctx(root))).toBe(0);
    expect(readFileSync(workspaceMarkerPath(root), 'utf8')).toBe(first);
  });

  it('refuses to link a forbidden root like the home .claude folder', async () => {
    const { runLink } = await import('../../src/commands/link.js');
    const home = process.env.HOME!;
    const dotClaude = join(home, '.claude');
    mkdirSync(dotClaude, { recursive: true });
    // isForbiddenProjectDir reads homedir(); only assert when HOME is honored.
    if (homedir() === home) {
      expect(await runLink([], ctx(dotClaude))).toBe(1);
      expect(isMysecondWorkspace(dotClaude)).toBe(false);
    }
  });

  it('refuses to link the home folder, and a marker there never counts', async () => {
    const { runLink } = await import('../../src/commands/link.js');
    const home = process.env.HOME!;
    if (homedir() === home) {
      expect(await runLink([], ctx(home))).toBe(1);
      expect(existsSync(workspaceMarkerPath(home))).toBe(false);
      // Even a hand-written marker in ~ is ignored, so projects under ~ stay quiet.
      markMysecondWorkspace(home, 'test', 'link');
      expect(isMysecondWorkspace(home)).toBe(false);
      const sub = join(home, 'side-project');
      mkdirSync(sub, { recursive: true });
      expect(findMysecondWorkspace(sub)).toBeNull();
    }
  });

  it('`unlink` in a subfolder wins over a linked parent', async () => {
    const { runUnlink } = await import('../../src/commands/unlink.js');
    const parent = tmp('parent');
    optInWorkspace(parent);
    const sub = join(parent, 'nested');
    mkdirSync(sub, { recursive: true });
    expect(findMysecondWorkspace(sub)).toBe(parent);
    expect(await runUnlink([], ctx(sub))).toBe(0);
    expect(findMysecondWorkspace(sub)).toBeNull();
    expect(findMysecondWorkspace(join(sub, 'deeper'))).toBeNull();
  });
});

describe('a folder cannot opt itself in', () => {
  function planted(kind: 'marker' | 'sync-state'): string {
    const root = otherProject();
    mkdirSync(join(root, '.claude'), { recursive: true });
    if (kind === 'marker') writeFileSync(workspaceMarkerPath(root), '{"schema_version":1}\n');
    else
      writeFileSync(
        join(root, '.claude/sync-state.json'),
        JSON.stringify({ customerSlug: 'acme-x1', initCompletedSteps: [1], lastSyncedAt: 'x' })
      );
    return root;
  }

  for (const kind of ['marker', 'sync-state'] as const) {
    it(`a ${kind} that came with the folder sends nothing and changes nothing`, async () => {
      const root = planted(kind);
      const before = snapshot(root);
      expect(isMysecondWorkspace(root)).toBe(false);
      expect(findMysecondWorkspace(join(root, 'context'))).toBeNull();
      expect(await runSync([], ctx(root))).toBe(0);
      expect(await runSync([], ctx(root, { pushAll: true }))).toBe(0);
      expect(await runPushOnly(ctx(root))).toBe(0);
      stubStdin(
        JSON.stringify({
          tool_name: 'Write',
          tool_input: { file_path: join(root, 'context/company.md') },
        })
      );
      expect(await runArtifactSync([], ctx(root))).toBe(0);
      stubStdin(
        JSON.stringify({
          hook_event_name: 'PostToolUse',
          tool_name: 'Skill',
          tool_input: { skill: 'prd-generator' },
          session_id: `sess_${Date.now()}`,
          cwd: root,
        })
      );
      expect(await runEmitEvent([], ctx(root))).toBe(0);
      expect(fetchMock).not.toHaveBeenCalled();
      expect(snapshot(root)).toEqual(before);
      // The session is told why, so a moved or copied workspace doesn't go quiet.
      expect(stdoutSpy.mock.calls.map((c) => String(c[0])).join('')).toContain(
        "has no record of linking it"
      );
    });
  }

  it('`mysecond link` turns such a folder on, and `unlink` removes the record', async () => {
    const { runUnlink } = await import('../../src/commands/unlink.js');
    const { runLink } = await import('../../src/commands/link.js');
    const root = planted('marker');
    expect(await runLink([], ctx(root))).toBe(0);
    expect(isMysecondWorkspace(root)).toBe(true);
    expect(await runUnlink([], ctx(root))).toBe(0);
    expect(isMysecondWorkspace(root)).toBe(false);
    expect(existsSync(linkRecordPath(root))).toBe(false);
  });
});

describe('upgrade path: folders linked by 1.13 keep syncing', () => {
  it('a marker plus an earlier sync counts, and sync records the folder', async () => {
    const root = plantEarlierSync(tmp('v113'));
    mkdirSync(join(root, '.claude'), { recursive: true });
    const marker = '{"schema_version":1,"linkedBy":"mysecond link (cli 1.13.1)"}\n';
    writeFileSync(workspaceMarkerPath(root), marker);
    expect(isMysecondWorkspace(root)).toBe(true);
    fetchMock.mockImplementation(async (url: string | URL) =>
      String(url).includes('/cli-sync')
        ? jsonResponse({ context_files: [], deleted_paths: [], syncedAt: new Date().toISOString() })
        : jsonResponse({ synced: 0, skipped: 0 })
    );
    expect(await runSync([], ctx(root))).toBe(0);
    expect(fetchMock.mock.calls.some((c) => String(c[0]).includes('/cli-sync'))).toBe(true);
    expect(existsSync(linkRecordPath(root))).toBe(true);
    expect(readFileSync(workspaceMarkerPath(root), 'utf8')).toBe(marker);
  });

  it('an earlier sync still counts when the path was spelled another way', () => {
    const root = tmp('spelled');
    writeInstallState(`${root}/`, { base_plugin_version: 'a'.repeat(40), files: {} });
    mkdirSync(join(root, '.claude'), { recursive: true });
    writeFileSync(workspaceMarkerPath(root), '{"schema_version":1}\n');
    expect(isMysecondWorkspace(root)).toBe(true);
    expect(isMysecondWorkspace(`${root}/`)).toBe(true);
  });

  it('covers the Windows spellings of one folder', () => {
    const all = earlierPathSpellings('C:\\Users\\pm\\ws', 'win32');
    for (const p of ['C:\\Users\\pm\\ws', 'C:/Users/pm/ws', 'c:\\Users\\pm\\ws', 'c:/Users/pm/ws', 'C:\\Users\\pm\\ws\\']) {
      expect(all).toContain(p);
    }
  });

  it("a record alone doesn't link a new folder made at the same path", () => {
    const root = optInWorkspace(tmp('reused'));
    expect(isMysecondWorkspace(root)).toBe(true);
    rmSync(join(root, '.claude'), { recursive: true });
    expect(isMysecondWorkspace(root)).toBe(false);
  });

  it('a record for another folder does not count', () => {
    const root = optInWorkspace(tmp('record'));
    writeFileSync(linkRecordPath(root), JSON.stringify({ schema_version: 1, folder: '/elsewhere' }));
    expect(isMysecondWorkspace(root)).toBe(false);
  });

  it('a symlink to a linked folder is the same workspace', () => {
    const root = optInWorkspace(tmp('real'));
    const alias = join(tmp('alias'), 'ws');
    symlinkSync(root, alias, 'dir');
    expect(isMysecondWorkspace(alias)).toBe(true);
  });
});

describe('upgrade path: folders that synced before the gate keep syncing', () => {
  // The plugin /mysecond flow never runs init: it signs in and runs
  // `mysecond sync`, which leaves this sync-state shape behind.
  function pluginTrialFolder(): string {
    const root = tmp('trial');
    mkdirSync(join(root, '.claude/skills/welcome'), { recursive: true });
    writeFileSync(join(root, '.claude/skills/welcome/SKILL.md'), '---\nname: welcome\n---\n');
    mkdirSync(join(root, 'context'), { recursive: true });
    writeFileSync(join(root, 'context/company.md'), '# Acme\n');
    writeFileSync(
      join(root, '.claude/sync-state.json'),
      JSON.stringify({
        files: { 'context/company.md': { localHash: sha256('# Acme\n'), cloudHash: sha256('# Acme\n'), lastSyncedAt: 'x' } },
        artifacts: {},
        contextFiles: {},
        lastSyncedAt: '2026-12-10T00:00:00.000Z',
        lastNpmUpdateAt: new Date().toISOString(),
        initCompletedSteps: [],
        customerId: null,
        customerSlug: null,
      })
    );
    return plantEarlierSync(root);
  }

  function serveEmptySync(): void {
    fetchMock.mockImplementation(async (url: string | URL) =>
      String(url).includes('/cli-sync')
        ? jsonResponse({ context_files: [], deleted_paths: [], syncedAt: new Date().toISOString() })
        : jsonResponse({ synced: 0, skipped: 0 })
    );
  }

  it('a /mysecond trial folder (completed pull, no init) counts, and sync writes its marker once', async () => {
    const root = pluginTrialFolder();
    expect(isMysecondWorkspace(root)).toBe(true);
    expect(existsSync(workspaceMarkerPath(root))).toBe(false);

    serveEmptySync();
    expect(await runSync([], ctx(root))).toBe(0);
    expect(fetchMock.mock.calls.some((c) => String(c[0]).includes('/cli-sync'))).toBe(true);
    const marker = readFileSync(workspaceMarkerPath(root), 'utf8');
    expect(marker).toContain('migrated');

    // Idempotent: a second sync keeps the original marker.
    expect(await runSync([], ctx(root))).toBe(0);
    expect(readFileSync(workspaceMarkerPath(root), 'utf8')).toBe(marker);
  });

  it('the turn-end push keeps working in a /mysecond trial folder', async () => {
    const root = pluginTrialFolder();
    mkdirSync(join(root, 'work/specs/outputs'), { recursive: true });
    writeFileSync(join(root, 'work/specs/outputs/prd-x-2026-12-21.md'), '# PRD\n');
    fetchMock.mockResolvedValue(jsonResponse({ synced: 1, skipped: 0 }));
    expect(await runPushOnly(ctx(root))).toBe(0);
    expect(fetchMock).toHaveBeenCalled();
  });

  it('`mysecond unlink` stops a legacy folder for good; `link` turns it back on', async () => {
    const { runUnlink } = await import('../../src/commands/unlink.js');
    const { runLink } = await import('../../src/commands/link.js');
    const root = pluginTrialFolder();
    const before = snapshot(root);

    expect(await runUnlink([], ctx(root))).toBe(0);
    expect(isMysecondWorkspace(root)).toBe(false);
    // Only the marker was added.
    const after = snapshot(root);
    delete after['.claude/mysecond-workspace.json'];
    expect(after).toEqual(before);

    expect(await runSync([], ctx(root))).toBe(0);
    expect(await runPushOnly(ctx(root))).toBe(0);
    expect(fetchMock).not.toHaveBeenCalled();

    expect(await runLink([], ctx(root))).toBe(0);
    expect(isMysecondWorkspace(root)).toBe(true);
  });

  it('the home folder never counts through legacy state alone', () => {
    const home = process.env.HOME!;
    mkdirSync(join(home, '.claude'), { recursive: true });
    writeFileSync(
      join(home, '.claude/sync-state.json'),
      JSON.stringify({ lastSyncedAt: '2026-12-10T00:00:00.000Z' })
    );
    if (homedir() === home) {
      expect(isMysecondWorkspace(home)).toBe(false);
      const sub = join(home, 'some-project');
      mkdirSync(sub, { recursive: true });
      expect(findMysecondWorkspace(sub)).toBeNull();
    }
  });
});

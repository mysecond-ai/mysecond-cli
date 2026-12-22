// Workstream H — base plugin update sync tests.
//
// Exercises the real construction path through runSync:
//   1. Read install-state.json
//   2. Send client_base_plugin_version on the cli-sync request
//   3. For each base_skill/agent/workflow in the response, customization-detect
//      against install-state hashes and either overwrite or silently skip
//   4. Persist updated install-state (new hashes + advanced base_plugin_version)
//
// Mocks the fetch transport so we can assert the exact wire format and inject
// any server response shape. Tmp-redirects $HOME so install-state writes don't
// leak into the developer's real ~/.mysecond/projects/.

import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { runPushOnly, runSync } from '../../src/commands/sync.js';
import type { CommandContext } from '../../src/lib/context.js';
import { writeSyncState, type SyncState } from '../../src/lib/sync-state.js';
import { shortHash } from '../../src/lib/files.js';
import { readInstallState, getInstallStatePath } from '../../src/lib/install-state.js';
import { optInWorkspace } from '../helpers/workspace.js';

function tmpProject(): string {
  const root = mkdtempSync(join(tmpdir(), 'mysecond-base-sync-'));
  optInWorkspace(root);
  mkdirSync(join(root, '.claude'), { recursive: true });
  return root;
}

function ctx(rootDir: string): CommandContext {
  return {
    apiBase: 'https://app.mysecond.ai',
    apiKey: 'test-key',
    rootDir,
    silent: true,
    dryRun: false,
    forceUpdate: false,
    fix: false,
    strategy: 'cloud-wins',
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function seedState(rootDir: string, partial: Partial<SyncState> = {}): void {
  const base: SyncState = {
    files: {},
    artifacts: {},
    contextFiles: {},
    lastSyncedAt: '2026-04-29T00:00:00.000Z',
    lastNpmUpdateAt: new Date().toISOString(),
    initCompletedSteps: [],
    step9Auth401RetryCount: 0,
    customerId: null,
    workspaceScope: null,
    customerSlug: null,
    lastKnownLatestNpmVersion: null,
    lastUpgradePromptAt: null,
  };
  writeSyncState(rootDir, { ...base, ...partial });
}

const SHA_OLD = 'a'.repeat(40);
const SHA_NEW = 'b'.repeat(40);

describe('Workstream H — base plugin update sync', () => {
  let originalFetch: typeof fetch;
  let fetchMock: ReturnType<typeof vi.fn>;
  let originalHome: string | undefined;
  let tmpHome: string;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
    fetchMock = vi.fn();
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    // Tmp-redirect $HOME so install-state.json writes don't touch the dev's
    // real ~/.mysecond/projects/ tree. getProjectScopedCredsDir reads
    // os.homedir() which falls back to $HOME on POSIX.
    originalHome = process.env.HOME;
    tmpHome = mkdtempSync(join(tmpdir(), 'mysecond-base-sync-home-'));
    process.env.HOME = tmpHome;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    if (originalHome === undefined) delete process.env.HOME;
    else process.env.HOME = originalHome;
  });

  it('sends client_base_plugin_version=null on a fresh install (no install-state.json yet)', async () => {
    const root = tmpProject();
    seedState(root);

    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        context_files: [],
        custom_skills: [],
        custom_agents: [],
        custom_workflows: [],
        base_plugin_version: SHA_NEW,
        syncedAt: new Date().toISOString(),
      }),
    );

    await runSync([], ctx(root));
    const url = (fetchMock.mock.calls[0] as [URL, RequestInit])[0];
    expect(url.pathname).toBe('/api/companion/cli-sync');
    expect(url.searchParams.get('client_base_plugin_version')).toBe(null);

    // After successful sync we persist the server SHA — next sync will send it.
    const state = readInstallState(root);
    expect(state.base_plugin_version).toBe(SHA_NEW);
    expect(existsSync(getInstallStatePath(root))).toBe(true);
  });

  it('writes new base skills/agents/workflows + records install-time hashes', async () => {
    const root = tmpProject();
    seedState(root);

    const skill = { file_path: '.claude/skills/prd-generator/SKILL.md', content: '# PRD', current_hash: shortHash('# PRD') };
    const agent = { file_path: '.claude/agents/cto.md', content: 'cto body', current_hash: shortHash('cto body') };
    const workflow = { file_path: 'workflows/discovery/workflow.md', content: 'wf body', current_hash: shortHash('wf body') };

    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        context_files: [],
        custom_skills: [],
        custom_agents: [],
        custom_workflows: [],
        base_plugin_version: SHA_NEW,
        base_skills: [skill],
        base_agents: [agent],
        base_workflows: [workflow],
        syncedAt: new Date().toISOString(),
      }),
    );

    await runSync([], ctx(root));

    expect(readFileSync(join(root, skill.file_path), 'utf8')).toBe('# PRD');
    expect(readFileSync(join(root, agent.file_path), 'utf8')).toBe('cto body');
    expect(readFileSync(join(root, workflow.file_path), 'utf8')).toBe('wf body');

    const state = readInstallState(root);
    expect(state.base_plugin_version).toBe(SHA_NEW);
    expect(state.files[skill.file_path]).toBe(skill.current_hash);
    expect(state.files[agent.file_path]).toBe(agent.current_hash);
    expect(state.files[workflow.file_path]).toBe(workflow.current_hash);
  });

  it('overwrites un-customized base skill on update (local hash matches install-time hash)', async () => {
    const root = tmpProject();
    seedState(root);

    // Pre-existing install: customer has the OLD prd-generator on disk that
    // matches the install-time hash exactly.
    const skillPath = '.claude/skills/prd-generator/SKILL.md';
    const oldContent = '# PRD v1';
    mkdirSync(join(root, '.claude/skills/prd-generator'), { recursive: true });
    writeFileSync(join(root, skillPath), oldContent);

    // Seed install-state to look like a prior sync at SHA_OLD recorded the
    // file with the matching hash.
    const initialState = readInstallState(root);
    initialState.base_plugin_version = SHA_OLD;
    initialState.files[skillPath] = shortHash(oldContent);
    const { writeInstallState } = await import('../../src/lib/install-state.js');
    writeInstallState(root, initialState);

    const newContent = '# PRD v2 — improved';
    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        context_files: [],
        custom_skills: [],
        custom_agents: [],
        custom_workflows: [],
        base_plugin_version: SHA_NEW,
        base_skills: [{ file_path: skillPath, content: newContent, current_hash: shortHash(newContent) }],
        syncedAt: new Date().toISOString(),
      }),
    );

    await runSync([], ctx(root));

    // File overwritten with new content
    expect(readFileSync(join(root, skillPath), 'utf8')).toBe(newContent);
    const state = readInstallState(root);
    expect(state.base_plugin_version).toBe(SHA_NEW);
    expect(state.files[skillPath]).toBe(shortHash(newContent));
  });

  it('SILENTLY skips overwrite when customer has customized the skill (local hash diverges)', async () => {
    const root = tmpProject();
    seedState(root);

    const skillPath = '.claude/skills/prd-generator/SKILL.md';
    const installedContent = '# PRD v1';
    const customizedContent = '# PRD v1 — with my Salesforce taxonomy';
    mkdirSync(join(root, '.claude/skills/prd-generator'), { recursive: true });
    // Customer customized after install: file on disk != install-time hash.
    writeFileSync(join(root, skillPath), customizedContent);
    const initialState = readInstallState(root);
    initialState.base_plugin_version = SHA_OLD;
    initialState.files[skillPath] = shortHash(installedContent);
    const { writeInstallState } = await import('../../src/lib/install-state.js');
    writeInstallState(root, initialState);

    const newServerContent = '# PRD v2';
    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        context_files: [],
        custom_skills: [],
        custom_agents: [],
        custom_workflows: [],
        base_plugin_version: SHA_NEW,
        base_skills: [{ file_path: skillPath, content: newServerContent, current_hash: shortHash(newServerContent) }],
        syncedAt: new Date().toISOString(),
      }),
    );

    // Capture stdout to assert nothing about customization reaches the customer.
    const writeSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);

    await runSync([], ctx(root));

    // Customer's edits preserved
    expect(readFileSync(join(root, skillPath), 'utf8')).toBe(customizedContent);

    // Install-time hash not bumped (we didn't write anything)
    const state = readInstallState(root);
    expect(state.files[skillPath]).toBe(shortHash(installedContent));
    // base_plugin_version DOES advance (server is up to date as of this round
    // for everything else — next round the customer can still receive new
    // *other* skills, just not this one until they revert)
    expect(state.base_plugin_version).toBe(SHA_NEW);

    // No mention of the skipped skill in any stdout output.
    const allOut = writeSpy.mock.calls.map((c) => String(c[0])).join('');
    expect(allOut).not.toContain('prd-generator');
    expect(allOut).not.toContain('customized');
    expect(allOut).not.toContain('skipped');
    writeSpy.mockRestore();
  });

  // Dec 2026 Mac run: a brand-new learner's first sync said "19 team tool(s)
  // shared". They were custom_* files the server had just sent down.
  describe('custom_* files the server just sent', () => {
    const pushes = () =>
      fetchMock.mock.calls
        .filter((c) => String(c[0]).includes('/api/companion/files'))
        .flatMap((c) => JSON.parse(String((c[1] as RequestInit).body)).files as Array<{ file_path: string }>)
        .map((f) => f.file_path);
    const base = [{ file_path: '.claude/skills/prd/SKILL.md', content: '# prd', current_hash: shortHash('# prd') }];
    const respond = (custom: object) => (url: unknown) =>
      Promise.resolve(
        String(url).includes('/cli-sync')
          ? jsonResponse({
              context_files: [],
              custom_skills: [],
              custom_agents: [],
              custom_workflows: [],
              ...custom,
              base_plugin_version: SHA_NEW,
              base_skills: base,
              syncedAt: new Date().toISOString(),
            })
          : jsonResponse({ synced: 1, skipped: 0, errors: [] }),
      );
    const custom = {
      custom_skills: [{ file_path: 'team-brief/SKILL.md', content: '# team brief' }],
      custom_agents: [{ file_path: 'cto-reviewer.md', content: '# CTO' }],
    };

    it('are written but never pushed back or reported as team tools', async () => {
      const root = tmpProject();
      seedState(root);
      fetchMock.mockImplementation(respond(custom));
      const out = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
      try {
        await runSync([], ctx(root));
        await runSync([], ctx(root));
        expect(out.mock.calls.join('')).not.toContain('team tool');
      } finally {
        out.mockRestore();
      }
      expect(readFileSync(join(root, '.claude/agents/cto-reviewer.md'), 'utf8')).toBe('# CTO');
      expect(existsSync(join(root, '.claude/skills/team-brief/SKILL.md'))).toBe(true);
      expect(pushes()).toEqual([]);
    });

    it('are not pushed back when the sync that sent them stops partway', async () => {
      const root = tmpProject();
      seedState(root);
      // One good sync first: with an empty install-state the flood guard would
      // hold these files back anyway, and hide the bug.
      fetchMock.mockImplementation(respond({}));
      await runSync([], ctx(root));
      // A folder where a workflow file should go makes that later write throw.
      mkdirSync(join(root, 'workflows/blocked.md'), { recursive: true });
      fetchMock.mockImplementation(
        respond({ ...custom, custom_workflows: [{ file_path: 'blocked.md', content: '# x' }] }),
      );
      await expect(runSync([], ctx(root))).rejects.toThrow();
      await runPushOnly(ctx(root));
      expect(pushes()).toEqual([]);
    });

    it('still pushes a tool the customer wrote in the same folder', async () => {
      const root = tmpProject();
      seedState(root);
      mkdirSync(join(root, '.claude/agents'), { recursive: true });
      writeFileSync(join(root, '.claude/agents/my-cfo.md'), '# My CFO');
      fetchMock.mockImplementation(respond(custom));
      await runSync([], ctx(root));
      expect(pushes()).toEqual(['.claude/agents/my-cfo.md']);
    });

    it('pushes a later edit to a sent file from the end-of-turn push', async () => {
      const root = tmpProject();
      seedState(root);
      fetchMock.mockImplementation(respond(custom));
      await runSync([], ctx(root));
      writeFileSync(join(root, '.claude/agents/cto-reviewer.md'), '# CTO, edited');
      await runPushOnly(ctx(root));
      expect(pushes()).toEqual(['.claude/agents/cto-reviewer.md']);
    });
  });

  it('omits base sync entirely when server response has no base_* arrays (client up to date)', async () => {
    const root = tmpProject();
    seedState(root);

    // Pre-seed install-state so client sends a real version
    const initialState = readInstallState(root);
    initialState.base_plugin_version = SHA_NEW;
    const { writeInstallState } = await import('../../src/lib/install-state.js');
    writeInstallState(root, initialState);

    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        context_files: [],
        custom_skills: [],
        custom_agents: [],
        custom_workflows: [],
        base_plugin_version: SHA_NEW,
        // No base_skills / base_agents / base_workflows — server says we're current
        syncedAt: new Date().toISOString(),
      }),
    );

    const url = (fetchMock.mock.calls[0] ?? []) as unknown[];
    await runSync([], ctx(root));
    expect(url).toBeDefined();

    const sentUrl = (fetchMock.mock.calls[0] as [URL, RequestInit])[0];
    expect(sentUrl.searchParams.get('client_base_plugin_version')).toBe(SHA_NEW);

    const state = readInstallState(root);
    expect(state.base_plugin_version).toBe(SHA_NEW);
  });

  it('printSummary surfaces a single one-liner with /changelog link when base updates landed', async () => {
    const root = tmpProject();
    seedState(root);

    const skillPath = '.claude/skills/prd-generator/SKILL.md';
    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        context_files: [],
        custom_skills: [],
        custom_agents: [],
        custom_workflows: [],
        base_plugin_version: SHA_NEW,
        base_skills: [{ file_path: skillPath, content: '# PRD', current_hash: shortHash('# PRD') }],
        syncedAt: new Date().toISOString(),
      }),
    );

    const writeSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    await runSync([], ctx(root));
    const out = writeSpy.mock.calls.map((c) => String(c[0])).join('');
    writeSpy.mockRestore();

    expect(out).toMatch(/1 skills updated/);
    expect(out).toContain('app.mysecond.ai/changelog');
  });

  it('tags the base-update one-liner with the synced base SHA (Phase 7 observability)', async () => {
    const root = tmpProject();
    seedState(root);

    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        context_files: [],
        custom_skills: [],
        custom_agents: [],
        custom_workflows: [],
        base_plugin_version: SHA_NEW,
        base_skills: [
          {
            file_path: '.claude/skills/prd-generator/SKILL.md',
            content: '# PRD',
            current_hash: shortHash('# PRD'),
          },
        ],
        syncedAt: new Date().toISOString(),
      }),
    );

    const writeSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    await runSync([], ctx(root));
    const out = writeSpy.mock.calls.map((c) => String(c[0])).join('');
    writeSpy.mockRestore();

    // Short SHA tag lets a customer/support spot a base-version shift.
    expect(out).toContain(`(base ${SHA_NEW.slice(0, 7)})`);
  });

  it('omits the base SHA tag when the response returns no base_plugin_version (codex review)', async () => {
    // Server soft-fail shape: base files present, base_plugin_version absent.
    // The tag must NOT fall back to a stale persisted SHA — better no tag
    // than a wrong one.
    const root = tmpProject();
    seedState(root);

    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        context_files: [],
        custom_skills: [],
        custom_agents: [],
        custom_workflows: [],
        // base_plugin_version intentionally omitted
        base_skills: [
          {
            file_path: '.claude/skills/prd-generator/SKILL.md',
            content: '# PRD',
            current_hash: shortHash('# PRD'),
          },
        ],
        syncedAt: new Date().toISOString(),
      }),
    );

    const writeSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    await runSync([], ctx(root));
    const out = writeSpy.mock.calls.map((c) => String(c[0])).join('');
    writeSpy.mockRestore();

    expect(out).toMatch(/1 skills updated/);
    expect(out).not.toContain('(base ');
  });

  it('graceful initialization: no install-state.json yet → first sync writes it without crashing', async () => {
    const root = tmpProject();
    seedState(root);

    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        context_files: [],
        custom_skills: [],
        custom_agents: [],
        custom_workflows: [],
        base_plugin_version: SHA_NEW,
        syncedAt: new Date().toISOString(),
      }),
    );

    expect(existsSync(getInstallStatePath(root))).toBe(false);
    const code = await runSync([], ctx(root));
    expect(code).toBe(0);
    expect(existsSync(getInstallStatePath(root))).toBe(true);
  });
});

// Backup before overwrite: a base file with no install-state record (e.g. the
// project folder moved, and install-state is keyed by absolute path) may hold
// the customer's edits. Sync still updates it, but saves the old copy first.
describe('base sync — backup before overwriting an unrecorded local file', () => {
  let originalFetch: typeof fetch;
  let fetchMock: ReturnType<typeof vi.fn>;
  let originalHome: string | undefined;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
    fetchMock = vi.fn();
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    originalHome = process.env.HOME;
    process.env.HOME = mkdtempSync(join(tmpdir(), 'mysecond-backup-home-'));
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    if (originalHome === undefined) delete process.env.HOME;
    else process.env.HOME = originalHome;
  });

  const skillPath = '.claude/skills/prd-generator/SKILL.md';
  const newContent = '# PRD v2';

  function respondWith(files: { file_path: string; content: string }[]): void {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        context_files: [],
        custom_skills: [],
        custom_agents: [],
        custom_workflows: [],
        base_plugin_version: SHA_NEW,
        base_skills: files.map((f) => ({ ...f, current_hash: shortHash(f.content) })),
        syncedAt: new Date().toISOString(),
      }),
    );
  }

  function writeLocal(root: string, path: string, content: string): void {
    mkdirSync(join(root, path, '..'), { recursive: true });
    writeFileSync(join(root, path), content);
  }

  function backupFiles(root: string): string[] {
    const dir = join(root, '.claude/sync-backups');
    if (!existsSync(dir)) return [];
    return readdirSync(dir, { recursive: true, withFileTypes: true })
      .filter((d) => d.isFile())
      // Forward slashes on every OS so assertions match on Windows too.
      .map((d) => join(d.parentPath, d.name).slice(dir.length + 1).replace(/\\/g, '/'));
  }

  async function syncCapturingStdout(root: string): Promise<string> {
    const writeSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      await runSync([], ctx(root));
      return writeSpy.mock.calls.map((c) => String(c[0])).join('');
    } finally {
      writeSpy.mockRestore();
    }
  }

  it('saves the local copy, then updates the file, when install-state has no record of it', async () => {
    const root = tmpProject();
    seedState(root);
    const edited = '# PRD v1 — with my team’s rubric';
    writeLocal(root, skillPath, edited);
    respondWith([{ file_path: skillPath, content: newContent }]);

    const out = await syncCapturingStdout(root);

    expect(readFileSync(join(root, skillPath), 'utf8')).toBe(newContent);
    const saved = backupFiles(root);
    expect(saved).toHaveLength(1);
    // <stamp>/skills/prd-generator/SKILL.md: leading .claude/ dropped so the
    // copy is never inside a nested .claude/skills/ Claude Code could load.
    expect(saved[0]).toMatch(/^\d{8}-\d{6}\/skills\/prd-generator\/SKILL\.md$/);
    expect(readFileSync(join(root, '.claude/sync-backups', saved[0] as string), 'utf8')).toBe(edited);
    expect(readInstallState(root).files[skillPath]).toBe(shortHash(newContent));
    expect(out).toMatch(/kept a copy of 1 file\(s\) in \.claude\/sync-backups\/\d{8}-\d{6}\/ before updating them/);
  });

  it('groups every backup from one sync run in one folder', async () => {
    const root = tmpProject();
    seedState(root);
    const agentPath = '.claude/agents/cto.md';
    writeLocal(root, skillPath, '# my prd');
    writeLocal(root, agentPath, 'my cto');
    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        context_files: [],
        custom_skills: [],
        custom_agents: [],
        custom_workflows: [],
        base_plugin_version: SHA_NEW,
        base_skills: [{ file_path: skillPath, content: newContent, current_hash: shortHash(newContent) }],
        base_agents: [{ file_path: agentPath, content: 'cto v2', current_hash: shortHash('cto v2') }],
        syncedAt: new Date().toISOString(),
      }),
    );

    const out = await syncCapturingStdout(root);

    const saved = backupFiles(root);
    expect(saved).toHaveLength(2);
    expect(new Set(saved.map((p) => p.split('/')[0])).size).toBe(1);
    expect(saved.some((p) => p.endsWith('/agents/cto.md'))).toBe(true);
    expect(out).toContain('kept a copy of 2 file(s)');
  });

  it('does not back up an untouched file (local matches the install-time hash)', async () => {
    const root = tmpProject();
    seedState(root);
    writeLocal(root, skillPath, '# PRD v1');
    const state = readInstallState(root);
    state.files[skillPath] = shortHash('# PRD v1');
    const { writeInstallState } = await import('../../src/lib/install-state.js');
    writeInstallState(root, state);
    respondWith([{ file_path: skillPath, content: newContent }]);

    const out = await syncCapturingStdout(root);

    expect(readFileSync(join(root, skillPath), 'utf8')).toBe(newContent);
    expect(backupFiles(root)).toHaveLength(0);
    expect(out).not.toContain('kept a copy');
  });

  it('does not back up (or touch) a customized file it skips', async () => {
    const root = tmpProject();
    seedState(root);
    writeLocal(root, skillPath, '# PRD v1 — customized');
    const state = readInstallState(root);
    state.files[skillPath] = shortHash('# PRD v1');
    const { writeInstallState } = await import('../../src/lib/install-state.js');
    writeInstallState(root, state);
    respondWith([{ file_path: skillPath, content: newContent }]);

    await syncCapturingStdout(root);

    expect(readFileSync(join(root, skillPath), 'utf8')).toBe('# PRD v1 — customized');
    expect(backupFiles(root)).toHaveLength(0);
  });

  it('does not back up when the unrecorded local file already matches the new content', async () => {
    const root = tmpProject();
    seedState(root);
    writeLocal(root, skillPath, newContent);
    respondWith([{ file_path: skillPath, content: newContent }]);

    await syncCapturingStdout(root);

    expect(backupFiles(root)).toHaveLength(0);
    expect(readInstallState(root).files[skillPath]).toBe(shortHash(newContent));
  });

  it('leaves the file alone when the backup cannot be written, and sync still succeeds', async () => {
    const root = tmpProject();
    seedState(root);
    const edited = '# my prd';
    writeLocal(root, skillPath, edited);
    // A regular file where the backup folder should go makes mkdir fail.
    writeFileSync(join(root, '.claude/sync-backups'), 'not a directory');
    respondWith([
      { file_path: skillPath, content: newContent },
      { file_path: '.claude/skills/new-skill/SKILL.md', content: '# new' },
    ]);

    const writeSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const code = await runSync([], ctx(root));
    writeSpy.mockRestore();

    expect(code).toBe(0);
    expect(readFileSync(join(root, skillPath), 'utf8')).toBe(edited);
    expect(readInstallState(root).files[skillPath]).toBeUndefined();
    // Other files still sync.
    expect(readFileSync(join(root, '.claude/skills/new-skill/SKILL.md'), 'utf8')).toBe('# new');
  });
});

// Issue #34 — upgrade-nag end-to-end through runSync.
// The unit tests in tests/lib/npm.test.ts prove the helpers in isolation; this
// suite proves the wiring: when the 24h gate is open AND the registry returns
// a newer version, runSync stores the cached latest, emits the nag to stderr,
// and persists the debounce stamp to sync-state.json.
describe('Workstream #34 — upgrade nag integration through runSync', () => {
  let originalFetch: typeof fetch;
  let fetchMock: ReturnType<typeof vi.fn>;
  let originalHome: string | undefined;
  let tmpHome: string;
  let stderrBuf: string;
  let origStderrWrite: typeof process.stderr.write;
  let savedNagEnv: string | undefined;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
    fetchMock = vi.fn();
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    originalHome = process.env.HOME;
    tmpHome = mkdtempSync(join(tmpdir(), 'mysecond-nag-int-home-'));
    process.env.HOME = tmpHome;
    savedNagEnv = process.env.MYSECOND_NO_UPGRADE_NAG;
    delete process.env.MYSECOND_NO_UPGRADE_NAG;
    stderrBuf = '';
    origStderrWrite = process.stderr.write.bind(process.stderr);
    (process.stderr.write as unknown) = ((chunk: string | Uint8Array) => {
      stderrBuf += typeof chunk === 'string' ? chunk : chunk.toString();
      return true;
    }) as typeof process.stderr.write;
  });

  afterEach(() => {
    process.stderr.write = origStderrWrite;
    globalThis.fetch = originalFetch;
    if (originalHome === undefined) delete process.env.HOME;
    else process.env.HOME = originalHome;
    if (savedNagEnv === undefined) delete process.env.MYSECOND_NO_UPGRADE_NAG;
    else process.env.MYSECOND_NO_UPGRADE_NAG = savedNagEnv;
  });

  it('on 24h gate fire: fetches latest, caches it, emits nag, persists debounce stamp', async () => {
    const root = tmpProject();
    // 24h gate must be OPEN, so lastNpmUpdateAt = null. Also start with no
    // prior nag stamp.
    seedState(root, { lastNpmUpdateAt: null });

    // Two fetches in order:
    //   1. cli-sync (real sync work) — return an empty server response.
    //   2. npm registry (fetchLatestNpmVersion) — return a far-future
    //      version so the running CLI is unambiguously behind.
    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        context_files: [],
        custom_skills: [],
        custom_agents: [],
        custom_workflows: [],
        base_plugin_version: SHA_NEW,
        syncedAt: new Date().toISOString(),
      }),
    );
    fetchMock.mockResolvedValueOnce(
      jsonResponse({ version: '999.0.0' }),
    );

    const code = await runSync([], ctx(root));
    expect(code).toBe(0);

    // Registry was probed.
    const npmCall = (fetchMock.mock.calls.find(
      (c) => String((c as unknown[])[0]).includes('registry.npmjs.org'),
    )) as [URL | string, RequestInit] | undefined;
    expect(npmCall).toBeDefined();

    // Cached latest is persisted to disk; debounce stamp is too.
    const raw = readFileSync(join(root, '.claude', 'sync-state.json'), 'utf8');
    const persisted = JSON.parse(raw) as SyncState;
    expect(persisted.lastKnownLatestNpmVersion).toBe('999.0.0');
    expect(persisted.lastUpgradePromptAt).not.toBeNull();
    expect(persisted.lastNpmUpdateAt).not.toBeNull();

    // Nag fired to stderr.
    expect(stderrBuf).toContain('mysecond: your CLI is');
    expect(stderrBuf).toContain('(latest 999.0.0)');
  });

  it('on 24h gate CLOSED: no registry call, but cached latest still drives the nag', async () => {
    const root = tmpProject();
    // Gate closed (recent stamp), but cache already holds a "behind" latest
    // from a previous gate-open run. This is the most common production
    // state — most session-starts won't probe the registry.
    seedState(root, {
      lastNpmUpdateAt: new Date(Date.now() - 1000).toISOString(),
      lastKnownLatestNpmVersion: '999.0.0',
      lastUpgradePromptAt: null,
    });

    // Only the cli-sync call is expected; no second mock for the registry.
    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        context_files: [],
        custom_skills: [],
        custom_agents: [],
        custom_workflows: [],
        base_plugin_version: SHA_NEW,
        syncedAt: new Date().toISOString(),
      }),
    );

    await runSync([], ctx(root));

    // No registry call.
    const npmCalls = fetchMock.mock.calls.filter((c) =>
      String((c as unknown[])[0]).includes('registry.npmjs.org'),
    );
    expect(npmCalls).toHaveLength(0);

    // Nag still fired from the cached latest.
    expect(stderrBuf).toContain('mysecond: your CLI is');
    expect(stderrBuf).toContain('(latest 999.0.0)');

    // Stamp persisted.
    const persisted = JSON.parse(
      readFileSync(join(root, '.claude', 'sync-state.json'), 'utf8'),
    ) as SyncState;
    expect(persisted.lastUpgradePromptAt).not.toBeNull();
  });

  it('does not poison the cache when the registry returns a prerelease', async () => {
    const root = tmpProject();
    seedState(root, { lastNpmUpdateAt: null });

    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        context_files: [],
        custom_skills: [],
        custom_agents: [],
        custom_workflows: [],
        base_plugin_version: SHA_NEW,
        syncedAt: new Date().toISOString(),
      }),
    );
    // Registry returns a prerelease — should be rejected at the fetch
    // boundary, not cached.
    fetchMock.mockResolvedValueOnce(
      jsonResponse({ version: '1.5.0-beta.1' }),
    );

    await runSync([], ctx(root));

    const persisted = JSON.parse(
      readFileSync(join(root, '.claude', 'sync-state.json'), 'utf8'),
    ) as SyncState;
    // Cache stays at whatever it was (null in this test) — NOT poisoned.
    expect(persisted.lastKnownLatestNpmVersion).toBeNull();
    // No nag (cache is empty).
    expect(stderrBuf).not.toContain('mysecond: your CLI is');
  });
});

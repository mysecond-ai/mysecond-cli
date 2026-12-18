import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runPushOnly, runSync } from '../../src/commands/sync.js';
import type { CommandContext } from '../../src/lib/context.js';
import { readSyncState, writeSyncState, type SyncState } from '../../src/lib/sync-state.js';
import { sha256, shortHash } from '../../src/lib/files.js';

function tmpProject(): string {
  const root = mkdtempSync(join(tmpdir(), 'probe-'));
  mkdirSync(join(root, '.claude'), { recursive: true });
  return root;
}
function ctx(rootDir: string, o: Partial<CommandContext> = {}): CommandContext {
  return { apiBase: 'https://app.mysecond.ai', apiKey: 'k', rootDir, silent: true, dryRun: false,
    forceUpdate: false, fix: false, strategy: 'cloud-wins', ...o } as CommandContext;
}
const json = (b: unknown) => new Response(JSON.stringify(b), { status: 200, headers: { 'Content-Type': 'application/json' } });
const down = (files: unknown[]) => ({ context_files: files, custom_skills: [], custom_agents: [], custom_workflows: [],
  claude_md_override: null, deleted_paths: [], syncedAt: new Date().toISOString() });
function seed(root: string, p: Partial<SyncState>) {
  writeSyncState(root, { files: {}, artifacts: {}, contextFiles: {}, customs: {}, lastSyncedAt: '2026-04-29T00:00:00.000Z',
    lastNpmUpdateAt: new Date().toISOString(), initCompletedSteps: [], step9Auth401RetryCount: 0, customerId: null,
    workspaceScope: null, customerSlug: null, ...p } as SyncState);
}

describe('up-sync state after review (2026-12-18)', () => {
  let fetchMock: ReturnType<typeof vi.fn>; const orig = globalThis.fetch;
  beforeEach(() => { fetchMock = vi.fn(); globalThis.fetch = fetchMock as unknown as typeof fetch; });
  afterEach(() => { globalThis.fetch = orig; });
  const pushedBodies = () =>
    fetchMock.mock.calls
      .filter((c) => String(c[0]).includes('/api/companion/files'))
      .map((c) => JSON.parse((c[1] as RequestInit).body as string));

  it("doesn't push back a teammate's update to a file we pushed before", async () => {
    const root = tmpProject();
    mkdirSync(join(root, 'context'), { recursive: true });
    writeFileSync(join(root, 'context/company.md'), 'v1');
    seed(root, { files: { 'context/company.md': { localHash: sha256('v1'), cloudHash: shortHash('v1'),
      lastSyncedAt: '2026-04-29T00:00:00.000Z', serverContentHash: shortHash('v1') } },
      contextFiles: { 'context/company.md': { hash: shortHash('v1'), pushedAt: '2026-04-29T01:00:00.000Z' } } });
    fetchMock.mockResolvedValueOnce(json(down([{ file_path: 'context/company.md', content: 'v2', current_hash: shortHash('v2') }])));
    await runSync([], ctx(root));
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('pushes the local side of local-wins even when an old push record matches it', async () => {
    const root = tmpProject();
    mkdirSync(join(root, 'context'), { recursive: true });
    writeFileSync(join(root, 'context/company.md'), 'L');
    seed(root, { files: { 'context/company.md': { localHash: sha256('O'), cloudHash: shortHash('O'),
      lastSyncedAt: '2026-04-29T00:00:00.000Z' } },
      contextFiles: { 'context/company.md': { hash: shortHash('L'), pushedAt: '2026-04-29T01:00:00.000Z' } } });
    fetchMock.mockResolvedValueOnce(json(down([{ file_path: 'context/company.md', content: 'C', current_hash: shortHash('C') }])))
      .mockResolvedValueOnce(json({ synced: 1, skipped: 0, errors: [] }));
    await runSync([], ctx(root, { strategy: 'local-wins' }));
    const bodies = pushedBodies();
    expect(bodies).toHaveLength(1);
    expect(bodies[0].files[0]).toMatchObject({ file_path: 'context/company.md', content: 'L' });
  });

  it("doesn't push an unchanged file whose state came from an older CLI", async () => {
    const root = tmpProject();
    mkdirSync(join(root, 'context'), { recursive: true });
    writeFileSync(join(root, 'context/company.md'), 'C');
    seed(root, { files: { 'context/company.md': { localHash: sha256('C'), cloudHash: shortHash('C'),
      lastSyncedAt: '2026-04-29T00:00:00.000Z' } } });
    fetchMock.mockResolvedValueOnce(json(down([{ file_path: 'context/company.md', content: 'C', current_hash: shortHash('C') }])));
    await runSync([], ctx(root));
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('a Stop-hook push followed by a sync is not reported as a conflict', async () => {
    const root = tmpProject();
    mkdirSync(join(root, 'context'), { recursive: true });
    writeFileSync(join(root, 'context/company.md'), 'Z');
    seed(root, { files: { 'context/company.md': { localHash: sha256('C'), cloudHash: shortHash('C'),
      lastSyncedAt: '2026-04-29T00:00:00.000Z', serverContentHash: shortHash('C') } } });
    fetchMock.mockResolvedValueOnce(json({ synced: 1, skipped: 0, errors: [] }));
    await runPushOnly(ctx(root));
    expect(pushedBodies()[0].files[0]).toMatchObject({ content: 'Z' });

    fetchMock.mockClear();
    fetchMock.mockResolvedValueOnce(json(down([{ file_path: 'context/company.md', content: 'Z', current_hash: shortHash('Z') }])));
    await runSync([], ctx(root));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(existsSync(join(root, '.claude/sync-conflicts'))).toBe(false);
  });

  it("doesn't record a push the server rejected", async () => {
    const root = tmpProject();
    mkdirSync(join(root, 'context'), { recursive: true });
    writeFileSync(join(root, 'context/company.md'), 'mine');
    seed(root, {});
    fetchMock.mockResolvedValueOnce(json(down([])))
      .mockResolvedValueOnce(json({ synced: 0, skipped: 0, errors: ['context/company.md: rejected'] }));
    await runSync([], ctx(root));
    expect(readSyncState(root).contextFiles['context/company.md']).toBeUndefined();
  });
});

// `mysecond init` is the explicit opt-in that makes a folder a mySecond
// workspace (src/lib/workspace.ts). The marker must be written before the
// first-sync step runs (step 11 calls sync inline, which is gated on it), and
// never on --dry-run.

import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => {
  const seenAtSync = { value: null as boolean | null };
  const syncStep = vi.fn(async (sctx: { ctx: { rootDir: string } }) => {
    const { isMysecondWorkspace } = await import('../../src/lib/workspace.js');
    seenAtSync.value = isMysecondWorkspace(sctx.ctx.rootDir);
    return { step: 11, outcome: { kind: 'completed' } };
  });
  return { seenAtSync, syncStep };
});

vi.mock('../../src/lib/steps/index.js', () => ({
  STEPS: [{ number: 11, fn: h.syncStep, mutates: true, description: 'first sync' }],
}));
vi.mock('../../src/lib/api.js', () => ({ emitTelemetry: vi.fn() }));
vi.mock('../../src/lib/paste-detect.js', () => ({
  isInClaudeCodeContext: () => true,
  WRONG_WINDOW_COPY: '',
}));

import { runInit } from '../../src/lib/init-runner.js';
import type { CommandContext } from '../../src/lib/context.js';
import { workspaceMarkerPath } from '../../src/lib/workspace.js';

let rootDir: string;

function makeCtx(overrides: Partial<CommandContext> = {}): CommandContext {
  return {
    apiBase: 'https://app.mysecond.ai',
    apiKey: 'msd_test',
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

beforeEach(() => {
  rootDir = mkdtempSync(join(tmpdir(), 'mysecond-init-marker-'));
  h.seenAtSync.value = null;
  h.syncStep.mockClear();
});

afterEach(() => {
  rmSync(rootDir, { recursive: true, force: true });
});

describe('mysecond init opts the folder in', () => {
  it('writes the workspace marker before the first sync runs', async () => {
    expect(await runInit(makeCtx())).toBe(0);
    expect(existsSync(workspaceMarkerPath(rootDir))).toBe(true);
    expect(h.seenAtSync.value).toBe(true);
  });

  it('does not opt the folder in on --dry-run', async () => {
    await runInit(makeCtx({ dryRun: true }));
    expect(existsSync(workspaceMarkerPath(rootDir))).toBe(false);
  });
});

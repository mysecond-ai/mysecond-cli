import { mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { mergeClaudeMdOverride } from '../../src/commands/sync.js';
import { ensureCompanionHooks } from '../../src/lib/companion-hooks.js';
import { deleteLocalFile, leavesProject, readLocalFile, writeLocalFile } from '../../src/lib/files.js';
import { scanArtifacts, scanContextFiles, scanCustoms } from '../../src/lib/payload.js';
import { isForbiddenProjectDir } from '../../src/lib/mysecond-paths.js';
import { isMysecondWorkspace, linkedOutsideNotice, markMysecondWorkspace } from '../../src/lib/workspace.js';
import { installFakeHome, type FakeHome } from '../helpers/fake-home.js';

// Junctions need no admin rights on Windows; plain links do.
const dirLink = process.platform === 'win32' ? 'junction' : 'dir';

describe('links that lead outside the project folder', () => {
  let top: string;
  let root: string;
  let outside: string;
  let home: FakeHome;

  beforeEach(() => {
    home = installFakeHome();
    top = realpathSync(mkdtempSync(join(tmpdir(), 'links-')));
    root = join(top, 'project');
    outside = join(top, 'outside');
    mkdirSync(root);
    mkdirSync(outside);
    writeFileSync(join(outside, 'a.md'), 'private');
  });
  afterEach(() => {
    home.restore();
    rmSync(top, { recursive: true, force: true });
  });

  it('does not read, write or delete through a linked folder', () => {
    symlinkSync(outside, join(root, 'context'), dirLink);
    expect(readLocalFile(root, 'context/a.md')).toBeNull();
    expect(writeLocalFile(root, 'context/a.md', 'x')).toBe(false);
    expect(writeLocalFile(root, 'context/new/b.md', 'x')).toBe(false);
    expect(deleteLocalFile(root, 'context/a.md')).toBe(false);
    expect(readFileSync(join(outside, 'a.md'), 'utf8')).toBe('private');
  });

  it.skipIf(process.platform === 'win32')('does not write through a linked file, even a dangling one', () => {
    symlinkSync(join(outside, 'a.md'), join(root, 'a.md'));
    symlinkSync(join(outside, 'missing.md'), join(root, 'b.md'));
    expect(writeLocalFile(root, 'a.md', 'x')).toBe(false);
    expect(writeLocalFile(root, 'b.md', 'x')).toBe(false);
    expect(readFileSync(join(outside, 'a.md'), 'utf8')).toBe('private');
    expect(() => readFileSync(join(outside, 'missing.md'))).toThrow();
  });

  it('does not scan linked folders for upload', () => {
    mkdirSync(join(outside, 'x'));
    writeFileSync(join(outside, 'x', 'SKILL.md'), 'private');
    symlinkSync(outside, join(root, 'context'), dirLink);
    mkdirSync(join(root, '.claude'));
    symlinkSync(outside, join(root, '.claude', 'skills'), dirLink);
    mkdirSync(join(root, 'work', 'specs'), { recursive: true });
    symlinkSync(outside, join(root, 'work', 'specs', 'outputs'), dirLink);
    mkdirSync(join(root, 'work', 'extra'));
    symlinkSync(outside, join(root, 'work', 'extra', 'outputs'), dirLink);
    expect(scanContextFiles(root)).toEqual([]);
    expect(scanCustoms(root)).toEqual([]);
    expect(scanArtifacts(root)).toEqual([]);
  });

  it('does not edit Claude settings through a linked .claude folder', async () => {
    writeFileSync(join(outside, 'settings.json'), '{"mine":true}');
    symlinkSync(outside, join(root, '.claude'), dirLink);
    await ensureCompanionHooks(root, { silent: true, version: '1.0.0' });
    expect(readFileSync(join(outside, 'settings.json'), 'utf8')).toBe('{"mine":true}');
  });

  it('never treats a folder whose .claude links elsewhere as a workspace', async () => {
    markMysecondWorkspace(root, '1.0.0', 'link');
    expect(isMysecondWorkspace(root)).toBe(true);
    renameSync(join(root, '.claude'), join(outside, 'dot'));
    symlinkSync(join(outside, 'dot'), join(root, '.claude'), dirLink);
    expect(isMysecondWorkspace(root)).toBe(false);
    expect(isForbiddenProjectDir(root)).toBe(true);
    expect(linkedOutsideNotice(root)).toContain('.claude links to a place outside');
  });

  it('says which synced folders are skipped, and says nothing otherwise', () => {
    expect(linkedOutsideNotice(root)).toBeNull();
    symlinkSync(outside, join(root, 'context'), dirLink);
    expect(linkedOutsideNotice(root)).toContain('context links to a place outside');
  });

  it.skipIf(process.platform === 'win32')('does not edit a CLAUDE.md that links elsewhere', () => {
    const block = '<!-- TEAM_OVERRIDE:START -->\nold\n<!-- TEAM_OVERRIDE:END -->\n';
    writeFileSync(join(outside, 'notes.md'), block);
    symlinkSync(join(outside, 'notes.md'), join(root, 'CLAUDE.md'));
    expect(mergeClaudeMdOverride(join(root, 'CLAUDE.md'), 'new')).toBe(false);
    expect(readFileSync(join(outside, 'notes.md'), 'utf8')).toBe(block);
  });

  it('still works for normal files, links inside the project, and a project reached by a link', () => {
    mkdirSync(join(root, 'shared'));
    symlinkSync(join(root, 'shared'), join(root, 'context'), dirLink);
    expect(writeLocalFile(root, 'context/a.md', 'ok')).toBe(true);
    expect(readLocalFile(root, 'context/a.md')).toBe('ok');
    expect(scanContextFiles(root)).toHaveLength(1);
    const alias = join(top, 'alias');
    symlinkSync(root, alias, dirLink);
    expect(writeLocalFile(alias, 'deep/new/c.md', 'ok')).toBe(true);
    expect(leavesProject(alias, join(alias, '..name'))).toBe(false);
  });
});

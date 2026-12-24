import { describe, expect, it } from 'vitest';

import { isAllowedTeamFile } from '../../src/lib/workspace.js';

describe('isAllowedTeamFile', () => {
  it.each([
    'context/company.md', 'context\\company.md', 'Context/Personas.MD', 'work/specs/outputs/prd-x.md',
    'decisions/0001 a.md', 'context/agent.md', 'workflows/discovery/workflow.md', 'context/café 日本.md',
    '.claude/skills/x/SKILL.md', '.claude/agents/cto.md', '.claude/workflows/a/workflow.md', '.claude/skills/x/CLAUDE.md',
  ])('allows %s', (p) => expect(isAllowedTeamFile(p)).toBe(true));

  it.each([
    '', 'notes.md', 'context/run.sh', 'context/data.json', 'src/a.md', '../a.md', '/context/a.md', 'context/../a.md',
    'context/./a.md', 'context//a.md', 'context/.hidden/a.md', 'context/.a.md', 'context/CLAUDE.md', 'work/a/agents.md',
    '.claude/settings.json', '.claude/x.md', '.claude/hooks/a.md', '.Claude/skills/x/SKILL.md',
    '.claude/skills/../hooks/a.md', '.claude/skills/x/run.sh', 'context/a\n.md', 'context/a\u202e.md',
    'context/ a.md', 'context /a.md', 'context/b./a.md', 'C:/context/a.md', 'context/．．/a.md', 'context/x＼..＼..＼a.md',
    `context/${'a'.repeat(1030)}.md`,
  ])('refuses %j', (p) => expect(isAllowedTeamFile(p)).toBe(false));

  it('allows a colon except on Windows', () => {
    expect(isAllowedTeamFile('context/Q3: plan.md', 'darwin')).toBe(true);
    expect(isAllowedTeamFile('context/Q3: plan.md', 'win32')).toBe(false);
  });
});

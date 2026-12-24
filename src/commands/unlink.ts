// `mysecond unlink` — stop mySecond syncing the current folder. Writes an
// opted-out marker (lib/workspace.ts), which beats legacy sync state, so a
// folder the old ungated sync touched stays quiet. Leaves every other file
// as it is. `mysecond link` turns sync back on.

import type { CommandContext } from '../lib/context.js';
import {
  claudeDirLeavesProject,
  isMysecondWorkspace,
  linkedOutsideNotice,
  unlinkMysecondWorkspace,
  workspaceMarkerPath,
} from '../lib/workspace.js';

declare const __VERSION__: string;

export async function runUnlink(_args: readonly string[], ctx: CommandContext): Promise<number> {
  if (claudeDirLeavesProject(ctx.rootDir)) {
    process.stderr.write(linkedOutsideNotice(ctx.rootDir) ?? '');
    return 1;
  }
  const wasLinked = isMysecondWorkspace(ctx.rootDir);
  if (ctx.dryRun) {
    process.stdout.write(`mysecond: would unlink ${ctx.rootDir} (dry run, nothing written).\n`);
    return 0;
  }
  unlinkMysecondWorkspace(ctx.rootDir, __VERSION__);
  if (!ctx.silent) {
    process.stdout.write(
      (wasLinked
        ? `mysecond: unlinked ${ctx.rootDir}. mySecond won't sync this folder any more.\n`
        : `mysecond: ${ctx.rootDir} wasn't syncing; it's now marked so it never will.\n`) +
        `  Nothing else was changed. To undo, run \`mysecond link\` here (marker: ${workspaceMarkerPath(ctx.rootDir)}).\n`
    );
  }
  return 0;
}

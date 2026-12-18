// `mysecond link` — opt the current folder in to mySecond sync without the
// full `mysecond init` install. The plugin's /mysecond login skill uses this
// (after asking the user "use this folder?") because the plugin install flow
// never runs `init`. Writes the same marker init writes (lib/workspace.ts).

import type { CommandContext } from '../lib/context.js';
import { isForbiddenProjectDir } from '../lib/mysecond-paths.js';
import { isMysecondWorkspace, markMysecondWorkspace, workspaceMarkerPath } from '../lib/workspace.js';

declare const __VERSION__: string;

export async function runLink(_args: readonly string[], ctx: CommandContext): Promise<number> {
  if (isForbiddenProjectDir(ctx.rootDir)) {
    process.stderr.write(
      `mysecond: ${ctx.rootDir} can't be a mySecond workspace. Run this from your project folder.\n`
    );
    return 1;
  }
  if (isMysecondWorkspace(ctx.rootDir)) {
    if (!ctx.silent) process.stdout.write(`mysecond: ${ctx.rootDir} is already a mySecond workspace.\n`);
    return 0;
  }
  if (ctx.dryRun) {
    process.stdout.write(`mysecond: would link ${ctx.rootDir} (dry run, nothing written).\n`);
    return 0;
  }
  markMysecondWorkspace(ctx.rootDir, __VERSION__, 'link');
  if (!ctx.silent) {
    process.stdout.write(
      `mysecond: linked ${ctx.rootDir}. \`mysecond sync\` will now sync this folder.\n` +
        `  To stop, delete ${workspaceMarkerPath(ctx.rootDir)}.\n`
    );
  }
  return 0;
}

// Test helper: opt a temp project in to mySecond sync, the way
// `mysecond init` does (see src/lib/workspace.ts).

import { writeInstallState } from '../../src/lib/install-state.js';
import { markMysecondWorkspace } from '../../src/lib/workspace.js';

export function optInWorkspace(root: string): string {
  markMysecondWorkspace(root, 'test');
  return root;
}

// What any completed sync since v1.5.0 leaves in the home folder. Folders set up
// before `linked.json` existed are recognised by it.
export function plantEarlierSync(root: string): string {
  writeInstallState(root, { base_plugin_version: 'a'.repeat(40), files: {} });
  return root;
}

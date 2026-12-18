// Test helper: opt a temp project in to mySecond sync, the way
// `mysecond init` does (see src/lib/workspace.ts).

import { markMysecondWorkspace } from '../../src/lib/workspace.js';

export function optInWorkspace(root: string): string {
  markMysecondWorkspace(root, 'test');
  return root;
}

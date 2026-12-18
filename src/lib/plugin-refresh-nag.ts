// Plugin-refresh nudge — the "a plugin update is available, run plugin-refresh"
// notice printed once per SessionStart when the installed plugin's contract
// version is behind the latest the server returns. Mirrors npm.ts's
// maybePrintUpgradeNag 1:1 (the CLI-self-upgrade nag) but on a DIFFERENT axis:
// the plugin cache, not the CLI binary. See ~/.claude/plans/cryptic-puzzling-rainbow.md.

import type { SyncState } from './sync-state.js';
import { writeSyncState } from './sync-state.js';

export const TWENTY_FOUR_HOURS_MS = 24 * 60 * 60 * 1000;

/**
 * Is the installed contract version behind the latest? Fail-CLOSED: any
 * ambiguity returns false (no nudge), so a malformed value never spams.
 *   - latest null/empty/malformed (old app, or bad new-app data) → false
 *   - installed null (pre-feature) AND latest valid → true (behind; the nudge
 *     itself is 24h-debounced, so it shows once/day until they refresh)
 *   - non-positive / non-integer / non-safe-integer either side → false
 */
export function isPluginContractBehind(
  installed: string | null,
  latest: string | null | undefined
): boolean {
  // Runtime type-guard (Codex review): `latest`/`installed` are typed as strings,
  // but they arrive from JSON (the cli-sync response) and sync-state.json with no
  // runtime validation. A non-string value (the app returns `2` not `'2'`, or a
  // corrupted state file) must fail closed — "any ambiguity returns false".
  if (typeof latest !== 'string' || latest.length === 0) return false;
  // Validate `latest` BEFORE the null-installed branch: a malformed latest from a
  // new app (e.g. 'abc', '0', '1.5') must fail closed — no nudge — even for a
  // pre-feature (installed === null) cohort install.
  const l = Number(latest);
  if (!Number.isSafeInteger(l) || l < 1) return false;
  if (installed === null) return true; // pre-feature install + valid latest → behind
  if (typeof installed !== 'string') return false; // corrupted sync-state → fail closed
  const i = Number(installed);
  if (!Number.isSafeInteger(i) || i < 1) return false;
  return i < l;
}

/**
 * Write one STDOUT line if the installed plugin is behind the latest contract
 * version. Self-persists its own 24h debounce stamp (`lastPluginRefreshPromptAt`)
 * so a caller can't lose it. Reuses `MYSECOND_NO_UPGRADE_NAG` as the single
 * silence knob (a customer who silenced nags wants all of them silenced).
 *
 * STDOUT, not stderr: this runs inside `mysecond sync` (the SessionStart hook),
 * and a SessionStart hook's stdout becomes the model's session-start context —
 * which the model relays to the user. stderr on exit 0 is silently dropped (see
 * sync.ts printSummary's CAIO finding), so a stderr nudge would be invisible.
 * The 24h debounce bounds it to one line/day; separate stamp from
 * `lastUpgradePromptAt` (the npm nag) so the two notices don't suppress each other.
 */
export function maybePrintPluginRefreshNudge(
  state: SyncState,
  rootDir: string,
  latestContractVersion: string | null | undefined
): void {
  // Test affordance: MYSECOND_FORCE_REFRESH_NUDGE=1 emits the nudge
  // UNCONDITIONALLY (skips the behind-check, the 24h debounce, and the silence
  // flag) and does NOT mutate the debounce stamp — so the nudge can be SEEN
  // rendering in a real Claude Code session on demand, without waiting 24h or
  // contriving versions. This is how we (or support) verify it end-to-end. See
  // TESTING.md "Verify the plugin-refresh nudge".
  const forced = process.env.MYSECOND_FORCE_REFRESH_NUDGE === '1';

  if (!forced) {
    if (process.env.MYSECOND_NO_UPGRADE_NAG === '1') return;
    // Public-plugin installs (mysecond-ai/pm-os via /mysecond) never run `init`,
    // so they have no customerSlug. `plugin-refresh` refuses them ("no install
    // found"), and their plugin updates through the marketplace. A nudge here
    // would only tell a brand-new user to start a new session for nothing.
    if (!state.customerSlug) return;
    if (!isPluginContractBehind(state.installedPluginContractVersion, latestContractVersion)) {
      return;
    }
    if (state.lastPluginRefreshPromptAt !== null) {
      const last = Date.parse(state.lastPluginRefreshPromptAt);
      if (!Number.isNaN(last) && Date.now() - last < TWENTY_FOUR_HOURS_MS) return;
    }
  }

  // MYSECOND_NO_UPGRADE_NAG=1 still silences this (checked above) — we just don't
  // advertise the env var in the message (cleaner for non-technical PMs; the
  // nudge is already 24h-debounced and stops once they refresh).
  process.stdout.write(
    'mySecond: an update to your PM OS is ready. ' +
      'Paste this into Claude Code to update: ' +
      'npx -y @mysecond/cli@latest plugin-refresh --force-update ' +
      '— then start a new session.\n'
  );

  // A forced (test) trigger must not touch the real 24h debounce state.
  if (forced) return;

  // Persist the debounce stamp (mirror maybePrintUpgradeNag): write a copy
  // first, mutate in-memory only on success, so disk + memory stay consistent
  // if the write fails. Best-effort — never throw.
  const stamp = new Date().toISOString();
  const persisted: SyncState = { ...state, lastPluginRefreshPromptAt: stamp };
  try {
    writeSyncState(rootDir, persisted);
    state.lastPluginRefreshPromptAt = stamp;
  } catch {
    // Best-effort persistence. Leave in-memory state unchanged.
  }
}

// Init runner — orchestrates the 13 steps + handles SIGINT + manages ledger
// + does stale-tmp cleanup on resume. Spec §6 + §6.7.

import { existsSync, readdirSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';

import { emitTelemetry } from './api.js';
import { emitBeacon } from './beacon.js';
import { SIGINT_MESSAGE } from './copy.js';
import type { CommandContext } from './context.js';
import { getInstallIdWriteError, getOrCreateInstallId } from './device-code.js';
import { MysecondError } from './errors.js';
import { isInClaudeCodeContext, WRONG_WINDOW_COPY } from './paste-detect.js';
import { isForbiddenProjectDir, marketplacesRoot } from './mysecond-paths.js';
import { claudeDirLeavesProject, linkedOutsideNotice, markMysecondWorkspace } from './workspace.js';
import {
  isStepComplete,
  markStepComplete,
  readSyncState,
} from './sync-state.js';

import { STEPS, type StepEntry } from './steps/index.js';
import { runGitignoreGuard } from './steps/step-5b.js';
import type { StepContext } from './steps/types.js';

// esbuild injects __VERSION__ at build time; vitest defines it from package.json.
declare const __VERSION__: string;

export async function runInit(ctx: CommandContext): Promise<number> {
  // Wrong-window detection FIRST (§6.9). Before any INSTALL state mutation.
  // (Honest scope note, review round 2: this path DOES now write the
  // machine-scoped ~/.mysecond/install-id — the same file any run creates —
  // and makes the one beacon call below. Project/workspace state is
  // untouched.) Customer pasted into a regular terminal instead of Claude
  // Code's terminal — exit 2 with actionable copy.
  //
  // Install-wall: this exit was previously INVISIBLE server-side — the run
  // ends before any authenticated call. Beacon it, and AWAIT (bounded 3s,
  // never rejects): fire-and-forget on an exit path dies with the process.
  if (!isInClaudeCodeContext(ctx.rootDir)) {
    process.stderr.write(WRONG_WINDOW_COPY + '\n');
    await emitBeacon({
      apiBase: ctx.apiBase,
      installId: getOrCreateInstallId(),
      stage: 'wrong_window',
      slug: process.env.MYSECOND_CUSTOMER_SLUG,
    });
    return 2;
  }

  // Everything mySecond records goes in `.claude`. If that is a link to another
  // place, stop before reading or writing anything there.
  if (claudeDirLeavesProject(ctx.rootDir)) {
    process.stderr.write(linkedOutsideNotice(ctx.rootDir) ?? '');
    return 1;
  }

  // Load state (or empty defaults).
  const state = readSyncState(ctx.rootDir);

  // Explicit opt-in: running `mysecond init` in this folder is what makes it
  // a mySecond workspace. sync / push / artifact-sync / emit-event refuse to
  // run anywhere this marker (or legacy init state) is absent. Skipped on
  // --dry-run (no mutations) and on forbidden roots (step 1 rejects those).
  if (!ctx.dryRun && !isForbiddenProjectDir(ctx.rootDir)) {
    try {
      markMysecondWorkspace(ctx.rootDir, __VERSION__);
    } catch (err) {
      // Not fatal here, but sync needs this record, so say it plainly.
      process.stderr.write(
        `mysecond: couldn't record this folder as a mySecond workspace: ${err instanceof Error ? err.message : String(err)}\n` +
          '  Sync may not run until mySecond can write to ~/.mysecond. Fix that, then run `mysecond link` here.\n'
      );
    }
  }

  // CTO BLOCKING-1: install funnel telemetry. Fire-and-forget — never block
  // install on telemetry. Slug may not be known yet (comes from env or step 4),
  // so send what we have. Completed event fires after all 13 steps succeed.
  //
  // Guard against --auth-only: that mode runs only step 15 (device-code mint)
  // and exits — it is not part of the install funnel. install.completed is
  // already guarded the same way; firing started without completed would
  // artificially deflate the funnel ratio.
  const telemetrySlug = process.env.MYSECOND_CUSTOMER_SLUG ?? state.customerSlug ?? 'unknown';
  if (!ctx.authOnly) {
    void emitTelemetry(ctx, 'mysecond.install.started', {
      slug: telemetrySlug,
      resuming: state.initCompletedSteps !== undefined && state.initCompletedSteps.length > 0,
    });
  }

  // Install-wall: cli_started fires in EVERY mode, --auth-only included.
  // The authed install.started above is guarded off in --auth-only (funnel
  // ratio reasons) AND rides an endpoint that requires a Bearer token which
  // doesn't exist pre-auth — which made the two-command paste flow's Step 1
  // invisible. The unauthed beacon has neither constraint.
  //
  // Delivery (review round 2 P2, empirically reproduced): a bare `void` here
  // silently LOST the beacon on fast-exit runs — the --auth-only REUSE path
  // (unexpired pending code, zero network work) exits in milliseconds, so
  // every double-paste / agent-retry Step 1 was invisible. The promises are
  // held and awaited in the finally below: ~0ms added when any network step
  // ran (long settled), ≤3s worst-case on fast exits — the price of the
  // measurement actually existing.
  //
  // --dry-run is excluded: synthetic runs must not pollute the funnel
  // denominator dashboards are built on.
  const installId = getOrCreateInstallId();
  const pendingBeacons: Array<Promise<void>> = [];
  if (!ctx.dryRun) {
    pendingBeacons.push(
      emitBeacon({
        apiBase: ctx.apiBase,
        installId,
        stage: 'cli_started',
        slug: telemetrySlug === 'unknown' ? undefined : telemetrySlug,
      })
    );
  }

  // EACCES/EPERM writing ~/.mysecond is the fingerprint of Claude Code's
  // sandbox filesystem isolation (or a locked-down MDM home dir) — the same
  // restriction that will break the marketplace install at step 9. Beacon it
  // now so the enterprise-sandbox cohort becomes measurable (install-wall
  // plan; today they are indistinguishable from "never tried").
  const idWriteErr = getInstallIdWriteError();
  if (!ctx.dryRun && idWriteErr && (idWriteErr.code === 'EACCES' || idWriteErr.code === 'EPERM')) {
    pendingBeacons.push(
      emitBeacon({
        apiBase: ctx.apiBase,
        installId,
        stage: 'sandbox_suspected',
        slug: telemetrySlug === 'unknown' ? undefined : telemetrySlug,
        errorClass: idWriteErr.code,
      })
    );
  }

  // Stale-tmp cleanup on resume (CTO-2 + RT-1 lock-scoped — §6.2).
  // Scan ~/.mysecond/marketplaces/, .claude/sync-state.json parent dir,
  // .env parent, .claude/settings.json parent, CLAUDE.md parent for *.tmp-{pid}
  // files where {pid} is not a currently-running process.
  cleanupStaleTmps(ctx.rootDir);

  // SIGINT handler (§6.7). Critical correctness invariant: do NOT append
  // currently-in-flight step to ledger. Print copy + exit 130.
  let sigintFired = false;
  let currentStepNumber = 0;
  const onSigint = (): void => {
    if (sigintFired) return;
    sigintFired = true;
    process.stderr.write('\n' + SIGINT_MESSAGE + '\n');
    // RED-TEAM R2 P1-D: telemetry on SIGINT so support can see abandonment
    // patterns (e.g., always at step 9 = signed-URL fetch is hanging on slow
    // networks). Fire-and-forget; process.exit will likely cut it short, but
    // the request is queued before exit.
    void emitTelemetry(ctx, 'mysecond.init.abandoned_at_step_N', {
      customer_id: state.customerId ?? 'unknown',
      step_number: currentStepNumber,
      exit_code: 130,
    });
    // Stale tmp will be cleaned on next run by cleanupStaleTmps above. Don't
    // try to do it here — the in-flight step may still be writing, racing the
    // cleanup is worse than letting the next-run cleanup handle it.
    process.exit(130);
  };
  process.on('SIGINT', onSigint);

  const sctx: StepContext = {
    ctx,
    state,
    shared: {},
  };

  try {
    for (const entry of STEPS) {
      // v1.4.2 two-command auth flow: in --auth-only mode, run step 15
      // (device-code mint) only and exit. Subsequent steps wait for
      // `mysecond init --resume` to complete the install.
      if (ctx.authOnly && entry.number !== 15) {
        if (!ctx.silent && entry.number === 1) {
          // Print this once, after step 15 has run.
          process.stdout.write(
            '\n(auth-only mode: install will continue when you run --resume)\n'
          );
        }
        break;
      }

      // Step 15 (device-code OAuth) always runs, regardless of ledger state.
      // It is self-idempotent — `fetchWhoami()` validates an existing apiKey
      // before doing any device-code work, returning instantly on success.
      // It is also the ONLY mechanism that detects server-side token
      // revocation: without re-running it, a customer who revoked their
      // device from the dashboard would silently keep stale credentials and
      // hit 401s on every subsequent sync with no recovery path. The
      // happy-path cost is one /whoami round-trip (~200ms). v1.4.3 fix —
      // before this change, --resume was the only escape valve.
      const alwaysRunStep15 = entry.number === 15;
      if (isStepComplete(state, entry.number) && !alwaysRunStep15) {
        if (!ctx.silent) {
          process.stdout.write(`step ${entry.number}/${STEPS.length}: ${entry.description} — already done, skipping\n`);
        }
        continue;
      }

      if (ctx.dryRun && entry.mutates) {
        // --dry-run: skip mutating steps, log what would happen, never advance ledger.
        if (!ctx.silent) {
          process.stdout.write(`step ${entry.number}/${STEPS.length} (dry-run): would ${entry.description}\n`);
        }
        continue;
      }

      if (!ctx.silent) {
        process.stdout.write(`step ${entry.number}/${STEPS.length}: ${entry.description}…\n`);
      }
      // RED-TEAM R2 P1-D: track current step for SIGINT telemetry above.
      currentStepNumber = entry.number;
      let result;
      try {
        result = await entry.fn(sctx);
      } catch (err) {
        // Orphan-migration safety: if step-5 (.env write) throws — most
        // commonly an env conflict the customer didn't pass --fix for —
        // the gitignore guard from step-5b would otherwise never run, and
        // the customer's existing .env sits un-protected. Run the guard
        // here on the failure path so the security mitigation always lands.
        // No-op on success (step-5b runs the guard normally) and no-op
        // outside step 5 (other steps don't touch credentials).
        if (entry.number === 5) {
          try {
            runGitignoreGuard(ctx.rootDir, ctx.silent);
          } catch {
            // Guard itself failed — don't mask the original error.
          }
        }
        throw err;
      }

      if (result.message !== undefined && !ctx.silent) {
        process.stdout.write(result.message + '\n');
      }

      if (result.outcome.kind === 'aborted') {
        throw new MysecondError(1, `step ${entry.number} aborted: ${result.outcome.reason}`);
      }

      // A `degraded` outcome means a step's REQUIRED part succeeded but a
      // DEGRADABLE part failed (today: step 9 fetched/extracted the marketplace
      // but couldn't register the plugin with Claude Code). Do NOT abort — the
      // customer's context must still sync (step 11). Do NOT mark the step
      // complete, so a re-run / re-open re-attempts the degradable part. The
      // step itself already set the machine-readable shared flags
      // (pluginRegistered=false + reason) for step-13 + install telemetry.
      if (result.outcome.kind === 'degraded') {
        if (!ctx.silent) {
          process.stdout.write(
            `step ${entry.number}/${STEPS.length}: ${entry.description} — partial; continuing so your context still syncs (${result.outcome.reason})\n`
          );
        }
        void emitTelemetry(ctx, 'mysecond.init.step_degraded', {
          customer_id: state.customerId ?? 'unknown',
          step_number: entry.number,
          reason: result.outcome.reason,
        });
        continue;
      }

      // Only persist ledger if NOT dry-run. Dry-run runs read-only steps fully
      // (Node version check, install-ready poll, plugin-load probe) but never
      // advances the ledger so the synthetic doesn't pollute the customer's
      // (or staging's) state.
      //
      // v1.4.2: in --auth-only mode, do NOT mark step 15 complete. The auth
      // hasn't actually completed — only the code was minted. --resume needs
      // step 15 to run again (in poll-only mode) to exchange the code for a
      // token. If we marked it complete here, --resume would skip step 15
      // entirely and try to run downstream steps with an empty apiKey.
      if (!ctx.dryRun && !(ctx.authOnly && entry.number === 15)) {
        markStepComplete(ctx.rootDir, state, entry.number);
      }
    }

    if (ctx.dryRun) {
      if (!ctx.silent) {
        process.stdout.write('\nDRY-RUN PASSED — would exit 0 on real run.\n');
      }
    } else if (!ctx.authOnly) {
      // CTO BLOCKING-1: emit install.completed on first-time success.
      // Re-runs (resume from partial) still emit — server can deduplicate on slug.
      // Guard against false positives from --auth-only: that mode mints a
      // device code and exits without completing the install. Emitting
      // install.completed on auth-only would inflate the install funnel
      // top-of-funnel metric for every two-command run.
      void emitTelemetry(ctx, 'mysecond.install.completed', {
        slug: sctx.shared.customerId ?? telemetrySlug,
        // Honest signal: reaching here means the install finished and step 11
        // ran (context synced), but plugin_registered may be false if step 9
        // degraded. Consumers (Desktop watcher / app) MUST read these booleans
        // and not treat install.completed alone as "skills are ready".
        context_synced: true,
        plugin_registered: sctx.shared.pluginRegistered ?? true,
        ...(sctx.shared.pluginRegistered === false
          ? { registration_degraded_reason: sctx.shared.registrationDegradedReason ?? 'unknown' }
          : {}),
      });
    }

    return 0;
  } finally {
    process.off('SIGINT', onSigint);
    // Drain held beacons before runInit resolves — src/index.ts calls
    // process.exit() the moment we return, which kills in-flight requests.
    // Each promise never rejects and self-bounds at 3s; on any run that did
    // network work they are long settled and this is a no-op await.
    await Promise.all(pendingBeacons);
  }
}

// Stale-tmp cleanup pass — must run BEFORE reading initCompletedSteps so the
// runner can't act on a half-written ledger. Per §6.2, we scan multiple paths
// for `*.tmp-{pid}` (or `customer-{slug}.tmp-{pid}/` dirs under
// `~/.mysecond/marketplaces/`). For each stale tmp where {pid} is dead, unlink
// or recursive-delete.

function isProcessAlive(pid: number): boolean {
  if (!Number.isFinite(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // ESRCH = no such process (dead). EPERM = process exists but we can't
    // signal it (alive but owned by another user). Treat EPERM as alive to
    // avoid clobbering another user's tmp.
    const code = (err as NodeJS.ErrnoException).code;
    return code === 'EPERM';
  }
}

interface StaleEntry {
  fullPath: string;
  isDir: boolean;
}

function findStaleTmpsIn(dir: string): StaleEntry[] {
  if (!existsSync(dir)) return [];
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return [];
  }
  const out: StaleEntry[] = [];
  for (const name of entries) {
    // Match `<name>.tmp-<pid>` (file or dir). pid extracted from suffix.
    const match = /\.tmp-(\d+)(?:\/?)?$/.exec(name);
    if (match === null || match[1] === undefined) continue;
    const pid = Number(match[1]);
    if (isProcessAlive(pid)) continue;

    const fullPath = join(dir, name);
    let isDir = false;
    try {
      isDir = statSync(fullPath).isDirectory();
    } catch {
      continue;
    }
    out.push({ fullPath, isDir });
  }
  return out;
}

function cleanupStaleTmps(rootDir: string): void {
  const dirs = [
    marketplacesRoot(),
    join(rootDir, '.claude'),
    rootDir, // catches .env.tmp-* + CLAUDE.md.tmp-*
  ];
  for (const dir of dirs) {
    for (const stale of findStaleTmpsIn(dir)) {
      try {
        rmSync(stale.fullPath, { recursive: stale.isDir, force: true });
      } catch {
        // best-effort; next run will retry
      }
    }
  }
}

// Test exports.
export const __testing = { cleanupStaleTmps, isProcessAlive, STEPS: STEPS as readonly StepEntry[] };

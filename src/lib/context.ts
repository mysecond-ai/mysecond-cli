// CommandContext — runtime context built once in main() and threaded through
// every subcommand.

import { existsSync, readFileSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';

import { MysecondError } from './errors.js';
import { getDeviceToken } from './keychain.js';

export type ConflictStrategy = 'prompt' | 'cloud-wins' | 'local-wins' | 'skip';

export interface CommandContext {
  apiBase: string;
  apiKey: string;
  rootDir: string;
  silent: boolean;
  dryRun: boolean;
  forceUpdate: boolean;
  fix: boolean;
  strategy: ConflictStrategy;
  /**
   * `mysecond init --resume` (Workstream B Phase 2a). When set, init re-runs
   * the device-code OAuth step even if its ledger entry is marked complete,
   * picking up an interrupted authorization. Other completed steps are still
   * skipped; only the device-code step's idempotency is overridden.
   */
  resume: boolean;
  /**
   * `mysecond init --auth-only` (v1.4.2). Mints a device code, persists
   * pending-auth state, and exits ~5s. Pairs with a follow-up
   * `mysecond init --resume` to finish install. Two-command flow exists
   * because Claude Code Desktop's bash tool buffers single-command stdout
   * until completion, so a 9-minute single-command flow never surfaces
   * the auth code to the agent.
   */
  authOnly: boolean;
  /**
   * `mysecond sync --push-all`. Scans local context/ and work outputs and
   * pushes them UP to mySecond (the deterministic repair when the SessionStart
   * sweep / PostToolUse hook never landed files). Normal `sync` is pull-only;
   * this is the explicit catch-up that doesn't depend on hook side effects.
   */
  pushAll: boolean;
  /**
   * `mysecond sync --push-only`. Runs ONLY the up-sync half (changed artifacts +
   * context files), skipping the pull/reconcile entirely. The Stop/SubagentStop
   * hook uses this for once-per-turn realtime push without re-pulling skills
   * every turn. Incremental (hash-gated) — unlike --push-all which force-scans.
   */
  pushOnly: boolean;
}

export interface ParsedFlags {
  apiKey: string | null;
  projectDir: string | null;
  silent: boolean;
  dryRun: boolean;
  forceUpdate: boolean;
  fix: boolean;
  resume: boolean;
  authOnly: boolean;
  pushAll: boolean;
  pushOnly: boolean;
  strategy: ConflictStrategy | null;
  positional: string[];
}

const STRATEGIES: ReadonlySet<string> = new Set(['prompt', 'cloud-wins', 'local-wins', 'skip']);

export function parseGlobalFlags(args: readonly string[]): ParsedFlags {
  const out: ParsedFlags = {
    apiKey: null,
    projectDir: null,
    silent: false,
    dryRun: false,
    forceUpdate: false,
    fix: false,
    resume: false,
    authOnly: false,
    pushAll: false,
    pushOnly: false,
    strategy: null,
    positional: [],
  };

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--silent') {
      out.silent = true;
    } else if (arg === '--dry-run') {
      out.dryRun = true;
    } else if (arg === '--force-update') {
      out.forceUpdate = true;
    } else if (arg === '--fix') {
      out.fix = true;
    } else if (arg === '--resume') {
      out.resume = true;
    } else if (arg === '--auth-only') {
      out.authOnly = true;
    } else if (arg === '--push-all') {
      out.pushAll = true;
    } else if (arg === '--push-only') {
      out.pushOnly = true;
    } else if (arg === '--api-key') {
      const next = args[i + 1];
      if (next === undefined) throw MysecondError.invalidFlag('--api-key', 'requires a value');
      out.apiKey = next;
      i++;
    } else if (arg === '--project-dir') {
      const next = args[i + 1];
      if (next === undefined) throw MysecondError.invalidFlag('--project-dir', 'requires a value');
      out.projectDir = next;
      i++;
    } else if (arg === '--strategy') {
      const next = args[i + 1];
      if (next === undefined) throw MysecondError.invalidFlag('--strategy', 'requires a value');
      if (!STRATEGIES.has(next)) {
        throw MysecondError.invalidFlag(
          '--strategy',
          `must be one of: prompt, cloud-wins, local-wins, skip (got '${next}')`
        );
      }
      out.strategy = next as ConflictStrategy;
      i++;
    } else if (arg !== undefined) {
      out.positional.push(arg);
    }
  }

  return out;
}

// The only variable a project's .env may supply. A folder can come from anyone
// (a cloned repo, a shared zip), so its .env must not choose where the CLI
// sends credentials and files (COMPANION_API_URL), nor change how this process
// connects or what it runs (NODE_TLS_REJECT_UNAUTHORIZED, CLAUDE_CODE_EXECPATH,
// MYSECOND_*). Set those in the shell instead.
const DOTENV_KEY = 'COMPANION_API_KEY';

const DEFAULT_API_BASE = 'https://app.mysecond.ai';

// Loads COMPANION_API_KEY from the project's .env into process.env (without
// dotenv dep). An existing process.env entry takes precedence.
function loadDotenv(rootDir: string): void {
  const envPath = resolve(rootDir, '.env');
  if (!existsSync(envPath)) return;
  for (const line of readFileSync(envPath, 'utf-8').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx === -1) continue;
    const key = trimmed.slice(0, eqIdx).replace(/^export\s+/, '').trim();
    if (key !== DOTENV_KEY) continue;
    const val = trimmed.slice(eqIdx + 1).trim().replace(/^["']|["']$/g, '');
    if (process.env[key] === undefined) process.env[key] = val;
  }
}

/**
 * Whether a URL saved next to a stored credential may be used. Versions before
 * 1.13.2 could save a URL that came from a project's .env, so only mySecond
 * hosts over https, or this machine (local dev), are accepted. A
 * COMPANION_API_URL set in the shell is the user's own choice and is not
 * checked here.
 */
export function isTrustedStoredApiUrl(raw: string): boolean {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  const host = url.hostname;
  if (host === 'localhost' || host === '127.0.0.1' || host === '[::1]') {
    return url.protocol === 'http:' || url.protocol === 'https:';
  }
  return url.protocol === 'https:' && (host === 'mysecond.ai' || host.endsWith('.mysecond.ai'));
}

// Item 2 (2026-05-25): credential-format normalization moved into
// `getDeviceToken` in keychain.ts so every caller — not just buildContext —
// gets a clean token. The shape returned by `getDeviceToken` now exposes
// `{ token, storage, apiUrl }`; `apiUrl` is non-null when the underlying
// store held step-5b dotenv-style content. buildContext consumes that
// shape directly below; no local normalization needed.

// v1.4.4 legacy-key warning state. Module-scoped so a single process only
// emits the marker + prose once even if buildContext is called twice.
// Exported test-only resetter (legacy_key_warning_reset_for_tests) lets
// vitest restore the unwarned state between cases.
let legacyKeyWarningEmitted = false;

export function _legacyKeyWarningResetForTests(): void {
  legacyKeyWarningEmitted = false;
}

function emitLegacyKeyWarning(source: 'flag' | 'env', silent: boolean): void {
  if (legacyKeyWarningEmitted) return;
  legacyKeyWarningEmitted = true;
  // Structured marker — always emitted, even under silent. Stable public
  // contract; format changes follow semver.
  process.stderr.write(`[mysecond:legacy-key-detected] source=${source}\n`);
  if (silent) return;
  // Human prose — suppressed under silent. Never echoes the token value,
  // prefix, or truncation; source label only.
  const flagOrEnv = source === 'flag' ? '--api-key value' : 'COMPANION_API_KEY';
  process.stderr.write(
    `[mysecond] ⚠️  Your ${flagOrEnv} looks like a legacy team key. It will stop working soon — run \`mysecond init\` to re-authenticate.\n`
  );
}

// Keychain-rescue variant. Fires when the env-supplied bearer is legacy
// (non-msd_) but a valid msd_ device token is present in keychain — we
// silently prefer the keychain token so callers don't 401-loop, but the
// stale env var is still flagged so the customer knows to clean it up.
// The marker carries `keychain-rescue=true` so agent harnesses can
// distinguish this case from the plain legacy-key-detected event.
function emitLegacyKeyRescueWarning(silent: boolean): void {
  if (legacyKeyWarningEmitted) return;
  legacyKeyWarningEmitted = true;
  process.stderr.write(
    `[mysecond:legacy-key-detected] source=env keychain-rescue=true\n`
  );
  if (silent) return;
  process.stderr.write(
    `[mysecond] ⚠️  Your COMPANION_API_KEY env var is set to a retired legacy key — using the device token from keychain instead. Unset COMPANION_API_KEY in your shell (e.g., remove it from ~/.zshrc / ~/.bashrc) to silence this warning.\n`
  );
}

export function buildContext(flags: ParsedFlags): CommandContext {
  // Resolve rootDir BEFORE loading .env (so we know where to look for .env).
  // Precedence: --project-dir flag > $CLAUDE_PROJECT_DIR env > cwd().
  const rawRoot = flags.projectDir ?? process.env.CLAUDE_PROJECT_DIR ?? process.cwd();
  const rootDir = isAbsolute(rawRoot) ? rawRoot : resolve(process.cwd(), rawRoot);

  loadDotenv(rootDir);

  // apiBase precedence: shell COMPANION_API_URL > the URL saved with a stored
  // credential > production default. The project's .env never sets it. The "rescued-from-keychain" slot is
  // filled below if the keychain-rescue branch fires; declare it as `let`
  // and finalize after resolution so the rescue can override.
  let apiBase = process.env.COMPANION_API_URL ?? DEFAULT_API_BASE;
  const apiBaseFromEnv = process.env.COMPANION_API_URL !== undefined;

  // Codex P0-1: load device token from keychain at context-build time.
  // The previous design read the token in step 15, but the runner skips
  // completed steps on re-run — so once step 15 was marked done, ctx.apiKey
  // would be empty on subsequent inits and step 4 (/install-ready) would
  // 401. Sourcing here makes idempotent re-runs work correctly:
  //   precedence: --api-key flag > COMPANION_API_KEY env > keychain/file
  //
  // v1.4.4 keychain-rescue exception: when COMPANION_API_KEY is a legacy
  // (non-msd_) value AND keychain has a valid msd_ device token, the
  // keychain wins. Without this rescue, customers with the legacy key
  // exported in their shell rc (.zshrc, .bashrc) would re-auth on every
  // run after server PR3b — env keeps clobbering the freshly minted
  // msd_ token. --api-key flag is explicit user override and is never
  // rescued.
  let apiKey = '';
  let apiKeySource: 'flag' | 'env' | 'keychain' | 'none' = 'none';
  let keychainRescue = false;

  // Lazy storage lookup — memoized per scope so repeated checks share a
  // single shell-out. Normalization happens inside getDeviceToken (Item 2):
  // the returned shape already exposes `{ token, apiUrl }`, so buildContext
  // just consumes both.
  //
  // Two scopes exist since v1.12.0 (codex round-1 HIGH):
  //   - 'project': keychain + project-scoped file ONLY. Used by the
  //     legacy-env rescue — an env-provided credential must keep its
  //     meaning (CI or a script pinning a specific team), so the
  //     machine-wide ~/.mysecond/credentials file must never silently
  //     switch identity out from under an explicit env credential. The
  //     v1.4.4 rescue contract covers project-scoped stores only.
  //   - 'machine': the full chain including the global-file fallback.
  //     Reachable only when NO flag/env credential exists at all.
  const storageCache: {
    project?: { token: string; apiUrl: string | null } | null;
    machine?: { token: string; apiUrl: string | null } | null;
  } = {};
  const loadStored = (
    scope: 'project' | 'machine'
  ): { token: string; apiUrl: string | null } | null => {
    const cached = storageCache[scope];
    if (cached !== undefined) return cached;
    let result: { token: string; apiUrl: string | null } | null;
    try {
      const fromStorage = getDeviceToken(rootDir, {
        includeGlobalFile: scope === 'machine',
      });
      result =
        fromStorage !== null
          ? {
              token: fromStorage.token,
              apiUrl:
                fromStorage.apiUrl !== null && isTrustedStoredApiUrl(fromStorage.apiUrl)
                  ? fromStorage.apiUrl
                  : null,
            }
          : null;
    } catch {
      // Best-effort. If storage lookup throws, treat as absent.
      result = null;
    }
    storageCache[scope] = result;
    return result;
  };

  if (flags.apiKey !== null && flags.apiKey.length > 0) {
    apiKey = flags.apiKey;
    apiKeySource = 'flag';
  } else if (typeof process.env.COMPANION_API_KEY === 'string' && process.env.COMPANION_API_KEY.length > 0) {
    apiKey = process.env.COMPANION_API_KEY;
    apiKeySource = 'env';
    // Keychain rescue: legacy env value blocks self-healing after
    // server PR3b retires the key class. If keychain has a valid msd_
    // token, prefer it; the warning shifts to "your env is stale, unset
    // it to silence." Caught by codex review on v1.4.4 PR #28.
    // Project scope ONLY — the global file never rescues (see loadStored).
    if (!apiKey.startsWith('msd_')) {
      const fromKeychain = loadStored('project');
      if (fromKeychain !== null && fromKeychain.token.startsWith('msd_')) {
        apiKey = fromKeychain.token;
        apiKeySource = 'keychain';
        keychainRescue = true;
        // Recover the paired COMPANION_API_URL when shell env didn't
        // already supply one. Without this, staging-tier installs whose
        // apiBase only lived in step-5b's project-scoped credentials
        // would send the rescued msd_ token to the production host and
        // 401 anyway. Shell env wins if both are set — explicit user
        // override of staging targeting stays intact.
        if (!apiBaseFromEnv && fromKeychain.apiUrl !== null) {
          apiBase = fromKeychain.apiUrl;
        }
      }
    }
  }
  if (apiKey.length === 0) {
    const fromKeychain = loadStored('machine');
    if (fromKeychain !== null) {
      apiKey = fromKeychain.token;
      apiKeySource = 'keychain';
      if (!apiBaseFromEnv && fromKeychain.apiUrl !== null) {
        apiBase = fromKeychain.apiUrl;
      }
    }
  }

  // v1.4.4: legacy `companion_api_key` deprecation warning.
  // Source-based gating: keychain-sourced tokens are msd_-prefixed by
  // construction (setDeviceToken is the only writer). Flag/env-sourced
  // tokens that don't start with msd_ are the legacy team-shared keys
  // server-side PR3b will stop accepting. Warn once per process so the
  // customer can re-auth via `mysecond init` before the cutover.
  //
  // Hard rules:
  //   - Never print token bytes (or prefix/truncation). Bash-tool stderr
  //     is captured into model context and persisted in transcripts —
  //     token material there is a leak.
  //   - Do not call process.exit. isTTY is always false inside Claude
  //     Code's Bash tool, so a !isTTY hard-fail would misfire for the
  //     dominant interactive population. Let companionFetch's 401
  //     surfacing + step-15's rejection path handle headless callers.
  //   - `[mysecond:legacy-key-detected]` is a stable public contract.
  //     Format changes (source labels, additional fields) follow semver.
  if (keychainRescue) {
    emitLegacyKeyRescueWarning(flags.silent);
  } else if ((apiKeySource === 'flag' || apiKeySource === 'env') && !apiKey.startsWith('msd_')) {
    emitLegacyKeyWarning(apiKeySource, flags.silent);
  }

  // Strategy default: prompt if interactive (TTY) and not silent; cloud-wins otherwise.
  // CXO call (PR 4b design): keep customer in control where possible, default to safe
  // auto-resolve in non-interactive surfaces (Claude Code chat hooks, CI, --silent).
  const isInteractive = Boolean(process.stdin.isTTY) && !flags.silent;
  const strategy: ConflictStrategy = flags.strategy ?? (isInteractive ? 'prompt' : 'cloud-wins');

  return {
    apiBase,
    apiKey,
    rootDir,
    silent: flags.silent,
    dryRun: flags.dryRun,
    forceUpdate: flags.forceUpdate,
    fix: flags.fix,
    resume: flags.resume,
    authOnly: flags.authOnly,
    pushAll: flags.pushAll,
    pushOnly: flags.pushOnly,
    strategy,
  };
}

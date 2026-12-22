# @mysecond/cli

The CLI installer + sync agent for [mySecond](https://mysecond.ai), the PM Operating System for product teams.

## Install

```bash
npm install -g @mysecond/cli
mysecond init --api-key <your-api-key>
```

Your API key comes from `mysecond.ai/activate/complete` after you finish the context wizard.

## Subcommands

| Command | Purpose |
|---|---|
| `mysecond init` | Install the PM OS into the current Claude Code workspace. Idempotent and resumable. |
| `mysecond link` | Opt this folder in to sync without a full init (used by the plugin's `/mysecond` login). |
| `mysecond unlink` | Stop mySecond syncing this folder. |
| `mysecond sync` | Pull the latest context, skills, and agents from mysecond.ai into the workspace. |
| `mysecond artifact-sync` | Push a changed artifact (skill output, doc, plan) up to mysecond.ai. |

### Which folders sync

Only folders that opted in sync. Running `mysecond init` or `mysecond link` in
a folder writes `.claude/mysecond-workspace.json`, and that is the opt-in. The
plugin's `/mysecond` sign-in runs `link` for you.

Folders that already synced before this rule (v1.13) keep syncing: a completed
pull recorded in `.claude/sync-state.json` (or an older `init` install) counts,
and the next sync writes the marker for them.

The plugin's hooks fire in every Claude Code project. In any other folder,
`sync`, `push`, `artifact-sync` and `emit-event` do nothing: they read no
files, write no files and make no network calls.

Inside a workspace, sync also never:

- creates `CLAUDE.md`, or edits it outside the `<!-- mysecond-start -->` and
  `<!-- TEAM_OVERRIDE -->` blocks;
- writes or deletes `CLAUDE.md`, `.claude/settings*.json`, `.env*` or
  `.mcp.json` through the context channel;
- overwrites a local file that existed before mySecond first synced it (the
  cloud copy goes to `.claude/sync-conflicts/` instead);
- deletes a file it did not create or track.

To stop mySecond syncing a folder, run `mysecond unlink` there. It changes no
other file, and `mysecond link` undoes it.

## Status

This is the v1.1.0 scaffold. `init`, `sync`, and `artifact-sync` are stubs that exit with a "not yet implemented" message. Real implementations land in:

- **PR 4b** — `sync` and `artifact-sync` (port from `mysecond-app/scripts/sync-context.js`)
- **PR 4c** — `init` (13 atomic, idempotent, resumable steps per [EDD §6](https://github.com/yangro/pmkit.ai/blob/main/specs/EDD-solo-phase-4-pmkit-cli.md))

## Requirements

- Node.js 18 or newer
- An active mySecond subscription ([mysecond.ai/pricing](https://mysecond.ai/pricing))
- Claude Code (Desktop or CLI)

## Environment variables

| Variable | Effect |
|---|---|
| `COMPANION_API_KEY` | Override the device token (legacy / per-shell auth path). |
| `COMPANION_API_URL` | Override the API host (staging / local dev). |
| `MYSECOND_NO_KEYCHAIN=1` | Force file-fallback credential storage even on macOS. |
| `MYSECOND_NO_UPGRADE_NAG=1` | Silence the once-per-day "your CLI is behind" stderr line on session-start sync. |

## Development

```bash
npm install
npm run typecheck    # tsc --noEmit
npm run build        # esbuild bundle → dist/mysecond.mjs
npm test             # vitest run
node bin/mysecond.cjs --help
```

## Releasing

Tag a version and push the tag — CI publishes to npm automatically.

```bash
npm version patch    # or minor/major
git push --follow-tags
```

## License

UNLICENSED — proprietary. © mySecond.

![tether](docs/tether.png)

# tether

Versions files that have to live in scattered places (Claude/Cursor skills and commands, scripts)
in a git repo of your choosing. A **tether repo** is any folder with a `tether.ini` manifest,
which maps live locations to folders under `files/`. You can have several, as long as no two
track the same live file.

Single TypeScript file, no dependencies, no build: needs Node 22.18+ (runs `.ts` directly).

## Install

```
ln -s "$PWD/tether.ts" ~/.local/bin/tether
```

## Use

| Command | Does |
|---|---|
| `tether init [path]` | Make a folder a tether repo: starter manifest, `.gitignore`, `git init` |
| `tether add <path> [--include GLOBS] [--exclude GLOBS] [--name N]` | Track a folder or file: writes the `tether.ini` section for you |
| `tether status` | What differs, and which side changed (`-a` lists in-sync files too) |
| `tether diff` | Unified diff, repo vs live |
| `tether capture [-c] [-m msg]` | Copy live changes into the repo, optionally commit |
| `tether apply` | Copy repo changes (a pull, a revert, an edit in `files/`) to the live locations |

The repo is `-C <path>`, else `$TETHER_REPO`, else the nearest folder at or above the current one
that has a `tether.ini`. Every command takes section names to limit it (`tether capture cursor`);
capture and apply take `-n` (dry run) and `-f` (let this direction win conflicts).

## How it decides what to copy

Each repo keeps per-machine state in `.tether/state.json` (gitignored): each file's hash at the
last sync. So tether can tell "edited live" from "changed in the repo" from "both" (a conflict,
skipped until you pass `--force`). Deletes carry over in both directions. `apply` backs up every
live file it overwrites or deletes to `.tether/backups/<time>/`.

**New machine:** clone the tether repo, then `tether status` and `tether apply`. Live files
that already exist and differ show as conflicts: `tether diff`, then pick a side with `--force`.

**Scheduled:** a launchd job or cron line running `tether -C <repo> capture -c` commits live
edits. Never schedule `apply`.

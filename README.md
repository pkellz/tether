![tether](docs/tether.png)

# Tether
---

## Problem
You want to track a group of files in Git but you CANNOT move them to the same folder / repo. For example, you want to version control your Cursor and Claude skills. Those files typically must live in `*/.cursor/` and `*/.claude/`, respectively. Dumping both platform's skills into one tracked repo is undesirable - you'd need to reconfigure your agents to know where your skills live.

Tether allows you to create a single "tethered" folder that tracks both skill folders without needing to move them.

> A **tethered repo** is any repo with a `tether.ini` manifest.

`tether.ini` contains file mappings that declare what files you want to track and where they're located. You can define several file mappings. `tether add` refuses a file already tracked in this repo.

Running `tether capture` will read the `tether.ini` file mappings, locate the files, and **copy them** into the tethered repo.

## Example `tether.ini`
```ini
# One [section] per group
# Copied files will land in files/<section>/<path relative to dir>.

[claude]
dir = ~/.claude
include = skills/** commands/**
exclude = skills/synced/**

[cursor]
dir = ~/.cursor
include = skills/**

# file = is shorthand for a single live file
[gitconfig]
file = ~/.gitconfig
```

`dir` is the live folder.
`include` and `exclude` are globs relative to that folder, space or newline separated. `include` defaults to `**`.
`tether init` writes a commented starter file, and `tether add` appends a section for you. 

Single TypeScript file, no dependencies, no build: needs Node 22.18+ or 23.6+ (runs `.ts` directly).

## Install

Clone the repo and run:
```
ln -s "$PWD/tether.ts" ~/.local/bin/tether
```

This will allow you to run `tether` from anywhere in the terminal.

## Use

| Command | Does |
|---|---|
| `tether init [path]` | Make a folder a tether repo: starter manifest, `.gitignore`, `git init` |
| `tether add <path> [--include GLOBS] [--exclude GLOBS] [--name N]` | Track a folder or file: writes the `tether.ini` section for you |
| `tether status` | What differs, and which side changed (`-a` lists in-sync files too) |
| `tether diff` | Unified diff, repo vs live |
| `tether capture [-c] [-m msg]` | Copy live changes into the repo, optionally commit |
| `tether apply` | Copy repo changes (a pull, a revert, an edit in `files/`) to the live locations |

For every command except `init`, the repo is `-C <path>`, else `$TETHER_REPO`, else the nearest folder at or above the current one
that has a `tether.ini`. `init` uses `-C` or `[path]`, otherwise the current directory. `status`, `diff`, `capture`, and `apply` take section names to limit them (`tether capture cursor`);
`capture` and `apply` take `-n` (dry run) and `-f` (let this direction win conflicts). `add` takes `-n` to print the new lines without writing them, and `-f` to allow a folder over 300 files or 20 MB, or files whose names look like secrets.

## How it decides what to copy

Each repo keeps per-machine state in `.tether/state.json` (gitignored): each file's hash at the
last sync. So tether can tell "edited live" from "changed in the repo" from "both" (a conflict,
skipped until you pass `--force`). Deletes carry over in both directions. If the whole live folder is missing, `capture` skips those files and leaves the repo copies in place. `apply` backs up every
live file it overwrites or deletes to `.tether/backups/<time>/`.

**New machine:** clone the tethered repo, then `tether status` and `tether apply`. Live files
that already exist and differ show as conflicts: `tether diff`, then pick a side with `--force`.

**Scheduled:** a launchd job or cron line running `tether -C <repo> capture -c` commits live
edits. Never schedule `apply`.

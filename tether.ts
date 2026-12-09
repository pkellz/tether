#!/usr/bin/env node
/**
 * tether: keep files that live in scattered places versioned in one git repo.
 *
 * A tether repo is any folder with a tether.ini manifest, which maps live
 * locations to folders under files/ in that repo. Copies go both ways:
 *
 *   capture   live -> repo   (you edited a skill where it lives)
 *   apply     repo -> live   (you pulled, reverted, or edited in the repo)
 *
 * The repo is found from -C <path>, then $TETHER_REPO, then by walking up from
 * the current folder to the nearest tether.ini (like git finds .git).
 *
 * A per-machine state file (.tether/, gitignored) remembers each file's hash at the last sync, so every
 * file can be classified as changed live, changed in the repo, or changed on both
 * sides (a conflict). Conflicts are never overwritten without --force.
 *
 * No dependencies. Needs Node 22.18+ / 23.6+ (runs .ts directly).
 */
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { parseArgs } from "node:util";

const [major, minor] = process.versions.node.split(".").map(Number);
if (major < 22 || (major === 22 && minor < 18) || (major === 23 && minor < 6)) {
  console.error(`tether needs Node 22.18+ to run TypeScript directly; this is ${process.version}`);
  process.exit(1);
}

const expand = (p: string) => (p === "~" || p.startsWith("~/") ? path.join(os.homedir(), p.slice(1)) : p);

// Set by useRepo() once the command line has been read.
let REPO = "", MANIFEST = "", FILES = "", STATE_DIR = "", STATE_FILE = "";

function findRepo(flag: string | undefined): string {
  if (flag) return path.resolve(expand(flag));
  if (process.env.TETHER_REPO) return path.resolve(expand(process.env.TETHER_REPO));
  for (let d = process.cwd(); ; d = path.dirname(d)) {
    if (fs.existsSync(path.join(d, "tether.ini"))) return d;
    if (d === path.dirname(d)) {
      die("Not inside a tether repo (no tether.ini here or above).\n" +
          "cd into one, pass -C <path>, set TETHER_REPO, or create one with `tether init`.");
    }
  }
}

function useRepo(repo: string) {
  REPO = repo;
  MANIFEST = path.join(REPO, "tether.ini");
  FILES = path.join(REPO, "files");
  STATE_DIR = path.join(REPO, ".tether");
  STATE_FILE = path.join(STATE_DIR, "state.json");
}
const ALWAYS_EXCLUDE = ["**/.DS_Store"];

function die(msg: string): never {
  console.error(msg);
  process.exit(1);
}

// ------------------------------------------------------------------ globs

/** '**' crosses folders, '*' and '?' stay inside one path segment. */
function globRe(pat: string): RegExp {
  let out = "";
  for (let i = 0; i < pat.length; ) {
    if (pat.startsWith("**/", i)) { out += "(?:.*/)?"; i += 3; }
    else if (pat.startsWith("**", i)) { out += ".*"; i += 2; }
    else if (pat[i] === "*") { out += "[^/]*"; i += 1; }
    else if (pat[i] === "?") { out += "[^/]"; i += 1; }
    else { out += pat[i].replace(/[.+^${}()|[\]\\]/g, "\\$&"); i += 1; }
  }
  return new RegExp(`^${out}$`);
}

/** Can a file under this folder match the pattern? Lets the walk skip big trees. */
function couldHoldMatch(patSegs: string[], dirSegs: string[]): boolean {
  for (let i = 0; i < dirSegs.length; i++) {
    if (patSegs[i] === "**") return true;
    if (i >= patSegs.length - 1 || !globRe(patSegs[i]).test(dirSegs[i])) return false;
  }
  return true;
}

// ------------------------------------------------------------------ manifest

class Entry {
  name: string;
  live: string;
  store: string;
  private incSegs: string[][];
  private include: RegExp[];
  private exclude: RegExp[];

  constructor(name: string, sec: Record<string, string>) {
    this.name = name;
    let includes: string[];
    if (sec.file) {
      const f = expand(sec.file);
      this.live = path.dirname(f);
      includes = [path.basename(f)];
    } else if (sec.dir) {
      this.live = expand(sec.dir);
      includes = (sec.include ?? "**").split(/\s+/).filter(Boolean);
    } else {
      die(`tether.ini: [${name}] needs dir = or file =`);
    }
    this.store = path.join(FILES, name);
    this.incSegs = includes.map((p) => p.split("/"));
    this.include = includes.map(globRe);
    this.exclude = [...ALWAYS_EXCLUDE, ...(sec.exclude ?? "").split(/\s+/).filter(Boolean)].map(globRe);
  }

  wanted(rel: string) {
    return this.include.some((r) => r.test(rel)) && !this.exclude.some((r) => r.test(rel));
  }

  scan(root: string): Set<string> {
    const found = new Set<string>();
    const walk = (rel: string) => {
      let ents: fs.Dirent[];
      try { ents = fs.readdirSync(path.join(root, rel), { withFileTypes: true }); }
      catch { return; }
      for (const d of ents) {
        const r = rel ? `${rel}/${d.name}` : d.name;
        if (d.isDirectory()) {                      // symlinked folders are not dirs here: kept as links
          if (this.exclude.some((x) => x.test(r + "/"))) continue;
          if (!this.incSegs.some((s) => couldHoldMatch(s, r.split("/")))) continue;
          walk(r);
        } else if (this.wanted(r)) {
          found.add(r);
        }
      }
    };
    walk("");
    return found;
  }
}

/** Minimal INI: [section], key = value, indented lines continue the previous value, # or ; comments. */
function parseIni(text: string): Map<string, Record<string, string>> {
  const out = new Map<string, Record<string, string>>();
  let sec: Record<string, string> | undefined;
  let key: string | undefined;
  for (const raw of text.split("\n")) {
    const line = raw.replace(/\s+$/, "");
    const t = line.trim();
    if (!t || t.startsWith("#") || t.startsWith(";")) continue;
    const head = /^\[(.+)\]$/.exec(t);
    if (head) { sec = {}; out.set(head[1].trim(), sec); key = undefined; continue; }
    if (/^\s/.test(line) && sec && key) { sec[key] += " " + t; continue; }
    const kv = /^([^=]+)=(.*)$/.exec(t);
    if (!kv || !sec) die(`tether.ini: can't read line: ${raw}`);
    key = kv[1].trim();
    sec[key] = kv[2].trim();
  }
  return out;
}

function loadEntries(names: string[]): Entry[] {
  if (!fs.existsSync(MANIFEST)) die(`no manifest at ${MANIFEST}`);
  const entries = [...parseIni(fs.readFileSync(MANIFEST, "utf8"))].map(([n, s]) => new Entry(n, s));
  if (!names.length) return entries;
  const unknown = names.filter((n) => !entries.some((e) => e.name === n));
  if (unknown.length) die(`unknown entry: ${unknown.join(", ")}`);
  return entries.filter((e) => names.includes(e.name));
}

// ------------------------------------------------------------------ files

const lexists = (p: string) => { try { fs.lstatSync(p); return true; } catch { return false; } };

function fhash(p: string): string | null {
  let st: fs.Stats;
  try { st = fs.lstatSync(p); } catch { return null; }
  if (st.isSymbolicLink()) return "link:" + fs.readlinkSync(p);
  if (!st.isFile()) return null;
  const h = createHash("sha256").update(fs.readFileSync(p)).digest("hex");
  return h + (st.mode & 0o111 ? "+x" : "");
}

function copy(src: string, dst: string) {
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  if (lexists(dst)) fs.unlinkSync(dst);
  if (fs.lstatSync(src).isSymbolicLink()) {
    fs.symlinkSync(fs.readlinkSync(src), dst);
    return;
  }
  fs.copyFileSync(src, dst);
  const st = fs.statSync(src);
  fs.chmodSync(dst, st.mode);
  fs.utimesSync(dst, st.atime, st.mtime);
}

/** Delete a file, then any folders it leaves empty, up to (not including) stop. */
function remove(p: string, stop: string) {
  if (lexists(p)) fs.unlinkSync(p);
  for (let d = path.dirname(p); d !== stop && d.startsWith(stop + path.sep); d = path.dirname(d)) {
    let left: string[];
    try { left = fs.readdirSync(d).filter((n) => n !== ".DS_Store"); } catch { break; }
    if (left.length) break;
    fs.rmSync(d, { recursive: true });
  }
}

type State = Record<string, string>;
const loadState = (): State => (fs.existsSync(STATE_FILE) ? JSON.parse(fs.readFileSync(STATE_FILE, "utf8")) : {});

function saveState(state: State) {
  fs.mkdirSync(STATE_DIR, { recursive: true });
  const sorted = Object.fromEntries(Object.entries(state).sort(([a], [b]) => a.localeCompare(b)));
  fs.writeFileSync(STATE_FILE + ".tmp", JSON.stringify(sorted, null, 1));
  fs.renameSync(STATE_FILE + ".tmp", STATE_FILE);
}

// ------------------------------------------------------------------ classify

type Side = "same" | "live" | "repo" | "conflict";

class Change {
  entry: Entry;
  rel: string;
  liveH: string | null;
  repoH: string | null;
  live: string;
  repo: string;
  side: Side;
  key: string;

  constructor(entry: Entry, rel: string, liveH: string | null, repoH: string | null, baseH: string | undefined) {
    this.entry = entry; this.rel = rel; this.liveH = liveH; this.repoH = repoH;
    this.live = path.join(entry.live, rel);
    this.repo = path.join(entry.store, rel);
    const base = baseH ?? null;
    if (liveH === repoH) this.side = "same";
    else if (repoH === base) this.side = "live";       // only the live copy moved since the last sync
    else if (liveH === base) this.side = "repo";       // only the repo copy moved
    else this.side = "conflict";
    this.key = `${entry.name}/${rel}`;
  }

  /** A/M/D from the point of view of the side that changed. */
  code(side: "live" | "repo") {
    const [now, other] = side === "live" ? [this.liveH, this.repoH] : [this.repoH, this.liveH];
    return now === null ? "D" : other === null ? "A" : "M";
  }
}

function changes(entries: Entry[], state: State): Change[] {
  const out: Change[] = [];
  for (const e of entries) {
    const rels = [...new Set([...e.scan(e.live), ...e.scan(e.store)])].sort();
    for (const rel of rels) {
      out.push(new Change(e, rel, fhash(path.join(e.live, rel)), fhash(path.join(e.store, rel)), state[`${e.name}/${rel}`]));
    }
  }
  return out;
}

function remember(state: State, c: Change, h: string | null) {
  if (h === null) delete state[c.key];
  else state[c.key] = h;
}

// ------------------------------------------------------------------ commands

interface Opts { all?: boolean; force?: boolean; dryRun?: boolean; commit?: boolean; message?: string }

function cmdStatus(names: string[], o: Opts) {
  const state = loadState();
  let dirty = false;
  for (const e of loadEntries(names)) {
    const rows: string[] = [];
    for (const c of changes([e], state)) {
      if (c.side === "live") rows.push(`  live->repo  ${c.code("live")}  ${c.rel}`);
      else if (c.side === "repo") rows.push(`  repo->live  ${c.code("repo")}  ${c.rel}`);
      else if (c.side === "conflict") rows.push(`  CONFLICT       ${c.rel}`);
      else if (o.all) rows.push(`  ok             ${c.rel}`);
    }
    const missing = fs.existsSync(e.live) ? "" : "  (live folder missing)";
    if (rows.length || missing || o.all) {
      console.log(`[${e.name}] ${e.live}${missing}`);
      if (rows.length) console.log(rows.join("\n"));
      dirty ||= rows.some((r) => !r.startsWith("  ok"));
    }
  }
  if (!dirty) return console.log("Everything in sync.");
  console.log("\nlive->repo: run `tether capture`   repo->live: run `tether apply`   " +
              "CONFLICT: `tether diff`, then pick a side with --force");
}

function cmdDiff(names: string[]) {
  const read = (p: string, h: string | null) =>
    h === null || h.startsWith("link:") ? "" : fs.readFileSync(p, "utf8");
  for (const c of changes(loadEntries(names), loadState())) {
    if (c.side === "same") continue;
    const a = read(c.repo, c.repoH), b = read(c.live, c.liveH);
    if (a.includes("\0") || b.includes("\0")) { console.log(`Binary files differ: ${c.key}`); continue; }
    if (a === b) { console.log(`Only the mode or link target differs: ${c.key}`); continue; }
    // git diff --no-index gives a proper unified diff without needing a diff library.
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tether-"));
    try {
      for (const [side, text] of [["repo", a], ["live", b]]) {
        fs.mkdirSync(path.dirname(path.join(tmp, side, c.key)), { recursive: true });
        fs.writeFileSync(path.join(tmp, side, c.key), text);
      }
      if (c.side === "conflict") console.log(`CONFLICT: ${c.key} changed on both sides`);
      const color = `--color=${process.stdout.isTTY ? "always" : "never"}`;
      const r = spawnSync("git", ["diff", "--no-index", "--no-prefix", color, `repo/${c.key}`, `live/${c.key}`],
                          { cwd: tmp, encoding: "utf8" });
      process.stdout.write(r.stdout);
    } finally {
      fs.rmSync(tmp, { recursive: true });
    }
  }
}

function transfer(names: string[], o: Opts, direction: "capture" | "apply"): string[] {
  const want: Side = direction === "capture" ? "live" : "repo";
  const state = loadState();
  const d = new Date(), pad = (n: number) => String(n).padStart(2, "0");
  const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-` +
                `${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
  let backup = path.join(STATE_DIR, "backups", stamp);
  for (let n = 2; fs.existsSync(backup); n++) backup = path.join(STATE_DIR, "backups", `${stamp}.${n}`);
  const done: string[] = [], skipped: string[] = [];
  let backedUp = 0;

  for (const c of changes(loadEntries(names), state)) {
    if (c.side === "same") { remember(state, c, c.liveH); continue; }
    if (c.side === "conflict" && !o.force) { skipped.push(c.key); continue; }
    if (c.side !== want && c.side !== "conflict") continue;
    if (direction === "capture" && !fs.existsSync(c.entry.live)) { skipped.push(`${c.key} (live folder missing)`); continue; }

    const [src, dst, srcH, root] = direction === "capture"
      ? [c.live, c.repo, c.liveH, c.entry.store]
      : [c.repo, c.live, c.repoH, c.entry.live];
    const code = srcH === null ? "D" : lexists(dst) ? "M" : "A";
    console.log(`  ${code}  ${c.key}`);
    done.push(`${code} ${c.key}`);
    if (o.dryRun) continue;

    if (direction === "apply" && lexists(dst)) { copy(dst, path.join(backup, c.key)); backedUp++; }
    if (srcH === null) remove(dst, root);
    else copy(src, dst);
    remember(state, c, srcH);
  }
  if (!o.dryRun) saveState(state);

  if (skipped.length) {
    console.log(`\nSkipped ${skipped.length} (run \`tether diff\`, then --force to let ` +
                `${direction === "capture" ? "live" : "the repo"} win):`);
    for (const s of skipped) console.log("  " + s);
  }
  console.log(`${o.dryRun ? "Would copy" : "Copied"} ${done.length} file(s) ` +
              (direction === "capture" ? "into the repo." : "to their live locations."));
  if (backedUp) console.log(`The ${backedUp} live file(s) it replaced or deleted are backed up in ${backup}`);
  return done;
}

const STARTER_INI = `# tether manifest: one [section] per group of files.
#
#   dir     = live folder (~ is expanded)
#   file    = one live file (shorthand for dir = its folder, include = its name)
#   include = globs relative to dir, space or newline separated (default **)
#   exclude = globs to skip. .DS_Store is always skipped.
#
# ** matches across folders, * and ? stay inside one folder name.
# Files are stored at files/<section>/<path relative to dir>.
# Don't track the same live file from two tether repos: they will fight over it.

# [claude]
# dir = ~/.claude
# include = skills/** commands/**
# exclude = skills/synced/**
`;

function cmdInit(target: string | undefined) {
  const repo = path.resolve(expand(target ?? "."));
  useRepo(repo);
  fs.mkdirSync(repo, { recursive: true });
  if (!fs.existsSync(path.join(repo, ".git"))) git("init", "-q");
  if (!fs.existsSync(MANIFEST)) fs.writeFileSync(MANIFEST, STARTER_INI);
  const gi = path.join(repo, ".gitignore");
  const lines = fs.existsSync(gi) ? fs.readFileSync(gi, "utf8").split("\n") : [];
  const add = [".tether/", ".DS_Store"].filter((l) => !lines.includes(l));
  if (add.length) fs.appendFileSync(gi, (lines.length && lines.at(-1) !== "" ? "\n" : "") + add.join("\n") + "\n");
  console.log(`tether repo ready at ${repo}.\nTrack something with \`tether add <path>\` (or edit tether.ini), then run \`tether capture\`.`);
}

// ------------------------------------------------------------------ add

const SECRETISH = /(^|\/)(\.env(\..+)?|\.npmrc|\.netrc|id_(rsa|dsa|ecdsa|ed25519)|[^/]*\.(pem|key|p12|pfx)|[^/]*(secret|token|credential|password)[^/]*)$/i;
const MANY_FILES = 300, MANY_BYTES = 20 * 1024 * 1024;

const tilde = (p: string) => {
  const home = os.homedir();
  return p === home ? "~" : p.startsWith(home + path.sep) ? "~" + p.slice(home.length) : p;
};
const inside = (p: string, dir: string) => p === dir || p.startsWith(dir + path.sep);
const kb = (n: number) => (n < 1024 * 1024 ? `${Math.ceil(n / 1024)} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`);

/** ~/.claude/skills -> claude-skills, ~/.cursor -> cursor: the last two path parts, without leading dots. */
function defaultName(abs: string, taken: Set<string>): string {
  const segs = tilde(abs).split("/").filter((s) => s && s !== "~").slice(-2)
    .map((s) => s.replace(/^\.+/, "").toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, ""))
    .filter(Boolean);
  const base = segs.join("-") || "files";
  let name = base;
  for (let n = 2; taken.has(name); n++) name = `${base}-${n}`;
  return name;
}

interface AddOpts { name?: string; include?: string[]; exclude?: string[]; dryRun?: boolean; force?: boolean }

function cmdAdd(paths: string[], o: AddOpts) {
  if (!paths.length) die("usage: tether add <path> [path ...] [--name N] [--include GLOBS] [--exclude GLOBS]");
  if (o.name && paths.length > 1) die("--name only works with a single path");
  const globs = (xs?: string[]) => (xs ?? []).flatMap((x) => x.split(/\s+/)).filter(Boolean);
  const include = globs(o.include), exclude = globs(o.exclude);

  const text = fs.existsSync(MANIFEST) ? fs.readFileSync(MANIFEST, "utf8") : "";
  const sections = parseIni(text);
  const taken = new Set(sections.keys());
  const existing = [...sections].map(([n, s]) => new Entry(n, s));
  const tracked = new Map<string, string>();                    // live file -> section tracking it
  for (const e of existing) for (const rel of e.scan(e.live)) tracked.set(path.join(e.live, rel), e.name);

  let out = "";
  for (const raw of paths) {
    const abs = path.resolve(expand(raw));
    let st: fs.Stats;
    try { st = fs.statSync(abs); } catch { die(`${raw}: no such file or folder`); }
    if (inside(abs, REPO) || inside(REPO, abs)) die(`${raw}: overlaps this tether repo (${tilde(REPO)}), which can't track itself`);
    const isFile = !st.isDirectory();
    if (isFile && (include.length || exclude.length)) die(`${raw}: --include and --exclude only apply to folders`);

    const name = o.name ?? defaultName(abs, taken);
    if (!/^[A-Za-z0-9._-]+$/.test(name) || name.startsWith(".")) die(`section name "${name}": use letters, digits, . _ - (not starting with .)`);
    if (taken.has(name)) die(`tether.ini already has a [${name}] section; pick another with --name`);

    const sec: Record<string, string> = isFile ? { file: tilde(abs) } : { dir: tilde(abs) };
    if (include.length) sec.include = include.join(" ");
    if (exclude.length) sec.exclude = exclude.join(" ");
    let entry = new Entry(name, sec);
    let files = [...entry.scan(entry.live)];

    const clash = files.map((r) => path.join(entry.live, r)).filter((f) => tracked.has(f));
    if (clash.length) {
      const owners = [...new Set(clash.map((f) => tracked.get(f)))].join(", ");
      console.error(`${raw}: ${clash.length} of its files are already tracked by [${owners}], e.g.\n  ${clash.slice(0, 3).map(tilde).join("\n  ")}`);
      die("Narrow it with --include/--exclude, or change the existing section.");
    }

    // Files that look like secrets stay out unless --force: excluded by name for a folder, refused for a single file.
    const secrets = files.filter((r) => SECRETISH.test(r));
    if (secrets.length && !o.force) {
      if (isFile) die(`${raw} looks like it might hold secrets, so it wasn't added. Pass --force if it's safe to version.`);
      sec.exclude = [...exclude, ...secrets].join(" ");
      entry = new Entry(name, sec);
      files = [...entry.scan(entry.live)];
      console.log(`! Left out ${secrets.length} file(s) that look like they might hold secrets (pass --force to keep them):\n    ` +
                  secrets.slice(0, 8).join("\n    ") + (secrets.length > 8 ? "\n    ..." : ""));
    } else if (secrets.length) {
      console.log(`! Keeping ${secrets.length} file(s) that look like secrets, because of --force: ${secrets.slice(0, 3).join(", ")}` +
                  (secrets.length > 3 ? ", ..." : ""));
    }
    const bytes = files.reduce((n, r) => n + fs.lstatSync(path.join(entry.live, r)).size, 0);
    if (!isFile && (files.length > MANY_FILES || bytes > MANY_BYTES) && !o.force) {
      const top = new Map<string, number>();
      for (const r of files) top.set(r.split("/")[0], (top.get(r.split("/")[0]) ?? 0) + 1);
      const biggest = [...top].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([d, n]) => `${d} (${n})`).join(", ");
      die(`${raw} matches ${files.length} files (${kb(bytes)}), mostly in: ${biggest}.\n` +
          `Narrow it with --include 'skills/** commands/**' or --exclude, or pass --force to add it anyway.`);
    }
    if (!files.length) console.log(`! ${raw}: nothing matches yet. The section is still added.`);

    out += `\n[${name}]\n` + Object.entries(sec).map(([k, v]) => `${k} = ${v}`).join("\n") + "\n";
    taken.add(name);
    for (const r of files) tracked.set(path.join(entry.live, r), name);
    console.log(`${o.dryRun ? "Would add" : "Added"} [${name}]: ${tilde(abs)}, ${files.length} file(s), ${kb(bytes)}`);
  }

  if (o.dryRun) return process.stdout.write("\nThe new tether.ini lines would be:" + out);
  fs.appendFileSync(MANIFEST, (text && !text.endsWith("\n") ? "\n" : "") + out);
  console.log("\nNext: `tether status` to see the files, then `tether capture` to copy them in.");
}

const git = (...args: string[]) => spawnSync("git", ["-C", REPO, ...args], { stdio: "inherit" });

function cmdCapture(names: string[], o: Opts) {
  const done = transfer(names, o, "capture");
  if (!o.commit || o.dryRun) return;
  git("add", "-A", "files", "tether.ini");
  if (git("diff", "--cached", "--quiet").status === 0) return console.log("Nothing to commit.");
  const msg = o.message ?? `capture: ${done.length} file(s)`;
  if (git("commit", "-q", "-m", `${msg}\n\n${done.join("\n")}`).status === 0) console.log("Committed.");
}

const HELP = `usage: tether [-C <repo>] <command> [section ...] [options]

  init     [path]               make a folder a tether repo (manifest, .gitignore, git init)
  add      <path> [path ...]    track a folder or file: --name N, --include GLOBS, --exclude GLOBS
  status   [-a]                 what differs and which side changed (-a: list in-sync files too)
  diff                          unified diff, repo vs live
  capture  [-n] [-f] [-c] [-m]  copy live changes into the repo
  apply    [-n] [-f]            copy repo changes to the live locations

  -n, --dry-run    show what would be copied (or, for add, the lines it would write)
  -f, --force      resolve conflicts in this direction's favour (add: allow a very large folder or secret-looking files)
  -c, --commit     (capture) git commit the result; -m sets the message
  -C, --repo       the tether repo (default: $TETHER_REPO, else nearest tether.ini above cwd)
  section ...      limit to these manifest sections`;

function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      all: { type: "boolean", short: "a" },
      force: { type: "boolean", short: "f" },
      "dry-run": { type: "boolean", short: "n" },
      commit: { type: "boolean", short: "c" },
      message: { type: "string", short: "m" },
      help: { type: "boolean", short: "h" },
      repo: { type: "string", short: "C" },
      name: { type: "string" },
      include: { type: "string", multiple: true },
      exclude: { type: "string", multiple: true },
    },
  });
  const [cmd, ...names] = positionals;
  const o: Opts = { ...values, dryRun: values["dry-run"] };
  if (values.help || !cmd) return console.log(HELP);
  if (cmd === "init") return cmdInit(values.repo ?? names[0]);
  useRepo(findRepo(values.repo));
  if (cmd === "status") cmdStatus(names, o);
  else if (cmd === "add") cmdAdd(names, { ...values, dryRun: values["dry-run"] });
  else if (cmd === "diff") cmdDiff(names);
  else if (cmd === "capture") cmdCapture(names, o);
  else if (cmd === "apply") transfer(names, o, "apply");
  else die(`unknown command: ${cmd}\n\n${HELP}`);
}

main();

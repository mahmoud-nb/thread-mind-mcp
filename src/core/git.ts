import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";

/** Long-lived branches: threads are never linked to them. */
const BASE_BRANCHES = new Set(["main", "master", "develop", "dev", "trunk"]);

const COMMIT_PATTERN = /^[0-9a-f]{7,64}$/;

function git(
  cwd: string,
  args: string[],
  input?: string
): Promise<string | null> {
  return new Promise((done) => {
    const child = execFile(
      "git",
      args,
      { cwd, timeout: 5000, windowsHide: true, maxBuffer: 16 * 1024 * 1024 },
      (error, stdout) => done(error ? null : stdout.trim())
    );
    if (input !== undefined) {
      // git may exit before reading everything: the callback reports it
      child.stdin?.on("error", () => {});
      child.stdin?.end(input);
    }
  });
}

/** The git directory of a working tree, following worktree and submodule links. */
export async function findGitDir(cwd: string): Promise<string | null> {
  let dir = resolve(cwd);
  for (;;) {
    const dotGit = join(dir, ".git");
    try {
      const info = await stat(dotGit);
      if (info.isDirectory()) return dotGit;
      const link = /^gitdir:\s*(.+)$/m.exec(await readFile(dotGit, "utf-8"));
      if (link) return resolve(dir, link[1].trim());
    } catch {
      // No .git here
    }
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/** The checked-out branch, or null outside git and on a detached HEAD. */
export async function currentBranch(cwd: string): Promise<string | null> {
  const gitDir = await findGitDir(cwd);
  if (!gitDir) return null;
  try {
    const head = (await readFile(join(gitDir, "HEAD"), "utf-8")).trim();
    return /^ref:\s*refs\/heads\/(.+)$/.exec(head)?.[1] ?? null;
  } catch {
    return null;
  }
}

/** Whether a branch is a base branch (main, master… or the remote's default). */
export async function isBaseBranch(cwd: string, branch: string): Promise<boolean> {
  if (BASE_BRANCHES.has(branch)) return true;
  const remoteHead = await git(cwd, [
    "symbolic-ref",
    "--quiet",
    "--short",
    "refs/remotes/origin/HEAD",
  ]);
  return remoteHead === `origin/${branch}`;
}

export async function headCommit(cwd: string): Promise<string | null> {
  const commit = await git(cwd, ["rev-parse", "HEAD"]);
  return commit && COMMIT_PATTERN.test(commit) ? commit : null;
}

/**
 * Fingerprint of the content of some paths in the working tree, uncommitted
 * changes and new files included. Committing that content doesn't change it:
 * it then equals the headFingerprint. Null outside git, or when no file
 * matches (paths written as patterns don't).
 */
export async function workFingerprint(
  cwd: string,
  paths: string[]
): Promise<string | null> {
  if (paths.length === 0) return null;
  const list = (...options: string[]) =>
    git(cwd, ["--literal-pathspecs", "ls-files", "-z", ...options, "--", ...paths]);
  const [staged, changed, deleted, prefix] = await Promise.all([
    list("--stage"),
    list("--modified", "--others", "--exclude-standard"),
    list("--deleted"),
    // hash-object reads its paths from the top of the repository
    git(cwd, ["rev-parse", "--show-prefix"]),
  ]);
  if (staged === null || changed === null || deleted === null || prefix === null) {
    return null;
  }

  const blobs = parseBlobs(staged);
  for (const file of split(deleted)) blobs.delete(file);

  // Files whose content isn't the one git has staged
  const gone = new Set(split(deleted));
  const toHash = [...new Set(split(changed))].filter(
    (file) => !gone.has(file) && !file.includes("\n")
  );
  if (toHash.length > 0) {
    const hashes = await git(
      cwd,
      ["hash-object", "--stdin-paths"],
      toHash.map((file) => `${prefix}${file}\n`).join("")
    );
    const values = hashes?.split(/\r?\n/) ?? [];
    if (values.length !== toHash.length) return null;
    toHash.forEach((file, i) => blobs.set(file, values[i]));
  }
  return fingerprint(blobs);
}

/** Fingerprint of the content of some paths in the last commit. */
export async function headFingerprint(
  cwd: string,
  paths: string[]
): Promise<string | null> {
  if (paths.length === 0) return null;
  const tree = await git(cwd, [
    "--literal-pathspecs",
    "ls-tree",
    "-r",
    "-z",
    "HEAD",
    "--",
    ...paths,
  ]);
  return tree === null ? null : fingerprint(parseBlobs(tree));
}

function split(output: string): string[] {
  return output.split("\0").filter(Boolean);
}

/** Path → blob of "ls-files --stage" and "ls-tree" entries. */
function parseBlobs(output: string): Map<string, string> {
  const blobs = new Map<string, string>();
  for (const entry of split(output)) {
    const tab = entry.indexOf("\t");
    const blob = /\b[0-9a-f]{40,64}\b/.exec(entry.slice(0, tab))?.[0];
    if (blob) blobs.set(entry.slice(tab + 1), blob);
  }
  return blobs;
}

function fingerprint(blobs: Map<string, string>): string | null {
  if (blobs.size === 0) return null;
  const lines = [...blobs].map(([file, blob]) => `${file}\0${blob}`).sort();
  return createHash("sha256").update(lines.join("\n")).digest("hex").slice(0, 16);
}

/**
 * The commit that brought a recorded commit hash into a thread file, i.e. the
 * one the summary was committed with. Null when it isn't committed.
 */
export async function commitRecording(
  cwd: string,
  file: string,
  hash: string
): Promise<string | null> {
  if (!COMMIT_PATTERN.test(hash)) return null;
  const commit = await git(cwd, [
    "log",
    "-1",
    "--format=%H",
    `-S${hash}`,
    "--",
    file,
  ]);
  return commit && COMMIT_PATTERN.test(commit) ? commit : null;
}

/**
 * Commits reachable from HEAD but not from `commit`, optionally limited to
 * some paths. Null when the commit is unknown to this repository.
 */
export async function commitsSince(
  cwd: string,
  commit: string,
  paths: string[] = []
): Promise<number | null> {
  // The value comes from a thread file: never let it be read as an option
  if (!COMMIT_PATTERN.test(commit)) return null;
  const count = await git(cwd, [
    "rev-list",
    "--count",
    `${commit}..HEAD`,
    "--",
    ...paths,
  ]);
  return count === null ? null : Number(count);
}

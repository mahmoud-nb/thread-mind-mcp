#!/usr/bin/env node
// Run after `npm publish`: point the Claude Code plugin and the MCP Registry
// metadata at the version just published, refresh the plugin's lockfile
// (Claude Code installs the plugin's dependencies from it), then commit.
//
// npm takes a few minutes to serve a new version: this waits for it, 15
// minutes at most (--timeout <seconds>). It leaves the files as they were when
// it fails, so it can always be run again.
import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";

const { values } = parseArgs({
  options: { timeout: { type: "string", default: "900" } },
});
const deadline = Date.now() + Number(values.timeout) * 1000;
const RETRY_MS = 15_000;

const { name, version } = readJson("package.json");
const FILES = [
  "plugin/package.json",
  "plugin/package-lock.json",
  "plugin/.claude-plugin/plugin.json",
  "server.json",
];
const originals = new Map(FILES.map((file) => [file, readFileSync(file)]));

try {
  updateJson("plugin/package.json", (pkg) => {
    pkg.dependencies[name] = version;
  });
  updateJson("plugin/.claude-plugin/plugin.json", (manifest) => {
    manifest.version = version;
  });
  updateJson("server.json", (server) => {
    server.version = version;
    for (const pkg of server.packages) pkg.version = version;
  });
  await untilServed(refreshLockfile);
  // Users download this file: the version may be listed before it is there
  await untilServed(packageAvailable);
} catch (error) {
  for (const [file, content] of originals) writeFileSync(file, content);
  console.error(`${error.message}\nNothing was changed. Run "npm run plugin:sync" again later.`);
  process.exit(1);
}

execFileSync("git", ["add", ...FILES], { stdio: "inherit" });
if (spawnSync("git", ["diff", "--cached", "--quiet", "--", ...FILES]).status === 0) {
  console.log(`The plugin already uses ${name} ${version}.`);
} else {
  execFileSync(
    "git",
    ["commit", "-m", `chore(plugin): use ${name} ${version}`, "--", ...FILES],
    { stdio: "inherit" }
  );
}

/** Try until npm serves the version. `attempt` returns why it isn't there yet, or null. */
async function untilServed(attempt) {
  for (;;) {
    const missing = await attempt();
    if (!missing) return;
    if (Date.now() + RETRY_MS > deadline) {
      throw new Error(
        `npm doesn't serve ${name}@${version}: ${missing}. Was it published? ("npm whoami" tells whether you are signed in)`
      );
    }
    console.log(`Waiting for npm to serve ${name}@${version}…`);
    await delay(RETRY_MS);
  }
}

function refreshLockfile() {
  // npm is a .cmd script on Windows, which only a shell can run. The local
  // cache may still say that the version doesn't exist: ask the registry
  const { status, stderr } = spawnSync(
    "npm install --package-lock-only --ignore-scripts --no-audit --no-fund --prefer-online",
    { cwd: "plugin", shell: true, encoding: "utf-8" }
  );
  if (status === 0) return null;
  const code = /npm error code (E\w+)/.exec(stderr)?.[1];
  if (code === "ETARGET" || code === "E404") return code;
  throw new Error(`npm install failed:\n${stderr}`);
}

async function packageAvailable() {
  const lock = readJson("plugin/package-lock.json");
  const { resolved } = lock.packages[`node_modules/${name}`];
  const { ok, status } = await fetch(resolved, { method: "HEAD", cache: "no-store" });
  return ok ? null : `HTTP ${status} for ${resolved}`;
}

function readJson(path) {
  return JSON.parse(readFileSync(path, "utf-8"));
}

function updateJson(path, change) {
  const data = readJson(path);
  change(data);
  writeFileSync(path, JSON.stringify(data, null, 2) + "\n");
}

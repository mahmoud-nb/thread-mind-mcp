#!/usr/bin/env node
// Replays a real conversation through the background organizer, with a real
// model, and shows the thread tree it builds. Nothing is written in the
// project the conversation comes from.
//
//   npm run build
//   node scripts/eval-organizer.mjs <transcript.jsonl> [--model haiku] [--passes 10] [--title "My App"] [--out report.md]
//
// Needs Claude Code signed in (`claude auth login`). Set CLAUDE_PATH when
// `claude` isn't on the PATH.
import { spawn } from "node:child_process";
import { closeSync, mkdtempSync, openSync, readSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { Organizer } from "../dist/organizer/index.js";
import { createServices } from "../dist/services.js";

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    model: { type: "string", default: "haiku" },
    passes: { type: "string", default: "10" },
    title: { type: "string", default: "Project" },
    out: { type: "string" },
  },
});
const [transcriptPath] = positionals;
if (!transcriptPath) throw new Error("Usage: eval-organizer.mjs <transcript.jsonl>");

/** About what a pass reads in real use, after a few answers. */
const PASS_CHARS = 8_000;

const dir = mkdtempSync(join(tmpdir(), "threadmind-eval-"));
const report = [];
const say = (text) => {
  console.log(text);
  report.push(text);
};

try {
  const services = createServices(join(dir, ".threadmind"));
  const { id: projectId } = await services.project.create({ title: values.title });
  await services.session.selectThread(projectId, "main");
  await services.stats.recordOrganizer("eval", { organizedBytes: 0, transcriptPath, projectId });
  // Edited files are named from the project's folder; git is only read there
  const root = projectFolder(transcriptPath);
  if (root) services.storage.workspaceRoot = async () => root;
  services.session.branchToLink = async () => null;
  const organizer = new Organizer(services, { paths: () => [], forget: () => {} }, PASS_CHARS);

  let cost = 0;
  for (let i = 1; i <= Number(values.passes); i++) {
    const request = await organizer.prepare({ id: "eval", transcriptPath });
    if (!request) break;
    const started = Date.now();
    const answer = await ask(request);
    if (answer.failed) {
      organizer.failed(request.pass, true);
      say(`Pass ${i}: no usable answer (${answer.failed})`);
      continue;
    }
    const usage = answer.usage ?? {};
    const input = (usage.input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0);
    cost += answer.total_cost_usd ?? 0;
    const reply = JSON.stringify(answer.structured_output ?? answer.result ?? "");
    const result = await organizer.apply(request.pass, reply, { input, output: usage.output_tokens ?? 0 });
    const active = await services.session.active();
    say(`Pass ${i}: ${result.report ?? "nothing to keep"} (${input} tokens in, ${usage.output_tokens} out, ${((Date.now() - started) / 1000).toFixed(1)} s) — active: ${active.threadId}`);
  }

  say(`\nCost: $${cost.toFixed(4)}\n\n# Tree\n\n${await services.thread.list(projectId, (await services.session.active()).threadId)}`);
  for (const { metadata, content } of await services.storage.listThreads(projectId)) {
    say(`\n# ${metadata.id}: ${metadata.title}\n\n${content || "(empty)"}`);
  }
  if (values.out) writeFileSync(values.out, report.join("\n"));
} finally {
  rmSync(dir, { recursive: true, force: true });
}

/** The folder a transcript was recorded in. */
function projectFolder(path) {
  const buffer = Buffer.alloc(256 * 1024);
  const file = openSync(path, "r");
  const size = readSync(file, buffer, 0, buffer.length, 0);
  closeSync(file);
  const cwd = /"cwd":("(?:[^"\\]|\\.)*")/.exec(buffer.toString("utf-8", 0, size));
  return cwd && JSON.parse(cwd[1]);
}

function ask({ system, prompt, schema }) {
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.env.CLAUDE_PATH ?? "claude",
      ["-p", "--safe-mode", "--strict-mcp-config", "--no-session-persistence", "--tools", "",
        "--model", values.model, "--effort", "low", "--max-budget-usd", "0.25", "--output-format", "json",
        "--system-prompt", system, "--json-schema", JSON.stringify(schema)],
      {
        cwd: dir,
        windowsHide: true,
        env: { ...process.env, CLAUDE_CODE_MAX_OUTPUT_TOKENS: "10000" },
      }
    );
    let out = "";
    child.stdout.on("data", (chunk) => (out += chunk));
    child.on("error", reject);
    child.on("close", () => {
      try {
        const answer = JSON.parse(out);
        if (/authenticat|log ?in/i.test(answer.is_error ? answer.result ?? "" : "")) {
          reject(new Error(answer.result));
        } else {
          resolve(answer.is_error ? { failed: answer.result ?? answer.subtype } : answer);
        }
      } catch {
        reject(new Error(out.slice(0, 500) || "claude gave no answer"));
      }
    });
    child.stdin.end(prompt);
  });
}

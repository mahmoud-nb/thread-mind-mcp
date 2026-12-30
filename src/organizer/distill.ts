import { open, stat } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";

/** What a summary needs from a stretch of conversation. */
export interface Distilled {
  /** Prompts, answers, edited files and commits, one entry per line block */
  text: string;
  /** Position in the transcript after the last entry read */
  end: number;
  /** Whether the transcript goes on after `end` */
  more: boolean;
  /** Something that often ends a piece of work: a commit, a branch or thread change */
  milestone: boolean;
}

/** Longest part of a transcript read at once: images make some lines huge. */
const MAX_READ_BYTES = 64 * 1024 * 1024;
const MAX_ENTRY_CHARS = 2_500;
const MAX_CALL_CHARS = 300;
const MAX_FILES = 12;
/** "I'll check the tests:" says nothing the rest doesn't. */
const ANNOUNCEMENT = /^[^\n]{1,200}[:…]$/;

/** Tools whose result is a choice of the user. */
const USER_CHOICES = new Set(["AskUserQuestion", "ExitPlanMode"]);
/** How their result starts, when the question was read in an earlier part. */
const USER_CHOICE = /^(?:Your questions have been answered|User has (?:answered|approved))/;
const EDIT_TOOLS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);
const SHELL_TOOLS = new Set(["Bash", "PowerShell"]);
/** ThreadMind calls that tell where the conversation goes, or what is saved already. */
const THREAD_CALL = /(?:^|__)(thread_create|thread_switch|thread_merge|thread_status|summary_update)$/;
/** Texts Claude Code writes as the user: commands, notifications, events. */
const NOT_TYPED = /^\s*<(?:command-|local-command|task-notification|create-pr-command|ci-monitor-event|artifact-)/;

interface Block {
  type?: string;
  text?: string;
  id?: string;
  name?: string;
  input?: Record<string, unknown>;
  tool_use_id?: string;
  content?: unknown;
}

/**
 * Keep what the people said and did from a transcript, from a position on, up
 * to a size. Tool outputs are left out: they are most of a conversation, and
 * what matters in them shows in the answers. Null when nothing can be read.
 */
export async function distill(
  transcriptPath: string,
  opts: {
    start: number;
    maxChars: number;
    /** Workspace root, to shorten file paths */
    root: string;
  }
): Promise<Distilled | null> {
  const chunk = await readFrom(transcriptPath, opts.start);
  if (!chunk) return null;

  const entries: string[] = [];
  const choices = new Set<string>();
  let edited: string[] = [];
  let size = 0;
  let position = 0;
  let milestone = false;

  const add = (entry: string) => {
    if (edited.length > 0) {
      const names = [...new Set(edited)];
      const more = names.length - MAX_FILES;
      const files = `[edited] ${names.slice(0, MAX_FILES).join(", ")}${more > 0 ? ` and ${more} more` : ""}`;
      edited = [];
      entries.push(files);
      size += files.length + 1;
    }
    if (!entry) return;
    entries.push(entry);
    size += entry.length + 1;
  };

  while (position < chunk.data.length && size < opts.maxChars) {
    const newline = chunk.data.indexOf(10, position);
    // The last line may still be being written
    if (newline === -1) break;
    const line = chunk.data.toString("utf-8", position, newline);
    position = newline + 1;

    const entry = parse(line);
    if (!entry) continue;

    if (entry.type === "user") {
      for (const block of entry.blocks) {
        if (block.type === "tool_result") {
          const result = textOf(block.content);
          if (choices.has(block.tool_use_id ?? "") || USER_CHOICE.test(result)) {
            add(`[user] ${clip(result, MAX_ENTRY_CHARS)}`);
          }
        } else if (block.type === "text" && block.text) {
          const typed = cleanPrompt(block.text);
          if (typed) add(`[user] ${clip(typed, MAX_ENTRY_CHARS)}`);
        }
      }
      continue;
    }

    for (const block of entry.blocks) {
      const answer = block.type === "text" ? block.text?.trim() : "";
      if (answer && !ANNOUNCEMENT.test(answer)) {
        add(`[claude] ${clip(answer, MAX_ENTRY_CHARS)}`);
      }
      if (block.type !== "tool_use" || !block.name) continue;

      if (USER_CHOICES.has(block.name)) {
        if (block.id) choices.add(block.id);
      } else if (EDIT_TOOLS.has(block.name)) {
        const file = block.input?.file_path ?? block.input?.notebook_path;
        const path = typeof file === "string" && inside(opts.root, file);
        if (path) edited.push(path);
      } else if (SHELL_TOOLS.has(block.name)) {
        const git = gitAction(block.input?.command);
        if (git) {
          milestone = true;
          add(`[git] ${clip(git, MAX_CALL_CHARS)}`);
        }
      } else {
        const call = THREAD_CALL.exec(block.name)?.[1];
        if (call) {
          if (call !== "summary_update") milestone = true;
          add(`[threadmind] ${call} ${clip(JSON.stringify(block.input ?? {}), MAX_CALL_CHARS)}`);
        }
      }
    }
  }
  add("");

  const end = opts.start + position;
  return {
    text: entries.join("\n"),
    end,
    more: size >= opts.maxChars && end < chunk.size,
    milestone,
  };
}

/** Where the part of a transcript written since a date starts. */
export async function positionSince(
  transcriptPath: string,
  since: string
): Promise<number> {
  // Transcripts can be huge, and what is new is at the end: widen from there
  for (let window = 1024 * 1024; ; window *= 8) {
    const size = await sizeOf(transcriptPath);
    if (size === null) return 0;
    const start = Math.max(0, size - Math.min(window, MAX_READ_BYTES));
    const chunk = await readFrom(transcriptPath, start);
    if (!chunk) return 0;

    // Not at the start of the file: the first line is probably cut
    let position = start === 0 ? 0 : chunk.data.indexOf(10) + 1;
    let older = false;
    while (position < chunk.data.length) {
      const newline = chunk.data.indexOf(10, position);
      if (newline === -1) break;
      const entry = parse(chunk.data.toString("utf-8", position, newline));
      if (entry?.timestamp) {
        if (entry.timestamp >= since) break;
        older = true;
      }
      position = newline + 1;
    }
    if (older || start === 0 || window >= MAX_READ_BYTES) {
      return start + position;
    }
  }
}

async function sizeOf(path: string): Promise<number | null> {
  try {
    return (await stat(path)).size;
  } catch {
    return null;
  }
}

async function readFrom(
  path: string,
  start: number
): Promise<{ data: Buffer; size: number } | null> {
  try {
    const handle = await open(path, "r");
    try {
      const { size } = await handle.stat();
      const data = Buffer.alloc(
        Math.max(0, Math.min(size - start, MAX_READ_BYTES))
      );
      const { bytesRead } = await handle.read(data, 0, data.length, start);
      return { data: data.subarray(0, bytesRead), size };
    } finally {
      await handle.close();
    }
  } catch {
    return null;
  }
}

/** A message of the main conversation, or null for any other transcript line. */
function parse(line: string): {
  type: "user" | "assistant";
  timestamp?: string;
  blocks: Block[];
} | null {
  let entry: {
    type?: string;
    timestamp?: string;
    isSidechain?: boolean;
    isMeta?: boolean;
    isCompactSummary?: boolean;
    message?: { model?: string; content?: string | Block[] };
  };
  try {
    entry = JSON.parse(line);
  } catch {
    return null;
  }
  if (entry?.type !== "user" && entry?.type !== "assistant") return null;
  if (entry.isSidechain || entry.isMeta || entry.isCompactSummary) return null;
  if (entry.message?.model === "<synthetic>") return null;

  const content = entry.message?.content;
  return {
    type: entry.type,
    timestamp: entry.timestamp,
    blocks:
      typeof content === "string"
        ? [{ type: "text", text: content }]
        : Array.isArray(content)
        ? content
        : [],
  };
}

function cleanPrompt(text: string): string {
  const typed = text
    .replace(/<system-reminder>[\s\S]*?(?:<\/system-reminder>|$)/g, "")
    // Elements picked in a page: their markup is no use here
    .replace(/<launch-selected-element>[\s\S]*?(?:<\/launch-selected-element>|$)/g, "[page element]")
    .trim();
  return NOT_TYPED.test(typed) || typed.startsWith("[Request interrupted")
    ? ""
    : typed;
}

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return (content as Block[])
    .map((block) => block.text ?? "")
    .filter(Boolean)
    .join("\n");
}

/** The commit message or the branch change in a shell command. */
function gitAction(command: unknown): string | null {
  if (typeof command !== "string") return null;
  const branch = /\bgit (?:switch|checkout) (?:-[bcC] )?[\w./-]+/.exec(command);
  const commit = /\bgit (?:-\S+ \S+ )*commit\b([\s\S]*)/.exec(command);
  if (commit) {
    const heredoc = /<<-?\s*['"]?(\w+)['"]?[^\n]*\n([\s\S]*?)\n\s*\1\b/.exec(command);
    const quoted = /-\w*m\s+(?:"((?:[^"\\]|\\.)*)"|'([^']*)')/.exec(commit[1]);
    const message = heredoc?.[2] ?? quoted?.[1] ?? quoted?.[2];
    return `commit ${(message ?? "").trim()}`.trim();
  }
  return branch ? branch[0] : null;
}

/** Keep the start and the end of a long text, where the point usually is. */
export function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  const head = Math.floor(max * 0.6);
  return `${text.slice(0, head).trimEnd()} […] ${text.slice(text.length - (max - head)).trimStart()}`;
}

/** Path from the workspace, or null outside of it (temporary files…). */
function inside(root: string, file: string): string | null {
  const rel = relative(root, resolve(root, file));
  return rel && !rel.startsWith("..") && !isAbsolute(rel)
    ? rel.split(sep).join("/")
    : null;
}

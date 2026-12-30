import { z } from "zod";
import { removeItems, updateSection } from "../core/summary.js";
import { slugify } from "../core/ids.js";
import type { SummarySection, ThreadNode } from "../types/index.js";

const lines = z.array(z.string()).optional().catch(undefined);

const operationSchema = z.object({
  thread: z.string(),
  title: z.string().optional().catch(undefined),
  parent: z.string().optional().catch(undefined),
  decisions: lines,
  constraints: lines,
  outdated: lines,
  state: lines,
  openQuestions: lines,
  nextSteps: lines,
  rewrite: z.boolean().optional().catch(undefined),
  finished: z.boolean().optional().catch(undefined),
});

export type Operation = z.infer<typeof operationSchema>;

export interface Reply {
  operations: Operation[];
  /** The thread the conversation is in at the end */
  current: string | null;
}

const MAX_OPERATIONS = 8;
/** New lines taken from one operation: a summary has to stay short. */
const MAX_LINES = { decisions: 5, constraints: 4, state: 4, openQuestions: 4, nextSteps: 4 };
/** Lines of a summary rewritten as a whole. */
const MAX_REWRITTEN = 40;
const MAX_LINE_CHARS = 240;

/** Except the user of an SSH address, such as git@github.com. */
const EMAIL = /\b(?!git@)[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g;

/** Things that must not end up in files a team commits. */
const SECRETS = [
  /\b(?:sk|pk|rk)[-_][A-Za-z0-9_-]{16,}/,
  /\bgh[pousr]_[A-Za-z0-9]{20,}|\bgithub_pat_\w{20,}|\bglpat-[\w-]{16,}/,
  /\bAKIA[0-9A-Z]{16}\b|\bAIza[\w-]{30,}|\bxox[abprs]-[\w-]{10,}|\bnpm_[A-Za-z0-9]{30,}/,
  /-----BEGIN [A-Z ]*PRIVATE KEY/,
  /\beyJ[\w-]{10,}\.[\w-]{10,}\./,
  /(?:passw(?:or)?d|mot de passe|secret|token|api[ _-]?key)\s*(?:[:=]|is|est)\s*["'`]?(?=\S*\d)(?=\S*[a-z])\S{8,}/i,
  /:\/\/[^\s/:@]+:[^\s/@]+@/,
];

/** Read the model's answer, leaving out what isn't usable. Null when nothing is. */
export function parseReply(text: string): Reply | null {
  let data: unknown;
  try {
    // Without structured output, the JSON may come inside a code block
    data = JSON.parse(/\{[\s\S]*\}/.exec(text)?.[0] ?? "");
  } catch {
    return null;
  }
  const reply = z
    .object({
      operations: z.array(z.unknown()),
      current: z.string().nullish().catch(null),
    })
    .safeParse(data);
  if (!reply.success) return null;

  const operations = reply.data.operations
    .map((operation) => operationSchema.safeParse(operation))
    .flatMap((result) => (result.success ? [clean(result.data)] : []));
  return {
    operations: operations.slice(0, MAX_OPERATIONS),
    current: reply.data.current?.trim() || null,
  };
}

function clean(operation: Operation): Operation {
  // A complete list replaces the previous one: don't cut it short
  const { rewrite } = operation;
  return {
    ...operation,
    thread: operation.thread.trim(),
    decisions: cleanLines(operation.decisions, rewrite ? MAX_REWRITTEN : MAX_LINES.decisions),
    constraints: cleanLines(operation.constraints, rewrite ? MAX_REWRITTEN : MAX_LINES.constraints),
    state: cleanLines(operation.state, MAX_LINES.state),
    openQuestions: cleanLines(operation.openQuestions, MAX_LINES.openQuestions),
    nextSteps: cleanLines(operation.nextSteps, MAX_LINES.nextSteps),
  };
}

function cleanLines(
  items: string[] | undefined,
  max: number
): string[] | undefined {
  const kept = items
    ?.map((item) =>
      item
        .replace(/\s+/g, " ")
        .replace(/^(?:[-*+•]|#+|\d+[.)])\s+/, "")
        .replace(EMAIL, "[e-mail]")
        .trim()
    )
    .filter((item) => item.length > 2 && !SECRETS.some((s) => s.test(item)))
    .map((item) =>
      item.length > MAX_LINE_CHARS
        ? `${item.slice(0, item.lastIndexOf(" ", MAX_LINE_CHARS))}…`
        : item
    )
    .slice(0, max);
  // An empty list means "nothing to say", never "erase"
  return kept && kept.length > 0 ? kept : undefined;
}

/** Whether an operation has anything to write. */
export function hasContent(operation: Operation): boolean {
  return Boolean(
    operation.decisions ||
      operation.constraints ||
      operation.state ||
      operation.openQuestions ||
      operation.nextSteps ||
      operation.outdated?.length
  );
}

/** The summary once an operation is applied to it. */
export function applyOperation(
  content: string,
  operation: Operation,
  opts: { mayRewrite: boolean }
): string {
  const put = (
    text: string,
    section: SummarySection,
    items: string[] | undefined,
    replace: boolean
  ) =>
    items
      ? updateSection(text, section, items.map((i) => `- ${i}`).join("\n"), replace)
      : text;

  let next = content;
  if (operation.rewrite) {
    const rewritten = put(
      put(content, "decisions", operation.decisions, true),
      "constraints",
      operation.constraints,
      true
    );
    // Shorter, but not emptied. Otherwise its lists can't be trusted either way
    if (
      opts.mayRewrite &&
      rewritten.length < content.length &&
      rewritten.length > content.length * 0.2
    ) {
      next = rewritten;
    }
  } else {
    next = removeItems(next, operation.outdated ?? []);
    next = put(next, "decisions", operation.decisions, false);
    next = put(next, "constraints", operation.constraints, false);
  }
  next = put(next, "state", operation.state, true);
  next = put(next, "open-questions", operation.openQuestions, true);
  return put(next, "next-steps", operation.nextSteps, true);
}

/** An open thread that already covers a title proposed for a new one. */
export function similarThread(
  title: string,
  threads: ThreadNode[]
): ThreadNode | undefined {
  const words = (text: string) =>
    new Set(
      slugify(text)
        .split("-")
        .filter((word) => word.length > 2)
        // "payments" and "payment" name the same topic
        .map((word) => (word.length > 4 ? word.replace(/[sx]$/, "") : word))
    );
  const wanted = words(title);
  if (wanted.size === 0) return undefined;

  return threads.find(({ metadata }) => {
    if (metadata.status || metadata.parentId === null) return false;
    return [metadata.id, metadata.title].some((name) => {
      const known = words(name);
      const common = [...wanted].filter((word) => known.has(word)).length;
      return common / (wanted.size + known.size - common) >= 0.6;
    });
  });
}

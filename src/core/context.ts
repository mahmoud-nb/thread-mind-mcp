import { relative, sep } from "node:path";
import { buildTree } from "./storage.js";
import { inheritedSummary } from "./summary.js";
import {
  commitRecording,
  commitsSince,
  headCommit,
  headFingerprint,
  workFingerprint,
} from "./git.js";
import { slugify } from "./ids.js";
import type {
  StorageService,
  ContextService,
  ContextResult,
  ThreadMetadata,
  ThreadNode,
} from "../types/index.js";

const MAX_DEPTH = 50;

/**
 * Estimate token count from text.
 * Approximation: 1 token ≈ 4 characters for English, ~3.5 for mixed content.
 * This is intentionally conservative (slightly over-estimates).
 */
export function estimateTokens(text: string): number {
  return estimateTokensFromLength(text.length);
}

export function estimateTokensFromLength(length: number): number {
  return Math.ceil(length / 3.5);
}

/** Render an assembled context identically for tools, prompts, resources and hooks. */
export function formatContext(result: ContextResult): string {
  let footer = `_ThreadMind context: ~${result.tokens} tokens | depth: ${result.threadDepth} threads_`;
  if (result.omitted.length > 0) {
    footer += `\n_Left out to fit the token budget: ${result.omitted.join(", ")} (readable as threadmind://thread/{id} resources)_`;
  }
  if (result.truncated) {
    footer += `\n_Cut to fit the token budget._`;
  }

  const body =
    result.text ||
    "(No summaries yet. Use summary_update to record decisions for this thread.)";
  return `${body}\n\n---\n${footer}`;
}

interface Section {
  threadId: string;
  text: string;
}

export class ContextServiceImpl implements ContextService {
  constructor(private storage: StorageService) {}

  async assemble(
    projectId: string,
    threadId: string,
    opts: { maxTokens?: number } = {}
  ): Promise<ContextResult> {
    const project = await this.storage.readProjectConfig(projectId);
    const threads = await this.storage.listThreads(projectId);
    const tree = buildTree(threads);
    const byId = new Map(threads.map((t) => [t.metadata.id, t]));
    if (!byId.has(threadId)) {
      throw new Error(`Thread "${threadId}" not found`);
    }

    // Walk from active thread up to root
    const chain: string[] = [];
    const visited = new Set<string>();
    let current: string | null = threadId;

    while (current && chain.length < MAX_DEPTH) {
      if (visited.has(current)) {
        throw new Error(`Circular reference detected at thread "${current}"`);
      }
      visited.add(current);
      chain.push(current);
      current = tree.nodes[current]?.parentId ?? null;
    }

    // Reverse: root → ... → active
    chain.reverse();

    // Staleness checks need git: skip them where it doesn't answer
    const root = await this.storage.workspaceRoot();
    const head = chain.some((id) => byId.get(id)!.metadata.commit)
      ? await headCommit(root)
      : null;
    const notes = await Promise.all(
      chain.map(async (id) => {
        const { metadata } = byId.get(id)!;
        // Nothing was committed since
        if (!head || !metadata.commit || metadata.commit === head) return null;
        const file = relative(root, await this.storage.threadPath(projectId, id));
        return stalenessNote(root, file.split(sep).join("/"), metadata);
      })
    );

    const sections: Section[] = [];
    chain.forEach((id, i) => {
      const { metadata, content } = byId.get(id)!;
      const isActive = i === chain.length - 1;
      // Ancestors only pass on the durable part of their summary
      const body = isActive ? content : inheritedSummary(content);
      if (!body) return;

      const status = metadata.status ? ` [${metadata.status}]` : "";
      const marker = isActive ? " (active)" : "";
      const note = notes[i] ? `${notes[i]}\n\n` : "";
      sections.push({
        threadId: id,
        text: `## Thread: ${metadata.title}${status}${marker}\n\n${note}${body}`,
      });
    });

    const system = project.systemContext
      ? `## System Context\n\n${project.systemContext}`
      : null;
    let index = otherThreads(threads, chain);
    const render = () =>
      [system, ...sections.map((s) => s.text), index]
        .filter((part): part is string => part !== null)
        .join("\n\n---\n\n");

    let text = render();
    const omitted: string[] = [];
    let truncated = false;

    if (opts.maxTokens !== undefined) {
      if (estimateTokens(text) > opts.maxTokens) {
        index = null;
        text = render();
      }
      // Leave out the farthest ancestors first; the active thread stays
      while (
        estimateTokens(text) > opts.maxTokens &&
        sections.length > 1
      ) {
        omitted.push(sections.shift()!.threadId);
        text = render();
      }
      const maxLength = Math.floor(opts.maxTokens * 3.5);
      if (text.length > maxLength) {
        text = `${text.slice(0, Math.max(0, maxLength - 3))}…`;
        truncated = true;
      }
    }

    return {
      text,
      tokens: estimateTokens(text),
      threadDepth: chain.length,
      omitted,
      truncated,
    };
  }
}

/** Threads named in the context, the closest first. */
const MAX_INDEXED = 12;
const MAX_OUTCOME_CHARS = 120;

/**
 * One line for each thread outside the active one's ancestry: what else is
 * going on, and why a closed thread ended, so it isn't tried again. Merged
 * threads are left out: their conclusions are in their parent.
 */
function otherThreads(threads: ThreadNode[], chain: string[]): string | null {
  const active = chain[chain.length - 1];
  const parent = chain[chain.length - 2];
  const distance = ({ metadata }: ThreadNode) =>
    metadata.parentId === active ? 0 : metadata.parentId === parent ? 1 : 2;

  const others = threads
    .filter((t) => !chain.includes(t.metadata.id) && !t.metadata.mergedInto)
    .sort(
      (a, b) =>
        distance(a) - distance(b) ||
        b.metadata.updatedAt.localeCompare(a.metadata.updatedAt)
    );
  if (others.length === 0) return null;

  const lines = others.slice(0, MAX_INDEXED).map(({ metadata, content }) => {
    const { id, title, status, branch } = metadata;
    const label = slugify(title) === id ? id : `${id} (${title})`;
    const outcome =
      status &&
      new RegExp(`^- ${status === "done" ? "Done" : "Abandoned"}: (.+)$`, "m").exec(
        content
      )?.[1];
    return `- ${label}${status ? ` [${status}]` : ""}${branch && !status ? ` [branch: ${branch}]` : ""}${
      outcome ? `: ${outcome.slice(0, MAX_OUTCOME_CHARS)}` : ""
    }`;
  });
  const more = others.length - lines.length;
  if (more > 0) lines.push(`- and ${more} more: thread_list`);
  return `## Other threads\n\n${lines.join("\n")}`;
}

/** Paths named in a warning, which is read again at every session. */
const MAX_LISTED_PATHS = 3;

/**
 * A warning for summaries that code changes may have made outdated. Work is
 * usually committed after its summary is saved: committing it is not a change.
 */
async function stalenessNote(
  root: string,
  file: string,
  metadata: ThreadMetadata
): Promise<string | null> {
  const commit = metadata.commit!;
  const paths = metadata.paths ?? [];
  const compared = paths.length > 0 && metadata.snapshot !== undefined;

  if (compared) {
    // The covered files are as the summary knew them, all committed or not yet
    if ((await headFingerprint(root, paths)) === metadata.snapshot) return null;
    if ((await workFingerprint(root, paths)) === metadata.snapshot) return null;
  }

  // The commit that holds the summary usually holds the work it describes. It
  // also stands in for a recorded commit lost to a squash or a rebase.
  const recording = await commitRecording(root, file, commit);
  let count = recording ? await commitsSince(root, recording, paths) : null;
  // The files did change, so it was before the summary got committed
  if (count === null || (compared && count === 0)) {
    count = await commitsSince(root, commit, paths);
  }

  if (count === 0) return null;
  const changed = listPaths(paths);
  if (count === null) {
    return compared
      ? `_⚠ ${changed} changed since this summary was written: check it is still accurate._`
      : `_⚠ Written on commit ${commit.slice(0, 7)}, which is not in this repository's history: check this summary is still accurate._`;
  }

  const commits = count === 1 ? "1 commit" : `${count} commits`;
  return paths.length > 0
    ? `_⚠ ${commits} changed ${changed} since this summary was written: check it is still accurate._`
    : `_Written ${commits} ago._`;
}

function listPaths(paths: string[]): string {
  const shown = paths.slice(0, MAX_LISTED_PATHS).join(", ");
  const more = paths.length - MAX_LISTED_PATHS;
  return more > 0 ? `${shown} and ${more} more` : shown;
}

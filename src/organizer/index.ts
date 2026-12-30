import { randomUUID } from "node:crypto";
import { stat } from "node:fs/promises";
import { headCommit } from "../core/git.js";
import { mergePaths } from "../core/thread.js";
import { distill, positionSince } from "./distill.js";
import {
  LONG_SUMMARY_CHARS,
  REPLY_SCHEMA,
  SYSTEM_PROMPT,
  buildPrompt,
} from "./prompt.js";
import {
  applyOperation,
  hasContent,
  parseReply,
  similarThread,
  type Operation,
} from "./reply.js";
import type {
  ActiveThread,
  JournalEntry,
  Services,
  ThreadNode,
} from "../types/index.js";

/** Conversation, as text to summarize, that makes a pass worth its cost. */
const ENOUGH_CHARS = 4_000;
/** After a commit or a branch change, or at the end of a conversation. */
const ENOUGH_AT_MILESTONE = 1_200;
/** Longest conversation part given to the model at once. */
const MAX_CONVERSATION_CHARS = 24_000;
/** A pass whose answer never came. */
const PASS_TIMEOUT_MS = 3 * 60_000;
/** Pause after the model couldn't be reached twice, as with a usage limit. */
const PAUSE_MS = 10 * 60_000;
const MAX_FAILURES = 2;
/** Tries on a part the model can't answer about, each on half as much text. */
const MAX_TRIES = 3;
const JOURNAL_SIZE = 20;

/** A request for the model, run by the Claude Code plugin in the background. */
export interface OrganizeRequest {
  pass: string;
  system: string;
  prompt: string;
  schema: typeof REPLY_SCHEMA;
}

export interface OrganizeResult {
  /** Whether the answer could be used, even to change nothing */
  applied: boolean;
  /** What changed, for the user. Null when nothing did */
  report: string | null;
  /** Whether a part of the conversation is left for another pass */
  more: boolean;
}

export interface TokenUsage {
  input: number;
  output: number;
}

interface Pass {
  id: string;
  startedAt: number;
  sessionId: string;
  active: ActiveThread;
  /** Position in the transcript before and after this pass */
  start: number;
  end: number;
  more: boolean;
  /** Threads whose summary the model may rewrite as a whole */
  long: Set<string>;
  /** The conversation is over: Claude doesn't know what was saved from it */
  ended: boolean;
  /** Whether the active thread follows this conversation */
  follow: boolean;
}

/** A conversation to organize. */
export interface Conversation {
  id: string;
  transcriptPath: string;
  /** No more will come: what is left of it is taken, however short */
  ended?: boolean;
  /** Ended some time ago: the active thread has its own life since */
  past?: boolean;
}

/** What Claude has to know at the next prompt. */
export interface Announcement {
  /** The active thread changed to follow the conversation, or the one before it */
  movedTo?: { threadId: string; created: boolean; previous: boolean };
  /** Lines saved from the previous conversation */
  saved: string[];
}

/**
 * Keeps the thread tree up to date in the background: hands the new part of a
 * conversation to a small model, checks its answer and applies it. The model
 * is called by the plugin, inside Claude Code; the server never calls one.
 */
export class Organizer {
  private readonly bornAt = new Date(
    Date.now() - process.uptime() * 1000
  ).toISOString();
  private pass: Pass | null = null;
  private failures = 0;
  private pausedUntil = 0;
  /** A part whose answers were unusable */
  private trouble: { sessionId: string; start: number; tries: number } | null = null;
  private started = false;
  private announcement: Announcement = { saved: [] };

  constructor(
    private readonly services: Services,
    /** Files edited on a thread since its last save, forgotten once recorded */
    private readonly touched: {
      paths(projectId: string, threadId: string): string[];
      forget(projectId: string, threadId: string): void;
    },
    private readonly maxChars = MAX_CONVERSATION_CHARS
  ) {}

  /** Whether summaries are being taken care of, so nobody has to be reminded. */
  get working(): boolean {
    return this.started && this.failures < MAX_FAILURES;
  }

  /**
   * The next request for the model, or null when there is nothing worth it.
   */
  async prepare(session: Conversation): Promise<OrganizeRequest | null> {
    this.started = true;
    if (this.pass && Date.now() - this.pass.startedAt < PASS_TIMEOUT_MS) {
      return null;
    }
    if (Date.now() < this.pausedUntil) return null;

    const { storage, stats, project } = this.services;
    const active = await this.services.session.active();
    if (!active) return null;

    const start = await this.position(session, active.projectId);
    const tries =
      this.trouble?.sessionId === session.id && this.trouble.start === start
        ? this.trouble.tries
        : 0;
    const part = await distill(session.transcriptPath, {
      start,
      maxChars: this.maxChars / 2 ** tries,
      root: await storage.workspaceRoot(),
    });
    if (!part) return null;
    if (tries >= MAX_TRIES) {
      // Better lose this part than stay stuck on it
      this.trouble = null;
      await stats.recordOrganizer(session.id, { organizedBytes: part.end });
      return this.prepare(session);
    }
    const enough =
      tries > 0
        ? 1
        : session.ended || part.milestone
        ? ENOUGH_AT_MILESTONE
        : ENOUGH_CHARS;
    if (part.text.length < enough) {
      // Nothing more will come: don't look at it again
      if (session.ended) {
        await stats.recordOrganizer(session.id, { organizedBytes: part.end });
      }
      return null;
    }

    const threads = await storage.listThreads(active.projectId);
    const { title, mode } = await project.get(active.projectId);
    const readOnly = new Set<string>();
    if (mode === "team") {
      const author = await project.resolveAuthor();
      for (const { metadata } of threads) {
        if (metadata.author !== author) readOnly.add(metadata.id);
      }
    }

    this.pass = {
      id: randomUUID().slice(0, 8),
      startedAt: Date.now(),
      sessionId: session.id,
      active,
      start,
      end: part.end,
      more: part.more,
      long: new Set(
        threads
          .filter((t) => t.content.length > LONG_SUMMARY_CHARS)
          .map((t) => t.metadata.id)
      ),
      ended: session.ended === true,
      follow: !session.past,
    };
    return {
      pass: this.pass.id,
      system: SYSTEM_PROMPT,
      prompt: buildPrompt({
        projectTitle: title,
        threads,
        activeThreadId: active.threadId,
        readOnly,
        conversation: part.text,
      }),
      schema: REPLY_SCHEMA,
    };
  }

  /**
   * The pass gave nothing: the same part is tried again later. With
   * `reached`, the model answered, but nothing usable.
   */
  failed(passId: string, reached: boolean): void {
    const pass = this.pass;
    if (pass?.id !== passId) return;
    this.pass = null;
    if (reached) {
      const { sessionId, start } = pass;
      const same =
        this.trouble?.sessionId === sessionId && this.trouble.start === start;
      this.trouble = {
        sessionId,
        start,
        tries: (same ? this.trouble!.tries : 0) + 1,
      };
      return;
    }
    this.failures++;
    if (this.failures >= MAX_FAILURES) {
      this.pausedUntil = Date.now() + PAUSE_MS;
    }
  }

  /** Check the model's answer and apply it to the threads. */
  async apply(
    passId: string,
    text: string,
    usage: TokenUsage
  ): Promise<OrganizeResult> {
    const pass = this.pass;
    const unusable = { applied: false, report: null, more: false };
    if (pass?.id !== passId) return unusable;
    const reply = parseReply(text);
    if (!reply) {
      this.failed(passId, true);
      return unusable;
    }

    try {
      const { storage, stats } = this.services;
      const outcome = await storage.withLock(async () => {
        const result = await this.applyOperations(pass, reply.operations);
        const report = result.reports.join("; ") || null;
        const moved = await this.move(pass, reply.current, result.created);
        if (result.changes.length > 0 || moved) {
          await this.remember({
            at: new Date().toISOString(),
            projectId: pass.active.projectId,
            activeThreadId: pass.active.threadId,
            changes: result.changes,
          });
        }
        await stats.recordOrganizer(pass.sessionId, {
          organizedBytes: pass.end,
          usage,
        });
        return report;
      });
      this.failures = 0;
      this.trouble = null;
      return { applied: true, report: outcome, more: pass.more };
    } finally {
      this.pass = null;
    }
  }

  /** What Claude should be told at the next prompt, once. */
  takeAnnouncement(): Announcement | null {
    const { movedTo, saved } = this.announcement;
    if (!movedTo && saved.length === 0) return null;
    this.announcement = { saved: [] };
    return { movedTo, saved };
  }

  /** Take back the last pass. Threads changed since then are left alone. */
  async undo(): Promise<string> {
    const { storage, session } = this.services;
    const active = await session.active();
    return storage.withLock(async () => {
      const journal = await storage.readJournal();
      const index = active
        ? journal.map((entry) => entry.projectId).lastIndexOf(active.projectId)
        : -1;
      if (!active || index === -1) {
        return "Nothing to undo: ThreadMind changed no thread by itself.";
      }

      const entry = journal[index];
      const { projectId } = entry;
      const restored: string[] = [];
      const kept: string[] = [];
      for (const { threadId, before, updatedAt } of [...entry.changes].reverse()) {
        const threads = await storage.listThreads(projectId);
        const current = threads.find((t) => t.metadata.id === threadId);
        if (!current) continue;
        const hasChildren = threads.some((t) => t.metadata.parentId === threadId);
        if (
          current.metadata.updatedAt !== updatedAt ||
          (before === null && hasChildren)
        ) {
          kept.push(threadId);
        } else if (before) {
          await storage.writeThread(projectId, before);
          restored.push(`"${threadId}" restored`);
        } else {
          await storage.deleteThread(projectId, threadId);
          restored.push(`"${threadId}" removed`);
        }
      }
      journal.splice(index, 1);
      await storage.writeJournal(journal);

      if (
        active.threadId !== entry.activeThreadId &&
        (await storage.threadExists(projectId, entry.activeThreadId)) &&
        !(await storage.threadExists(projectId, active.threadId))
      ) {
        await session.selectThread(projectId, entry.activeThreadId);
      }
      return [
        `Undone, from ${entry.at.slice(0, 16).replace("T", " ")} UTC: ${restored.join(", ") || "nothing left to restore"}.`,
        kept.length > 0
          ? `Changed since, so left as it is: ${kept.map((id) => `"${id}"`).join(", ")}.`
          : null,
      ]
        .filter(Boolean)
        .join("\n");
    });
  }

  /** Where to go on reading a session's transcript. */
  private async position(
    session: { id: string; transcriptPath: string },
    projectId: string
  ): Promise<number> {
    const { stats } = this.services;
    const known = (await stats.sessions()).find(
      (s) => s.sessionId === session.id
    );
    if (known?.organizedBytes !== undefined) return known.organizedBytes;

    // A resumed conversation starts with what was said before this run
    const start = await positionSince(session.transcriptPath, this.bornAt);
    await stats.recordOrganizer(session.id, {
      organizedBytes: start,
      transcriptPath: session.transcriptPath,
      projectId,
    });
    return start;
  }

  private async applyOperations(
    pass: Pass,
    operations: Operation[]
  ): Promise<{
    reports: string[];
    changes: JournalEntry["changes"];
    created: string | null;
  }> {
    const { storage, project, thread } = this.services;
    const { projectId } = pass.active;
    const { mode } = await project.get(projectId);
    const author = await project.resolveAuthor();
    const commit =
      (await headCommit(await storage.workspaceRoot())) ?? undefined;

    const reports: string[] = [];
    const changes: JournalEntry["changes"] = [];
    let created: string | null = null;

    for (const operation of operations) {
      const threads = await storage.listThreads(projectId);
      const open = new Map(
        threads
          .filter((t) => !t.metadata.status)
          .map((t) => [t.metadata.id, t])
      );
      const mine = (t: ThreadNode) =>
        mode === "solo" || t.metadata.author === author;

      let target = open.get(operation.thread);
      let title = operation.title?.trim() ?? "";
      if (operation.thread === "new") {
        target = similarThread(title, [...open.values()].filter(mine));
      } else if (!target) {
        // Closed, or made up
        continue;
      } else if (!mine(target)) {
        // A teammate's thread: the work goes to a thread of one's own below it
        const child = [...open.values()].find(
          (t) => t.metadata.parentId === operation.thread && mine(t)
        );
        title = `${target.metadata.title} (${author.replace(/-[0-9a-f]{4}$/, "")})`;
        operation.parent = operation.thread;
        target = child;
      }

      let before: ThreadNode | null = target ? structuredClone(target) : null;
      if (!target) {
        if (created || title.length < 3 || !hasContent(operation)) continue;
        const parentId =
          operation.parent && open.has(operation.parent)
            ? operation.parent
            : rootOf(threads, pass.active.threadId);
        target = await thread.create({
          projectId,
          parentId,
          title,
          author,
          branch:
            (await this.services.session.branchToLink(projectId)) ?? undefined,
        });
        created = target.metadata.id;
        before = null;
        reports.push(`new thread "${created}" under "${parentId}"`);
      }

      const threadId = target.metadata.id;
      const content = applyOperation(target.content, operation, {
        mayRewrite: pass.long.has(threadId),
      });
      let updatedAt = target.metadata.updatedAt;
      if (content !== target.content) {
        const touched = this.touched.paths(projectId, threadId);
        const saved = await thread.updateSummary({
          projectId,
          threadId,
          content,
          author,
          mode,
          commit,
          paths:
            touched.length > 0
              ? mergePaths(target.metadata.paths, touched)
              : undefined,
        });
        this.touched.forget(projectId, threadId);
        updatedAt = saved.metadata.updatedAt;
        if (before) reports.push(`saved to "${threadId}"`);
        if (pass.ended) this.announceSaved(threadId, operation);
      } else if (before) {
        continue;
      }

      const earlier = changes.find((change) => change.threadId === threadId);
      if (earlier) earlier.updatedAt = updatedAt;
      else changes.push({ threadId, before, updatedAt });
      if (operation.finished) {
        reports.push(`"${threadId}" looks finished: tm:merge or tm:done`);
      }
    }
    return { reports: [...new Set(reports)], changes, created };
  }

  /** Follow the conversation to another thread, unless someone already moved it. */
  private async move(
    pass: Pass,
    current: string | null,
    created: string | null
  ): Promise<boolean> {
    const { session, storage } = this.services;
    const { projectId, threadId } = pass.active;
    const target = current === "new" ? created : current;
    if (!pass.follow || !target || target === threadId) return false;

    const now = await session.active();
    if (now?.projectId !== projectId || now.threadId !== threadId) return false;
    if (now.branch !== pass.active.branch) return false;
    if (!(await storage.threadExists(projectId, target))) return false;
    const { metadata } = await storage.readThread(projectId, target);
    // A closed thread, or the thread of another branch, isn't where we are
    if (metadata.status) return false;
    if (metadata.branch && now.branch && metadata.branch !== now.branch) {
      return false;
    }

    await session.selectThread(projectId, target);
    this.announcement.movedTo = {
      threadId: target,
      created: target === created,
      previous: pass.ended,
    };
    return true;
  }

  private announceSaved(threadId: string, operation: Operation): void {
    const lines = [
      ...(operation.decisions ?? []),
      ...(operation.constraints ?? []),
      ...(operation.state ?? []),
      ...(operation.nextSteps ?? []).map((step) => `Next: ${step}`),
    ];
    if (lines.length > 0) {
      this.announcement.saved.push(
        `Thread "${threadId}":\n${lines.map((line) => `- ${line}`).join("\n")}`
      );
    }
  }

  private async remember(entry: JournalEntry): Promise<void> {
    const { storage } = this.services;
    const journal = await storage.readJournal();
    await storage.writeJournal([...journal, entry].slice(-JOURNAL_SIZE));
  }

  /** A conversation that ended with a part not organized yet, the oldest first. */
  async leftover(): Promise<Conversation | null> {
    const { stats, session } = this.services;
    const active = await session.active();
    if (!active) return null;

    for (const s of await stats.sessions()) {
      if (s.projectId !== active.projectId || !s.endedAt) continue;
      if (s.organizedBytes === undefined || !s.transcriptPath) continue;
      try {
        const { size } = await stat(s.transcriptPath);
        if (size > s.organizedBytes) {
          const { sessionId: id, transcriptPath } = s;
          return { id, transcriptPath, ended: true, past: true };
        }
      } catch {
        // Transcript cleaned up since
      }
    }
    return null;
  }
}

/** The root of the tree a thread belongs to. */
function rootOf(threads: ThreadNode[], threadId: string): string {
  const parents = new Map(
    threads.map((t) => [t.metadata.id, t.metadata.parentId])
  );
  const seen = new Set<string>();
  let id = threadId;
  for (;;) {
    seen.add(id);
    const parent = parents.get(id);
    if (!parent || !parents.has(parent) || seen.has(parent)) return id;
    id = parent;
  }
}

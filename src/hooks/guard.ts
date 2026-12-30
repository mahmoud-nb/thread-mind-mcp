import { isAbsolute, relative, resolve, sep } from "node:path";
import { estimateTokens } from "../core/context.js";
import { statsReport } from "../core/stats.js";
import { Organizer } from "../organizer/index.js";
import { summarySavedAt } from "../core/thread.js";
import { DATA_DIR_NAME } from "../core/workspace.js";
import { foreignOwner, sessionContext } from "./session-context.js";
import { SessionCache } from "./session-cache.js";
import { conversationSize, transcriptTurns } from "./transcript.js";
import type { HookSettings } from "./settings.js";
import type { Services, ThreadNode } from "../types/index.js";

/** Events the Claude Code hooks report to the server through threadmind_hook. */
export const HOOK_EVENTS = [
  "session-start",
  "stop",
  "pre-compact",
  "user-prompt",
  "file-edited",
  "branch-check",
  "organize-prepare",
  "organize-apply",
  "organize-failed",
] as const;
export type HookEvent = (typeof HOOK_EVENTS)[number];

/** The hook input fields the plugin passes to threadmind_hook. */
export interface HookCall {
  event: HookEvent;
  session_id?: string;
  transcript_path?: string;
  /** SessionStart: startup, resume, clear, compact or fork */
  source?: string;
  /** PreCompact: manual or auto */
  trigger?: string;
  /** Stop: true when Claude is already continuing because of a stop hook */
  stop_hook_active?: boolean | string;
  /** UserPromptSubmit: the prompt as typed */
  prompt?: string;
  /** PostToolUse on Edit or Write: the edited file */
  file_path?: string;
  /** Organizer: the pass being answered, the model's answer and its cost */
  pass?: string;
  reply?: string;
  /** Why the model gave no answer: api-error, empty-reply or aborted */
  reason?: string;
  input_tokens?: number;
  output_tokens?: number;
}

/** A hook's output, in Claude Code's JSON hook output format. */
export type HookOutput = Record<string, unknown>;

/** Unsaved work below this size isn't worth interrupting for. */
const MIN_UNSAVED = 10_000;
/** Context window assumed when nothing tells its size. */
const DEFAULT_WINDOW = 200_000;
const LARGE_WINDOW = 1_000_000;
/** Recently edited files remembered per thread. */
const MAX_TOUCHED = 30;

/** Shortcuts answered without involving Claude. */
const INSTANT_COMMAND = /^(?:tm:|\/thread-mind:)(tree|stats|undo)$/i;
/** Said once per conversation, so that Claude doesn't do the same work. */
const ORGANIZING_NOTE =
  "ThreadMind saves this conversation to its threads in the background: call summary_update or thread_create only when the user asks.";
/** Longest account of what was saved from the previous conversation. */
const MAX_NEWS_CHARS = 3_000;

/** Work a session did on a thread and its summary doesn't hold yet. */
interface ThreadWork {
  projectId: string;
  threadId: string;
  /** When the thread's summary was last saved, as of the last look */
  savedAt: string;
  /** Conversation growth since then, in tokens */
  unsaved: number;
  /** `unsaved` when the last reminder was sent */
  remindedAt: number | null;
}

/** What the guard knows about a Claude Code session. */
interface Watch {
  sessionId: string;
  /** Last conversation size seen, in tokens, and when */
  lastSize: number;
  observedAt: string;
  /** Unsaved work of each thread the session worked on */
  threads: Map<string, ThreadWork>;
  /** Whether the nearly-full-context reminder was sent since the last compaction */
  urgentSent: boolean;
  /** A compaction happened while work was unsaved */
  compactPending: boolean;
}

/** A thread whose summary can still be saved, and who may do it. */
interface OpenThread {
  projectId: string;
  threadId: string;
  thread: ThreadNode;
  /** In team mode, the teammate the thread belongs to */
  owner: string | null;
}

interface UnsavedWork {
  work: ThreadWork;
  owner: string | null;
}

/**
 * Keeps ThreadMind on track during a Claude Code session: reminds Claude to
 * save the summary as the conversation grows, recovers it after a compaction,
 * follows git branch changes and answers instant shortcuts. It lives in the
 * MCP server, so it shares the session's active thread.
 */
export class HookGuard {
  private readonly watches = new Map<string, Watch>();
  /** The watch updated last, to report a conversation cleared unsaved */
  private lastWatch: Watch | null = null;
  /** The session this server works for, known from its hooks */
  private session: { id: string; transcriptPath: string } | null = null;
  /** The thread Claude was last told about */
  private announcedThread: string | null = null;
  private readonly touched = new Map<string, string[]>();
  /** Saves the threads in the background, when the plugin's option is on */
  private readonly organizer: Organizer;
  /** The session that was told about it */
  private toldSession: string | null = null;

  constructor(
    private readonly services: Services,
    private readonly settings: HookSettings,
    private readonly cache = new SessionCache()
  ) {
    this.organizer = new Organizer(services, {
      paths: (projectId, threadId) => this.touchedPaths(projectId, threadId),
      forget: (projectId, threadId) =>
        this.forgetTouchedPaths(projectId, threadId),
    });
  }

  /** Whether threads are saved in the background: nobody needs reminders then. */
  get organizing(): boolean {
    return this.organizer.working;
  }

  async handle(call: HookCall): Promise<HookOutput | null> {
    const id = present(call.session_id);
    const transcriptPath = present(call.transcript_path);
    if (id && transcriptPath) this.session = { id, transcriptPath };

    switch (call.event) {
      case "session-start":
        return this.sessionStart(call);
      case "stop":
        return this.stop(call);
      case "pre-compact":
        return this.preCompact();
      case "user-prompt":
        return this.userPrompt(call);
      case "file-edited":
        return this.fileEdited(call);
      case "branch-check":
        return this.branchCheck();
      case "organize-prepare":
        return this.organizePrepare(call);
      case "organize-apply":
        return this.organizeApply(call);
      case "organize-failed":
        this.organizer.failed(call.pass ?? "", call.reason === "empty-reply");
        return null;
    }
  }

  /**
   * The files edited on a thread since its summary was last saved:
   * summary_update records them as the thread's paths.
   */
  touchedPaths(projectId: string, threadId: string): string[] {
    return this.touched.get(threadKey(projectId, threadId)) ?? [];
  }

  /** Forget the files edited on a thread, once recorded with its summary. */
  forgetTouchedPaths(projectId: string, threadId: string): void {
    this.touched.delete(threadKey(projectId, threadId));
  }

  /**
   * What Claude should save when it leaves a thread, while the conversation
   * still holds it. Null when nothing much is unsaved. Work done on a
   * teammate's thread moves to `child`, the thread created to record it.
   */
  async leaving(
    projectId: string,
    threadId: string,
    child?: ThreadNode
  ): Promise<string | null> {
    try {
      if (!this.session || this.organizing) return null;
      if (this.settings.reminders === "off") return null;
      const left = await this.openThread(projectId, threadId);
      if (!left) return null;
      const observed = await this.observe(left);
      if (!observed || observed.work.unsaved < this.minUnsaved()) return null;
      const { watch, work } = observed;

      if (left.owner !== null) {
        if (child?.metadata.parentId !== threadId) return null;
        const moved = work.unsaved;
        work.unsaved = 0;
        watch.threads.set(threadKey(projectId, child.metadata.id), {
          projectId,
          threadId: child.metadata.id,
          savedAt: summarySavedAt(child),
          unsaved: moved,
          remindedAt: moved,
        });
        return `${capitalized(tokens(moved))} of this conversation aren't recorded anywhere yet, as thread "${threadId}" belongs to "${left.owner}". Record what is worth keeping in this new thread now, with summary_update.`;
      }
      // In warn mode, the user is told at the end of the answer
      if (this.settings.reminders === "warn") return null;
      work.remindedAt = work.unsaved;
      return `${capitalized(tokens(work.unsaved))} of this conversation are not in the summary of thread "${threadId}" yet. Save what is worth keeping there now: summary_update with threadId "${threadId}".`;
    } catch {
      // A reminder must never make the tool that carries it fail
      return null;
    }
  }

  private async sessionStart(call: HookCall): Promise<HookOutput | null> {
    const active = await this.services.session.active();
    if (!active) return null;

    const sessionId = present(call.session_id);
    const source = present(call.source) ?? "startup";
    const key = threadKey(active.projectId, active.threadId);
    const notes: string[] = [];
    let systemMessage: string | undefined;

    if (source === "compact") {
      const watch = sessionId ? this.watches.get(sessionId) : undefined;
      const lost =
        watch?.compactPending && !this.organizing
          ? await this.unsavedWork(watch)
          : [];
      if (watch) watch.compactPending = false;
      // The organizer reads the transcript, which a compaction leaves whole
      if (!this.organizing) notes.push(
        lost.length > 0
          ? `The conversation was just compacted before ${listWork(lost)}. Before anything else, record the decisions, constraints, state and next steps from the conversation summary: ${howToSave(lost, active.threadId)}. Then carry on.`
          : "The conversation was just compacted: if the compaction summary mentions decisions or progress missing from the ThreadMind summaries below, record them with summary_update."
      );
    } else if (source === "clear") {
      const previous = this.lastWatch;
      if (previous && previous.sessionId !== sessionId) {
        this.lastWatch = null;
        const lost =
          this.settings.reminders === "off" || this.organizing
            ? []
            : await this.unsavedWork(previous);
        if (lost.length > 0) {
          systemMessage = `ThreadMind: you cleared the conversation before ${listWork(lost)}.`;
        }
      }
    }

    if (this.organizing) {
      this.toldSession = sessionId ?? null;
      notes.push(ORGANIZING_NOTE);
    }
    this.announcedThread = key;
    const additionalContext = await sessionContext(this.services, active, notes);
    if (sessionId) {
      await this.services.stats.recordSessionStart({
        sessionId,
        projectId: active.projectId,
        source,
        injectedTokens: estimateTokens(additionalContext),
      });
    }

    return {
      ...(systemMessage ? { systemMessage } : {}),
      hookSpecificOutput: { hookEventName: "SessionStart", additionalContext },
    };
  }

  /** At the end of each answer: remind to save the summary when it lags behind. */
  private async stop(call: HookCall): Promise<HookOutput | null> {
    const active = await this.services.session.active();
    const current =
      active && (await this.openThread(active.projectId, active.threadId));
    const observed = current && (await this.observe(current));
    if (!observed) return null;
    const { watch, work } = observed;
    await this.cache.writeWatch(watch.sessionId, {
      projectId: work.projectId,
      threadId: work.threadId,
      unsaved: work.unsaved,
    });

    // Never chain reminders: Claude already answered one
    if (isTrue(call.stop_hook_active)) return null;
    if (this.settings.reminders === "off" || this.organizing) return null;

    const window = await this.contextWindow(watch.sessionId, watch.lastSize);
    const nearlyFull =
      watch.lastSize >= (window.size * this.settings.contextThreshold) / 100;
    const urgent =
      nearlyFull && !watch.urgentSent && work.unsaved >= this.minUnsaved();
    const due =
      work.unsaved - (work.remindedAt ?? 0) >= this.settings.reminderTokens;

    if (!urgent && !due) {
      return this.remindOfLeftThreads(watch, current);
    }
    if (urgent) watch.urgentSent = true;
    work.remindedAt = work.unsaved;

    const unsaved = tokens(work.unsaved);
    const thread = `"${work.threadId}"`;
    const fullness = window.known
      ? `about ${Math.round((watch.lastSize / window.size) * 100)}% of the context window`
      : `${tokens(watch.lastSize)} long`;

    if (current.owner !== null) {
      return this.remind({
        user: `ThreadMind: ${unsaved} of conversation on thread ${thread}, which belongs to "${current.owner}". Type tm:create <title> to record this work in a thread of yours.`,
        claude: `ThreadMind: ${unsaved} of conversation on thread ${thread}, which belongs to "${current.owner}": you can't change its summary. If this work produced decisions, constraints or progress worth keeping, create a child thread with thread_create and record them there. Otherwise, end your turn.`,
      });
    }
    return urgent
      ? this.remind({
          user: `ThreadMind: the conversation is ${fullness} and ${unsaved} of it are not in thread ${thread}'s summary. Type tm:summary before it gets compacted.`,
          claude: `ThreadMind: the conversation is ${fullness} and the summary of thread ${thread} has not been saved for ${unsaved}. Before the conversation gets compacted, call summary_update to record its decisions, constraints, state and next steps. If nothing is worth keeping, end your turn.`,
        })
      : this.remind({
          user: `ThreadMind: ${unsaved} of conversation since thread ${thread}'s summary was saved. Type tm:summary to save it.`,
          claude: `ThreadMind: ${unsaved} of conversation since the summary of thread ${thread} was last saved. If this work produced decisions, constraints or progress worth keeping, record them now with summary_update (one section, or the whole structured summary). Otherwise, end your turn.`,
        });
  }

  /** Remind once of the threads the session left with unsaved work. */
  private async remindOfLeftThreads(
    watch: Watch,
    current: OpenThread
  ): Promise<HookOutput | null> {
    const left = (await this.unsavedWork(watch)).filter(
      ({ work, owner }) =>
        // Summaries can only be saved in the active project
        work.projectId === current.projectId &&
        work.threadId !== current.threadId &&
        work.remindedAt === null &&
        owner === null
    );
    if (left.length === 0) return null;
    for (const { work } of left) work.remindedAt = work.unsaved;
    return this.remind({
      user: `ThreadMind: you moved to thread "${current.threadId}" before ${listWork(left)}. Ask Claude to save it.`,
      claude: `ThreadMind: the work moved to thread "${current.threadId}" before ${listWork(left)}. If it produced decisions, constraints or progress worth keeping, record them now: ${howToSave(left, current.threadId)}. Otherwise, end your turn.`,
    });
  }

  private remind(text: { user: string; claude: string }): HookOutput {
    return this.settings.reminders === "warn"
      ? { systemMessage: text.user }
      : {
          hookSpecificOutput: {
            hookEventName: "Stop",
            additionalContext: text.claude,
          },
        };
  }

  /**
   * Before a compaction: note the unsaved work, so the session that resumes
   * after it saves the summary first. Never blocks the compaction.
   */
  private async preCompact(): Promise<HookOutput | null> {
    const active = await this.services.session.active();
    const current =
      active && (await this.openThread(active.projectId, active.threadId));
    if (current) await this.observe(current);

    const watch = this.session && this.watches.get(this.session.id);
    if (watch && this.settings.compactSummary) {
      watch.compactPending = (await this.unsavedWork(watch)).length > 0;
    }
    return null;
  }

  private async userPrompt(call: HookCall): Promise<HookOutput | null> {
    const prompt = present(call.prompt)?.trim();
    const command = prompt && INSTANT_COMMAND.exec(prompt)?.[1].toLowerCase();
    // Only the server can undo: Claude has no tool for it
    if (command && (this.settings.instantCommands || command === "undo")) {
      const text = await this.instantCommand(command);
      if (text) {
        return {
          decision: "block",
          reason: text,
          hookSpecificOutput: {
            hookEventName: "UserPromptSubmit",
            suppressOriginalPrompt: true,
          },
        };
      }
    }

    // The user may have switched branches in their own terminal
    const news = [await this.threadChange(), await this.organizerNews()].filter(
      (text): text is string => text !== null
    );
    return news.length > 0
      ? {
          hookSpecificOutput: {
            hookEventName: "UserPromptSubmit",
            additionalContext: news.join("\n\n"),
          },
        }
      : null;
  }

  /** Hand the next part of a conversation to the plugin's background model. */
  private async organizePrepare(call: HookCall): Promise<HookOutput | null> {
    const source = present(call.source);
    const cleared = source === "clear";
    // After /clear, only the conversation it ended: the next one may have started
    const current =
      source !== "startup" &&
      this.session &&
      (!cleared || present(call.session_id) === this.session.id)
        ? await this.organizer.prepare({ ...this.session, ended: cleared })
        : null;
    if (current) return { ...current };

    // Nothing to do here: catch up with what earlier conversations left
    const left = await this.organizer.leftover();
    const request = left && (await this.organizer.prepare(left));
    return request && { ...request };
  }

  private async organizeApply(call: HookCall): Promise<HookOutput | null> {
    const { applied, report, more } = await this.organizer.apply(
      call.pass ?? "",
      call.reply ?? "",
      { input: call.input_tokens ?? 0, output: call.output_tokens ?? 0 }
    );
    // Read and judged, whether or not something was worth saving
    const watch = this.session && this.watches.get(this.session.id);
    if (applied) {
      for (const work of watch?.threads.values() ?? []) work.unsaved = 0;
    }
    return { report, more };
  }

  /** What Claude must know of the background changes. */
  private async organizerNews(): Promise<string | null> {
    const active = await this.services.session.active();
    if (!active) return null;
    const news = this.organizer.takeAnnouncement();
    const parts: string[] = [];

    if (news?.movedTo) {
      const { threadId, created, previous } = news.movedTo;
      const note = previous
        ? `The previous conversation ended on another topic: ThreadMind's active thread is now "${threadId}".`
        : `ThreadMind moved this conversation to thread "${threadId}", as its topic changed.`;
      if (active.threadId === threadId) {
        parts.push(
          created && !previous
            ? `${note} It was just created for it: nothing to load.`
            : await sessionContext(this.services, active, [note])
        );
      }
    }
    if (news && news.saved.length > 0) {
      const text = news.saved.join("\n");
      parts.push(
        `ThreadMind saved the end of the previous conversation after this session's context was loaded:\n${text.slice(0, MAX_NEWS_CHARS)}`
      );
    }
    if (this.organizing && this.session && this.toldSession !== this.session.id) {
      this.toldSession = this.session.id;
      parts.push(ORGANIZING_NOTE);
    }
    return parts.join("\n\n") || null;
  }

  /** Remember the files Claude edits, to record them with the next summary. */
  private async fileEdited(call: HookCall): Promise<HookOutput | null> {
    const file = present(call.file_path);
    if (!file) return null;
    const active = await this.services.session.active();
    if (!active) return null;

    const root = await this.services.storage.workspaceRoot();
    const rel = relative(root, resolve(root, file));
    if (!rel || rel.startsWith("..") || isAbsolute(rel)) return null;
    const path = rel.split(sep).join("/");
    if (path === DATA_DIR_NAME || path.startsWith(`${DATA_DIR_NAME}/`)) {
      return null;
    }

    const key = threadKey(active.projectId, active.threadId);
    const paths = (this.touched.get(key) ?? []).filter((p) => p !== path);
    paths.push(path);
    this.touched.set(key, paths.slice(-MAX_TOUCHED));
    return null;
  }

  /** After a git checkout: tell Claude when the active thread changed with the branch. */
  private async branchCheck(): Promise<HookOutput | null> {
    const change = await this.threadChange();
    return change
      ? {
          hookSpecificOutput: {
            hookEventName: "PostToolUse",
            additionalContext: change,
          },
        }
      : null;
  }

  private async instantCommand(command: string): Promise<string | null> {
    const active = await this.services.session.active();
    // Without a project, let Claude explain how to start
    if (!active) return null;
    switch (command) {
      case "tree":
        return this.services.thread.list(active.projectId, active.threadId);
      case "undo":
        return this.organizer.undo();
      default:
        return statsReport(this.services, active);
    }
  }

  /**
   * The context of the new active thread when it changed since Claude was last
   * told, because the git branch changed. Null otherwise.
   */
  private async threadChange(): Promise<string | null> {
    const active = await this.services.session.active();
    if (!active) return null;

    const key = threadKey(active.projectId, active.threadId);
    const previous = this.announcedThread;
    this.announcedThread = key;
    if (previous === null || previous === key) return null;
    // Claude chose this thread itself (thread_switch, thread_create…)
    if (active.reason === "session") return null;

    const branch = active.branch
      ? `The checked-out git branch is now "${active.branch}", so`
      : "Since the last answer,";
    const notes = [
      `${branch} ThreadMind's active thread changed to "${active.threadId}". Continue the work in this thread: its context follows.`,
    ];
    const [projectId, threadId] = previous.split("/");
    if (projectId === active.projectId) {
      const unsaved = await this.leaving(projectId, threadId);
      if (unsaved) notes.push(unsaved);
    }
    return sessionContext(this.services, active, notes);
  }

  /** A thread that can still be worked on: null when it is closed or gone. */
  private async openThread(
    projectId: string,
    threadId: string
  ): Promise<OpenThread | null> {
    let thread: ThreadNode;
    try {
      thread = await this.services.storage.readThread(projectId, threadId);
    } catch {
      return null;
    }
    // Nothing more to save in a finished thread
    if (thread.metadata.status) return null;
    const owner = await foreignOwner(this.services, projectId, thread);
    return { projectId, threadId, thread, owner };
  }

  /**
   * Update the session's count of unsaved work from its transcript. What the
   * conversation grew since the last look goes to the given thread.
   */
  private async observe({
    projectId,
    threadId,
    thread,
  }: OpenThread): Promise<{ watch: Watch; work: ThreadWork } | null> {
    if (!this.session) return null;
    const { id: sessionId, transcriptPath } = this.session;
    const size = await conversationSize(transcriptPath);
    if (size === null) return null;

    const key = threadKey(projectId, threadId);
    const savedAt = summarySavedAt(thread);
    let watch = this.watches.get(sessionId);
    let work = watch?.threads.get(key);

    if (!watch) {
      const unsaved = await this.unsavedSoFar(transcriptPath, savedAt, size);
      work = { projectId, threadId, savedAt, unsaved, remindedAt: null };
      watch = {
        sessionId,
        lastSize: size,
        observedAt: "",
        threads: new Map([[key, work]]),
        urgentSent: false,
        compactPending: false,
      };
      this.watches.set(sessionId, watch);
    } else {
      const grown = Math.max(0, size - watch.lastSize);
      if (work && work.savedAt === savedAt) {
        work.unsaved += grown;
      } else {
        // First look at this thread, or its summary was saved since the last one
        const saved = work !== undefined || savedAt > watch.observedAt;
        const unsaved = saved ? 0 : grown;
        work = { projectId, threadId, savedAt, unsaved, remindedAt: null };
        watch.threads.set(key, work);
      }
      // Compacted: the context has room again, but the work is still unsaved
      if (size < watch.lastSize / 2) watch.urgentSent = false;
      watch.lastSize = size;
    }

    watch.observedAt = new Date().toISOString();
    this.lastWatch = watch;
    return { watch, work };
  }

  /** The threads of a session whose summary still lacks a good part of its work. */
  private async unsavedWork(watch: Watch): Promise<UnsavedWork[]> {
    const result: UnsavedWork[] = [];
    for (const work of watch.threads.values()) {
      if (work.unsaved < this.minUnsaved()) continue;
      const open = await this.openThread(work.projectId, work.threadId);
      if (!open || summarySavedAt(open.thread) !== work.savedAt) continue;
      result.push({ work, owner: open.owner });
    }
    return result;
  }

  /**
   * Work done in a transcript since a summary was saved: the growth since the
   * last turn before the save, or since the first turn if it was saved earlier.
   */
  private async unsavedSoFar(
    transcriptPath: string,
    savedAt: string,
    size: number
  ): Promise<number> {
    const turns = await transcriptTurns(transcriptPath);
    if (turns.length === 0) return 0;

    const saved = Date.parse(savedAt);
    let baseline = turns[0].prompt;
    for (const turn of turns) {
      if (!(Date.parse(turn.timestamp) <= saved)) break;
      baseline = turn.size;
    }
    return Math.max(0, size - baseline);
  }

  private async contextWindow(
    sessionId: string,
    size: number
  ): Promise<{ size: number; known: boolean }> {
    if (this.settings.contextWindow) {
      return { size: this.settings.contextWindow, known: true };
    }
    // Reported by the ThreadMind status line, when the user set it up
    const reported = await this.cache.readWindow(sessionId);
    if (reported) return { size: reported, known: true };
    return {
      size: size > DEFAULT_WINDOW ? LARGE_WINDOW : DEFAULT_WINDOW,
      known: false,
    };
  }

  private minUnsaved(): number {
    return Math.min(this.settings.reminderTokens, MIN_UNSAVED);
  }
}

function threadKey(projectId: string, threadId: string): string {
  return `${projectId}/${threadId}`;
}

/** A hook input value, unless Claude Code left it empty or unsubstituted. */
function present(value: string | undefined): string | undefined {
  return value && !value.startsWith("${") ? value : undefined;
}

function isTrue(value: boolean | string | undefined): boolean {
  return value === true || value === "true";
}

/** "the summary of thread "a" was saved (~30k tokens of work), nor that of…" */
function listWork(items: UnsavedWork[]): string {
  return items
    .map(({ work }, i) =>
      i === 0
        ? `the summary of thread "${work.threadId}" was saved (${tokens(work.unsaved)} of work)`
        : `that of thread "${work.threadId}" (${tokens(work.unsaved)})`
    )
    .join(" and ");
}

/** The calls that save each thread's work. */
function howToSave(items: UnsavedWork[], activeThreadId: string): string {
  return items
    .map(({ work, owner }) => {
      const { threadId } = work;
      if (owner !== null) {
        return `thread_create for a child of "${threadId}", which belongs to "${owner}", then summary_update`;
      }
      return threadId === activeThreadId
        ? "call summary_update"
        : `summary_update with threadId "${threadId}"`;
    })
    .join("; ");
}

function capitalized(text: string): string {
  return text.replace("~", "About ");
}

/** "~45k tokens" */
function tokens(count: number): string {
  return count >= 1_000
    ? `~${Math.round(count / 1_000)}k tokens`
    : `~${count} tokens`;
}

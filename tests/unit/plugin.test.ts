import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { HOOK_EVENTS } from "../../src/hooks/guard.js";

// Checks the files that ship the Claude Code plugin and the registry metadata
const repo = fileURLToPath(new URL("../..", import.meta.url));
const json = (path: string) =>
  JSON.parse(readFileSync(join(repo, path), "utf-8"));

const pkg = json("package.json");
const manifest = json("plugin/.claude-plugin/plugin.json");
const serverEntry = `\${CLAUDE_PLUGIN_ROOT}/node_modules/${pkg.name}/${pkg.main.replace(/^\.\//, "")}`;

describe("Claude Code plugin", () => {
  it("is listed by the repository's marketplace", () => {
    const marketplace = json(".claude-plugin/marketplace.json");
    const [entry] = marketplace.plugins;

    expect(entry.name).toBe(manifest.name);
    expect(existsSync(join(repo, entry.source, ".claude-plugin", "plugin.json"))).toBe(true);
  });

  it("installs the published server as a dependency", () => {
    expect(json("plugin/package.json").dependencies).toHaveProperty(pkg.name);
  });

  it("runs the installed server with node, its hook tool enabled", () => {
    const server = json("plugin/.mcp.json").mcpServers["thread-mind"];
    expect(server.command).toBe("node");
    expect(server.args).toEqual([serverEntry]);
    expect(server.env.THREADMIND_HOOKS).toBe("1");
  });

  it("passes every option the user sets to the server", () => {
    const { env } = json("plugin/.mcp.json").mcpServers["thread-mind"];
    const referenced = Object.values(env as Record<string, string>)
      .map((value) => /^\$\{user_config\.(\w+)\}$/.exec(value)?.[1])
      .filter(Boolean);

    // The background module reads its own options
    const module = readFileSync(join(repo, "plugin/hooks/organizer.ts"), "utf-8");
    const read = [...module.matchAll(/options\.(\w+)/g)].map((match) => match[1]);
    expect([...new Set([...referenced, ...read])].sort()).toEqual(
      Object.keys(manifest.userConfig).sort()
    );
    // It spends tokens: the user has to ask for it
    expect(manifest.userConfig.auto_organize.default).toBe(false);
  });

  it("loads the context at session start and measures sessions", () => {
    const { hooks } = json("plugin/hooks/hooks.json");

    // MCP servers aren't available to hooks yet at startup
    const [startup, later] = hooks.SessionStart;
    expect(startup.matcher).toBe("startup");
    expect(startup.hooks[0]).toMatchObject({
      type: "command",
      command: "node",
      args: [serverEntry, "hook", "session-start"],
    });
    expect(later.matcher.split("|").sort()).toEqual(["clear", "compact"]);
    expect(later.hooks[0].input.event).toBe("session-start");

    expect(hooks.SessionEnd[0].hooks[0].args).toEqual([serverEntry, "hook", "session-end"]);
  });

  it("calls the plugin's own server from its MCP tool hooks", () => {
    const { hooks } = json("plugin/hooks/hooks.json");
    const [serverName] = Object.keys(json("plugin/.mcp.json").mcpServers);

    const toolHooks = Object.values(
      hooks as Record<string, { hooks: Record<string, any>[] }[]>
    )
      .flat()
      .flatMap((group) => group.hooks)
      .filter((hook) => hook.type === "mcp_tool");
    expect(toolHooks.length).toBeGreaterThanOrEqual(6);
    for (const hook of toolHooks) {
      expect(hook.server).toBe(`plugin:${manifest.name}:${serverName}`);
      expect(hook.tool).toBe("threadmind_hook");
      expect(HOOK_EVENTS).toContain(hook.input.event);
    }
    // The server follows the conversation from the first prompt
    expect(hooks.UserPromptSubmit[0].hooks[0].input.transcript_path).toBe("${transcript_path}");
    expect(Object.keys(hooks).sort()).toEqual([
      "PostToolUse",
      "PreCompact",
      "SessionEnd",
      "SessionStart",
      "Stop",
      "UserPromptSubmit",
    ]);
  });

  describe("background module", () => {
    type Hook = ($: unknown, e: object, next: (e: object) => Promise<object>) => Promise<object>;
    const usage = { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 1_000 };

    /** The module's hooks, with a fake engine that notes the calls. */
    async function load(options: object, server: (args: Record<string, unknown>) => object | null, answered = true) {
      const path = join(repo, "plugin", json("plugin/hooks/hooks.json").modules[0].replace("./", "hooks/"));
      const { register } = await import(/* @vite-ignore */ path);
      const hooks = new Map<string, Hook>();
      register((event: string, hook: Hook) => hooks.set(event, hook), options);

      const calls: unknown[] = [];
      const timers: (() => Promise<void>)[] = [];
      const $ = {
        clock: { after: (_: number, run: () => Promise<void>) => timers.push(run) },
        ui: { toast: (text: string) => calls.push(text) },
        model: {
          complete: async (request: { model: string }) => {
            calls.push(request.model);
            return answered ? { isAnswered: true, text: "{}", usage } : { isAnswered: false, reason: "api-error" };
          },
        },
        mcp: {
          call: async (name: string, tool: string, args: Record<string, unknown>) => {
            expect([name, tool]).toEqual(["plugin:thread-mind:thread-mind", "threadmind_hook"]);
            expect(HOOK_EVENTS).toContain(args.event);
            calls.push(args);
            const answer = server(args);
            return { isError: false, content: answer ? [{ type: "text", text: JSON.stringify(answer) }] : [] };
          },
        },
      };
      const fire = async (event: string, e: object) => {
        const result = await hooks.get(event)!($, e, async (input) => input);
        expect(result).toBe(e);
        const before = calls.length;
        for (const run of timers.splice(0)) await run();
        return calls.slice(before);
      };
      return { hooks, fire };
    }

    it("does nothing unless the option is on", async () => {
      expect((await load({}, () => null)).hooks.size).toBe(0);
      expect((await load({ auto_organize: false }, () => null)).hooks.size).toBe(0);
    });

    it("carries requests to the model, and answers to the server", async () => {
      const { fire } = await load({ auto_organize: true }, ({ event }) =>
        event === "organize-prepare"
          ? { pass: "p1", system: "s", prompt: "p", schema: {} }
          : { report: 'saved to "main"', more: false }
      );
      expect(await fire("turn.complete", { isAborted: false })).toEqual([
        { event: "organize-prepare" },
        "haiku",
        { event: "organize-apply", pass: "p1", reply: "{}", input_tokens: 1_100, output_tokens: 20 },
        'ThreadMind: saved to "main"',
      ]);
      // Subagents and interrupted answers aren't the conversation
      expect(await fire("turn.complete", { isAborted: false, agentId: "a" })).toEqual([]);
      expect(await fire("turn.complete", { isAborted: true })).toEqual([]);
      expect(await fire("session.end", { reason: "other", sessionId: "s1" })).toEqual([]);
      expect((await fire("session.end", { reason: "clear", sessionId: "s1" }))[0]).toEqual({
        event: "organize-prepare",
        source: "clear",
        session_id: "s1",
      });
    });

    it("reports a failure, and doesn't loop forever", async () => {
      const failing = await load({ auto_organize: true, organizer_model: "sonnet" }, () => ({ pass: "p1" }), false);
      expect(await failing.fire("turn.complete", {})).toEqual([
        { event: "organize-prepare" },
        "sonnet",
        { event: "organize-failed", pass: "p1", reason: "api-error" },
      ]);
      const endless = await load({ auto_organize: true }, () => ({ pass: "p", more: true }));
      expect((await endless.fire("session.start", {})).filter((call) => call === "haiku")).toHaveLength(4);
      const idle = await load({ auto_organize: true }, () => null);
      expect(await idle.fire("session.start", {})).toEqual([{ event: "organize-prepare", source: "startup" }]);
    });
  });

  it("describes every command", () => {
    const dir = join(repo, "plugin", "commands");
    const commands = readdirSync(dir);
    expect(commands.length).toBeGreaterThan(0);
    for (const file of commands) {
      const content = readFileSync(join(dir, file), "utf-8");
      expect(content, file).toMatch(/^---\r?\ndescription: .+\r?\n/);
    }
  });
});

describe("MCP Registry metadata", () => {
  it("matches the npm package", () => {
    const server = json("server.json");
    expect(server.name).toBe(pkg.mcpName);
    expect(server.packages[0]).toMatchObject({
      registryType: "npm",
      identifier: pkg.name,
      transport: { type: "stdio" },
    });
    expect(server.description.length).toBeLessThanOrEqual(100);
  });
});

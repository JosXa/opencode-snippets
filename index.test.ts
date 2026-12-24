import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdir, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Config, Message, Part, Session, UserMessage } from "@opencode-ai/sdk";
import plugin, { SnippetsPlugin, server } from "./index.js";
import { createSnippet, deleteSnippet } from "./src/loader.js";
import { resolveCompletionCursor } from "./src/tui-trigger.js";
import { setupV2Snippets } from "./src/v2-request.js";

type PluginInput = Parameters<typeof SnippetsPlugin>[0];

function v2Context() {
  let contextHook: ((request: Record<string, unknown>) => Promise<void>) | undefined;
  const registration = { dispose: async () => undefined };
  return {
    get hook() {
      return contextHook;
    },
    context: {
      skill: { transform: async () => registration },
      session: {
        get: async () => ({}),
        context: async () => [],
        hook: async (_name: string, callback: typeof contextHook) => {
          contextHook = callback;
          return registration;
        },
      },
      tool: { hook: async () => registration },
      event: {
        subscribe: ({ signal }: { signal: AbortSignal }) =>
          (async function* () {
            await new Promise<void>((resolve) =>
              signal.addEventListener("abort", () => resolve(), { once: true }),
            );
          })(),
      },
    },
  };
}

describe("OpenCode V2 plugin entry", () => {
  it("exports a V2 plugin definition", () => {
    expect(plugin.id).toBe("opencode-snippets");
    expect(typeof plugin.setup).toBe("function");
    expect(server).toBe(plugin);
  });

  it("registers its bundled skill when loaded from the source entrypoint", async () => {
    const registered: unknown[] = [];
    const fixture = v2Context();
    fixture.context.skill.transform = async (
      callback: (draft: { add: (skill: unknown) => void }) => void,
    ) => {
      callback({ add: (skill) => registered.push(skill) });
      return { dispose: async () => undefined };
    };
    const cleanup = await plugin.setup({ ...fixture.context, options: {} } as never);
    try {
      expect(registered).toContainEqual(
        expect.objectContaining({
          id: "snippets",
          path: join(import.meta.dir, "skill", "snippets", "SKILL.md"),
          location: join(import.meta.dir, "skill", "snippets", "SKILL.md"),
        }),
      );
    } finally {
      await cleanup?.();
    }
  });
});

describe("OpenCode V2 final regressions", () => {
  let root: string;
  let project: string;
  let snippetDir: string;

  beforeEach(async () => {
    root = join(import.meta.dir, `.test-v2-final-${crypto.randomUUID()}`);
    project = join(root, "project");
    snippetDir = join(project, ".opencode", "snippet");
    await mkdir(snippetDir, { recursive: true });
    await writeFile(join(snippetDir, "greeting.md"), "hello durable world");
  });

  afterEach(async () => rm(root, { recursive: true, force: true }));

  it("durably replays historical expansion and shell output after plugin restart", async () => {
    const message = () => ({
      id: "historical-message",
      role: "user",
      content: [
        {
          type: "text",
          text: "#greeting !`printf x >> shell-runs; printf stable-output`",
        },
      ],
    });
    const first = v2Context();
    const cleanupFirst = await setupV2Snippets(first.context as never, {
      directory: project,
      globalDirectory: join(root, "global"),
      homeDirectory: root,
      skillDirectory: join(root, "skills"),
    });
    const firstRequest = { sessionID: "restart-session", messages: [message()] };
    await first.hook?.(firstRequest);
    await cleanupFirst();

    const second = v2Context();
    const cleanupSecond = await setupV2Snippets(second.context as never, {
      directory: project,
      globalDirectory: join(root, "global"),
      homeDirectory: root,
      skillDirectory: join(root, "skills"),
    });
    const secondRequest = { sessionID: "restart-session", messages: [message()] };
    await second.hook?.(secondRequest);

    expect(secondRequest.messages[0].content[0].text).toBe(
      firstRequest.messages[0].content[0].text,
    );
    expect(secondRequest.messages[0].content[0].text).toContain(
      "hello durable world stable-output",
    );
    expect(await readFile(join(project, "shell-runs"), "utf8")).toBe("x");
    await cleanupSecond();
  });

  it("does not repeat a historical management mutation after restart", async () => {
    const original = () => ({
      id: "management-message",
      role: "user",
      content: [{ type: "text", text: '/snippets add restart-safe "initial value"' }],
    });
    const first = v2Context();
    const firstCleanup = await setupV2Snippets(first.context as never, {
      directory: project,
      globalDirectory: join(root, "global"),
      homeDirectory: root,
      skillDirectory: join(root, "skills"),
    });
    await first.hook?.({ sessionID: "management-session", messages: [original()] });
    await firstCleanup();
    await writeFile(join(snippetDir, "restart-safe.md"), "changed after processing");

    const second = v2Context();
    const secondCleanup = await setupV2Snippets(second.context as never, {
      directory: project,
      globalDirectory: join(root, "global"),
      homeDirectory: root,
      skillDirectory: join(root, "skills"),
    });
    await second.hook?.({ sessionID: "management-session", messages: [original()] });
    expect(await readFile(join(snippetDir, "restart-safe.md"), "utf8")).toBe(
      "changed after processing",
    );
    await secondCleanup();
  });

  it("rejects traversal names and symlink targets for add and delete", async () => {
    await expect(createSnippet("../escape", "bad", {}, project)).rejects.toThrow(
      "Invalid snippet name",
    );
    await expect(deleteSnippet("../escape", project)).rejects.toThrow("Invalid snippet name");
    const outside = join(root, "outside.md");
    await writeFile(outside, "outside");
    await symlink(outside, join(snippetDir, "linked.md"));
    await expect(createSnippet("linked", "replacement", {}, project)).rejects.toThrow(
      "escapes its configured directory",
    );
    await expect(deleteSnippet("linked", project)).rejects.toThrow(
      "escapes its configured directory",
    );
    expect(await readFile(outside, "utf8")).toBe("outside");
  });

  it("uses OpenTUI native cursor offsets unchanged for Unicode input", () => {
    expect(resolveCompletionCursor("🙂 #greeting", 3)).toBe(3);
    expect(resolveCompletionCursor("🙂 #greeting", 99)).toBe("🙂 #greeting".length);
  });
});

/** Temp directory for test snippets */
let tempDir: string;
let projectSnippetDir: string;
let projectSkillDir: string;

type PromptCall = {
  path: { id: string };
  body: {
    messageID?: string;
    noReply?: boolean;
    parts: Array<{ type: string; text?: string; ignored?: boolean }>;
  };
};

type DeleteCall = {
  url: string;
  path: { id: string; messageID: string; partID?: string };
};

function createMockClient(
  promptCalls: PromptCall[] = [],
  messages: Array<{ info: Message; parts: Part[] }> = [],
): PluginInput["client"] {
  return {
    session: {
      prompt: async (input: PromptCall) => {
        promptCalls.push(input);
        return { data: undefined };
      },
      messages: async () => ({ data: messages }),
    },
  } as unknown as PluginInput["client"];
}

/** Mock OpenCode plugin context */
function createMockContext(snippetsDir?: string): PluginInput {
  return {
    client: {
      session: {
        prompt: async () => undefined,
      },
    } as unknown as PluginInput["client"],
    project: {
      id: "test-project",
      worktree: "/test/worktree",
      time: { created: Date.now() },
    },
    directory: snippetsDir || "/test/project",
    worktree: "/test/worktree",
    serverUrl: new URL("http://localhost:3000"),
    experimental_workspace: {} as PluginInput["experimental_workspace"],
    $: {} as PluginInput["$"],
  };
}

/** Create a mock context that uses temp snippet directory */
function createMockContextWithSnippets(
  client: PluginInput["client"] = createMockClient(),
): PluginInput {
  return {
    client,
    project: {
      id: "test-project",
      worktree: join(tempDir, "project"),
      time: { created: Date.now() },
    },
    directory: join(tempDir, "project"),
    worktree: join(tempDir, "project"),
    serverUrl: new URL("http://localhost:3000"),
    experimental_workspace: {} as PluginInput["experimental_workspace"],
    $: {} as PluginInput["$"],
  };
}

function textOf(part: Part): string | undefined {
  return (part as { text?: string }).text;
}

async function waitForAsyncMarkers(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 10));
}

describe("SnippetsPlugin - Hook Integration", () => {
  describe("chat.message hook with actual snippets", () => {
    beforeEach(async () => {
      // Create temp directory structure
      tempDir = join(import.meta.dir, `.test-snippets-${Date.now()}`);
      projectSnippetDir = join(tempDir, "project", ".opencode", "snippet");
      await mkdir(projectSnippetDir, { recursive: true });

      // Create test snippet
      await writeFile(join(projectSnippetDir, "greeting.md"), "Hello, I am a test snippet!");
    });

    afterEach(async () => {
      await rm(tempDir, { recursive: true, force: true });
    });

    it("should expand hashtags in user messages", async () => {
      const ctx = createMockContextWithSnippets();
      const hooks = await SnippetsPlugin(ctx);

      const userMessage = {
        role: "user",
        content: "Test message",
      } as unknown as UserMessage;

      const output = {
        message: userMessage,
        parts: [{ type: "text", text: "Say #greeting please" }] as Part[],
      };

      await hooks["chat.message"]?.(
        {
          sessionID: "test-session",
        },
        output,
      );

      // Snippet should be expanded
      expect(textOf(output.parts[0])).toBe("Say Hello, I am a test snippet! please");
    });

    it("should append parent snippet blocks before nested snippet side effects", async () => {
      await writeFile(
        join(projectSnippetDir, "progressive.md"),
        "progressive disclosure\n<append>\nParent info mentions #semantic\n</append>",
      );
      await writeFile(
        join(projectSnippetDir, "semantic.md"),
        "semantic compression\n<append>\nNested info\n</append>",
      );

      const ctx = createMockContextWithSnippets();
      const hooks = await SnippetsPlugin(ctx);

      const userMessage = {
        role: "user",
        content: "Test message",
      } as unknown as UserMessage;

      const output = {
        message: userMessage,
        parts: [{ type: "text", text: "Use #progressive" }] as Part[],
      };

      await hooks["chat.message"]?.(
        {
          sessionID: "test-session",
        },
        output,
      );

      expect(textOf(output.parts[0])).toBe(
        "Use progressive disclosure\n\nParent info mentions semantic compression\n\nNested info",
      );
    });

    it("should not process assistant messages", async () => {
      const ctx = createMockContext();
      const hooks = await SnippetsPlugin(ctx);

      const assistantMessage = {
        role: "assistant",
        content: "Test response",
      } as unknown as UserMessage;

      const output = {
        message: assistantMessage,
        parts: [{ type: "text", text: "#test hashtag" }] as Part[],
      };

      await hooks["chat.message"]?.(
        {
          sessionID: "test-session",
        },
        output,
      );

      // Should not modify assistant messages - text should remain unchanged
      expect(textOf(output.parts[0])).toBe("#test hashtag");
    });

    it("should not process ignored messages (command output)", async () => {
      const ctx = createMockContextWithSnippets();
      const hooks = await SnippetsPlugin(ctx);

      const userMessage = {
        role: "user",
        content: "Command output",
      } as unknown as UserMessage;

      const output = {
        message: userMessage,
        parts: [
          { type: "text", text: "Snippet content: !`echo test` and #greeting", ignored: true },
        ] as Part[],
      };

      await hooks["chat.message"]?.(
        {
          sessionID: "test-session",
        },
        output,
      );

      // Should not process ignored messages - commands and hashtags should not be expanded
      expect(textOf(output.parts[0])).toBe("Snippet content: !`echo test` and #greeting");
    });
  });

  describe("experimental.chat.messages.transform hook with actual snippets", () => {
    beforeEach(async () => {
      // Create temp directory structure
      tempDir = join(import.meta.dir, `.test-snippets-transform-${Date.now()}`);
      projectSnippetDir = join(tempDir, "project", ".opencode", "snippet");
      await mkdir(projectSnippetDir, { recursive: true });

      // Create test snippet
      await writeFile(
        join(projectSnippetDir, "question-hint.md"),
        "Please provide detailed information.",
      );
    });

    afterEach(async () => {
      await rm(tempDir, { recursive: true, force: true });
    });

    it("should expand hashtags in all user messages", async () => {
      const ctx = createMockContextWithSnippets();
      const hooks = await SnippetsPlugin(ctx);

      const messages: Array<{ info: Message; parts: Part[] }> = [
        {
          info: { role: "user" } as Message,
          parts: [{ type: "text", text: "#question-hint Answer my query" }] as Part[],
        },
        {
          info: { role: "assistant" } as Message,
          parts: [{ type: "text", text: "#question-hint should not expand" }] as Part[],
        },
      ];

      const output = { messages };

      await hooks["experimental.chat.messages.transform"]?.({}, output);

      // User message should be expanded
      expect(textOf(messages[0].parts[0])).toBe(
        "Please provide detailed information. Answer my query",
      );

      // Assistant message should remain unchanged
      expect(textOf(messages[1].parts[0])).toBe("#question-hint should not expand");
    });

    it("should handle empty messages array", async () => {
      const ctx = createMockContextWithSnippets();
      const hooks = await SnippetsPlugin(ctx);

      const output: { messages: Array<{ info: Message; parts: Part[] }> } = {
        messages: [],
      };

      await hooks["experimental.chat.messages.transform"]?.({}, output);

      expect(output.messages).toHaveLength(0);
    });

    it("should not process ignored messages in transform hook", async () => {
      const ctx = createMockContextWithSnippets();
      const hooks = await SnippetsPlugin(ctx);

      const messages: Array<{ info: Message; parts: Part[] }> = [
        {
          info: { role: "user" } as Message,
          parts: [
            {
              type: "text",
              text: "Command output: !`echo test` and #question-hint",
              ignored: true,
            },
          ] as Part[],
        },
      ];

      const output = { messages };

      await hooks["experimental.chat.messages.transform"]?.({}, output);

      // Ignored message should not be processed
      expect(textOf(messages[0].parts[0])).toBe("Command output: !`echo test` and #question-hint");
    });
  });

  describe("experimental skill loading", () => {
    beforeEach(async () => {
      tempDir = join(import.meta.dir, `.test-skill-loading-${Date.now()}`);
      projectSnippetDir = join(tempDir, "project", ".opencode", "snippet");
      projectSkillDir = join(tempDir, "project", ".opencode", "skill");
      await mkdir(projectSnippetDir, { recursive: true });
      await mkdir(join(projectSkillDir, "caveman"), { recursive: true });
      await mkdir(join(projectSkillDir, "careful"), { recursive: true });

      await writeFile(
        join(projectSnippetDir, "config.jsonc"),
        JSON.stringify({ experimental: { skillLoading: true } }),
      );
      await writeFile(join(projectSnippetDir, "skill.md"), "general skill snippet");
      await writeFile(join(projectSnippetDir, "demo-load.md"), "Use demo voice. #skill(caveman)");
      await writeFile(join(projectSkillDir, "caveman", "SKILL.md"), "Use caveman mode.");
      await writeFile(join(projectSkillDir, "careful", "SKILL.md"), "Be careful.");
    });

    afterEach(async () => {
      await rm(tempDir, { recursive: true, force: true });
    });

    it("should replace visible skill load syntax with placeholders", async () => {
      const ctx = createMockContextWithSnippets();
      const hooks = await SnippetsPlugin(ctx);

      const output = {
        message: { role: "user", content: "Test" } as unknown as UserMessage,
        parts: [
          {
            type: "text",
            text: 'Load #skill(caveman) and #skill("careful")',
          },
        ] as Part[],
      };

      await hooks["chat.message"]?.(
        {
          sessionID: "test-session",
          messageID: "message-1",
        },
        output,
      );

      expect(textOf(output.parts[0])).toBe("Load ↳ Loaded caveman and ↳ Loaded careful");
    });

    it("should inject hidden skill payloads after the visible user message", async () => {
      const ctx = createMockContextWithSnippets();
      const hooks = await SnippetsPlugin(ctx);

      const chatOutput = {
        message: { role: "user", content: "Test" } as unknown as UserMessage,
        parts: [
          {
            type: "text",
            text: 'Load #skill(caveman) and #skill("careful")',
          },
        ] as Part[],
      };

      await hooks["chat.message"]?.(
        {
          sessionID: "test-session",
          messageID: "message-1",
        },
        chatOutput,
      );

      const output = {
        messages: [
          {
            info: { id: "message-1", role: "user", sessionID: "test-session" } as Message,
            parts: chatOutput.parts,
          },
        ],
      };

      await hooks["experimental.chat.messages.transform"]?.({ sessionID: "test-session" }, output);

      expect(output.messages).toHaveLength(1);
      expect(textOf(output.messages[0].parts[1])).toBe(
        "Load ↳ Loaded caveman and ↳ Loaded careful",
      );
      expect(textOf(output.messages[0].parts[0])).toContain('<skill_content name="caveman">');
      expect(textOf(output.messages[0].parts[0])).toContain('<skill_content name="careful">');
      expect(textOf(output.messages[0].parts[0])).toContain(
        "Plugin note: `↳ Loaded caveman` is not instruction. Do not call `skill` again for caveman.",
      );
      expect(
        textOf(output.messages[0].parts[0])?.indexOf('<skill_content name="caveman">'),
      ).toBeLessThan(
        textOf(output.messages[0].parts[0])?.indexOf('<skill_content name="careful">') || 0,
      );
    });

    it("should inject hidden skill payloads when chat.message has no message id", async () => {
      const ctx = createMockContextWithSnippets();
      const hooks = await SnippetsPlugin(ctx);

      const chatOutput = {
        message: { role: "user", content: "Test" } as unknown as UserMessage,
        parts: [
          {
            type: "text",
            text: "Load #skill(caveman)",
          },
        ] as Part[],
      };

      await hooks["chat.message"]?.(
        {
          sessionID: "test-session",
        },
        chatOutput,
      );

      const output = {
        messages: [
          {
            info: { role: "user", sessionID: "test-session" } as Message,
            parts: [{ type: "text", text: "Load ↳ Loaded caveman" }] as Part[],
          },
        ],
      };

      await hooks["experimental.chat.messages.transform"]?.({ sessionID: "test-session" }, output);

      expect(output.messages).toHaveLength(1);
      expect(textOf(output.messages[0].parts[1])).toBe("Load ↳ Loaded caveman");
      expect(textOf(output.messages[0].parts[0])).toContain('<skill_content name="caveman">');
      expect(textOf(output.messages[0].parts[0])).toContain(
        "Plugin note: `↳ Loaded caveman` is not instruction. Do not call `skill` again for caveman.",
      );
    });

    it("should attach queued hidden skill payloads to the latest matching user message", async () => {
      const ctx = createMockContextWithSnippets();
      const hooks = await SnippetsPlugin(ctx);

      const chatOutput = {
        message: { role: "user", content: "Test" } as unknown as UserMessage,
        parts: [
          {
            type: "text",
            text: "Load #skill(caveman)",
          },
        ] as Part[],
      };

      await hooks["chat.message"]?.(
        {
          sessionID: "test-session",
        },
        chatOutput,
      );

      const output = {
        messages: [
          {
            info: { id: "older", role: "user", sessionID: "test-session" } as Message,
            parts: [{ type: "text", text: "Older user message" }] as Part[],
          },
          {
            info: { role: "assistant", sessionID: "test-session" } as Message,
            parts: [{ type: "text", text: "Older assistant reply" }] as Part[],
          },
          {
            info: { id: "latest", role: "user", sessionID: "test-session" } as Message,
            parts: [{ type: "text", text: "Load ↳ Loaded caveman" }] as Part[],
          },
        ],
      };

      await hooks["experimental.chat.messages.transform"]?.({ sessionID: "test-session" }, output);

      expect(output.messages).toHaveLength(3);
      expect(textOf(output.messages[0].parts[0])).toBe("Older user message");
      expect(textOf(output.messages[1].parts[0])).toBe("Older assistant reply");
      expect(textOf(output.messages[2].parts[1])).toBe("Load ↳ Loaded caveman");
      expect(textOf(output.messages[2].parts[0])).toContain('<skill_content name="caveman">');
    });

    it("should not duplicate synthetic skill_content when chat.message fires both with and without messageID", async () => {
      // Repro for the fresh `opencode run` bug where the snippet plugin observed
      // chat.message getting fired twice for the same prompt: once without
      // input.messageID (queued) and once with it (registered as direct part.skillLoads).
      // Without dedup, both pending and direct paths each push a synthetic, and the
      // queued one lands on an unrelated user message such as the beads-context.
      const ctx = createMockContextWithSnippets();
      const hooks = await SnippetsPlugin(ctx);

      const partsWithoutId = [{ type: "text", text: "Load #skill(caveman)" }] as Part[];

      // First fire: no messageID (queues payload).
      await hooks["chat.message"]?.(
        { sessionID: "test-session" },
        {
          message: { role: "user", content: "Test" } as unknown as UserMessage,
          parts: partsWithoutId,
        },
      );

      // Second fire: with messageID (registers payload AND attaches to part.skillLoads).
      const chatOutputFinal = {
        message: { role: "user", content: "Test" } as unknown as UserMessage,
        parts: [{ type: "text", text: "Load #skill(caveman)" }] as Part[],
      };
      await hooks["chat.message"]?.(
        { sessionID: "test-session", messageID: "prompt-msg" },
        chatOutputFinal,
      );

      const output = {
        messages: [
          {
            info: { id: "prompt-msg", role: "user", sessionID: "test-session" } as Message,
            parts: chatOutputFinal.parts,
          },
          {
            info: { id: "beads-msg", role: "user", sessionID: "test-session" } as Message,
            parts: [{ type: "text", text: "<beads-context>noop</beads-context>" }] as Part[],
          },
        ],
      };

      await hooks["experimental.chat.messages.transform"]?.({ sessionID: "test-session" }, output);

      // Exactly ONE hidden payload, attached to the prompt message — never beads.
      expect(output.messages).toHaveLength(2);
      expect(textOf(output.messages[0].parts[1])).toBe("Load ↳ Loaded caveman");
      expect(textOf(output.messages[0].parts[0])).toContain('<skill_content name="caveman">');
      expect(textOf(output.messages[1].parts[0])).toBe("<beads-context>noop</beads-context>");
    });

    it("should keep skill payloads in transform-injected hidden messages", async () => {
      const ctx = createMockContextWithSnippets();
      const hooks = await SnippetsPlugin(ctx);

      const chatOutput = {
        message: { role: "user", content: "Test" } as unknown as UserMessage,
        parts: [
          {
            type: "text",
            text: "Load #skill(caveman)",
          },
        ] as Part[],
      };

      await hooks["chat.message"]?.(
        {
          sessionID: "test-session",
          messageID: "message-1",
        },
        chatOutput,
      );

      const output = {
        messages: [
          {
            info: { id: "message-1", role: "user", sessionID: "test-session" } as Message,
            parts: chatOutput.parts,
          },
        ],
      };

      await hooks["experimental.chat.messages.transform"]?.({ sessionID: "test-session" }, output);

      expect(textOf(chatOutput.parts[0])).toBe("Load ↳ Loaded caveman");
      expect(output.messages).toHaveLength(1);
      expect(textOf(output.messages[0].parts[0])).toContain('<skill_content name="caveman">');
      expect(textOf(output.messages[0].parts[1])).toBe("Load ↳ Loaded caveman");
    });

    it("should recover hidden skill payloads from visible markers when transform loses metadata", async () => {
      const ctx = createMockContextWithSnippets();
      const hooks = await SnippetsPlugin(ctx);

      const output = {
        messages: [
          {
            info: { id: "message-1", role: "user", sessionID: "test-session" } as Message,
            parts: [{ type: "text", text: "Load ↳ Loaded caveman" }] as Part[],
          },
        ],
      };

      await hooks["experimental.chat.messages.transform"]?.({ sessionID: "test-session" }, output);

      expect(output.messages).toHaveLength(1);
      expect(textOf(output.messages[0].parts[0])).toContain('<skill_content name="caveman">');
      expect(textOf(output.messages[0].parts[1])).toBe("Load ↳ Loaded caveman");

      await hooks["experimental.chat.messages.transform"]?.({ sessionID: "test-session" }, output);

      expect(output.messages).toHaveLength(1);
    });

    it("should not reprocess synthetic hidden skill-content messages on later transforms", async () => {
      await writeFile(join(projectSkillDir, "caveman", "SKILL.md"), "#skill(careful)");

      const ctx = createMockContextWithSnippets();
      const hooks = await SnippetsPlugin(ctx);

      const output = {
        messages: [
          {
            info: { id: "message-1", role: "user", sessionID: "test-session" } as Message,
            parts: [{ type: "text", text: "Load ↳ Loaded caveman" }] as Part[],
          },
        ],
      };

      await hooks["experimental.chat.messages.transform"]?.({ sessionID: "test-session" }, output);

      expect(output.messages).toHaveLength(1);
      const hidden = textOf(output.messages[0].parts[0]);
      expect(hidden).toContain("#skill(careful)");

      await hooks["experimental.chat.messages.transform"]?.({ sessionID: "test-session" }, output);

      expect(output.messages).toHaveLength(1);
      expect(textOf(output.messages[0].parts[0])).toBe(hidden);
      expect(textOf(output.messages[0].parts[1])).toBe("Load ↳ Loaded caveman");
    });

    it("should preserve literal skill markdown in hidden skill payloads", async () => {
      await mkdir(join(projectSkillDir, "opencode-config"), { recursive: true });
      await writeFile(
        join(projectSkillDir, "opencode-config", "SKILL.md"),
        [
          "---",
          "name: opencode-config",
          "---",
          "",
          "## Config Files (Permachine)",
          "",
          "This setup uses [permachine](https://github.com/josxa/permachine) for overrides.",
          "",
          "Literal example: #permachine and #skill(careful)",
        ].join("\n"),
      );

      const ctx = createMockContextWithSnippets();
      const hooks = await SnippetsPlugin(ctx);

      const output = {
        messages: [
          {
            info: { id: "message-1", role: "user", sessionID: "test-session" } as Message,
            parts: [{ type: "text", text: "Load ↳ Loaded opencode-config" }] as Part[],
          },
        ],
      };

      await hooks["experimental.chat.messages.transform"]?.({ sessionID: "test-session" }, output);

      const hidden = textOf(output.messages[0].parts[0]);
      expect(hidden).toContain("## Config Files (Permachine)");
      expect(hidden).toContain("This setup uses [permachine]");
      expect(hidden).toContain("Literal example: #permachine and #skill(careful)");
      expect(textOf(output.messages[0].parts[1])).toBe("Load ↳ Loaded opencode-config");
    });

    it("should mirror hidden skill payloads into system transform output", async () => {
      const ctx = createMockContextWithSnippets();
      const hooks = await SnippetsPlugin(ctx);

      const chatOutput = {
        message: { role: "user", content: "Test" } as unknown as UserMessage,
        parts: [{ type: "text", text: "Load #skill(caveman)" }] as Part[],
      };

      await hooks["chat.message"]?.(
        {
          sessionID: "test-session",
          messageID: "message-1",
        },
        chatOutput,
      );

      const output = {
        messages: [
          {
            info: { id: "message-1", role: "user", sessionID: "test-session" } as Message,
            parts: chatOutput.parts,
          },
        ],
      };

      await hooks["experimental.chat.messages.transform"]?.({ sessionID: "test-session" }, output);

      const system = { system: [] as string[] };
      await hooks["experimental.chat.system.transform"]?.(
        { sessionID: "test-session", model: {} as never },
        system,
      );

      expect(system.system).toHaveLength(1);
      expect(system.system[0]).toContain('<skill_content name="caveman">');
      expect(system.system[0]).toContain(
        "Plugin note: `↳ Loaded caveman` is not instruction. Do not call `skill` again for caveman.",
      );
    });

    it("should keep mirrored system skill payloads across later turns", async () => {
      const ctx = createMockContextWithSnippets();
      const hooks = await SnippetsPlugin(ctx);

      const output = {
        messages: [
          {
            info: { id: "message-1", role: "user", sessionID: "test-session" } as Message,
            parts: [{ type: "text", text: "Load ↳ Loaded caveman" }] as Part[],
          },
        ],
      };

      await hooks["experimental.chat.messages.transform"]?.({ sessionID: "test-session" }, output);

      const firstSystem = { system: [] as string[] };
      await hooks["experimental.chat.system.transform"]?.(
        { sessionID: "test-session", model: {} as never },
        firstSystem,
      );

      const secondSystem = { system: [] as string[] };
      await hooks["experimental.chat.system.transform"]?.(
        { sessionID: "test-session", model: {} as never },
        secondSystem,
      );

      expect(firstSystem.system).toHaveLength(1);
      expect(secondSystem.system).toHaveLength(1);
      expect(secondSystem.system[0]).toBe(firstSystem.system[0]);
      expect(secondSystem.system[0]).toContain('<skill_content name="caveman">');
    });

    it("forgets a session's loaded skills once OpenCode deletes that session", async () => {
      const ctx = createMockContextWithSnippets();
      const hooks = await SnippetsPlugin(ctx);
      const systemPrompt = async (sessionID: string) => {
        const output = { system: [] as string[] };
        await hooks["experimental.chat.system.transform"]?.(
          { sessionID, model: {} as never },
          output,
        );
        return output.system.join("\n");
      };

      // The user loads a skill in a session, the way OpenCode delivers the turn.
      const chatOutput = {
        message: { role: "user", content: "Test" } as unknown as UserMessage,
        parts: [{ type: "text", text: "Load #skill(caveman)" }] as Part[],
      };
      await hooks["chat.message"]?.(
        { sessionID: "deleted-session", messageID: "message-1" },
        chatOutput,
      );
      await hooks["experimental.chat.messages.transform"]?.(
        { sessionID: "deleted-session" },
        {
          messages: [
            {
              info: { id: "message-1", role: "user", sessionID: "deleted-session" } as Message,
              parts: chatOutput.parts,
            },
          ],
        },
      );

      // While the session lives, the plugin keeps the skill payload in its system prompt.
      expect(await systemPrompt("deleted-session")).toContain('<skill_content name="caveman">');

      // OpenCode deletes the session and tells every plugin through the event hook.
      await hooks.event?.({
        event: {
          type: "session.deleted",
          properties: { info: { id: "deleted-session" } as Session },
        },
      });

      // The plugin must release everything it held for that session: nothing of the
      // deleted session's skill payload is retained or served under its id any more.
      expect(await systemPrompt("deleted-session")).not.toContain("<skill_content");
    });

    it("should keep plain #skill snippets working alongside #skill(name)", async () => {
      const ctx = createMockContextWithSnippets();
      const hooks = await SnippetsPlugin(ctx);

      const output = {
        message: { role: "user", content: "Test" } as unknown as UserMessage,
        parts: [{ type: "text", text: "Use #skill and #skill(caveman)" }] as Part[],
      };

      await hooks["chat.message"]?.(
        {
          sessionID: "test-session",
          messageID: "message-1",
        },
        output,
      );

      expect(textOf(output.parts[0])).toBe("Use general skill snippet and ↳ Loaded caveman");
    });

    it("should load skills from snippet-expanded #skill(name) syntax", async () => {
      const ctx = createMockContextWithSnippets();
      const hooks = await SnippetsPlugin(ctx);

      const output = {
        message: { role: "user", content: "Test" } as unknown as UserMessage,
        parts: [{ type: "text", text: "#demo-load Explain arrays." }] as Part[],
      };

      await hooks["chat.message"]?.(
        {
          sessionID: "test-session",
          messageID: "message-1",
        },
        output,
      );

      expect(textOf(output.parts[0])).toBe("Use demo voice. ↳ Loaded caveman Explain arrays.");
      expect((output.parts[0] as Part & { skillLoads?: string[] }).skillLoads?.[0]).toContain(
        '<skill_content name="caveman">',
      );
    });
  });

  describe("experimental inject blocks", () => {
    beforeEach(async () => {
      tempDir = join(import.meta.dir, `.test-inject-blocks-${Date.now()}`);
      projectSnippetDir = join(tempDir, "project", ".opencode", "snippet");
      await mkdir(projectSnippetDir, { recursive: true });

      await writeFile(
        join(projectSnippetDir, "config.jsonc"),
        JSON.stringify({ experimental: { injectBlocks: true } }),
      );
      await writeFile(
        join(projectSnippetDir, "autonomous.md"),
        "autonomously\n<inject>\nHidden autonomous reminder\n</inject>",
      );
    });

    afterEach(async () => {
      await rm(tempDir, { recursive: true, force: true });
    });

    it("should render the visible injected marker at the hidden injection position", async () => {
      const promptCalls: PromptCall[] = [];
      const persistedMessages = [
        {
          info: {
            id: "msg_000000000001zzzzzzzzzzzzzz",
            role: "user",
            sessionID: "test-session",
          } as Message,
          parts: [{ type: "text", text: "First" }] as Part[],
        },
        {
          info: {
            id: "msg_000000000002zzzzzzzzzzzzzz",
            role: "assistant",
            sessionID: "test-session",
          } as Message,
          parts: [{ type: "text", text: "Second" }] as Part[],
        },
        {
          info: { role: "user", sessionID: "test-session" } as Message,
          parts: [{ type: "text", text: "Third" }] as Part[],
        },
        {
          info: { role: "assistant", sessionID: "test-session" } as Message,
          parts: [{ type: "text", text: "Fourth" }] as Part[],
        },
        {
          info: { role: "user", sessionID: "test-session" } as Message,
          parts: [{ type: "text", text: "Fifth" }] as Part[],
        },
      ];
      const ctx = createMockContextWithSnippets(createMockClient(promptCalls, persistedMessages));
      const hooks = await SnippetsPlugin(ctx);

      const chatOutput = {
        message: {
          id: "msg_000000000006zzzzzzzzzzzzzz",
          role: "user",
          content: "Test",
        } as unknown as UserMessage,
        parts: [{ type: "text", text: "Say ok. #autonomous" }] as Part[],
      };

      await hooks["chat.message"]?.(
        {
          sessionID: "test-session",
          messageID: "message-3",
        },
        chatOutput,
      );
      expect(promptCalls).toHaveLength(0);
      await waitForAsyncMarkers();

      const output = {
        messages: [
          ...persistedMessages,
          {
            info: {
              id: "msg_000000000006zzzzzzzzzzzzzz",
              role: "user",
              sessionID: "test-session",
            } as Message,
            parts: chatOutput.parts,
          },
        ],
      };

      await hooks["experimental.chat.messages.transform"]?.({ sessionID: "test-session" }, output);

      expect(output.messages).toHaveLength(7);
      expect(textOf(output.messages[0].parts[0])).toBe("First");
      expect(textOf(output.messages[1].parts[0])).toBe("Hidden autonomous reminder");
      expect((output.messages[1].parts[0] as Part & { ignored?: boolean }).ignored).toBeUndefined();
      expect(textOf(output.messages[6].parts[0])).toBe("Say ok. autonomously");
      expect(promptCalls).toHaveLength(1);
      expect(promptCalls[0].path.id).toBe("test-session");
      expect(promptCalls[0].body.messageID).toBe("msg_000000000001zzzzzzzzzzz001");
      expect(promptCalls[0].body.noReply).toBe(true);
      expect(promptCalls[0].body.parts[0]).toEqual({
        type: "text",
        text: "↳ Injected autonomous",
        ignored: true,
      });
    });

    it("forgets a session's injected reminders once OpenCode deletes that session", async () => {
      const ctx = createMockContextWithSnippets(createMockClient());
      const hooks = await SnippetsPlugin(ctx);
      const userMessage = {
        id: "msg_000000000001zzzzzzzzzzzzzz",
        role: "user",
        sessionID: "deleted-session",
      } as Message;
      const modelSees = async (parts: Part[]) => {
        const output = { messages: [{ info: userMessage, parts }] };
        await hooks["experimental.chat.messages.transform"]?.(
          { sessionID: "deleted-session" },
          output,
        );
        return output.messages.flatMap((message) => message.parts.map(textOf)).join("\n");
      };

      // The user sends a snippet with an inject block in a session.
      const chatOutput = {
        message: { ...userMessage, content: "Test" } as unknown as UserMessage,
        parts: [{ type: "text", text: "Say ok. #autonomous" }] as Part[],
      };
      await hooks["chat.message"]?.(
        { sessionID: "deleted-session", messageID: userMessage.id },
        chatOutput,
      );
      await waitForAsyncMarkers();

      // While the session lives, the model receives the hidden reminder.
      expect(await modelSees(chatOutput.parts)).toContain("Hidden autonomous reminder");

      // OpenCode deletes the session and tells every plugin through the event hook.
      await hooks.event?.({
        event: {
          type: "session.deleted",
          properties: { info: { id: "deleted-session" } as Session },
        },
      });

      // The plugin must release the session's injections: nothing is retained or
      // served under the deleted session's id any more.
      expect(await modelSees(chatOutput.parts)).not.toContain("Hidden autonomous reminder");
    });

    describe("sends no injection markers to a session after OpenCode deletes it", () => {
      const startMarkerSession = async () => {
        await writeFile(
          join(projectSnippetDir, "careful.md"),
          "carefully\n<inject>\nHidden careful reminder\n</inject>",
        );
        const promptCalls: PromptCall[] = [];
        const duringPrompt: Array<() => Promise<void>> = [];
        const client = {
          session: {
            prompt: async (input: PromptCall) => {
              promptCalls.push(input);
              await duringPrompt.shift()?.();
              return { data: undefined };
            },
            messages: async () => ({ data: [] }),
          },
        } as unknown as PluginInput["client"];
        const hooks = await SnippetsPlugin(createMockContextWithSnippets(client));
        const deleteSession = () =>
          hooks.event?.({
            event: {
              type: "session.deleted",
              properties: { info: { id: "deleted-session" } as Session },
            },
          }) ?? Promise.resolve();
        // Two inject snippets in one message make the plugin render two visible markers.
        const sendMessage = () =>
          hooks["chat.message"]?.(
            { sessionID: "deleted-session", messageID: "msg_000000000001zzzzzzzzzzzzzz" },
            {
              message: {
                id: "msg_000000000001zzzzzzzzzzzzzz",
                role: "user",
                content: "Test",
              } as unknown as UserMessage,
              parts: [{ type: "text", text: "Say ok. #autonomous #careful" }] as Part[],
            },
          );
        return { promptCalls, duringPrompt, deleteSession, sendMessage };
      };

      it("when the deletion arrives before the queued marker render starts", async () => {
        const session = await startMarkerSession();

        // The marker render runs after the prompt returns; OpenCode deletes the
        // session in between.
        await session.sendMessage();
        await session.deleteSession();
        await waitForAsyncMarkers();

        // No marker message may be written into the deleted session.
        expect(session.promptCalls).toEqual([]);
      });

      it("when the deletion arrives while the marker render is sending", async () => {
        const session = await startMarkerSession();

        // OpenCode deletes the session while the plugin writes the first marker.
        session.duringPrompt.push(session.deleteSession);
        await session.sendMessage();
        await waitForAsyncMarkers();

        // The in-flight marker was already on its way; the plugin must stop there
        // and send nothing more to the deleted session.
        expect(session.promptCalls.map((call) => call.body.parts[0].text)).toEqual([
          "↳ Injected autonomous",
        ]);
      });
    });

    it("should move the visible injected marker when the configured recency position changes", async () => {
      await writeFile(
        join(projectSnippetDir, "config.jsonc"),
        JSON.stringify({ experimental: { injectBlocks: true }, injectRecencyMessages: 3 }),
      );

      const originalFetch = globalThis.fetch;
      const deletedUrls: string[] = [];
      const mockFetch = async (input: RequestInfo | URL, init?: RequestInit) => {
        if (init?.method === "DELETE") {
          deletedUrls.push(String(input));
        }
        return new Response(null, { status: 200 });
      };
      globalThis.fetch = mockFetch as typeof fetch;

      try {
        const promptCalls: PromptCall[] = [];
        const persistedMessages: Array<{ info: Message; parts: Part[] }> = [
          {
            info: {
              id: "msg_000000000001zzzzzzzzzzzzzz",
              role: "user",
              sessionID: "test-session",
            } as Message,
            parts: [{ type: "text", text: "First" }] as Part[],
          },
          {
            info: {
              id: "msg_000000000002zzzzzzzzzzzzzz",
              role: "assistant",
              sessionID: "test-session",
            } as Message,
            parts: [{ type: "text", text: "Second" }] as Part[],
          },
          {
            info: {
              id: "msg_000000000003zzzzzzzzzzzzzz",
              role: "user",
              sessionID: "test-session",
            } as Message,
            parts: [{ type: "text", text: "Third" }] as Part[],
          },
          {
            info: {
              id: "msg_000000000004zzzzzzzzzzzzzz",
              role: "assistant",
              sessionID: "test-session",
            } as Message,
            parts: [{ type: "text", text: "Fourth" }] as Part[],
          },
          {
            info: {
              id: "msg_000000000005zzzzzzzzzzzzzz",
              role: "user",
              sessionID: "test-session",
            } as Message,
            parts: [{ type: "text", text: "Fifth" }] as Part[],
          },
        ];
        const ctx = createMockContextWithSnippets(createMockClient(promptCalls, persistedMessages));
        const hooks = await SnippetsPlugin(ctx);

        const firstOutput = {
          message: {
            id: "msg_000000000006zzzzzzzzzzzzzz",
            role: "user",
            content: "Test",
          } as unknown as UserMessage,
          parts: [{ type: "text", text: "Say ok. #autonomous" }] as Part[],
        };

        await hooks["chat.message"]?.(
          {
            sessionID: "test-session",
            messageID: "msg_000000000006zzzzzzzzzzzzzz",
          },
          firstOutput,
        );
        await waitForAsyncMarkers();

        expect(promptCalls[0].body.messageID).toBe("msg_000000000003zzzzzzzzzzz001");

        persistedMessages.push(
          {
            info: {
              id: "msg_000000000003zzzzzzzzzzz001",
              role: "user",
              sessionID: "test-session",
            } as Message,
            parts: [{ type: "text", text: "↳ Injected autonomous", ignored: true }] as Part[],
          },
          {
            info: {
              id: "msg_000000000006zzzzzzzzzzzzzz",
              role: "user",
              sessionID: "test-session",
            } as Message,
            parts: firstOutput.parts,
          },
          {
            info: {
              id: "msg_000000000007zzzzzzzzzzzzzz",
              role: "assistant",
              sessionID: "test-session",
            } as Message,
            parts: [{ type: "text", text: "Sixth" }] as Part[],
          },
          {
            info: {
              id: "msg_000000000008zzzzzzzzzzzzzz",
              role: "user",
              sessionID: "test-session",
            } as Message,
            parts: [{ type: "text", text: "Seventh" }] as Part[],
          },
          {
            info: {
              id: "msg_000000000009zzzzzzzzzzzzzz",
              role: "assistant",
              sessionID: "test-session",
            } as Message,
            parts: [{ type: "text", text: "Eighth" }] as Part[],
          },
        );

        await hooks["chat.message"]?.(
          {
            sessionID: "test-session",
            messageID: "msg_00000000000azzzzzzzzzzzzzz",
          },
          {
            message: {
              id: "msg_00000000000azzzzzzzzzzzzzz",
              role: "user",
              content: "Test",
            } as unknown as UserMessage,
            parts: [{ type: "text", text: "Continue" }] as Part[],
          },
        );
        await waitForAsyncMarkers();

        expect(promptCalls).toHaveLength(2);
        expect(promptCalls[1].body.messageID).toBe("msg_000000000007zzzzzzzzzzz001");
        expect(deletedUrls[0]).toContain("msg_000000000003zzzzzzzzzzz001");
      } finally {
        globalThis.fetch = originalFetch;
      }
    });

    it("should not create a duplicate marker when stale marker deletion fails", async () => {
      await writeFile(
        join(projectSnippetDir, "config.jsonc"),
        JSON.stringify({ experimental: { injectBlocks: true }, injectRecencyMessages: 3 }),
      );

      const originalFetch = globalThis.fetch;
      const deletedUrls: string[] = [];
      const mockFetch = async (input: RequestInfo | URL, init?: RequestInit) => {
        if (init?.method === "DELETE") {
          deletedUrls.push(String(input));
        }
        return new Response(null, { status: 500 });
      };
      globalThis.fetch = mockFetch as typeof fetch;

      try {
        const promptCalls: PromptCall[] = [];
        const persistedMessages: Array<{ info: Message; parts: Part[] }> = [
          {
            info: { id: "msg_000000000001zzzzzzzzzzzzzz", role: "user" } as Message,
            parts: [{ type: "text", text: "First" }] as Part[],
          },
          {
            info: { id: "msg_000000000002zzzzzzzzzzzzzz", role: "assistant" } as Message,
            parts: [{ type: "text", text: "Second" }] as Part[],
          },
          {
            info: { id: "msg_000000000003zzzzzzzzzzzzzz", role: "user" } as Message,
            parts: [{ type: "text", text: "Third" }] as Part[],
          },
          {
            info: { id: "msg_000000000004zzzzzzzzzzzzzz", role: "assistant" } as Message,
            parts: [{ type: "text", text: "Fourth" }] as Part[],
          },
          {
            info: { id: "msg_000000000005zzzzzzzzzzzzzz", role: "user" } as Message,
            parts: [{ type: "text", text: "Fifth" }] as Part[],
          },
        ];
        const ctx = createMockContextWithSnippets(createMockClient(promptCalls, persistedMessages));
        const hooks = await SnippetsPlugin(ctx);

        const firstOutput = {
          message: { id: "msg_000000000006zzzzzzzzzzzzzz", role: "user" } as UserMessage,
          parts: [{ type: "text", text: "Say ok. #autonomous" }] as Part[],
        };

        await hooks["chat.message"]?.({ sessionID: "test-session" }, firstOutput);
        await waitForAsyncMarkers();

        expect(promptCalls).toHaveLength(1);
        expect(promptCalls[0].body.messageID).toBe("msg_000000000003zzzzzzzzzzz001");

        persistedMessages.push(
          {
            info: { id: "msg_000000000003zzzzzzzzzzz001", role: "user" } as Message,
            parts: [{ type: "text", text: "↳ Injected autonomous", ignored: true }] as Part[],
          },
          {
            info: { id: "msg_000000000006zzzzzzzzzzzzzz", role: "user" } as Message,
            parts: firstOutput.parts,
          },
          {
            info: { id: "msg_000000000007zzzzzzzzzzzzzz", role: "assistant" } as Message,
            parts: [{ type: "text", text: "Sixth" }] as Part[],
          },
          {
            info: { id: "msg_000000000008zzzzzzzzzzzzzz", role: "user" } as Message,
            parts: [{ type: "text", text: "Seventh" }] as Part[],
          },
          {
            info: { id: "msg_000000000009zzzzzzzzzzzzzz", role: "assistant" } as Message,
            parts: [{ type: "text", text: "Eighth" }] as Part[],
          },
        );

        await hooks["chat.message"]?.(
          { sessionID: "test-session" },
          {
            message: { id: "msg_00000000000azzzzzzzzzzzzzz", role: "user" } as UserMessage,
            parts: [{ type: "text", text: "Continue" }] as Part[],
          },
        );
        await waitForAsyncMarkers();

        expect(deletedUrls[0]).toContain("msg_000000000003zzzzzzzzzzz001");
        expect(promptCalls).toHaveLength(1);
      } finally {
        globalThis.fetch = originalFetch;
      }
    });

    it("should delete stale marker parts before moving the visible marker", async () => {
      await writeFile(
        join(projectSnippetDir, "config.jsonc"),
        JSON.stringify({ experimental: { injectBlocks: true }, injectRecencyMessages: 3 }),
      );

      const promptCalls: PromptCall[] = [];
      const deleteCalls: DeleteCall[] = [];
      const persistedMessages: Array<{ info: Message; parts: Part[] }> = [
        {
          info: { id: "msg_000000000001zzzzzzzzzzzzzz", role: "user" } as Message,
          parts: [{ type: "text", text: "First" }] as Part[],
        },
        {
          info: { id: "msg_000000000002zzzzzzzzzzzzzz", role: "assistant" } as Message,
          parts: [{ type: "text", text: "Second" }] as Part[],
        },
        {
          info: { id: "msg_000000000003zzzzzzzzzzzzzz", role: "user" } as Message,
          parts: [{ type: "text", text: "Third" }] as Part[],
        },
        {
          info: { id: "msg_000000000004zzzzzzzzzzzzzz", role: "assistant" } as Message,
          parts: [{ type: "text", text: "Fourth" }] as Part[],
        },
        {
          info: { id: "msg_000000000005zzzzzzzzzzzzzz", role: "user" } as Message,
          parts: [{ type: "text", text: "Fifth" }] as Part[],
        },
      ];
      const client = createMockClient(promptCalls, persistedMessages);
      (
        client.session as unknown as {
          _client: { delete: (input: DeleteCall) => Promise<{ data: true }> };
        }
      )._client = {
        delete: async (input) => {
          deleteCalls.push(input);
          return { data: true };
        },
      };
      const ctx = createMockContextWithSnippets(client);
      const hooks = await SnippetsPlugin(ctx);

      const firstOutput = {
        message: { id: "msg_000000000006zzzzzzzzzzzzzz", role: "user" } as UserMessage,
        parts: [{ type: "text", text: "Say ok. #autonomous" }] as Part[],
      };

      await hooks["chat.message"]?.({ sessionID: "test-session" }, firstOutput);
      await waitForAsyncMarkers();

      const oldMarkerId = "msg_000000000003zzzzzzzzzzz001";
      expect(promptCalls).toHaveLength(1);
      expect(promptCalls[0].body.messageID).toBe(oldMarkerId);

      persistedMessages.push(
        {
          info: { id: oldMarkerId, role: "user" } as Message,
          parts: [
            {
              id: "prt_marker_text",
              messageID: oldMarkerId,
              type: "text",
              text: "↳ Injected autonomous",
              ignored: true,
            },
          ] as Part[],
        },
        {
          info: { id: "msg_000000000006zzzzzzzzzzzzzz", role: "user" } as Message,
          parts: firstOutput.parts,
        },
        {
          info: { id: "msg_000000000007zzzzzzzzzzzzzz", role: "assistant" } as Message,
          parts: [{ type: "text", text: "Sixth" }] as Part[],
        },
        {
          info: { id: "msg_000000000008zzzzzzzzzzzzzz", role: "user" } as Message,
          parts: [{ type: "text", text: "Seventh" }] as Part[],
        },
        {
          info: { id: "msg_000000000009zzzzzzzzzzzzzz", role: "assistant" } as Message,
          parts: [{ type: "text", text: "Eighth" }] as Part[],
        },
      );

      await hooks["chat.message"]?.(
        { sessionID: "test-session" },
        {
          message: { id: "msg_00000000000azzzzzzzzzzzzzz", role: "user" } as UserMessage,
          parts: [{ type: "text", text: "Continue" }] as Part[],
        },
      );
      await waitForAsyncMarkers();

      expect(deleteCalls).toEqual([
        {
          url: "/session/{id}/message/{messageID}/part/{partID}",
          path: { id: "test-session", messageID: oldMarkerId, partID: "prt_marker_text" },
        },
        {
          url: "/session/{id}/message/{messageID}",
          path: { id: "test-session", messageID: oldMarkerId },
        },
      ]);
      expect(promptCalls).toHaveLength(2);
      expect(promptCalls[1].body.messageID).toBe("msg_000000000007zzzzzzzzzzz001");
    });
  });

  describe("tool.execute.after hook with actual snippets", () => {
    /** Type for tool.execute.after hook input */
    type ToolExecuteInput = {
      tool: string;
      sessionID: string;
      callID: string;
      args: unknown;
    };

    /** Type for tool.execute.after hook output */
    type ToolExecuteOutput = {
      title: string;
      output: string;
      metadata: unknown;
    };

    beforeEach(async () => {
      // Create temp directory structure
      tempDir = join(import.meta.dir, `.test-snippets-tool-${Date.now()}`);
      projectSnippetDir = join(tempDir, "project", ".opencode", "snippet");
      await mkdir(projectSnippetDir, { recursive: true });

      // Create test snippet
      await writeFile(
        join(projectSnippetDir, "skill-helper.md"),
        "This is additional context from a snippet.",
      );
    });

    afterEach(async () => {
      await rm(tempDir, { recursive: true, force: true });
    });

    it("should expand hashtags in skill tool output", async () => {
      const ctx = createMockContextWithSnippets();
      const hooks = await SnippetsPlugin(ctx);

      const input: ToolExecuteInput = {
        tool: "skill",
        sessionID: "test-session",
        callID: "call-123",
        args: {},
      };

      const output: ToolExecuteOutput = {
        title: "Skill Loaded",
        output: "Skill content with #skill-helper for extra help",
        metadata: {},
      };

      await hooks["tool.execute.after"]?.(input, output);

      // Snippet should be expanded in skill output
      expect(output.output).toBe(
        "Skill content with This is additional context from a snippet. for extra help",
      );
    });

    it("should not process non-skill tools", async () => {
      const ctx = createMockContextWithSnippets();
      const hooks = await SnippetsPlugin(ctx);

      const input: ToolExecuteInput = {
        tool: "bash",
        sessionID: "test-session",
        callID: "call-123",
        args: {},
      };

      const originalOutput = "Command output with #skill-helper";
      const output: ToolExecuteOutput = {
        title: "Bash Result",
        output: originalOutput,
        metadata: {},
      };

      await hooks["tool.execute.after"]?.(input, output);

      // Should not modify non-skill tool output
      expect(output.output).toBe(originalOutput);
    });

    it("should handle empty skill output", async () => {
      const ctx = createMockContextWithSnippets();
      const hooks = await SnippetsPlugin(ctx);

      const input: ToolExecuteInput = {
        tool: "skill",
        sessionID: "test-session",
        callID: "call-123",
        args: {},
      };

      const output: ToolExecuteOutput = {
        title: "Skill Loaded",
        output: "",
        metadata: {},
      };

      await hooks["tool.execute.after"]?.(input, output);

      // Should handle gracefully
      expect(output.output).toBe("");
    });

    it("preserves non-string skill output and tool metadata", async () => {
      const ctx = createMockContextWithSnippets();
      const hooks = await SnippetsPlugin(ctx);
      const hook = hooks["tool.execute.after"];
      if (!hook) throw new Error("Missing skill output hook");

      const input: ToolExecuteInput = {
        tool: "skill",
        sessionID: "test-session",
        callID: "call-123",
        args: {},
      };

      const value = { data: "object output" };
      const output: ToolExecuteOutput = {
        title: "Skill Loaded",
        output: value as unknown as string,
        metadata: { source: "native tool" },
      };

      await hook(input, output);
      expect(output).toEqual({
        title: "Skill Loaded",
        output: value,
        metadata: { source: "native tool" },
      });
    });
  });

  describe("config hook", () => {
    it("should register /snippets commands", async () => {
      const ctx = createMockContext();
      const hooks = await SnippetsPlugin(ctx);

      const config: Partial<Config> = {};
      await hooks.config?.(config as Config);

      expect(config.command).toBeDefined();
      expect(config.command?.snippets).toBeDefined();
      expect(config.command?.snippets?.description).toContain("snippet");
      expect(config.command?.["snippets:reload"]).toBeDefined();
    });

    it("should reload snippets from disk with /snippets:reload", async () => {
      tempDir = join(import.meta.dir, `.test-snippets-reload-${Date.now()}`);
      projectSnippetDir = join(tempDir, "project", ".opencode", "snippet");
      await mkdir(projectSnippetDir, { recursive: true });
      await writeFile(join(projectSnippetDir, "greeting.md"), "hello");

      const promptCalls: Array<{
        path: { id: string };
        body: { noReply: boolean; parts: Part[] };
      }> = [];
      const ctx = createMockContextWithSnippets();
      ctx.client = {
        session: {
          prompt: async (input) => {
            promptCalls.push(
              input as { path: { id: string }; body: { noReply: boolean; parts: Part[] } },
            );
          },
        },
      } as unknown as PluginInput["client"];

      const hooks = await SnippetsPlugin(ctx);
      const run = hooks["command.execute.before"];
      expect(run).toBeDefined();
      const commandOutput = {
        parts: [{ type: "text", text: "/snippets:reload" } as unknown as Part],
      } as { parts: Part[] };

      await writeFile(join(projectSnippetDir, "new-one.md"), "fresh");

      await expect(
        run?.(
          { command: "snippets:reload", sessionID: "test-session", arguments: "" },
          commandOutput,
        ),
      ).rejects.toThrow("__SNIPPETS_COMMAND_HANDLED__");

      expect(commandOutput.parts).toEqual([]);
      expect(promptCalls).toHaveLength(0);

      const userMessage = {
        role: "user",
        content: "Test message",
      } as unknown as UserMessage;

      const output = {
        message: userMessage,
        parts: [{ type: "text", text: "Use #new-one now" }] as Part[],
      };

      await hooks["chat.message"]?.(
        {
          sessionID: "test-session",
        },
        output,
      );

      expect(textOf(output.parts[0])).toBe("Use fresh now");

      await rm(tempDir, { recursive: true, force: true });
    });

    it("keeps the previously loaded snippets working in every session when a reload fails", async () => {
      tempDir = join(import.meta.dir, `.test-snippets-failed-reload-${crypto.randomUUID()}`);
      projectSnippetDir = join(tempDir, "project", ".opencode", "snippet");
      await mkdir(projectSnippetDir, { recursive: true });
      await writeFile(join(projectSnippetDir, "greeting.md"), "hello");

      try {
        const hooks = await SnippetsPlugin(createMockContextWithSnippets());
        const send = async (sessionID: string, text: string) => {
          const output = {
            message: { role: "user", content: text } as unknown as UserMessage,
            parts: [{ type: "text", text }] as Part[],
          };
          await hooks["chat.message"]?.({ sessionID }, output);
          return textOf(output.parts[0]);
        };

        // Baseline: the snippet expands before anything goes wrong.
        expect(await send("first-session", "Say #greeting")).toBe("Say hello");

        // The user moves the project snippets elsewhere and links them back. The plugin
        // refuses a symlinked project snippet directory, so the next reload cannot succeed.
        const moved = join(tempDir, "project", "shared-snippets");
        await rename(projectSnippetDir, moved);
        await symlink(moved, projectSnippetDir);

        // The user is told the reload failed and why.
        await expect(
          hooks["command.execute.before"]?.(
            { command: "snippets:reload", sessionID: "first-session", arguments: "" },
            { parts: [] },
          ),
        ).rejects.toThrow("must not be a symbolic link");

        // The failed reload must not take away snippets that already worked, neither in the
        // session that ran the reload nor in any other session served by the same plugin.
        expect(await send("first-session", "Say #greeting")).toBe("Say hello");
        expect(await send("second-session", "Say #greeting")).toBe("Say hello");
      } finally {
        await rm(tempDir, { recursive: true, force: true });
      }
    });
  });
});

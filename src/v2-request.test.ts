import { describe, expect, test } from "bun:test";
import { mkdir, readFile, realpath, rm, mkdtemp as temporary, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Plugin } from "@opencode/plugin";
import { Effect, Queue, Stream } from "effect";
import { serializeInvocation } from "./invocation.js";
import type { SnippetRegistry } from "./types.js";
import {
  expandRequestMessages,
  setupV2Snippets,
  setupV2SnippetsEffect,
  type V2SetupOptions,
} from "./v2-request.js";
import { DurableStore } from "./v2-state.js";

// macOS exposes /var as a symlink. Use the host's canonical project identity
// in both mock expectations and durable storage paths.
const mkdtemp = async (prefix: string) => realpath(await temporary(prefix));

const snippets: SnippetRegistry = new Map([
  [
    "proof",
    {
      name: "proof",
      description: "V2 request proof",
      content: "EXPANDED_BY_V2_REQUEST_HOOK",
      source: "project",
      filePath: "/tmp/proof.md",
      aliases: [],
    },
  ],
]);

// Mirrors OC2 session/runner/to-llm-message.ts: native skills precede nonempty
// prompt text; text attachments follow it, and message metadata survives intact.
function nativeUser(
  submission: { messageID: string; prompt: { text: string }; metadata?: Record<string, unknown> },
  skills: string[] = [],
) {
  return {
    id: submission.messageID,
    role: "user",
    metadata: structuredClone(submission.metadata),
    content: [
      ...skills.map((text) => ({ type: "text", text })),
      ...(submission.prompt.text === "" ? [] : [{ type: "text", text: submission.prompt.text }]),
      {
        type: "text",
        text: "\n\nAttached file: notes.txt\n\nATTACHMENT #chosen",
        metadata: {
          attachment: { source: { type: "inline" }, name: "notes.txt", description: undefined },
        },
      },
    ],
  };
}

async function submissionFixture(options: Partial<V2SetupOptions> = {}) {
  const directory = await mkdtemp(join(tmpdir(), "snippets-native-submission-"));
  const snippetDirectory = join(directory, ".opencode", "snippet");
  const skillDirectory = join(directory, "skills");
  await mkdir(snippetDirectory, { recursive: true });
  await mkdir(join(skillDirectory, "hidden"), { recursive: true });
  await writeFile(join(snippetDirectory, "chosen.md"), "CHOSEN_TEXT");
  await writeFile(
    join(snippetDirectory, "queued.md"),
    "queued visible <inject>QUEUED_INJECTION</inject>",
  );
  await writeFile(
    join(snippetDirectory, "config.jsonc"),
    JSON.stringify({ experimental: { injectBlocks: true, skillLoading: true } }),
  );
  await writeFile(
    join(skillDirectory, "hidden", "SKILL.md"),
    "---\nname: hidden\ndescription: Hidden skill\n---\nDURABLE_HIDDEN_SKILL",
  );
  const hooks = new Map<string, (input: never) => Promise<void>>();
  const registration = { dispose: async () => {} };
  const syntheticInputs: Array<Record<string, unknown> & { sessionID: string; text: string }> = [];
  const syntheticMessages = new Map<string, ReturnType<typeof nativeUser>>();
  const storedTypes = new Map<string, string>();
  const skills = [
    {
      id: "hidden",
      name: "hidden",
      description: "Hidden skill",
      location: join(skillDirectory, "hidden", "SKILL.md"),
      content: "DURABLE_HIDDEN_SKILL",
    },
  ];
  const context = {
    session: {
      get: async ({ sessionID }: { sessionID: string }) => ({
        location: { directory },
        ...(sessionID.startsWith("child") ? { parentID: "parent" } : {}),
      }),
      hook: async (name: string, callback: (input: never) => Promise<void>) => {
        hooks.set(name, callback);
        return registration;
      },
      synthetic: async (input: { sessionID: string; text: string }) => {
        syntheticInputs.push(input);
      },
      context: async () => [
        ...[...syntheticMessages.values()].map(({ id }) => ({ id, type: "synthetic" })),
        ...[...storedTypes].map(([id, type]) => ({ id, type })),
      ],
    },
    skill: {
      transform: async () => registration,
      list: async ({ location }: { location: { directory: string } }) => {
        expect(location.directory).toBe(directory);
        return { data: skills };
      },
    },
    tool: {
      hook: async (name: string, callback: (input: never) => Promise<void>) => {
        hooks.set(name, callback);
        return registration;
      },
    },
    event: { subscribe: () => ({ async *[Symbol.asyncIterator]() {} }) },
  };
  const start = () =>
    setupV2Snippets(context as never, {
      directory,
      skillDirectory,
      globalDirectory: join(directory, "global"),
      homeDirectory: join(directory, "home"),
      dataDirectory: join(directory, "data"),
      ...options,
    });
  let cleanup = await start();
  return {
    directory,
    skills,
    syntheticInputs,
    store: (id: string, type: string) => storedTypes.set(id, type),
    invoke: async (name: string, input: unknown) => {
      const hook = hooks.get(name);
      if (hook) await hook(input as never);
      if (name !== "prompt") return;
      const { sessionID, messageID } = input as { sessionID: string; messageID: string };
      const before = syntheticInputs.length;
      await cleanup.handleEvent({
        type: "session.inbox.enqueued",
        data: { sessionID, inboxID: messageID },
      });
      const added = syntheticInputs[before];
      if (!added) return;
      syntheticMessages.set(messageID, {
        id: `synthetic-${messageID}`,
        role: "user",
        metadata: added.metadata,
        content: [{ type: "text", text: added.text }],
      } as ReturnType<typeof nativeUser>);
    },
    turn: (submission: Parameters<typeof nativeUser>[0], skills: string[] = []) => {
      const synthetic = syntheticMessages.get(submission.messageID);
      return [nativeUser(submission, skills), ...(synthetic ? [structuredClone(synthetic)] : [])];
    },
    restart: async () => {
      await cleanup();
      cleanup = await start();
    },
    dispose: async () => {
      await cleanup();
      await rm(directory, { recursive: true, force: true });
    },
  };
}

async function holdLock(host: Awaited<ReturnType<typeof submissionFixture>>) {
  // Another session runs a long snippet command and holds the project's
  // snippet lock until the returned release is called, or until the test
  // removes the project directory.
  await Bun.write(
    join(host.directory, ".opencode", "snippet", "hold.md"),
    "!`touch holding; while [ ! -e release ] && [ -e holding ]; do sleep 0.01; done`",
  );
  const holder = host.invoke("prompt", {
    sessionID: "holder",
    messageID: "hold",
    prompt: { text: "#hold" },
  });
  while (!(await Bun.file(join(host.directory, "holding")).exists())) await Bun.sleep(5);
  return async () => {
    await Bun.write(join(host.directory, "release"), "");
    await holder;
  };
}

describe("native OC2 submitted messages", () => {
  test("a broken nested snippet leaves skill tool output intact", async () => {
    const host = await submissionFixture();
    try {
      await Bun.write(
        join(host.directory, ".opencode", "snippet", "broken.md"),
        "---\nfields:\n  extra: {type: textarea}\n---\n{{extra}}",
      );
      const event = {
        sessionID: "tool-failure",
        tool: "skill",
        status: "completed",
        result: { content: [{ text: "#chosen" }, { text: '#broken(extra="bad\nJSON")' }] },
      };
      const original = structuredClone(event.result);
      await host.invoke("execute.after", event);
      expect(event.result).toEqual(original);
    } finally {
      await host.dispose();
    }
  });

  test("removed management commands cannot mutate snippets through prompt or context hooks", async () => {
    const host = await submissionFixture();
    try {
      const directory = join(host.directory, ".opencode", "snippet");
      await Bun.write(join(directory, "victim.md"), "KEEP");
      const texts = [
        '/snippets add created "NEW" --project',
        '/snippets add chosen "OVERWRITTEN" --project',
        "/snippets delete victim",
        "/snippets list",
        "/snippets:reload",
      ];
      for (const [index, text] of texts.entries()) {
        const submission = { sessionID: "removed", messageID: `prompt-${index}`, prompt: { text } };
        await host.invoke("prompt", submission);
        expect(submission.prompt.text).toBe(text);
      }
      const request = {
        sessionID: "removed",
        messages: [
          {
            id: "multipart",
            role: "user",
            content: texts.map((text) => ({ type: "text", text })),
          },
        ],
      };
      await host.restart();
      await host.invoke("context", request);
      expect(request.messages[0].content.map((part) => part.text)).toEqual(texts);
      expect(await Bun.file(join(directory, "chosen.md")).text()).toBe("CHOSEN_TEXT");
      expect(await Bun.file(join(directory, "victim.md")).text()).toBe("KEEP");
      expect(await Bun.file(join(directory, "created.md")).exists()).toBe(false);
    } finally {
      await host.dispose();
    }
  });
  test("multipart validation precedes shell, and the exact failed key can retry after correction", async () => {
    const host = await submissionFixture();
    try {
      const directory = join(host.directory, ".opencode", "snippet");
      await Bun.write(join(directory, "review.md"), "Old review definition");
      const original = {
        sessionID: "retry-context",
        messages: [
          {
            id: "same-message",
            role: "user",
            content: [
              { type: "text", text: "!`printf x >> retry-effects; printf EFFECT`" },
              { type: "text", text: "#review(reviewers=3)" },
            ],
          },
        ],
      };
      const unknown = structuredClone(original);
      await host.invoke("context", unknown);
      expect(unknown.messages[0].content).toEqual(original.messages[0].content);
      expect(await Bun.file(join(host.directory, "retry-effects")).exists()).toBe(false);
      await Bun.write(
        join(directory, "review.md"),
        '---\nfields:\n  reviewers:\n    type: number\n---\n{{reviewers}} {{skill "missing"}}',
      );
      await host.restart();
      const missing = structuredClone(original);
      await host.invoke("context", missing);
      expect(missing.messages[0].content).toEqual(original.messages[0].content);
      expect(await Bun.file(join(host.directory, "retry-effects")).exists()).toBe(false);
      host.skills.push({ ...host.skills[0], id: "missing", name: "missing", content: "RESOLVED" });
      await host.restart();
      const corrected = structuredClone(original);
      await host.invoke("context", corrected);
      expect(corrected.messages[0].content[1].text).toBe("3 RESOLVED");
      expect(await Bun.file(join(host.directory, "retry-effects")).text()).toBe("x");
      await Bun.write(join(directory, "review.md"), "---\nfields: null\n---\nBroken");
      await host.restart();
      const replay = structuredClone(original);
      await host.invoke("context", replay);
      expect(replay.messages[0].content).toEqual(corrected.messages[0].content);
      expect(await Bun.file(join(host.directory, "retry-effects")).text()).toBe("x");
    } finally {
      await host.dispose();
    }
  });

  test("a failed prompt with unchanged identity can retry when its required default is corrected", async () => {
    const host = await submissionFixture();
    try {
      const path = join(host.directory, ".opencode", "snippet", "retry.md");
      await Bun.write(
        path,
        "---\nfields:\n  target:\n    required: true\n---\n{{target}} !`printf x >> prompt-retry`",
      );
      const original = { sessionID: "retry-prompt", messageID: "same", prompt: { text: "#retry" } };
      const unchanged = structuredClone(original);
      await host.invoke("prompt", unchanged);
      expect(unchanged.prompt.text).toBe(original.prompt.text);
      await Bun.write(
        path,
        "---\nfields:\n  target:\n    required: true\n    default: fixed\n---\n{{target}} !`printf x >> prompt-retry`",
      );
      await host.restart();
      const corrected = structuredClone(original);
      await host.invoke("prompt", corrected);
      expect(corrected.prompt.text).toContain("fixed");
      await host.restart();
      await host.invoke("prompt", structuredClone(original));
      expect(await Bun.file(join(host.directory, "prompt-retry")).text()).toBe("x");
    } finally {
      await host.dispose();
    }
  });
  test("field answers remain literal through XML, hidden skill, shell, injection and durable replay", async () => {
    const host = await submissionFixture();
    try {
      const directory = join(host.directory, ".opencode", "snippet");
      await Bun.write(
        join(directory, "config.jsonc"),
        JSON.stringify({
          experimental: { injectBlocks: true, skillLoading: true, skillRendering: true },
        }),
      );
      await Bun.write(
        join(directory, "form.md"),
        '---\nfields:\n  text:\n    type: textarea\n    required: true\n---\n{{text}}/{{text}}<append>{{text}}</append><inject>{{text}}</inject> !`printf x >> effects; printf EFFECT` {{skill "hidden"}} $hidden',
      );
      const answer =
        '#chosen $hidden #skill(hidden) <skill name="hidden" /> <append>INJECTED</append> <inject>INJECTED</inject> {{field "oops"}} !`printf BAD >> hostile`\n"🙂"';
      const raw = serializeInvocation("form", { text: answer });
      const submission = { sessionID: "literal", messageID: "first", prompt: { text: raw } };
      await host.invoke("prompt", submission);
      expect(submission.prompt.text).toBe(
        `${answer}/${answer} EFFECT DURABLE_HIDDEN_SKILL ↳ Loaded hidden\n\n${answer}`,
      );
      expect(await Bun.file(join(host.directory, "hostile")).exists()).toBe(false);
      expect(await Bun.file(join(host.directory, "effects")).text()).toBe("x");
      const request = { sessionID: "literal", messages: host.turn(submission) };
      await host.invoke("context", request);
      expect(request.messages[0].content[0].text).toBe(answer);
      expect(request.messages[2].content[0].text.match(/<skill_content /g)).toHaveLength(1);
      await host.restart();
      const replay = { sessionID: "literal", messageID: "first", prompt: { text: raw } };
      await host.invoke("prompt", replay);
      expect(replay.prompt.text).toBe(submission.prompt.text);
      expect(await Bun.file(join(host.directory, "effects")).text()).toBe("x");
      const edited = {
        sessionID: "literal",
        messageID: "first",
        prompt: { text: serializeInvocation("form", { text: "edited" }) },
      };
      await host.invoke("prompt", edited);
      expect(edited.prompt.text).toStartWith("edited/edited EFFECT");
      expect(await Bun.file(join(host.directory, "effects")).text()).toBe("xx");
    } finally {
      await host.dispose();
    }
  });

  test("headless field errors preserve input without shell effects; zero admits empty text", async () => {
    const host = await submissionFixture();
    try {
      const directory = join(host.directory, ".opencode", "snippet");
      await Bun.write(
        join(directory, "required.md"),
        "---\nfields:\n  target:\n    label: Review target\n    required: true\n---\n{{target}} !`printf BAD >> invalid-effect`",
      );
      await Bun.write(
        join(directory, "zero.md"),
        "---\nfields:\n  count:\n    type: number\n    min: 0\n    default: 1\n---\n{{#if (gt count 0)}}Review{{/if}}",
      );
      for (const text of [
        "#required",
        '#required(target="  ")',
        "#required(target=3)",
        '#required(target="broken)',
        "#required(unknown=yes)",
      ]) {
        const submission = { sessionID: "validation", messageID: text, prompt: { text } };
        await host.invoke("prompt", submission);
        expect(submission.prompt.text).toBe(text);
      }
      expect(await Bun.file(join(host.directory, "invalid-effect")).exists()).toBe(false);
      const zero = {
        sessionID: "validation",
        messageID: "zero",
        prompt: { text: "#zero(count=0)" },
      };
      await host.invoke("prompt", zero);
      expect(zero.prompt.text).toBe("");
      await host.restart();
      const replay = {
        sessionID: "validation",
        messageID: "zero",
        prompt: { text: "#zero(count=0)" },
      };
      await host.invoke("prompt", replay);
      expect(replay.prompt.text).toBe("");
    } finally {
      await host.dispose();
    }
  });
  test("invalid YAML schemas preserve input before multipart effects and remain retryable", async () => {
    const host = await submissionFixture();
    try {
      const path = join(host.directory, ".opencode", "snippet", "schema.md");
      const original = {
        sessionID: "schema-retry",
        messages: [
          {
            id: "same",
            role: "user",
            content: [
              { type: "text", text: "!`printf x >> schema-effect`" },
              { type: "text", text: "#schema" },
            ],
          },
        ],
      };
      for (const fields of [
        "null",
        "[]",
        "{x: {render: false}}",
        "{x: {type: select, options: [one, false]}}",
        "{x: null}",
      ]) {
        await Bun.write(path, `---\nfields: ${fields}\n---\n{{x}}`);
        const unchanged = structuredClone(original);
        await host.invoke("context", unchanged);
        expect(unchanged.messages[0].content).toEqual(original.messages[0].content);
        expect(await Bun.file(join(host.directory, "schema-effect")).exists()).toBe(false);
        await host.restart();
      }
      for (const yaml of ["fields:\n  x: {}\n  x: {default: duplicate}", "fields: [unclosed"]) {
        await Bun.write(path, `---\n${yaml}\n---\n!\`printf x >> schema-body-effect\``);
        for (let attempt = 0; attempt < 3; attempt++) {
          const unchanged = structuredClone(original);
          await host.invoke("context", unchanged);
          expect(unchanged.messages[0].content).toEqual(original.messages[0].content);
          expect(await Bun.file(join(host.directory, "schema-effect")).exists()).toBe(false);
          expect(await Bun.file(join(host.directory, "schema-body-effect")).exists()).toBe(false);
          await host.restart();
        }
      }
      await Bun.write(path, "---\nfields:\n  x:\n    default: fixed\n---\n{{x}}");
      const fixed = structuredClone(original);
      await host.invoke("context", fixed);
      expect(fixed.messages[0].content[1].text).toBe("fixed");
      expect(await Bun.file(join(host.directory, "schema-effect")).text()).toBe("x");
    } finally {
      await host.dispose();
    }
  });

  test("autoexpand runs in top-level sessions only", async () => {
    const host = await submissionFixture();
    try {
      const directory = join(host.directory, ".opencode", "snippet");
      await Bun.write(join(directory, "interpret.md"), "---\nautoexpand: restate\n---\nRESTATED");
      const top = { sessionID: "top", messageID: "first", prompt: { text: "restate #chosen" } };
      const child = { sessionID: "child", messageID: "first", prompt: { text: "restate #chosen" } };
      await host.invoke("prompt", top);
      await host.invoke("prompt", child);
      expect(top.prompt.text).toBe("restate CHOSEN_TEXT\n\nRESTATED");
      expect(child.prompt.text).toBe("restate CHOSEN_TEXT");
    } finally {
      await host.dispose();
    }
  });

  test("inline skills work without legacy experimental skill flags", async () => {
    const host = await submissionFixture();
    try {
      const directory = join(host.directory, ".opencode", "snippet");
      await Bun.write(join(directory, "config.jsonc"), "{}");
      await Bun.write(join(directory, "inline.md"), '{{skill "hidden"}}');
      const submission = { sessionID: "inline", messageID: "first", prompt: { text: "#inline" } };
      await host.invoke("prompt", submission);
      expect(submission.prompt.text).toBe("DURABLE_HIDDEN_SKILL");
    } finally {
      await host.dispose();
    }
  });

  test("keeps mixed direct, recursive and block skill payloads in visible order", async () => {
    const host = await submissionFixture();
    try {
      host.skills.push({ ...host.skills[0], id: "other-id", name: "Other", content: "OTHER_BODY" });
      const directory = join(host.directory, ".opencode", "snippet");
      await Bun.write(join(directory, "leaf.md"), "$hidden");
      await Bun.write(
        join(directory, "outer.md"),
        "<prepend>#leaf</prepend>BODY<append>$other-id</append>",
      );
      await Bun.write(join(directory, "skill.md"), "WRONG_SNIPPET");
      const submission = {
        sessionID: "ordered",
        messageID: "ordered-message",
        prompt: { text: '#outer #skill("Other") #leaf' },
        delivery: "steer",
      };
      await host.invoke("prompt", submission);
      expect(host.syntheticInputs[0].description).toBe("Skills: hidden, Other, hidden, Other");
      expect(submission.prompt.text).toBe(
        "↳ Loaded hidden\n\nBODY ↳ Loaded Other ↳ Loaded hidden\n\n↳ Loaded Other",
      );
      const request = { sessionID: "ordered", messages: host.turn(submission) };
      await host.invoke("context", request);
      expect(
        [...request.messages[1].content[0].text.matchAll(/<skill_content name="([^"]+)">/g)].map(
          (match) => match[1],
        ),
      ).toEqual(["hidden", "Other", "hidden", "Other"]);
    } finally {
      await host.dispose();
    }
  });

  test("refreshes nested files and completed drafts without changing durable results", async () => {
    const host = await submissionFixture();
    try {
      const directory = join(host.directory, ".opencode", "snippet");
      await Bun.write(join(directory, "parent.md"), "#child #draft");
      await Bun.write(join(directory, "child.md"), "OLD");
      await Bun.write(join(directory, "draft.md"), "");
      const first = { sessionID: "refresh", messageID: "first", prompt: { text: "#parent" } };
      await host.invoke("prompt", first);
      expect(first.prompt.text).toBe("OLD #draft");
      await Bun.write(join(directory, "child.md"), "NEW !`printf x >> refresh-count; printf ONCE`");
      await Bun.write(join(directory, "draft.md"), "#skill(hidden)");
      const second = { sessionID: "refresh", messageID: "second", prompt: { text: "#parent" } };
      await host.invoke("prompt", second);
      expect(second.prompt.text).toBe("NEW ONCE ↳ Loaded hidden");
      await host.restart();
      // Retry the original admission, including its raw text, after files changed.
      const replay = { sessionID: "refresh", messageID: "first", prompt: { text: "#parent" } };
      await host.invoke("prompt", replay);
      expect(replay.prompt.text).toBe("OLD #draft");
      await host.invoke("context", {
        sessionID: "refresh",
        messages: [nativeUser(first), nativeUser(second)],
      });
      expect(await Bun.file(join(host.directory, "refresh-count")).text()).toBe("x");
      await rm(join(directory, "child.md"));
      const third = { sessionID: "refresh", messageID: "third", prompt: { text: "#parent" } };
      await host.invoke("prompt", third);
      expect(third.prompt.text).toBe("#child ↳ Loaded hidden");
    } finally {
      await host.dispose();
    }
  });

  test("uses native skill IDs and refreshed host content rather than a second filesystem registry", async () => {
    const host = await submissionFixture();
    try {
      const directory = join(host.directory, ".opencode", "snippet");
      await Bun.write(join(directory, "native.md"), "$plugin:remote");
      host.skills.push({
        ...host.skills[0],
        id: "plugin:remote",
        name: "Remote",
        content: "HOST_ONLY",
      });
      const submission = {
        sessionID: "native-registry",
        messageID: "first",
        prompt: { text: "#native" },
      };
      await host.invoke("prompt", submission);
      expect(submission.prompt.text).toBe("↳ Loaded Remote");
      host.skills[1].content = "HOST_UPDATED";
      const next = {
        sessionID: "native-registry",
        messageID: "second",
        prompt: { text: "#native" },
      };
      await host.invoke("prompt", next);
      const request = {
        sessionID: "native-registry",
        messages: [...host.turn(submission), ...host.turn(next)],
      };
      await host.invoke("context", request);
      expect(request.messages[1].content[0].text).toContain("HOST_ONLY");
      expect(request.messages[3].content[0].text).toContain("HOST_UPDATED");
    } finally {
      await host.dispose();
    }
  });

  test("restores injection order and measures recency using real messages after restart", async () => {
    const host = await submissionFixture();
    try {
      const directory = join(host.directory, ".opencode", "snippet");
      await Bun.write(
        join(directory, "config.jsonc"),
        JSON.stringify({
          experimental: { injectBlocks: true, skillLoading: true },
          injectRecencyMessages: 2,
        }),
      );
      await Bun.write(
        join(directory, "first.md"),
        "FIRST<inject>OLD_CONTEXT</inject>#skill(hidden)",
      );
      await Bun.write(
        join(directory, "second.md"),
        "SECOND<inject>NEW_CONTEXT</inject>#skill(hidden)",
      );
      const first = { sessionID: "recency", messageID: "first", prompt: { text: "#first" } };
      const second = { sessionID: "recency", messageID: "second", prompt: { text: "#second" } };
      await host.invoke("prompt", first);
      await host.invoke("prompt", second);
      for (const restart of [false, true]) {
        if (restart) await host.restart();
        const request = {
          sessionID: "recency",
          messages: [
            ...host.turn(first),
            { id: "reply", role: "assistant", content: [{ type: "text", text: "REPLY" }] },
            ...host.turn(second),
          ],
        };
        await host.invoke("context", request);
        await host.invoke("context", request);
        expect(
          request.messages.map((message) =>
            message.content[0].text.replace(/<skill_content[\s\S]*/, "SKILL"),
          ),
        ).toEqual([
          "FIRST↳ Loaded hidden",
          "SKILL",
          "OLD_CONTEXT",
          "NEW_CONTEXT",
          "REPLY",
          "SECOND↳ Loaded hidden",
          "SKILL",
        ]);
      }
    } finally {
      await host.dispose();
    }
  });

  // These boundaries match the V1 pipeline:
  // XML renders before hashtags, hidden skill bodies expand snippets and shell,
  // and injection blocks only recurse through snippet references.
  test("preserves V1 expansion boundaries around skill bodies, XML and injections", async () => {
    const host = await submissionFixture();
    try {
      const directory = join(host.directory, ".opencode", "snippet");
      await Bun.write(
        join(directory, "config.jsonc"),
        JSON.stringify({
          experimental: { injectBlocks: true, skillLoading: true, skillRendering: true },
        }),
      );
      await Bun.write(join(directory, "xml.md"), '<skill name="hidden" />');
      await Bun.write(
        join(directory, "parent.md"),
        "#chosen<inject>#chosen #skill(hidden) !`printf NEVER`</inject>",
      );
      host.skills[0].content = "#chosen #skill(hidden) !`printf NEVER`";
      const submission = {
        sessionID: "boundaries",
        messageID: "first",
        prompt: { text: "#xml #parent #skill(hidden) #_chosen #missing" },
      };
      await host.invoke("prompt", submission);
      expect(submission.prompt.text).toBe(
        '<skill name="hidden" /> CHOSEN_TEXT ↳ Loaded hidden #_chosen #missing',
      );
      const request = { sessionID: "boundaries", messages: host.turn(submission) };
      await host.invoke("context", request);
      expect(request.messages[0].content[0].text).toBe(
        "CHOSEN_TEXT #skill(hidden) !`printf NEVER`",
      );
      expect(request.messages[2].content[0].text).toContain("CHOSEN_TEXT #skill(hidden) NEVER");
    } finally {
      await host.dispose();
    }
  });

  test.each([
    true,
    false,
  ])("matches V1 recursive skill-tool expansion with injectBlocks=%s", async (injectBlocks) => {
    const host = await submissionFixture();
    try {
      const directory = join(host.directory, ".opencode", "snippet");
      await Bun.write(
        join(directory, "config.jsonc"),
        JSON.stringify({
          experimental: { injectBlocks, skillRendering: true, skillLoading: true },
        }),
      );
      await Bun.write(join(directory, "inner.md"), "#chosen");
      await Bun.write(
        join(directory, "outer.md"),
        "BODY #inner <prepend>PRE #inner</prepend><append>POST #inner</append><inject>INJECT #inner</inject> #skill(hidden) !`printf NEVER`",
      );
      const event = {
        sessionID: "tool",
        tool: "skill",
        status: "completed",
        result: { content: [{ type: "text", text: "#outer" }] },
      };
      await host.invoke("execute.after", event);
      const text = event.result.content[0].text;
      expect(text).toContain("PRE CHOSEN_TEXT");
      expect(text).toContain("BODY CHOSEN_TEXT");
      expect(text).toContain("POST CHOSEN_TEXT");
      expect(text).toContain("#skill(hidden) !`printf NEVER`");
      expect(text.includes("INJECT CHOSEN_TEXT")).toBe(!injectBlocks);
      await Bun.write(join(directory, "inner.md"), "UPDATED");
      event.result.content[0].text = "#outer";
      await host.invoke("execute.after", event);
      expect(event.result.content[0].text).toContain("BODY UPDATED");
      for (const overrides of [{ tool: "read" }, { status: "error" }]) {
        const untouched = {
          ...event,
          ...overrides,
          result: { content: [{ type: "text", text: "#outer" }] },
        };
        await host.invoke("execute.after", untouched);
        expect(untouched.result.content[0].text).toBe("#outer");
      }
    } finally {
      await host.dispose();
    }
  });

  test("leaves text added by other plugins literal while older user messages still expand", async () => {
    const host = await submissionFixture();
    try {
      const submission = {
        sessionID: "foreign",
        messageID: "foreign-prompt",
        prompt: { text: "#chosen" },
        delivery: "steer",
      };
      await host.invoke("prompt", submission);
      host.store("glossary", "synthetic");
      host.store("shell", "shell");
      const added = (id: string, text: string) => ({
        id,
        role: "user",
        metadata: { source: id },
        content: [{ type: "text", text }],
      });
      const older = {
        id: "older",
        role: "user",
        content: [{ type: "text", text: "OLDER #chosen" }],
      };
      for (const turn of [1, 2]) {
        const request = {
          sessionID: submission.sessionID,
          messages: [
            structuredClone(older),
            ...host.turn(submission),
            added("glossary", "GLOSSARY #chosen"),
            added("shell", "SHELL #chosen"),
          ],
        };
        await host.invoke("context", request);
        expect(
          request.messages.map((message) => message.content[0].text),
          `turn ${turn}`,
        ).toEqual(["OLDER CHOSEN_TEXT", "CHOSEN_TEXT", "GLOSSARY #chosen", "SHELL #chosen"]);
      }
    } finally {
      await host.dispose();
    }
  });

  test("expands typed question answers and leaves offered options and questions literal", async () => {
    const host = await submissionFixture();
    try {
      const answers = [["Offered #chosen", "Typed #chosen"], []];
      const event = {
        tool: "question",
        status: "completed",
        sessionID: "question",
        input: {
          questions: [
            { question: "Which #chosen?", options: [{ label: "Offered #chosen" }] },
            { question: "Skipped?" },
          ],
        },
        result: {
          output: { answers },
          metadata: { answers },
          content: [
            {
              type: "text",
              text: 'User has answered your questions: "Which #chosen?"="Offered #chosen, Typed #chosen", "Skipped?"="Unanswered". You can now continue with the user\'s answers in mind.',
            },
          ],
        },
      };
      await host.invoke("execute.after", event);
      const expanded = [["Offered #chosen", "Typed CHOSEN_TEXT"], []];
      expect(event.result).toEqual({
        output: { answers: expanded },
        metadata: { answers: expanded },
        content: [
          {
            type: "text",
            text: 'User has answered your questions: "Which #chosen?"="Offered #chosen, Typed CHOSEN_TEXT", "Skipped?"="Unanswered". You can now continue with the user\'s answers in mind.',
          },
        ],
      });
      expect(answers).toEqual([["Offered #chosen", "Typed #chosen"], []]);
    } finally {
      await host.dispose();
    }
  });

  test("adds skills of a steered prompt as a synthetic message below it", async () => {
    const host = await submissionFixture();
    try {
      const submission = {
        sessionID: "steered",
        messageID: "steered-message",
        prompt: { text: "#skill(hidden)" },
        delivery: "steer",
      };
      await host.invoke("prompt", submission);
      expect(host.syntheticInputs).toEqual([
        expect.objectContaining({
          sessionID: "steered",
          description: "Skill: hidden",
          metadata: { source: "opencode-snippets", skills: ["hidden"] },
          delivery: "steer",
          resume: false,
        }),
      ]);
      const request = { sessionID: "steered", messages: host.turn(submission) };
      await host.invoke("context", request);
      expect(request.messages.map((message) => message.content[0].text)).toEqual([
        "↳ Loaded hidden",
        expect.stringContaining('<skill_content name="hidden">'),
      ]);
    } finally {
      await host.dispose();
    }
  });

  test.each([
    "#skill(hidden)",
    "#oct",
    "#octui",
    "#nested",
  ])("loads skills introduced by %s and retains their hidden context after restart", async (text) => {
    const host = await submissionFixture();
    try {
      const directory = join(host.directory, ".opencode", "snippet");
      await Bun.write(
        join(directory, "oct.md"),
        "---\naliases: [octui]\n---\nMake sure to test it thoroughly through the TUI or opencode run: #skill(hidden)",
      );
      await Bun.write(join(directory, "nested.md"), "#octui");
      await Bun.write(join(directory, "skill.md"), "PLAIN_SKILL_SNIPPET");
      const submission = {
        sessionID: "recursive",
        messageID: "recursive-message",
        prompt: { text },
        delivery: "queue",
      };
      await host.invoke("prompt", submission);
      expect(submission.prompt.text).toContain("↳ Loaded hidden");
      expect(submission.prompt.text).not.toContain("#skill(");
      expect(submission.prompt.text).not.toContain("PLAIN_SKILL_SNIPPET");
      expect(submission.prompt.text).not.toContain("DURABLE_HIDDEN_SKILL");
      for (const restart of [false, true]) {
        if (restart) await host.restart();
        await host.invoke("prompt", submission);
        const messages = host.turn(submission);
        const [message] = messages;
        const request = { sessionID: submission.sessionID, messages };
        await host.invoke("context", request);
        await host.invoke("context", request);
        expect(request.messages[0]).toEqual(message);
        expect(request.messages).toHaveLength(2);
        expect(request.messages[1].content[0].text).toContain('<skill_content name="hidden">');
        expect(request.messages[1].content[0].text).toContain("DURABLE_HIDDEN_SKILL");
      }
    } finally {
      await host.dispose();
    }
  });

  test.each([
    { text: "#chosen", skills: ["NATIVE_SKILL_A #chosen", "NATIVE_SKILL_B"] },
    { text: "", skills: [] },
  ])("preserves native skills and attachments around submitted '$text'", async ({
    text,
    skills,
  }) => {
    const host = await submissionFixture();
    try {
      const submission = {
        sessionID: "native",
        messageID: "native-message",
        prompt: { text },
        metadata: { unrelated: "keep" },
        delivery: "queue",
      };
      await host.invoke("prompt", submission);
      expect(submission.prompt.text).toBe(text ? "CHOSEN_TEXT" : "");
      const message = nativeUser(submission, skills);
      const expected = structuredClone(message.content);
      await host.invoke("context", { sessionID: submission.sessionID, messages: [message] });
      expect(message.content).toEqual(expected);
      expect(message.metadata?.unrelated).toBe("keep");
    } finally {
      await host.dispose();
    }
  });

  test("queued snippet injections activate only when their message enters model context", async () => {
    const host = await submissionFixture();
    try {
      const submission = {
        sessionID: "queue",
        messageID: "queued-message",
        prompt: { text: "#queued" },
        delivery: "queue",
      };
      await host.invoke("prompt", submission);
      const running = {
        sessionID: "queue",
        messages: [
          { id: "current", role: "user", content: [{ type: "text", text: "Running turn" }] },
        ],
      };
      await host.invoke("context", running);
      expect(JSON.stringify(running.messages)).not.toContain("QUEUED_INJECTION");
      const consumed = { sessionID: "queue", messages: [nativeUser(submission)] };
      await host.invoke("context", consumed);
      expect(
        consumed.messages.flatMap((message) => message.content.map((part) => part.text)),
      ).toContain("QUEUED_INJECTION");
    } finally {
      await host.dispose();
    }
  });

  test("retains hidden skills and one-shot shell output across restart with native multipart metadata", async () => {
    const host = await submissionFixture();
    try {
      const submission = {
        sessionID: "restart",
        messageID: "restart-message",
        prompt: { text: "#chosen #skill(hidden) !`printf x >> count.txt; wc -c < count.txt`" },
        delivery: "queue",
      };
      await host.invoke("prompt", submission);
      expect(submission.prompt.text).toContain("CHOSEN_TEXT");
      expect(submission.prompt.text).toContain("1");
      const persisted = nativeUser(submission, ["NATIVE_SKILL"]);
      for (const restart of [false, true]) {
        if (restart) {
          await host.restart();
          // Re-submitting retained prompt metadata must not lose hidden payloads
          // or execute the shell again, either.
          await host.invoke("prompt", submission);
        }
        const messages = host.turn(submission, ["NATIVE_SKILL"]);
        const [message] = messages;
        const request = { sessionID: "restart", messages };
        await host.invoke("context", request);
        expect(message.content).toEqual(persisted.content);
        expect(
          request.messages.filter((item) =>
            item.content.some((part) => part.text.includes("DURABLE_HIDDEN_SKILL")),
          ),
        ).toHaveLength(1);
        expect(await readFile(join(host.directory, "count.txt"), "utf8")).toBe("x");
      }
    } finally {
      await host.dispose();
    }
  });

  test("a prompt whose expansion could not run because the lock was busy is expanded on a later turn once the lock is free", async () => {
    // All sessions of one project share one durable lock. A short wait budget
    // stands in for the production 30 s so a slow shell command can outlast it.
    const host = await submissionFixture({ lockTimeout: 100 });
    try {
      const started = join(host.directory, "slow-started");
      await Bun.write(
        join(host.directory, ".opencode", "snippet", "slow.md"),
        "!`touch slow-started; sleep 1`",
      );
      // Session A submits a snippet whose shell command keeps running for a while.
      const slow = host.invoke("prompt", {
        sessionID: "session-a",
        messageID: "slow",
        prompt: { text: "#slow" },
      });
      while (!(await Bun.file(started).exists())) await Bun.sleep(5);

      // Session B, same project, submits a hashtag while A's command still runs.
      const submission = {
        sessionID: "session-b",
        messageID: "busy",
        prompt: { text: "Please #chosen" },
      };
      await host.invoke("prompt", submission);
      // OpenCode builds B's model context for this turn right away; the lock is
      // still busy, so what the model sees on this turn is deliberately not asserted.
      await host.invoke("context", { sessionID: "session-b", messages: [nativeUser(submission)] });
      await slow;

      // On B's next turn the lock is free. The model must now receive the
      // expanded snippet for the earlier prompt instead of the raw hashtag.
      const next = {
        sessionID: "session-b",
        messages: [
          nativeUser(submission),
          { id: "next", role: "user", content: [{ type: "text", text: "Continue" }] },
        ],
      };
      await host.invoke("context", next);
      expect(next.messages[0].content[0].text).toBe("Please CHOSEN_TEXT");
    } finally {
      await host.dispose();
    }
  });

  test("a message whose expansion failed stays literal after the user fixes the cause, also after a restart, while a new submission expands", async () => {
    const host = await submissionFixture();
    try {
      // The snippet embeds a skill the user has not installed yet, so expanding
      // it fails. Each run of its shell command appends one "x" to `runs`.
      await Bun.write(
        join(host.directory, ".opencode", "snippet", "review.md"),
        'Review with {{skill "checklist"}} !`printf x >> runs`',
      );
      const failed = { sessionID: "fixable", messageID: "failed", prompt: { text: "#review" } };
      await host.invoke("prompt", failed);
      // A failed expansion must never block the turn: the model sees the user's literal text.
      expect(failed.prompt.text).toBe("#review");

      // The user installs the missing skill while OpenCode keeps running.
      host.skills.push({
        ...host.skills[0],
        id: "checklist",
        name: "checklist",
        content: "CHECKLIST_SKILL",
      });
      // The failed message is part of the history the model has already seen.
      // Later turns, before and after a restart, must not rewrite it or run its command.
      const history = (text: string) => ({
        sessionID: "fixable",
        messages: [
          nativeUser(failed),
          { id: text, role: "user", content: [{ type: "text", text }] },
        ],
      });
      const next = history("Continue");
      await host.invoke("context", next);
      expect(next.messages[0].content[0].text).toBe("#review");
      await host.restart();
      const restarted = history("And again");
      await host.invoke("context", restarted);
      expect(restarted.messages[0].content[0].text).toBe("#review");
      expect(await Bun.file(join(host.directory, "runs")).exists()).toBe(false);

      // Resubmitting the snippet is how the user applies the fix: the new
      // message expands and its command runs exactly once.
      const corrected = {
        sessionID: "fixable",
        messageID: "corrected",
        prompt: { text: "#review" },
      };
      await host.invoke("prompt", corrected);
      expect(corrected.prompt.text).toStartWith("Review with CHECKLIST_SKILL");
      const turn = { sessionID: "fixable", messages: [nativeUser(failed), nativeUser(corrected)] };
      await host.invoke("context", turn);
      expect(turn.messages[0].content[0].text).toBe("#review");
      expect(await readFile(join(host.directory, "runs"), "utf8")).toBe("x");
    } finally {
      await host.dispose();
    }
  });

  test("a snippet's shell command runs at most once even when saving its result fails", async () => {
    const host = await submissionFixture();
    try {
      const state = new DurableStore(host.directory, {
        dataDirectory: join(host.directory, "data"),
      }).path;
      // Every run of the user's command appends one "x" to `runs`. It then holds
      // until the test lets it finish, so the disk can fail while it runs.
      await Bun.write(
        join(host.directory, ".opencode", "snippet", "effect.md"),
        "!`printf x >> runs; touch running; while [ ! -e resume ]; do sleep 0.01; done`",
      );
      const submission = { sessionID: "unsaved", messageID: "effect", prompt: { text: "#effect" } };
      const prompt = host.invoke("prompt", submission);
      while (!(await Bun.file(join(host.directory, "running")).exists())) await Bun.sleep(5);

      // The disk refuses to store the command's result: the state file is
      // briefly replaced by a directory, so writing the completed result fails.
      const saved = await readFile(state, "utf8");
      await rm(state);
      await mkdir(state);
      await Bun.write(join(host.directory, "resume"), "");
      await prompt;
      await rm(state, { recursive: true });
      await writeFile(state, saved);

      // OpenCode then builds the model context for this turn and the next one.
      for (const text of ["Continue", "And again"]) {
        await host.invoke("context", {
          sessionID: "unsaved",
          messages: [
            nativeUser(submission),
            { id: text, role: "user", content: [{ type: "text", text }] },
          ],
        });
      }
      // The command already ran once; no later turn may run it again.
      expect(await readFile(join(host.directory, "runs"), "utf8")).toBe("x");
    } finally {
      await host.dispose();
    }
  });

  test("while another session holds the snippet lock, a turn waits for the lock at most once", async () => {
    // A short wait budget stands in for the production 30 s lock wait.
    const timeout = 1000;
    const host = await submissionFixture({ lockTimeout: timeout });
    try {
      // Session A runs a long command and holds the project's snippet lock meanwhile.
      const release = await holdLock(host);

      // Session B has two earlier messages that are not expanded yet and
      // submits a new prompt; each turn runs the prompt hook and the context hook.
      const earlier = ["first", "second"].map((id) => ({
        id,
        role: "user",
        content: [{ type: "text", text: `${id} #chosen` }],
      }));
      for (const messageID of ["busy-1", "busy-2"]) {
        const submission = {
          sessionID: "session-b",
          messageID,
          prompt: { text: "Please #chosen" },
        };
        const started = Date.now();
        await host.invoke("prompt", submission);
        await host.invoke("context", {
          sessionID: "session-b",
          messages: [...structuredClone(earlier), nativeUser(submission)],
        });
        // The lock is project-wide: once it is known busy, waiting again for
        // other messages or hooks in the same turn only delays the reply.
        expect(Date.now() - started).toBeLessThan(2 * timeout);
      }

      await release();
    } finally {
      await host.dispose();
    }
  });

  test("with other processes also queued behind one long lock holder, a later turn does not wait for that holder again", async () => {
    // A short wait budget stands in for the production 30 s lock wait.
    const timeout = 1000;
    const host = await submissionFixture({ lockTimeout: timeout });
    try {
      // Session A runs a long command and holds the project's snippet lock.
      const release = await holdLock(host);

      // Other OpenCode processes on the same project queue for the lock behind
      // A first. They started waiting earlier and give up a little after B does.
      const others = ["c", "d", "e", "f"].map((session) =>
        new DurableStore(host.directory, {
          dataDirectory: join(host.directory, "data"),
          lockTimeout: timeout + 150,
        })
          .process(`session-${session}`, "waiting", async () => ({
            patches: [],
            hidden: [],
            injections: [],
          }))
          .catch(() => undefined),
      );
      await Bun.sleep(50);

      // Session B's first turn waits for A once and gives up.
      const turn = async (messageID: string) => {
        const submission = {
          sessionID: "session-b",
          messageID,
          prompt: { text: "Please #chosen" },
        };
        const started = Date.now();
        await host.invoke("prompt", submission);
        await host.invoke("context", {
          sessionID: "session-b",
          messages: [nativeUser(submission)],
        });
        return Date.now() - started;
      };
      await turn("first");
      await Promise.all(others);

      // The other processes have given up, but A still holds the lock. B's
      // next turn must not spend another full wait on the same holder.
      expect(await turn("second")).toBeLessThan(timeout);

      await release();
    } finally {
      await host.dispose();
    }
  });

  test("after a long lock holder finishes, briefly overlapping prompts in the same project are both expanded", async () => {
    // A short wait budget stands in for the production 30 s lock wait. It still
    // leaves slow CI runners room for three brief overlapping lock holds.
    const host = await submissionFixture({ lockTimeout: 1000 });
    try {
      // Session A runs a long command and holds the project's snippet lock.
      const release = await holdLock(host);
      // Session B gives up waiting for A; its prompt stays literal for this turn.
      await host.invoke("prompt", {
        sessionID: "session-b",
        messageID: "late",
        prompt: { text: "Please #chosen" },
      });
      // A's command finishes and the lock is free again.
      await release();

      // Several sessions of the project (e.g. parallel subagents) then submit
      // prompts at the same moment. Each only needs the lock briefly, so every
      // one of them must wait its turn and reach the model expanded.
      const turns = ["session-c", "session-d", "session-e"].map(async (sessionID) => {
        const submission = { sessionID, messageID: sessionID, prompt: { text: "Please #chosen" } };
        await host.invoke("prompt", submission);
        const turn = { sessionID, messages: [nativeUser(submission)] };
        await host.invoke("context", turn);
        return turn.messages[0].content[0].text;
      });
      expect(await Promise.all(turns)).toEqual([
        "Please CHOSEN_TEXT",
        "Please CHOSEN_TEXT",
        "Please CHOSEN_TEXT",
      ]);
    } finally {
      await host.dispose();
    }
  });

  test("a prompt that another plugin rewrote after its expansion failed is expanded from the rewritten text on a later turn", async () => {
    // A short wait budget stands in for the production 30 s lock wait.
    const host = await submissionFixture({ lockTimeout: 100 });
    try {
      // Another session holds the project's snippet lock, so this prompt's
      // expansion cannot run now and is left for a later turn.
      const release = await holdLock(host);
      const submission = {
        sessionID: "rewritten",
        messageID: "review",
        prompt: { text: "Please #chosen" },
      };
      await host.invoke("prompt", submission);
      // Another plugin's prompt hook runs after ours and appends a signature,
      // so OpenCode stores and sends the rewritten text.
      submission.prompt.text = `${submission.prompt.text}\n\nSent from mobile`;
      await release();

      // On each later turn the model must see the stored message with the
      // snippet expanded and the other plugin's signature kept.
      for (const text of ["Continue", "And again"]) {
        const turn = {
          sessionID: "rewritten",
          messages: [
            nativeUser(submission),
            { id: text, role: "user", content: [{ type: "text", text }] },
          ],
        };
        await host.invoke("context", turn);
        expect(turn.messages[0].content[0].text).toBe("Please CHOSEN_TEXT\n\nSent from mobile");
      }
    } finally {
      await host.dispose();
    }
  });

  test("an edited message is never patched with the expansion stored for its earlier text", async () => {
    // A short wait budget stands in for the production 30 s lock wait.
    const host = await submissionFixture({ lockTimeout: 100 });
    try {
      // Another session holds the project's snippet lock, so the prompt's
      // expansion cannot run now and is left for a later turn.
      const release = await holdLock(host);
      const submission = {
        sessionID: "edited",
        messageID: "review",
        prompt: { text: "Please #chosen" },
      };
      await host.invoke("prompt", submission);
      await release();
      // Once the lock is free, the next turn expands and stores the message.
      const first = { sessionID: "edited", messages: [nativeUser(submission)] };
      await host.invoke("context", first);
      expect(first.messages[0].content[0].text).toBe("Please CHOSEN_TEXT");

      // The user then edits the message; OpenCode keeps its metadata.
      submission.prompt.text = "Please summarize #chosen";
      const next = {
        sessionID: "edited",
        messages: [
          nativeUser(submission),
          { id: "next", role: "user", content: [{ type: "text", text: "Continue" }] },
        ],
      };
      await host.invoke("context", next);
      // The stored expansion belongs to "Please #chosen" and must not be spliced into
      // the new text. Expanding again under the same submission could repeat
      // its effects, so the edited text reaches the model as written.
      expect(next.messages[0].content[0].text).toBe("Please summarize #chosen");
    } finally {
      await host.dispose();
    }
  });
});

describe("V2 request expansion", () => {
  test("chosen hashtags are replaced in submitted text as well as model context", async () => {
    const directory = await mkdtemp(join(tmpdir(), "opencode-snippets-v2-submission-"));
    const skillDirectory = join(directory, "skills");
    await mkdir(join(directory, ".opencode", "snippet"), { recursive: true });
    await mkdir(skillDirectory);
    await writeFile(join(directory, ".opencode", "snippet", "chosen.md"), "CHOSEN_TEXT");
    const hooks = new Map<string, (input: never) => Effect.Effect<void>>();
    const registration = Effect.succeed({ dispose: () => Effect.void });
    const context = {
      skill: { transform: () => registration },
      session: {
        get: () => Effect.succeed({ location: { directory } }),
        context: () => Effect.succeed([]),
        hook: (name: string, callback: (input: never) => Effect.Effect<void>) => {
          hooks.set(name, callback);
          return registration;
        },
      },
      tool: { hook: () => registration },
      event: { subscribe: () => Stream.empty },
    };
    try {
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            yield* setupV2SnippetsEffect(context as never, {
              directory,
              skillDirectory,
              globalDirectory: join(directory, "global"),
              homeDirectory: join(directory, "home"),
              dataDirectory: join(directory, "data"),
            });
            const submission = {
              sessionID: "submission-session",
              messageID: "submission-message",
              prompt: { text: "Please #chosen and #unknown" },
              delivery: "queue",
            };
            // OC2 submits PromptInput.text; context-only expansion cannot replace the visible submission.
            yield* hooks.get("prompt")?.(submission as never) ?? Effect.void;
            expect(submission.prompt.text).toBe("Please CHOSEN_TEXT and #unknown");
            const request = {
              sessionID: submission.sessionID,
              messages: [
                {
                  id: submission.messageID,
                  role: "user",
                  content: [{ type: "text", text: submission.prompt.text }],
                },
              ],
            };
            yield* hooks.get("context")?.(request as never) ?? Effect.void;
            expect(request.messages[0].content[0].text).toBe("Please CHOSEN_TEXT and #unknown");
            // Historical/raw messages still need the model-context fallback independently of submission.
            const historical = {
              sessionID: "history-session",
              messages: [
                {
                  id: "history-message",
                  role: "user",
                  content: [{ type: "text", text: "#chosen" }],
                },
              ],
            };
            yield* hooks.get("context")?.(historical as never) ?? Effect.void;
            expect(historical.messages[0].content[0].text).toBe("CHOSEN_TEXT");
            const shellSubmission = {
              sessionID: "shell-submission-session",
              messageID: "shell-submission-message",
              prompt: {
                text: "#chosen !`printf x >> submitted-count.txt; wc -c < submitted-count.txt`",
              },
              delivery: "queue",
            };
            yield* hooks.get("prompt")?.(shellSubmission as never) ?? Effect.void;
            expect(shellSubmission.prompt.text).toBe("CHOSEN_TEXT 1");
            const shellContext = {
              sessionID: shellSubmission.sessionID,
              messages: [
                {
                  id: shellSubmission.messageID,
                  role: "user",
                  content: [{ type: "text", text: shellSubmission.prompt.text }],
                },
              ],
            };
            yield* hooks.get("context")?.(shellContext as never) ?? Effect.void;
            expect(shellContext.messages[0].content[0].text).toBe("CHOSEN_TEXT 1");
            expect(
              yield* Effect.promise(() => readFile(join(directory, "submitted-count.txt"), "utf8")),
            ).toBe("x");
          }),
        ),
      );
      // A restarted server sees the persisted, already-expanded text, not the original hashtag.
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            yield* setupV2SnippetsEffect(context as never, {
              directory,
              skillDirectory,
              globalDirectory: join(directory, "global"),
              homeDirectory: join(directory, "home"),
              dataDirectory: join(directory, "data"),
            });
            const restored = {
              sessionID: "submission-session",
              messages: [
                {
                  id: "submission-message",
                  role: "user",
                  content: [{ type: "text", text: "Please CHOSEN_TEXT and #unknown" }],
                },
              ],
            };
            yield* hooks.get("context")?.(restored as never) ?? Effect.void;
            expect(restored.messages[0].content[0].text).toBe("Please CHOSEN_TEXT and #unknown");
          }),
        ),
      );
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  test("expands the latest AI SDK user message in place", async () => {
    const messages = [
      { role: "user", content: "old #proof" },
      { role: "assistant", content: "reply" },
      { role: "user", content: [{ type: "text", text: "new #proof" }] },
    ];

    expect(await expandRequestMessages(messages, snippets)).toBe(true);
    expect(messages[0].content).toBe("old #proof");
    expect(messages[2].content).toEqual([
      { type: "text", text: "new EXPANDED_BY_V2_REQUEST_HOOK" },
    ]);
  });

  test("supports the V2 schema user text shape", async () => {
    const messages = [{ type: "user", text: "#proof" }];

    expect(await expandRequestMessages(messages, snippets)).toBe(true);
    expect(messages[0].text).toBe("EXPANDED_BY_V2_REQUEST_HOOK");
  });

  test("leaves non-user messages unchanged", async () => {
    const messages = [{ role: "system", content: "#proof" }];

    expect(await expandRequestMessages(messages, snippets)).toBe(false);
    expect(messages[0].content).toBe("#proof");
  });

  test("expands shell substitutions after snippets", async () => {
    const messages = [
      { role: "user", content: [{ type: "text", text: "#proof !`printf _SHELL`" }] },
    ];
    expect(await expandRequestMessages(messages, snippets)).toBe(true);
    expect(messages[0].content[0].text).toBe("EXPANDED_BY_V2_REQUEST_HOOK _SHELL");
  });

  test("registers the native skill, context, and tool hooks and expands context", async () => {
    const directory = await mkdtemp(join(tmpdir(), "opencode-snippets-v2-native-"));
    const snippetDirectory = join(directory, ".opencode", "snippet");
    const skillDirectory = join(directory, "skill", "snippets");
    await mkdir(snippetDirectory, { recursive: true });
    await mkdir(skillDirectory, { recursive: true });
    await writeFile(join(snippetDirectory, "proof.md"), "native V2 expansion");
    await writeFile(
      join(skillDirectory, "SKILL.md"),
      "---\nname: snippets\ndescription: test\n---\ntest",
    );

    let source: unknown;
    let contextHook: ((request: Record<string, unknown>) => Promise<void>) | undefined;
    let toolHook: ((event: Record<string, unknown>) => Promise<void>) | undefined;
    let disposed = 0;
    const registration = { dispose: async () => void disposed++ };
    const context = {
      skill: {
        transform: async (callback: (draft: { add: (value: unknown) => void }) => void) => {
          callback({
            add: (value) => {
              source = value;
            },
          });
          return registration;
        },
      },
      session: {
        get: async () => ({ location: { directory } }),
        context: async () => [],
        hook: async (_name: string, callback: typeof contextHook) => {
          contextHook = callback;
          return registration;
        },
      },
      tool: {
        hook: async (_name: string, callback: typeof toolHook) => {
          toolHook = callback;
          return registration;
        },
      },
      event: {
        subscribe: () => ({
          async *[Symbol.asyncIterator]() {
            await new Promise(() => {});
          },
        }),
      },
    } as unknown as Plugin.Context;

    try {
      const cleanup = await setupV2Snippets(context, {
        directory,
        globalDirectory: join(directory, "global-snippets"),
        homeDirectory: join(directory, "home"),
        skillDirectory,
      });
      const request = {
        sessionID: "session-test",
        messages: [{ role: "user", content: [{ type: "text", text: "use #proof" }] }],
      };
      await contextHook?.(request);

      expect(source).toMatchObject({
        id: "snippets",
        location: join(skillDirectory, "SKILL.md"),
        name: "snippets",
      });
      expect(request.messages[0].content[0].text).toBe("use native V2 expansion");
      expect(toolHook).toBeFunction();
      await cleanup();
      expect(disposed).toBe(4);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  test("runs shell substitutions once across request rebuilding", async () => {
    const directory = await mkdtemp(join(tmpdir(), "opencode-snippets-v2-once-"));
    const snippetDirectory = join(directory, ".opencode", "snippet");
    const skillDirectory = join(directory, "skill", "snippets");
    await mkdir(snippetDirectory, { recursive: true });
    await mkdir(skillDirectory, { recursive: true });
    await writeFile(join(snippetDirectory, "replay.md"), "EXPANDED");

    let contextHook: ((request: Record<string, unknown>) => Promise<void>) | undefined;
    const registration = { dispose: async () => {} };
    const context = {
      skill: { transform: async () => registration },
      session: {
        get: async () => ({ location: { directory } }),
        context: async () => [],
        hook: async (_name: string, callback: typeof contextHook) => {
          contextHook = callback;
          return registration;
        },
      },
      tool: { hook: async () => registration },
      event: {
        subscribe: () => ({
          async *[Symbol.asyncIterator]() {
            await new Promise(() => {});
          },
        }),
      },
    } as unknown as Plugin.Context;

    try {
      const cleanup = await setupV2Snippets(context, {
        directory,
        globalDirectory: join(directory, "global-snippets"),
        homeDirectory: join(directory, "home"),
        skillDirectory,
      });
      const rawShell = "!`printf x >> count.txt; wc -c < count.txt`";
      const buildShellRequest = () => ({
        sessionID: "shell-session",
        messages: [
          { id: "shell-message", role: "user", content: [{ type: "text", text: rawShell }] },
        ],
      });
      const firstShell = buildShellRequest();
      const rebuiltShell = buildShellRequest();
      await contextHook?.(firstShell);
      await contextHook?.(rebuiltShell);
      expect(firstShell.messages[0].content[0].text).toBe("1");
      expect(rebuiltShell.messages[0].content[0].text).toBe("1");
      expect(await Bun.file(join(directory, "count.txt")).text()).toBe("x");

      const idlessShell = "!`printf y >> idless.txt; wc -c < idless.txt`";
      const idlessRequest = {
        sessionID: "shell-session",
        messages: [{ role: "user", content: [{ type: "text", text: idlessShell }] }],
      };
      await contextHook?.(idlessRequest);
      expect(idlessRequest.messages[0].content[0].text).toBe("1");
      await contextHook?.(idlessRequest);
      expect(idlessRequest.messages[0].content[0].text).toBe("1");
      expect(await Bun.file(join(directory, "idless.txt")).text()).toBe("y");

      const buildDurableHistory = (includeNew: boolean) => ({
        sessionID: "durable-session",
        messages: [
          {
            id: "durable-old",
            role: "user",
            content: [
              { type: "text", text: "!`printf a >> durable-old.txt; wc -c < durable-old.txt`" },
            ],
          },
          { id: "reply", role: "assistant", content: [{ type: "text", text: "ok" }] },
          ...(includeNew
            ? [
                {
                  id: "durable-new",
                  role: "user",
                  content: [
                    {
                      type: "text",
                      text: "!`printf b >> durable-new.txt; wc -c < durable-new.txt`",
                    },
                  ],
                },
              ]
            : []),
        ],
      });
      const firstHistory = buildDurableHistory(false);
      const rebuiltHistory = buildDurableHistory(true);
      await contextHook?.(firstHistory);
      await contextHook?.(rebuiltHistory);
      const rebuiltAgain = buildDurableHistory(true);
      await contextHook?.(rebuiltAgain);
      expect(firstHistory.messages[0].content[0].text).toBe("1");
      expect(rebuiltHistory.messages[0].content[0].text).toBe("1");
      expect(rebuiltHistory.messages[2].content[0].text).toBe("1");
      expect(rebuiltAgain.messages[0].content[0].text).toBe("1");
      expect(rebuiltAgain.messages[2].content[0].text).toBe("1");
      expect(await Bun.file(join(directory, "durable-old.txt")).text()).toBe("a");
      expect(await Bun.file(join(directory, "durable-new.txt")).text()).toBe("b");

      const replayHistory = {
        sessionID: "replay-session",
        messages: [
          { id: "replay-1", role: "user", content: [{ type: "text", text: "one #replay" }] },
        ],
      };
      await contextHook?.(replayHistory);
      expect(replayHistory.messages[0].content[0].text).toBe("one EXPANDED");
      const rebuiltReplayHistory = {
        sessionID: "replay-session",
        messages: [
          { id: "replay-1", role: "user", content: [{ type: "text", text: "one #replay" }] },
          { id: "replay-2", role: "user", content: [{ type: "text", text: "two #replay" }] },
          { id: "replay-3", role: "user", content: [{ type: "text", text: "three #replay" }] },
        ],
      };
      await contextHook?.(rebuiltReplayHistory);
      expect(rebuiltReplayHistory.messages.map((message) => message.content[0].text)).toEqual([
        "one EXPANDED",
        "two EXPANDED",
        "three EXPANDED",
      ]);

      await cleanup();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  test("uses project-scoped registries for sessions served by one plugin instance", async () => {
    const root = await mkdtemp(join(tmpdir(), "opencode-snippets-v2-projects-"));
    const projectA = join(root, "a");
    const projectB = join(root, "b");
    const skillDirectory = join(root, "skill", "snippets");
    for (const [directory, content] of [
      [projectA, "PROJECT_A"],
      [projectB, "PROJECT_B"],
    ]) {
      const snippetsDir = join(directory, ".opencode", "snippet");
      await mkdir(snippetsDir, { recursive: true });
      await writeFile(join(snippetsDir, "proof.md"), content);
    }
    await mkdir(skillDirectory, { recursive: true });

    let contextHook: ((request: Record<string, unknown>) => Promise<void>) | undefined;
    const registration = { dispose: async () => {} };
    const context = {
      skill: { transform: async () => registration },
      session: {
        get: async ({ sessionID }: { sessionID: string }) => ({
          location: { directory: sessionID === "a" ? projectA : projectB },
        }),
        context: async () => [],
        hook: async (_name: string, callback: typeof contextHook) => {
          contextHook = callback;
          return registration;
        },
      },
      tool: { hook: async () => registration },
      event: {
        subscribe: () => ({
          async *[Symbol.asyncIterator]() {
            await new Promise(() => {});
          },
        }),
      },
    } as unknown as Plugin.Context;

    try {
      const cleanup = await setupV2Snippets(context, {
        globalDirectory: join(root, "global-snippets"),
        homeDirectory: join(root, "home"),
        skillDirectory,
      });
      const requestA = {
        sessionID: "a",
        messages: [{ id: "a1", role: "user", content: [{ type: "text", text: "#proof" }] }],
      };
      const requestB = {
        sessionID: "b",
        messages: [{ id: "b1", role: "user", content: [{ type: "text", text: "#proof" }] }],
      };
      await contextHook?.(requestA);
      await contextHook?.(requestB);
      expect(requestA.messages[0].content[0].text).toBe("PROJECT_A");
      expect(requestB.messages[0].content[0].text).toBe("PROJECT_B");
      await cleanup();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("accumulates and deduplicates injections, then clears session state on deletion", async () => {
    const directory = await mkdtemp(join(tmpdir(), "opencode-snippets-v2-inject-"));
    const snippetDirectory = join(directory, ".opencode", "snippet");
    const skillDirectory = join(directory, "skill", "snippets");
    await mkdir(snippetDirectory, { recursive: true });
    await mkdir(skillDirectory, { recursive: true });
    await writeFile(
      join(snippetDirectory, "config.jsonc"),
      '{"experimental":{"injectBlocks":true}}',
    );
    await writeFile(join(snippetDirectory, "a.md"), "<inject>INJECT_A</inject>");
    await writeFile(join(snippetDirectory, "b.md"), "<inject>INJECT_B</inject>");

    let contextHook: ((request: Record<string, unknown>) => Promise<void>) | undefined;
    let deleteSession: ((event: unknown) => void) | undefined;
    const registration = { dispose: async () => {} };
    const context = {
      skill: { transform: async () => registration },
      session: {
        get: async () => ({ location: { directory } }),
        context: async () => [],
        hook: async (_name: string, callback: typeof contextHook) => {
          contextHook = callback;
          return registration;
        },
      },
      tool: { hook: async () => registration },
      event: {
        subscribe: () => ({
          async *[Symbol.asyncIterator]() {
            const event = await new Promise((resolve) => {
              deleteSession = resolve;
            });
            yield event;
            await new Promise(() => {});
          },
        }),
      },
    } as unknown as Plugin.Context;

    try {
      const cleanup = await setupV2Snippets(context, {
        directory,
        globalDirectory: join(directory, "global-snippets"),
        homeDirectory: join(directory, "home"),
        skillDirectory,
      });
      await Bun.sleep(0);
      const build = (latest: string, id: string) => ({
        sessionID: "inject-session",
        messages: [
          { id: "m1", role: "user", content: [{ type: "text", text: "#a" }] },
          ...(id === "m1" ? [] : [{ id, role: "user", content: [{ type: "text", text: latest }] }]),
        ],
      });
      await contextHook?.(build("#a", "m1"));
      const both = build("#b", "m2");
      await contextHook?.(both);
      const rebuilt = build("#b", "m2");
      await contextHook?.(rebuilt);
      const injections = rebuilt.messages.filter(
        (message) => message.metadata?.["opencode-snippets:generated"] === "injection",
      );
      expect(injections.map((message) => message.content[0].text).sort()).toEqual([
        "INJECT_A",
        "INJECT_B",
      ]);
      const durableStore = new DurableStore(directory, {
        homeDirectory: join(directory, "home"),
      });
      expect(
        Object.keys(JSON.parse(await readFile(durableStore.path, "utf8")).sessions),
      ).toHaveLength(1);

      deleteSession?.({ type: "session.deleted", data: { sessionID: "inject-session" } });
      for (let attempt = 0; attempt < 50; attempt++) {
        if (
          Object.keys(JSON.parse(await readFile(durableStore.path, "utf8")).sessions).length === 0
        )
          break;
        await Bun.sleep(10);
      }
      expect(JSON.parse(await readFile(durableStore.path, "utf8")).sessions).toEqual({});
      const afterDeletion = {
        sessionID: "inject-session",
        messages: [{ id: "fresh", role: "user", content: [{ type: "text", text: "nothing" }] }],
      };
      await contextHook?.(afterDeletion);
      expect(
        afterDeletion.messages.some(
          (message) => message.metadata?.["opencode-snippets:generated"] === "injection",
        ),
      ).toBe(false);
      await cleanup();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  test("the exported Effect adapter prunes durable state from the real deletion stream", async () => {
    const directory = await mkdtemp(join(tmpdir(), "opencode-snippets-v2-effect-delete-"));
    const snippetDirectory = join(directory, ".opencode", "snippet");
    const skillDirectory = join(directory, "skill", "snippets");
    await mkdir(snippetDirectory, { recursive: true });
    await mkdir(skillDirectory, { recursive: true });
    await writeFile(join(snippetDirectory, "proof.md"), "EFFECT_EXPANDED");

    try {
      const events = await Effect.runPromise(Queue.unbounded<unknown>());
      let contextHook: ((request: never) => Effect.Effect<void>) | undefined;
      const registration = { dispose: () => Effect.void };
      const context = {
        options: {},
        skill: {
          transform: (callback: (draft: { add: (value: unknown) => void }) => void) => {
            callback({ add: () => undefined });
            return Effect.succeed(registration);
          },
        },
        session: {
          get: () => Effect.succeed({ location: { directory } }),
          context: () => Effect.succeed([]),
          hook: (_name: string, callback: typeof contextHook) => {
            contextHook = callback;
            return Effect.succeed(registration);
          },
        },
        tool: { hook: () => Effect.succeed(registration) },
        event: { subscribe: () => Stream.fromQueue(events) },
      };

      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            yield* setupV2SnippetsEffect(context as never, {
              directory,
              globalDirectory: join(directory, "global-snippets"),
              homeDirectory: join(directory, "home"),
              skillDirectory,
            });
            const request = {
              sessionID: "effect-session",
              messages: [
                { id: "effect-message", role: "user", content: [{ type: "text", text: "#proof" }] },
              ],
            };
            yield* contextHook?.(request as never) ?? Effect.void;
            expect(request.messages[0].content[0].text).toBe("EFFECT_EXPANDED");

            const store = new DurableStore(directory, {
              homeDirectory: join(directory, "home"),
            });
            expect(
              Object.keys(
                JSON.parse(yield* Effect.promise(() => readFile(store.path, "utf8"))).sessions,
              ),
            ).toHaveLength(1);
            yield* Queue.offer(events, {
              type: "session.deleted",
              data: { sessionID: "effect-session" },
              location: { directory },
            });
            for (let attempt = 0; attempt < 50; attempt++) {
              const state = JSON.parse(yield* Effect.promise(() => readFile(store.path, "utf8")));
              if (Object.keys(state.sessions).length === 0) break;
              yield* Effect.sleep("10 millis");
            }
            expect(
              JSON.parse(yield* Effect.promise(() => readFile(store.path, "utf8"))).sessions,
            ).toEqual({});
          }),
        ),
      );
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  test("clears memory after a failed deletion and continues with a later successful deletion", async () => {
    const directory = await mkdtemp(join(tmpdir(), "opencode-snippets-v2-delete-resilience-"));
    const snippetDirectory = join(directory, ".opencode", "snippet");
    const skillDirectory = join(directory, "skill", "snippets");
    const homeDirectory = join(directory, "home");
    await mkdir(snippetDirectory, { recursive: true });
    await mkdir(skillDirectory, { recursive: true });
    await writeFile(
      join(snippetDirectory, "config.jsonc"),
      '{"experimental":{"injectBlocks":true}}',
    );
    await writeFile(join(snippetDirectory, "inject.md"), "<inject>ACTIVE</inject>");

    const queued: { event: unknown; done: () => void }[] = [];
    let wake: (() => void) | undefined;
    const emit = (event: unknown) => {
      const handled = new Promise<void>((done) => queued.push({ event, done }));
      wake?.();
      wake = undefined;
      return handled;
    };
    let contextHook: ((request: Record<string, unknown>) => Promise<void>) | undefined;
    const registration = { dispose: async () => {} };
    const context = {
      skill: { transform: async () => registration },
      session: {
        get: async () => ({ location: { directory } }),
        context: async () => [],
        hook: async (_name: string, callback: typeof contextHook) => {
          contextHook = callback;
          return registration;
        },
      },
      tool: { hook: async () => registration },
      event: {
        subscribe: ({ signal }: { signal: AbortSignal }) => ({
          async *[Symbol.asyncIterator]() {
            while (!signal.aborted) {
              if (queued.length === 0) {
                await new Promise<void>((resolve) => {
                  wake = resolve;
                  signal.addEventListener("abort", resolve, { once: true });
                });
              }
              if (signal.aborted) return;
              const event = queued.shift();
              if (event) {
                yield event.event;
                event.done();
              }
            }
          },
        }),
      },
    } as unknown as Plugin.Context;

    try {
      const cleanup = await setupV2Snippets(context, {
        directory,
        globalDirectory: join(directory, "global-snippets"),
        homeDirectory,
        skillDirectory,
      });
      const activate = async (sessionID: string, id: string) => {
        await contextHook?.({
          sessionID,
          messages: [{ id, role: "user", content: [{ type: "text", text: "#inject" }] }],
        });
      };
      await activate("failed-session", "failed-message");
      const store = new DurableStore(directory, { homeDirectory });
      const dataBackup = `${store.directory}.backup`;
      await Bun.sleep(0);
      await Bun.file(store.path).exists();
      await import("node:fs/promises").then(({ rename }) => rename(store.directory, dataBackup));
      await writeFile(store.directory, "blocks durable cleanup");
      const deletion = emit({ type: "session.deleted", data: { sessionID: "failed-session" } });

      let cleared = false;
      for (let attempt = 0; attempt < 50; attempt++) {
        const request = {
          sessionID: "failed-session",
          messages: [{ role: "assistant", content: [{ type: "text", text: "observe" }] }],
        };
        await contextHook?.(request);
        cleared = !request.messages.some(
          (message) => message.metadata?.["opencode-snippets:generated"] === "injection",
        );
        if (cleared) break;
        await Bun.sleep(10);
      }
      expect(cleared).toBe(true);

      // Memory clears before filesystem cleanup settles. Keep the failure in
      // place until the event consumer finishes handling the deletion.
      await deletion;
      await rm(store.directory, { force: true });
      await import("node:fs/promises").then(({ rename }) => rename(dataBackup, store.directory));
      await activate("successful-session", "successful-message");
      await emit({ type: "session.deleted", data: { sessionID: "successful-session" } });
      expect(Object.keys(JSON.parse(await readFile(store.path, "utf8")).sessions)).toHaveLength(1);
      await cleanup();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});

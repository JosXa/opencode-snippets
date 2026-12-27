import { describe, expect, test } from "bun:test";
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { createLibrary } from "../src/library";
import { text, withFixture } from "./v2-runtime.fixture";

// Real host tests are opt-in: they need the installed CLI and a built distribution.
// They capture provider requests rather than inferring hidden context from metadata.
describe.skipIf(process.env.SNIPPETS_TEST_V2 !== "1")("OpenCode 2 runtime", () => {
  for (const override of [false, true]) {
    test(
      `loads global snippets from ${override ? "OPENCODE_CONFIG_DIR" : "XDG_CONFIG_HOME"}`,
      () =>
        withFixture(async (host) => {
          const config = join(host.root, "config", "opencode");
          const selected = override ? join(host.root, "custom-config") : config;
          if (override) {
            host.env.OPENCODE_CONFIG_DIR = selected;
            await Bun.write(
              join(selected, "opencode.json"),
              await Bun.file(join(config, "opencode.json")).text(),
            );
          }
          await Bun.write(
            join(host.root, "home", ".config", "opencode", "snippet", "global-proof.md"),
            "WRONG_HOME",
          );
          await Bun.write(join(config, "snippet", "global-proof.md"), "WRONG_XDG");
          await Bun.write(join(selected, "snippets", "plural-proof.md"), "PLURAL_SELECTED");
          await Bun.write(
            join(selected, "snippet", "global-proof.md"),
            "SELECTED <append>GLOBAL_APPEND</append>",
          );
          const result = await host.run("#global-proof");
          expect(result.user.text).toContain("SELECTED");
          expect(result.user.text).toContain("GLOBAL_APPEND");
          expect(JSON.stringify(result.calls)).not.toContain("WRONG_");
          const plural = await host.submit("#plural-proof");
          expect(plural.user.text).toBe("PLURAL_SELECTED");
        }),
      120_000,
    );
  }

  test(
    "runs single-token CLI prompts and resumes their session",
    () =>
      withFixture(async (host) => {
        const first = await host.run("#nested");
        expect(first.user.text).toBe("PROJECT_CHOSEN");
        const second = await host.run("$local", { session: first.session });
        expect(second.user.text).toBe("↳ Loaded local");
        expect(second.session).toBe(first.session);
        expect(
          second.calls.at(-1)?.messages.some((message) => text(message).includes("LOCAL_BODY")),
        ).toBe(true);
      }),
    120_000,
  );

  test(
    "preserves a plain multiword CLI prompt with or without the snippets plugin",
    () =>
      withFixture(async (host) => {
        const prompt = "PLAIN WORDS";
        const installed = await host.run(prompt);
        const path = join(host.root, "config", "opencode", "opencode.json");
        const config = await Bun.file(path).json();
        config.plugins = [];
        await Bun.write(path, JSON.stringify(config));
        const control = await host.run(prompt);
        expect(control.user.text).toBe(installed.user.text);
      }),
    120_000,
  );

  test(
    "records CLI text-file inlining before the prompt hook",
    () =>
      withFixture(async (host) => {
        const file = join(host.directory, "cli.txt");
        await Bun.write(file, "CLI_ATTACHMENT #chosen");
        const result = await host.run("#chosen", { file });
        expect(result.user.files).toHaveLength(0);
        expect(result.user.text).toContain('<file name="cli.txt">');
        expect(result.user.text).toContain("CLI_ATTACHMENT PROJECT_CHOSEN");
        expect(
          result.calls
            .at(-1)
            ?.messages.some((message) => text(message).includes("CLI_ATTACHMENT PROJECT_CHOSEN")),
        ).toBe(true);
      }),
    120_000,
  );

  test(
    "sends one-shot requests with the same expanded history as a turn",
    () =>
      withFixture(async (host) => {
        const native = await host.start();
        try {
          const session = (
            await native.request<{ data: { id: string } }>("/api/session", {
              location: { directory: host.directory },
            })
          ).data.id;
          for (const prompt of ["FIRST $local", "SECOND #chosen"]) {
            await native.request(`/api/session/${session}/prompt`, { text: prompt });
            await native.request(`/api/experimental/session/${session}/wait`, {});
          }
          const turn = host.requests.findLast((request) =>
            JSON.stringify(request).includes("SECOND PROJECT_CHOSEN"),
          );
          await native.request(`/api/session/${session}/generate`, { prompt: "ONE_SHOT #chosen" });
          const generated = host.requests.findLast((request) =>
            JSON.stringify(request).includes("ONE_SHOT"),
          );
          expect(JSON.stringify(turn?.messages)).toContain("LOCAL_BODY");
          expect(generated?.messages.slice(0, turn?.messages.length)).toEqual(turn?.messages ?? []);
          expect(text(generated?.messages.at(-1) as never)).toBe("ONE_SHOT #chosen");
        } finally {
          await native.stop();
        }
      }),
    120_000,
  );

  test(
    "cancels queued input without activating its hidden skills or injections",
    () =>
      withFixture(async (host) => {
        const native = await host.start();
        try {
          const session = (
            await native.request<{ data: { id: string } }>("/api/session", {
              location: { directory: host.directory },
            })
          ).data.id;
          const queued = await native.request<{ data: { id: string } }>(
            `/api/session/${session}/prompt`,
            {
              text: "#persist $local",
              delivery: "queue",
              resume: false,
            },
          );
          expect(host.requests).toHaveLength(0);
          await native.request(
            `/api/session/${session}/inbox/${queued.data.id}`,
            undefined,
            "DELETE",
          );
          await native.request(`/api/session/${session}/prompt`, { text: "ACTIVE #chosen" });
          await native.request(`/api/experimental/session/${session}/wait`, {});
          const call = host.requests.findLast((request) => request.tools?.length);
          expect(call).toBeDefined();
          expect(JSON.stringify(call)).not.toContain("PERSISTENT_CONTEXT");
          expect(
            call?.messages.some((message) =>
              text(message).includes('<skill_content name="local">'),
            ),
          ).toBe(false);
          expect(call?.messages.some((message) => text(message) === "ACTIVE PROJECT_CHOSEN")).toBe(
            true,
          );
        } finally {
          await native.stop();
        }
      }),
    120_000,
  );

  test(
    "persists Unicode, escaped references, aliases and native skill loads",
    () =>
      withFixture(async (host) => {
        await host.verify();
        const result = await host.submit("👩‍💻 #nested #_chosen #unknown $host:proof");
        expect(result.user.text).toBe("👩‍💻 PROJECT_CHOSEN #_chosen #unknown ↳ Loaded Host proof");
        expect(result.user.text).not.toContain("HOST_BODY");
        const messages = result.calls.at(-1)?.messages ?? [];
        const visible = messages.findIndex(
          (message) => message.role === "user" && text(message) === result.user.text,
        );
        expect(visible).toBeGreaterThanOrEqual(0);
        expect(text(messages[visible + 1])).toContain('<skill_content name="Host proof">');
        expect(text(messages[visible + 1])).toContain("HOST_BODY PROJECT_CHOSEN");
        expect(JSON.stringify(messages)).not.toContain("DISK_BODY_MUST_NOT_LOAD");
        expect(result.user.metadata?.["opencode-snippets:submitted"].hidden).toHaveLength(0);
      }),
    120_000,
  );

  test(
    "delivers loaded skills directly below a queued prompt",
    () =>
      withFixture(async (host) => {
        const native = await host.start();
        try {
          const session = (
            await native.request<{ data: { id: string } }>("/api/session", {
              location: { directory: host.directory },
            })
          ).data.id;
          await native.request(`/api/session/${session}/prompt`, { text: "FIRST #chosen" });
          await native.request(`/api/session/${session}/prompt`, {
            text: "QUEUED $local",
            delivery: "queue",
          });
          await native.request(`/api/experimental/session/${session}/wait`, {});
          const contents = host.requests.map((request) => request.messages.map(text));
          const queued = contents.find((messages) => messages.includes("QUEUED ↳ Loaded local"));
          const visible = queued?.indexOf("QUEUED ↳ Loaded local") ?? -1;
          expect(visible).toBeGreaterThan(queued?.indexOf("FIRST PROJECT_CHOSEN") ?? -1);
          expect(queued?.[visible + 1]).toStartWith('<skill_content name="local">');
          expect(
            contents.at(-1)?.filter((content) => content.startsWith("<skill_content")),
          ).toHaveLength(1);
        } finally {
          await native.stop();
        }
      }),
    120_000,
  );

  test(
    "keeps attached text literal beside an expanded prompt and hidden skill",
    () =>
      withFixture(async (host) => {
        const file = join(host.directory, "notes.txt");
        const attachment =
          "ATTACHED #chosen $local #skill(local) !`printf x >> attachment-ran.txt`";
        await Bun.write(file, attachment);
        const result = await host.submit("#chosen #skill(local)", { file, skills: ["host:proof"] });
        expect(result.user.text).toBe("PROJECT_CHOSEN ↳ Loaded local");
        expect(result.user.files).toHaveLength(1);
        const messages = result.calls.at(-1)?.messages ?? [];
        expect(messages.some((message) => text(message).includes(attachment))).toBe(true);
        expect(messages.some((message) => text(message).includes("HOST_BODY #chosen"))).toBe(true);
        expect(
          messages.filter((message) => text(message).includes('<skill_content name="local">')),
        ).toHaveLength(1);
        expect(await Bun.file(join(host.directory, "attachment-ran.txt")).exists()).toBe(false);
      }),
    120_000,
  );

  test(
    "accepts an attachment-only submission without expanding its contents",
    () =>
      withFixture(async (host) => {
        const file = join(host.directory, "only.txt");
        const attachment = "ATTACHMENT_ONLY #chosen #skill(local)";
        await Bun.write(file, attachment);
        const result = await host.submit("", { file });
        expect(result.user.text).toBe("");
        expect(result.user.files).toHaveLength(1);
        const messages = result.calls.at(-1)?.messages ?? [];
        expect(messages.some((message) => text(message).includes(attachment))).toBe(true);
        expect(
          messages.some((message) => text(message).includes('<skill_content name="local">')),
        ).toBe(false);
      }),
    120_000,
  );

  test(
    "restores context across process restart and fork without replaying shell commands",
    () =>
      withFixture(async (host) => {
        const first = await host.submit("#once $local #persist");
        expect(first.user.text).toBe("SHELL_PROOF ↳ Loaded local VISIBLE_PERSIST");
        await host.write("once", "CHANGED_SHELL_SNIPPET");
        await Bun.write(
          join(host.directory, ".opencode", "skills", "local", "SKILL.md"),
          "---\nname: local\ndescription: Edited fixture\n---\nCHANGED_SKILL_BODY",
        );
        const resumed = await host.submit("RESUMED #chosen", { session: first.session });
        const forked = await host.submit("FORKED #chosen", { session: first.session, fork: true });
        expect(resumed.session).toBe(first.session);
        expect(forked.session).not.toBe(first.session);
        for (const result of [first, resumed, forked]) {
          const messages = result.calls.at(-1)?.messages ?? [];
          expect(
            messages.filter((message) => text(message).includes('<skill_content name="local">')),
          ).toHaveLength(1);
          // The host may append system-update text to the same user message.
          expect(
            messages.filter((message) => text(message).includes("PERSISTENT_CONTEXT")),
          ).toHaveLength(1);
          expect(JSON.stringify(messages)).toContain("LOCAL_BODY PROJECT_CHOSEN");
          expect(JSON.stringify(messages)).not.toContain("CHANGED_SKILL_BODY");
          expect(await Bun.file(join(host.directory, "count.txt")).text()).toBe("x");
        }
        expect(forked.saved.messages.filter((message) => message.type === "user")).toHaveLength(3);
        const original = await host.exported(first.session);
        expect(original.messages.filter((message) => message.type === "user")).toHaveLength(2);
        expect(JSON.stringify(original)).not.toContain("FORKED");
      }),
    120_000,
  );

  test(
    "uses library changes for new submissions without executing removed management commands",
    () =>
      withFixture(async (host) => {
        const library = createLibrary(
          host.directory,
          join(host.root, "config", "opencode", "snippet"),
        );
        await library.create(
          "made",
          "project",
          "---\naliases: [mk]\n---\n#chosen !`printf x >> command-ran.txt`",
        );
        expect(await Bun.file(join(host.directory, "command-ran.txt")).exists()).toBe(false);
        const removed = '/snippets add gone "REMOVED" --project';
        expect((await host.submit(removed)).user.text).toBe(removed);
        expect(await Bun.file(join(host.snippets, "gone.md")).exists()).toBe(false);
        const expanded = await host.submit("#mk");
        expect(expanded.user.text).toContain("PROJECT_CHOSEN");
        expect(await Bun.file(join(host.directory, "command-ran.txt")).text()).toBe("x");
        const file = (await library.list()).files.find((file) => file.name === "made");
        if (!file) throw new Error("Missing created snippet");
        await library.save(file, "EDITED_AFTER_ADD");
        await host.submit("continue", { session: expanded.session });
        expect(await Bun.file(join(host.snippets, "made.md")).text()).toBe("EDITED_AFTER_ADD");
        const deleted = await host.submit("/snippets delete made");
        expect(deleted.user.text).toBe("/snippets delete made");
        expect(await Bun.file(join(host.snippets, "made.md")).text()).toBe("EDITED_AFTER_ADD");
        expect((await host.submit("#made")).user.text).toBe("EDITED_AFTER_ADD");
        await library.remove({ ...file, raw: "EDITED_AFTER_ADD" });
        expect(await Bun.file(join(host.snippets, "made.md")).exists()).toBe(false);
        expect((await host.submit("#mk")).user.text).toBe("#mk");
      }),
    120_000,
  );

  test(
    "isolates project overrides and injections while sharing HOME and database",
    () =>
      withFixture(async (host) => {
        const other = join(host.root, "other");
        await mkdir(join(other, ".opencode", "snippet"), { recursive: true });
        await Bun.write(join(other, ".opencode", "snippet", "chosen.md"), "OTHER_PROJECT");
        const first = await host.submit("#chosen #persist");
        const second = await host.submit("#chosen", { directory: other });
        expect(first.user.text).toBe("PROJECT_CHOSEN VISIBLE_PERSIST");
        expect(second.user.text).toBe("OTHER_PROJECT");
        expect(JSON.stringify(second.calls)).not.toContain("PERSISTENT_CONTEXT");
        await rm(join(other, ".opencode", "snippet", "chosen.md"));
        expect((await host.submit("#chosen", { directory: other })).user.text).toBe(
          "GLOBAL_CHOSEN",
        );
        expect((await host.submit("#chosen", { session: first.session })).user.text).toBe(
          "PROJECT_CHOSEN",
        );
      }),
    120_000,
  );

  test(
    "respects disabled experimental flags without disabling ordinary expansion",
    () =>
      withFixture(async (host) => {
        await host.configure(false);
        await host.write("load", "$local #skill(local)");
        const result = await host.submit('#nested #load <skill name="local" /> #persist #once');
        expect(result.user.text).toBe(
          'PROJECT_CHOSEN $local #skill(local) <skill name="local" /> VISIBLE_PERSIST<inject>PERSISTENT_CONTEXT</inject> SHELL_PROOF',
        );
        const messages = result.calls.at(-1)?.messages ?? [];
        expect(messages.filter((message) => message.role === "user")).toHaveLength(1);
        expect(JSON.stringify(messages)).not.toContain("LOCAL_BODY");
      }),
    120_000,
  );

  test(
    "loads nested dollar IDs without changing literal regions or shell variables",
    () =>
      withFixture(async (host) => {
        await host.write("load", "$host:proof");
        await host.write("answer", "---\nfields:\n  text: {type: textarea}\n---\n{{text}}");
        const literal =
          "`$host:proof`\n```sh\n$host:proof\n```\n\\$host:proof $host:proof$ $HOME /\\$host:proof\\b/";
        const result = await host.submit(
          `${literal}\n#answer(text="$host:proof") !\`host=VARIABLE; printf '%s' "$host"\` #load #skill(local)`,
        );
        expect(result.user.text).toBe(
          `${literal}\n$host:proof VARIABLE ↳ Loaded Host proof ↳ Loaded local`,
        );
        const messages = result.calls.at(-1)?.messages ?? [];
        const hidden = messages.filter((message) =>
          text(message).includes('<skill_content name="Host proof">'),
        );
        expect(hidden).toHaveLength(1);
        expect(text(hidden[0])).toContain("HOST_BODY PROJECT_CHOSEN");
        expect(text(hidden[0]).match(/<skill_content /g)).toHaveLength(2);
      }),
    120_000,
  );

  test(
    "leaves synthetic text from other plugins literal",
    () =>
      withFixture(async (host) => {
        const native = await host.start();
        try {
          const session = (
            await native.request<{ data: { id: string } }>("/api/session", {
              location: { directory: host.directory },
            })
          ).data.id;
          await native.request(`/api/session/${session}/synthetic`, {
            text: "OTHER_PLUGIN #chosen",
            metadata: { source: "other-plugin" },
            resume: false,
          });
          await native.request(`/api/session/${session}/prompt`, { text: "REAL #chosen" });
          await native.request(`/api/experimental/session/${session}/wait`, {});
          const contents = (host.requests.at(-1)?.messages ?? []).map(text);
          expect(contents).toContain("OTHER_PLUGIN #chosen");
          expect(contents).toContain("REAL PROJECT_CHOSEN");
        } finally {
          await native.stop();
        }
      }),
    120_000,
  );

  test(
    "expands typed question answers before the model reads them",
    () =>
      withFixture(async (host) => {
        const result = await host.submit("USE_QUESTION_TOOL");
        const tools = (result.calls.at(-1)?.messages ?? []).filter(
          (message) => message.role === "tool",
        );
        expect(tools.map(text)).toEqual([
          'User has answered your questions: "Which #chosen?"="TYPED_ANSWER PROJECT_CHOSEN". You can now continue with the user\'s answers in mind.',
        ]);
      }),
    120_000,
  );

  test(
    "expands native skill-tool output and preserves hidden context through continuation",
    () =>
      withFixture(async (host) => {
        const result = await host.submit("#skill(local) #persist USE_NATIVE_TOOL");
        expect(result.calls).toHaveLength(2);
        for (const call of result.calls) {
          expect(
            call.messages.filter((message) =>
              text(message).includes('<skill_content name="local">'),
            ),
          ).toHaveLength(1);
          expect(
            call.messages.filter((message) => text(message) === "PERSISTENT_CONTEXT"),
          ).toHaveLength(1);
        }
        const tools = result.calls[1].messages.filter((message) => message.role === "tool");
        expect(tools).toHaveLength(1);
        expect(text(tools[0])).toContain("TOOL_BEGIN PROJECT_CHOSEN");
        expect(text(tools[0])).toContain("TOOL_END");
        expect(text(tools[0])).not.toContain("TOOL_INJECTION");
      }),
    120_000,
  );
});

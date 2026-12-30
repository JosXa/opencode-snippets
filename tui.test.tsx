import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RGBA, TextareaRenderable } from "@opentui/core";
import { createTestRenderer } from "@opentui/core/testing";
import { type JSX, render } from "@opentui/solid";
import plugin from "./tui.js";

let root: string | undefined;
let destroyRenderer: (() => void) | undefined;
const environment = { VISUAL: process.env.VISUAL, EDITOR: process.env.EDITOR };
const color = RGBA.fromHex("#808080");
const theme = {
  background: { base: color, raised: { high: color }, action: { primary: { focused: color } } },
  text: { base: color, muted: color, action: { primary: { focused: color } } },
  border: { base: color },
};

afterEach(async () => {
  destroyRenderer?.();
  destroyRenderer = undefined;
  if (root) await rm(root, { recursive: true, force: true });
  root = undefined;
  for (const key of ["VISUAL", "EDITOR"] as const) {
    if (environment[key] === undefined) delete process.env[key];
    else process.env[key] = environment[key];
  }
});

describe("V2 TUI plugin", () => {
  test("external saves update completion names, aliases and field definitions", async () => {
    root = await mkdtemp(join(tmpdir(), "snippets-live-tui-"));
    const globalDirectory = join(root, "snippets");
    const screen = await createTestRenderer({ width: 90, height: 24 });
    destroyRenderer = () => screen.renderer.destroy();
    const editor = new TextareaRenderable(screen.renderer, { id: "prompt", width: 90, height: 3 });
    editor.traits = { capture: ["tab"], ...{ owner: "opencode", role: "prompt" } };
    screen.renderer.root.add(editor);
    let footer: (input: { mode: "normal"; showDetails: boolean }) => JSX.Element = () => null;
    const forms: boolean[] = [];
    const dispose = await plugin.setup({
      location: { directory: root },
      data: { on: () => () => {} },
      theme,
      options: { globalDirectory },
      renderer: screen.renderer,
      client: { skill: { list: async () => ({ data: [] }) } },
      keymap: { mode: { current: () => "base" }, layer() {} },
      ui: {
        router: { register: () => () => {}, current: () => ({ type: "home" }) },
        slot: ({ render }: { render: typeof footer }) => {
          footer = render;
          return () => {};
        },
        toast: { show() {} },
        dialog: {
          set() {
            forms.push(true);
          },
          show() {},
        },
      },
    } as never);
    try {
      await render(() => footer({ mode: "normal", showDetails: true }), screen.renderer);
      editor.focus();
      editor.insertText("#live");
      await mkdir(globalDirectory);
      const file = join(globalDirectory, "live.md");
      await writeFile(file, "---\naliases: [leaf]\ndescription: First description\n---\nFirst");
      await Bun.sleep(200);
      screen.mockInput.pressTab();
      expect(editor.plainText).toBe("#live ");
      editor.setText("#leaf");
      editor.gotoLineEnd();
      screen.mockInput.pressTab();
      expect(editor.plainText).toBe("#leaf ");
      await writeFile(
        file,
        "---\naliases: [green]\ndescription: Updated description\nfields:\n  plant: {}\n---\n{{plant}}",
      );
      await Bun.sleep(200);
      editor.setText("#green");
      editor.gotoLineEnd();
      await Bun.sleep(50);
      screen.mockInput.pressTab();
      expect(forms).toEqual([true]);
    } finally {
      dispose?.();
    }
  });
  test("escaped #_ completion inserts a literal reference without forms", async () => {
    root = await mkdtemp(join(tmpdir(), "snippets-escaped-tui-"));
    const globalDirectory = join(root, "snippets");
    await mkdir(globalDirectory);
    await writeFile(join(globalDirectory, "interpret.md"), "---\naliases: [restate]\n---\nRestate");
    await writeFile(
      join(globalDirectory, "options.md"),
      "---\nfields:\n  count: {}\n---\nPick {{count}}",
    );
    const screen = await createTestRenderer({ width: 90, height: 24 });
    destroyRenderer = () => screen.renderer.destroy();
    const editor = new TextareaRenderable(screen.renderer, { id: "prompt", width: 90, height: 3 });
    editor.traits = { capture: ["tab"], ...{ owner: "opencode", role: "prompt" } };
    screen.renderer.root.add(editor);
    let footer: (input: { mode: "normal"; showDetails: boolean }) => JSX.Element = () => null;
    const forms: boolean[] = [];
    const dispose = await plugin.setup({
      location: { directory: root },
      data: { on: () => () => {} },
      theme,
      options: { globalDirectory },
      renderer: screen.renderer,
      client: { skill: { list: async () => ({ data: [] }) } },
      keymap: { mode: { current: () => "base" }, layer() {} },
      ui: {
        router: { register: () => () => {}, current: () => ({ type: "home" }) },
        slot: ({ render }: { render: typeof footer }) => {
          footer = render;
          return () => {};
        },
        toast: { show() {} },
        dialog: {
          set() {
            forms.push(true);
          },
          show() {},
        },
      },
    } as never);
    try {
      await render(() => footer({ mode: "normal", showDetails: true }), screen.renderer);
      editor.focus();
      editor.insertText("so #_resta");
      await Bun.sleep(200);
      screen.mockInput.pressTab();
      expect(editor.plainText).toBe("so #_restate ");
      editor.setText("#_opt");
      editor.gotoLineEnd();
      await Bun.sleep(50);
      screen.mockInput.pressTab();
      expect(editor.plainText).toBe("#_options ");
      expect(forms).toEqual([]);
    } finally {
      dispose?.();
    }
  });

  test("skill updates from the host refresh skill completion", async () => {
    root = await mkdtemp(join(tmpdir(), "snippets-skill-updates-"));
    const screen = await createTestRenderer({ width: 90, height: 24 });
    destroyRenderer = () => screen.renderer.destroy();
    const editor = new TextareaRenderable(screen.renderer, { id: "prompt", width: 90, height: 3 });
    editor.traits = { capture: ["tab"], ...{ owner: "opencode", role: "prompt" } };
    screen.renderer.root.add(editor);
    let footer: (input: { mode: "normal"; showDetails: boolean }) => JSX.Element = () => null;
    const installed: { id: string; description: string }[] = [];
    const listeners = new Map<string, () => void>();
    const unsubscribed: string[] = [];
    const dispose = await plugin.setup({
      location: { directory: root },
      data: {
        on: (type: string, handler: () => void) => {
          listeners.set(type, handler);
          return () => unsubscribed.push(type);
        },
      },
      theme,
      options: { globalDirectory: join(root, "snippets") },
      renderer: screen.renderer,
      client: { skill: { list: async () => ({ data: [...installed] }) } },
      keymap: { mode: { current: () => "base" }, layer() {} },
      ui: {
        router: { register: () => () => {}, current: () => ({ type: "home" }) },
        slot: ({ render }: { render: typeof footer }) => {
          footer = render;
          return () => {};
        },
        toast: { show() {} },
        dialog: { set() {}, show() {} },
      },
    } as never);
    try {
      await render(() => footer({ mode: "normal", showDetails: true }), screen.renderer);
      installed.push({ id: "fresh-skill", description: "Installed while running" });
      listeners.get("skill.updated")?.();
      await Bun.sleep(50);
      editor.focus();
      editor.insertText("$fresh");
      await Bun.sleep(50);
      screen.mockInput.pressTab();
      expect(editor.plainText).toBe("$fresh-skill ");
    } finally {
      dispose?.();
    }
    expect(unsubscribed).toEqual(["skill.updated", "server.connected"]);
  });
  for (const [outage, skillList] of [
    ["fails", () => Promise.reject(new Error("The socket connection was closed unexpectedly"))],
    ["never answers", () => new Promise<never>(() => {})],
  ] as const) {
    test(`completion works while the skill request ${outage} and gains skills after a reconnect`, async () => {
      root = await mkdtemp(join(tmpdir(), "snippets-server-outage-"));
      await mkdir(join(root, "snippets"));
      await writeFile(join(root, "snippets", "local-note.md"), "Local");
      const screen = await createTestRenderer({ width: 90, height: 24 });
      destroyRenderer = () => screen.renderer.destroy();
      const editor = new TextareaRenderable(screen.renderer, {
        id: "prompt",
        width: 90,
        height: 3,
      });
      editor.traits = { capture: ["tab"], ...{ owner: "opencode", role: "prompt" } };
      screen.renderer.root.add(editor);
      let footer: (input: { mode: "normal"; showDetails: boolean }) => JSX.Element = () => null;
      const listeners = new Map<string, () => void>();
      let list: () => Promise<{ data: { id: string; description: string }[] }> = skillList;
      const setup = Promise.resolve(
        plugin.setup({
          location: { directory: root },
          data: {
            on: (type: string, handler: () => void) => {
              listeners.set(type, handler);
              return () => listeners.delete(type);
            },
          },
          theme,
          options: { globalDirectory: join(root, "snippets") },
          renderer: screen.renderer,
          client: { skill: { list: () => list() } },
          keymap: { mode: { current: () => "base" }, layer() {} },
          ui: {
            router: { register: () => () => {}, current: () => ({ type: "home" }) },
            slot: ({ render }: { render: typeof footer }) => {
              footer = render;
              return () => {};
            },
            toast: { show() {} },
            dialog: { set() {}, show() {} },
          },
        } as never),
      );
      const dispose = await Promise.race([
        setup,
        Bun.sleep(1000).then(() => Promise.reject(new Error("setup waits for the skill request"))),
      ]);
      try {
        await render(() => footer({ mode: "normal", showDetails: true }), screen.renderer);
        editor.focus();
        editor.insertText("#local");
        await Bun.sleep(50);
        screen.mockInput.pressTab();
        expect(editor.plainText).toBe("#local-note ");

        list = async () => ({ data: [{ id: "server-skill", description: "Back online" }] });
        listeners.get("server.connected")?.();
        await Bun.sleep(50);
        editor.setText("");
        editor.insertText("$server");
        await Bun.sleep(50);
        screen.mockInput.pressTab();
        expect(editor.plainText).toBe("$server-skill ");
      } finally {
        dispose?.();
      }
      expect([...listeners.keys()]).toEqual([]);
    });
  }
  for (const phase of ["confirmation", "reload", "editor"] as const) {
    test(`a different prompt keeps focus during delayed ${phase}`, async () => {
      root = await mkdtemp(join(tmpdir(), "snippets-focus-"));
      const globalDirectory = join(root, "snippets");
      const script = join(root, "editor.mjs");
      const started = join(root, "started");
      const released = join(root, "released");
      await Bun.write(
        script,
        `await Bun.write(${JSON.stringify(started)}, "started"); ${phase === "editor" ? `while (!await Bun.file(${JSON.stringify(released)}).exists()) await Bun.sleep(5);` : ""} await Bun.write(process.argv[2], "saved");`,
      );
      process.env.VISUAL = `"${process.execPath}" "${script}"`;
      const screen = await createTestRenderer({ width: 80, height: 24 });
      destroyRenderer = () => screen.renderer.destroy();
      const original = new TextareaRenderable(screen.renderer, {
        id: "original",
        width: 80,
        height: 2,
      });
      const replacement = new TextareaRenderable(screen.renderer, {
        id: "replacement",
        width: 80,
        height: 2,
      });
      for (const editor of [original, replacement]) {
        editor.traits = { capture: ["tab"], ...{ owner: "opencode", role: "prompt" } };
        screen.renderer.root.add(editor);
      }
      const gate = Promise.withResolvers<void>();
      let waiting = false;
      let loads = 0;
      let footer: (input: { mode: "normal"; showDetails: boolean }) => JSX.Element = () => null;
      const dispose = await plugin.setup({
        location: { directory: root },
        data: { on: () => () => {} },
        theme,
        options: { globalDirectory },
        renderer: screen.renderer,
        client: {
          skill: {
            list: async () => {
              loads++;
              if (phase === "reload" && loads > 1) {
                waiting = true;
                await gate.promise;
              }
              return { data: [] };
            },
          },
        },
        keymap: { mode: { current: () => "base" }, layer() {} },
        ui: {
          router: {
            register: () => () => {},
            current: () => ({ type: "home" }),
            navigate: () => {},
          },
          toast: { show() {} },
          slot: ({ render }: { render: typeof footer }) => {
            footer = render;
            return () => {};
          },
          dialog: {
            confirm: async () => {
              if (phase === "confirmation") {
                waiting = true;
                await gate.promise;
              }
              return true;
            },
          },
        },
      } as never);
      await render(() => footer({ mode: "normal", showDetails: true }), screen.renderer);
      original.focus();
      original.insertText("#new-draft");
      screen.mockInput.pressTab();
      for (let attempt = 0; attempt < 100; attempt++) {
        if (waiting || (phase === "editor" && (await Bun.file(started).exists()))) break;
        await Bun.sleep(10);
      }
      expect(phase === "editor" ? await Bun.file(started).exists() : waiting).toBe(true);
      replacement.focus();
      replacement.insertText("different prompt");
      gate.resolve();
      await Bun.write(released, "release");
      await Bun.sleep(150);
      expect(screen.renderer.currentFocusedEditor?.id).toBe(replacement.id);
      expect(original.plainText).toBe("#new-draft");
      expect(replacement.plainText).toBe("different prompt");
      dispose?.();
    });
  }
  test("registers only /snippets, opens the library and retains the field-edit shortcut", async () => {
    root = await mkdtemp(join(tmpdir(), "snippets-v2-tui-"));
    const project = join(root, "project");
    const globalDirectory = join(root, "isolated-global");
    const commands: { id?: string; slash?: { name: string }; bind?: string; run: () => void }[] =
      [];
    const destinations: unknown[] = [];
    const screen = await createTestRenderer({ width: 80, height: 24 });
    destroyRenderer = () => screen.renderer.destroy();
    const slots: ((input: { mode: "normal"; showDetails: boolean }) => JSX.Element)[] = [];

    const dispose = await plugin.setup({
      location: { directory: project },
      data: { on: () => () => {} },
      theme,
      options: { globalDirectory, homeDirectory: root },
      client: { skill: { list: async () => ({ data: [] }) } },
      ui: {
        router: {
          register: () => () => {},
          current: () => ({ type: "home" }),
          navigate: (destination: unknown) => destinations.push(destination),
        },
        slot: ({ render }: { render: (typeof slots)[number] }) => {
          slots.push(render);
          return () => {};
        },
        dialog: {
          show: () => undefined,
          set: () => undefined,
          clear: () => undefined,
          select: async () => undefined,
        },
      },
      keymap: {
        mode: { current: () => "base" },
        layer: (definition: () => { commands?: typeof commands }) => {
          commands.push(...(definition().commands ?? []));
        },
      },
      renderer: screen.renderer,
    } as never);
    await render(
      () => slots.map((slot) => slot({ mode: "normal", showDetails: true })),
      screen.renderer,
    );
    expect(commands.flatMap((command) => (command.slash ? [command.slash.name] : []))).toEqual([
      "snippets",
    ]);
    expect(commands.map((command) => command.id)).toEqual([
      "snippets.library",
      "snippets.edit-fields",
    ]);
    expect(commands.find((command) => command.id === "snippets.edit-fields")?.bind).toBe("ctrl+g");
    commands.find((command) => command.id === "snippets.library")?.run();
    expect(destinations).toEqual([{ type: "plugin", name: "snippets-library" }]);
    dispose?.();
  });

  for (const outcome of [
    "saved",
    "cancelled",
    "missing",
    "failed",
    "collision",
    "invalid",
  ] as const) {
    test(`unmatched-trigger editor workflow: ${outcome}`, async () => {
      root = await mkdtemp(join(tmpdir(), "snippets-v2-tui-unmatched-"));
      const project = join(root, "project");
      const globalDirectory = join(root, "isolated-global");
      await mkdir(project, { recursive: true });
      await mkdir(globalDirectory, { recursive: true });
      await writeFile(join(globalDirectory, "global-only.md"), "CUSTOM_GLOBAL");
      const script = join(root, "fake editor.mjs");
      const opened = join(root, "opened.txt");
      await Bun.write(
        script,
        `await Bun.write(${JSON.stringify(opened)}, process.argv[2]);\n${outcome === "failed" ? 'await Bun.write(process.argv[2], "Saved before failure"); process.exit(7);' : 'await Bun.write(process.argv[2], "Written in external editor");'}`,
      );
      const invalid = "---\naliases: [unterminated\n---\nSaved draft body";
      if (outcome === "invalid") {
        await Bun.write(
          script,
          `await Bun.write(${JSON.stringify(opened)}, process.argv[2]); await Bun.write(process.argv[2], ${JSON.stringify(invalid)});`,
        );
      }
      process.env.EDITOR = "must-not-run-fallback-editor";
      process.env.VISUAL = `"${process.execPath}" "${script}"`;
      if (outcome === "missing") {
        delete process.env.VISUAL;
        delete process.env.EDITOR;
      }
      const toasts: string[] = [];
      const confirmations: string[] = [];
      const screen = await createTestRenderer({ width: 80, height: 24 });
      destroyRenderer = () => screen.renderer.destroy();
      const editor = new TextareaRenderable(screen.renderer, {
        id: "prompt",
        width: 80,
        height: 3,
      });
      editor.traits = { capture: ["tab"], ...{ owner: "opencode", role: "prompt" } };
      screen.renderer.root.add(editor);
      let footer: (input: { mode: "normal"; showDetails: boolean }) => JSX.Element = () => null;

      const dispose = await plugin.setup({
        location: { directory: project },
        data: { on: () => () => {} },
        theme,
        options: { globalDirectory, homeDirectory: root },
        client: {
          skill: {
            list: async (input: unknown) => {
              expect(input).toEqual({ location: { directory: project } });
              return {
                data: [
                  { id: "plugin:remote", name: "Human title", description: "Native plugin skill" },
                ],
              };
            },
          },
        },
        ui: {
          router: {
            register: () => () => {},
            current: () => ({ type: "home" }),
            navigate: () => {},
          },
          toast: { show: ({ message }: { message: string }) => toasts.push(message) },
          slot: ({ render }: { render: typeof footer }) => {
            footer = render;
            return () => {};
          },
          dialog: {
            show: () => undefined,
            set: () => undefined,
            clear: () => undefined,
            confirm: async ({ message }: { message: string }) => {
              confirmations.push(message);
              if (outcome === "collision")
                await Bun.write(join(globalDirectory, "fresh-global.md"), "Concurrent draft");
              return outcome !== "cancelled";
            },
          },
        },
        keymap: {
          mode: { current: () => "base" },
          layer: () => {},
        },
        renderer: screen.renderer,
      } as never);
      await render(() => footer({ mode: "normal", showDetails: true }), screen.renderer);
      editor.focus();
      editor.insertText("中 #fresh-global");
      const cursor = editor.cursorOffset;
      editor.insertText(" tail");
      editor.cursorOffset = cursor;
      const marks = editor.editorView.extmarks;
      const mark = marks.create({
        start: cursor + 1,
        end: cursor + 5,
        virtual: true,
        data: { payload: "native attachment" },
      });
      const before = { ...marks.get(mark) };
      await Bun.sleep(50);
      // Creation is an explicit acceptance of the inline action, never an idle modal.
      screen.mockInput.pressTab();
      for (let attempt = 0; attempt < 100; attempt++) {
        if (outcome === "saved" && editor.plainText === "中 #fresh-global  tail") break;
        if (outcome === "cancelled" && confirmations.length) break;
        if (toasts.length) break;
        await Bun.sleep(10);
      }
      const file = Bun.file(join(globalDirectory, "fresh-global.md"));
      expect(
        await Bun.file(join(project, ".opencode", "snippet", "fresh-global.md")).exists(),
      ).toBe(false);
      expect(confirmations.length).toBe(outcome === "missing" ? 0 : 1);
      expect(await file.exists()).toBe(
        ["saved", "failed", "collision", "invalid"].includes(outcome),
      );
      expect(await Bun.file(opened).exists()).toBe(
        ["saved", "failed", "invalid"].includes(outcome),
      );
      if (outcome === "saved") {
        expect(await file.text()).toBe("Written in external editor");
        expect(await Bun.file(opened).text()).toBe(file.name);
        expect(editor.plainText).toBe("中 #fresh-global  tail");
        expect(toasts).toEqual([]);
      }
      if (outcome !== "saved") expect(editor.plainText).toBe("中 #fresh-global tail");
      if (outcome === "missing") expect(toasts[0]).toContain("VISUAL or EDITOR");
      if (outcome === "failed") expect(toasts[0]).toContain("7");
      if (outcome === "collision") {
        expect(await file.text()).toBe("Concurrent draft");
        expect(toasts[0]).toContain("Failed to create snippet");
      }
      expect(screen.renderer.currentFocusedEditor).toBe(editor);
      const delta = outcome === "saved" ? 1 : 0;
      expect(marks.get(mark)).toEqual({
        ...before,
        start: (before.start ?? 0) + delta,
        end: (before.end ?? 0) + delta,
      });
      if (outcome === "saved") {
        // Acceptance must see the reloaded registry immediately; otherwise this
        // partial tag starts another draft.
        editor.setText("#fresh-g");
        editor.gotoLineEnd();
        screen.mockInput.pressTab();
        expect(editor.plainText).toBe("#fresh-global ");
        expect(confirmations).toHaveLength(1);
      }
      if (outcome === "failed") {
        expect(await file.text()).toBe("Saved before failure");
        await Bun.write(
          script,
          'const content = await Bun.file(process.argv[2]).text(); await Bun.write(process.argv[2], content + " recovered");',
        );
        screen.mockInput.pressTab();
        for (let attempt = 0; attempt < 100; attempt++) {
          if (editor.plainText === "中 #fresh-global  tail" || toasts.length > 1) break;
          await Bun.sleep(10);
        }
        expect(toasts).toHaveLength(1);
        expect(confirmations).toHaveLength(2);
        expect(await Bun.file(file.name).text()).toBe("Saved before failure recovered");
        expect(editor.plainText).toBe("中 #fresh-global  tail");
      }
      if (outcome === "invalid") {
        expect(await file.text()).toBe(invalid);
        expect(toasts[0]).toContain("could not be loaded");
        expect(toasts[0]).toContain("reopen");
        await Bun.write(
          script,
          `const content = await Bun.file(process.argv[2]).text(); if (content !== ${JSON.stringify(invalid)}) process.exit(9); await Bun.write(process.argv[2], content.replace("aliases: [unterminated", "aliases: []"));`,
        );
        screen.mockInput.pressTab();
        for (let attempt = 0; attempt < 100; attempt++) {
          if (editor.plainText === "中 #fresh-global  tail" || toasts.length > 1) break;
          await Bun.sleep(10);
        }
        expect(toasts).toHaveLength(1);
        expect(confirmations).toHaveLength(2);
        expect(await Bun.file(file.name).text()).toBe(
          invalid.replace("aliases: [unterminated", "aliases: []"),
        );
        expect(editor.plainText).toBe("中 #fresh-global  tail");
      }
      editor.setText("#global-on");
      editor.gotoLineEnd();
      await Bun.sleep(50);
      screen.mockInput.pressTab();
      expect(editor.plainText).toBe("#global-only ");
      editor.setText("#skill(plugin:rem");
      editor.gotoLineEnd();
      await Bun.sleep(50);
      screen.mockInput.pressTab();
      expect(editor.plainText).toBe("$plugin:remote ");
      dispose?.();
    });
  }

  test("accepting an owned broken draft from a partial query reopens that draft and creates no new snippet file", async () => {
    root = await mkdtemp(join(tmpdir(), "snippets-v2-tui-partial-draft-"));
    const project = join(root, "project");
    const globalDirectory = join(root, "isolated-global");
    await mkdir(project, { recursive: true });
    await mkdir(globalDirectory, { recursive: true });
    const script = join(root, "fake editor.mjs");
    const opened = join(root, "opened.txt");
    const invalid = "---\naliases: [unterminated\n---\nSaved draft body";
    // The first editor session leaves the new draft with broken frontmatter.
    await Bun.write(
      script,
      `await Bun.write(${JSON.stringify(opened)}, process.argv[2]); await Bun.write(process.argv[2], ${JSON.stringify(invalid)});`,
    );
    process.env.EDITOR = "must-not-run-fallback-editor";
    process.env.VISUAL = `"${process.execPath}" "${script}"`;
    const toasts: string[] = [];
    const titles: string[] = [];
    const screen = await createTestRenderer({ width: 80, height: 24 });
    destroyRenderer = () => screen.renderer.destroy();
    const editor = new TextareaRenderable(screen.renderer, { id: "prompt", width: 80, height: 3 });
    editor.traits = { capture: ["tab"], ...{ owner: "opencode", role: "prompt" } };
    let footer: (input: { mode: "normal"; showDetails: boolean }) => JSX.Element = () => null;
    const dispose = await plugin.setup({
      location: { directory: project },
      data: { on: () => () => {} },
      theme,
      options: { globalDirectory, homeDirectory: root },
      client: { skill: { list: async () => ({ data: [] }) } },
      ui: {
        router: { register: () => () => {}, current: () => ({ type: "home" }), navigate: () => {} },
        toast: { show: ({ message }: { message: string }) => toasts.push(message) },
        slot: ({ render }: { render: typeof footer }) => {
          footer = render;
          return () => {};
        },
        dialog: {
          show: () => undefined,
          set: () => undefined,
          clear: () => undefined,
          confirm: async ({ title }: { title: string }) => {
            titles.push(title);
            return true;
          },
        },
      },
      keymap: { mode: { current: () => "base" }, layer: () => {} },
      renderer: screen.renderer,
    } as never);
    // Leave room above the prompt so the completion menu is visible on screen.
    await render(
      () => (
        <box paddingTop={12}>
          <box>
            {editor}
            {footer({ mode: "normal", showDetails: true })}
          </box>
        </box>
      ),
      screen.renderer,
    );
    editor.focus();
    editor.insertText("#fresh-global");
    await Bun.sleep(50);
    // Creating #fresh-global succeeds on disk, but the saved draft cannot be loaded.
    screen.mockInput.pressTab();
    for (let attempt = 0; attempt < 100 && !toasts.length; attempt++) await Bun.sleep(10);
    expect(toasts[0]).toContain("could not be loaded");
    expect(toasts[0]).toContain("reopen");
    const draft = join(globalDirectory, "fresh-global.md");
    expect(await Bun.file(draft).text()).toBe(invalid);

    // The second editor session repairs whatever file it is given.
    await Bun.write(
      script,
      `await Bun.write(${JSON.stringify(opened)}, process.argv[2]); const content = await Bun.file(process.argv[2]).text(); await Bun.write(process.argv[2], content.replace("aliases: [unterminated", "aliases: []"));`,
    );
    // The user follows the toast but only types a prefix; completion offers the broken draft.
    editor.setText("#fresh");
    editor.gotoLineEnd();
    await Bun.sleep(400);
    await screen.renderOnce();
    const frame = screen.captureCharFrame();
    expect(frame).toContain("#fresh-global");
    expect(frame).not.toContain("Add new Snippet");
    screen.mockInput.pressTab();
    for (let attempt = 0; attempt < 100; attempt++) {
      if (editor.plainText === "#fresh-global " || toasts.length > 1) break;
      await Bun.sleep(10);
    }

    // The confirmation names the draft the user picked, and the editor opens that same file.
    expect(titles).toEqual(["Create #fresh-global?", "Create #fresh-global?"]);
    expect(await Bun.file(opened).text()).toBe(draft);
    expect(await Bun.file(draft).text()).toBe(
      invalid.replace("aliases: [unterminated", "aliases: []"),
    );
    // Accepting the completion must not leave a stray snippet named after the typed prefix.
    expect(await Bun.file(join(globalDirectory, "fresh.md")).exists()).toBe(false);
    // Once repaired, the draft is inserted like any accepted completion.
    expect(toasts).toHaveLength(1);
    expect(editor.plainText).toBe("#fresh-global ");
    dispose?.();
  });
});

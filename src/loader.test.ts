import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { PATHS } from "../src/constants.js";
import { expandHashtags } from "../src/expander.js";
import { getSnippetForm } from "../src/fields.js";
import {
  createSnippet,
  deleteSnippet,
  ensureSnippetsDir,
  loadSnippets,
  validateSnippetName,
} from "../src/loader.js";

describe("loadSnippets - Dual Path Support", () => {
  let tempDir: string;
  let globalSnippetDir: string;
  let globalSnippetsDir: string;
  let projectDir: string;
  let projectSnippetDir: string;
  let projectSnippetsDir: string;
  const originalGlobalSnippetDir = PATHS.SNIPPETS_DIR;
  const originalGlobalSnippetsDir = PATHS.SNIPPETS_DIR_ALT;

  beforeEach(async () => {
    // Create temporary directories for testing
    tempDir = join(process.cwd(), ".test-temp");
    globalSnippetDir = join(tempDir, "global", "snippet");
    globalSnippetsDir = join(tempDir, "global", "snippets");
    projectDir = join(tempDir, "project");
    projectSnippetDir = join(projectDir, ".opencode", "snippet");
    projectSnippetsDir = join(projectDir, ".opencode", "snippets");

    await mkdir(globalSnippetDir, { recursive: true });
    await mkdir(projectSnippetDir, { recursive: true });

    Object.defineProperty(PATHS, "SNIPPETS_DIR", {
      value: globalSnippetDir,
      writable: true,
      configurable: true,
    });
    Object.defineProperty(PATHS, "SNIPPETS_DIR_ALT", {
      value: globalSnippetsDir,
      writable: true,
      configurable: true,
    });
  });

  afterEach(async () => {
    Object.defineProperty(PATHS, "SNIPPETS_DIR", {
      value: originalGlobalSnippetDir,
      writable: true,
      configurable: true,
    });
    Object.defineProperty(PATHS, "SNIPPETS_DIR_ALT", {
      value: originalGlobalSnippetsDir,
      writable: true,
      configurable: true,
    });

    // Clean up temporary directories
    await rm(tempDir, { recursive: true, force: true });
  });

  describe("Global snippets only", () => {
    it("loads ordered YAML fields, unused toggles, select arrays and aliases without changing the body", async () => {
      await Bun.write(
        join(globalSnippetDir, "form.md"),
        `---
aliases: [ask]
fields:
  task:
    label: Task description
    type: textarea
    required: true
  useGoal:
    type: checkbox
    default: true
  mode:
    type: select
    options: [quick, normal, thorough]
    default: normal
---
{{task}} / {{mode}}`,
      );
      const snippets = await loadSnippets(undefined, globalSnippetDir);
      expect(snippets.get("ask")).toBe(snippets.get("form"));
      expect(snippets.get("form")?.content).toBe("{{task}} / {{mode}}");
      const form = getSnippetForm("ask", snippets);
      expect(form.fields.map((field) => field.name)).toEqual(["task", "useGoal", "mode"]);
      expect(form.fields[1].label).toBe("Use Goal");
      expect(form.fields[2].options).toEqual(["quick", "normal", "thorough"]);
      expect(form.values).toEqual({ task: "", useGoal: true, mode: "normal" });
      expect(expandHashtags('#ask(task="line1\\nline2")', snippets).text).toBe(
        "line1\nline2 / normal",
      );
    });
    it("distinguishes omitted fields from an explicit empty mapping", async () => {
      await Bun.write(join(globalSnippetDir, "legacy.md"), "{{session_id}}");
      await Bun.write(
        join(globalSnippetDir, "declared.md"),
        "---\nfields: {}\n---\n{{session_id}}",
      );
      const snippets = await loadSnippets(undefined, globalSnippetDir);
      expect(Object.hasOwn(snippets.get("legacy") ?? {}, "fields")).toBe(false);
      expect(snippets.get("declared")?.fields).toEqual({});
      expect(expandHashtags("#legacy #declared", snippets).text).toBe("{{session_id}} ");
    });
    it.each([
      "fields:\n  target: {}\n  target: {required: true}",
      "fields: {}\nfields: {target: {}}",
      "fields:\n  target:\n    default: one\n    default: two",
      "fields: [unclosed",
    ])("keeps malformed YAML addressable and rejects it before expansion: %s", async (yaml) => {
      await Bun.write(join(globalSnippetDir, "broken.md"), `---\n${yaml}\n---\n!\`exit 99\``);
      for (let attempt = 0; attempt < 3; attempt++) {
        const snippets = await loadSnippets(undefined, globalSnippetDir);
        expect(snippets.get("broken")?.metadataError).toBeTruthy();
        expect(() => getSnippetForm("broken", snippets)).toThrow("invalid frontmatter");
        expect(() => expandHashtags("#broken", snippets)).toThrow("invalid frontmatter");
      }
    });
    it.each([
      "null",
      "[]",
      "text",
      "{x: null}",
      "{x: {render: false}}",
      "{x: {type: select, options: [quick, 3]}}",
      "{constructor: {}}",
      "{x: {unknown: true}}",
    ])("retains invalid YAML fields for actionable discovery errors: %s", async (schema) => {
      await Bun.write(
        join(globalSnippetDir, "invalid.md"),
        `---\nfields: ${schema}\n---\nBody !\`exit 99\``,
      );
      const snippets = await loadSnippets(undefined, globalSnippetDir);
      expect(snippets.has("invalid")).toBe(true);
      expect(Object.hasOwn(snippets.get("invalid") ?? {}, "fields")).toBe(true);
      expect(() => getSnippetForm("invalid", snippets)).toThrow();
      expect(() => expandHashtags("#invalid", snippets)).toThrow();
    });
    it("should load snippets with aliases", async () => {
      await writeFile(
        join(globalSnippetDir, "careful.md"),
        `---
aliases: safe
---
Think step by step. Double-check your work.`,
      );

      const snippets = await loadSnippets(undefined, globalSnippetDir);

      expect(snippets.size).toBe(2);
      expect(snippets.get("careful")?.content).toBe("Think step by step. Double-check your work.");
      expect(snippets.get("safe")?.content).toBe("Think step by step. Double-check your work.");
    });

    it("should load multiple snippets from global directory", async () => {
      await writeFile(join(globalSnippetDir, "snippet1.md"), "Content of snippet 1");
      await writeFile(join(globalSnippetDir, "snippet2.md"), "Content of snippet 2");

      const snippets = await loadSnippets(undefined, globalSnippetDir);

      expect(snippets.size).toBe(2);
      expect(snippets.get("snippet1")?.content).toBe("Content of snippet 1");
      expect(snippets.get("snippet2")?.content).toBe("Content of snippet 2");
    });
  });

  describe("Project snippets only", () => {
    it("skips a symlinked project snippet file even when its target is readable", async () => {
      const outside = join(tempDir, "outside-file.md");
      await writeFile(outside, "must not load");
      await symlink(outside, join(projectSnippetDir, "linked.md"));

      const snippets = await loadSnippets(projectDir, globalSnippetDir);

      expect(snippets.has("linked")).toBe(false);
    });

    it("rejects a symlinked project snippet directory that escapes the canonical root", async () => {
      const outside = join(tempDir, "outside");
      await rm(projectSnippetDir, { recursive: true, force: true });
      await mkdir(outside, { recursive: true });
      await writeFile(join(outside, "escaped.md"), "must not load");
      await symlink(outside, projectSnippetDir, "dir");

      await expect(loadSnippets(projectDir, globalSnippetDir)).rejects.toThrow(
        "must not be a symbolic link",
      );
      await expect(createSnippet("new", "must not write", {}, projectDir)).rejects.toThrow(
        "must not be a symbolic link",
      );
      await expect(deleteSnippet("escaped", projectDir, globalSnippetDir)).rejects.toThrow(
        "must not be a symbolic link",
      );
      expect(await Bun.file(join(outside, "escaped.md")).text()).toBe("must not load");
      expect(await Bun.file(join(outside, "new.md")).exists()).toBe(false);
    });

    it("should load snippets from project directory", async () => {
      await writeFile(
        join(projectSnippetDir, "project-specific.md"),
        "This is a project-specific snippet",
      );

      // Load with project directory
      const snippets = await loadSnippets(projectDir, globalSnippetDir);

      expect(snippets.size).toBe(1);
      expect(snippets.get("project-specific")?.content).toBe("This is a project-specific snippet");
    });

    it("should handle missing global directory when project exists", async () => {
      await writeFile(join(projectSnippetDir, "team-rule.md"), "Team rule 1");
      await writeFile(join(projectSnippetDir, "domain-knowledge.md"), "Domain knowledge");

      const snippets = await loadSnippets(projectDir, globalSnippetDir);

      expect(snippets.size).toBe(2);
      expect(snippets.get("team-rule")?.content).toBe("Team rule 1");
      expect(snippets.get("domain-knowledge")?.content).toBe("Domain knowledge");
    });
  });

  describe("Both global and project snippets", () => {
    it("should merge global and project snippets", async () => {
      // Create global snippet
      await writeFile(join(globalSnippetDir, "global.md"), "Global snippet content");

      // Create project snippet
      await writeFile(join(projectSnippetDir, "project.md"), "Project snippet content");

      const snippets = await loadSnippets(projectDir, globalSnippetDir);

      expect(snippets.size).toBe(2);
      expect(snippets.get("global")?.content).toBe("Global snippet content");
      expect(snippets.get("project")?.content).toBe("Project snippet content");
    });

    it("should allow project snippets to override global snippets", async () => {
      // Create global snippet
      await writeFile(join(globalSnippetDir, "careful.md"), "Global careful content");

      // Create project snippet with same name
      await writeFile(join(projectSnippetDir, "careful.md"), "Project-specific careful content");

      const snippets = await loadSnippets(projectDir, globalSnippetDir);

      // Project snippet should override global
      expect(snippets.get("careful")?.content).toBe("Project-specific careful content");
      expect(snippets.size).toBe(1);
    });
  });

  describe("Alias handling", () => {
    it("should handle multiple aliases from different sources", async () => {
      // Global snippet with aliases
      await writeFile(
        join(globalSnippetDir, "review.md"),
        `---
aliases:
  - pr
  - check
---
Global review guidelines`,
      );

      // Project snippet with aliases
      await writeFile(
        join(projectSnippetDir, "test.md"),
        `---
aliases:
  - tdd
  - testing
---
Project test guidelines`,
      );

      const snippets = await loadSnippets(projectDir, globalSnippetDir);

      expect(snippets.size).toBe(6); // review, pr, check, test, tdd, testing
      expect(snippets.get("review")?.content).toBe("Global review guidelines");
      expect(snippets.get("pr")?.content).toBe("Global review guidelines");
      expect(snippets.get("check")?.content).toBe("Global review guidelines");
      expect(snippets.get("test")?.content).toBe("Project test guidelines");
      expect(snippets.get("tdd")?.content).toBe("Project test guidelines");
      expect(snippets.get("testing")?.content).toBe("Project test guidelines");
    });

    it("should allow project to override global aliases", async () => {
      // Global snippet with aliases
      await writeFile(
        join(globalSnippetDir, "careful.md"),
        `---
aliases:
  - safe
  - cautious
---
Global careful`,
      );

      // Project snippet with same name but different aliases
      await writeFile(
        join(projectSnippetDir, "careful.md"),
        `---
aliases: safe
---
Project careful`,
      );

      const snippets = await loadSnippets(projectDir, globalSnippetDir);

      // Project should override with its aliases
      expect(snippets.get("careful")?.content).toBe("Project careful");
      expect(snippets.get("safe")?.content).toBe("Project careful");
      expect(snippets.get("cautious")?.content).toBeUndefined();
      expect(snippets.size).toBe(2);
    });
  });

  describe("Edge cases", () => {
    it("should handle empty snippet content", async () => {
      await writeFile(join(globalSnippetDir, "empty.md"), "");

      const snippets = await loadSnippets(undefined, globalSnippetDir);
      expect(snippets.size).toBe(1);
      expect(snippets.get("empty")?.content).toBe("");
    });

    it("should handle snippet with only metadata", async () => {
      await writeFile(
        join(globalSnippetDir, "metadata-only.md"),
        `---
description: "A snippet with only metadata"
aliases: meta
---`,
      );

      const snippets = await loadSnippets(undefined, globalSnippetDir);
      expect(snippets.size).toBe(2);
      expect(snippets.get("metadata-only")?.content).toBe("");
      expect(snippets.get("meta")?.content).toBe("");
    });

    it("expands an autoexpand snippet from a bare alias", async () => {
      await writeFile(
        join(globalSnippetDir, "interpret.md"),
        "---\naliases: restate\nautoexpand: true\n---\nRestate my request first.",
      );
      await writeFile(join(globalSnippetDir, "plain.md"), "Plain text.");

      const snippets = await loadSnippets(undefined, globalSnippetDir);
      const result = expandHashtags("Restate, then plain work", snippets, new Map(), {
        autoexpand: true,
      });
      expect(result.text).toBe("Restate, then plain work");
      expect(result.append).toEqual(["Restate my request first."]);
    });

    it("limits autoexpand to the listed words", async () => {
      await writeFile(
        join(globalSnippetDir, "interpret.md"),
        "---\nautoexpand: restate\n---\nRestate my request first.",
      );

      const snippets = await loadSnippets(undefined, globalSnippetDir);
      const expand = (text: string) =>
        expandHashtags(text, snippets, new Map(), { autoexpand: true }).append;
      expect(expand("how do you interpret this")).toEqual([]);
      expect(expand("restate it")).toEqual(["Restate my request first."]);
    });

    it("never autoexpands templated snippets", async () => {
      await writeFile(
        join(globalSnippetDir, "today.md"),
        "---\nautoexpand: true\n---\nToday is !`date`.",
      );
      await writeFile(
        join(globalSnippetDir, "options.md"),
        "---\nautoexpand: true\nfields:\n  count:\n    type: number\n---\nPick {{count}}",
      );

      const snippets = await loadSnippets(undefined, globalSnippetDir);
      expect(snippets.get("today")?.autoexpand).toBeUndefined();
      expect(snippets.get("options")?.autoexpand).toBeUndefined();
    });

    it("should handle multiline content", async () => {
      await writeFile(
        join(globalSnippetDir, "multiline.md"),
        `Line 1
Line 2
Line 3`,
      );

      const snippets = await loadSnippets(undefined, globalSnippetDir);
      expect(snippets.get("multiline")?.content).toBe("Line 1\nLine 2\nLine 3");
    });

    it("should ignore non-.md files", async () => {
      await writeFile(join(globalSnippetDir, "not-a-snippet.txt"), "This should be ignored");
      await writeFile(join(globalSnippetDir, "valid.md"), "This should be loaded");

      const snippets = await loadSnippets(undefined, globalSnippetDir);
      expect(snippets.size).toBe(1);
      expect(snippets.get("valid")?.content).toBe("This should be loaded");
      expect(snippets.has("not-a-snippet")).toBe(false);
    });

    it("keeps malformed frontmatter addressable without blocking valid snippets", async () => {
      const content = "---\naliases: [unclosed\n---\nContent";
      await Bun.write(join(globalSnippetDir, "bad-frontmatter.md"), content);
      await Bun.write(join(globalSnippetDir, "special-chars.md"), "Special content");

      const snippets = await loadSnippets(undefined, globalSnippetDir);
      expect(snippets.get("bad-frontmatter")?.content).toBe(content);
      expect(() => getSnippetForm("bad-frontmatter", snippets)).toThrow("invalid frontmatter");
      expect(snippets.get("special-chars")?.content).toBe("Special content");
    });

    it("should handle non-existent directories gracefully", async () => {
      const snippets = await loadSnippets(undefined, "/nonexistent/path");
      expect(snippets.size).toBe(0);
    });

    it("should load snippets from plural directories too", async () => {
      await mkdir(globalSnippetsDir, { recursive: true });
      await mkdir(projectSnippetsDir, { recursive: true });
      await writeFile(join(globalSnippetsDir, "global-plural.md"), "Global plural content");
      await writeFile(join(projectSnippetsDir, "project-plural.md"), "Project plural content");

      const snippets = await loadSnippets(projectDir);

      expect(snippets.get("global-plural")?.content).toBe("Global plural content");
      expect(snippets.get("project-plural")?.content).toBe("Project plural content");
    });

    it("should keep snippet directory precedence within each scope", async () => {
      await mkdir(globalSnippetsDir, { recursive: true });
      await mkdir(projectSnippetsDir, { recursive: true });
      await writeFile(join(globalSnippetsDir, "careful.md"), "Global plural careful");
      await writeFile(join(globalSnippetDir, "careful.md"), "Global singular careful");
      await writeFile(join(projectSnippetsDir, "review.md"), "Project plural review");
      await writeFile(join(projectSnippetDir, "review.md"), "Project singular review");

      const snippets = await loadSnippets(projectDir);

      expect(snippets.get("careful")?.content).toBe("Global singular careful");
      expect(snippets.get("review")?.content).toBe("Project singular review");
    });
  });

  // PR #13 requirement: accept both 'alias' and 'aliases' in frontmatter
  describe("Frontmatter alias/aliases normalization", () => {
    it("accepts 'alias' as string (singular form)", async () => {
      await writeFile(
        join(globalSnippetDir, "greeting.md"),
        `---
alias: hi
---
Hello there!`,
      );

      const snippets = await loadSnippets(undefined, globalSnippetDir);

      expect(snippets.size).toBe(2);
      expect(snippets.get("greeting")?.content).toBe("Hello there!");
      expect(snippets.get("hi")?.content).toBe("Hello there!");
    });

    it("accepts 'alias' as array (singular form)", async () => {
      await writeFile(
        join(globalSnippetDir, "greeting.md"),
        `---
alias:
  - hi
  - hello
---
Hello there!`,
      );

      const snippets = await loadSnippets(undefined, globalSnippetDir);

      expect(snippets.size).toBe(3);
      expect(snippets.get("greeting")?.content).toBe("Hello there!");
      expect(snippets.get("hi")?.content).toBe("Hello there!");
      expect(snippets.get("hello")?.content).toBe("Hello there!");
    });

    it("accepts 'aliases' as string (existing behavior)", async () => {
      await writeFile(
        join(globalSnippetDir, "greeting.md"),
        `---
aliases: hi
---
Hello there!`,
      );

      const snippets = await loadSnippets(undefined, globalSnippetDir);

      expect(snippets.size).toBe(2);
      expect(snippets.get("greeting")?.content).toBe("Hello there!");
      expect(snippets.get("hi")?.content).toBe("Hello there!");
    });

    it("accepts 'aliases' as array (existing behavior)", async () => {
      await writeFile(
        join(globalSnippetDir, "greeting.md"),
        `---
aliases:
  - hi
  - hello
---
Hello there!`,
      );

      const snippets = await loadSnippets(undefined, globalSnippetDir);

      expect(snippets.size).toBe(3);
      expect(snippets.get("greeting")?.content).toBe("Hello there!");
      expect(snippets.get("hi")?.content).toBe("Hello there!");
      expect(snippets.get("hello")?.content).toBe("Hello there!");
    });

    it("prefers 'aliases' over 'alias' if both present", async () => {
      await writeFile(
        join(globalSnippetDir, "greeting.md"),
        `---
alias: ignored
aliases: used
---
Hello there!`,
      );

      const snippets = await loadSnippets(undefined, globalSnippetDir);

      expect(snippets.size).toBe(2);
      expect(snippets.get("greeting")?.content).toBe("Hello there!");
      expect(snippets.get("used")?.content).toBe("Hello there!");
      expect(snippets.has("ignored")).toBe(false);
    });
  });

  describe("write paths", () => {
    it("reuses an existing plural global directory", async () => {
      await rm(globalSnippetDir, { recursive: true, force: true });
      await mkdir(globalSnippetsDir, { recursive: true });

      const filePath = await createSnippet("plural-global", "Plural global content");

      expect(filePath).toBe(join(globalSnippetsDir, "plural-global.md"));
    });

    it("reuses an existing plural project directory", async () => {
      await rm(projectSnippetDir, { recursive: true, force: true });
      await mkdir(projectSnippetsDir, { recursive: true });

      const filePath = await createSnippet(
        "plural-project",
        "Plural project content",
        {},
        projectDir,
      );

      expect(filePath).toBe(join(projectSnippetsDir, "plural-project.md"));
    });

    it("creates snippets named in non-Latin scripts", async () => {
      const filePath = await createSnippet("提交代码", "Commit content");

      expect(filePath).toBe(join(globalSnippetDir, "提交代码.md"));
      expect(() => validateSnippetName("नमस्ते")).not.toThrow();
      expect(() => validateSnippetName("-提交")).toThrow();
    });

    it("defaults to snippet directory when creating a new one", async () => {
      await rm(projectSnippetDir, { recursive: true, force: true });
      await rm(projectSnippetsDir, { recursive: true, force: true });

      const dir = await ensureSnippetsDir(projectDir);

      expect(dir).toBe(projectSnippetDir);
    });

    it("deletes snippets from plural directories too", async () => {
      await rm(projectSnippetDir, { recursive: true, force: true });
      await mkdir(projectSnippetsDir, { recursive: true });
      await writeFile(join(projectSnippetsDir, "cleanup.md"), "Delete me");

      const deleted = await deleteSnippet("cleanup", projectDir);

      expect(deleted).toBe(join(projectSnippetsDir, "cleanup.md"));
    });

    it("preserves sorted filename precedence for shared aliases when loading files in parallel", async () => {
      await Bun.write(
        join(globalSnippetDir, "a-first.md"),
        "---\naliases: [shared]\n---\nFirst content",
      );
      await Bun.write(
        join(globalSnippetDir, "z-last.md"),
        "---\naliases: [shared]\n---\nLast content",
      );

      const snippets = await loadSnippets(undefined, globalSnippetDir);

      expect(snippets.get("shared")?.name).toBe("z-last");
      expect(snippets.get("shared")?.content).toBe("Last content");
    });
  });
});

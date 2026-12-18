import { describe, expect, test } from "bun:test";
import { filterSkills, filterSnippets } from "./tui-search.js";
import {
  buildEscapedCompletionOptions,
  buildTuiCompletionOptions,
  findEscapedReferenceAtCursor,
  findHashtagTriggerAtCursor,
  findSkillTriggerAtCursor,
  findTrailingHashtagTrigger,
  insertSkillLoad,
  insertSnippetTag,
  insertSnippetTrigger,
  isAutocompleteNavDownKey,
  isAutocompleteNavUpKey,
  isDialogInputBlocked,
  isReloadCommand,
  normalizeUnmatchedTrigger,
  preferredSnippetTag,
  replaceHashtagAtCursor,
  replaceTrailingHashtag,
  resolveCompletionCursor,
  stepSelection,
  truncateSnippetPreview,
} from "./tui-trigger.js";

describe("findTrailingHashtagTrigger", () => {
  test("matches a hashtag at the start of input", () => {
    expect(findTrailingHashtagTrigger("#review")).toEqual({
      start: 0,
      end: 7,
      query: "review",
      token: "#review",
    });
  });

  test("matches a hashtag after whitespace", () => {
    expect(findTrailingHashtagTrigger("please #review")).toEqual({
      start: 7,
      end: 14,
      query: "review",
      token: "#review",
    });
  });

  test("matches an empty hashtag query", () => {
    expect(findTrailingHashtagTrigger("please #")).toEqual({
      start: 7,
      end: 8,
      query: "",
      token: "#",
    });
  });

  test("does not match hashes inside file line ranges", () => {
    expect(findTrailingHashtagTrigger("src/app.ts#12-20")).toBeUndefined();
  });

  test("does not match when the hashtag is not at the cursor end", () => {
    expect(findTrailingHashtagTrigger("#review later")).toBeUndefined();
  });

  test("leaves escaped #_ references to the escaped trigger", () => {
    expect(findTrailingHashtagTrigger("so #_resta")).toBeUndefined();
    expect(findEscapedReferenceAtCursor("so #_resta now", 10)).toEqual({
      start: 3,
      end: 10,
      query: "resta",
      token: "#_resta",
      escaped: true,
    });
    expect(findEscapedReferenceAtCursor("so #resta", 9)).toBeUndefined();
  });

  test("offers escaped references by name or alias prefix only", () => {
    const interpret = {
      name: "interpret",
      aliases: ["restate"],
      content: "Restate my request",
      filePath: "",
      source: "global" as const,
    };
    const review = { ...interpret, name: "review", aliases: [], content: "Review it" };
    expect(buildEscapedCompletionOptions([review, interpret], "RESTA")).toEqual([
      {
        title: "#_restate",
        description: "mention only, not expanded · Restate my request",
        value: { kind: "reference", name: "restate" },
      },
    ]);
    expect(buildEscapedCompletionOptions([review, interpret], "rst")).toEqual([]);
    expect(
      buildEscapedCompletionOptions([review, interpret], "").map((option) => option.title),
    ).toEqual(["#_interpret", "#_review"]);
  });

  test("preserves typo queries so submit can pass through normally", () => {
    expect(findTrailingHashtagTrigger("#reivew")).toEqual({
      start: 0,
      end: 7,
      query: "reivew",
      token: "#reivew",
    });
  });
});

describe("cursor-position hashtag completion", () => {
  test("uses OpenTUI's native end-of-input cursor offset", () => {
    const input = "use #rev";
    const cursor = resolveCompletionCursor(input, input.length);
    expect(cursor).toBe(input.length);
    expect(replaceHashtagAtCursor(input, cursor, "#review")).toEqual({
      text: "use #review ",
      cursor: 12,
    });
  });

  test("uses the native Unicode cursor offset without byte conversion", () => {
    const input = "use #café";
    const cursor = resolveCompletionCursor(input, input.length);
    expect(cursor).toBe(input.length);
    expect(replaceHashtagAtCursor(input, cursor, "#cafe-template")?.text).toBe(
      "use #cafe-template ",
    );
  });

  test("does not mistake a cursor before the final character for end-of-input", () => {
    const input = "use #rev!";
    const cursor = resolveCompletionCursor(input, input.length - 1);
    expect(cursor).toBe(input.length - 1);
  });

  test("finds the trigger immediately before the cursor", () => {
    expect(findHashtagTriggerAtCursor("before #rev after", 11)).toEqual({
      start: 7,
      end: 11,
      query: "rev",
      token: "#rev",
    });
  });

  test("replaces only the trigger and preserves text after the cursor", () => {
    expect(replaceHashtagAtCursor("before #rev after", 11, "#review")).toEqual({
      text: "before #review  after",
      cursor: 15,
    });
  });

  test("supports skill completion in the middle of a prompt", () => {
    expect(replaceHashtagAtCursor("use #ski now", 8, "#skill(testing)")).toEqual({
      text: "use #skill(testing)  now",
      cursor: 20,
    });
  });
});

describe("dollar skill completion", () => {
  test("matches bare and qualified queries at the cursor", () => {
    expect(findSkillTriggerAtCursor("$", 1)).toEqual({ start: 0, end: 1, query: "", token: "$" });
    const text = "中🙂 $host:pro tail";
    expect(findSkillTriggerAtCursor(text, text.indexOf(" tail"))).toEqual({
      start: 4,
      end: 13,
      query: "host:pro",
      token: "$host:pro",
    });
    expect(findSkillTriggerAtCursor("$review", 3)?.query).toBe("re");
    expect(findSkillTriggerAtCursor("$host:", 6)?.query).toBe("host:");
  });

  test.each([
    "\\$rev",
    "foo$rev",
    "`$rev`",
    "!`echo $rev`",
    "$rev$",
    "$$rev",
    "$HOME",
    `\${rev}`,
  ])("does not offer skill completion in %s", (text) =>
    expect(findSkillTriggerAtCursor(text, text.indexOf("rev") + 3)).toBeUndefined());

  test("dollar completion excludes snippets while hashtag discovery stays mixed", () => {
    const snippets = [
      {
        name: "review",
        content: "REVIEW",
        aliases: [],
        source: "global" as const,
        filePath: "/tmp/review.md",
      },
    ];
    const skills = [{ name: "review", description: "Review skill" }];
    expect(
      buildTuiCompletionOptions(snippets, skills, "rev", "skill").map((option) => option.title),
    ).toEqual(["$review"]);
    expect(
      buildTuiCompletionOptions(snippets, skills, "rev").map((option) => option.title),
    ).toEqual(["#review", "$review"]);
  });
});

describe("V2 autocomplete choices", () => {
  const snippets = [
    { name: "open-in-browser", aliases: [] },
    { name: "launch", aliases: [], description: "Open default browser" },
    { name: "visit", aliases: ["web-browser"] },
    { name: "unrelated", aliases: [], content: "browser appears only in the body" },
  ].map((item) => ({
    content: "instructions",
    source: "global" as const,
    filePath: `/tmp/${item.name}.md`,
    ...item,
  }));

  test.each([
    ["openinbrowser", ["open-in-browser"]],
    ["opbr", ["open-in-browser"]],
    ["webbrowser", ["visit"]],
    ["wbbr", ["visit"]],
    ["browser", ["open-in-browser", "visit", "launch"]],
    ["OPEN DEFAULT", ["launch"]],
    ["zzzz", []],
  ])("preserves V1 snippet search results for %s", (query, names) => {
    expect(filterSnippets(snippets, query).map((item) => item.name)).toEqual(names);
    expect(
      buildTuiCompletionOptions(snippets.values(), [], query).map((option) => option.value.name),
    ).toEqual(names);
  });

  const skills = [
    { name: "testing-helper" },
    { name: "opencode-testing" },
    { name: "testing" },
    { name: "verify", description: "Testing workflows" },
  ].map((item) => ({
    content: "instructions",
    source: "global" as const,
    filePath: `/tmp/${item.name}/SKILL.md`,
    ...item,
  }));

  test.each([
    ["opencodetesting", ["opencode-testing"]],
    ["opctst", ["opencode-testing"]],
    ["testing", ["testing", "testing-helper", "opencode-testing", "verify"]],
    ["workflows", ["verify"]],
    ["", ["opencode-testing", "testing", "testing-helper", "verify"]],
    ["zzzz", []],
  ])("preserves V1 skill search and ranking for %s", (query, names) => {
    expect(filterSkills(skills, query).map((item) => item.name)).toEqual(names);
    // V2 supplies native skill IDs as names, without content or source metadata.
    const native = skills.map((skill) => ({ name: skill.name, description: skill.description }));
    for (const prefix of ["", "skill("]) {
      const options = buildTuiCompletionOptions([], native.values(), `${prefix}${query}`);
      expect(options.map((option) => option.value)).toEqual(
        names.map((name) => ({ kind: "skill", name })),
      );
      expect(options.map((option) => option.title)).toEqual(names.map((name) => `$${name}`));
    }
  });

  test("preserves project precedence and alphabetical ties in completion options", () => {
    const entries = [
      { name: "testing-z-global", source: "global" as const },
      { name: "testing-a-global", source: "global" as const },
      { name: "testing-project", source: "project" as const },
    ].map((item) => ({ ...item, aliases: [], content: "", filePath: `/tmp/${item.name}.md` }));
    const names = ["testing-project", "testing-a-global", "testing-z-global"];
    const options = buildTuiCompletionOptions(entries, entries, "testing");
    expect(options.map((option) => option.value)).toEqual([
      ...names.map((name) => ({ kind: "snippet", name })),
      ...names.map((name) => ({ kind: "skill", name })),
    ]);
  });

  test("keeps snippets out of skill-only searches even when their descriptions match", () => {
    expect(buildTuiCompletionOptions(snippets, skills, "skill(browser")).toEqual([]);
  });

  test("ranks an exact browser alias before prefix and substring matches", () => {
    const snippets = [
      { name: "is-acceptable-answer", aliases: [] },
      { name: "beep", aliases: [] },
      { name: "open-in-browser", aliases: ["browse", "browser", "b"] },
    ].map((snippet) => ({
      ...snippet,
      content: snippet.name,
      source: "global" as const,
      filePath: `/tmp/${snippet.name}.md`,
    }));

    for (const query of ["b", "B", "browser", "open-in-browser"]) {
      const options = buildTuiCompletionOptions(snippets, [], query);
      expect(options[0].value).toEqual({ kind: "snippet", name: "open-in-browser" });
    }
    expect(buildTuiCompletionOptions(snippets, [], "b").map((option) => option.title)).toEqual([
      "#open-in-browser",
      "#beep",
      "#is-acceptable-answer",
    ]);
  });

  test("matches showme to the show-me skill in autocomplete", () => {
    const options = buildTuiCompletionOptions(
      [],
      [{ name: "show-me", description: "Show me" }],
      "showme",
    );

    // Typing the skill name without its dash must still show the insertable skill tag.
    expect(options.map((option) => option.title)).toContain("$show-me");
  });

  test("ranks the closer fuzzy match first in autocomplete", () => {
    const options = buildTuiCompletionOptions(
      [
        {
          name: "argocd-logs",
          aliases: [],
          content: "ArgoCD logs",
          source: "global",
          filePath: "/tmp/argocd-logs.md",
        },
        {
          name: "opencode-logs",
          aliases: [],
          content: "OpenCode logs",
          source: "global",
          filePath: "/tmp/opencode-logs.md",
        },
      ],
      [],
      "oclogs",
    );

    // Users expect the closest fuzzy match to lead the list in the V2 menu.
    expect(options.map((option) => option.title)).toEqual(["#opencode-logs", "#argocd-logs"]);
  });

  test("includes both snippet and skill completions", () => {
    const options = buildTuiCompletionOptions(
      [
        {
          name: "review",
          aliases: ["rev"],
          content: "Review this",
          source: "project",
          filePath: "/tmp/review.md",
        },
      ],
      [
        {
          name: "reviewer",
          description: "Review skill",
          content: "instructions",
          source: "project",
          filePath: "/tmp/reviewer/SKILL.md",
        },
      ],
      "rev",
    );
    expect(options.map((option) => option.value)).toEqual([
      { kind: "snippet", name: "review" },
      { kind: "skill", name: "reviewer" },
    ]);
  });

  test("treats #skill( as a skill-only completion prefix", () => {
    const options = buildTuiCompletionOptions(
      [
        {
          name: "skill-helper",
          aliases: [],
          content: "Not a native skill",
          source: "project",
          filePath: "/tmp/skill-helper.md",
        },
      ],
      [
        {
          name: "testing",
          description: "Test skill",
          content: "instructions",
          source: "global",
          filePath: "/tmp/testing/SKILL.md",
        },
      ],
      "skill(te",
    );

    expect(options.map((option) => option.value)).toEqual([{ kind: "skill", name: "testing" }]);
  });

  test("normalizes an unmatched trigger into a creatable snippet name", () => {
    expect(normalizeUnmatchedTrigger(" New Review! ")).toBe("new-review");
    expect(normalizeUnmatchedTrigger("!!!")).toBeUndefined();
    expect(normalizeUnmatchedTrigger("提交 代码")).toBe("提交-代码");
  });

  test("completes snippet names written in non-Latin scripts", () => {
    const options = buildTuiCompletionOptions(
      [
        { name: "review", content: "Review", aliases: [], filePath: "", source: "global" },
        { name: "提交代码", content: "Commit", aliases: [], filePath: "", source: "global" },
      ],
      [],
      "提交",
    );

    expect(options.map((option) => option.title)).toEqual(["#提交代码"]);
  });
});

test("completion descriptions flatten YAML newlines and whitespace into one line", () => {
  const options = buildTuiCompletionOptions(
    [
      {
        name: "review",
        description: "  Review\r\n  changes\tcarefully.\n",
        content: "Body",
        aliases: [],
        source: "global",
        filePath: "/tmp/review.md",
      },
    ],
    [{ name: "caveman", description: 'Ultra-compressed communication mode.\nUse "grug".\n' }],
    "",
  );
  expect(options.map((option) => option.description)).toEqual([
    "Review changes carefully.",
    'Ultra-compressed communication mode. Use "grug".',
  ]);
});

describe("replaceTrailingHashtag", () => {
  test("replaces the active trailing hashtag and adds a space", () => {
    expect(replaceTrailingHashtag("please #rev", "review")).toBe("please #review ");
  });

  test("returns undefined when there is no active trailing hashtag", () => {
    expect(replaceTrailingHashtag("please review", "review")).toBeUndefined();
  });
});

describe("insertSnippetTag", () => {
  test("replaces the trailing hashtag when present", () => {
    expect(insertSnippetTag("please #rev", "review")).toBe("please #review ");
  });

  test("appends a snippet tag to an empty prompt", () => {
    expect(insertSnippetTag("", "review")).toBe("#review ");
  });

  test("appends with a separating space when needed", () => {
    expect(insertSnippetTag("please review", "checklist")).toBe("please review #checklist ");
  });
});

describe("insertSkillLoad", () => {
  test("replaces the active trailing hashtag with a skill load", () => {
    expect(insertSkillLoad("please #sn", "caveman")).toBe("please $caveman ");
  });

  test("appends a skill load with spacing when needed", () => {
    expect(insertSkillLoad("please review", "caveman")).toBe("please review $caveman ");
  });

  test("replaces a dollar query and retains display names through the legacy form", () => {
    expect(insertSkillLoad("$host:pr", "host:proof")).toBe("$host:proof ");
    expect(insertSkillLoad("", "Release Notes")).toBe('#skill("Release Notes") ');
  });
});

describe("preferredSnippetTag", () => {
  test("returns the exact matching alias for the active query", () => {
    expect(
      preferredSnippetTag("please #occ", {
        name: "opencode-config-path",
        aliases: ["occ", "occonf"],
      }),
    ).toBe("occ");
  });

  test("falls back to the snippet name when the query is only a partial alias match", () => {
    expect(
      preferredSnippetTag("please #oc", {
        name: "opencode-config-path",
        aliases: ["occ", "occonf"],
      }),
    ).toBe("opencode-config-path");
  });

  test("returns the compact matching alias when the query has separators", () => {
    expect(
      preferredSnippetTag("please #ca-ts", {
        name: "cat",
        aliases: ["cats"],
      }),
    ).toBe("cats");
  });

  test("falls back to the snippet name when there is no active trailing hashtag", () => {
    expect(
      preferredSnippetTag("please review", {
        name: "opencode-config-path",
        aliases: ["occ", "occonf"],
      }),
    ).toBe("opencode-config-path");
  });
});

describe("insertSnippetTrigger", () => {
  test("returns the existing active trigger unchanged", () => {
    expect(insertSnippetTrigger("please #rev")).toBe("please #rev");
  });

  test("appends a bare trigger to an empty prompt", () => {
    expect(insertSnippetTrigger("")).toBe("#");
  });

  test("appends a bare trigger with spacing when needed", () => {
    expect(insertSnippetTrigger("please review")).toBe("please review #");
  });
});

describe("isReloadCommand", () => {
  test("matches the exact reload command", () => {
    expect(isReloadCommand("/snippets:reload")).toBe(true);
    expect(isReloadCommand("  /snippets:reload  ")).toBe(true);
  });

  test("does not match other commands or arguments", () => {
    expect(isReloadCommand("/snippets list")).toBe(false);
    expect(isReloadCommand("/snippets:reload now")).toBe(false);
    expect(isReloadCommand("/snippet:reload")).toBe(false);
  });
});

describe("isDialogInputBlocked", () => {
  test("blocks while the dialog is open", () => {
    expect(isDialogInputBlocked(true, 0, 1_000)).toBe(true);
  });

  test("blocks during the handoff window only", () => {
    expect(isDialogInputBlocked(false, 1_500, 1_000)).toBe(true);
    expect(isDialogInputBlocked(false, 1_000, 1_000)).toBe(false);
    expect(isDialogInputBlocked(false, 500, 1_000)).toBe(false);
  });
});

describe("autocomplete navigation key predicates", () => {
  test("recognizes OpenTUI arrow name variants", () => {
    expect(isAutocompleteNavUpKey({ name: "up" })).toBe(true);
    expect(isAutocompleteNavUpKey({ name: "ArrowUp" })).toBe(true);
    expect(isAutocompleteNavDownKey({ name: "down" })).toBe(true);
    expect(isAutocompleteNavDownKey({ name: "ArrowDown" })).toBe(true);
  });

  test("recognizes terminal escape sequence variants", () => {
    expect(isAutocompleteNavUpKey({ raw: "\x1b[A" })).toBe(true);
    expect(isAutocompleteNavUpKey({ sequence: "\x1b[A" })).toBe(true);
    expect(isAutocompleteNavDownKey({ raw: "\x1b[B" })).toBe(true);
    expect(isAutocompleteNavDownKey({ sequence: "\x1b[B" })).toBe(true);
  });

  test("does not treat unrelated keys as navigation", () => {
    expect(isAutocompleteNavUpKey({ name: "return" })).toBe(false);
    expect(isAutocompleteNavDownKey({ name: "escape" })).toBe(false);
  });
});

describe("stepSelection", () => {
  test("moves up and down within bounds", () => {
    expect(stepSelection(1, 3, -1)).toBe(0);
    expect(stepSelection(1, 3, 1)).toBe(2);
  });

  test("clamps at the first item instead of wrapping", () => {
    expect(stepSelection(0, 3, -1)).toBe(0);
  });

  test("clamps at the last item instead of wrapping", () => {
    expect(stepSelection(2, 3, 1)).toBe(2);
  });

  test("returns zero for an empty list", () => {
    expect(stepSelection(0, 0, 1)).toBe(0);
  });
});

describe("truncateSnippetPreview", () => {
  test("normalizes whitespace", () => {
    expect(truncateSnippetPreview("hello\n\nworld", 20)).toBe("hello world");
  });

  test("truncates long previews", () => {
    expect(truncateSnippetPreview("abcdefghijklmnopqrstuvwxyz", 10)).toBe("abcdefg...");
  });
});

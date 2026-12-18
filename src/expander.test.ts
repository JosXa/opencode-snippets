import { describe, expect, it } from "bun:test";
import { assembleMessage, expandHashtags, parseSnippetBlocks } from "../src/expander.js";
import { parseInvocation, serializeInvocation } from "../src/invocation.js";
import type { SnippetInfo, SnippetRegistry } from "../src/types.js";

/** Helper to create a SnippetInfo from just content */
function snippet(content: string, name = "test"): SnippetInfo {
  return { name, content, aliases: [], filePath: "", source: "global" };
}

/** Helper to create a registry from [key, content] pairs */
function createRegistry(entries: [string, string][]): SnippetRegistry {
  return new Map(entries.map(([key, content]) => [key, snippet(content, key)]));
}

function createAliasedRegistry(
  name: string,
  content: string,
  aliases: string[],
  extraEntries: [string, string][] = [],
): SnippetRegistry {
  const s = snippet(content, name);
  s.aliases = aliases;

  return new Map([
    [name, s],
    ...aliases.map((alias) => [alias, s] as [string, SnippetInfo]),
    ...extraEntries.map(([key, value]) => [key, snippet(value, key)] as [string, SnippetInfo]),
  ]);
}

describe("expandHashtags - Recursive Includes and Loop Detection", () => {
  it("preserves unmatched closing tags and continues parsing later blocks", () => {
    expect(parseSnippetBlocks("</append>")).toEqual({
      inline: "</append>",
      prepend: [],
      append: [],
      inject: [],
    });
    expect(parseSnippetBlocks("before </append> <append>after</append> </inject>")).toEqual({
      inline: "before </append>  </inject>",
      prepend: [],
      append: ["after"],
      inject: [],
    });
    const registry: SnippetRegistry = new Map([
      [
        "conditional",
        {
          ...snippet("{{#if enabled}}<append>{{/if}}tail</append>", "conditional"),
          fields: { enabled: { type: "checkbox" } },
        },
      ],
    ]);
    expect(expandHashtags("#conditional(enabled=no)", registry).text).toBe("tail</append>");
    expect(expandHashtags("#conditional(enabled=yes)", registry).append).toEqual(["tail"]);
  });
  describe("Basic expansion", () => {
    it("expands snippet names written in any script", () => {
      const registry = createRegistry([
        ["提交代码", "COMMIT"],
        ["नमस्ते", "HELLO"],
        ["café", "COFFEE"],
      ]);

      expect(expandHashtags("#提交代码 then #नमस्ते and #CAFÉ.", registry).text).toBe(
        "COMMIT then HELLO and COFFEE.",
      );
      expect(parseInvocation('#提交代码(message="修复")', 0)).toMatchObject({
        name: "提交代码",
        values: { message: "修复" },
      });
      expect(serializeInvocation("提交代码", { message: "修复" })).toBe(
        '#提交代码(message="修复")',
      );
    });

    it("should expand a single hashtag", () => {
      const registry = createRegistry([["greeting", "Hello, World!"]]);

      const result = expandHashtags("Say #greeting", registry);

      expect(result.text).toBe("Say Hello, World!");
    });

    it("should expand multiple hashtags in one text", () => {
      const registry = createRegistry([
        ["greeting", "Hello"],
        ["name", "Alice"],
      ]);

      const result = expandHashtags("#greeting, #name!", registry);

      expect(result.text).toBe("Hello, Alice!");
    });

    it("should leave unknown hashtags unchanged", () => {
      const registry = createRegistry([["known", "content"]]);

      const result = expandHashtags("This is #known and #unknown", registry);

      expect(result.text).toBe("This is content and #unknown");
    });

    it("should handle empty text", () => {
      const registry = createRegistry([["test", "content"]]);

      const result = expandHashtags("", registry);

      expect(result.text).toBe("");
    });

    it("should handle text with no hashtags", () => {
      const registry = createRegistry([["test", "content"]]);

      const result = expandHashtags("No hashtags here", registry);

      expect(result.text).toBe("No hashtags here");
    });

    it("should handle case-insensitive hashtags", () => {
      const registry = createRegistry([["greeting", "Hello"]]);

      const result = expandHashtags("#Greeting #GREETING #greeting", registry);

      expect(result.text).toBe("Hello Hello Hello");
    });
  });

  describe("Recursive expansion", () => {
    it("should expand nested hashtags one level deep", () => {
      const registry = createRegistry([
        ["outer", "Start #inner End"],
        ["inner", "Middle"],
      ]);

      const result = expandHashtags("#outer", registry);

      expect(result.text).toBe("Start Middle End");
    });

    it("should expand nested hashtags multiple levels deep", () => {
      const registry = createRegistry([
        ["level1", "L1 #level2"],
        ["level2", "L2 #level3"],
        ["level3", "L3 #level4"],
        ["level4", "L4"],
      ]);

      const result = expandHashtags("#level1", registry);

      expect(result.text).toBe("L1 L2 L3 L4");
    });

    it("should expand multiple nested hashtags in one snippet", () => {
      const registry = createRegistry([
        ["main", "Start #a and #b End"],
        ["a", "Content A"],
        ["b", "Content B"],
      ]);

      const result = expandHashtags("#main", registry);

      expect(result.text).toBe("Start Content A and Content B End");
    });

    it("should expand complex nested structure", () => {
      const registry = createRegistry([
        ["greeting", "#hello #name"],
        ["hello", "Hello"],
        ["name", "#firstname #lastname"],
        ["firstname", "John"],
        ["lastname", "Doe"],
      ]);

      const result = expandHashtags("#greeting", registry);

      expect(result.text).toBe("Hello John Doe");
    });
  });

  describe("Loop detection - Direct cycles", () => {
    it("should detect and prevent simple self-reference", () => {
      const registry = createRegistry([["self", "I reference #self"]]);

      const result = expandHashtags("#self", registry);

      // Loop detected after 15 expansions, #self left as-is
      const expected = `${"I reference ".repeat(15)}#self`;
      expect(result.text).toBe(expected);
    }, 100);

    it("should detect and prevent two-way circular reference", () => {
      const registry = createRegistry([
        ["a", "A references #b"],
        ["b", "B references #a"],
      ]);

      const result = expandHashtags("#a", registry);

      // Should expand alternating A and B 15 times then stop
      const expected = `${"A references B references ".repeat(15)}#a`;
      expect(result.text).toBe(expected);
    });

    it("should detect and prevent three-way circular reference", () => {
      const registry = createRegistry([
        ["a", "A -> #b"],
        ["b", "B -> #c"],
        ["c", "C -> #a"],
      ]);

      const result = expandHashtags("#a", registry);

      // Should expand cycling through A, B, C 15 times then stop
      const expected = `${"A -> B -> C -> ".repeat(15)}#a`;
      expect(result.text).toBe(expected);
    });

    it("should detect loops in longer chains", () => {
      const registry = createRegistry([
        ["a", "#b"],
        ["b", "#c"],
        ["c", "#d"],
        ["d", "#e"],
        ["e", "#b"], // Loop back to b
      ]);

      const result = expandHashtags("#a", registry);

      // Should expand until loop detected
      expect(result.text).toBe("#b");
    });
  });

  describe("Loop detection - Complex scenarios", () => {
    it("should allow same snippet in different branches", () => {
      const registry = createRegistry([
        ["main", "#branch1 and #branch2"],
        ["branch1", "B1 uses #shared"],
        ["branch2", "B2 uses #shared"],
        ["shared", "Shared content"],
      ]);

      const result = expandHashtags("#main", registry);

      // #shared should be expanded in both branches
      expect(result.text).toBe("B1 uses Shared content and B2 uses Shared content");
    });

    it("should handle partial loops with valid branches", () => {
      const registry = createRegistry([
        ["main", "#valid and #loop"],
        ["valid", "Valid content"],
        ["loop", "Loop #loop"],
      ]);

      const result = expandHashtags("#main", registry);

      // Valid expands once, loop expands 15 times
      const expected = `Valid content and ${"Loop ".repeat(15)}#loop`;
      expect(result.text).toBe(expected);
    });

    it("should handle multiple independent loops", () => {
      const registry = createRegistry([
        ["main", "#loop1 and #loop2"],
        ["loop1", "L1 #loop1"],
        ["loop2", "L2 #loop2"],
      ]);

      const result = expandHashtags("#main", registry);

      // Each loop expands 15 times independently
      const expected = `${"L1 ".repeat(15)}#loop1 and ${"L2 ".repeat(15)}#loop2`;
      expect(result.text).toBe(expected);
    });

    it("should handle nested loops", () => {
      const registry = createRegistry([
        ["outer", "Outer #inner"],
        ["inner", "Inner #outer and #self"],
        ["self", "Self #self"],
      ]);

      const result = expandHashtags("#outer", registry);

      // Complex nested loop - outer/inner cycle 15 times, plus self cycles
      // This is complex expansion behavior, just verify it doesn't hang
      expect(result.text).toContain("Outer");
      expect(result.text).toContain("Inner");
      expect(result.text).toContain("#outer");
      expect(result.text).toContain("#self");
    });

    it("should handle diamond pattern (same snippet reached via multiple paths)", () => {
      const registry = createRegistry([
        ["top", "#left #right"],
        ["left", "Left #bottom"],
        ["right", "Right #bottom"],
        ["bottom", "Bottom"],
      ]);

      const result = expandHashtags("#top", registry);

      // Diamond: top -> left -> bottom, top -> right -> bottom
      expect(result.text).toBe("Left Bottom Right Bottom");
    });

    it("should handle loop after valid expansion", () => {
      const registry = createRegistry([
        ["a", "#b #c"],
        ["b", "Valid B"],
        ["c", "#d"],
        ["d", "#c"], // Loop back
      ]);

      const result = expandHashtags("#a", registry);

      expect(result.text).toBe("Valid B #c");
    });
  });

  describe("Edge cases", () => {
    it("should handle empty registry", () => {
      const registry: SnippetRegistry = new Map();

      const result = expandHashtags("#anything", registry);

      expect(result.text).toBe("#anything");
    });

    it("should leave hashtag unchanged for snippet with empty content", () => {
      const registry = createRegistry([["empty", ""]]);

      const result = expandHashtags("Before #empty After", registry);

      expect(result.text).toBe("Before #empty After");
    });

    it("should leave hashtag unchanged for snippet with whitespace-only content", () => {
      const registry = createRegistry([["empty", "   \n\t  "]]);

      const result = expandHashtags("Before #empty After", registry);

      expect(result.text).toBe("Before #empty After");
    });

    it("should handle snippet containing only hashtags", () => {
      const registry = createRegistry([
        ["only-refs", "#a #b"],
        ["a", "A"],
        ["b", "B"],
      ]);

      const result = expandHashtags("#only-refs", registry);

      expect(result.text).toBe("A B");
    });

    it("should handle hashtags at start, middle, and end", () => {
      const registry = createRegistry([
        ["start", "Start"],
        ["middle", "Middle"],
        ["end", "End"],
      ]);

      const result = expandHashtags("#start text #middle text #end", registry);

      expect(result.text).toBe("Start text Middle text End");
    });

    it("should handle consecutive hashtags", () => {
      const registry = createRegistry([
        ["a", "A"],
        ["b", "B"],
        ["c", "C"],
      ]);

      const result = expandHashtags("#a#b#c", registry);

      expect(result.text).toBe("ABC");
    });

    it("should handle hashtags with hyphens and underscores", () => {
      const registry = createRegistry([
        ["my-snippet", "Hyphenated"],
        ["my_snippet", "Underscored"],
        ["my-complex_name", "Mixed"],
      ]);

      const result = expandHashtags("#my-snippet #my_snippet #my-complex_name", registry);

      expect(result.text).toBe("Hyphenated Underscored Mixed");
    });

    it("should handle hashtags with numbers", () => {
      const registry = createRegistry([
        ["test123", "Test with numbers"],
        ["123test", "Numbers first"],
      ]);

      const result = expandHashtags("#test123 #123test", registry);

      expect(result.text).toBe("Test with numbers Numbers first");
    });

    it("should not expand hashtags in URLs", () => {
      const registry = createRegistry([["issue", "ISSUE"]]);

      // Note: The current implementation WILL expand #issue in URLs
      // This test documents current behavior
      const result = expandHashtags("See https://github.com/user/repo/issues/#issue", registry);

      expect(result.text).toBe("See https://github.com/user/repo/issues/ISSUE");
    });

    it("should handle multiline content", () => {
      const registry = createRegistry([["multiline", "Line 1\nLine 2\nLine 3"]]);

      const result = expandHashtags("Start\n#multiline\nEnd", registry);

      expect(result.text).toBe("Start\nLine 1\nLine 2\nLine 3\nEnd");
    });

    it("should handle nested multiline content", () => {
      const registry = createRegistry([
        ["outer", "Outer start\n#inner\nOuter end"],
        ["inner", "Inner line 1\nInner line 2"],
      ]);

      const result = expandHashtags("#outer", registry);

      expect(result.text).toBe("Outer start\nInner line 1\nInner line 2\nOuter end");
    });
  });

  describe("Real-world scenarios", () => {
    it("should expand code review template with nested snippets", () => {
      const registry = createRegistry([
        ["review", "Code Review Checklist:\n#security\n#performance\n#tests"],
        ["security", "- Check for SQL injection\n- Validate input"],
        ["performance", "- Check for N+1 queries\n- Review algorithm complexity"],
        ["tests", "- Unit tests present\n- Edge cases covered"],
      ]);

      const result = expandHashtags("#review", registry);

      expect(result.text).toContain("Code Review Checklist:");
      expect(result.text).toContain("Check for SQL injection");
      expect(result.text).toContain("Check for N+1 queries");
      expect(result.text).toContain("Unit tests present");
    });

    it("should expand documentation template with shared components", () => {
      const registry = createRegistry([
        ["doc", "# Documentation\n#header\n#body\n#footer"],
        ["header", "Author: #author\nDate: 2024-01-01"],
        ["author", "John Doe"],
        ["body", "Main content here"],
        ["footer", "Contact: #author"],
      ]);

      const result = expandHashtags("#doc", registry);

      // #author should be expanded in both header and footer
      expect(result.text).toContain("Author: John Doe");
      expect(result.text).toContain("Contact: John Doe");
    });

    it("should handle instruction composition", () => {
      const registry = createRegistry([
        ["careful", "Think step by step. #verify"],
        ["verify", "Double-check your work."],
        ["complete", "Be thorough. #careful"],
      ]);

      const result = expandHashtags("Instructions: #complete", registry);

      expect(result.text).toBe(
        "Instructions: Be thorough. Think step by step. Double-check your work.",
      );
    });
  });

  describe("Performance and stress tests", () => {
    it("should handle deep nesting without stack overflow", () => {
      const registry: SnippetRegistry = new Map();
      const depth = 50;

      // Create a chain: level0 -> level1 -> level2 -> ... -> level49 -> "End"
      for (let i = 0; i < depth - 1; i++) {
        registry.set(`level${i}`, snippet(`L${i} #level${i + 1}`, `level${i}`));
      }
      registry.set(`level${depth - 1}`, snippet("End", `level${depth - 1}`));

      const result = expandHashtags("#level0", registry);

      expect(result.text).toContain("L0");
      expect(result.text).toContain("End");
      expect(result.text.split(" ").length).toBe(depth);
    });

    it("should handle many snippets in one text", () => {
      const registry: SnippetRegistry = new Map();
      const count = 100;

      for (let i = 0; i < count; i++) {
        registry.set(`snippet${i}`, snippet(`Content${i}`, `snippet${i}`));
      }

      const hashtags = Array.from({ length: count }, (_, i) => `#snippet${i}`).join(" ");
      const result = expandHashtags(hashtags, registry);

      expect(result.text.split(" ").length).toBe(count);
      expect(result.text).toContain("Content0");
      expect(result.text).toContain(`Content${count - 1}`);
    });

    it("should handle wide branching (many children)", () => {
      const registry: SnippetRegistry = new Map();
      const branches = 20;

      const children = Array.from({ length: branches }, (_, i) => `#child${i}`).join(" ");
      registry.set("parent", snippet(children, "parent"));

      for (let i = 0; i < branches; i++) {
        registry.set(`child${i}`, snippet(`Child${i}`, `child${i}`));
      }

      const result = expandHashtags("#parent", registry);

      for (let i = 0; i < branches; i++) {
        expect(result.text).toContain(`Child${i}`);
      }
    });
  });
});

describe("parseSnippetBlocks", () => {
  describe("Basic parsing", () => {
    it("should return full content as inline when no blocks present", () => {
      const result = parseSnippetBlocks("Just some content");

      expect(result).toEqual({
        inline: "Just some content",
        prepend: [],
        append: [],
        inject: [],
      });
    });

    it("should extract append block and inline content", () => {
      const result = parseSnippetBlocks("Inline text\n<append>\nAppend content\n</append>");

      expect(result).toEqual({
        inline: "Inline text",
        prepend: [],
        append: ["Append content"],
        inject: [],
      });
    });

    it("should extract prepend block and inline content", () => {
      const result = parseSnippetBlocks("<prepend>\nPrepend content\n</prepend>\nInline text");

      expect(result).toEqual({
        inline: "Inline text",
        prepend: ["Prepend content"],
        append: [],
        inject: [],
      });
    });

    it("should extract both prepend and append blocks", () => {
      const content = `<prepend>
Before content
</prepend>
Inline text
<append>
After content
</append>`;

      const result = parseSnippetBlocks(content);

      expect(result).toEqual({
        inline: "Inline text",
        prepend: ["Before content"],
        append: ["After content"],
        inject: [],
      });
    });

    it("should handle multiple blocks of the same type", () => {
      const content = `<append>
First append
</append>
Inline
<append>
Second append
</append>`;

      const result = parseSnippetBlocks(content);

      expect(result).toEqual({
        inline: "Inline",
        prepend: [],
        append: ["First append", "Second append"],
        inject: [],
      });
    });

    it("should extract inject blocks", () => {
      const result = parseSnippetBlocks("Inline\n<inject>\nInject content\n</inject>");

      expect(result).toEqual({
        inline: "Inline",
        prepend: [],
        append: [],
        inject: ["Inject content"],
      });
    });
  });

  describe("Edge cases", () => {
    it("should handle empty inline (only blocks)", () => {
      const content = `<append>
Only append content
</append>`;

      const result = parseSnippetBlocks(content);

      expect(result).toEqual({
        inline: "",
        prepend: [],
        append: ["Only append content"],
        inject: [],
      });
    });

    it("should handle unclosed tag leniently (rest is block content)", () => {
      const content = "Inline\n<append>\nUnclosed append content";

      const result = parseSnippetBlocks(content);

      expect(result).toEqual({
        inline: "Inline",
        prepend: [],
        append: ["Unclosed append content"],
        inject: [],
      });
    });

    it("should return null for nested tags (different types)", () => {
      const content = "<append>\n<prepend>\nnested\n</prepend>\n</append>";

      const result = parseSnippetBlocks(content);

      expect(result).toBeNull();
    });

    it("should return null for nested tags (same type)", () => {
      const content = "<prepend>\n<prepend>\nnested\n</prepend>\n</prepend>";

      const result = parseSnippetBlocks(content);

      expect(result).toBeNull();
    });

    it("should trim content inside blocks", () => {
      const content = "<append>\n  \n  Content with whitespace  \n  \n</append>";

      const result = parseSnippetBlocks(content);

      expect(result?.append[0]).toBe("Content with whitespace");
    });

    it("should trim inline content", () => {
      const content = "  \n  Inline with whitespace  \n  ";

      const result = parseSnippetBlocks(content);

      expect(result?.inline).toBe("Inline with whitespace");
    });

    it("should be case-insensitive for tags", () => {
      const content = "<APPEND>\nContent\n</APPEND>";

      const result = parseSnippetBlocks(content);

      expect(result).toEqual({
        inline: "",
        prepend: [],
        append: ["Content"],
        inject: [],
      });
    });

    it("should handle empty blocks", () => {
      const content = "Inline<append></append>";

      const result = parseSnippetBlocks(content);

      expect(result).toEqual({
        inline: "Inline",
        prepend: [],
        append: [],
        inject: [],
      });
    });
  });

  describe("Real-world content", () => {
    it("should parse Jira MCP example", () => {
      const content = `Jira MCP server
<append>
## Jira MCP Usage

Use these custom field mappings when creating issues:
- customfield_16570 => Acceptance Criteria
- customfield_11401 => Team
</append>`;

      const result = parseSnippetBlocks(content);

      expect(result?.inline).toBe("Jira MCP server");
      expect(result?.append).toHaveLength(1);
      expect(result?.append[0]).toContain("Jira MCP Usage");
      expect(result?.append[0]).toContain("customfield_16570");
    });
  });
});

describe("assembleMessage", () => {
  it("should assemble text only", () => {
    const result = assembleMessage({
      text: "Main content",
      prepend: [],
      append: [],
      inject: [],
    });

    expect(result).toBe("Main content");
  });

  it("should assemble with append blocks", () => {
    const result = assembleMessage({
      text: "Main content",
      prepend: [],
      append: ["Appended section"],
      inject: [],
    });

    expect(result).toBe("Main content\n\nAppended section");
  });

  it("should assemble with prepend blocks", () => {
    const result = assembleMessage({
      text: "Main content",
      prepend: ["Prepended section"],
      append: [],
      inject: [],
    });

    expect(result).toBe("Prepended section\n\nMain content");
  });

  it("should assemble with both prepend and append", () => {
    const result = assembleMessage({
      text: "Main content",
      prepend: ["Before"],
      append: ["After"],
      inject: [],
    });

    expect(result).toBe("Before\n\nMain content\n\nAfter");
  });

  it("should join multiple prepend blocks", () => {
    const result = assembleMessage({
      text: "Main",
      prepend: ["First", "Second"],
      append: [],
      inject: [],
    });

    expect(result).toBe("First\n\nSecond\n\nMain");
  });

  it("should join multiple append blocks", () => {
    const result = assembleMessage({
      text: "Main",
      prepend: [],
      append: ["First", "Second"],
      inject: [],
    });

    expect(result).toBe("Main\n\nFirst\n\nSecond");
  });

  it("should handle empty text with blocks", () => {
    const result = assembleMessage({
      text: "",
      prepend: ["Before"],
      append: ["After"],
      inject: [],
    });

    expect(result).toBe("Before\n\nAfter");
  });

  it("should handle whitespace-only text with blocks", () => {
    const result = assembleMessage({
      text: "   ",
      prepend: ["Before"],
      append: ["After"],
      inject: [],
    });

    expect(result).toBe("Before\n\nAfter");
  });
});

describe("Prepend/Append integration with expandHashtags", () => {
  it("should collect append blocks during expansion", () => {
    const registry = createRegistry([
      ["jira", "Jira MCP server\n<append>\nJira reference docs\n</append>"],
    ]);

    const result = expandHashtags("Create a ticket in #jira", registry);

    expect(result.text).toBe("Create a ticket in Jira MCP server");
    expect(result.append).toEqual(["Jira reference docs"]);
  });

  it("should collect prepend blocks during expansion", () => {
    const registry = createRegistry([
      ["context", "<prepend>\nImportant context\n</prepend>\nUse the context"],
    ]);

    const result = expandHashtags("#context please", registry);

    expect(result.text).toBe("Use the context please");
    expect(result.prepend).toEqual(["Important context"]);
  });

  it("should collect blocks from nested snippets", () => {
    const registry = createRegistry([
      ["outer", "Outer #inner text"],
      ["inner", "Inner\n<append>\nInner's append\n</append>"],
    ]);

    const result = expandHashtags("#outer", registry);

    expect(result.text).toBe("Outer Inner text");
    expect(result.append).toEqual(["Inner's append"]);
  });

  it("should collect blocks from multiple snippets", () => {
    const registry = createRegistry([
      ["a", "A text\n<append>\nA's append\n</append>"],
      ["b", "B text\n<append>\nB's append\n</append>"],
    ]);

    const result = expandHashtags("#a and #b", registry);

    expect(result.text).toBe("A text and B text");
    expect(result.append).toEqual(["A's append", "B's append"]);
  });

  it("should handle empty inline with only blocks", () => {
    const registry = createRegistry([["ref", "<append>\nReference material\n</append>"]]);

    const result = expandHashtags("Use #ref here", registry);

    expect(result.text).toBe("Use  here");
    expect(result.append).toEqual(["Reference material"]);
  });

  it("should assemble full message correctly", () => {
    const registry = createRegistry([
      ["jira", "Jira MCP server\n<append>\n## Jira Usage\n- Field mappings here\n</append>"],
    ]);

    const result = expandHashtags("Create a bug ticket in #jira about the memory leak", registry);
    const assembled = assembleMessage(result);

    expect(assembled).toBe(
      "Create a bug ticket in Jira MCP server about the memory leak\n\n## Jira Usage\n- Field mappings here",
    );
  });

  it("should collect multiple append blocks from single snippet", () => {
    const registry = createRegistry([
      ["multi", "Inline\n<append>\nFirst append\n</append>\n<append>\nSecond append\n</append>"],
    ]);

    const result = expandHashtags("#multi", registry);

    expect(result.text).toBe("Inline");
    expect(result.append).toEqual(["First append", "Second append"]);
  });

  it("should collect multiple prepend blocks from single snippet", () => {
    const registry = createRegistry([
      [
        "multi",
        "<prepend>\nFirst prepend\n</prepend>\n<prepend>\nSecond prepend\n</prepend>\nInline",
      ],
    ]);

    const result = expandHashtags("#multi", registry);

    expect(result.text).toBe("Inline");
    expect(result.prepend).toEqual(["First prepend", "Second prepend"]);
  });

  it("should assemble multiple prepends and appends in correct order", () => {
    const registry = createRegistry([
      ["a", "<prepend>\nA prepend\n</prepend>\nA inline\n<append>\nA append\n</append>"],
      ["b", "<prepend>\nB prepend\n</prepend>\nB inline\n<append>\nB append\n</append>"],
    ]);

    const result = expandHashtags("#a then #b", registry);
    const assembled = assembleMessage(result);

    // Prepends first (in order), then inline, then appends (in order)
    expect(assembled).toBe(
      "A prepend\n\nB prepend\n\nA inline then B inline\n\nA append\n\nB append",
    );
  });

  it("should handle mix of snippets with and without blocks", () => {
    const registry = createRegistry([
      ["plain", "Plain content"],
      ["withblocks", "Block inline\n<append>\nBlock append\n</append>"],
    ]);

    const result = expandHashtags("#plain and #withblocks", registry);
    const assembled = assembleMessage(result);

    expect(assembled).toBe("Plain content and Block inline\n\nBlock append");
  });

  it("should expand hashtags inside prepend/append/inject blocks", () => {
    const registry = createRegistry([
      ["outer", "Outer inline\n<append>\nAppend with #inner included\n</append>"],
      ["inner", "Inner content"],
    ]);

    const result = expandHashtags("Use #outer", registry);
    const assembled = assembleMessage(result);

    expect(result.text).toBe("Use Outer inline");
    expect(result.append).toEqual(["Append with Inner content included"]);
    expect(assembled).toBe("Use Outer inline\n\nAppend with Inner content included");
  });

  it("should keep parent append blocks before nested append side effects", () => {
    const registry = createRegistry([
      [
        "progressive",
        "progressive disclosure\n<append>\nParent info mentions #semantic\n</append>",
      ],
      ["semantic", "semantic compression\n<append>\nNested info\n</append>"],
    ]);

    const result = expandHashtags("Use #progressive", registry);
    const assembled = assembleMessage(result);

    expect(result.text).toBe("Use progressive disclosure");
    expect(result.append).toEqual(["Parent info mentions semantic compression", "Nested info"]);
    expect(assembled).toBe(
      "Use progressive disclosure\n\nParent info mentions semantic compression\n\nNested info",
    );
  });

  it("should keep parent prepend blocks before nested prepend side effects", () => {
    const registry = createRegistry([
      ["outer", "<prepend>\nParent before #inner\n</prepend>\nOuter inline"],
      ["inner", "inner inline\n<prepend>\nNested before\n</prepend>"],
    ]);

    const result = expandHashtags("Use #outer", registry);
    const assembled = assembleMessage(result);

    expect(result.text).toBe("Use Outer inline");
    expect(result.prepend).toEqual(["Parent before inner inline", "Nested before"]);
    expect(assembled).toBe("Parent before inner inline\n\nNested before\n\nUse Outer inline");
  });

  it("should expand hashtags inside prepend blocks", () => {
    const registry = createRegistry([
      ["outer", "<prepend>\nBefore: #inner\n</prepend>\nMain"],
      ["inner", "Expanded"],
    ]);

    const result = expandHashtags("#outer", registry);
    const assembled = assembleMessage(result);

    expect(result.prepend).toEqual(["Before: Expanded"]);
    expect(assembled).toBe("Before: Expanded\n\nMain");
  });

  it("should expand hashtags inside inject blocks", () => {
    const registry = createRegistry([
      ["outer", "Visible\n<inject>\nHidden: #inner\n</inject>"],
      ["inner", "Secret"],
    ]);

    const result = expandHashtags("#outer", registry);

    expect(result.text).toBe("Visible");
    expect(result.inject).toEqual(["Hidden: Secret"]);
  });

  it("should handle nested blocks from hashtags expanded inside blocks", () => {
    const registry = createRegistry([
      ["outer", "<append>\n#inner\n</append>"],
      ["inner", "<prepend>\nInner prepend\n</prepend>\nInner inline"],
    ]);

    const result = expandHashtags("#outer", registry);
    const assembled = assembleMessage(result);

    // #inner inside append expands: inline "Inner inline" goes to append, prepend bubbles up
    expect(result.prepend).toEqual(["Inner prepend"]);
    expect(result.append).toEqual(["Inner inline"]);
    expect(assembled).toBe("Inner prepend\n\nInner inline");
  });

  it("should collect inject blocks and not include them in assembled message", () => {
    const registry = createRegistry([["inj", "Inline\n<inject>\nInjected message\n</inject>"]]);

    const result = expandHashtags("Use #inj", registry);
    const assembled = assembleMessage(result);

    expect(result.text).toBe("Use Inline");
    expect(result.inject).toEqual(["Injected message"]);
    expect(assembled).toBe("Use Inline"); // assembled message should NOT contain injected content
  });

  it("should replace inline text for every alias while deduplicating append blocks", () => {
    const registry = createAliasedRegistry(
      "learn",
      "learn\n<append>\nReference material\n</append>",
      ["learnings"],
    );

    const result = expandHashtags("#learn and #learnings", registry);

    expect(result.text).toBe("learn and learn");
    expect(result.append).toEqual(["Reference material"]);
  });

  it("should deduplicate prepend blocks for repeated aliases", () => {
    const registry = createAliasedRegistry(
      "learn",
      "<prepend>\nShared context\n</prepend>\nlearn",
      ["learnings"],
    );

    const result = expandHashtags("#learn then #learnings", registry);

    expect(result.text).toBe("learn then learn");
    expect(result.prepend).toEqual(["Shared context"]);
  });

  it("should deduplicate inject blocks and callbacks for repeated aliases", () => {
    const registry = createAliasedRegistry("learn", "learn\n<inject>\nHidden guidance\n</inject>", [
      "learnings",
    ]);
    const blocks: Array<{ snippetName: string; content: string }> = [];

    const result = expandHashtags("#learn and #learnings", registry, new Map(), {
      onInjectBlock: (block) => blocks.push(block),
    });

    expect(result.text).toBe("learn and learn");
    expect(result.inject).toEqual(["Hidden guidance"]);
    expect(blocks).toEqual([{ snippetName: "learn", content: "Hidden guidance" }]);
  });

  it("should deduplicate blocks when the same snippet is reached through nested aliases", () => {
    const registry = createAliasedRegistry(
      "learn",
      "learn\n<append>\nReference material\n</append>",
      ["learnings"],
      [["outer", "#learn and #learnings"]],
    );

    const result = expandHashtags("Use #outer", registry);

    expect(result.text).toBe("Use learn and learn");
    expect(result.append).toEqual(["Reference material"]);
  });

  it("should report inject block source snippet names via callback", () => {
    const registry = createRegistry([["safe", "Visible\n<inject>\nHidden message\n</inject>"]]);
    const blocks: Array<{ snippetName: string; content: string }> = [];

    expandHashtags("Use #safe", registry, new Map(), {
      onInjectBlock: (block) => blocks.push(block),
    });

    expect(blocks).toEqual([{ snippetName: "safe", content: "Hidden message" }]);
  });
});

describe("Experimental feature flags", () => {
  describe("extractInject option", () => {
    it("should extract inject blocks when extractInject is true (default)", () => {
      const registry = createRegistry([
        ["safe", "Think step by step.\n<inject>\nBe careful with security.\n</inject>"],
      ]);

      const result = expandHashtags("Review #safe", registry);

      expect(result.text).toBe("Review Think step by step.");
      expect(result.inject).toEqual(["Be careful with security."]);
    });

    it("should extract inject blocks when extractInject is explicitly true", () => {
      const registry = createRegistry([
        ["safe", "Think step by step.\n<inject>\nBe careful with security.\n</inject>"],
      ]);

      const result = expandHashtags("Review #safe", registry, new Map(), { extractInject: true });

      expect(result.text).toBe("Review Think step by step.");
      expect(result.inject).toEqual(["Be careful with security."]);
    });

    it("should leave inject tags unchanged when extractInject is false", () => {
      const registry = createRegistry([
        ["safe", "Think step by step.\n<inject>\nBe careful with security.\n</inject>"],
      ]);

      const result = expandHashtags("Review #safe", registry, new Map(), { extractInject: false });

      expect(result.text).toBe(
        "Review Think step by step.\n<inject>\nBe careful with security.\n</inject>",
      );
      expect(result.inject).toEqual([]);
    });

    it("should still extract prepend/append blocks when extractInject is false", () => {
      const registry = createRegistry([
        [
          "mixed",
          "<prepend>\nPrepend content\n</prepend>\nInline\n<append>\nAppend content\n</append>\n<inject>\nInject content\n</inject>",
        ],
      ]);

      const result = expandHashtags("#mixed", registry, new Map(), { extractInject: false });

      expect(result.text).toBe("Inline\n\n<inject>\nInject content\n</inject>");
      expect(result.prepend).toEqual(["Prepend content"]);
      expect(result.append).toEqual(["Append content"]);
      expect(result.inject).toEqual([]);
    });

    it("should propagate extractInject option through nested snippets", () => {
      const registry = createRegistry([
        ["outer", "Outer #inner"],
        ["inner", "Inner\n<inject>\nNested inject\n</inject>"],
      ]);

      const result = expandHashtags("#outer", registry, new Map(), { extractInject: false });

      expect(result.text).toBe("Outer Inner\n<inject>\nNested inject\n</inject>");
      expect(result.inject).toEqual([]);
    });

    it("should collect inject from multiple snippets when enabled", () => {
      const registry = createRegistry([
        ["a", "A text\n<inject>\nA inject\n</inject>"],
        ["b", "B text\n<inject>\nB inject\n</inject>"],
      ]);

      const result = expandHashtags("#a and #b", registry, new Map(), { extractInject: true });

      expect(result.text).toBe("A text and B text");
      expect(result.inject).toEqual(["A inject", "B inject"]);
    });

    it("should leave all inject tags when disabled with multiple snippets", () => {
      const registry = createRegistry([
        ["a", "A text\n<inject>\nA inject\n</inject>"],
        ["b", "B text\n<inject>\nB inject\n</inject>"],
      ]);

      const result = expandHashtags("#a and #b", registry, new Map(), { extractInject: false });

      expect(result.text).toBe(
        "A text\n<inject>\nA inject\n</inject> and B text\n<inject>\nB inject\n</inject>",
      );
      expect(result.inject).toEqual([]);
    });
  });
});

describe("parseSnippetBlocks with options", () => {
  it("should extract inject blocks by default", () => {
    const result = parseSnippetBlocks("Inline\n<inject>\nInject content\n</inject>");

    expect(result).toEqual({
      inline: "Inline",
      prepend: [],
      append: [],
      inject: ["Inject content"],
    });
  });

  it("should extract inject blocks when extractInject is true", () => {
    const result = parseSnippetBlocks("Inline\n<inject>\nInject content\n</inject>", {
      extractInject: true,
    });

    expect(result).toEqual({
      inline: "Inline",
      prepend: [],
      append: [],
      inject: ["Inject content"],
    });
  });

  it("should leave inject tags in content when extractInject is false", () => {
    const result = parseSnippetBlocks("Inline\n<inject>\nInject content\n</inject>", {
      extractInject: false,
    });

    expect(result).toEqual({
      inline: "Inline\n<inject>\nInject content\n</inject>",
      prepend: [],
      append: [],
      inject: [],
    });
  });

  it("should still extract prepend/append when extractInject is false", () => {
    const content =
      "<prepend>\nPrepend\n</prepend>\nInline\n<append>\nAppend\n</append>\n<inject>\nInject\n</inject>";
    const result = parseSnippetBlocks(content, { extractInject: false });

    expect(result).toEqual({
      inline: "Inline\n\n<inject>\nInject\n</inject>",
      prepend: ["Prepend"],
      append: ["Append"],
      inject: [],
    });
  });

  it("should handle multiple inject tags when disabled", () => {
    const content = "Start\n<inject>\nFirst\n</inject>\nMiddle\n<inject>\nSecond\n</inject>\nEnd";
    const result = parseSnippetBlocks(content, { extractInject: false });

    expect(result?.inline).toBe(
      "Start\n<inject>\nFirst\n</inject>\nMiddle\n<inject>\nSecond\n</inject>\nEnd",
    );
    expect(result?.inject).toEqual([]);
  });
});

describe("Inject coexistence with prepend/append", () => {
  it("should allow inject alongside prepend (not nested)", () => {
    const content =
      "<prepend>\nPrepend content\n</prepend>\nInline text\n<inject>\nInject content\n</inject>";
    const result = parseSnippetBlocks(content);

    expect(result).toEqual({
      inline: "Inline text",
      prepend: ["Prepend content"],
      append: [],
      inject: ["Inject content"],
    });
  });

  it("should allow inject alongside append (not nested)", () => {
    const content =
      "Inline text\n<append>\nAppend content\n</append>\n<inject>\nInject content\n</inject>";
    const result = parseSnippetBlocks(content);

    expect(result).toEqual({
      inline: "Inline text",
      prepend: [],
      append: ["Append content"],
      inject: ["Inject content"],
    });
  });

  it("should allow inject alongside both prepend and append (not nested)", () => {
    const content =
      "<prepend>\nPrepend\n</prepend>\nInline\n<append>\nAppend\n</append>\n<inject>\nInject\n</inject>";
    const result = parseSnippetBlocks(content);

    expect(result).toEqual({
      inline: "Inline",
      prepend: ["Prepend"],
      append: ["Append"],
      inject: ["Inject"],
    });
  });

  it("should reject inject nested inside prepend", () => {
    const content = "<prepend>\n<inject>\nnested\n</inject>\n</prepend>";
    const result = parseSnippetBlocks(content);

    expect(result).toBeNull();
  });

  it("should reject inject nested inside append", () => {
    const content = "<append>\n<inject>\nnested\n</inject>\n</append>";
    const result = parseSnippetBlocks(content);

    expect(result).toBeNull();
  });

  it("should reject prepend nested inside inject", () => {
    const content = "<inject>\n<prepend>\nnested\n</prepend>\n</inject>";
    const result = parseSnippetBlocks(content);

    expect(result).toBeNull();
  });
});

describe("autoexpand", () => {
  function autoRegistry(): SnippetRegistry {
    const restate = { ...snippet("Restate my request.", "interpret"), autoexpand: ["restate"] };
    restate.aliases = ["restate"];
    const framed = {
      ...snippet("<prepend>Context first.</prepend>Be careful.", "careful"),
      autoexpand: ["careful"],
    };
    return new Map<string, SnippetInfo>([
      ["interpret", restate],
      ["restate", restate],
      ["careful", framed],
      ["plain", snippet("Plain text.", "plain")],
    ]);
  }
  const expand = (text: string) =>
    expandHashtags(text, autoRegistry(), new Map(), { autoexpand: true });

  it("appends snippets named by bare words in order of appearance and keeps the text", () => {
    const result = expand("Be careful and RESTATE it, plain please");
    expect(result.text).toBe("Be careful and RESTATE it, plain please");
    expect(result.prepend).toEqual(["Context first."]);
    expect(result.append).toEqual(["Be careful.", "Restate my request."]);
  });

  it("expands a snippet once when it also appears as a hashtag", () => {
    const result = expand("#restate and restate again");
    expect(result.text).toBe("Restate my request. and restate again");
    expect(result.append).toEqual([]);
  });

  it("ignores words in code, paths, prefixed names and longer words", () => {
    const result = expand(
      "`restate` ```\nrestate\n``` /tmp/restate restate/x $restate @restate restated pre-restate restate(x)",
    );
    expect(result.append).toEqual([]);
  });

  it("skips a snippet whose text the message already contains", () => {
    const resent = expand(
      "Context first.\n\nBe careful and restate it\n\nBe careful.\n\nRestate my request.",
    );
    expect(resent.prepend).toEqual([]);
    expect(resent.append).toEqual([]);
    expect(expand("restate it\n\nRestate my request.\n\ncareful").append).toEqual(["Be careful."]);
  });

  it("does nothing without the option", () => {
    expect(expandHashtags("restate", autoRegistry()).append).toEqual([]);
  });
});

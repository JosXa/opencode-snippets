import type { createOpencodeClient } from "@opencode-ai/sdk";

/**
 * OpenCode client type from the SDK
 */
export type OpencodeClient = ReturnType<typeof createOpencodeClient>;

/**
 * A snippet with its content and metadata
 */
export interface Snippet {
  /** The primary name/key of the snippet */
  name: string;
  /** The content of the snippet (without frontmatter) */
  content: string;
  /** Alternative names that also trigger this snippet */
  aliases: string[];
}

/**
 * Extended snippet info with file metadata
 */
export interface SnippetInfo {
  name: string;
  content: string;
  aliases: string[];
  description?: string;
  /** Bare words that also expand this snippet in a user message. */
  autoexpand?: string[];
  /** Raw YAML schema, validated by form discovery before effects. */
  fields?: unknown;
  /** Keep malformed frontmatter addressable so invocation reports the parse error. */
  metadataError?: string;
  filePath: string;
  source: "global" | "project";
}

/**
 * Snippet registry that maps keys to snippet info
 */
export type SnippetRegistry = Map<string, SnippetInfo>;

/**
 * Frontmatter data from snippet files
 */
export interface SnippetFrontmatter {
  fields?: unknown;
  /** Alternative hashtags for this snippet (plural form, preferred) */
  aliases?: string | string[];
  /** Alternative hashtags for this snippet (singular form, also accepted) */
  alias?: string | string[];
  /** Optional description of what this snippet does */
  description?: string;
  /** `true` expands on the name and aliases as bare words; a word or list expands on those words only */
  autoexpand?: boolean | string | string[];
}

/**
 * Parsed snippet content with inline text and prepend/append blocks
 */
export interface ParsedSnippetContent {
  /** Content outside blocks (replaces hashtag inline) */
  inline: string;
  /** <prepend> block contents in document order */
  prepend: string[];
  /** <append> block contents in document order */
  append: string[];
  /** <inject> block contents in document order */
  inject: string[];
}

/**
 * Result of expanding hashtags, including collected prepend/append blocks
 */
export interface ExpansionResult {
  /** The inline-expanded text */
  text: string;
  /** Collected prepend blocks from all expanded snippets */
  prepend: string[];
  /** Collected append blocks from all expanded snippets */
  append: string[];
  /** Collected inject blocks from all expanded snippets */
  inject: string[];
}

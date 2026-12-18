import { findDollarSkillLoads, formatSkillLoad } from "./skill-invocation.js";
import { compactSearchText, slugifySnippetName } from "./snippet-name.js";
import { filterSkills, filterSnippets, type SearchableSkill } from "./tui-search.js";
import type { SnippetInfo } from "./types.js";

export type TuiCompletion = { kind: "snippet" | "skill" | "reference"; name: string };

export interface TuiCompletionOption {
  title: string;
  description: string;
  value: TuiCompletion;
}

export interface CompletionTrigger {
  start: number;
  end: number;
  query: string;
  token: string;
  escaped?: true;
}

/** OpenTUI's native cursorOffset is the canonical insertion offset. */
export function resolveCompletionCursor(text: string, cursorOffset: number): number {
  return Math.max(0, Math.min(cursorOffset, text.length));
}

const HASHTAG_TRIGGER = /(^|\s)#(?!_)([^\s#]*)$/;

export function findTrailingHashtagTrigger(input: string): CompletionTrigger | undefined {
  const hit = input.match(HASHTAG_TRIGGER);
  if (!hit) return;

  const query = hit[2] || "";
  const token = `#${query}`;

  return {
    start: input.length - token.length,
    end: input.length,
    query,
    token,
  };
}

export function findHashtagTriggerAtCursor(
  input: string,
  cursor: number,
): CompletionTrigger | undefined {
  return findTrailingHashtagTrigger(input.slice(0, Math.max(0, Math.min(cursor, input.length))));
}

const ESCAPED_TRIGGER = /(^|\s)#_([^\s#]*)$/;

export function findEscapedReferenceAtCursor(
  input: string,
  cursor: number,
): CompletionTrigger | undefined {
  const before = input.slice(0, resolveCompletionCursor(input, cursor));
  const hit = before.match(ESCAPED_TRIGGER);
  if (!hit) return;
  const token = `#_${hit[2]}`;
  return {
    start: before.length - token.length,
    end: before.length,
    query: hit[2],
    token,
    escaped: true,
  };
}

export function findSkillTriggerAtCursor(
  input: string,
  cursor: number,
): CompletionTrigger | undefined {
  const end = resolveCompletionCursor(input, cursor);
  const match = findDollarSkillLoads(input, true).find(
    (match) => end > match.start && end <= match.end,
  );
  if (!match) return;
  return {
    start: match.start,
    end,
    query: input.slice(match.start + 1, end),
    token: input.slice(match.start, end),
  };
}

export function replaceHashtagAtCursor(
  input: string,
  cursor: number,
  replacement: string,
): { text: string; cursor: number } | undefined {
  const match = findHashtagTriggerAtCursor(input, cursor);
  if (!match) return;
  const inserted = `${replacement} `;
  return {
    text: `${input.slice(0, match.start)}${inserted}${input.slice(cursor)}`,
    cursor: match.start + inserted.length,
  };
}

export function buildTuiCompletionOptions(
  snippets: Iterable<SnippetInfo>,
  skills: Iterable<SearchableSkill>,
  query: string,
  kind: "mixed" | "skill" = "mixed",
): TuiCompletionOption[] {
  const normalized = query.toLowerCase();
  const skillQuery = normalized.match(/^skill\(([^)]*)$/)?.[1];
  const matches = skillQuery === undefined && kind === "mixed" ? [...snippets] : [];
  // Share the V1 matcher so both hosts rank by score, then project source, then name.
  const snippetOptions = filterSnippets(matches, normalized).map((snippet) => ({
    title: `#${snippet.name}`,
    description: describeSnippet(snippet),
    value: { kind: "snippet" as const, name: snippet.name },
  }));
  const skillOptions = filterSkills([...skills], skillQuery ?? normalized).map((skill) => ({
    title: formatSkillLoad(skill.name),
    description: (skill.description || "Load skill instructions").replace(/\s+/g, " ").trim(),
    value: { kind: "skill" as const, name: skill.name },
  }));
  return [...snippetOptions, ...skillOptions];
}

function describeSnippet(snippet: SnippetInfo): string {
  return (snippet.description || snippet.content.replace(/\s+/g, " ").slice(0, 100))
    .replace(/\s+/g, " ")
    .trim();
}

export function buildEscapedCompletionOptions(
  snippets: Iterable<SnippetInfo>,
  query: string,
): TuiCompletionOption[] {
  const prefix = query.toLowerCase();
  return [...snippets]
    .flatMap((snippet) => {
      const name = [snippet.name, ...snippet.aliases].find((word) =>
        word.toLowerCase().startsWith(prefix),
      );
      if (!name) return [];
      return [
        {
          title: `#_${name}`,
          description: `mention only, not expanded · ${describeSnippet(snippet)}`,
          value: { kind: "reference" as const, name },
        },
      ];
    })
    .sort((a, b) => a.value.name.localeCompare(b.value.name));
}

export function normalizeUnmatchedTrigger(query: string): string | undefined {
  return slugifySnippetName(query) || undefined;
}

export function replaceTrailingHashtag(input: string, name: string): string | undefined {
  const match = findTrailingHashtagTrigger(input);
  if (!match) return;

  return `${input.slice(0, match.start)}#${name} `;
}

export function insertSnippetTag(input: string, name: string): string {
  const replaced = replaceTrailingHashtag(input, name);
  if (replaced) return replaced;

  if (!input) return `#${name} `;
  if (/\s$/.test(input)) return `${input}#${name} `;

  return `${input} #${name} `;
}

export function insertSkillLoad(input: string, name: string): string {
  const match = findSkillTriggerAtCursor(input, input.length) ?? findTrailingHashtagTrigger(input);
  const load = `${formatSkillLoad(name)} `;
  if (match) {
    return `${input.slice(0, match.start)}${load}`;
  }

  if (!input) return load;
  if (/\s$/.test(input)) return `${input}${load}`;

  return `${input} ${load}`;
}

export function preferredSnippetTag(
  input: string,
  item: Pick<SnippetInfo, "name" | "aliases">,
): string {
  const query = findTrailingHashtagTrigger(input)?.query.trim();
  if (!query) return item.name;

  const exact = item.aliases.find((alias) => alias === query);
  if (exact) return exact;

  const compact = compactSearchText(query);
  if (!compact) return item.name;

  return item.aliases.find((alias) => compactSearchText(alias) === compact) ?? item.name;
}

export function insertSnippetTrigger(input: string): string {
  if (findTrailingHashtagTrigger(input)) return input;

  if (!input) return "#";
  if (/\s$/.test(input)) return `${input}#`;

  return `${input} #`;
}

export function isReloadCommand(input: string): boolean {
  return input.trim() === "/snippets:reload";
}

export function isDialogInputBlocked(
  dialogOpen: boolean,
  dialogHandoffUntil: number,
  now = Date.now(),
): boolean {
  return dialogOpen || dialogHandoffUntil > now;
}

export function isAutocompleteNavUpKey(evt: {
  name?: string;
  raw?: string;
  sequence?: string;
}): boolean {
  const name = evt.name?.toLowerCase();
  return name === "up" || name === "arrowup" || evt.raw === "\x1b[A" || evt.sequence === "\x1b[A";
}

export function isAutocompleteNavDownKey(evt: {
  name?: string;
  raw?: string;
  sequence?: string;
}): boolean {
  const name = evt.name?.toLowerCase();
  return (
    name === "down" || name === "arrowdown" || evt.raw === "\x1b[B" || evt.sequence === "\x1b[B"
  );
}

export function stepSelection(current: number, total: number, delta: -1 | 1): number {
  if (total <= 0) return 0;

  const next = current + delta;
  if (next < 0) return 0;
  if (next >= total) return total - 1;

  return next;
}

export function truncateSnippetPreview(input: string, max = 140): string {
  const text = input.replace(/\s+/g, " ").trim();
  if (text.length <= max) return text;

  return `${text.slice(0, max - 3).trimEnd()}...`;
}

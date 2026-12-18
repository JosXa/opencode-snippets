---
name: snippets
description: MUST use when user asks to create, edit, manage, or share snippets, or asks how snippets work
---

# Snippets

Reusable text blocks expanded via `#hashtag` in messages. Use the plugin's
[README](https://github.com/JosXa/opencode-snippets/blob/main/README.md)
as the source of truth for installation, configuration, and supported syntax.

## Locations and configuration

Check only the documented global and project snippet directories. Snippet
configuration lives in `snippet/config.jsonc`, or in `snippets/config.jsonc`
when only the plural directory exists.

When modifying configuration:

1. Check both documented configuration locations.
2. Modify the existing location when only one exists.
3. Ask the user which location to modify when both exist.
4. Create the global configuration when neither exists.

## Snippet format

The filename (without `.md`) is the primary hashtag. Frontmatter is optional:

```md
---
aliases:
  - short
description: Optional
autoexpand: true
---
Content here
```

`autoexpand: true` also fires the snippet when its name or an alias appears as a plain word in a typed message; its text is appended to the message. Use it only for distinctive names, because ordinary words would trigger it in normal prose; when the name is an ordinary word, set `autoexpand` to a word or list of words, and only those trigger it. It does not apply to snippets with `fields` or shell commands or in subagent sessions, and it skips a message that already contains the snippet text. `#_word` mentions a trigger word without expanding it.

## Authoring rules

- Read [Creating snippets](./references/creating-snippets.md) before creating or restructuring a snippet.
- When users ask for inputs, choices, defaults, or conditional wording, read [Fields and forms](./references/fields-and-forms.md). Translate their ordinary language into typed fields and add only requested constraints.
- Define fields in a YAML frontmatter `fields` mapping. Use ordinary Handlebars variables and conditions in the body. Keep familiar names as nested preset snippets when consolidating variants.
- Use `!>` rather than `` !`cmd` `` when the command itself helps the model interpret its output.
- Use `<inject>` only for context that must persist for the whole turn.
- Prefer `$skill-id` for automatic hidden skill loading. Keep `#skill(...)` for quoted names or compatibility. Use `{{skill "name"}}` for inline expansion.
- Interpret `#_name` as an escaped reference to `#name`; do not expand it.

## Library

`/snippets` opens the library for browsing, creating, editing, deleting, and
reloading snippets. Edit aliases, descriptions, and fields in the source editor.
Ctrl+G or **Edit snippet fields** in the command palette edits an invocation under
the composer cursor. Agents can manage the Markdown files directly.

In OpenCode V2, Markdown snippet changes automatically refresh autocomplete and
open libraries in every running TUI that uses the directory, including changes
made by agents. Global snippets update across projects; project snippets update
within their project. Do not request a restart or touch OpenCode configuration to
refresh snippets. Use the library's **Reload** action for a manual refresh;
unsaved drafts require confirmation before they are discarded.

## Sharing snippets

Share to [GitHub Discussions](https://github.com/JosXa/opencode-snippets/discussions/categories/snippets).

1. Check that `gh --version` succeeds.
2. If it is available, use the question tool to get approval to post and ask when the user uses the snippet. Use a body file with `gh` rather than an inline body.
3. If it is unavailable, open the new-discussion URL and ask the user for the same usage context.

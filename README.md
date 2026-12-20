---
title: Use Agent Skill
---

Search and use agent skills from Antigravity, Gemini, Claude Code, Codex, Amp, Warp, Factory Droid, OpenCode, GitHub Copilot, Kilo Code, Pi, and any custom agent — all from Raycast.

# 🔵⋯ Supported Agents

Built-in agents are scanned automatically. All agents use the **YAML frontmatter in Markdown** format.

| Agent               | Skill location                                                                            |
| :------------------ | :---------------------------------------------------------------------------------------- |
| Amp                 | `~/.agents/skills/*/SKILL.md`                                                             |
| Antigravity         | `~/.gemini/antigravity/skills/*/SKILL.md`, `~/.agents/skills/*/SKILL.md`                  |
| Codex               | `~/.codex/skills/*/SKILL.md`, `~/.codex/vendor_imports/skills/skills/.curated/*/SKILL.md` |
| Claude Code         | `~/.claude/skills/*/SKILL.md`                                                             |
| Droid               | `~/.factory/skills/*/SKILL.md`                                                            |
| Gemini CLI          | `~/.gemini/skills/*/SKILL.md`, `~/.agents/skills/*/SKILL.md`                              |
| GitHub Copilot      | `~/.copilot/skills/*/SKILL.md`                                                            |
| Kilo Code           | `~/.kilocode/skills/*/SKILL.md`                                                           |
| OpenCode            | `~/.config/opencode/skills/*/SKILL.md`, `~/.agents/skills/*/SKILL.md`                     |
| Warp                | `~/.agents/skills/*/SKILL.md`, `~/.warp/skills/*/SKILL.md`                                |
| Pi                  | `~/.pi/agent/skills/*/SKILL.md`, `~/.agents/skills/*/SKILL.md`                            |
| :------------------ | :---------------------------------------------------------------------------------------- |
| Custom Agent        | Any path you configure                                                                    |
| Custom Projects 1–5 | Any path you configure                                                                    |

Built-in supported agents are scanned automatically. Agents without a valid directory are silently skipped. Skills from shared paths (e.g., `~/.agents/skills/`) appear under each agent that scans the path.

The agent filter persists between uses. Set a default agent in preferences to choose the initial filter before you manually change it.
Changing the target agent in the argument form persists for future paste actions until you reset it.
When Codex Desktop App is the active paste target, paste actions use its rich skill-link format:
`[$skill](/absolute/path/to/SKILL.md) "args"`. Other apps keep the selected agent's normal invocation format.

# 🔵⋯ Usage

| Action                | Shortcut | Description                                                                        |
| :-------------------- | :------- | :--------------------------------------------------------------------------------- |
| Paste skill           | `Enter`  | Pastes skills without arguments; opens the argument form when arguments are needed |
| Paste now             | `⌘Enter` | List action that immediately pastes the selected skill invocation                  |
| Fill & Paste          | `Tab`    | Opens the argument form for skills with argument hints                             |
| Paste without prefix  | `⌘⇧P`    | List action for skills without arguments                                           |
| Paste arguments only  | `⌘⇧P`    | Argument-form action that pastes only filled argument values                       |
| Paste without prefix  | `⌘⌥P`    | Argument-form action that pastes the invocation without the agent prefix           |
| Paste filled prompt   | `⌘⇧V`    | Argument-form action that fills form values and expands referenced skills          |
| Paste as prompt       |          | Pastes the skill body with referenced skills recursively expanded                  |
| Copy name             | `⌘C`     | Copies skill name without argument hints                                           |
| Copy with arguments   | `⌘⇧C`    | Copies `skill-name <args>` to clipboard                                            |
| Copy as slash command | `⌘/`     | Copies `/skill-name <args>`                                                        |
| Show detail           | `⌘D`     | Opens a detail view with full skill metadata                                       |
| Reset target agent    |          | Clears the manually selected paste target and returns to each skill's source agent |
| Open skill file       | `⌘O`     | Opens the SKILL.md file in your default editor                                     |
| Open preferences      | `⌘;`     | Opens extension preferences                                                        |

When a skill has a body, `Paste as Prompt` (list, detail, and argument form) and `Paste Filled Prompt`
(`⌘⇧V` in the argument form) recursively expand referenced skills into a self-contained prompt:
standalone `Use skill(s)` lines are replaced inline, while inline, list, and table references keep
their lines intact and append labeled `# Referenced skill:` sections at the bottom in breadth-first
order. Expansion recognizes backticked skill references introduced or followed by `skill`/`skills`
(`Use skill(s):`, `Use skills:` list blocks, ``skill `name` ``, and `` `name` skill ``) outside fenced
code blocks while leaving bare backticks untouched, substitutes arguments passed inside child
directives in both actions, deduplicates repeated invocations, and breaks cycles cleanly. `Paste
Filled Prompt` replaces `$ARGUMENTS` with all form values joined by spaces, and `$0`, `$1`, `$2`,
etc. with positional form values — **zero-based, so `$0` is the first field in the argument hint** —
before expanding referenced skills. Empty fields remain visible as placeholders like `<topic>` in the
pasted prompt. `Show Detail` (`⌘D`) keeps the verbatim unexpanded skill text.

# 🔵⋯ Argument Form

Skills with argument hints automatically show a guided form when you press `Enter`:

- `<arg>` cues a required value and `[arg]` an optional one; both show text fields, without enforcement
- `arg:[option1 | option2]` shows a dropdown with predefined options
- Top-level choices such as `commit | commit [message]` show a choice dropdown with conditional fields
- Other bare words show text fields in source order

See the canonical [argument hint grammar](docs/argument-hint-grammar.md) for authoring rules and
examples.

Skills can also provide `metadata["argument-help"]` for explanation that does not fit in the compact
argument hint. Ordinary prose stays in an `Argument help` row; canonical lookup tables resolve the
current selection into a short value immediately beneath the dropdown they explain. See the
[argument-help authoring contract](docs/argument-help.md) for the exact binding and source rules.

# 🔵⋯ Limitations

- Changing agent on the skill form doesn't persist to skill search view (when using ESC-go back)

# 🔵⋯ Preferences

| Setting                   | Default                    | Description                                                   |
| :------------------------ | :------------------------- | :------------------------------------------------------------ |
| Default Agent             | All                        | Agent source pre-selected when opening the command            |
| Argument Hint Key         | `argument-hint`            | Frontmatter key used for argument hints                       |
| Direct Exec Prefix        | `@!`                       | Prefix shown before direct-execution skills                   |
| Direct Execution Property | `disable-model-invocation` | Frontmatter property that identifies a direct execution skill |
| Project 1 Skills (Name)   | _(empty)_                  | Display name (shown in filter and tag)                        |
| _(Path)_                  | _(empty)_                  | Folder to scan for SKILL.md files                             |
| Project 2–5 …             | _(empty)_                  | Same Name (titled) + Path (untitled) pair                     |

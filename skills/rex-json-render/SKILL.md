---
name: rex-json-render
description: Render interactive terminal UIs, dashboards, tables, charts, and structured previews inside Rex panes using rex-json-render (@json-render/ink). Use when the user asks to render UI/dashboards/tables/charts in Rex or when a structured TUI pane is clearer than plain terminal text.
---

# Rendering UIs in Rex with `rex-json-render`

Use `rex-json-render` to display structured, interactive terminal UIs (`@json-render/ink`) inside a Rex split pane.
Do not use this skill for short, plain-text replies where normal chat output is clearer.

## Workflow

1. **Inspect available components when needed**:
   Run `rex-json-render --prompt` to get the exact `@json-render/ink` catalog schema (components such as `Box`, `Card`, `Tabs`, `Table`, `Metric`, `Sparkline`, `BarChart`, `ProgressBar`, `Callout`, `Timeline`, `Markdown`, `Select`, `EntryList`, `MultiSelect`, `TextInput`, `ConfirmInput`, and actions such as `setState`, `pushState`, `removeState`, `exit`, `log`).
   Use `EntryList` for a scrollable list whose entries take several lines or mix colours, grouped under headings; `Select` is enough for one plain label per option.
   `NO_COLOR` turns colours off, so never let a colour carry a meaning alone.
2. **Write the spec to a file**:
   Write either a single JSON `Spec` (`{"root": "...", "elements": {...}, "state": {...}}`) or a JSONL SpecStream (RFC 6902 JSON Patch lines) to a temporary file such as `/tmp/rex-ui-<name>.json`.
   Never include credentials, tokens, or secrets in rendered specs.
3. **Validate before opening**:
   Run `rex-json-render --check /tmp/rex-ui-<name>.json` and confirm it exits `0` with `"ok": true`.
4. **Open or update in a Rex pane**:
   - If running inside a Rex session (`$REX_SESSION` is set), open a split pane with watch mode:
     - Read-only / live dashboard (keep current focus):
       `rex split --label "json-render:<name>" --focus=false -- rex-json-render --watch /tmp/rex-ui-<name>.json`
     - Interactive form / selection (focus the new pane and optionally capture state):
       `rex split --label "json-render:<name>" -- rex-json-render --watch /tmp/rex-ui-<name>.json --state-out /tmp/rex-ui-<name>.state.json`
   - To update the rendered UI later, overwrite `/tmp/rex-ui-<name>.json` atomically (write to a temp file and `mv` into place) so `--watch` reloads cleanly without opening duplicate panes.
   - If not inside a Rex session, tell the user they can open the file in Rex with `ctrl+g>r` and entering `/tmp/rex-ui-<name>.json` (or run `rex-json-render --watch /tmp/rex-ui-<name>.json`).

# Tool wording — change what the model is told about a tool

## Overview

Every tool the model can call comes with a description and a list of fields (its parameters). **Tool wording** lets a project re-word all of them: a custom description for any tool, a custom name for any of its top-level fields, and a custom description for any of its top-level fields. It is for tuning how a model reads a tool — a shorter description, a field called `command` instead of `cmd`, or a clearer parameter hint — without changing what the tool does.

Wording is kept in **sets**. **Built-in** is the wording every tool ships with and can't be edited. A project can have up to 20 sets of its own. You create a set as a copy of Built-in, a copy of another set, or empty, then name it, edit it and compare it in one workspace card: a horizontal set deck picks the set, an **Edit / Compare** toggle switches between editing it and diffing it against Built-in or another set, and search and filter pills narrow the tool list. Each project makes one set, or Built-in, the default for its chats.

The model sees the re-worded tool. The app still runs the original one: when the model calls `shell` with `command`, mouaif maps it back to `cmd` before anything runs, is approved, or is shown on a card.

## Usage

Open **Settings → Project settings**, and under the tool list tap **Tool wording** (`#/settings/project/tool-overrides?projectDir=…`).

### Set deck

The **Wording sets** deck at the top of the page lists **Built-in** and all custom sets
as horizontal pills; the one you are looking at is highlighted:

- A green dot marks the set that is currently **Active for chats**.
- Each custom set pill shows a count badge of how many tools differ from Built-in.
- Tap **+ New set** to create a set (from Built-in, another set, or empty), or **Import** to paste/upload JSON.

### Editing a set & 1-tap duplication

Select any custom set in the deck to open its workspace card:

- **Set name** is editable inline; **Active** / **Make default** controls which set chats use (applied on Save).
- **Edit / Compare** segmented toggle switches between editing the set and comparing it.
- **Duplicate** clones the selected set in one tap (or **Copy to new set** on Built-in) and opens the copy immediately so you can iterate without a modal.
- **More** reveals **Copy JSON**, **Download**, and **Delete set**.
- Each tool row shows a 1-line preview of its effective description when collapsed.
- Inside a tool row, **Edit / vs Built-in** lets you toggle an inline word-level diff against Built-in right above the editor without leaving the row.
- Filter pills (**All**, **Changed**, **Unsaved**) and search narrow the tool list.

### Comparing

Switch a custom set's workspace card to **Compare**:

- **Compare against** picks Built-in or any other set as the left side.
- **⇄ Swap** flips the left and right sets; **Unified diff / Split view** switches between inline unified diff and side-by-side (stacked on mobile) columns.
- Inside any differing tool row, **Copy from “Left” to “Right”** copies that single tool's wording from the compared set into the selected set.

### Saving

Nothing is saved as you type. Creating, editing, renaming, deleting, importing and choosing the default all change a draft. Each tool you change is marked *unsaved*. A bar at the bottom of the page lists what Save would do (for example, *“Terse”: 2 tools · new set “Verbose” · default: “Terse”*), with **Save** and **Discard**:

- **Save** writes everything at once.
- **Discard** asks first, then goes back to what was last saved.
- **Revert unsaved** in a row undoes only that tool's unsaved changes in the set.
- Save stays off while a field name breaks the rules below, and the bar names the set.
- Leaving the page with unsaved changes asks you to confirm.

### Import & export

**Import** in the set deck opens a box in place of the workspace card:

1. Paste a set's JSON, or choose a `.json` file.
2. Optionally give it a name.
3. Tap **Import as new set**, review the draft, then tap **Save**. This adds a set without changing your other sets or the default for chats. To switch to it, choose **Make default** and save.

A named empty set such as `{ "name": "Inherited", "tools": {} }` imports with Built-in wording for every tool. A bare empty map or a file containing only unusable entries is rejected.

If the project settings cannot be loaded, the page shows an error instead of offering to save over your existing wording. Reload the page before editing.

**More → Copy JSON** and **Download** export the picked set:

```json
{
  "name": "Terse",
  "tools": {
    "shell": {
      "description": "Run a command",
      "fields": { "cmd": "command" },
      "fieldDescriptions": { "cmd": "POSIX shell command to run" }
    }
  }
}
```

Import also accepts three other shapes:

- a bare `{ "<tool>": { … } }` map
- an older project file (`{ "toolOverrides": { … } }`)
- a list of `{ "name", "description", "fields" }` entries

### Wording saved before sets

A project that had tool wording before sets existed opens with that wording as a set called **Custom**, already the default. It keeps applying exactly as before. The next Save stores it as a set.

## Rules

- Field names use letters, digits, `_` and `-`, start with a letter or `_`, and are at most 64 characters. A name the tool already uses, or one used for another renamed field, is refused (the page says so as you type).
- Descriptions are limited to 4000 characters.
- Only **top-level** fields are renamed. Tool names, permissions, grouping and nested fields are unchanged.
- A tool that is Off, or an MCP server that is not running, is not sent to the model, so its wording is kept but unused. Wording for a tool that is not in the project's list is kept on import.
- A tool a set doesn't include is sent with its built-in wording.
- A direct tool call from the composer is not re-worded.

For the module surface, storage and wiring, see the implementation notes that ship with the repository (`docs/agent/features/tool-overrides.md`).

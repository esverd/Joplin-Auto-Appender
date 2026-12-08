# Completed Mover Plugin Design

## Goals
- Provide a command (`completedMover.moveSelection`) that cuts the current editor selection (or fallback region) and prepends it to a configured “completed” note.
- Preserve cursor focus in the source note and keep the in-memory editor content aligned with the saved body.
- Offer flexible targeting: a global note ID or per-notebook destination mapping. Auto-create notebook-specific target notes when requested.
- Allow quick assignment of notebook targets from the Tools menu and the note list context menu.
- Optional niceties: prepend a templated header (with date formatting and source title), toggle Markdown task checkboxes, insert blank lines, and emit a toast notification summarising the move.

## Move Flow

1. The Tools command or its shortcut captures the selection. Markdown takes the live CodeMirror document and selection together, and supports the configured fallback for an empty selection. Rich Text uses Joplin's `selectedText` command.
2. Resolve the notebook or global destination, render the optional header, and save one block to the destination. Reject moves into the source note itself.
3. Recheck the source and selection, then remove the range through an editor transaction in Markdown or Joplin's `replaceSelection` command in Rich Text. Joplin saves the source and keeps the removal in its undo history.
4. For Rich Text, use the saved source change to recover formatting only if it agrees with the captured selection. Update the destination block only if its body still matches the initial write.

Undo in the source editor restores the original text and leaves the destination copy in place.

## Settings Schema
Section: `completedMover`

| Key | Type | Default | Notes |
| --- | --- | --- | --- |
| `globalTargetNoteId` | `string` | `""` | ID of the universal completed note. |
| `enablePerNotebookTargets` | `bool` | `true` | Switch between global vs per-notebook targets. |
| `autoCreateNotebookTargets` | `bool` | `true` | When true, create `Completed Items` note in notebook when missing. |
| `notebookTargetMap` | `string` (JSON) | `{}` | Serialised map `notebookId -> noteId`. Manipulated via helpers. |
| `headerEnabled` | `bool` | `true` | Controls header block injection. |
| `headerTemplate` | `string` | `"### {{date}} — from \"{{title}}\""` | Supports tokens `{{date}}`, `{{title}}`, `{{notebook}}`. |
| `dateFormat` | `string` | `"yyyy-MM-dd"` | Simple formatter interpreted by custom utility (subset of Unicode tokens). |
| `insertBlankLineAfterHeader` | `bool` | `true` | Adds a blank line between header and body snippet. |
| `fallbackBehavior` | `string` enum | `line` | `selection`, `line`, or `task`. |
| `markTasksComplete` | `bool` | `true` | When true, toggle `- [ ]` to `- [x]` when snippet contains Markdown tasks. |
| `showNotifications` | `bool` | `true` | Display toast / message report. |

Settings live under Preferences > Plugins thanks to `registerSection` + `registerSettings`.

## CodeMirror Bridge

The `completedMover.cmScript` content script responds to `completedMover.captureSelection` with the live document text and selection coordinates. `completedMover.removeSelection` takes that snapshot and a removal range. It checks that the document and selection still match before dispatching a single undoable transaction. Request IDs correlate the responses with their commands.

## Notebook Destinations

**Use this note as notebook destination** stores the selected note ID against its parent notebook and enables notebook routing. The command is available in Tools and the note list context menu. **Clear notebook destination** removes that mapping.

## Failed Moves

A destination write failure leaves the source intact. If the editor rejects the removal because the source changed, the plugin rolls back the destination write when its body still matches the plugin's write. If the editor status is unclear or the destination was edited, it keeps the saved copy to avoid losing text or overwriting unrelated edits.

## Verification in Joplin

Build with `npm run dist` and load `completed-mover/dist/` in an isolated Joplin profile. Check that a reverse single-line selection in Markdown and a multi-paragraph selection in Rich Text move only the selected text, respect the chosen notebook destination, and restore the source on Undo. In Keyboard Shortcuts, verify that **Move selection to completed note** is editable.

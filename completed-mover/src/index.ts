import joplin from 'api';
import {
  ContentScriptType,
  MenuItemLocation,
  ToastType,
} from 'api/types';
import {
  registerSettings,
  getNotebookTargetMap,
  setNotebookTarget,
  removeNotebookTarget,
  getGlobalTargetNoteId,
  setGlobalTargetNoteId,
  isPerNotebookEnabled,
  isAutoCreateEnabled,
  isHeaderEnabled,
  getHeaderTemplate,
  getDateFormat,
  insertBlankLineAfterHeader,
  getFallbackBehavior,
  shouldMarkTasksComplete,
  shouldShowNotifications,
  SettingKeys,
} from './settings';
import { EditorResponse, SelectionPayload } from './types';
import { extractSnippet, toggleTasksToComplete, composeInsertionBlock, prependToBody } from './utils/snippet';
import { renderHeader } from './utils/header';
import { verifiedRichTextRemoval } from './utils/richText';

const CM_SCRIPT_ID = 'completedMover.cmScript';
const COMMAND_MOVE = 'completedMover.moveSelection';
const COMMAND_SET_NOTEBOOK_TARGET = 'completedMover.setNotebookTarget';
const COMMAND_CLEAR_NOTEBOOK_TARGET = 'completedMover.clearNotebookTarget';
const COMMAND_SET_GLOBAL_TARGET = 'completedMover.setGlobalTarget';

const DEFAULT_CREATED_NOTE_TITLE = 'Completed Items';
const EDITOR_RESPONSE_TIMEOUT = 1000;
const DUPLICATE_TOAST_INTERVAL = 3500;

interface NoteEntity {
  id: string;
  title: string;
  body: string;
  parent_id?: string;
}

interface NotebookEntity {
  id: string;
  title: string;
}

const pendingEditorRequests = new Map<number, (response: EditorResponse) => void>();
let editorRequestId = 0;
let movingSelection = false;
let lastToastMessage = '';
let lastToastTimestamp = 0;

joplin.plugins.register({
  onStart: async () => {
    await registerSettings();
    await registerContentScript();
    await registerCommands();
    await registerMenus();
  },
});

async function registerContentScript(): Promise<void> {
  await joplin.contentScripts.register(
    ContentScriptType.CodeMirrorPlugin,
    CM_SCRIPT_ID,
    './contentScripts/moveSelection.js'
  );

  await joplin.contentScripts.onMessage(CM_SCRIPT_ID, (response: EditorResponse) => {
    pendingEditorRequests.get(response?.requestId)?.(response);
  });
}

async function registerCommands(): Promise<void> {
  await joplin.commands.register({
    name: COMMAND_MOVE,
    label: 'Move selection to completed note',
    execute: async () => {
      if (movingSelection) return;
      movingSelection = true;
      try {
        await moveSelectionToCompleted();
      } catch (error) {
        await notify(`Failed to move selection: ${(error as Error).message}`);
        console.error('Completed Mover error', error);
      } finally {
        movingSelection = false;
      }
    },
  });

  await joplin.commands.register({
    name: COMMAND_SET_NOTEBOOK_TARGET,
    label: 'Completed Mover: Use this note as notebook destination',
    execute: async (...args: any[]) => {
      await handleSetNotebookTarget(args);
    },
  });

  await joplin.commands.register({
    name: COMMAND_CLEAR_NOTEBOOK_TARGET,
    label: 'Completed Mover: Clear notebook destination',
    execute: async (...args: any[]) => {
      await handleClearNotebookTarget(args);
    },
  });

  await joplin.commands.register({
    name: COMMAND_SET_GLOBAL_TARGET,
    label: 'Completed Mover: Set this note as global destination',
    execute: async (...args: any[]) => {
      await handleSetGlobalTarget(args);
    },
  });
}

async function registerMenus(): Promise<void> {
  await joplin.views.menuItems.create('completedMover.moveSelection.menu', COMMAND_MOVE, MenuItemLocation.Tools, {
    accelerator: process.platform === 'darwin' ? 'Cmd+Option+M' : 'Ctrl+Alt+M',
  });
  await joplin.views.menuItems.create('completedMover.setNotebookTarget.tools', COMMAND_SET_NOTEBOOK_TARGET, MenuItemLocation.Tools);
  await joplin.views.menuItems.create('completedMover.setNotebookTarget.menu', COMMAND_SET_NOTEBOOK_TARGET, MenuItemLocation.NoteListContextMenu);
  await joplin.views.menuItems.create('completedMover.clearNotebookTarget.menu', COMMAND_CLEAR_NOTEBOOK_TARGET, MenuItemLocation.NoteListContextMenu);
  await joplin.views.menuItems.create('completedMover.setGlobalTarget.menu', COMMAND_SET_GLOBAL_TARGET, MenuItemLocation.NoteListContextMenu);
}

async function moveSelectionToCompleted(): Promise<void> {
  const source = await getActiveNote();
  if (!source) {
    await notify('No note is currently selected.');
    return;
  }

  const selection = await captureMarkdownSelection();
  const extraction = selection ? extractSnippet(selection.body, selection, await getFallbackBehavior()) : null;
  const capturedText = selection ? extraction?.snippet : await readSelectedText();
  if (!capturedText?.trim()) {
    await notify(selection
      ? 'Nothing to move. Select text or adjust the fallback setting.'
      : 'Select the text to move in the Rich Text editor. Line and task fallback are available in Markdown.');
    return;
  }

  const destination = await resolveDestination(source.parent_id ?? null);
  if (!destination) {
    await notify('No destination note configured. Set a notebook or global destination first.');
    return;
  }
  if (destination.id === source.id) {
    await notify('This note is the destination. Select text from a different note to move it here.');
    return;
  }

  const markTasksComplete = await shouldMarkTasksComplete();
  const header = await buildHeader(source, source.parent_id);
  const blankLine = await insertBlankLineAfterHeader();
  const previousDestinationBody = destination.body ?? '';
  const formatMove = (text: string) => {
    const { text: snippet, toggled } = markTasksComplete ? toggleTasksToComplete(text) : { text, toggled: 0 };
    return { body: prependToBody(composeInsertionBlock(header, snippet, blankLine), previousDestinationBody), toggled };
  };
  const initialMove = formatMove(capturedText);
  if (!await isActiveNote(source.id)) return;

  // Save the destination first so a write failure cannot remove the original.
  await persistNoteBody(destination, initialMove.body);
  let removed: boolean;
  let toggledCount = initialMove.toggled;
  try {
    if (selection && extraction) {
      const response = await requestEditor('completedMover.removeSelection', [
        selection, extraction.removalStart, extraction.removalEnd,
      ], source.id);
      if (response?.type !== 'removal') throw new Error('The Markdown editor did not confirm the removal.');
      removed = response.applied;
    } else {
      const richTextMove = await removeRichTextSelection(source.id, capturedText);
      removed = richTextMove !== null;
      if (richTextMove && !richTextMove.saved) {
        await notify(`Joplin did not confirm the source update. A copy of the selection is saved in "${destination.title}".`);
        return;
      }
      if (richTextMove?.markdown) {
        const formatted = formatMove(richTextMove.markdown);
        const current = formatted.body === initialMove.body ? null : await getNoteEntity(destination.id);
        if (current?.body === initialMove.body) {
          await persistNoteBody(current, formatted.body);
          toggledCount = formatted.toggled;
        }
      }
    }
  } catch (error) {
    // An editor request can fail after dispatch. Keep the destination copy
    // when we cannot tell whether the source changed.
    await notify(`${(error as Error).message} The captured text is saved in "${destination.title}".`);
    return;
  }

  if (!removed) {
    const current = await getNoteEntity(destination.id);
    if (current && current.body === initialMove.body) {
      await persistNoteBody(current, previousDestinationBody);
      await notify('The selection or note changed before it could be moved. Select the text and try again.');
    } else {
      await notify(`The selection changed. The source was left intact and a copy may remain in "${destination.title}".`);
    }
    return;
  }

  if (await shouldShowNotifications()) {
    const toggledText = toggledCount > 0 ? ` – marked ${toggledCount} task${toggledCount === 1 ? '' : 's'} complete` : '';
    await showToast(`Moved ${extraction?.fallbackApplied ?? 'selection'} to "${destination.title}"${toggledText}.`);
  }
}

async function handleSetNotebookTarget(args: any[]): Promise<void> {
  const noteId = await resolveNoteIdFromArgs(args);
  if (!noteId) {
    await notify('Select a note to use as the completed destination.');
    return;
  }

  const note = await getNoteEntity(noteId);
  if (!note || !note.parent_id) {
    await notify('Unable to determine the note or its parent notebook.');
    return;
  }

  await setNotebookTarget(note.parent_id, note.id);
  await joplin.settings.setValue(SettingKeys.EnablePerNotebookTargets, true);
  if (await shouldShowNotifications()) {
    await showToast(`Notebook destination set to "${note.title}".`);
  }
}

async function handleClearNotebookTarget(args: any[]): Promise<void> {
  const noteId = await resolveNoteIdFromArgs(args);
  const note = noteId ? await getNoteEntity(noteId) : await getActiveNote();
  if (!note || !note.parent_id) {
    await notify('Select a note belonging to the notebook you want to clear.');
    return;
  }

  const map = await getNotebookTargetMap();
  if (!map[note.parent_id]) {
    await notify('No completed destination is assigned to this notebook.');
    return;
  }

  await removeNotebookTarget(note.parent_id);
  if (await shouldShowNotifications()) {
    await showToast(`Cleared completed destination for notebook.`);
  }
}

async function handleSetGlobalTarget(args: any[]): Promise<void> {
  const noteId = await resolveNoteIdFromArgs(args);
  if (!noteId) {
    await notify('Select a note to use as the global completed destination.');
    return;
  }

  const note = await getNoteEntity(noteId);
  if (!note) {
    await notify('Unable to load the selected note.');
    return;
  }

  await setGlobalTargetNoteId(note.id);
  await joplin.settings.setValue(SettingKeys.EnablePerNotebookTargets, false);
  if (await shouldShowNotifications()) {
    await showToast(`Global completed destination set to "${note.title}".`);
  }
}

async function requestEditor(name: string, args: unknown[] = [], noteId?: string): Promise<EditorResponse | null> {
  if (noteId && !await isActiveNote(noteId)) {
    return { type: 'removal', requestId: 0, applied: false };
  }
  const requestId = ++editorRequestId;
  return new Promise((resolve, reject) => {
    const finish = (response: EditorResponse | null) => {
      pendingEditorRequests.delete(requestId);
      clearTimeout(timer);
      resolve(response);
    };
    const timer = setTimeout(() => finish(null), EDITOR_RESPONSE_TIMEOUT);
    pendingEditorRequests.set(requestId, finish);
    void joplin.commands.execute('editor.execCommand', { name, args: [requestId, ...args] }).catch((error) => {
      pendingEditorRequests.delete(requestId);
      clearTimeout(timer);
      reject(error);
    });
  });
}

async function captureMarkdownSelection(): Promise<SelectionPayload | null> {
  // TinyMCE does not load the CodeMirror content script.
  const response = await requestEditor('completedMover.captureSelection').catch(() => null);
  return response?.type === 'selection' ? response.selection : null;
}

async function isActiveNote(noteId: string): Promise<boolean> {
  return (await joplin.workspace.selectedNote())?.id === noteId;
}

async function readSelectedText(): Promise<string> {
  const selected = await joplin.commands.execute('selectedText');
  return typeof selected === 'string' ? selected : '';
}

async function removeRichTextSelection(noteId: string, expected: string): Promise<{ saved: boolean; markdown?: string } | null> {
  const before = await getNoteEntity(noteId);
  if (!before || !await isActiveNote(noteId) || await readSelectedText() !== expected || !await isActiveNote(noteId)) return null;
  // Joplin's replaceSelection notifies TinyMCE of the change and adds a native
  // undo step. An API write to the source note would bypass editor history.
  const result = await joplin.commands.execute('replaceSelection', '');
  if (result === false) throw new Error('The Rich Text editor could not remove the selection.');

  // TinyMCE's plain selectedText folds paragraph breaks into spaces. Read the
  // saved body only to recover formatting from the cut the editor already made.
  for (let attempt = 0; attempt < 25; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 150));
    const after = await getNoteEntity(noteId);
    if (!after) break;
    if (after.body !== before.body) {
      return { saved: true, markdown: verifiedRichTextRemoval(before.body, after.body, expected) };
    }
  }
  return { saved: false };
}

async function getNoteEntity(id: string): Promise<NoteEntity | null> {
  try {
    const note = await joplin.data.get(['notes', id], { fields: ['id', 'title', 'body', 'parent_id'] });
    return note as NoteEntity;
  } catch (error) {
    console.warn(`Completed Mover: unable to load note ${id}`, error);
    return null;
  }
}

async function getNotebookEntity(id: string): Promise<NotebookEntity | null> {
  try {
    const folder = await joplin.data.get(['folders', id], { fields: ['id', 'title'] });
    return folder as NotebookEntity;
  } catch (error) {
    console.warn(`Completed Mover: unable to load folder ${id}`, error);
    return null;
  }
}

async function resolveDestination(parentNotebookId: string | null): Promise<NoteEntity | null> {
  if (parentNotebookId && await isPerNotebookEnabled()) {
    const map = await getNotebookTargetMap();
    let candidateId = map[parentNotebookId];
    if (candidateId) {
      const note = await getNoteEntity(candidateId);
      if (note) return note;
      await removeNotebookTarget(parentNotebookId);
      candidateId = '';
    }

    if (!candidateId && await isAutoCreateEnabled()) {
      const created = await ensureNotebookTarget(parentNotebookId);
      if (created) {
        await setNotebookTarget(parentNotebookId, created.id);
        return created;
      }
    }
  }

  const globalId = await getGlobalTargetNoteId();
  if (!globalId) return null;
  return await getNoteEntity(globalId);
}

async function ensureNotebookTarget(notebookId: string): Promise<NoteEntity | null> {
  const existing = await listNotebookNotes(notebookId);
  const titles = new Set(existing.map((item) => item.title));
  let title = DEFAULT_CREATED_NOTE_TITLE;
  let suffix = 1;
  while (titles.has(title)) {
    suffix += 1;
    title = `${DEFAULT_CREATED_NOTE_TITLE} ${suffix}`;
  }

  try {
    const created = await joplin.data.post(['notes'], null, {
      parent_id: notebookId,
      title,
      body: '',
    });
    return await getNoteEntity(created.id);
  } catch (error) {
    console.warn('Completed Mover: failed to auto-create notebook destination', error);
    return null;
  }
}

async function listNotebookNotes(notebookId: string): Promise<Array<{ id: string; title: string }>> {
  try {
    const response = await joplin.data.get(['folders', notebookId, 'notes'], {
      fields: ['id', 'title'],
      order_by: 'title',
      limit: 100,
    });
    return Array.isArray(response.items) ? response.items : [];
  } catch (error) {
    console.warn('Completed Mover: unable to list notebook notes', error);
    return [];
  }
}

async function persistNoteBody(note: NoteEntity, body: string): Promise<void> {
  if (note.body === body) return;
  await joplin.data.put(['notes', note.id], null, { body });
  note.body = body;
}

async function buildHeader(sourceNote: NoteEntity, notebookId?: string | null): Promise<string | null> {
  if (!(await isHeaderEnabled())) return null;
  const template = await getHeaderTemplate();
  if (!template.trim()) return null;

  let notebookTitle: string | undefined;
  if (notebookId) {
    const notebook = await getNotebookEntity(notebookId);
    notebookTitle = notebook?.title;
  }

  return renderHeader({
    noteTitle: sourceNote.title ?? '',
    notebookTitle,
    template,
    dateFormat: await getDateFormat(),
  }).trim();
}

async function showToast(message: string, type: ToastType = ToastType.Info): Promise<void> {
  const now = Date.now();
  if (message === lastToastMessage && now - lastToastTimestamp < DUPLICATE_TOAST_INTERVAL) return;

  lastToastMessage = message;
  lastToastTimestamp = now;

  try {
    await joplin.views.dialogs.showToast({
      message,
      type,
      duration: 4000,
    });
  } catch (error) {
    console.warn('Completed Mover: unable to display toast notification.', error);
  }
}

async function notify(message: string): Promise<void> {
  await joplin.views.dialogs.showMessageBox(message);
}

async function resolveNoteIdFromArgs(args: any[]): Promise<string | null> {
  if (Array.isArray(args) && args.length) {
    const context = args[0];
    const noteIds = Array.isArray(context) ? context : context?.noteIds;
    if (typeof noteIds?.[0] === 'string') return noteIds[0];
  }

  const note = await getActiveNote();
  return note?.id ?? null;
}

async function getActiveNote(): Promise<NoteEntity | null> {
  const note = await joplin.workspace.selectedNote();
  if (!note) return null;
  return getNoteEntity(note.id);
}

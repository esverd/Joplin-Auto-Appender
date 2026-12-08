import type { ContentScriptContext, MarkdownEditorContentScriptModule } from 'api/types';
import type { EditorView } from '@codemirror/view';
import type { EditorResponse, SelectionPayload } from '../types';

export default (context: ContentScriptContext): MarkdownEditorContentScriptModule => ({
  plugin: (codeMirrorWrapper: any) => {
    const reply = (message: EditorResponse) => context.postMessage(message);

    codeMirrorWrapper.registerCommand('completedMover.captureSelection', (requestId: number) => {
      const editor: EditorView | undefined = codeMirrorWrapper.editor;
      if (!editor) return;
      const { anchor, head, from, to } = editor.state.selection.main;
      return reply({
        type: 'selection',
        requestId,
        selection: { body: editor.state.doc.toString(), anchor, head, from, to },
      });
    });

    codeMirrorWrapper.registerCommand('completedMover.removeSelection', (
      requestId: number, expected: SelectionPayload, from: number, to: number,
    ) => {
      const editor: EditorView | undefined = codeMirrorWrapper.editor;
      const state = editor?.state;
      const current = state?.selection.main;
      if (!state || !current || state.readOnly || current.anchor !== expected.anchor || current.head !== expected.head ||
        state.doc.toString() !== expected.body || from < 0 || to > state.doc.length || from >= to) {
        return reply({ type: 'removal', requestId, applied: false });
      }

      // This is a normal, undoable editor transaction. An explicit user event
      // gives the move its own history step instead of merging it with typing.
      editor.dispatch({
        changes: { from, to, insert: '' },
        selection: { anchor: from },
        scrollIntoView: true,
        userEvent: 'move.completedMover',
      });
      return reply({ type: 'removal', requestId, applied: true });
    });
  },
});

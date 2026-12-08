export interface SelectionPayload {
  body: string;
  from: number;
  to: number;
  anchor: number;
  head: number;
}

export type EditorResponse =
  | { type: 'selection'; requestId: number; selection: SelectionPayload }
  | { type: 'removal'; requestId: number; applied: boolean };

export type NotebookTargetMap = Record<string, string>;

export interface ExtractionResult {
  snippet: string;
  removalStart: number;
  removalEnd: number;
  fallbackApplied: 'selection' | 'line' | 'task';
}

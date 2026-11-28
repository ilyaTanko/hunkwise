import * as vscode from 'vscode';
import { StateManager } from './stateManager';
import { FileWatcher } from './fileWatcher';
import { ReviewPanel } from './reviewPanel';
import { acceptHunk, discardHunk, acceptFileByPath, discardFileByPath } from './commands';
import { computeHunks, hunkId, ParsedHunk } from './diffEngine';
import { computeHunkAnchors, findHunkAtLine, findAdjacentHunk, HunkAnchor } from './hunkAnchors';
import { log } from './log';

const CONTEXT_DEBOUNCE_MS = 100;

interface DocumentHunk {
  hunk: ParsedHunk;
  id: string;
  anchor: HunkAnchor;
}

/**
 * Pending hunks for a document under review, with their line anchors.
 * Always recomputed from the live buffer so anchors follow user edits.
 */
function getDocumentHunks(stateManager: StateManager, document: vscode.TextDocument): DocumentHunk[] {
  if (!stateManager.enabled || document.uri.scheme !== 'file') return [];
  const fileState = stateManager.getFile(document.uri.fsPath);
  if (!fileState || fileState.status !== 'reviewing') return [];

  const hunks = computeHunks(fileState.baseline, document.getText());
  const lastLineEmpty = document.lineAt(document.lineCount - 1).text.length === 0;
  const anchors = computeHunkAnchors(hunks, document.lineCount, lastLineEmpty);
  return hunks.map((hunk, i) => ({ hunk, id: hunkId(hunk), anchor: anchors[i] }));
}

export interface HunkActionHooks {
  onStateChanged: () => void;
  fireBaselineChange: (filePath: string) => void;
  closeStaleTabs: () => Promise<void>;
}

/** Accepts a Uri (editor context menu) or an fsPath string. */
function toFilePath(target: unknown): string | undefined {
  if (target instanceof vscode.Uri) return target.scheme === 'file' ? target.fsPath : undefined;
  if (typeof target === 'string' && target.length > 0) return target;
  return undefined;
}

function hunkAtCursor(stateManager: StateManager, editor: vscode.TextEditor): DocumentHunk | undefined {
  const hunks = getDocumentHunks(stateManager, editor.document);
  const i = findHunkAtLine(hunks.map(h => h.anchor), editor.selection.active.line);
  return i === -1 ? undefined : hunks[i];
}

function noHunkAtCursor(): void {
  vscode.window.setStatusBarMessage('hunkwise: no hunk at cursor', 3000);
}

/** Maintains the `hunkwise.hasHunks` context key for the active editor (gates keybindings/menus). */
export class HasHunksContext implements vscode.Disposable {
  private current: boolean | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(private stateManager: StateManager) {}

  update(): void {
    const editor = vscode.window.activeTextEditor;
    const value = !!editor && getDocumentHunks(this.stateManager, editor.document).length > 0;
    if (value === this.current) return;
    this.current = value;
    void vscode.commands.executeCommand('setContext', 'hunkwise.hasHunks', value);
  }

  /** Debounced update for typing. */
  scheduleUpdate(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => { this.timer = undefined; this.update(); }, CONTEXT_DEBOUNCE_MS);
  }

  dispose(): void {
    if (this.timer) clearTimeout(this.timer);
  }
}

/**
 * Keyboard / editor-context-menu hunk commands for the active editor: next and
 * previous hunk in the file, accept/discard the hunk at the cursor, accept or
 * discard every hunk in the file, and open the diff at the current hunk. They
 * work in normal editors and in the modified side of a hunkwise diff tab.
 */
export function registerHunkCommands(
  context: vscode.ExtensionContext,
  stateManager: StateManager,
  fileWatcher: FileWatcher,
  getReviewPanel: () => ReviewPanel | undefined,
  hooks: HunkActionHooks,
): void {
  const closeTabs = () => { void hooks.closeStaleTabs().catch(err => log(`closeStaleTabs: ${err}`)); };
  const afterAccept = (filePath: string) => { hooks.onStateChanged(); hooks.fireBaselineChange(filePath); closeTabs(); };
  const afterDiscard = () => { hooks.onStateChanged(); closeTabs(); };

  context.subscriptions.push(
    vscode.commands.registerCommand('hunkwise.nextHunk', () => revealAdjacent('next')),
    vscode.commands.registerCommand('hunkwise.prevHunk', () => revealAdjacent('prev')),
    vscode.commands.registerCommand('hunkwise.acceptHunkAtCursor', () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor) return;
      const filePath = editor.document.uri.fsPath;
      const hunk = hunkAtCursor(stateManager, editor);
      if (!hunk) { noHunkAtCursor(); return; }
      acceptHunk(stateManager, filePath, hunk.id, () => afterAccept(filePath), 'keyboard');
    }),
    vscode.commands.registerCommand('hunkwise.discardHunkAtCursor', async () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor) return;
      const hunk = hunkAtCursor(stateManager, editor);
      if (!hunk) { noHunkAtCursor(); return; }
      await discardHunk(stateManager, fileWatcher, editor.document.uri.fsPath, hunk.id, afterDiscard, 'keyboard');
    }),
    vscode.commands.registerCommand('hunkwise.openHunkDiff', async () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor) return;
      // Open at the hunk under the cursor, else at the file's first hunk
      const hunks = getDocumentHunks(stateManager, editor.document);
      const target = hunkAtCursor(stateManager, editor) ?? hunks[0];
      if (!target) return;
      await getReviewPanel()?.jumpToHunk(editor.document.uri.fsPath, target.id, true);
    }),
    // Context-menu invocations pass the editor's resource Uri.
    vscode.commands.registerCommand('hunkwise.acceptAllInFile', (target: unknown) => {
      const filePath = toFilePath(target) ?? toFilePath(vscode.window.activeTextEditor?.document.uri);
      if (!filePath) return;
      acceptFileByPath(stateManager, filePath, () => afterAccept(filePath));
    }),
    vscode.commands.registerCommand('hunkwise.discardAllInFile', async (target: unknown) => {
      const filePath = toFilePath(target) ?? toFilePath(vscode.window.activeTextEditor?.document.uri);
      if (!filePath) return;
      await discardFileByPath(stateManager, fileWatcher, filePath, afterDiscard);
    }),
  );

  function revealAdjacent(direction: 'next' | 'prev'): void {
    const editor = vscode.window.activeTextEditor;
    if (!editor) return;
    const hunks = getDocumentHunks(stateManager, editor.document);
    const i = findAdjacentHunk(hunks.map(h => h.anchor), editor.selection.active.line, direction);
    if (i === -1) return;
    const pos = new vscode.Position(hunks[i].anchor.span.start, 0);
    editor.selection = new vscode.Selection(pos, pos);
    editor.revealRange(new vscode.Range(pos, pos), vscode.TextEditorRevealType.InCenterIfOutsideViewport);
  }
}

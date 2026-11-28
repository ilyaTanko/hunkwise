import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import { execSync } from 'child_process';

export function getWorkspaceRoot(): string {
  const folders = vscode.workspace.workspaceFolders;
  if (!folders || folders.length === 0) throw new Error('No workspace folder');
  return folders[0].uri.fsPath;
}

export function hunkwiseGitEnv(root: string): NodeJS.ProcessEnv {
  return {
    ...process.env,
    GIT_DIR: path.join(root, '.vscode', 'hunkwise', 'git'),
    GIT_WORK_TREE: root,
    GIT_TERMINAL_PROMPT: '0',
  };
}

/**
 * Path of `filePath` relative to `root` in git's form (forward slashes), for
 * comparing with gitListTracked / passing to gitGetBaseline. path.relative
 * uses backslashes on Windows, which never match git's paths.
 */
export function gitRelPath(root: string, filePath: string): string {
  return path.relative(root, filePath).split(path.sep).join('/');
}

/**
 * Run a git command that writes hunkwise's index, retrying while the extension
 * itself holds index.lock. Tests that inject state right after Enable race the
 * extension's own queued writes (ignore syncs triggered by .gitignore events).
 */
export async function gitWriteWithRetry(
  command: string,
  options: { cwd: string; env: NodeJS.ProcessEnv; input?: string },
  timeoutMs = 10000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      execSync(command, { ...options, stdio: ['pipe', 'pipe', 'pipe'] });
      return;
    } catch (err: any) {
      const stderr = String(err?.stderr ?? err?.message ?? '');
      if (!stderr.includes('index.lock') || Date.now() > deadline) throw err;
      await sleep(100);
    }
  }
}

export function gitListTracked(root: string): string[] {
  try {
    const out = execSync('git -c core.quotepath=false ls-tree HEAD --name-only -r', {
      cwd: root,
      env: hunkwiseGitEnv(root),
      encoding: 'utf-8',
    });
    return out.split('\n').map(l => l.trim()).filter(Boolean);
  } catch {
    return [];
  }
}

export function gitGetBaseline(root: string, relPath: string): string | undefined {
  try {
    return execSync(`git show ":${relPath}"`, {
      cwd: root,
      env: hunkwiseGitEnv(root),
      encoding: 'utf-8',
    });
  } catch {
    return undefined;
  }
}

export async function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

export async function waitForCondition(fn: () => boolean, timeoutMs = 5000, intervalMs = 100): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (fn()) return;
    await sleep(intervalMs);
  }
  throw new Error('Condition not met within timeout');
}

export async function enableHunkwise(): Promise<void> {
  await vscode.commands.executeCommand('hunkwise.enable');
  const root = getWorkspaceRoot();
  const gitDir = path.join(root, '.vscode', 'hunkwise', 'git');
  await waitForCondition(() => fs.existsSync(gitDir));
  await sleep(200);
}

export async function disableHunkwise(): Promise<void> {
  await vscode.commands.executeCommand('hunkwise.disable');
  await sleep(100);
}

export function writeFileExternally(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf-8');
}

export async function writeFileViaVSCode(filePath: string, content: string): Promise<void> {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const uri = vscode.Uri.file(filePath);
  await vscode.workspace.fs.writeFile(uri, Buffer.from(content, 'utf-8'));
}

export async function renameFileViaVSCode(oldUri: vscode.Uri, newUri: vscode.Uri): Promise<void> {
  const edit = new vscode.WorkspaceEdit();
  edit.renameFile(oldUri, newUri);
  const success = await vscode.workspace.applyEdit(edit);
  if (!success) throw new Error(`Failed to rename ${oldUri.fsPath} → ${newUri.fsPath}`);
}

export async function deleteFileViaVSCode(uri: vscode.Uri): Promise<void> {
  const edit = new vscode.WorkspaceEdit();
  edit.deleteFile(uri);
  const success = await vscode.workspace.applyEdit(edit);
  if (!success) throw new Error(`Failed to delete ${uri.fsPath}`);
}

export function cleanWorkspace(): void {
  const root = getWorkspaceRoot();
  for (const entry of fs.readdirSync(root)) {
    if (entry === '.vscode' || entry === '.gitkeep') continue;
    fs.rmSync(path.join(root, entry), { recursive: true, force: true });
  }
  // Empty the hunkwise folder rather than removing it: the extension keeps an
  // fs.watch handle on it (settings.json watcher), and on Windows removing a
  // watched directory leaves it "delete pending", so recreating it fails with
  // EPERM until that handle closes.
  const hunkwiseDir = path.join(root, '.vscode', 'hunkwise');
  if (fs.existsSync(hunkwiseDir)) {
    for (const entry of fs.readdirSync(hunkwiseDir)) {
      forceRemove(path.join(hunkwiseDir, entry));
    }
  }
}

/**
 * rmSync that also works on Windows for git object/pack files, which git marks
 * read-only (fs.rmSync then fails with EPERM). Clears the read-only bit first.
 */
function forceRemove(target: string): void {
  if (process.platform === 'win32') {
    const clear = (p: string): void => {
      let st: fs.Stats;
      try { st = fs.lstatSync(p); } catch { return; }
      try { fs.chmodSync(p, 0o700); } catch { /* best effort */ }
      if (st.isDirectory()) {
        let entries: string[] = [];
        try { entries = fs.readdirSync(p); } catch { /* ignore */ }
        for (const e of entries) clear(path.join(p, e));
      }
    };
    clear(target);
  }
  fs.rmSync(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
}

export function getReviewPanel(): any {
  const ext = vscode.extensions.getExtension('molon.hunkwise');
  if (!ext || !ext.isActive) return undefined;
  const api = ext.exports;
  if (api && typeof api.getReviewPanel === 'function') {
    return api.getReviewPanel();
  }
  return undefined;
}

export function getStateManager(): any {
  const ext = vscode.extensions.getExtension('molon.hunkwise');
  if (!ext || !ext.isActive) return undefined;
  const api = ext.exports;
  if (api && typeof api.getStateManager === 'function') {
    return api.getStateManager();
  }
  return undefined;
}

export function getFileWatcher(): any {
  const ext = vscode.extensions.getExtension('molon.hunkwise');
  if (!ext || !ext.isActive) return undefined;
  const api = ext.exports;
  if (api && typeof api.getFileWatcher === 'function') {
    return api.getFileWatcher();
  }
  return undefined;
}

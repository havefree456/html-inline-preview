// @ts-check
'use strict';

const path = require('path');
const vscode = require('vscode');
const { PreviewServer, isInside, fileKey } = require('./previewServer');

const VIEW_TYPE = 'htmlInlinePreview.preview';
/** 停止輸入多久之後才更新預覽 */
const RELOAD_DELAY_MS = 300;

/** @typedef {import('./previewServer').Session} Session */

/**
 * @typedef {object} Preview
 * @property {vscode.TextDocument} document
 * @property {vscode.WebviewPanel} panel
 * @property {Session} session
 */

/** @param {vscode.ExtensionContext} context */
function activate(context) {
  const provider = new HtmlPreviewProvider(context.extensionUri);
  const command = (/** @type {string} */ name, /** @type {(...args: any[]) => unknown} */ run) =>
    vscode.commands.registerCommand(`htmlInlinePreview.${name}`, run);

  context.subscriptions.push(
    provider,
    vscode.window.registerCustomEditorProvider(VIEW_TYPE, provider, {
      supportsMultipleEditorsPerDocument: true,
      // 切到別的分頁再切回來時，保留網頁目前的狀態
      webviewOptions: { retainContextWhenHidden: true },
    }),
    command('openPreview', () => {
      const target = vscode.window.activeTextEditor?.document.uri;
      if (target) return reopenActiveEditor(target, VIEW_TYPE);
    }),
    command('openPreviewToSide', (/** @type {vscode.Uri | undefined} */ uri) => {
      const target = uri ?? vscode.window.activeTextEditor?.document.uri;
      if (target) return vscode.commands.executeCommand('vscode.openWith', target, VIEW_TYPE, vscode.ViewColumn.Beside);
    }),
    command('openSource', () => provider.withActive((p) => provider.openSource(p))),
    command('openSourceToSide', () => provider.withActive((p) => provider.openSourceToSide(p))),
    command('reload', () => provider.withActive((p) => p.panel.webview.postMessage({ type: 'reload' }))),
  );
}

/** @implements {vscode.CustomTextEditorProvider} */
class HtmlPreviewProvider {
  /** @param {vscode.Uri} extensionUri */
  constructor(extensionUri) {
    this.mediaUri = vscode.Uri.joinPath(extensionUri, 'media');
    /** @type {Set<Preview>} */
    this.previews = new Set();
    /** @type {Set<string>} */
    this.pendingChanges = new Set();
    /** @type {NodeJS.Timeout | undefined} */
    this.reloadTimer = undefined;

    this.server = new PreviewServer({
      getUnsavedText: (fsPath) => {
        const key = fileKey(fsPath);
        return vscode.workspace.textDocuments
          .find((d) => d.isDirty && d.uri.scheme === 'file' && fileKey(d.uri.fsPath) === key)
          ?.getText();
      },
      isTrusted: () => vscode.workspace.isTrusted,
    });

    this.subscriptions = [
      vscode.workspace.onDidChangeTextDocument((e) => {
        if (e.document.uri.scheme === 'file') this.fileChanged(e.document.uri);
      }),
      vscode.workspace.onDidGrantWorkspaceTrust(() => {
        for (const { panel } of this.previews) panel.webview.postMessage({ type: 'trusted' });
      }),
    ];
  }

  dispose() {
    clearTimeout(this.reloadTimer);
    this.subscriptions.forEach((s) => s.dispose());
    this.server.dispose();
  }

  /**
   * @param {vscode.TextDocument} document
   * @param {vscode.WebviewPanel} panel
   */
  async resolveCustomTextEditor(document, panel) {
    const folder = vscode.workspace.getWorkspaceFolder(document.uri);
    const root = folder?.uri.fsPath ?? path.dirname(document.uri.fsPath);
    const session = this.server.open(root, document.uri.fsPath);
    const preview = { document, panel, session };
    this.previews.add(preview);

    // 工作區內本來就有遞迴監看；工作區外只看同一層，避免監看整個家目錄之類的大資料夾
    const watcher = vscode.workspace.createFileSystemWatcher(
      new vscode.RelativePattern(vscode.Uri.file(root), folder ? '**/*' : '*'),
    );
    const onFile = (/** @type {vscode.Uri} */ uri) => this.fileChanged(uri);
    const subscriptions = [
      watcher,
      watcher.onDidChange(onFile),
      watcher.onDidCreate(onFile),
      watcher.onDidDelete(onFile),
      panel.webview.onDidReceiveMessage((message) => this.onMessage(preview, message)),
    ];
    panel.onDidDispose(() => {
      subscriptions.forEach((s) => s.dispose());
      this.server.close(session);
      this.previews.delete(preview);
    });

    const port = await this.server.start();
    // 在 WSL／SSH／容器中，這一步會建立 port 轉送並回傳本機可以連到的網址
    const external = await vscode.env.asExternalUri(vscode.Uri.parse(`http://127.0.0.1:${port}/`));
    const base = external.toString(true).replace(/\/$/, '');
    const entryPath = path.relative(root, document.uri.fsPath).split(path.sep).join('/');

    panel.webview.options = { enableScripts: true, enableForms: true, localResourceRoots: [this.mediaUri] };
    panel.webview.html = this.render(panel.webview, {
      origin: new URL(base).origin,
      url: `${base}/${session.token}/${entryPath.split('/').map(encodeURIComponent).join('/')}`,
      entryPath,
      token: session.token,
    });
  }

  /**
   * 收集一段時間內的變更，再只更新真的用到那些檔案、而且內容有變的預覽。
   * @param {vscode.Uri} uri
   */
  fileChanged(uri) {
    this.pendingChanges.add(uri.fsPath);
    // 只有預覽用到的檔案才重新計時，否則一直寫入的 log 之類的檔案會讓預覽永遠等不到更新
    const key = fileKey(uri.fsPath);
    const used = [...this.previews].some(({ session }) => session.served.has(key));
    if (this.reloadTimer && !used) return;
    clearTimeout(this.reloadTimer);
    this.reloadTimer = setTimeout(async () => {
      this.reloadTimer = undefined;
      const changed = [...this.pendingChanges];
      this.pendingChanges.clear();
      for (const { session, panel } of [...this.previews]) {
        const results = await Promise.all(changed.map((f) => this.server.hasChanged(session, f)));
        if (results.includes(true)) panel.webview.postMessage({ type: 'reload' });
      }
    }, RELOAD_DELAY_MS);
  }

  /** @param {(preview: Preview) => unknown} run */
  withActive(run) {
    const preview = [...this.previews].find((p) => p.panel.active);
    if (preview) return run(preview);
  }

  /**
   * @param {Preview} preview
   * @param {any} message
   */
  async onMessage(preview, message) {
    if (!this.previews.has(preview)) return;
    switch (message?.type) {
      case 'openSource':
        return this.openSource(preview, this.sourceUri(preview, message.path));
      case 'openSourceToSide':
        return this.openSourceToSide(preview, this.sourceUri(preview, message.path));
      case 'external':
        if (/^(https?|mailto|tel):/i.test(message.href)) {
          return vscode.env.openExternal(vscode.Uri.parse(message.href));
        }
        return;
      case 'dialog':
        if (message.kind === 'alert') {
          return vscode.window.showInformationMessage(`網頁訊息：${plainText(message.message)}`);
        }
        if (message.kind !== 'confirm' && message.kind !== 'prompt') return;
        return vscode.window.showWarningMessage(
          `網頁呼叫了 ${message.kind}()，內嵌預覽無法顯示這種對話框，已視為取消。內容：${plainText(message.message)}`,
        );
    }
  }

  /**
   * 使用者在預覽中點連結到別的頁面後，要打開的是「目前看到的」那個檔案。
   * @param {Preview} preview
   * @param {unknown} rel
   */
  sourceUri({ document, session }, rel) {
    if (typeof rel !== 'string') return document.uri;
    const fsPath = path.resolve(session.root, rel);
    if (!isInside(session.root, fsPath) || fileKey(fsPath) === fileKey(document.uri.fsPath)) return document.uri;
    return vscode.Uri.file(fsPath);
  }

  /** @param {Preview} preview */
  async openSource(preview, uri = preview.document.uri) {
    const { document, panel } = preview;
    if (uri !== document.uri) {
      return vscode.commands.executeCommand('vscode.openWith', uri, 'default', panel.viewColumn);
    }
    if (!panel.active) panel.reveal();
    return reopenActiveEditor(uri, 'default');
  }

  /** @param {Preview} preview */
  openSourceToSide({ document }, uri = document.uri) {
    const opened = vscode.window.visibleTextEditors.find((e) => e.document.uri.toString() === uri.toString());
    return vscode.commands.executeCommand('vscode.openWith', uri, 'default', opened?.viewColumn ?? vscode.ViewColumn.Beside);
  }

  /**
   * @param {vscode.Webview} webview
   * @param {{ origin: string, url: string, entryPath: string, token: string }} page
   */
  render(webview, { origin, url, entryPath, token }) {
    const media = (/** @type {string} */ name) => webview.asWebviewUri(vscode.Uri.joinPath(this.mediaUri, name));
    const csp = [
      `default-src 'none'`,
      `frame-src ${origin}`,
      `style-src ${webview.cspSource}`,
      `script-src ${webview.cspSource}`,
    ].join('; ');
    return `<!DOCTYPE html>
<html lang="zh-Hant">
<head>
  <meta charset="UTF-8">
  <meta http-equiv="Content-Security-Policy" content="${csp}">
  <link rel="stylesheet" href="${media('toolbar.css')}">
  <title>HTML 預覽</title>
</head>
<body data-entry-url="${escapeAttr(url)}" data-entry-path="${escapeAttr(entryPath)}" data-token="${token}">
  <div class="bar" role="toolbar" aria-label="預覽控制列">
    <button id="reload" title="重新整理" aria-label="重新整理">
      <svg viewBox="0 0 16 16"><path d="M13.5 8a5.5 5.5 0 1 1-1.7-4M12.2 1.5v2.9H9.3"/></svg>
    </button>
    <button id="home" title="回到原本的頁面" aria-label="回到原本的頁面" hidden>
      <svg viewBox="0 0 16 16"><path d="M7 3.5 2.5 8 7 12.5M2.5 8h11"/></svg>
    </button>
    <span id="path"></span>
    <span id="restricted" title="信任此工作區後才會執行網頁內的 JavaScript"${vscode.workspace.isTrusted ? ' hidden' : ''}>受限模式：未執行 JavaScript</span>
    <button id="sourceBeside" title="在側邊開啟文字編輯器，邊改邊看" aria-label="並排編輯">
      <svg viewBox="0 0 16 16"><rect x="2" y="2.5" width="12" height="11" rx="1"/><path d="M8 2.5v11"/></svg>
      <span>並排編輯</span>
    </button>
    <button id="source" class="primary" title="切換為文字編輯器（Ctrl+Shift+V）">
      <svg viewBox="0 0 16 16"><path d="M5 4 1.5 8 5 12M11 4l3.5 4-3.5 4"/></svg>
      <span>文字編輯器</span>
    </button>
  </div>
  <iframe id="page" title="網頁預覽" allow="autoplay; clipboard-read; clipboard-write; fullscreen"></iframe>
  <script src="${media('toolbar.js')}"></script>
</body>
</html>`;
  }
}

/**
 * 在原分頁就地切換編輯器，未儲存的修改會保留。
 * @param {vscode.Uri} uri
 * @param {string} viewType
 */
async function reopenActiveEditor(uri, viewType) {
  const { activeTab, viewColumn } = vscode.window.tabGroups.activeTabGroup;
  try {
    await vscode.commands.executeCommand('reopenActiveEditorWith', viewType);
  } catch {
    // 較舊的 VS Code 沒有這個指令：在同一欄開新的，再關掉舊的
    await vscode.commands.executeCommand('vscode.openWith', uri, viewType, viewColumn);
    const stale = vscode.window.tabGroups.all.flatMap((g) => g.tabs).find((t) => t === activeTab && !t.isActive);
    if (stale) await vscode.window.tabGroups.close(stale);
  }
}

/**
 * VS Code 通知會把 [文字](command:…) 變成可以執行指令的連結，所以顯示網頁提供的文字前要先拆開。
 * @param {unknown} value
 */
function plainText(value) {
  return String(value).replaceAll('](', '] (');
}

/** @param {string} value */
function escapeAttr(value) {
  return value.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);
}

module.exports = { activate };

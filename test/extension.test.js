'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const Module = require('module');
const os = require('os');
const path = require('path');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const disposable = () => ({ dispose() {} });
const fileUri = (fsPath) => ({ fsPath, scheme: 'file', toString: () => `file://${fsPath}` });

/** 用假的 vscode 模組啟動 extension，並開啟一個預覽 */
async function setup(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'html-preview-ext-'));
  const entry = path.join(root, 'index.html');
  fs.writeFileSync(entry, 'old');

  const notices = [];
  const posted = [];
  let provider;
  let fileChanged;
  let receive;
  const vscode = {
    Uri: { file: fileUri, parse: (s) => ({ toString: () => s }), joinPath: (uri, ...p) => fileUri(path.join(uri.fsPath, ...p)) },
    RelativePattern: class {},
    env: { asExternalUri: async (uri) => uri },
    commands: { registerCommand: disposable },
    window: {
      registerCustomEditorProvider: (_, p) => { provider = p; return disposable(); },
      showInformationMessage: (text) => notices.push(text),
      showWarningMessage: (text) => notices.push(text),
    },
    workspace: {
      isTrusted: true,
      textDocuments: [],
      getWorkspaceFolder: () => ({ uri: fileUri(root) }),
      onDidChangeTextDocument: disposable,
      onDidGrantWorkspaceTrust: disposable,
      createFileSystemWatcher: () => ({
        ...disposable(),
        onDidChange: (run) => { fileChanged = (name) => run(fileUri(path.join(root, name))); return disposable(); },
        onDidCreate: disposable,
        onDidDelete: disposable,
      }),
    },
  };
  const load = Module._load;
  Module._load = function (request, ...rest) {
    return request === 'vscode' ? vscode : load.call(this, request, ...rest);
  };
  t.after(() => {
    Module._load = load;
    provider.dispose();
    fs.rmSync(root, { recursive: true, force: true });
  });
  delete require.cache[require.resolve('../src/extension')];
  require('../src/extension').activate({ extensionUri: fileUri(path.join(__dirname, '..')), subscriptions: [] });

  const webview = {
    html: '',
    cspSource: 'x',
    asWebviewUri: (uri) => uri,
    postMessage: (message) => posted.push(message.type),
    onDidReceiveMessage: (run) => { receive = run; return disposable(); },
  };
  await provider.resolveCustomTextEditor({ uri: fileUri(entry) }, { webview, onDidDispose: disposable });
  await (await fetch(/data-entry-url="([^"]+)"/.exec(webview.html)[1])).text();
  return { entry, fileChanged, notices, posted, receive };
}

test('無關的檔案一直變動時，預覽仍會更新', async (t) => {
  const { entry, fileChanged, posted } = await setup(t);
  const noise = setInterval(() => fileChanged('app.log'), 50);
  t.after(() => clearInterval(noise));
  await sleep(400);
  assert.deepEqual(posted, []);
  fs.writeFileSync(entry, 'new');
  fileChanged('index.html');
  await sleep(800);
  assert.deepEqual(posted, ['reload']);
});

test('連續修改同一個檔案時，停下來之後只更新一次', async (t) => {
  const { entry, fileChanged, posted } = await setup(t);
  for (let i = 0; i < 6; i++) {
    fs.writeFileSync(entry, `new ${i}`);
    fileChanged('index.html');
    await sleep(100);
  }
  assert.deepEqual(posted, []);
  await sleep(600);
  assert.deepEqual(posted, ['reload']);
});

test('網頁對話框的文字不會變成通知裡的連結', async (t) => {
  const { notices, receive } = await setup(t);
  const link = '[點我](command:workbench.action.tasks.build)';
  for (const kind of ['alert', 'confirm', 'prompt']) await receive({ type: 'dialog', kind, message: link });
  assert.equal(notices.length, 3);
  for (const text of notices) {
    assert.match(text, /點我/);
    assert.doesNotMatch(text, /\]\(/);
  }
  await receive({ type: 'dialog', kind: link, message: 'x' });
  assert.equal(notices.length, 3);
  await receive({ type: 'dialog', kind: 'alert', message: '一般訊息 [1] (2)' });
  assert.equal(notices.at(-1), '網頁訊息：一般訊息 [1] (2)');
});

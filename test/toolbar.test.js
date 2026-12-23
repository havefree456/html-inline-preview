'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const SOURCE = fs.readFileSync(path.join(__dirname, '..', 'media', 'toolbar.js'), 'utf8');

/** 在假的 DOM 中執行控制列腳本，回傳網頁送出按鍵訊息後 VS Code 會收到的東西 */
function setup() {
  const elements = {};
  const listeners = {};
  const forwarded = [];
  const posted = [];
  const element = () => ({ addEventListener() {}, contentWindow: { postMessage() {} } });
  const window = {
    addEventListener: (type, run) => { (listeners[type] ??= []).push(run); },
    dispatchEvent: (event) => forwarded.push({ ...event }),
  };
  vm.runInNewContext(SOURCE, {
    window,
    document: {
      getElementById: (id) => (elements[id] ??= element()),
      body: { dataset: { entryUrl: 'http://x/t/index.html', entryPath: 'index.html', token: 't' } },
    },
    acquireVsCodeApi: () => ({ postMessage: (message) => posted.push(message.type) }),
    KeyboardEvent: class {
      constructor(type, init) { Object.assign(this, { type }, init); }
    },
  });
  const press = (init) => {
    forwarded.length = 0;
    for (const run of listeners.message) run({ source: elements.page.contentWindow, data: { type: 'key', init } });
    return [...forwarded];
  };
  return { press, posted };
}

test('轉送白名單內的快捷鍵', () => {
  const { press, posted } = setup();
  const event = { type: 'keydown', ctrlKey: false, metaKey: false, shiftKey: false };
  assert.deepEqual(press({ code: 'F1', keyCode: 112 }), [{ ...event, code: 'F1', keyCode: 112 }]);
  assert.deepEqual(press({ code: 'KeyW', keyCode: 87, ctrlKey: true }), [{ ...event, code: 'KeyW', keyCode: 87, ctrlKey: true }]);
  assert.deepEqual(press({ code: 'KeyP', keyCode: 80, metaKey: true, shiftKey: true }), [{ ...event, code: 'KeyP', keyCode: 80, metaKey: true, shiftKey: true }]);
  for (const [code, keyCode] of [['Digit1', 49], ['Digit9', 57], ['Tab', 9], ['PageUp', 33], ['PageDown', 34], ['Backquote', 192], ['Backslash', 220]]) {
    assert.deepEqual(press({ code, keyCode, ctrlKey: true }), [{ ...event, code, keyCode, ctrlKey: true }]);
  }
  assert.deepEqual(press({ code: 'KeyV', keyCode: 86, ctrlKey: true, shiftKey: true }), []);
  assert.deepEqual(posted, ['openSource']);
});

test('網頁不能用偽造的按鍵觸發白名單以外的指令', () => {
  const { press } = setup();
  for (const init of [
    { code: 'KeyB', keyCode: 66, ctrlKey: true, shiftKey: true },
    // Windows 的 VS Code 只看 keyCode：這其實是執行建置工作的 Ctrl+Shift+B
    { code: 'KeyE', keyCode: 66, ctrlKey: true, shiftKey: true },
    { code: 'KeyB', keyCode: 116, ctrlKey: true },
    { code: 'KeyE' , ctrlKey: true, shiftKey: true },
    // 把修飾鍵混進 code 裡
    { code: 'shift+KeyE', keyCode: 69, ctrlKey: true },
    { code: 'mod+KeyW', keyCode: 87 },
    { code: 'KeyW', keyCode: 87, ctrlKey: true, metaKey: true },
    { code: 'KeyW', keyCode: 87, ctrlKey: true, altKey: true },
    {}, undefined,
  ]) assert.deepEqual(press(init), [], JSON.stringify(init));
});

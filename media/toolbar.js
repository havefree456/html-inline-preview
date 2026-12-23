// 控制列本身的邏輯（執行在 webview 內，跟被預覽的網頁不同來源）。
(() => {
  'use strict';

  const vscode = acquireVsCodeApi();
  const frame = /** @type {HTMLIFrameElement} */ (document.getElementById('page'));
  const pathLabel = document.getElementById('path');
  const homeButton = document.getElementById('home');
  const { entryUrl, entryPath, token } = document.body.dataset;

  /**
   * 網頁內容不一定可信，而且可以偽造訊息，所以只轉送單純操作介面的快捷鍵，
   * 不讓網頁有機會觸發執行工作、偵錯之類的指令。
   *
   * VS Code 在 Windows 看 keyCode，在 Linux／macOS 主要看 code，所以兩者都要符合才轉送。
   */
  const KEY_CODES = { F1: 112, Tab: 9, PageUp: 33, PageDown: 34, Backquote: 192, Backslash: 220 };
  const FORWARDED_KEYS = new Map([
    'F1', 'mod+KeyP', 'mod+shift+KeyP', 'mod+KeyW', 'mod+KeyS', 'mod+KeyB', 'mod+KeyJ', 'mod+Backquote', 'mod+Backslash',
    'mod+Tab', 'mod+shift+Tab', 'mod+PageUp', 'mod+PageDown', 'mod+shift+KeyT',
    'mod+shift+KeyE', 'mod+shift+KeyF', 'mod+shift+KeyG', 'mod+shift+KeyX',
    ...Array.from({ length: 9 }, (_, i) => `mod+Digit${i + 1}`),
  ].map((name) => {
    const code = name.split('+').pop();
    // KeyA～KeyZ、Digit1～Digit9 的 keyCode 就是最後一個字元的字元碼
    return [name, { code, keyCode: KEY_CODES[code] ?? code.charCodeAt(code.length - 1) }];
  }));

  const keyName = (e) => [(e.ctrlKey || e.metaKey) && 'mod', e.altKey && 'alt', e.shiftKey && 'shift', e.code].filter(Boolean).join('+');

  /** 目前顯示的檔案（相對於 root）；頁面沒有回報時為 undefined */
  let currentPath = entryPath;
  let reported = false;
  let canMessagePage = false;

  function show(path, suffix = '') {
    currentPath = path;
    pathLabel.textContent = path + suffix;
    pathLabel.title = path + suffix;
    homeButton.hidden = path === entryPath;
  }

  function goHome() {
    canMessagePage = false;
    show(entryPath);
    frame.src = entryUrl;
  }

  function reload() {
    // 由頁面自己重新載入才能保留捲動位置；聯絡不到頁面時才整個重開
    if (canMessagePage) frame.contentWindow.postMessage({ type: 'htmlPreview.reload' }, '*');
    else goHome();
  }

  function openSource() {
    vscode.postMessage({ type: 'openSource', path: currentPath });
  }

  /** 事件內容一律由白名單產生，不直接沿用網頁傳來的物件。 */
  function forwardKey(init) {
    const key = FORWARDED_KEYS.get(keyName(init));
    if (!key || init.code !== key.code || init.keyCode !== key.keyCode) return;
    if (init.ctrlKey && init.metaKey) return;
    window.dispatchEvent(new KeyboardEvent('keydown', {
      ...key, ctrlKey: !!init.ctrlKey, metaKey: !!init.metaKey, shiftKey: !!init.shiftKey,
    }));
  }

  function onPageMessage(message) {
    switch (message?.type) {
      case 'ready': {
        reported = true;
        canMessagePage = true;
        const marker = `/${token}/`;
        const at = String(message.path).indexOf(marker);
        if (at < 0) return;
        let path = message.path.slice(at + marker.length);
        try {
          path = decodeURIComponent(path);
        } catch { /* 保留原樣 */ }
        if (path === '' || path.endsWith('/')) path += 'index.html';
        show(path, String(message.suffix ?? ''));
        break;
      }
      case 'key': {
        const init = message.init ?? {};
        if (keyName(init) === 'mod+shift+KeyV') openSource();
        else forwardKey(init);
        break;
      }
      case 'external':
      case 'dialog':
        vscode.postMessage(message);
        break;
    }
  }

  window.addEventListener('message', (e) => {
    if (e.source === frame.contentWindow) onPageMessage(e.data);
    else if (e.data?.type === 'reload') reload();
    else if (e.data?.type === 'trusted') {
      document.getElementById('restricted').hidden = true;
      reload();
    }
  });

  frame.addEventListener('load', () => {
    // 圖片、PDF 之類的頁面沒有注入腳本，不會回報
    canMessagePage = reported;
    reported = false;
  });

  document.getElementById('reload').addEventListener('click', reload);
  homeButton.addEventListener('click', goHome);
  document.getElementById('source').addEventListener('click', openSource);
  document.getElementById('sourceBeside').addEventListener('click', () => vscode.postMessage({ type: 'openSourceToSide', path: currentPath }));

  // 焦點在控制列時：含 V 的組合鍵會被 webview 當成貼上而攔下，所以自己處理
  window.addEventListener('keydown', (e) => {
    if (e.isTrusted && keyName(e) === 'mod+shift+KeyV') openSource();
  });

  show(entryPath);
  frame.src = entryUrl;
})();

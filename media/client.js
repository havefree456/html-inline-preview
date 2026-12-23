// 由預覽伺服器注入到每個 HTML 頁面最前面，負責跟外層控制列溝通。
(() => {
  'use strict';

  // 頁面自己的 <iframe>／<frame> 也會載入這支腳本，訊息統一交給最外層那一頁轉送。
  let outer = null;
  try {
    outer = window.parent !== window ? window.parent.__htmlPreview ?? null : null;
  } catch { /* 跨來源：上一層就是控制列 */ }

  const page = outer ?? {
    window,
    post: (message) => window.parent.postMessage(message, '*'),
  };
  Object.defineProperty(window, '__htmlPreview', { value: page });

  if (!outer) {
    const report = () => page.post({ type: 'ready', path: location.pathname, suffix: location.search + location.hash });
    report();
    window.addEventListener('hashchange', report);
    window.addEventListener('pageshow', (e) => e.persisted && report());
    window.addEventListener('message', (e) => {
      if (e.source === window.parent && e.data?.type === 'htmlPreview.reload') location.reload();
    });
  }

  // 焦點在網頁裡時 VS Code 收不到按鍵，轉給控制列處理（只有白名單內的快捷鍵會再往外送）。
  window.addEventListener('keydown', (e) => {
    if (!e.isTrusted || e.defaultPrevented || e.isComposing) return;
    if (e.key === 'F5') {
      e.preventDefault();
      page.window.location.reload();
      return;
    }
    if (!e.ctrlKey && !e.metaKey && !/^F\d+$/.test(e.key)) return;
    // 避免瀏覽器自己的列印、儲存、尋找等行為跟 VS Code 同時觸發
    if ('fpsw'.includes(e.key.toLowerCase())) e.preventDefault();
    page.post({
      type: 'key',
      init: {
        key: e.key, code: e.code, keyCode: e.keyCode,
        shiftKey: e.shiftKey, altKey: e.altKey, ctrlKey: e.ctrlKey, metaKey: e.metaKey,
      },
    });
  });

  // webview 不允許彈出視窗：站內連結改在同一個預覽中開啟，外部網址交給系統瀏覽器。
  const go = (href, target) => {
    let url;
    try {
      url = new URL(href, document.baseURI);
    } catch {
      return false;
    }
    if (url.protocol === 'javascript:' || url.protocol === 'blob:' || url.protocol === 'data:') return false;
    if (url.origin !== location.origin) {
      page.post({ type: 'external', href: url.href });
      return true;
    }
    if (!target || target === '_self' || (target === '_parent' && outer)) return false;
    try {
      if (page.window.frames[target]) return false;
    } catch { /* 不是可用的 frame 名稱 */ }
    page.window.location.href = url.href;
    return true;
  };

  window.addEventListener('click', (e) => {
    if (e.defaultPrevented) return;
    const link = e.composedPath().find((n) => n instanceof Element && n.matches('a[href], area[href]'));
    if (!link || link.hasAttribute('download')) return;
    if (go(link.getAttribute('href'), link.getAttribute('target'))) e.preventDefault();
  });

  window.open = (href, target) => {
    if (href) go(String(href), target || '_blank');
    return null;
  };

  // webview 會直接忽略這些對話框，改用 VS Code 通知顯示，避免看起來像「沒反應」。
  window.alert = (message) => page.post({ type: 'dialog', kind: 'alert', message: String(message ?? '') });
  window.confirm = (message) => {
    page.post({ type: 'dialog', kind: 'confirm', message: String(message ?? '') });
    return false;
  };
  window.prompt = (message) => {
    page.post({ type: 'dialog', kind: 'prompt', message: String(message ?? '') });
    return null;
  };
})();

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { PreviewServer } = require('../src/previewServer');

/** 建立暫存網站並啟動伺服器 */
async function setup(t, files, { entry = 'index.html', trusted = true, unsaved = {} } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'html-preview-'));
  for (const [name, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    fs.writeFileSync(path.join(root, name), content);
  }
  const server = new PreviewServer({
    getUnsavedText: (p) => unsaved[path.relative(root, p)],
    isTrusted: () => trusted,
  });
  const port = await server.start();
  const session = server.open(root, path.join(root, entry));
  t.after(() => {
    server.dispose();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const origin = `http://127.0.0.1:${port}`;
  const get = (rel, init) => fetch(`${origin}/${session.token}/${rel}`, init);
  return { root, server, session, origin, get, unsaved };
}

const TAG = /<script src="[./]*__html_preview__\/client\.js"><\/script>/;

test('在 <head> 之後注入腳本，doctype 維持在最前面', async (t) => {
  const { get } = await setup(t, {
    'index.html': '<!-- 註解 <head> --><!DOCTYPE html>\n<html lang="zh" data-x="a>b">\n<head>\n<title>嗨</title></head><body></body></html>',
    'bare.html': '<p>hi</p>',
    'header.html': '<!doctype html><header>hi</header>',
    'sub/deep/a.html': '<p>deep</p>',
  });
  const res = await get('index.html');
  assert.equal(res.headers.get('content-type'), 'text/html; charset=utf-8');
  const html = await res.text();
  assert.match(html, new RegExp(`^<!-- 註解 <head> --><!DOCTYPE html>\\n<html lang="zh" data-x="a>b">\\n<head>${TAG.source}\\n<title>嗨`));
  assert.match(await (await get('bare.html')).text(), new RegExp(`^${TAG.source}<p>hi`));
  assert.match(await (await get('header.html')).text(), new RegExp(`^<!doctype html>${TAG.source}<header>hi`));

  const deep = await (await get('sub/deep/a.html')).text();
  const src = /src="([^"]+)"/.exec(deep)[1];
  const client = await fetch(new URL(src, (await get('sub/deep/a.html')).url));
  assert.equal(client.status, 200);
});

test('未儲存的內容優先於磁碟內容', async (t) => {
  const { get, unsaved, server, session, root } = await setup(t, { 'index.html': 'old' });
  assert.match(await (await get('index.html')).text(), /old$/);
  const file = path.join(root, 'index.html');
  assert.equal(await server.hasChanged(session, file), false);
  unsaved['index.html'] = '新內容';
  assert.equal(await server.hasChanged(session, file), true);
  assert.match(await (await get('index.html')).text(), /新內容$/);
  // 存檔後內容相同，不需要再更新一次
  fs.writeFileSync(file, '新內容');
  delete unsaved['index.html'];
  assert.equal(await server.hasChanged(session, file), false);
});

test('只關心這個預覽用到的檔案，包含原本不存在的', async (t) => {
  const { get, server, session, root } = await setup(t, { 'index.html': 'x', 'other.css': 'a{}' });
  await get('index.html');
  fs.writeFileSync(path.join(root, 'other.css'), 'b{}');
  assert.equal(await server.hasChanged(session, path.join(root, 'other.css')), false);
  assert.equal((await get('late.css')).status, 404);
  fs.writeFileSync(path.join(root, 'late.css'), 'c{}');
  assert.equal(await server.hasChanged(session, path.join(root, 'late.css')), true);
});

test('Big5 與 UTF-16 網頁不會變成亂碼', async (t) => {
  const big5 = Buffer.concat([Buffer.from('<meta charset="big5"><p>'), Buffer.from([0xa4, 0xa4, 0xa4, 0xe5]), Buffer.from('</p>')]);
  const { get } = await setup(t, { 'index.html': big5, 'u16.html': Buffer.from('\ufeff<!doctype html><p>中文', 'utf16le') });
  const res = await get('index.html');
  assert.equal(res.headers.get('content-type'), 'text/html; charset=big5');
  assert.match(new TextDecoder('big5').decode(await res.arrayBuffer()), /<p>中文<\/p>/);
  assert.match(await (await get('u16.html')).text(), new RegExp(`^<!doctype html>${TAG.source}<p>中文`));
});

test('「/」開頭的路徑會從網頁所在資料夾往上找', async (t) => {
  const { origin, session } = await setup(t, {
    'dist/index.html': 'x', 'dist/assets/app.js': 'dist', 'assets/app.js': 'root', 'only-root.css': 'r',
  }, { entry: 'dist/index.html' });
  const headers = { referer: `${origin}/${session.token}/dist/index.html` };
  assert.equal(await (await fetch(`${origin}/assets/app.js`, { headers })).text(), 'dist');
  assert.equal(await (await fetch(`${origin}/only-root.css`, { headers })).text(), 'r');
  assert.equal((await fetch(`${origin}/assets/app.js`)).status, 404);
});

test('子頁面連到「/」會回到有 index.html 的上層', async (t) => {
  const { origin, session } = await setup(t, {
    'dist/index.html': 'home', 'dist/pages/about.html': 'x', 'dist/docs/index.html': 'docs',
  }, { entry: 'dist/pages/about.html' });
  const headers = { referer: `${origin}/${session.token}/dist/pages/about.html` };
  const home = await fetch(`${origin}/`, { headers });
  assert.ok(home.url.endsWith('/dist/'), home.url);
  assert.match(await home.text(), /home$/);
  assert.match(await (await fetch(`${origin}/docs`, { headers })).text(), /docs$/);
});

test('讀不到 root 以外的檔案與隱藏檔', async (t) => {
  const { get, origin, root } = await setup(t, { 'site/index.html': 'x', '.env': 'SECRET', '.git/config': 'SECRET' });
  const secret = path.join(path.dirname(root), `${path.basename(root)}-secret.txt`);
  fs.writeFileSync(secret, 'SECRET');
  t.after(() => fs.rmSync(secret));
  for (const rel of ['.env', '.git/config', `..%2f${path.basename(secret)}`, '%2e%2e%2f%2e%2e%2fetc%2fpasswd', '..%5c..%5cetc', '%00']) {
    const res = await get(rel);
    assert.equal(res.status, 404, rel);
    assert.doesNotMatch(await res.text(), /SECRET|root:/);
  }
  assert.equal((await fetch(`${origin}/index.html`)).status, 404);
  assert.equal((await fetch(`${origin}/${'0'.repeat(32)}/index.html`)).status, 404);
  assert.equal((await get('site/index.html', { method: 'POST' })).status, 405);
});

test('網頁本身在隱藏資料夾內時可以載入同資料夾的資源', async (t) => {
  const { get } = await setup(t, {
    '.vitepress/dist/guide/index.html': 'x', '.vitepress/dist/a.css': 'ok', '.vitepress/.secret': 'no', '.env': 'no',
  }, { entry: '.vitepress/dist/guide/index.html' });
  assert.equal((await get('.vitepress/dist/guide/index.html')).status, 200);
  assert.equal((await get('.vitepress/dist/a.css')).status, 200);
  assert.equal((await get('.vitepress/.secret')).status, 404);
  assert.equal((await get('.env')).status, 404);
});

test('受限模式只允許注入的腳本執行', async (t) => {
  const { get } = await setup(t, { 'index.html': '<script>x</script>' }, { trusted: false });
  const res = await get('index.html');
  const nonce = /script-src 'nonce-([^']+)'/.exec(res.headers.get('content-security-policy'))[1];
  assert.match(await res.text(), new RegExp(`^<script nonce="${nonce.replace(/[+/]/g, '\\$&')}" src=`));
});

test('受限模式下大型檔案也不能執行腳本', async (t) => {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg"><script>x</script><!--${'x'.repeat(9 * 1024 * 1024)}--></svg>`;
  const { get } = await setup(t, { 'index.html': 'x', 'big.svg': svg }, { trusted: false });
  const res = await get('big.svg', { method: 'HEAD' });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-security-policy') ?? '', /script-src 'nonce-/);
});

test('小型檔案也支援 Range', async (t) => {
  const { get } = await setup(t, { 'index.html': 'x', 'a.mp3': '0123456789', 'empty.txt': '' });
  const whole = await get('a.mp3');
  assert.equal(whole.status, 200);
  assert.equal(whole.headers.get('accept-ranges'), 'bytes');
  assert.equal(await whole.text(), '0123456789');
  for (const [range, contentRange, text] of [
    ['bytes=2-4', 'bytes 2-4/10', '234'],
    ['bytes=7-', 'bytes 7-9/10', '789'],
    ['bytes=-3', 'bytes 7-9/10', '789'],
    ['bytes=8-99', 'bytes 8-9/10', '89'],
  ]) {
    const res = await get('a.mp3', { headers: { range } });
    assert.equal(res.status, 206, range);
    assert.equal(res.headers.get('content-range'), contentRange);
    assert.equal(await res.text(), text);
  }
  const invalid = await get('a.mp3', { headers: { range: 'bytes=10-' } });
  assert.equal(invalid.status, 416);
  assert.equal(invalid.headers.get('content-range'), 'bytes */10');
  const empty = await get('empty.txt');
  assert.equal(empty.status, 200);
  assert.equal(await empty.text(), '');
});

test('大型檔案支援 Range', async (t) => {
  const video = Buffer.alloc(9 * 1024 * 1024, 7);
  video.write('TAIL', video.length - 4);
  const { get } = await setup(t, { 'index.html': 'x', 'v.mp4': video });
  const res = await get('v.mp4', { headers: { range: 'bytes=-4' } });
  assert.equal(res.status, 206);
  assert.equal(res.headers.get('content-range'), `bytes ${video.length - 4}-${video.length - 1}/${video.length}`);
  assert.equal(await res.text(), 'TAIL');
  assert.equal((await (await get('v.mp4')).arrayBuffer()).byteLength, video.length);
});

test('資料夾網址會導向 index.html', async (t) => {
  const { get } = await setup(t, { 'index.html': 'x', 'docs/index.html': 'docs page' });
  const res = await get('docs');
  assert.ok(res.url.endsWith('/docs/'));
  assert.match(await res.text(), /docs page$/);
});

// @ts-check
'use strict';

/**
 * 只綁在 127.0.0.1 的小型靜態伺服器，供預覽 iframe 載入網頁。
 *
 * 用 http 而不是直接把 HTML 塞進 webview，是為了讓相對路徑、ES module、fetch、
 * 頁面間連結等行為跟一般瀏覽器一致。
 *
 * 每個預覽分頁對應一個 session，網址是 /<隨機 token>/<相對於 root 的路徑>。
 * 不知道 token 的程式或網站讀不到任何檔案。
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { isUtf8 } = require('buffer');

const CLIENT_PATH = '__html_preview__/client.js';
/** 超過這個大小的檔案改用串流，不整份讀進記憶體。 */
const STREAM_THRESHOLD = 8 * 1024 * 1024;

/** @type {Record<string, string>} */
const MIME = {
  '.html': 'text/html', '.htm': 'text/html', '.xhtml': 'application/xhtml+xml',
  '.css': 'text/css', '.js': 'text/javascript', '.mjs': 'text/javascript', '.cjs': 'text/javascript',
  '.json': 'application/json', '.map': 'application/json', '.webmanifest': 'application/manifest+json',
  '.xml': 'application/xml', '.txt': 'text/plain', '.md': 'text/plain', '.csv': 'text/csv', '.vtt': 'text/vtt',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
  '.webp': 'image/webp', '.avif': 'image/avif', '.bmp': 'image/bmp', '.ico': 'image/x-icon',
  '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf', '.otf': 'font/otf',
  '.mp4': 'video/mp4', '.webm': 'video/webm', '.ogv': 'video/ogg',
  '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.ogg': 'audio/ogg', '.m4a': 'audio/mp4',
  '.wasm': 'application/wasm', '.pdf': 'application/pdf',
};

/**
 * @typedef {object} Session
 * @property {string} token
 * @property {string} root 可存取的最上層資料夾
 * @property {string} dotBase 允許存取的隱藏資料夾（預覽的檔案本身就在隱藏資料夾內時才會跟 root 不同）
 * @property {Map<string, string>} served 這個預覽用到的檔案 → 送出時的內容特徵
 */

class PreviewServer {
  /**
   * @param {object} host
   * @param {(fsPath: string) => string | undefined} host.getUnsavedText 檔案有未儲存的修改時回傳編輯器內的文字
   * @param {() => boolean} host.isTrusted 是否允許執行網頁內的 JavaScript
   */
  constructor(host) {
    this.host = host;
    /** @type {Map<string, Session>} */
    this.sessions = new Map();
    this.clientScript = fs.readFileSync(path.join(__dirname, '..', 'media', 'client.js'));
    this.server = http.createServer((req, res) => {
      this.handle(req, res).catch((err) => {
        if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end(String(err && err.message));
      });
    });
    /** @type {Promise<number> | undefined} */
    this.listening = undefined;
  }

  /** 啟動（只會啟動一次）並回傳 port。 */
  start() {
    this.listening ??= new Promise((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(0, '127.0.0.1', () => {
        resolve(/** @type {import('net').AddressInfo} */ (this.server.address()).port);
      });
    });
    return this.listening;
  }

  dispose() {
    this.sessions.clear();
    this.server.close();
    this.server.closeAllConnections();
  }

  /**
   * @param {string} root 可存取的最上層資料夾
   * @param {string} entry 要預覽的 HTML 檔
   * @returns {Session}
   */
  open(root, entry) {
    const token = crypto.randomBytes(16).toString('hex');
    const dirs = path.relative(root, path.dirname(entry)).split(path.sep);
    const lastDot = dirs.findLastIndex((d) => d.startsWith('.'));
    const session = {
      token,
      root,
      dotBase: path.join(root, ...dirs.slice(0, lastDot + 1)),
      served: new Map(),
    };
    this.sessions.set(token, session);
    return session;
  }

  /** @param {Session} session */
  close(session) {
    this.sessions.delete(session.token);
  }

  /**
   * 檔案是否屬於這個預覽，而且內容跟上次送出的不同。
   * @param {Session} session
   * @param {string} fsPath
   */
  async hasChanged(session, fsPath) {
    const key = fileKey(fsPath);
    const before = session.served.get(key);
    if (before === undefined) return false;
    const after = await this.read(fsPath).then((f) => f.signature, () => 'missing');
    return after !== before;
  }

  /**
   * 讀取檔案目前的內容：編輯器有未儲存的修改就用編輯器的，否則讀磁碟。
   * @param {string} fsPath
   * @returns {Promise<{ body?: Buffer, size: number, signature: string, unsaved: boolean }>}
   */
  async read(fsPath) {
    const text = this.host.getUnsavedText(fsPath);
    if (text !== undefined) {
      const body = Buffer.from(text, 'utf8');
      return { body, size: body.length, signature: hash(body), unsaved: true };
    }
    const stat = await fs.promises.stat(fsPath);
    if (!stat.isFile()) throw Object.assign(new Error('not a file'), { code: 'ENOENT' });
    if (stat.size > STREAM_THRESHOLD && !isHtml(fsPath)) {
      return { size: stat.size, signature: `${stat.size}:${stat.mtimeMs}`, unsaved: false };
    }
    const body = await fs.promises.readFile(fsPath);
    return { body, size: body.length, signature: hash(body), unsaved: false };
  }

  /**
   * @param {http.IncomingMessage} req
   * @param {http.ServerResponse} res
   */
  async handle(req, res) {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { Allow: 'GET, HEAD' }).end();
      return;
    }

    const url = new URL(req.url ?? '/', 'http://localhost');
    let pathname;
    try {
      pathname = decodeURIComponent(url.pathname);
    } catch {
      res.writeHead(400).end();
      return;
    }

    const [, token, ...rest] = pathname.split('/');
    const session = this.sessions.get(token);
    if (!session) {
      await this.redirectRootRelative(req, res, pathname, url.search);
      return;
    }

    const rel = rest.join('/');
    if (rel === CLIENT_PATH) {
      send(req, res, 200, 'text/javascript; charset=utf-8', this.clientScript);
      return;
    }

    let fsPath = this.resolve(session, rel);
    if (!fsPath) {
      this.sendNotFound(req, res, session, rel);
      return;
    }

    const stat = await fs.promises.stat(fsPath).catch(() => undefined);
    if (stat?.isDirectory()) {
      if (!url.pathname.endsWith('/')) {
        const name = url.pathname.slice(url.pathname.lastIndexOf('/') + 1);
        res.writeHead(307, { Location: `./${name}/${url.search}` }).end();
        return;
      }
      fsPath = path.join(fsPath, 'index.html');
    }

    let file;
    try {
      file = await this.read(fsPath);
    } catch {
      // 記下缺少的檔案，之後建立出來時預覽才會自動更新
      session.served.set(fileKey(fsPath), 'missing');
      this.sendNotFound(req, res, session, rel);
      return;
    }
    session.served.set(fileKey(fsPath), file.signature);

    if (file.body && isHtml(fsPath)) {
      this.sendHtml(req, res, 200, session, file.body, file.unsaved);
    } else {
      this.sendFile(req, res, fsPath, file);
    }
  }

  /**
   * 把相對路徑轉成實際檔案路徑；超出 root 或指向隱藏檔（.env、.git…）時回傳 undefined。
   * @param {Session} session
   * @param {string} rel
   */
  resolve(session, rel) {
    if (rel.includes('\0')) return undefined;
    const fsPath = path.resolve(session.root, `.${path.sep}${path.normalize(rel)}`);
    if (!isInside(session.root, fsPath)) return undefined;
    const base = isInside(session.dotBase, fsPath) ? session.dotBase : session.root;
    if (path.relative(base, fsPath).split(path.sep).some((s) => s.startsWith('.'))) return undefined;
    return fsPath;
  }

  /**
   * 網頁用「/」開頭的路徑（例如 /css/style.css）時網址裡不會有 token。
   * 從 Referer 得知是哪一頁發出的，再由該頁所在資料夾往上層找對應的檔案。
   * @param {http.IncomingMessage} req
   * @param {http.ServerResponse} res
   * @param {string} pathname
   * @param {string} search
   */
  async redirectRootRelative(req, res, pathname, search) {
    let refPath = '';
    try {
      refPath = decodeURIComponent(new URL(req.headers.referer ?? '').pathname);
    } catch { /* 沒有可用的 Referer */ }
    const [, token, ...refRest] = refPath.split('/');
    const session = this.sessions.get(token);
    if (!session) {
      send(req, res, 404, 'text/plain; charset=utf-8', Buffer.from('Not found'));
      return;
    }

    const target = pathname.replace(/^\/+/, '');
    const dirs = refRest.slice(0, -1);
    let found = target;
    for (let depth = dirs.length; depth >= 0; depth--) {
      const candidate = [...dirs.slice(0, depth), target].join('/');
      const fsPath = this.resolve(session, candidate);
      // 資料夾要有 index.html 才算找到，否則子頁面的「/」會停在自己的資料夾
      if (fsPath && (isFile(fsPath) || isFile(path.join(fsPath, 'index.html')))) {
        found = candidate;
        break;
      }
    }
    const location = `/${token}/${found.split('/').map(encodeURIComponent).join('/')}${search}`;
    res.writeHead(307, { Location: location, 'Cache-Control': 'no-store' }).end();
  }

  /** 受信任的工作區不加限制；受限模式下只允許我們自己注入的腳本。 */
  policy() {
    if (this.host.isTrusted()) return { nonce: '', headers: {} };
    const nonce = crypto.randomBytes(16).toString('base64');
    return { nonce, headers: { 'Content-Security-Policy': `script-src 'nonce-${nonce}'; object-src 'none'` } };
  }

  /**
   * @param {http.IncomingMessage} req
   * @param {http.ServerResponse} res
   * @param {number} status
   * @param {Session} session
   * @param {Buffer} body
   * @param {boolean} unsaved
   */
  sendHtml(req, res, status, session, body, unsaved) {
    const { nonce, headers } = this.policy();
    // UTF-16 不是 ASCII 相容編碼，先轉成 UTF-8 才能注入
    if (body[0] === 0xff && body[1] === 0xfe) body = Buffer.from(body.toString('utf16le').slice(1), 'utf8');
    else if (body[0] === 0xfe && body[1] === 0xff) body = Buffer.from(Buffer.from(body.subarray(0, body.length & ~1)).swap16().toString('utf16le').slice(1), 'utf8');

    let type = 'text/html';
    if (unsaved || isUtf8(body)) {
      type += '; charset=utf-8';
    } else {
      // Big5 等舊編碼：沿用網頁自己宣告的 charset
      const declared = /<meta[^>]+charset\s*=\s*["']?\s*([\w-]+)/i.exec(body.subarray(0, 4096).toString('latin1'));
      if (declared) type += `; charset=${declared[1]}`;
    }

    const at = injectionOffset(body);
    // 相對於網站根目錄的深度會變，所以用 token 之後的層數算出相對路徑，經過 proxy 時也能載入
    const depth = Math.max(0, new URL(req.url ?? '/', 'http://localhost').pathname.split('/').length - 3);
    const tag = `<script${nonce && ` nonce="${nonce}"`} src="${'../'.repeat(depth) || './'}${CLIENT_PATH}"></script>`;
    send(req, res, status, type, Buffer.concat([body.subarray(0, at), Buffer.from(tag), body.subarray(at)]), headers);
  }

  /**
   * @param {http.IncomingMessage} req
   * @param {http.ServerResponse} res
   * @param {Session} session
   * @param {string} rel
   */
  sendNotFound(req, res, session, rel) {
    const dest = req.headers['sec-fetch-dest'];
    if (dest !== 'iframe' && dest !== 'document' && dest !== 'frame') {
      send(req, res, 404, 'text/plain; charset=utf-8', Buffer.from('Not found'));
      return;
    }
    const name = rel.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);
    const page = `<!doctype html><html lang="zh-Hant"><head><title>找不到檔案</title></head>
<body style="font:15px/1.7 system-ui,sans-serif;margin:15vh auto;max-width:32em;padding:0 24px;color:#333;background:#fff">
<h1 style="font-size:20px;margin:0 0 8px">找不到檔案</h1><p style="margin:0;overflow-wrap:anywhere"><code>${name}</code> 不存在，或不在可預覽的範圍內。</p></body></html>`;
    this.sendHtml(req, res, 404, session, Buffer.from(page), false);
  }

  /**
   * 送出 HTML 以外的檔案。支援 Range，影音才能拖曳播放進度；沒有 body 的大型檔案用串流。
   * @param {http.IncomingMessage} req
   * @param {http.ServerResponse} res
   * @param {string} fsPath
   * @param {{ body?: Buffer, size: number }} file
   */
  sendFile(req, res, fsPath, { body, size }) {
    const range = parseRange(req.headers.range, size);
    if (!range) {
      res.writeHead(416, { 'Content-Range': `bytes */${size}` }).end();
      return;
    }
    const { start, end, partial } = range;
    const type = MIME[path.extname(fsPath).toLowerCase()] ?? 'application/octet-stream';
    const textual = /^text\/|javascript|json|xml/.test(type);
    /** @type {http.OutgoingHttpHeaders} */
    const headers = {
      ...this.policy().headers,
      'Content-Type': textual && body && isUtf8(body) ? `${type}; charset=utf-8` : type,
      'Content-Length': end - start + 1,
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'no-store',
    };
    if (partial) headers['Content-Range'] = `bytes ${start}-${end}/${size}`;
    res.writeHead(partial ? 206 : 200, headers);
    if (req.method === 'HEAD' || body) {
      res.end(req.method === 'HEAD' ? undefined : body?.subarray(start, end + 1));
      return;
    }
    const input = fs.createReadStream(fsPath, { start, end });
    input.on('error', () => res.destroy());
    res.on('close', () => input.destroy());
    input.pipe(res);
  }
}

/**
 * @param {http.IncomingMessage} req
 * @param {http.ServerResponse} res
 * @param {number} status
 * @param {string} type
 * @param {Buffer} body
 * @param {http.OutgoingHttpHeaders} [headers]
 */
function send(req, res, status, type, body, headers) {
  res.writeHead(status, { ...headers, 'Content-Type': type, 'Content-Length': body.length, 'Cache-Control': 'no-store' });
  res.end(req.method === 'HEAD' ? undefined : body);
}

/**
 * 沒有 Range（或格式看不懂）時回傳整個檔案，範圍無效時回傳 undefined。
 * @param {string | undefined} header
 * @param {number} size
 */
function parseRange(header, size) {
  const [, from, to] = /^bytes=(\d*)-(\d*)$/.exec(header ?? '') ?? [];
  if (!from && !to) return { start: 0, end: size - 1, partial: false };
  const start = from ? Number(from) : Math.max(0, size - Number(to));
  const end = from && to ? Math.min(size - 1, Number(to)) : size - 1;
  return start > end ? undefined : { start, end, partial: true };
}

/**
 * 找出注入腳本的位置：盡量在 <head> 之後，而且一定在 doctype 之後，以免觸發怪異模式。
 * @param {Buffer} body
 */
function injectionOffset(body) {
  const text = body.subarray(0, 65536).toString('latin1');
  const gap = '(?:\\s+|<!--[\\s\\S]*?-->)*';
  const attrs = '(?:\\s(?:"[^"]*"|\'[^\']*\'|[^>"\'])*)?';
  const prefix = new RegExp(`^(?:\\xef\\xbb\\xbf)?${gap}(?:<!doctype[^>]*>)?${gap}(?:<html${attrs}>)?${gap}(?:<head${attrs}>)?`, 'i');
  return prefix.exec(text)?.[0].length ?? 0;
}

/** @param {Buffer} body */
function hash(body) {
  // 編輯器取得的文字不含 BOM，比對時略過
  const start = body[0] === 0xef && body[1] === 0xbb && body[2] === 0xbf ? 3 : 0;
  return crypto.createHash('sha1').update(body.subarray(start)).digest('hex');
}

/** @param {string} fsPath */
function isFile(fsPath) {
  try {
    return fs.statSync(fsPath).isFile();
  } catch {
    return false;
  }
}

/** @param {string} fsPath */
function isHtml(fsPath) {
  return /\.html?$/i.test(fsPath);
}

/** @param {string} fsPath */
function fileKey(fsPath) {
  const normalized = path.normalize(fsPath);
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

/**
 * @param {string} dir
 * @param {string} fsPath
 */
function isInside(dir, fsPath) {
  const rel = path.relative(dir, fsPath);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

module.exports = { PreviewServer, isInside, fileKey };

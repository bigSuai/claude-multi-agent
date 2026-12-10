// 额度看板：本机 http://127.0.0.1:7788 。数据来自 ../delegate.mjs quota。
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DELEGATE = path.join(HERE, '..', 'delegate.mjs');
const PORT = Number(process.env.QUOTA_PORT || 7788);
let cache = null, pending = null;

function readQuota() {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [DELEGATE, 'quota'], { windowsHide: true });
    let out = '', err = '';
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { err += d; });
    p.on('close', () => {
      try { resolve(JSON.parse(out)); } catch { resolve({ error: (err || out).trim().slice(-400) || '读取失败' }); }
    });
  });
}
async function getQuota(force) {
  if (!force && cache && Date.now() - cache.t < 30e3) return cache.v;
  pending ||= readQuota().then((v) => { if (!v.error) cache = { t: Date.now(), v }; pending = null; return v; });
  return pending;
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  if (url.pathname === '/ping') { res.writeHead(200); return res.end('ok'); }
  if (url.pathname === '/shutdown' && req.method === 'POST') { res.writeHead(200); res.end('bye'); return setTimeout(() => process.exit(0), 100); }
  if (url.pathname === '/api/quota') {
    const v = await getQuota(url.searchParams.has('force'));
    res.writeHead(v.error ? 500 : 200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    return res.end(JSON.stringify(v));
  }
  if (url.pathname === '/' || url.pathname === '/index.html') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    return res.end(fs.readFileSync(path.join(HERE, 'index.html')));
  }
  res.writeHead(404); res.end();
});
const URL_ = `http://127.0.0.1:${PORT}`;
const openBrowser = () => { if (process.argv.includes('--open')) spawn('cmd', ['/c', 'start', '', URL_], { windowsHide: true, detached: true, stdio: 'ignore' }).unref(); };
server.on('error', (e) => {
  // 已经有一个看板在跑：直接打开它，自己退出
  if (e.code === 'EADDRINUSE') { openBrowser(); setTimeout(() => process.exit(0), 500); } else throw e;
});
server.listen(PORT, '127.0.0.1', () => { console.log(`额度看板: ${URL_}（关掉这个窗口就停止）`); openBrowser(); });

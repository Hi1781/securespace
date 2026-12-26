/**
 * SecureSpace 信令服务
 * 职责：房间管理、SDP / ICE / 公钥转发、下发 STUN/TURN 配置与短期凭证。
 * 不存储、不解析任何聊天或媒体内容。
 *
 * 环境变量：
 *   PORT        监听端口，默认 3000
 *   STUN_URL    STUN 地址，多个用逗号分隔，默认 stun:stun.l.google.com:19302,...
 *   TURN_URL    TURN 地址，如 turn:turn.example.com:3478（不配则只下发 STUN）
 *   TURN_SECRET coturn use-auth-secret 共享密钥
 *   TURN_TLS    置 1 使用 turns:（TLS）
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 3000;
const PUBLIC_DIR = path.join(__dirname, '..', 'public');
// STUN 决定能不能打洞。以下四个是 2026-12 在本机真实网络下逐个 UDP 实测通过的
// （bilibili 59ms / 斗鱼 66ms / google 190ms / 小米 1103ms）。
// 注意别再写 stun.qq.com —— 实测 3.5 秒无响应，会把候选收集拖慢一大截。
const STUN_URL = process.env.STUN_URL
  || 'stun:stun.chat.bilibili.com:3478,stun:stun.douyucdn.cn:18000,stun:stun.l.google.com:19302,stun:stun.miwifi.com:3478';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

// ---------- 静态托管 ----------
// 公网隧道带宽经常只有几 KB/s，106KB 的 app.js 根本传不完，页面就白屏。
// 两个措施：① 文本资源一律 gzip；② 页面里的大资源改写走 CDN，加载失败再回退同源。
const COMPRESSIBLE = new Set(['.html', '.js', '.css', '.json', '.svg']);

// 这几个地址是可选的加速通道，留空就纯走同源
const CDN_ASSETS = {
  'app.js': process.env.CDN_APP || 'https://aka.doubaocdn.com/s/f9OC2L214q',
  'style.css': process.env.CDN_CSS || 'https://aka.doubaocdn.com/s/i0UDMLtLqu',
  'qrcode.js': process.env.CDN_QR || 'https://aka.doubaocdn.com/s/DJpv2NryOA',
};

// 把 index.html 里的本地引用换成 CDN，并带上「失败自动回退同源」的兜底
function rewriteIndex(html) {
  let out = html;
  for (const [file, remote] of Object.entries(CDN_ASSETS)) {
    if (!remote || remote.includes('PLACEHOLDER')) continue;
    const local = '/' + file;
    // 样式挂了一行就能换回来
    out = out.split('href="' + file + '"').join(
      'href="' + remote + '" data-local="' + local + '"'
      + ' onerror="this.onerror=null;this.href=this.dataset.local"');
    // 脚本挂了补一个同源的，async=false 才不会被插队
    out = out.split('src="' + file + '"').join(
      'src="' + remote + '" data-local="' + local + '"'
      + ' onerror="this.onerror=null;var s=document.createElement(&quot;script&quot;);'
      + 's.async=false;s.src=this.dataset.local;document.head.appendChild(s)"');
  }
  return out;
}

const server = http.createServer((req, res) => {
  let urlPath = decodeURIComponent(req.url.split('?')[0]);
  if (urlPath === '/favicon.ico') { res.writeHead(204); return res.end(); }
  if (urlPath === '/') urlPath = '/index.html';
  const filePath = path.join(PUBLIC_DIR, urlPath);
  if (!filePath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403); return res.end('Forbidden');
  }
  fs.readFile(filePath, (err, data) => {
    if (err) { res.writeHead(404); return res.end('Not found'); }
    const ext = path.extname(filePath);
    const base = {
      // 页面由本服务托管时带这个标记，前端据此判断同源是否真有信令可连
      'X-SecureSpace-Signal': '1',
      'Content-Type': MIME[ext] || 'application/octet-stream',
      // 原型阶段禁用缓存：避免手机/浏览器拿着旧 app.js 不放，改了代码看不到效果
      'Cache-Control': 'no-store, no-cache, must-revalidate',
      'Pragma': 'no-cache',
      'Expires': '0',
    };

    if (ext === '.html') {
      const html = rewriteIndex(data.toString('utf8'));
      return sendMaybeGz(req, res, base, Buffer.from(html, 'utf8'), ext);
    }
    return sendMaybeGz(req, res, base, data, ext);
  });
});

// 客户端支持就 gzip，并显式给出 Content-Length，弱网下能少传一半以上
function sendMaybeGz(req, res, base, buf, ext) {
  const accepts = String(req.headers['accept-encoding'] || '');
  if (COMPRESSIBLE.has(ext) && /\bgzip\b/.test(accepts) && buf.length > 1024) {
    return zlib.gzip(buf, (e, gz) => {
      if (e) {
        res.writeHead(200, { ...base, 'Content-Length': buf.length });
        return res.end(buf);
      }
      res.writeHead(200, { ...base, 'Content-Encoding': 'gzip', 'Vary': 'Accept-Encoding', 'Content-Length': gz.length });
      res.end(gz);
    });
  }
  res.writeHead(200, { ...base, 'Vary': 'Accept-Encoding', 'Content-Length': buf.length });
  res.end(buf);
}

// ---------- TURN 短期凭证（coturn use-auth-secret 模式） ----------
function turnIceServers() {
  if (!process.env.TURN_URL || !process.env.TURN_SECRET) return [];
  const expiry = Math.floor(Date.now() / 1000) + 3600; // 1 小时有效
  const username = String(expiry);
  const credential = crypto.createHmac('sha1', process.env.TURN_SECRET).update(username).digest('base64');
  const scheme = process.env.TURN_TLS === '1' ? 'turns' : 'turn';
  const host = process.env.TURN_URL.replace(/^(turn|turns):/, '');
  return [
    { urls: `${scheme}:${host}?transport=udp`, username, credential },
    { urls: `${scheme}:${host}?transport=tcp`, username, credential },
  ];
}

function iceServers() {
  const stuns = String(STUN_URL)
    .split(',')
    .map((x) => x.trim())
    .filter(Boolean)
    .map((u) => ({ urls: u }));
  return [...stuns, ...turnIceServers()];
}

// ---------- 信令 WebSocket ----------
const wss = new WebSocketServer({ server, path: '/ws' });

// room -> { members: Map<id, {ws,name,pubKey}>, keyHash: string|null, touched: number }
const rooms = new Map();
let nextId = 1;

// 房间没人的时候保留密码设定 30 分钟，避免最后一人离开后密码门槛被清零
const EMPTY_ROOM_TTL = 30 * 60 * 1000;

function sha256(t) {
  return crypto.createHash('sha256').update(String(t)).digest('hex');
}
function roomOf(name) {
  let r = rooms.get(name);
  if (!r) {
    r = { members: new Map(), keyHash: null, touched: Date.now() };
    rooms.set(name, r);
  }
  return r;
}
function send(ws, msg) {
  if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(msg));
}

setInterval(() => {
  const now = Date.now();
  for (const [name, r] of rooms) {
    if (r.members.size === 0 && now - r.touched > EMPTY_ROOM_TTL) rooms.delete(name);
  }
}, 60 * 1000).unref();

wss.on('connection', (ws) => {
  ws.id = String(nextId++);
  ws.room = null;

  ws.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }

    switch (msg.type) {
      case 'join': {
        const roomName = String(msg.room || 'default');
        // 客户端只发 PBKDF2 派生值，服务端只存它的哈希，从不接触密码原文
        const keyRaw = msg.roomKey ? String(msg.roomKey) : '';
        const keyHash = keyRaw ? sha256(keyRaw) : null;
        const r = roomOf(roomName);

        if (r.keyHash && r.keyHash !== keyHash) {
          send(ws, { type: 'join-rejected', reason: 'password', room: roomName });
          return;
        }
        if (!r.keyHash && keyHash) r.keyHash = keyHash;

        ws.room = roomName;
        ws.name = String(msg.name || '匿名');
        ws.pubKey = msg.pubKey || null;
        r.members.set(ws.id, { ws, name: ws.name, pubKey: ws.pubKey });
        r.touched = Date.now();

        const peers = [...r.members.entries()]
          .filter(([id]) => id !== ws.id)
          .map(([id, p]) => ({ id, name: p.name, pubKey: p.pubKey }));
        send(ws, {
          type: 'peers', peers, selfId: ws.id, iceServers: iceServers(),
          roomHasPassword: !!r.keyHash,
        });

        r.members.forEach((p, id) => {
          if (id !== ws.id) {
            send(p.ws, { type: 'peer-joined', id: ws.id, name: ws.name, pubKey: ws.pubKey });
          }
        });
        broadcastRoomList();
        break;
      }

      case 'signal': {
        const r = rooms.get(ws.room);
        if (!r || !msg.to) return;
        const target = r.members.get(String(msg.to));
        if (target) {
          if (msg.data && msg.data.relay) {
            const size = JSON.stringify(msg.data.relay).length;
            console.log(`[relay] ${ws.id}(${ws.name}) -> ${msg.to} ${size}B`);
          }
          send(target.ws, { type: 'signal', from: ws.id, data: msg.data });
        }
        break;
      }

      case 'list-rooms': {
        send(ws, { type: 'rooms', rooms: onlineRooms() });
        break;
      }

      default:
        break;
    }
  });

  ws.on('close', () => {
    if (!ws.room) return;
    const r = rooms.get(ws.room);
    if (!r) return;
    r.members.delete(ws.id);
    r.touched = Date.now();
    r.members.forEach((p, id) => send(p.ws, { type: 'peer-left', id: ws.id }));
    broadcastRoomList();
  });
});

function onlineRooms() {
  return [...rooms.entries()]
    .filter(([, r]) => r.members.size > 0)
    .map(([name, r]) => ({ name, count: r.members.size, locked: !!r.keyHash }));
}
function broadcastRoomList() {
  const list = onlineRooms();
  wss.clients.forEach((ws) => {
    if (ws.readyState === ws.OPEN) send(ws, { type: 'rooms', rooms: list });
  });
}

server.listen(PORT, () => {
  console.log(`SecureSpace 信令服务已启动: http://localhost:${PORT}`);
  console.log(`STUN: ${STUN_URL}${process.env.TURN_URL ? ` · TURN: ${process.env.TURN_URL}` : ' · TURN: 未配置'}`);
});

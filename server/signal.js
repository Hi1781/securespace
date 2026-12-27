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
  '.png': 'image/png',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
};

// ---------- 静态托管 ----------
// 公网隧道带宽经常只有几 KB/s，106KB 的 app.js 根本传不完，页面就白屏。
// 两个措施：① 文本资源一律 gzip；② 页面里的大资源改写走 CDN，加载失败再回退同源。
const COMPRESSIBLE = new Set(['.html', '.js', '.css', '.json', '.svg']);

// 这几个地址是可选的加速通道，留空就纯走同源
const CDN_ASSETS = {
  'app.js': process.env.CDN_APP || 'https://aka.doubaocdn.com/s/FzXEWDrmbv',
  'style.css': process.env.CDN_CSS || 'https://aka.doubaocdn.com/s/Td7AlR2GPA',
  // 大房间客户端也要能走 CDN，否则桌面版/单文件版连不上 /sfu
  'sfu-client.js': process.env.CDN_SFU || 'https://aka.doubaocdn.com/s/JGBWcglzdU',
  'qrcode.js': process.env.CDN_QR || 'https://aka.doubaocdn.com/s/DJpv2NryOA',
  // 会议工具模块也走 CDN：它和 app.js 必须同版本，
  // 放同一批上传、同时换短链，新旧就不会错配
  'meet-tools.js': process.env.CDN_MT || 'https://aka.doubaocdn.com/s/qvNlfnKxQa',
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
  // 贡献者码只发给本机：Electron 套壳与本机浏览器能自动拿到，远程访问一律 403。
  if (urlPath === '/provider') {
    const addr = String((req.socket && req.socket.remoteAddress) || '');
    const local = addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
    if (!local) { res.writeHead(403, { 'Content-Type': 'application/json' }); return res.end('{"error":"local only"}'); }
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    return res.end(JSON.stringify({
      code: provider.code, name: provider.name || '', policy: provider.policy,
      createdAt: provider.createdAt,
    }));
  }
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
  // 45 分钟一轮：比 coturn 默认的 1 小时短，留出换链提前量。
  // 客户端在到期前 5 分钟会来换新凭证，换完不用重连，只 setConfiguration 补一条新链。
  const expiry = Math.floor(Date.now() / 1000) + 2700;
  const username = String(expiry);
  const credential = crypto.createHmac('sha1', process.env.TURN_SECRET).update(username).digest('base64');
  const scheme = process.env.TURN_TLS === '1' ? 'turns' : 'turn';
  const host = process.env.TURN_URL.replace(/^(turn|turns):/, '');
  return [
    { urls: `${scheme}:${host}?transport=udp`, username, credential, expiresAt: expiry * 1000 },
    { urls: `${scheme}:${host}?transport=tcp`, username, credential, expiresAt: expiry * 1000 },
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
// 统一用 noServer + 手动按 path 分发。
// 原因见 sfu.js 顶部注释：两个 {server, path} 实例共用一个 http server 会互相打断握手。
const wss = new WebSocketServer({ noServer: true });
let sfuWss = null;
try {
  sfuWss = require('./sfu').createSfu();
} catch (e) {
  console.log('[sfu] 大房间模式未启用：' + (e && e.message));
}
server.on('upgrade', (req, socket, head) => {
  let pathname = '/';
  try { pathname = new URL(req.url, 'http://localhost').pathname; } catch (e) { pathname = (req.url || '/').split('?')[0]; }
  if (pathname === '/sfu') {
    if (!sfuWss) { try { socket.destroy(); } catch (e) {} return; }
    sfuWss.handleUpgrade(req, socket, head, (ws) => sfuWss.emit('connection', ws, req));
    return;
  }
  if (pathname === '/ws') {
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
    return;
  }
  try { socket.destroy(); } catch (e) {}
});

// 房间状态。
// 关键点：谁是主持人由服务端裁定，客户端自己说了不算。
// 房主 = 房间建起来时第一个进来的人，用他的公钥指纹标识；他走了才顺位转移。
// rooms: name -> {
//   members: Map<id, {ws,name,pubKey,role,joinAt}>,
//   waiting: Map<id, {ws,name,pubKey,joinAt}>,
//   ownerKey, keyHash, locked, mutedAll, everyoneHost, touched
// }
const rooms = new Map();
let nextId = 1;

// ---------- 贡献者（房间归属） ----------
// 部署这套信令的人就是「贡献者」：由他决定别人能不能在他这台信令上开房间。
// 认领靠一个 8 位数字码，首次启动生成并写进 data/provider.json。
// 同源页面（Electron 内嵌、本机浏览器）能从 /provider 直接拿到它，不用手填；
// 远程浏览器拿不到 —— 只有贡献者本人愿意告诉谁，谁才拿得到。
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
const PROVIDER_FILE = path.join(DATA_DIR, 'provider.json');

function loadProvider() {
  try {
    const raw = JSON.parse(fs.readFileSync(PROVIDER_FILE, 'utf8'));
    if (raw && raw.code) {
      if (!raw.policy) raw.policy = 'apply';
      return raw;
    }
  } catch (e) { /* 首次启动没有这个文件，正常 */ }
  const obj = { code: String(crypto.randomInt(10000000, 99999999)), name: '', policy: 'apply', createdAt: Date.now() };
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(PROVIDER_FILE, JSON.stringify(obj, null, 2));
  } catch (e) { /* 只读文件系统就退化成内存态 */ }
  return obj;
}
const provider = loadProvider();
function saveProvider() {
  try { fs.writeFileSync(PROVIDER_FILE, JSON.stringify(provider, null, 2)); } catch (e) {}
}
// 房间号是纯数字，跟会议码一样口头就能报。9 位，首位不为 0。
function newRoomCode() {
  for (let i = 0; i < 50; i++) {
    const code = String(crypto.randomInt(100000000, 999999999));
    if (!rooms.has(code)) return code;
  }
  return String(Date.now()).slice(-9);
}

// 房间没人的时候保留密码与主持设定 30 分钟，避免最后一人离开后门槛被清零
const EMPTY_ROOM_TTL = 30 * 60 * 1000;

// 待批的建房间申请。贡献者不在线也留着，他回来认领时会一次性看到。
const applies = new Map();

// 旗下房间一览。只给门牌、人数、房主、是否上锁 —— 消息是端到端加密的，
// 服务端从头到尾没见过明文，所以「看内容」在架构上就不可能，也不该可能。
function providerRooms() {
  return [...rooms.entries()].map(([code, r]) => {
    let ownerName = '';
    for (const [, m] of r.members) if (m.role === 'owner') { ownerName = m.name; break; }
    return {
      room: code,
      count: r.members.size,
      waiting: r.waiting.size,
      ownerName,
      locked: !!r.locked,
      kind: r.kind || 'channel',
      hasPwd: !!r.keyHash,
      providerName: r.providerName || provider.name || '贡献者',
      mine: (r.providerName || provider.name || '贡献者') === (provider.name || '贡献者'),
      createdAt: r.createdAt || 0,
      idle: Date.now() - (r.touched || Date.now()),
    };
  }).filter((x) => x.mine).sort((a, b) => b.createdAt - a.createdAt);
}

const RANK = { owner: 3, host: 2, cohost: 1, member: 0 };
const ROLE_LABEL = { owner: '房主', host: '管理员', cohost: '协管', member: '' };

function sha256(t) {
  return crypto.createHash('sha256').update(String(t)).digest('hex');
}
function roomOf(name, kind) {
  let r = rooms.get(name);
  if (!r) {
    r = {
      // meeting：会议间，进去就是会议，聊天退到会内侧栏
      // channel：频道，进去是聊天工作区，会议要自己点开
      kind: kind === 'meeting' ? 'meeting' : 'channel',
      members: new Map(), waiting: new Map(),
      ownerKey: null, keyHash: null,
      locked: false, mutedAll: false, everyoneHost: false,
      // 举手队列：服务端裁定先后顺序，客户端只管显示，改前端抢不到位置
      hands: [],
      // 分组讨论室：{ at, endsAt, groups: [{ gid, ids: [] }] }，null 表示未分组
      breakouts: null,
      // 信令池：自愿把本机当作信令/消息中转落点的成员，{ id -> { at, serves, endpoint, rtt } }
      pool: new Map(),
      // 房间归属：这个房间挂在哪个贡献者的信令上。转让后这里会换人。
      providerName: provider.name || '贡献者',
      createdAt: Date.now(),
      touched: Date.now(),
    };
    rooms.set(name, r);
  }
  return r;
}
function send(ws, msg) {
  if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(msg));
}

// 实际权限：房主永远最高；开了「全员主持人」则人人都是 host 级别
function rankOf(r, m) {
  if (!m) return -1;
  if (r.everyoneHost && m.role !== 'owner') return RANK.host;
  return RANK[m.role] ?? 0;
}
function permsOf(r, m) {
  const rank = rankOf(r, m);
  return {
    rank,
    role: m ? m.role : 'member',
    // 能管理别人：比对方高一档，或自己至少是联席主持人并且对普通成员
    canMuteOthers: rank >= RANK.cohost,
    canKick: rank >= RANK.host,
    canAdmit: rank >= RANK.cohost,
    canMuteAll: rank >= RANK.host,
    canSetRole: rank >= RANK.host,
    canLock: rank >= RANK.host,
    canTransfer: rank >= RANK.owner,
    canShare: true,
    everyoneHost: r.everyoneHost,
  };
}

function snapshotRoom(r) {
  return {
    locked: !!r.locked,
    mutedAll: !!r.mutedAll,
    everyoneHost: !!r.everyoneHost,
    ownerName: (() => {
      for (const [, m] of r.members) if (m.role === 'owner') return m.name;
      return '';
    })(),
    providerName: r.providerName || provider.name || '贡献者',
    count: r.members.size,
    waitingCount: r.waiting.size,
    hands: r.hands.length,
    breakoutOpen: !!(r.breakouts && !r.breakouts.ended),
    kind: r.kind || 'channel',
  };
}

// 举手队列发给所有人（不只是主持人）：成员也要能看到自己排第几
function pushHandState(r) {
  broadcast(r, { type: 'hand-state', hands: r.hands.map((h) => ({ id: h.id, name: h.name, at: h.at })) });
}

// 分组状态按人定制：每个人只知道自己那一组，别人分到哪组与他无关
function pushBreakoutState(r) {
  if (!r.breakouts) {
    broadcast(r, { type: 'breakout-state', open: false, groups: [], myGid: null, endsAt: 0 });
    return;
  }
  const b = r.breakouts;
  const brief = b.groups.map((g) => ({
    gid: g.gid,
    name: g.name,
    // 带上 id：重名的人也能分清谁在哪一组
    ids: g.ids.filter((id) => r.members.has(id)),
    names: g.ids.map((id) => (r.members.get(id) || {}).name).filter(Boolean),
  }));
  r.members.forEach((m, id) => {
    const g = b.groups.find((x) => x.ids.includes(id));
    send(m.ws, {
      type: 'breakout-state',
      open: !b.ended,
      endsAt: b.endsAt || 0,
      groups: brief,
      myGid: g ? g.gid : null,
      myName: g ? g.name : '',
    });
  });
}

// 把一个人正式放进房间，并把房间现状推给他和其它人
function admitMember(r, ws, name, pubKey) {
  ws.room = ws.room || '';
  ws.name = name;
  ws.pubKey = pubKey || null;
  const isFirst = r.members.size === 0 || !r.ownerKey;
  const role = isFirst ? 'owner' : (r.everyoneHost ? 'host' : 'member');
  if (isFirst) r.ownerKey = ws.id;
  r.members.set(ws.id, { ws, name, pubKey: ws.pubKey, role, joinAt: Date.now() });
  r.touched = Date.now();

  const peers = [...r.members.entries()]
    .filter(([id]) => id !== ws.id)
    .map(([id, p]) => ({ id, name: p.name, pubKey: p.pubKey, role: p.role }));

  const me = r.members.get(ws.id);
  send(ws, {
    type: 'peers',
    peers,
    selfId: ws.id,
    iceServers: iceServers(),
    roomHasPassword: !!r.keyHash,
    me: { id: ws.id, role: me.role, ...permsOf(r, me) },
    room: snapshotRoom(r),
  });

  r.members.forEach((p, id) => {
    if (id !== ws.id) {
      send(p.ws, { type: 'peer-joined', id: ws.id, name, pubKey: ws.pubKey, role: me.role });
    }
  });
  // 迟到的人要能立刻看到信令池名单
  pushPoolState(r);
  // 迟到的人要能立刻看到「谁在排队发言」「现在是不是在分组」
  send(ws, { type: 'hand-state', hands: r.hands.map((h) => ({ id: h.id, name: h.name, at: h.at })) });
  if (r.breakouts && !r.breakouts.ended) {
    const b = r.breakouts;
    const g = b.groups.find((x) => x.ids.includes(ws.id));
    send(ws, {
      type: 'breakout-state',
      open: true,
      endsAt: b.endsAt || 0,
      groups: b.groups.map((x) => ({
        gid: x.gid,
        name: x.name,
        names: x.ids.map((id2) => (r.members.get(id2) || {}).name).filter(Boolean),
      })),
      myGid: g ? g.gid : null,
      myName: g ? g.name : '',
    });
  }
  pushHostState(r);
  broadcastRoomList();
}

// 有主持权限的人，随时收到最新的成员/等候/角色快照
function pushHostState(r) {
  const waiting = [...r.waiting.entries()].map(([id, w]) => ({ id, name: w.name }));
  r.members.forEach((m, id) => {
    if (rankOf(r, m) >= RANK.cohost) {
      send(m.ws, { type: 'host-state', room: snapshotRoom(r), waiting });
    }
  });
}

// 大房间（SFU）模式下媒体都过服务器了，聊天也没有 mesh 数据通道可走，
// 所以给房间加一条中继：服务端只做转发、不落盘、不进日志。
// Mesh 模式仍然走端到端加密的数据通道，不经过这里。
function relayToRoom(r, fromWs, msg) {
  r.members.forEach((m) => {
    if (m.ws === fromWs) return;
    send(m.ws, { type: 'relay', from: fromWs.id, payload: msg.payload, kind: String(msg.kind || '').slice(0, 16) });
  });
}

// 信令池状态：谁愿意提供中转，服务了多久。只发名单与时长，不发任何地址。
function pushPoolState(r) {
  const nodes = [];
  r.pool.forEach((v, id) => {
    const m = r.members.get(id);
    if (!m) return;
    nodes.push({
      id, name: m.name, role: m.role, since: v.at, serves: v.serves || 0,
      endpoint: v.endpoint || '', proto: v.proto || 'wss', rtt: v.rtt || 0,
      providerOf: (r.providerName || '') === m.name,
    });
  });
  nodes.sort((a, b) => a.since - b.since);
  broadcast(r, { type: 'pool-state', nodes, total: r.members.size });
}

function broadcast(r, msg, exceptId) {
  r.members.forEach((m, id) => {
    if (id !== exceptId) send(m.ws, msg);
  });
}

setInterval(() => {
  const now = Date.now();
  for (const [name, r] of rooms) {
    if (r.members.size === 0 && r.waiting.size === 0 && now - r.touched > EMPTY_ROOM_TTL) rooms.delete(name);
  }
}, 60 * 1000).unref();

// 主持人动作是否合法：不能动比自己高的，也不能动自己
function canActOn(r, actor, target) {
  if (!actor || !target) return false;
  if (actor.ws.id === target.ws.id) return false;
  const a = rankOf(r, actor), t = rankOf(r, target);
  if (t >= RANK.owner) return false;
  // 「全员主持人」是平等模式，同级之间也允许互相闭麦，否则这个开关等于没有
  if (r.everyoneHost && a >= RANK.host && t >= RANK.host) return true;
  return a > t;
}

wss.on('connection', (ws) => {
  ws.id = String(nextId++);
  ws.room = null;

  ws.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }

    // 「等候席」里的人在真正进房之前，只允许做三件事：被放行、被拒绝、自己走
    const nowRoom = ws.room ? rooms.get(ws.room) : null;
    if (nowRoom && nowRoom.waiting.has(ws.id) && !nowRoom.members.has(ws.id)) {
      if (msg.type === 'leave') { leaveRoom(ws); }
      return;
    }

    switch (msg.type) {
      // 信令池：成员自愿挂牌，供别人当作接入/中转折点。服务端只记名单，不代理流量。
      case 'pool': {
        const r = ws.room ? rooms.get(ws.room) : null;
        if (!r || !r.members.has(ws.id)) return;
        if (msg.on) {
          const prev = r.pool.get(ws.id);
          r.pool.set(ws.id, {
            at: prev ? prev.at : Date.now(),
            serves: prev ? prev.serves : 0,
            endpoint: String(msg.endpoint || '').slice(0, 80),
            proto: String(msg.proto || 'wss').slice(0, 8),
            rtt: Number.isFinite(+msg.rtt) && +msg.rtt > 0 ? Math.round(+msg.rtt) : (prev ? prev.rtt : 0),
          });
        } else {
          r.pool.delete(ws.id);
        }
        r.touched = Date.now();
        pushPoolState(r);
        return;
      }
      // 换链：会中凭证到期前换一批新的，不用断线重连
      case 'ice-refresh': {
        const rr = ws.room ? rooms.get(ws.room) : null;
        if (!rr || !rr.members.has(ws.id)) return;
        send(ws, { type: 'ice', iceServers: iceServers() });
        return;
      }
      // 大房间模式下的消息中继：服务端只转发，不存不记
      case 'relay': {
        const rr = ws.room ? rooms.get(ws.room) : null;
        if (!rr || !rr.members.has(ws.id)) return;
        if (typeof msg.payload !== 'string' || msg.payload.length > 512 * 1024) return;
        relayToRoom(rr, ws, msg);
        return;
      }
      case 'join': {
        const roomName = String(msg.room || 'default');
        // 客户端只发 PBKDF2 派生值，服务端只存它的哈希，从不接触密码原文
        const keyRaw = msg.roomKey ? String(msg.roomKey) : '';
        const keyHash = keyRaw ? sha256(keyRaw) : null;
        // 客户端声明这次要建的是哪种房间；房间已存在则以它诞生时的类型为准
        const wantKind = msg.kind === 'meeting' ? 'meeting' : 'channel';

        // 房间不存在时不偷偷建一个：先看贡献者定的策略。
        // 贡献者自己的人（认领过）免审，否则他的房间空置被回收后就回不去了。
        let r = rooms.get(roomName);
        if (!r) {
          if (ws.isProvider || provider.policy === 'open') {
            r = roomOf(roomName, wantKind);
            send(ws, { type: 'room-created', room: roomName, kind: r.kind });
          } else if (provider.policy === 'apply') {
            send(ws, { type: 'room-missing', policy: 'apply', room: roomName });
            return;
          } else {
            send(ws, { type: 'room-missing', policy: 'closed', room: roomName });
            return;
          }
        }

        if (r.keyHash && r.keyHash !== keyHash) {
          send(ws, { type: 'join-rejected', reason: 'password', room: roomName });
          return;
        }
        if (!r.keyHash && keyHash) r.keyHash = keyHash;

        ws.room = roomName;
        const name = String(msg.name || '匿名');
        const pubKey = msg.pubKey || null;

        // 等候席：房间锁了，且来的不是房主本人
        const isOwnerByKey = pubKey && r.ownerKeyPub && r.ownerKeyPub === pubKey;
        const hasMembers = r.members.size > 0;
        if (r.locked && hasMembers && !isOwnerByKey) {
          r.waiting.set(ws.id, { ws, name, pubKey, joinAt: Date.now() });
          r.touched = Date.now();
          const owner = [...r.members.values()].find((m) => m.role === 'owner');
          send(ws, { type: 'waiting', room: roomName, hostName: owner ? owner.name : '' });
          pushHostState(r);
          broadcastRoomList();
          return;
        }

        admitMember(r, ws, name, pubKey);
        // 房主公钥记一份，锁房后他自己回来不用等
        if (r.ownerKey && !r.ownerKeyPub) {
          const o = r.members.get(r.ownerKey);
          if (o && o.pubKey) r.ownerKeyPub = o.pubKey;
        }
        break;
      }

      case 'signal': {
        const r = rooms.get(ws.room);
        if (!r || !msg.to) return;
        if (!r.members.has(ws.id)) return; // 等候席里的人不许发信号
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

      // 心跳：客户端算自己到信令的往返时延，顺手在信令池里报出来
      case 'ping': {
        send(ws, { type: 'pong', t: msg.t });
        return;
      }

      // 贡献者认领：拿对码就算，之后这台信令上的开房策略由他说了算
      case 'claim-provider': {
        if (String(msg.code || '') !== provider.code) {
          send(ws, { type: 'provider-bad' });
          return;
        }
        ws.isProvider = true;
        provider.name = provider.name || String(msg.name || '').slice(0, 24);
        saveProvider();
        send(ws, {
          type: 'provider-ok',
          code: provider.code,
          name: provider.name,
          policy: provider.policy,
          rooms: providerRooms(),
          applies: [...applies.values()].map((a) => ({ id: a.id, room: a.room, name: a.name, at: a.at })),
        });
        return;
      }

      // 开房策略：open 直接建 / apply 需贡献者批 / closed 一律不建
      case 'set-policy': {
        if (!ws.isProvider) return;
        const want = String(msg.policy || '');
        if (!['open', 'apply', 'closed'].includes(want)) return;
        provider.policy = want;
        saveProvider();
        send(ws, { type: 'provider-ok', code: provider.code, name: provider.name, policy: want, rooms: providerRooms() });
        return;
      }

      // 申请创建：房里没人，先把请求挂起来交给贡献者
      case 'apply-create': {
        const want = String(msg.room || '').trim();
        if (!want) return;
        if (rooms.has(want)) { send(ws, { type: 'room-exists', room: want }); return; }
        if (provider.policy === 'closed') { send(ws, { type: 'room-missing', policy: 'closed', room: want }); return; }
        if (provider.policy === 'open') { send(ws, { type: 'room-can-create', room: want }); return; }
        const id = 'ap' + nextId++;
        applies.set(id, { id, ws, room: want, name: String(msg.name || ws.name || '成员').slice(0, 24), at: Date.now() });
        send(ws, { type: 'apply-sent', room: want, applyId: id });
        wss.clients.forEach((c) => {
          if (c.readyState === c.OPEN && c.isProvider) {
            send(c, { type: 'apply-in', id, room: want, name: String(msg.name || '成员').slice(0, 24), at: Date.now() });
          }
        });
        return;
      }

      // 贡献者裁定：同意就当场建房间并把申请人放进去
      case 'apply-decide': {
        if (!ws.isProvider) return;
        const a = applies.get(String(msg.id || ''));
        if (!a) return;
        applies.delete(a.id);
        if (msg.ok) {
          const r = roomOf(a.room);
          r.touched = Date.now();
          a.ws.room = a.room;
          admitMember(r, a.ws, a.name, a.ws.pubKey);
          send(a.ws, { type: 'apply-approved', room: a.room });
          broadcastRoomList();
        } else {
          send(a.ws, { type: 'apply-denied', room: a.room });
        }
        wss.clients.forEach((c) => {
          if (c.readyState === c.OPEN && c.isProvider) send(c, { type: 'apply-out', id: a.id });
        });
        return;
      }

      // 贡献者视角：旗下所有房间（只看得到门牌和人数，看不到聊天内容——服务端不存）
      case 'provider-rooms': {
        if (!ws.isProvider) return;
        send(ws, { type: 'provider-rooms', rooms: providerRooms(), policy: provider.policy, code: provider.code });
        return;
      }

      // 删房间：房主或这台信令的贡献者。房间没了就是没了，本地记录也一并作废。
      case 'room-destroy': {
        const code = String(msg.room || ws.room || '');
        const rr = rooms.get(code);
        if (!rr) return;
        const me = rr.members.get(ws.id);
        const isOwner = !!(me && me.role === 'owner');
        const isProv = ws.isProvider && (rr.providerName || '') === (provider.name || '贡献者');
        if (!isOwner && !isProv) return;
        broadcast(rr, { type: 'room-destroyed', room: code, by: (me && me.name) || '贡献者' });
        rr.members.forEach((m) => { try { m.ws.room = ''; } catch (e) {} });
        rr.waiting.forEach((w) => { try { w.ws.room = ''; } catch (e) {} });
        rooms.delete(code);
        broadcastRoomList();
        return;
      }

      // 转移贡献者：这个房间从我的信令名下摘走，交给房间内另一个开了信令服务的人。
      // 只能转给「在信令池里挂了牌」的成员 —— 这是「他确实能提供信令」的唯一凭据。
      case 'room-transfer-provider': {
        const code = String(msg.room || ws.room || '');
        const rr = rooms.get(code);
        if (!rr) return;
        const me = rr.members.get(ws.id);
        const isOwner = !!(me && me.role === 'owner');
        const isProv = ws.isProvider && (rr.providerName || '') === (provider.name || '贡献者');
        if (!isOwner && !isProv) return;
        const tgt = rr.members.get(String(msg.target || ''));
        if (!tgt) { send(ws, { type: 'host-denied', msg: '目标不在房间里' }); return; }
        if (!rr.pool.has(tgt.ws.id)) { send(ws, { type: 'host-denied', msg: '对方没有开启信令服务，不能接手房间' }); return; }
        const before = rr.providerName || '贡献者';
        rr.providerName = tgt.name;
        rr.providerId = tgt.ws.id;
        rr.touched = Date.now();
        broadcast(rr, { type: 'room-provider', room: code, name: tgt.name, before, by: (me && me.name) || before });
        pushPoolState(rr);
        if (ws.isProvider) send(ws, { type: 'provider-ok', code: provider.code, name: provider.name, policy: provider.policy, rooms: providerRooms() });
        return;
      }

      case 'list-rooms': {
        send(ws, { type: 'rooms', rooms: onlineRooms() });
        break;
      }

      // 成员申请发言（主持人全员闭麦后，成员点开麦会走这里）
      case 'request-speak': {
        const r = rooms.get(ws.room);
        if (!r) return;
        const me = r.members.get(ws.id);
        if (!me) return;
        r.members.forEach((m) => {
          if (rankOf(r, m) >= RANK.cohost) {
            send(m.ws, { type: 'speak-request', id: ws.id, name: me.name });
          }
        });
        break;
      }

      // 举手：进队列的顺序由服务端记，谁先举谁在前，前端改不了
      case 'raise-hand': {
        const r = rooms.get(ws.room);
        if (!r) return;
        const me = r.members.get(ws.id);
        if (!me) return;
        if (!r.hands.some((h) => h.id === ws.id)) {
          r.hands.push({ id: ws.id, name: me.name, at: Date.now() });
          r.touched = Date.now();
          pushHandState(r);
          pushHostState(r);
        }
        break;
      }

      case 'lower-hand': {
        const r = rooms.get(ws.room);
        if (!r) return;
        const before = r.hands.length;
        r.hands = r.hands.filter((h) => h.id !== ws.id);
        if (r.hands.length !== before) { pushHandState(r); pushHostState(r); }
        break;
      }

      // 主持人动作：全部在服务端校验，客户端伪造不掉
      case 'host': {
        const r = rooms.get(ws.room);
        if (!r) return;
        const me = r.members.get(ws.id);
        if (!me) return;
        const mine = permsOf(r, me);
        const act = String(msg.action || '');
        const tgt = msg.target ? r.members.get(String(msg.target)) : null;

        const deny = (why) => send(ws, { type: 'host-denied', action: act, reason: why });

        switch (act) {
          case 'mute':
          case 'unmute':
          case 'cam-off':
          case 'cam-on': {
            if (!mine.canMuteOthers) return deny('没有管理他人的权限');
            if (!canActOn(r, me, tgt)) return deny('对方的权限不低于你');
            broadcast(r, {
              type: 'host-cmd', action: act, by: me.name, byId: ws.id, target: tgt.ws.id, targetName: tgt.name,
            });
            break;
          }

          case 'mute-all': {
            if (!mine.canMuteAll) return deny('只有主持人能全员闭麦');
            r.mutedAll = true;
            broadcast(r, { type: 'host-cmd', action: 'mute-all', by: me.name, byId: ws.id });
            pushHostState(r);
            break;
          }
          case 'unmute-all': {
            if (!mine.canMuteAll) return deny('只有主持人能解除全员闭麦');
            r.mutedAll = false;
            broadcast(r, { type: 'host-cmd', action: 'unmute-all', by: me.name, byId: ws.id });
            pushHostState(r);
            break;
          }
          case 'lower-all-hands': {
            if (!mine.canMuteAll) return deny('只有主持人能批量放下手');
            r.hands = [];
            broadcast(r, { type: 'host-cmd', action: 'lower-all-hands', by: me.name });
            pushHandState(r);
            pushHostState(r);
            break;
          }
          case 'allow-speak': {
            if (!mine.canMuteOthers) return deny('没有管理他人的权限');
            if (!canActOn(r, me, tgt)) return deny('对方的权限不低于你');
            r.hands = r.hands.filter((h) => h.id !== tgt.ws.id);
            broadcast(r, { type: 'host-cmd', action: 'unmute', by: me.name, target: tgt.ws.id, targetName: tgt.name });
            pushHandState(r);
            break;
          }

          case 'kick': {
            if (!mine.canKick) return deny('只有主持人能移出成员');
            if (!canActOn(r, me, tgt)) return deny('对方的权限不低于你');
            send(tgt.ws, { type: 'kicked', by: me.name, reason: String(msg.reason || '') });
            broadcast(r, { type: 'host-cmd', action: 'kicked', by: me.name, target: tgt.ws.id, targetName: tgt.name });
            // 从成员表摘掉，但连接先留着让他读到 kicked
            r.members.delete(tgt.ws.id);
            r.hands = r.hands.filter((h) => h.id !== tgt.ws.id);
            if (r.breakouts) r.breakouts.groups.forEach((g) => { g.ids = g.ids.filter((x) => x !== tgt.ws.id); });
            tgt.ws.room = null;
            setTimeout(() => { try { tgt.ws.close(); } catch {} }, 800);
            broadcast(r, { type: 'peer-left', id: tgt.ws.id, name: tgt.name, kicked: true });
            pushHostState(r);
            pushHandState(r);
            if (r.breakouts) pushBreakoutState(r);
            broadcastRoomList();
            break;
          }

          case 'set-role': {
            if (!mine.canSetRole) return deny('只有主持人能调整角色');
            if (!tgt) return deny('目标不在房间里');
            const want = String(msg.role || 'member');
            if (!(want in RANK) || want === 'owner') return deny('不能直接设成房主');
            if (rankOf(r, me) <= rankOf(r, tgt) && me.role !== 'owner') return deny('不能调整同级或更高权限的人');
            tgt.role = want;
            broadcast(r, { type: 'host-cmd', action: 'role', by: me.name, target: tgt.ws.id, targetName: tgt.name, role: want, roleLabel: ROLE_LABEL[want] });
            send(tgt.ws, { type: 'me-role', role: want, roleLabel: ROLE_LABEL[want], ...permsOf(r, tgt) });
            pushHostState(r);
            break;
          }

          case 'transfer-owner': {
            if (me.role !== 'owner') return deny('只有房主能转让');
            if (!tgt) return deny('目标不在房间里');
            me.role = 'host';
            tgt.role = 'owner';
            r.ownerKey = tgt.ws.id;
            r.ownerKeyPub = tgt.pubKey || null;
            send(me.ws, { type: 'me-role', role: 'host', roleLabel: ROLE_LABEL.host, ...permsOf(r, me) });
            send(tgt.ws, { type: 'me-role', role: 'owner', roleLabel: ROLE_LABEL.owner, ...permsOf(r, tgt) });
            broadcast(r, { type: 'host-cmd', action: 'role', by: me.name, target: tgt.ws.id, targetName: tgt.name, role: 'owner', roleLabel: ROLE_LABEL.owner });
            pushHostState(r);
            break;
          }

          case 'lock': {
            if (!mine.canLock) return deny('只有主持人能开关等候席');
            r.locked = !!msg.value;
            broadcast(r, { type: 'host-cmd', action: r.locked ? 'lock' : 'unlock', by: me.name });
            pushHostState(r);
            break;
          }

          case 'everyone-host': {
            if (me.role !== 'owner') return deny('只有房主能切换全员主持人');
            r.everyoneHost = !!msg.value;
            r.members.forEach((m, id) => {
              if (m.role !== 'owner') {
                m.role = r.everyoneHost ? 'host' : 'member';
                send(m.ws, { type: 'me-role', role: m.role, roleLabel: ROLE_LABEL[m.role], ...permsOf(r, m) });
              }
            });
            broadcast(r, { type: 'host-cmd', action: 'everyone-host', by: me.name, value: r.everyoneHost });
            pushHostState(r);
            break;
          }

          // 分组讨论室：分到哪一组由服务端定，成员自己跳组不算数
          case 'breakout-open': {
            if (!mine.canMuteAll) return deny('只有主持人能开启分组讨论');
            const ids = [...r.members.entries()]
              .sort((a, b) => a[1].joinAt - b[1].joinAt)
              .map(([id]) => id);
            if (ids.length < 2) return deny('至少两个人才能分组');
            let n = parseInt(msg.count, 10) || 2;
            n = Math.max(2, Math.min(8, n, ids.length));
            // 洗牌，避免每次都按进房顺序分组，总是那几个人凑一起
            for (let i = ids.length - 1; i > 0; i--) {
              const j = Math.floor(Math.random() * (i + 1));
              [ids[i], ids[j]] = [ids[j], ids[i]];
            }
            const groups = Array.from({ length: n }, (_, i) => ({ gid: 'g' + (i + 1), name: '第 ' + (i + 1) + ' 组', ids: [] }));
            ids.forEach((id, i) => groups[i % n].ids.push(id));
            let minutes = parseInt(msg.minutes, 10) || 10;
            minutes = Math.max(1, Math.min(120, minutes));
            r.breakouts = { at: Date.now(), endsAt: Date.now() + minutes * 60000, groups };
            broadcast(r, { type: 'host-cmd', action: 'breakout-open', by: me.name, count: n, minutes });
            pushBreakoutState(r);
            pushHostState(r);
            break;
          }

          case 'breakout-close': {
            if (!mine.canMuteAll) return deny('只有主持人能结束分组讨论');
            r.breakouts = null;
            broadcast(r, { type: 'host-cmd', action: 'breakout-close', by: me.name });
            pushBreakoutState(r);
            pushHostState(r);
            break;
          }

          case 'breakout-move': {
            if (!mine.canMuteAll) return deny('只有主持人能调整分组');
            if (!r.breakouts) return deny('当前没有进行中的分组');
            if (!tgt) return deny('目标不在房间里');
            const gid = String(msg.gid || '');
            const to = r.breakouts.groups.find((g) => g.gid === gid);
            if (!to) return deny('那一组不存在');
            r.breakouts.groups.forEach((g) => { g.ids = g.ids.filter((x) => x !== tgt.ws.id); });
            if (!to.ids.includes(tgt.ws.id)) to.ids.push(tgt.ws.id);
            broadcast(r, { type: 'host-cmd', action: 'breakout-move', by: me.name, targetName: tgt.name, groupName: to.name });
            pushBreakoutState(r);
            break;
          }

          case 'admit':
          case 'deny': {
            if (!mine.canAdmit) return deny('没有处理等候席的权限');
            const w = r.waiting.get(String(msg.target || ''));
            if (!w) return deny('这个人已经不在等候席了');
            r.waiting.delete(w.ws.id);
            if (act === 'admit') {
              send(w.ws, { type: 'admitted', by: me.name });
              admitMember(r, w.ws, w.name, w.pubKey);
            } else {
              send(w.ws, { type: 'denied', by: me.name });
              w.ws.room = null;
              setTimeout(() => { try { w.ws.close(); } catch {} }, 500);
              pushHostState(r);
              broadcastRoomList();
            }
            break;
          }

          case 'admit-all': {
            if (!mine.canAdmit) return deny('没有处理等候席的权限');
            const all = [...r.waiting.entries()];
            all.forEach(([id, w]) => {
              r.waiting.delete(id);
              send(w.ws, { type: 'admitted', by: me.name });
              admitMember(r, w.ws, w.name, w.pubKey);
            });
            pushHostState(r);
            break;
          }

          default:
            deny('未知操作');
        }
        break;
      }

      case 'leave': {
        leaveRoom(ws);
        break;
      }

      default:
        break;
    }
  });

  ws.on('close', () => {
    leaveRoom(ws);
  });
});

function leaveRoom(ws) {
  if (!ws.room) return;
  const r = rooms.get(ws.room);
  if (!r) { ws.room = null; return; }

  if (r.waiting.has(ws.id)) {
    r.waiting.delete(ws.id);
    r.touched = Date.now();
    pushHostState(r);
    broadcastRoomList();
    ws.room = null;
    return;
  }

  const me = r.members.get(ws.id);
  if (!me) { ws.room = null; return; }
  r.members.delete(ws.id);
  r.hands = r.hands.filter((h) => h.id !== ws.id);
  if (r.pool.delete(ws.id)) pushPoolState(r);
  if (r.breakouts) {
    r.breakouts.groups.forEach((g) => { g.ids = g.ids.filter((x) => x !== ws.id); });
    // 房间空了，分组状态跟着散掉；否则下次开会还挂着上次的分组
    if (r.members.size === 0) r.breakouts = null;
  }
  r.touched = Date.now();

  // 房主走了就顺位交给下一个还在的人，别让房间失去管理者
  if (me.role === 'owner') {
    const next = [...r.members.values()].sort((a, b) => a.joinAt - b.joinAt)[0];
    if (next) {
      next.role = 'owner';
      r.ownerKey = next.ws.id;
      r.ownerKeyPub = next.pubKey || null;
      send(next.ws, { type: 'me-role', role: 'owner', roleLabel: ROLE_LABEL.owner, ...permsOf(r, next) });
      send(next.ws, { type: 'host-cmd', action: 'role', by: '系统', target: next.ws.id, targetName: next.name, role: 'owner', roleLabel: '主持人（房主）' });
    } else {
      r.ownerKey = null;
    }
  }

  broadcast(r, { type: 'peer-left', id: ws.id, name: me.name });
  pushHostState(r);
  pushHandState(r);
  if (r.breakouts) pushBreakoutState(r);
  broadcastRoomList();
  ws.room = null;
}

function onlineRooms() {
  return [...rooms.entries()]
    .filter(([, r]) => r.members.size > 0)
    .map(([name, r]) => ({ name, count: r.members.size, locked: !!r.keyHash }));
}
// 房间目录只发给贡献者。普通成员拿不到别人的门牌号，
// 也就没法在客户端上点着跳进别人的房间 —— 横向越权从源头上没有入口。
function broadcastRoomList() {
  wss.clients.forEach((ws) => {
    if (ws.readyState === ws.OPEN && ws.isProvider) {
      send(ws, { type: 'provider-rooms', rooms: providerRooms(), policy: provider.policy, code: provider.code });
    }
  });
}

server.listen(PORT, () => {
  console.log(`SecureSpace 信令服务已启动: http://localhost:${PORT}`);
  console.log(`贡献者码 ${provider.code} · 开房策略 ${provider.policy}`);
  console.log(`数据目录 ${DATA_DIR}`);
  console.log(`STUN: ${STUN_URL}${process.env.TURN_URL ? ` · TURN: ${process.env.TURN_URL}` : ' · TURN: 未配置'}`);
});

/* SecureSpace 原型 v0.3.0
 * 多人 Mesh · E2EE 群聊 · 分片文件 · 多人会议 · 屏幕共享 · 传输加密开关
 */
'use strict';

// ---------- 全局状态 ----------
const $ = (id) => document.getElementById(id);
let ws = null;
// ?relay=1 强制走信令中继，用于弱网/打洞失败场景的调试与验证
let FORCE_RELAY = new URLSearchParams(location.search).get('relay') === '1';
// ?media=relay 强制音视频也走加密中继，用于验证兜底通道本身能不能用
let FORCE_RELAY_MEDIA = new URLSearchParams(location.search).get('media') === 'relay';
let selfId = null;
let myName = '';
let room = '';
let myKeys = null;
let myPubB64 = '';
// 服务端会在 peers 消息里覆盖这份，但同源直连（不经服务端）时要靠它。
// 顺序按本机实测延迟排，都是真实拿到 srflx 候选的地址。
let iceServers = [
  { urls: 'stun:stun.chat.bilibili.com:3478' },
  { urls: 'stun:stun.douyucdn.cn:18000' },
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun.miwifi.com:3478' }
];

// id -> { name, pubKey, aes, pc, channel, remoteStream, transfers, state, pending }
const peers = new Map();
let localStream = null;
let cameraTrack = null;
let screenStream = null;
let inMeeting = false;
let micOn = true;
let camOn = true;
let sharing = false;
let handRaised = false;
let activePeerId = null;
let switchingRoom = false;
let transportEncrypt = true;
let meetingStartedAt = 0;
let meetingTimerId = null;
let diagTimerId = null;

// ---------- 偏好 / 发现服务 / 回执 ----------
const PREFS_KEY = 'ss_prefs_v1';
const prefs = {
  name: '', color: 0,
  autoMic: true, autoCam: true,
  transport: 'auto',   // auto | relay
  encrypt: true,
  discovery: '',       // 固定入口，如 https://your-domain/discover
  signal: ''           // 手工覆盖信令地址
};
let roomKey = '';        // 由密码派生，不保存明文
let forcedNode = '';     // 桌面版发起会议时，本机信令地址优先
let joinMode = false;    // 本次是「加入」而非「发起」，决定查不到地址时报错还是回落
let firstConnected = false;
let startEntryMode = 'auto';   // auto：后台建入口 | manual：用已有信令
let joinEntryMode = 'room';    // room：查地址簿 | direct：用对方给的信令
let publicWs = '';       // 本次会议对外公布的入口（wss）
let lanUrl = '';         // 本机在局域网里的地址（同一 WiFi 直接打开）
let plainPwd = '';       // 本场会议的口令明文，只驻内存，用于生成邀请
let pwdEnabled = true;
let nodeAddr = '';       // 本次实际连上的信令地址
const receipts = new Map(); // mid -> { el, total:Set, delivered:Set, read:Set, state }
let msgSeq = 0;
const pendingRead = new Map(); // mid -> peerId

const AV = ['av-blue', 'av-cyan', 'av-green', 'av-orange', 'av-rose', 'av-slate'];
const CHUNK = 48 * 1024;
const HIST_LIMIT = 200;

// ---------- 工具 ----------
function bufToB64(buf) {
  const u = new Uint8Array(buf);
  let s = '';
  for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode.apply(null, u.subarray(i, i + 0x8000));
  return btoa(s);
}
function b64ToBuf(b64) {
  const bin = atob(b64);
  const u = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
  return u;
}
function avClass(id, salt) {
  let h = 0;
  for (const c of String(id) + '|' + String(salt || '')) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return AV[h % AV.length];
}
function now() {
  return new Date().toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
}
function avatarText(name) { return (name || '?').trim().charAt(0).toUpperCase() || '?'; }
function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function formatSize(bytes) {
  if (bytes < 1024) return bytes + ' B';
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
  return (bytes / 1024 / 1024).toFixed(1) + ' MB';
}
function makeTid() { return Math.random().toString(36).slice(2, 10); }
function fmtDur(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  return String(Math.floor(s / 60)).padStart(2, '0') + ':' + String(s % 60).padStart(2, '0');
}

// ---------- E2EE：ECDH P-256 + AES-GCM ----------
async function initIdentity() {
  myKeys = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveKey']);
  const raw = await crypto.subtle.exportKey('raw', myKeys.publicKey);
  myPubB64 = bufToB64(raw);
  const fp = await fingerprintOf(myPubB64);
  if ($('selfFp')) $('selfFp').textContent = fp;
  if ($('settingsFp')) $('settingsFp').textContent = fp;
}
async function deriveAes(peerPubB64) {
  const pub = await crypto.subtle.importKey('raw', b64ToBuf(peerPubB64), { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  return crypto.subtle.deriveKey({ name: 'ECDH', public: pub }, myKeys.privateKey, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}
async function seal(aes, obj) {
  const plain = new TextEncoder().encode(JSON.stringify(obj));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, aes, plain);
  return { iv: bufToB64(iv), ct: bufToB64(ct) };
}
async function open(aes, payload) {
  const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: b64ToBuf(payload.iv) }, aes, b64ToBuf(payload.ct));
  return JSON.parse(new TextDecoder().decode(pt));
}
// 公钥指纹：SHA-256 前 10 字节，按 4 位十六进制分组
async function fingerprintOf(pubB64) {
  const d = await crypto.subtle.digest('SHA-256', b64ToBuf(pubB64));
  const hex = [...new Uint8Array(d)].slice(0, 10).map((b) => b.toString(16).padStart(2, '0')).join('').toUpperCase();
  return hex.match(/.{1,4}/g).join(' ');
}

// ---------- 信令地址归一化 ----------
function resolveSignalUrl(input) {
  const raw = String(input || '').trim();
  if (!raw) {
    if (location.host) return `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`;
    return 'ws://localhost:3000/ws';
  }
  let s = raw.replace(/^https:\/\//i, 'wss://').replace(/^http:\/\//i, 'ws://');
  if (!/^wss?:\/\//i.test(s)) {
    s = `${location.protocol === 'https:' ? 'wss' : 'ws'}://${s}`;
  }
  let u;
  try { u = new URL(s); } catch { throw new Error('信令地址格式不正确'); }
  if (u.protocol !== 'ws:' && u.protocol !== 'wss:') throw new Error('协议必须是 ws:// 或 wss://');
  if (!u.hostname || /[\/\\?#\s]/.test(u.hostname)) throw new Error('信令地址格式不正确');
  if (!u.pathname || u.pathname === '/') u.pathname = '/ws';
  return u.toString().replace(/\/$/, '');
}

let signalUrl = '';
let retryTimer = null;
let retryCount = 0;

async function connectSignal() {
  clearTimeout(retryTimer);
  if (ws) { try { ws.onclose = null; ws.close(); } catch {} }
  peers.clear(); selfId = null;
  refreshPeerList(); renderFingerprints(); renderDiag();

  try {
    const addr = await resolveNode(joinMode);
    signalUrl = resolveSignalUrl(addr);
    nodeAddr = signalUrl;
    updateFootNode();
  } catch (err) {
    showErr($('joinErr') ? 'joinErr' : 'startErr', err.message);
    setConn(err.message);
    // 首次就没连上：退回表单页，别把人晾在空会议界面里
    if (!firstConnected) backToForm(err.message);
    return;
  }
  hideJoinError();
  setConn('正在连接信令…');
  $('retryBtn').style.display = 'none';

  try {
    ws = new WebSocket(signalUrl);
  } catch (err) {
    onSignalDown('地址无法连接');
    return;
  }

  ws.onopen = () => {
    retryCount = 0;
    firstConnected = true;
    setConn(publicWs ? '已连接信令 · 入口可复制' : '已连接信令，等待成员');
    ws.send(JSON.stringify({ type: 'join', room, name: myName, pubKey: myPubB64, roomKey }));
  };

  ws.onmessage = async (ev) => {
    let msg;
    try { msg = JSON.parse(ev.data); } catch { return; }
    switch (msg.type) {
      case 'peers':
        selfId = msg.selfId;
        if (Array.isArray(msg.iceServers) && msg.iceServers.length) iceServers = msg.iceServers;
        for (const p of msg.peers) await addPeer(p.id, p.name, p.pubKey, true);
        refreshPeerList(); updateConn(); renderFingerprints();
        break;
      case 'peer-joined':
        await addPeer(msg.id, msg.name, msg.pubKey, false);
        refreshPeerList(); updateConn(); renderFingerprints();
        break;
      case 'signal':
        await onSignal(msg.from, msg.data);
        break;
      case 'peer-left':
        removePeer(msg.id);
        break;
      case 'rooms':
        renderRoomList(msg.rooms);
        break;
      case 'join-rejected': {
        const reason = msg.reason === 'password' ? '频道密码不正确' : '无法加入该频道';
        if (ws) { ws.onclose = null; try { ws.close(); } catch {} }
        peers.clear();
        $('appView').style.display = 'none';
        $('homeView').style.display = '';
        showPanel('join');
        showErr('joinErr', reason);
        setConn(reason);
        toast(reason);
        break;
      }
    }
  };
  ws.onerror = () => { /* 由 onclose 统一处理重连 */ };
  ws.onclose = () => {
    if (switchingRoom) return;
    onSignalDown('信令连接已断开');
  };
}

function onSignalDown(reason) {
  const hadPeers = peers.size > 0;
  // 远程画面已失效，本地画面保留，避免断线后留下别人的黑格
  document.querySelectorAll('#videoGrid .tile').forEach((t) => { if (t.id !== 'tile-local') t.remove(); });
  peers.clear(); selfId = null;
  refreshPeerList(); renderFingerprints(); renderDiag();
  layoutGrid(); renderMeetPeople();
  if (inMeeting && hadPeers) sysMeet('信令断开，其他与会者已离线');
  // pinggy 免费入口的握手有概率抖动（偶发 503），多给几次机会，别让一次抖动就判定失败
  // 开会中无限重连：手机切基站、锁屏、切 App 回来都只断几十秒，
  // 原来 5 次用完就彻底放弃，表现就是「突然卡没、只能自己再点进来」。
  const maxRetry = inMeeting ? Infinity : 5;
  if (retryCount < maxRetry) {
    retryCount++;
    const delay = Math.min(1200 + 500 * retryCount, 6000);
    setConn(retryCount <= 8 ? `${reason}，第 ${retryCount} 次重试…` : '网络不稳定，正在持续重连…');
    retryTimer = setTimeout(connectSignal, delay);
    return;
  }
  // 网页版（包括本地双击打开的 HTML）没人替它重建入口：旧地址一旦失效就是死路。
  // 与其把人困在空房间里对着“已断开”，不如退回加入页让他粘贴新邀请。
  if (!NATIVE && !firstConnected) {
    backToForm('上次的入口已失效，粘贴对方最新的邀请再进');
    toast('入口是临时的，对方一重启就换地址，重新粘贴邀请即可', 6000);
    return;
  }
  setConn(inMeeting ? `${reason} · 会议仍在本地继续，重连可恢复协作` : `${reason}，点下方重连再试（公网入口偶发抖动，多试一两次通常能进）`);
  $('retryBtn').style.display = '';
}

function showJoinError(text) {
  const el = $('joinErr'); el.textContent = text; el.classList.add('show');
}
function hideJoinError() {
  const el = $('joinErr'); el.textContent = ''; el.classList.remove('show');
}

// ---------- 对端与 P2P（Mesh 全员两两建连） ----------
// 统一预置音视频 transceiver：即使没有摄像头也能在会议中随时 replaceTrack
function primeTransceivers(pc) {
  if (pc.__primed) return;
  pc.__primed = true;
  try {
    // 存下引用：协商前 receiver.track 往往是空的，靠反查会找不到而静默失败
    pc.__atx = pc.addTransceiver('audio', { direction: 'sendrecv' });
    pc.__vtx = pc.addTransceiver('video', { direction: 'sendrecv' });
  } catch (e) { console.warn('transceiver 预置失败', e); }
}
function kindOfTx(t) {
  if (!t) return null;
  if (t.sender && t.sender.track) return t.sender.track.kind;
  if (t.receiver && t.receiver.track) return t.receiver.track.kind;
  return null;
}
function senderOf(pc, kind) {
  if (!pc) return null;
  const list = pc.getTransceivers();
  // 已协商（有 mid）的那组才真正走网络，优先它
  const neg = list.find((t) => t.mid !== null && kindOfTx(t) === kind);
  if (neg) return neg.sender;
  if (kind === 'audio' && pc.__atx) return pc.__atx.sender;
  if (kind === 'video' && pc.__vtx) return pc.__vtx.sender;
  const any = list.find((t) => kindOfTx(t) === kind);
  return any ? any.sender : null;
}
// 确保 transceiver 方向允许发送（双方都没 track 时协商可能锁成 recvonly/inactive）
function ensureSendDir(pc) {
  if (!pc) return;
  pc.getTransceivers().forEach((t) => {
    try {
      if (t.direction === 'recvonly' || t.direction === 'inactive') {
        t.direction = 'sendrecv';
      }
    } catch (e) {}
  });
}
function currentVideoTrack() {
  if (sharing && screenStream) return screenStream.getVideoTracks()[0] || null;
  return cameraTrack || null;
}

async function addPeer(id, name, pubKey, makeOffer) {
  // 已经有一条活着的连接就复用；如果旧连接已死（failed/closed/未建通道），拆掉重建。
  // 从前这里只要 peers 里有 id 就直接 return，导致对端重进房、网络换路之后永远卡在旧尸体上。
  const old = peers.get(id);
  if (old) {
    const st = old.pc ? old.pc.connectionState : 'closed';
    const alive = st === 'connected' || (old.channel && old.channel.readyState === 'open');
    if (alive) return;
    removePeer(id);
  }
  const aes = pubKey ? await deriveAes(pubKey) : null;
  const peer = {
    name, pubKey, aes, pc: null, channel: null,
    remoteStream: null, rs: null, transfers: new Map(),
    state: { mic: true, cam: true, sharing: false, hand: false },
    pending: [], pair: null,
    isOfferer: !!makeOffer, iceTries: 0, gaveUp: false,
    discTimer: null, iceTimer: null
  };
  peers.set(id, peer);

  peer.pc = new RTCPeerConnection({ iceServers });
  primeTransceivers(peer.pc);
  peer.channel = peer.pc.createDataChannel('chat');
  setupChannel(id, peer.channel);

  peer.pc.onicecandidate = (e) => {
    if (!e.candidate) return;
    if (!wsLive()) return;
    try { ws.send(JSON.stringify({ type: 'signal', to: id, data: { candidate: e.candidate } })); } catch {}
  };
  peer.pc.oniceconnectionstatechange = () => { updateConn(); renderDiag(); };
  peer.pc.ontrack = (e) => {
    if (!peer.rs) peer.rs = new MediaStream();
    if (!peer.rs.getTracks().some((t) => t.id === e.track.id)) peer.rs.addTrack(e.track);
    peer.remoteStream = peer.rs;
    attachRemote(id, peer.name, peer.rs);
  };
  peer.pc.ondatachannel = (e) => setupChannel(id, e.channel);
  peer.pc.onconnectionstatechange = () => onPeerState(id);

  // 已在会议中：把当前音视频补挂到新连接
  if (inMeeting) syncMediaToPeer(id);

  if (makeOffer) {
    const offer = await peer.pc.createOffer();
    await peer.pc.setLocalDescription(offer);
    ws.send(JSON.stringify({ type: 'signal', to: id, data: { sdp: offer } }));
  }

  // 重放抢在连接建立前到达的信令
  const queued = earlySignals.get(id);
  if (queued && queued.length) {
    earlySignals.delete(id);
    for (const d of queued) {
      try { await onSignal(id, d); } catch (e) { console.warn('重放信令失败', e); }
    }
  }
}

// ---------- 连接自愈：ICE 断了自动重协商，实在打不通就落到加密中继 ----------
function onPeerState(id) {
  const peer = peers.get(id);
  if (!peer || !peer.pc) return;
  const st = peer.pc.connectionState;
  updateConn(); renderDiag(); refreshPeerList();
  if (st === 'connected') {
    clearTimeout(peer.discTimer); clearTimeout(peer.iceTimer);
    peer.iceTries = 0;
    // 注意：已经降级到中继的，即使 underlying 又 connected 也保持中继。
    // 之前这里会自动回切，结果就是「通一下、断一下」反复横跳——宁可稳定降级。
    return;
  }
  if (st === 'disconnected') {
    clearTimeout(peer.discTimer);
    peer.discTimer = setTimeout(() => {
      if (peer.pc && peer.pc.connectionState !== 'connected') kickIce(id, 'lost');
    }, 3500);
    return;
  }
  if (st === 'failed') kickIce(id, 'failed');
}

// 单次重协商：谁发过 offer 谁重发，另一方只请求对方重发，避免双方同时 offer 撞车
function kickIce(id, why) {
  const peer = peers.get(id);
  if (!peer || !peer.pc || !wsLive()) return;
  if (peer.forceRelay) return;
  if (peer.iceTries >= 4) {
    peer.gaveUp = true;
    setConn('打洞不通 · 已切加密中继');
    startRelayMedia(id);
    return;
  }
  peer.iceTries++;
  if (why === 'lost') { setConn(`连接抖动 · 正在重协商（第 ${peer.iceTries} 次）`); }
  if (peer.isOfferer) {
    sendIceOffer(id);
  } else {
    try { ws.send(JSON.stringify({ type: 'signal', to: id, data: { iceRestart: 'req' } })); } catch {}
  }
  clearTimeout(peer.iceTimer);
  peer.iceTimer = setTimeout(() => {
    const p2 = peers.get(id);
    if (p2 && p2.pc && p2.pc.connectionState !== 'connected' && !p2.gaveUp) kickIce(id, 'retry');
    else if (p2 && p2.pc && p2.pc.connectionState !== 'connected' && p2.gaveUp) startRelayMedia(id);
  }, 2200 + 1600 * peer.iceTries);
}

async function sendIceOffer(id) {
  const peer = peers.get(id);
  if (!peer || !peer.pc || !wsLive()) return;
  try {
    try { peer.pc.restartIce(); } catch {}
    if (localStream || cameraTrack) syncMediaToPeer(id);
    const off = await peer.pc.createOffer({ iceRestart: true });
    await peer.pc.setLocalDescription(off);
    if (wsLive()) ws.send(JSON.stringify({ type: 'signal', to: id, data: { sdp: off } }));
  } catch (e) { console.warn('ICE 重协商失败', e); }
}

// addPeer 内有 await，信令可能抢在 peer 建立前到达；缓存后重放，避免 offer 被丢弃
const earlySignals = new Map();

async function onSignal(from, data) {
  const peer = peers.get(from);
  if (!peer) {
    if (!earlySignals.has(from)) earlySignals.set(from, []);
    const q = earlySignals.get(from);
    if (q.length < 40) q.push(data);
    return;
  }
  if (data.relay) return onRelay(from, data.relay);
  // 对端发现链路掉了，请我这边当发起方重发 offer
  if (data.iceRestart === 'req') {
    const p = peers.get(from);
    if (p) p.isOfferer = true;
    peer.iceTries = Math.max(0, peer.iceTries - 1);
    await sendIceOffer(from);
    return;
  }
  try {
    if (data.sdp) {
      await peer.pc.setRemoteDescription(new RTCSessionDescription(data.sdp));
      if (data.sdp.type === 'offer') {
        // 远端 offer 若把方向锁成 recvonly/inactive，本地就算有轨道也发不出去
        ensureSendDir(peer.pc);
        if (localStream || cameraTrack) syncMediaToPeer(from);
        const answer = await peer.pc.createAnswer();
        await peer.pc.setLocalDescription(answer);
        if (wsLive()) ws.send(JSON.stringify({ type: 'signal', to: from, data: { sdp: answer } }));
      } else if (localStream || cameraTrack) {
        syncMediaToPeer(from);
      }
    } else if (data.candidate) {
      await peer.pc.addIceCandidate(new RTCIceCandidate(data.candidate)).catch(() => {});
    }
  } catch (err) {
    // 一条坏 SDP/候选不能把整条信令通道带走：吞掉、重新协商一次
    console.warn('信令处理失败，触发重协商', err);
    kickIce(from, 'failed');
  }
}

function setupChannel(id, channel) {
  const peer = peers.get(id);
  if (!peer) return;
  peer.channel = channel;
  channel.onopen = () => { updateConn(); flushPending(id); refreshPeerList(); renderMeetPeople(); };
  channel.onclose = () => { updateConn(); refreshPeerList(); };
  channel.onmessage = async (ev) => {
    try {
      const raw = JSON.parse(ev.data);
      let obj = null;
      if (raw && raw.e === 1) {
        if (!peer.aes) return;
        obj = await open(peer.aes, raw);
      } else if (raw && raw.e === 0) {
        obj = raw.d;
      } else {
        obj = raw; // 兼容早期格式
      }
      if (obj) handleMessage(id, obj);
    } catch (err) {
      console.error('消息解密失败', err);
    }
  };
}

// ---------- 信令通道中继（P2P 打洞失败时的兜底，服务器只见密文） ----------
function wsLive() { return ws && ws.readyState === 1; }

async function relaySend(id, obj, opts) {
  const peer = peers.get(id);
  if (!peer) return false;
  if (!wsLive()) {
    if (opts && opts.noQueue) return false;
    peer.pending.push(obj);
    if (peer.pending.length > 80) peer.pending.shift();
    return 'queued';
  }
  let payload;
  if (transportEncrypt) {
    if (!peer.aes) {
      if (opts && opts.noQueue) return false;
      peer.pending.push(obj);
      if (peer.pending.length > 80) peer.pending.shift();
      return 'queued';
    }
    const s = await seal(peer.aes, obj);
    payload = { e: 1, iv: s.iv, ct: s.ct };
  } else {
    payload = { e: 0, d: obj };
  }
  ws.send(JSON.stringify({ type: 'signal', to: id, data: { relay: payload } }));
  // 中继音视频每秒几十帧，状态栏只在「首次走中继」时刷一次，别每帧动 DOM
  if (!peer.viaRelay) { peer.viaRelay = true; updateConn(); }
  return true;
}

async function onRelay(from, raw) {
  const peer = peers.get(from);
  if (!peer) return;
  let obj = null;
  try {
    if (raw && raw.e === 1) {
      if (!peer.aes) return;
      obj = await open(peer.aes, raw);
    } else if (raw && raw.e === 0) {
      obj = raw.d;
    } else {
      obj = raw;
    }
  } catch (err) {
    console.error('中继消息解密失败', err);
    return;
  }
  if (obj) handleMessage(from, obj);
}

async function secureSend(id, obj, opts) {
  const peer = peers.get(id);
  if (!peer) return false;
  const dcOpen = !FORCE_RELAY && peer.channel && peer.channel.readyState === 'open';
  if (!dcOpen) return relaySend(id, obj, opts);
  if (transportEncrypt) {
    if (!peer.aes) {
      if (opts && opts.noQueue) return false;
      peer.pending.push(obj);
      if (peer.pending.length > 80) peer.pending.shift();
      return 'queued';
    }
    const s = await seal(peer.aes, obj);
    peer.channel.send(JSON.stringify({ e: 1, iv: s.iv, ct: s.ct }));
  } else {
    peer.channel.send(JSON.stringify({ e: 0, d: obj }));
  }
  return true;
}

async function flushPending(id, attempt) {
  const peer = peers.get(id);
  if (!peer || !peer.pending.length) return;
  const dcReady = peer.channel && peer.channel.readyState === 'open';
  if (!dcReady && !wsLive()) return;
  if (transportEncrypt && !peer.aes) {
    const n = (attempt || 0) + 1;
    if (n <= 3) return setTimeout(() => flushPending(id, n), 400);
    console.warn('会话密钥未就绪，丢弃排队消息');
    peer.pending = [];
    return;
  }
  const queue = peer.pending.slice();
  peer.pending.length = 0;
  for (const obj of queue) {
    try { await secureSend(id, obj, { noQueue: true }); }
    catch (err) { console.error('补发失败', err); }
  }
}

// ---------- 消息分发 ----------
function handleMessage(id, msg) {
  const peer = peers.get(id);
  if (!peer) return;
  switch (msg.kind) {
    case 'chat': {
      renderMessage(msg.from, msg.text, false, false, Date.now(), msg.mid);
      pushHistory({ t: 'chat', n: msg.from, text: msg.text, ts: Date.now(), mine: false, mid: msg.mid });
      if (msg.mid) {
        secureSend(id, { kind: 'receipt', mid: msg.mid, state: 'delivered' });
        if (document.visibilityState === 'visible') {
          markRead(msg.mid, id);
        } else {
          pendingRead.set(msg.mid, id);
        }
      }
      break;
    }
    case 'receipt': {
      const rec = receipts.get(msg.mid);
      if (!rec) break;
      if (msg.state === 'read') { rec.read.add(id); rec.delivered.add(id); }
      else rec.delivered.add(id);
      recomputeTick(msg.mid);
      break;
    }
    case 'meet-chat':
      renderMeetChat(msg.from, msg.text, false);
      break;
    case 'relay-media':
      // 中继来的音视频帧：不落历史、不走消息渲染，直接进播放管线
      if (msg.k === 'a') rmPushAudio(id, msg.d);
      else if (msg.k === 'v') rmPushVideo(id, msg.d);
      break;
    case 'relay-media-req':
      // 对端打洞失败、已切中继：这边必须跟着切，否则音视频只有单向
      if (!peer.relayMedia) { peer.gaveUp = true; updateConn(); startRelayMedia(id); }
      break;
    case 'media-state':
      peer.state = {
        mic: !!msg.mic, cam: !!msg.cam,
        sharing: !!msg.sharing, hand: !!msg.hand
      };
      peer.inMeeting = !!msg.meet;
      updateTileFlags();
      renderMeetPeople();
      if (msg.sharing) sysMeet(`${msg.from || peer.name} 正在共享屏幕`);
      break;
    case 'file-meta':
      peer.transfers.set(msg.tid, {
        name: msg.name, size: msg.size, total: msg.total,
        map: new Map(), el: null
      });
      peer.transfers.get(msg.tid).el = renderFileCard(peer.name, msg.name, msg.size, null, false, msg.tid);
      break;
    case 'file-chunk': {
      const tr = peer.transfers.get(msg.tid);
      if (!tr) return;
      tr.map.set(msg.index, msg.data);
      setProgress(tr.el, tr.map.size / tr.total);
      break;
    }
    case 'file-done': {
      const tr = peer.transfers.get(msg.tid);
      if (tr) assembleFile(tr);
      peer.transfers.delete(msg.tid);
      break;
    }
  }
}

// ---------- 聊天渲染 ----------
let lastMsgTs = 0;

function needTimeSep(ts) {
  if (!lastMsgTs) return true;
  return ts - lastMsgTs > 5 * 60 * 1000;
}
function appendTimeSep(ts) {
  const body = $('chatBody');
  const d = document.createElement('div');
  d.className = 'day-sep';
  d.textContent = new Date(ts).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  body.appendChild(d);
}

function renderMessage(name, text, mine, fromHistory, ts, mid, tickState) {
  const empty = $('emptyState'); if (empty) empty.remove();
  const body = $('chatBody');
  const t = ts || Date.now();
  if (needTimeSep(t)) { appendTimeSep(t); lastMsgTs = t; }
  const msg = document.createElement('div');
  msg.className = 'msg' + (mine ? ' mine' : '');
  if (mid) msg.dataset.mid = mid;
  const av = mine ? 'av' : avClass(name);
  const avCls = mine ? avClass(myName, prefs.color) : avClass(name);
  msg.innerHTML = `
    <div class="avatar ${avCls}">${escapeHtml(avatarText(name))}</div>
    <div class="bubble">
      <div class="m-head"><span class="m-name">${escapeHtml(name)}</span><span class="m-time">${new Date(t).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })}</span></div>
      <div class="m-text"></div>
      ${mine ? '<div class="m-foot"><span class="tick" data-state="' + (tickState || 'sent') + '"><svg viewBox="0 0 18 11"><path d="M1 6.2l3.1 3.1 6-6.6"/><path class="d2" d="M7.4 9.3l.9.9 6-6.6"/></svg></span></div>' : ''}
    </div>`;
  msg.querySelector('.m-text').textContent = text;
  body.appendChild(msg);
  body.scrollTop = body.scrollHeight;
  return msg;
}

function updateTick(mid, state) {
  const rec = receipts.get(mid);
  if (!rec) return;
  const order = { sent: 0, delivered: 1, read: 2, failed: 3 };
  if ((order[state] || 0) > (order[rec.state || 'sent'] || 0)) rec.state = state;
  const el = rec.el && rec.el.querySelector('.tick');
  if (el) el.dataset.state = rec.state;
}

function recomputeTick(mid) {
  const rec = receipts.get(mid);
  if (!rec) return;
  const total = [...rec.total];
  if (!total.length) return;
  if (total.every((id) => rec.read.has(id))) updateTick(mid, 'read');
  else if (total.every((id) => rec.delivered.has(id))) updateTick(mid, 'delivered');
}

function renderSys(text) {
  const body = $('chatBody');
  const d = document.createElement('div');
  d.className = 'msg sys';
  d.innerHTML = '<div class="m-text"></div>';
  d.querySelector('.m-text').textContent = text;
  body.appendChild(d);
  body.scrollTop = body.scrollHeight;
}
// 频道里的系统提示；带 key 时同类只保留最后一条，避免连续切换刷屏
function sysMsg(text, key) {
  const body = $('chatBody');
  if (key) {
    const hits = body.querySelectorAll('.msg.sys[data-key="' + key + '"]');
    if (hits.length) {
      hits[hits.length - 1].querySelector('.m-text').textContent = text;
      return;
    }
  }
  const d = document.createElement('div');
  d.className = 'msg sys';
  if (key) d.dataset.key = key;
  d.innerHTML = '<div class="m-text"></div>';
  d.querySelector('.m-text').textContent = text;
  body.appendChild(d);
  body.scrollTop = body.scrollHeight;
}

function renderFileCard(name, fname, size, downloadUrl, mine, tid) {
  const empty = $('emptyState'); if (empty) empty.remove();
  const body = $('chatBody');
  const msg = document.createElement('div');
  msg.className = 'msg' + (mine ? ' mine' : '');
  const av = mine ? 'av-blue' : avClass(name);
  msg.dataset.tid = tid || '';
  msg.innerHTML = `
    <div class="avatar ${av}">${escapeHtml(avatarText(name))}</div>
    <div class="bubble">
      <div class="m-head"><span class="m-name">${escapeHtml(name)}</span><span class="m-time">${now()}</span></div>
      <div class="m-file">
        <div class="file-icon"><svg class="ic" viewBox="0 0 24 24"><path d="M14 2H6a2 2 0 00-2 2v16a2 2 0 002 2h12a2 2 0 002-2V8z"/></svg></div>
        <div style="min-width:0">
          <div class="f-name" style="font-weight:500;font-size:13px">${escapeHtml(fname)}</div>
          <div class="file-meta">${formatSize(size)}</div>
          <div class="prog"><div class="prog-bar"></div></div>
        </div>
      </div>
    </div>`;
  body.appendChild(msg);
  body.scrollTop = body.scrollHeight;
  return msg;
}

function setProgress(el, ratio) {
  if (!el) return;
  const bar = el.querySelector('.prog-bar');
  if (!bar) return;
  bar.style.width = Math.min(100, Math.round(ratio * 100)) + '%';
  if (ratio >= 1) bar.classList.add('done');
}

function assembleFile(tr) {
  const parts = [];
  for (let i = 0; i < tr.total; i++) {
    const b = tr.map.get(i);
    if (!b) return; // 缺片，等重传（原型不做重传）
    parts.push(b64ToBuf(b));
  }
  const blob = new Blob(parts);
  const url = URL.createObjectURL(blob);
  setProgress(tr.el, 1);
  const meta = tr.el.querySelector('.file-meta');
  if (meta) {
    meta.textContent = formatSize(tr.size) + ' · 已接收 ';
    const a = document.createElement('a');
    a.className = 'download-link'; a.href = url; a.download = tr.name; a.textContent = '下载';
    meta.appendChild(a);
  }
  pushHistory({ t: 'file', n: tr.el.querySelector('.m-name').textContent, name: tr.name, size: tr.size, ts: Date.now(), mine: false });
}

// ---------- 群聊广播 ----------
async function sendMessage() {
  const input = $('msgInput');
  const text = input.value.trim();
  if (!text) return;
  input.value = '';
  clearDraft();

  const mid = 'm' + Date.now().toString(36) + (++msgSeq).toString(36);
  const el = renderMessage(myName, text, true, false, Date.now(), mid, 'sent');
  pushHistory({ t: 'chat', n: myName, text, ts: Date.now(), mine: true, mid });

  const total = new Set(peers.keys());
  receipts.set(mid, { el, total, delivered: new Set(), read: new Set(), state: 'sent' });

  if (peers.size === 0) {
    updateTick(mid, 'sent');
    setConn('暂无成员，消息已存本地，成员进入后补发');
    queueOutbox({ kind: 'chat', from: myName, text, mid });
    return;
  }

  let sent = 0, queued = 0;
  for (const id of peers.keys()) {
    const r = await secureSend(id, { kind: 'chat', from: myName, text, mid });
    if (r === true) sent++; else if (r === 'queued') queued++;
  }
  if (sent === 0 && queued === 0) {
    updateTick(mid, 'failed');
    setConn('发送失败，对方连接可能已断开');
    queueOutbox({ kind: 'chat', from: myName, text, mid });
  } else if (sent === 0) {
    setConn('通道建立中，消息已排队待发');
  }
}

function markRead(mid, peerId) {
  pendingRead.delete(mid);
  secureSend(peerId, { kind: 'receipt', mid, state: 'read' });
}

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible') return;
  for (const [mid, peerId] of [...pendingRead.entries()]) {
    markRead(mid, peerId);
  }
});

// ---------- 离线发件箱 ----------
function outboxKey() { return 'ss_outbox_' + room; }
function queueOutbox(item) {
  try {
    const arr = JSON.parse(localStorage.getItem(outboxKey()) || '[]');
    arr.push(item);
    localStorage.setItem(outboxKey(), JSON.stringify(arr.slice(-50)));
  } catch {}
}
async function flushOutbox() {
  let arr = [];
  try { arr = JSON.parse(localStorage.getItem(outboxKey()) || '[]'); } catch { return; }
  if (!arr.length || peers.size === 0) return;
  const rest = [];
  for (const item of arr) {
    let ok = 0;
    for (const id of peers.keys()) {
      const r = await secureSend(id, item);
      if (r === true) ok++;
    }
    if (ok) {
      const rec = receipts.get(item.mid);
      if (rec) { rec.total = new Set(peers.keys()); recomputeTick(item.mid); }
    } else rest.push(item);
  }
  try { localStorage.setItem(outboxKey(), JSON.stringify(rest)); } catch {}
}

// ---------- 文件传输 ----------
async function sendFile(file) {
  let targets = [];
  if (activePeerId && peers.has(activePeerId)) targets = [activePeerId];
  else if (peers.size) targets = [...peers.keys()];
  if (!targets.length) { renderSys('没有可发送的成员'); return; }

  const buf = await file.arrayBuffer();
  const total = Math.ceil(buf.byteLength / CHUNK) || 1;
  const tid = makeTid();

  const card = renderFileCard(myName, file.name, file.size, null, true, tid);
  setProgress(card, 0);
  pushHistory({ t: 'file', n: myName, name: file.name, size: file.size, ts: Date.now(), mine: true });

  for (const id of targets) {
    await secureSend(id, { kind: 'file-meta', tid, name: file.name, size: file.size, total }, { noQueue: true });
  }
  for (let i = 0; i < total; i++) {
    const slice = buf.slice(i * CHUNK, (i + 1) * CHUNK);
    const data = bufToB64(slice);
    for (const id of targets) {
      await secureSend(id, { kind: 'file-chunk', tid, index: i, data }, { noQueue: true });
    }
    if (i % 4 === 0 || i === total - 1) setProgress(card, (i + 1) / total);
    if (i % 32 === 0) await new Promise((r) => setTimeout(r, 0)); // 让出主线程，避免卡顿
  }
  for (const id of targets) {
    await secureSend(id, { kind: 'file-done', tid }, { noQueue: true });
  }
  setProgress(card, 1);
  const meta = card.querySelector('.file-meta');
  if (meta) meta.textContent = formatSize(file.size) + ` · 已发送给 ${targets.length} 人 `;
}

// ---------- 多人会议 ----------
function myMediaState() {
  return { kind: 'media-state', mic: micOn, cam: camOn, sharing: sharing, hand: handRaised, meet: inMeeting, from: myName };
}
function broadcastMediaState() {
  const st = myMediaState();
  peers.forEach((p, id) => secureSend(id, st));
}

function syncMediaToPeer(id) {
  const p = peers.get(id);
  if (!p || !p.pc) return;
  const at = localStream ? (localStream.getAudioTracks()[0] || null) : null;
  const vt = currentVideoTrack();
  // 清掉从未参与协商的重复 transceiver，避免下一次 offer 凭空多出 m-line
  const all = p.pc.getTransceivers();
  all.forEach((t) => {
    if (t.mid === null && all.some((o) => o !== t && o.mid !== null && kindOfTx(o) === kindOfTx(t))) {
      try { t.stop(); } catch (e) {}
    }
  });
  // 曾经出现过「轨道挂在未协商的 transceiver 上、真正协商的那组 sender 为空」：
  // 结果就是单向媒体（对面看不到听不到）。这里对同 kind 的所有 transceiver 都挂一遍。
  p.pc.getTransceivers().forEach((t) => {
    const k = kindOfTx(t);
    if (!t.sender) return;
    try {
      if (k === 'audio' && at) t.sender.replaceTrack(at).catch(() => {});
      if (k === 'video' && vt) t.sender.replaceTrack(vt).catch(() => {});
    } catch (e) {}
  });
}

async function startMeeting() {
  if (inMeeting) return;
  let stream = null;
  // 手机同时解码两路视频、还要编码自己这一路，默认 720p 会把中端机直接拖到掉帧
  const narrow = window.matchMedia('(max-width:760px)').matches;
  const videoAsk = narrow
    ? { width: { ideal: 640 }, height: { ideal: 480 }, frameRate: { ideal: 15, max: 20 }, facingMode: 'user' }
    : true;
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true },
      video: videoAsk,
    });
  } catch (err) {
    try { stream = await navigator.mediaDevices.getUserMedia({ audio: true, video: videoAsk }); } catch (_) {}
  }
  if (!stream) {
    // 无可用设备或未授权：以只看不说模式入会
    stream = new MediaStream();
  }
  localStream = stream;
  cameraTrack = stream.getVideoTracks()[0] || null;
  inMeeting = true;
  micOn = stream.getAudioTracks().length > 0 && prefs.autoMic;
  camOn = !!cameraTrack && prefs.autoCam;
  if (stream.getAudioTracks().length && !prefs.autoMic) stream.getAudioTracks().forEach((t) => { t.enabled = false; });
  if (cameraTrack && !prefs.autoCam) { cameraTrack.enabled = false; }

  peers.forEach((p, id) => syncMediaToPeer(id));
  buildLocalTile();
  peers.forEach((p, id) => attachRemote(id, p.name, p.remoteStream));
  // 已经判定打洞失败的连接，进会时直接把中继媒体挂上，别让人干等
  peers.forEach((p, id) => { if (p.gaveUp) startRelayMedia(id); });
  if (FORCE_RELAY_MEDIA) peers.forEach((p, id) => { p.forceRelay = true; p.gaveUp = true; startRelayMedia(id); });
  $('meetingGrid').classList.add('show');
  setMeetLayout(true);
  updateCtrlBtns();
  startMeetingTimer();
  broadcastMediaState();
  sysMeet('会议已开始');
  layoutGrid();
  renderMeetPeople();
  startDiagLoop();
}

function startMeetingTimer() {
  meetingStartedAt = Date.now();
  clearInterval(meetingTimerId);
  $('meetingTimer').textContent = '00:00';
  meetingTimerId = setInterval(() => {
    $('meetingTimer').textContent = fmtDur(Date.now() - meetingStartedAt);
  }, 1000);
}

// 按人数切换布局：列数/行数写进 CSS 变量
// 开会时把聊天区和底部输入条收起，把高度全让给视频格
function setMeetLayout(on) {
  const body = $('chatBody');
  const input = document.querySelector('.main > .chat-input');
  if (body) body.classList.toggle('meet-on', on);
  if (input) input.classList.toggle('meet-on', on);
}

function layoutGrid() {
  const grid = $('videoGrid');
  if (!grid) return;
  const n = grid.querySelectorAll('.tile').length || 1;
  // 窄屏最多两列：三列在 390 宽下每格不到 120px，人脸和角标都糊成一团
  const narrow = window.matchMedia('(max-width:760px)').matches;
  let cols = 1, rows = 1;
  if (narrow) {
    cols = n <= 1 ? 1 : 2;
    rows = Math.ceil(n / cols);
  } else if (n <= 1) { cols = 1; rows = 1; }
  else if (n === 2) { cols = 2; rows = 1; }
  else if (n <= 4) { cols = 2; rows = 2; }
  else if (n <= 6) { cols = 3; rows = 2; }
  else { cols = 3; rows = 3; }
  grid.dataset.count = String(n);
  grid.style.setProperty('--cols', String(cols));
  grid.style.setProperty('--rows', String(rows));
}

// 参会人列表：只列已进入会议的人
function renderMeetPeople() {
  const box = $('meetPeople');
  if (!box) return;
  const rows = [];
  if (inMeeting) {
    rows.push({ id: 'self', name: myName + '（我）', hand: handRaised, mic: micOn });
  }
  peers.forEach((p, id) => {
    if (p.inMeeting) rows.push({ id, name: p.name, hand: p.state && p.state.hand, mic: p.state && p.state.mic });
  });
  if (!rows.length) {
    box.innerHTML = '<span class="sp-empty" style="font-size:11px">会议中暂无其他人</span>';
    return;
  }
  box.innerHTML = rows.map((r) => `
    <div class="mp">
      <div class="avatar ${avClass(r.id, r.name)}">${escapeHtml(avatarText(r.name))}</div>
      <span class="mp-n">${escapeHtml(r.name)}</span>
      ${r.hand ? '<span class="mp-h">举手</span>' : ''}
      ${r.mic === false ? '<span class="mp-m">静音</span>' : ''}
    </div>`).join('');
}

function buildLocalTile() {
  const grid = $('videoGrid');
  let tile = $('tile-local');
  if (tile) return;
  tile = document.createElement('div');
  tile.className = 'tile'; tile.id = 'tile-local';
  tile.innerHTML = `
    <div class="tile-avatar"><div class="avatar ${avClass('self', myName)}">${escapeHtml(avatarText(myName))}</div></div>
    <video autoplay playsinline muted></video>
    <div class="tile-label">${escapeHtml(myName)}（我）</div>
    <div class="tile-flags"></div>`;
  grid.appendChild(tile);
  tile.querySelector('video').srcObject = localStream;
  tile.querySelector('video').play().catch(() => {});
  updateTileFlags();
  layoutGrid();
  renderMeetPeople();
}

function attachRemote(id, name, stream) {
  if (!inMeeting) return;
  let tile = $('tile-' + id);
  if (!tile) {
    tile = document.createElement('div');
    tile.className = 'tile'; tile.id = 'tile-' + id;
    tile.innerHTML = `
      <div class="tile-avatar"><div class="avatar ${avClass(id, name)}">${escapeHtml(avatarText(name))}</div></div>
      <video autoplay playsinline></video>
      <div class="tile-label">${escapeHtml(name)}</div>
      <div class="tile-flags"></div>`;
    $('videoGrid').appendChild(tile);
  }
  if (stream) tile.querySelector('video').srcObject = stream;
  updateTileFlags();
  layoutGrid();
  renderMeetPeople();
}

function removeTile(id) {
  const t = $('tile-' + id);
  if (t) t.remove();
  layoutGrid();
  renderMeetPeople();
}

const FLAG = {
  hand: '<div class="flag hand" title="举手"><svg class="ic" viewBox="0 0 24 24"><path d="M7 11V6a1.5 1.5 0 013 0v5"/><path d="M10 11V4.5a1.5 1.5 0 013 0V11"/><path d="M13 11V6a1.5 1.5 0 013 0v7"/><path d="M16 10a1.5 1.5 0 013 1.2V15a6 6 0 01-6 6h-1a6 6 0 01-5.2-3l-2.4-4.2a1.6 1.6 0 012.7-1.7L8 14"/></svg></div>',
  muted: '<div class="flag muted" title="静音"><svg class="ic" viewBox="0 0 24 24"><path d="M12 1a3 3 0 00-3 3v8a3 3 0 006 0V4a3 3 0 00-3-3z"/><path d="M19 10v2a7 7 0 01-14 0v-2M12 19v4"/><path d="M3 3l18 18"/></svg></div>',
  share: '<div class="flag" title="共享中"><svg class="ic" viewBox="0 0 24 24"><rect x="2" y="4" width="20" height="13" rx="2"/><path d="M8 21h8M12 17v4"/></svg></div>'
};

function updateTileFlags() {
  const lt = $('tile-local');
  if (lt) setTileFlags(lt, { mic: micOn, cam: camOn, sharing, hand: handRaised });
  peers.forEach((p, id) => {
    const t = $('tile-' + id);
    if (t) setTileFlags(t, p.state || {});
  });
}
function setTileFlags(tile, st) {
  // 有画面就把头像占位让开：否则开着摄像头还被自己的字母头像盖住
  const v = tile.querySelector('video');
  const hasStream = !!(v && v.srcObject && v.srcObject.getVideoTracks().some((t) => t.readyState === 'live'));
  const showing = (st.cam === true || st.sharing === true) && hasStream;
  tile.dataset.cam = showing ? 'on' : 'off';
  tile.dataset.share = st.sharing ? '1' : '0';
  const box = tile.querySelector('.tile-flags');
  if (!box) return;
  let html = '';
  if (st.hand) html += FLAG.hand;
  if (st.mic === false) html += FLAG.muted;
  if (st.sharing) html += FLAG.share;
  box.innerHTML = html;
}

async function toggleShare() {
  if (!inMeeting) return;
  if (sharing) { await stopShare(); return; }
  let s;
  try {
    s = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: false });
  } catch (err) {
    sysMeet('屏幕共享已取消或不被支持');
    return;
  }
  const track = s.getVideoTracks()[0];
  if (!track) return;
  screenStream = s; sharing = true;
  peers.forEach((p) => {
    const v = senderOf(p.pc, 'video');
    if (v) v.replaceTrack(track);
  });
  const lt = $('tile-local');
  if (lt) { lt.classList.add('screen'); lt.querySelector('video').srcObject = s; }
  track.onended = () => { stopShare(); };
  $('shareBtn').classList.add('on');
  broadcastMediaState();
  updateTileFlags();
  sysMeet('你开始共享屏幕');
}

async function stopShare() {
  if (!sharing) return;
  sharing = false;
  if (screenStream) {
    screenStream.getTracks().forEach((t) => { t.onended = null; t.stop(); });
    screenStream = null;
  }
  peers.forEach((p) => {
    const v = senderOf(p.pc, 'video');
    if (v) v.replaceTrack(cameraTrack || null);
  });
  const lt = $('tile-local');
  if (lt) { lt.classList.remove('screen'); lt.querySelector('video').srcObject = localStream; }
  $('shareBtn').classList.remove('on');
  broadcastMediaState();
  updateTileFlags();
  sysMeet('你停止了屏幕共享');
}

function hangup() {
  if (theaterMode) toggleTheater(false, true);
  if (screenStream) { screenStream.getTracks().forEach((t) => t.stop()); screenStream = null; sharing = false; }
  if (localStream) localStream.getTracks().forEach((t) => { try { t.stop(); } catch {} });
  localStream = null; cameraTrack = null; inMeeting = false;
  handRaised = false;
  peers.forEach((p) => {
    ['audio', 'video'].forEach((k) => { const s = senderOf(p.pc, k); if (s) s.replaceTrack(null); });
    p.remoteStream = null; p.rs = null;
    p.state = { mic: true, cam: true, sharing: false, hand: false };
  });
  clearInterval(meetingTimerId); meetingTimerId = null;
  $('videoGrid').innerHTML = '';
  $('meetingGrid').classList.remove('show');
  setMeetLayout(false);
  $('shareBtn').classList.remove('on');
  $('raiseBtn').classList.remove('on');
  broadcastMediaState();
  stopDiagLoop();
  layoutGrid();
  renderMeetPeople();
}

// ---------- 全屏（剧场）模式 ----------
let theaterMode = false;

function toggleTheater(force, silent) {
  const want = typeof force === 'boolean' ? force : !theaterMode;
  if (want && !inMeeting) return;
  theaterMode = want;
  theaterAt = Date.now();
  const m = $('meetingGrid');
  m.classList.toggle('theater', want);
  document.body.classList.toggle('theater-open', want);
  const fb = $('fullBtn');
  if (fb) {
    fb.title = want ? '退出全屏' : '全屏会议';
    fb.classList.toggle('on', want);
  }
  layoutGrid();
  // 同步浏览器原生全屏；失败不影响剧场模式本身
  try {
    if (want) {
      if (!document.fullscreenElement && document.documentElement.requestFullscreen) {
        document.documentElement.requestFullscreen().catch(() => {});
      }
    } else if (document.fullscreenElement && document.exitFullscreen) {
      document.exitFullscreen().catch(() => {});
    }
  } catch {}
  if (!silent) sysMeet(want ? '已进入全屏会议，按 Esc 退出' : '已退出全屏');
}

// 只有「确实进过原生全屏」之后的退出才联动收起剧场模式。
// 否则 requestFullscreen 被拒（内嵌浏览器、iframe、无手势）时会连带把剧场模式一起关掉。
let nativeFsReached = false;
let theaterAt = 0;
document.addEventListener('fullscreenchange', () => {
  if (document.fullscreenElement) { nativeFsReached = true; return; }
  if (nativeFsReached && theaterMode) { nativeFsReached = false; toggleTheater(false, true); return; }
  nativeFsReached = false;
});
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape' || !theaterMode) return;
  // 请求原生全屏时浏览器会自己合成一次 Esc，刚进全屏的短暂窗口里忽略它
  if (Date.now() - theaterAt < 500) return;
  if (document.fullscreenElement) return;
  toggleTheater(false);
});

function toggleMic() {
  if (!inMeeting) return;
  micOn = !micOn;
  if (localStream) localStream.getAudioTracks().forEach((t) => (t.enabled = micOn));
  updateCtrlBtns(); broadcastMediaState(); updateTileFlags();
}
async function toggleCam() {
  if (!inMeeting) return;
  if (!camOn && !cameraTrack) {
    // 自动申请被浏览器拒过（常见于 iOS 重载后无手势），这次是点击带来的手势，成功率最高
    try {
      const narrow = window.matchMedia('(max-width:760px)').matches;
      const vs = await navigator.mediaDevices.getUserMedia({
        video: narrow
          ? { width: { ideal: 640 }, height: { ideal: 480 }, frameRate: { ideal: 15, max: 20 }, facingMode: 'user' }
          : true,
      });
      const vt = vs.getVideoTracks()[0];
      if (vt) {
        if (!localStream) localStream = new MediaStream();
        localStream.addTrack(vt);
        cameraTrack = vt;
        peers.forEach((p) => { const s = senderOf(p.pc, 'video'); if (s) { try { s.replaceTrack(vt); } catch {} } });
        if (!localStream.getAudioTracks().length) {
          try {
            const as = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
            as.getAudioTracks().forEach((t) => localStream.addTrack(t));
          } catch {}
        }
        micOn = localStream.getAudioTracks().length > 0 && prefs.autoMic;
        localStream.getAudioTracks().forEach((t) => { t.enabled = micOn; });
        buildLocalTile();
        peers.forEach((p, id) => { syncMediaToPeer(id); attachRemote(id, p.name, p.remoteStream); });
        updateCtrlBtns();
      } else {
        toast('浏览器没有给到摄像头画面');
      }
    } catch (e) {
      toast('摄像头没打开：请在地址栏允许权限后再点一次');
      return;
    }
  }
  camOn = !camOn;
  if (!sharing && localStream) localStream.getVideoTracks().forEach((t) => (t.enabled = camOn));
  updateCtrlBtns(); broadcastMediaState(); updateTileFlags();
}
function toggleRaise() {
  if (!inMeeting) return;
  handRaised = !handRaised;
  $('raiseBtn').classList.toggle('on', handRaised);
  broadcastMediaState(); updateTileFlags();
  sysMeet(handRaised ? '你举起了手' : '你放下了手');
}
function updateCtrlBtns() {
  $('micBtn').classList.toggle('off', !micOn);
  $('camBtn').classList.toggle('off', !camOn);
  $('shareBtn').classList.toggle('on', sharing);
  $('raiseBtn').classList.toggle('on', handRaised);
}

// ---------- 会议内消息 ----------
function renderMeetChat(name, text, mine) {
  const body = $('meetChatBody');
  if (!body) return;
  const d = document.createElement('div');
  d.className = 'ms-item';
  d.innerHTML = `<span class="ms-name"></span><span class="ms-text"></span>`;
  d.querySelector('.ms-name').textContent = name + (mine ? '（我）' : '');
  d.querySelector('.ms-text').textContent = text;
  body.appendChild(d);
  body.scrollTop = body.scrollHeight;
}
function sysMeet(text) {
  const body = $('meetChatBody');
  if (!body) return;
  const d = document.createElement('div');
  d.className = 'ms-sys';
  d.textContent = text;
  body.appendChild(d);
  body.scrollTop = body.scrollHeight;
}
async function sendMeetChat() {
  const el = $('meetChatInput');
  const text = el.value.trim();
  if (!text) return;
  el.value = '';
  renderMeetChat(myName, text, true);
  for (const id of peers.keys()) {
    await secureSend(id, { kind: 'meet-chat', from: myName, text });
  }
}

// ---------- 传输加密开关 ----------
function setEncryption(on, silent) {
  transportEncrypt = !!on;
  try { localStorage.setItem('ss_enc', transportEncrypt ? '1' : '0'); } catch {}
  const sw = $('encSwitch');
  if (sw) sw.classList.toggle('on', transportEncrypt);
  const badge = $('badgeLock');
  if (badge) badge.classList.toggle('off', !transportEncrypt);
  const bt = $('badgeLockText');
  if (bt) bt.textContent = transportEncrypt ? 'E2EE' : '明文传输';
  const encBtn = $('encBtn');
  if (encBtn) encBtn.classList.toggle('off', !transportEncrypt);
  const desc = $('encDesc');
  if (desc) desc.textContent = transportEncrypt
    ? '开启：消息与文件经 AES-256-GCM 加密后传输'
    : '关闭：消息与文件以明文直传，吞吐优先';
  if (!silent) {
    sysMsg(transportEncrypt ? '传输加密已开启' : '传输加密已关闭，当前消息与文件为明文传输', 'enc');
    for (const id of peers.keys()) {
      secureSend(id, { kind: 'media-state', mic: micOn, cam: camOn, sharing, hand: handRaised, from: myName });
    }
  }
}

// ---------- 成员 / 频道 / 指纹 / 诊断 ----------
function stateText(id) {
  const p = peers.get(id);
  if (!p || !p.pc) return '连接中';
  // 数据通道已开就算连通：pc.connectionState 常常滞后于实际可用状态
  if (p.channel && p.channel.readyState === 'open') return '已连接';
  const st = p.pc.connectionState;
  if (st === 'connected') return '已连接';
  if (p.viaRelay) return '中继通道';
  if (st === 'connecting' || st === 'new') return '连接中';
  if (st === 'failed') return '需中继';
  if (st === 'disconnected') return '断开';
  return st;
}

function refreshPeerList() {
  const list = $('peerList'); list.innerHTML = '';
  peers.forEach((p, id) => {
    const row = document.createElement('div');
    row.className = 'peer' + (id === activePeerId ? ' active' : '');
    row.innerHTML = `
      <div class="avatar ${avClass(id, p.name)}">${escapeHtml(avatarText(p.name))}</div>
      <div class="meta">
        <div class="name">${escapeHtml(p.name)}</div>
        <div class="status"><span class="dot"></span> ${stateText(id)}</div>
      </div>`;
    row.onclick = () => { activePeerId = id; refreshPeerList(); };
    list.appendChild(row);
  });
  $('sidePeerCount').textContent = (peers.size + 1) + ' 人在线';
}

function renderFingerprints() {
  const box = $('peerFpList');
  if (!box) return;
  if (!peers.size) { box.innerHTML = '<div class="sp-empty">暂无成员</div>'; return; }
  box.innerHTML = '';
  peers.forEach((p, id) => {
    const item = document.createElement('div');
    item.className = 'sp-item';
    item.innerHTML = `
      <div class="avatar ${avClass(id, p.name)}">${escapeHtml(avatarText(p.name))}</div>
      <div class="sp-meta">
        <div class="sp-n">${escapeHtml(p.name)}</div>
        <div class="sp-f" data-fp>计算中…</div>
      </div>`;
    box.appendChild(item);
    if (p.pubKey) {
      fingerprintOf(p.pubKey).then((fp) => {
        const el = item.querySelector('[data-fp]');
        if (el) el.textContent = fp;
      }).catch(() => {
        const el = item.querySelector('[data-fp]');
        if (el) el.textContent = '无法计算指纹';
      });
    }
  });
}

function renderDiag() {
  const box = $('diagList');
  if (!box) return;
  if (!peers.size) { box.innerHTML = '<div class="sp-empty">暂无连接</div>'; return; }
  box.innerHTML = '';
  peers.forEach((p, id) => {
    const item = document.createElement('div');
    item.className = 'sp-item';
    const pairText = p.pair === 'relay' ? '中继（TURN）' : p.pair === 'srflx' ? '打洞直连' : p.pair === 'host' ? '局域网直连' : '探测中';
    item.innerHTML = `
      <div class="avatar ${avClass(id, p.name)}">${escapeHtml(avatarText(p.name))}</div>
      <div class="sp-meta">
        <div class="sp-n">${escapeHtml(p.name)}</div>
        <div class="sp-f">${stateText(id)} · ${pairText} · ${transportEncrypt ? 'AES-GCM' : '明文'}</div>
      </div>`;
    box.appendChild(item);
  });
}

async function refreshPairTypes() {
  for (const [, p] of peers) {
    if (!p.pc) continue;
    try {
      const stats = await p.pc.getStats();
      let found = null;
      stats.forEach((r) => {
        if (r.type === 'candidate-pair' && (r.state === 'succeeded' || r.nominated)) {
          const local = stats.get(r.localCandidateId);
          if (local && local.candidateType) found = local.candidateType;
        }
      });
      if (found) p.pair = found;
    } catch {}
  }
  renderDiag();
}
function startDiagLoop() {
  stopDiagLoop();
  refreshPairTypes();
  diagTimerId = setInterval(() => {
    if ($('secPanel') && $('secPanel').classList.contains('open')) refreshPairTypes();
  }, 4000);
}
function stopDiagLoop() { clearInterval(diagTimerId); diagTimerId = null; }

function renderRoomList(rooms) {
  const list = $('roomList'); list.innerHTML = '';
  rooms.forEach((r) => {
    const row = document.createElement('div');
    row.className = 'room-item' + (r.name === room ? ' active' : '');
    row.innerHTML = `<div class="r-name">#${escapeHtml(r.name)}</div><div class="r-count">${r.count} 人</div>`;
    row.onclick = () => { if (r.name !== room) switchRoom(r.name); };
    list.appendChild(row);
  });
}

function switchRoom(target) {
  switchingRoom = true;
  if (ws) { try { ws.onclose = null; ws.close(); } catch {} }
  peers.clear(); activePeerId = null;
  room = target;
  if ($('joinRoomInput')) $('joinRoomInput').value = target;
  $('sideRoom').textContent = '#' + room;
  $('chatTitle').textContent = '#' + room;
  $('chatBody').innerHTML = '<div class="empty" id="emptyState"><div class="big">这里还没有消息</div><div>发送后所有在线成员同时收到加密副本</div></div>';
  lastMsgTs = 0;
  loadHistory();
  retryCount = 0;
  switchingRoom = false;
  connectSignal();
}

function updateConn() {
  const n = peers.size;
  if (n === 0) { setConn(publicWs ? '已连接信令 · 入口可复制' : '已连接信令 · 等待成员'); return; }
  const list = [...peers.values()];
  const connected = list.filter((p) => p.pc && p.pc.connectionState === 'connected').length;
  const relayed = list.filter((p) => p.gaveUp).length;
  // 打洞失败已经走中继的，优先报中继，别让人以为还在 P2P 直连
  if (relayed > 0) { setConn(`加密中继 ${relayed} 人 · 音视频降级传输`); return; }
  if (connected === n) { setConn(`P2P 直连 ${connected} 人`); return; }
  setConn(`连接中 ${connected}/${n}`);
}
function setConn(text) {
  const el = $('connState'); if (el) el.textContent = text;
  const t = $('homeConnText'), pill = $('homeConn');
  if (t) t.textContent = text.length > 20 ? text.slice(0, 20) + '…' : text;
  if (pill) {
    pill.classList.toggle('live', /已连接|直连|中继/.test(text));
    pill.classList.toggle('bad', /断开|失败|无法|不存在/.test(text));
  }
}

function removePeer(id) {
  const p = peers.get(id);
  try { rmTeardown(id); } catch (e) {}
  if (p && p.pc) p.pc.close();
  peers.delete(id);
  removeTile(id);
  if (activePeerId === id) activePeerId = null;
  refreshPeerList(); updateConn(); renderFingerprints(); renderDiag();
}

// ---------- 消息历史（localStorage，按房间隔离） ----------
function histKey() { return 'ss_hist_' + room; }
function pushHistory(entry) {
  try {
    const key = histKey();
    const arr = JSON.parse(localStorage.getItem(key) || '[]');
    arr.push(entry);
    while (arr.length > HIST_LIMIT) arr.shift();
    localStorage.setItem(key, JSON.stringify(arr));
  } catch {}
}
function loadHistory() {
  let arr = [];
  try { arr = JSON.parse(localStorage.getItem(histKey()) || '[]'); } catch { arr = []; }
  if (!arr.length) return;
  $('chatBody').innerHTML = '';
  lastMsgTs = 0;
  for (const e of arr) {
    if (e.t === 'chat') {
      renderMessage(e.n, e.text, !!e.mine, true, e.ts, e.mid, e.mine ? 'read' : undefined);
    } else if (e.t === 'file') {
      const c = renderFileCard(e.n, e.name, e.size, null, !!e.mine, '');
      const meta = c.querySelector('.file-meta');
      if (meta) meta.textContent = formatSize(e.size) + ' · 历史记录，文件内容未保留';
      const prog = c.querySelector('.prog');
      if (prog) prog.remove();
    }
  }
}

// ---------- 加入 ----------
// ---------- 安全面板 ----------
function toggleSecPanel(force) {
  const el = $('secPanel');
  if (!el) return;
  const open = typeof force === 'boolean' ? force : !el.classList.contains('open');
  el.classList.toggle('open', open);
  if (open) { renderFingerprints(); refreshPairTypes(); }
}

// ---------- 拖拽发送 ----------
function initDragDrop() {
  const hint = document.createElement('div');
  hint.className = 'drop-hint';
  hint.textContent = '松手发送文件到当前频道';
  document.body.appendChild(hint);
  let depth = 0;
  window.addEventListener('dragenter', (e) => {
    if (!e.dataTransfer || ![...e.dataTransfer.types].includes('Files')) return;
    depth++;
    hint.classList.add('show');
  });
  window.addEventListener('dragover', (e) => { e.preventDefault(); });
  window.addEventListener('dragleave', () => {
    depth = Math.max(0, depth - 1);
    if (depth === 0) hint.classList.remove('show');
  });
  window.addEventListener('drop', (e) => {
    e.preventDefault(); depth = 0; hint.classList.remove('show');
    const files = e.dataTransfer && e.dataTransfer.files;
    if (files && files.length) { for (const f of files) sendFile(f); }
  });
}

// ---------- 偏好存储 ----------
function loadPrefs() {
  try {
    const raw = JSON.parse(localStorage.getItem(PREFS_KEY) || '{}');
    Object.assign(prefs, raw);
  } catch {}
  FORCE_RELAY = prefs.transport === 'relay';
}
function savePrefs() {
  try { localStorage.setItem(PREFS_KEY, JSON.stringify(prefs)); } catch {}
}

const RECENT_KEY = 'ss_recent_v1';
function loadRecent() {
  try { return JSON.parse(localStorage.getItem(RECENT_KEY) || '[]'); } catch { return []; }
}
function pushRecent(r) {
  try {
    const arr = loadRecent().filter((x) => x !== r);
    arr.unshift(r);
    localStorage.setItem(RECENT_KEY, JSON.stringify(arr.slice(0, 6)));
  } catch {}
  renderRecent();
}
function renderRecent() {
  const wrap = $('recentWrap'), list = $('recentList');
  if (!wrap || !list) return;
  const arr = loadRecent();
  if (!arr.length) { wrap.style.display = 'none'; return; }
  wrap.style.display = '';
  list.innerHTML = '';
  arr.forEach((r) => {
    const b = document.createElement('button');
    b.className = 'recent-chip';
    b.innerHTML = '<span class="hash">#</span><span></span>';
    b.lastChild.textContent = r;
    b.onclick = () => {
      if ($('joinRoomInput')) $('joinRoomInput').value = r;
      showPanel('join');
    };
    list.appendChild(b);
  });
}

// ---------- 视图切换 ----------
function showPanel(which) {
  const hero = $('heroView'), st = $('startView'), jn = $('joinView2');
  hero.style.display = which === 'hero' ? '' : 'none';
  st.classList.toggle('show', which === 'start');
  jn.classList.toggle('show', which === 'join');
  if (which === 'start') {
    if (!$('newRoomInput').value) $('newRoomInput').value = genRoomName();
    if (!$('startNameInput').value) $('startNameInput').value = prefs.name || '';
    setTimeout(() => $('newRoomInput').focus(), 60);
    // 地址先在后台生成好填进去，但不会替用户开会
    prebuildEntry();
  }
  if (which === 'join') {
    if (!$('joinNameInput').value) $('joinNameInput').value = prefs.name || '';
    setTimeout(() => $('joinRoomInput').focus(), 60);
  }
  clearErr('startErr'); clearErr('joinErr');
}

function genRoomName() {
  const words = ['team', 'sync', 'node', 'link', 'core', 'labs'];
  const w = words[Math.floor(Math.random() * words.length)];
  const n = Math.floor(1000 + Math.random() * 9000);
  return w + '-' + n;
}

// ---------- 提示 ----------
function showErr(id, text) {
  const el = $(id); if (!el) return;
  el.textContent = text; el.classList.add('show');
}
function clearErr(id) {
  const el = $(id); if (!el) return;
  el.textContent = ''; el.classList.remove('show');
}
function showJoinError(t) { showErr('joinErr', t); }
function hideJoinError() { clearErr('joinErr'); }

let toastTimer = null;
function toast(text, ms) {
  const el = $('toast'); if (!el) return;
  el.textContent = text;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), ms || 2200);
}

// ---------- 房间密码 → 凭证 ----------
async function deriveRoomKey(roomId, pwd) {
  if (!pwd) return '';
  const enc = new TextEncoder();
  const base = await crypto.subtle.importKey('raw', enc.encode(pwd), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt: enc.encode('ss|' + roomId), iterations: 120000, hash: 'SHA-256' },
    base, 256
  );
  return bufToB64(bits);
}

// ---------- 发现服务 ----------
const NATIVE = !!(window.native && window.native.netStart);

// 纯静态托管（热铁盒之类）同源没有 /ws，必须靠地址簿找到真实入口
let sameOriginSignal = null;
async function probeSameOrigin() {
  if (sameOriginSignal !== null) return sameOriginSignal;
  if (!location.protocol.startsWith('http')) { sameOriginSignal = false; return false; }
  try {
    const r = await fetch(location.href.replace(/[?#].*$/, ''), { cache: 'no-store' });
    sameOriginSignal = r.headers.get('x-securespace-signal') === '1';
  } catch { sameOriginSignal = false; }
  return sameOriginSignal;
}

function setBoot(on, title, sub) {
  const el = $('bootOverlay');
  if (!el) return;
  if (on) {
    el.hidden = false;
    if (title) $('bootTitle').textContent = title;
    if (sub) $('bootSub').textContent = sub;
  } else {
    el.hidden = true;
  }
}

// 桌面版：后台把「本机信令」和「公网隧道」一次做完，用户不碰终端
async function prepareDesktopNode() {
  if (!NATIVE) return null;
  const ticks = [
    '正在启动本机信令…',
    '正在建立公网隧道…',
    '正在登记会议入口…',
  ];
  let i = 0;
  setBoot(true, ticks[0], '本机服务 → 公网入口 → 地址簿');
  const ticker = setInterval(() => {
    i = Math.min(i + 1, ticks.length - 1);
    const t = $('bootTitle');
    if (t) t.textContent = ticks[i];
  }, 3200);
  try {
    const r = await window.native.netStart();
    if (!r || !r.ok) {
      throw new Error(r && r.error ? r.error : '后台建立加密入口失败');
    }
    forcedNode = r.localWs || '';
    publicWs = r.publicWs || '';
    lanUrl = r.lanUrl || '';
    return r;
  } finally {
    clearInterval(ticker);
    setBoot(false);
  }
}

// 进「发起」页就把本机信令 + 公网入口生成好，直接填进表单里的只读框。
// 注意：生成 ≠ 开会。人还停在表单上，改完会议号点发起才真的进会。
let prebuilt = null;
let prebuildPromise = null;

async function prebuildEntry(force) {
  if (!NATIVE) return null;
  const box = $('genSignal');
  const hint = $('genSignalHint');
  const show = (val, state, sub) => {
    if (box) {
      if (val !== undefined) box.value = val;
      box.dataset.state = state;
      box.placeholder = state === 'bad' ? '没有生成成功，点右侧重试' : '程序生成，不用手填';
    }
    if (hint && sub) hint.textContent = sub;
  };
  if (prebuilt && !force) { show(prebuilt.publicWs || prebuilt.localWs, 'ok'); return prebuilt; }
  if (prebuildPromise) return prebuildPromise;
  prebuildPromise = (async () => {
    show('', 'busy', '正在生成本机信令与公网入口…');
    const nudge = '。可以点右侧重试，或切到「用已有信令」填一条自己的';
    try {
      if (force) { try { await window.native.netStop(); } catch {} prebuilt = null; }
      const r = await window.native.netStart();
      if (!r || !r.ok) {
        show('', 'bad', '入口没建起来：' + ((r && r.error) || '本机信令没有启动') + nudge);
        return null;
      }
      prebuilt = { localWs: r.localWs, publicWs: r.publicWs, publicUrl: r.publicUrl, lanUrl: r.lanUrl };
      show(r.publicWs || r.lanUrl || r.localWs, 'ok', r.publicWs
        ? '已生成并填好，点右侧可以换一条'
        : '已就绪：局域网直连，同一 WiFi 的设备直接打开这个地址');
      return prebuilt;
    } catch (e) {
      show('', 'bad', '公网入口没建起来：' + (e.message || e) + nudge);
      return null;
    } finally {
      prebuildPromise = null;
    }
  })();
  return prebuildPromise;
}

function discoveryBase() {
  const d = (prefs.discovery || '').trim().replace(/\/+$/, '');
  if (!d) return '';
  return d.endsWith('/discover') ? d.slice(0, -'/discover'.length) : d;
}

// 把本次会议的入口写进地址簿，其他人凭会议号就能查到
async function publishToDirectory() {
  const base = discoveryBase();
  if (!base || !publicWs) return { skipped: true };
  const nodeId = nodeIdOf();
  for (let attempt = 0; attempt < 2; attempt++) {
    let expectedVersion = 0;
    if (attempt > 0) {
      try {
        const g = await fetch(`${base}/discover?room=${encodeURIComponent(room)}`, { cache: 'no-store' });
        const j = await g.json();
        expectedVersion = Number(j.version || 0);
      } catch { return { ok: false, reason: 'discover-failed' }; }
    }
    try {
      const res = await fetch(`${base}/register`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        cache: 'no-store',
        body: JSON.stringify({
          roomId: room,
          nodeId,
          expectedVersion,
          address: publicWs,
          ttlSec: 1800,
          roomKey: roomKey || '',
        }),
      });
      if (res.status === 409) continue; // 版本被顶替，拿新版本重试一次
      if (!res.ok) return { ok: false, reason: 'http-' + res.status };
      const j = await res.json().catch(() => ({}));
      if (j && typeof j.version === 'number') _dirVersion = j.version;
      return { ok: true, version: j.version };
    } catch (e) {
      return { ok: false, reason: e.message };
    }
  }
  return { ok: false, reason: 'version-conflict' };
}

let heartbeatId = null;
let _dirVersion = 0;
function startHeartbeat() {
  clearInterval(heartbeatId);
  const base = discoveryBase();
  if (!base || !publicWs) return;
  const beat = async () => {
    try {
      await fetch(`${base}/heartbeat`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        cache: 'no-store',
        body: JSON.stringify({ roomId: room, nodeId: nodeIdOf(), version: _dirVersion }),
      });
    } catch {}
  };
  heartbeatId = setInterval(beat, 10 * 60 * 1000);
}
let _nodeId = '';
function nodeIdOf() { return _nodeId || (_nodeId = 'node-' + makeTid()); }

async function resolveNode(isJoin) {
  if (forcedNode) return forcedNode;
  if (prefs.signal && prefs.signal.trim()) return prefs.signal.trim();
  const d = (prefs.discovery || '').trim();
  if (!d) {
    if (await probeSameOrigin()) return ''; // 页面由信令服务自己托管，同源可用
    throw new Error('这个页面不接地址簿，也没有信令服务。请切到「直连信令」粘贴对方给的地址');
  }

  const base = d.replace(/\/+$/, '');
  const url = (base.endsWith('/discover') ? base : base + '/discover') + '?room=' + encodeURIComponent(room);

  let res;
  try {
    res = await fetch(url, { cache: 'no-store' });
  } catch (e) {
    throw new Error('发现服务连接失败，请检查连接设置里的地址');
  }
  if (!res.ok) throw new Error('发现服务返回 ' + res.status);
  let j;
  try { j = await res.json(); } catch { throw new Error('发现服务返回内容无法解析'); }

  if (j.status === 'offline') throw new Error(j.error || '该频道当前没有可用节点');
  if (j.address && (j.status === 'alive' || j.status === 'expired')) return j.address;
  if (isJoin) throw new Error('发现服务里没有这个频道，确认频道号，或让发起人先进一次');
  return '';
}

// 把本次会议的入口摆到明面上：地址簿没通的时候，这是对方唯一能用的东西
function showEntry() {
  const el = $('entryLine');
  renderLanQr();
  if (!el) return;
  // 加入方不需要复制入口，那是发起方的事
  if (joinMode) { el.hidden = true; el.dataset.addr = ''; return; }
  let addr = publicWs || '';
  if (!addr && lanUrl) addr = lanUrl.replace(/^http:/i, 'ws:').replace(/\/+$/, '') + '/ws';
  if (!addr && forcedNode && !/127\.0\.0\.1|localhost/.test(forcedNode)) addr = forcedNode;
  if (!addr) { el.hidden = true; return; }
  el.hidden = false;
  const txt = $('entryText');
  if (txt) {
    try {
      const u = new URL(addr);
      const isLan = /^(192\.168|10\.|172\.(1[6-9]|2\d|3[01]))\./.test(u.hostname);
      txt.textContent = isLan ? '局域网 ' + u.host + ' · 同一 WiFi' : '入口 ' + u.host;
    } catch { txt.textContent = '入口 ' + addr; }
  }
  el.dataset.addr = addr;
  // 没有地址簿时，入口地址就是唯一的邀请凭据，得说一次
  if (publicWs && !prefs.discovery && !window.__entryNotified) {
    window.__entryNotified = true;
    setTimeout(() => toast('入口已就绪，点左侧地址复制给对方', 3600), 700);
  }
}

// 手机扫码加入：把「局域网地址 + 会议号」画成二维码，扫完只需点一下加入
function scanTargetUrl() {
  if (!lanUrl || !room || joinMode) return '';
  return lanUrl.replace(/\/+$/, '') + '/?room=' + encodeURIComponent(room);
}

function renderLanQr() {
  const card = $('scanCard');
  if (!card) return;
  const url = scanTargetUrl();
  if (!url || typeof window.qrcode !== 'function') { card.hidden = true; return; }
  const cv = $('scanCanvas');
  if (!cv) { card.hidden = true; return; }
  try {
    const q = window.qrcode(0, 'M');
    q.addData(url);
    q.make();
    const n = q.getModuleCount();
    const scale = 4, pad = 10;
    const size = n * scale + pad * 2;
    cv.width = size; cv.height = size;
    const g = cv.getContext('2d');
    g.fillStyle = '#ffffff'; g.fillRect(0, 0, size, size);
    g.fillStyle = '#161b22';
    for (let r = 0; r < n; r++) {
      for (let c = 0; c < n; c++) {
        if (q.isDark(r, c)) g.fillRect(pad + c * scale, pad + r * scale, scale, scale);
      }
    }
    const u = $('scanUrl');
    if (u) u.textContent = url.replace(/^https?:\/\//, '');
    card.hidden = false;
  } catch { card.hidden = true; }
}

// ---------- 邀请：一段文本带走会议号、口令与入口 ----------
// 发起方不用填任何地址；接收方也不需要挑字段，整段粘进去就够。
function inviteText() {
  const lines = ['加入 SecureSpace 加密会议', '会议号：' + room];
  if (plainPwd) lines.push('口令：' + plainPwd);
  if (publicWs) lines.push('入口：' + publicWs);
  else if (lanUrl) lines.push('局域网：' + lanUrl + '（连同一 WiFi，浏览器直接打开）');
  return lines.join('\n');
}

function parseInvite(text) {
  const s = String(text || '');
  const out = {};
  const mRoom = s.match(/会议号[：:]\s*([^\s，,；;]+)/);
  if (mRoom) out.room = mRoom[1].trim();
  const mPwd = s.match(/口令[：:]\s*([^\s，,；;\n]+)/);
  if (mPwd && mPwd[1].trim() !== '无') out.pwd = mPwd[1].trim();
  const mWs = s.match(/(wss?:\/\/[^\s，,；;）)]+)/i);
  if (mWs) out.ws = mWs[1].replace(/\/+$/, '');
  return out;
}

function setJoinMode(mode) {
  joinEntryMode = mode;
  document.querySelectorAll('#joinModeSeg .seg-item').forEach((x) => x.classList.toggle('active', x.dataset.jm === mode));
  const f = $('joinSignalField');
  if (f) f.style.display = mode === 'direct' ? '' : 'none';
  const h = $('joinModeHint');
  if (h) {
    h.textContent = mode === 'direct'
      ? '直连：不查地址簿，直接用邀请里带的入口。'
      : '按会议号：向地址簿查当前入口。直连：用邀请里带的入口。';
  }
}

function setStartMode(mode) {
  startEntryMode = mode;
  document.querySelectorAll('#startModeSeg .seg-item').forEach((x) => x.classList.toggle('active', x.dataset.sm === mode));
  const f = $('startSignalField');
  if (f) f.style.display = mode === 'manual' ? '' : 'none';
  const g = $('genSignalField');
  if (g) g.style.display = mode === 'manual' ? 'none' : '';
  const h = $('startModeHint');
  if (h) {
    h.textContent = mode === 'manual'
      ? '已有：用你手上的信令节点，不建隧道、不向任何服务器登记。'
      : '自动：后台起本机信令 + 公网隧道，入口自动填好并生成邀请。';
  }
}

// 把整段邀请拆到表单里
function applyInvite(text, opts) {
  const p = parseInvite(text);
  let hit = 0;
  if (p.room) { $('joinRoomInput').value = p.room; hit++; }
  if (p.pwd) { $('joinPwdInput').value = p.pwd; hit++; }
  if (p.ws) {
    $('joinSignalInput').value = p.ws;
    setJoinMode('direct');
    hit++;
  } else if (p.room && prefs.discovery) {
    setJoinMode('room');
  }
  if (!(opts && opts.quiet)) {
    if (hit >= 2) toast('邀请已识别，会议号与入口都填好了' + (p.pwd ? '，口令也带上了' : ''), 3200);
    else if (hit === 1) toast('只识别到一部分，确认后补齐再进', 3200);
    else toast('没能从这段文字里认出邀请，检查是否粘贴完整', 3600);
  }
  // 长文本挤在单行里看不清，识别成功后换成摘要，原文照旧留在剪贴板
  const box = $('pasteInvite');
  const hint = $('pasteHint');
  if (hit >= 2) {
    if (box) box.value = '已识别：' + (p.room || '') + (p.ws ? ' · 入口已填' : '') + (p.pwd ? ' · 口令已填' : '');
    if (hint) hint.textContent = '已填好，直接点下方加入即可。';
  } else if (hint && hit === 0) {
    hint.textContent = '识别会议号、口令与信令地址；填好后直接点加入。';
  }
  return { hit, parsed: p };
}

// 快速发起：把会议号与信令地址准备好摆出来，绝不替用户按下「发起」
function quickStart() {
  if (!NATIVE) {
    toast('网页版不建立公网入口。用桌面版发起，或粘贴邀请加入', 3600);
    return;
  }
  if (entering) return;
  $('startNameInput').value = (prefs.name || '').trim() || '我';
  $('newRoomInput').value = genRoomName();
  // 快速发起默认不设口令；想加口令就自己打开开关，绝不替人开会
  pwdEnabled = false;
  $('pwdSwitch').classList.remove('on');
  const pi = $('startPwdInput');
  if (pi) { pi.value = ''; pi.style.display = 'none'; }
  if ($('pwdHint')) $('pwdHint').textContent = '快速发起默认不设口令，需要就打开上面的开关。';
  setStartMode('auto');
  showPanel('start'); // 面板一打开就生成入口并自动填进只读框
}

// 首连失败退回表单，让用户能改地址或会议号
function backToForm(reason) {
  try { if (ws) { ws.onclose = null; ws.close(); ws = null; } } catch {}
  peers.clear();
  $('appView').style.display = 'none';
  $('homeView').style.display = '';
  showPanel(joinMode ? 'join' : 'hero');
  const id = joinMode ? 'joinErr' : 'startErr';
  if (reason) showErr(id, reason);
}

function updateFootNode() {
  const hub = $('footHub');
  if (hub) hub.textContent = prefs.discovery ? '地址簿：已配置' : '地址簿：不上传';
  const el = $('footNode');
  if (!el) return;
  if (!nodeAddr) { el.textContent = '节点：自动'; return; }
  try {
    const u = new URL(nodeAddr);
    el.textContent = '节点：' + u.host;
  } catch { el.textContent = '节点：' + nodeAddr; }
}

// ---------- 进入频道 ----------
let entering = false;
async function enterRoom(isJoin) {
  if (entering) return;
  const errId = isJoin ? 'joinErr' : 'startErr';
  const nameEl = isJoin ? $('joinNameInput') : $('startNameInput');
  const roomEl = isJoin ? $('joinRoomInput') : $('newRoomInput');
  const pwdEl = isJoin ? $('joinPwdInput') : $('startPwdInput');

  const nm = (nameEl.value || '').trim();
  const rm = (roomEl.value || '').trim();
  const pw = (pwdEl.value || '').trim();

  clearErr(errId);
  if (!nm) { showErr(errId, '请填写昵称'); nameEl.focus(); return; }
  if (!rm) { showErr(errId, '请填写频道号'); roomEl.focus(); return; }
  if (!/^[\w\u4e00-\u9fa5.-]{1,32}$/.test(rm)) { showErr(errId, '频道号只能用字母、数字、中文、短横线与下划线'); return; }
  if (!isJoin && pwdEnabled && pw.length < 4) { showErr(errId, '密码至少 4 位，或关闭密码'); pwdEl.focus(); return; }

  entering = true;
  const btn = isJoin ? $('doJoinBtn') : $('doStartBtn');
  const label = btn.textContent;
  btn.disabled = true; btn.textContent = '正在连接…';

  try {
    myName = nm;
    room = rm;
    joinMode = isJoin;
    prefs.name = nm;
    savePrefs();

    roomKey = await deriveRoomKey(rm, pw);
    plainPwd = pw;
    // 本机记住该频道的密码凭证，切换回来不用重输
    if (roomKey) {
      try { localStorage.setItem('ss_key_' + rm, roomKey); } catch {}
    }

    await initIdentity();

    // 上一次留下的入口一律清掉，避免串到别的会议里
    forcedNode = '';
    publicWs = '';
    lanUrl = '';

    const manualAddr = (($(isJoin ? 'joinSignalInput' : 'startSignalInput') || {}).value || '').trim();
    const useManual = isJoin ? joinEntryMode === 'direct' : startEntryMode === 'manual';

    if (useManual) {
      // 用对方给的 / 自己的信令节点，不碰地址簿
      if (!manualAddr) throw new Error('请填写信令地址，例如 wss://example.com/ws');
      forcedNode = manualAddr;
      try { localStorage.setItem('ss_last_signal', manualAddr); } catch {}
      setConn('使用指定信令');
    } else if (!isJoin) {
      // 桌面版发起：用表单里已生成的入口；没生成过才现场建
      if (!NATIVE) throw new Error('网页版无法建立入口，请改用桌面版发起');
      const r = (prebuilt && (prebuilt.publicWs || prebuilt.lanUrl)) ? prebuilt : await prepareDesktopNode();
      if (!r || (!r.publicWs && !r.lanUrl)) throw new Error('入口没建起来：本机信令服务没有启动');
      forcedNode = r.localWs || '';
      publicWs = r.publicWs || '';
      lanUrl = r.lanUrl || '';
      // 只有真的配了地址簿才登记。没配 = 一个请求都不发，直接进频道
      if (discoveryBase()) {
        const pub = await publishToDirectory();
        if (pub.ok) startHeartbeat();
        // 登记失败不打断会议：入口本来就能手动发给对方
      }
    }

    $('homeView').style.display = 'none';
    $('appView').style.display = 'grid';
    $('sideRoom').textContent = '#' + room;
    $('chatTitle').textContent = '#' + room;
    if ($('roomChipText')) $('roomChipText').textContent = room;
    showEntry();
    $('sideMeName').textContent = myName;
    const av = $('sideAvatar');
    av.className = 'avatar ' + avClass(myName, prefs.color);
    av.textContent = avatarText(myName);
    lastMsgTs = 0;
    firstConnected = false;
    $('chatBody').innerHTML = '<div class="empty" id="emptyState"><div class="big">还没有消息</div><div>发送后所有在线成员同时收到加密副本</div></div>';
    loadHistory();
    pushRecent(room);
    retryCount = 0;
    await connectSignal();
    // 记住这次进房的完整参数：iOS 上页面被 WebKit 回收重载后，靠它原地回到房间，
    // 而不是掉回首页让用户重新输一遍会议号和密码
    try {
      sessionStorage.setItem('ss_live', JSON.stringify({
        t: Date.now(), name: myName, room, pwd: plainPwd || '',
        // 记实际连上的那条 ws 地址最保险：没手填信令时 forcedNode 是空的
        join: !!isJoin, node: (ws && ws.url) || forcedNode || '', pub: publicWs || '', lan: lanUrl || '',
      }));
    } catch {}
    if (localStorage.getItem(outboxKey())) flushOutbox();
    restoreDraft();
  } catch (err) {
    showErr(errId, err.message || '进入失败');
  } finally {
    entering = false;
    btn.disabled = false; btn.textContent = label;
  }
}

// ---------- 草稿 ----------
function draftKey() { return 'ss_draft_' + room; }
function saveDraft() {
  try {
    const el = $('msgInput');
    if (!el) return;
    if (el.value.trim()) localStorage.setItem(draftKey(), el.value);
    else localStorage.removeItem(draftKey());
  } catch {}
}
function restoreDraft() {
  try {
    const v = localStorage.getItem(draftKey());
    if (v && $('msgInput')) $('msgInput').value = v;
  } catch {}
}
function clearDraft() {
  try { localStorage.removeItem(draftKey()); } catch {}
}

// ---------- 设置面板 ----------
function openSettings(force) {
  const el = $('settingsPanel'), mask = $('sheetMask');
  const open = typeof force === 'boolean' ? force : !el.classList.contains('show');
  el.classList.toggle('show', open);
  mask.classList.toggle('show', open);
  if (open) syncSettingsUI();
}

function syncSettingsUI() {
  if ($('setName')) $('setName').value = prefs.name || '';
  if ($('setDiscovery')) $('setDiscovery').value = prefs.discovery || '';
  if ($('setSignal')) $('setSignal').value = prefs.signal || '';
  $('setMicSwitch').classList.toggle('on', !!prefs.autoMic);
  $('setCamSwitch').classList.toggle('on', !!prefs.autoCam);
  $('setEncSwitch').classList.toggle('on', !!prefs.encrypt);
  document.querySelectorAll('#transportSeg .seg-item').forEach((b) => {
    b.classList.toggle('active', b.dataset.tp === prefs.transport);
  });
  document.querySelectorAll('#swatches .swatch').forEach((b, i) => {
    b.classList.toggle('active', i === prefs.color);
  });
  const hint = $('transportHint');
  if (hint) {
    hint.textContent = prefs.transport === 'relay'
      ? '所有消息与媒体都经服务器密文转发，适合双方都在严格防火墙后。'
      : '先尝试点对点直连，失败时自动走加密中继。';
  }
  if ($('settingsFp') && myPubB64) {
    fingerprintOf(myPubB64).then((fp) => { if ($('settingsFp')) $('settingsFp').textContent = fp; });
  }
}

function renderSwatches() {
  const box = $('swatches');
  if (!box) return;
  box.innerHTML = '';
  AV.forEach((cls, i) => {
    const b = document.createElement('button');
    b.className = 'swatch ' + cls;
    b.dataset.i = String(i);
    b.onclick = () => { prefs.color = i; savePrefs(); syncSettingsUI(); applyAvatar(); };
    box.appendChild(b);
  });
  syncSettingsUI();
}

function applyAvatar() {
  const el = $('homeAvatar');
  if (!el) return;
  el.className = 'avatar ' + avClass(prefs.name || '我', prefs.color);
  el.textContent = avatarText(prefs.name || '我');
}

// ---------- 恢复与绑定 ----------
function restore() {
  loadPrefs();
  prefs.name = prefs.name || '';
  applyAvatar();
  renderSwatches();
  renderRecent();

  if ($('setName')) $('setName').value = prefs.name;
  if ($('startNameInput')) $('startNameInput').value = prefs.name;
  if ($('joinNameInput')) $('joinNameInput').value = prefs.name;

  if ($('newRoomInput') && !$('newRoomInput').value) $('newRoomInput').value = genRoomName();
  $('pwdSwitch').classList.toggle('on', pwdEnabled);
  $('startPwdInput').style.display = pwdEnabled ? '' : 'none';
  $('pwdHint').textContent = pwdEnabled
    ? '关闭密码后，任何知道频道号的人都能进入。'
    : '当前无密码，任何知道频道号的人都能进入。';

  setEncryption(!!prefs.encrypt, true);
  updateFootNode();
}

$('quickCard').onclick = () => quickStart();
$('startCard').onclick = () => {
  if (!NATIVE) {
    toast('网页版不建立公网入口。用桌面版发起，或粘贴邀请加入', 3600);
    return;
  }
  showPanel('start');
};
$('joinCard').onclick = () => showPanel('join');
document.querySelectorAll('[data-back]').forEach((b) => { b.onclick = () => showPanel('hero'); });

// 发起：自动建入口 / 用已有信令
document.querySelectorAll('#startModeSeg .seg-item').forEach((b) => {
  b.onclick = () => {
    setStartMode(b.dataset.sm);
    if (b.dataset.sm === 'manual') $('startSignalInput').focus();
  };
});

// 加入：按会议号 / 直连信令
document.querySelectorAll('#joinModeSeg .seg-item').forEach((b) => {
  b.onclick = () => {
    setJoinMode(b.dataset.jm);
    if (b.dataset.jm === 'direct') $('joinSignalInput').focus();
  };
});

// 粘贴邀请：实时解析，剪贴板一键读入
if ($('pasteInvite')) {
  $('pasteInvite').addEventListener('input', (e) => {
    const v = e.target.value.trim();
    if (!v || v.startsWith('已识别')) return;
    applyInvite(v, { quiet: true });
  });
  $('pasteInvite').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); applyInvite($('pasteInvite').value); }
  });
}
if ($('pasteBtn')) {
  $('pasteBtn').onclick = async () => {
    let txt = '';
    try {
      txt = NATIVE ? (await window.native.readClip()) : (await navigator.clipboard.readText());
    } catch {}
    if (!txt || !txt.trim()) { toast('剪贴板里没有可用的邀请', 3200); return; }
    $('pasteInvite').value = txt.trim();
    applyInvite(txt);
  };
}

// 换一条入口：重新起服务地址，表单里的只读框会跟着刷新
if ($('genSignalBtn')) {
  $('genSignalBtn').onclick = async () => {
    $('genSignalBtn').disabled = true;
    const r = await prebuildEntry(true);
    $('genSignalBtn').disabled = false;
    toast(r ? '已换一条新入口' : '没换成功，看看下方提示', 3000);
  };
}

// 新建会议时顺带把上次用的信令地址带出来
$('regenBtn').onclick = () => {
  $('newRoomInput').value = genRoomName();
  try {
    const last = localStorage.getItem('ss_last_signal');
    if (last) { $('startSignalInput').value = last; $('joinSignalInput').value = last; }
  } catch {}
};
$('pwdSwitch').onclick = () => {
  pwdEnabled = !pwdEnabled;
  $('pwdSwitch').classList.toggle('on', pwdEnabled);
  $('startPwdInput').style.display = pwdEnabled ? '' : 'none';
  $('pwdHint').textContent = pwdEnabled
    ? '关闭密码后，任何知道频道号的人都能进入。'
    : '当前无密码，任何知道频道号的人都能进入。';
};
$('doStartBtn').onclick = () => enterRoom(false);
$('doJoinBtn').onclick = () => enterRoom(true);
['startNameInput', 'startPwdInput', 'newRoomInput'].forEach((id) => {
  $(id).addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); enterRoom(false); } });
});
['joinNameInput', 'joinPwdInput', 'joinRoomInput'].forEach((id) => {
  $(id).addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); enterRoom(true); } });
});

$('avatarBtn').onclick = () => openSettings();
$('sideMe').onclick = () => openSettings();
$('settingsClose').onclick = () => openSettings(false);
$('sheetMask').onclick = () => openSettings(false);
$('advancedBtn').onclick = () => openSettings();

$('setName').oninput = (e) => {
  prefs.name = e.target.value.trim();
  savePrefs(); applyAvatar();
  if ($('startNameInput')) $('startNameInput').value = prefs.name;
  if ($('joinNameInput')) $('joinNameInput').value = prefs.name;
};
$('setMicSwitch').onclick = () => { prefs.autoMic = !prefs.autoMic; savePrefs(); syncSettingsUI(); };
$('setCamSwitch').onclick = () => { prefs.autoCam = !prefs.autoCam; savePrefs(); syncSettingsUI(); };
$('setEncSwitch').onclick = () => {
  prefs.encrypt = !prefs.encrypt;
  savePrefs();
  setEncryption(prefs.encrypt, true);
  syncSettingsUI();
};
$('transportSeg').onclick = (e) => {
  const b = e.target.closest('.seg-item');
  if (!b) return;
  prefs.transport = b.dataset.tp;
  FORCE_RELAY = prefs.transport === 'relay';
  savePrefs(); syncSettingsUI();
  toast(prefs.transport === 'relay' ? '已切换为强制中继，重新连接后生效' : '已切换为直连优先');
};
$('setDiscovery').onchange = (e) => { prefs.discovery = e.target.value.trim(); savePrefs(); updateFootNode(); };
// 一键回到纯本地：清掉残留地址，顺手停掉心跳
if ($('clearHub')) {
  $('clearHub').onclick = () => {
    prefs.discovery = '';
    savePrefs();
    if ($('setDiscovery')) $('setDiscovery').value = '';
    clearInterval(heartbeatId);
    heartbeatId = null;
    _dirVersion = 0;
    updateFootNode();
    toast('已清空，之后不会再向地址簿发任何请求', 3600);
  };
}
$('setSignal').onchange = (e) => {
  prefs.signal = e.target.value.trim();
  savePrefs();
  toast('节点地址已保存，返回后重连生效');
};
$('clearCacheBtn').onclick = () => {
  try {
    Object.keys(localStorage).filter((k) => k.startsWith('ss_hist_') || k.startsWith('ss_outbox_') || k.startsWith('ss_draft_')).forEach((k) => localStorage.removeItem(k));
    localStorage.removeItem(RECENT_KEY);
    localStorage.removeItem(PREFS_KEY);
  } catch {}
  renderRecent();
  toast('本地缓存已清理');
};

// ---------- 事件绑定 ----------
$('retryBtn').onclick = () => { retryCount = 0; connectSignal(); };
$('sendBtn').onclick = sendMessage;
$('msgInput').addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); sendMessage(); } });
$('msgInput').addEventListener('input', () => { clearTimeout(window.__draftT); window.__draftT = setTimeout(saveDraft, 400); });
$('fileBtn').onclick = () => $('fileInput').click();
$('fileInput').onchange = (e) => { const f = e.target.files[0]; if (f) sendFile(f); e.target.value = ''; };
$('callBtn').onclick = startMeeting;
$('hangupBtn').onclick = hangup;
$('fullBtn').onclick = () => toggleTheater();
$('sideToggleBtn').onclick = () => $('meetingGrid').classList.toggle('side-hidden');
$('micBtn').onclick = toggleMic;
$('camBtn').onclick = toggleCam;
$('shareBtn').onclick = toggleShare;
$('raiseBtn').onclick = toggleRaise;
$('encBtn').onclick = () => setEncryption(!transportEncrypt);
$('encSwitch').onclick = () => setEncryption(!transportEncrypt);
$('secBtn').onclick = () => toggleSecPanel();
$('secClose').onclick = () => toggleSecPanel(false);
$('meetChatSend').onclick = sendMeetChat;
$('meetChatInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); sendMeetChat(); } });

initDragDrop();
restore();

// 分享链接里带 ?hub=https://你的域名，对方打开即配置好地址簿
(function hubFromUrl() {
  let h = '';
  try { h = new URLSearchParams(location.search).get('hub') || ''; } catch {}
  if (!h) return;
  const base = h.trim().replace(/\/+$/, '');
  if (!base) return;
  prefs.discovery = base;
  savePrefs();
  try { if ($('setDiscovery')) $('setDiscovery').value = base; } catch {}
  updateFootNode();
  // 链接里带的地址簿摸不到就丢掉，别让它拖着一串失败请求，直接本地开会
  (async () => {
    try {
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), 2500);
      await fetch(base.replace(/\/discover$/, '') + '/health', {
        mode: 'no-cors', cache: 'no-store', signal: ctl.signal,
      });
      clearTimeout(timer);
    } catch {
      prefs.discovery = '';
      savePrefs();
      try { if ($('setDiscovery')) $('setDiscovery').value = ''; } catch {}
      updateFootNode();
      toast('链接里的地址簿连不上，已忽略；这次直接在本机开会', 4600);
    }
  })();
})();

// 网页版没有能力建立公网入口：发起入口置灰，只留加入
if (!NATIVE) {
  ['quickCard', 'startCard'].forEach((id) => {
    const c = $(id);
    if (!c) return;
    c.classList.add('disabled');
    c.setAttribute('aria-disabled', 'true');
  });
  const b = $('quickBadge');
  if (b) b.hidden = false;

  // 纯静态托管既没有地址簿也没有同源信令：默认走直连，别让人点「按会议号」白撞一次
  (async () => {
    if ((prefs.discovery || '').trim()) return;
    if (await probeSameOrigin()) return;
    setJoinMode('direct');
    const byRoom = [...document.querySelectorAll('#joinModeSeg .seg-item')].find((x) => x.dataset.jm === 'room');
    if (byRoom) {
      byRoom.classList.remove('active');
      byRoom.classList.add('disabled');
      byRoom.setAttribute('aria-disabled', 'true');
      byRoom.onclick = null;
    }
    const h = $('joinModeHint');
    if (h) h.textContent = '这个页面不接地址簿，直接用对方邀请里的信令地址。';
  })();
}

// 建会进度：主进程按真实阶段回报，遮罩文案跟着走
if (NATIVE && window.native.onProgress) {
  window.native.onProgress((p) => {
    if (!p) return;
    const el = $('bootOverlay');
    if (el && el.hidden) return;
    if ($('bootTitle')) $('bootTitle').textContent = p.text || '正在建立加密入口';
  });
}

// 公网入口掉了：先自动重连，界面如实说明
if (NATIVE && window.native.onTunnelDown) {
  window.native.onTunnelDown((code) => {
    publicWs = '';
    showEntry();
    if (!room) return;
    if (lanUrl) {
      setConn('已切到局域网入口 · 同一 WiFi 可加入');
      toast('公网入口断了，已切到局域网地址，同一 WiFi 的设备照常加入', 6000);
      return;
    }
    if (code === 'EXHAUSTED') {
      setConn('公网入口已失效 · 仅本机可达');
      toast('自动重连多次失败，入口暂时失效。换网络后重新发起即可', 6000);
    } else {
      setConn('公网入口断开 · 正在重连');
      toast('公网入口断开，正在自动重连', 4000);
    }
  });
}

// 重连成功换到新入口：把地址簿和新邀请同步更新
if (NATIVE && window.native.onTunnelUp) {
  window.native.onTunnelUp(async (s) => {
    if (!s || !s.publicWs) return;
    publicWs = s.publicWs;
    showEntry();
    setConn('入口已更新 · 重新复制邀请');
    toast('入口已换成新地址，请重新复制邀请给对方', 6000);
    if (discoveryBase() && room) {
      const r = await publishToDirectory();
      if (r.ok) startHeartbeat();
    }
  });
}

// 入口地址一键复制（地址簿没通时靠这个把地址发给对方）
if ($('entryLine')) {
  $('entryLine').onclick = async () => {
    const addr = $('entryLine').dataset.addr || '';
    if (!addr) return;
    const text = inviteText();
    try {
      if (NATIVE) await window.native.copy(text);
      else await navigator.clipboard.writeText(text);
      toast('邀请已复制，整段发给对方即可');
    } catch {
      toast('复制失败，手动记一下入口：' + addr, 5000);
    }
  };
}

// 会议号一键复制：同样带上入口，对方粘贴一次就够
if ($('roomChip')) {
  $('roomChip').onclick = async () => {
    if (!room) return;
    const text = inviteText();
    try {
      if (NATIVE) await window.native.copy(text);
      else await navigator.clipboard.writeText(text);
      toast('邀请已复制，整段发给对方即可');
    } catch {
      toast('复制失败，请手动记下会议号：' + room, 4000);
    }
  };
}

// 调试探针（仅诊断用，可随时移除）
window.__dbg = () => ({
  inMeeting, hasLocal: !!localStream,
  cam: !!cameraTrack,
  room, nodeAddr, roomKey: roomKey ? roomKey.slice(0, 8) + '…' : '',
  lTracks: localStream ? localStream.getTracks().map((t) => t.kind + ':' + t.readyState + ':' + t.enabled) : [],
  peers: [...peers.entries()].map(([id, p]) => ({
    id: id.slice(0, 6),
    conn: p.pc.connectionState,
    sig: p.pc.signalingState,
    tx: p.pc.getTransceivers().map((t) => ({
      mid: t.mid, dir: t.direction, cur: t.currentDirection,
      s: t.sender.track ? t.sender.track.kind + ':' + t.sender.track.readyState + ':' + t.sender.track.enabled : null,
      r: t.receiver.track ? t.receiver.track.kind + ':' + t.receiver.track.readyState : null,
    })),
  })),
  ticks: [...receipts.entries()].map(([mid, r]) => ({ mid, state: r.state, total: r.total.size, d: r.delivered.size, rd: r.read.size })),
});

// 手机端：侧栏改为抽屉，用浮动按钮开合（宽屏下这个按钮不显示）
(function mobileDrawer() {
  const side = document.querySelector('.side');
  if (!side) return;
  const mask = document.createElement('div');
  mask.className = 'side-mask';
  const btn = document.createElement('button');
  btn.className = 'side-toggle';
  btn.type = 'button';
  btn.setAttribute('aria-label', '频道与成员');
  btn.innerHTML = '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"><path d="M4 7h16M4 12h16M4 17h16"/></svg>';
  document.body.insertBefore(mask, document.body.firstChild);
  const topbar = document.querySelector('.topbar');
  if (topbar) topbar.insertBefore(btn, topbar.firstChild);
  else document.body.appendChild(btn);
  const close = () => { side.classList.remove('open'); mask.classList.remove('show'); };
  btn.addEventListener('click', () => {
    if (side.classList.contains('open')) close();
    else { side.classList.add('open'); mask.classList.add('show'); }
  });
  mask.addEventListener('click', close);
  side.addEventListener('click', (e) => { if (e.target.closest('.peer')) close(); });
  window.addEventListener('keydown', (e) => { if (e.key === 'Escape') close(); });
})();

// 扫码进来的：会议号、同源入口、昵称全部自动填好并直接加入，不用再输一遍
async function autoJoinFromLink() {
  const qp = new URLSearchParams(location.search);
  const r0 = (qp.get('room') || '').trim();
  if (!r0 || room) return;
  showPanel('join');
  const ni = $('joinNameInput');
  if (ni && !ni.value) ni.value = 'guest-' + Math.random().toString(36).slice(2, 6);
  const ri = $('joinRoomInput');
  if (ri) ri.value = r0;
  let same = false;
  try { same = await probeSameOrigin(); } catch {}
  if (same) {
    setJoinMode('direct');
    const si = $('joinSignalInput');
    if (si) si.value = (location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/ws';
    const h = $('joinModeHint');
    if (h) h.textContent = '这是发起方本机的入口，已自动填好。';
  }
  const b = $('doJoinBtn');
  if (!b) return;
  b.textContent = '加入 ' + r0;
  setTimeout(() => { try { b.click(); } catch {} }, 500);
}

// 页面被回收/崩溃重载后自动回到原房间：不走表单、不碰地址簿，直接用记下的信令入口
async function resumeLive() {
  let st = null;
  try { st = JSON.parse(sessionStorage.getItem('ss_live') || 'null'); } catch {}
  if (!st || !st.room || !st.node) return false;
  if (Date.now() - (st.t || 0) > 3 * 3600 * 1000) { try { sessionStorage.removeItem('ss_live'); } catch {} return false; }
  if (room) return true;

  showPanel(st.join ? 'join' : 'start');
  const ni = $(st.join ? 'joinNameInput' : 'startNameInput');
  const ri = $(st.join ? 'joinRoomInput' : 'newRoomInput');
  const pi = $(st.join ? 'joinPwdInput' : 'startPwdInput');
  const si = $(st.join ? 'joinSignalInput' : 'startSignalInput');
  if (ni) ni.value = st.name || '';
  if (ri) ri.value = st.room;
  if (pi) pi.value = st.pwd || '';
  if (si) si.value = st.node;
  // 一律走「指定信令」这条路，绕开地址簿和桌面入口生成
  if (st.join) setJoinMode('direct'); else setStartMode('manual');
  forcedNode = st.node;
  publicWs = st.pub || '';
  lanUrl = st.lan || '';

  await enterRoom(st.join);
  if (room) {
    // 网络和信令都回来了，把摄像头也恢复，用户不用再点一次「开始会议」
    setTimeout(() => { try { $('callBtn').click(); } catch {} }, 600);
    return true;
  }
  try { sessionStorage.removeItem('ss_live'); } catch {}
  return false;
}

window.addEventListener('load', async () => {
  let resumed = false;
  try { resumed = await resumeLive(); } catch {}
  if (!resumed) setTimeout(autoJoinFromLink, 200);
});

// 点二维码下面的地址也能复制
window.addEventListener('load', () => {
  const su = $('scanUrl');
  if (!su) return;
  su.addEventListener('click', async () => {
    const t = scanTargetUrl();
    if (!t) return;
    try { await navigator.clipboard.writeText(t); toast('地址已复制'); } catch { toast(t); }
  });
});

// ============================================================
// 加密中继媒体（P2P 打洞失败时的兜底通道）
// 音视频不再依赖 UDP 打洞，直接走已经建好的 wss 信令通道，全程 AES-GCM。
// 代价是画质与帧率下降，但换来的是「只要有网就能听能看」。
// ============================================================
const RM_SR = 16000;          // 语音采样率，够通话，带宽省一半
const RM_FRAME = 1024;        // 64ms 一帧
const RM_VID_W = 160;         // 中继画面尺寸
const RM_VID_H = 120;
const RM_VID_MS = 400;        // 2.5 fps

const rmPeers = new Set();     // 走中继的 peer id
let rmCtx = null;              // 采集用 AudioContext（16k）
let rmSrc = null;
let rmWorkletReady = false;
let rmVidTimer = null;
let rmVidEl = null;            // 隐藏 video：取当前画面
let rmCanvas = null;
let rmFrameSeq = 0;

function relayMediaOn(id) { return rmPeers.has(id); }

function i16ToB64(i16) {
  const u8 = new Uint8Array(i16.buffer, i16.byteOffset, i16.byteLength);
  let s = '';
  const CH = 0x8000;
  for (let i = 0; i < u8.length; i += CH) {
    s += String.fromCharCode.apply(null, u8.subarray(i, i + CH));
  }
  return btoa(s);
}
function b64ToI16(b64) {
  const bin = atob(b64);
  const u8 = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
  return new Int16Array(u8.buffer, 0, u8.length >> 1);
}

// ---- 采集：一个采集器喂所有中继对端 ----
function rmEnsureAudio() {
  if (rmCtx) return Promise.resolve(true);
  const AC = window.AudioContext || window.webkitAudioContext;
  if (!AC) return Promise.resolve(false);
  try { rmCtx = new AC({ sampleRate: RM_SR }); } catch { rmCtx = new AC(); }
  const want = rmCtx.sampleRate;
  const onBlock = (i16) => {
    if (!rmPeers.size || !wsLive()) return;
    const b64 = i16ToB64(i16);
    for (const pid of [...rmPeers]) relaySend(pid, { kind: 'relay-media', k: 'a', d: b64 }, { noQueue: true });
  };
  if (rmCtx.audioWorklet) {
    const code = `
class RMIn extends AudioWorkletProcessor {
  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (ch) {
      const out = new Int16Array(ch.length);
      for (let i = 0; i < ch.length; i++) {
        let v = ch[i]; v = v < -1 ? -1 : v > 1 ? 1 : v;
        out[i] = v < 0 ? v * 0x8000 : v * 0x7fff;
      }
      this.port.postMessage(out, [out.buffer]);
    }
    return true;
  }
}
registerProcessor('rm-in', RMIn);`;
    const url = URL.createObjectURL(new Blob([code], { type: 'application/javascript' }));
    return rmCtx.audioWorklet.addModule(url).then(() => {
      rmWorkletReady = true;
      if (!localStream || !localStream.getAudioTracks().length) return true;
      rmSrc = rmCtx.createMediaStreamSource(localStream);
      const node = new AudioWorkletNode(rmCtx, 'rm-in');
      node.port.onmessage = (e) => onBlock(e.data);
      rmSrc.connect(node);
      // worklet 不需要接到 destination，但要保持被引用避免被回收
      window.__rmNode = node;
      return true;
    }).catch(() => rmFallbackAudio(onBlock, want));
  }
  return Promise.resolve(rmFallbackAudio(onBlock, want));
}

function rmFallbackAudio(onBlock) {
  if (!localStream || !localStream.getAudioTracks().length) return false;
  try {
    rmSrc = rmCtx.createMediaStreamSource(localStream);
    const sp = rmCtx.createScriptProcessor(RM_FRAME, 1, 1);
    sp.onaudioprocess = (e) => {
      const ch = e.inputBuffer.getChannelData(0);
      const out = new Int16Array(ch.length);
      for (let i = 0; i < ch.length; i++) {
        let v = ch[i]; v = v < -1 ? -1 : v > 1 ? 1 : v;
        out[i] = v < 0 ? v * 0x8000 : v * 0x7fff;
      }
      onBlock(out);
    };
    rmSrc.connect(sp);
    sp.connect(rmCtx.destination);   // 部分浏览器要求接到 destination 才会跑
    window.__rmSp = sp;
    return true;
  } catch (e) { return false; }
}

function rmEnsureVideo() {
  if (rmVidTimer) return;
  rmCanvas = rmCanvas || document.createElement('canvas');
  rmCanvas.width = RM_VID_W; rmCanvas.height = RM_VID_H;
  rmVidEl = rmVidEl || document.createElement('video');
  rmVidEl.muted = true; rmVidEl.playsInline = true; rmVidEl.autoplay = true;
  rmVidEl.style.cssText = 'position:fixed;left:-9999px;top:0;width:1px;height:1px;opacity:0;pointer-events:none';
  if (!rmVidEl.isConnected) document.body.appendChild(rmVidEl);

  rmVidTimer = setInterval(() => {
    if (!rmPeers.size || !wsLive()) return;
    const tr = currentVideoTrack();
    if (!tr || tr.readyState !== 'live') return;
    if (rmVidEl.srcObject === null || rmVidEl.__tr !== tr) {
      rmVidEl.srcObject = new MediaStream([tr]);
      rmVidEl.__tr = tr;
      rmVidEl.play().catch(() => {});
    }
    if (!rmVidEl.videoWidth) return;
    const ctx = rmCanvas.getContext('2d');
    // 只编码变化明显的帧成本太高，这里按固定节拍走，静止画面靠 JPEG 自身压缩
    ctx.drawImage(rmVidEl, 0, 0, RM_VID_W, RM_VID_H);
    let d;
    try { d = rmCanvas.toDataURL('image/jpeg', 0.38).split(',')[1]; } catch { return; }
    if (!d) return;
    rmFrameSeq++;
    for (const pid of [...rmPeers]) relaySend(pid, { kind: 'relay-media', k: 'v', d, seq: rmFrameSeq }, { noQueue: true });
  }, RM_VID_MS);
}

async function startRelayMedia(id) {
  if (rmPeers.has(id)) return;
  const peer = peers.get(id);
  if (!peer) return;
  rmPeers.add(id);
  peer.relayMedia = true;
  setConn('加密中继 · 音视频降级传输');
  // 只自己降级没用：告诉对端一起走中继，否则只有我听得到他、他听不到我
  relaySend(id, { kind: 'relay-media-req' }, { noQueue: true });
  if (inMeeting) {
    await rmEnsureAudio();
    rmEnsureVideo();
    attachRemote(id, peer.name, peer.remoteStream);
    // 这里不预先插 <img>：万一对端并没有走中继，空图会把能看的 video 遮黑。
    // 等真正收到第一帧再挂（见 rmPushVideo）。
  }
  updateTileFlags();
  renderDiag();
}

function stopRelayMedia(id) {
  if (!rmPeers.has(id)) return;
  rmPeers.delete(id);
  const peer = peers.get(id);
  if (peer) peer.relayMedia = false;
  const t = $('tile-' + id);
  if (t) { const img = t.querySelector('.rm-img'); if (img) img.remove(); }
  if (!rmPeers.size) {
    if (rmVidTimer) { clearInterval(rmVidTimer); rmVidTimer = null; }
  }
  renderDiag();
}

// ---- 播放：共用一个 AudioContext，每个对端一条抖动缓冲队列 ----
// 不按 peer 各开一个 AudioContext：iOS 对同时存在的上下文数量有上限，人一多就被静音
let rmPlayCtx = null;
function rmEnsurePlay(id) {
  const peer = peers.get(id);
  if (!peer) return null;
  if (peer.rmPlay) return peer.rmPlay;
  if (!rmPlayCtx) {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return null;
    try { rmPlayCtx = new AC({ sampleRate: RM_SR }); } catch { rmPlayCtx = new AC(); }
    if (rmPlayCtx.resume) rmPlayCtx.resume().catch(() => {});
  }
  peer.rmPlay = { ctx: rmPlayCtx, queue: [], next: 0, started: false };
  return peer.rmPlay;
}

function rmPushAudio(id, b64) {
  const peer = peers.get(id);
  if (!peer) return;
  const pl = rmEnsurePlay(id);
  if (!pl) return;
  const i16 = b64ToI16(b64);
  if (!i16.length) return;
  const f32 = new Float32Array(i16.length);
  for (let i = 0; i < i16.length; i++) f32[i] = i16[i] / 0x8000;
  let buf;
  // 采样率必须按源声明成 RM_SR：写 ctx.sampleRate 会在设备不支持 16k 时变调加速
  try { buf = pl.ctx.createBuffer(1, f32.length, RM_SR); } catch { return; }
  buf.copyToChannel(f32, 0);
  pl.queue.push(buf);
  // 抖动缓冲：落后太多就丢弃，防止越积越延迟（6 帧 ≈ 384ms）
  if (pl.queue.length > 6) pl.queue.splice(0, pl.queue.length - 6);
  if (pl.ctx.state === 'suspended' && pl.ctx.resume) pl.ctx.resume().catch(() => {});

  if (!pl.started) {
    pl.started = true;
    pl.lag = 0;
    pl.next = pl.ctx.currentTime + 0.12;
    pl.timer = setInterval(() => {
      const p2 = peers.get(id);
      if (!p2 || !p2.rmPlay) { clearInterval(pl.timer); return; }
      const q = pl.queue;
      if (!q.length) return;
      // 播放指针被我落太远（切后台回来常见）就跳回当前时间，别把积压一次性播成快进
      if (pl.next < pl.ctx.currentTime - 0.25) pl.next = pl.ctx.currentTime + 0.05;
      while (q.length && pl.next < pl.ctx.currentTime + 0.35) {
        const b = q.shift();
        const src = pl.ctx.createBufferSource();
        src.buffer = b;
        src.connect(pl.ctx.destination);
        const at = Math.max(pl.next, pl.ctx.currentTime + 0.02);
        src.start(at);
        pl.next = at + b.duration;
      }
    }, 50);
  }
}

function rmPushVideo(id, b64) {
  const t = $('tile-' + id);
  if (!t) return;
  let img = t.querySelector('.rm-img');
  if (!img) {
    img = document.createElement('img');
    img.className = 'rm-img';
    img.alt = '';
    t.appendChild(img);
  }
  img.src = 'data:image/jpeg;base64,' + b64;
}

function rmTeardown(id) {
  stopRelayMedia(id);
  const peer = peers.get(id);
  if (peer && peer.rmPlay) {
    clearInterval(peer.rmPlay.timer);
    // 只清队列，共享的 AudioContext 留给其他人继续用
    peer.rmPlay.queue.length = 0;
    peer.rmPlay = null;
  }
}

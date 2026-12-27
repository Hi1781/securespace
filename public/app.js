/* SecureSpace v1.0.8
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
// 美颜管线：源视频 → 画布 → 出流轨道，状态提前声明，避免任何早期调用踩到暂时性死区
let beautyOn = false;
let beautyVideo = null;
let beautyCanvas = null;
let beautyCtx = null;
let beautyStream = null;
let beautyTrack = null;
let beautyRaf = 0;
let beautyFrameAt = 0;
const BEAUTY_FPS = 22;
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
  signal: '',          // 手工覆盖信令地址
  camId: '', micId: '', spkId: '',   // 记住上次选的设备
  quality: 480,        // 360 | 480 | 720
  mirror: true,        // 本地预览镜像
  smooth: 45, bright: 20, tone: 15,  // 美颜三档强度
  beauty: false,       // 进会时是否自动开美颜
  denoise: false,      // 进会时是否自动开智能降噪
  bigRoom: false       // 上次是否用的大房间模式（服务器转发）
};
let roomKey = '';        // 由密码派生，不保存明文
let forcedNode = '';     // 桌面版发起会议时，本机信令地址优先
let joinMode = false;    // 本次是「加入」而非「发起」，决定查不到地址时报错还是回落
let roomKind = 'channel';   // 当前房间类型：meeting 一进去就开会，channel 先进聊天
let pendingKind = 'channel';// 表单里准备建/进的房间类型，进房时带上去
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
    forcedExit = false;   // 新的一次连接，重新开始听角色变化
    setConn(publicWs ? '已连接信令 · 入口可复制' : '已连接信令，等待成员');
    ws.send(JSON.stringify({ type: 'join', room, name: myName, pubKey: myPubB64, roomKey, kind: roomKind }));
    rememberRoom(room);
    startPingLoop();
    // 认领贡献者：本机同源能自动拿到码，远程用户得手填一次
    if (provCode) setTimeout(() => claimProvider(provCode), 120);
  };

  ws.onmessage = async (ev) => {
    let msg;
    try { msg = JSON.parse(ev.data); } catch { return; }
    switch (msg.type) {
      // 大房间模式下服务端转发的消息（聊天、工具事件）。这条路径不加密，服务端可见。
      case 'pong':
        lastPongAt = Date.now();
        if (msg.t) {
          myRtt = Math.max(1, Date.now() - msg.t);
          if (myPoolOn) setTimeout(() => { try { setPool(true, true); } catch (e) {} }, 80);
        }
        break;
      case 'pool-state':
        applyPoolState(msg);
        break;
      case 'relay': {
        let payload = null;
        try { payload = JSON.parse(msg.payload); } catch { break; }
        if (!payload || typeof payload.kind !== 'string') break;
        handleRelay(msg.from, payload);
        break;
      }
      case 'ice':
        // 换链：新凭证直接进配置，已建立的 pc 不必重连，只是后续候选多一条新链路
        if (Array.isArray(msg.iceServers) && msg.iceServers.length) {
          iceServers = msg.iceServers;
          for (const p of peers.values()) {
            if (p.pc && p.pc.setConfiguration) {
              try { p.pc.setConfiguration({ iceServers }); } catch (e) {}
            }
          }
          if (window.SfuClient && window.SfuClient.setIce && window.SfuClient.isOn()) {
            try { window.SfuClient.setIce(iceServers); } catch (e) {}
          }
          scheduleIceRefresh(iceServers);
        }
        break;
      case 'peers':
        selfId = msg.selfId;
        if (Array.isArray(msg.iceServers) && msg.iceServers.length) iceServers = msg.iceServers;
        roleMap.clear();
        for (const p of msg.peers) { roleMap.set(p.id, p.role || 'member'); await addPeer(p.id, p.name, p.pubKey, true); }
        // 能收到 peers 就说明已经真的在房间里了，等候页该收起来
        showWaiting(false);
        applyMe(msg.me);
        applyRoomMeta(msg.room);
        waitingList = [];
        refreshHostUI();
        refreshPeerList(); updateConn(); renderFingerprints();
        scheduleHistorySync();
        rememberRoom(room);
        loadProviderCode();
        // 客户端默认就把自己的信令贡献进信令池（可关，选择记在本地）
        if (prefs.poolOn !== false) setTimeout(() => { if (!myPoolOn) setPool(true, true); }, 600);
        // 只有真进了房（拿到 peers）才切成会议形态：没进去就别替人家开会
        markJoined();
        break;
      case 'peer-joined':
        roleMap.set(msg.id, msg.role || 'member');
        await addPeer(msg.id, msg.name, msg.pubKey, false);
        refreshHostUI();
        refreshPeerList(); updateConn(); renderFingerprints();
        // 双向补齐：新人可能有更早的记录，老人也可能缺新人来之前那段
        scheduleHistorySync();
        break;
      case 'signal':
        await onSignal(msg.from, msg.data);
        break;
      case 'peer-left':
        roleMap.delete(msg.id);
        removePeer(msg.id);
        refreshHostUI();
        break;

      // ---- 会议管理 ----
      case 'host-state':
        applyRoomMeta(msg.room);
        waitingList = Array.isArray(msg.waiting) ? msg.waiting : [];
        refreshHostUI();
        break;
      case 'host-cmd':
        onHostCmd(msg);
        break;
      case 'me-role':
        applyMe(msg);
        // 被踢、被拒之后紧接着会有角色重算，别让那句提示盖掉真正的原因
        if (msg.roleLabel && !forcedExit) toast('你的会议身份变为：' + msg.roleLabel);
        if (inMeeting) { renderMeetPeople(); layoutGrid(); }
        break;
      case 'host-denied':
        toast(msg.reason || '这个操作被拒绝了');
        break;
      case 'waiting':
        showWaiting(true, msg.hostName ? ('主持人「' + msg.hostName + '」会决定是否放你进来') : '这个会议室开启了等候席');
        break;
      case 'admitted':
        showWaiting(false);
        setConn('主持人已放行，正在连接…');
        toast('主持人已放行');
        break;
      case 'denied':
        forcedExit = true;
        showWaiting(false);
        try { if (ws) { ws.onclose = null; ws.close(); } } catch {}
        backToForm(msg.by ? ('「' + msg.by + '」拒绝了你的加入请求') : '主持人拒绝了你的加入请求');
        break;
      case 'kicked':
        forcedExit = true;
        showWaiting(false);
        try { if (ws) { ws.onclose = null; ws.close(); } } catch {}
        backToForm(msg.by ? ('你已被「' + msg.by + '」移出会议') : '你已被移出会议');
        break;
      case 'speak-request':
        toast('「' + (msg.name || '成员') + '」申请发言');
        if (window.SSPWA) SSPWA.notify('有人申请发言', '「' + (msg.name || '成员') + '」举手了');
        if ($('hostPanel') && $('hostPanel').classList.contains('show')) renderHostPanel();
        break;
      case 'rooms':
        renderRoomList(msg.rooms);
        break;

      // ---- 房间归属 ----
      case 'room-created':
        rememberRoom(msg.room);
        break;
      case 'room-missing': {
        // 房间不存在。按贡献者定的策略分三种结果，绝不偷偷替人建一个。
        entering = false;
        const pol = msg.policy;
        backToForm('');   // 先退回表单页，弹窗叠在上面；不要在空会议界面里跟人说这个
        if (pol === 'closed') {
          showErr('joinErr', '此房间不存在，请检查是否输错房间号');
          break;
        }
        openSheet({
          title: '房间 ' + msg.room + ' 不存在',
          html: '<div class="ms" style="font-size:13px;line-height:1.7">这个房间号还没有人建。<br>可以现在向房主申请创建，批下来就直接进来。</div>',
          actions: [
            { label: '向房主申请创建', onClick: () => {
              closeSheet();
              try { ws.send(JSON.stringify({ type: 'apply-create', room: msg.room, name: myName })); } catch (e) {}
              showErr('joinErr', '房间号不存在，已向房主申请创建');
            } },
            { label: '取消', onClick: () => { closeSheet(); backToForm(''); } },
          ],
        });
        break;
      }
      case 'apply-sent':
        toast('已提交申请，等房主批准');
        break;
      case 'apply-approved':
        closeSheet();
        toast('申请已通过，正在进入房间');
        setTimeout(() => { if ($('joinRoomInput')) $('joinRoomInput').value = msg.room; enterRoom(true); }, 300);
        break;
      case 'apply-denied':
        closeSheet();
        backToForm('房主拒绝了这次创建申请');
        break;
      case 'room-destroyed':
        if (msg.room === room) {
          forgetRoom(msg.room);
          forcedExit = true;
          backToForm('房间已被' + (msg.by || '房主') + '删除');
        } else {
          forgetRoom(msg.room);
          renderMyRooms();
        }
        break;
      case 'room-provider':
        provRoomList = provRoomList.filter((r) => r.room !== msg.room);
        renderProviderBox();
        toast('房间 ' + msg.room + ' 已交给「' + msg.name + '」');
        break;
      case 'provider-ok':
        isProvider = true;
        provName = msg.name || '';
        provPolicy = msg.policy || 'apply';
        provRoomList = Array.isArray(msg.rooms) ? msg.rooms : [];
        provApplies = Array.isArray(msg.applies) ? msg.applies : provApplies;
        renderProviderBox();
        toast('你已是贡献者');
        break;
      case 'provider-bad':
        isProvider = false;
        try { localStorage.removeItem('ss_prov_code'); } catch {}
        toast('贡献者码不对');
        break;
      case 'provider-rooms':
        provPolicy = msg.policy || provPolicy;
        provRoomList = Array.isArray(msg.rooms) ? msg.rooms : [];
        renderProviderBox();
        break;
      case 'apply-in':
        provApplies.push({ id: msg.id, room: msg.room, name: msg.name, at: msg.at });
        renderProviderBox();
        toast('「' + msg.name + '」申请创建房间 ' + msg.room);
        if (window.SSPWA) SSPWA.notify('有人申请创建房间', '「' + msg.name + '」想在你这里开 ' + msg.room);
        break;
      case 'apply-out':
        provApplies = provApplies.filter((a) => a.id !== msg.id);
        renderProviderBox();
        break;
      case 'host-denied':
        toast(msg.msg || '这个操作不被允许');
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
      default:
        // 举手队列、分组状态这些由会议工具模块接管；没有它也不影响主流程
        if (window.MeetTools && MeetTools.onServerMessage(msg)) break;
        break;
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
  // 开了美颜就发画布那条，摄像头的原始轨道留给自己看画面用
  if (beautyOn && beautyTrack) return beautyTrack;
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

// ============================================================
// 会议管理：角色、权限、等候席、成员操作
// 权限由信令服务端裁定，前端只负责表现与执行下发指令。
// 这样即使有人改前端，也拿不到管理别人的能力。
// ============================================================
let myRole = 'member';
let forcedExit = false;   // 被踢或被拒后，不再接受角色变化提示
let myPerms = { rank: 0 };
let roomMeta = { locked: false, mutedAll: false, everyoneHost: false, ownerName: '', count: 0, waitingCount: 0 };
const roleMap = new Map();      // peerId -> role
let waitingList = [];
let speakReqPending = false;
let msTarget = null;            // 成员面板当前对象

const ROLE_TEXT = { owner: '房主', host: '管理员', cohost: '协管', member: '成员' };

function isHostish() { return (myPerms.rank || 0) >= 1; }
function isTopHost() { return (myPerms.rank || 0) >= 2; }

function applyMe(me) {
  if (!me) return;
  myRole = me.role || 'member';
  myPerms = Object.assign({ rank: 0 }, me);
  refreshHostUI();
}

function applyRoomMeta(r) {
  if (!r) return;
  roomMeta = Object.assign({}, roomMeta, r);
  // 主持人刚按了全员闭麦，或者我进来时房间就已经闭麦：一秒都别多响
  if (roomMeta.mutedAll && !isTopHost() && micOn && inMeeting) forceMic(false);
  refreshHostUI();
}

// 角色徽标、管理入口、等候席角标、全员闭麦横幅，全在这一个地方对齐
function refreshHostUI() {
  const chip = $('roleChip');
  if (chip) {
    const known = myPerms.rank !== undefined;
    chip.hidden = !known;
    chip.textContent = ROLE_TEXT[myRole] || '成员';
    chip.className = 'role-chip ' + (myRole === 'owner' ? 'owner' : myRole === 'host' ? 'host' : myRole === 'cohost' ? 'cohost' : '');
  }
  if ($('lockChip')) $('lockChip').hidden = !roomMeta.locked;

  const hb = $('hostBtn');
  if (hb) hb.hidden = !(isTopHost() || myPerms.canMuteOthers);

  const wb = $('waitBtn');
  if (wb) {
    const n = waitingList.length;
    wb.hidden = !(myPerms.canAdmit && n > 0);
    wb.textContent = '等候 ' + n;
    wb.classList.toggle('alert', n > 0);
  }

  const banner = $('muteBanner');
  if (banner) {
    banner.hidden = !roomMeta.mutedAll;
    const t = $('muteBannerText');
    if (t) {
      t.textContent = roomMeta.mutedAll
        ? (isTopHost() ? '已全员闭麦，成员可申请发言' : '主持人已全员闭麦')
        : '';
    }
    const sb = $('speakReqBtn');
    if (sb) {
      sb.hidden = isTopHost();
      sb.disabled = speakReqPending;
      sb.textContent = speakReqPending ? '已申请' : '申请发言';
    }
  }

  if ($('hostPanel') && $('hostPanel').classList.contains('show')) renderHostPanel();
}

function sendHost(action, extra) {
  if (!wsLive()) { toast('信令未连接，稍后再试'); return; }
  try { ws.send(JSON.stringify(Object.assign({ type: 'host', action }, extra || {}))); } catch { toast('发送失败'); }
}

// 不受「全员闭麦」限制的物理开关，只有本机指令和执行主持人指令才走这里
function forceMic(on) {
  micOn = !!on;
  if (localStream) localStream.getAudioTracks().forEach((t) => { t.enabled = micOn; });
  updateCtrlBtns();
  broadcastMediaState();
  updateTileFlags();
}

function forceCam(on) {
  camOn = !!on;
  if (!sharing && localStream) localStream.getVideoTracks().forEach((t) => { t.enabled = camOn; });
  updateCtrlBtns();
  broadcastMediaState();
  updateTileFlags();
}

// 主持人下发的动作：能被叫停的只有自己那一路，别人的状态靠对方自己上报
function onHostCmd(m) {
  const mine = !!m.target && m.target === selfId;
  const who = m.targetName || '成员';
  switch (m.action) {
    case 'mute':
      if (mine) { forceMic(false); toast('主持人关闭了你的麦克风'); }
      sysMeet(`${m.by} 关闭了${mine ? '你' : '「' + who + '」'}的麦克风`);
      break;
    case 'unmute':
      if (mine) { forceMic(true); speakReqPending = false; toast('主持人已允许你发言'); }
      sysMeet(`${m.by} 打开了${mine ? '你' : '「' + who + '」'}的麦克风`);
      break;
    case 'cam-off':
      if (mine) { forceCam(false); toast('主持人关闭了你的摄像头'); }
      sysMeet(`${m.by} 关闭了${mine ? '你' : '「' + who + '」'}的摄像头`);
      break;
    case 'cam-on':
      if (mine) forceCam(true);
      sysMeet(`${m.by} 打开了${mine ? '你' : '「' + who + '」'}的摄像头`);
      break;
    case 'mute-all':
      roomMeta.mutedAll = true;
      if (!mine && m.byId !== selfId) forceMic(false);
      sysMeet(`${m.by} 开启了全员闭麦`);
      break;
    case 'unmute-all':
      roomMeta.mutedAll = false;
      speakReqPending = false;
      sysMeet(`${m.by} 解除了全员闭麦`);
      break;
    case 'lower-all-hands':
      if (handRaised) { handRaised = false; $('raiseBtn').classList.remove('on'); broadcastMediaState(); updateTileFlags(); }
      sysMeet(`${m.by} 放下了所有人的手`);
      break;
    case 'kicked':
      if (mine) {
        toast('你已被移出会议');
        setTimeout(() => { try { if (ws) { ws.onclose = null; ws.close(); } } catch {} backToForm('你已被主持人移出会议'); }, 600);
      }
      sysMeet(`${m.by} 将「${who}」移出了会议`);
      break;
    case 'role':
      if (m.target) {
        roleMap.set(m.target, m.role);
        if (m.role === 'owner') roomMeta.ownerName = who;
      }
      sysMeet(`${m.by} 将「${who}」设为${m.roleLabel || ROLE_TEXT[m.role] || '成员'}`);
      break;
    case 'lock':
      roomMeta.locked = true;
      sysMeet(`${m.by} 开启了等候席`);
      break;
    case 'unlock':
      roomMeta.locked = false;
      sysMeet(`${m.by} 关闭了等候席`);
      break;
    case 'everyone-host':
      roomMeta.everyoneHost = !!m.value;
      sysMeet(`${m.by} ${m.value ? '开启了全员主持人，所有人可管理会议' : '关闭了全员主持人'}`);
      break;
    default:
      break;
  }
  refreshHostUI();
  if (inMeeting) { renderMeetPeople(); layoutGrid(); }
  // 分组开始/结束要让工具模块知道，它负责藏起别的组、弹出横幅
  if (window.MeetTools) MeetTools.onHostCmd(m);
}

// ---------- 等候席 ----------
function showWaiting(on, sub) {
  const v = $('waitingView');
  if (!v) return;
  v.hidden = !on;
  if (on && sub && $('wvSub')) $('wvSub').textContent = sub;
}

// ---------- 主持控制台 ----------
function openHostPanel(force) {
  const el = $('hostPanel'), mask = $('sheetMask');
  if (!el) return;
  const open = typeof force === 'boolean' ? force : !el.classList.contains('show');
  el.classList.toggle('show', open);
  if (mask) mask.classList.toggle('show', open);
  if (open) renderHostPanel();
}

function renderHostPanel() {
  const ma = $('muteAllBtn');
  if (ma) {
    ma.textContent = roomMeta.mutedAll ? '解除全员闭麦' : '全员闭麦';
    ma.classList.toggle('on', !!roomMeta.mutedAll);
    ma.disabled = !myPerms.canMuteAll;
  }
  const lk = $('lockBtn');
  if (lk) {
    lk.textContent = roomMeta.locked ? '关闭等候席' : '开启等候席';
    lk.classList.toggle('on', !!roomMeta.locked);
    lk.disabled = !myPerms.canLock;
  }
  const eh = $('everyoneHostBtn');
  if (eh) {
    eh.textContent = roomMeta.everyoneHost ? '取消全员主持人' : '全员主持人';
    eh.classList.toggle('on', !!roomMeta.everyoneHost);
    eh.disabled = myRole !== 'owner';
  }
  if ($('lowerHandsBtn')) $('lowerHandsBtn').disabled = !myPerms.canMuteAll;

  // 等候席
  const wb = $('waitBlock'), wl = $('waitList');
  if (wb) wb.hidden = !waitingList.length;
  if (wl) {
    wl.innerHTML = waitingList.map((w) => `
      <div class="wait-item" data-wid="${escapeHtml(w.id)}">
        <span class="wi-name">${escapeHtml(w.name)}</span>
        <button class="admit" data-wact="admit" data-wid="${escapeHtml(w.id)}">放行</button>
        <button class="deny" data-wact="deny" data-wid="${escapeHtml(w.id)}">拒绝</button>
      </div>`).join('') || '<div class="wait-empty">没有人在等候</div>';
  }

  // 成员列表
  const hp = $('hostPeople');
  if (hp) {
    const items = [];
    items.push({ id: 'tile-local', pid: selfId, name: myName + '（我）', role: myRole });
    peers.forEach((p, id) => items.push({ id, pid: id, name: p.name, role: roleMap.get(id) || 'member' }));
    hp.innerHTML = items.map((it) => {
      const muted = it.pid === selfId ? !micOn : !!(peers.get(it.pid) && peers.get(it.pid).state && !peers.get(it.pid).state.mic);
      const camOff = it.pid === selfId ? !camOn : !!(peers.get(it.pid) && peers.get(it.pid).state && !peers.get(it.pid).state.cam);
      const role = it.role || 'member';
      return `<button class="hp-item" data-mid="${escapeHtml(it.pid || '')}" ${it.pid === selfId ? 'data-self="1"' : ''}>
        <span class="hp-av ${avClass(it.name, 0)}">${escapeHtml(avatarText(it.name))}</span>
        <span class="hp-name">${escapeHtml(it.name)}</span>
        <span class="hp-role">${ROLE_TEXT[role] || '成员'}</span>
        <span class="hp-flags">
          ${muted ? '<svg class="muted" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M12 1a3 3 0 00-3 3v8a3 3 0 006 0V4a3 3 0 00-3-3z"/><path d="M19 10v2a7 7 0 01-14 0v-2M12 19v4M4 4l16 16"/></svg>' : ''}
          ${camOff ? '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M23 7l-7 5 7 5V7z"/><rect x="1" y="5" width="15" height="14" rx="2"/><path d="M3 3l18 18"/></svg>' : ''}
        </span>
      </button>`;
    }).join('');
  }
}

// ---------- 单个成员管理 ----------
function openMemberSheet(id) {
  msTarget = id;
  const sheet = $('memberSheet');
  if (!sheet) return;
  renderMemberSheet();
  sheet.classList.add('show');
  if ($('sheetMask')) $('sheetMask').classList.add('show');
}

function renderMemberSheet() {
  if (!msTarget) return;
  const isSelf = msTarget === selfId;
  const p = peers.get(msTarget);
  const name = isSelf ? myName + '（我）' : (p ? p.name : '成员');
  const role = isSelf ? myRole : (roleMap.get(msTarget) || 'member');
  const st = isSelf ? { mic: micOn, cam: camOn } : (p && p.state ? p.state : { mic: true, cam: true });

  if ($('msTitle')) $('msTitle').textContent = isSelf ? '我的会议身份' : '成员管理';
  if ($('msName')) $('msName').textContent = name;
  if ($('msRole')) $('msRole').textContent = ROLE_TEXT[role] || '成员';
  const av = $('msAvatar');
  if (av) { av.className = 'ms-avatar ' + avClass(name, 0); av.textContent = avatarText(name); }

  const box = $('msActions');
  if (!box) return;
  if (isSelf) {
    box.innerHTML = '<div class="ma-none">要管理别人，点开会中名单里的其他成员。房主可以把主持人转给你。</div>';
    return;
  }

  const canManage = myPerms.canMuteOthers && ((myPerms.rank || 0) > (roleMap.get(msTarget) === 'owner' ? 3 : 0));
  const canKick = myPerms.canKick;
  const canRole = myPerms.canSetRole;
  const acts = [];

  if (canManage) {
    acts.push(st.mic
      ? { act: 'mute', cls: '', ic: '<path d="M12 1a3 3 0 00-3 3v8a3 3 0 006 0V4a3 3 0 00-3-3z"/><path d="M19 10v2a7 7 0 01-14 0v-2M12 19v4"/>', text: '关闭对方麦克风' }
      : { act: 'unmute', cls: '', ic: '<path d="M12 1a3 3 0 00-3 3v8a3 3 0 006 0V4a3 3 0 00-3-3z"/><path d="M19 10v2a7 7 0 01-14 0v-2M12 19v4"/>', text: '打开对方麦克风' });
    acts.push(st.cam
      ? { act: 'cam-off', cls: '', ic: '<path d="M23 7l-7 5 7 5V7z"/><rect x="1" y="5" width="15" height="14" rx="2"/>', text: '关闭对方摄像头' }
      : { act: 'cam-on', cls: '', ic: '<path d="M23 7l-7 5 7 5V7z"/><rect x="1" y="5" width="15" height="14" rx="2"/>', text: '打开对方摄像头' });
  }
  if (canRole && role !== 'owner') {
    if (role !== 'host') acts.push({ act: 'role-host', cls: 'primary', ic: '<circle cx="9" cy="8" r="3.2"/><path d="M3.5 20c0-3.2 2.5-5.2 5.5-5.2s5.5 2 5.5 5.2"/><path d="M17.5 8.5l1.6 1.6 3.4-3.6"/>', text: '设为管理员' });
    if (role !== 'member') acts.push({ act: 'role-member', cls: '', ic: '<circle cx="12" cy="8" r="3.2"/><path d="M5.5 20c0-3.2 2.7-5.2 6.5-5.2s6.5 2 6.5 5.2"/>', text: '取消管理权限' });
  }
  if (myPerms.canTransfer) {
    acts.push({ act: 'transfer-owner', cls: 'primary', ic: '<path d="M3 12h13M12 7l5 5-5 5"/><path d="M19 4h2v16h-2"/>', text: '把房主转给他' });
  }
  // 转移房间归属：只能交给真的在提供信令服务的人（在信令池里挂了牌）
  const poolTarget = poolNodes.find((n) => n.id === msTarget);
  if (isProvider || myRole === 'owner') {
    acts.push(poolTarget
      ? { act: 'transfer-provider', cls: '', ic: '<path d="M4 7h11a3 3 0 013 3v7"/><path d="M15 4l4 3-4 3"/><circle cx="6" cy="17" r="2"/>', text: '把房间交给他（贡献者）' }
      : { act: 'need-pool', cls: '', ic: '<circle cx="12" cy="12" r="9"/><path d="M12 8v5M12 16v.5"/>', text: '他未开启信令服务' });
  }
  if (isProvider || myRole === 'owner') {
    acts.push({ act: 'room-destroy', cls: 'danger', ic: '<path d="M4 7h16M9 7V5h6v2M6 7l1 13h10l1-13"/>', text: '删除这个房间' });
  }
  if (canKick) {
    acts.push({ act: 'kick', cls: 'danger', ic: '<path d="M18 6L6 18M6 6l12 12"/><circle cx="12" cy="12" r="9"/>', text: '移出会议' });
  }

  box.innerHTML = acts.length
    ? acts.map((a) => `<button class="ma-btn ${a.cls}" data-mact="${a.act}">
        <svg class="ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">${a.ic}</svg>
        <span>${a.text}</span>
      </button>`).join('')
    : '<div class="ma-none">你的权限不足以管理这个成员。</div>';
}

function closeMemberSheet() {
  msTarget = null;
  if ($('memberSheet')) $('memberSheet').classList.remove('show');
  if (!$('hostPanel') || !$('hostPanel').classList.contains('show')) {
    if ($('sheetMask')) $('sheetMask').classList.remove('show');
  }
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
      renderMessage(msg.from, msg.text, false, false, Date.now(), msg.mid, undefined, msg.reply ? { reply: msg.reply } : null);
      pushHistory({ t: 'chat', n: msg.from, text: msg.text, ts: Date.now(), mine: false, mid: msg.mid, ...(msg.reply ? { reply: msg.reply } : {}) });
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
    case 'hist-req': {
      const items = readHist()
        .filter((e) => e.t === 'chat' && !e.rc && e.text)
        .slice(-30)
        .map((e) => ({ t: 'chat', n: e.n, text: e.text, ts: e.ts, mid: e.mid, reply: e.reply || null }));
      if (items.length) secureSend(id, { kind: 'hist-data', items });
      break;
    }
    case 'hist-data': {
      const n = mergeHistory(msg.items);
      if (n) toast('已补齐 ' + n + ' 条历史消息');
      break;
    }
    case 'via-relay': {
      // 有人让我当中转：解析后转给目标，转成功就记账
      let inner = null;
      try { inner = JSON.parse(msg.payload); } catch { break; }
      if (!inner || !inner.to) break;
      secureSend(inner.to, inner.body).then((r) => {
        if (r === true) { poolServes++; renderPool(); }
      }).catch(() => {});
      break;
    }
    case 'recall': {
      const el = document.querySelector('.msg[data-mid="' + CSS.escape(String(msg.mid || '')) + '"]');
      markRecalled(el);
      const arr = readHist();
      const rec = arr.find((e) => e.mid === msg.mid);
      if (rec) { rec.rc = true; rec.text = ''; writeHist(arr); }
      break;
    }
    case 'pin': {
      pinnedMid = msg.on ? msg.mid : (pinnedMid === msg.mid ? null : pinnedMid);
      syncPinBar();
      break;
    }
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
    default:
      // 投票、问答、白板这些内容的解析都在 meet-tools.js 里，
      // 它们同样走这条端到端加密通道，服务端看不到
      if (window.MeetTools && MeetTools.onPeerMessage(id, msg)) break;
      break;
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

function renderMessage(name, text, mine, fromHistory, ts, mid, tickState, extra) {
  const empty = $('emptyState'); if (empty) empty.remove();
  const body = $('chatBody');
  const t = ts || Date.now();
  if (needTimeSep(t)) { appendTimeSep(t); lastMsgTs = t; }
  const ex = extra || {};
  const msg = document.createElement('div');
  msg.className = 'msg' + (mine ? ' mine' : '') + (ex.recalled ? ' recalled' : '');
  if (mid) msg.dataset.mid = mid;
  const avCls = mine ? avClass(myName, prefs.color) : avClass(name);

  // 回复引用：只存被引用那条的名字和摘要，不复制原文全文，避免历史膨胀
  const quote = ex.reply
    ? `<div class="m-quote" data-ref="${escapeHtml(String(ex.reply.mid || ''))}">
         <span class="mq-name"></span><span class="mq-text"></span>
       </div>`
    : '';

  msg.innerHTML = `
    <div class="avatar ${avCls}">${escapeHtml(avatarText(name))}</div>
    <div class="bubble">
      <div class="m-head"><span class="m-name">${escapeHtml(name)}</span><span class="m-time">${new Date(t).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })}</span></div>
      ${quote}
      <div class="m-text"></div>
      ${mine && !ex.recalled ? '<div class="m-foot"><span class="tick" data-state="' + (tickState || 'sent') + '"><svg viewBox="0 0 18 11"><path d="M1 6.2l3.1 3.1 6-6.6"/><path class="d2" d="M7.4 9.3l.9.9 6-6.6"/></svg></span></div>' : ''}
      ${ex.recalled ? '' : '<div class="m-tools"><button type="button" data-act="reply" title="回复">回复</button>' + (mine ? '<button type="button" data-act="pin" title="置顶">置顶</button><button type="button" data-act="recall" title="撤回">撤回</button>' : '') + '</div>'}
    </div>`;

  if (ex.reply) {
    msg.querySelector('.mq-name').textContent = ex.reply.name || '';
    msg.querySelector('.mq-text').textContent = ex.reply.text || '';
    msg.querySelector('.m-quote').addEventListener('click', () => {
      const target = ex.reply.mid && document.querySelector('.msg[data-mid="' + CSS.escape(ex.reply.mid) + '"]');
      if (!target) return;
      target.classList.add('flash');
      target.scrollIntoView({ block: 'center', behavior: 'smooth' });
      setTimeout(() => target.classList.remove('flash'), 1200);
    });
  }

  msg.querySelector('.m-text').textContent = ex.recalled ? '这条消息已撤回' : text;

  const tools = msg.querySelector('.m-tools');
  if (tools) {
    tools.addEventListener('click', (ev) => {
      const btn = ev.target.closest('button[data-act]');
      if (!btn) return;
      ev.stopPropagation();
      const act = btn.dataset.act;
      if (act === 'reply') startReply(mid, name, text);
      else if (act === 'pin') togglePin(mid);
      else if (act === 'recall') recallMessage(mid);
    });
  }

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
  const quote = replyTo ? { mid: replyTo.mid, name: replyTo.name, text: replyTo.text } : null;
  const el = renderMessage(myName, text, true, false, Date.now(), mid, 'sent', quote ? { reply: quote } : null);
  pushHistory({ t: 'chat', n: myName, text, ts: Date.now(), mine: true, mid, ...(quote ? { reply: quote } : {}) });
  clearReply();

  const total = new Set(peers.keys());
  receipts.set(mid, { el, total, delivered: new Set(), read: new Set(), state: 'sent' });

  if (bigRoomOn()) {
    const ok = relaySend({ kind: 'chat', from: myName, text, mid, ...(quote ? { reply: quote } : {}) });
    updateTick(mid, ok ? 'sent' : 'failed');
    if (!ok) setConn('中继通道未就绪，消息已存本地');
    return;
  }

  if (peers.size === 0) {
    updateTick(mid, 'sent');
    setConn('暂无成员，消息已存本地，成员进入后补发');
    queueOutbox({ kind: 'chat', from: myName, text, mid });
    return;
  }

  let sent = 0, queued = 0;
  for (const id of peers.keys()) {
    const r = await secureSend(id, { kind: 'chat', from: myName, text, mid, ...(quote ? { reply: quote } : {}) });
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

// 大房间模式下没有 mesh 数据通道，消息走服务端中继（服务端只转发，不落盘）
function relaySend(obj) {
  if (!ws || ws.readyState !== 1) return false;
  try { ws.send(JSON.stringify({ type: 'relay', kind: obj.kind || '', payload: JSON.stringify(obj) })); return true; }
  catch (e) { return false; }
}
function bigRoomOn() {
  return !!(prefs.bigRoom && window.SfuClient && window.SfuClient.isOn && window.SfuClient.isOn());
}
function handleRelay(fromId, obj) {
  switch (obj.kind) {
    case 'chat': {
      renderMessage(obj.from, obj.text, false, false, Date.now(), obj.mid, undefined, obj.reply ? { reply: obj.reply } : null);
      pushHistory({ t: 'chat', n: obj.from, text: obj.text, ts: Date.now(), mine: false, mid: obj.mid, ...(obj.reply ? { reply: obj.reply } : {}) });
      break;
    }
    case 'meet-chat':
      renderMeetChat(obj.from, obj.text, false);
      break;
    case 'hist-req': {
      const items = readHist()
        .filter((e) => e.t === 'chat' && !e.rc && e.text)
        .slice(-30)
        .map((e) => ({ t: 'chat', n: e.n, text: e.text, ts: e.ts, mid: e.mid, reply: e.reply || null }));
      if (items.length) relaySend({ kind: 'hist-data', items });
      break;
    }
    case 'hist-data': {
      const n = mergeHistory(obj.items);
      if (n) toast('已补齐 ' + n + ' 条历史消息');
      break;
    }
    case 'recall': {
      const el = document.querySelector('.msg[data-mid="' + CSS.escape(String(obj.mid || '')) + '"]');
      markRecalled(el);
      const arr = readHist();
      const rec = arr.find((e) => e.mid === obj.mid);
      if (rec) { rec.rc = true; rec.text = ''; writeHist(arr); }
      break;
    }
    case 'pin': {
      pinnedMid = obj.on ? obj.mid : (pinnedMid === obj.mid ? null : pinnedMid);
      syncPinBar();
      break;
    }
    default:
      break;
  }
}

// ---------- 消息操作：回复 / 置顶 / 撤回 ----------
let replyTo = null; // { mid, name, text }
let pinnedMid = null;

function startReply(mid, name, text) {
  if (!mid) return;
  replyTo = { mid, name, text: String(text || '').slice(0, 60) };
  syncReplyBar();
  const input = $('msgInput');
  if (input && input.offsetParent) input.focus();
}

function clearReply() {
  replyTo = null;
  syncReplyBar();
}

function syncReplyBar() {
  const bar = $('replyBar');
  if (!bar) return;
  if (!replyTo) { bar.classList.remove('show'); return; }
  bar.classList.add('show');
  const n = bar.querySelector('.rb-name');
  const t = bar.querySelector('.rb-text');
  if (n) n.textContent = replyTo.name;
  if (t) t.textContent = replyTo.text;
}

function broadcastToRoom(obj) {
  if (bigRoomOn()) { relaySend(obj); return; }
  for (const id of peers.keys()) {
    secureSend(id, obj).then((r) => {
      // false = 这条根本发不出去（对方不在线或通道已断），交给挂牌节点代转
      if (r === false) relayThroughNode(id, obj);
    }).catch(() => relayThroughNode(id, obj));
  }
}

// 经挂牌节点转发一条消息。节点收到后自己 secureSend 给目标，成功后记一次服务数。
async function relayThroughNode(targetId, obj) {
  const node = pickRelayNode(targetId);
  if (!node) return false;
  const ok = await sendViaNode(node, { to: targetId, body: obj });
  if (ok) renderPool();
  return ok;
}

function recallMessage(mid) {
  if (!mid) return;
  const el = document.querySelector('.msg[data-mid="' + CSS.escape(mid) + '"]');
  if (!el) return;
  markRecalled(el);
  broadcastToRoom({ kind: 'recall', mid, from: myName });
  const arr = readHist();
  const rec = arr.find((e) => e.mid === mid);
  if (rec) { rec.rc = true; rec.text = ''; writeHist(arr); }
}

function markRecalled(el) {
  if (!el || el.classList.contains('recalled')) return;
  el.classList.add('recalled');
  const t = el.querySelector('.m-text');
  if (t) t.textContent = '这条消息已撤回';
  const q = el.querySelector('.m-quote'); if (q) q.remove();
  const f = el.querySelector('.m-foot'); if (f) f.remove();
  const tools = el.querySelector('.m-tools'); if (tools) tools.remove();
}

function togglePin(mid) {
  if (!mid) return;
  const on = pinnedMid !== mid;
  pinnedMid = on ? mid : null;
  syncPinBar();
  broadcastToRoom({ kind: 'pin', mid, on, from: myName });
}

function syncPinBar() {
  const bar = $('pinBar');
  if (!bar) return;
  if (!pinnedMid) { bar.classList.remove('show'); return; }
  const el = document.querySelector('.msg[data-mid="' + CSS.escape(pinnedMid) + '"]');
  const text = el ? (el.querySelector('.m-text') || {}).textContent || '' : '';
  const name = el ? (el.querySelector('.m-name') || {}).textContent || '' : '';
  bar.classList.add('show');
  const n = bar.querySelector('.pb-name'); if (n) n.textContent = name;
  const t = bar.querySelector('.pb-text'); if (t) t.textContent = text.slice(0, 80);
}

function readHist() {
  try { return JSON.parse(localStorage.getItem(histKey()) || '[]'); } catch { return []; }
}
function writeHist(arr) {
  try { localStorage.setItem(histKey(), JSON.stringify(arr)); } catch {}
}



// ---------- 历史消息同步 ----------
// 服务器不存聊天记录（它从来只转发），所以新进来的人靠自己人补齐最近一段。
// 只补最近 30 条文本，文件卡不补（文件内容本来就没留），撤回的不补。
function mergeHistory(items) {
  if (!Array.isArray(items) || !items.length) return 0;
  const arr = readHist();
  const have = new Set(arr.map((e) => e.mid).filter(Boolean));
  let added = 0;
  for (const it of items) {
    if (!it || it.t !== 'chat' || !it.text || it.rc) continue;
    if (it.mid && have.has(it.mid)) continue;
    const mid = it.mid || ('h' + Math.random().toString(36).slice(2, 9));
    if (have.has(mid)) continue;
    have.add(mid);
    arr.push({
      t: 'chat', n: String(it.n || '成员').slice(0, 32), text: String(it.text).slice(0, 4000),
      ts: +it.ts || Date.now(), mine: false, mid,
      ...(it.reply ? { reply: it.reply } : {}),
    });
    added++;
  }
  if (!added) return 0;
  arr.sort((a, b) => (a.ts || 0) - (b.ts || 0));
  while (arr.length > HIST_LIMIT) arr.shift();
  writeHist(arr);
  loadHistory();
  return added;
}

function requestHistory() {
  const arr = readHist().filter((e) => e.mid).slice(-10).map((e) => e.mid);
  const payload = { kind: 'hist-req', have: arr };
  if (bigRoomOn()) { relaySend(payload); return; }
  for (const id of peers.keys()) secureSend(id, payload);
}

// 进房后等数据通道铺好，再向同房间的人要最近一段历史
function scheduleHistorySync() {
  clearTimeout(window.__histT);
  window.__histT = setTimeout(() => {
    if (!room) return;
    if (bigRoomOn() || peers.size > 0) requestHistory();
  }, 2200);
}


// ---------- 贡献者与房间归属 ----------
// 贡献者 = 这台信令的部署者。他决定别人能不能在他这儿开房间，也能删房间、把房间转给别人。
// 同源页面能从 /provider 自动拿到认领码（仅本机可访问），远程用户得由贡献者告诉他。
let provCode = '';
let provName = '';
let isProvider = false;
let provPolicy = 'apply';
let provRoomList = [];
let provApplies = [];
let myRooms = [];

function readMyRooms() {
  try { return JSON.parse(localStorage.getItem('ss_my_rooms') || '[]'); } catch { return []; }
}
function writeMyRooms(arr) {
  myRooms = arr.slice(0, 30);
  try { localStorage.setItem('ss_my_rooms', JSON.stringify(myRooms)); } catch {}
  renderMyRooms();
}
function rememberRoom(code, kind) {
  if (!code) return;
  const arr = readMyRooms().filter((x) => x.room !== code);
  arr.unshift({ room: code, at: Date.now(), kind: kind || roomKind || 'channel' });
  writeMyRooms(arr);
}
function forgetRoom(code) {
  writeMyRooms(readMyRooms().filter((x) => x.room !== code));
}

// 房间号跟会议码一样：9 位纯数字，口头就能报
function newRoomCode() {
  const used = new Set(readMyRooms().map((x) => x.room));
  for (let i = 0; i < 40; i++) {
    const code = String(Math.floor(100000000 + Math.random() * 900000000));
    if (!used.has(code)) return code;
  }
  return String(Date.now()).slice(-9);
}

function renderMyRooms() {
  const list = $('roomList');
  if (!list) return;
  list.innerHTML = '';
  if (!myRooms.length) {
    list.innerHTML = '<div class="side-empty">还没有进过的房间</div>';
    return;
  }
  myRooms.forEach((r) => {
    const row = document.createElement('div');
    row.className = 'room-item' + (r.room === room ? ' active' : '');
    const live = r.room === room;
    row.innerHTML = '<div class="r-name">' + escapeHtml(r.room) +
      (r.kind === 'meeting' ? ' <em class="kind-tag">会议</em>' : '') + '</div><div class="r-count">' +
      (live ? '当前' : '最近') + '</div>';
    row.onclick = () => { if (r.room !== room) switchRoom(r.room); };
    list.appendChild(row);
  });
}

function renderProviderBox() {
  const sec = $('provSec'), box = $('provRooms'), tag = $('provPolicy');
  if (!sec || !box) return;
  if (tag && !isProvider) {
    tag.textContent = '未认领';
    tag.className = 'prov-tag p-closed';
    box.hidden = true;
    return;
  }
  const on = isProvider;
  box.hidden = !on;
  if (!on) return;
  if (tag) {
    tag.textContent = provPolicy === 'open' ? '允许创建' : provPolicy === 'apply' ? '需申请' : '不允许创建';
    tag.className = 'prov-tag p-' + provPolicy;
  }
  box.innerHTML = '';
  if (provApplies.length) {
    provApplies.forEach((a) => {
      const row = document.createElement('div');
      row.className = 'room-item prov-apply';
      row.innerHTML = '<div class="r-name">' + escapeHtml(a.room) + ' <em>待批</em></div>' +
        '<div class="r-count">' + escapeHtml(a.name) + '</div>';
      row.onclick = () => decideApply(a);
      box.appendChild(row);
    });
  }
  if (!provRoomList.length) {
    const d = document.createElement('div');
    d.className = 'side-empty';
    d.textContent = '名下还没有房间';
    box.appendChild(d);
    return;
  }
  provRoomList.forEach((r) => {
    const row = document.createElement('div');
    row.className = 'room-item';
    row.innerHTML = '<div class="r-name">' + escapeHtml(r.room) +
      (r.kind === 'meeting' ? ' <em class="kind-tag">会议</em>' : '') +
      (r.hasPwd ? ' <svg class="ic lock" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><rect x="4" y="10" width="16" height="10" rx="2"/><path d="M8 10V7a4 4 0 018 0v3"/></svg>' : '') +
      '</div><div class="r-count">' + r.count + ' 人' + (r.waiting ? ' · 等 ' + r.waiting : '') + '</div>';
    row.onclick = () => openRoomAdmin(r);
    box.appendChild(row);
  });
}

// 贡献者面板：认领 / 开房策略 / 名下房间。全部在一个居中窄弹窗里。
function openProviderSheet() {
  const seg = [
    ['open', '允许创建', '谁输入不存在的房间号，直接建'],
    ['apply', '需要申请', '输入不存在就发申请，你批了才建'],
    ['closed', '不允许创建', '不存在的房间号一律拒绝'],
  ];
  const segHtml = '<div class="pv-seg">' + seg.map(([k, label]) =>
    '<button data-pol="' + k + '" class="' + (provPolicy === k ? 'on' : '') + '">' + label + '</button>').join('') + '</div>'
    + '<div class="pv-tip" id="pvPolicyTip">' + (seg.find((x) => x[0] === provPolicy) || seg[1])[2] + '</div>';

  if (!isProvider) {
    openSheet({
      title: '成为贡献者',
      html: '<div class="pv-tip" style="margin:0 0 10px">贡献者是这台信令的部署者：由他决定别人能不能在他这儿开房间，也能删房间、把房间转给别人。' +
        '<br>同源打开时认领码会自动带出来；远程访问要由部署者告你。</div>' +
        '<div class="pv-row"><span>认领码</span><input id="pvInput" inputmode="numeric" maxlength="8" placeholder="8 位数字" ' +
        'style="width:120px;text-align:right;font-family:ui-monospace,monospace;letter-spacing:.12em;border:0;background:transparent;font-size:15px"></div>',
      actions: [
        { label: '认领', onClick: () => {
          const el = document.getElementById('pvInput');
          const code = ((el && el.value) || '').trim();
          if (!/^\d{8}$/.test(code)) { toast('认领码是 8 位数字'); return; }
          provCode = code;
          try { localStorage.setItem('ss_prov_code', code); } catch (e) {}
          tryClaim(code);
          setTimeout(() => { if (isProvider) closeSheet(); }, 600);
        } },
        { label: '取消', onClick: closeSheet },
      ],
    });
    return;
  }

  openSheet({
    title: '信令管理',
    html:
      '<div class="pv-row"><span>贡献者码</span><span class="pv-code">' + escapeHtml(provCode || '—') + '</span></div>' +
      '<div class="pv-row" style="display:block"><div style="margin-bottom:4px">别人能不能在我这儿开房间</div>' + segHtml + '</div>' +
      '<div class="pv-tip">名下房间 ' + provRoomList.length + ' 个，待批申请 ' + provApplies.length + ' 个。' +
      '点左侧列表里的房间可以直接管理或删除。</div>' +
      '<div class="pv-tip" style="margin-top:10px">服务端不存聊天内容，所以这里看得到门牌、人数、房主，看不到消息正文 —— 这是端到端加密的必然结果。</div>',
    actions: [{ label: '关闭', onClick: closeSheet }],
  });
  const modal = sheetHost && sheetHost.modal;
  if (modal) {
    modal.querySelectorAll('[data-pol]').forEach((b) => {
      b.onclick = () => {
        const v = b.dataset.pol;
        setProviderPolicy(v);
        provPolicy = v;
        modal.querySelectorAll('[data-pol]').forEach((x) => x.classList.toggle('on', x.dataset.pol === v));
        const tip = modal.querySelector('#pvPolicyTip');
        if (tip) tip.textContent = (seg.find((x) => x[0] === v) || seg[1])[2];
        renderProviderBox();
      };
    });
  }
}

// 贡献者点某个房间：看细节、删掉它
function openRoomAdmin(r) {
  openSheet({
    title: '房间 ' + r.room,
    html:
      '<div class="pv-row"><span>类型</span><span>' + (r.kind === 'meeting' ? '会议间' : '频道') + '</span></div>' +
      '<div class="pv-row"><span>在线人数</span><span>' + (r.count || 0) + ' 人' + (r.waiting ? ' · 等候 ' + r.waiting : '') + '</span></div>' +
      '<div class="pv-row"><span>房主</span><span>' + escapeHtml(r.ownerName || '—') + '</span></div>' +
      '<div class="pv-row"><span>密码</span><span>' + (r.hasPwd ? '有' : '无') + '</span></div>' +
      '<div class="pv-row"><span>归属</span><span>' + escapeHtml(r.providerName || '—') + '</span></div>' +
      '<div class="pv-tip">进去看内容是不行的：消息端到端加密，服务端只有门牌。要我进这个房间，得知道房间号。</div>',
    actions: [
      { label: '删除房间', danger: true, onClick: () => {
        if (!confirm('删除房间 ' + r.room + '？里面的人会被全部请出。')) return;
        if (wsLive()) ws.send(JSON.stringify({ type: 'room-destroy', room: r.room }));
        closeSheet();
      } },
      { label: '关闭', onClick: closeSheet },
    ],
  });
}

// 申请创建：批准 / 拒绝
function decideApply(a) {
  openSheet({
    title: '「' + a.name + '」申请创建 ' + a.room,
    html: '<div class="pv-tip" style="margin:0">批准后房间会建在你的信令名下，申请人当场进入，之后他默认是这个房间的房主。</div>',
    actions: [
      { label: '批准', onClick: () => { if (wsLive()) ws.send(JSON.stringify({ type: 'apply-decide', id: a.id, ok: true })); closeSheet(); } },
      { label: '拒绝', danger: true, onClick: () => { if (wsLive()) ws.send(JSON.stringify({ type: 'apply-decide', id: a.id, ok: false })); closeSheet(); } },
    ],
  });
}

function loadProviderCode() {
  // 同源才拿得到（本机回环）。拿不到就等用户自己在面板里填。
  fetch('/provider', { cache: 'no-store' })
    .then((r) => (r.ok ? r.json() : null))
    .then((d) => {
      if (!d || !d.code) return;
      provCode = String(d.code);
      provName = d.name || '';
      try { localStorage.setItem('ss_prov_code', provCode); } catch {}
      tryClaim(provCode);
    })
    .catch(() => {});
}

// 没进房也能认领：单开一条临时连接，认领完就关。
// 这很重要 —— 贡献者必须先能配置开房策略，才有资格谈别人能不能开房。
function tryClaim(code) {
  const c = String(code || '').trim();
  if (!c) return;
  if (ws && ws.readyState === 1) { claimProvider(c); return; }
  let url;
  try { url = resolveSignalUrl(''); } catch (e) { return; }
  let tmp = null;
  try { tmp = new WebSocket(url); } catch (e) { return; }
  tmp.onopen = () => {
    try { tmp.send(JSON.stringify({ type: 'claim-provider', code: c, name: myName || '贡献者' })); } catch (e) {}
  };
  tmp.onmessage = (ev) => {
    let m = null;
    try { m = JSON.parse(ev.data); } catch { return; }
    if (m.type === 'provider-ok') {
      isProvider = true;
      provPolicy = m.policy || 'apply';
      provRoomList = Array.isArray(m.rooms) ? m.rooms : [];
      provApplies = Array.isArray(m.applies) ? m.applies : provApplies;
      renderProviderBox();
      try { tmp.close(); } catch (e) {}
    } else if (m.type === 'provider-bad') {
      isProvider = false;
      try { localStorage.removeItem('ss_prov_code'); } catch (e) {}
      renderProviderBox();
      try { tmp.close(); } catch (e) {}
    }
  };
  tmp.onerror = () => { try { tmp.close(); } catch (e) {} };
}

// 改开房策略。没进房时也要能改，所以同样借用一条临时连接：先认领再设。
function setProviderPolicy(v) {
  const shoot = (sock) => { try { sock.send(JSON.stringify({ type: 'set-policy', policy: v })); } catch (e) {} };
  if (ws && ws.readyState === 1) { shoot(ws); return; }
  let url;
  try { url = resolveSignalUrl(''); } catch (e) { return; }
  let tmp = null;
  try { tmp = new WebSocket(url); } catch (e) { return; }
  tmp.onopen = () => {
    try { tmp.send(JSON.stringify({ type: 'claim-provider', code: provCode, name: myName || '贡献者' })); } catch (e) {}
    setTimeout(() => { shoot(tmp); }, 300);
  };
  tmp.onmessage = (ev) => {
    let m = null;
    try { m = JSON.parse(ev.data); } catch { return; }
    if (m.type === 'provider-ok') {
      isProvider = true;
      provPolicy = m.policy || provPolicy;
      provRoomList = Array.isArray(m.rooms) ? m.rooms : provRoomList;
      renderProviderBox();
      if (provPolicy === v) setTimeout(() => { try { tmp.close(); } catch (e) {} }, 300);
    }
  };
  tmp.onerror = () => { try { tmp.close(); } catch (e) {} };
}

function claimProvider(code) {
  if (!ws || ws.readyState !== 1) return;
  try { ws.send(JSON.stringify({ type: 'claim-provider', code: String(code || ''), name: myName })); } catch {}
}

// 通用小弹窗：居中窄条 + 周围变暗。所有管理动作都走它，不再铺浮动面板。
let sheetHost = null;
function closeSheet() {
  if (sheetHost) {
    sheetHost.mask.remove();
    sheetHost.modal.remove();
    sheetHost = null;
  }
}
function openSheet(opts) {
  closeSheet();
  const mask = document.createElement('div');
  mask.className = 'modal-mask show';
  const m = document.createElement('div');
  m.className = 'modal show';
  const acts = (opts.actions || []).map((a, i) =>
    '<button class="act-btn' + (a.danger ? ' danger' : '') + '" data-act="' + i + '">' + escapeHtml(a.label) + '</button>'
  ).join('');
  m.innerHTML =
    '<div class="modal-head"><div class="modal-title">' + escapeHtml(opts.title || '') + '</div>' +
    '<button class="icon-btn" data-close title="关闭"><svg class="ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M18 6L6 18M6 6l12 12"/></svg></button></div>' +
    '<div class="modal-body">' + (opts.html || '') + '</div>' +
    (acts ? '<div class="act-grid sheet-acts">' + acts + '</div>' : '');
  document.body.appendChild(mask);
  document.body.appendChild(m);
  sheetHost = { mask, modal: m };
  mask.onclick = closeSheet;
  m.querySelector('[data-close]').onclick = closeSheet;
  (opts.actions || []).forEach((a, i) => {
    const btn = m.querySelector('[data-act="' + i + '"]');
    if (btn) btn.onclick = () => { if (a.onClick) a.onClick(); };
  });
  return m;
}

// ---------- TURN 转链（45 分钟一轮） ----------
let iceTimer = null;
function scheduleIceRefresh(list) {
  clearTimeout(iceTimer);
  // 找最近的到期时间，提前 5 分钟来换，换完继续排下一轮
  let at = 0;
  for (const s2 of list || []) if (s2 && s2.expiresAt) at = at ? Math.min(at, s2.expiresAt) : s2.expiresAt;
  if (!at) return; // 只有 STUN 时不用换
  const wait = Math.max(60000, at - Date.now() - 5 * 60 * 1000);
  iceTimer = setTimeout(() => {
    if (ws && ws.readyState === 1) {
      try { ws.send(JSON.stringify({ type: 'ice-refresh' })); } catch (e) {}
    }
  }, wait);
}

// ---------- 信令池 ----------
let poolNodes = [];      // 服务端下发的挂牌节点
let myPoolOn = false;    // 我是否挂牌
let poolServes = 0;      // 经我转发的条数（本机统计）
let poolTotal = 0;       // 房间人数（服务端给的）

// 信令池不再单独占一个弹窗，它住在「安全与身份」面板里。
// 入口也从会议控制条挪到右上角 —— 它讲的是连接，不是会议功能。
function openPool() {
  toggleSecPanel(true);
  renderPool();
}
function renderPool() {
  const list = $('poolList');
  const stat = $('poolStat');
  const sw = $('poolSwitch');
  if (sw) sw.classList.toggle('on', myPoolOn);
  if (stat) {
    stat.textContent = poolNodes.length
      ? poolNodes.length + ' 个中转落点 · 房间共 ' + Math.max(poolTotal, poolNodes.length) + ' 人'
      : '当前没人提供中转 · 房间共 ' + poolTotal + ' 人';
  }
  if (!list) return;
  list.innerHTML = '';
  if (!poolNodes.length) {
    list.innerHTML = '<div class="pool-empty">还没人挂牌。<br>打开上面的开关，你就成了本房间第一个中转落点。</div>';
    return;
  }
  for (const n of poolNodes) {
    const self = n.id === selfId;
    const row = document.createElement('div');
    row.className = 'pool-row' + (self ? ' self' : '');
    // 不只显示人，还要显示他到底提供的是哪条信令：地址、协议、时延
    const who = n.name + (self ? '（我）' : '');
    const roleTxt = n.role === 'owner' ? '房主' : n.role === 'host' ? '管理员' : '成员';
    const mins = Math.max(1, Math.round((Date.now() - n.since) / 60000));
    const bits = [mins + ' 分'];
    if (n.rtt) bits.push('<span class="pool-rtt">' + n.rtt + ' ms</span>');
    if (n.serves || (self && poolServes)) bits.push('已转 ' + (n.serves || poolServes));
    if (n.providerOf) bits.push('本房归属');
    row.innerHTML =
      '<div class="pool-head-row"><span class="pool-dot"></span><span class="pool-nm"></span>' +
      '<span class="pool-tag"></span><span class="pool-meta"></span></div>' +
      '<div class="pool-node-ep"></div>';
    row.querySelector('.pool-nm').textContent = who;
    row.querySelector('.pool-tag').textContent = roleTxt;
    row.querySelector('.pool-meta').innerHTML = bits.join(' · ');
    const ep = row.querySelector('.pool-node-ep');
    ep.textContent = (n.endpoint ? (n.proto || 'wss') + '://' + n.endpoint : '地址未上报');
    list.appendChild(row);
  }
}
function applyPoolState(msg) {
  poolNodes = Array.isArray(msg.nodes) ? msg.nodes : [];
  if (typeof msg.total === 'number') poolTotal = msg.total;
  const mine = poolNodes.find((n) => n.id === selfId);
  myPoolOn = !!mine;
  renderPool();
}
// 我这条信令的具体门牌：地址、协议、往返时延。信令池要显示的就是这些。
let myRtt = 0;
let pingTimer = null;

function poolEndpoint() {
  try {
    if (nodeAddr) return new URL(nodeAddr).host;
    if (ws && ws.url) return new URL(ws.url).host;
  } catch (e) {}
  return location.host || '';
}
function poolProto() {
  try {
    const u = new URL(nodeAddr || (ws && ws.url) || location.href);
    return u.protocol.replace(':', '');
  } catch (e) { return location.protocol.replace(':', ''); }
}

function setPool(on, silent) {
  if (!ws || ws.readyState !== 1) { if (!silent) toast('信令还没连上'); return; }
  myPoolOn = !!on;
  prefs.poolOn = !!on;
  savePrefs();
  try {
    ws.send(JSON.stringify({
      type: 'pool', on: !!on,
      endpoint: poolEndpoint(), proto: poolProto(), rtt: myRtt,
    }));
  } catch (e) {}
  renderPool();
  if (!silent) toast(on ? '已挂牌，别人可以经你转发' : '已撤下，不再提供中转');
}

// 量一下自己到信令的往返，挂牌时一起报出去
function startPingLoop() {
  stopPingLoop();
  const tick = () => {
    if (ws && ws.readyState === 1) {
      try { ws.send(JSON.stringify({ type: 'ping', t: Date.now() })); } catch (e) {}
    }
  };
  tick();
  pingTimer = setInterval(tick, 15000);
}
function stopPingLoop() {
  if (pingTimer) clearInterval(pingTimer);
  pingTimer = null;
}

// 经挂牌节点转发：直连没通时才用，减少“必须绕服务器”的情况
function pickRelayNode(excludeId) {
  return poolNodes.find((n) => n.id !== selfId && n.id !== excludeId) || null;
}
async function sendViaNode(node, obj) {
  if (!node) return false;
  return !!(await secureSend(node.id, { kind: 'via-relay', payload: JSON.stringify(obj) }));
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
  wakeSignal();
});

// 手机锁屏、切走再回来，WebSocket 常常停在「已关闭但没触发 onclose」的中间态。
// 这里主动体检一次：连接没了就重连；连着但 ping 不回也重连。
let wakeGuard = 0;
function wakeSignal() {
  if (!room) return;
  if (!ws || ws.readyState > 1) {
    setConn('回到前台，正在重连…');
    retryCount = 0;
    connectSignal();
    return;
  }
  if (ws.readyState !== 1) return;
  const stamp = Date.now();
  try { ws.send(JSON.stringify({ type: 'ping', t: stamp })); } catch {}
  const guard = ++wakeGuard;
  setTimeout(() => {
    if (guard !== wakeGuard) return;
    if (lastPongAt && Date.now() - lastPongAt < 3000) return;   // 刚刚回过 pong，链路是活的
    if (!room) return;
    setConn('连接无响应，正在重连…');
    retryCount = 0;
    connectSignal();
  }, 5200);
}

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
  if (!p || !p.pc || p.sfu) return;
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
  // 预览页已经开过摄像头/麦克风：直接把那条流交过来，不再二次授权
  let stream = pendingStream || null;
  pendingStream = null;
  // 手机同时解码两路视频、还要编码自己这一路，默认 720p 会把中端机直接拖到掉帧
  const videoAsk = qualityAsk(prefs.quality);
  if (!stream) {
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true },
        video: videoAsk,
      });
    } catch (err) {
      try { stream = await navigator.mediaDevices.getUserMedia({ audio: true, video: true }); } catch (_) {}
    }
  }
  if (!stream) {
    // 无可用设备或未授权：以只看不说模式入会
    stream = new MediaStream();
  }
  localStream = stream;
  cameraTrack = stream.getVideoTracks()[0] || null;
  inMeeting = true;
  // 装在主屏幕里跑的时候，开会别看半截屏幕自己黑了
  if (window.SSPWA) { try { SSPWA.keepAwake(true); } catch (e) {} }
  micOn = stream.getAudioTracks().length > 0 && prefs.autoMic;
  camOn = !!cameraTrack && prefs.autoCam;
  if (stream.getAudioTracks().length && !prefs.autoMic) stream.getAudioTracks().forEach((t) => { t.enabled = false; });
  if (cameraTrack && !prefs.autoCam) { cameraTrack.enabled = false; }
  // 房间已经全员闭麦，迟到的人进来就闭嘴，不用等一条早就发过的指令
  if (roomMeta.mutedAll && !isTopHost()) {
    micOn = false;
    stream.getAudioTracks().forEach((t) => { t.enabled = false; });
  }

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
  // 上次开着美颜、这次一进来就继续开，摄像头轨道已经就位
  if (prefs.beauty && cameraTrack) beautyStart();
  // 上次开着降噪也一样；模型要几秒钟，不挡住进会
  if (prefs.denoise && window.Denoise) window.Denoise.start();
  if (prefs.bigRoom && window.SfuClient) setBigRoom(true);
  mountMeetTools();
}

// 把会议工具（投票 / 问答 / 举手 / 分组 / 白板 / 录制 / 小结）挂上来。
// 它只拿到下面这几个访问器，不碰 app.js 的内部变量，删掉它不会有副作用。
function mountMeetTools() {
  if (!window.MeetTools) return;
  MeetTools.init({
    get peers() { return peers; },
    get selfId() { return selfId; },
    get myName() { return myName; },
    get room() { return room; },
    get perms() { return myPerms; },
    get role() { return myRole; },
    get localStream() { return localStream; },
    get meetingStartedAt() { return meetingStartedAt; },
    send: (id, obj, opts) => secureSend(id, obj, opts),
    sendAll: (obj, opts) => {
      peers.forEach((p, id) => { Promise.resolve(secureSend(id, obj, opts)).catch(() => {}); });
    },
    sendHost: (a, e) => sendHost(a, e),
    wsSend: (o) => { if (wsLive()) { try { ws.send(JSON.stringify(o)); } catch (err) {} } },
    toast: (t) => toast(t),
    escapeHtml: (s) => escapeHtml(s),
  });
}

function startMeetingTimer() {
  meetingStartedAt = Date.now();
  clearInterval(meetingTimerId);
  const put = (t) => {
    if ($('meetingTimer')) $('meetingTimer').textContent = t;
    // 手机上计时器挪到了顶栏，两处一起写，桌面端那个只是显示不出来
    if ($('timerChip')) $('timerChip').textContent = t;
  };
  put('00:00');
  meetingTimerId = setInterval(() => {
    put(fmtDur(Date.now() - meetingStartedAt));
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
  // 三个人走 2+1：上排两人、下面一个人居中，比并成一排的细长条好看
  else if (n === 3) { cols = 2; rows = 2; }
  else if (n === 4) { cols = 2; rows = 2; }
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
    <div class="tile-flags"></div>
    <button class="tile-fs" type="button" title="放大这个人"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M8 3H5a2 2 0 00-2 2v3M16 3h3a2 2 0 012 2v3M8 21H5a2 2 0 01-2-2v-3M16 21h3a2 2 0 002-2v-3"/></svg></button>`;
  grid.appendChild(tile);
  tile.classList.toggle('mirror', !!prefs.mirror);
  // 有美颜时本地预览也要看到处理后的画面，不然自己看到的和别人看到的不一样
  renderLocalPreview();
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
      <div class="tile-flags"></div>
    <button class="tile-fs" type="button" title="放大这个人"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M8 3H5a2 2 0 00-2 2v3M16 3h3a2 2 0 012 2v3M8 21H5a2 2 0 01-2-2v-3M16 21h3a2 2 0 002-2v-3"/></svg></button>`;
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

// ---------- 会议房 / 频道房 ----------
let joinedRoom = '';   // 已经确认进房的那个房间号，防止重复开会

function markJoined() {
  if (!room || joinedRoom === room) return;
  joinedRoom = room;
  if (roomKind === 'meeting') applyRoomKind();
}

// 会议房：进来就是会议，侧栏收起、会议铺满，聊天退到会内消息
function applyRoomKind() {
  const isMeet = roomKind === 'meeting';
  document.body.classList.toggle('meeting-room', isMeet);
  if ($('sideRoom')) $('sideRoom').textContent = (isMeet ? '会议 ' : '#') + room;
  if ($('chatTitle')) $('chatTitle').textContent = (isMeet ? '会议 ' : '#') + room;
  if (isMeet) {
    if (!inMeeting) startMeeting();
    setTimeout(() => {
      if (roomKind !== 'meeting') return;
      if (!theaterMode) toggleTheater(true, true);
      setLayout(prefs.meetLayout || 'side', true);
    }, 300);
    toast('会议已开始 · ' + room, 2200);
  } else {
    if (theaterMode) toggleTheater(false, true);
    setLayout('grid', true);
  }
}

// 布局三档：宫格 / 演讲者（一大带缩略）/ 侧栏（画面 + 会内消息）
function setLayout(mode, silent) {
  const ly = ['grid', 'speaker', 'side'].includes(mode) ? mode : 'grid';
  prefs.meetLayout = ly;
  savePrefs();
  const g = $('videoGrid');
  if (g) g.dataset.layout = ly;
  const m = $('meetingGrid');
  if (m) m.classList.toggle('side-hidden', ly !== 'side');
  document.querySelectorAll('#layoutSeg .mb-seg-item').forEach((b) => b.classList.toggle('active', b.dataset.ly === ly));
  if (ly === 'speaker') pickSpeakerTile();
  layoutGrid();
  if (!silent) toast(ly === 'grid' ? '宫格布局' : ly === 'speaker' ? '演讲者布局' : '带侧栏布局', 1400);
}

// 演讲者画面优先：屏幕共享 > 被点过的人 > 第一个远端 > 自己
function pickSpeakerTile() {
  const g = $('videoGrid');
  if (!g) return;
  let on = g.querySelector('.tile[data-share="1"]');
  if (!on) on = g.querySelector('.tile.picked');
  if (!on) {
    const remotes = [...g.querySelectorAll('.tile:not(#tile-local)')];
    on = remotes[0] || g.querySelector('#tile-local');
  }
  g.querySelectorAll('.tile.onair').forEach((t) => t.classList.remove('onair'));
  if (on) on.classList.add('onair');
}

// 单个人画面放大到全屏；再点一次、按 Esc 或点任意处收回
function focusTile(tile) {
  if (!tile) return;
  const already = tile.classList.contains('tile-full');
  document.querySelectorAll('.tile.tile-full').forEach((t) => t.classList.remove('tile-full'));
  document.body.classList.toggle('tile-full-open', !already);
  if (!already) {
    tile.classList.add('tile-full');
    document.querySelectorAll('.tile.picked').forEach((t) => t.classList.remove('picked'));
    tile.classList.add('picked');
  }
}
function exitTileFocus() {
  if (!document.body.classList.contains('tile-full-open')) return false;
  document.querySelectorAll('.tile.tile-full').forEach((t) => t.classList.remove('tile-full'));
  document.body.classList.remove('tile-full-open');
  return true;
}

function hangup() {
  if (theaterMode) toggleTheater(false, true);
  if (screenStream) { screenStream.getTracks().forEach((t) => t.stop()); screenStream = null; sharing = false; }
  // 美颜管线先拆，否则它还会攥着摄像头轨道一直画
  if (beautyOn || beautyTrack || beautyRaf) beautyStop();
  if (localStream) localStream.getTracks().forEach((t) => { try { t.stop(); } catch {} });
  localStream = null; cameraTrack = null; inMeeting = false;
  if (window.SSPWA) { try { SSPWA.keepAwake(false); } catch (e) {} }
  handRaised = false;
  peers.forEach((p) => {
    ['audio', 'video'].forEach((k) => { const s = senderOf(p.pc, k); if (s) s.replaceTrack(null); });
    p.remoteStream = null; p.rs = null;
    p.state = { mic: true, cam: true, sharing: false, hand: false };
  });
  clearInterval(meetingTimerId); meetingTimerId = null;
  document.body.classList.remove('meeting-room');
  joinedRoom = '';
  layoutGrid();
  $('videoGrid').innerHTML = '';
  $('meetingGrid').classList.remove('show');
  setMeetLayout(false);
  $('shareBtn').classList.remove('on');
  $('raiseBtn').classList.remove('on');
  broadcastMediaState();
  stopDiagLoop();
  layoutGrid();
  renderMeetPeople();
  // 录到一半挂断也要收尾，否则文件永远不落地
  if (window.MeetTools) MeetTools.destroy();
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
  if (!micOn) {
    // 主持人全员闭麦期间，成员不能自己开麦，只能申请；否则这个功能形同虚设
    if (roomMeta.mutedAll && !isTopHost()) {
      if (speakReqPending) { toast('已经申请过了，等主持人放行'); return; }
      if (wsLive()) {
        try { ws.send(JSON.stringify({ type: 'request-speak' })); } catch {}
        speakReqPending = true;
        toast('已向主持人申请发言');
        refreshHostUI();
      } else {
        toast('信令未连接，申请发不出去');
      }
      return;
    }
  }
  forceMic(!micOn);
  if (micOn) speakReqPending = false;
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

// ---------- 设备管理 ----------
let lastPongAt = 0;

function qualityAsk(h) {
  let height = +(h || prefs.quality || 480);
  // iOS 的 WebView 内存给得紧，720p 编码 + 多路解码很容易被系统直接杀掉
  if (window.SSPWA && SSPWA.isIOS) height = Math.min(height, 480);
  return {
    width: { ideal: Math.round((height * 4) / 3) },
    height: { ideal: height },
    frameRate: { ideal: height >= 720 ? 24 : 15, max: 30 },
    facingMode: 'user',
  };
}

function devFallbackLabel(d, i, kind) {
  if (d.label) return d.label;
  const base = kind === 'videoinput' ? '摄像头' : kind === 'audioinput' ? '麦克风' : '扬声器';
  return base + ' ' + (i + 1);
}

async function refreshDeviceList() {
  if (!navigator.mediaDevices || !navigator.mediaDevices.enumerateDevices) return;
  let list = [];
  try { list = await navigator.mediaDevices.enumerateDevices(); } catch { return; }
  const fill = (selId, kind, saved) => {
    const el = $(selId);
    if (!el) return;
    const items = list.filter((d) => d.kind === kind);
    const prev = el.value;
    el.innerHTML = '';
    const o0 = document.createElement('option');
    o0.value = ''; o0.textContent = '默认设备';
    el.appendChild(o0);
    items.forEach((d, i) => {
      const o = document.createElement('option');
      o.value = d.deviceId;
      o.textContent = devFallbackLabel(d, i, kind);
      el.appendChild(o);
    });
    const want = saved || prev || '';
    if (want && items.some((d) => d.deviceId === want)) el.value = want;
  };
  fill('camSelect', 'videoinput', prefs.camId);
  fill('micSelect', 'audioinput', prefs.micId);
  fill('spkSelect', 'audiooutput', prefs.spkId);
  const canSink = typeof HTMLMediaElement !== 'undefined'
    && typeof HTMLMediaElement.prototype.setSinkId === 'function';
  const spk = $('spkSelect');
  if (spk) spk.disabled = !canSink;
  if ($('spkHint')) {
    $('spkHint').textContent = canSink
      ? '只改变你自己听到的声音，别人不受影响。'
      : '这个浏览器不允许指定音频输出，声音会走系统默认设备。';
  }
}

function localPreviewStream() {
  if (sharing && screenStream) return screenStream;
  if (beautyOn && beautyStream) return beautyStream;
  return localStream;
}

function renderLocalPreview() {
  const v = document.querySelector('#tile-local video');
  if (!v) return;
  const s = localPreviewStream();
  if (v.srcObject !== s) { v.srcObject = s; v.play().catch(() => {}); }
}

async function switchCamera(id) {
  prefs.camId = id || ''; savePrefs();
  if (!inMeeting) return;
  let track = null;
  try {
    const s = await navigator.mediaDevices.getUserMedia({
      video: Object.assign({}, qualityAsk(), id ? { deviceId: { exact: id } } : {}),
    });
    track = s.getVideoTracks()[0];
  } catch { toast('这个摄像头打不开，先看看系统权限'); return; }
  if (!track) { toast('没拿到摄像头画面'); return; }
  const old = cameraTrack;
  cameraTrack = track;
  track.enabled = camOn;
  if (!localStream) localStream = new MediaStream();
  if (old) {
    try { old.stop(); } catch {}
    try { localStream.removeTrack(old); } catch {}
  }
  localStream.addTrack(track);
  // 美颜管线跟着换源，否则还在画上一个摄像头的画面
  if (beautyOn) beautyAttachSource();
  peers.forEach((p, pid) => syncMediaToPeer(pid));
  renderLocalPreview();
  updateTileFlags();
  toast('摄像头已切换');
}

async function switchMic(id) {
  prefs.micId = id || ''; savePrefs();
  if (!inMeeting) return;
  let track = null;
  try {
    const s = await navigator.mediaDevices.getUserMedia({
      audio: Object.assign(
        { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
        id ? { deviceId: { exact: id } } : {}
      ),
    });
    track = s.getAudioTracks()[0];
  } catch { toast('这个麦克风打不开，先看看系统权限'); return; }
  if (!track) { toast('没拿到麦克风'); return; }
  const old = localStream ? localStream.getAudioTracks()[0] : null;
  if (old) {
    try { old.stop(); } catch {}
    try { localStream.removeTrack(old); } catch {}
  }
  if (!localStream) localStream = new MediaStream();
  track.enabled = micOn;
  localStream.addTrack(track);
  // 降噪链跟着换源，否则还在处理已经被停掉的那条老轨道
  if (window.Denoise && window.Denoise.isOn()) window.Denoise.rebuild();
  peers.forEach((p, pid) => syncMediaToPeer(pid));
  renderLocalPreview();
  toast('麦克风已切换');
}

async function switchSpeaker(id) {
  prefs.spkId = id || ''; savePrefs();
  if (typeof HTMLMediaElement === 'undefined'
    || typeof HTMLMediaElement.prototype.setSinkId !== 'function') {
    toast('这个浏览器不支持指定音频输出');
    return;
  }
  const vids = [...document.querySelectorAll('#videoGrid video')].filter((v) => !v.closest('#tile-local'));
  let ok = 0;
  for (const v of vids) {
    try { await v.setSinkId(id || ''); ok++; } catch {}
  }
  toast(ok ? '声音输出已切换' : '系统不允许切换输出设备');
}

async function applyQuality(q) {
  prefs.quality = +q; savePrefs();
  document.querySelectorAll('#qualitySeg .seg-item').forEach((b) => {
    b.classList.toggle('active', +b.dataset.q === +q);
  });
  if (!cameraTrack) return;
  const ask = qualityAsk(q);
  try {
    await cameraTrack.applyConstraints({ width: ask.width, height: ask.height, frameRate: ask.frameRate });
  } catch {
    toast('这个摄像头不支持该清晰度，已尽量接近');
  }
}

function applyMirror(on) {
  prefs.mirror = !!on; savePrefs();
  const t = $('tile-local');
  if (t) t.classList.toggle('mirror', !!on);
  const sw = $('mirrorSwitch');
  if (sw) sw.classList.toggle('on', !!on);
}

// ---------- 美颜（全部在本机画布上完成，画面不出设备） ----------
// 管线状态在文件顶部统一声明，这里只放实现

function beautySupported() {
  try {
    return typeof document.createElement('canvas').captureStream === 'function';
  } catch { return false; }
}

function beautyLevels() {
  return {
    s: Math.max(0, Math.min(100, +prefs.smooth || 0)) / 100,
    b: Math.max(0, Math.min(100, +prefs.bright || 0)) / 100,
    t: Math.max(0, Math.min(100, +prefs.tone || 0)) / 100,
  };
}

function beautySize() {
  const st = (cameraTrack && cameraTrack.getSettings) ? cameraTrack.getSettings() : {};
  let w = st.width || 640;
  let h = st.height || 480;
  // 处理尺寸压到 640 宽：手机编码器实际也就发这么大，画布再大纯属白烧电
  const cap = 640;
  if (w > cap) { h = Math.round((h * cap) / w); w = cap; }
  return { w: Math.max(2, w - (w % 2)), h: Math.max(2, h - (h % 2)) };
}

function beautyAttachSource() {
  if (!beautyVideo || !cameraTrack) return;
  beautyVideo.srcObject = new MediaStream([cameraTrack]);
  beautyVideo.play().catch(() => {});
  if (beautyCanvas) {
    const { w, h } = beautySize();
    if (beautyCanvas.width !== w || beautyCanvas.height !== h) {
      beautyCanvas.width = w;
      beautyCanvas.height = h;
    }
  }
}

function paintBeauty() {
  if (!beautyCtx || !beautyVideo || beautyVideo.readyState < 2) return;
  const w = beautyCanvas.width;
  const h = beautyCanvas.height;
  const lv = beautyLevels();
  const ctx = beautyCtx;
  ctx.globalCompositeOperation = 'source-over';
  ctx.globalAlpha = 1;
  const bright = (1 + lv.b * 0.26).toFixed(3);
  const sat = (1 + lv.t * 0.14).toFixed(3);
  // 1) 柔化层：磨皮强度直接换算成模糊半径
  ctx.filter = lv.s > 0.02
    ? 'blur(' + (lv.s * 5).toFixed(2) + 'px) brightness(' + bright + ') saturate(' + sat + ')'
    : 'brightness(' + bright + ') saturate(' + sat + ')';
  ctx.drawImage(beautyVideo, 0, 0, w, h);
  // 2) 把清晰画面按比例压回去，留住眼睛眉毛的边，别整张糊成面团
  if (lv.s > 0.02) {
    ctx.filter = 'none';
    ctx.globalAlpha = 0.55 - lv.s * 0.35;
    ctx.drawImage(beautyVideo, 0, 0, w, h);
    ctx.globalAlpha = 1;
  }
  // 3) 红润：极淡的暖色，soft-light 只改色不改明暗结构
  if (lv.t > 0.02) {
    ctx.filter = 'none';
    ctx.globalCompositeOperation = 'soft-light';
    ctx.globalAlpha = 0.22 * lv.t;
    ctx.fillStyle = '#ff7d63';
    ctx.fillRect(0, 0, w, h);
    ctx.globalCompositeOperation = 'source-over';
    ctx.globalAlpha = 1;
  }
}

function beautyTick(now) {
  beautyRaf = requestAnimationFrame(beautyTick);
  if (now - beautyFrameAt < 1000 / BEAUTY_FPS) return;
  beautyFrameAt = now;
  paintBeauty();
}

async function beautyStart() {
  if (!beautySupported()) { toast('这个浏览器内核不支持本机美颜，画面保持原样'); syncBeautyUI(); return false; }
  if (!cameraTrack) { toast('先打开摄像头再开美颜'); syncBeautyUI(); return false; }
  if (!beautyVideo) {
    beautyVideo = document.createElement('video');
    beautyVideo.muted = true;
    beautyVideo.defaultMuted = true;
    beautyVideo.playsInline = true;
    beautyVideo.setAttribute('playsinline', '');
    beautyVideo.autoplay = true;
    beautyVideo.style.cssText = 'position:fixed;left:-9999px;top:0;width:2px;height:2px;opacity:0;pointer-events:none';
    document.body.appendChild(beautyVideo);
  }
  beautyVideo.srcObject = new MediaStream([cameraTrack]);
  try { await beautyVideo.play(); } catch {}
  // 等首帧，否则新流可能先送出几帧黑场
  await new Promise((resolve) => {
    if (beautyVideo.videoWidth) return resolve();
    const t = setTimeout(resolve, 900);
    beautyVideo.onloadedmetadata = () => { clearTimeout(t); resolve(); };
  });
  const { w, h } = beautySize();
  if (!beautyCanvas) {
    beautyCanvas = document.createElement('canvas');
    beautyCtx = beautyCanvas.getContext('2d');
  }
  beautyCanvas.width = w;
  beautyCanvas.height = h;
  beautyStream = beautyCanvas.captureStream(BEAUTY_FPS);
  beautyTrack = beautyStream.getVideoTracks()[0];
  beautyOn = true;
  paintBeauty();
  if (beautyRaf) cancelAnimationFrame(beautyRaf);
  beautyFrameAt = 0;
  beautyRaf = requestAnimationFrame(beautyTick);
  peers.forEach((p, pid) => syncMediaToPeer(pid));
  renderLocalPreview();
  syncBeautyUI();
  return true;
}

function beautyStop() {
  beautyOn = false;
  if (beautyRaf) { cancelAnimationFrame(beautyRaf); beautyRaf = 0; }
  if (beautyTrack) { try { beautyTrack.stop(); } catch {} beautyTrack = null; }
  beautyStream = null;
  if (beautyVideo) { try { beautyVideo.pause(); beautyVideo.srcObject = null; } catch {} }
  peers.forEach((p, pid) => syncMediaToPeer(pid));
  renderLocalPreview();
  syncBeautyUI();
}

async function setBeauty(on) {
  if (!on) { beautyStop(); return false; }
  return beautyStart();
}

function syncBeautyUI() {
  const sw = $('beautySwitch');
  if (sw) {
    sw.classList.toggle('on', !!beautyOn);
    sw.disabled = !beautySupported();
  }
  if ($('beautyHint')) {
    $('beautyHint').textContent = !beautySupported()
      ? '这个浏览器内核不做本机画面处理（iOS 上的 Safari 内核就是这样），所以保持原始画面。'
      : (beautyOn
        ? '正在本机处理中，别人看到的就是这个效果；处理尺寸 640 宽，省电也够清。'
        : '关闭时用原始摄像头画面，几乎不占额外算力。');
  }
  [['smooth', 'smoothRange', 'smoothVal'], ['bright', 'brightRange', 'brightVal'], ['tone', 'toneRange', 'toneVal']]
    .forEach(([key, rid, vid]) => {
      const r = $(rid);
      const v = $(vid);
      const n = prefs[key] == null ? 0 : prefs[key];
      if (r) r.value = String(n);
      if (v) v.textContent = String(n);
    });
}

function openDevicePanel(force) {
  const el = $('devicePanel');
  if (!el) return;
  const open = typeof force === 'boolean' ? force : !el.classList.contains('show');
  if (open) { refreshDeviceList(); syncDenoiseUI(); syncBigRoomUI(); }
  el.classList.toggle('show', open);
  if ($('sheetMask')) $('sheetMask').classList.toggle('show', open);
}

// ---------- 智能降噪 ----------
function syncDenoiseUI() {
  const sw = $('denoiseSwitch');
  const hint = $('denoiseHint');
  const D = window.Denoise;
  const on = !!(D && D.isOn());
  if (sw) sw.classList.toggle('on', on);
  if (!hint) return;
  if (!D || !D.supported()) {
    hint.textContent = '这个环境不支持音频工作线程，降噪开不了。';
    return;
  }
  if (!inMeeting) {
    hint.textContent = '进会议后才能开。开着进会的话下次会自动接上。';
  } else if (D.isBusy()) {
    hint.textContent = '正在加载降噪模型…';
  } else if (on) {
    hint.textContent = '已开启：键盘声、风扇声、空调声会被压下去，人声保留。';
  } else if (D.lastError()) {
    hint.textContent = '上次没起来：' + D.lastError();
  } else {
    hint.textContent = '在浏览器降噪之上再压一层，键盘声、风扇声、空调声会明显干净。';
  }
}

async function toggleDenoise() {
  const D = window.Denoise;
  if (!D) return;
  if (!inMeeting) { toast('进会议后才能开降噪'); return; }
  const sw = $('denoiseSwitch');
  if (sw) sw.classList.toggle('on', !D.isOn());
  if ($('denoiseHint')) $('denoiseHint').textContent = D.isOn() ? '正在关闭…' : '正在加载降噪模型…';
  const next = D.isOn() ? await D.set(false) : await D.start();
  syncDenoiseUI();
  if (next) toast('智能降噪已开启');
}

function openBeautyPanel(force) {
  const el = $('beautyPanel');
  if (!el) return;
  const open = typeof force === 'boolean' ? force : !el.classList.contains('show');
  if (open) syncBeautyUI();
  el.classList.toggle('show', open);
  if ($('sheetMask')) $('sheetMask').classList.toggle('show', open);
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
  if (bigRoomOn()) {
    relaySend({ kind: 'meet-chat', from: myName, text });
    return;
  }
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
  // 自己的那一行也放进去，房主/管理员一眼能看到自己是什么身份
  const selfRow = document.createElement('div');
  selfRow.className = 'peer';
  selfRow.innerHTML =
    '<div class="avatar ' + avClass(myName, 0) + '">' + escapeHtml(avatarText(myName)) + '</div>' +
    '<div class="meta"><div class="name">' + escapeHtml(myName) + roleTagHtml(myRole) + '</div>' +
    '<div class="status"><span class="dot"></span> 我</div></div>';
  selfRow.onclick = () => openMemberSheet(selfId || 'me');
  list.appendChild(selfRow);

  peers.forEach((p, id) => {
    const row = document.createElement('div');
    row.className = 'peer' + (id === activePeerId ? ' active' : '');
    const role = roleMap.get(id) || 'member';
    row.innerHTML =
      '<div class="avatar ' + avClass(id, p.name) + '">' + escapeHtml(avatarText(p.name)) + '</div>' +
      '<div class="meta"><div class="name">' + escapeHtml(p.name) + roleTagHtml(role) + '</div>' +
      '<div class="status"><span class="dot"></span> ' + stateText(id) + '</div></div>';
    row.onclick = () => { activePeerId = id; openMemberSheet(id); };
    list.appendChild(row);
  });
  const el = $('sidePeerCount');
  if (el) el.textContent = (peers.size + 1) + ' 人在线';
}

function roleTagHtml(role) {
  if (role === 'owner') return '<span class="role-tag r-owner">房主</span>';
  if (role === 'host') return '<span class="role-tag r-host">管理员</span>';
  if (role === 'cohost') return '<span class="role-tag r-cohost">协管</span>';
  return '';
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

// 侧栏只列「我进过的房间」。别人房间的目录一律不下发 —— 房间之间不许横向串门，
// 唯一入口是知道房间号（有密码还要再验一次）。贡献者另有一份自己名下房间的清单。
function renderRoomList() {
  renderMyRooms();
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
      renderMessage(e.n, e.text, !!e.mine, true, e.ts, e.mid, e.mine ? 'read' : undefined,
        (e.reply || e.rc) ? { reply: e.reply || null, recalled: !!e.rc } : null);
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
  if (open) { renderFingerprints(); refreshPairTypes(); renderPool(); }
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
  const hero = $('heroView'), st = $('startView'), jn = $('joinView2'), pv = $('previewView');
  hero.style.display = which === 'hero' ? '' : 'none';
  st.classList.toggle('show', which === 'start');
  jn.classList.toggle('show', which === 'join');
  if (pv) pv.classList.toggle('show', which === 'preview');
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

// ---------- 创建 / 加入：会议与频道分开走 ----------
function closeAcSubs() {
  ['createSub', 'joinSub'].forEach((id) => { const el = $(id); if (el) el.hidden = true; });
  ['quickCard', 'joinCard'].forEach((id) => { const el = $(id); if (el) el.setAttribute('aria-expanded', 'false'); });
}
function toggleAcSub(which) {
  const sub = $(which);
  if (!sub) return;
  const card = $(which === 'createSub' ? 'quickCard' : 'joinCard');
  const willOpen = sub.hidden;
  closeAcSubs();
  sub.hidden = !willOpen;
  if (card) card.setAttribute('aria-expanded', String(willOpen));
}

// 创建会议：现生成 9 位会议码，进去直接开会
async function createMeeting() {
  closeAcSubs();
  if (entering) return;
  pendingKind = 'meeting';
  joinMode = false;
  pwdEnabled = false;
  if ($('pwdSwitch')) $('pwdSwitch').classList.remove('on');
  if ($('startPwdInput')) $('startPwdInput').value = '';
  if ($('startNameInput')) $('startNameInput').value = (prefs.name || '').trim() || '我';
  if ($('newRoomInput')) $('newRoomInput').value = newRoomCode();
  setStartMode('auto');
  if (!NATIVE) {
    // 网页版没有本机信令，只能拿别人的节点开会
    showPanel('start');
    if ($('startTitle')) $('startTitle').textContent = '创建会议';
    if ($('doStartBtn')) $('doStartBtn').textContent = '创建会议';
    setStartMode('manual');
    startRunKind('meeting', '创建会议');
    toast('网页版不能自建入口：填一条信令地址就能开会议', 3600);
    return;
  }
  await enterRoom(false, 'meeting');
}

// 创建频道：频道名用文字，进去先聊天
function createChannel() {
  closeAcSubs();
  pendingKind = 'channel';
  joinMode = false;
  showPanel('start');
  if ($('newRoomInput')) $('newRoomInput').value = genRoomName();
  if ($('startNameInput')) $('startNameInput').value = (prefs.name || '').trim() || '我';
  startRunKind('channel', '创建频道');
}

// 加入会议：走预览页，先试摄像头和声音
function joinMeeting() {
  closeAcSubs();
  pendingKind = 'meeting';
  joinMode = true;
  showPanel('join');
  startRunKind('meeting', '加入会议');
  if ($('joinRoomInput')) {
    $('joinRoomInput').placeholder = '9 位会议码，例如 482913607';
    $('joinRoomInput').focus();
  }
  if ($('doJoinBtn')) $('doJoinBtn').textContent = '下一步：预览';
}

// 加入频道：直接进聊天
function joinChannel() {
  closeAcSubs();
  pendingKind = 'channel';
  joinMode = true;
  showPanel('join');
  startRunKind('channel', '加入频道');
  if ($('joinRoomInput')) {
    $('joinRoomInput').placeholder = '频道名，例如 team-4821';
    $('joinRoomInput').focus();
  }
  if ($('doJoinBtn')) $('doJoinBtn').textContent = '加入频道';
}

// 表单标题、按钮文案跟着「会议/频道」走，避免同一个表单两种含义混着写
function startRunKind(kind, title) {
  const meet = kind === 'meeting';
  if ($('startTitle')) $('startTitle').textContent = title;
  if ($('joinViewTitle')) $('joinViewTitle').textContent = title;
  if ($('doStartBtn')) $('doStartBtn').textContent = title;
  if ($('pvTitle')) $('pvTitle').textContent = title;
  const st = $('startView'); if (st) st.dataset.kind = kind;
  const jn = $('joinView2'); if (jn) jn.dataset.kind = kind;
  const hint = $('startModeHint');
  if (hint && meet) hint.textContent = '自动：后台起本机信令，会议码与入口都填好；发起后直接进会议。';
  if (hint && !meet) hint.textContent = '自动：后台起本机信令 + 公网隧道，入口自动填好并生成邀请。';
}

// ---------- 入会预览 ----------
let pvStream = null;
let pendingStream = null;
let pvMicOn = true;
let pvCamOn = false;
let pvLevelRaf = 0;
let pvAudioCtx = null;
let pvPending = null;

function showPanelPreview() {
  const hero = $('heroView'), st = $('startView'), jn = $('joinView2'), pv = $('previewView');
  if (hero) hero.style.display = 'none';
  if (st) st.classList.remove('show');
  if (jn) jn.classList.remove('show');
  if (pv) pv.classList.add('show');
}

async function openPreview() {
  const rm = (($('joinRoomInput') || {}).value || '').trim();
  const nm = (($('joinNameInput') || {}).value || '').trim() || prefs.name || '';
  const pw = (($('joinPwdInput') || {}).value || '').trim();
  const sig = (($('joinSignalInput') || {}).value || '').trim();
  clearErr('joinErr');
  if (!rm) { showErr('joinErr', '请先填会议号'); $('joinRoomInput').focus(); return; }
  if (joinEntryMode !== 'direct' && !/^\d{6,9}$/.test(rm)) {
    showErr('joinErr', '会议码用 6-9 位数字');
    $('joinRoomInput').focus();
    return;
  }
  pvPending = { room: rm, name: nm, pwd: pw, sig, mode: joinEntryMode };
  showPanelPreview();
  if ($('pvSub')) {
    $('pvSub').textContent = '会议 ' + rm + (sig ? ' · ' + sig : (joinEntryMode === 'direct' ? '' : ' · 信令按会议号自动匹配'));
  }
  if ($('pvNameInput')) $('pvNameInput').value = nm || (prefs.name || '');
  if ($('pvErr')) clearErr('pvErr');
  pvMicOn = !!prefs.autoMic;
  pvCamOn = !!prefs.autoCam;
  await refreshPreviewMedia();
  syncPreviewUI();
  startPreviewLevel();
}

function stopPreviewMedia() {
  stopPreviewLevel();
  if (pvStream) { pvStream.getTracks().forEach((t) => { try { t.stop(); } catch {} }); pvStream = null; }
  const v = $('pvVideo');
  if (v) v.srcObject = null;
}

async function refreshPreviewMedia() {
  const wantV = pvCamOn;
  const wantA = pvMicOn;
  if (!wantV && !wantA) { stopPreviewMedia(); syncPreviewUI(); return; }
  let needNew = !pvStream;
  if (pvStream) {
    const hasV = pvStream.getVideoTracks().length > 0;
    const hasA = pvStream.getAudioTracks().length > 0;
    if ((wantV && !hasV) || (wantA && !hasA)) needNew = true;
  }
  if (needNew) {
    stopPreviewMedia();
    try {
      pvStream = await navigator.mediaDevices.getUserMedia({
        audio: wantA ? { echoCancellation: true, noiseSuppression: true } : false,
        video: wantV ? qualityAsk(prefs.quality) : false,
      });
    } catch (e) {
      try { pvStream = await navigator.mediaDevices.getUserMedia({ audio: wantA, video: wantV }); } catch (_) { pvStream = null; }
    }
  }
  if (pvStream) {
    pvStream.getVideoTracks().forEach((t) => { t.enabled = wantV; });
    pvStream.getAudioTracks().forEach((t) => { t.enabled = wantA; });
    const v = $('pvVideo');
    if (v) {
      v.srcObject = pvStream;
      v.classList.toggle('mirror', !!prefs.mirror);
    }
  }
  syncPreviewUI();
}

function syncPreviewUI() {
  const hasV = !!(pvStream && pvStream.getVideoTracks().length && pvCamOn);
  if ($('pvVideo')) $('pvVideo').classList.toggle('on', hasV);
  if ($('pvAvatarWrap')) $('pvAvatarWrap').classList.toggle('off', hasV);
  if ($('pvAvatar')) $('pvAvatar').textContent = avatarText((($('pvNameInput') || {}).value || prefs.name || '?').trim());
  if ($('pvCamBtn')) $('pvCamBtn').classList.toggle('off', !pvCamOn);
  if ($('pvMicBtn')) $('pvMicBtn').classList.toggle('off', !pvMicOn);
  if ($('pvTip')) {
    $('pvTip').textContent = !pvStream
      ? '没有拿到麦克风或摄像头，可以只用文字进会'
      : (pvCamOn ? '看到自己就说明没问题，可以入会了' : '摄像头关着，只发声音');
  }
  if ($('pvJoinBtn')) $('pvJoinBtn').disabled = false;
}

function startPreviewLevel() {
  stopPreviewLevel();
  if (!pvStream || !pvStream.getAudioTracks().length) return;
  try {
    pvAudioCtx = new (window.AudioContext || window.webkitAudioContext)();
    const src = pvAudioCtx.createMediaStreamSource(pvStream);
    const an = pvAudioCtx.createAnalyser();
    an.fftSize = 512;
    src.connect(an);
    const buf = new Uint8Array(an.frequencyBinCount);
    const bar = $('pvLevel');
    const tick = () => {
      an.getByteTimeDomainData(buf);
      let peak = 0;
      for (let i = 0; i < buf.length; i++) peak = Math.max(peak, Math.abs(buf[i] - 128));
      if (bar && bar.firstElementChild) bar.firstElementChild.style.width = Math.min(100, Math.round((peak / 56) * 100)) + '%';
      pvLevelRaf = requestAnimationFrame(tick);
    };
    tick();
  } catch {}
}
function stopPreviewLevel() {
  if (pvLevelRaf) cancelAnimationFrame(pvLevelRaf);
  pvLevelRaf = 0;
  if (pvAudioCtx) { try { pvAudioCtx.close(); } catch {} pvAudioCtx = null; }
  const bar = $('pvLevel');
  if (bar && bar.firstElementChild) bar.firstElementChild.style.width = '0%';
}

// 确认入会：把预览的流和设备开关一起带进会议
async function confirmJoin() {
  if (!pvPending) return;
  const nm = (($('pvNameInput') || {}).value || '').trim();
  if (!nm) { showErr('pvErr', '请填写名字'); $('pvNameInput').focus(); return; }
  prefs.name = nm;
  prefs.autoMic = pvMicOn;
  prefs.autoCam = pvCamOn;
  savePrefs();
  if ($('joinRoomInput')) $('joinRoomInput').value = pvPending.room;
  if ($('joinNameInput')) $('joinNameInput').value = nm;
  if ($('joinPwdInput')) $('joinPwdInput').value = pvPending.pwd || '';
  if ($('joinSignalInput')) $('joinSignalInput').value = pvPending.sig || '';
  setJoinMode(pvPending.mode);
  // 预览那条流直接交给会议，摄像头不用再授权一次
  if (pvStream) {
    pendingStream = pvStream;
    pvStream = null;
    stopPreviewLevel();
  }
  closePreviewOnly();
  await enterRoom(true, 'meeting');
}

// 只关预览，不动流（流已交给会议）
function closePreviewOnly() {
  stopPreviewLevel();
  const v = $('pvVideo');
  if (v) v.srcObject = null;
  const pv = $('previewView');
  if (pv) pv.classList.remove('show');
}

// 从预览页返回时要把设备放掉，不然摄像头灯一直亮着
function leavePreview() {
  stopPreviewMedia();
  pvPending = null;
  closePreviewOnly();
  showPanel(joinMode ? 'join' : 'hero');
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
  joinedRoom = '';
  document.body.classList.remove('meeting-room');
  exitTileFocus();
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
async function enterRoom(isJoin, kind) {
  if (entering) return;
  // 没显式指定就沿用表单上选定的类型
  const wantKind = kind === 'meeting' ? 'meeting' : (kind === 'channel' ? 'channel' : pendingKind);
  const errId = isJoin ? 'joinErr' : 'startErr';
  const nameEl = isJoin ? $('joinNameInput') : $('startNameInput');
  const roomEl = isJoin ? $('joinRoomInput') : $('newRoomInput');
  const pwdEl = isJoin ? $('joinPwdInput') : $('startPwdInput');

  const nm = (nameEl.value || '').trim();
  const rm = (roomEl.value || '').trim();
  const pw = (pwdEl.value || '').trim();

  clearErr(errId);
  if (!nm) { showErr(errId, '请填写昵称'); nameEl.focus(); return; }
  if (!rm) {
    if (isJoin) { showErr(errId, '请填写房间号'); roomEl.focus(); return; }
    // 新建时没填就现生成一个 9 位数字房间号，跟会议码一样
    roomEl.value = newRoomCode();
    return enterRoom(isJoin);
  }
  // 房间号以纯数字为主（9 位，像会议码）；历史遗留的字母房间号还能进
  if (!/^\d{6,9}$/.test(rm) && !/^[\w\u4e00-\u9fa5.-]{1,32}$/.test(rm)) {
    showErr(errId, '房间号用 6-9 位数字');
    return;
  }
  if (!isJoin && pwdEnabled && pw.length < 4) { showErr(errId, '密码至少 4 位，或关闭密码'); pwdEl.focus(); return; }

  entering = true;
  const btn = isJoin ? $('doJoinBtn') : $('doStartBtn');
  const label = btn.textContent;
  btn.disabled = true; btn.textContent = '正在连接…';

  try {
    myName = nm;
    room = rm;
    roomKind = wantKind;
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
    rememberRoom(room, roomKind);
    retryCount = 0;
    await connectSignal();
    // 记住这次进房的完整参数：iOS 上页面被 WebKit 回收重载后，靠它原地回到房间，
    // 而不是掉回首页让用户重新输一遍会议号和密码
    try {
      sessionStorage.setItem('ss_live', JSON.stringify({
        t: Date.now(), name: myName, room, pwd: plainPwd || '',
        // 记实际连上的那条 ws 地址最保险：没手填信令时 forcedNode 是空的
        join: !!isJoin, kind: roomKind, node: (ws && ws.url) || forcedNode || '', pub: publicWs || '', lan: lanUrl || '',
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

$('quickCard').onclick = () => toggleAcSub('createSub');
$('startCard').onclick = () => {
  if (!NATIVE) {
    toast('网页版不建立公网入口。用桌面版发起，或粘贴邀请加入', 3600);
    return;
  }
  showPanel('start');
};
$('joinCard').onclick = () => toggleAcSub('joinSub');
if ($('newMeetingBtn')) $('newMeetingBtn').onclick = createMeeting;
if ($('newChannelBtn')) $('newChannelBtn').onclick = createChannel;
if ($('joinMeetingBtn')) $('joinMeetingBtn').onclick = joinMeeting;
if ($('joinChannelBtn')) $('joinChannelBtn').onclick = joinChannel;
// 点空白处收起二级菜单
document.addEventListener('click', (e) => {
  if (e.target.closest('#createWrap') || e.target.closest('#joinWrap')) return;
  closeAcSubs();
});
// Esc 先收放大的人，再收二级菜单
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  if (exitTileFocus()) return;
  closeAcSubs();
});
document.querySelectorAll('[data-back]').forEach((b) => {
  b.onclick = () => {
    if (b.closest('#previewView')) { leavePreview(); return; }
    showPanel('hero');
  };
});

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
$('doStartBtn').onclick = () => enterRoom(false, pendingKind);
$('doJoinBtn').onclick = () => {
  if (pendingKind === 'meeting') { openPreview(); return; }
  enterRoom(true, 'channel');
};

// ---- 入会预览事件 ----
if ($('pvCamBtn')) $('pvCamBtn').onclick = async () => {
  pvCamOn = !pvCamOn;
  await refreshPreviewMedia();
  startPreviewLevel();
};
if ($('pvMicBtn')) $('pvMicBtn').onclick = async () => {
  pvMicOn = !pvMicOn;
  await refreshPreviewMedia();
  startPreviewLevel();
};
if ($('pvMicTest')) $('pvMicTest').onclick = () => {
  if (!pvStream || !pvStream.getAudioTracks().length) { toast('麦克风没开'); return; }
  toast('对着麦克风说句话，下面那条会跳');
  startPreviewLevel();
};
if ($('pvJoinBtn')) $('pvJoinBtn').onclick = confirmJoin;
if ($('pvNameInput')) $('pvNameInput').addEventListener('input', () => {
  if ($('pvAvatar')) $('pvAvatar').textContent = avatarText(($('pvNameInput').value || '?').trim());
});

// ---- 会议布局切换 ----
document.querySelectorAll('#layoutSeg .mb-seg-item').forEach((b) => {
  b.onclick = () => setLayout(b.dataset.ly);
});

// ---- 视频格：点放大键或双击 → 单个人全屏 ----
if ($('videoGrid')) {
  $('videoGrid').addEventListener('click', (e) => {
    const tile = e.target.closest('.tile');
    if (!tile) return;
    if (e.target.closest('.tile-fs') || document.body.classList.contains('tile-full-open')) {
      focusTile(tile);
      return;
    }
    if (prefs.meetLayout === 'speaker' || ($('videoGrid').dataset.layout === 'speaker')) {
      $('videoGrid').querySelectorAll('.tile.onair').forEach((t) => t.classList.remove('onair'));
      tile.classList.add('onair');
    }
  });
  $('videoGrid').addEventListener('dblclick', (e) => {
    const tile = e.target.closest('.tile');
    if (tile) focusTile(tile);
  });
}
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
// 打开「安全与身份」面板就等于看到信令池，不再有单独的池弹窗
if ($('secPoolLink')) $('secPoolLink').onclick = () => openPool();
try { provCode = localStorage.getItem('ss_prov_code') || ''; } catch (e) {}
myRooms = readMyRooms();
renderMyRooms();
renderProviderBox();
// 页面一起来就问一次贡献者码：本机能拿到就直接认领，不用等第一次进房
if (provCode) tryClaim(provCode);
loadProviderCode();
if ($('poolSwitch')) $('poolSwitch').onclick = () => setPool(!myPoolOn);
if ($('homeProvBtn')) $('homeProvBtn').onclick = openProviderSheet;
if ($('provSec')) {
  $('provSec').onclick = openProviderSheet;
  $('provSec').onkeydown = (e) => { if (e.key === 'Enter' || e.key === ' ') openProviderSheet(); };
}
if ($('replyClose')) $('replyClose').onclick = clearReply;
if ($('pinClose')) $('pinClose').onclick = () => { if (pinnedMid) togglePin(pinnedMid); };
// Esc 先撤回复，再撤置顶
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  if (replyTo) { clearReply(); return; }
});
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

// ---- 会议管理事件 ----
if ($('hostBtn')) $('hostBtn').onclick = () => openHostPanel();
if ($('hostClose')) $('hostClose').onclick = () => openHostPanel(false);
if ($('msClose')) $('msClose').onclick = closeMemberSheet;
if ($('waitBtn')) $('waitBtn').onclick = () => openHostPanel(true);
if ($('muteAllBtn')) $('muteAllBtn').onclick = () => {
  sendHost(roomMeta.mutedAll ? 'unmute-all' : 'mute-all');
};
if ($('lowerHandsBtn')) $('lowerHandsBtn').onclick = () => sendHost('lower-all-hands');
if ($('lockBtn')) $('lockBtn').onclick = () => sendHost('lock', { value: !roomMeta.locked });
if ($('everyoneHostBtn')) $('everyoneHostBtn').onclick = () => sendHost('everyone-host', { value: !roomMeta.everyoneHost });
if ($('admitAllBtn')) $('admitAllBtn').onclick = () => sendHost('admit-all');
if ($('speakReqBtn')) $('speakReqBtn').onclick = () => {
  if (speakReqPending) { toast('已经申请过了'); return; }
  if (!wsLive()) { toast('信令未连接'); return; }
  try { ws.send(JSON.stringify({ type: 'request-speak' })); } catch {}
  speakReqPending = true;
  toast('已向主持人申请发言');
  refreshHostUI();
};

// 等候席逐条放行/拒绝
if ($('waitList')) $('waitList').addEventListener('click', (e) => {
  const b = e.target.closest('button[data-wact]');
  if (!b) return;
  sendHost(b.dataset.wact, { target: b.dataset.wid });
});

// 控制台里的成员条目 → 打开单人管理
if ($('hostPeople')) $('hostPeople').addEventListener('click', (e) => {
  const it = e.target.closest('.hp-item');
  if (!it) return;
  openMemberSheet(it.dataset.mid);
});

// 单人管理动作
if ($('msActions')) $('msActions').addEventListener('click', (e) => {
  const b = e.target.closest('button[data-mact]');
  if (!b || !msTarget) return;
  const act = b.dataset.mact;
  if (act === 'kick') {
    if (!confirm('确定把「' + ((peers.get(msTarget) || {}).name || '这个人') + '」移出会议吗？')) return;
    sendHost('kick', { target: msTarget });
  } else if (act === 'transfer-owner') {
    if (!confirm('转让房主后，你将成为普通主持人，确定吗？')) return;
    sendHost('transfer-owner', { target: msTarget });
  } else if (act.startsWith('role-')) {
    sendHost('set-role', { target: msTarget, role: act.slice(5) });
  } else if (act === 'transfer-provider') {
    const nm = (peers.get(msTarget) || {}).name || '对方';
    if (!confirm('把这个房间交给「' + nm + '」？交出去后它就不在你的信令名下了。')) return;
    if (wsLive()) ws.send(JSON.stringify({ type: 'room-transfer-provider', room, target: msTarget }));
  } else if (act === 'room-destroy') {
    if (!confirm('删除房间 ' + room + '？里面所有人都会被请出，且无法恢复。')) return;
    if (wsLive()) ws.send(JSON.stringify({ type: 'room-destroy', room }));
  } else if (act === 'need-pool') {
    toast('对方还没在信令池挂牌，先请他打开「提供中转」');
  } else {
    sendHost(act, { target: msTarget });
  }
  closeMemberSheet();
});

if ($('wvCancel')) $('wvCancel').onclick = () => {
  showWaiting(false);
  try { if (ws) { ws.onclose = null; ws.close(); } } catch {}
  backToForm('已离开等候席');
};

// ---- 大房间模式（SFU）----
// 远端轨道不经过 peers Map，用影子 peer 直接交给 attachRemote 渲染，
// 这样格子、音量、全屏这些 UI 一行都不用重写。
function sfuAttach(id, name, stream) {
  attachRemote(id, name, stream);
}
function sfuDetach(id) {
  const tile = $('tile-' + id);
  if (tile) tile.remove();
  layoutGrid();
  renderMeetPeople();
}
async function setBigRoom(on) {
  if (!window.SfuClient) { toast('这个版本没有大房间模块'); return; }
  if (on) {
    if (!inMeeting) { toast('先开会议再切大房间'); return; }
    if (!localStream || !localStream.getAudioTracks().length) { toast('没有麦克风，大房间只有画面'); }
    try {
      await window.SfuClient.join({ id: selfId, name: myName, room: room, stream: localStream });
      prefs.bigRoom = true; savePrefs();
      syncBigRoomUI('joined');
      sysMeet('已切到大房间模式：媒体经服务器转发，人多时更稳');
      // 大房间下不再给其他人建点对点音视频，聊天仍走原来的加密通道
      peers.forEach((p, id) => { try { if (p.pc) p.pc.getSenders().forEach((s) => { if (s.track) s.replaceTrack(null).catch(() => {}); }); } catch (e) {} });
    } catch (err) {
      toast('大房间没连上：' + String((err && err.message) || err));
      syncBigRoomUI('idle');
    }
  } else {
    window.SfuClient.leave();
    prefs.bigRoom = false; savePrefs();
    syncBigRoomUI('idle');
    sysMeet('已切回点对点模式：媒体不再经过服务器');
    peers.forEach((p, id) => syncMediaToPeer(id));
  }
}
function syncBigRoomUI(state) {
  const seg = $('modeSeg');
  if (seg) {
    seg.querySelectorAll('.seg-item').forEach((b) => {
      const want = b.dataset.m === 'big' ? !!prefs.bigRoom : !prefs.bigRoom;
      b.classList.toggle('active', want);
    });
  }
  const hint = $('modeHint');
  if (hint) {
    if (!window.SfuClient) hint.textContent = '当前版本没有打包大房间模块。';
    else if (state === 'joined' || (state !== 'idle' && window.SfuClient.isOn())) hint.textContent = '已开启：媒体与会议聊天经服务器转发，上行只占一路。屏幕共享本模式暂不支持。';
    else if (prefs.bigRoom) hint.textContent = '上次选的是大房间，进会后会自动接上。';
    else hint.textContent = '4 人以内点对点最省心；5 人以上换大房间，上行不会再被撑爆。代价是媒体要过服务器。';
  }
}
if (window.SfuClient) {
  window.SfuClient.onTrack(sfuAttach);
  window.SfuClient.onLeave(sfuDetach);
  window.SfuClient.onState((st, d) => {
    if (st === 'closed' || st === 'failed') toast('大房间连接断了，正在重连');
  });
}

// ---- 设备与画面美化 ----
if ($('devBtn')) $('devBtn').onclick = () => openDevicePanel();
if ($('deviceClose')) $('deviceClose').onclick = () => openDevicePanel(false);
if ($('beautyBtn')) $('beautyBtn').onclick = () => openBeautyPanel();
if ($('beautyClose')) $('beautyClose').onclick = () => openBeautyPanel(false);
if ($('camSelect')) $('camSelect').onchange = (e) => switchCamera(e.target.value);
if ($('micSelect')) $('micSelect').onchange = (e) => switchMic(e.target.value);
if ($('spkSelect')) $('spkSelect').onchange = (e) => switchSpeaker(e.target.value);
if ($('denoiseSwitch')) $('denoiseSwitch').onclick = () => toggleDenoise();
if ($('modeSeg')) $('modeSeg').addEventListener('click', (e) => {
  const b = e.target.closest('button[data-m]');
  if (b) setBigRoom(b.dataset.m === 'big');
});
if (window.Denoise) window.Denoise.onChange(() => syncDenoiseUI());
if ($('qualitySeg')) $('qualitySeg').addEventListener('click', (e) => {
  const b = e.target.closest('button[data-q]');
  if (b) applyQuality(b.dataset.q);
});
if ($('mirrorSwitch')) $('mirrorSwitch').onclick = () => applyMirror(!prefs.mirror);
if ($('beautySwitch')) $('beautySwitch').onclick = async () => {
  await setBeauty(!beautyOn);
  prefs.beauty = !!beautyOn;
  savePrefs();
};
[['smoothRange', 'smooth', 'smoothVal'], ['brightRange', 'bright', 'brightVal'], ['toneRange', 'tone', 'toneVal']]
  .forEach(([rid, key, vid]) => {
    const r = $(rid);
    if (!r) return;
    r.addEventListener('input', () => {
      prefs[key] = +r.value;
      savePrefs();
      if ($(vid)) $(vid).textContent = String(prefs[key]);
      if (beautyOn) paintBeauty();
    });
  });

// 遮罩点击关闭所有浮层
if ($('sheetMask')) $('sheetMask').addEventListener('click', () => {
  openSettings(false); openHostPanel(false); closeMemberSheet();
  openDevicePanel(false); openBeautyPanel(false);
});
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
// 进会前先把设备面板里的开关、画质档位对齐到上次的选择
applyMirror(prefs.mirror);
document.querySelectorAll('#qualitySeg .seg-item').forEach((b) => {
  b.classList.toggle('active', +b.dataset.q === +(prefs.quality || 480));
});
syncBeautyUI();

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

// 网页版建不了公网入口，但只要有一条信令就能开会议/开频道，所以首页入口不置灰
if (!NATIVE) {
  const c = $('startCard');
  if (c) { c.classList.add('disabled'); c.setAttribute('aria-disabled', 'true'); }
  const b = $('quickBadge');
  if (b) { b.hidden = false; b.textContent = '需信令'; }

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

  await enterRoom(st.join, st.kind);
  if (room) {
    // 网络和信令都回来了，把摄像头也恢复，用户不用再点一次「开始会议」
    if (roomKind !== 'meeting') setTimeout(() => { try { $('callBtn').click(); } catch {} }, 600);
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

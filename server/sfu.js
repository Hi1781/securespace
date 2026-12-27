/**
 * SecureSpace 大房间模式：SFU（选择性转发单元）
 *
 * 为什么要有它：Mesh 里每个人都要给别人各发一份上行，5 个人就是 4 路上行。
 * 家里宽带的上行普遍只有 20~50Mbps，第四路 720p 一开就炸。
 * 走 SFU 之后每人只发 1 路上行，转发由服务器做，人多才撑得住。
 *
 * 代价必须说清楚：Mesh 是点对点，媒体不经过服务器；SFU 是服务器中转，
 * **服务器的进程能看到解密后的音视频**。所以这里不是默认开启，
 * 由前端在人数超过阈值时提示，用户自己决定。
 *
 * 协议（都在 /sfu 这条 ws 上）：
 *   c -> s  {type:'join', room, id, name}
 *   c -> s  {type:'offer', sdp}
 *   s -> c  {type:'answer', sdp}
 *   s -> c  {type:'offer', sdp}           // 有新的上行媒体要转给你，服务端发起
 *   c -> s  {type:'answer', sdp}
 *   c <-> s {type:'candidate', candidate}
 *   s -> c  {type:'track', trackId, kind, peerId, name}
 *   s -> c  {type:'peer-join'|'peer-leave', peerId, name}
 *   s -> c  {type:'ready'}
 */
const { RTCPeerConnection, MediaStream } = require('werift');

const STUN = (process.env.STUN_URL
  || 'stun:stun.chat.bilibili.com:3478,stun:stun.l.google.com:19302')
  .split(',').map((u) => ({ urls: u.trim() })).filter((x) => x.urls);

// room -> Map(peerId -> peer)
const rooms = new Map();

function roomOf(name) {
  let m = rooms.get(name);
  if (!m) { m = new Map(); rooms.set(name, m); }
  return m;
}

function send(peer, obj) {
  if (!peer.ws || peer.ws.readyState !== 1) return;
  try { peer.ws.send(JSON.stringify(obj)); } catch (e) {}
}

function broadcast(room, obj, exceptId) {
  for (const [id, p] of room) {
    if (id === exceptId) continue;
    send(p, obj);
  }
}

function makePeer(ws, id, name) {
  const peer = {
    ws, id, name,
    pc: null,
    upTracks: [],        // 这个人的上行媒体
    negotiating: false,
    queue: Promise.resolve(),
    closed: false,
  };

  const pc = new RTCPeerConnection({
    iceServers: STUN,
    bundlePolicy: 'max-bundle',
  });
  peer.pc = pc;

  pc.onIceCandidate.subscribe((c) => {
    if (!c) return;
    let init;
    try { init = c.toJSON ? c.toJSON() : JSON.parse(JSON.stringify(c)); } catch (e) { return; }
    send(peer, { type: 'candidate', candidate: init });
  });

  pc.connectionStateChange.subscribe((st) => {
    if (st === 'failed' || st === 'closed') peer.closed = true;
  });

  // 服务端要往下加 m-line 时（有新人发媒体了），由服务端发起重协商。
  // 关键：不能一有需要就立刻 createOffer —— 客户端刚发的首次 offer 可能还没被 answer，
  // 此时 signalingState 不是 stable，抢着发 offer 会 glare，客户端只能丢弃，
  // 结果就是下行 m-line 永远协商不出来（表现为远端 videoWidth 0、只有音频）。
  // 所以统一走 kick()：非 stable 就等一会儿再试。
  pc.onnegotiationneeded = () => kick(peer);

  // 收到这个人的上行媒体：记下来，挂到同房间其他所有人的 pc 上
  pc.onTrack.subscribe((track) => {
    const info = { track, kind: track.kind, trackId: track.id };
    peer.upTracks.push(info);
    const room = rooms.get(peer.roomName);
    if (!room) return;
    for (const [oid, other] of room) {
      if (oid === peer.id || other.closed) continue;
      attachTrack(other, peer, info);
    }
  });

  return peer;
}


// 在 stable 时才发起服务端 offer，把 pendingMeta 里的下行轨道带出去
function kick(peer) {
  if (!peer || peer.closed) return;
  if (peer.kickTimer) return;
  const run = () => {
    peer.kickTimer = null;
    if (peer.closed || !peer.pendingMeta || !peer.pendingMeta.size) return;
    if (peer.pc.signalingState !== 'stable') { peer.kickTimer = setTimeout(run, 150); return; }
    offerNow(peer).then(() => {
      // 这一轮可能还有没带出去的（比如协商期间又挂上新轨道），再兜一次
      if (peer.pendingMeta && peer.pendingMeta.size) kick(peer);
    });
  };
  peer.kickTimer = setTimeout(run, 30);
}

// 服务端发起一次 offer（服务端是唯一的 offer 方，避免 glare）
function offerNow(peer) {
  if (!peer || peer.closed) return Promise.resolve();
  return withLock(peer, async () => {
    if (peer.closed || peer.pc.signalingState !== 'stable') return;
    const offer = await peer.pc.createOffer();
    await peer.pc.setLocalDescription(offer);
    if (peer.pendingMeta) {
      // mid / msid 只有 offer 生成之后才确定，所以映射要等到这一刻再发
      for (const [tx, m] of peer.pendingMeta) {
        if (tx.mid === null || tx.mid === undefined) continue;
        let msid = '';
        try { msid = String(tx.msid || ''); } catch (e) {}
        send(peer, { type: 'track-map', mid: String(tx.mid), msid, peerId: m.peerId, name: m.name, kind: m.kind });
        peer.pendingMeta.delete(tx);
      }
    }
    const desc = peer.pc.localDescription;
    if (desc) send(peer, { type: 'offer', sdp: desc.sdp });
  });
}

// 新挂上的下行要不到关键帧就会黑屏（framesDecoded 一直是 0），
// werift 不会自动把对端的 PLI 转给源端，所以这里替新观众向源端要一次。
function requestKeyFrame(owner, track) {
  try {
    if (!owner || !owner.pc || !track || track.kind !== 'video') return;
    const rxs = owner.pc.getReceivers ? owner.pc.getReceivers() : [];
    for (const rx of rxs) {
      const list = rx.tracks || (rx.track ? [rx.track] : []);
      for (const t of list) {
        if (t !== track && t.id !== track.id) continue;
        const ssrc = t.ssrc;
        if (ssrc === undefined || typeof rx.sendRtcpPLI !== 'function') continue;
        rx.sendRtcpPLI(ssrc).catch(() => {});
      }
    }
  } catch (e) {}
}

// 把 a 的上行 track 挂到 b 的 pc 上，并告诉 b 这条轨属于谁
function attachTrack(target, owner, info) {
  try {
    // 已经挂过同一条就不重复加，否则会多出 m-line
    if (target.downStreams && target.downStreams.has(info.trackId)) return;
    if (!target.downStreams) target.downStreams = new Map();
    target.downStreams.set(info.trackId, info);
    let stream = null;
    try { stream = new MediaStream([info.track]); } catch (e) { stream = null; }
    const tx = target.pc.addTransceiver(info.track, { direction: 'sendonly', ...(stream ? { streams: [stream] } : {}) });
    if (!target.pendingMeta) target.pendingMeta = new Map();
    target.pendingMeta.set(tx, { peerId: owner.id, name: owner.name, kind: info.kind });
    kick(target);
    // 协商完再要关键帧才有意义：给两次机会，第一次可能正好在 setLocalDescription 之前
    if (info.kind === 'video') {
      setTimeout(() => requestKeyFrame(owner, info.track), 1200);
      setTimeout(() => requestKeyFrame(owner, info.track), 3500);
    }
  } catch (e) {
    console.error('[sfu] 挂轨失败', e && e.message);
  }
}

// 同一个 peer 的协商串行化，避免同时 createAnswer/createOffer 打起来
function withLock(peer, fn) {
  peer.queue = peer.queue.then(fn).catch((e) => {
    console.error('[sfu] 协商异常', peer.id, e && e.message);
  });
  return peer.queue;
}

// 注意：必须用 noServer。
// ws 8.x 的 handleUpgrade 在 path 不匹配时会 abortHandshake(400)，
// 两个 WebSocketServer 共享同一个 http server 时，后一个会把前一个
// 已经握完手的 socket 打断（浏览器报 Invalid frame header）。
// 所以这里只造一个不绑定 server 的实例，由 signal.js 统一按 path 分发。
function createSfu() {
  const { WebSocketServer } = require('ws');
  const wss = new WebSocketServer({ noServer: true });

  wss.on('connection', (ws) => {
    let me = null;
    let roomName = '';

    ws.on('message', (raw) => {
      let m;
      try { m = JSON.parse(raw.toString()); } catch (e) { return; }
      if (!m || typeof m.type !== 'string') return;

      if (m.type === 'join') {
        roomName = String(m.room || '').slice(0, 64);
        if (!roomName) return;
        const id = String(m.id || '').slice(0, 64);
        if (!id) return;
        const room = roomOf(roomName);
        if (room.has(id)) {
          const old = room.get(id);
          try { old.pc.close(); } catch (e) {}
          room.delete(id);
        }
        me = makePeer(ws, id, String(m.name || '访客').slice(0, 32));
        // 上行槽位由服务端先声明（recvonly），客户端在 answer 时把自己的轨道挂进这两条 m-line。
        // 这样全程只有服务端发 offer，不存在双方抢着 offer 的 glare。
        try {
          me.pc.addTransceiver('audio', { direction: 'recvonly' });
          me.pc.addTransceiver('video', { direction: 'recvonly' });
        } catch (e) {
          console.error('[sfu] 建上行槽位失败', e && e.message);
        }
        me.roomName = roomName;
        me.downStreams = new Map();
        room.set(id, me);

        // 把房间里已经在发的媒体挂给新来的
        for (const [, other] of room) {
          if (other.id === me.id) continue;
          for (const info of other.upTracks) attachTrack(me, other, info);
        }

        broadcast(room, { type: 'peer-join', peerId: me.id, name: me.name }, me.id);
        send(me, {
          type: 'ready',
          peers: [...room.values()].filter((p) => p.id !== me.id).map((p) => ({ id: p.id, name: p.name })),
        });
        // 立刻发初始 offer：两条 recvonly 上行槽 + 已有成员的下行轨道
        offerNow(me);
        return;
      }

      if (!me) return;

      if (m.type === 'offer') {
        withLock(me, async () => {
          for (let i = 0; i < 40 && me.pc.signalingState !== 'stable'; i++) {
            await new Promise((r) => setTimeout(r, 60));
          }
          if (me.pc.signalingState !== 'stable') return;
          await me.pc.setRemoteDescription({ type: 'offer', sdp: m.sdp });
          const answer = await me.pc.createAnswer();
          await me.pc.setLocalDescription(answer);
          const desc = me.pc.localDescription;
          if (desc) send(me, { type: 'answer', sdp: desc.sdp });
        });
        return;
      }

      if (m.type === 'answer') {
        withLock(me, async () => {
          if (me.pc.signalingState === 'have-local-offer') {
            await me.pc.setRemoteDescription({ type: 'answer', sdp: m.sdp });
          }
          // 这一轮收尾后，如果还有没带出去的下行轨道，接着发
          kick(me);
        });
        return;
      }

      if (m.type === 'candidate' && m.candidate) {
        withLock(me, async () => {
          try { await me.pc.addIceCandidate(m.candidate); } catch (e) {}
        });
        return;
      }
    });

    ws.on('close', () => {
      if (!me) return;
      const room = rooms.get(roomName);
      if (!room) return;
      room.delete(me.id);
      try { me.pc.close(); } catch (e) {}
      broadcast(room, { type: 'peer-leave', peerId: me.id, name: me.name }, me.id);
      if (!room.size) rooms.delete(roomName);
    });
  });

  console.log('[sfu] 大房间模式已挂载 ws://<host>/sfu');
  return wss;
}

function stats() {
  const out = {};
  for (const [name, room] of rooms) {
    out[name] = [...room.values()].map((p) => ({
      id: p.id, name: p.name, up: p.upTracks.length, state: p.pc.connectionState,
    }));
  }
  return out;
}

module.exports = { createSfu, stats };

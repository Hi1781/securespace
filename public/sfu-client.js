/* SecureSpace 大房间模式客户端（SFU）
 *
 * Mesh 是每人给别人各发一份上行：5 人 = 4 路上行，家里宽带上行直接打满。
 * 这条路径每人只发 1 路上行，其余由服务器转发，人多才撑得住。
 *
 * 与 Mesh 互斥：进入本模式后不再给其他与会者建点对点音视频连接。
 * 远端轨道通过影子 peer 交给 app.js 的 attachRemote 渲染，UI 完全复用。
 */
'use strict';

(function () {
  let ws = null;
  let pc = null;
  let selfId = '';
  let selfName = '';
  let roomName = '';
  let local = null;
  let joined = false;
  let closing = false;
  let retry = 0;

  const meta = new Map();   // trackId -> { peerId, name, kind }
  const midMap = new Map(); // mid -> { peerId, name, kind }
  const msidMap = new Map(); // msid -> { peerId, name, kind }
  let opChain = Promise.resolve();
  function withLock(fn) {
    opChain = opChain.then(fn).catch((e) => { console.warn('[sfu] 操作失败', e && e.message); });
    return opChain;
  }
  const remote = new Map(); // peerId -> { name, stream }
  const handlers = { track: null, leave: null, state: null };

  function sfuUrl() {
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    return proto + '//' + location.host + '/sfu';
  }

  function state(s, detail) {
    if (handlers.state) { try { handlers.state(s, detail); } catch (e) {} }
  }

  function send(obj) {
    if (ws && ws.readyState === 1) {
      try { ws.send(JSON.stringify(obj)); } catch (e) {}
    }
  }

  function localTracks() {
    if (!local) return { audio: null, video: null };
    return {
      audio: local.getAudioTracks()[0] || null,
      video: local.getVideoTracks()[0] || null,
    };
  }

  // 服务端是唯一的 offer 方：它先声明 recvonly 的上行槽位和自己要下发的轨道，
  // 客户端只负责 answer，并把本地轨道挂进那些 recvonly 的槽位。全程不出 glare。
  function txKind(tx) {
    return tx.kind || (tx.receiver && tx.receiver.track && tx.receiver.track.kind)
      || (tx.sender && tx.sender.track && tx.sender.track.kind) || '';
  }

  function parseRecvonlyMids(sdp) {
    const set = new Set();
    let mid = null;
    let recvOnly = false;
    const flush = () => { if (mid !== null && recvOnly) set.add(mid); };
    for (const line of String(sdp).split(/\r?\n/)) {
      if (line.startsWith('m=')) { flush(); mid = null; recvOnly = false; }
      else if (line.startsWith('a=mid:')) mid = line.slice(6).trim();
      else if (line.startsWith('a=recvonly')) recvOnly = true;
    }
    flush();
    return set;
  }

  async function answerOffer(sdp) {
    await pc.setRemoteDescription({ type: 'offer', sdp });
    const needSend = parseRecvonlyMids(sdp);
    const { audio, video } = localTracks();
    for (const tx of pc.getTransceivers()) {
      if (tx.mid === null || !needSend.has(String(tx.mid))) continue;
      const t = txKind(tx) === 'audio' ? audio : video;
      if (!t) continue;
      try {
        await tx.sender.replaceTrack(t);
        tx.direction = 'sendonly';
      } catch (e) { console.warn('[sfu] 挂本地轨道失败', e && e.message); }
    }
    const ans = await pc.createAnswer();
    await pc.setLocalDescription(ans);
    send({ type: 'answer', sdp: pc.localDescription.sdp });
  }

  function attachTrack(track, mid, msid) {
    const info = (msid && msidMap.get(msid))
      || (mid !== undefined && mid !== null ? midMap.get(String(mid)) : null)
      || meta.get(track.id) || {};
    const pid = info.peerId || ('sfu-' + String(track.id).slice(0, 8));
    const name = info.name || '与会者';
    let rec = remote.get(pid);
    if (!rec) { rec = { name, stream: new MediaStream() }; remote.set(pid, rec); }
    if (!rec.stream.getTracks().some((t) => t.id === track.id)) rec.stream.addTrack(track);
    rec.name = name;
    if (handlers.track) { try { handlers.track(pid, name, rec.stream); } catch (e) {} }
  }

  async function join(opts) {
    if (joined) return true;
    selfId = String(opts.id || '');
    selfName = String(opts.name || '访客');
    roomName = String(opts.room || '');
    local = opts.stream || null;
    if (!selfId || !roomName) return false;
    if (typeof RTCPeerConnection === 'undefined') return false;

    state('connecting');

    pc = new RTCPeerConnection({
      iceServers: (typeof iceServers !== 'undefined' && Array.isArray(iceServers)) ? iceServers : [],
      bundlePolicy: 'max-bundle',
    });

    pc.onicecandidate = (e) => {
      if (e.candidate) send({ type: 'candidate', candidate: e.candidate.toJSON ? e.candidate.toJSON() : e.candidate });
    };
    pc.ontrack = (e) => {
      const sid = e.streams && e.streams[0] ? e.streams[0].id : '';
      const msid = sid ? (sid + ' ' + e.track.id) : '';
      attachTrack(e.track, e.transceiver && e.transceiver.mid, msid);
    };
    pc.onconnectionstatechange = () => {
      const st = pc.connectionState;
      if (st === 'connected') state('connected');
      else if (st === 'failed') state('failed');
      else if (st === 'disconnected') state('unstable');
    };

    await new Promise((resolve, reject) => {
      let settled = false;
      ws = new WebSocket(sfuUrl());
      ws.onopen = () => {
        send({ type: 'join', room: roomName, id: selfId, name: selfName });
      };
      ws.onmessage = async (ev) => {
        let m;
        try { m = JSON.parse(ev.data); } catch (e) { return; }
        if (m.type === 'ready') {
          joined = true;
          if (!settled) { settled = true; resolve(); }
          return;
        }
        if (m.type === 'answer') {
          withLock(async () => {
            if (pc.signalingState === 'have-local-offer') await pc.setRemoteDescription({ type: 'answer', sdp: m.sdp });
          });
          return;
        }
        if (m.type === 'offer') {
          withLock(async () => {
            for (let i = 0; i < 40 && pc.signalingState !== 'stable'; i++) {
              await new Promise((r) => setTimeout(r, 60));
            }
            if (pc.signalingState !== 'stable') return;
            await answerOffer(m.sdp);
          });
          return;
        }
        if (m.type === 'candidate' && m.candidate) {
          withLock(async () => { try { await pc.addIceCandidate(m.candidate); } catch (e) {} });
          return;
        }
        if (m.type === 'track') {
          meta.set(m.trackId, { peerId: m.peerId, name: m.name, kind: m.kind });
          return;
        }
        if (m.type === 'track-map') {
          const rec = { peerId: m.peerId, name: m.name, kind: m.kind };
          if (m.mid !== undefined) midMap.set(String(m.mid), rec);
          if (m.msid) msidMap.set(String(m.msid), rec);
          return;
        }
        if (m.type === 'peer-join') {
          if (handlers.state) { try { handlers.state('peer', { id: m.peerId, name: m.name, joined: true }); } catch (e) {} }
          return;
        }
        if (m.type === 'peer-leave') {
          remote.delete(m.peerId);
          if (handlers.leave) { try { handlers.leave(m.peerId); } catch (e) {} }
          return;
        }
      };
      ws.onerror = () => { if (!settled) { settled = true; reject(new Error('连不上转发服务')); } };
      ws.onclose = () => {
        if (!settled) { settled = true; reject(new Error('转发服务断开')); }
        else if (!closing) {
          joined = false;
          state('closed');
          // 掉线重连一次，服务端重启的情况下用户不用手动重进
          if (retry < 1) {
            retry += 1;
            setTimeout(() => { join({ id: selfId, name: selfName, room: roomName, stream: local }).catch(() => {}); }, 1200);
          }
        }
      };
      setTimeout(() => { if (!settled) { settled = true; reject(new Error('转发服务超时')); } }, 12000);
    });

    state('joined');
    return true;
  }

  function leave() {
    closing = true;
    joined = false;
    retry = 0;
    try { if (ws) ws.close(); } catch (e) {}
    try { if (pc) pc.close(); } catch (e) {}
    ws = null; pc = null;
    meta.clear(); midMap.clear(); msidMap.clear(); remote.clear();
    state('left');
  }

  // 换设备 / 开关降噪后，把新的本地轨道顶上去
  async function syncLocal(stream) {
    if (stream) local = stream;
    if (!pc || !joined) return;
    const { audio, video } = localTracks();
    for (const t of pc.getTransceivers()) {
      if (!t.sender) continue;
      // 只有我们自己上行的那两条槽位（direction=sendonly）需要换源
      if (t.direction !== 'sendonly') continue;
      const src = txKind(t) === 'audio' ? audio : video;
      if (!src) continue;
      try { await t.sender.replaceTrack(src); } catch (e) {}
    }
  }

  window.SfuClient = {
    join,
    leave,
    syncLocal,
    isOn: () => joined,
    peers: () => [...remote.entries()].map(([id, r]) => ({ id, name: r.name, stream: r.stream })),
    onTrack(fn) { handlers.track = fn; },
    onLeave(fn) { handlers.leave = fn; },
    onState(fn) { handlers.state = fn; },
    // 换链时同步一批新凭证，不重连
    setIce(list) {
      if (!pc || !Array.isArray(list) || !list.length) return;
      try { pc.setConfiguration({ iceServers: list }); } catch (e) {}
    },
    // 自检用：看每条下行轨道到底收了多少字节
    stats: async () => {
      if (!pc) return null;
      const rep = await pc.getStats();
      const out = { in: [], out: [], state: pc.connectionState, sig: pc.signalingState };
      rep.forEach((r) => {
        if (r.type === 'inbound-rtp') out.in.push({ kind: r.kind, bytes: r.bytesReceived, frames: r.framesDecoded, w: r.frameWidth, h: r.frameHeight });
        if (r.type === 'outbound-rtp') out.out.push({ kind: r.kind, bytes: r.bytesSent });
      });
      return out;
    },
  };
})();

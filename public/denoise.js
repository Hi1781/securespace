/* SecureSpace 智能降噪（rnnoise / AudioWorklet）
 * 挂在自己发出的音频轨上：麦克风 -> Worklet(rnnoise) -> 目的地 -> 替换 localStream 的音轨，
 * 之后所有 replaceTrack 都自然带上处理后的声音，对端不用改任何代码。
 */
'use strict';

(function () {
  let ac = null;
  let node = null;
  let srcNode = null;
  let destNode = null;
  let outTrack = null;
  let rawTrack = null;
  let on = false;
  let busy = false;
  let lastErr = '';
  const subs = new Set();

  function emit() {
    subs.forEach((fn) => { try { fn(on, lastErr); } catch (e) {} });
  }

  function supported() {
    return !!(window.AudioWorkletNode && (window.AudioContext || window.webkitAudioContext))
      && window.isSecureContext !== false;
  }

  function liveLocal() {
    try { return typeof localStream !== 'undefined' ? localStream : null; } catch (e) { return null; }
  }

  function republish() {
    try {
      if (typeof peers === 'undefined' || typeof syncMediaToPeer !== 'function') return;
      peers.forEach((p, id) => { try { syncMediaToPeer(id); } catch (e) {} });
    } catch (e) {}
  }

  function teardown() {
    try { node && node.port && node.port.postMessage({ type: 'flush' }); } catch (e) {}
    try { srcNode && srcNode.disconnect(); } catch (e) {}
    try { node && node.disconnect(); } catch (e) {}
    try { destNode && destNode.disconnect(); } catch (e) {}
    try { ac && ac.state !== 'closed' && ac.close(); } catch (e) {}
    ac = null; node = null; srcNode = null; destNode = null;
  }

  async function attach() {
    const ls = liveLocal();
    const raw = ls ? ls.getAudioTracks()[0] || null : null;
    if (!raw) { lastErr = '还没有麦克风'; return false; }

    const Ctx = window.AudioContext || window.webkitAudioContext;
    // 固定 48k：rnnoise 的模型就是按 48kHz 训的，别让浏览器给到 44.1k
    const ctx = new Ctx({ sampleRate: 48000 });
    ac = ctx;
    if (ctx.state === 'suspended') { try { await ctx.resume(); } catch (e) {} }
    await ctx.audioWorklet.addModule('rnnoise-worklet.js');

    const n = new AudioWorkletNode(ctx, 'rnnoise', {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      outputChannelCount: [1],
      channelCount: 1,
      channelCountMode: 'explicit',
    });
    node = n;

    const ready = await new Promise((resolve) => {
      const timer = setTimeout(() => resolve(false), 8000);
      n.port.onmessage = (e) => {
        const d = e.data || {};
        if (d.type === 'ready') { clearTimeout(timer); resolve(true); }
        else if (d.type === 'error') { clearTimeout(timer); lastErr = d.message || '模型加载失败'; resolve(false); }
      };
    });
    if (!ready) throw new Error(lastErr || '降噪模型没起来');

    const src = ctx.createMediaStreamSource(new MediaStream([raw]));
    const dest = ctx.createMediaStreamDestination();
    src.connect(n);
    n.connect(dest);
    srcNode = src;
    destNode = dest;

    const out = dest.stream.getAudioTracks()[0];
    if (!out) throw new Error('没拿到处理后的音轨');
    out.enabled = raw.enabled;
    outTrack = out;
    rawTrack = raw;

    try { ls.removeTrack(raw); } catch (e) {}
    ls.addTrack(out);
    republish();
    return true;
  }

  async function start() {
    if (on || busy) return on;
    if (!supported()) {
      lastErr = '这个环境不支持音频工作线程';
      try { toast('这个浏览器开不了降噪'); } catch (e) {}
      emit();
      return false;
    }
    busy = true;
    lastErr = '';
    try {
      const ok = await attach();
      on = !!ok;
      if (on && typeof prefs === 'object' && prefs) { prefs.denoise = true; try { savePrefs(); } catch (e) {} }
      emit();
      return on;
    } catch (err) {
      lastErr = String((err && err.message) || err);
      teardown();
      outTrack = null; rawTrack = null;
      on = false;
      try { toast('降噪没启动起来：' + lastErr); } catch (e) {}
      emit();
      return false;
    } finally {
      busy = false;
    }
  }

  async function stop(silent) {
    const ls = liveLocal();
    if (ls && outTrack) { try { ls.removeTrack(outTrack); } catch (e) {} }
    if (ls && rawTrack && rawTrack.readyState === 'live') { try { ls.addTrack(rawTrack); } catch (e) {} }
    teardown();
    outTrack = null; rawTrack = null;
    on = false;
    if (!silent) {
      republish();
      if (typeof prefs === 'object' && prefs) { prefs.denoise = false; try { savePrefs(); } catch (e) {} }
    }
    emit();
  }

  async function set(v) {
    if (v) return start();
    await stop(false);
    return false;
  }

  async function toggle() {
    if (busy) return on;
    return on ? (await set(false), false) : start();
  }

  // 换麦克风 / 入会后重挂：拆掉旧链，拿 localStream 里当前那条重新接
  async function rebuild() {
    if (busy) return false;
    const had = on;
    if (!had) return false;
    busy = true;
    try {
      const ls = liveLocal();
      if (ls && outTrack) { try { ls.removeTrack(outTrack); } catch (e) {} }
      teardown();
      outTrack = null; rawTrack = null; on = false;
      const ok = await attach();
      on = !!ok;
      emit();
      return on;
    } catch (err) {
      lastErr = String((err && err.message) || err);
      teardown();
      on = false;
      emit();
      return false;
    } finally {
      busy = false;
    }
  }

  // 排查用：把 worklet 切到直通，验证波形通路有没有损失
  function bypass(v) {
    if (node && node.port) { try { node.port.postMessage({ type: 'bypass', on: !!v }); } catch (e) {} }
    return !!(v && node);
  }

  window.Denoise = {
    start,
    bypass,
    stop,
    set,
    toggle,
    rebuild,
    isOn: () => on,
    isBusy: () => busy,
    supported,
    lastError: () => lastErr,
    onChange(fn) { subs.add(fn); return () => subs.delete(fn); },
  };
})();

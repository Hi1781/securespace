// rnnoise 降噪处理器。
// 跑在 AudioWorklet 线程，模型以 base64 内联在 rnnoise-sync.js 里，不需要再去 fetch wasm。
// rnnoise 只认 48kHz / 单声道 / 10ms 一帧（480 个样本），所以这里自己做合流与帧对齐。
import createRNNWasmModuleSync from './rnnoise-sync.js';

const FRAME = 480;
const MAX_FRAMES = 8;

class RnnoiseProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.ready = false;
    this.broken = false;
    this.mod = null;
    this.state = 0;
    this.pIn = 0;
    this.pOut = 0;
    this.inBuf = new Float32Array(FRAME * MAX_FRAMES);
    this.inLen = 0;
    this.outBuf = new Float32Array(FRAME * MAX_FRAMES);
    this.outLen = 0;
    this.frames = 0;

    this.port.onmessage = (e) => {
      const d = e.data || {};
      if (d.type === 'flush') { this.inLen = 0; this.outLen = 0; }
      // 旁路只用于排查：验证波形通路本身是否无损
      if (d.type === 'bypass') { this.bypass = !!d.on; this.inLen = 0; this.outLen = 0; }
    };

    // 注意：这个 sync 版在 worklet 里可能直接返回 module（不是 Promise），
    // 早期写成 createRNNWasmModuleSync().then(...) 会抛 then is not a function，
    // 异常被 constructor 吞掉，表现为永远等不到 ready。统一包一层 Promise.resolve。
    let boot = null;
    try { boot = createRNNWasmModuleSync(); }
    catch (e) {
      this.broken = true;
      this.port.postMessage({ type: 'error', message: 'rnnoise 加载抛错: ' + String((e && e.message) || e) });
      return;
    }
    Promise.resolve(boot)
      .then((mod) => {
        this.mod = mod;
        this.state = mod._rnnoise_create(0);
        this.pIn = mod._malloc(FRAME * 4);
        this.pOut = mod._malloc(FRAME * 4);
        this.ready = !!(this.state && this.pIn && this.pOut);
        this.port.postMessage({ type: this.ready ? 'ready' : 'error', message: this.ready ? '' : 'rnnoise 初始化失败' });
      })
      .catch((err) => {
        this.broken = true;
        this.port.postMessage({ type: 'error', message: String((err && err.message) || err) });
      });
  }

  processFrame() {
    const mod = this.mod;
    const hi = this.pIn >> 2;
    const ho = this.pOut >> 2;
    // rnnoise 吃的是 16 位量纲的浮点，不是 -1..1
    for (let i = 0; i < FRAME; i++) mod.HEAPF32[hi + i] = this.inBuf[i] * 32768;
    // 导出的函数收的是字节地址，不是 float 下标；这里传 hi/ho 会把读写落到野内存上
    mod._rnnoise_process_frame(this.state, this.pOut, this.pIn);
    for (let i = 0; i < FRAME; i++) {
      const v = mod.HEAPF32[ho + i] / 32768;
      this.outBuf[this.outLen + i] = v > 1 ? 1 : v < -1 ? -1 : v;
    }
    this.outLen += FRAME;
    this.frames += 1;
    this.inBuf.copyWithin(0, FRAME, this.inLen);
    this.inLen -= FRAME;
  }

  process(inputs, outputs) {
    const out = outputs[0] && outputs[0][0];
    if (!out) return true;
    const n = out.length;
    const src = inputs[0] && inputs[0][0];

    if (!src) {
      out.fill(0);
      return true;
    }
    // 模型没就绪或旁路时先原样放行，别把声音掐了
    if (!this.ready || this.bypass) {
      out.set(src.subarray(0, n));
      return true;
    }

    if (this.inLen + n > this.inBuf.length) {
      const grown = new Float32Array(this.inBuf.length * 2);
      grown.set(this.inBuf.subarray(0, this.inLen));
      this.inBuf = grown;
    }
    this.inBuf.set(src.subarray(0, n), this.inLen);
    this.inLen += n;

    while (this.inLen >= FRAME) this.processFrame();

    const take = Math.min(n, this.outLen);
    for (let i = 0; i < take; i++) out[i] = this.outBuf[i];
    for (let i = take; i < n; i++) out[i] = 0;
    this.outBuf.copyWithin(0, take, this.outLen);
    this.outLen -= take;
    return true;
  }
}

registerProcessor('rnnoise', RnnoiseProcessor);

const { app, BrowserWindow, ipcMain, clipboard, Menu, shell } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const dgram = require('dgram');
const http = require('http');
const net = require('net');
const { spawn } = require('child_process');

// ---------------------------------------------------------------------------
// 本机网络编排：信令服务（本地 HTTP+WS） → pinggy 隧道（公网 wss）
// 用户点「发起会议」，剩下全在后台完成：找端口、起服务、开隧道、算公网地址。
// 断线自动重连；重连后把新入口推给界面，用户只需要重新复制一次邀请。
// ---------------------------------------------------------------------------

const PORT_CANDIDATES = [3000, 3100, 3210, 3320, 3430];

let win = null;

const netState = {
  phase: 'idle', // idle | starting | ready | failed
  port: 0,
  localWs: '',
  publicUrl: '',
  publicWs: '',
  lanUrl: '',
  signalProc: null,
  tunnelProc: null,
  reusedSignal: false,
  keepAlive: false,
  restarting: false,
  restarts: 0,
  watchTimer: null,
  error: '',
  logs: [],
};

function pushLog(line) {
  const s = String(line || '').trimEnd();
  if (!s) return;
  netState.logs.push(s);
  if (netState.logs.length > 200) netState.logs.shift();
}

// 前端进度遮罩按真实阶段走，不再靠定时猜
function sendProgress(phase, text) {
  if (!win || win.isDestroyed()) return;
  try { win.webContents.send('net:progress', { phase, text }); } catch {}
}

function probeHttp(port, timeoutMs = 900) {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port, path: '/', timeout: timeoutMs }, (res) => {
      let buf = '';
      res.on('data', (c) => { if (buf.length < 8192) buf += c; });
      res.on('end', () => resolve({ ok: res.statusCode === 200, code: res.statusCode, body: buf }));
    });
    req.on('timeout', () => { req.destroy(); resolve({ ok: false, code: 0, body: '' }); });
    req.on('error', () => resolve({ ok: false, code: 0, body: '' }));
  });
}

function portFree(port) {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once('error', () => resolve(false));
    srv.once('listening', () => srv.close(() => resolve(true)));
    try { srv.listen(port, '127.0.0.1'); } catch { resolve(false); }
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 用 Electron 自带运行时当 node 跑服务脚本，用户机器无需另装 Node
function spawnSignal(port) {
  const env = Object.assign({}, process.env, {
    ELECTRON_RUN_AS_NODE: '1',
    PORT: String(port),
  });
  const child = spawn(process.execPath, [path.join(__dirname, 'server', 'signal.js')], {
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  child.stdout.on('data', (b) => pushLog('[signal] ' + b.toString()));
  child.stderr.on('data', (b) => pushLog('[signal:err] ' + b.toString()));
  child.on('exit', (code) => {
    pushLog(`[signal] 退出 code=${code}`);
    if (netState.signalProc === child) netState.signalProc = null;
  });
  return child;
}

async function ensureSignal() {
  // 1) 端口上已有我方服务 → 直接复用（例如上次没退干净）
  for (const port of PORT_CANDIDATES) {
    const r = await probeHttp(port, 400);
    if (r.ok && /SecureSpace/i.test(r.body)) {
      netState.reusedSignal = true;
      return port;
    }
  }
  // 2) 找真正空闲的端口启动
  for (const port of PORT_CANDIDATES) {
    if (!(await portFree(port))) continue;
    const child = spawnSignal(port);
    netState.signalProc = child;
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      const c = await probeHttp(port, 400);
      if (c.ok && /SecureSpace/i.test(c.body)) return port;
      if (child.exitCode !== null) break;
      await sleep(220);
    }
    try { child.kill(); } catch {}
    netState.signalProc = null;
  }
  throw new Error('本机信令服务启动失败，端口被占用或无权限');
}

function sshBinary() {
  if (process.platform === 'win32') {
    const sysRoot = process.env.SystemRoot || 'C:\\Windows';
    const p = path.join(sysRoot, 'System32', 'OpenSSH', 'ssh.exe');
    if (fs.existsSync(p)) return p;
  }
  return 'ssh';
}

function hasSsh() {
  const bin = sshBinary();
  if (bin !== 'ssh') return true;
  const dirs = (process.env.PATH || '').split(path.delimiter);
  const exts = process.platform === 'win32' ? ['.exe', '.cmd', ''] : [''];
  for (const d of dirs) {
    if (!d) continue;
    for (const e of exts) {
      try { if (fs.existsSync(path.join(d, 'ssh' + e))) return true; } catch {}
    }
  }
  return false;
}

// pinggy 匿名入口会在认证阶段要一次密码，不认 stdin、只认 tty；
// 用 askpass 程序直接回一个空行即可通过，不必让用户碰终端。
function askpassScript() {
  const dir = os.tmpdir();
  if (process.platform === 'win32') {
    const f = path.join(dir, 'securespace_askpass.cmd');
    try { fs.writeFileSync(f, '@echo off\r\necho.\r\n'); } catch {}
    return f;
  }
  const f = path.join(dir, 'securespace_askpass.sh');
  try { fs.writeFileSync(f, '#!/bin/sh\nprintf "\\n"\n', { mode: 0o755 }); fs.chmodSync(f, 0o755); } catch {}
  return f;
}

const URL_RE = /https?:\/\/[a-z0-9][a-z0-9.-]*\.(?:app\.lhr\.life|lhr\.life|run\.pinggy-free\.link|pinggy-free\.link|free\.pinggy\.link|free\.pinggy\.net|pinggy\.net|pinggy\.link|pinggy\.io)(?::\d+)?/gi;

// 两个后端都会打印多个入口。localhost.run 由它的边缘自己终结 TLS、不挑来源 IP，最稳，排最前。
function pickTunnelUrl(text) {
  const all = String(text || '').match(URL_RE) || [];
  if (!all.length) return '';
  const score = (u) => {
    if (/app\.lhr\.life/i.test(u)) return 5;
    if (/\.lhr\.life/i.test(u)) return 4;
    if (/run\.pinggy-free\.link/i.test(u)) return 3;
    if (/pinggy-free\.link/i.test(u)) return 2;
    return 1;
  };
  return all.slice().sort((x, y) => score(y) - score(x))[0].replace(/\/+$/, '');
}

// 两条通道：lhr = localhost.run（22 端口，边缘自己终结 TLS，匿名可用，不限来源 IP）
//           pinggy = 免费入口，偶发 503 且重启换域名，只做兜底
function openTunnelVia(backend, port) {
  return new Promise((resolve, reject) => {
    if (!hasSsh()) {
      return reject(Object.assign(new Error('系统未安装 OpenSSH 客户端，无法建立公网隧道'), { code: 'NO_SSH' }));
    }
    const knownHosts = path.join(os.tmpdir(), 'securespace_known_hosts');
    const base = [
      '-T',
      '-o', 'StrictHostKeyChecking=no',
      '-o', 'UserKnownHostsFile=' + knownHosts,
      '-o', 'ServerAliveInterval=20',
      '-o', 'ServerAliveCountMax=3',
      '-o', 'ExitOnForwardFailure=yes',
      '-o', 'LogLevel=INFO',
    ];
    let args, env, label;
    if (backend === 'lhr') {
      label = 'localhost.run';
      args = base.concat(['-o', 'PreferredAuthentications=none', '-R', '80:localhost:' + port, 'nokey@localhost.run']);
      env = Object.assign({}, process.env);
    } else {
      label = 'pinggy';
      const login = 'user';
      args = base.concat(['-p', '443', '-l', login, '-R0:localhost:' + port, 'free.pinggy.io']);
      env = Object.assign({}, process.env, {
        USERNAME: login, USER: login, LOGNAME: login,
        SSH_ASKPASS: askpassScript(),
        SSH_ASKPASS_REQUIRE: 'force',
        DISPLAY: process.env.DISPLAY || ':0',
      });
    }
    const child = spawn(sshBinary(), args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, env });
    netState.tunnelProc = child;

    let settled = false;
    let buffer = '';
    let feeder = null;
    const feed = () => { try { child.stdin.write('\n'); } catch {} };
    let feeds = 0;
    feeder = setInterval(() => {
      if (settled || feeds >= 12) { clearInterval(feeder); feeder = null; return; }
      feeds += 1;
      feed();
    }, 1500);
    const stopFeed = () => { if (feeder) { clearInterval(feeder); feeder = null; } };

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      stopFeed();
      try { child.kill(); } catch {}
      if (netState.tunnelProc === child) netState.tunnelProc = null;
      const tail = buffer.trim().split('\n').filter(Boolean).slice(-1)[0] || '';
      const why = /password/i.test(buffer) ? '一直停在密码提示' : (tail ? tail.slice(0, 100) : '没有任何回应');
      reject(new Error(label + ' 入口 30 秒内没就绪：' + why));
    }, 30000);

    const onData = (b) => {
      const s = b.toString();
      buffer += s;
      pushLog('[tunnel:' + backend + '] ' + s.replace(/\s+$/, ''));
      if (/password/i.test(s)) feed();
      const picked = pickTunnelUrl(buffer);
      if (picked && !settled) {
        settled = true;
        clearTimeout(timer);
        stopFeed();
        pushLog('[tunnel:' + backend + '] 入口 ' + picked);
        resolve(picked);
      }
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      stopFeed();
      reject(Object.assign(new Error('无法启动 ssh：' + err.message), { code: 'NO_SSH' }));
    });
    child.on('exit', (code) => {
      pushLog('[tunnel:' + backend + '] 退出 code=' + code);
      stopFeed();
      if (netState.tunnelProc === child) netState.tunnelProc = null;
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(new Error(label + ' 隧道进程退出，code=' + code));
        return;
      }
      // 已建好后断开：会议还在，自动换一个入口，别让用户去开终端
      if (netState.keepAlive) setTimeout(restartTunnel, 3000);
    });
  });
}

// 隧道「起来了但对外不可用」有两种，只看状态码会全部漏掉：
//   1) 边缘限流 / 转发未就绪，返回 502；
//   2) 后端 SSH 会话已经掉了，但边缘仍回 200，内容是一张
//      "This tunnel isn't connected" 的说明页 —— 这正是「连一阵就连不上」的元凶。
// 所以判据必须是「页面内容确实是我们」。
const TUNNEL_DEAD_PAGE = /tunnel isn'?t connected|no localhost\.run tunnel|localhost\.run tunnel connected at this address/i;
const APP_MARKER = /SecureSpace|加密会议/;

function probeTunnel(url, timeout = 8000, wantBody = true) {
  return new Promise((resolve) => {
    let settled = false;
    let req = null;
    const done = (v) => { if (settled) return; settled = true; resolve(v); };
    try {
      const bust = (url.indexOf('?') >= 0 ? '&' : '?') + '_p=' + Date.now();
      const target = wantBody ? url + bust : url;
      const mod = /^https:/i.test(target) ? require('https') : require('http');
      req = mod.get(target, { timeout, headers: { 'User-Agent': 'SecureSpace-probe', 'Cache-Control': 'no-cache', Pragma: 'no-cache' } }, (res) => {
        const code = res.statusCode || 0;
        if (!(code >= 200 && code < 400)) { res.resume(); return done(false); }
        if (!wantBody) { res.resume(); return done(true); }
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (c) => {
          body += c;
          // 首页头部就有标记，够长就不用再等了（大文件响应也能立刻判）
          if (body.length > 8192) {
            done(!TUNNEL_DEAD_PAGE.test(body) && APP_MARKER.test(body));
            try { req.destroy(); } catch {}
          }
        });
        res.on('end', () => done(!TUNNEL_DEAD_PAGE.test(body) && APP_MARKER.test(body)));
        res.on('error', () => done(false));
      });
      req.on('error', () => done(false));
      req.on('timeout', () => { try { req.destroy(); } catch {} done(false); });
    } catch (e) { done(false); }
  });
}

// 已经有一条活着的外部入口时别重复建，避免两条隧道互抢导致 502。
// 只认真正的公网 https 地址：entry 里也可能存着局域网地址（同一台机器当然探得通），
// 拿它当"公网入口"会让远程的朋友直接打不开。
const PRIVATE_HOST = /^(localhost|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.|0\.0\.0\.0$|\[?::1\]?$)/i;

function isPublicHttps(url) {
  try {
    const u = new URL(url);
    if (u.protocol !== 'https:') return false;
    if (PRIVATE_HOST.test(u.hostname)) return false;
    return true;
  } catch { return false; }
}

async function readLiveEntry() {
  try {
    const f = path.join(os.tmpdir(), 'securespace_entry.txt');
    if (!fs.existsSync(f)) return '';
    const prev = JSON.parse(fs.readFileSync(f, 'utf8'));
    const url = prev && prev.http;
    if (!url || !isPublicHttps(url)) return '';
    const ok = await probeTunnel(url, 8000);
    return ok ? url : '';
  } catch (e) { return ''; }
}

async function openTunnel(port) {
  const backends = ['lhr', 'pinggy'];
  let lastErr = null;
  for (const b of backends) {
    try {
      sendProgress('tunnel', b === 'lhr' ? '正在连通公网入口' : '主通道不通，正在改走备用通道');
      const url = await openTunnelVia(b, port);
      const ok = await probeTunnel(url);
      if (ok) { pushLog('[tunnel] ' + b + ' 探活通过 ' + url); return url; }
      pushLog('[tunnel] ' + b + ' 已建立但对外不通，换下一个');
      lastErr = new Error(b + ' 通道对外不可达');
    } catch (e) {
      pushLog('[tunnel] ' + b + ' 没起来：' + (e && e.message ? e.message : e));
      lastErr = e;
    }
  }
  throw lastErr || new Error('公网通道都不可用');
}

// 入口会被边缘掐掉（免费层限流、会话被回收），靠定时探活提前发现。
// 偶发 502 很常见，所以连续两次判死才动手重建，否则会把自己重建到域名乱跳。
function startTunnelWatch() {
  stopTunnelWatch();
  let strikes = 0;
  netState.watchTimer = setInterval(async () => {
    if (!netState.keepAlive || !netState.publicUrl || netState.restarting) return;
    const ok = await probeTunnel(netState.publicUrl, 10000);
    if (ok) { strikes = 0; return; }
    strikes++;
    pushLog('[net] 入口探活失败（第 ' + strikes + ' 次）' + (strikes >= 2 ? '，重建' : '，再等一轮'));
    if (strikes >= 2) { strikes = 0; restartTunnel(); }
  }, 20000);
}

function stopTunnelWatch() {
  if (netState.watchTimer) { clearInterval(netState.watchTimer); netState.watchTimer = null; }
}

// 本机在局域网里的地址：同一 WiFi 的设备直接打开就能同源连上，不依赖任何隧道。
// 关键是不能拿虚拟网卡（VMware / Hyper-V / Docker 之类）的地址，那对手机毫无意义。
const VIRTUAL_NIC = /vmware|virtualbox|vbox|hyper-v|vethernet|docker|br-|veth|loopback|bluetooth|tailscale|zerotier|tap|tun/i;

function lanAddresses() {
  const out = [];
  const ifs = os.networkInterfaces();
  for (const name of Object.keys(ifs)) {
    if (VIRTUAL_NIC.test(name)) continue;
    for (const a of ifs[name] || []) {
      if (a.family === 'IPv4' && !a.internal && /^(192\.168|10\.|172\.(1[6-9]|2\d|3[01]))\./.test(a.address)) {
        out.push(a.address);
      }
    }
  }
  out.sort((x, y) => (y.startsWith('192.168') ? 1 : 0) - (x.startsWith('192.168') ? 1 : 0));
  return out;
}

// 让内核替我们选路：连一个外部地址（不真正发包），得到的本地地址就是真实出口网卡
function primaryLanIp() {
  return new Promise((resolve) => {
    let settled = false;
    let sock;
    const done = (v) => {
      if (settled) return;
      settled = true;
      try { if (sock) sock.close(); } catch {}
      resolve(v);
    };
    try { sock = dgram.createSocket('udp4'); } catch { return done(''); }
    sock.on('error', () => done(''));
    try {
      sock.connect(53, '223.5.5.5', () => {
        try {
          const a = sock.address().address;
          done(!a || /^(127\.|0\.0\.0\.0$|169\.254\.)/.test(a) ? '' : a);
        } catch { done(''); }
      });
    } catch { done(''); }
    setTimeout(() => done(''), 900);
  });
}

async function lanUrlFor(port) {
  let ip = await primaryLanIp();
  if (!ip) { const list = lanAddresses(); ip = list.length ? list[0] : ''; }
  return ip ? `http://${ip}:${port}` : '';
}

// 把当前入口写成一个固定文件，界面卡住或换址时也能直接读到
function writeEntryFile(wsUrl, httpUrl) {
  try {
    const f = path.join(os.tmpdir(), 'securespace_entry.txt');
    fs.writeFileSync(f, JSON.stringify({ ws: wsUrl || '', http: httpUrl || '', at: new Date().toISOString() }, null, 2), 'utf8');
  } catch {}
}

async function restartTunnel() {
  if (netState.restarting || !netState.keepAlive || !netState.port) return;
  if (netState.phase !== 'ready') return;
  if (netState.restarts >= 12) {
    if (win && !win.isDestroyed()) win.webContents.send('net:tunnel-down', 'EXHAUSTED');
    return;
  }
  netState.restarting = true;
  netState.restarts += 1;
  sendProgress('tunnel', '公网入口断了，正在自动重连');
  try {
    const url = await openTunnel(netState.port);
    netState.publicUrl = url;
    netState.publicWs = url.replace(/^https:/i, 'wss:').replace(/^http:/i, 'ws:') + '/ws';
    writeEntryFile(netState.publicWs, url);
    netState.restarting = false;
    pushLog('[net] 入口已更换 ' + netState.publicWs);
    if (win && !win.isDestroyed()) win.webContents.send('net:tunnel-up', snapshot());
  } catch (err) {
    netState.restarting = false;
    pushLog('[net] 重连失败 ' + err.message);
    if (win && !win.isDestroyed()) win.webContents.send('net:tunnel-down', 'RESTART_FAILED');
  }
}

let startPromise = null;

function snapshot() {
  return {
    ok: netState.phase === 'ready',
    phase: netState.phase,
    port: netState.port,
    localWs: netState.localWs,
    publicUrl: netState.publicUrl,
    publicWs: netState.publicWs,
    lanUrl: netState.lanUrl,
    reused: netState.reusedSignal,
    restarts: netState.restarts,
    error: netState.error,
    logs: netState.logs.slice(-30),
  };
}

async function startNetwork() {
  if (netState.phase === 'ready') return snapshot();
  if (startPromise) return startPromise;
  startPromise = (async () => {
    netState.phase = 'starting';
    netState.error = '';
    netState.logs.length = 0;
    netState.restarts = 0;
    try {
      sendProgress('signal', '正在启动本机信令服务');
      const port = await ensureSignal();
      netState.port = port;
      netState.localWs = `ws://127.0.0.1:${port}/ws`;
      netState.lanUrl = await lanUrlFor(port);
      // 注意：这里不能先写 entry。写进去就会在下一行被 readLiveEntry 读回来，
      // 局域网地址探活必然通过，公网入口就再也建不起来了。
      sendProgress('tunnel', '正在打通公网入口');
      let publicUrl = await readLiveEntry();
      if (publicUrl) {
        pushLog('[net] 复用已探活通过的入口 ' + publicUrl);
      } else {
        try {
          publicUrl = await openTunnel(port);
        } catch (e) {
          pushLog('[net] 公网入口没建起来：' + (e && e.message ? e.message : e));
          sendProgress('tunnel', '公网入口没建起来，已切到局域网直连');
        }
      }
      netState.publicUrl = publicUrl;
      netState.publicWs = publicUrl ? publicUrl.replace(/^https:/i, 'wss:').replace(/^http:/i, 'ws:') + '/ws' : '';
      // http 字段给公网地址，没有公网入口才退回局域网 —— 否则二维码永远指向内网
      writeEntryFile(netState.publicWs, publicUrl || netState.lanUrl);
      netState.phase = 'ready';
      netState.keepAlive = !!publicUrl;
      if (publicUrl) startTunnelWatch(); else stopTunnelWatch();
      sendProgress('ready', publicUrl ? '入口已就绪' : '局域网入口已就绪');
      pushLog(`[net] ready local=${netState.localWs} lan=${netState.lanUrl} public=${netState.publicWs}`);
      return snapshot();
    } catch (err) {
      netState.phase = 'failed';
      netState.error = err.message || String(err);
      sendProgress('failed', netState.error);
      return Object.assign(snapshot(), { ok: false, code: err.code || '' });
    } finally {
      startPromise = null;
    }
  })();
  return startPromise;
}

function stopNetwork() {
  netState.keepAlive = false;
  netState.restarting = false;
  stopTunnelWatch();
  for (const key of ['tunnelProc', 'signalProc']) {
    const p = netState[key];
    if (p && p.exitCode === null) { try { p.kill(); } catch {} }
    netState[key] = null;
  }
  netState.phase = 'idle';
  netState.localWs = '';
  netState.publicWs = '';
  netState.lanUrl = '';
  netState.publicUrl = '';
  netState.port = 0;
  return snapshot();
}

// ---------------------------------------------------------------------------
// 窗口
// ---------------------------------------------------------------------------

function createWindow() {
  win = new BrowserWindow({
    width: 1320,
    height: 880,
    minWidth: 1000,
    minHeight: 640,
    backgroundColor: '#f2f3f5',
    title: 'SecureSpace',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: false,
      backgroundThrottling: false,
    },
  });
  Menu.setApplicationMenu(null);
  win.loadFile(path.join(__dirname, 'public', 'index.html'));
  win.on('closed', () => { win = null; });
}

// 只允许开一个实例，否则第二个窗口会抢端口、抢隧道
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (win) {
      if (win.isMinimized()) win.restore();
      win.focus();
    }
  });

  ipcMain.handle('net:start', () => startNetwork());
  ipcMain.handle('net:stop', () => stopNetwork());
  ipcMain.handle('net:state', () => snapshot());
  ipcMain.handle('clip:write', (_e, text) => { clipboard.writeText(String(text || '')); return true; });
  ipcMain.handle('clip:read', () => clipboard.readText());
  ipcMain.handle('app:openExternal', (_e, url) => {
    shell.openExternal(String(url)).catch(() => {});
    return true;
  });

  app.whenReady().then(() => {
    createWindow();
    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  });
}

app.on('window-all-closed', () => {
  stopNetwork();
  if (process.platform !== 'darwin') app.quit();
});

app.on('before-quit', () => stopNetwork());

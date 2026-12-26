const { contextBridge, ipcRenderer } = require('electron');

// 渲染进程只能看到这几个方法，拿不到 Node，也拿不到文件系统。
contextBridge.exposeInMainWorld('native', {
  isDesktop: true,
  platform: process.platform,
  netStart: () => ipcRenderer.invoke('net:start'),
  netStop: () => ipcRenderer.invoke('net:stop'),
  netState: () => ipcRenderer.invoke('net:state'),
  copy: (text) => ipcRenderer.invoke('clip:write', text),
  readClip: () => ipcRenderer.invoke('clip:read'),
  // 建会进度：信令启动 → 打通隧道 → 就绪，界面按真实阶段显示
  onProgress: (cb) => ipcRenderer.on('net:progress', (_e, p) => cb(p)),
  // 隧道断开 / 自动重连后换了新入口
  onTunnelDown: (cb) => ipcRenderer.on('net:tunnel-down', (_e, code) => cb(code)),
  onTunnelUp: (cb) => ipcRenderer.on('net:tunnel-up', (_e, s) => cb(s)),
});

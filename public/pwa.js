// ============================================================
// 装到主屏幕（PWA）这一层：iOS / Android 的引导，以及装上之后才有的能力。
// 它不改会议本身，只负责「怎么进来」和「进来之后还能多用什么」。
// ============================================================
(function () {
  const mqStandalone = window.matchMedia('(display-mode: standalone)');
  const standalone = mqStandalone.matches || window.navigator.standalone === true;
  const ua = navigator.userAgent || '';
  const isIOS = /iPad|iPhone|iPod/.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const isSafari = isIOS && /Safari/.test(ua) && !/CriOS|FxiOS|EdgiOS|OPiOS|DuckDuckGo/.test(ua);
  const isAndroid = /Android/.test(ua);
  const isDesktop = !isIOS && !isAndroid;
  // file:// 打开的单文件版、以及 Electron 套壳里，没有"添加到主屏幕"这回事，别打扰
  const isFile = location.protocol === 'file:';
  const isElectron = /Electron/i.test(ua);
  const canInstall = !isFile && !isElectron;

  const K_HIDE = 'ss_a2hs_hide_at';
  const K_WELCOME = 'ss_pwa_welcomed';

  let deferredPrompt = null;
  let wakeLock = null;

  // ---------- 工具 ----------
  function q(id) { return document.getElementById(id); }
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }
  function store(key, val) { try { if (val === undefined) return localStorage.getItem(key); localStorage.setItem(key, val); } catch (e) { return null; } }

  // ---------- 装上之后：标记 + 安全区 ----------
  document.documentElement.classList.toggle('pwa-standalone', standalone);
  if (standalone) document.body.classList.add('pwa-standalone');
  mqStandalone.addEventListener && mqStandalone.addEventListener('change', (e) => {
    document.documentElement.classList.toggle('pwa-standalone', e.matches);
    document.body.classList.toggle('pwa-standalone', e.matches);
  });

  // ---------- 通知 ----------
  function canNotify() {
    return 'Notification' in window && (standalone || !isIOS);
  }
  function notifyPermission() {
    return 'Notification' in window ? Notification.permission : 'unsupported';
  }
  function requestNotify() {
    if (!canNotify()) return Promise.resolve('unsupported');
    return Notification.requestPermission().catch(() => 'denied');
  }
  function notify(title, body) {
    if (store('ss_notify_on') !== '1') return false;
    if (!canNotify()) return false;
    if (notifyPermission() !== 'granted') return false;
    if (document.visibilityState === 'visible' && document.hasFocus()) return false;
    try {
      const n = new Notification(title, { body: body || '', icon: './icon-192.png', badge: './icon-192.png', tag: 'ss-' + Date.now() });
      n.onclick = () => { try { window.focus(); } catch (e) {} n.close(); };
      return true;
    } catch (e) { return false; }
  }

  // ---------- 会议中别让屏幕黑掉 ----------
  async function keepAwake(on) {
    if (!('wakeLock' in navigator)) return false;
    if (!on) {
      if (wakeLock) { try { await wakeLock.release(); } catch (e) {} wakeLock = null; }
      return false;
    }
    if (wakeLock) return true;
    try {
      wakeLock = await navigator.wakeLock.request('screen');
      wakeLock.addEventListener('release', () => { wakeLock = null; });
      return true;
    } catch (e) { wakeLock = null; return false; }
  }
  document.addEventListener('visibilitychange', () => {
    // 切回前台时如果会议还开着，把常亮重新拿回来（系统会自己释放）
    if (document.visibilityState === 'visible' && document.body.classList.contains('theater-open') && !wakeLock) keepAwake(true);
  });

  // ---------- 装到主屏幕的引导 ----------
  function buildGuide() {
    const box = document.createElement('div');
    box.className = 'a2hs';
    box.id = 'a2hsCard';
    box.hidden = true;
    document.body.appendChild(box);
    return box;
  }

  function shareIcon() {
    return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M12 15V3"/><path d="M8 7l4-4 4 4"/><path d="M4 13v6a2 2 0 002 2h12a2 2 0 002-2v-6"/></svg>';
  }
  function plusIcon() {
    return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="4" width="16" height="16" rx="4"/><path d="M12 8v8M8 12h8"/></svg>';
  }

  function showGuide(kind) {
    const box = q('a2hsCard');
    if (!box) return;
    let html = '';
    if (kind === 'ios-safari') {
      html =
        '<div class="a2hs-ic">' + shareIcon() + '</div>' +
        '<div class="a2hs-body">' +
          '<div class="a2hs-t">把它装到主屏幕</div>' +
          '<div class="a2hs-d">点 Safari 底部的<b>分享</b>，选<b>「添加到主屏幕」</b>。之后从桌面图标进来就是全屏会议，没有地址栏。</div>' +
        '</div>' +
        '<button class="a2hs-x" type="button" aria-label="不再提示">知道了</button>';
    } else if (kind === 'ios-other') {
      html =
        '<div class="a2hs-ic">' + plusIcon() + '</div>' +
        '<div class="a2hs-body">' +
          '<div class="a2hs-t">iOS 上请用 Safari 装</div>' +
          '<div class="a2hs-d">这里装不了。复制地址到 <b>Safari</b> 打开，再点分享、选<b>「添加到主屏幕」</b>。</div>' +
        '</div>' +
        '<button class="a2hs-x" type="button" aria-label="不再提示">知道了</button>';
    } else if (kind === 'android' || kind === 'desktop') {
      html =
        '<div class="a2hs-ic">' + plusIcon() + '</div>' +
        '<div class="a2hs-body">' +
          '<div class="a2hs-t">装到桌面当 App 用</div>' +
          '<div class="a2hs-d">装完之后窗口独立、能开提醒，会议中屏幕也不会自己黑掉。</div>' +
        '</div>' +
        '<button class="a2hs-go" type="button">装到桌面</button>' +
        '<button class="a2hs-x" type="button" aria-label="不再提示">×</button>';
    }
    box.innerHTML = html;
    box.hidden = false;

    const close = box.querySelector('.a2hs-x');
    if (close) close.onclick = () => { box.hidden = true; store(K_HIDE, String(Date.now())); };
    const go = box.querySelector('.a2hs-go');
    if (go) go.onclick = async () => {
      if (!deferredPrompt) {
        go.textContent = '用浏览器菜单装';
        go.disabled = true;
        return;
      }
      deferredPrompt.prompt();
      const res = await deferredPrompt.userChoice.catch(() => ({}));
      deferredPrompt = null;
      if (res && res.outcome === 'accepted') { box.hidden = true; store(K_HIDE, String(Date.now())); }
      else { go.textContent = '已取消，可再试'; }
    };
  }

  function recentlyHidden() {
    const t = parseInt(store(K_HIDE) || '0', 10);
    if (!t) return false;
    return Date.now() - t < 7 * 24 * 3600 * 1000;
  }

  // Chrome / Edge 的可安装事件
  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    deferredPrompt = e;
    if (canInstall && !standalone && !recentlyHidden()) showGuide(isAndroid ? 'android' : 'desktop');
  });
  window.addEventListener('appinstalled', () => {
    const box = q('a2hsCard');
    if (box) box.hidden = true;
  });

  // ---------- 首次以 App 模式打开：把多出来的能力说清楚 ----------
  function welcomeOnce() {
    if (!standalone || !canInstall) return;
    if (store(K_WELCOME)) return;
    store(K_WELCOME, '1');
    const tip = document.createElement('div');
    tip.className = 'a2hs a2hs-welcome';
    tip.innerHTML =
      '<div class="a2hs-ic">' + plusIcon() + '</div>' +
      '<div class="a2hs-body">' +
        '<div class="a2hs-t">现在是 App 模式</div>' +
        '<div class="a2hs-d">全屏、无地址栏；会议中自动保持屏幕常亮；允许提醒后，有人举手或到等候席会弹通知。</div>' +
      '</div>' +
      '<button class="a2hs-go" type="button" id="a2hsNotify">开启提醒</button>' +
      '<button class="a2hs-x" type="button" aria-label="关闭">×</button>';
    document.body.appendChild(tip);
    const nb = tip.querySelector('#a2hsNotify');
    const xb = tip.querySelector('.a2hs-x');
    if (xb) xb.onclick = () => tip.remove();
    if (nb) {
      if (notifyPermission() === 'granted') { nb.textContent = '提醒已开'; nb.disabled = true; }
      nb.onclick = async () => {
        const r = await requestNotify();
        nb.textContent = r === 'granted' ? '提醒已开' : '系统没同意';
        nb.disabled = true;
        setTimeout(() => tip.remove(), 1600);
      };
    }
    setTimeout(() => { if (tip.parentNode) tip.remove(); }, 14000);
  }

  // ---------- 初始化 ----------
  function init() {
    buildGuide();
    if (canInstall && !standalone && !recentlyHidden()) {
      if (isIOS) showGuide(isSafari ? 'ios-safari' : 'ios-other');
      // Android/桌面 等 beforeinstallprompt；它不来就不打扰
    }
    welcomeOnce();
    // 打开个人设置时先把提示条收起来，别横在面板外面
    const ab = q('avatarBtn');
    if (ab) ab.addEventListener('click', () => { const c = q('a2hsCard'); if (c) c.hidden = true; });
    syncInstallBlock();
    syncNotifyBlock();

    // 注册 Service Worker：只在安全上下文里有意义
    if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost' || location.hostname === '127.0.0.1')) {
      navigator.serviceWorker.register('./sw.js').catch(() => {});
    }

    // 主屏幕快捷方式 ?do=meeting / ?do=join
    try {
      const act = new URLSearchParams(location.search).get('do');
      if (act === 'meeting' || act === 'join') {
        setTimeout(() => {
          const card = q(act === 'meeting' ? 'quickCard' : 'joinCard');
          if (card) card.click();
          setTimeout(() => {
            const b = q(act === 'meeting' ? 'newMeetingBtn' : 'joinMeetingBtn');
            if (b) b.click();
            history.replaceState(null, '', location.pathname);
          }, 260);
        }, 700);
      }
    } catch (e) {}
  }

  // 设置面板里的两行：「装到桌面」与「有人举手时提醒我」
  function syncInstallBlock() {
    const btn = q('installBtn'), desc = q('installDesc');
    if (!btn || !desc) return;
    if (!canInstall) { btn.hidden = true; desc.textContent = '本地版与桌面版本身就是独立窗口，不需要安装。'; return; }
    if (standalone) { btn.hidden = true; desc.textContent = '已经在 App 模式里跑：全屏、无地址栏。'; return; }
    btn.hidden = false;
    btn.textContent = isIOS ? '看步骤' : '安装';
    btn.onclick = () => {
      const box = q('a2hsCard');
      if (deferredPrompt) {
        deferredPrompt.prompt();
        deferredPrompt.userChoice.catch(() => {}).then(() => {});
        return;
      }
      if (box) { box.hidden = false; }
      else if (isIOS) showGuide(isSafari ? 'ios-safari' : 'ios-other');
    };
  }

  function syncNotifyBlock() {
    const sw = q('setNotifySwitch'), hint = q('notifyHint');
    if (!sw) return;
    const on = store('ss_notify_on') === '1' && notifyPermission() === 'granted';
    sw.classList.toggle('on', on);
    if (hint) {
      hint.textContent = canNotify()
        ? (notifyPermission() === 'granted' ? '切到别的应用时也能收到。' : '需要系统允许通知，点开关会问一次。')
        : '这个浏览器不给网页发通知；装到主屏幕后才有。';
    }
    sw.onclick = async () => {
      if (!canNotify()) return;
      if (store('ss_notify_on') === '1') { store('ss_notify_on', '0'); syncNotifyBlock(); return; }
      const r = await requestNotify();
      if (r === 'granted') store('ss_notify_on', '1');
      else { toastOnce('系统没有允许通知，去设置里打开本应用的通知'); }
      syncNotifyBlock();
    };
  }

  function toastOnce(msg) {
    const el = q('toast');
    if (!el) return;
    el.textContent = msg;
    el.classList.add('show');
    setTimeout(() => el.classList.remove('show'), 2400);
  }

  window.SSPWA = {
    get standalone() { return standalone; },
    get isIOS() { return isIOS; },
    canNotify, notifyPermission, requestNotify, notify,
    keepAwake,
  };

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();

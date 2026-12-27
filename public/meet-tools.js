/**
 * SecureSpace 会议工具（v1.0.0）
 *
 * 包含：投票、问答、举手队列、分组讨论、白板、录制、会议小结。
 *
 * 数据流约定（很重要，别改错）：
 *   · 投票 / 问答 / 白板 的全部内容只走 P2P 加密通道，信令服务看不到，
 *     它连"有一条投票"都不知道。
 *   · 举手队列、分组归属这两件事需要全场一致的顺序与裁定，所以由信令服务
 *     维护。服务端只拿到「谁在排队」「谁分到第几组」，拿不到任何内容。
 *
 * 本文件不依赖 app.js 的任何内部实现，只在 init() 时接收它给的几个访问器。
 * 所有 DOM 由本文件自己创建，样式自己注入，所以删掉这个文件就等于回滚。
 */
(function () {
  'use strict';

  let C = null;          // app.js 注入的上下文
  let built = false;
  let tab = 'vote';

  const S = {
    polls: new Map(),    // pid -> { id, q, opts, multi, anon, by, byName, ts, closed, votes: Map(voter->[i]) }
    qa: new Map(),       // qid -> { id, text, by, byName, anon, ts, answered, ups:Set }
    hands: [],           // [{id, name, at}]
    bko: { open: false, endsAt: 0, groups: [], myGid: null, myName: '' },
    wb: {
      on: false, strokes: new Map(), order: [], drawing: null,
      tool: 'pen', color: '#e2563f', width: 3, raf: 0,
      liveTimer: 0, lastLive: 0,
    },
    rec: { on: false, rec: null, chunks: [], canvas: null, ctx: null, raf: 0, audio: null, dest: null, startedAt: 0 },
    bkoTimer: 0,
  };

  const uid = () => Math.random().toString(36).slice(2, 10);
  const esc = (s) => (C && C.escapeHtml ? C.escapeHtml(s) : String(s == null ? '' : s));
  const toast = (t) => { if (C && C.toast) C.toast(t); };

  // ============================================================
  // 样式
  // ============================================================
  function injectCSS() {
    if (document.getElementById('mt-style')) return;
    const css = `
.mt-bar-btn{display:none;align-items:center;gap:5px;height:26px;padding:0 9px;border-radius:7px;
  border:1px solid rgba(255,255,255,.14);background:rgba(255,255,255,.06);color:#e7ecf3;font-size:12px;cursor:pointer}
.mt-bar-btn:active{transform:scale(.96)}
.mt-bar-btn svg{width:14px;height:14px;flex:0 0 auto;display:block}
.mt-bar-btn .dot-n{display:inline-block;min-width:15px;height:15px;line-height:15px;text-align:center;border-radius:8px;
  background:#e2563f;color:#fff;font-size:10px;padding:0 3px}
@media(max-width:760px){
  .ctrl#mtBtn{display:none}
  .mt-bar-btn{display:inline-flex}
  #fullBtn{display:none}
}

/* 遮罩 */
.mt-scrim{position:fixed;inset:0;z-index:121;background:rgba(6,8,12,.54);
  opacity:0;pointer-events:none;transition:opacity .2s cubic-bezier(.2,.8,.3,1)}
.mt-scrim.show{opacity:1;pointer-events:auto}

/* 工具抽屉：从顶部滑下的一排小图标 */
.mt-drawer{position:fixed;z-index:123;left:50%;bottom:84px;transform:translateX(-50%);
  display:none;gap:2px;padding:6px;border-radius:14px;
  background:rgba(20,23,29,.975);backdrop-filter:blur(18px);border:1px solid rgba(255,255,255,.1);
  box-shadow:0 20px 48px rgba(0,0,0,.5);max-width:calc(100vw - 24px);flex-wrap:wrap;justify-content:center}
.mt-drawer.show{display:flex;animation:mtDrop .16s cubic-bezier(.2,.8,.3,1)}
@keyframes mtDrop{from{opacity:0;transform:translateX(-50%) scale(.96)}to{opacity:1;transform:translateX(-50%) scale(1)}}
.mt-dr{width:64px;padding:9px 2px 7px;border-radius:10px;border:none;background:transparent;
  color:#9aa6b6;font-size:11px;line-height:1;display:flex;flex-direction:column;align-items:center;gap:6px;
  cursor:pointer;font-family:inherit;transition:background .14s,color .14s}
.mt-dr:hover{background:rgba(255,255,255,.07);color:#e6ecf5}
.mt-dr:active{transform:scale(.96)}
.mt-dr svg{width:20px;height:20px;fill:none;stroke:currentColor;stroke-width:1.7;
  stroke-linecap:round;stroke-linejoin:round}
.mt-dr .n{margin-left:0;font-size:10px;color:#8b96a6}

/* 工具弹窗：屏幕正中一块窄的 */
.mt-sheet{position:fixed;z-index:122;left:50%;top:50%;transform:translate(-50%,-50%);
  width:352px;max-width:calc(100vw - 28px);max-height:min(580px,calc(100vh - 92px));
  display:none;flex-direction:column;background:rgba(20,23,29,.985);backdrop-filter:blur(20px);
  border:1px solid rgba(255,255,255,.1);border-radius:16px;box-shadow:0 28px 70px rgba(0,0,0,.6);overflow:hidden}
.mt-sheet.show{display:flex;animation:mtPop .18s cubic-bezier(.2,.8,.3,1)}
@keyframes mtPop{from{opacity:0;transform:translate(-50%,-50%) scale(.97)}to{opacity:1;transform:translate(-50%,-50%) scale(1)}}
.meeting-side.mt-hide{display:none}
.mt-head{display:flex;align-items:center;gap:10px;padding:14px 16px 10px;flex:0 0 auto}
.mt-title{flex:1;font-size:14px;font-weight:600;color:#eef2f7;letter-spacing:.2px}
.mt-x{width:26px;height:26px;border-radius:8px;border:none;background:rgba(255,255,255,.06);
  color:#a9b3c1;font-size:15px;cursor:pointer;line-height:1}
.mt-x:hover{background:rgba(255,255,255,.12);color:#fff}
/* 页签改成顶部抽屉后，这一块只剩内容区 */
.mt-body{flex:1 1 auto;overflow-y:auto;padding:2px 14px 16px;min-height:0}
.mt-empty{padding:34px 12px;text-align:center;color:#6f7b8b;font-size:12.5px;line-height:1.7}
.mt-btn{height:30px;padding:0 13px;border-radius:9px;border:1px solid rgba(255,255,255,.13);
  background:rgba(255,255,255,.06);color:#dfe6ef;font-size:12.5px;cursor:pointer}
.mt-btn:hover{background:rgba(255,255,255,.11)}
.mt-btn.primary{background:#e2563f;border-color:#e2563f;color:#fff}
.mt-btn.primary:hover{background:#ec6349}
.mt-btn:disabled{opacity:.42;cursor:default}
.mt-row{display:flex;gap:8px;align-items:center;margin-top:10px}

/* 卡片 */
.mt-card{border:1px solid rgba(255,255,255,.08);background:rgba(255,255,255,.035);border-radius:12px;
  padding:11px 12px;margin-bottom:9px}
.mt-q{font-size:13px;color:#eef2f7;line-height:1.5;word-break:break-word}
.mt-meta{display:flex;gap:8px;align-items:center;margin-top:5px;font-size:11px;color:#7d8898;flex-wrap:wrap}
.mt-tag{padding:1px 6px;border-radius:5px;background:rgba(255,255,255,.07);color:#9aa6b6}
.mt-tag.live{background:rgba(80,180,120,.16);color:#63c48d}
.mt-tag.done{background:rgba(255,255,255,.05);color:#6f7b8b}
.mt-opt{margin-top:8px}
.mt-opt-bar{position:relative;height:31px;border-radius:8px;border:1px solid rgba(255,255,255,.1);
  background:rgba(255,255,255,.03);display:flex;align-items:center;padding:0 10px;cursor:pointer;overflow:hidden}
.mt-opt-bar:hover{border-color:rgba(226,86,63,.45)}
.mt-opt-bar.on{border-color:rgba(226,86,63,.8)}
.mt-opt-fill{position:absolute;left:0;top:0;bottom:0;background:rgba(226,86,63,.2);transition:width .35s cubic-bezier(.2,.8,.3,1)}
.mt-opt-txt{position:relative;flex:1;font-size:12.5px;color:#dfe6ef;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.mt-opt-n{position:relative;font-size:11.5px;color:#a9b3c1;margin-left:8px;font-variant-numeric:tabular-nums}
.mt-opt-mark{position:relative;margin-right:7px;color:#ff9a86;font-size:12px}

/* 举手 */
.mt-hand{display:flex;align-items:center;gap:9px;padding:8px 10px;border-radius:9px;background:rgba(255,255,255,.035);margin-bottom:6px}
.mt-hand .n{width:18px;font-size:11px;color:#6f7b8b;font-variant-numeric:tabular-nums}
.mt-hand .nm{flex:1;font-size:12.5px;color:#e5ebf4}
.mt-hand .tm{font-size:11px;color:#6f7b8b}

/* 分组 */
.mt-grp{border:1px solid rgba(255,255,255,.08);border-radius:10px;padding:9px 10px;margin-bottom:7px}
.mt-grp.mine{border-color:rgba(226,86,63,.5);background:rgba(226,86,63,.07)}
.mt-grp-h{display:flex;align-items:center;gap:8px;font-size:12.5px;color:#e5ebf4}
.mt-grp-h .c{margin-left:auto;font-size:11px;color:#7d8898}
.mt-grp-n{margin-top:4px;font-size:11.5px;color:#9aa6b6;line-height:1.6}

/* 输入 */
.mt-in{width:100%;box-sizing:border-box;background:rgba(255,255,255,.05);border:1px solid rgba(255,255,255,.12);
  border-radius:9px;padding:8px 10px;color:#eef2f7;font-size:12.5px;font-family:inherit;outline:none}
.mt-in:focus{border-color:rgba(226,86,63,.6)}
.mt-lb{font-size:11.5px;color:#8b96a6;margin:10px 0 5px;display:block}
.mt-lb2{font-size:11.5px;color:#8b96a6;flex:0 0 auto}
.mt-in.mt-num{width:58px!important;flex:0 0 auto;text-align:center;padding:6px 4px}

/* 白板 */
#videoGrid .tile.mt-group-hide{display:none!important}
.mt-board{position:fixed;inset:0;z-index:140;background:#12151a;display:none;flex-direction:column}
.mt-board.show{display:flex}
.mt-bd-bar{display:flex;align-items:center;gap:6px;padding:9px 12px;background:rgba(255,255,255,.04);
  border-bottom:1px solid rgba(255,255,255,.08);flex-wrap:wrap}
.mt-tool{width:30px;height:30px;border-radius:8px;border:1px solid transparent;background:transparent;
  color:#9aa6b6;cursor:pointer;display:inline-flex;align-items:center;justify-content:center}
.mt-tool.on{background:rgba(226,86,63,.18);color:#ff9a86;border-color:rgba(226,63,63,.3)}
.mt-tool:hover{background:rgba(255,255,255,.07)}
.mt-tool svg{width:16px;height:16px;fill:none;stroke:currentColor;stroke-width:1.7;
  stroke-linecap:round;stroke-linejoin:round}
.mt-sw{width:15px;height:15px;border-radius:50%;border:1px solid rgba(255,255,255,.3);cursor:pointer}
.mt-sw.on{box-shadow:0 0 0 2px rgba(255,255,255,.55)}
.mt-sep{width:1px;height:18px;background:rgba(255,255,255,.12);margin:0 4px}
.mt-bd-canvas{flex:1;width:100%;display:block;cursor:crosshair;touch-action:none}
.mt-bd-hint{font-size:11px;color:#6f7b8b;margin-left:auto}

/* 分组横幅 */
.mt-banner{position:fixed;left:50%;transform:translateX(-50%);top:58px;z-index:110;
  display:none;align-items:center;gap:9px;padding:7px 14px;border-radius:20px;
  background:rgba(226,86,63,.16);border:1px solid rgba(226,86,63,.42);backdrop-filter:blur(12px);
  color:#ffb4a2;font-size:12.5px;white-space:nowrap}
.mt-banner.show{display:flex}
.mt-banner b{color:#fff;font-weight:600}
.mt-banner .go{background:rgba(255,255,255,.14);border:none;color:#fff;font-size:11.5px;
  padding:3px 9px;border-radius:7px;cursor:pointer}

/* 录制指示 */
.mt-recdot{display:inline-block;width:8px;height:8px;border-radius:50%;background:#e2563f;
  animation:mtBlink 1.4s infinite}
@keyframes mtBlink{0%,100%{opacity:1}50%{opacity:.25}}
.mt-note{white-space:pre-wrap;font-size:12px;color:#cfd8e4;line-height:1.75;
  background:rgba(255,255,255,.035);border:1px solid rgba(255,255,255,.08);border-radius:10px;padding:11px}
@media(max-width:760px){
  .mt-drawer{top:112px;bottom:auto;max-width:calc(100vw - 16px);padding:5px}
  .mt-dr{width:57px;padding:8px 2px 6px;font-size:10.5px;gap:5px}
  .mt-dr svg{width:18px;height:18px}
  .mt-sheet{max-height:calc(100vh - 150px)}
  .mt-banner{top:50px;font-size:11.5px;padding:6px 11px}
  .mt-bd-bar{padding:6px 8px;gap:3px}
  .mt-tool{width:27px;height:27px}
  .mt-tool svg{width:15px;height:15px}
  .mt-bd-hint{display:none}
  .mt-bar-btn > span:not(.dot-n){display:none}
  .mt-bar-btn{flex:0 0 auto;padding:0 6px}
  .mt-bar-btn svg{width:13px;height:13px}
  #mtWidth{width:52px}
  .mt-sep{margin:0 1px}
  #mtBdClose{padding:0 9px;font-size:12px}
}
`;
    const el = document.createElement('style');
    el.id = 'mt-style';
    el.textContent = css;
    document.head.appendChild(el);
  }

  // ============================================================
  // DOM 构建
  // ============================================================
  const IC = {
    tools: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><rect x="3.5" y="3.5" width="7" height="7" rx="1.6"/><rect x="13.5" y="3.5" width="7" height="7" rx="1.6"/><rect x="3.5" y="13.5" width="7" height="7" rx="1.6"/><rect x="13.5" y="13.5" width="7" height="7" rx="1.6"/></svg>',
    pen: '<svg viewBox="0 0 24 24"><path d="M4 20h4l10-10a2.8 2.8 0 00-4-4L4 16v4z"/><path d="M14 6l4 4"/></svg>',
    hl: '<svg viewBox="0 0 24 24"><path d="M5 19h5l9-9a2.5 2.5 0 00-3.5-3.5L6.5 15.5 5 19z"/><path d="M3 21h8"/></svg>',
    line: '<svg viewBox="0 0 24 24"><path d="M4 20L20 4"/></svg>',
    arrow: '<svg viewBox="0 0 24 24"><path d="M4 20L19 5"/><path d="M12 5h7v7"/></svg>',
    rect: '<svg viewBox="0 0 24 24"><rect x="4" y="6" width="16" height="12" rx="1.5"/></svg>',
    ellipse: '<svg viewBox="0 0 24 24"><ellipse cx="12" cy="12" rx="8" ry="6"/></svg>',
    text: '<svg viewBox="0 0 24 24"><path d="M5 6h14M12 6v13"/></svg>',
    eraser: '<svg viewBox="0 0 24 24"><path d="M8 20l-4-4 9-9 4 4-9 9z"/><path d="M11 8l5 5"/><path d="M4 20h16"/></svg>',
    undo: '<svg viewBox="0 0 24 24"><path d="M4 10h9a5 5 0 010 10h-4"/><path d="M8 6l-4 4 4 4"/></svg>',
    trash: '<svg viewBox="0 0 24 24"><path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13"/></svg>',
    // 抽屉里的七个工具
    vote: '<svg viewBox="0 0 24 24"><path d="M5 20V11M12 20V4M19 20v-6"/></svg>',
    qa: '<svg viewBox="0 0 24 24"><path d="M20 14.5A2.5 2.5 0 0117.5 17H9l-5 4V5.5A2.5 2.5 0 016.5 3h11A2.5 2.5 0 0120 5.5z"/><path d="M8.5 8h7M8.5 11.5h4.5"/></svg>',
    hand: '<svg viewBox="0 0 24 24"><path d="M7.5 12V7a1.4 1.4 0 012.8 0v4.6M10.3 11.6V4.8a1.4 1.4 0 012.8 0v6.8M13.1 11.6V6.2a1.4 1.4 0 012.8 0V13"/><path d="M15.9 10.6a1.4 1.4 0 012.8.6v3.6a6 6 0 01-6 6h-1a6 6 0 01-5.2-3l-2.3-4a1.5 1.5 0 012.6-1.5l1.7 2.7"/></svg>',
    bko: '<svg viewBox="0 0 24 24"><rect x="3.5" y="4" width="7" height="7" rx="1.6"/><rect x="13.5" y="4" width="7" height="7" rx="1.6"/><rect x="8.5" y="13.5" width="7" height="7" rx="1.6"/></svg>',
    board: '<svg viewBox="0 0 24 24"><rect x="3" y="3.5" width="18" height="13" rx="2"/><path d="M12 16.5V21M8 21h8"/><path d="M7.5 12l3-3.5 2.5 2 3.5-4"/></svg>',
    rec: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="8"/><circle cx="12" cy="12" r="2.6"/></svg>',
    note: '<svg viewBox="0 0 24 24"><path d="M14 3H7a2 2 0 00-2 2v14a2 2 0 002 2h10a2 2 0 002-2V8z"/><path d="M14 3v5h5"/><path d="M8.5 13h7M8.5 16.5h4.5"/></svg>',
  };

  function buildUI() {
    if (built) return;
    built = true;

    // 控制条按钮（桌面）
    const ctrl = document.querySelector('.call-controls');
    if (ctrl && !document.getElementById('mtBtn')) {
      const b = document.createElement('button');
      b.className = 'ctrl';
      b.id = 'mtBtn';
      b.title = '会议工具';
      // 尺寸靠 .ic 这条既有规则给，别再让 svg 裸着进按钮
      b.innerHTML = IC.tools.replace('<svg ', '<svg class="ic" ');
      const anchor = document.getElementById('fullBtn');
      if (anchor) ctrl.insertBefore(b, anchor); else ctrl.appendChild(b);
      b.addEventListener('click', (e) => { e.stopPropagation(); toggleDrawer(); });
    }

    // 顶栏按钮（手机）
    const bar = document.getElementById('meetBar');
    if (bar && !document.getElementById('mtBarBtn')) {
      const b = document.createElement('button');
      b.className = 'mb-btn mt-bar-btn';
      b.id = 'mtBarBtn';
      b.innerHTML = IC.tools.replace('<svg ', '<svg class="ic" ') + '<span>工具</span>';
      // 顶栏是 flex 且前面有弹性占位，按钮必须显式不收缩，否则会被挤成一条线
      b.style.flex = '0 0 auto';
      b.style.flexShrink = '0';
      bar.appendChild(b);
      b.addEventListener('click', (e) => { e.stopPropagation(); toggleDrawer(); });
    }

    // 遮罩：工具弹窗打开时压暗周围，点一下就关
    const scrim = document.createElement('div');
    scrim.className = 'mt-scrim';
    scrim.id = 'mtScrim';
    document.body.appendChild(scrim);
    scrim.addEventListener('click', () => closeSheet());

    // 抽屉：从按钮下方滑出一排工具图标
    const DRAWER = [
      ['vote', '投票', IC.vote],
      ['qa', '问答', IC.qa],
      ['hand', '举手', IC.hand],
      ['bko', '分组', IC.bko],
      ['board', '白板', IC.board],
      ['rec', '录制', IC.rec],
      ['note', '小结', IC.note],
    ];
    const drawer = document.createElement('div');
    drawer.className = 'mt-drawer';
    drawer.id = 'mtDrawer';
    drawer.innerHTML = DRAWER.map(([k, label, ic]) =>
      `<button class="mt-dr" data-dr="${k}" title="${label}">${ic}<span>${label}</span></button>`).join('');
    document.body.appendChild(drawer);

    // 工具弹窗：屏幕正中的窄窗
    const sheet = document.createElement('div');
    sheet.className = 'mt-sheet';
    sheet.id = 'mtSheet';
    sheet.innerHTML = `
      <div class="mt-head">
        <div class="mt-title" id="mtTitle">会议工具</div>
        <button class="mt-x" id="mtClose" title="关闭">×</button>
      </div>
      <div class="mt-body" id="mtBody"></div>`;
    document.body.appendChild(sheet);

    // 白板
    const board = document.createElement('div');
    board.className = 'mt-board';
    board.id = 'mtBoard';
    board.innerHTML = `
      <div class="mt-bd-bar">
        <button class="mt-tool on" data-tool="pen" title="画笔">${IC.pen}</button>
        <button class="mt-tool" data-tool="hl" title="荧光笔">${IC.hl}</button>
        <button class="mt-tool" data-tool="line" title="直线">${IC.line}</button>
        <button class="mt-tool" data-tool="arrow" title="箭头">${IC.arrow}</button>
        <button class="mt-tool" data-tool="rect" title="矩形">${IC.rect}</button>
        <button class="mt-tool" data-tool="ellipse" title="椭圆">${IC.ellipse}</button>
        <button class="mt-tool" data-tool="text" title="文字">${IC.text}</button>
        <button class="mt-tool" data-tool="eraser" title="橡皮（点哪删哪）">${IC.eraser}</button>
        <span class="mt-sep"></span>
        <span id="mtSwatches" style="display:flex;gap:5px"></span>
        <span class="mt-sep"></span>
        <input type="range" id="mtWidth" min="1" max="14" value="3" style="width:74px">
        <span class="mt-sep"></span>
        <button class="mt-tool" id="mtUndo" title="撤销我上一笔">${IC.undo}</button>
        <button class="mt-tool" id="mtClear" title="清空（所有人）">${IC.trash}</button>
        <span class="mt-bd-hint" id="mtBdHint">抬笔即同步</span>
        <button class="mt-btn" id="mtBdClose" style="margin-left:8px">退出白板</button>
      </div>
      <canvas class="mt-bd-canvas" id="mtCanvas"></canvas>`;
    document.body.appendChild(board);

    // 分组横幅
    const ban = document.createElement('div');
    ban.className = 'mt-banner';
    ban.id = 'mtBanner';
    document.body.appendChild(ban);

    bindUI();
  }

  function bindUI() {
    const $ = (id) => document.getElementById(id);
    $('mtClose').addEventListener('click', () => closeSheet());

    // 抽屉里点工具：白板是整屏图层，其余都在正中弹窗里展开
    $('mtDrawer').addEventListener('click', (e) => {
      const b = e.target.closest('[data-dr]');
      if (!b) return;
      const k = b.dataset.dr;
      if (k === 'board') { closeDrawer(); closeSheet(); openBoard(); return; }
      openSheet(k);
    });

    // 点空白处收起抽屉；点弹窗外面的暗色遮罩由 scrim 自己处理
    document.addEventListener('click', (e) => {
      const d = document.getElementById('mtDrawer');
      if (!d || !d.classList.contains('show')) return;
      if (e.target.closest('#mtDrawer') || e.target.closest('#mtBtn') || e.target.closest('#mtBarBtn')) return;
      closeDrawer();
    });

    document.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape') return;
      const d = document.getElementById('mtDrawer');
      if (d && d.classList.contains('show')) { closeDrawer(); return; }
      closeSheet();
    });

    $('mtBdClose').addEventListener('click', () => closeBoard());
    document.querySelectorAll('[data-tool]').forEach((b) => {
      b.addEventListener('click', () => {
        S.wb.tool = b.dataset.tool;
        document.querySelectorAll('[data-tool]').forEach((x) => x.classList.toggle('on', x === b));
      });
    });
    $('mtWidth').addEventListener('input', (e) => { S.wb.width = Number(e.target.value) || 3; });
    $('mtUndo').addEventListener('click', () => wbUndoMine());
    $('mtClear').addEventListener('click', () => wbClear());
    initSwatches();
    initCanvas();
  }

  function initSwatches() {
    const box = document.getElementById('mtSwatches');
    if (!box) return;
    const colors = ['#e2563f', '#f0a93a', '#63c48d', '#4a9de8', '#b47ae0', '#ffffff', '#0d0f13'];
    box.innerHTML = colors.map((c, i) => `<span class="mt-sw ${i === 0 ? 'on' : ''}" data-c="${c}" style="background:${c}"></span>`).join('');
    box.addEventListener('click', (e) => {
      const s = e.target.closest('[data-c]');
      if (!s) return;
      S.wb.color = s.dataset.c;
      [...box.children].forEach((x) => x.classList.toggle('on', x === s));
    });
  }

  // ============================================================
  // 抽屉与弹窗
  // ============================================================
  const TITLE = {
    vote: '投票', qa: '问答', hand: '举手队列',
    bko: '分组讨论', rec: '会议录制', note: '会议小结',
  };

  function openDrawer() {
    if (!built) buildUI();
    const d = document.getElementById('mtDrawer');
    if (d) d.classList.add('show');
  }
  function closeDrawer() {
    const d = document.getElementById('mtDrawer');
    if (d) d.classList.remove('show');
  }
  function toggleDrawer() {
    const d = document.getElementById('mtDrawer');
    if (d && d.classList.contains('show')) closeDrawer(); else openDrawer();
  }

  function openSheet(t) {
    if (!built) buildUI();
    closeDrawer();
    if (t) tab = t;
    const title = document.getElementById('mtTitle');
    if (title) title.textContent = TITLE[tab] || '会议工具';
    const sheet = document.getElementById('mtSheet');
    if (sheet) sheet.classList.add('show');
    const scrim = document.getElementById('mtScrim');
    if (scrim) scrim.classList.add('show');
    // 弹窗盖住右侧会中消息，就没必要再让底下那栏挤着了
    const side = document.querySelector('.meeting-side');
    if (side && window.innerWidth > 760) side.classList.add('mt-hide');
    render();
  }
  function closeSheet() {
    closeDrawer();
    const s = document.getElementById('mtSheet');
    if (s) s.classList.remove('show');
    const scrim = document.getElementById('mtScrim');
    if (scrim) scrim.classList.remove('show');
    const side = document.querySelector('.meeting-side');
    if (side) side.classList.remove('mt-hide');
  }
  const isSheetOpen = () => {
    const s = document.getElementById('mtSheet');
    return s && s.classList.contains('show');
  };

  // ============================================================
  // 渲染
  // ============================================================
  function render() {
    const body = document.getElementById('mtBody');
    if (!body) return;
    if (tab === 'vote') body.innerHTML = viewVote();
    else if (tab === 'qa') body.innerHTML = viewQA();
    else if (tab === 'hand') body.innerHTML = viewHand();
    else if (tab === 'bko') body.innerHTML = viewBko();
    else if (tab === 'rec') body.innerHTML = viewRec();
    else if (tab === 'note') body.innerHTML = viewNote();
    bindBody();
    paintBadge();
  }

  function paintBadge() {
    const n = S.polls.size + S.qa.size + S.hands.length;
    const b = document.getElementById('mtBarBtn');
    if (b) {
      b.innerHTML = IC.tools.replace('<svg ', '<svg class="ic" ')
        + '<span>工具</span>' + (n ? `<span class="dot-n">${n}</span>` : '');
    }
  }

  // ---------- 投票 ----------
  function pollTally(p) {
    const t = new Array(p.opts.length).fill(0);
    p.votes.forEach((ch) => ch.forEach((i) => { if (t[i] !== undefined) t[i] += 1; }));
    return t;
  }

  function viewVote() {
    const list = [...S.polls.values()].sort((a, b) => b.ts - a.ts);
    const head = `<div class="mt-row" style="margin-top:14px">
      <button class="mt-btn primary" data-act="new-poll">发起投票</button>
      <span style="font-size:11.5px;color:#6f7b8b">投票内容只走端到端加密通道</span>
    </div>`;
    if (!list.length) return head + '<div class="mt-empty">还没有投票。发起一个，所有人的面板会同时出现。</div>';
    const me = C.selfId;
    return head + list.map((p) => {
      const t = pollTally(p);
      const total = t.reduce((a, b) => a + b, 0);
      const mine = p.votes.get(me) || [];
      const closed = p.closed;
      const opts = p.opts.map((o, i) => {
        const pct = total ? Math.round((t[i] / total) * 100) : 0;
        const on = mine.includes(i);
        return `<div class="mt-opt"><div class="mt-opt-bar ${on ? 'on' : ''}" data-vote="${p.id}" data-i="${i}" ${closed ? 'data-off="1"' : ''}>
          <span class="mt-opt-fill" style="width:${pct}%"></span>
          ${on ? '<span class="mt-opt-mark">✓</span>' : ''}
          <span class="mt-opt-txt">${esc(o)}</span>
          <span class="mt-opt-n">${t[i]} · ${pct}%</span>
        </div></div>`;
      }).join('');
      return `<div class="mt-card">
        <div class="mt-q">${esc(p.q)}</div>
        <div class="mt-meta">
          <span>${esc(p.byName)}</span>
          <span class="mt-tag ${closed ? 'done' : 'live'}">${closed ? '已结束' : '进行中'}</span>
          ${p.multi ? '<span class="mt-tag">多选</span>' : ''}
          ${p.anon ? '<span class="mt-tag">不显示谁投的</span>' : ''}
          <span>${total} 票</span>
        </div>
        ${opts}
        <div class="mt-row">
          ${closed ? '' : `<button class="mt-btn" data-act="close-poll" data-id="${p.id}">结束投票</button>`}
        </div>
      </div>`;
    }).join('');
  }

  function openPollForm() {
    const body = document.getElementById('mtBody');
    if (!body) {
      openSheet('vote');
      return openPollForm();
    }
    body.innerHTML = `
      <label class="mt-lb">问题</label>
      <input class="mt-in" id="pfQ" placeholder="例如：下次会议定在周三还是周五" maxlength="120">
      <label class="mt-lb">选项（一行一个，2–8 个）</label>
      <textarea class="mt-in" id="pfOpts" rows="4" placeholder="周三晚八点&#10;周五晚八点"></textarea>
      <div class="mt-row">
        <button class="mt-btn primary" id="pfOk">发起</button>
        <button class="mt-btn" id="pfNo">取消</button>
      </div>
      <div class="mt-row">
        <button class="mt-btn" id="pfMulti">多选：关</button>
        <button class="mt-btn" id="pfAnon">不显示谁投的：关</button>
      </div>`;
    let multi = false, anon = false;
    document.getElementById('pfMulti').addEventListener('click', (e) => {
      multi = !multi; e.target.textContent = '多选：' + (multi ? '开' : '关');
    });
    document.getElementById('pfAnon').addEventListener('click', (e) => {
      anon = !anon; e.target.textContent = '不显示谁投的：' + (anon ? '开' : '关');
    });
    document.getElementById('pfNo').addEventListener('click', () => render());
    document.getElementById('pfOk').addEventListener('click', () => {
      const q = document.getElementById('pfQ').value.trim();
      const opts = document.getElementById('pfOpts').value.split('\n').map((s) => s.trim()).filter(Boolean);
      if (!q) return toast('写个问题');
      if (opts.length < 2) return toast('至少两个选项');
      if (opts.length > 8) return toast('最多八个选项');
      const p = {
        id: uid(), q, opts, multi, anon, by: C.selfId, byName: C.myName,
        ts: Date.now(), closed: false,
      };
      addPoll(p);
      C.sendAll({ kind: 'mt-poll', p });
      render();
    });
  }

  function addPoll(p) {
    if (S.polls.has(p.id)) return;
    p.votes = new Map();
    S.polls.set(p.id, p);
    if (isSheetOpen()) render();
    else paintBadge();
  }

  function castVote(pid, idx) {
    const p = S.polls.get(pid);
    if (!p || p.closed) return;
    const me = C.selfId;
    let cur = p.votes.get(me) || [];
    if (p.multi) {
      cur = cur.includes(idx) ? cur.filter((x) => x !== idx) : cur.concat(idx);
    } else {
      cur = cur[0] === idx ? [] : [idx];
    }
    if (cur.length) p.votes.set(me, cur); else p.votes.delete(me);
    C.sendAll({ kind: 'mt-vote', id: pid, ch: cur, from: me });
    render();
  }

  // ---------- 问答 ----------
  function viewQA() {
    const list = [...S.qa.values()].sort((a, b) => (b.ups.size - a.ups.size) || (a.ts - b.ts));
    const head = `<div class="mt-row" style="margin-top:14px">
      <button class="mt-btn primary" data-act="new-qa">提问</button>
      <span style="font-size:11.5px;color:#6f7b8b">按点赞数排序</span>
    </div>`;
    if (!list.length) return head + '<div class="mt-empty">还没有提问。会中想问又不想打断的，写在这里。</div>';
    return head + list.map((x) => {
      const up = x.ups.has(C.selfId);
      return `<div class="mt-card">
        <div class="mt-q">${esc(x.text)}</div>
        <div class="mt-meta">
          <span>${x.anon ? '匿名' : esc(x.byName)}</span>
          ${x.answered ? '<span class="mt-tag done">已回答</span>' : ''}
        </div>
        <div class="mt-row">
          <button class="mt-btn ${up ? 'primary' : ''}" data-act="qa-up" data-id="${x.id}">赞同 ${x.ups.size}</button>
          <button class="mt-btn" data-act="qa-ans" data-id="${x.id}">${x.answered ? '标为未答' : '标为已回答'}</button>
        </div>
      </div>`;
    }).join('');
  }

  function openQAForm() {
    const body = document.getElementById('mtBody');
    if (!body) { openSheet('qa'); return openQAForm(); }
    body.innerHTML = `
      <label class="mt-lb">你的问题</label>
      <textarea class="mt-in" id="qaT" rows="3" maxlength="300" placeholder="一句话说清"></textarea>
      <div class="mt-row">
        <button class="mt-btn primary" id="qaOk">发送</button>
        <button class="mt-btn" id="qaNo">取消</button>
        <button class="mt-btn" id="qaAnon">匿名：关</button>
      </div>`;
    let anon = false;
    document.getElementById('qaAnon').addEventListener('click', (e) => {
      anon = !anon; e.target.textContent = '匿名：' + (anon ? '开' : '关');
    });
    document.getElementById('qaNo').addEventListener('click', () => render());
    document.getElementById('qaOk').addEventListener('click', () => {
      const text = document.getElementById('qaT').value.trim();
      if (!text) return toast('还没写内容');
      const q = { id: uid(), text, by: C.selfId, byName: C.myName, anon, ts: Date.now(), answered: false };
      addQA(q);
      C.sendAll({ kind: 'mt-qa', q });
      render();
    });
  }

  function addQA(q) {
    if (S.qa.has(q.id)) return;
    q.ups = new Set();
    S.qa.set(q.id, q);
    if (isSheetOpen()) render(); else paintBadge();
  }

  // ---------- 举手 ----------
  function viewHand() {
    const host = (C.perms.rank || 0) >= 1;
    const head = `<div class="mt-row" style="margin-top:14px">
      <button class="mt-btn primary" data-act="raise">举手排队</button>
      <button class="mt-btn" data-act="lower">放下手</button>
      ${host ? '<button class="mt-btn" data-act="lower-all">全部放下</button>' : ''}
    </div>`;
    if (!S.hands.length) return head + '<div class="mt-empty">队列是空的。举手后按先后顺序排，主持人从队首开始放行。</div>';
    return head + S.hands.map((h, i) => {
      const mine = h.id === C.selfId;
      const wait = Math.max(0, Math.round((Date.now() - h.at) / 1000));
      return `<div class="mt-hand">
        <span class="n">${i + 1}</span>
        <span class="nm">${esc(h.name)}${mine ? '（我）' : ''}</span>
        <span class="tm">${wait}s</span>
        ${host && !mine ? `<button class="mt-btn" data-act="allow" data-id="${h.id}">请发言</button>` : ''}
      </div>`;
    }).join('');
  }

  // ---------- 分组 ----------
  function viewBko() {
    const host = (C.perms.rank || 0) >= 2;
    const b = S.bko;
    const left = b.open && b.endsAt ? Math.max(0, Math.round((b.endsAt - Date.now()) / 1000)) : 0;
    const mm = String(Math.floor(left / 60)).padStart(2, '0');
    const ss = String(left % 60).padStart(2, '0');

    let top = '';
    if (host) {
      top = b.open
        ? `<div class="mt-row" style="margin-top:14px">
             <button class="mt-btn primary" data-act="bko-close">结束分组，全员回主会场</button>
             <span style="font-size:12px;color:#ff9a86;font-variant-numeric:tabular-nums">剩余 ${mm}:${ss}</span>
           </div>`
        : `<div class="mt-row" style="margin-top:14px">
             <button class="mt-btn primary" data-act="bko-open">开始分组讨论</button>
           </div>
           <div class="mt-row" style="margin-top:10px">
             <span class="mt-lb2">组数</span>
             <input class="mt-in mt-num" id="bkoN" type="number" min="2" max="8" value="2">
             <span class="mt-lb2">分钟</span>
             <input class="mt-in mt-num" id="bkoM" type="number" min="1" max="120" value="10">
           </div>`;
    } else if (!b.open) {
      top = '<div class="mt-empty">还没分组。主持人开始分组后，这里会显示你在第几组。</div>';
    } else {
      top = `<div class="mt-row" style="margin-top:14px;font-size:12px;color:#ff9a86;font-variant-numeric:tabular-nums">剩余 ${mm}:${ss}</div>`;
    }

    if (!b.open || !b.groups.length) return top;
    const list = b.groups.map((g) => `<div class="mt-grp ${g.gid === b.myGid ? 'mine' : ''}">
      <div class="mt-grp-h"><span>${esc(g.name)}</span>${g.gid === b.myGid ? '<span class="mt-tag live">我在这一组</span>' : ''}<span class="c">${g.names.length} 人</span></div>
      <div class="mt-grp-n">${esc(g.names.join('、')) || '空'}</div>
    </div>`).join('');
    return top + `<div style="margin-top:12px">${list}</div>`;
  }

  // ---------- 录制 ----------
  function viewRec() {
    const r = S.rec;
    if (r.on) {
      const sec = Math.max(0, Math.round((Date.now() - r.startedAt) / 1000));
      return `<div class="mt-card">
        <div class="mt-q"><span class="mt-recdot"></span> 正在录制 ${fmt(sec)}</div>
        <div class="mt-meta">画面：当前会议画面 · 声音：所有人</div>
        <div class="mt-row"><button class="mt-btn primary" data-act="rec-stop">停止并保存</button></div>
      </div>
      <div class="mt-empty" style="padding-top:16px">录制在本机完成，不经过任何服务器。人数多时合成帧率会降一点，属正常。</div>`;
    }
    return `<div class="mt-card">
      <div class="mt-q">录制整场会议</div>
      <div class="mt-meta">把所有人的画面拼成一张，声音混成一路，存成本机视频文件</div>
      <div class="mt-row"><button class="mt-btn primary" data-act="rec-start">开始录制</button></div>
    </div>
    <div class="mt-empty" style="padding-top:8px">录制期间画面右上角会有红点。桌面版直接存到下载目录，网页版会弹出保存框。</div>`;
  }

  function fmt(s) {
    const m = Math.floor(s / 60);
    const x = s % 60;
    return String(m).padStart(2, '0') + ':' + String(x).padStart(2, '0');
  }

  // ---------- 小结 ----------
  function buildNote() {
    const lines = [];
    const start = C.meetingStartedAt ? new Date(C.meetingStartedAt) : null;
    lines.push('# 会议记录 ' + C.room);
    if (start) lines.push('时间：' + start.toLocaleString('zh-CN'));
    if (C.meetingStartedAt) lines.push('时长：' + fmt(Math.round((Date.now() - C.meetingStartedAt) / 1000)));
    const names = [C.myName + '（我）'].concat([...C.peers.values()].map((p) => p.name));
    lines.push('参会：' + names.join('、'));
    lines.push('');

    const polls = [...S.polls.values()];
    if (polls.length) {
      lines.push('## 投票');
      polls.forEach((p) => {
        const t = pollTally(p);
        const total = t.reduce((a, b) => a + b, 0);
        lines.push('- ' + p.q + (p.closed ? '（已结束）' : '（进行中）'));
        p.opts.forEach((o, i) => {
          const pct = total ? Math.round((t[i] / total) * 100) : 0;
          lines.push('  - ' + o + '：' + t[i] + ' 票 · ' + pct + '%');
        });
      });
      lines.push('');
    }

    const qa = [...S.qa.values()].sort((a, b) => b.ups.size - a.ups.size);
    if (qa.length) {
      lines.push('## 问答');
      qa.forEach((x) => {
        lines.push('- ' + (x.answered ? '[已回答] ' : '') + x.text + '（' + (x.anon ? '匿名' : x.byName) + '，赞同 ' + x.ups.size + '）');
      });
      lines.push('');
    }

    const chat = [];
    document.querySelectorAll('#meetChatBody .mc-item, #meetChatBody .mc').forEach((el) => {
      const txt = (el.textContent || '').trim().replace(/\s+/g, ' ');
      if (txt) chat.push(txt);
    });
    if (chat.length) {
      lines.push('## 会中文字');
      chat.slice(-60).forEach((t) => lines.push('- ' + t));
      lines.push('');
    }

    lines.push('---');
    lines.push('本记录在本机生成，未上传任何服务器。');
    return lines.join('\n');
  }

  function viewNote() {
    const text = S.note || buildNote();
    return `<div class="mt-row" style="margin-top:14px">
        <button class="mt-btn primary" data-act="note-make">重新生成</button>
        <button class="mt-btn" data-act="note-copy">复制</button>
        <button class="mt-btn" data-act="note-save">下载 .md</button>
      </div>
      <div class="mt-note" id="mtNote" style="margin-top:10px">${esc(text)}</div>`;
  }

  // ============================================================
  // 面板内事件
  // ============================================================
  function bindBody() {
    const body = document.getElementById('mtBody');
    if (!body) return;

    body.querySelectorAll('[data-vote]').forEach((el) => {
      el.addEventListener('click', () => {
        if (el.dataset.off) return;
        castVote(el.dataset.vote, Number(el.dataset.i));
      });
    });

    body.querySelectorAll('[data-act]').forEach((el) => {
      el.addEventListener('click', () => {
        const a = el.dataset.act;
        const id = el.dataset.id;
        if (a === 'new-poll') openPollForm();
        else if (a === 'new-qa') openQAForm();
        else if (a === 'close-poll') {
          const p = S.polls.get(id);
          if (p) { p.closed = true; C.sendAll({ kind: 'mt-poll-close', id }); render(); }
        } else if (a === 'qa-up') {
          const x = S.qa.get(id);
          if (!x) return;
          if (x.ups.has(C.selfId)) x.ups.delete(C.selfId); else x.ups.add(C.selfId);
          C.sendAll({ kind: 'mt-qa-up', id, from: C.selfId });
          render();
        } else if (a === 'qa-ans') {
          const x = S.qa.get(id);
          if (!x) return;
          x.answered = !x.answered;
          C.sendAll({ kind: 'mt-qa-ans', id, on: x.answered });
          render();
        } else if (a === 'raise') {
          C.wsSend({ type: 'raise-hand' });
        } else if (a === 'lower') {
          C.wsSend({ type: 'lower-hand' });
        } else if (a === 'lower-all') {
          C.sendHost('lower-all-hands');
        } else if (a === 'allow') {
          C.sendHost('allow-speak', { target: id });
        } else if (a === 'bko-open') {
          const n = Number((document.getElementById('bkoN') || {}).value) || 2;
          const m = Number((document.getElementById('bkoM') || {}).value) || 10;
          C.sendHost('breakout-open', { count: n, minutes: m });
        } else if (a === 'bko-close') {
          C.sendHost('breakout-close');
        } else if (a === 'rec-start') {
          startRec();
        } else if (a === 'rec-stop') {
          stopRec();
        } else if (a === 'note-make') {
          S.note = buildNote();
          render();
        } else if (a === 'note-copy') {
          const t = S.note || buildNote();
          if (navigator.clipboard) navigator.clipboard.writeText(t).then(() => toast('已复制'), () => toast('复制失败'));
          else toast('这个浏览器不支持复制');
        } else if (a === 'note-save') {
          const t = S.note || buildNote();
          download(new Blob([t], { type: 'text/markdown' }), '会议记录-' + C.room + '.md');
        }
      });
    });
  }

  // ============================================================
  // 白板
  // ============================================================
  function openBoard() {
    if (!built) buildUI();
    const el = document.getElementById('mtBoard');
    if (!el) return;
    el.classList.add('show');
    S.wb.on = true;
    resizeCanvas();
    C.sendAll({ kind: 'mt-wb', op: 'hello' });
    wbRepaint();
  }

  function closeBoard() {
    const el = document.getElementById('mtBoard');
    if (el) el.classList.remove('show');
    S.wb.on = false;
    S.wb.drawing = null;
  }

  const canvas = () => document.getElementById('mtCanvas');

  function resizeCanvas() {
    const cv = canvas();
    if (!cv) return;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const w = cv.clientWidth, h = cv.clientHeight;
    if (!w || !h) return;
    cv.width = Math.round(w * dpr);
    cv.height = Math.round(h * dpr);
    const ctx = cv.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    wbRepaint();
  }

  function initCanvas() {
    const cv = canvas();
    if (!cv) return;
    let down = false;

    const pos = (e) => {
      const r = cv.getBoundingClientRect();
      return [(e.clientX - r.left) / r.width, (e.clientY - r.top) / r.height];
    };

    cv.addEventListener('pointerdown', (e) => {
      if (S.wb.tool === 'eraser') {
        const [x, y] = pos(e);
        const hit = wbHitTest(x, y);
        if (hit) { S.wb.strokes.delete(hit); S.wb.order = S.wb.order.filter((i) => i !== hit); C.sendAll({ kind: 'mt-wb', op: 'del', id: hit }); wbRepaint(); }
        return;
      }
      if (S.wb.tool === 'text') {
        const [x, y] = pos(e);
        wbText(x, y);
        return;
      }
      down = true;
      cv.setPointerCapture(e.pointerId);
      S.wb.drawing = {
        id: uid(), tool: S.wb.tool, color: S.wb.color, w: S.wb.width,
        pts: [pos(e)], by: C.selfId, t: Date.now(),
      };
      wbRepaint();
    });

    cv.addEventListener('pointermove', (e) => {
      if (!down || !S.wb.drawing) return;
      const p = pos(e);
      const pts = S.wb.drawing.pts;
      const last = pts[pts.length - 1];
      // 太密的点没必要留，白板不需要像素级精度
      if (Math.abs(p[0] - last[0]) < 0.0015 && Math.abs(p[1] - last[1]) < 0.0015) return;
      pts.push(p);
      if (S.wb.tool !== 'pen' && pts.length > 2) S.wb.drawing.pts = [pts[0], p];
      wbRepaint();
      wbLive();
    });

    const up = () => {
      if (!down) return;
      down = false;
      const s = S.wb.drawing;
      S.wb.drawing = null;
      if (!s) return;
      if (s.pts.length < 2 && s.tool !== 'text') s.pts.push([s.pts[0][0] + 0.001, s.pts[0][1] + 0.001]);
      S.wb.strokes.set(s.id, s);
      S.wb.order.push(s.id);
      C.sendAll({ kind: 'mt-wb', op: 'stroke', s });
      wbRepaint();
    };
    cv.addEventListener('pointerup', up);
    cv.addEventListener('pointercancel', up);
    cv.addEventListener('pointerleave', () => { if (down) up(); });

    window.addEventListener('resize', () => { if (S.wb.on) resizeCanvas(); });
  }

  // 绘制中途每 160ms 把当前笔画推一次，让对面看到"正在画"，而不是抬笔才出现
  function wbLive() {
    const now = Date.now();
    if (now - S.wb.lastLive < 160) return;
    S.wb.lastLive = now;
    const s = S.wb.drawing;
    if (!s) return;
    const pts = s.pts.length > 200 ? s.pts.slice(-200) : s.pts;
    C.sendAll({ kind: 'mt-wb', op: 'live', s: { id: s.id, tool: s.tool, color: s.color, w: s.w, pts, by: s.by } }, { noQueue: true });
  }

  function wbText(x, y) {
    const cv = canvas();
    const r = cv.getBoundingClientRect();
    const ta = document.createElement('textarea');
    ta.style.cssText = `position:fixed;left:${r.left + x * r.width}px;top:${r.top + y * r.height}px;
      transform:translateY(-6px);z-index:200;min-width:120px;min-height:30px;background:rgba(18,21,26,.96);
      color:${S.wb.color};border:1px solid rgba(226,86,63,.6);border-radius:6px;padding:3px 6px;
      font-size:${S.wb.width * 6 + 14}px;font-family:system-ui,sans-serif;outline:none;resize:none`;
    document.body.appendChild(ta);
    ta.focus();
    const commit = () => {
      const v = ta.value.trim();
      ta.remove();
      if (!v) return;
      const s = {
        id: uid(), tool: 'text', color: S.wb.color, w: S.wb.width,
        pts: [[x, y]], text: v, by: C.selfId, t: Date.now(),
      };
      S.wb.strokes.set(s.id, s);
      S.wb.order.push(s.id);
      C.sendAll({ kind: 'mt-wb', op: 'stroke', s });
      wbRepaint();
    };
    ta.addEventListener('blur', commit);
    ta.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); commit(); }
      if (e.key === 'Escape') { ta.value = ''; ta.blur(); }
    });
  }

  function wbUndoMine() {
    const mine = S.wb.order.filter((id) => (S.wb.strokes.get(id) || {}).by === C.selfId);
    const last = mine[mine.length - 1];
    if (!last) return toast('没有你画的笔迹了');
    S.wb.strokes.delete(last);
    S.wb.order = S.wb.order.filter((i) => i !== last);
    C.sendAll({ kind: 'mt-wb', op: 'del', id: last });
    wbRepaint();
  }

  function wbClear() {
    S.wb.strokes.clear();
    S.wb.order = [];
    C.sendAll({ kind: 'mt-wb', op: 'clear' });
    wbRepaint();
  }

  // 橡皮：点到哪条线就删哪条（取最近的）
  function wbHitTest(x, y) {
    let best = null, bestD = 0.022;
    S.wb.order.forEach((id) => {
      const s = S.wb.strokes.get(id);
      if (!s) return;
      for (let i = 1; i < s.pts.length; i++) {
        const d = segDist(x, y, s.pts[i - 1], s.pts[i]);
        if (d < bestD) { bestD = d; best = id; }
      }
      if (s.pts.length === 1) {
        const d = Math.hypot(x - s.pts[0][0], y - s.pts[0][1]);
        if (d < bestD) { bestD = d; best = id; }
      }
    });
    return best;
  }

  function segDist(px, py, a, b) {
    const ax = a[0], ay = a[1], bx = b[0], by = b[1];
    const dx = bx - ax, dy = by - ay;
    const len = dx * dx + dy * dy;
    let t = len ? ((px - ax) * dx + (py - ay) * dy) / len : 0;
    t = Math.max(0, Math.min(1, t));
    return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
  }

  let repaintPending = false;
  function wbRepaint() {
    if (repaintPending) return;
    repaintPending = true;
    requestAnimationFrame(() => {
      repaintPending = false;
      const cv = canvas();
      if (!cv) return;
      const ctx = cv.getContext('2d');
      const W = cv.clientWidth, H = cv.clientHeight;
      ctx.clearRect(0, 0, W, H);
      // 极淡的网格，方便画对齐线，不抢内容
      ctx.save();
      ctx.strokeStyle = 'rgba(255,255,255,.045)';
      ctx.lineWidth = 1;
      for (let x = 0; x < W; x += 48) { ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, H); ctx.stroke(); }
      for (let y = 0; y < H; y += 48) { ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(W, y); ctx.stroke(); }
      ctx.restore();
      S.wb.order.forEach((id) => {
        const s = S.wb.strokes.get(id);
        if (s) drawStroke(ctx, s, W, H);
      });
      if (S.wb.drawing) drawStroke(ctx, S.wb.drawing, W, H);
    });
  }

  function arrowHead(ctx, x1, y1, x2, y2, w) {
    const ang = Math.atan2(y2 - y1, x2 - x1);
    const len = 8 + w * 2;
    ctx.beginPath();
    ctx.moveTo(x2, y2);
    ctx.lineTo(x2 - len * Math.cos(ang - 0.42), y2 - len * Math.sin(ang - 0.42));
    ctx.moveTo(x2, y2);
    ctx.lineTo(x2 - len * Math.cos(ang + 0.42), y2 - len * Math.sin(ang + 0.42));
    ctx.stroke();
  }

  function drawStroke(ctx, s, W, H) {
    const pts = s.pts || [];
    if (!pts.length) return;
    ctx.save();
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.strokeStyle = s.color;
    ctx.fillStyle = s.color;
    ctx.lineWidth = s.w;

    if (s.tool === 'pen' || s.tool === 'hl') {
      ctx.globalAlpha = s.tool === 'hl' ? 0.32 : 1;
      if (s.tool === 'hl') ctx.lineWidth = s.w * 3;
      ctx.beginPath();
      ctx.moveTo(pts[0][0] * W, pts[0][1] * H);
      for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i][0] * W, pts[i][1] * H);
      if (pts.length === 1) { ctx.lineTo(pts[0][0] * W + 0.6, pts[0][1] * H + 0.6); }
      ctx.stroke();
    } else if (s.tool === 'line' || s.tool === 'arrow') {
      const a = pts[0], b = pts[pts.length - 1];
      ctx.beginPath();
      ctx.moveTo(a[0] * W, a[1] * H);
      ctx.lineTo(b[0] * W, b[1] * H);
      ctx.stroke();
      if (s.tool === 'arrow') arrowHead(ctx, a[0] * W, a[1] * H, b[0] * W, b[1] * H, s.w);
    } else if (s.tool === 'rect') {
      const a = pts[0], b = pts[pts.length - 1];
      ctx.strokeRect(a[0] * W, a[1] * H, (b[0] - a[0]) * W, (b[1] - a[1]) * H);
    } else if (s.tool === 'ellipse') {
      const a = pts[0], b = pts[pts.length - 1];
      ctx.beginPath();
      ctx.ellipse(
        ((a[0] + b[0]) / 2) * W, ((a[1] + b[1]) / 2) * H,
        Math.abs(b[0] - a[0]) / 2 * W, Math.abs(b[1] - a[1]) / 2 * H,
        0, 0, Math.PI * 2,
      );
      ctx.stroke();
    } else if (s.tool === 'text') {
      ctx.globalAlpha = 1;
      ctx.font = (s.w * 6 + 14) + 'px system-ui, -apple-system, sans-serif';
      ctx.textBaseline = 'middle';
      (s.text || '').split('\n').forEach((line, i) => {
        ctx.fillText(line, pts[0][0] * W, pts[0][1] * H + i * (s.w * 6 + 18));
      });
    }
    ctx.restore();
  }

  // ============================================================
  // 录制：把网格画面合成到 canvas，混音后录成 webm
  // ============================================================
  function pickMime() {
    const list = ['video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm', 'video/mp4'];
    for (const m of list) {
      if (window.MediaRecorder && MediaRecorder.isTypeSupported(m)) return m;
    }
    return '';
  }

  async function startRec() {
    if (S.rec.on) return;
    const mime = pickMime();
    if (!mime) return toast('这个浏览器不支持录制');

    const cv = document.createElement('canvas');
    cv.width = 1280; cv.height = 720;
    const ctx = cv.getContext('2d');
    S.rec.canvas = cv;
    S.rec.ctx = ctx;

    // 声音：本地麦 + 所有远端
    let dest = null, audio = null;
    try {
      audio = new (window.AudioContext || window.webkitAudioContext)();
      dest = audio.createMediaStreamDestination();
      const add = (stream) => {
        if (!stream || !stream.getAudioTracks().length) return;
        try {
          const src = audio.createMediaStreamSource(stream);
          src.connect(dest);
        } catch (e) { /* 某些流不允许直接接，跳过即可 */ }
      };
      add(C.localStream);
      document.querySelectorAll('#videoGrid .tile video').forEach((v) => add(v.srcObject));
      if (audio.state === 'suspended') await audio.resume();
    } catch (e) { dest = null; }

    S.rec.audio = audio;
    S.rec.dest = dest;
    S.rec.chunks = [];
    S.rec.frames = 0;

    recLoop();

    const vs = cv.captureStream(25);
    if (dest) dest.stream.getAudioTracks().forEach((t) => vs.addTrack(t));

    let rec;
    try {
      rec = new MediaRecorder(vs, { mimeType: mime, videoBitsPerSecond: 2500000 });
    } catch (e) {
      return toast('录制启动失败：' + e.message);
    }
    rec.ondataavailable = (e) => { if (e.data && e.data.size) S.rec.chunks.push(e.data); };
    rec.onstop = () => finishRec(mime);
    rec.start(1000);
    S.rec.rec = rec;
    S.rec.on = true;
    S.rec.startedAt = Date.now();
    S.rec.timer = setInterval(() => { if (tab === 'rec' && isSheetOpen()) render(); }, 1000);
    render();
    toast('开始录制');
  }

  function recLoop() {
    const cv = S.rec.canvas, ctx = S.rec.ctx;
    if (!cv || !ctx) return;
    const W = cv.width, H = cv.height;
    ctx.fillStyle = '#0d1015';
    ctx.fillRect(0, 0, W, H);

    const tiles = [...document.querySelectorAll('#videoGrid .tile')].filter((t) => !t.classList.contains('mt-group-hide'));
    const n = tiles.length || 1;
    const cols = n <= 1 ? 1 : n <= 4 ? 2 : n <= 9 ? 3 : 4;
    const rows = Math.ceil(n / cols);
    const cw = W / cols, ch = H / rows;

    tiles.forEach((t, i) => {
      const cx = (i % cols) * cw;
      const cy = Math.floor(i / cols) * ch;
      const v = t.querySelector('video');
      const label = (t.querySelector('.tile-label') || {}).textContent || '';
      const showing = v && v.videoWidth && t.dataset.cam === 'on';
      if (showing) {
        const ar = v.videoWidth / v.videoHeight;
        const tar = cw / ch;
        let dw = cw, dh = ch, dx = cx, dy = cy;
        if (ar > tar) { dh = cw / ar; dy = cy + (ch - dh) / 2; }
        else { dw = ch * ar; dx = cx + (cw - dw) / 2; }
        try { ctx.drawImage(v, dx, dy, dw, dh); } catch (e) {}
      } else {
        ctx.fillStyle = '#191d24';
        ctx.fillRect(cx + 2, cy + 2, cw - 4, ch - 4);
        ctx.fillStyle = '#5f6b7c';
        ctx.font = '600 42px system-ui, sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText((label || '?').trim().charAt(0).toUpperCase(), cx + cw / 2, cy + ch / 2);
      }
      // 名字条
      ctx.font = '600 20px system-ui, sans-serif';
      ctx.textAlign = 'left';
      ctx.textBaseline = 'alphabetic';
      const tw = ctx.measureText(label).width;
      ctx.fillStyle = 'rgba(0,0,0,.55)';
      ctx.fillRect(cx + 12, cy + ch - 44, tw + 20, 30);
      ctx.fillStyle = '#e8eef7';
      ctx.fillText(label, cx + 22, cy + ch - 22);
    });

    // 左上角台标
    ctx.fillStyle = 'rgba(255,255,255,.45)';
    ctx.font = '500 16px system-ui, sans-serif';
    ctx.textAlign = 'left';
    ctx.fillText('SecureSpace · ' + C.room, 18, 30);

    S.rec.raf = requestAnimationFrame(recLoop);
  }

  function stopRec() {
    if (!S.rec.on) return;
    try { S.rec.rec.stop(); } catch (e) {}
    S.rec.on = false;
    cancelAnimationFrame(S.rec.raf);
    S.rec.raf = 0;
    clearInterval(S.rec.timer);
    if (S.rec.audio) { try { S.rec.audio.close(); } catch (e) {} }
    S.rec.audio = null;
    toast('正在整理文件');
  }

  function finishRec(mime) {
    const blob = new Blob(S.rec.chunks, { type: mime.split(';')[0] });
    S.rec.chunks = [];
    const ext = mime.indexOf('mp4') >= 0 ? 'mp4' : 'webm';
    const name = '会议录制-' + C.room + '-' + stamp() + '.' + ext;
    download(blob, name);
    S.rec.on = false;
    if (isSheetOpen()) render();
    toast('录制已保存 · ' + (blob.size / 1048576).toFixed(1) + ' MB');
  }

  function stamp() {
    const d = new Date();
    const p = (n) => String(n).padStart(2, '0');
    return d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + '-' + p(d.getHours()) + p(d.getMinutes());
  }

  function download(blob, name) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = name;
    document.body.appendChild(a);
    a.click();
    setTimeout(() => { a.remove(); URL.revokeObjectURL(url); }, 4000);
  }

  // ============================================================
  // 收到的 P2P 消息
  // ============================================================
  function onPeerMessage(id, msg) {
    if (!msg || typeof msg.kind !== 'string' || msg.kind.indexOf('mt-') !== 0) return false;
    switch (msg.kind) {
      case 'mt-poll':
        addPoll(msg.p);
        break;
      case 'mt-vote': {
        const p = S.polls.get(msg.id);
        if (p && !p.closed) {
          if (msg.ch && msg.ch.length) p.votes.set(msg.from || id, msg.ch);
          else p.votes.delete(msg.from || id);
          if (tab === 'vote' && isSheetOpen()) render();
        }
        break;
      }
      case 'mt-poll-close': {
        const p = S.polls.get(msg.id);
        if (p) { p.closed = true; if (tab === 'vote' && isSheetOpen()) render(); }
        break;
      }
      case 'mt-qa':
        addQA(msg.q);
        break;
      case 'mt-qa-up': {
        const x = S.qa.get(msg.id);
        if (x) {
          const who = msg.from || id;
          if (x.ups.has(who)) x.ups.delete(who); else x.ups.add(who);
          if (tab === 'qa' && isSheetOpen()) render();
        }
        break;
      }
      case 'mt-qa-ans': {
        const x = S.qa.get(msg.id);
        if (x) { x.answered = !!msg.on; if (tab === 'qa' && isSheetOpen()) render(); }
        break;
      }
      case 'mt-wb':
        onWb(msg, id);
        break;
      default:
        return false;
    }
    return true;
  }

  function onWb(msg, from) {
    const op = msg.op;
    if (op === 'hello') {
      // 有人刚打开白板：把现有笔迹给他
      const all = S.wb.order.map((id) => S.wb.strokes.get(id)).filter(Boolean);
      if (all.length && C) C.send(from, { kind: 'mt-wb', op: 'state', strokes: all });
      return;
    }
    if (op === 'state') {
      (msg.strokes || []).forEach((s) => {
        if (!s || !s.id || S.wb.strokes.has(s.id)) return;
        S.wb.strokes.set(s.id, s);
        S.wb.order.push(s.id);
      });
      wbRepaint();
      return;
    }
    if (op === 'stroke') {
      const s = msg.s;
      if (!s || !s.id) return;
      // 定稿到了，把绘制途中那版临时笔画清掉，否则会重影
      S.wb.strokes.delete('live:' + s.id);
      S.wb.order = S.wb.order.filter((i) => i !== 'live:' + s.id);
      S.wb.strokes.set(s.id, s);
      if (S.wb.order.indexOf(s.id) < 0) S.wb.order.push(s.id);
      wbRepaint();
      return;
    }
    if (op === 'live') {
      const s = msg.s;
      if (!s || !s.id) return;
      // 实时笔画不进 order，等定稿的 stroke 到了才落库
      if (!S.wb.strokes.has(s.id)) {
        S.wb.strokes.set('live:' + s.id, s);
        if (S.wb.order.indexOf('live:' + s.id) < 0) S.wb.order.push('live:' + s.id);
        wbRepaint();
      } else {
        S.wb.strokes.set('live:' + s.id, s);
        wbRepaint();
      }
      return;
    }
    if (op === 'del') {
      S.wb.strokes.delete(msg.id);
      S.wb.strokes.delete('live:' + msg.id);
      S.wb.order = S.wb.order.filter((i) => i !== msg.id && i !== 'live:' + msg.id);
      wbRepaint();
      return;
    }
    if (op === 'clear') {
      S.wb.strokes.clear();
      S.wb.order = [];
      wbRepaint();
    }
  }

  // ============================================================
  // 收到的服务端消息
  // ============================================================
  function onServerMessage(msg) {
    if (!msg || !msg.type) return false;
    if (msg.type === 'hand-state') {
      S.hands = msg.hands || [];
      if (tab === 'hand' && isSheetOpen()) render(); else paintBadge();
      return true;
    }
    if (msg.type === 'breakout-state') {
      S.bko = {
        open: !!msg.open,
        endsAt: msg.endsAt || 0,
        groups: msg.groups || [],
        myGid: msg.myGid || null,
        myName: msg.myName || '',
      };
      applyBreakoutUI();
      if (tab === 'bko' && isSheetOpen()) render();
      return true;
    }
    return false;
  }

  // 分组时把不在同一组的人藏起来并静音，回来再放出来。
  // 注意：这是「逻辑分组」，所有连接仍是同一条，只是不看不听其他人。
  // 真正把媒体也隔离需要重协商，这一版没做。
  function applyBreakoutUI() {
    const b = S.bko;
    const ban = document.getElementById('mtBanner');
    const on = b.open && b.myGid;
    if (on) {
      document.querySelectorAll('#videoGrid .tile').forEach((t) => {
        const pid = t.id === 'tile-local' ? C.selfId : t.id.replace('tile-', '');
        const g = b.groups.find((x) => x.gid === b.myGid);
        const mine = pid === C.selfId || !!(g && (g.ids || []).indexOf(pid) >= 0);
        t.classList.toggle('mt-group-hide', !mine);
        const v = t.querySelector('video');
        if (v) {
          if (!mine) { v.dataset.wasMuted = v.muted ? '1' : '0'; v.muted = true; }
          else if (v.dataset.wasMuted !== undefined) { v.muted = v.dataset.wasMuted === '1'; delete v.dataset.wasMuted; }
        }
      });
      if (ban) {
        const left = Math.max(0, Math.round((b.endsAt - Date.now()) / 1000));
        ban.innerHTML = `分组讨论中 · 你在 <b>${esc(b.myName || '')}</b>` +
          `<span style="opacity:.7;font-variant-numeric:tabular-nums">${fmt(left)}</span>` +
          `<button class="go" id="mtBanBack">看分组</button>`;
        ban.classList.add('show');
        const back = document.getElementById('mtBanBack');
        if (back) back.addEventListener('click', () => openSheet('bko'));
        clearInterval(S.bkoTimer);
        S.bkoTimer = setInterval(() => {
          const l = Math.max(0, Math.round((S.bko.endsAt - Date.now()) / 1000));
          const node = document.querySelector('#mtBanner span');
          if (node) node.textContent = fmt(l);
          if (l <= 0) { clearInterval(S.bkoTimer); }
        }, 1000);
      }
    } else {
      document.querySelectorAll('#videoGrid .tile').forEach((t) => {
        t.classList.remove('mt-group-hide');
        const v = t.querySelector('video');
        if (v && v.dataset.wasMuted !== undefined) { v.muted = v.dataset.wasMuted === '1'; delete v.dataset.wasMuted; }
      });
      if (ban) { ban.classList.remove('show'); ban.innerHTML = ''; }
      clearInterval(S.bkoTimer);
      S.bkoTimer = 0;
    }
  }

  function peerName(pid) {
    const p = C.peers.get(pid);
    return p ? p.name : '';
  }

  function onHostCmd(m) {
    if (!m) return;
    if (m.action === 'breakout-open') {
      toast('主持人开启了分组讨论');
    } else if (m.action === 'breakout-close') {
      toast('分组讨论结束，已回主会场');
    }
  }

  // ============================================================
  // 生命周期
  // ============================================================
  function init(ctx) {
    C = ctx;
    injectCSS();
    buildUI();
    paintBadge();
  }

  function destroy() {
    S.polls.clear();
    S.qa.clear();
    S.hands = [];
    S.bko = { open: false, endsAt: 0, groups: [], myGid: null, myName: '' };
    S.wb.strokes.clear();
    S.wb.order = [];
    S.wb.on = false;
    S.note = '';
    if (S.rec.on) stopRec();
    closeSheet();
    closeBoard();
    applyBreakoutUI();
    paintBadge();
  }

  // 白板入口：面板里没有单独的 tab，用一个悬浮的「白板」按钮触发，
  // 同时暴露到 window 上，方便别处调用
  function openWhiteboard() {
    openBoard();
  }

  window.MeetTools = {
    init, destroy, onPeerMessage, onServerMessage, onHostCmd,
    openSheet, openDrawer, closeDrawer, openBoard: openWhiteboard, buildNote,
    _state: S,
  };
})();

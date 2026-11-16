/* 播放器：MP3 直连优先；HLS 仅在该台被选中时才动态加载 hls.js。
   启动阶段不创建 audio src、不发任何网络请求 —— 这是启动快的硬约束。

   弱网自愈（三项，缺一不可）：
   1) 事件层：waiting / stalled / ended / error / play() 拒绝 都汇入 fail() 重连；
   2) 看门狗：playing 状态下 currentTime 8 秒不前进即判定假死，主动重连；
   3) 长断网：3 次快速退避用完不放弃，转 20 秒持续重试；online 事件立刻提前唤醒。
   波形是纯装饰 JS，不接 AnalyserNode —— 跨域流拿不到频谱，接了只会全 0。 */
(function () {
  "use strict";

  const audio = new Audio();
  audio.preload = "none";
  // 刻意不设 crossOrigin：直连流不需要 CORS，设了反而会触发预检被拒。

  const listeners = {};
  const DELAYS = [900, 2200, 5000];       // 短断网：快速退避重连
  const STALL_MS = 8000;                  // currentTime 停滞判定阈值
  const CONNECT_TIMEOUT_MS = 9000;        // 连接 / 缓冲超时
  const KEEPALIVE_MS = 20000;             // 长断网：低频持续重试
  const WATCHDOG_MS = 2000;               // 看门狗采样间隔

  let current = null;
  let proxyBase = "";          // 本地流代理前缀；由 app.js 注入，浏览器预览时为空则直连
  let trackTitle = "";
  let state = "idle";          // idle | connecting | playing | buffering | paused | error
  let volume = 42;
  let muted = false;
  let retry = 0;
  let retryTimer = null;
  let stallTimer = null;
  let keepAliveTimer = null;
  let watchdogTimer = null;
  let hls = null;
  let token = 0;               // 切台后让旧的异步回调失效，防止串台

  // 播放进度健康度：at = 最后一次「确实在往前走」的时刻
  const health = { at: 0, time: -1, buf: -1 };
  let reconnects = 0;
  let lastReason = "";
  // pause() 的 pause 事件是异步排队派发的；重连 teardown 时先压住它，
  // 否则它会在 start() 发出 connecting 之后到达，把状态错误地改回 paused。
  let suppressPause = false;

  function emit(next, detail) {
    state = next;
    (listeners.state || []).forEach(function (fn) { fn(next, detail || null); });
  }
  function on(evt, fn) { (listeners[evt] || (listeners[evt] = [])).push(fn); }
  function clearTimers() {
    clearTimeout(retryTimer); clearTimeout(stallTimer); clearTimeout(keepAliveTimer);
    retryTimer = stallTimer = keepAliveTimer = null;
  }
  function resetHealth() {
    health.at = Date.now();
    try { health.time = audio.currentTime; } catch (_) { health.time = -1; }
    health.buf = -1;
  }
  function armStall() {
    // 只在没有待触发的超时时起步：网络抖动会反复发 waiting，
    // 若每次都重置计时器，缓冲状态就能被无限续命，永远等不到重连。
    if (stallTimer) return;
    stallTimer = setTimeout(function () {
      stallTimer = null;
      if (state === "buffering" || state === "connecting") fail("连接超时");
    }, CONNECT_TIMEOUT_MS);
  }
  function teardown() {
    clearTimers();
    state = "idle";
    if (hls) { try { hls.destroy(); } catch (_) {} hls = null; }
    suppressPause = true;
    try {
      audio.pause();
      audio.removeAttribute("src");
    } catch (_) {}
    setTimeout(function () { suppressPause = false; }, 0);
  }

  /* 统一的失败入口：短断网快速退避；用完仍然失败也不放弃，转入低频长重试。
     只有用户主动暂停 / 切台 / 停止才会取消，网络恢复时由 online 事件提前唤醒。 */
  function fail(msg) {
    if (!current) return;
    lastReason = msg || "流中断";
    reconnects++;
    clearTimers();
    if (retry < DELAYS.length) {
      const wait = DELAYS[retry++];
      const my = token;
      emit("buffering", "重连 " + retry + "/" + DELAYS.length + " · " + lastReason);
      retryTimer = setTimeout(function () {
        if (my === token) start(current, true);
      }, wait);
      return;
    }
    // 三次都没连上：界面给明确报错，但后台继续等网络回来，避免「网络好了声音还是停着」
    emit("error", "连接不可用 · 等待网络恢复自动重试");
    const my = token;
    keepAliveTimer = setTimeout(function () {
      if (my === token && current) { retry = 0; start(current, true); }
    }, KEEPALIVE_MS);
  }
  function setTrack(title) {
    trackTitle = title || "";
    (listeners["track"] || []).forEach(function (fn) { fn(trackTitle); });
  }

  function playRejected(err) {
    if (err && err.name === "NotAllowedError") {
      emit("paused", "需要点击播放后才允许发声");
      return;
    }
    fail("无法播放该流");
  }

  /* 把原始流地址包装成本地代理地址。代理不可用时（浏览器预览 / 尚未就绪）直连原地址。
     编码用 encodeURIComponent：地址里的 ? & / 全部转义，Rust 端 percent_decode 还原。 */
  function streamUrl(station) {
    if (!proxyBase) return station.url;
    const route = station.kind === "hls" ? "/hls/" : "/s/";
    return proxyBase + route + encodeURIComponent(station.url);
  }

  // hls.js 是 UMD，用动态 script 注入，不进首屏、不进主包执行路径。
  // 相对路径按文档 baseURI 解析，在 tauri:// / http://tauri.localhost 下同样指向打包资源。
  function loadHls() {
    if (window.Hls) return Promise.resolve(window.Hls);
    return new Promise(function (ok, no) {
      const s = document.createElement("script");
      s.src = new URL("vendor/hls.min.js", document.baseURI).href;
      s.onload = function () { window.Hls ? ok(window.Hls) : no(new Error("hls.js 加载异常")); };
      s.onerror = function () { no(new Error("hls.js 加载失败")); };
      document.head.appendChild(s);
    });
  }

  async function start(station, isRetry) {
    const my = token;
    teardown();
    if (!station) return;
    setTrack("");   // 切台先清掉上一首的曲目名，避免串台显示
    audio.volume = muted ? 0 : volume / 100;
    emit("connecting", isRetry ? "正在重连" : "正在连接");
    resetHealth();
    armStall();

    if (station.kind === "hls") {
      let Hls;
      try { Hls = await loadHls(); }
      catch (_) { if (my === token) fail("HLS 解码库加载失败"); return; }
      if (my !== token) return;
      if (!Hls.isSupported()) { fail("当前环境不支持 HLS"); return; }
      hls = new Hls({ enableWorker: true, lowLatencyMode: false, maxBufferLength: 10 });
      hls.loadSource(streamUrl(station));
      hls.attachMedia(audio);
      hls.on(Hls.Events.MANIFEST_PARSED, function () {
        if (my !== token) return;
        const p = audio.play();
        if (p && p.catch) p.catch(function (e) { if (my === token) playRejected(e); });
      });
      hls.on(Hls.Events.ERROR, function (_e, d) {
        // 央广等官方源带 CORS 白名单，在 WebView2 里多表现为 fatal networkError。
        if (my === token && d && d.fatal) fail("HLS 源不可达（多为跨域限制）");
      });
      return;
    }

    audio.src = streamUrl(station);   // 经本地代理；原始地址全部绝对 http(s)
    const p = audio.play();
    if (p && p.catch) p.catch(function (e) { if (my === token) playRejected(e); });
  }

  /* ---------- 看门狗：只在 playing 状态生效，8 秒没有前进就重连 ---------- */
  function noteProgress() {
    let t;
    try { t = audio.currentTime; } catch (_) { t = NaN; }
    if (isFinite(t) && t >= 0) {
      if (t > health.time + 0.05) { health.time = t; health.at = Date.now(); }
      return;
    }
    // 极少数直播流 currentTime 不可用：退而用 buffered 末端是否增长判断数据还在来
    try {
      const b = audio.buffered;
      const end = b && b.length ? b.end(b.length - 1) : -1;
      if (isFinite(end) && end > health.buf + 0.05) { health.buf = end; health.at = Date.now(); }
    } catch (_) {}
  }
  function startWatchdog() {
    if (watchdogTimer) return;
    watchdogTimer = setInterval(function () {
      if (state !== "playing") return;
      if (Date.now() - health.at > STALL_MS) fail("播放停滞 " + (STALL_MS / 1000) + "s");
    }, WATCHDOG_MS);
  }

  /* ---------- 媒体事件：所有「卡住」的路径最终都要汇入 fail() ---------- */
  audio.addEventListener("playing", function () {
    clearTimers();             // 流自己恢复了，取消待触发的重连，别打断刚连通的播放
    retry = 0;
    resetHealth();
    emit("playing");
  });
  audio.addEventListener("timeupdate", noteProgress);
  audio.addEventListener("progress", noteProgress);
  audio.addEventListener("waiting", function () {
    if (state === "playing" || state === "connecting" || state === "buffering") {
      if (state !== "buffering") emit("buffering", "等待数据");
      armStall();
    }
  });
  audio.addEventListener("stalled", function () {
    // 旧实现这里只改状态不设定时器，会永久停在「缓冲中」——必须重新武装超时
    if (state === "playing" || state === "buffering") {
      if (state !== "buffering") emit("buffering", "数据中断");
      armStall();
    }
  });
  audio.addEventListener("ended", function () {
    // 直播流断线常误触发 ended，不能当成「播完了」，要重连
    if (state === "playing" || state === "buffering" || state === "connecting") fail("直播流中断");
  });
  audio.addEventListener("pause", function () {
    if (!suppressPause && state !== "idle" && state !== "error" && state !== "connecting") emit("paused");
  });
  audio.addEventListener("error", function () {
    if (current && state !== "idle" && state !== "paused" && state !== "error") fail("音频解码/网络错误");
  });

  // 网络恢复：不用等 20 秒低频定时器，立刻再试一次
  window.addEventListener("online", function () {
    if (current && state === "error") {
      clearTimeout(keepAliveTimer); keepAliveTimer = null;
      retry = 0;
      start(current, true);
    }
  });

  window.RadioPlayer = {
    on: on,
    get state() { return state; },
    get station() { return current; },
    // 真实可缓冲的秒数（audio.buffered），供状态栏显示，不编造数值
    get bufferedAhead() {
      try {
        const b = audio.buffered;
        if (!b || !b.length) return 0;
        return Math.max(0, Math.round(b.end(b.length - 1) - (audio.currentTime || 0)));
      } catch (_) { return 0; }
    },
    get diagnostics() { return { reconnects: reconnects, lastReason: lastReason, stallMs: STALL_MS }; },
    get trackTitle() { return trackTitle; },
    setProxyBase: function (base) { proxyBase = base || ""; },
    setTrack: setTrack,
    play: function (station) {
      token++;
      current = station;
      retry = 0;
      reconnects = 0;
      lastReason = "";
      startWatchdog();
      start(station, false);
    },
    pause: function () { clearTimers(); audio.pause(); emit("paused"); },
    resume: function () {
      if (current && (audio.src || hls)) {
        const p = audio.play();
        if (p && p.catch) p.catch(playRejected);
        return true;
      }
      if (current) { startWatchdog(); start(current, false); return true; }
      return false;
    },
    stop: function () { token++; teardown(); current = null; emit("idle"); },
    setVolume: function (v) {
      volume = Math.max(0, Math.min(100, v));
      audio.volume = muted ? 0 : volume / 100;
    },
    setMuted: function (m) {
      muted = !!m;
      audio.volume = muted ? 0 : volume / 100;
    }
  };
})();

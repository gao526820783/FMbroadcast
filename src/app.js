/* UI 层。首屏 DOM 全部静态写在 index.html，本文件只同步文本与状态，不构建首屏节点。
   三个 defer 脚本按 stations.js -> player.js -> app.js 顺序执行。
   语义约定：界面上每个数字/状态都必须有对应的真实含义，不出现「信号」「MHz」「已锁定」这类模拟收音机残留。 */
(function () {
  "use strict";

  /* WebView2 默认右键菜单是浏览器菜单（后退 / 重新加载 / 检查），与本应用无关，全局屏蔽。
     捕获阶段拦截，覆盖主窗、迷你小窗与后续动态渲染的频道列表；
     输入框的键盘编辑（Ctrl+C / Ctrl+V / Ctrl+X / Ctrl+A）走浏览器默认行为，不受影响。 */
  document.addEventListener("contextmenu", function (e) { e.preventDefault(); }, true);

  const $ = function (id) { return document.getElementById(id); };
  const core = window.__TAURI__ && window.__TAURI__.core;
  const invoke = core ? core.invoke.bind(core) : null;
  if (invoke) document.body.classList.add("app");   // 窗口此刻仍隐藏，样式切换不可见

  const P = window.RadioPlayer;
  const STATIONS = (window.RADIO_STATIONS || []).slice();
  const FEATURED = STATIONS.filter(function (s) { return s.featured; });
  const DIAL_MAX = Math.max(1, FEATURED.length - 1);
  // 数据里的 cat 是中文标签，tab 用英文语义键；地方台另按 tag 聚合，避免淹没在 191 个音乐台里
  const CAT_MAP = { news: "资讯", music: "音乐", quyi: "曲艺" };

  /* ---------- 本地持久化：无账号、不上传 ---------- */
  const LS = {
    fav: "deskradio.favs", custom: "deskradio.custom",
    last: "deskradio.last", recent: "deskradio.recent",
    vol: "deskradio.vol", listen: "deskradio.listen"
  };
  function loadJSON(k, d) {
    try { const v = JSON.parse(localStorage.getItem(k)); return v === null ? d : v; }
    catch (_) { return d; }
  }
  function saveJSON(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (_) {} }
  function loadNum(k, d) {
    try { const v = parseFloat(localStorage.getItem(k)); return isFinite(v) ? v : d; }
    catch (_) { return d; }
  }
  function saveNum(k, v) { try { localStorage.setItem(k, String(v)); } catch (_) {} }
  function todayKey() {
    const d = new Date();
    return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0");
  }
  function esc(t) {
    return String(t).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }
  const listenKey = LS.listen + "." + todayKey();

  const savedFav = loadJSON(LS.fav, null);
  const favSet = new Set(savedFav === null ? FEATURED.map(function (s) { return s.id; }) : savedFav);
  STATIONS.forEach(function (s) { s.fav = favSet.has(s.id); });
  loadJSON(LS.custom, []).forEach(function (c) {
    STATIONS.push({
      id: c.id, name: c.name, url: c.url, group: "自定义", cat: c.cat || "音乐",
      kind: c.kind, https: /^https:/.test(c.url), featured: false,
      tag: "自定义", fav: favSet.has(c.id), custom: true
    });
  });

  function indexById(id) {
    if (id === null || id === undefined) return -1;
    return STATIONS.findIndex(function (s) { return String(s.id) === String(id); });
  }
  const savedLast = loadJSON(LS.last, null);
  let startIndex = STATIONS.findIndex(function (s) { return s.featured && s.name === "中国之声"; });
  const remembered = indexById(savedLast);
  if (remembered >= 0) startIndex = remembered;   // 打开就回到昨天的台，但不自动连流
  const savedVol = Math.max(0, Math.min(100, Math.round(loadNum(LS.vol, 42))));

  const state = {
    current: startIndex < 0 ? 0 : startIndex,
    muted: savedVol === 0, vol: savedVol, prevVol: savedVol || 42,
    cat: "all", query: "", mini: false, hidden: false,
    listen: Math.max(0, Math.round(loadNum(listenKey, 0))),
    timerMin: 0, timerLeft: 0,
    recent: loadJSON(LS.recent, [])
  };
  let listBuilt = false;
  let toastTimer = null;
  let ticks = 0;
  let waveTimer = null;

  const bars = Array.prototype.slice.call($("wave").children);
  const list = $("stationList");
  const nodes = Array.prototype.slice.call($("dialNodes").children);

  function fmt(sec) {
    const h = Math.floor(sec / 3600), m = Math.floor(sec % 3600 / 60), s = Math.floor(sec % 60);
    return [h, m, s].map(function (v) { return String(v).padStart(2, "0"); }).join(":");
  }
  function toast(msg) {
    const el = $("toast");
    el.textContent = msg; el.classList.add("show");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { el.classList.remove("show"); }, 2100);
  }
  function pad2(n) { return String(n).padStart(2, "0"); }
  function slotPos(k) { return (4 + 92 * k / DIAL_MAX).toFixed(2) + "%"; }
  function nearestK(v) { return Math.max(0, Math.min(DIAL_MAX, Math.round(+v || 0))); }
  function playGlyph(playing) {
    return playing
      ? '<path d="M8 5h3v14H8zM13 5h3v14h-3z"/>'
      : '<path d="M7 4l13 8-13 8z"/>';
  }
  function miniGlyph(playing) {
    return '<svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor">' + playGlyph(playing) + "</svg>";
  }
  function updatePlayIcon(playing) {
    $("playIcon").innerHTML = playGlyph(playing);
    $("miniPlay").innerHTML = miniGlyph(playing);
  }

  /* 码率从流地址里读，读不到就明说「未标注」，绝不编一个数字出来 */
  function bitrateLabel(s) {
    if (s.kind === "hls") return "HLS · 自适应码率";
    const m = /(\d+)k\.mp3/i.exec(s.url);
    return (m ? m[1] + " kbps" : "码率未标注") + " · " + (s.https ? "HTTPS" : "HTTP");
  }

  /* ---------- 波形：静态 44 根，这里是「输出指示」，不冒充实测电平 ---------- */
  function drawWave() {
    if (P.state !== "playing") {
      bars.forEach(function (b) { b.style.height = "3px"; b.classList.remove("hot"); });
      return;
    }
    const t = Date.now() / 220;
    bars.forEach(function (b, i) {
      const env = .4 + .6 * Math.abs(Math.sin(i / 8 + t * .4));
      const h = 3 + (6 + 24 * Math.abs(Math.sin(t + i * .34)) * Math.abs(Math.cos(t * .6 + i * .15)))
        * env * (.45 + state.vol / 170);
      b.style.height = Math.min(28, h).toFixed(1) + "px";
      b.classList.toggle("hot", h > 20);
    });
  }

  /* 窗口隐藏到托盘时停掉 140ms 波形动画与 DOM 刷新；音频和播放器守护照常运行。
     WebView2 在 OS 窗口隐藏时不一定触发 document.visibilitychange，所以用 Rust 事件。 */
  function startWaveTimer() { if (!waveTimer) waveTimer = setInterval(drawWave, 140); }
  function stopWaveTimer() {
    clearInterval(waveTimer); waveTimer = null;
    bars.forEach(function (b) { b.style.height = "3px"; b.classList.remove("hot"); });
  }
  function setHidden(v) {
    state.hidden = !!v;
    if (state.hidden) stopWaveTimer(); else startWaveTimer();
  }

  /* ---------- 频道列表：切到「频道」视图才生成，首屏零开销 ---------- */
  function renderList() {
    listBuilt = true;
    const q = state.query.trim().toLowerCase();
    const rows = [];
    STATIONS.forEach(function (s, i) {
      const catOk = state.cat === "all" ? true
        : state.cat === "fav" ? !!s.fav
        : state.cat === "local" ? (s.tag === "地方电台" || s.tag === "地方")
        : s.cat === CAT_MAP[state.cat];
      const qOk = !q || s.name.toLowerCase().indexOf(q) >= 0
        || s.url.toLowerCase().indexOf(q) >= 0 || s.tag.toLowerCase().indexOf(q) >= 0;
      if (catOk && qOk) rows.push({ s: s, i: i });
    });
    const shown = rows.slice(0, 120);
    list.innerHTML = shown.map(function (r) {
      const s = r.s;
      const k = FEATURED.indexOf(s);
      const badge = k >= 0 ? "P" + pad2(k + 1) : (s.kind === "hls" ? "HLS" : "NET");
      return '<li class="st-row' + (r.i === state.current ? " active" : "") + '" data-i="' + r.i + '">' +
        '<span class="st-freq">' + badge + "</span>" +
        '<span class="st-info"><b>' + esc(s.name) + "</b><small>" + esc(s.tag) + " · " +
        (s.kind === "hls" ? "需解码库" : (s.https ? "HTTPS 直连" : "HTTP 直连")) + "</small></span>" +
        '<span class="st-tag">' + esc(s.cat) + "</span>" +
        '<button class="st-fav ' + (s.fav ? "on" : "") + '" data-fav="' + esc(s.id) + '">' +
        (s.fav ? "★" : "☆") + "</button></li>";
    }).join("") || '<div class="empty">没有匹配的频道</div>';
    if (rows.length > shown.length) {
      list.insertAdjacentHTML("beforeend",
        '<div class="empty">还有 ' + (rows.length - shown.length) + " 个，输入关键词缩小范围</div>");
    }
    $("stCount").textContent = FEATURED.length + " 常用 / " + STATIONS.length + " 频道 / " +
      STATIONS.filter(function (s) { return s.fav; }).length + " 收藏";
  }

  /* ---------- 最近收听：记住上次频道，一键续上 ---------- */
  function remember(station) {
    if (!station) return;
    const id = String(station.id);
    state.recent = [station.id].concat(state.recent.filter(function (x) { return String(x) !== id; })).slice(0, 4);
    saveJSON(LS.recent, state.recent);
    saveJSON(LS.last, station.id);
    renderRecent();
  }
  function renderRecent() {
    const items = state.recent.map(indexById).filter(function (i) { return i >= 0; }).slice(0, 3);
    $("recentChips").innerHTML = items.length
      ? items.map(function (i) {
        const s = STATIONS[i];
        return '<button class="recent-chip" data-id="' + esc(s.id) + '" title="' + esc(s.name) + '">' + esc(s.name) + "</button>";
      }).join("")
      : '<span class="recent-empty">播放后自动记住</span>';
    $("resumeBtn").disabled = items.length === 0;
  }
  function resumeLast() {
    const k = indexById(loadJSON(LS.last, null));
    if (k < 0) return;
    if (k !== state.current) {
      state.current = k;
      renderNow();
      P.play(STATIONS[k]);           // 必须重连，不能 resume 旧流
    } else if (P.state !== "playing" && P.state !== "connecting" && P.state !== "buffering") {
      togglePlay();
    }
    toast("继续收听 " + STATIONS[k].name);
  }

  /* ---------- 当前台信息 ---------- */
  function miniLabel() {
    const k = FEATURED.indexOf(STATIONS[state.current]);
    return k >= 0 ? "常用台 " + pad2(k + 1) : "列表频道";
  }
  function updateMiniStatus(short) {
    $("miniStatus").textContent = miniLabel() + " · " + short;
  }
  function renderNow() {
    const s = STATIONS[state.current];
    const k = FEATURED.indexOf(s);
    $("nowName").textContent = s.name;
    $("nowSub").textContent = s.tag + " · " + s.cat + " · " + (s.custom ? "自定义流" : "网络直播流");
    $("bandInfo").textContent = s.kind === "hls" ? "网络直播流 · HLS" : "网络直播流 · MP3";
    $("slotNum").textContent = k >= 0 ? pad2(k + 1) : "—";
    $("slotUnit").textContent = k >= 0 ? "/ " + FEATURED.length + " 常用台" : "列表频道";
    $("slotTag").textContent = s.kind === "hls" ? "HLS 自适应" : (s.https ? "HTTPS 直连" : "HTTP 直连");
    $("streamInfo").textContent = bitrateLabel(s);
    $("miniName").textContent = s.name;
    updateMiniStatus($("statusText").textContent);

    nodes.forEach(function (n, i) { n.classList.toggle("on", i === k); });
    if (k >= 0) {
      const pos = slotPos(k);
      $("dialNeedle").style.display = "";
      $("dialNeedle").style.left = pos;
      $("dialFill").style.width = pos;
      $("dialRange").value = k;
    } else {
      $("dialNeedle").style.display = "none";
      $("dialFill").style.width = "0%";
    }

    $("volRange").value = state.vol;
    $("volRange").style.setProperty("--fill", state.vol + "%");
    $("volNum").textContent = state.vol + "%";
    $("miniVol").value = state.vol;
    $("miniVol").style.setProperty("--fill", state.vol + "%");
    $("miniVolNum").textContent = state.vol + "%";
    $("muteBtn").classList.toggle("on", state.muted || state.vol === 0);
    $("listenTime").textContent = fmt(state.listen);
    if (listBuilt) renderList();
  }

  /* ---------- 播放器状态 -> 说真话的状态文案 ---------- */
  const LABEL = {
    idle: ["待机", "流未连接 · 点击播放", "off"],
    connecting: ["连接中", "正在连接直播流…", "warn"],
    playing: ["直播中", "直播中 · 流已连通", "ok"],
    buffering: ["缓冲中", "缓冲中…", "warn"],
    paused: ["已暂停", "已暂停 · 点击播放继续", "off"],
    error: ["播放失败", "播放失败 · 换个台试试", "err"]
  };
  /* 本地代理解析出的 ICY 曲目名：只有真实 StreamTitle 才显示，切台由 player 清空 */
  function syncMedia() {
    if (!invoke) return;
    const s = STATIONS[state.current];
    const playing = P.state === "playing";
    // 有真实曲目名就显示「台名 - 曲目」，否则显示台名；不编造艺术家
    const title = P.trackTitle ? (s.name + " · " + P.trackTitle) : s.name;
    invoke("update_media", { title: title, artist: "网络广播", playing: playing })
      .catch(function () {});
  }
  function renderTrack(title) {
    const el = $("nowTrack");
    if (title) { $("trackTitle").textContent = title; el.classList.add("show"); }
    else { $("trackTitle").textContent = ""; el.classList.remove("show"); }
    syncMedia();
  }
  P.on("track", renderTrack);

  P.on("state", function (st, detail) {
    const t = LABEL[st] || LABEL.idle;
    $("statusText").textContent = t[0];
    $("statusPill").classList.toggle("paused", st === "idle" || st === "paused" || st === "error");
    $("sbState").textContent = st === "error" && detail ? detail
      : (detail && (st === "connecting" || st === "buffering") ? t[1] + " · " + detail : t[1]);
    $("sbDot").className = t[2];
    const diag = P.diagnostics || { stallMs: 8000, reconnects: 0 };
    $("netInfo").textContent = "连接守护：停滞 " + (diag.stallMs / 1000) +
      "s 重连 · 断网持续重试 · 累计 " + diag.reconnects + " 次";
    $("waveState").textContent = st === "playing" ? "播放中"
      : (st === "buffering" || st === "connecting" ? "等待数据" : "未播放");
    updateMiniStatus(t[0]);
    updatePlayIcon(st === "playing" || st === "connecting" || st === "buffering");
    drawWave();
    syncMedia();
    if (st === "connecting" && P.station) remember(P.station);
    if (st === "error") toast(detail || "该流当前不可用，换个台试试");
    else if (st === "paused" && detail) toast(detail);
  });

  /* ---------- 播放控制 ---------- */
  function togglePlay() {
    const st = P.state;
    if (st === "playing" || st === "connecting" || st === "buffering") P.pause();
    else if (!P.resume()) P.play(STATIONS[state.current]);
  }
  function tune(i) {
    state.current = (i + STATIONS.length) % STATIONS.length;
    renderNow();
    P.play(STATIONS[state.current]);
    toast("切换到 " + STATIONS[state.current].name);
  }
  function setVol(v) {
    state.vol = Math.max(0, Math.min(100, Math.round(v)));
    if (state.vol > 0) { state.muted = false; state.prevVol = state.vol; }
    saveNum(LS.vol, state.vol);
    $("volRange").value = state.vol;
    $("miniVol").value = state.vol;
    $("miniVol").style.setProperty("--fill", state.vol + "%");
    $("miniVolNum").textContent = state.vol + "%";
    P.setVolume(state.vol);
    P.setMuted(state.muted);
    renderNow(); drawWave();
  }
  function toggleMute() {
    if (state.muted || state.vol === 0) {
      state.muted = false; setVol(state.prevVol || 42); toast("取消静音");
    } else {
      state.prevVol = state.vol; state.muted = true; setVol(0);
      P.setMuted(true); toast("已静音");
    }
  }
  function applyMini(v) { state.mini = v; document.body.classList.toggle("mini-mode", v); }
  function setMini(v) {
    applyMini(v);
    // Rust 真正改变 OS 窗口尺寸；浏览器预览只切 CSS
    if (invoke) invoke("set_mini_mode", { mini: v }).catch(function () {});
  }
  function hideToTray() {
    if (invoke) invoke("hide_to_tray").catch(function () {});
    else toast("浏览器预览里没有系统托盘");
  }

  /* ---------- 事件绑定 ---------- */
  $("playBtn").addEventListener("click", togglePlay);
  $("miniPlay").addEventListener("click", togglePlay);
  $("prevBtn").addEventListener("click", function () { tune(state.current - 1); });
  $("nextBtn").addEventListener("click", function () { tune(state.current + 1); });
  $("muteBtn").addEventListener("click", toggleMute);
  $("miniMute").addEventListener("click", toggleMute);
  $("volRange").addEventListener("input", function (e) { setVol(+e.target.value); });
  $("miniBtn").addEventListener("click", function () { setMini(true); });
  $("miniExpand").addEventListener("click", function () { setMini(false); });
  $("trayBtn").addEventListener("click", hideToTray);
  $("closeBtn").addEventListener("click", hideToTray);
  $("miniTray").addEventListener("click", hideToTray);
  $("miniPrev").addEventListener("click", function () { tune(state.current - 1); });
  $("miniNext").addEventListener("click", function () { tune(state.current + 1); });
  $("miniVol").addEventListener("input", function (e) { setVol(+e.target.value); });
  $("resumeBtn").addEventListener("click", resumeLast);
  $("recentChips").addEventListener("click", function (e) {
    const c = e.target.closest(".recent-chip");
    if (!c) return;
    const k = indexById(c.dataset.id);
    if (k >= 0) tune(k);
  });

  // 选台滑杆：刻度上是常用台节点，不是连续频率。拖动只移动指针，松手才连流。
  $("dialRange").addEventListener("input", function (e) {
    const k = nearestK(e.target.value);
    const pos = slotPos(k);
    $("dialNeedle").style.display = "";
    $("dialNeedle").style.left = pos;
    $("dialFill").style.width = pos;
    $("dialHint").textContent = "松开切到 " + FEATURED[k].name;
  });
  $("dialRange").addEventListener("change", function (e) {
    const k = nearestK(e.target.value);
    $("dialRange").value = k;
    tune(STATIONS.indexOf(FEATURED[k]));
    setTimeout(function () { $("dialHint").textContent = "拖动或点节点切台"; }, 1500);
  });
  $("dialNodes").addEventListener("click", function (e) {
    const n = e.target.closest(".node");
    if (!n) return;
    const k = nearestK(n.dataset.k);
    $("dialRange").value = k;
    tune(STATIONS.indexOf(FEATURED[k]));
  });

  $("viewbar").addEventListener("click", function (e) {
    const t = e.target.closest(".view-tab");
    if (!t) return;
    document.querySelectorAll(".view-tab").forEach(function (x) { x.classList.remove("active"); });
    document.querySelectorAll(".view").forEach(function (x) { x.classList.remove("active"); });
    t.classList.add("active");
    $(t.dataset.view).classList.add("active");
    if (t.dataset.view === "viewStations" && !listBuilt) renderList();
  });

  list.addEventListener("click", function (e) {
    const fav = e.target.closest("[data-fav]");
    if (fav) {
      const s = STATIONS.filter(function (x) { return String(x.id) === fav.dataset.fav; })[0];
      if (!s) return;
      s.fav = !s.fav;
      if (s.fav) favSet.add(s.id); else favSet.delete(s.id);
      saveJSON(LS.fav, Array.from(favSet));
      renderList();
      toast(s.fav ? "已收藏 " + s.name : "已取消收藏");
      return;
    }
    const row = e.target.closest("[data-i]");
    if (row) tune(+row.dataset.i);
  });
  $("tabs").addEventListener("click", function (e) {
    const t = e.target.closest(".tab");
    if (!t) return;
    document.querySelectorAll(".tab").forEach(function (x) { x.classList.remove("active"); });
    t.classList.add("active"); state.cat = t.dataset.cat; renderList();
  });
  $("searchInput").addEventListener("input", function (e) { state.query = e.target.value; renderList(); });

  /* 自定义流：写进 localStorage，无账号、不上传 */
  $("addBtn").addEventListener("click", function () { $("addForm").classList.toggle("show"); });
  $("addCancel").addEventListener("click", function () { $("addForm").classList.remove("show"); });
  $("addOk").addEventListener("click", function () {
    const name = $("addName").value.trim();
    const url = $("addUrl").value.trim();
    if (!name || !/^https?:\/\//i.test(url)) { toast("请填名称和完整 http(s) 流地址"); return; }
    // 本地代理模式下任意 http(s) 流都能播；只要地址能被 URL 正常解析即可。
    try { new URL(url); } catch (_) { toast("流地址格式不对"); return; }
    const item = {
      id: "c_" + Date.now(), name: name, url: url, group: "自定义",
      cat: "音乐", kind: /\.m3u8/i.test(url) ? "hls" : "direct",
      https: /^https:/i.test(url), featured: false,
      tag: "自定义", fav: false, custom: true
    };
    STATIONS.push(item);
    const customs = loadJSON(LS.custom, []);
    customs.push({ id: item.id, name: name, url: url, cat: item.cat, kind: item.kind });
    saveJSON(LS.custom, customs);
    $("addName").value = ""; $("addUrl").value = "";
    $("addForm").classList.remove("show");
    renderList();
    toast("已添加 " + name);
  });

  $("timerChips").addEventListener("click", function (e) {
    const b = e.target.closest(".timer-chip");
    if (!b) return;
    document.querySelectorAll(".timer-chip").forEach(function (x) { x.classList.remove("active"); });
    b.classList.add("active");
    const m = +b.dataset.min;
    state.timerMin = m; state.timerLeft = m * 60;
    $("timerDesc").textContent = m ? m + " 分钟后自动暂停" : "一直播放，直到手动暂停";
    $("timerRemain").textContent = m ? fmt(m * 60) : "--:--";
    $("timerProgress").style.width = m ? "100%" : "0%";
    if (m) toast("收工定时已设 " + m + " 分钟");
  });

  /* 开机自启：Rust 封装 autostart 插件写系统登录项，查询/写入都在首帧之后。 */
  const autoChk = $("autostartChk");
  function setAutoUI(on, hint) {
    autoChk.checked = !!on;
    $("autostartDesc").textContent = hint || (on
      ? "已开启 · 开机后静默驻留托盘，点托盘图标显示主窗"
      : "关闭 · 开机后需手动启动");
  }
  if (invoke) {
    autoChk.addEventListener("change", function () {
      const want = autoChk.checked;
      autoChk.disabled = true;
      invoke("set_autostart", { enabled: want })
        .then(function () {
          setAutoUI(want);
          toast(want ? "已开启开机自启动" : "已关闭开机自启动");
        })
        .catch(function (e) {
          setAutoUI(!want);
          toast("设置失败：" + String(e));
        })
        .then(function () { autoChk.disabled = false; });
    });
  } else {
    autoChk.disabled = true;
    setAutoUI(false, "浏览器预览不可用 · 需在桌面应用中设置");
  }

  function tick() {
    // 计时与定时逻辑在隐藏时照跑（收听时长、收工定时不能因为藏起来就停）
    if (P.state === "playing") state.listen++;
    if (++ticks % 10 === 0) saveNum(listenKey, state.listen);
    if (state.timerLeft > 0) {
      state.timerLeft--;
      if (state.timerLeft === 0) {
        P.pause();
        if (!state.hidden) $("timerDesc").textContent = "定时结束，已自动暂停";
        toast("到点了，摘下耳机吧");
      }
    }
    if (state.hidden) return;   // 隐藏时跳过全部 DOM 写入
    if (P.state === "playing") {
      const b = P.bufferedAhead;
      $("sbState").textContent = b > 0 ? "直播中 · 已缓冲 " + b + "s" : "直播中 · 流已连通";
    }
    $("listenTime").textContent = fmt(state.listen);
    if (state.timerMin > 0 && state.timerLeft > 0) {
      $("timerRemain").textContent = fmt(state.timerLeft);
      $("timerProgress").style.width = (state.timerLeft / (state.timerMin * 60) * 100).toFixed(1) + "%";
    }
  }

  window.addEventListener("pagehide", function () {
    saveNum(listenKey, state.listen);
    saveNum(LS.vol, state.vol);
  });

  /* Rust 侧托盘菜单 / 托盘还原 -> 前端动作。
     注意：window-mode 一律用 applyMini（不再回调 Rust），避免事件回环。 */
  function handleExternalAction(a) {
    if (a === "toggle-play") togglePlay();
    else if (a === "toggle-mute") toggleMute();
    else if (a === "next-station") tune(state.current + 1);
    else if (a === "prev-station") tune(state.current - 1);
    else if (a === "stop") P.stop();
  }

  if (invoke && window.__TAURI__ && window.__TAURI__.event) {
    window.__TAURI__.event.listen("tray-action", function (e) {
      handleExternalAction(e.payload);
    });
    // 系统媒体键（SMTC）：播放/暂停/上一首/下一首，与托盘动作一致
    window.__TAURI__.event.listen("media-key", function (e) {
      handleExternalAction(e.payload);
    });
    window.__TAURI__.event.listen("window-mode", function (e) {
      applyMini(e.payload === "mini");
    });
    window.__TAURI__.event.listen("window-visibility", function (e) {
      setHidden(e.payload === "hidden");
    });
    window.__TAURI__.event.listen("stream-title", function (e) {
      if (typeof e.payload === "string") P.setTrack(e.payload);
    });
    // 托盘里切换「开机启动」后同步设置界面的开关，避免两处状态不一致。
    window.__TAURI__.event.listen("autostart-changed", function (e) {
      setAutoUI(!!e.payload);
    });
  }

  /* 打包产物自检：必须在 tauri build 出来的 exe 里跑一遍，tauri dev 的 origin 不同。
     验证 ① 页面运行在自定义协议下 ② 234 条流地址全为绝对 URL
     ③ 三个数据/播放器模块都加载成功（app.js 自身即检查执行者，共 4 个 defer 脚本）
     ④ 相对资源 vendor/hls.min.js 在自定义协议下能取到。窗口显示后才跑，不占首帧。 */
  function selfCheck() {
    const bad = STATIONS.filter(function (s) { return !/^https?:\/\//i.test(s.url); }).length;
    const loaded = [window.RADIO_STATIONS, window.RadioPlayer, window.CSP_HTTP_ORIGINS]
      .filter(Boolean).length + "/3";
    const base = "运行环境：" + location.protocol + " · 流绝对 " +
      (STATIONS.length - bad) + "/" + STATIONS.length + " · 模块 " + loaded;
    $("envInfo").textContent = base;
    if (!invoke) { $("envInfo").textContent = base + " · 浏览器预览（非打包产物）"; return; }

    const assetUrl = new URL("vendor/hls.min.js", document.baseURI).href;
    const report = function (hlsAsset, err) {
      $("envInfo").textContent = base + " · HLS 资源 " + hlsAsset;
      invoke("report_selfcheck", {
        info: JSON.stringify({
          href: location.href, stations: STATIONS.length, badUrl: bad,
          modules: loaded, hlsAsset: hlsAsset, error: err || ""
        })
      }).catch(function () {});
    };
    fetch(assetUrl).then(function (r) { report(r.ok ? "ok" : "http-" + r.status, ""); })
      .catch(function (e) { report("blocked", String(e)); });
  }

  /* 初始化：只同步文本/状态，不新增首屏节点。窗口此刻仍隐藏，不会出现内容闪变。 */
  renderNow();
  renderRecent();
  P.setVolume(state.vol);
  $("sbExtra").textContent = STATIONS.length + " 个频道 · 本地";
  $("stCount").textContent = FEATURED.length + " 常用 / " + STATIONS.length + " 频道";

  /* 双 rAF 后通知 Rust 显示窗口；所有定时器都放在首帧之后再开。 */
  requestAnimationFrame(function () {
    requestAnimationFrame(async function () {
      if (invoke) {
        try {
          const ms = await invoke("report_ready", { navms: performance.now() });
          $("bootInfo").textContent = "冷启动首帧：" + ms + "ms（进程启动 → 窗口显示）";
          // 本地流代理地址：首帧后再取，不占启动关键路径
          invoke("get_stream_proxy").then(function (base) {
            P.setProxyBase(base || "");
            $("envInfo").dataset.proxy = base ? "local-proxy" : "direct";
          }).catch(function () {});
        } catch (_) { $("bootInfo").textContent = "冷启动首帧：--"; }
      } else {
        $("bootInfo").textContent = "浏览器预览 · 无 Tauri 首帧指标";
      }
      tick();
      setInterval(tick, 1000);
      startWaveTimer();
      selfCheck();
      if (invoke) {
        invoke("get_autostart").then(function (on) { setAutoUI(!!on); })
          .catch(function () { setAutoUI(false, "状态读取失败 · 可重新打开开关再试"); });
      }
    });
  });
})();

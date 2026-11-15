/* 播放器自愈逻辑的确定性测试：假时钟 + 假 Audio，不联网、不启动 WebView。
   用法：node tools/test_player.js
   覆盖：停滞看门狗、ended、error、3 次快速重连、长断网持续重试、online 提前唤醒、
        用户暂停后不再自动复活、模拟流自己恢复时取消待触发的重连。 */
"use strict";
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const code = fs.readFileSync(path.join(__dirname, "..", "src", "player.js"), "utf8");

function makeEnv() {
  let now = 0;
  let seq = 1;
  const timers = [];
  const winHandlers = {};
  const events = [];

  const find = (id) => timers.findIndex((t) => t.id === id);
  const clear = (id) => { const i = find(id); if (i >= 0) timers.splice(i, 1); };
  const setTimeout_ = (fn, ms) => { const t = { id: seq++, at: now + ms, fn, every: 0 }; timers.push(t); return t.id; };
  const setInterval_ = (fn, ms) => { const t = { id: seq++, at: now + ms, fn, every: ms }; timers.push(t); return t.id; };
  // healthy = true 时按秒推进 currentTime，模拟「声音正常在放」；
  // 否则冻结 currentTime，模拟缓冲耗尽后的假死。
  const advance = (ms, healthy) => {
    const end = now + ms;
    for (;;) {
      const due = timers.filter((t) => t.at <= end).sort((a, b) => a.at - b.at)[0];
      if (!due) break;
      const step = due.at - now;
      now = due.at;
      if (healthy && env.audio && step > 0) env.audio.tick(step / 1000);
      if (due.every) due.at = now + due.every;
      else timers.splice(timers.indexOf(due), 1);
      due.fn();
    }
    if (healthy && env.audio && end > now) env.audio.tick((end - now) / 1000);
    now = end;
  };

  class MockAudio {
    constructor() {
      this.l = {}; this._t = 0; this.src = ""; this.volume = 1;
      this.buffered = { length: 0, end: () => 0 };
      env.audio = this;
    }
    addEventListener(e, f) { (this.l[e] || (this.l[e] = [])).push(f); }
    fire(e) { (this.l[e] || []).slice().forEach((f) => f({ type: e })); }
    play() { return Promise.resolve(); }
    pause() { this.fire("pause"); }
    removeAttribute(n) { if (n === "src") this.src = ""; }
    get currentTime() { return this._t; }
    tick(sec) { this._t += sec; this.fire("timeupdate"); }
  }

  const env = {
    audio: null,
    window: {
      addEventListener: (e, f) => { (winHandlers[e] || (winHandlers[e] = [])).push(f); },
      Hls: null
    },
    document: { baseURI: "http://tauri.localhost/", createElement: () => ({}), head: { appendChild: () => {} } },
    Audio: MockAudio,
    URL: URL,
    Date: { now: () => now },
    Promise: Promise,
    Set: Set, Math: Math, JSON: JSON, isFinite: isFinite, String: String,
    setTimeout: setTimeout_, setInterval: setInterval_,
    clearTimeout: clear, clearInterval: clear,
    console: console,
    fireOnline: () => (winHandlers.online || []).forEach((f) => f({ type: "online" })),
    advance: advance,
    events: events,
    now: () => now
  };
  env.window.window = env.window;
  vm.createContext(env);
  vm.runInContext(code, env, { filename: "player.js" });
  env.P = env.window.RadioPlayer;
  env.P.on("state", (s, d) => events.push({ at: now, state: s, detail: d }));
  return env;
}

let pass = 0, fail = 0;
function check(name, cond, extra) {
  if (cond) { pass++; console.log("  PASS  " + name); }
  else { fail++; console.log("  FAIL  " + name + (extra ? " | " + extra : "")); }
}
const has = (e, s) => e.events.some((x) => x.state === s);
const last = (e) => e.events[e.events.length - 1];
const STATION = { url: "https://lhttp.qtfm.cn/live/15318317/64k.mp3", kind: "direct" };

console.log("1) 停止前进 -> 8s 看门狗自动重连");
{
  const e = makeEnv();
  e.P.play(STATION);
  check("初始为 connecting", e.P.state === "connecting");
  e.audio.fire("playing");
  e.audio.tick(1); e.audio.tick(1);           // 正常前进 2 秒
  e.advance(6000, true);                      // 声音正常在放
  check("6s 内不误判", e.P.state === "playing", last(e).state);
  e.advance(12000, false);                    // 之后冻结 currentTime，模拟缓冲耗尽假死
  const stalled = e.events.filter((x) => x.state === "buffering" && /停滞/.test(x.detail || ""));
  check("看门狗触发 buffering 重连", stalled.length > 0, JSON.stringify(e.events.map((x) => x.state)));
  check("带停滞原因", /停滞 8s/.test(stalled[0] ? stalled[0].detail : ""), stalled[0] && stalled[0].detail);
}

console.log("2) ended / error 事件不能让直播流停在 playing");
{
  const e = makeEnv(); e.P.play(STATION); e.audio.fire("playing");
  e.audio.fire("ended");
  check("ended -> 重连", e.P.state === "buffering", last(e).state);
  const f = makeEnv(); f.P.play(STATION); f.audio.fire("playing");
  f.audio.fire("error");
  check("error -> 重连", f.P.state === "buffering", last(f).state);
}

console.log("3) 长断网：3 次快速重连失败后仍持续重试，online 提前唤醒");
{
  const e = makeEnv(); e.P.play(STATION);
  e.advance(60000);                           // 期间没有任何 playing，全部连接超时
  check("最终进入 error 而非静默假死", e.P.state === "error", last(e).state);
  check("error 文案说明等待网络恢复", /网络恢复/.test(last(e).detail || ""), last(e).detail);
  const before = e.events.length;
  e.advance(21000);
  check("20s 后自动再试一次", e.events.length > before && e.P.state === "connecting", last(e).state);
  e.fireOnline();
  check("online 立即唤醒重连", e.P.state === "connecting", last(e).state);
  check("累计重连次数 > 3", e.P.diagnostics.reconnects > 3, "n=" + e.P.diagnostics.reconnects);
}

console.log("4) 用户暂停后不会被后台重连复活");
{
  const e = makeEnv(); e.P.play(STATION); e.audio.fire("playing");
  e.P.pause();
  const n = e.events.length;
  e.advance(60000);
  check("暂停后 60s 无任何自动重连", e.events.length === n, "新增 " + (e.events.length - n));
  check("状态保持 paused", e.P.state === "paused", e.P.state);
}

console.log("5) 流自行恢复时取消待触发的重连");
{
  const e = makeEnv(); e.P.play(STATION); e.audio.fire("playing");
  e.audio.fire("waiting");
  e.audio.fire("playing");                    // 缓冲补上了
  const n = e.events.length;
  e.advance(12000, true);                     // 之后一直是健康播放
  const spurious = e.events.slice(n).filter((x) =>
    x.state === "error" || /重连|停滞|连接超时/.test(x.detail || ""));
  check("无多余重连", spurious.length === 0, JSON.stringify(e.events.slice(n)));
  check("保持 playing", e.P.state === "playing", e.P.state);
}

console.log("\n结果: " + pass + " 通过 / " + fail + " 失败");
process.exit(fail ? 1 : 0);

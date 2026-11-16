// 打包产物端到端验收：启动安装版 exe，检查首帧 / CSP / 本地代理 / HLS 改写。
// 用法：node tools/verify_release.js "<exe绝对路径>"
// 需要先关闭正在运行的 DeskRadio，否则旧的 WebView2 用户目录会让 CDP 端口冲突。

const { spawn } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");
const http = require("http");

const exe = process.argv[2];
if (!exe || !fs.existsSync(exe)) {
  console.error("用法: node tools/verify_release.js <exe路径>");
  process.exit(2);
}

const LOG = path.join(__dirname, "_verify-app.log");
const PORT = Number(process.env.CDP_PORT || 9333);
const CDP = "http://127.0.0.1:" + PORT;
const MP3 = "https://lhttp.qtfm.cn/live/15318317/64k.mp3";
const HLS = "https://ngcdn002.cnr.cn/live/jjzs/index.m3u8";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function getJson(url) {
  return new Promise((resolve, reject) => {
    http.get(url, (res) => {
      let body = "";
      res.on("data", (c) => (body += c));
      res.on("end", () => {
        try { resolve(JSON.parse(body)); } catch (e) { reject(e); }
      });
    }).on("error", reject);
  });
}

async function waitForCdp() {
  for (let i = 0; i < 80; i++) {
    try {
      const tabs = await getJson(CDP + "/json/list");
      const page = tabs.find((t) => t.type === "page" && t.url.includes("tauri") && t.title === "工位电台");
      if (page) return page;
    } catch (_) {}
    await sleep(250);
  }
  throw new Error("CDP 端口 9222 没有出现页面");
}

class Cdp {
  constructor(wsUrl) { this.wsUrl = wsUrl; this.id = 0; this.pending = new Map(); this.events = []; }
  async connect() {
    this.ws = new WebSocket(this.wsUrl);
    await new Promise((res, rej) => { this.ws.onopen = res; this.ws.onerror = rej; });
    this.ws.onmessage = (ev) => {
      const msg = JSON.parse(ev.data);
      if (!msg.id && msg.method) this.events.push(msg);
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        msg.error ? reject(new Error(JSON.stringify(msg.error))) : resolve(msg.result);
      }
    };
  }
  send(method, params = {}) {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async eval(expr) {
    const r = await this.send("Runtime.evaluate", {
      expression: expr, awaitPromise: true, returnByValue: true,
    });
    if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails));
    return r.result.value;
  }
  close() { try { this.ws.close(); } catch (_) {} }
}

async function probeProxy(base, kind, url) {
  const target = `${base}/${kind}/${encodeURIComponent(url)}`;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 15000);
  try {
    const res = await fetch(target, { signal: ctrl.signal });
    const reader = res.body.getReader();
    const chunk = await reader.read();
    await reader.cancel();
    const bytes = chunk.value || new Uint8Array();
    return {
      status: res.status,
      contentType: res.headers.get("content-type"),
      icyMetaint: res.headers.get("icy-metaint"),
      icyName: res.headers.get("icy-name"),
      firstBytes: Array.from(bytes.slice(0, 24)),
      head: new TextDecoder("utf-8", { fatal: false }).decode(bytes.slice(0, 200)),
    };
  } finally {
    clearTimeout(timer);
  }
}

(async () => {
  const log = fs.openSync(LOG, "w");
  const child = spawn(exe, [], {
    env: { ...process.env, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: "--remote-debugging-port=" + PORT },
    stdio: ["ignore", log, log],
    windowsHide: true,
  });
  const result = { exe, checks: {} };
  let cdp;
  try {
    const page = await waitForCdp();
    await sleep(1200);
    cdp = new Cdp(page.webSocketDebuggerUrl);
    await cdp.connect();

    // CSP 由 Tauri 注入 HTTP 响应头，不在 meta 标签里。重载一次抓响应头。
    await cdp.send("Network.enable");
    await cdp.send("Page.enable");
    await cdp.send("Page.reload", { ignoreCache: true });
    await sleep(2500);
    const cspHit = cdp.events.find(
      (e) => e.method === "Network.responseReceived" &&
        e.params.response.url.startsWith("http://tauri.localhost")
    );
    const headers = cspHit ? cspHit.params.response.headers : {};
    const cspKey = Object.keys(headers).find(
      (k) => k.toLowerCase() === "content-security-policy"
    );
    result.checks.cspHeader = cspKey ? headers[cspKey] : "(未抓到响应头)";

    result.checks.page = await cdp.eval(`({
      href: location.href,
      protocol: location.protocol,
      title: document.title
    })`);
    result.checks.pageFetchProxy = await cdp.eval(`(async () => {
      const base = await window.__TAURI__.core.invoke('get_stream_proxy');
      try {
        const r = await fetch(base + '/s/' + encodeURIComponent(${JSON.stringify(MP3)}));
        return 'status=' + r.status;
      } catch (e) { return 'ERR=' + e; }
    })()`);
    result.checks.proxyBase = await cdp.eval(
      `window.__TAURI__.core.invoke('get_stream_proxy')`
    );
    result.checks.mediaInvoke = await cdp.eval(
      `window.__TAURI__.core.invoke('update_media', {title:'验收探针',artist:'网络广播',playing:true}).then(()=>'ok').catch(e=>String(e))`
    );

    const base = result.checks.proxyBase;
    if (base) {
      result.checks.mp3 = await probeProxy(base, "s", MP3);
      result.checks.hls = await probeProxy(base, "hls", HLS);
    }
  } catch (e) {
    result.error = String(e && e.stack || e);
  } finally {
    if (cdp) cdp.close();
    try { spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true }); } catch (_) {}
    await sleep(500);
    fs.closeSync(log);
    result.logTail = fs.readFileSync(LOG, "utf8").split(/\r?\n/).filter(Boolean).slice(-30);
    console.log(JSON.stringify(result, null, 2));
    if (result.error) process.exitCode = 1;
  }
})();

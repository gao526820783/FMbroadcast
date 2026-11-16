//! 本地流代理：把远端音频流拉到 127.0.0.1，前端只连本地地址。
//!
//! 解决的问题：
//!   1) m3u8 源在 WebView2 里的 CORS 白名单 —— 分片 URL 改写成走本地代理；
//!   2) CSP 从 160 个明文 origin 收敛成 'self' + 本地环回；
//!   3) ICY StreamTitle 曲目名 —— 原始字节在这里过一遍，前端 <audio> 拿不到；
//!   4) 弱网抖动 —— 后端环形缓冲吸收短暂断流，前端 slow reader 不直接打断上游。
//!
//! 设计取舍：
//!   - 只监听 127.0.0.1，不对外暴露；端口由系统分配，启动后通过命令告诉前端。
//!   - 每条流一个 tasks 对：upstream 持续拉 + 环形缓冲，HTTP handler 从缓冲读。
//!   - 换台 = 断开旧连接，handler 结束即取消对应 upstream 任务，不留后台流量。
//!   - 不用全局状态表：连接即会话，天然随前端 audio.src 切换而清理。

use std::collections::VecDeque;
use std::sync::Arc;
use std::time::Duration;

use futures_util::StreamExt;
use tauri::{AppHandle, Emitter};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::Mutex;
use tokio_util::sync::CancellationToken;

/// 环形缓冲容量（字节）。约 20 秒 64kbps 音频，足够吸收 3–5 秒抖动又不明显拖慢起播。
const RING_BYTES: usize = 256 * 1024;
/// 上游建连超时（只限制 TCP/TLS 握手，绝不能限制整条直播流的生命周期）
const UPSTREAM_CONNECT_TIMEOUT: Duration = Duration::from_secs(20);
/// 单块读取超时：长时间收不到任何数据才判定上游假死，交给前端重连
const UPSTREAM_READ_TIMEOUT: Duration = Duration::from_secs(30);

/// 一条流的共享环形缓冲。生产端（upstream）持续 push，消费端（HTTP 响应）按客户端节奏 pop。
struct Ring {
    data: VecDeque<u8>,
    eof: bool,
    cap: usize,
}

impl Ring {
    fn new(cap: usize) -> Self {
        Ring { data: VecDeque::new(), eof: false, cap }
    }
    /// 生产端写入：满了丢弃最旧数据（直播流只能丢旧，不能阻塞上游）。
    fn push(&mut self, bytes: &[u8]) {
        if bytes.len() >= self.cap {
            self.data.clear();
            self.data.extend(&bytes[bytes.len() - self.cap..]);
        } else {
            while self.data.len() + bytes.len() > self.cap {
                self.data.pop_front();
            }
            self.data.extend(bytes);
        }
    }
    fn finish(&mut self) {
        self.eof = true;
    }
}

/// ICY metadata 解析器：按 icy-metaint 切分音频与元数据块。
/// 上游响应带 `Icy-MetaData: 1` 时，每 metaint 字节音频后跟 1 字节长度 N，
/// 再跟 N*16 字节元数据，形如 `StreamTitle='歌名 - 歌手';StreamUrl='...';`。
struct IcyParser {
    metaint: usize,
    since_meta: usize,
    meta_remaining: usize,
    meta_buf: Vec<u8>,
}

impl IcyParser {
    fn new(metaint: Option<usize>) -> Self {
        IcyParser {
            metaint: metaint.unwrap_or(0),
            since_meta: 0,
            meta_remaining: 0,
            meta_buf: Vec::new(),
        }
    }
    fn enabled(&self) -> bool { self.metaint > 0 }

    /// 处理一段数据：返回「剥离 metadata 后的纯音频」；解析到的标题经回调送出。
    fn feed(&mut self, raw: &[u8], app: &AppHandle) -> Vec<u8> {
        if !self.enabled() { return raw.to_vec(); }
        let mut audio = Vec::with_capacity(raw.len());
        let mut i = 0;
        while i < raw.len() {
            if self.meta_remaining > 0 {
                let n = self.meta_remaining.min(raw.len() - i);
                self.meta_buf.extend_from_slice(&raw[i..i + n]);
                self.meta_remaining -= n;
                i += n;
                if self.meta_remaining == 0 {
                    if let Some(title) = parse_stream_title(&self.meta_buf) {
                        let _ = app.emit("stream-title", title);
                    }
                    self.meta_buf.clear();
                    self.since_meta = 0;
                }
            } else if self.since_meta >= self.metaint {
                // 下一字节是元数据块长度（单位 16 字节）
                let blocks = raw[i] as usize;
                i += 1;
                self.meta_remaining = blocks * 16;
                self.meta_buf.clear();
                if self.meta_remaining == 0 { self.since_meta = 0; }
            } else {
                let n = (self.metaint - self.since_meta).min(raw.len() - i);
                audio.extend_from_slice(&raw[i..i + n]);
                self.since_meta += n;
                i += n;
            }
        }
        audio
    }
}

fn parse_stream_title(buf: &[u8]) -> Option<String> {
    // 元数据是 Latin-1 / UTF-8 混合，用 lossy 解码，长度上限防呆
    let end = buf.iter().position(|&b| b == 0).unwrap_or(buf.len()).min(2048);
    let s = String::from_utf8_lossy(&buf[..end]);
    let marker = "StreamTitle='";
    let start = s.find(marker)? + marker.len();
    let rest = &s[start..];
    let stop = rest.find("';").or_else(|| rest.find('"'))?;
    let title = rest[..stop].trim();
    if title.is_empty() { None } else { Some(title.to_string()) }
}

/// 启动代理，返回绑定地址（如 http://127.0.0.1:53147）。
pub async fn start(app: AppHandle) -> std::io::Result<String> {
    let listener = TcpListener::bind("127.0.0.1:0").await?;
    let addr = listener.local_addr()?;
    let base = format!("http://127.0.0.1:{}", addr.port());
    eprintln!("[proxy] listening on {}", base);

    tokio::spawn(async move {
        loop {
            match listener.accept().await {
                Ok((socket, _)) => {
                    let app = app.clone();
                    tokio::spawn(async move {
                        if let Err(e) = handle(socket, app).await {
                            eprintln!("[proxy] connection error: {}", e);
                        }
                    });
                }
                Err(e) => eprintln!("[proxy] accept error: {}", e),
            }
        }
    });
    Ok(base)
}

async fn handle(mut socket: TcpStream, app: AppHandle) -> std::io::Result<()> {
    let mut buf = vec![0u8; 8192];
    let n = socket.read(&mut buf).await?;
    if n == 0 { return Ok(()); }
    let req = String::from_utf8_lossy(&buf[..n]);
    let request_line = req.lines().next().unwrap_or("");
    let parts: Vec<&str> = request_line.split_whitespace().collect();
    if parts.len() < 2 {
        return socket.write_all(b"HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\n\r\n").await;
    }
    let path = parts[1];

    // 路由前缀：/s/<encoded> = 音频流；/hls/<encoded> = m3u8 清单
    let (mode, encoded) = if let Some(x) = path.strip_prefix("/s/") { ("stream", x) }
        else if let Some(x) = path.strip_prefix("/hls/") { ("hls", x) }
        else {
            let body = b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n";
            return socket.write_all(body).await;
        };

    let target = match percent_encoding::percent_decode_str(encoded).decode_utf8() {
        Ok(s) => s.into_owned(),
        Err(_) => {
            let body = b"HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\n\r\n";
            return socket.write_all(body).await;
        }
    };
    // 只放行 http(s)，避免被当成任意协议探测的内网跳板
    if !target.starts_with("http://") && !target.starts_with("https://") {
        let body = b"HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\n\r\n";
        return socket.write_all(body).await;
    }

    if mode == "hls" {
        return serve_hls(socket, &target).await;
    }
    serve_stream(socket, &target, &app).await
}

async fn serve_hls(mut socket: TcpStream, target: &str) -> std::io::Result<()> {
    let client = match reqwest::Client::builder()
        .timeout(UPSTREAM_CONNECT_TIMEOUT)
        .user_agent("Mozilla/5.0 DeskRadio")
        .build()
    {
        Ok(c) => c,
        Err(_) => {
            return socket.write_all(b"HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n").await;
        }
    };
    let resp = match client.get(target).send().await {
        Ok(r) => r,
        Err(e) => {
            eprintln!("[proxy] hls upstream failed: {}", e);
            return socket.write_all(b"HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n").await;
        }
    };
    let playlist = resp.text().await.unwrap_or_default();
    if playlist.is_empty() {
        return socket.write_all(b"HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n").await;
    }
    let rewritten = rewrite_playlist(&playlist, target);
    let bytes = rewritten.as_bytes();
    let head = format!(
        "HTTP/1.1 200 OK\r\nContent-Type: application/vnd.apple.mpegurl\r\nAccess-Control-Allow-Origin: *\r\nCache-Control: no-store\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        bytes.len()
    );
    socket.write_all(head.as_bytes()).await?;
    socket.write_all(bytes).await?;
    Ok(())
}

/// 改写 m3u8：分片 / 子清单 / 加密 key 的 URL 指向本地代理，绕开 CORS 与 CSP。
fn rewrite_playlist(text: &str, base_url: &str) -> String {
    let base = match url::Url::parse(base_url) {
        Ok(u) => u,
        Err(_) => return text.to_string(),
    };
    let proxify = |raw: &str| -> String {
        let abs = match base.join(raw) {
            Ok(u) => u.to_string(),
            Err(_) => return raw.to_string(),
        };
        format!("/s/{}", percent_encoding::utf8_percent_encode(&abs, percent_encoding::NON_ALPHANUMERIC))
    };

    let mut out = Vec::with_capacity(text.len() + 256);
    for line in text.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            out.push(line.to_string());
            continue;
        }
        if trimmed.starts_with('#') {
            // EXT-X-KEY:URI="..." / EXT-X-MAP:URI="..." 里的地址也要代理
            if trimmed.contains("URI=") {
                let replaced = rewrite_uri_attr(trimmed, &proxify);
                out.push(replaced);
            } else {
                out.push(line.to_string());
            }
            continue;
        }
        // 非注释行 = 分片或子清单地址
        out.push(proxify(trimmed));
    }
    out.join("\n") + "\n"
}

fn rewrite_uri_attr(line: &str, proxify: &impl Fn(&str) -> String) -> String {
    let mut result = line.to_string();
    for quote in ['"', '\''] {
        let marker = format!("URI={}", quote);
        let mut from = 0usize;
        while let Some(rel) = result[from..].find(&marker) {
            let start = from + rel + marker.len();
            if let Some(off) = result[start..].find(quote) {
                let end = start + off;
                let value = result[start..end].to_string();
                if value.starts_with("http://") || value.starts_with("https://") || !value.is_empty() {
                    let newv = proxify(&value);
                    result.replace_range(start..end, &newv);
                    from = start + newv.len();
                    continue;
                }
            }
            break;
        }
    }
    result
}

async fn serve_stream(mut socket: TcpStream, target: &str, app: &AppHandle) -> std::io::Result<()> {
    let cancel = CancellationToken::new();
    let ring = Arc::new(Mutex::new(Ring::new(RING_BYTES)));
    let ring_task = ring.clone();
    let target_owned = target.to_string();
    let app_task = app.clone();
    let cancel_task = cancel.clone();

    // 上游任务：拉流 + 解析 ICY + 写入环形缓冲
    tokio::spawn(async move {
        let client = reqwest::Client::builder()
            .connect_timeout(UPSTREAM_CONNECT_TIMEOUT)
            .user_agent("Mozilla/5.0 DeskRadio")
            .build();
        let client = match client { Ok(c) => c, Err(e) => { eprintln!("[proxy] client error: {}", e); ring_task.lock().await.finish(); return; } };
        let resp = client
            .get(&target_owned)
            .header("Icy-MetaData", "1")
            .header("Accept", "*/*")
            .send()
            .await;
        let resp = match resp {
            Ok(r) => r,
            Err(e) => { eprintln!("[proxy] upstream error: {}", e); ring_task.lock().await.finish(); return; }
        };
        if !resp.status().is_success() {
            eprintln!("[proxy] upstream status: {}", resp.status());
            ring_task.lock().await.finish();
            return;
        }
        let metaint = resp.headers()
            .get("icy-metaint")
            .and_then(|v| v.to_str().ok())
            .and_then(|v| v.trim().parse::<usize>().ok())
            .filter(|&v| v > 0 && v <= 1024 * 1024);
        let ct = resp.headers()
            .get("content-type")
            .and_then(|v| v.to_str().ok())
            .unwrap_or("audio/mpeg")
            .to_string();
        // content-type 在第一次写入环形缓冲前通过事件发给 handler（用 once cell 风格：单独通知）
        let _ = app_task.emit("stream-content-type", ct);

        let mut parser = IcyParser::new(metaint);
        let mut stream = resp.bytes_stream();
        loop {
            tokio::select! {
                _ = cancel_task.cancelled() => break,
                chunk = tokio::time::timeout(UPSTREAM_READ_TIMEOUT, stream.next()) => {
                    match chunk {
                        Ok(Some(Ok(bytes))) => {
                            let audio = parser.feed(&bytes, &app_task);
                            if !audio.is_empty() {
                                ring_task.lock().await.push(&audio);
                            }
                        }
                        Ok(Some(Err(e))) => { eprintln!("[proxy] stream read error: {}", e); break; }
                        Ok(None) => break,
                        Err(_) => { eprintln!("[proxy] upstream read timeout after {}s", UPSTREAM_READ_TIMEOUT.as_secs()); break; }
                    }
                }
            }
        }
        ring_task.lock().await.finish();
    });

    // 给上游一点起播缓冲，避免首帧欠载。短流 / 立即 EOF 不受影响。
    tokio::time::sleep(Duration::from_millis(120)).await;

    let head = "HTTP/1.1 200 OK\r\nContent-Type: audio/mpeg\r\nAccess-Control-Allow-Origin: *\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n";
    if socket.write_all(head.as_bytes()).await.is_err() { cancel.cancel(); return Ok(()); }

    loop {
        let (data, eof) = {
            let mut r = ring.lock().await;
            (r.data.drain(..).collect::<Vec<u8>>(), r.eof)
        };
        if !data.is_empty() && socket.write_all(&data).await.is_err() { break; }
        if eof { break; }
        // 200ms 轮询兜底：notify_waiters 可能落在检查与等待之间，定时醒来可保证不卡死。
        tokio::select! {
            _ = tokio::time::sleep(Duration::from_millis(200)) => {}
            _ = cancel.cancelled() => break,
        }
    }
    cancel.cancel();
    let _ = socket.shutdown().await;
    Ok(())
}

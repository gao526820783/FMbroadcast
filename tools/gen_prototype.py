# -*- coding: utf-8 -*-
"""把工程首屏同步成工作区根目录的单文件 UI 原型（只演示视觉，不接音频 / 不操作 OS 窗口）。

用法：python tools/gen_prototype.py
原型内联脚本保存在原型文件自身里，本脚本只负责搬运 HTML/CSS 并重新注入它。
"""
import io
import os
import re

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
INDEX = os.path.join(ROOT, "src", "index.html")
PROTO = os.path.join(
    "C:/Users/gao52/WorkBuddy/2026-11-14-16-54-28", "desk-radio.html"
)


def main():
    html = io.open(INDEX, encoding="utf-8").read()
    old = io.open(PROTO, encoding="utf-8").read()
    inline = re.search(r"<script>(.*?)</script>", old, re.S).group(1)

    # 工程的 defer 脚本全部去掉，换成原型的演示脚本
    html, n = re.subn(r'<script defer src="[^"]+"></script>\n?', "", html)
    assert n >= 4, "defer 脚本数量异常: %d" % n

    html = html.replace("<title>工位电台</title>", "<title>工位电台 · UI 原型</title>")
    html = re.sub(r'<div class="titlebar" data-tauri-drag-region(?:="[^"]*")?>',
                  '<div class="titlebar">', html)
    html = html.replace('<div class="diag" id="bootInfo">冷启动首帧：--</div>',
                        '<div class="diag" id="bootInfo">冷启动首帧：--</div>')
    html = html.replace('id="envInfo">运行环境：--<',
                        'id="envInfo">运行环境：浏览器 · 单文件原型<')
    html = html.replace('id="netInfo">连接守护：--<',
                        'id="netInfo">原型快照 · 音频与连接守护未接入<')
    html = html.replace("</body>", "<script>" + inline + "</script>\n</body>")

    io.open(PROTO, "w", encoding="utf-8").write(html)
    print("原型已同步: %d 字符 | 移除 defer 脚本 %d 个" % (len(html), n))


if __name__ == "__main__":
    main()

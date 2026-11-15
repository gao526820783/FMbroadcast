# -*- coding: utf-8 -*-
"""生成全套应用图标：青绿圆角底 + 白色耳机（沿用「收听」页的耳机造型）。

用法：python tools/gen_icons.py
依赖：Pillow（仅构建期，前端与运行时不依赖）。
输出：src-tauri/icons/ 下的 icon.ico / icon.icns / 各尺寸 PNG。
改图标时改本脚本再重跑，不要手改二进制图标文件。
"""
import glob
import io
import os
import struct

from PIL import Image, ImageDraw

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT = os.path.join(ROOT, "src-tauri", "icons")

# 与 src/index.html 的 --brand / 白色图形保持一致
BRAND = (14, 159, 142, 255)
WHITE = (255, 255, 255, 255)

PNG_TARGETS = {
    "app-icon.png": 1024,
    "icon.png": 512,
    "128x128@2x.png": 256,
    "128x128.png": 128,
    "64x64.png": 64,
    "32x32.png": 32,
    "StoreLogo.png": 50,
    "Square30x30Logo.png": 30,
    "Square44x44Logo.png": 44,
    "Square71x71Logo.png": 71,
    "Square89x89Logo.png": 89,
    "Square107x107Logo.png": 107,
    "Square142x142Logo.png": 142,
    "Square150x150Logo.png": 150,
    "Square284x284Logo.png": 284,
    "Square310x310Logo.png": 310,
}

ICO_SIZES = [(16, 16), (24, 24), (32, 32), (48, 48), (64, 64), (128, 128), (256, 256)]
# macOS icns 的 PNG 类型（本项目交付 Windows，但保持仓库里不留旧 WiFi 图）
ICNS_TYPES = {
    16: b"icp4", 32: b"icp5", 64: b"icp6", 128: b"ic07",
    256: b"ic08", 512: b"ic09", 1024: b"ic10",
}


def render(size, supersample=3):
    """超采样绘制 -> LANCZOS 缩小，保证小尺寸下线条不糊。"""
    s = int(size * supersample)
    img = Image.new("RGBA", (s, s), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    d.rounded_rectangle((0, 0, s - 1, s - 1), radius=int(0.225 * s), fill=BRAND)

    cx = cy = s / 2.0
    r = 0.285 * s                       # 头梁半径
    w = max(1, int(0.085 * s))          # 头梁线宽
    # Pillow 角度从 3 点方向顺时针：180 -> 360 正好是上半圆
    d.arc((cx - r, cy - r, cx + r, cy + r), 180, 360, fill=WHITE, width=w)

    ew, eh, er = 0.16 * s, 0.285 * s, 0.055 * s
    for ex in (cx - r, cx + r):         # 两个实心耳罩，盖住头梁端点形成自然连接
        x0, y0 = ex - ew / 2.0, cy - 0.012 * s
        d.rounded_rectangle((x0, y0, x0 + ew, y0 + eh), radius=int(er), fill=WHITE)

    return img.resize((size, size), Image.LANCZOS)


def png_bytes(img):
    buf = io.BytesIO()
    img.save(buf, format="PNG")
    return buf.getvalue()


def write_icns(path, master):
    chunks = []
    for size, tag in ICNS_TYPES.items():
        data = png_bytes(master.resize((size, size), Image.LANCZOS))
        chunks.append(tag + struct.pack(">I", len(data) + 8) + data)
    body = b"".join(chunks)
    with open(path, "wb") as f:
        f.write(b"icns" + struct.pack(">I", len(body) + 8) + body)


def refresh_mobile(master):
    """模板自带的 Android/iOS 图标也一并换掉，避免仓库里残留旧 WiFi 图案。"""
    count = 0
    for sub in ("android", "ios"):
        pattern = os.path.join(OUT, sub, "**", "*.png")
        for path in glob.glob(pattern, recursive=True):
            with Image.open(path) as old:
                w, h = old.size
            assert w == h, "非正方形移动端图标: %s" % path
            master.resize((w, h), Image.LANCZOS).save(path, format="PNG")
            count += 1
    return count


def main():
    assert os.path.isdir(OUT), "图标目录不存在: %s" % OUT
    master = render(1024, 2)            # 最高分辨率母版
    for name, size in PNG_TARGETS.items():
        img = master if size == 1024 else master.resize((size, size), Image.LANCZOS)
        img.save(os.path.join(OUT, name), format="PNG")
    master.save(
        os.path.join(OUT, "icon.ico"), format="ICO", sizes=ICO_SIZES
    )
    write_icns(os.path.join(OUT, "icon.icns"), master)
    extra = refresh_mobile(master)
    print("生成 %d 个桌面 PNG + %d 个移动端 PNG + icon.ico(%d 尺寸) + icon.icns"
          % (len(PNG_TARGETS), extra, len(ICO_SIZES)))
    # 注意：Cargo 会缓存 build script 输出的 Windows 资源；改完图标需
    # `cd src-tauri && cargo clean -p desk-radio` 后重新 tauri build，否则 exe 仍嵌旧图。


if __name__ == "__main__":
    main()

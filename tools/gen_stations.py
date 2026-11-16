"""合并新增频道到 src/stations.js（可重复运行，幂等）。

基线是当前 stations.js；新增源来自 tools/_additions.json（由实测脚本产出）。
长期维护：改流表 / 加频道时跑本脚本，而不是手改 3000 行的 stations.js。
"""
import json
import os
import re

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
STATIONS = os.path.join(ROOT, "src", "stations.js")
ADDITIONS = os.path.join(ROOT, "tools", "_additions.json")
STREAM_LIST = os.path.join(ROOT, "radio-streams.txt")

# 默认刻度上要替换的网络音乐台（腾位置给曲艺台）。key=原台名, value=新台名。
REPLACE_FEATURED = {
    "云梦音乐台": "听云相声台",
    "动听音乐台": "听云评书台",
    "星空电台": "上海戏剧曲艺广播",
    "柔顺爵士台": "衡水交通评书广播",
}


def main():
    text = open(STATIONS, encoding="utf-8").read()
    start = text.index("window.RADIO_STATIONS = ") + len("window.RADIO_STATIONS = ")
    end = text.rindex("]") + 1
    stations = json.loads(text[start:end])
    known_urls = {s["url"] for s in stations}
    known_names = {s["name"] for s in stations}

    additions = json.load(open(ADDITIONS, encoding="utf-8"))
    new_count = 0
    for source in ("local", "quyi"):
        for a in additions[source]:
            if a["url"] in known_urls or a["name"] in known_names:
                continue
            stations.append({
                "id": max(s["id"] for s in stations) + 1,
                "name": a["name"],
                "url": a["url"],
                "group": a["group"],
                "cat": a["cat"],
                "kind": a["kind"],
                "https": a["https"],
                "featured": False,
                "freq": None,
                "tag": a["tag"],
                "fav": False,
            })
            known_urls.add(a["url"])
            known_names.add(a["name"])
            new_count += 1

    # 把曲艺台放上默认刻度：替换指名的网络音乐台，保持 featured 数量不变。
    featured_names = [s["name"] for s in stations if s.get("featured")]
    for old, new in REPLACE_FEATURED.items():
        if old not in featured_names or new not in known_names:
            continue
        # 频率只是选台隐喻的展示位，先记下被替换台的值
        old_freq = next(x["freq"] for x in stations if x["name"] == old)
        for s in stations:
            if s["name"] == old and s.get("featured"):
                s["featured"] = False
                s["freq"] = None
            if s["name"] == new:
                s["featured"] = True
                s["fav"] = True
                s["freq"] = old_freq

    # 现有曲艺台补上正确的 cat/tag，让它们也出现在「曲艺」分类里
    for s in stations:
        if s["name"] in ("安徽小说评书广播", "济南故事广播", "故事广播-阿基米德故事会"):
            s["cat"] = "曲艺"
            s["tag"] = "评书" if "评书" in s["name"] else "故事"

    header = """/* Generated from radio-streams.txt + verified additions - DO NOT EDIT BY HAND.
   %d streams; featured = %d default presets; only featured stations sit on the dial.
   kind: direct = <audio> plays it; hls = needs hls.js (loaded on demand).
   Regenerate: node tools/_probe_candidates.js -> node tools/_build_additions.js -> python tools/gen_stations.py
*/
""" % (len(stations), sum(1 for s in stations if s.get("featured")))
    body = "window.RADIO_STATIONS = " + json.dumps(stations, ensure_ascii=False, indent=1) + ";\n"
    open(STATIONS, "w", encoding="utf-8", newline="\n").write(header + body)

    # 同步流清单：把新增台追加到末尾，便于人工核对；有标记则不再重复追加
    marker = "【曲艺 / 新增地方台】"
    stream_text = open(STREAM_LIST, encoding="utf-8").read()
    if marker not in stream_text and new_count:
        added = [s for s in stations if s["url"] in {
            a["url"] for src in additions.values() for a in src
        }]
        with open(STREAM_LIST, "a", encoding="utf-8", newline="\n") as f:
            f.write("\n\n%s共 %d 个（2026-11-16 实测）\n" % (marker, len(added)))
            f.write("----------------------------------------------------------\n")
            for s in added:
                f.write("  • %s [%s / %s]\n    %s\n" % (
                    s["name"], s["tag"], "HLS" if s["kind"] == "hls" else "MP3", s["url"]))

    print("total=%d new=%d featured=%d" % (
        len(stations), new_count, sum(1 for s in stations if s.get("featured"))))


if __name__ == "__main__":
    main()

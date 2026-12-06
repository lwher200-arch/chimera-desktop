#!/usr/bin/env python3
"""chimera-bug-watch.py — 桌面端 bug 日志定时检查（v0.3.29）。

每 15 分钟由 cron 跑一次，扫 ~/.config/chimera-desktop/bug.log，只处理
上次跑完之后新增的行，只报 level=error 的新条目；同 module+summary
24 小时内只报一次（去重）。

报到哪里：新问题追加到 /home/lenghao/chimera-bug-alerts.log（JSONL，
一行一条 {ts, module, level, summary}），同时本轮以单行 JSON 打到 stdout
（供 cron 日志查）；无新 error 时零输出、零写入——静默（用户规矩：异常才报）。
消费方：每日巡查（main agent）读 chimera-bug-alerts.log。
不登录、不发消息、不写任何线上状态；bug.log 轮转后（文件变小）自动从头扫。

用法：python3 chimera-bug-watch.py [--bug-log PATH] [--state-file PATH]
      [--alerts-file PATH]
退出码：0 正常（含无新问题、bug.log 不存在）；1 用法错；2 运行错。
stdout 只出 JSON（有新问题时一行，无新问题时不出）。
"""
import argparse
import hashlib
import json
import os
import sys
from datetime import datetime, timezone

HOME = os.path.expanduser("~")
DEFAULT_BUG_LOG = os.path.join(HOME, ".config", "chimera-desktop", "bug.log")
DEFAULT_STATE = os.path.join(HOME, ".config", "chimera-desktop", "bug-watch-state.json")
DEFAULT_ALERTS = os.path.join(HOME, "chimera-bug-alerts.log")
DEDUP_WINDOW_S = 24 * 3600


def _now_iso():
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def _load_state(path):
    try:
        with open(path, encoding="utf-8") as f:
            s = json.load(f)
        if isinstance(s, dict) and isinstance(s.get("offset"), int):
            reported = s.get("reported") or {}
            return {"offset": s["offset"], "reported": reported if isinstance(reported, dict) else {}}
    except (OSError, ValueError):
        pass
    return {"offset": 0, "reported": {}}


def _save_state(path, state):
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        f.write(json.dumps(state, sort_keys=True) + "\n")
    os.replace(tmp, path)


def _dedup_key(entry):
    return hashlib.sha256(
        "{}|{}".format(entry.get("module", ""), entry.get("summary", "")).encode("utf-8")
    ).hexdigest()[:16]


def main(argv=None):
    ap = argparse.ArgumentParser(description="chimera desktop bug.log watcher")
    ap.add_argument("--bug-log", default=DEFAULT_BUG_LOG)
    ap.add_argument("--state-file", default=DEFAULT_STATE)
    ap.add_argument("--alerts-file", default=DEFAULT_ALERTS)
    args = ap.parse_args(argv)

    try:
        if not os.path.exists(args.bug_log):
            return 0  # bug.log 还没生成（应用没跑过 / 无 bug）：静默
        size = os.path.getsize(args.bug_log)
        state = _load_state(args.state_file)
        offset = state["offset"]
        if offset > size:
            offset = 0  # 轮转过（文件变小）：从头扫，去重兜底
        with open(args.bug_log, "rb") as f:
            f.seek(offset)
            chunk = f.read()
        new_offset = offset + len(chunk)
        now_ts = datetime.now(timezone.utc).timestamp()
        reported = {
            k: v for k, v in state["reported"].items()
            if isinstance(v, (int, float)) and now_ts - v < DEDUP_WINDOW_S
        }
        fresh = []
        for line in chunk.decode("utf-8", errors="replace").splitlines():
            line = line.strip()
            if not line:
                continue
            try:
                e = json.loads(line)
            except ValueError:
                continue
            if not isinstance(e, dict) or e.get("level") != "error":
                continue
            key = _dedup_key(e)
            if key in reported:
                continue
            reported[key] = now_ts
            fresh.append({
                "ts": e.get("ts") or _now_iso(),
                "module": e.get("module") or "unknown",
                "level": "error",
                "summary": str(e.get("summary") or "unspecified")[:200],
            })
        _save_state(args.state_file, {"offset": new_offset, "reported": reported})
        if not fresh:
            return 0  # 无新 error：静默
        with open(args.alerts_file, "a", encoding="utf-8") as f:
            for e in fresh:
                f.write(json.dumps(e, ensure_ascii=False, sort_keys=True) + "\n")
        print(json.dumps(
            {"status": "NEW_ERRORS", "new_errors": len(fresh), "errors": fresh},
            ensure_ascii=False, sort_keys=True,
        ))
        return 0
    except OSError as e:
        print(json.dumps({"status": "ERROR", "error": str(e)}, ensure_ascii=False), file=sys.stderr)
        return 2


if __name__ == "__main__":
    raise SystemExit(main())

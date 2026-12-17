#!/usr/bin/env python3
"""rtk health and savings report for every agent group in this NanoClaw install.

Usage (from the project root):
    python3 .claude/skills/rtk-check/scripts/rtk-report.py [--since YYYY-MM-DD]

Read-only. For each group under data/v2-sessions/ it reports:
  - wiring: rtk mount in the container config, PATH / hook / env in settings.json
  - hook activity from the Claude transcripts: Bash calls, how many rtk rewrote,
    which rtk filters ran, error rates with and without rtk, and the most common
    commands rtk left alone (candidates for a filter)
  - measured savings from the group's persistent rtk database, when it has one
"""
import argparse
import collections
import datetime as dt
import glob
import json
import os
import re
import shlex
import subprocess
import sys

ROOT = os.getcwd()
SESSIONS = os.path.join(ROOT, "data", "v2-sessions")
RTK_BIN = os.path.expanduser("~/.local/share/nanoclaw-tools/rtk/rtk")
CONTAINER_RTK = "/workspace/extra/rtk"
# One persistent rtk database per provider state dir: Claude sets RTK_DB_PATH in
# settings.json; on Cursor and Codex the image's rtk wrapper picks their dir.
DB_RELS = {
    "claude": os.path.join(".claude-shared", "rtk", "history.db"),
    "cursor": os.path.join(".cursor-shared", "rtk", "history.db"),
    "codex": os.path.join(".codex-shared", "rtk", "history.db"),
}


def q(sql):
    out = subprocess.run(
        ["pnpm", "exec", "tsx", "scripts/q.ts", "data/v2.db", sql],
        capture_output=True, text=True, cwd=ROOT,
    )
    return [l.split("|") for l in out.stdout.strip().splitlines() if l]


def group_names():
    names = {}
    for row in q("select id, coalesce(nullif(name, ''), folder) from agent_groups"):
        if len(row) >= 2:
            names[row[0]] = row[1]
    return names


def mounts_rtk(group_id):
    rows = q(f"select additional_mounts from container_configs where agent_group_id = '{group_id}'")
    blob = "".join("|".join(r) for r in rows)
    return "nanoclaw-tools/rtk" in blob


def settings_status(group_dir):
    path = os.path.join(group_dir, ".claude-shared", "settings.json")
    try:
        s = json.load(open(path))
    except Exception as e:  # noqa: BLE001
        return {"error": str(e)}
    env = s.get("env", {})
    hooks = json.dumps(s.get("hooks", {}).get("PreToolUse", []))
    return {
        "path_ok": env.get("PATH", "").startswith(CONTAINER_RTK + ":"),
        "hook_ok": "rtk hook claude" in hooks,
        "db_env": env.get("RTK_DB_PATH"),
        "warn_suppressed": env.get("RTK_SUPPRESS_HOOK_WARNING") == "1",
    }


def head_of(cmd):
    """First program name of a shell command, skipping cd/env prefixes."""
    try:
        parts = shlex.split(cmd, posix=True)
    except ValueError:
        parts = cmd.split()
    skip = {"cd", "env", "sudo", "timeout", "time", "&&", ";"}
    i = 0
    while i < len(parts):
        p = parts[i]
        if p in ("&&", ";", "||", "|"):
            i += 1
            continue
        if p == "cd":
            i += 2
            continue
        if p in skip or re.match(r"^[A-Z_]+=", p):
            i += 1
            continue
        return os.path.basename(p)
    return "?"


def scan_transcripts(group_dir, since):
    stats = collections.Counter()
    filters = collections.Counter()
    untouched = collections.Counter()
    rewritten_ids = set()
    bash_cmds = {}
    results = {}
    files = glob.glob(os.path.join(group_dir, ".claude-shared", "projects", "**", "*.jsonl"), recursive=True)
    files = [f for f in files if dt.datetime.fromtimestamp(os.path.getmtime(f)) >= since]
    for f in files:
        with open(f, errors="replace") as fh:
            for line in fh:
                try:
                    o = json.loads(line)
                except ValueError:
                    continue
                ts = o.get("timestamp")
                if ts:
                    try:
                        if dt.datetime.fromisoformat(ts.replace("Z", "+00:00")).replace(tzinfo=None) < since:
                            continue
                    except ValueError:
                        pass
                att = o.get("attachment") or {}
                if att.get("hookName") == "PreToolUse:Bash" and "RTK auto-rewrite" in (att.get("stdout") or ""):
                    rewritten_ids.add(att.get("toolUseID"))
                    try:
                        new = json.loads(att["stdout"])["hookSpecificOutput"]["updatedInput"]["command"]
                        for m in re.finditer(r"(?:^|[;&|]\s*)rtk\s+([a-z][\w-]*)", new):
                            filters[m.group(1)] += 1
                    except (ValueError, KeyError, TypeError):
                        pass
                    continue
                if att.get("hookName") == "PreToolUse:Bash" and att.get("exitCode") not in (0, None):
                    stats["hook_errors"] += 1
                content = (o.get("message") or {}).get("content")
                if not isinstance(content, list):
                    continue
                for b in content:
                    if b.get("type") == "tool_use" and b.get("name") == "Bash":
                        bash_cmds[b.get("id")] = b.get("input", {}).get("command", "")
                    elif b.get("type") == "tool_result":
                        text = json.dumps(b.get("content", ""))
                        results[b.get("tool_use_id")] = (bool(b.get("is_error")), text)
    for tid, cmd in bash_cmds.items():
        stats["bash"] += 1
        err, text = results.get(tid, (False, ""))
        if tid in rewritten_ids:
            stats["rewritten"] += 1
            stats["rewritten_err"] += err
        else:
            stats["plain_err"] += err
            untouched[head_of(cmd)] += 1
        if "rtk: not found" in text or "rtk: command not found" in text:
            stats["rtk_missing"] += 1
    stats["files"] = len(files)
    return stats, filters, untouched


def measured_savings(group_dir, rel):
    db = os.path.join(group_dir, rel)
    if not os.path.exists(db) or not os.access(RTK_BIN, os.X_OK):
        return None
    out = subprocess.run(
        [RTK_BIN, "gain", "-f", "json"], capture_output=True, text=True,
        env={**os.environ, "RTK_DB_PATH": db, "RTK_SUPPRESS_HOOK_WARNING": "1"},
    )
    try:
        return json.loads(out.stdout)["summary"]
    except (ValueError, KeyError):
        return None


SINCE = None  # set in main()


def cursor_rtk_misses(group_dir):
    """Cursor has no Claude transcript: count its completed shell calls since
    --since, and how many printed "rtk: command not found" (PATH broken)."""
    import sqlite3
    out = {}
    dbs = glob.glob(os.path.join(group_dir, ".cursor-shared", "projects", "*", "sdk-agent-store", "*", "index.db"))
    missing = shells = 0
    for db in dbs:
        try:
            con = sqlite3.connect(f"file:{db}?mode=ro", uri=True)
            rows = con.execute(
                "select payload_json from run_events where created_at >= ? and payload_json like '%\"name\":\"shell\"%'",
                (SINCE.isoformat(),),
            ).fetchall()
        except sqlite3.Error:
            continue
        for (payload,) in rows:
            try:
                msg = json.loads(payload).get("message") or {}
            except ValueError:
                continue
            if msg.get("name") != "shell" or msg.get("status") != "completed":
                continue
            shells += 1
            val = (msg.get("result") or {}).get("value") or {}
            text = (val.get("stdout") or "") + (val.get("stderr") or "")
            if "rtk: command not found" in text or "rtk: not found" in text:
                missing += 1
    if shells:
        out["cursor"] = (missing, shells)
    return out


def pct(a, b):
    return f"{100 * a / b:.1f}%" if b else "-"


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--since", default=(dt.date.today() - dt.timedelta(days=7)).isoformat())
    args = ap.parse_args()
    since = dt.datetime.fromisoformat(args.since)
    global SINCE
    SINCE = since

    if not os.path.isdir(SESSIONS):
        sys.exit("Run from the NanoClaw project root.")
    ver = subprocess.run([RTK_BIN, "--version"], capture_output=True, text=True).stdout.strip() if os.access(RTK_BIN, os.X_OK) else "MISSING"
    print(f"rtk report since {args.since}  (host binary: {ver})\n")

    names = group_names()
    for gid, name in sorted(names.items(), key=lambda kv: kv[1]):
        gdir = os.path.join(SESSIONS, gid)
        if not os.path.isdir(gdir):
            continue
        st = settings_status(gdir)
        print(f"== {name} ({gid})")
        print(f"   wiring: mount={'ok' if mounts_rtk(gid) else 'MISSING'}"
              f"  PATH={'ok' if st.get('path_ok') else 'MISSING'}"
              f"  hook={'ok' if st.get('hook_ok') else 'MISSING'}"
              f"  persistent-db={'ok' if st.get('db_env') else 'not set'}"
              f"  warning-suppressed={'yes' if st.get('warn_suppressed') else 'no'}")
        stats, filters, untouched = scan_transcripts(gdir, since)
        b, r = stats["bash"], stats["rewritten"]
        print(f"   transcripts: {stats['files']} files, {b} Bash calls, {r} rewritten by rtk ({pct(r, b)})")
        print(f"   error rate: with rtk {pct(stats['rewritten_err'], r)}, without {pct(stats['plain_err'], b - r)}"
              f"  | rtk-not-found: {stats['rtk_missing']}  | hook failures: {stats['hook_errors']}")
        if filters:
            print("   rtk filters used: " + ", ".join(f"{k} {v}" for k, v in filters.most_common(8)))
        if untouched:
            print("   most common commands rtk left alone: " + ", ".join(f"{k} {v}" for k, v in untouched.most_common(8)))
        any_savings = False
        for provider, rel in DB_RELS.items():
            s = measured_savings(gdir, rel)
            if s and s.get("total_commands"):
                any_savings = True
                print(f"   measured savings ({provider}): {s['total_commands']} commands,"
                      f" {s['total_input']:,} -> {s['total_output']:,} tokens,"
                      f" saved {s['total_saved']:,} ({s['avg_savings_pct']:.1f}% avg)")
        if not any_savings:
            print("   measured savings: no persistent data yet")
        for prov, missing in cursor_rtk_misses(gdir).items():
            print(f"   {prov} shells: {missing[1]} completed, rtk-not-found {missing[0]}")
        print()


if __name__ == "__main__":
    main()

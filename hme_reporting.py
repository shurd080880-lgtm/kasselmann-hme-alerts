"""Independent, opt-in incident reporting; no OneSignal calls or alert state."""
import json
import math
import os
import sqlite3
import threading
import time
import urllib.request
import uuid
from contextlib import closing
from datetime import datetime
from pathlib import Path
from zoneinfo import ZoneInfo

THRESHOLDS = (250, 300, 400, 500)
TZ = ZoneInfo("America/New_York")
MAX_GAP = 180  # seconds: do not assume continuity through missing data
SYNC_SECONDS = 120
SCHEMA = """
CREATE TABLE IF NOT EXISTS incidents (
 id TEXT PRIMARY KEY, store TEXT NOT NULL, threshold INTEGER NOT NULL,
 month TEXT NOT NULL, started REAL NOT NULL, last_seen REAL NOT NULL,
 peak REAL NOT NULL, status TEXT NOT NULL, version INTEGER NOT NULL,
 synced INTEGER NOT NULL DEFAULT 0
);
CREATE UNIQUE INDEX IF NOT EXISTS one_open ON incidents(store,threshold)
 WHERE status='open';
CREATE TABLE IF NOT EXISTS coverage (key TEXT PRIMARY KEY, value REAL NOT NULL);
"""

def local(ts):
    return datetime.fromtimestamp(ts, TZ)

def month(ts):
    return local(ts).strftime("%Y-%m")

def iso(ts):
    return local(ts).isoformat(timespec="seconds")

def active(ts):
    return 7 <= local(ts).hour < 21

def measurement(value):
    return (isinstance(value, (int, float)) and not isinstance(value, bool)
            and math.isfinite(value) and value >= 0)

class IncidentReporter:
    def __init__(self, path, stores, url="", secret=""):
        self.path = str(path)
        self.stores = tuple(stores)
        self.url, self.secret = url, secret
        with closing(self.connect()) as db:
            db.execute("PRAGMA journal_mode=WAL")
            db.executescript(SCHEMA)

    def connect(self):
        db = sqlite3.connect(self.path, timeout=0.25)
        db.row_factory = sqlite3.Row
        return db

    def observe(self, readings, now):
        """Fail open: a reporting failure must never stop normal alerts."""
        try:
            self.record(readings, now)
        except Exception as exc:
            print(f"HME reporting capture failed ({type(exc).__name__}); alerts continue.", flush=True)

    def record(self, readings, now):
        with closing(self.connect()) as db, db:
            opened = {(r["store"], r["threshold"]): r for r in
                      db.execute("SELECT * FROM incidents WHERE status='open'")}
            in_window = active(now)
            valid = {s: readings[s] for s in self.stores
                     if s in readings and measurement(readings[s])} if in_window else {}
            if valid:
                db.execute("INSERT OR IGNORE INTO coverage VALUES ('first', ?)", (now,))
                db.execute("INSERT OR REPLACE INTO coverage VALUES ('last', ?)", (now,))
            for store in self.stores:
                avg = valid.get(store)
                for threshold in THRESHOLDS:
                    row = opened.get((store, threshold))
                    reason = None
                    if row:
                        if not in_window:
                            reason = "window ended"
                        elif row["month"] != month(now) or local(row["last_seen"]).date() != local(now).date():
                            reason = "window ended"
                        elif now - row["last_seen"] > MAX_GAP:
                            reason = "data gap"
                        elif avg is not None and avg <= threshold:
                            reason = "recovered"
                        if reason:
                            db.execute("UPDATE incidents SET status=?,version=version+1 WHERE id=?",
                                       (reason, row["id"]))
                            row = None
                    if avg is None or avg <= threshold:
                        continue
                    if row:
                        if now >= row["last_seen"]:
                            db.execute("UPDATE incidents SET last_seen=?,peak=max(peak,?),version=version+1 WHERE id=?",
                                       (now, avg, row["id"]))
                    else:
                        db.execute("""INSERT INTO incidents
                            (id,store,threshold,month,started,last_seen,peak,status,version)
                            VALUES (?,?,?,?,?,?,?,'open',1)""",
                            (str(uuid.uuid4()), store, threshold, month(now), now, now, avg))

    def pending(self):
        with closing(self.connect()) as db:
            rows = db.execute("SELECT * FROM incidents WHERE version>synced ORDER BY rowid LIMIT 100").fetchall()
            coverage = dict(db.execute("SELECT key,value FROM coverage").fetchall())
        items = [{"id": r["id"], "store": r["store"], "threshold": r["threshold"],
                  "month": r["month"], "started": iso(r["started"]),
                  "last_seen": iso(r["last_seen"]), "peak": r["peak"],
                  "duration_seconds": max(0, round(r["last_seen"]-r["started"])),
                  "status": r["status"], "version": r["version"]} for r in rows]
        return items, {k: iso(v) for k, v in coverage.items()}

    def acknowledge(self, items):
        with closing(self.connect()) as db, db:
            db.executemany("UPDATE incidents SET synced=max(synced,?) WHERE id=?",
                           [(r["version"], r["id"]) for r in items])

    def sync_once(self, heartbeat=False):
        items, coverage = self.pending()
        if not items and not heartbeat:
            return 0
        payload = {"secret": self.secret, "incidents": items, "coverage": coverage}
        req = urllib.request.Request(self.url, data=json.dumps(payload).encode(),
            headers={"Content-Type": "application/json"}, method="POST")
        with urllib.request.urlopen(req, timeout=25) as response:
            result = json.load(response)
        if result.get("ok") is not True or set(result.get("ack", [])) != {r["id"] for r in items}:
            raise RuntimeError("Reporting webhook did not acknowledge batch")
        self.acknowledge(items)
        return len(items)

    def sync_loop(self):
        last_heartbeat = 0
        while True:
            try:
                heartbeat = time.monotonic() - last_heartbeat >= 300
                count = self.sync_once(heartbeat)
                if heartbeat:
                    last_heartbeat = time.monotonic()
                if count:
                    print(f"HME reporting synced {count} incident rows.", flush=True)
            except Exception as exc:
                print(f"HME reporting sync failed ({type(exc).__name__}); retained for retry.", flush=True)
            time.sleep(SYNC_SECONDS)

def start_reporting(stores):
    # GitHub Actions remains unchanged; only the explicitly configured Railway
    # service may own the incident database and upload incident reports.
    if os.environ.get("HME_REPORTING_ENABLED") != "1" or os.environ.get("GITHUB_ACTIONS") == "true":
        return None
    try:
        path = Path(os.environ["HME_REPORT_DB"])
        url = os.environ["HME_REPORT_WEBHOOK_URL"].strip()
        secret = os.environ["HME_REPORT_WEBHOOK_SECRET"].strip()
        if not path.is_absolute() or not path.parent.is_dir() or not url.startswith("https://") or not secret:
            raise ValueError("Invalid reporting configuration")
        reporter = IncidentReporter(path, stores, url, secret)
        threading.Thread(target=reporter.sync_loop, daemon=True, name="hme-report-sync").start()
        print("HME incident reporting enabled.", flush=True)
        return reporter
    except Exception as exc:
        print(f"HME reporting disabled: configuration/startup failed ({type(exc).__name__}); alerts continue.", flush=True)
        return None

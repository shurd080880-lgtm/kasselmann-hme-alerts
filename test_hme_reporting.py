import os
import tempfile
import unittest
from datetime import datetime
from unittest.mock import patch
from zoneinfo import ZoneInfo
from contextlib import closing
import hme_monitor as monitor
from hme_reporting import IncidentReporter, start_reporting

STORES=list(monitor.STORE_TARGETS)
def ts(day=1,hour=7,minute=0,month=12):
    return datetime(2026,month,day,hour,minute,tzinfo=ZoneInfo("America/New_York")).timestamp()

class ReportingTests(unittest.TestCase):
    def setUp(self):
        self.tmp=tempfile.TemporaryDirectory()
        self.path=os.path.join(self.tmp.name,"incidents.sqlite")
        self.r=IncidentReporter(self.path,STORES)
        self.a,self.b=STORES[:2]
    def tearDown(self):
        self.tmp.cleanup()
    def rows(self):
        with closing(self.r.connect()) as db:
            return [dict(r) for r in db.execute("SELECT * FROM incidents ORDER BY rowid")]
    def test_independent_thresholds_and_recovery(self):
        t=ts()
        for i,val in enumerate([250,251,300,301,501,550,400,510,250,501]):
            self.r.record({self.a:val},t+i*60)
        rows=self.rows()
        self.assertEqual([sum(r["threshold"]==n for r in rows) for n in (250,300,400,500)],[2,2,3,3])
        high=[r for r in rows if r["threshold"]==500]
        self.assertEqual(high[0]["peak"],550)
        self.assertEqual(high[0]["last_seen"]-high[0]["started"],60)
        self.assertEqual(high[0]["status"],"recovered")
    def test_all_eight_and_unknown_store(self):
        self.r.record({**dict.fromkeys(STORES,501),"unknown":999},ts())
        self.assertEqual(len(self.rows()),32)
        self.assertEqual({r["store"] for r in self.rows()},set(STORES))
    def test_restart_no_duplicate_and_ack_version(self):
        t=ts()
        self.r.record({self.a:501},t)
        items,_=self.r.pending()
        self.r=IncidentReporter(self.path,STORES)
        self.r.record({self.a:600},t+60)
        self.r.acknowledge(items)
        self.assertEqual(len(self.rows()),4)
        pending,_=self.r.pending()
        self.assertEqual(len(pending),4)
        self.assertTrue(all(x["version"]==2 for x in pending))
        self.r.acknowledge(pending)
        self.assertEqual(self.r.pending()[0],[])
    def test_window_month_and_gaps(self):
        self.r.record({self.a:501},ts(hour=6,minute=59))
        self.assertEqual(len(self.rows()),0)
        t=ts(day=30,hour=20,minute=58,month=11)
        self.r.record({self.a:501},t)
        self.r.record({},t+60)
        self.r.record({self.a:600},t+120) # 9 PM, close
        self.r.record({self.a:501},ts())
        self.r.record({},ts(minute=1))
        self.r.record({self.a:501},ts(minute=2))
        self.r.record({self.a:501},ts(minute=6))
        self.assertEqual(len(self.rows()),12)
        self.assertEqual({r["month"] for r in self.rows()},{"2026-11","2026-12"})
        self.assertEqual(sum(r["status"]=="data gap" for r in self.rows()),4)
    def test_invalid_values_do_not_create(self):
        self.r.record({self.a:float("nan"),self.b:float("inf")},ts())
        self.assertEqual(self.rows(),[])
    def test_bad_ack_retries(self):
        import io
        self.r.url="https://example.invalid"
        self.r.record({self.a:301},ts())
        with patch("urllib.request.urlopen",return_value=io.BytesIO(b'{"ok":false}')):
            with self.assertRaises(RuntimeError): self.r.sync_once()
        self.assertEqual(len(self.r.pending()[0]),2)
        import json
        ids=[r["id"] for r in self.r.pending()[0]]
        with patch("urllib.request.urlopen",return_value=io.BytesIO(json.dumps({"ok":True,"ack":ids}).encode())):
            self.assertEqual(self.r.sync_once(),2)
        self.assertEqual(self.r.pending()[0],[])
    def test_github_and_disabled_guard(self):
        with patch.dict(os.environ,{"HME_REPORTING_ENABLED":"1","GITHUB_ACTIONS":"true"},clear=True):
            self.assertIsNone(start_reporting(STORES))
        with patch.dict(os.environ,{},clear=True):
            self.assertIsNone(start_reporting(STORES))
    def test_alert_regression(self):
        state={}
        with patch.object(monitor,"send_push",return_value=True) as push:
            for t in (0,60,120,180,240,300,360):
                monitor.process_readings(state,{self.a:250},t)
            self.assertEqual(push.call_count,1)
            monitor.process_readings(state,{self.a:249},420)
            for t in (480,540,600,660,720,780):
                monitor.process_readings(state,{self.a:250},t)
            self.assertEqual(push.call_count,2)
    def test_capture_failure_fail_open(self):
        with patch.object(self.r,"record",side_effect=OSError):
            self.r.observe({self.a:501},ts())

if __name__=="__main__":
    unittest.main()

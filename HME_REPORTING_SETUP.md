# Kasselmann HME incident reports — deployment checklist

This add-on is disabled by default. It does not change the OneSignal push rule,
location targeting, labor settings, existing alert webhook, or notification window.
Do not merge/deploy until the configuration and smoke test below are ready.

## What is counted

- All eight existing HME store names, using their current-hour average.
- Within 7 AM–9 PM Eastern, an observed value strictly greater than 250, 300,
  400 or 500 seconds begins an incident for that threshold independently.
  No five-minute qualification is required for reporting. At or below a threshold
  ends that threshold's incident. The push rule is still **at or above 250 for five minutes**.
- 510 seconds counts once in each of the four threshold columns, not four
  separate 500-second incidents. A return to 450 ends only the >500 incident;
  climbing above 500 later counts another >500 incident.
- Each incident is dated in Eastern time, includes first/last above-threshold
  observation, highest observed value, observed span and closure reason. A data
  gap over 180 seconds, a new local date, or the end of the monitoring window
  ends continuity. The next above-threshold sample starts a new observed incident.
  The observed span is not an exact elapsed time and excludes unobserved time.
- SQLite preserves open incidents/retry state across Railway restarts if the
  database is on a persistent volume. The sheet receives idempotent row upserts,
  not an extra row for each poll. Network failure retains unsynced records.
- Counts start at activation; past alert logs cannot reconstruct all four
  thresholds. Missing observations may hide incidents or split continuous ones.
  Coverage timestamps are overall earliest/latest good observations, not proof
  of full coverage for a month or every location.

## 1. Private Google Sheet and Apps Script

1. Create a new private Google spreadsheet, e.g. **Kasselmann HME Incident Reports**.
   Do not reuse the script serving existing notification logging or device registration.
2. Open Extensions > Apps Script. Replace the new project's default Code.gs
   with the contents of `HME_Incident_Reports.gs` in this repository.
3. In Project Settings > Script Properties, add:
   - `REPORT_SPREADSHEET_ID`: the spreadsheet ID from its URL.
   - `REPORT_WEBHOOK_SECRET`: a new long random secret (32+ random bytes).
   - Optional `REPORT_FOLDER_ID`: a private Drive folder ID for PDFs.
     Otherwise setup creates a folder named Kasselmann HME Monthly Reports.
4. Run `setupReporting` once in the editor and authorize it. It creates the MTD
   sheet and a daily trigger around 9 AM Eastern (Apps Script time triggers
   are approximate). Reload the sheet to see the HME Reports menu.
5. Deploy > New deployment > Web app; Execute as Me; access Anyone (including
   unauthenticated callers if allowed by your organization). The spreadsheet and
   Drive folder themselves remain private. The webhook rejects requests without
   the secret. Copy the deployed /exec URL. If policy disallows public web apps,
   this integration needs an alternative authenticated endpoint; do not relax
   organizational sharing policy.
6. PDFs for the previous calendar month are created on the first day of the
   new month by the daily trigger, then refreshed if that month's summary
   changes. Use HME Reports > Export completed month PDF for older months.
   The PDF includes eight stores, all four counts, peak incident average, and
   a per-store sentence for the >500 count. PDFs are saved in Drive, not emailed.
   Share the private folder only with the intended managers.

## 2. Railway configuration

Use the existing **continuous HME monitor** service, not the labor service.
Attach a persistent volume to that service, for example mounted at `/data`.
Set these service variables (not in public GitHub):

| Variable | Value |
| --- | --- |
| HME_REPORTING_ENABLED | 1 |
| HME_REPORT_DB | /data/hme-incidents.sqlite |
| HME_REPORT_WEBHOOK_URL | the new Apps Script /exec URL |
| HME_REPORT_WEBHOOK_SECRET | same new secret as Script Properties |

Leave ONESIGNAL_API_KEY, GOOGLE_SHEET_WEBHOOK_URL and
GOOGLE_SHEET_WEBHOOK_SECRET as they are. Keep the start command
`python hme_monitor.py` and a single Railway replica. The add-on uses only the
Python standard library. SQLite state and historical reports are never committed
to public GitHub. A volume may have a hosting cost.

**Important:** the repository also has a scheduled GitHub Actions monitor
that was observed committing alert state. The add-on refuses to run in Actions,
even if the reporting flag is accidentally set there. Confirm Railway is the
continuous monitor and decide whether the redundant Actions alert sender should
remain active separately; this change intentionally does not alter it.

## 3. Test and release

Local checks (no real push, no real webhook):
```sh
python -m unittest -v test_hme_reporting.py
node test_hme_reports.js
```
After merging and deploying with the flag set:
- Railway logs should say HME incident reporting enabled. A real above-threshold
  sample creates incident rows under Incidents YYYY-MM. A heartbeat with no
  incidents still updates coverage and Month to Date.
- Confirm all eight locations appear in Month to Date. Verify the same incident
  ID updates, rather than duplicating, when a reading stays above a threshold.
- Refresh the MTD sheet after a few minutes. Upload is asynchronous, generally
  within two minutes, with retries on errors. Confirm logs show synced rows.
- Verify a normal 250-second/five-minute notification on an opted-in device
  without changing subscriptions. No new push notifications are sent by reports.
- Test PDF export for a completed month with recorded coverage and check the
  private Drive folder. Before a completed month exists, a live export is not
  available; the local tests cover aggregation, not Google authorization/rendering.
- If reporting has any problem, set HME_REPORTING_ENABLED=0 and redeploy.
  Keep the volume so captured data is not lost. Do not delete the existing
  alert webhook or alter phone settings.

// Standalone, private spreadsheet-bound Apps Script. Do not replace alert logger.
const ZONE = 'America/New_York';
const LIMITS = [250, 300, 400, 500];
const STORES = ['Pendleton-Kasselmann','LaGrange -Kasselmann','Veterans-Kasselmann',
  'Eminence - Kasselmann','Hanover- Kasselmann','Clarksville-Kasselmann',
  'Buckner-Kasselmann','Madison- Kasselmann'];
const HEADERS = ['Incident ID','Location','Threshold (seconds)','Month','First observed (ET)',
  'Last observed above (ET)','Peak seconds','Observed span (seconds)','Status','Version'];
const SUMMARY = 'Month to Date';

function props() { return PropertiesService.getScriptProperties(); }
function book() { return SpreadsheetApp.openById(props().getProperty('REPORT_SPREADSHEET_ID')); }
function nowMonth() { return Utilities.formatDate(new Date(), ZONE, 'yyyy-MM'); }
function previousMonth() {
  const parts = nowMonth().split('-').map(Number);
  return Utilities.formatDate(new Date(Date.UTC(parts[0], parts[1]-2, 15)), 'UTC', 'yyyy-MM');
}
function validMonth(m) { return typeof m === 'string' && /^\d{4}-(0[1-9]|1[0-2])$/.test(m); }
function output(obj) { return ContentService.createTextOutput(JSON.stringify(obj))
  .setMimeType(ContentService.MimeType.JSON); }
function ensureTable(ss, name, headers) {
  let sh = ss.getSheetByName(name);
  if (!sh) sh = ss.insertSheet(name);
  if (sh.getLastRow() === 0) {
    sh.getRange(1,1,1,headers.length).setValues([headers]).setFontWeight('bold');
    sh.setFrozenRows(1);
    // Keep month and ISO timestamps as literal text, rather than spreadsheet dates.
    if (name.indexOf('Incidents ') === 0) sh.getRange('D:F').setNumberFormat('@');
  }
  return sh;
}
function validate(r) {
  return r && typeof r.id === 'string' && /^[a-f0-9-]{36}$/.test(r.id) &&
    STORES.includes(r.store) && LIMITS.includes(r.threshold) && validMonth(r.month) &&
    typeof r.started === 'string' && r.started.slice(0,7) === r.month &&
    typeof r.last_seen === 'string' && r.last_seen.slice(0,7) === r.month &&
    Number.isFinite(Date.parse(r.started)) && Number.isFinite(Date.parse(r.last_seen)) &&
    Date.parse(r.last_seen) >= Date.parse(r.started) &&
    Number.isFinite(r.peak) && r.peak > r.threshold &&
    Number.isInteger(r.duration_seconds) && r.duration_seconds >= 0 &&
    ['open','window ended','data gap','recovered'].includes(r.status) &&
    Number.isInteger(r.version) && r.version > 0;
}
function rowFor(r) {
  return [r.id,r.store,r.threshold,r.month,r.started,r.last_seen,r.peak,
    r.duration_seconds,r.status,r.version];
}
function monthRows(ss, m) {
  const sh = ss.getSheetByName('Incidents '+m);
  return sh && sh.getLastRow()>1 ? sh.getRange(2,1,sh.getLastRow()-1,10).getValues() : [];
}
// Idempotent updates by incident ID, older retry versions cannot overwrite new ones.
function upsert(ss, incidents) {
  const groups = {};
  incidents.forEach(r => { if (!groups[r.month]) groups[r.month] = []; groups[r.month].push(r); });
  Object.keys(groups).forEach(m => {
    const sh = ensureTable(ss, 'Incidents '+m, HEADERS);
    const existing = monthRows(ss,m);
    const byId = new Map(existing.map((r,i)=>[String(r[0]),{row:i+2,version:Number(r[9])}]));
    const incoming = new Map();
    groups[m].forEach(r => {
      if (!incoming.has(r.id) || incoming.get(r.id).version < r.version) incoming.set(r.id,r);
    });
    const adds = [];
    incoming.forEach(r => {
      const prior = byId.get(r.id);
      if (!prior) adds.push(rowFor(r));
      else if (r.version > prior.version) sh.getRange(prior.row,1,1,10).setValues([rowFor(r)]);
    });
    if (adds.length) {
      const start=sh.getLastRow()+1, needed=start+adds.length-1;
      if(needed>sh.getMaxRows()) sh.insertRowsAfter(sh.getMaxRows(),needed-sh.getMaxRows());
      sh.getRange(start,1,adds.length,10).setValues(adds);
    }
  });
}
function summarize(rows) {
  const counts = new Map(STORES.map(s=>[s,[0,0,0,0]]));
  const peaks = new Map(STORES.map(s=>[s,null]));
  const seen = new Set();
  rows.forEach(r=>{
    const i=LIMITS.indexOf(Number(r[2]));
    if (seen.has(r[0]) || !counts.has(r[1]) || i<0) return;
    seen.add(r[0]);
    counts.get(r[1])[i]++;
    const old=peaks.get(r[1]);
    peaks.set(r[1],old===null?Number(r[6]):Math.max(old,Number(r[6])));
  });
  return STORES.map(s=>[s,...counts.get(s),peaks.get(s)===null?'—':peaks.get(s)]);
}
function coverageText() {
  const p=props();
  return 'Reporting first observed: '+(p.getProperty('FIRST_SAMPLE')||'not yet recorded')+
    ' | Latest observed: '+(p.getProperty('LAST_SAMPLE')||'not yet recorded')+
    '. Counts reflect observed samples, not guaranteed complete coverage; missing periods may undercount or split incidents.';
}
function refreshMTD(ss) {
  const m=nowMonth();
  let sh=ss.getSheetByName(SUMMARY);
  if(!sh) sh=ss.insertSheet(SUMMARY);
  const values=summarize(monthRows(ss,m));
  sh.getRange(1,1,1,6).setValues([['Kasselmann HME | '+m,'','','','','']]).setFontWeight('bold');
  sh.getRange(2,1,1,6).setValues([['Location','>250','>300','>400','>500','Peak incident seconds']]).setFontWeight('bold');
  sh.getRange(3,1,values.length,6).setValues(values);
  sh.getRange(12,1).setValue(coverageText());
  sh.getRange(13,1).setValue('7 AM–9 PM Eastern; one incident per continuous observed excursion per threshold. Counts overlap, do not sum across thresholds.');
  sh.setFrozenRows(2);
  sh.setColumnWidth(1,245);
  sh.setColumnWidths(2,4,85);
  sh.setColumnWidth(6,160);
}
function updateCoverage(c) {
  const p=props();
  ['first','last'].forEach(k=>{
    const v=c && c[k];
    if(typeof v!=='string'||!Number.isFinite(Date.parse(v))) return;
    const key=k.toUpperCase()+'_SAMPLE', old=p.getProperty(key);
    if(!old || (k==='first'?Date.parse(v)<Date.parse(old):Date.parse(v)>Date.parse(old))) p.setProperty(key,v);
  });
}
function doPost(e) {
  let lock;
  try {
    const b=JSON.parse(e.postData.contents);
    const secret=props().getProperty('REPORT_WEBHOOK_SECRET');
    if (!secret || b.secret!==secret) return output({ok:false,error:'unauthorized'});
    if(!Array.isArray(b.incidents)||b.incidents.length>100||!b.incidents.every(validate))
      return output({ok:false,error:'invalid batch'});
    lock=LockService.getScriptLock();
    lock.waitLock(15000);
    const ss=book();
    upsert(ss,b.incidents);
    updateCoverage(b.coverage);
    refreshMTD(ss);
    SpreadsheetApp.flush();
    return output({ok:true,ack:b.incidents.map(r=>r.id)});
  } catch(err) {
    console.error('Incident sync failed: '+err.message);
    return output({ok:false,error:'sync failed'});
  } finally { if(lock && lock.hasLock()) lock.releaseLock(); }
}
// Run setup once from the editor, then authorize Drive/Docs/Sheets and triggers.
function setupReporting() {
  const p=props();
  if(!p.getProperty('REPORT_SPREADSHEET_ID') || !p.getProperty('REPORT_WEBHOOK_SECRET'))
    throw Error('Set REPORT_SPREADSHEET_ID and REPORT_WEBHOOK_SECRET in Script Properties first.');
  if(!p.getProperty('REPORT_FOLDER_ID'))
    p.setProperty('REPORT_FOLDER_ID',DriveApp.createFolder('Kasselmann HME Monthly Reports').getId());
  refreshMTD(book());
  ScriptApp.getProjectTriggers().filter(t=>t.getHandlerFunction()==='dailyReporting')
    .forEach(t=>ScriptApp.deleteTrigger(t));
  ScriptApp.newTrigger('dailyReporting').timeBased().everyDays(1).atHour(9).inTimezone(ZONE).create();
}
function dailyReporting() {
  const ss=book();
  const lock=LockService.getScriptLock();
  lock.waitLock(15000);
  try { refreshMTD(ss); SpreadsheetApp.flush(); } finally { lock.releaseLock(); }
  const m=previousMonth(), first=props().getProperty('FIRST_SAMPLE');
  if(first && first.slice(0,7)<=m) exportMonthlyPDF(m);
}
function exportMonthlyPDF(m) {
  if(!validMonth(m) || m>=nowMonth()) throw Error('Select a completed month (YYYY-MM).');
  const first=props().getProperty('FIRST_SAMPLE');
  if(!first || first.slice(0,7)>m) throw Error('No reporting coverage recorded for this month.');
  const lock=LockService.getScriptLock();
  lock.waitLock(15000);
  let rows;
  try { rows=monthRows(book(),m); } finally { lock.releaseLock(); }
  const values=summarize(rows);
  const name='Kasselmann HME Monthly Report '+m+'.pdf';
  const folder=DriveApp.getFolderById(props().getProperty('REPORT_FOLDER_ID'));
  // Daily retries refresh the prior month if delayed records change its summary.
  const fingerprint=JSON.stringify(values);
  const key='PDF_SUMMARY_'+m;
  const existing=folder.getFilesByName(name);
  if(props().getProperty(key)===fingerprint && existing.hasNext()) return existing.next().getUrl();
  const doc=DocumentApp.create('HME report temporary '+m);
  try {
    const body=doc.getBody();
    body.appendParagraph('Kasselmann HME Monthly Report').setHeading(DocumentApp.ParagraphHeading.HEADING1);
    body.appendParagraph(m+' | Current-hour drive-thru average | 7 AM–9 PM Eastern');
    body.appendParagraph('Incidents counted once per continuous observed excursion, separately at each strict threshold. Counts overlap.');
    const table=body.appendTable([['Location','>250','>300','>400','>500','Peak (sec)'],
      ...values.map(r=>r.map(String))]);
    for(let j=0;j<6;j++) table.getRow(0).getCell(j).editAsText().setBold(true);
    values.forEach(r=>body.appendParagraph(r[0]+': went above 500 seconds '+r[4]+' time(s) this month.'));
    body.appendParagraph(coverageText());
    body.appendParagraph('Reporting is based on observed samples; no historical backfill. A data gap over three minutes ends an observed incident. Peak is the highest recorded incident average.');
    doc.saveAndClose();
    const blob=DriveApp.getFileById(doc.getId()).getAs(MimeType.PDF).setName(name);
    const replacement=folder.createFile(blob);
    const old=folder.getFilesByName(name);
    while(old.hasNext()) { const f=old.next(); if(f.getId()!==replacement.getId()) f.setTrashed(true); }
    props().setProperty(key,fingerprint);
    return replacement.getUrl();
  } finally { DriveApp.getFileById(doc.getId()).setTrashed(true); }
}
function onOpen() {
  SpreadsheetApp.getUi().createMenu('HME Reports').addItem('Refresh month to date','refreshFromMenu')
    .addItem('Export completed month PDF','exportFromMenu').addToUi();
}
function refreshFromMenu() {
  const lock=LockService.getScriptLock();
  lock.waitLock(15000);
  try { refreshMTD(book()); SpreadsheetApp.flush(); } finally { lock.releaseLock(); }
}
function exportFromMenu() {
  const ui=SpreadsheetApp.getUi();
  const r=ui.prompt('Completed month','Enter YYYY-MM',ui.ButtonSet.OK_CANCEL);
  if(r.getSelectedButton()===ui.Button.OK) ui.alert(exportMonthlyPDF(r.getResponseText().trim()));
}

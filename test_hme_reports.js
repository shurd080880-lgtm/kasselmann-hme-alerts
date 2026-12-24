const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const ctx = vm.createContext({console});
vm.runInContext(fs.readFileSync('HME_Incident_Reports.gs','utf8'),ctx);
const run = code => vm.runInContext(code,ctx);
run(`
class Sheet {
  constructor() {this.rows=[];this.max=2;}
  getLastRow(){return this.rows.length}
  getMaxRows(){return this.max}
  insertRowsAfter(n,count){this.max+=count}
  setFrozenRows(){}
  getRange(start,col,count,width){
    const sh=this;
    return {
      setValues(values){values.forEach((r,i)=>sh.rows[start+i-1]=r.slice());return this},
      setFontWeight(){return this},setNumberFormat(){return this},
      getValues(){return sh.rows.slice(start-1,start-1+count)}
    }
  }
}
const ss={sheets:{}, getSheetByName(n){return this.sheets[n]||null},
  insertSheet(n){return this.sheets[n]=new Sheet()}};
const sample=(id,threshold=500,version=1,peak=501)=>({id,store:STORES[0],threshold,version,peak,
  month:'2026-12',started:'2026-12-01T07:00:00-05:00',
  last_seen:'2026-12-01T07:01:00-05:00',duration_seconds:60,status:'open'});
const a=sample('00000000-0000-0000-0000-000000000001');
const b=sample('00000000-0000-0000-0000-000000000002',250);
`);
assert.equal(run('validate(a)'),true);
assert.equal(run('validate({...a,peak:500})'),false);
assert.equal(run('validate({...a,store:"unknown"})'),false);
run('upsert(ss,[a,a,b])');
assert.equal(run('monthRows(ss,"2026-12").length'),2);
run('upsert(ss,[{...a,version:2,peak:600}]);upsert(ss,[a])');
assert.equal(run('monthRows(ss,"2026-12")[0][6]'),600);
assert.equal(run('summarize(monthRows(ss,"2026-12")).length'),8);
assert.equal(run('summarize(monthRows(ss,"2026-12"))[0].slice(1,5).join(",")'),'1,0,0,1');
assert.equal(run('summarize(monthRows(ss,"2026-12"))[0][5]'),600);
assert.equal(run('summarize([])[7].slice(1,5).join(",")'),'0,0,0,0');
assert.equal(run('validMonth("2026-13")'),false);
console.log('Apps Script pure logic: validation, deduplication, stale version, row expansion, summary and zero-count stores passed.');

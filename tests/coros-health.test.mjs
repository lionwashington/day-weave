import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Encoder, Profile } from '../kb/skills/coros-health/node_modules/@garmin/fitsdk/src/index.js';
import {
  calculateSegments, compareLatest, fetchFitForActivity, inspectFitBuffer,
  migrate, rebuild, resolvePaths, sync, validate,
} from '../kb/skills/coros-health/scripts/coros-health.mjs';
import {
  argumentsForTool, normalizeObservations, rebuildWellness, selectWellnessTools,
  syncWellness, validateWellness, wellnessPaths, wellnessTrend,
  wellnessReport, WELLNESS_ALGORITHM_VERSION,
  officialFailure,
} from '../kb/skills/coros-health/scripts/coros-wellness.mjs';

function makeFit({ start = '2026-01-20T00:00:00Z', device = 'PACE 4', finish = 330 } = {}) {
  const encoder = new Encoder();
  const begin = new Date(start);
  encoder.onMesg(Profile.MesgNum.FILE_ID, { type: 'activity', manufacturer: 'development', product: 1, timeCreated: begin });
  const times = [560, 560, 560, 560, 560, finish];
  const hrs = [128, 129, 130, 129, 129, 157];
  let offset = 0;
  for (let i = 0; i < times.length; i += 1) {
    const lapStart = new Date(begin.valueOf() + offset * 1000);
    offset += times[i];
    encoder.onMesg(Profile.MesgNum.LAP, {
      startTime: lapStart, timestamp: new Date(begin.valueOf() + offset * 1000),
      totalElapsedTime: times[i] + (i === 5 ? 2 : 0), totalTimerTime: times[i], totalDistance: 1000,
      avgHeartRate: hrs[i], maxHeartRate: i === 5 ? 173 : hrs[i] + 8,
      avgCadence: i === 5 ? 97 : 84, maxSpeed: i === 5 ? 4.5 : 2.2,
    });
  }
  encoder.onMesg(Profile.MesgNum.SESSION, {
    startTime: begin, timestamp: new Date(begin.valueOf() + offset * 1000), sport: 'running',
    totalElapsedTime: offset + 10, totalTimerTime: offset, totalDistance: 6014,
    avgHeartRate: 132, maxHeartRate: 173, avgCadence: 86, totalCalories: 420,
  });
  encoder.onMesg(Profile.MesgNum.ACTIVITY, { timestamp: new Date(begin.valueOf() + offset * 1000), totalTimerTime: offset, numSessions: 1, type: 'manual' });
  return Buffer.from(encoder.close());
}

function fixture(root, rows) {
  const paths = resolvePaths({ workspace: root, dataRoot: join(root, 'data') });
  mkdirSync(join(paths.root, 'raw', 'fit'), { recursive: true });
  mkdirSync(join(paths.root, 'state'), { recursive: true });
  writeFileSync(paths.activities, `${JSON.stringify(rows, null, 2)}\n`);
  writeFileSync(paths.annotations, '{}\n');
  for (const row of rows) writeFileSync(join(paths.fitDir, `${row.labelId}.fit`), makeFit({ start: `${String(row.date).slice(0, 4)}-${String(row.date).slice(4, 6)}-${String(row.date).slice(6, 8)}T00:00:00Z` }));
  return paths;
}

test('validates FIT signature, declared length and CRC; rejects link JSON', () => {
  const valid = makeFit();
  assert.equal(inspectFitBuffer(valid).valid, true);
  const pseudo = Buffer.from(JSON.stringify({ data: { fileUrl: 'https://example.invalid/a.fit' } }));
  assert.equal(inspectFitBuffer(pseudo).valid, false);
  const damaged = Buffer.from(valid);
  damaged[damaged.length - 1] ^= 0xff;
  assert.equal(inspectFitBuffer(damaged).reason, 'crc_or_integrity_failed');
});

test('follows COROS JSON fileUrl before accepting binary FIT', async () => {
  const valid = makeFit();
  const calls = [];
  const fakeFetch = async (url) => {
    calls.push(String(url));
    if (calls.length === 1) return new Response(JSON.stringify({ data: { fileUrl: 'https://download.invalid/real.fit' } }), { headers: { 'content-type': 'application/json' } });
    return new Response(valid, { headers: { 'content-type': 'application/octet-stream' } });
  };
  const got = await fetchFitForActivity({ apiUrl: 'https://api.invalid' }, 'private-token', { labelId: 'activity-1', sportType: 100 }, fakeFetch);
  assert.equal(calls.length, 2);
  assert.equal(inspectFitBuffer(got).valid, true);
});

test('calculates first-five EF separately from sixth-lap finish', () => {
  const times = [550, 560, 570, 560, 560, 330];
  const hrs = [127, 128, 130, 129, 131, 157];
  const laps = times.map((time, i) => ({ lap_index: i + 1, complete_km: true, distance_m: 1000, timer_time_s: time, elapsed_time_s: time + 2, pace_s_per_km: time, avg_hr: hrs[i], max_hr: hrs[i] + 8, avg_cadence_spm: i === 5 ? 194 : 170, max_speed_mps: i === 5 ? 4.6 : 2.2 }));
  const result = calculateSegments(laps, 6014);
  const expectedHr = times.slice(0, 5).reduce((sum, t, i) => sum + t * hrs[i], 0) / 2800;
  assert.equal(result.steady_5k.timer_time_s, 2800);
  assert.ok(Math.abs(result.steady_5k.avg_hr - expectedHr) < 1e-12);
  assert.ok(Math.abs(result.steady_5k.ef - (((5000 / 2800) * 60) / expectedHr)) < 1e-12);
  assert.equal(result.finish_1k.timer_time_s, 330);
  assert.equal(result.finish_1k.avg_hr, 157);
  assert.equal(result.finish_1k.classification, 'inferred');
  const user = calculateSegments(laps, 6014, { finish_1k: '爽跑' });
  assert.equal(user.finish_1k.classification, 'user');
});

test('rebuild is deterministic and compare groups PACE 2/PACE 4', () => {
  const root = mkdtempSync(join(tmpdir(), 'coros-health-'));
  const rows = [
    { labelId: 'a1', date: 20260101, name: 'Run', sportType: 100, device: 'COROS PACE 2', distance: 6014 },
    { labelId: 'a2', date: 20260115, name: 'Run', sportType: 100, device: 'PACE_4', distance: 6014 },
    { labelId: 'a3', date: 20260120, name: 'Run', sportType: 100, device: 'COROS PACE 4', distance: 6014 },
  ];
  const paths = fixture(root, rows);
  const first = rebuild(paths);
  const hashes = [paths.activitiesJsonl, paths.runningCsv, paths.splitsCsv].map((p) => createHash('sha256').update(readFileSync(p)).digest('hex'));
  const second = rebuild(paths);
  const hashes2 = [paths.activitiesJsonl, paths.runningCsv, paths.splitsCsv].map((p) => createHash('sha256').update(readFileSync(p)).digest('hex'));
  assert.equal(first.parsed, second.parsed);
  assert.equal(second.reused, 3);
  assert.equal(second.recomputed, 0);
  assert.equal(second.skipped, true);
  assert.deepEqual(hashes, hashes2);
  const comparison = compareLatest(paths);
  assert.equal(comparison.ok, true);
  assert.ok(comparison.device_groups['PACE 2']);
  assert.ok(comparison.device_groups['PACE 4']);
  assert.equal(comparison.comparisons.recent_60d.count, 2);
  assert.equal(comparison.comparisons.same_device.count, 1);
});

test('migration preserves 142-byte pseudo-FIT and does not import it', () => {
  const root = mkdtempSync(join(tmpdir(), 'coros-health-migrate-'));
  const legacy = join(root, 'legacy');
  mkdirSync(legacy);
  const row = { labelId: 'legacy-1', date: 20260101, name: 'Run', sportType: 100 };
  writeFileSync(join(legacy, 'activities.json'), JSON.stringify([row]));
  writeFileSync(join(legacy, '20260101_Run_legacy-1.fit'), JSON.stringify({ data: { fileUrl: 'x'.repeat(112) } }).padEnd(142));
  const paths = resolvePaths({ workspace: root, dataRoot: join(root, 'data') });
  const result = migrate(paths, legacy);
  assert.equal(result.invalid_legacy_fit, 1);
  assert.equal(result.copied_valid_fit, 0);
  assert.equal(result.source_preserved, true);
  assert.equal(validate(paths).invalid_fit_count, 1);
});

test('offline sync keeps local cache analyzable and reports failure', async () => {
  const root = mkdtempSync(join(tmpdir(), 'coros-health-offline-'));
  const paths = fixture(root, [{ labelId: 'cached-1', date: 20260120, name: 'Run', sportType: 100, device: 'PACE 4', distance: 6014 }]);
  const result = await sync(paths, { credentials: {} });
  assert.equal(result.remote.status, 'failed');
  assert.match(result.remote.error, /credentials unavailable/);
  assert.equal(result.rebuild.parsed, 1);
  assert.equal(compareLatest(paths).ok, true);
  const repeated = await sync(paths, { credentials: {} });
  assert.equal(repeated.remote.status, 'failed');
  assert.equal(repeated.fit_downloaded, 0);
  assert.equal(repeated.rebuild.skipped, true);
});

function wellnessProvider({ fail = false } = {}) {
  const tools = [
    { name: 'queryHrvAssessment', description: 'Query HRV', inputSchema: { properties: { startDate: {}, endDate: {} } } },
    { name: 'querySleepData', description: 'Query sleep', inputSchema: { properties: { startDay: {}, endDay: {} } } },
    { name: 'queryRestingHeartRate', description: 'Resting heart rate', inputSchema: { properties: { days: {} } } },
    { name: 'queryStressLevel', description: 'Stress time series', inputSchema: { properties: { start_date: {}, end_date: {} } } },
    { name: 'queryRecoveryStatus', description: 'Recovery status', inputSchema: { properties: {} } },
  ];
  return {
    async listTools() {
      if (fail) throw new Error('network unavailable');
      return tools;
    },
    async callTool(name) {
      return {
        access_token: 'must-not-be-persisted',
        content: [{ type: 'text', text: JSON.stringify({ records: [
          { date: '20260120', hrv: name.includes('Hrv') ? 48 : undefined, totalSleepMinutes: name.includes('Sleep') ? 430 : undefined,
            restingHeartRate: name.includes('Resting') ? 49 : undefined, stressLevel: name.includes('Stress') ? 31 : undefined,
            recoveryScore: name.includes('Recovery') ? 82 : undefined },
          { date: '2026-01-21T00:30:00+08:00', hrv: name.includes('Hrv') ? 52 : undefined, totalSleepMinutes: name.includes('Sleep') ? 445 : undefined,
            restingHeartRate: name.includes('Resting') ? 48 : undefined, stressLevel: name.includes('Stress') ? 29 : undefined,
            recoveryScore: name.includes('Recovery') ? 86 : undefined },
        ] }) }],
      };
    },
  };
}

test('sleep rename cannot be shadowed by daily summary or HRV descriptions', () => {
  const tools = [{name:'queryDailyHealthData',description:'sleep HRV recovery'},
    {name:'querySleepHrv'}, {name:'querySleepData'}, {name:'querySleepOverview'}];
  assert.equal(selectWellnessTools(tools).find(x=>x.kind==='sleep').tool.name,'querySleepOverview');
  assert.equal(selectWellnessTools(tools.slice(0,2)).some(x=>x.kind==='sleep'),false);
  assert.equal(selectWellnessTools(tools).find(x=>x.kind==='daily').tool.name,'queryDailyHealthData');
});

test('new sleep labels preserve wake day, actual sleep, window, naps and daily scope separately', () => {
  const [row] = normalizeObservations([{kind:'sleep',tool:'querySleepOverview',payload:{content:[{type:'text',text:JSON.stringify(
    '2032-02-03\nMain Sleep (asleep): 6h 10min\nMain Sleep Period (incl. awake): 7h 0min\nDaily Sleep: 6h 30min (incl. naps)\nAwake Time: 50 min\nAwake Count (>5 min): 3\nSleep metrics scope: daily\nMain Sleep Window: 2032-02-02 23:30 - 2032-02-03 06:30\nNaps Total: 20 min')}]}}]);
  assert.equal(row.date,'2032-02-03');
  assert.equal(row.sleep_minutes,370);
  assert.equal(row.sleep_window_minutes,420);
  assert.equal(row.daily_sleep_minutes,390);
  assert.equal(row.awake_minutes,50);
  assert.equal(row.awake_count,3);
  assert.equal(row.naps_minutes,20);
  assert.equal(row.sleep_start_local,'2032-02-02 23:30');
  assert.equal(row.sleep_end_local,'2032-02-03 06:30');
  assert.equal(row.sleep_metrics_scope,'daily');
  const [zero] = normalizeObservations([{kind:'sleep',tool:'querySleepOverview',payload:'2032-02-04\nAwake Time: 0h 0min\nNaps Total: 0 min\nMain Sleep Period (incl. awake): 8h 0min'}]);
  assert.equal(zero.awake_minutes,0);
  assert.equal(zero.sleep_minutes,undefined);
});

test('nap asleep labels support old/new and zero without using awake-inclusive periods', () => {
  const parse = text => normalizeObservations([{kind:'sleep',tool:'querySleepOverview',
    payload:'2032-02-03\nMain Sleep (asleep): 6h 0min\n'+text}])[0];
  for (const label of ['Naps Total', 'Naps Total (asleep)']) {
    assert.equal(parse(`${label}: 1h 12min\nNaps Period (incl. awake): 1h 20min`).naps_minutes,72);
    assert.equal(parse(`${label}: 0 min`).naps_minutes,0);
  }
  const absent=parse('Naps Period (incl. awake): 1h 20min\nNap Window: 13:00 - 14:20');
  assert.equal(absent.naps_minutes,undefined);
  assert.equal(absent.sleep_minutes,360);
});

test('brief uses only device-estimated main sleep on the requested wake day', () => {
  const date = '2036-04-08';
  const [row] = normalizeObservations([{kind:'sleep', tool:'querySleepOverview', payload:
    date+'\nMain Sleep Window: 2036-04-07 22:56 - 2036-04-08 06:12\nMain Sleep Period (incl. awake): 7h 16min\nMain Sleep (asleep): 6h 46min\nNaps Total: 38 min\nSleep metrics scope: daily\nAwake Time: 49 min'}]);
  const render = (r, day=date) => wellnessReport([r], day).sleep_brief;
  const missing = d => `按 ${d} 醒来日计，COROS 手表主睡眠估算暂缺。`;
  assert.equal(wellnessReport([row], date).ready, false); // Other metrics missing.
  assert.equal(render(row), '按 2036-04-08 醒来日计，COROS 手表估算主睡眠约 6 小时 46 分（已排除设备识别的清醒时段）。');
  assert.equal(render(row, '2036-04-09'), missing('2036-04-09'));
  for (const bad of [{sleep_minutes:null}, {sleep_minutes:-1}, {algorithm_version:-1},
    {metric_sources:{}}, {metric_sources:{sleep_minutes:'queryDailyHealthData'}},
    {metric_sources:{sleep_minutes:'querySleepHrv'}}]) {
    assert.equal(render({...row,...bad}), missing(date));
  }
  assert.match(render({...row,sleep_minutes:0}), /约 0 分/);
  assert.match(render({...row,sleep_minutes:59.8}), /约 1 小时（/);
});

test('missing dedicated sleep is reported as missing category, not summary coverage', async () => {
  const root=mkdtempSync(join(tmpdir(),'coros-sleep-missing-'));
  try {
    const result=await syncWellness({root}, {startDate:'2032-02-03',endDate:'2032-02-03',provider:{
      listTools:()=>[{name:'queryDailyHealthData',description:'sleep recovery',inputSchema:{}}],
      callTool:()=> '2032-02-03\nTotal: 8h 0min',
    }});
    assert.ok(result.missing_categories.includes('sleep'));
    assert.ok(result.missing_latest_metrics.includes('sleep_minutes'));
    assert.equal(result.remote.status,'partial');
  } finally {rmSync(root,{recursive:true,force:true});}
});

test('official tool discovery and arguments cover health and date-range schemas', () => {
  const selected = selectWellnessTools([
    { name: 'queryHrvAssessment', description: '' },
    { name: 'querySleepData', description: '' },
    { name: 'queryRestingHeartRate', description: '' },
    { name: 'queryStressLevel', description: '' },
    { name: 'queryRecoveryStatus', description: '' },
  ]);
  assert.deepEqual(selected.map((row) => row.kind), ['hrv', 'sleep', 'resting_heart_rate', 'stress', 'recovery']);
  assert.deepEqual(argumentsForTool({ inputSchema: { properties: { startDay: {}, endDay: {}, days: {} } } }, '2026-01-20', '2026-01-21'), {
    startDay: '20260120', endDay: '20260121', days: 2,
  });
  assert.deepEqual(argumentsForTool({ inputSchema: { properties: { startDate: {}, endDate: {}, days: {} } } }, '2026-01-20', '2026-01-21'), {
    startDate: '20260120', endDate: '20260121', days: 2,
  });
  assert.equal(argumentsForTool({ inputSchema: { properties: { days: { description: 'default 7 and maximum 7' } } } }, '2026-01-01', '2026-01-21').days, 7);
});

test('normalizes current official MCP JSON-encoded text responses', () => {
  const observations = [
    { kind: 'hrv', tool: 'querySleepHrv', range: { end_date: '2026-01-21' }, payload: { content: [{ type: 'text', text: JSON.stringify('2026-01-21:\nHRV Avg: 52 ms\nBaseline: 49 ms') }] } },
    { kind: 'sleep', tool: 'querySleepData', range: { end_date: '2026-01-21' }, payload: { content: [{ type: 'text', text: JSON.stringify('2026-01-21\nSleep Score: 87\nMain Sleep: 7h 25m\nAwake Time: 15 min') }] } },
    { kind: 'resting_heart_rate', tool: 'queryRestingHeartRate', range: { end_date: '2026-01-21' }, payload: { content: [{ type: 'text', text: JSON.stringify('2026-01-21: 48 bpm') }] } },
    { kind: 'recovery', tool: 'queryRecoveryStatus', range: { end_date: '2026-01-21' }, payload: { content: [{ type: 'text', text: JSON.stringify('Recovery Status\nRecovery: 82%') }] } },
  ];
  const [row] = normalizeObservations(observations);
  assert.equal(row.date, '2026-01-21');
  assert.equal(row.hrv_ms, 52);
  assert.equal(row.hrv_baseline_ms, 49);
  assert.equal(row.sleep_minutes, 445);
  assert.equal(row.sleep_score, 87);
  assert.equal(row.awake_minutes, 15);
  assert.equal(row.resting_hr_bpm, 48);
  assert.equal(row.recovery, 82);
});

test('wake-up headings, compact daily dates and awake-inclusive windows remain distinct', () => {
  const obs = (kind, text, fetched_at='2031-04-03T02:00:00Z') => ({ kind, tool: kind,
    fetched_at, range: { end_date: '2031-04-03' }, payload: { content: [{type:'text',text:JSON.stringify(text)}] } });
  const rows = normalizeObservations([
    obs('daily', 'Daily Health — Last 3 days\n--- 20310402 ---\nSteps: 12,345\nTotal: 8h 10min | Awake: 20 min\n--- 20310403 ---\nTotal: 6h 50min | Awake: 10 min'),
    obs('sleep','2031-04-03\nMain Sleep: 6h 40min\nAwake Time: 10 min\nMain Sleep Window: 2031-04-02 23:30 - 2031-04-03 06:20\nSleep Score: 81'),
    obs('hrv','Sleep HRV — 2031-04-01 to 2031-04-03\n2031-04-02:\nHRV Avg: 63 ms\nNote: today (2031-04-03) is not synced yet'),
  ]);
  assert.equal(rows[0].date,'2031-04-02');
  assert.equal(rows[0].steps,12345);
  assert.equal(rows[0].sleep_window_minutes,490);
  assert.equal(rows[0].sleep_minutes,undefined);
  assert.equal(rows[1].sleep_minutes,400);
  assert.equal(rows[1].sleep_window_minutes,410);
  assert.equal(rows[1].sleep_score,81);
  assert.equal(rows[1].hrv_ms,undefined);
});

test('briefing readiness rejects stale dates and old algorithms, and admits settled metrics only', () => {
  const day = {date:'2031-04-02',algorithm_version:WELLNESS_ALGORITHM_VERSION,sleep_minutes:400,hrv_ms:63,resting_hr_bpm:54,stress:22,recovery:86};
  const before = wellnessReport([day,{date:'2031-04-03',algorithm_version:WELLNESS_ALGORITHM_VERSION,recovery:87}], '2031-04-03');
  assert.equal(before.ready,false);
  assert.equal(before.metrics.sleep_minutes,null);
  assert.equal(before.metrics.hrv_ms,null);
  assert.equal(before.metric_data_through.sleep_minutes,'2031-04-02');
  const settled = {...day,date:'2031-04-03'};
  assert.equal(wellnessReport([day,settled],'2031-04-03').ready,true);
  assert.equal(wellnessReport([day,settled],'2031-04-04').ready,false);
  assert.equal(wellnessReport([{...settled,algorithm_version:1}],'2031-04-03').ready,false);
});

test('newer acquisition wins overlapping ranges; dedicated metrics win over daily summaries', () => {
  const old = {kind:'sleep',tool:'sleep',key:'z',fetched_at:'2031-04-03T00:00:00Z',payload:{date:'2031-04-03',sleepMinutes:390}};
  const fresh = {...old,key:'a',fetched_at:'2031-04-03T01:00:00Z',payload:{date:'2031-04-03',sleepMinutes:400}};
  const daily = {...fresh,kind:'daily',tool:'daily',fetched_at:'2031-04-03T02:00:00Z',payload:{date:'2031-04-03',sleepMinutes:420}};
  for (const inputs of [[fresh,old,daily],[daily,old,fresh]]) {
    const [row] = normalizeObservations(inputs);
    assert.equal(row.sleep_minutes,400);
    assert.equal(row.metric_sources.sleep_minutes,'sleep');
  }
});

test('successful tool calls with stale records report partial; changed raw revisions are retained', async () => {
  const root = mkdtempSync(join(tmpdir(),'coros-late-watch-'));
  const paths = fixture(root,[]);
  const options = {provider:wellnessProvider(),endDate:'2026-01-22',startDate:'2026-01-20'};
  const first = await syncWellness(paths,options);
  assert.equal(first.remote.status,'partial');
  assert.ok(first.missing_latest_metrics.includes('hrv_ms'));
  assert.equal(first.metric_data_through.hrv_ms,'2026-01-21');
  const provider=wellnessProvider();const call=provider.callTool;
  provider.callTool=async name=>{const result=await call(name);result.content[0].text=result.content[0].text.replaceAll('2026-01-21','2026-01-22');return result;};
  const updated=await syncWellness(paths,{...options,provider});
  assert.equal(updated.remote.status,'ok');
  const wp=wellnessPaths(paths);const history=readFileSync(wp.history,'utf8');
  assert.equal(history.trim().split('\n').length,5);
  const again=await syncWellness(paths,{...options,provider});
  assert.equal(again.daily_changed,false);
  assert.equal(readFileSync(wp.history,'utf8'),history);
});

test('refreshes catalog and retains successful sleep when another capability fails', async () => {
  const root=mkdtempSync(join(tmpdir(),'coros-partial-'));
  try {
    let refreshed=false;
    const provider={listTools: refresh=>{refreshed=refresh;return [{name:'querySleepOverview'},{name:'queryRecoveryStatus'}];},
      callTool:name=>{if(name==='queryRecoveryStatus')throw Error('secret must not escape');return '2032-02-03\nMain Sleep (asleep): 7h 0min';}};
    const paths={root};const opts={provider,startDate:'2032-02-03',endDate:'2032-02-03'};
    const result=await syncWellness(paths,opts);
    assert.equal(refreshed,true);
    assert.equal(result.remote.status,'partial');
    assert.deepEqual(result.tools_failed,['queryRecoveryStatus']);
    assert.ok(!JSON.stringify(result).includes('secret must'));
    assert.equal(wellnessTrend(paths).latest.sleep_minutes,420);
    assert.deepEqual(wellnessTrend(paths).tools_failed,['queryRecoveryStatus']);
    const again=await syncWellness(paths,opts);
    assert.equal(again.observations_new,0);assert.equal(again.daily_changed,false);
    provider.callTool=()=>{throw Error('offline');};
    const failed=await syncWellness(paths,opts);
    assert.equal(failed.remote.status,'failed');
    assert.equal(wellnessTrend(paths).latest.sleep_minutes,420);
  }finally{rmSync(root,{recursive:true,force:true});}
});

test('transient wellness failures retry independently and preserve successful evidence', async t => {
  const root=mkdtempSync(join(tmpdir(),'coros-retry-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const counts={}; const delays=[];
  const provider={listTools:()=>[{name:'querySleepOverview'},{name:'querySleepHrv'}], callTool:name=>{
    counts[name]=(counts[name]||0)+1;
    if(counts[name]===1) {
      if(name==='querySleepOverview') return {isError:true,content:[{type:'text',text:'503 temporarily unavailable Bearer synthetic-private'}]};
      throw Error('ETIMEDOUT synthetic-private');
    }
    return '2032-02-03\n'+(name==='querySleepOverview'?'Main Sleep (asleep): 7h 0min':'HRV Avg: 53 ms');
  }};
  const options={provider,startDate:'2032-02-03',endDate:'2032-02-03',retrySleep:ms=>delays.push(ms)};
  const result=await syncWellness({root},options);
  assert.deepEqual(result.tools_failed,[]);
  assert.deepEqual(result.tool_attempts,{querySleepHrv:2,querySleepOverview:2});
  assert.deepEqual(delays,[1000,1000]);
  const trend=wellnessTrend({root},{date:'2032-02-03'});
  assert.equal(trend.latest.sleep_minutes,420);assert.equal(trend.latest.hrv_ms,53);
  for(const path of Object.values(wellnessPaths({root})).filter(path=>path.endsWith('.json')||path.endsWith('.jsonl'))) {
    if (path.endsWith('observation-history.jsonl')) continue;
    assert.doesNotMatch(readFileSync(path,'utf8'),/synthetic-private|Bearer/);
  }
  const again=await syncWellness({root},options);
  assert.equal(again.observations_new,0);assert.equal(again.daily_changed,false);
});

test('bounded retries expose safe errors, retain cache and never fabricate missing-day readiness', async t => {
  const root=mkdtempSync(join(tmpdir(),'coros-bounded-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const provider={listTools:()=>[{name:'querySleepOverview'},{name:'querySleepHrv'},{name:'queryRestingHeartRate'}],
    callTool:name=>'2032-02-03\n'+({querySleepOverview:'Main Sleep (asleep): 7h 0min',querySleepHrv:'HRV Avg: 53 ms',queryRestingHeartRate:'50 bpm'}[name])};
  const paths={root}; const options={provider,startDate:'2032-02-03',endDate:'2032-02-03',retrySleep:()=>{}};
  await syncWellness(paths,options);
  provider.callTool=name=>{
    if(name==='querySleepOverview') throw Error('network unavailable password=synthetic-private');
    if(name==='querySleepHrv') return {isError:true,content:[{text:'401 unauthorized access_token=synthetic-private'}]};
    return '2032-02-04: 50 bpm';
  };
  const result=await syncWellness(paths,{...options,endDate:'2032-02-04'});
  assert.equal(result.remote.status,'partial');
  assert.equal(result.tool_attempts.querySleepOverview,3);
  assert.equal(result.tool_attempts.querySleepHrv,1);
  assert.equal(result.tool_attempts.queryRestingHeartRate,1);
  assert.deepEqual(result.tool_errors.querySleepHrv,{code:'authorization',retryable:false});
  assert.deepEqual(result.tool_errors.querySleepOverview,{code:'transport',retryable:true});
  assert.doesNotMatch(JSON.stringify(result),/synthetic-private|password=|access_token=/);
  const trend=wellnessTrend(paths,{date:'2032-02-04'});
  assert.equal(trend.report.ready,false);
  assert.equal(trend.report.metrics.sleep_minutes,null);
  assert.equal(trend.report.metric_data_through.sleep_minutes,'2032-02-03');
  assert.deepEqual(trend.tool_errors,result.tool_errors);
  assert.ok(readFileSync(wellnessPaths(paths).raw,'utf8').includes('Main Sleep'));
});

test('invalid requests stop immediately; failure classification never returns provider content', () => {
  for(const message of ['-32602 invalid params synthetic-private','Unknown tool: invalid_tool_name synthetic-private'])
    assert.deepEqual(officialFailure(Error(message)),{code:'invalid_request',retryable:false});
  assert.deepEqual(officialFailure(Error('429 too many requests')),{code:'rate_limit',retryable:true});
  assert.deepEqual(officialFailure(Error('secret unknown')),{code:'tool_error',retryable:true});
});

test('incremental sync recovers the oldest metric gap even after aggregate dates advance', async t => {
  const root=mkdtempSync(join(tmpdir(),'coros-gap-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const wp=wellnessPaths({root}); mkdirSync(join(wp.root,'derived'),{recursive:true});
  mkdirSync(join(wp.root,'state'),{recursive:true});
  writeFileSync(wp.state,JSON.stringify({data_through:'2032-02-12'}));
  writeFileSync(wp.daily,[{date:'2032-02-03',sleep_minutes:420,hrv_ms:53},
    {date:'2032-02-12',resting_hr_bpm:50,stress:20,recovery:90}].map(x=>JSON.stringify(x)).join('\n')+'\n');
  const provider={listTools:()=>[{name:'querySleepOverview'}],callTool:()=> '2032-02-12\nMain Sleep (asleep): 7h 0min'};
  const result=await syncWellness({root},{provider,endDate:'2032-02-12'});
  assert.equal(result.start_date,'2032-02-01');
  const explicit=await syncWellness({root},{provider,startDate:'2032-02-10',endDate:'2032-02-12'});
  assert.equal(explicit.start_date,'2032-02-10');
});

test('wellness sync is incremental, idempotent and strips OAuth secrets', async () => {
  const root = mkdtempSync(join(tmpdir(), 'coros-wellness-'));
  const paths = fixture(root, [{ labelId: 'run-1', date: 20260120, name: 'Run', sportType: 100, trainingLoad: 60 }]);
  rebuild(paths);
  const options = { provider: wellnessProvider(), startDate: '2026-01-20', endDate: '2026-01-21' };
  const first = await syncWellness(paths, options);
  assert.equal(first.remote.status, 'ok');
  assert.equal(first.data_through, '2026-01-21');
  const wp = wellnessPaths(paths);
  const rawHash = createHash('sha256').update(readFileSync(wp.raw)).digest('hex');
  const second = await syncWellness(paths, options);
  assert.equal(second.remote.status, 'ok');
  assert.equal(second.observations_new, 0);
  assert.equal(second.daily_changed, false);
  assert.equal(createHash('sha256').update(readFileSync(wp.raw)).digest('hex'), rawHash);
  assert.doesNotMatch(readFileSync(wp.raw, 'utf8'), /must-not-be-persisted|access_token/);
  assert.deepEqual(validateWellness(paths).sensitive_key_hits, []);
  const daily = readFileSync(wp.daily, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(daily[0].local_activity_training_load, 60);
  const trend = wellnessTrend(paths);
  assert.equal(trend.source, 'local_cache');
  assert.equal(trend.latest.local_activity_training_load, null);
});

test('wellness normalization respects source dates and offline fallback keeps cache', async () => {
  const rows = normalizeObservations([{ kind: 'hrv', tool: 'queryHrvAssessment', payload: { records: [
    { date: 20260131, hrv: 41 },
    { date: '2026-02-01T00:05:00+08:00', hrv: 44 },
  ] } }]);
  assert.deepEqual(rows.map((row) => row.date), ['2026-01-31', '2026-02-01']);
  const root = mkdtempSync(join(tmpdir(), 'coros-wellness-offline-'));
  const paths = fixture(root, []);
  await syncWellness(paths, { provider: wellnessProvider(), startDate: '2026-01-20', endDate: '2026-01-21' });
  const failed = await syncWellness(paths, { provider: wellnessProvider({ fail: true }), startDate: '2026-01-21', endDate: '2026-01-22' });
  assert.equal(failed.remote.status, 'failed');
  assert.match(failed.remote.error, /network unavailable/);
  assert.equal(wellnessTrend(paths).data_through, '2026-01-21');
  const wp = wellnessPaths(paths);
  rmSync(wp.daily);
  const rebuilt = rebuildWellness(paths);
  assert.equal(rebuilt.daily_count, 2);
});

test('refuses to place private health data inside the public source repository', () => {
  const repo = join(import.meta.dirname, '..');
  assert.throws(
    () => resolvePaths({ workspace: repo }),
    /refusing COROS data root inside the skill source repository/,
  );
});

test('emits JSON when invoked through Codex and Claude discovery symlinks', () => {
  const root = mkdtempSync(join(tmpdir(), 'coros-health-discovery-'));
  const paths = fixture(root, [{ labelId: 'cached-1', date: 20260120, name: 'Run', sportType: 100, device: 'PACE 4', distance: 6014 }]);
  rebuild(paths);
  const skillSource = join(import.meta.dirname, '..', 'kb', 'skills', 'coros-health');

  for (const discovery of ['.codex', '.claude']) {
    const skillsDir = join(root, discovery, 'skills');
    mkdirSync(skillsDir, { recursive: true });
    const skillLink = join(skillsDir, 'coros-health');
    symlinkSync(skillSource, skillLink, 'dir');
    const result = spawnSync(process.execPath, [
      join(skillLink, 'scripts', 'coros-health.mjs'),
      'validate', '--workspace', root, '--data-root', paths.root,
    ], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    assert.ok(result.stdout.trim(), `${discovery} discovery invocation produced no stdout`);
    const output = JSON.parse(result.stdout);
    assert.equal(output.valid_fit_count, 1);
    assert.equal(output.invalid_fit_count, 0);

    const trend = spawnSync(process.execPath, [
      join(skillLink, 'scripts', 'coros-health.mjs'),
      'wellness-trend', '--workspace', root, '--data-root', paths.root,
    ], { encoding: 'utf8' });
    assert.equal(trend.status, 0, trend.stderr);
    assert.equal(JSON.parse(trend.stdout).source, 'local_cache');
  }
});

test('CLI end-to-end retries an MCP isError response through both discovery roots', t => {
  const root=mkdtempSync(join(tmpdir(),'coros-cli-retry-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const helper=join(root,'official-helper.mjs');
  writeFileSync(helper,`#!/usr/bin/env node
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const argv=process.argv; const names=['querySleepHrv','querySleepOverview','queryRestingHeartRate','queryStressLevel','queryRecoveryStatus'];
if(argv.includes('list-tools')) console.log(JSON.stringify(names.map(name=>({name,inputSchema:{properties:{startDate:{},endDate:{}}}}))));
else {
  const name=argv[argv.indexOf('--tool')+1];
  const marker=join(process.env.MCP_CACHE_ROOT,'retry-marker');
  if(name==='querySleepHrv'&&!existsSync(marker)) {
    writeFileSync(marker,'1');
    console.log(JSON.stringify({isError:true,content:[{type:'text',text:'503 temporarily unavailable Bearer synthetic-private'}]}));
  } else {
    const metric={querySleepHrv:'HRV Avg: 53 ms',querySleepOverview:'Main Sleep (asleep): 7h 0min',queryRestingHeartRate:'Resting Heart Rate: 50 bpm',queryStressLevel:'Stress: 20',queryRecoveryStatus:'Recovery: 90%'}[name];
    const text=name==='queryRestingHeartRate'?'2032-02-03: 50 bpm':'2032-02-03\\n'+metric;
    console.log(JSON.stringify({isError:false,content:[{type:'text',text}]}));
  }
}
`,{mode:0o700});
  for(const discovery of ['.codex','.claude']) {
    const workspace=join(root,discovery);mkdirSync(join(workspace,'skills'),{recursive:true});
    const link=join(workspace,'skills','coros-health');
    symlinkSync(join(import.meta.dirname,'..','kb','skills','coros-health'),link,'dir');
    const data=join(workspace,'data');const cache=join(workspace,'private-oauth');
    const args=[join(link,'scripts','coros-health.mjs'),'wellness-sync','--workspace',workspace,'--data-root',data,'--from','2032-02-03','--to','2032-02-03'];
    const env={...process.env,COROS_MCP_CLI:helper,COROS_MCP_CACHE_ROOT:cache};
    const run=()=>{const r=spawnSync(process.execPath,args,{encoding:'utf8',env});assert.equal(r.status,0,r.stderr);return JSON.parse(r.stdout);};
    const result=run();assert.equal(result.remote.status,'ok');assert.equal(result.tool_attempts.querySleepHrv,2);
    assert.deepEqual(result.tools_failed,[]);assert.doesNotMatch(JSON.stringify(result),/synthetic-private/);
    assert.equal(wellnessTrend({root:data},{date:'2032-02-03'}).report.ready,true);
    const raw=readFileSync(wellnessPaths({root:data}).raw,'utf8');assert.doesNotMatch(raw,/synthetic-private/);
    const again=run();assert.equal(again.observations_new,0);assert.equal(again.daily_changed,false);
    assert.equal(again.tool_attempts.querySleepHrv,1);assert.equal(readFileSync(wellnessPaths({root:data}).raw,'utf8'),raw);
  }
});

function consolidatedTools() {
  return ['querySleepOverview', 'querySleepHrv', 'queryDailyHealthData', 'queryStressTimeSeries', 'queryEvoLab']
    .map(name => ({name, inputSchema:{properties:{
      startDate:{}, endDate:{}, days:{},
      ...(name==='queryDailyHealthData' ? {metrics:{type:'string'}} : {}),
      ...(name==='queryEvoLab' ? {section:{type:'string'}} : {}),
    }}}));
}

test('dated daily Test RHR only; old dedicated records win; no header, sleep or average HR substitution', () => {
  const rows = normalizeObservations([
    {kind:'resting_heart_rate', tool:'queryRestingHeartRate', payload:'2031-05-01: 58 bpm'},
    {kind:'daily', tool:'queryDailyHealthData', fetched_at:'2031-05-03', payload:
      'Resting HR (current): 99 bpm\n--- 20310501 ---\nTest RHR: 61 bpm\n--- 20310502 ---\nTest RHR: 55 bpm\n--- 20310503 ---\nSteps: 22\nTest RHR: No data\nSleep HR: Avg 72 bpm\nHeart Rate: Avg 64 bpm'},
  ]);
  assert.deepEqual(rows.map(x=>x.resting_hr_bpm),[58,55,undefined]);
  assert.equal(rows[1].metric_sources.resting_hr_bpm,'queryDailyHealthData');
  const mixed=selectWellnessTools([...consolidatedTools(), ...['queryRecoveryStatus','queryTrainingLoadAssessment','queryRestingHeartRate','queryStressLevel'].map(name=>({name}))]);
  assert.ok(!mixed.some(x=>x.tool.name==='queryEvoLab'));
  assert.equal(mixed.filter(x=>x.tool.name==='queryDailyHealthData').length,1);
});

test('EvoLab history requires dated percentages and never assigns snapshots to the requested day', () => {
  const rows=normalizeObservations([{kind:'recovery',tool:'queryEvoLab',range:{start_date:'2031-05-01',end_date:'2031-05-04'},
    payload:'Recovery — 2031-05-01 to 2031-05-04\nRecovery: 99%\n2031-05-01: 0 %\n2031-05-02: 73%\n2031-05-03: 105 %\n2031-05-04: No data\nRecovery: 60%\n2031-04-03: 75 %'}]);
  assert.deepEqual(rows.map(x=>[x.date,x.recovery]),[['2031-05-01',0],['2031-05-02',73]]);
});

test('consolidated API: one daily summary, section-specific calls, cache, attribution and failure evidence',async t=>{
  const root=mkdtempSync(join(tmpdir(),'coros-evo-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const calls=[];
  let fail=false;
  const provider={listTools:consolidatedTools,callTool(name,args){
    calls.push({name,args});
    if(args.section==='recovery' && fail)throw Error('network timeout');
    const data={
      querySleepOverview:'2031-05-03\nMain Sleep (asleep): 7h 1min',
      querySleepHrv:'2031-05-03:\nHRV Avg: 47 ms',
      queryDailyHealthData:'Resting HR (current): 97 bpm\n--- 20310503 ---\nAverage Stress: 35\nTest RHR: 55 bpm',
      recovery:'Recovery — 2031-05-01 to 2031-05-03\n2031-05-01: 68 %\n2031-05-02: 45 %\n2031-05-03: 89 %',
      trainingLoad:'Training Load Assessment\n2031-05-03\nShort-Term Load: 41\nLong-Term Load: 42\nLoad Ratio: 0.98',
    }[args.section||name];
    assert.ok(data);
    return {content:[{type:'text',text:JSON.stringify(data)}]};
  }};
  const options={provider,startDate:'2031-05-01',endDate:'2031-05-03',retrySleep:async()=>{}};
  const paths={root},wp=wellnessPaths(paths);
  const result=await syncWellness(paths,options);
  assert.equal(result.remote.status,'ok');
  assert.deepEqual(result.missing_categories,[]);
  assert.equal(calls.length,5);
  assert.deepEqual(calls.filter(x=>x.name==='queryEvoLab').map(x=>x.args),[
    {section:'recovery',startDate:'20310501',endDate:'20310503'},{section:'trainingLoad',days:3}]);
  const raw=readFileSync(wp.raw,'utf8');
  assert.equal(new Set(raw.trim().split('\n').map(s=>JSON.parse(s).key)).size,5);
  const trend=()=>wellnessTrend(paths,{date:options.endDate});
  assert.equal(trend().report.ready,true);
  assert.equal(trend().latest.recovery,89);
  assert.equal(trend().latest.short_term_training_load,41);
  assert.equal(trend().latest.resting_hr_bpm,55);
  assert.equal(trend().latest.metric_sources.recovery,'queryEvoLab');
  assert.equal((await syncWellness(paths,options)).observations_new,0);
  assert.equal(readFileSync(wp.raw,'utf8'),raw);
  fail=true;
  const partial=await syncWellness(paths,options);
  assert.equal(partial.remote.status,'partial');
  assert.deepEqual(partial.tools_failed,['queryEvoLab:recovery']);
  assert.equal(partial.tool_attempts['queryEvoLab:recovery'],3);
  assert.equal(partial.tool_attempts['queryEvoLab:trainingLoad'],1);
  assert.deepEqual(partial.missing_latest_metrics,['recovery']);
  assert.equal(trend().latest.recovery,89);
});

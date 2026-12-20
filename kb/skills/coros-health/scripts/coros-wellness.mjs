import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, chmodSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { assertSafeHelper } from './prepare-helper.mjs';

export const WELLNESS_SCHEMA_VERSION = 1;
export const WELLNESS_ALGORITHM_VERSION = 5;
const SECRET_KEY = /(?:access|refresh)[_-]?token|authorization|password|secret|code[_-]?verifier|poll[_-]?token|login[_-]?ticket/i;
const DAY_MS = 86_400_000;
const OFFICIAL_TOOL_GROUPS = {
  hrv: [/hrv/i],
  sleep: [/sleep/i],
  resting_heart_rate: [/resting.*heart|resting.*hr|\brhr\b/i],
  stress: [/stress/i],
  recovery: [/recovery/i],
  daily: [/daily.*health|daily.*activ|wellness/i],
  training_load: [/training.*load/i],
};
const OFFICIAL_TOOL_NAMES = {
  hrv: ['querySleepHrv', 'queryHrvAssessment'],
  sleep: ['querySleepOverview', 'querySleepData'],
  resting_heart_rate: ['queryRestingHeartRate'],
  stress: ['queryStressLevel'],
  recovery: ['queryRecoveryStatus'],
  daily: ['queryDailyHealthData'],
  training_load: ['queryTrainingLoadAssessment'],
};

function atomicWrite(path, text, mode = 0o600) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(temporary, text, { mode });
  renameSync(temporary, path);
  chmodSync(path, mode);
}

function stableJson(value) { return `${JSON.stringify(value, null, 2)}\n`; }
function readJson(path, fallback) {
  try { return JSON.parse(readFileSync(path, 'utf8')); } catch { return fallback; }
}
function readJsonl(path) {
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8').split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));
}
function writeJsonl(path, rows) {
  atomicWrite(path, rows.map((row) => JSON.stringify(row)).join('\n') + (rows.length ? '\n' : ''));
}
function compactError(error) {
  return String(error?.message || error || 'unknown error')
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]')
    .replace(/([?&](?:code|token|state)=)[^&\s]+/gi, '$1[REDACTED]')
    .slice(0, 500);
}

// Classify in memory; never persist provider messages (which can contain tokens
// or health records). Only transient/unknown failures get bounded read retries.
export function officialFailure(error) {
  const text = typeof error === 'string' ? error : JSON.stringify(error?.message || error || '');
  if (/invalid_grant|invalid_client|unauthori[sz]ed|forbidden|no local token|\b(?:401|403)\b/i.test(text)) return { code: 'authorization', retryable: false };
  if (/invalid_tool_name|unknown tool|tool not found|invalid.params|invalid.arguments|\b-32602\b/i.test(text)) return { code: 'invalid_request', retryable: false };
  if (/rate.limit|too many requests|\b429\b/i.test(text)) return { code: 'rate_limit', retryable: true };
  if (/timed?\s*out|timeout|ETIMEDOUT|AbortError/i.test(text)) return { code: 'timeout', retryable: true };
  if (/network|fetch failed|ECONN|ENOTFOUND|EAI_AGAIN|socket/i.test(text)) return { code: 'transport', retryable: true };
  if (/\b50[0234]\b|server.error|temporarily.unavailable/i.test(text)) return { code: 'server', retryable: true };
  return { code: 'tool_error', retryable: true };
}

async function callWellnessTool(provider, tool, args, options) {
  const attemptsLimit = 3;
  const sleep = options.retrySleep || (ms => new Promise(resolve => setTimeout(resolve, ms)));
  for (let attempt = 1; attempt <= attemptsLimit; attempt++) {
    try {
      const response = await provider.callTool(tool.name, args);
      if (response?.isError) throw Object.assign(new Error('official tool returned an error'), { failure: officialFailure(response) });
      return { response, attempts: attempt };
    } catch (error) {
      const failure = error?.failure || officialFailure(error);
      if (!failure.retryable || attempt === attemptsLimit) return { failure, attempts: attempt };
      await sleep(attempt * 1000);
    }
  }
}

export function wellnessPaths(paths) {
  const root = join(paths.root, 'wellness');
  return {
    root,
    raw: join(root, 'raw', 'observations.jsonl'),
    history: join(root, 'raw', 'observation-history.jsonl'),
    daily: join(root, 'derived', 'daily.jsonl'),
    trends: join(root, 'derived', 'trends.json'),
    state: join(root, 'state', 'sync-state.json'),
  };
}

export function officialCacheRoot(options = {}) {
  return resolve(options.cacheRoot || process.env.COROS_MCP_CACHE_ROOT || join(homedir(), '.knowledge-assistant', 'config', 'coros-mcp'));
}

function ensureSecureCacheRoot(root) {
  mkdirSync(root, { recursive: true, mode: 0o700 });
  chmodSync(root, 0o700);
}

function helperPath(options = {}) {
  if (options.helperPath) return resolve(options.helperPath);
  if (process.env.COROS_MCP_CLI) return resolve(process.env.COROS_MCP_CLI);
  return resolve(dirname(fileURLToPath(import.meta.url)), '..', 'node_modules', '.bin', 'coros-mcp');
}

export function runOfficialHelper(command, commandArgs = [], options = {}) {
  const cacheRoot = officialCacheRoot(options);
  ensureSecureCacheRoot(cacheRoot);
  const executable = helperPath(options);
  if (!existsSync(executable)) throw new Error('official coros-mcp helper is not installed');
  if (!options.helperPath && !process.env.COROS_MCP_CLI) assertSafeHelper(executable);
  const result = spawnSync(executable, ['--cache-root', cacheRoot, command, ...commandArgs], {
    encoding: 'utf8', timeout: options.timeoutMs || 120_000, maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, MCP_CACHE_ROOT: cacheRoot },
  });
  if (result.error) throw new Error(`official coros-mcp failed: ${compactError(result.error)}`);
  if (result.status !== 0) throw new Error(`official coros-mcp failed: ${compactError(result.stderr || result.stdout)}`);
  return result.stdout.trim();
}

export function officialOauth(action, options = {}) {
  if (!['login-start', 'login-finish', 'login-status'].includes(action)) throw new Error('unsupported OAuth action');
  if (action === 'login-status') {
    try {
      // A cached catalog says nothing about whether OAuth still works.
      const tools = createOfficialProvider(options).listTools(true);
      return { ok: true, action, authorized: true, refresh_capable: true, tool_count: tools.length };
    } catch (error) {
      const message = compactError(error);
      const rejected = /invalid_grant|invalid_client|no local token cache/i.test(message);
      return { ok: false, action, authorized: rejected ? false : null,
        refresh_capable: rejected ? false : null, error: message };
    }
  }
  const stdout = runOfficialHelper(action, [], options);
  const url = stdout.match(/https:\/\/[^\s]+/)?.[0] || null;
  return { ok: true, action, authorization_required: action === 'login-start', authorization_url: url, message: stdout.replace(url || /$^/, url ? '[authorization_url]' : '') };
}

function parseHelperJson(stdout) {
  try { return JSON.parse(stdout); }
  catch { throw new Error('official coros-mcp returned non-JSON tool output'); }
}

export function createOfficialProvider(options = {}) {
  return {
    listTools(refresh = false) {
      return parseHelperJson(runOfficialHelper('list-tools', refresh ? ['--refresh'] : [], options));
    },
    callTool(name, args) {
      const result = parseHelperJson(runOfficialHelper('call-tool', ['--tool', name, '--arguments-json', JSON.stringify(args)], options));
      if (result?.isError) throw Object.assign(new Error(`official tool ${name} failed`), { failure: officialFailure(result) });
      return result;
    },
  };
}

export function selectWellnessTools(tools) {
  const selected = [];
  const used = new Set();
  const daily = tools.find(t => t.name === 'queryDailyHealthData' && t.inputSchema?.properties?.metrics);
  const evo = tools.find(t => t.name === 'queryEvoLab' && t.inputSchema?.properties?.section);
  for (const [kind, patterns] of Object.entries(OFFICIAL_TOOL_GROUPS)) {
    const preferred = OFFICIAL_TOOL_NAMES[kind] || [];
    // Names are capabilities; incidental words in descriptions are not. A daily
    // summary mentioning sleep must not consume the dedicated sleep category.
    const tool = preferred.map(name => tools.find(candidate => candidate.name === name && !used.has(name))).find(Boolean)
      || tools.find((candidate) => !used.has(candidate.name)
        && candidate.name !== 'queryStressTimeSeries'
        && !Object.values(OFFICIAL_TOOL_NAMES).flat().includes(candidate.name)
        && (kind !== 'sleep' || !/hrv/i.test(candidate.name))
        && patterns.some((pattern) => pattern.test(candidate.name)));
    if (tool && !used.has(tool.name)) {
      selected.push({ kind, tool });
      used.add(tool.name);
    } else if (evo && (kind === 'recovery' || kind === 'training_load')) {
      selected.push({kind, tool:evo, section:kind === 'recovery' ? 'recovery' : 'trainingLoad'});
    }
  }
  // Raw stress samples are not the daily stress score. One consolidated
  // summary can supply both it and dated Test RHR; no extra call needed.
  const summary = daily && selected.find(entry => entry.tool === daily);
  if (summary) summary.covers = ['resting_heart_rate', 'stress'];
  return selected;
}

function compactDay(day) { return day.replaceAll('-', ''); }

export function argumentsForTool(tool, startDate, endDate, section) {
  const properties = tool?.inputSchema?.properties || {};
  const args = {};
  const days = Math.max(1, Math.floor((new Date(`${endDate}T12:00:00Z`) - new Date(`${startDate}T12:00:00Z`)) / DAY_MS) + 1);
  if (tool.name === 'queryEvoLab') {
    if (section === 'trainingLoad') return {section, days: Math.min(days, 7)};
    if (section === 'recovery') return {section, startDate:compactDay(startDate), endDate:compactDay(endDate)};
    throw new Error('unsupported EvoLab section');
  }
  const candidates = [
    [['startDate'], compactDay(startDate)],
    [['endDate'], compactDay(endDate)],
    [['start_date', 'fromDate', 'beginDate'], startDate],
    [['end_date', 'toDate', 'untilDate'], endDate],
    [['startDay', 'start_day', 'beginDay'], compactDay(startDate)],
    [['endDay', 'end_day'], compactDay(endDate)],
    [['days', 'recentDays'], days],
    [['weeks'], Math.max(1, Math.ceil(days / 7))],
  ];
  for (const [names, value] of candidates) {
    const name = names.find((key) => Object.hasOwn(properties, key));
    if (name) {
      const declaredMaximum = Number(properties[name]?.maximum);
      const describedMaximum = Number(String(properties[name]?.description || '').match(/maximum\s+(\d+)/i)?.[1]);
      const maximum = Number.isFinite(declaredMaximum) && declaredMaximum > 0 ? declaredMaximum
        : Number.isFinite(describedMaximum) && describedMaximum > 0 ? describedMaximum : null;
      args[name] = maximum && typeof value === 'number' ? Math.min(value, maximum) : value;
    }
  }
  return args;
}

function scrub(value) {
  if (Array.isArray(value)) return value.map(scrub);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).filter(([key]) => !SECRET_KEY.test(key)).map(([key, item]) => [key, scrub(item)]));
}

function unwrapMcpResult(result) {
  if (result?.structuredContent) return result.structuredContent;
  const blocks = Array.isArray(result?.content) ? result.content : [];
  const texts = blocks.filter((block) => block?.type === 'text' && typeof block.text === 'string').map((block) => block.text);
  for (const text of texts) {
    try {
      const parsed = JSON.parse(text);
      return typeof parsed === 'string' ? parsed : parsed;
    } catch { return text; }
  }
  return result;
}

function normalizeDate(value) {
  if (typeof value === 'number' && value >= 20_000_000 && value <= 30_000_000) value = String(value);
  if (typeof value !== 'string') return null;
  const compact = value.match(/^(\d{4})(\d{2})(\d{2})$/);
  if (compact) return `${compact[1]}-${compact[2]}-${compact[3]}`;
  const iso = value.match(/^(\d{4}-\d{2}-\d{2})/);
  if (iso) return iso[1];
  return null;
}

function dateFromRecord(record) {
  for (const key of ['date', 'day', 'calendarDate', 'calendar_date', 'sleepDate', 'sleep_date', 'recordDate', 'record_date']) {
    const day = normalizeDate(record?.[key]);
    if (day) return day;
  }
  return null;
}

function objectsWithDates(value, output = [], seen = new Set()) {
  if (!value || typeof value !== 'object' || seen.has(value)) return output;
  seen.add(value);
  if (!Array.isArray(value) && dateFromRecord(value)) output.push(value);
  for (const child of Array.isArray(value) ? value : Object.values(value)) objectsWithDates(child, output, seen);
  return output;
}

function numeric(record, names) {
  for (const name of names) {
    const raw = record?.[name];
    if (raw === null || raw === undefined || raw === '') continue;
    const value = Number(raw);
    if (Number.isFinite(value)) return value;
  }
  return null;
}

function metricFields(record, kind) {
  const output = {};
  const definitions = {
    hrv_ms: ['hrv', 'hrvMs', 'hrv_ms', 'avgHrv', 'averageHrv', 'sleepHrv', 'rmssd'],
    hrv_baseline_ms: ['hrvBaseline', 'hrv_baseline_ms'],
    resting_hr_bpm: ['restingHeartRate', 'resting_heart_rate', 'restingHr', 'resting_hr_bpm', 'rhr'],
    stress: ['stress', 'stressLevel', 'avgStress', 'averageStress'],
    recovery: ['recovery', 'recoveryStatus', 'recovery_score', 'recoveryScore'],
    sleep_minutes: ['sleepMinutes', 'sleep_minutes', 'totalSleepMinutes', 'total_duration_minutes', 'sleepDurationMinutes'],
    sleep_window_minutes: ['sleep_window_minutes'],
    sleep_score: ['sleepScore', 'sleep_score', 'qualityScore', 'quality_score'],
    awake_minutes: ['awakeMinutes', 'awake_minutes'],
    daily_sleep_minutes: ['daily_sleep_minutes'],
    naps_minutes: ['naps_minutes'],
    awake_count: ['awake_count'],
    avg_hr_bpm: ['avgHeartRate', 'averageHeartRate', 'avg_hr', 'avgHr'],
    steps: ['steps', 'stepCount', 'step_count'],
    calories_kcal: ['calories', 'caloriesKcal', 'calories_kcal'],
    training_load: ['trainingLoad', 'training_load', 'weeklyTrainingLoad'],
    short_term_training_load: ['shortTermLoad', 'short_term_load', 'short_term_training_load'],
    long_term_training_load: ['longTermLoad', 'long_term_load', 'long_term_training_load'],
    training_load_ratio: ['loadRatio', 'load_ratio', 'training_load_ratio'],
  };
  for (const [field, aliases] of Object.entries(definitions)) {
    const value = numeric(record, aliases);
    if (value !== null) output[field] = value;
  }
  if (kind === 'sleep') {
    for (const field of ['sleep_start_local', 'sleep_end_local', 'sleep_metrics_scope']) {
      if (typeof record[field] === 'string') output[field] = record[field];
    }
  }
  if (kind === 'hrv' && output.hrv_ms === undefined) {
    const value = numeric(record, ['value', 'score']);
    if (value !== null) output.hrv_ms = value;
  }
  if (kind === 'resting_heart_rate' && output.resting_hr_bpm === undefined) {
    const value = numeric(record, ['value']);
    if (value !== null) output.resting_hr_bpm = value;
  }
  if (kind === 'stress' && output.stress === undefined) {
    const value = numeric(record, ['value', 'score']);
    if (value !== null) output.stress = value;
  }
  return output;
}

function valueAfterColon(line) {
  const value = line.split(':').slice(1).join(':');
  const match = value.replace(/(?<=\d),(?=\d{3}\b)/g, '').match(/-?\d+(?:\.\d+)?/);
  return match ? Number(match[0]) : null;
}

function durationMinutes(line) {
  const value = line.split(':').slice(1).join(':');
  const hours = Number(value.match(/(\d+(?:\.\d+)?)\s*h/i)?.[1] || 0);
  const minutes = Number(value.match(/(\d+(?:\.\d+)?)\s*m(?:in)?\b/i)?.[1] || 0);
  if (/\d+(?:\.\d+)?\s*(?:h\b|m(?:in)?\b)/i.test(value)) return hours * 60 + minutes;
  const plain = value.match(/(\d+(?:\.\d+)?)\s*(?:minutes?|min)\b/i);
  return plain ? Number(plain[1]) : null;
}

function textRecords(text, kind, fallbackDate, evoHistory) {
  if (evoHistory) {
    // The current snapshot is undated. Only calendar rows from the explicitly
    // requested history can fill a day. Ignore current values and durations.
    const rows = [];
    for (const line of text.split(/\r?\n/)) {
      const match = line.trim().match(/^(\d{4}-\d{2}-\d{2}|\d{8}):\s*(\d+(?:\.\d+)?)\s*%$/);
      if (match && Number(match[2]) <= 100)
        rows.push({date: normalizeDate(match[1]), recovery:Number(match[2])});
    }
    return rows;
  }
  const byDate = new Map();
  let currentDate = null;
  const row = () => {
    // Only recovery is an undated current snapshot. A requested end date is
    // not evidence that sleep/HRV for that day has arrived from the watch.
    const date = currentDate || (kind === 'recovery' ? fallbackDate : null);
    if (!date) return null;
    if (!byDate.has(date)) byDate.set(date, { date });
    return byDate.get(date);
  };
  for (const sourceLine of String(text).split(/\r?\n/)) {
    const line = sourceLine.trim();
    if (!line) continue;
    // Dates in windows, request headers and "no data today" notes are not
    // record boundaries. Preserve the explicit wake-up-day heading.
    const heading = line.match(/^(?:---\s*)?(\d{4}-\d{2}-\d{2}|\d{8})(?:\s*---|:.*)?$/);
    const date = heading ? normalizeDate(heading[1]) : null;
    if (date) currentDate = date;
    const target = row();
    if (!target) continue;
    if (kind === 'hrv') {
      if (/^HRV Avg:/i.test(line)) target.hrv_ms = valueAfterColon(line);
      else if (/^Baseline:/i.test(line)) target.hrv_baseline_ms = valueAfterColon(line);
    } else if (kind === 'sleep') {
      if (/^Sleep Score:/i.test(line)) target.sleep_score = valueAfterColon(line);
      else if (/^Main Sleep(?: \(asleep\))?:/i.test(line)) target.sleep_minutes = durationMinutes(line);
      else if (/^Main Sleep Period \(incl\. awake\):/i.test(line)) target.sleep_window_minutes = durationMinutes(line);
      else if (/^Daily Sleep:/i.test(line)) target.daily_sleep_minutes = durationMinutes(line);
      else if (/^Naps Total(?: \(asleep\))?:/i.test(line)) target.naps_minutes = durationMinutes(line);
      else if (/^Awake Time:/i.test(line)) target.awake_minutes = durationMinutes(line);
      else if (/^Awake Count(?: \(.*\))?:/i.test(line)) target.awake_count = valueAfterColon(line);
      else if (/^Sleep metrics scope:/i.test(line)) target.sleep_metrics_scope = line.split(':').slice(1).join(':').trim();
      else if (/^Main Sleep Window:/i.test(line)) {
        const window = line.match(/(\d{4}-\d{2}-\d{2} \d{2}:\d{2})\s+-\s+(\d{4}-\d{2}-\d{2} \d{2}:\d{2})/);
        if (window) { target.sleep_start_local = window[1]; target.sleep_end_local = window[2]; }
      }
    } else if (kind === 'resting_heart_rate') {
      if (date && line.includes(':')) target.resting_hr_bpm = valueAfterColon(line);
    } else if (kind === 'stress' || kind === 'daily') {
      if (/^(Average )?Stress:/i.test(line)) target.stress = valueAfterColon(line);
      else if (/^Steps:/i.test(line)) target.steps = valueAfterColon(line);
      else if (kind === 'daily' && /^Test RHR:\s*[1-9]\d{0,2}\s*bpm$/i.test(line))
        target.resting_hr_bpm = valueAfterColon(line);
      // Daily Total includes awake time, unlike dedicated Main Sleep.
      else if (/^Total:/i.test(line) && kind === 'daily') target.sleep_window_minutes = durationMinutes(line.split('|')[0]);
    } else if (kind === 'recovery') {
      if (/^Recovery:/i.test(line)) target.recovery = valueAfterColon(line);
    } else if (kind === 'training_load') {
      if (/^Short-Term Load:/i.test(line)) target.short_term_training_load = valueAfterColon(line);
      else if (/^Long-Term Load:/i.test(line)) target.long_term_training_load = valueAfterColon(line);
      else if (/^Load Ratio:/i.test(line)) target.training_load_ratio = valueAfterColon(line);
    }
  }
  return [...byDate.values()].filter((record) => Object.keys(record).length > 1);
}

export function normalizeObservations(observations) {
  const byDate = new Map();
  const rank = new Map();
  const owners = { hrv_ms: 'hrv', hrv_baseline_ms: 'hrv', sleep_minutes: 'sleep',
    sleep_score: 'sleep', awake_minutes: 'sleep', sleep_window_minutes: 'sleep',
    daily_sleep_minutes: 'sleep', naps_minutes: 'sleep', awake_count: 'sleep',
    sleep_start_local: 'sleep', sleep_end_local: 'sleep', sleep_metrics_scope: 'sleep',
    resting_hr_bpm: 'resting_heart_rate', stress: 'stress' };
  // Freshness is acquisition time, never lexical range-key order.
  const ordered = [...observations].sort((a,b) => String(a.fetched_at || '').localeCompare(String(b.fetched_at || '')) || String(a.key || '').localeCompare(String(b.key || '')));
  for (const observation of ordered) {
    const payload = unwrapMcpResult(observation.payload);
    const evoHistory = observation.tool === 'queryEvoLab' && observation.kind === 'recovery';
    const records = typeof payload === 'string'
      ? textRecords(payload, observation.kind, observation.range?.end_date, evoHistory)
      : objectsWithDates(payload);
    for (const record of records) {
      const date = dateFromRecord(record);
      const metrics = metricFields(record, observation.kind);
      if (!date || !Object.keys(metrics).length) continue;
      if (evoHistory && (date < observation.range?.start_date || date > observation.range?.end_date ||
        !(metrics.recovery >= 0 && metrics.recovery <= 100))) continue;
      const prior = byDate.get(date) || { schema_version: WELLNESS_SCHEMA_VERSION, algorithm_version: WELLNESS_ALGORITHM_VERSION, date, sources: [], metric_sources: {} };
      for (const [field, value] of Object.entries(metrics)) {
        const priority = owners[field] === observation.kind ? 2 : 1;
        const key = `${date}:${field}`;
        if (priority < (rank.get(key) || 0)) continue;
        rank.set(key, priority);
        prior[field] = value;
        prior.metric_sources[field] = observation.tool;
      }
      prior.sources = [...new Set(Object.values(prior.metric_sources))].sort();
      byDate.set(date, prior);
    }
  }
  return [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date));
}

function mergeByKey(existing, incoming, key) {
  const rows = new Map(existing.map((row) => [row[key], row]));
  for (const row of incoming) {
    const prior = rows.get(row[key]);
    if (prior && prior.kind === row.kind && JSON.stringify(prior.payload) === JSON.stringify(row.payload)) continue;
    rows.set(row[key], { ...(prior || {}), ...row });
  }
  return [...rows.values()].sort((a, b) => String(a[key]).localeCompare(String(b[key])));
}

function mean(values) {
  const valid = values.filter(Number.isFinite);
  return valid.length ? valid.reduce((sum, value) => sum + value, 0) / valid.length : null;
}

function median(values) {
  const valid = values.filter(Number.isFinite).sort((a, b) => a - b);
  if (!valid.length) return null;
  const middle = Math.floor(valid.length / 2);
  return valid.length % 2 ? valid[middle] : (valid[middle - 1] + valid[middle]) / 2;
}

function trainingLoads(activityRows) {
  const byDate = new Map();
  for (const activity of activityRows) {
    if (!activity.date || !Number.isFinite(activity.training_load)) continue;
    byDate.set(activity.date, (byDate.get(activity.date) || 0) + activity.training_load);
  }
  return byDate;
}

export function rebuildWellness(paths) {
  const wp = wellnessPaths(paths);
  const observations = readJsonl(wp.raw);
  const daily = normalizeObservations(observations);
  const activityRows = readJsonl(paths.activitiesJsonl);
  const loads = trainingLoads(activityRows);
  for (const row of daily) row.local_activity_training_load = loads.get(row.date) ?? null;
  writeJsonl(wp.daily, daily);
  const recent = daily.slice(-28);
  const metricNames = ['hrv_ms', 'sleep_minutes', 'sleep_score', 'resting_hr_bpm', 'stress', 'recovery', 'training_load', 'local_activity_training_load'];
  const metrics = {};
  for (const metric of metricNames) {
    const values = recent.map((row) => row[metric]);
    metrics[metric] = { count: values.filter(Number.isFinite).length, mean: mean(values), median: median(values) };
  }
  const trends = {
    schema_version: WELLNESS_SCHEMA_VERSION,
    algorithm_version: WELLNESS_ALGORITHM_VERSION,
    data_through: daily.at(-1)?.date || null,
    recent_days: recent.length,
    metrics,
  };
  atomicWrite(wp.trends, stableJson(trends));
  return { observation_count: observations.length, daily_count: daily.length, data_through: trends.data_through };
}

function localToday(now = new Date(), timeZone = process.env.COROS_TIME_ZONE || Intl.DateTimeFormat().resolvedOptions().timeZone) {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(now);
  const get = (type) => parts.find((part) => part.type === type)?.value;
  return `${get('year')}-${get('month')}-${get('day')}`;
}

function shiftDate(date, days) {
  const value = new Date(`${date}T12:00:00Z`);
  value.setUTCDate(value.getUTCDate() + days);
  return value.toISOString().slice(0, 10);
}

export async function syncWellness(paths, options = {}) {
  const wp = wellnessPaths(paths);
  mkdirSync(join(wp.root, 'raw'), { recursive: true, mode: 0o700 });
  const previous = readJson(wp.state, {});
  const today = options.endDate || localToday(options.now, options.timeZone);
  const expected = ['hrv_ms', 'sleep_minutes', 'resting_hr_bpm', 'stress', 'recovery'];
  // An aggregate watermark may advance even while a dedicated tool is down.
  // Recover from the oldest actual metric watermark, retaining the late-data overlap.
  const cached = readJsonl(wp.daily);
  const watermarks = expected.map(field => cached.filter(row => row.date <= today && Number.isFinite(row[field])).at(-1)?.date).filter(Boolean);
  if (previous.data_through && previous.data_through <= today) watermarks.push(previous.data_through);
  const start = options.startDate || (watermarks.length ? shiftDate(watermarks.sort()[0], -2) : shiftDate(today, -27));
  const provider = options.provider || createOfficialProvider(options);
  const result = { remote: { status: 'not_attempted', error: null }, start_date: start, end_date: today, tools_called: [], missing_categories: [], observations_new: 0, daily_changed: false, data_through: previous.data_through || null };
  try {
    // The remote capability catalogue can change without a local upgrade.
    // Refresh once per network sync; offline trend/rebuild never queries it.
    const tools = await provider.listTools(true);
    const selected = selectWellnessTools(tools);
    if (!selected.length) throw new Error('official COROS MCP exposed no supported wellness tools');
    result.missing_categories = ['hrv', 'sleep', 'resting_heart_rate', 'stress', 'recovery']
      .filter((kind) => !selected.some((entry) => entry.kind === kind || entry.covers?.includes(kind)));
    const existing = readJsonl(wp.raw);
    const incoming = [];
    result.tools_failed = [];
    result.tool_attempts = {};
    result.tool_errors = {};
    for (const { kind, tool, section } of selected) {
      const args = argumentsForTool(tool, start, today, section);
      const request = section ? `${tool.name}:${section}` : tool.name;
      result.tools_called.push(request);
      const call = await callWellnessTool(provider, tool, args, options);
      result.tool_attempts[request] = call.attempts;
      if (call.failure) {
        result.tools_failed.push(request);
        result.tool_errors[request] = call.failure;
        continue;
      }
      const payload = scrub(call.response);
      incoming.push({ key: `${request}:${start}:${today}`, schema_version: WELLNESS_SCHEMA_VERSION,
        fetched_at: new Date().toISOString(), range: { start_date: start, end_date: today },
        kind, tool: tool.name, ...(section ? {section, args} : {}), payload });
    }
    const merged = mergeByKey(existing, incoming, 'key');
    // Preserve superseded raw observations before replacing logical keys.
    const history = readJsonl(wp.history);
    const revisions = new Map(history.map(row => [row.revision, row]));
    for (const prior of existing) {
      const next = incoming.find(row => row.key === prior.key);
      if (next && JSON.stringify(prior.payload) !== JSON.stringify(next.payload)) {
        const revision = createHash('sha256').update(JSON.stringify(prior)).digest('hex');
        revisions.set(revision, { ...prior, revision });
      }
    }
    if (revisions.size !== history.length) writeJsonl(wp.history, [...revisions.values()]);
    result.observations_new = merged.length - existing.length;
    writeJsonl(wp.raw, merged);
    const before = existsSync(wp.daily) ? readFileSync(wp.daily, 'utf8') : '';
    const rebuilt = rebuildWellness(paths);
    const after = readFileSync(wp.daily, 'utf8');
    result.daily_changed = before !== after;
    result.data_through = rebuilt.data_through;
    const current = normalizeObservations(incoming);
    result.metric_data_through = Object.fromEntries(expected.map(field => [field, current.filter(row => Number.isFinite(row[field])).at(-1)?.date || null]));
    result.missing_latest_metrics = expected.filter(field => result.metric_data_through[field] !== today);
    result.remote.status = !incoming.length ? 'failed'
      : result.tools_failed.length || result.missing_categories.length || result.missing_latest_metrics.length || !rebuilt.daily_count ? 'partial' : 'ok';
    if (result.remote.status === 'partial') result.remote.error = result.missing_categories.length
      ? `official tool coverage missing: ${result.missing_categories.join(', ')}`
      : `official responses lack requested-day metrics: ${result.missing_latest_metrics.join(', ')}`;
    if (result.tools_failed.length) result.remote.error = `official tools failed: ${result.tools_failed.join(', ')}`;
  } catch (error) {
    result.remote.status = 'failed';
    result.remote.error = compactError(error);
  }
  atomicWrite(wp.state, stableJson({
    schema_version: WELLNESS_SCHEMA_VERSION,
    algorithm_version: WELLNESS_ALGORITHM_VERSION,
    last_attempt_at: new Date().toISOString(),
    last_success_at: ['ok', 'partial'].includes(result.remote.status) ? new Date().toISOString() : previous.last_success_at || null,
    data_through: result.data_through,
    metric_data_through: result.metric_data_through || previous.metric_data_through || {},
    missing_latest_metrics: result.missing_latest_metrics || previous.missing_latest_metrics || [],
    last_remote_status: result.remote.status,
    tools_failed: result.tools_failed || [],
    tool_attempts: result.tool_attempts || {},
    tool_errors: result.tool_errors || {},
    missing_categories: result.missing_categories,
  }));
  return result;
}

// Presentation only. Use the dedicated sleep source; a daily summary may
// include naps/awake time. Neither the cache nor the device value is adjusted.
function sleepBrief(row, date) {
  const minutes = row?.sleep_minutes;
  const source = row?.metric_sources?.sleep_minutes;
  const dedicated = typeof source === 'string' &&
    selectWellnessTools([{ name: source }]).some(({ kind }) => kind === 'sleep');
  const prefix = `按 ${date} 醒来日计，`;
  if (!dedicated || !Number.isFinite(minutes) || minutes < 0) {
    return prefix + 'COROS 手表主睡眠估算暂缺。';
  }
  const rounded = Math.round(minutes);
  const hours = Math.floor(rounded / 60), rest = rounded % 60;
  const duration = hours ? `${hours} 小时${rest ? ` ${rest} 分` : ''}` : `${rest} 分`;
  return prefix + `COROS 手表估算主睡眠约 ${duration}（已排除设备识别的清醒时段）。`;
}

export function wellnessReport(daily, date = localToday()) {
  const required = ['sleep_minutes', 'hrv_ms', 'resting_hr_bpm', 'stress', 'recovery'];
  const row = daily.find(row => row.date === date && row.algorithm_version === WELLNESS_ALGORITHM_VERSION);
  const missing = required.filter(field => !Number.isFinite(row?.[field]));
  return { date, ready: missing.length === 0, missing_metrics: missing,
    sleep_brief: sleepBrief(row, date),
    metrics: Object.fromEntries(required.map(field => [field, Number.isFinite(row?.[field]) ? row[field] : null])),
    metric_data_through: Object.fromEntries(required.map(field => [field,
      daily.filter(r => r.date <= date && r.algorithm_version === WELLNESS_ALGORITHM_VERSION && Number.isFinite(r[field])).at(-1)?.date || null])),
  };
}

export function wellnessTrend(paths, { days = 28, date = localToday() } = {}) {
  const wp = wellnessPaths(paths);
  const daily = readJsonl(wp.daily);
  const selected = daily.slice(-Math.max(1, Number(days) || 28));
  const state = readJson(wp.state, {});
  return {
    ok: selected.length > 0,
    source: 'local_cache',
    data_through: selected.at(-1)?.date || state.data_through || null,
    days: selected.length,
    latest: selected.at(-1) || null,
    metric_data_through: state.metric_data_through || {},
    missing_latest_metrics: state.missing_latest_metrics || [],
    last_remote_status: state.last_remote_status || null,
    tools_failed: state.tools_failed || [],
    tool_attempts: state.tool_attempts || {},
    tool_errors: state.tool_errors || {},
    missing_categories: state.missing_categories || [],
    report: wellnessReport(daily, date),
    trends: readJson(wp.trends, null),
  };
}

export function validateWellness(paths) {
  const wp = wellnessPaths(paths);
  const observations = readJsonl(wp.raw);
  const daily = readJsonl(wp.daily);
  const state = readJson(wp.state, null);
  const secretHits = [];
  const hasSensitiveKey = (value) => {
    if (Array.isArray(value)) return value.some(hasSensitiveKey);
    if (!value || typeof value !== 'object') return false;
    return Object.entries(value).some(([key, child]) => SECRET_KEY.test(key) || hasSensitiveKey(child));
  };
  for (const [name, value] of [['raw', observations], ['daily', daily], ['state', state]]) {
    if (hasSensitiveKey(value)) secretHits.push(name);
  }
  const duplicateDates = daily.length - new Set(daily.map((row) => row.date)).size;
  return {
    schema_version: WELLNESS_SCHEMA_VERSION,
    algorithm_version: WELLNESS_ALGORITHM_VERSION,
    observation_count: observations.length,
    daily_count: daily.length,
    data_through: daily.at(-1)?.date || state?.data_through || null,
    duplicate_dates: duplicateDates,
    sensitive_key_hits: secretHits,
    valid: duplicateDates === 0 && secretHits.length === 0,
  };
}

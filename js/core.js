// 到着便データの整形・遅延判定・人数推定（外部通信なしの純粋な処理）
import { AIRPORTS, AIRLINES, DOMESTIC, TRUNK, SEATS, normalizeAircraft } from './data.js';

const STATUS_JA = {
  Adjusting: '機材繰り', Arrived: '到着済み', BaggageAvailable: '手荷物引渡中', Cancelled: '欠航',
  Delayed: '遅れ', EstimatedArrival: '到着予定', InAir: '航行中', Indefinite: '時刻未定',
  Landed: '着陸済み', LateArrival: '使用機遅れ', Maintenance: '使用機整備', NewTime: '時刻変更',
  OnTime: '定刻', Other: 'その他', PostponedTomorrow: '翌日運航', Takeoff: '離陸済み',
  Unknown: '不明', WeatherCheck: '天候調査中', Yesterday: '昨日便', DestinationChanged: '到着地変更',
  BadWeather: '天候不良', Diverted: '到着地変更', ExtraFlight: '臨時便',
};
const DELAY_STATUSES = new Set(['Delayed', 'LateArrival', 'Maintenance', 'NewTime', 'Indefinite', 'WeatherCheck', 'Adjusting', 'BadWeather']);
const CANCEL_STATUSES = new Set(['Cancelled', 'PostponedTomorrow', 'Diverted', 'DestinationChanged']);

const strip = (v, prefix) => (v == null ? null : String(v).replace(prefix, ''));
const first = (...vals) => vals.find(v => v !== undefined && v !== null && v !== '');

// 日本時間の「今日」(YYYY-MM-DD) と 0時からの分
export function jstNow(date = new Date()) {
  const j = new Date(date.getTime() + 9 * 3600e3);
  return { ymd: j.toISOString().slice(0, 10), minutes: j.getUTCHours() * 60 + j.getUTCMinutes() };
}

// "18:05" / "2026-11-03T18:05:00+09:00" → 0時からの分（日本時間）
export function toMinutes(v) {
  if (v == null || v === '') return null;
  const s = String(v);
  const hm = s.match(/^(\d{1,2}):(\d{2})/);
  if (hm) return (+hm[1] % 24) * 60 + +hm[2];
  const d = new Date(s);
  if (isNaN(d)) return null;
  return jstNow(d).minutes;
}

// データが作られた時刻（dc:date の最新、0時からの分）。ODPT の開発者ガイドラインで画面への表示が求められている
export function dataTime(records) {
  const ms = records.map(r => Date.parse(r['dc:date'])).filter(Number.isFinite);
  return ms.length ? jstNow(new Date(Math.max(...ms))).minutes : null;
}

export const fmt = m => (m == null ? null : `${String(Math.floor(((m % 1440) + 1440) % 1440 / 60)).padStart(2, '0')}:${String(((m % 60) + 60) % 60).padStart(2, '0')}`);

function flightNo(raw) {
  const s = String(raw).toUpperCase().replace(/\s/g, '');
  const m = s.match(/^([A-Z0-9]{2})(\d+)([A-Z]?)$/);
  return m ? `${m[1]} ${parseInt(m[2], 10)}${m[3]}` : s;
}

function terminalLabel(raw) {
  const s = String(raw || '');
  if (/International|Terminal3|T3/i.test(s)) return 'T3';
  if (/Terminal1|T1|North|JAL/i.test(s)) return 'T1';
  if (/Terminal2|T2|South|ANA/i.test(s)) return 'T2';
  return s ? s.split('.').pop() : null;
}

// 第1ターミナルは到着口が北ウイング・南ウイングに分かれている
function wingLabel(raw) {
  const s = String(raw || '');
  if (/North/i.test(s)) return '北';
  if (/South/i.test(s)) return '南';
  return null;
}

// 実データの odpt:arrivalGate は ANA の第2ターミナル国内線だけに "1,2,3" / "4,5,6" のような値で届く。
// 搭乗口ではなく、2か所ある手荷物受取場の台の番号と考えられるので「1〜3番」の形にする
export function claimLabel(raw) {
  const s = String(raw ?? '');
  if (!s.includes(',')) return null;
  const ns = [...new Set(s.split(',').map(x => parseInt(x, 10)).filter(Number.isFinite))].sort((a, b) => a - b);
  if (!ns.length) return null;
  const run = ns.length > 1 && ns.every((n, i) => i === 0 || n === ns[i - 1] + 1);
  return run ? `${ns[0]}〜${ns[ns.length - 1]}番` : `${ns.join('・')}番`;
}

// ODPT のレコード1件を扱いやすい形にそろえる（仕様と実データの揺れを吸収）
export function normalize(r) {
  const nums = [].concat(first(r['odpt:flightNumber'], r['odpt:flightNumbers'], []) || []).filter(Boolean);
  const flightNumbers = [...new Set(nums.map(flightNo))];
  const airlineRaw = strip(first(r['odpt:airline'], null), /^odpt\.(Airline|Operator):/) || (flightNumbers[0] || '').slice(0, 2);
  const origin = strip(first(r['odpt:departureAirport'], r['odpt:originAirport']), 'odpt.Airport:');
  const status = strip(first(r['odpt:flightStatus'], null), 'odpt.FlightStatus:');
  // 実データでは状況が空でも「出発遅延」などのお知らせだけ付いていることがある
  const summary = r['odpt:flightInformationSummary'] || null;
  const scheduled = toMinutes(first(r['odpt:scheduledArrivalTime'], r['odpt:scheduledTime']));
  const estimated = toMinutes(first(r['odpt:estimatedArrivalTime'], r['odpt:estimatedTime']));
  const actual = toMinutes(first(r['odpt:actualArrivalTime'], r['odpt:actualTime']));
  const gateRaw = first(r['odpt:arrivalGate'], r['odpt:gate']);
  const claim = claimLabel(gateRaw);
  const gate = claim ? null : strip(gateRaw, /^.*\./);
  const terminalRaw = first(r['odpt:arrivalAirportTerminal'], r['odpt:terminal']);
  return {
    id: first(r['owl:sameAs'], r['@id'], `${flightNumbers[0]}-${scheduled}`),
    flightNumbers,
    airline: { code: airlineRaw, name: AIRLINES[airlineRaw] || AIRLINES[(flightNumbers[0] || '').slice(0, 2)] || airlineRaw },
    origin: { code: origin, name: AIRPORTS[origin] || origin },
    domestic: origin ? DOMESTIC.has(origin) : !/TIAT/.test(r['odpt:operator'] || ''),
    terminal: terminalLabel(terminalRaw),
    wing: wingLabel(terminalRaw),
    gate: gate || null,
    claim,
    status: status ? { code: status, label: STATUS_JA[status] || status } : (summary?.ja ? { code: null, label: summary.ja } : null),
    delayNotice: /Delay/i.test(summary?.en || ''),
    aircraftRaw: first(r['odpt:aircraftModel'], r['odpt:aircraftType'], null),
    scheduled, estimated, actual,
  };
}

// 予定と最新（実績→見込みの順）との差。日付またぎも考慮
// 実績が予定より12時間以上前に見える便は「前日の予定便が0時を過ぎて着いた」もの（prevDay）
export function delayOf(f) {
  const latest = f.actual ?? f.estimated;
  if (f.scheduled == null || latest == null) return { latest: null, latestKind: null, delayMin: null, prevDay: false };
  let d = latest - f.scheduled;
  const prevDay = f.actual != null && d < -720;
  if (d < -720) d += 1440;
  if (d > 720) d -= 1440;
  return { latest, latestKind: f.actual != null ? 'actual' : 'estimated', delayMin: d, prevDay };
}

export function inWindow(m, from, to) {
  if (m == null) return false;
  return from <= to ? m >= from && m <= to : m >= from || m <= to; // 0時またぎ
}

// コードシェアが別レコードで来た場合にひとつへまとめる
// 同じ便名（前日便と当日便）や、機材が違う便（同時刻に着く別の便）はまとめない
export function dedupe(list) {
  const map = new Map();
  for (const f of list) {
    const key = `${f.scheduled}|${f.origin.code}|${f.terminal}`;
    const hits = map.get(key) || [];
    const hit = hits.find(h =>
      !h.flightNumbers.some(n => f.flightNumbers.includes(n)) &&
      (!h.aircraftRaw || !f.aircraftRaw || h.aircraftRaw === f.aircraftRaw));
    if (hit) hit.flightNumbers = [...new Set([...hit.flightNumbers, ...f.flightNumbers])];
    else map.set(key, [...hits, { ...f, flightNumbers: [...f.flightNumbers] }]);
  }
  return [...map.values()].flat();
}

// 推定人数。機材がわかれば座席数から、わからなければ路線から目安を出す
export function estimatePax(f, opts = {}) {
  const lfDom = opts.loadFactorDom ?? 0.72;
  const lfIntl = opts.loadFactorIntl ?? 0.8;
  const lf = f.domestic ? lfDom : lfIntl;
  if (f.seatsKnown) {
    return { estimate: Math.round(f.seatsKnown * lf), seats: f.seatsKnown, loadFactor: lf, aircraft: f.aircraftName || null, confidence: 'high' };
  }
  const code = normalizeAircraft(f.aircraftRaw);
  if (code) {
    const seats = f.domestic ? SEATS[code].dom : SEATS[code].intl;
    return { estimate: Math.round(seats * lf), seats, loadFactor: lf, aircraft: SEATS[code].name, confidence: 'mid' };
  }
  const big = ['JAL', 'ANA', 'JL', 'NH'].includes(f.airline.code) || ['JAL', 'ANA'].includes(f.airline.name);
  let seats;
  if (!f.domestic) seats = 250;
  else if (big && TRUNK.has(f.origin.code)) seats = 340;
  else seats = 166;
  return { estimate: Math.round(seats * lf), seats, loadFactor: lf, aircraft: null, confidence: 'low' };
}

// 画面に返す結果を組み立てる
export function buildResult(records, q, opts = {}) {
  const { from, to, threshold = 15, basis = 'scheduled', includeCancelled = true, scope = 'all' } = q;
  const flights = dedupe(records.map(normalize));
  const out = [];
  let watched = 0;
  const watchedBy = {}; // ターミナル別の対象便数
  for (const f of flights) {
    if (scope !== 'all' && f.domestic !== (scope === 'dom')) continue;
    const d = delayOf(f);
    if (basis !== 'latest' && d.prevDay) continue; // 予定時刻は前日なので「今日の予定」には入れない
    const ref = basis === 'latest' ? (d.latest ?? f.scheduled) : f.scheduled;
    if (!inWindow(ref, from, to)) continue;
    watched++;
    watchedBy[f.terminal] = (watchedBy[f.terminal] || 0) + 1;
    const code = f.status?.code;
    const cancelled = CANCEL_STATUSES.has(code);
    const flaggedLate = DELAY_STATUSES.has(code) || f.delayNotice;
    const late = d.delayMin != null ? d.delayMin >= threshold : flaggedLate;
    if (cancelled ? !includeCancelled : !late) continue;
    out.push({ ...f, ...d, cancelled, timeUnknown: !cancelled && d.delayMin == null });
  }
  out.sort((a, b) => (b.cancelled - a.cancelled) || ((b.delayMin ?? 9999) - (a.delayMin ?? 9999)) || a.scheduled - b.scheduled);
  return { flights: out, watched, watchedBy };
}

export function present(f, pax) {
  return {
    id: f.id,
    flightNumbers: f.flightNumbers,
    airline: f.airline,
    origin: f.origin,
    domestic: f.domestic,
    terminal: f.terminal,
    wing: f.wing,
    gate: f.gate,
    claim: f.claim,
    status: f.status,
    scheduled: fmt(f.scheduled),
    latest: fmt(f.latest),
    latestKind: f.latestKind,
    delayMin: f.delayMin,
    cancelled: f.cancelled,
    timeUnknown: f.timeUnknown,
    pax,
  };
}

// MET Norway Locationforecast global model. Do not accept visitor-supplied coordinates.
export const ENDPOINT = '/api/weather/kinmen.json';
export const UPSTREAM = 'https://api.met.no/weatherapi/locationforecast/2.0/compact?lat=24.4279&lon=118.3592';
export const USER_AGENT = 'kinmenguide.com/1.0 (https://kinmenguide.com/contact/)';
const HOUR = 3_600_000;
const MIN_INTERVAL = 3 * HOUR;
const MAX_AGE = 24 * HOUR;
const STORAGE_KEY = 'kinmen-met-v1';
const PUBLIC_HOSTS = new Set(['kinmenguide.com', 'www.kinmenguide.com']);
const KEPT_PERIODS = ['next_1_hours','next_6_hours','next_12_hours'];

const finite = (value, min, max) =>
  typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max ? value : null;
const time = (value) => typeof value === 'string' ? Date.parse(value) : NaN;
const iso = (ms) => new Date(ms).toISOString();
const TW = 'Asia/Taipei';

export function normalizeForecast(input, now) {
  const forecast = input?.properties;
  const modelTime = time(forecast?.meta?.updated_at);
  if (!Number.isFinite(modelTime) || modelTime > now + HOUR || now - modelTime > MAX_AGE) return null;
  const units = forecast?.meta?.units;
  if (units?.air_temperature !== 'celsius' || !Array.isArray(forecast?.timeseries)) return null;
  const dateFormat = new Intl.DateTimeFormat('en-CA', {timeZone:TW, year:'numeric', month:'2-digit', day:'2-digit'});
  const today = dateFormat.format(now);
  const noonDistance = (ms) => Math.abs((new Date(ms).getUTCHours() + 8) % 24 - 12);
  const windows = [];
  const daily = new Map();
  const unique = new Set();
  for (const entry of forecast.timeseries.slice(0, 500)) {
    const ms = time(entry?.time);
    if (!Number.isFinite(ms) || ms < now - HOUR || ms > now + 5 * 24 * HOUR || unique.has(ms)) continue;
    const details = entry?.data?.instant?.details;
    const tempC = finite(details?.air_temperature, -85, 65);
    if (tempC === null) continue;
    unique.add(ms);
    const period = entry?.data?.next_1_hours ?? entry?.data?.next_6_hours ?? entry?.data?.next_12_hours;
    const symbol = period?.summary?.symbol_code;
    const item = {
      at: iso(ms), tempC, humidity: units.relative_humidity === '%' ? finite(details?.relative_humidity, 0, 100) : null,
      windKmh: units.wind_speed === 'm/s' ? (finite(details?.wind_speed, 0, 150) === null ? null : Math.round(details.wind_speed * 3.6)) : null,
      symbol: typeof symbol === 'string' && /^[a-z_]{1,48}$/.test(symbol) ? symbol : null,
    };
    windows.push(item);
    const day = dateFormat.format(ms);
    if (day <= today) continue;
    if (!daily.has(day) || noonDistance(ms) < noonDistance(time(daily.get(day).at))) daily.set(day, item);
  }
  windows.sort((a,b) => time(a.at) - time(b.at));
  const first = windows.find(row => time(row.at) >= now) ?? windows.at(-1);
  if (!first || time(first.at) > now + 7 * HOUR) return null;
  return {updatedAt: iso(modelTime), first, days: [...daily.entries()].sort(([a],[b])=>a.localeCompare(b)).slice(0,3).map(([,row])=>row)};
}

function storageProjection(source) {
  const {meta, timeseries} = source.properties;
  return {properties:{meta:{
    updated_at:meta.updated_at, units:{
      air_temperature:meta.units.air_temperature, relative_humidity:meta.units.relative_humidity, wind_speed:meta.units.wind_speed,
    },
  }, timeseries:timeseries.slice(0,180).map(row => {
    const x = row?.data?.instant?.details;
    const data = {instant:{details:{
      air_temperature:finite(x?.air_temperature,-85,65),
      relative_humidity:finite(x?.relative_humidity,0,100),
      wind_speed:finite(x?.wind_speed,0,150),
    }}};
    for (const key of KEPT_PERIODS) {
      const period = row?.data?.[key];
      const symbol = period?.summary?.symbol_code;
      if (period && typeof symbol === 'string' && /^[a-z_]{1,48}$/.test(symbol)) {
        data[key] = {summary:{symbol_code:symbol}};
      }
    }
    return {time: typeof row?.time === 'string' && row.time.length <= 35 ? row.time : null,data};
  })}};
}

const maxTime = (...values) => Math.max(...values.map(v => Number.isFinite(v) ? v : 0));
function retryAt(value, now) {
  if (!value) return 0;
  return /^\d+$/.test(value) ? now + Number(value) * 1000 : time(value);
}
const json = (value, status = 200, headers = {}) =>
  Response.json(value, {status, headers: {'X-Robots-Tag':'noindex', 'X-Content-Type-Options':'nosniff', ...headers}});

// A named Durable Object serializes refreshes globally, even across Cloudflare locations.
export class WeatherStore {
  constructor(ctx) { this.storage = ctx.storage; this.pending = null; this.record = undefined; }
  async load(now, upstream = fetch) {
    if (this.record === undefined) this.record = (await this.storage.get(STORAGE_KEY)) ?? {};
    if (this.pending) return this.pending;
    if (now < (this.record.nextFetchAt ?? 0)) return this.record;
    const prior = this.record;
    this.pending = this.refresh(prior, now, upstream).finally(() => { this.pending = null; });
    return this.pending;
  }
  async refresh(prior, now, upstream) {
    let record = {...prior, nextFetchAt: now + MIN_INTERVAL};
    // Persist the reservation before upstream I/O, so eviction/restart cannot hammer MET.
    await this.storage.put(STORAGE_KEY, record);
    this.record = record;
    try {
      const headers = {'User-Agent':USER_AGENT, Accept:'application/json', 'Accept-Encoding':'gzip'};
      if (prior.lastModified) headers['If-Modified-Since'] = prior.lastModified;
      const options = {headers, signal:AbortSignal.timeout(6000), redirect:'manual'};
      let response = await upstream(UPSTREAM, options);
      if ([301,302,303,307,308].includes(response.status) && response.headers.get('Location')) {
        const next = new URL(response.headers.get('Location'), UPSTREAM);
        if (next.origin !== 'https://api.met.no' || !next.pathname.startsWith('/weatherapi/locationforecast/')) throw new Error('unexpected MET redirect');
        response = await upstream(next.href, options);
      }
      record.nextFetchAt = maxTime(record.nextFetchAt, time(response.headers.get('Expires')), retryAt(response.headers.get('Retry-After'), now));
      // Store the source series so a cached response can be cut against each request's actual time.
      if (response.status === 200 || response.status === 203) {
        if (response.status === 203) console.warn('MET Norway Locationforecast API reports deprecation');
        const raw = await response.json();
        if (!normalizeForecast(raw, now)) throw new Error('invalid forecast');
        const source = storageProjection(raw);
        record = {...record, source, lastModified: response.headers.get('Last-Modified') ?? undefined, failed:false};
      } else if (response.status === 304 && prior.source) {
        record.failed = false;
      } else {
        record.failed = true;
      }
    } catch {
      record.failed = true;
    }
    await this.storage.put(STORAGE_KEY, record);
    this.record = record;
    return record;
  }
  async fetch() {
    const now = Date.now();
    try {
      const record = await this.load(now);
      const data = normalizeForecast(record.source, now);
      if (data) return json({...data, stale:record.failed === true}, 200, {'Cache-Control':'public, max-age=300'});
    } catch {
      // Public travel content remains available even if the forecast storage is down.
    }
    return json({error:'forecast-unavailable'}, 503, {'Cache-Control':'no-store'});
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname !== ENDPOINT) return env.ASSETS.fetch(request);
    if (request.method !== 'GET') return json({error:'method-not-allowed'}, 405, {Allow:'GET','Cache-Control':'no-store'});
    if (url.search || !PUBLIC_HOSTS.has(url.hostname)) return json({error:'not-found'}, 404, {'Cache-Control':'no-store'});
    try {
      const object = env.KINMEN_MET_WEATHER.get(env.KINMEN_MET_WEATHER.idFromName('kinmen-v1'));
      return await object.fetch('https://kinmenguide.com' + ENDPOINT);
    } catch {
      return json({error:'forecast-unavailable'}, 503, {'Cache-Control':'no-store'});
    }
  },
};

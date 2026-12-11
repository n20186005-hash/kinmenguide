import {test} from 'node:test';
import assert from 'node:assert/strict';
import worker, {ENDPOINT, UPSTREAM, USER_AGENT, normalizeForecast, WeatherStore} from '../worker/met-weather.mjs';

const now = Date.parse('2026-12-11T03:31:00Z');
const h = 3600000;
const iso = ms => new Date(ms).toISOString();
function sample(at = now) {
  const timeseries = Array.from({length:22}, (_,i) => ({
    time:iso(at - h + 6*i*h), data:{
      instant:{details:{air_temperature:18+i, relative_humidity:77, wind_speed:5}},
      next_6_hours:{summary:{symbol_code:'partlycloudy_day'},details:{precipitation_amount:0}}
    }
  }));
  return {properties:{meta:{updated_at:iso(at-2*h),units:{air_temperature:'celsius',relative_humidity:'%',wind_speed:'m/s'}},timeseries}};
}
function store() {
  const mem = new Map();
  return {get:async k => structuredClone(mem.get(k)),put:async(k,v) => mem.set(k,structuredClone(v))};
}
function reply(payload, opts = {}) {
  return new Response(JSON.stringify(payload), {status:200, ...opts});
}

test('normalizes Taiwan calendar days, next available slot, units and no invented precipitation probability', () => {
  const result = normalizeForecast(sample(), now);
  assert.equal(result.first.tempC,19);
  assert.equal(result.first.humidity,77);
  assert.equal(result.first.windKmh,18);
  assert.equal(result.days.length,3);
  assert.equal(result.days[0].at,'2026-12-12T02:31:00.000Z');
  assert.ok(!('precipitationProbability' in result.first));
});
test('invalid/expired payloads fail; missing or wrong optional units are omitted', () => {
  assert.equal(normalizeForecast({properties:{}}, now),null);
  assert.equal(normalizeForecast(sample(now-48*h), now),null);
  const f = sample();
  f.properties.meta.units.relative_humidity = 'kg';
  delete f.properties.meta.units.wind_speed;
  const x = normalizeForecast(f,now);
  assert.equal(x.first.humidity,null);
  assert.equal(x.first.windKmh,null);
});
test('uses identity, honors Expires, coalesces concurrent requests, and conditions on Last-Modified after restart', async () => {
  const storage = store();
  const obj = new WeatherStore({storage});
  let calls = 0;
  const expires = new Date(now+4*h).toUTCString();
  const changed = new Date(now-2*h).toUTCString();
  await Promise.all(Array.from({length:16}, () => obj.load(now, async (url,options) => {
    calls++;
    assert.equal(url,UPSTREAM);
    assert.equal(options.headers['User-Agent'],USER_AGENT);
    return reply(sample(),{headers:{Expires:expires,'Last-Modified':changed}});
  })));
  assert.equal(calls,1);
  const rotated = new WeatherStore({storage});
  await rotated.load(now+3*h+1000, () => {throw new Error('fresh cache attempted an upstream request')});
  await rotated.load(now+4*h+1000, async (_,o) => {
    calls++;
    assert.equal(o.headers['If-Modified-Since'],changed);
    return new Response(null,{status:304});
  });
  assert.equal(calls,2);
});
test('degrades on provider errors and respects longer Retry-After, keeping a prior forecast', async () => {
  const storage = store();
  const obj = new WeatherStore({storage});
  await obj.load(now, async () => reply(sample()));
  const err = await obj.load(now+4*h, async () => new Response(null,{status:429,headers:{'Retry-After':'18000'}}));
  assert.equal(err.nextFetchAt,now+9*h);
  assert.equal(err.failed,true);
  assert.ok(normalizeForecast(err.source,now+4*h));
});
test('endpoint rejects arbitrary query parameters and method, and preserves static asset routing', async () => {
  let calls=0;
  const env={ASSETS:{fetch:async()=>new Response('static')},KINMEN_MET_WEATHER:{
    idFromName(v){ assert.equal(v,'kinmen-v1');return v; },
    get(){ return {fetch:async()=>{calls++;return new Response('weather');}}; },
  }};
  const request = (path,options) => new Request('https://kinmenguide.com'+path,options);
  assert.equal((await worker.fetch(request(ENDPOINT+'?lat=1'),env)).status,404);
  assert.equal((await worker.fetch(request(ENDPOINT,{method:'POST'}),env)).status,405);
  assert.equal((await worker.fetch(new Request('https://preview.example'+ENDPOINT),env)).status,404);
  assert.equal(await (await worker.fetch(request('/not-weather/'),env)).text(),'static');
  assert.equal(await (await worker.fetch(request(ENDPOINT),env)).text(),'weather');
  assert.equal(await (await worker.fetch(new Request('https://www.kinmenguide.com'+ENDPOINT),env)).text(),'weather');
  assert.equal(calls,2);
});

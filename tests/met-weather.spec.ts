import {expect, test} from '@playwright/test';

test('homepage shows localized MET forecast, source links and no browser calls to upstream', async ({page}) => {
  const direct: string[] = [];
  page.on('request', request => {
    if (/api\.met\.no|api\.open-meteo\.com/.test(request.url())) direct.push(request.url());
  });
  await page.route('**/api/weather/kinmen.json', route => route.fulfill({json:{
    updatedAt:'2026-12-11T00:00:00.000Z',
    first:{at:'2026-12-11T06:00:00.000Z',tempC:19,humidity:77,windKmh:18,symbol:'partlycloudy_day'},
    days:[{at:'2026-12-12T06:00:00.000Z',tempC:20,humidity:null,windKmh:null,symbol:'rain'}],
  }}));
  await page.goto('/');
  const section = page.getByRole('region',{name:'金門天氣預報'});
  await section.scrollIntoViewIfNeeded();
  await expect(section.getByText(/最近預報時段.*14:00.*19 °C.*局部多雲/)).toBeVisible();
  await expect(section.getByText(/濕度 77%.*風速 18 km\/h/)).toBeVisible();
  await expect(section.getByText(/預報更新.*08:00.*台灣時間/)).toBeVisible();
  await expect(section.getByRole('link',{name:'CC BY 4.0'})).toHaveAttribute('href','https://creativecommons.org/licenses/by/4.0/');
  await expect(section.getByRole('link',{name:'金門雨天備案'})).toHaveAttribute('href','/guides/kinmen-weather/');
  await expect(section.getByRole('link',{name:'中央氣象署預報'})).toHaveCount(0);
  await expect(section.getByRole('status')).toHaveCount(0);
  await expect(section).not.toContainText('船班、航班與濃霧警報');
  expect(direct).toHaveLength(0);
});

test('homepage keeps CWA fallback if MET forecast is unavailable', async ({page}) => {
  await page.route('**/api/weather/kinmen.json', route => route.fulfill({status:503,json:{error:'forecast-unavailable'}}));
  await page.goto('/');
  const section = page.getByRole('region',{name:'金門天氣預報'});
  await section.scrollIntoViewIfNeeded();
  await expect(section.getByRole('status')).toHaveText('預報暫停更新');
  await expect(section.getByRole('link',{name:'中央氣象署預報'})).toHaveAttribute('href','https://www.cwa.gov.tw/');
  await expect(section.getByText('最近預報時段', {exact:false})).toHaveCount(0);
});

test('cached forecast only adds a short stale label', async ({page}) => {
  await page.route('**/api/weather/kinmen.json', route => route.fulfill({json:{
    updatedAt:'2026-12-11T00:00:00.000Z', stale:true,
    first:{at:'2026-12-11T06:00:00.000Z',tempC:19,humidity:null,windKmh:null,symbol:'fair'}, days:[],
  }}));
  await page.goto('/');
  const section = page.getByRole('region',{name:'金門天氣預報'});
  await section.scrollIntoViewIfNeeded();
  await expect(section.getByRole('status')).toHaveText('顯示上次預報');
  await expect(section.getByText(/金門本島.*19 °C/)).toBeVisible();
  await expect(section.getByRole('link',{name:'中央氣象署預報'})).toHaveCount(0);
});

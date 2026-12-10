import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { chromium } from 'playwright-core';
import { service } from '../dispatch/server.js';
import { browserWindow } from './window.js';

async function call(origin, body, operation) {
  const request = body && {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Water-Operation': operation ?? randomUUID() },
    body: JSON.stringify(body),
  };
  const response = await fetch(origin + (body ? '/api/actions' : '/api/desk'), request);
  return { code: response.status, body: await response.json() };
}

async function reserve(origin, body, operation) {
  const reply = await call(origin, body, operation);
  assert.equal(reply.code, 201);
  return reply.body;
}

async function booking(page, origin) {
  await page.goto(origin);
  await page.getByRole('heading', { name: '北梁养护站' }).waitFor();
  await page.getByText('比较各车和地块').click();
  const summary = page.getByRole('table', { name: '当前可办条件' });
  await summary.waitFor();
  assert.match(await summary.getByRole('row').filter({ hasText: '南沟幼苗区' }).filter({ hasText: '补水大车' }).innerText(), /不通行/);
  await page.getByLabel('目标地块').selectOption('N1');
  await page.getByLabel('调度车辆').selectOption('V1');
  await page.getByLabel('预约水量（升）').fill('200');
  await page.getByLabel('预约说明').fill('北坡幼苗补水');
  await page.getByRole('button', { name: '确认预约' }).click();
  await page.getByText('已创建预约 T0001').waitFor();
}
async function perform(page, label, at, memo, version, water) {
  await page.getByLabel('现场分钟').fill(String(at));
  if (water) await page.getByLabel(water.label).fill(String(water.liters));
  await page.getByLabel('办理说明').fill(memo);
  await page.getByRole('button', { name: label }).click();
  await page.locator('.mobile[data-revision="' + version + '"]').waitFor();
}
async function download(page) {
  const waiting = page.waitForEvent('download');
  await page.getByRole('link', { name: '下载补水 CSV' }).click();
  const file = await waiting;
  assert.equal(file.suggestedFilename(), 'watering-register.csv');
  const chunks = [];
  for await (const chunk of await file.createReadStream()) chunks.push(chunk);
  return Buffer.concat(chunks).toString();
}

async function diversionShowcase(browser) {
  const local = service(resolve('dist', 'split'));
  await new Promise(done => local.listen(0, '127.0.0.1', done));
  const originTwo = 'http://127.0.0.1:' + local.address().port;
  const desk = await browserWindow(browser, false);
  const phone = await browserWindow(browser, true);
  const other = await browserWindow(browser, false);
  try {
    await reserve(originTwo, { action: 'reserve', plot: 'N5', vehicle: 'V1', slot: 0, liters: 200,
      note: '南沟首趟', revision: 0 }, 'divert-book-1');
    await reserve(originTwo, { action: 'draw', revision: 1, id: 'T0001', at: 3, note: '井口装水' },
      'divert-draw-1');

    await desk.phase('井边办理改投', async () => {
      await desk.page.goto(originTwo);
      await desk.page.getByRole('heading', { name: '北梁养护站' }).waitFor();
      await desk.page.getByLabel('已装水任务').selectOption('T0001');
      await desk.page.getByLabel('确认受阻位置').selectOption('G1');
      await desk.page.getByRole('button', { name: '查看可改投地块' }).click();
      const options = desk.page.getByRole('table', { name: '可改投地块' });
      await options.waitFor();
      const text = await options.innerText();
      assert.match(text, /北梁幼苗区/);
      assert.match(text, /石湾保苗区/);
      assert.match(await desk.page.locator('main').innerText(), /原路需从 井口岔道 继续前往 南沟幼苗区，该方向现在不能通行。/);
      assert.match(await desk.page.locator('main').innerText(), /原承诺 200 升已不能兑现/);
      const form = desk.page.locator('form', { has: desk.page.getByRole('button', { name: '确认改投' }) });
      await desk.page.locator('select[name=dest]').selectOption('N3');
      await form.locator('input[name=liters]').fill('120');
      await form.locator('input[name=at]').fill('8');
      await form.locator('input[name=note]').fill('青石坡塌方，改投石湾');
      await desk.page.getByRole('button', { name: '确认改投' }).click();
      await desk.page.getByText('已批准 T0001 改投 石湾保苗区。').waitFor();
      assert.match(await desk.page.getByRole('table', { name: '改投去向' }).innerText(), /石湾保苗区/);
    }, true);

    await phone.phase('改投后手机冷开', async () => {
      await phone.clearCache();
      await phone.page.goto(originTwo + '/mobile/V1');
      await phone.page.getByRole('heading', { name: '改投至 石湾保苗区' }).waitFor();
      await phone.page.getByRole('button', { name: '确认实送' }).waitFor();
      assert.match(await phone.page.locator('main').innerText(), /青石坡/);
    }, true);

    await other.phase('另一工位按原地块实送', async () => {
      const stale = await call(originTwo, { action: 'deliver', revision: 3, id: 'T0001', at: 30,
        actual: 200, note: '旧端按原地块收水' });
      assert.equal(stale.code, 409);
      assert.equal(stale.body.code, 'moved');
      assert.equal(stale.body.detail.dest, 'N3');
      const fresh = await reserve(originTwo, { action: 'deliver', revision: 3, id: 'T0001', at: 60,
        actual: 120, dest: 'N3', note: '改投地块实送' }, 'divert-deliver-1');
      assert.equal(fresh.status, 'delivered');
    });

    await phone.phase('改投送达与回井清点', async () => {
      await phone.page.getByRole('button', { name: '读取最新任务' }).click();
      await phone.page.locator('.mobile[data-revision="4"]').waitFor();
      await perform(phone.page, '结清回井', 120, '余水八十升回井清点', 5, { label: '回井升数', liters: 70 });
      await phone.page.getByRole('heading', { name: '暂无待办' }).waitFor();
    });
    const figures = await call(originTwo);
    assert.deepEqual(figures.body.figures, {
      stock: 1190, usable: 1190, reserved: 0, cargo: 0, delivered: 120, lost: 10, starting: 1320,
    });
    assert.deepEqual(figures.body.plots.find(row => row.id === 'N5').open, 210);
    assert.deepEqual(figures.body.plots.find(row => row.id === 'N3').open, 190);

    await desk.phase('井边核对原趟', async () => {
      await desk.page.goto(originTwo + '/settlement?trip=T0001');
      await desk.page.getByRole('table', { name: '预约与实际办理' }).waitFor();
      const text = await desk.page.locator('main').innerText();
      assert.match(text, /受阻于 青石坡，经批准改投 石湾保苗区；原地块原承诺 200 升不能再兑现，80 升未改投承诺/);
      assert.match(text, /改投承诺/);
      await desk.page.getByRole('link', { name: '查看同版本原据' }).click();
      const evidence = desk.page.getByRole('table', { name: '现场水量原据' });
      await evidence.getByText('受阻改投').waitFor();
      assert.equal(await evidence.getByRole('row').count(), 6);
      assert.match(await download(desk.page), /青石坡塌方，改投石湾/);
    }, true);

    const metrics = { phone: await phone.report(), desk: await desk.report() };
    assert.deepEqual(metrics.phone.error, []);
    assert.deepEqual(metrics.desk.error, []);
    assert.ok(metrics.phone.phases.every(row => !row.overflow));
    return { metrics, cold: metrics.phone.phases[0], origin: originTwo };
  } finally {
    await Promise.all([phone.close(), desk.close(), other.close()]);
    local.closeAllConnections();
    await new Promise(done => local.close(done));
  }
}

async function showcase(browser, mode) {
  const local = service(resolve('dist', mode));
  await new Promise(done => local.listen(0, '127.0.0.1', done));
  const origin = 'http://127.0.0.1:' + local.address().port;
  const desk = await browserWindow(browser, false);
  const truck = await browserWindow(browser, true);
  try {
    await desk.phase('井边预约', () => booking(desk.page, origin), true);
    await truck.phase('车辆冷开', async () => {
      await truck.page.goto(origin + '/mobile/V1');
      await truck.page.getByRole('heading', { name: '北梁幼苗区' }).waitFor();
      await truck.page.getByRole('button', { name: '井口取水' }).waitFor();
    }, true);
    await truck.phase('取水与陈旧动作', async () => {
      await perform(truck.page, '井口取水', 3, '井口装水', 2);
      const stale = await call(origin, { action: 'cancel', id: 'T0001', revision: 1, at: 3, note: '旧端拟撤回' });
      assert.equal(stale.code, 409);
      assert.equal(stale.body.code, 'stale');
      await truck.page.getByRole('button', { name: '确认实送' }).waitFor();
    });
    await truck.phase('断线确认和重试同一个回执', async () => {
      await truck.offline(true);
      await truck.page.getByLabel('现场分钟').fill('45');
      await truck.page.getByLabel('实送升数').fill('160');
      await truck.page.getByLabel('办理说明').fill('石阶上只送到一部分');
      await truck.page.getByRole('button', { name: '确认实送' }).click();
      await truck.page.getByRole('button', { name: '重试刚才办理' }).waitFor();
      assert.equal((await call(origin)).body.figures.cargo, 200);
      await truck.offline(false);
      await truck.page.getByRole('button', { name: '重试刚才办理' }).click();
      await truck.page.locator('.mobile[data-revision="3"]').waitFor();
      await truck.page.getByRole('button', { name: '结清回井' }).waitFor();
    });
    await truck.phase('回井计量', async () => {
      await perform(truck.page, '结清回井', 75, '其余有 5 升途中损耗', 4, { label: '回井升数', liters: 35 });
      await truck.page.getByRole('heading', { name: '暂无待办' }).waitFor();
    });
    const totals = (await call(origin)).body.figures;
    assert.deepEqual(totals, { stock: 1155, usable: 1155, reserved: 0, cargo: 0, delivered: 160, lost: 5, starting: 1320 });

    await desk.phase('打开路线详情', async () => {
      await desk.page.goto(origin + '/map?trip=T0001');
      await desk.page.getByRole('table', { name: '推荐路线' }).waitFor();
    }, true);
    await desk.phase('按需展开山路图', async () => {
      await desk.page.getByRole('button', { name: '展开山路图' }).click();
      await desk.page.getByRole('img', { name: '补水路线示意图' }).waitFor();
      await desk.page.getByLabel('图示方向').selectOption('all');
    });
    await desk.phase('从账房查该趟结算', async () => {
      await desk.page.goto(origin + '/settlement?trip=T0001');
      await desk.page.getByRole('table', { name: '预约与实际办理' }).waitFor();
      await desk.page.getByText('出井水量中有 5 升按回井清点归为损耗。').waitFor();
    }, true);
    const csv = await desk.phase('按任务读取原据', async () => {
      await desk.page.getByRole('link', { name: '查看同版本原据' }).click();
      const evidence = desk.page.getByRole('table', { name: '现场水量原据' });
      await evidence.getByText('地块实送').waitFor();
      assert.equal(await evidence.getByRole('row').count(), 5);
      const text = await download(desk.page);
      assert.match(text, /"回井水量"|车辆回井/);
      assert.doesNotMatch(text, /旧端拟撤回/);
      return text;
    }, true);
    const small = await truck.report();
    const operator = await desk.report();
    assert.deepEqual(small.error, []);
    assert.deepEqual(operator.error, []);
    assert.ok(small.phases.every(row => !row.overflow));
    return { small, operator, totals, csv };
  } finally {
    await Promise.all([truck.close(), desk.close()]);
    local.closeAllConnections();
    await new Promise(done => local.close(done));
  }
}

const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH ?? undefined,
  args: ['--no-sandbox', '--disable-dev-shm-usage'] });
try {
  const manifest = JSON.parse(await readFile('dist/split/manifest.json', 'utf8'));
  const split = await showcase(browser, 'split');
  const single = await showcase(browser, 'single');
  const diverted = await diversionShowcase(browser);
  assert.deepEqual(split.totals, single.totals);
  assert.equal(split.csv, single.csv);
  const cold = split.small.phases[0];
  const all = single.small.phases[0];
  assert.deepEqual(cold.scripts.runs.map(row => row.path), [manifest.entry]);
  assert.deepEqual(cold.data.runs.map(row => row.path), ['/api/vehicle/V1']);
  assert.ok(cold.scripts.body < all.scripts.body * .65);
  const map = manifest.files.find(row => row.source.includes('handheld/map-paint.js'));
  assert.equal(split.operator.phases.find(p => p.name === '打开路线详情').scripts.runs.some(row => row.path === map.href), false);
  assert.equal(split.operator.phases.find(p => p.name === '按需展开山路图').scripts.runs.some(row => row.path === map.href), true);
  const reroute = diverted.cold;
  assert.ok(reroute.scripts.transfer < 14336,
    '改投冷开脚本线路传输 ' + reroute.scripts.transfer + ' 字节，超过 14 KiB 预算');
  assert.deepEqual(reroute.data.runs.map(row => row.path), ['/api/vehicle/V1']);
  console.log(JSON.stringify({ chromium: browser.version(), divertWire: reroute.scripts.transfer,
    cold: { split: cold.scripts.body, single: all.scripts.body,
      splitWire: cold.scripts.transfer, singleWire: all.scripts.transfer },
    results: [split, single], diverted: { phone: diverted.metrics.phone, desk: diverted.metrics.desk,
      wire: reroute.scripts.transfer },
  }, null, 2));
} finally { await browser.close(); }

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fleet, plots, station } from '../watershed/terrain.js';
import { freshDay, record } from '../dispatch/shift.js';
import { totals } from '../dispatch/quantities.js';
import { blockOf, diversionPlan } from '../dispatch/diversion.js';
import { deskSnapshot, vehicleSnapshot } from '../dispatch/readout.js';
import { settlement } from '../dispatch/settlement.js';

const book = (fields = {}) => record(freshDay(), {
  action: 'reserve', revision: 0, plot: 'N5', vehicle: 'V1', slot: 0, liters: 200, note: '南沟首趟', ...fields,
}).day;
const act = (day, action, fields = {}) => record(day, {
  revision: day.revision, action, id: 'T0001', note: '当班办理', ...fields,
}).day;
const loaded = () => record(book(), {
  action: 'draw', revision: 1, id: 'T0001', at: 3, note: '井口装水',
}).day;

const divert = (day, fields = {}) => record(day, {
  revision: day.revision, action: 'divert', id: 'T0001', at: 7, place: 'G1',
  note: '青石坡暂时不能通行', plan: { plot: 'N3', liters: 200, at: 7 }, ...fields,
});

test('青石坡受阻后只保留车辆还能安全往返的地块', () => {
  const day = loaded();
  const trip = day.trips.T0001;
  assert.equal(trip.route.out.nodes.join('>'), 'W0>G0>G1>N5');
  assert.equal(blockOf(trip, 'G1').safe, 'G0');
  assert.equal(blockOf(trip, 'G1').minutes, 4);
  assert.equal(blockOf(trip, 'G0'), null);
  assert.equal(blockOf(trip, 'N5'), null);
  assert.equal(blockOf(trip, 'W0'), null);

  const plan = diversionPlan(day, 'T0001', 'G1');
  assert.deepEqual(plan.options.map(row => row.plot), ['N1', 'N2', 'N3', 'N4']);
  for (const row of plan.options) {
    assert.equal(row.reason, null, row.plot);
    assert.equal(row.out.nodes[0], 'G0');
    assert.equal(row.back.nodes.at(-1), 'W0');
  }
  const north = plan.options.find(row => row.plot === 'N1');
  assert.deepEqual(north.out.nodes, ['G0', 'G2', 'G3', 'N1']);
  assert.equal(north.out.minutes, 12 + 15 + 8 + 16);
  assert.equal(north.arrive, 7 + 35);
  assert.ok(plan.options.every(row => row.back.nodes.at(-1) === 'W0'));
});

test('受阻位置必须真正挡住原路，井口和末段地块不能当作受阻点', () => {
  const day = loaded();
  for (const place of ['W0', 'N5', undefined, 'G9', '__proto__']) {
    assert.throws(() => diversionPlan(day, 'T0001', place), { code: 'place' });
  }
  assert.throws(() => diversionPlan(day, 'T0001', 'G0'), { code: 'origin' });
  for (const place of [undefined, null, 'G0', 'W0', 'G9', '__proto__', 42, []]) {
    assert.throws(() => divert(day, { place, plan: { plot: 'N3', liters: 100, at: 7 } }), { code: 'place' });
  }
  const clear = record(day, {
    revision: 2, action: 'divert', id: 'T0001', at: 7, place: 'G1', note: '假装受阻',
    plan: { plot: 'N3', liters: 200, at: 7 },
  }).day;
  assert.equal(clear.trips.T0001.status, 'diverted');
  assert.throws(() => divert(day, { plan: { plot: 'N5', liters: 100, at: 7 } }), { code: 'unknown' });
  assert.throws(() => divert(day, { plan: { plot: 'N3', liters: 400, at: 7 } }), { code: 'number' });
  assert.throws(() => divert(day, { plan: { plot: 'N3', liters: 10, at: 7 } }), { code: 'number' });
  assert.throws(() => divert(day, { plan: { plot: 'N3', liters: 100, at: 6 } }),
    error => error.code === 'number' && /7 至 1440/.test(error.message));
});

test('改投只承诺新去处，未改投的水留在车上且不算井内可预约', () => {
  const day = loaded();
  const before = totals(day);
  assert.equal(before.reserved, 0);
  assert.equal(before.usable, station.water - 200);
  const plan = diversionPlan(day, 'T0001', 'G1');
  assert.deepEqual(plan.original, { name: '南沟幼苗区', liters: 200, unmet: 200, reopens: 210 });

  const moved = divert(day, { plan: { plot: 'N3', liters: 120, at: 7 } }).day;
  const trip = moved.trips.T0001;
  assert.equal(trip.status, 'diverted');
  assert.equal(trip.dest, 'N3');
  assert.equal(trip.destLiters, 120);
  assert.equal(trip.cargo, 200);
  assert.equal(trip.kept, 80);
  assert.equal(trip.unmet, 200);
  const after = totals(moved);
  assert.deepEqual(after.byPlot.N5, { promised: 0, delivered: 0 });
  assert.deepEqual(after.byPlot.N3, { promised: 120, delivered: 0 });
  assert.equal(after.onTruck, 200);
  assert.equal(after.usable, station.water - 200);
  assert.equal(after.ledgerWater, station.water);
  assert.equal(deskSnapshot(moved).plots.find(row => row.plot === 'N3' || row.id === 'N3').open, 190);
});

test('改投之后不能按原地块收水，原趟的实送登记不会重复生效', () => {
  const day = loaded();
  assert.throws(() => act(day, 'deliver', { at: 20, actual: 200 }), { code: 'early' });
  const moved = divert(day).day;
  assert.throws(() => act(moved, 'deliver', { at: 60, actual: 200 }), { code: 'moved' });
  assert.throws(() => act(moved, 'deliver', { at: 60, actual: 200, dest: 'N5' }), { code: 'moved' });
  assert.throws(() => act(moved, 'deliver', { at: 44, actual: 200, dest: 'N3' }), { code: 'early' });
  assert.throws(() => act(moved, 'deliver', { at: 60, actual: 201, dest: 'N3' }), { code: 'number' });
  assert.throws(() => act(moved, 'divert', { at: 60, place: 'G1' }), { code: 'phase' });
  assert.throws(() => act(moved, 'cancel', { at: 60 }), { code: 'phase' });

  const done = act(moved, 'deliver', { at: 60, actual: 120, dest: 'N3' });
  assert.equal(done.trips.T0001.actual, 120);
  assert.equal(totals(done).byPlot.N5.delivered, 0);
  assert.equal(totals(done).byPlot.N3.delivered, 120);
  assert.equal(totals(done).onTruck, 80);
  assert.throws(() => act(done, 'deliver', { at: 61, actual: 10, dest: 'N3' }), { code: 'phase' });

  const end = act(done, 'settle', { at: 120, back: 70 });
  assert.equal(end.trips.T0001.loss, 10);
  assert.equal(totals(end).stock, station.water - 120 - 10);
  assert.equal(totals(end).onTruck, 0);
  assert.equal(totals(end).ledgerWater, station.water);
});

test('另一工位已按原地块实送后，改投被拒并指出当前去处', () => {
  const day = loaded();
  const delivered = act(day, 'deliver', { at: 40, actual: 190 });
  assert.throws(() => divert(delivered), error => error.code === 'phase'
    && error.detail.current === 'delivered' && /原地块/.test(error.message));
  const fresh = divert(day).day;
  const settled = act(act(fresh, 'deliver', { at: 60, actual: 200, dest: 'N3' }), 'settle', { at: 110, back: 0 });
  assert.throws(() => divert(settled), { code: 'phase' });
  assert.equal(vehicleSnapshot(settled, 'V1').trip, null);
});

test('已排的下一趟预约不会替受阻车辆另立去处，但会限制回井时刻', () => {
  let day = book();
  day = record(day, {
    action: 'reserve', revision: 1, plot: 'N2', vehicle: 'V1', slot: 68, liters: 120, note: '西坡次趟',
  }).day;
  day = act(day, 'draw', { at: 3 });
  const next = day;
  const plan = diversionPlan(next, 'T0001', 'G1');
  assert.equal(plan.options.find(row => row.plot === 'N3').reason, null);
  assert.equal(plan.options.find(row => row.plot === 'N1').reason, 'queue');
  const moved = divert(next, { plan: { plot: 'N3', liters: 150, at: 8 } }).day;
  assert.equal(moved.trips.T0001.dest, 'N3');
  assert.equal(moved.trips.T0002.status, 'reserved');
  assert.equal(totals(moved).onTruck, 200);
});

test('改投后的手机任务和服务端结算都指向经批准的去处', () => {
  const moved = divert(loaded(), { plan: { plot: 'N3', liters: 120, at: 7 } }).day;
  const phone = vehicleSnapshot(moved, 'V1');
  assert.equal(phone.trip.status, 'diverted');
  assert.equal(phone.trip.destName, '石湾保苗区');
  assert.deepEqual(phone.trip.approved, {
    dest: 'N3', destName: '石湾保苗区', plot: 'N5', plotName: '南沟幼苗区',
    at: 7, blocked: 'G1', blockedName: '青石坡', unmet: 200, kept: 80,
  });
  assert.deepEqual(phone.trip.destRoute, ['青石坡', '井口岔道', '缓坡转台', '石湾保苗区']);
  assert.deepEqual(phone.trip.actions, [{ id: 'deliver', from: 45, key: 'actual', max: 120,
    name: '确认实送', dest: 'N3' }]);

  const recordOut = settlement(moved, 'T0001');
  assert.equal(recordOut.dest, '石湾保苗区');
  assert.equal(recordOut.diverted, true);
  assert.deepEqual(recordOut.blocked, { place: 'G1', name: '青石坡', at: 4 });
  assert.deepEqual(recordOut.checkpoints.map(row => row.action), ['reserve', 'draw', 'divert', 'deliver', 'settle']);
  assert.equal(recordOut.checkpoints[2].target, 7);
  assert.equal(recordOut.checkpoints[3].target, 45);
  assert.equal(recordOut.checkpoints[3].label, '改投送达');
  assert.deepEqual(recordOut.amounts, {
    requested: 200, loaded: 200, received: null, returned: null, lost: null,
    onTruck: 200, diverted: 120, unmet: 200, kept: 80, deficit: null,
  });
  assert.equal(recordOut.findings[0].kind, 'diverted');
  assert.match(recordOut.findings[0].text, /青石坡/);
  assert.match(recordOut.findings[0].text, /石湾保苗区/);
  assert.equal(recordOut.diversion.action, 'divert');
  assert.equal(recordOut.diversion.note, '青石坡暂时不能通行');

  const closed = act(act(moved, 'deliver', { at: 60, actual: 110, dest: 'N3' }), 'settle', { at: 120, back: 80 });
  const final = settlement(closed, 'T0001');
  assert.deepEqual(final.checkpoints.map(row => row.actual), [0, 3, 7, 60, 120]);
  assert.deepEqual(final.findings.map(row => row.kind), ['diverted', 'short', 'loss', 'delay']);
  assert.equal(final.amounts.deficit, 10);
});

test('改投还受车辆下一趟预约和收班时间约束', () => {
  let day = book();
  day = record(day, {
    action: 'reserve', revision: 1, plot: 'N1', vehicle: 'V1', slot: 68, liters: 200, note: '北梁次趟',
  }).day;
  day = act(day, 'draw', { at: 3 });
  const plan = diversionPlan(day, 'T0001', 'G1');
  const north = plan.options.find(row => row.plot === 'N1');
  assert.equal(north.reason, 'queue');
  assert.equal(north.queue, 'T0002');
  assert.equal(plan.options.find(row => row.plot === 'N3').reason, null);
  assert.throws(() => divert(day, { at: 8, plan: { plot: 'N1', liters: 150, at: 8 } }), { code: 'queue' });
  const south = divert(day, { at: 8, plan: { plot: 'N3', liters: 150, at: 8 } }).day;
  assert.equal(south.trips.T0001.dest, 'N3');
});

test('改投受托地块自身的剩余需水封顶，已送足的地块不在候选内', () => {
  let day = loaded();
  const target = plots.find(row => row.id === 'N3');
  const filled = record(day, {
    action: 'reserve', revision: 2, plot: 'N3', vehicle: 'V2', slot: 10, liters: target.target, note: '石湾先约满',
  }).day;
  const plan = diversionPlan(filled, 'T0001', 'G1');
  const row = plan.options.find(option => option.plot === 'N3');
  assert.equal(row.reason, 'met');
  assert.equal(row.demand.open, 0);
  assert.throws(() => record(filled, {
    revision: filled.revision, action: 'divert', id: 'T0001', at: 7, place: 'G1', note: '撞满额地块',
    plan: { plot: 'N3', liters: 100, at: 7 },
  }), { code: 'met' });
  const partial = record(day, {
    action: 'reserve', revision: 2, plot: 'N3', vehicle: 'V2', slot: 10, liters: 300, note: '石湾差十升',
  }).day;
  const capped = diversionPlan(partial, 'T0001', 'G1').options.find(option => option.plot === 'N3');
  assert.equal(capped.demand.open, 10);
  assert.equal(capped.capacity, 10);
  assert.equal(capped.minimum, 10);
});

test('改投入账后各车各趟仍保持水量守恒', () => {
  const moved = divert(loaded(), { plan: { plot: 'N2', liters: 200, at: 7 } }).day;
  assert.equal(totals(moved).stock, station.water - 200);
  assert.equal(totals(moved).onTruck, 200);
  assert.equal(totals(moved).usable, station.water - 200);
  assert.equal(totals(moved).reserved, 0);
  assert.equal(totals(moved).ledgerWater, station.water);
  assert.equal(fleet.V1.tank >= moved.trips.T0001.destLiters, true);
});

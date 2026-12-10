import { areas, fleet, points, station } from '../watershed/terrain.js';
import { progress } from '../watershed/pathfinder.js';
import { authorizeReservation } from './candidates.js';
import { authorizeDiversion } from './diversion.js';
import { actionNames, continuing, verifyAmounts } from './quantities.js';
import { ensure, integer, note, revision } from './input.js';

export function freshDay() {
  return { revision: 0, now: 0, stock: station.water, next: 1, trips: {}, events: [] };
}

function runState(trip, needed) {
  ensure(trip.status === needed, 'phase', '本趟状态已变化，请核对办理顺序', 409, { current: trip.status });
}
function atTime(day, raw) {
  return integer(raw.at, '现场分钟', day.now, 1440);
}
function activeTrip(day, example) {
  return Object.values(day.trips).find(row => row.id !== example.id
    && continuing.has(row.status) && row.vehicle === example.vehicle && row.status !== 'reserved');
}
function otherLoad(day, trip) {
  return Object.values(day.trips).find(row => row.id !== trip.id
    && continuing.has(row.status) && row.status !== 'reserved' && row.vehicle === trip.vehicle);
}

const commands = {
  reserve(day, raw) {
    const options = authorizeReservation(day, raw);
    const id = 'T' + String(day.next++).padStart(4, '0');
    const trip = {
      id, plot: options.plot, vehicle: options.vehicle, liters: raw.liters,
      slot: options.at, until: options.end, route: options.route, loadMinutes: options.load,
      status: 'reserved', acceptedAt: day.now, at: day.now, drawnAt: null, deliveredAt: null,
      cargo: 0, actual: 0, returned: 0, loss: 0,
    };
    day.trips[id] = trip;
    return { trip, amount: trip.liters };
  },
  cancel(day, raw, trip) {
    runState(trip, 'reserved');
    atTime(day, raw);
    trip.status = 'cancelled';
    return { trip, amount: trip.liters };
  },
  draw(day, raw, trip) {
    runState(trip, 'reserved');
    atTime(day, raw);
    ensure(raw.at >= trip.slot && raw.at <= trip.slot + trip.loadMinutes,
      'slot', '未到取水窗口或预约已过时，需撤回再约', 409, { from: trip.slot, to: trip.slot + trip.loadMinutes });
    const busy = activeTrip(day, trip);
    ensure(!busy, 'occupied', '车辆仍承担上一趟补水', 409, { trip: busy?.id });
    ensure(day.stock >= trip.liters, 'stock', '井边实物不足', 409);
    trip.drawnAt = raw.at;
    trip.cargo = trip.liters;
    day.stock -= trip.liters;
    trip.status = 'loaded';
    return { trip, amount: trip.liters };
  },
  divert(day, raw, trip) {
    ensure(trip.status === 'loaded', 'phase', trip.status === 'delivered'
      ? '本趟已按原地块登记实送，改投不再生效' : '只有已装水、尚未交收的车才能办理改投',
    409, { current: trip.status });
    const at = atTime(day, raw);
    ensure(at >= trip.drawnAt, 'early', '受阻还要在装水之后才能确认', 409, { from: trip.drawnAt });
    const first = otherLoad(day, trip);
    ensure(!first, 'occupied', '另一工位已为该车登记目的地', 409, { trip: first?.id });

    const plan = authorizeDiversion(day, raw.plan, trip, { place: raw.place, at });
    trip.status = 'diverted';
    trip.dest = plan.plot;
    trip.destLiters = plan.liters;
    trip.divertedAt = at;
    trip.blockedAt = { place: plan.block.place, name: points[plan.block.place].name, minutes: plan.block.minutes };
    trip.unmet = plan.original.unmet;
    trip.kept = trip.cargo - plan.liters;
    trip.divertedRoute = { out: plan.out, back: plan.back };
    return { trip, amount: plan.liters, diversion: plan, at };
  },
  deliver(day, raw, trip) {
    runState(trip, 'loaded');
    ensure(raw.dest === undefined || raw.dest === trip.plot, 'moved',
      '本趟已改投，不能按原地块登记实送', 409, { dest: trip.dest ?? trip.plot });
    const at = atTime(day, raw);
    const actual = integer(raw.actual, '交收水量', 0, trip.cargo);
    ensure(at >= trip.drawnAt + trip.route.out.minutes, 'early', '预计尚未到达地块', 409,
      { earliest: trip.drawnAt + trip.route.out.minutes });
    trip.status = 'delivered';
    trip.actual = actual;
    trip.cargo -= actual;
    trip.deliveredAt = at;
    return { trip, amount: actual };
  },
  deliverDiverted(day, raw, trip) {
    runState(trip, 'diverted');
    ensure(raw.dest === trip.dest, 'moved', '本趟批准去处与提交的地块不一致，请读取最新改投',
      409, { dest: trip.dest });
    const at = atTime(day, raw);
    const actual = integer(raw.actual, '交收水量', 0, trip.destLiters);
    ensure(at >= trip.divertedAt + trip.divertedRoute.out.minutes, 'early', '预计尚未到达改投地块', 409,
      { earliest: trip.divertedAt + trip.divertedRoute.out.minutes });
    trip.status = 'delivered';
    trip.actual = actual;
    trip.cargo -= actual;
    trip.deliveredAt = at;
    return { trip, amount: actual };
  },
  settle(day, raw, trip) {
    ensure(trip.status === 'delivered', 'phase', '本趟状态已变化，请核对办理顺序', 409, { current: trip.status });
    const at = atTime(day, raw);
    const back = trip.divertedRoute?.back ?? trip.route.back;
    ensure(at >= trip.deliveredAt + back.minutes, 'early', '预计尚未返回井口', 409,
      { earliest: trip.deliveredAt + back.minutes });
    const amount = integer(raw.back, '回井水量', 0, trip.cargo);
    trip.returned = amount;
    trip.loss = trip.cargo - amount;
    trip.status = 'closed';
    trip.cargo = 0;
    day.stock += amount;
    return { trip, amount };
  },
};

export function record(input, raw) {
  revision(raw.revision, input.revision);
  const name = raw.action === 'deliver' && raw.id && Object.hasOwn(input.trips, raw.id)
    && input.trips[raw.id].status === 'diverted' ? 'deliverDiverted' : raw.action;
  ensure(Object.hasOwn(commands, name), 'action', '不支持这项办理', 404);
  const reason = note(raw.note);
  const trip = raw.action === 'reserve' ? undefined : Object.hasOwn(input.trips, raw.id) && input.trips[raw.id];
  ensure(raw.action === 'reserve' || trip, 'trip', '找不到该趟补水任务', 404);

  const day = structuredClone(input);
  const outcome = commands[name](day, raw, trip ? day.trips[trip.id] : undefined);
  const { trip: changed, amount, diversion } = outcome;
  day.revision++;
  day.now = raw.action === 'reserve' ? day.now : (outcome.at ?? raw.at);
  changed.at = day.now;
  const report = verifyAmounts(day);
  const entry = {
    seq: day.revision, trip: changed.id, action: raw.action, label: actionNames[raw.action], at: day.now,
    plot: points[changed.plot].name, vehicle: fleet[changed.vehicle].name,
    amount, status: changed.status, note: reason, available: report.usable,
    inTransit: report.onTruck, accounted: report.ledgerWater,
    ...(diversion ? { dest: diversion.name } : {}),
  };
  day.events.push(entry);
  return { day, receipt: { revision: day.revision, id: changed.id,
    plot: areas[changed.plot].id, status: changed.status, event: entry,
    ...(diversion ? { dest: diversion.plot } : {}) } };
}

import { fleet, points } from '../watershed/terrain.js';
import { selected } from './input.js';
import { phaseNames } from './quantities.js';

function checkpoints(trip, events) {
  const expected = [
    ['reserve', '预约', trip.acceptedAt],
    ['draw', '取水', trip.slot + trip.loadMinutes],
    trip.dest && ['divert', '受阻改投', trip.drawnAt + trip.blockedAt.minutes],
    ['deliver', trip.dest ? '改投送达' : '送达',
      trip.dest ? trip.divertedAt + trip.divertedRoute.out.minutes
        : trip.slot + trip.loadMinutes + trip.route.out.minutes + trip.route.watering],
    ['settle', '回井', trip.until],
  ].filter(Boolean);
  const rows = new Map(events.map(row => [row.action, row]));
  return expected.map(([action, label, target]) => {
    const actual = rows.get(action);
    return {
      action, label, target, actual: actual?.at ?? null, seq: actual?.seq ?? null,
      amount: actual?.amount ?? null, note: actual?.note ?? null,
      delay: actual ? actual.at - target : null,
    };
  });
}

function measures(trip) {
  const measured = trip.status === 'closed' || trip.status === 'delivered';
  const promise = trip.destLiters ?? trip.liters;
  return {
    requested: trip.liters,
    loaded: trip.drawnAt === null ? null : trip.liters,
    received: measured ? trip.actual : null,
    returned: trip.status === 'closed' ? trip.returned : null,
    lost: trip.status === 'closed' ? trip.loss : null,
    onTruck: trip.cargo,
    diverted: trip.dest ? trip.destLiters : null,
    unmet: trip.dest ? trip.unmet : null,
    kept: trip.dest ? trip.kept : null,
    deficit: measured ? promise - trip.actual : null,
  };
}

function findings(trip, day) {
  if (trip.status === 'cancelled') return [{ kind: 'released', text: '预约已撤回，未扣井水。' }];
  if (trip.status === 'reserved' && day.now > trip.slot + trip.loadMinutes) {
    return [{ kind: 'window', text: '该预约取水窗口已过，井水仍为此趟保留。' }];
  }
  const result = [];
  if (trip.dest) {
    result.push({ kind: 'diverted', text: '受阻于 ' + trip.blockedAt.name + '，经批准改投 '
      + points[trip.dest].name + '；原地块原承诺 ' + trip.unmet + ' 升不能再兑现，'
      + trip.kept + ' 升未改投承诺，随车回井清点后再入可预约。' });
  }
  if (trip.deliveredAt !== null && trip.actual < (trip.destLiters ?? trip.liters)) {
    result.push({ kind: 'short', text: (trip.dest ? '改投地块' : '该地块')
      + '的实际收水低于承诺，未送足部分已恢复可承诺。' });
  }
  if (trip.status === 'closed' && trip.loss) {
    result.push({ kind: 'loss', text: '出井水量中有 ' + trip.loss + ' 升按回井清点归为损耗。' });
  }
  const back = trip.divertedRoute?.back ?? trip.route.back;
  if (trip.status === 'delivered' && trip.deliveredAt + back.minutes > trip.until) {
    result.push({ kind: 'returning', text: '按推荐返程预计晚于预约时段，车辆仍在外。' });
  }
  if (trip.status === 'closed' && trip.at > trip.until) {
    result.push({ kind: 'delay', text: '车辆的实际回井晚于预约时段。' });
  }
  return result;
}

export function settlement(day, id) {
  const trip = selected(day.trips, id, '趟次');
  const events = day.events.filter(row => row.trip === id);
  return {
    id,
    revision: day.revision,
    actualPhase: phaseNames[trip.status],
    vehicle: fleet[trip.vehicle].name,
    plot: points[trip.plot].name,
    dest: points[trip.dest ?? trip.plot].name,
    diverted: Boolean(trip.dest),
    blocked: trip.dest ? { place: trip.blockedAt.place, name: trip.blockedAt.name,
      at: trip.blockedAt.minutes } : null,
    route: trip.route.names,
    destRoute: trip.dest ? trip.divertedRoute.out.nodes.map(id => points[id].name) : null,
    checkpoints: checkpoints(trip, events),
    amounts: measures(trip),
    findings: findings(trip, day),
    cancelled: events.find(row => row.action === 'cancel') ?? null,
    diversion: events.find(row => row.action === 'divert') ?? null,
  };
}

import { fleet, plots, points, roads, station } from '../watershed/terrain.js';
import { pathBetween, progress } from '../watershed/pathfinder.js';
import { ensure, integer, selected } from './input.js';
import { shortfall, totals } from './quantities.js';

const watering = 16;

function cutAt(place) {
  return roads.map(road => road.from === place || road.to === place ? { ...road, closed: true } : road);
}

function wayFrom(start, target, vehicle, graph) {
  const out = pathBetween(start, target, vehicle, graph);
  const back = pathBetween(target, station.well, vehicle, graph);
  return out && back ? { out, back } : null;
}

function spotOf(trip, place) {
  const nodes = trip.route.out.nodes;
  const index = nodes.indexOf(typeof place === 'string' ? place : '');
  return index > 0 && index < nodes.length - 1 ? index : null;
}

export function blockOf(trip, place) {
  const nodes = trip.route.out.nodes;
  const index = spotOf(trip, place);
  if (index === null || index < 2) return null;
  const safe = nodes[index - 1];
  const graph = cutAt(place);
  const vehicle = fleet[trip.vehicle];
  if (pathBetween(safe, trip.plot, vehicle, graph)) return null;
  return {
    place, name: points[place].name, safe, safeName: points[safe].name,
    minutes: progress(trip.route.out, safe), graph,
    ready: trip.drawnAt + progress(trip.route.out, safe),
  };
}

function queued(day, trip) {
  return Object.values(day.trips).filter(row => row.vehicle === trip.vehicle && row.id !== trip.id
    && row.status === 'reserved').toSorted((a, b) => a.slot - b.slot);
}

export function diversionOptions(day, trip, place, at) {
  const block = blockOf(trip, place);
  if (!block) return null;
  const vehicle = fleet[trip.vehicle];
  const accounting = totals(day);
  const later = queued(day, trip);
  return plots.flatMap(plot => {
    if (plot.id === trip.plot) return [];
    const demand = shortfall(plot, accounting);
    const capacity = Math.max(0, Math.min(demand.open, vehicle.tank, trip.cargo));
    const way = wayFrom(block.safe, plot.id, vehicle, block.graph);
    const common = {
      plot: plot.id, name: points[plot.id].name, demand, capacity,
      minimum: Math.min(plot.minimum, demand.open), cutoff: Math.min(plot.before, station.close), route: way,
    };
    if (!way) return [{ ...common, reason: 'route' }];
    if (!demand.open) return [{ ...common, reason: 'met' }];
    if (capacity < common.minimum) return [{ ...common, reason: 'water' }];
    const arrive = at + way.out.minutes;
    const backAt = arrive + way.back.minutes;
    if (arrive > plot.before || backAt > station.close) {
      return [{ ...common, reason: 'late', arrive, backAt }];
    }
    const held = later.find(row => row.slot < backAt);
    if (held) return [{ ...common, reason: 'queue', arrive, backAt, queue: held.id }];
    return [{ ...common, reason: null, out: { ...way.out, minutes: way.out.minutes + watering },
      back: way.back, arrive, backAt }];
  });
}

function promise(day, trip) {
  const plot = plots.find(row => row.id === trip.plot);
  const row = totals(day).byPlot[trip.plot];
  return {
    name: points[trip.plot].name, liters: trip.liters, unmet: trip.liters,
    reopens: plot.target - (row.promised - trip.liters) - row.delivered,
  };
}

export function diversionPlan(day, id, place, at) {
  const trip = selected(day.trips, id, '任务');
  ensure(trip.status === 'loaded', 'phase', moment(trip), 409,
    { current: trip.status, destination: points[trip.dest ?? trip.plot].name });
  const block = blockOf(trip, place);
  ensure(spotOf(trip, place) !== 1, 'origin', '车辆还在井口，可直接回井重排，不需要改投', 409,
    { place, nodes: trip.route.out.nodes.slice(2, -1) });
  ensure(block, 'place', '请从本趟去程中选择车辆确认不能通行的位置', 409,
    { nodes: trip.route.out.nodes.slice(2, -1) });
  const ready = block.ready ?? 0;
  const minute = at === undefined ? ready : integer(at, '受阻确认分钟', ready, 1440);
  return {
    revision: day.revision, id: trip.id, plot: trip.plot, name: points[trip.plot].name,
    vehicle: trip.vehicle, drawnAt: trip.drawnAt, cargo: trip.cargo, at: minute,
    blocked: block.place, blockedName: block.name, safe: block.safe, safeName: block.safeName,
    ready, original: promise(day, trip),
    options: diversionOptions(day, trip, block.place, minute),
  };
}

function moment(trip) {
  return trip.status === 'delivered'
    ? '另一工位已按原地块登记实送，本车水已交出，改投不再生效'
    : '只有井口已装水、尚未交收的车辆才能办理改投';
}

export function authorizeDiversion(day, plan, trip, blocked) {
  ensure(plan !== null && typeof plan === 'object' && !Array.isArray(plan), 'plan', '请指定改投去向');
  const block = blockOf(trip, blocked.place);
  ensure(block, 'place', '请从本趟去程中选择车辆确认不能通行的位置', 409,
    { nodes: trip.route.out.nodes.slice(2, -1) });
  const at = integer(plan.at, '受阻确认分钟', block.ready, 1440);
  const options = diversionOptions(day, trip, blocked.place, at);
  const option = options.find(row => row.plot === plan.plot);
  ensure(option, 'unknown', '找不到改投地块', 404);
  ensure(!option.reason, option.reason, '该地块当前不能接收这车水', 409, option);
  const liters = integer(plan.liters, '改投水量', option.minimum, option.capacity);
  return {
    plot: option.plot, name: option.name, liters, at,
    out: option.out, back: option.back, arrive: option.arrive, backAt: option.backAt,
    original: promise(day, trip), block,
  };
}

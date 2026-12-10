import { box, button, field, h, number, select, status, submit, table, text, time } from './dom.js';
import { load, send } from './transport.js';

const blocked = {
  route: '受阻后没有可安全往返的路线', water: '达不到该地块起送线或车上水量不足',
  met: '该地块需水已被覆盖', late: '到场时限或井口收班来不及',
  queue: '回井会耽误本车下一趟预约',
};
const origin = '车辆还在井口附近时可直接回井重排，不需要改投。';

function planTable(plan) {
  return table('可改投地块', ['地块', '剩余需水', '可承诺', '可载', '预计到场', '预计回井', '条件'],
    plan.options.map(row => {
      const open = !row.reason;
      return [row.name, row.demand.open + ' 升', open ? row.minimum + '—' + row.capacity + ' 升' : '—',
        open ? row.capacity + ' 升' : '—', open ? time(row.arrive) : '—',
        open ? time(row.backAt) : '—', open ? '可办理' : blocked[row.reason]];
    }));
}

function editor(info, reload, signal) {
  const loaded = info.trips.filter(row => row.status === 'loaded');
  if (!loaded.length) return null;
  const pick = select('id', loaded.map(row => [row.id, row.id + ' · ' + row.plotName + ' · '
    + row.display + '（车上 ' + row.cargo + ' 升）']));
  const where = select('place', []);
  const fetchPlan = button('查看可改投地块');
  const panel = h('div', { 'aria-live': 'polite' });
  const feedback = h('div');
  const reason = h('input', { name: 'note', required: true, maxlength: 100 });
  const pickPlot = select('dest', [], '');
  const liters = number('liters', 0, 0, 0);
  const at = number('at', info.minute, info.minute, 1440);
  const confirm = button('确认改投', 'submit');
  const bump = () => {
    if (!plan) return;
    const row = plan.options.find(option => option.plot === pickPlot.value);
    if (!row) return;
    liters.min = row.minimum;
    liters.max = row.capacity;
    if (Number(liters.value) > row.capacity || Number(liters.value) < row.minimum) liters.value = row.capacity;
  };
  const targets = h('div', { hidden: true },
    h('div', { class: 'field-grid' }, field('改投地块', pickPlot),
      field('改投水量（升）', liters), field('确认分钟', at), field('改投说明', reason)),
    h('div', { class: 'actions' }, confirm));
  const form = h('form', {},
    h('div', { class: 'field-grid' }, field('已装水任务', pick), field('确认受阻位置', where)),
    h('div', { class: 'actions' }, fetchPlan), panel, targets, feedback);
  confirm.disabled = true;
  let plan;

  function fillPlaces() {
    const source = info.trips.find(row => row.id === pick.value);
    where.replaceChildren(h('option', { value: '' }, '选择受阻位置'),
      ...(source?.stops ?? []).map(([id, name]) => h('option', { value: id }, name)));
    targets.hidden = true;
    confirm.disabled = true;
    panel.replaceChildren();
  }

  function fillTargets() {
    pickPlot.replaceChildren(...plan.options.filter(row => !row.reason)
      .map(row => h('option', { value: row.plot }, row.name + ' · 可诺 ' + row.minimum + '—' + row.capacity + ' 升')));
    const first = plan.options.find(row => !row.reason);
    pickPlot.value = first?.plot ?? '';
    liters.min = first?.minimum ?? 0;
    liters.max = first?.capacity ?? 0;
    liters.value = first?.capacity ?? 0;
    at.value = plan.at;
    confirm.disabled = !first;
    targets.hidden = !plan.options.some(row => !row.reason);
  }

  function summary() {
    return [
      h('p', {}, '车辆在 ' + plan.blockedName + ' 受阻，车上 ' + plan.cargo + ' 升。'),
      text('原路需从 ' + plan.safeName + ' 继续前往 ' + plan.original.name + '，该方向现在不能通行。'),
      text('原地块 ' + plan.original.name + ' 的原承诺 ' + plan.original.unmet
        + ' 升已不能兑现，其本日剩余需求重新开放预约；' + plan.cargo + ' 升已装车的水不计入可预约。'),
      text('车上未改投承诺的水不算井内可预约水，随车回井时清点，入井后才重新可预约。'),
      planTable(plan),
    ];
  }

  pick.addEventListener('change', fillPlaces);
  pickPlot.addEventListener('change', bump);
  where.addEventListener('change', () => { targets.hidden = true; confirm.disabled = true; });
  fetchPlan.addEventListener('click', async () => {
    if (!where.value) {
      panel.replaceChildren(status('请选择车辆确认不能通行的位置。', true));
      return;
    }
    fetchPlan.disabled = true;
    try {
      plan = await load('diversion?trip=' + encodeURIComponent(pick.value) +
        '&blocked=' + encodeURIComponent(where.value), signal);
      if (signal.aborted) return;
      panel.replaceChildren(...summary());
      fillTargets();
    } catch (err) {
      if (!signal.aborted) panel.replaceChildren(status(err.code === 'origin' ? origin : err.message, true));
    } finally { fetchPlan.disabled = false; }
  });

  submit(form, confirm, async data => {
    const values = Object.fromEntries(data);
    try {
      await send({
        action: 'divert', revision: info.revision, id: plan.id,
        at: Number(values.at), place: plan.blocked, note: values.note,
        plan: { plot: values.dest, liters: Number(values.liters), at: Number(values.at) },
      });
      if (!signal.aborted) await reload('已批准 ' + plan.id + ' 改投 ' + plan.options
        .find(row => row.plot === values.dest)?.name + '。');
    } catch (err) {
      if (!signal.aborted) feedback.replaceChildren(status(err.message, true));
    }
  });
  fillPlaces();
  return box(h('h2', {}, '受阻改投'), text('只有已装水、尚未交收的车可改投。改投会解除原地块承诺，'
    + '车上未能改投的水等回井清点。'), form);
}

function diverted(info) {
  const list = info.trips.filter(row => row.diverted);
  if (!list.length) return null;
  return box(h('h2', {}, '当前生效的改投'),
    table('改投去向', ['任务', '车辆', '原地块', '改投地块', '改投承诺', '原承诺落空', '随车待清', '状态'],
      list.map(row => [row.id, row.display, row.plotName, row.destName, row.destLiters + ' 升',
        row.unmet + ' 升', row.kept + ' 升', row.phase])));
}

export function diversionBox(info, reload, signal) {
  return [editor(info, reload, signal), diverted(info)].filter(Boolean);
}

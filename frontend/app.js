const S = window.SeatingSolver;
const API = window.SEATING_API || '';
const $ = (id) => document.getElementById(id);
const NS = 'http://www.w3.org/2000/svg';

let data = S.demo(7);
let plan = null;       // { assignment, report, candidates }
let moved = new Set(); // party ids moved by the last re-plan
let selected = null;

$('engine').textContent = API ? 'AWS · Step Functions + Lambda' : 'Local solver (no API configured)';
if (API) $('engine').classList.add('aws');

function payload(previous) {
  return { tables: data.tables, parties: data.parties, conflicts: data.conflicts, ...(previous ? { previous: { assignment: previous } } : {}) };
}

async function runSolver(previous) {
  const body = payload(previous);
  if (API) {
    const res = await fetch(API, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const out = await res.json();
    if (!res.ok) throw new Error(typeof out.cause === 'object' ? out.cause.join('; ') : out.cause || out.error);
    return { assignment: out.best.assignment, report: out.report, candidates: out.candidates };
  }
  const v = S.validate(body);
  if (!v.valid) throw new Error(v.errors.join('; '));
  const candidates = [1, 2, 3, 4].map((seed) => S.solve(body, { seed, iterations: 60000 }));
  const best = candidates.reduce((a, b) => (b.cost < a.cost ? b : a));
  return { assignment: best.assignment, report: S.report(body, best.assignment), candidates: candidates.map(({ seed, cost }) => ({ seed, cost })) };
}

async function solve(previous) {
  setBusy(true);
  const t0 = performance.now();
  try {
    const before = previous;
    plan = await runSolver(previous);
    plan.ms = Math.round(performance.now() - t0);
    moved = new Set(before ? Object.keys(before).filter((p) => before[p] !== plan.assignment[p]) : []);
    render();
  } catch (e) {
    toast('Could not seat everyone: ' + e.message);
  } finally { setBusy(false); }
}

function setBusy(b) { document.querySelectorAll('button').forEach((x) => (x.disabled = b)); }

function toast(msg) {
  const t = document.createElement('div'); t.className = 'toast'; t.textContent = msg;
  document.body.appendChild(t); setTimeout(() => t.remove(), 4000);
}

function stat(label, value, cls = '') { return `<div class="stat ${cls}"><b>${value}</b><span>${label}</span></div>`; }

function render() {
  const guests = data.parties.reduce((s, p) => s + p.guests.length, 0);
  const seats = data.tables.reduce((s, t) => s + t.capacity, 0);
  let html = stat('guests', guests) + stat('seats', seats) + stat('tables', data.tables.length);
  if (plan) {
    const r = plan.report;
    html += stat('plan', r.feasible ? 'Workable' : 'Issues', r.feasible ? 'good' : 'bad');
    html += stat('grandparents out of the draught', r.grandparentsWarm, 'good');
    html += stat('uncles', sameTable() ? 'Together!' : 'Apart', sameTable() ? 'bad' : 'good');
    html += stat('guests moved by last re-plan', r.guestsMoved);
    html += stat(`best of ${plan.candidates.length} seeds · ${plan.ms} ms`, Math.round(Math.min(...plan.candidates.map((c) => c.cost))));
  }
  $('stats').innerHTML = html;
  drawHall();
  if (selected) showTable(selected);
  if (plan && plan.report.issues.length) toast(plan.report.issues[0]);
}

function sameTable() {
  const [a, b] = data.conflicts[0] || [];
  const pa = data.parties.find((p) => p.guests.some((g) => g.id === a));
  const pb = data.parties.find((p) => p.guests.some((g) => g.id === b));
  return pa && pb && plan.assignment[pa.id] === plan.assignment[pb.id];
}

function el(tag, attrs, parent) {
  const e = document.createElementNS(NS, tag);
  for (const k in attrs) e.setAttribute(k, attrs[k]);
  if (parent) parent.appendChild(e);
  return e;
}

function warmColor(w) {
  const c1 = [111, 147, 184], c2 = [233, 137, 74];
  return `rgb(${c1.map((c, i) => Math.round(c + (c2[i] - c) * w)).join(',')})`;
}

function drawHall() {
  const svg = $('hall'); svg.innerHTML = '';
  const h = data.hall;
  el('rect', { x: 0, y: 0, width: h.w, height: h.h, fill: '#fffaf2', rx: 12 }, svg);
  // draught zone from the door
  const grad = el('radialGradient', { id: 'draught' }, el('defs', {}, svg));
  el('stop', { offset: '0%', 'stop-color': '#9cc3e6', 'stop-opacity': .55 }, grad);
  el('stop', { offset: '100%', 'stop-color': '#9cc3e6', 'stop-opacity': 0 }, grad);
  el('circle', { cx: h.door.x, cy: h.door.y, r: 360, fill: 'url(#draught)' }, svg);
  el('rect', { x: 0, y: h.door.y - 40, width: 10, height: 80, fill: '#4a6f94' }, svg);
  label(svg, 18, h.door.y + 4, 'Door · draught', '#4a6f94', 'start');
  h.heaters.forEach((p, i) => {
    el('rect', { x: p.x - 30, y: p.y - 8, width: 60, height: 16, rx: 4, fill: '#e9894a' }, svg);
    label(svg, p.x, p.y + 28, i ? 'Heater' : 'Fireplace', '#b8612a');
  });
  el('rect', { x: 470, y: 40, width: 160, height: 80, rx: 8, fill: '#f3e6d0' }, svg);
  label(svg, 550, 85, 'Mandap / stage', '#7d1f3a');

  const seated = {};
  if (plan) data.parties.forEach((p) => (seated[plan.assignment[p.id]] ||= []).push(p));
  const uncles = new Set(data.conflicts.flat());

  data.tables.forEach((t) => {
    const g = el('g', { class: 'table' + (selected === t.id ? ' sel' : ''), tabindex: 0 }, svg);
    g.addEventListener('click', () => { selected = t.id; drawHall(); showTable(t.id); });
    if (t.wheelchairSpaces) el('circle', { cx: t.x, cy: t.y, r: 44, fill: 'none', stroke: '#1f6feb', 'stroke-dasharray': '3 4', 'stroke-width': 1.5 }, g);
    el('circle', { class: 'top', cx: t.x, cy: t.y, r: 30, fill: warmColor(t.warmth), stroke: t.draught ? '#4a6f94' : '#fff', 'stroke-width': 2 }, g);
    label(g, t.x, t.y + 5, t.id, '#fff', 'middle', 13, 600);
    const guests = (seated[t.id] || []).flatMap((p) => p.guests.map((x) => ({ ...x, moved: moved.has(p.id) })));
    for (let i = 0; i < t.capacity; i++) {
      const a = (i / t.capacity) * Math.PI * 2 - Math.PI / 2;
      const x = t.x + Math.cos(a) * 38, y = t.y + Math.sin(a) * 38;
      const gu = guests[i];
      let fill = '#efe4d3';
      if (gu) fill = uncles.has(gu.id) ? '#7d1f3a' : gu.tags.includes('wheelchair') ? '#1f6feb' : gu.tags.includes('grandparent') ? '#c8962e' : '#8a7a74';
      el('circle', { cx: x, cy: y, r: 5, fill, stroke: gu && gu.moved ? '#d6336c' : 'none', 'stroke-width': 2.5 }, g);
    }
  });
}

function label(parent, x, y, text, fill, anchor = 'middle', size = 12, weight = 500) {
  const t = el('text', { x, y, fill, 'text-anchor': anchor, 'font-size': size, 'font-weight': weight, 'font-family': 'Inter, sans-serif' }, parent);
  t.textContent = text;
}

function showTable(id) {
  const t = data.tables.find((x) => x.id === id);
  const parties = plan ? data.parties.filter((p) => plan.assignment[p.id] === id) : [];
  const n = parties.reduce((s, p) => s + p.guests.length, 0);
  const feel = t.draught ? 'In the draught from the door' : t.warmth > .6 ? 'Warm, near the heat' : 'Comfortable';
  $('panel').innerHTML = `<h2>Table ${t.id}</h2>
    <p class="muted">${feel} · warmth ${Math.round(t.warmth * 100)}% · ${n}/${t.capacity} seats${t.wheelchairSpaces ? ` · ${t.wheelchairSpaces} wheelchair spaces` : ''}</p>
    ${plan ? '' : '<p>Run the solver to fill this table.</p>'}
    ${parties.map((p) => `<div class="party"><h3>${p.name} <span class="tag">${p.side}</span>${moved.has(p.id) ? '<span class="tag moved">moved</span>' : ''}</h3>
      <ul>${p.guests.map((g) => `<li>${g.name}${g.tags.map((x) => `<span class="tag ${x}">${x}</span>`).join('')}</li>`).join('')}</ul></div>`).join('')}`;
}

$('solve').onclick = () => { moved = new Set(); solve(null); };
$('reset').onclick = () => { data = S.demo(Math.floor(Math.random() * 1e6)); plan = null; moved = new Set(); selected = null; render(); $('panel').innerHTML = '<h2>Pick a table</h2><p class="muted">Click any table to see who sits there.</p>'; };
$('rsvp').onsubmit = (e) => {
  e.preventDefault();
  const sur = $('surname').value.trim() || 'Late';
  const size = Math.max(1, Math.min(9, +$('size').value || 1));
  const guests = [];
  for (let i = 0; i < size; i++) {
    const tags = [];
    if (i === 0 && $('gp').checked) tags.push('grandparent');
    if (i === 0 && $('wc').checked) tags.push('wheelchair');
    guests.push({ id: `G${data.nextGuest++}`, name: `${i === 0 && $('gp').checked ? 'Dadi' : 'Guest ' + (i + 1)} ${sur}`, tags });
  }
  const id = `P${data.nextParty++}`;
  data.parties.push({ id, name: `${sur} family (late RSVP)`, side: 'groom', guests });
  const previous = plan ? plan.assignment : null;
  solve(previous).then(() => { if (plan) { selected = plan.assignment[id]; drawHall(); showTable(selected); toast(`${sur} family seated at ${selected}; ${plan.report.guestsMoved} guests moved`); } });
};

render();

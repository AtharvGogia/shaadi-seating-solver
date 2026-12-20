// Shaadi Seating Solver core. Runs in Lambda (Node 22) and in the browser.
// Parties (families) are seated as a unit. Hard constraints are heavy penalties
// so the annealer can repair infeasible starts (e.g. a late RSVP with no room).
(function (root) {
  const HARD = 10000;

  function rng(seed) {
    let s = seed >>> 0 || 1;
    return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296);
  }

  function prep(input) {
    const tables = input.tables;
    const tIndex = new Map(tables.map((t, i) => [t.id, i]));
    const parties = input.parties.map((p) => {
      const tags = p.guests.flatMap((g) => g.tags || []);
      return {
        id: p.id,
        size: p.guests.length,
        side: p.side,
        grand: tags.filter((t) => t === 'grandparent').length,
        wheel: tags.filter((t) => t === 'wheelchair').length,
        guestIds: p.guests.map((g) => g.id),
      };
    });
    const gToP = new Map();
    parties.forEach((p, i) => p.guestIds.forEach((g) => gToP.set(g, i)));
    const conflicts = (input.conflicts || [])
      .map(([a, b]) => [gToP.get(a), gToP.get(b)])
      .filter(([a, b]) => a !== undefined && b !== undefined && a !== b);
    const prev = (input.previous && input.previous.assignment) || {};
    return { tables, tIndex, parties, conflicts, prev, moveCost: input.moveCost ?? 25 };
  }

  // Cost of one table given the parties seated at it.
  function tableCost(m, ti, members) {
    const t = m.tables[ti];
    let size = 0, wheel = 0, bride = 0, groom = 0, c = 0;
    for (const pi of members) {
      const p = m.parties[pi];
      size += p.size; wheel += p.wheel;
      if (p.side === 'bride') bride += p.size; else groom += p.size;
      const cold = 1 - t.warmth;
      c += p.grand * (60 * cold + (t.draught ? 400 : 0)); // grandparents away from draught
      c += (p.size - p.grand) * 3 * cold;                 // everyone else also likes warm
      const prevT = m.prev[p.id];
      if (prevT !== undefined && prevT !== t.id) c += m.moveCost * p.size; // keep plan stable
    }
    if (size > t.capacity) c += HARD * (size - t.capacity);
    if (wheel > (t.wheelchairSpaces || 0)) c += HARD * (wheel - (t.wheelchairSpaces || 0));
    c += 2 * Math.min(bride, groom); // light preference for same-side tables
    return c;
  }

  function conflictCost(m, assign) {
    let c = 0;
    for (const [a, b] of m.conflicts) if (assign[a] === assign[b]) c += HARD;
    return c;
  }

  function solve(input, opts = {}) {
    const m = prep(input);
    const rand = rng(opts.seed ?? 1);
    const nT = m.tables.length, nP = m.parties.length;
    const assign = new Array(nP).fill(-1);
    const members = Array.from({ length: nT }, () => new Set());
    const place = (pi, ti) => { assign[pi] = ti; members[ti].add(pi); };
    const unplace = (pi) => { members[assign[pi]].delete(pi); assign[pi] = -1; };

    // 1. Keep previous seats where possible (incremental re-plan).
    m.parties.forEach((p, pi) => {
      const ti = m.tIndex.get(m.prev[p.id]);
      if (ti !== undefined) place(pi, ti);
    });

    // 2. Greedy: hardest parties first, cheapest marginal table.
    const order = m.parties.map((_, i) => i).filter((i) => assign[i] < 0)
      .sort((a, b) => {
        const A = m.parties[a], B = m.parties[b];
        return (B.wheel * 100 + B.grand * 10 + B.size + rand()) - (A.wheel * 100 + A.grand * 10 + A.size + rand());
      });
    for (const pi of order) {
      let best = 0, bestC = Infinity;
      for (let ti = 0; ti < nT; ti++) {
        const before = tableCost(m, ti, members[ti]);
        members[ti].add(pi);
        let d = tableCost(m, ti, members[ti]) - before;
        for (const [a, b] of m.conflicts) {
          const o = a === pi ? b : b === pi ? a : -1;
          if (o >= 0 && assign[o] === ti) d += HARD;
        }
        members[ti].delete(pi);
        if (d < bestC) { bestC = d; best = ti; }
      }
      place(pi, best);
    }

    // 3. Simulated annealing over moves and swaps.
    const tc = members.map((s, ti) => tableCost(m, ti, s));
    let total = tc.reduce((a, b) => a + b, 0) + conflictCost(m, assign);
    const conflictsOf = Array.from({ length: nP }, () => []);
    m.conflicts.forEach(([a, b]) => { conflictsOf[a].push(b); conflictsOf[b].push(a); });
    const confAt = (pi, ti) => conflictsOf[pi].reduce((s, o) => s + (assign[o] === ti ? HARD : 0), 0);

    const iters = opts.iterations ?? 40000;
    let temp = 50;
    const cool = Math.pow(0.01 / temp, 1 / iters);
    for (let it = 0; it < iters && nP > 0; it++, temp *= cool) {
      const pi = Math.floor(rand() * nP), from = assign[pi];
      const to = Math.floor(rand() * nT);
      if (to === from) continue;
      if (rand() < 0.5) {
        // move
        members[from].delete(pi); members[to].add(pi);
        const nf = tableCost(m, from, members[from]), nt = tableCost(m, to, members[to]);
        const dc = confAt(pi, to) - (assign[pi] = from, confAt(pi, from)) ;
        const d = nf + nt - tc[from] - tc[to] + dc;
        if (d <= 0 || rand() < Math.exp(-d / temp)) {
          assign[pi] = to; tc[from] = nf; tc[to] = nt; total += d;
        } else { members[to].delete(pi); members[from].add(pi); }
      } else {
        // swap with a random party at `to`
        if (members[to].size === 0) continue;
        const arr = [...members[to]]; const pj = arr[Math.floor(rand() * arr.length)];
        const before = tc[from] + tc[to] + confAt(pi, from) + confAt(pj, to);
        members[from].delete(pi); members[to].delete(pj); members[from].add(pj); members[to].add(pi);
        assign[pi] = to; assign[pj] = from;
        const nf = tableCost(m, from, members[from]), nt = tableCost(m, to, members[to]);
        const after = nf + nt + confAt(pi, to) + confAt(pj, from);
        const d = after - before;
        if (d <= 0 || rand() < Math.exp(-d / temp)) { tc[from] = nf; tc[to] = nt; total += d; }
        else {
          members[from].delete(pj); members[to].delete(pi); members[from].add(pi); members[to].add(pj);
          assign[pi] = from; assign[pj] = to;
        }
      }
    }

    const assignment = {};
    m.parties.forEach((p, i) => { assignment[p.id] = m.tables[assign[i]].id; });
    return { seed: opts.seed ?? 1, cost: Math.round(total * 10) / 10, assignment };
  }

  // Human-readable checks of a finished plan.
  function report(input, assignment) {
    const m = prep(input);
    const byTable = new Map(m.tables.map((t) => [t.id, { table: t, parties: [], seated: 0, wheel: 0 }]));
    m.parties.forEach((p) => { const r = byTable.get(assignment[p.id]); r.parties.push(p.id); r.seated += p.size; r.wheel += p.wheel; });
    const issues = [];
    let grandOk = 0, grandTotal = 0, moved = 0;
    m.parties.forEach((p) => {
      const t = byTable.get(assignment[p.id]).table;
      grandTotal += p.grand;
      if (p.grand && !t.draught) grandOk += p.grand;
      if (p.grand && t.draught) issues.push(`${p.grand} grandparent(s) of party ${p.id} at draughty table ${t.id}`);
      if (m.prev[p.id] !== undefined && m.prev[p.id] !== t.id) moved += p.size;
    });
    for (const r of byTable.values()) {
      if (r.seated > r.table.capacity) issues.push(`Table ${r.table.id} over capacity (${r.seated}/${r.table.capacity})`);
      if (r.wheel > (r.table.wheelchairSpaces || 0)) issues.push(`Table ${r.table.id} lacks wheelchair space`);
    }
    for (const [a, b] of input.conflicts || []) {
      const pa = m.parties[[...m.parties.keys()].find((i) => m.parties[i].guestIds.includes(a))];
      const pb = m.parties[[...m.parties.keys()].find((i) => m.parties[i].guestIds.includes(b))];
      if (pa && pb && assignment[pa.id] === assignment[pb.id]) issues.push(`Conflict: ${a} and ${b} share table ${assignment[pa.id]}`);
    }
    const guests = m.parties.reduce((s, p) => s + p.size, 0);
    return { feasible: issues.length === 0, issues, guests, grandparentsWarm: `${grandOk}/${grandTotal}`, guestsMoved: moved };
  }

  function validate(input) {
    const errors = [];
    if (!Array.isArray(input?.tables) || !input.tables.length) errors.push('tables missing');
    if (!Array.isArray(input?.parties) || !input.parties.length) errors.push('parties missing');
    if (errors.length) return { valid: false, errors };
    const seats = input.tables.reduce((s, t) => s + t.capacity, 0);
    const guests = input.parties.reduce((s, p) => s + p.guests.length, 0);
    const maxCap = Math.max(...input.tables.map((t) => t.capacity));
    if (guests > seats) errors.push(`${guests} guests but only ${seats} seats`);
    input.parties.forEach((p) => { if (p.guests.length > maxCap) errors.push(`Party ${p.id} (${p.guests.length}) bigger than any table`); });
    const wheel = input.parties.flatMap((p) => p.guests).filter((g) => (g.tags || []).includes('wheelchair')).length;
    const spaces = input.tables.reduce((s, t) => s + (t.wheelchairSpaces || 0), 0);
    if (wheel > spaces) errors.push(`${wheel} wheelchair users but ${spaces} wheelchair spaces`);
    return { valid: errors.length === 0, errors, guests, seats };
  }

  // Demo wedding: ~400 guests, 44 tables, a draughty door and two heaters.
  function demo(seed = 7) {
    const r = rng(seed);
    const hall = { w: 1100, h: 700, door: { x: 0, y: 650 }, heaters: [{ x: 550, y: 20 }, { x: 1080, y: 350 }] };
    const tables = [];
    let n = 1;
    for (let row = 0; row < 5; row++) for (let col = 0; col < 9; col++) {
      if (row === 0 && col === 4) continue; // stage gap
      const x = 90 + col * 115, y = 90 + row * 125;
      const dDoor = Math.hypot(x - hall.door.x, y - hall.door.y);
      const dHeat = Math.min(...hall.heaters.map((h) => Math.hypot(x - h.x, y - h.y)));
      const warmth = Math.max(0, Math.min(1, 1 - dHeat / 700 - Math.max(0, 300 - dDoor) / 600));
      const accessible = col === 0 || col === 8 || row === 4;
      tables.push({ id: `T${n++}`, x, y, capacity: accessible ? 9 : 10, wheelchairSpaces: accessible ? 2 : 0, warmth: Math.round(warmth * 100) / 100, draught: dDoor < 330 });
    }
    const first = ['Aarav','Vivaan','Aditya','Ishaan','Kabir','Reyansh','Arjun','Rohan','Ananya','Diya','Saanvi','Meera','Priya','Kavya','Isha','Nisha','Pooja','Riya','Neha','Tanvi','Kiran','Sunita','Ramesh','Suresh','Anil','Vikram','Asha','Lata','Gita','Manoj'];
    const last = ['Sharma','Verma','Gupta','Mehta','Kapoor','Malhotra','Iyer','Nair','Reddy','Patel','Shah','Joshi','Chopra','Bhatia','Khanna','Sethi','Arora','Bansal','Saxena','Agarwal'];
    const parties = [];
    let g = 1, total = 0, wheelLeft = 9, grandLeft = 26;
    const pick = (a) => a[Math.floor(r() * a.length)];
    const mk = (name, tags = []) => ({ id: `G${g++}`, name, tags });
    // The two uncles who must not share a table.
    parties.push({ id: 'P1', name: 'Uncle Rajesh family', side: 'bride', guests: [mk('Uncle Rajesh Sharma'), mk('Aunty Kamla Sharma'), mk('Rohit Sharma')] });
    parties.push({ id: 'P2', name: 'Uncle Mahesh family', side: 'bride', guests: [mk('Uncle Mahesh Sharma'), mk('Aunty Usha Sharma')] });
    total = 5;
    let p = 3;
    while (total < 400) {
      const sz = Math.min(400 - total, 1 + Math.floor(r() * 6));
      const sur = pick(last);
      const guests = [];
      for (let i = 0; i < sz; i++) {
        const tags = [];
        if (grandLeft > 0 && i < 2 && r() < 0.25) { tags.push('grandparent'); grandLeft--; }
        if (wheelLeft > 0 && r() < 0.03) { tags.push('wheelchair'); wheelLeft--; }
        if (i > 1 && r() < 0.3) tags.push('child');
        guests.push(mk(`${pick(first)} ${sur}`, tags));
      }
      parties.push({ id: `P${p++}`, name: `${sur} family`, side: r() < 0.5 ? 'bride' : 'groom', guests });
      total += sz;
    }
    return { hall, tables, parties, conflicts: [['G1', 'G4']], nextGuest: g, nextParty: p };
  }

  const api = { solve, report, validate, demo };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.SeatingSolver = api;
})(typeof self !== 'undefined' ? self : this);

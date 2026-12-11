// Live isometric model of the pool on the landing page. Pure SVG, no dependencies.
(() => {
  if (!document.getElementById('scene')) return;
  // ── isometric scene ──────────────────────────────────────
  const NS = 'http://www.w3.org/2000/svg';
  const svg = document.getElementById('scene');
  const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const C30 = Math.cos(Math.PI / 6), S30 = 0.5;
  const P = (x, y, z = 0) => [(x - y) * C30, (x + y) * S30 - z];
  const f = (n) => n.toFixed(1);
  const pts = (list) => list.map(([a, b]) => `${f(a)},${f(b)}`).join(' ');
  function el(tag, attrs, parent) {
    const node = document.createElementNS(NS, tag);
    for (const [k, v] of Object.entries(attrs || {})) node.setAttribute(k, v);
    if (parent) parent.appendChild(node);
    return node;
  }
  const layer = (cls) => el('g', { class: cls }, svg);
  const L = { grid: layer('grid'), plat: layer('plats'), shadow: layer('shadows'), lanes: layer('lanes'), blocks: layer('blocks'), parts: layer('parts'), labels: layer('labels') };

  // Model constants (time runs faster than production), as in the library (2.2):
  // - POOL_MAX_CONNECTIONS is 80% of the plan's per-node limit. pool-0 leases it out: every awake
  //   object costs its connections plus 2 monitoring sockets, and a starting share stays free for
  //   every object that is asleep.
  // - An awake object starts at its starting share (at most 8) and, each second calls waited and
  //   MongoDB stayed fast, grows its limit by half, up to maxPoolSize and its lease; each second it
  //   used under half, it shrinks by a quarter, never below the starting share.
  // - One object serves at most ~1,000 requests a second (Cloudflare's guidance) and at most
  //   lease ÷ query time. The Worker fills pool-0 first and spills to the next object once it is
  //   busy (85%); past every object, calls wait in a bounded queue (1,000 per awake object, 5 s at
  //   most), and past that they get 429 with Retry-After.
  // - POOL_SIZE follows the plan: as many objects as the budget gives ~1,000 req/s each, from 5 up to
  //   the library's 64. The scene draws pool-0 to pool-3 and folds the rest into the fifth block.
  const SIZE = 5, MAX_SIZE = 64, OBJ_RPS = 1000, QUERY_S = 0.089, BUSY = 0.85, IDLE_S = 5, CONNECT_S = 0.8, MONITOR = 2;
  const MAX_QUEUE = 1000, MAX_WAIT_S = 5, ADMIN_RATE = 6; // admin requests a second while anyone uses the API
  const ADMIN_COST = Math.ceil(ADMIN_RATE * QUERY_S) + MONITOR;
  const TIER_NAME = { 500: 'Free', 1500: 'M10', 3000: 'M30', 6000: 'M40', 16000: 'M50', 32000: 'M60' };
  const plan = { tier: 500, budget: 400, maxPool: 100, wake: 8, size: SIZE, ceiling: 0, max: 6000, step: 10 };
  function setPlan(tier) {
    plan.tier = tier;
    plan.budget = Math.floor(tier * 0.8);
    plan.maxPool = Math.max(8, Math.min(100, Math.floor(plan.budget / 2) - MONITOR));
    const perObject = Math.ceil(OBJ_RPS * QUERY_S) + MONITOR; // what one object needs at its request cap
    plan.size = Math.max(SIZE, Math.min(MAX_SIZE, Math.floor((plan.budget - ADMIN_COST) / perObject)));
    const split = Math.floor(plan.budget / (2 * (plan.size + 1))) - 2 * 3; // the uncoordinated split
    plan.wake = Math.max(1, Math.min(8, plan.maxPool, split));
    // The most the pool serves with every object awake, and a slider that reaches a bit past it.
    const lease = Math.floor((plan.budget - ADMIN_COST - plan.size * MONITOR) / plan.size);
    plan.ceiling = plan.size * Math.min(OBJ_RPS, Math.min(plan.maxPool, lease) / QUERY_S);
    const unit = plan.ceiling * 1.2 <= 10000 ? 1000 : 5000;
    plan.max = Math.ceil((plan.ceiling * 1.2) / unit) * unit;
    plan.step = plan.max <= 10000 ? 10 : 50;
  }

  // World layout: tiers run along x, items along y.
  const TX = { clients: 0, workers: 230, pool: 470, db: 720 };
  const ROWS4 = [-120, -40, 40, 120];
  const POOL_Y = [-190, -114, -38, 38, 114];
  const ADMIN_Y = 222;

  // ── primitives ──
  function platform(cx, y0, y1, w, kind) {
    const g = el('g', { class: `plat k-${kind}` }, L.plat);
    const x0 = cx - w / 2, x1 = cx + w / 2, h = 8;
    el('polygon', { class: 'right', points: pts([P(x1, y0, h), P(x1, y1, h), P(x1, y1, 0), P(x1, y0, 0)]) }, g);
    el('polygon', { class: 'left', points: pts([P(x0, y1, h), P(x1, y1, h), P(x1, y1, 0), P(x0, y1, 0)]) }, g);
    el('polygon', { class: 'top', points: pts([P(x0, y0, h), P(x1, y0, h), P(x1, y1, h), P(x0, y1, h)]) }, g);
    return { cx, y0, y1, w, g };
  }

  function block({ cx, cy, w, d, h, kind, icon, name }) {
    const x0 = cx - w / 2, x1 = cx + w / 2, y0 = cy - d / 2, y1 = cy + d / 2, base = 8;
    const shade = el('polygon', { class: 'shadow', points: pts([P(x0 + 6, y0 + 6, base), P(x1 + 10, y0 + 6, base), P(x1 + 10, y1 + 10, base), P(x0 + 6, y1 + 10, base)]) }, L.shadow);
    const g = el('g', { class: `blk k-${kind}` });
    const lift = el('g', {}, g);
    const z0 = base, z1 = base + h;
    el('polygon', { class: 'right', points: pts([P(x1, y0, z1), P(x1, y1, z1), P(x1, y1, z0), P(x1, y0, z0)]) }, lift);
    el('polygon', { class: 'left', points: pts([P(x0, y1, z1), P(x1, y1, z1), P(x1, y1, z0), P(x0, y1, z0)]) }, lift);
    el('polygon', { class: 'top', points: pts([P(x0, y0, z1), P(x1, y0, z1), P(x1, y1, z1), P(x0, y1, z1)]) }, lift);
    const s = Math.min(w, d) * 0.58;
    const [ox, oy] = P(cx - s / 2, cy - s / 2, z1);
    const ig = el('g', { class: 'glyph', transform: `matrix(${C30},${S30},${-C30},${S30},${f(ox)},${f(oy)})` }, lift);
    const use = el('use', { href: `#i-${icon}`, width: s, height: s }, ig);
    let face = null;
    if (name) {
      // On the +x face, which looks toward the next tier and is never hidden by a neighbour.
      const [fx, fy] = P(x1, y1, z1);
      const tg = el('g', { transform: `matrix(${C30},${-S30},0,1,${f(fx)},${f(fy)})` }, lift);
      face = el('text', { x: d / 2, y: h / 2 + 4, class: 'face', 'text-anchor': 'middle' }, tg);
      face.textContent = name;
    }
    return { g, shade, lift, use, cx, cy, h: z1, z: 0, depth: cx + cy, top() { return [this.cx, this.cy, this.h + this.z]; },
      setName(n) { if (face && face.textContent !== n) face.textContent = n; },
      setKind(k) { if (this.kind !== k) { g.setAttribute('class', `blk k-${k}`); this.kind = k; } },
      setIcon(i) { if (this.icon !== i) { use.setAttribute('href', `#i-${i}`); this.icon = i; } },
      setLift(z) { this.z = z; lift.setAttribute('transform', `translate(0,${f(-z)})`); } };
  }

  function cylinder({ cx, cy, r, h, kind, icon }) {
    const base = 8;
    const [sx, sy0] = P(cx, cy, base);
    const sy = sy0;
    const rx = r * Math.SQRT2 * C30, ry = r * Math.SQRT2 * S30;
    el('ellipse', { class: 'shadow', cx: f(sx + 8), cy: f(sy + 5), rx: f(rx + 4), ry: f(ry + 2) }, L.shadow);
    const g = el('g', { class: `blk k-${kind}` });
    el('path', { class: 'left', d: `M${f(sx - rx)},${f(sy - h)}L${f(sx - rx)},${f(sy)}A${f(rx)},${f(ry)} 0 0 0 ${f(sx + rx)},${f(sy)}L${f(sx + rx)},${f(sy - h)}Z` }, g);
    el('path', { class: 'right', d: `M${f(sx)},${f(sy - h + ry)}L${f(sx)},${f(sy + ry)}A${f(rx)},${f(ry)} 0 0 0 ${f(sx + rx)},${f(sy)}L${f(sx + rx)},${f(sy - h)}A${f(rx)},${f(ry)} 0 0 1 ${f(sx)},${f(sy - h + ry)}Z` }, g);
    for (const k of [0.36, 0.68]) { const yb = sy - h * k; el('path', { class: 'band', d: `M${f(sx - rx)},${f(yb)}A${f(rx)},${f(ry)} 0 0 0 ${f(sx + rx)},${f(yb)}` }, g); }
    el('ellipse', { class: 'top', cx: f(sx), cy: f(sy - h), rx: f(rx), ry: f(ry) }, g);
    const s = r * 0.95;
    const [ox, oy] = P(cx - s / 2, cy - s / 2, base + h);
    el('use', { href: `#i-${icon}`, width: s, height: s }, el('g', { class: 'glyph', transform: `matrix(${C30},${S30},${-C30},${S30},${f(ox)},${f(oy)})` }, g));
    return { g, cx, cy, h: base + h, z: 0, depth: cx + cy, top() { return [this.cx, this.cy, this.h]; } };
  }

  function badge(text, dotVar) {
    const g = el('g', { class: 'badge' }, L.labels);
    const rect = el('rect', { rx: 5, height: 20, y: -10 }, g);
    const dot = dotVar ? el('circle', { class: 'dot', r: 3.5, cy: 0, style: `fill:var(${dotVar})` }, g) : null;
    const t = el('text', { y: 4 }, g);
    const b = { g, rect, t, dot, text: null, set(str, color) {
      if (str !== this.text) {
        this.text = str; t.textContent = str;
        const w = str.length * 6.7 + (dot ? 24 : 14);
        rect.setAttribute('width', f(w)); rect.setAttribute('x', f(-w / 2));
        t.setAttribute('x', f(-w / 2 + (dot ? 17 : 7)));
        if (dot) dot.setAttribute('cx', f(-w / 2 + 9));
      }
      if (dot && color) dot.setAttribute('style', `fill:var(${color})`);
    }, at(x, y) { g.setAttribute('transform', `translate(${f(x)},${f(y)})`); } };
    b.set(text);
    return b;
  }

  function tierLabel(cx, y, icon, title, sub) {
    const [sx, sy] = P(cx, y, 0);
    const g = el('g', { class: 'tier', transform: `translate(${f(sx)},${f(sy)})` }, L.labels);
    el('use', { href: `#i-${icon}`, x: -9, y: -2, width: 18, height: 18, class: 'glyph-flat' }, g);
    el('text', { x: 0, y: 32, 'text-anchor': 'middle' }, g).textContent = title;
    const subText = el('text', { x: 0, y: 49, 'text-anchor': 'middle', class: 'sub' }, g);
    subText.textContent = sub;
    return subText;
  }

  function arc(a, b, lift, n = 20) {
    let d = '';
    for (let i = 0; i <= n; i++) {
      const t = i / n;
      const [sx, sy] = P(a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t + Math.sin(Math.PI * t) * lift);
      d += `${i ? 'L' : 'M'}${f(sx)},${f(sy)}`;
    }
    return d;
  }
  const at = (a, b, t, lift) => P(a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t + Math.sin(Math.PI * t) * lift);

  // ── ground grid ──
  let gd = '';
  for (let x = -160; x <= 880; x += 40) { const [a, b] = P(x, -300, 0), [c, d] = P(x, 330, 0); gd += `M${f(a)},${f(b)}L${f(c)},${f(d)}`; }
  for (let y = -300; y <= 330; y += 40) { const [a, b] = P(-160, y, 0), [c, d] = P(880, y, 0); gd += `M${f(a)},${f(b)}L${f(c)},${f(d)}`; }
  el('path', { d: gd }, L.grid);

  // ── platforms ──
  platform(TX.clients, -165, 165, 130, 'slate');
  platform(TX.workers, -165, 165, 110, 'orange');
  platform(TX.pool, -232, 156, 110, 'blue');
  const adminPlate = platform(TX.pool, ADMIN_Y - 42, ADMIN_Y + 42, 110, 'violet');
  platform(TX.db, -172, 160, 150, 'green');

  // ── nodes ──
  const deviceIcons = ['smartphone', 'laptop', 'tablet', 'monitor', 'smartphone', 'monitor', 'laptop', 'smartphone'];
  const devices = [];
  ROWS4.forEach((y, r) => [-30, 30].forEach((dx, c) => devices.push(block({ cx: TX.clients + dx, cy: y, w: 40, d: 40, h: 12, kind: 'slate', icon: deviceIcons[r * 2 + c] }))));
  const COLOS = ['BOM', 'SIN', 'FRA', 'IAD'];
  const WEIGHTS = [0.34, 0.28, 0.22, 0.16];
  const workers = ROWS4.map((y, i) => Object.assign(block({ cx: TX.workers, cy: y, w: 62, d: 62, h: 30, kind: 'orange', icon: 'zap', name: 'worker' }), { colo: COLOS[i] }));
  // Drawn blocks: pool-0 to pool-3, then one block for pool-4 and every object after it.
  const objects = POOL_Y.map((y, i) => Object.assign(block({ cx: TX.pool, cy: y, w: 60, d: 60, h: 34, kind: 'sleep', icon: 'moon', name: `pool-${i}` }), { i, state: 'asleep', share: 0, quiet: 0 }));
  // The model: one entry per object in POOL_SIZE.
  const pool = [];
  function sizePool(n) {
    while (pool.length < n) pool.push({ i: pool.length, state: 'asleep', share: 0, quiet: 0, timer: 0, limit: 8, need: 0, used: 0, window: 0 });
    pool.length = n;
  }
  const members = (b) => (b.i < SIZE - 1 ? [pool[b.i]] : pool.slice(SIZE - 1));
  // The object beside the pool: the admin object (dashboard traffic on its own object, never refused).
  const coord = Object.assign(block({ cx: TX.pool, cy: ADMIN_Y, w: 60, d: 60, h: 26, kind: 'sleep', icon: 'moon', name: 'coord' }), { i: -1, state: 'asleep', load: 0, quiet: 0, timer: 0 });
  const primary = cylinder({ cx: TX.db, cy: -6, r: 44, h: 70, kind: 'green', icon: 'leaf' });
  const secondaries = [cylinder({ cx: TX.db, cy: -122, r: 32, h: 50, kind: 'green', icon: 'database' }), cylinder({ cx: TX.db, cy: 112, r: 32, h: 50, kind: 'green', icon: 'database' })];

  // Painter's order: far (small x+y) first.
  [...devices, ...workers, ...objects, coord, primary, ...secondaries].sort((a, b) => a.depth - b.depth).forEach((n) => L.blocks.appendChild(n.g));

  // ── lanes ──
  const clientHub = [TX.clients, 0, 20];
  const lane = (kind, cls = 'lane') => el('path', { class: `${cls} k-${kind}` }, L.lanes);
  const clientLanes = workers.map(() => lane('slate'));
  const workLanes = workers.map(() => objects.map(() => lane('blue')));
  const sockLanes = objects.map(() => lane('blue', 'sock'));
  const adminLanes = workers.map(() => lane('violet'));
  const adminSock = lane('violet', 'sock');
  secondaries.forEach((s) => el('path', { class: 'repl', d: arc(primary.top(), s.top(), 26) }, L.lanes));

  // ── labels ──
  tierLabel(TX.clients, 205, 'users', 'Clients', 'apps and browsers');
  tierLabel(TX.workers, 205, 'zap', 'Workers', '4 isolates, one view of the pool');
  const poolSub = tierLabel(TX.pool, 284, 'boxes', 'Durable Objects', 'pool-0 to pool-4, admin object');
  tierLabel(TX.db, 200, 'database', 'MongoDB', 'replica set');
  const crowd = badge('0 users');
  const workerBadges = workers.map((w) => badge(`${w.colo} · 0/s`, '--orange'));
  const objBadges = objects.map(() => badge('asleep', '--sleep'));
  const coordBadge = badge('admin · asleep', '--sleep');
  const dbBadge = badge('primary · 0 conns', '--green');
  secondaries.forEach((s) => { const b = badge('secondary'); const [x, y] = P(...s.top()); b.at(x, y - 46); });

  // ── model ──
  let rate = 150;
  const coordConns = () => (coord.state === 'serving' ? Math.max(1, Math.ceil(ADMIN_RATE * QUERY_S)) : 0);
  const KIND = { asleep: 'sleep', connecting: 'cyan', idle: 'sleep' };
  function advance(o, hasWork, dt) {
    if (hasWork) {
      o.quiet = 0;
      if (o.state === 'asleep') { o.state = 'connecting'; o.timer = CONNECT_S; }
      else if (o.state === 'connecting') { o.timer -= dt; if (o.timer <= 0) o.state = 'serving'; }
      else o.state = 'serving';
    } else if (o.state !== 'asleep') {
      if (o.state !== 'idle') { o.state = 'idle'; o.quiet = 0; }
      o.quiet += dt;
      if (o.quiet >= IDLE_S) o.state = 'asleep';
    }
  }
  const raise = (b, dt) => { const target = { asleep: 0, connecting: 10, serving: 18, idle: 12 }[b.state]; b.setLift(b.z + (target - b.z) * Math.min(1, dt * 6)); };
  /** A drawn block shows the busiest state of the objects it stands for. */
  function paint(b, dt) {
    const m = members(b);
    b.state = m.some((o) => o.state === 'serving') ? 'serving' : m.some((o) => o.state === 'connecting') ? 'connecting' : m.some((o) => o.state === 'idle') ? 'idle' : 'asleep';
    b.quiet = Math.max(0, ...m.filter((o) => o.state === 'idle').map((o) => o.quiet));
    b.share = m.reduce((n, o) => n + o.share, 0);
    raise(b, dt);
    b.setName(m.length > 1 ? `pool-${b.i}+` : `pool-${b.i}`);
    b.setKind(b.state === 'serving' || b.state === 'idle' ? (b.i === 0 ? 'blue' : 'amber') : KIND[b.state]);
    b.setIcon({ asleep: 'moon', connecting: 'plug', serving: 'box', idle: 'timer' }[b.state]);
  }

  /**
   * Steady-state calls a second per object for `r`: fill pool-0 to busy, then the next; past busy
   * on every object, fill each to its full limit; the rest waits. O(SIZE).
   */
  let regime = 'idle', excess = 0, saturated = 0, connCap = 100, rpsCap = OBJ_RPS;
  let queued = 0, served = 0, refused = 0; // calls waiting now, calls a second served, calls a second refused (429)
  /** `r` is the arrival rate; `backlog` is the queue, which the objects work off within a second. */
  function targets(r, backlog = 0) {
    const n = pool.length;
    const x = new Array(n).fill(0);
    const CAP = rpsCap;
    let inflow = r + backlog;
    for (let k = 0; k < n && inflow > 0; k++) { x[k] = Math.min(inflow, BUSY * CAP); inflow -= x[k]; }
    for (let k = 0; k < n && inflow > 0; k++) { const more = Math.min(inflow, CAP - x[k]); x[k] += more; inflow -= more; }
    saturated = x.filter((v) => v >= BUSY * CAP - 0.5).length;
    excess = Math.max(0, r - n * CAP);
    regime = r <= 0 && backlog < 1 ? 'idle' : excess > 0.5 ? 'full' : saturated > 0 ? 'ramp' : 'fill';
    return x;
  }

  /** The lease each awake object may use (operation connections), as pool-0 shares the budget. */
  function leaseCap() {
    const awake = pool.filter((o) => o.state !== 'asleep').length;
    const admin = coord.state === 'asleep' ? 0 : coordConns() + MONITOR;
    const free = plan.budget - admin - awake * MONITOR - (pool.length - awake) * (plan.wake + MONITOR);
    return Math.max(1, Math.floor(free / Math.max(1, awake)));
  }

  setPlan(500); sizePool(plan.size);
  let target = targets(rate);
  function step(dt) {
    // The connections each object may use now (maxPoolSize, then its lease), and what that serves.
    connCap = Math.min(plan.maxPool, leaseCap());
    rpsCap = Math.min(OBJ_RPS, connCap / QUERY_S);
    target = targets(rate, queued);
    const cap = connCap;
    for (const o of pool) {
      o.share = target[o.i];
      o.need = o.share * QUERY_S; // connections the calls need (Little's law)
      advance(o, o.share > 0.05, dt);
      if (o.state === 'asleep') { o.limit = plan.wake; o.used = 0; o.window = 0; continue; }
      // The gate's elastic limit, one decision a second: grow while calls wait, shrink when unused.
      o.window += dt;
      if (o.window >= 1) {
        o.window = 0;
        if (o.need > o.limit * 0.98) o.limit = Math.min(cap, Math.ceil(o.limit * 1.5));
        else if (o.need < o.limit * 0.5) o.limit = Math.max(Math.min(plan.wake, cap), Math.ceil(o.need * 1.5), Math.floor(o.limit * 0.75));
      }
      o.limit = Math.min(o.limit, cap);
      o.used += (Math.min(o.need, o.limit) - o.used) * Math.min(1, dt * 4);
    }
    // The queue: what arrives past what the serving objects can take now (their limit ÷ query
    // time) waits, and drains when they have room. It holds at most 1,000 calls per awake object
    // and 5 s of work; past that, calls are refused at once with 429 and Retry-After.
    const capacity = pool.reduce((n, o) => n + (o.state === 'serving' ? Math.min(rpsCap, o.limit / QUERY_S) : 0), 0);
    const awakeNow = pool.filter((o) => o.state !== 'asleep').length;
    const bound = Math.max(MAX_QUEUE, Math.min(awakeNow * MAX_QUEUE, capacity * MAX_WAIT_S));
    const room = queued / dt + rate;
    served = Math.min(capacity, room);
    const next = queued + (rate - served) * dt;
    refused = next > bound ? (next - bound) / dt : 0;
    queued = Math.max(0, Math.min(bound, next));
    objects.forEach((b) => paint(b, dt));
    // Its own object and connection: it wakes for admin work and sleeps after the idle time.
    advance(coord, rate > 0, dt);
    raise(coord, dt);
    coord.awake = coord.state !== 'asleep';
    coord.setName('admin');
    coord.setKind(coord.state === 'serving' || coord.state === 'idle' ? 'violet' : KIND[coord.state]);
    coord.setIcon({ asleep: 'moon', connecting: 'plug', serving: 'shield-check', idle: 'timer' }[coord.state]);
  }

  // ── particles ──
  const MAX_PARTS = 160;
  const parts = [];
  const pick = (weights) => { let r = Math.random(), i = 0; for (; i < weights.length - 1; i++) { r -= weights[i]; if (r <= 0) break; } return i; };
  function route() {
    let r = Math.random() * rate;
    for (const o of objects) { r -= o.share; if (r <= 0) return o; }
    return objects[SIZE - 1]; // a queued call
  }
  function spawn(admin = false) {
    if (parts.length >= MAX_PARTS) return;
    const segs = [];
    if (admin) {
      const w = workers[pick(WEIGHTS)];
      const device = devices[Math.floor(Math.random() * devices.length)];
      segs.push([device, w, 'p-violet', 40], [w, coord, 'p-lane', 30], [coord, primary, 'p-lane', 40]);
    } else {
      const w = workers[pick(WEIGHTS)];
      const device = devices[Math.floor(Math.random() * devices.length)];
      const o = route();
      const tone = queued >= 1 && regime === 'full' ? 'p-rose' : o.i === 0 ? 'p-blue' : 'p-amber';
      segs.push([device, w, 'p-violet', 40], [w, o, tone, 34], [o, primary, tone, 40]);
    }
    const node = el('circle', { r: 4.2, class: `part ${segs[0][2]}` }, L.parts);
    parts.push({ segs, i: 0, t: 0, node });
  }

  // ── frame ──
  let spawnDebt = 0, beatDebt = 0;
  function frame(dt) {
    step(dt);
    // lanes follow lifted objects
    const all = objects;
    workers.forEach((w, wi) => {
      clientLanes[wi].setAttribute('d', arc(clientHub, w.top(), 30));
      clientLanes[wi].style.opacity = rate > 0 ? 0.3 : 0.1;
      all.forEach((o, oi) => {
        const p = workLanes[wi][oi];
        const awake = o.state !== 'asleep';
        p.setAttribute('d', arc(w.top(), o.top(), 26));
        p.style.opacity = awake ? (o.share > 0.5 ? 0.32 : 0.14) : 0.05;
      });
    });
    all.forEach((o, oi) => {
      const p = sockLanes[oi];
      p.setAttribute('d', arc(o.top(), primary.top(), 36));
      p.setAttribute('class', `sock k-${o.kind === 'sleep' && o.state !== 'asleep' ? 'blue' : o.kind}`);
      p.style.opacity = o.state === 'asleep' ? 0 : o.state === 'idle' ? 0.35 : 0.85;
    });
    workers.forEach((w, wi) => {
      adminLanes[wi].setAttribute('d', arc(w.top(), coord.top(), 26));
      adminLanes[wi].style.opacity = coord.state === 'serving' ? 0.28 : 0;
    });
    adminSock.setAttribute('d', arc(coord.top(), primary.top(), 36));
    adminSock.style.opacity = coord.state === 'asleep' ? 0 : coord.state === 'idle' ? 0.35 : 0.85;

    // particles
    if (!reduce) {
      spawnDebt += (Math.min(rate, 180) / 7) * dt;
      while (spawnDebt >= 1) { spawnDebt -= 1; spawn(); }
      // Admin requests go to their own object, even when every pool object is full.
      beatDebt += (coord.state === 'serving' ? 1.2 : 0) * dt;
      while (beatDebt >= 1) { beatDebt -= 1; spawn(true); }
    }
    for (let k = parts.length - 1; k >= 0; k--) {
      const p = parts[k];
      const [a, b, tone, lift] = p.segs[p.i];
      p.t += dt * 1.6;
      if (p.t >= 1) {
        p.i += 1; p.t = 0;
        if (p.i >= p.segs.length) { p.node.remove(); parts.splice(k, 1); continue; }
        p.node.setAttribute('class', `part ${p.segs[p.i][2]}`);
        continue;
      }
      const [x, y] = at(a.top(), b.top(), p.t, lift);
      p.node.setAttribute('cx', f(x)); p.node.setAttribute('cy', f(y));
    }

    // badges follow their blocks
    workers.forEach((w, i) => { const [x, y] = P(...w.top()); workerBadges[i].at(x, y - 26); });
    all.forEach((o, i) => { const [x, y] = P(...o.top()); objBadges[i].at(x, y - 24); });
    { const [x, y] = P(...coord.top()); coordBadge.at(x, y - 24); }
    { const [x, y] = P(TX.clients, -150, 30); crowd.at(x, y - 10); }
    { const [x, y] = P(...primary.top()); dbBadge.at(x, y - 58); }
  }

  // ── readouts (4 times a second) ──
  const $ = (id) => document.getElementById(id);
  const nf = new Intl.NumberFormat('en-US');
  /** Operation sockets an object has open: what its calls use now, 0 asleep. */
  const connectionsOf = (o) => (o.state === 'asleep' ? 0 : o.state === 'connecting' ? 0 : Math.max(o.state === 'serving' ? 1 : 0, Math.ceil(o.used - 0.05)));
  const growing = (o) => o.state === 'serving' && o.need > o.limit + 0.5;
  const blockConns = (b) => members(b).reduce((n, o) => n + connectionsOf(o), 0);
  const blockGrowing = (b) => members(b).some(growing);
  const status = $('timing');
  function readouts() {
    const awake = pool.filter((o) => o.state !== 'asleep').length;
    const ops = pool.reduce((n, o) => n + connectionsOf(o), 0) + coordConns();
    const conns = ops + (awake + (coord.state === 'asleep' ? 0 : 1)) * MONITOR;
    const inFlight = Math.round(pool.reduce((n, o) => n + (o.state === 'serving' ? Math.min(o.used, o.limit) : 0), 0)) + coordConns();
    const q = Math.round(queued);
    $('m-awake').textContent = String(awake);
    $('m-size').textContent = `/${plan.size}`;
    $('m-conn').textContent = nf.format(conns);
    $('m-budget').textContent = `/${nf.format(plan.budget)}`;
    $('m-flight').textContent = nf.format(inFlight);
    $('m-wait').textContent = nf.format(q);
    $('m-wait-s').textContent = refused >= 1 ? `${nf.format(Math.round(refused))}/s get 429` : q > 0 && served > 0 ? `~${nf.format(Math.round((q / served) * 1000))} ms wait` : '';
    crowd.set(`${nf.format(Math.round(rate * 42))} users`);
    workers.forEach((w, i) => workerBadges[i].set(`${w.colo} · ${nf.format(Math.round(rate * WEIGHTS[i]))}/s`));
    objects.forEach((o, i) => {
      const c = blockConns(o);
      const m = members(o);
      const up = m.filter((x) => x.state !== 'asleep').length;
      const group = m.length > 1 && o.state !== 'asleep' ? `${up}/${m.length} · ` : '';
      const label = o.state === 'asleep' ? (m.length > 1 ? `${m.length} asleep` : 'asleep')
        : o.state === 'connecting' ? `${group}connecting`
        : o.state === 'idle' ? `${group}idle · ${Math.max(0, Math.ceil(IDLE_S - o.quiet))}s`
        : `${group}${nf.format(c)} conn${c === 1 ? '' : 's'}${regime === 'full' && q > 0 ? ' + queue' : blockGrowing(o) ? ' ↑' : ''}`;
      const color = o.state === 'asleep' || o.state === 'idle' ? '--sleep' : o.state === 'connecting' ? '--cyan' : regime === 'full' ? '--rose' : o.i === 0 ? '--blue' : '--orange-2';
      objBadges[i].set(label, color);
    });
    const ac = coordConns();
    coordBadge.set(coord.state === 'serving' ? `admin · ${ac} conn${ac === 1 ? '' : 's'}` : coord.state === 'asleep' ? 'admin · asleep' : coord.state === 'idle' ? `admin · idle ${Math.max(0, Math.ceil(IDLE_S - coord.quiet))}s` : 'admin · connecting', coord.state === 'serving' ? '--violet' : coord.state === 'connecting' ? '--cyan' : '--sleep');
    dbBadge.set(`primary · ${nf.format(conns)} conns`);
    const p0 = pool[0];
    let text = {
      idle: 'All asleep. No connections, nothing billed.',
      fill: growing(p0) ? `Calls wait, so pool-0 grows: ${connectionsOf(p0)} connections and rising.` : `pool-0 serves it all on ${connectionsOf(p0)} connection${connectionsOf(p0) === 1 ? '' : 's'}.`,
      ramp: saturated === 1 ? `pool-0 is busy at ${connectionsOf(p0)} connections, so pool-1 takes the rest.` : `pool-0 to pool-${saturated - 1} are busy, so pool-${Math.min(pool.length - 1, saturated)} takes the rest.`,
      full: refused >= 1 ? `The queue is full at ${nf.format(q)} calls. The extra ${nf.format(Math.round(refused))} a second get 429 with Retry-After, so no call waits forever.`
        : connCap / QUERY_S < OBJ_RPS && conns >= plan.budget * 0.95 ? `The ${TIER_NAME[plan.tier]} plan is full at ${nf.format(conns)} of ${nf.format(plan.budget)} connections. ${nf.format(q)} calls wait in the queue.`
        : pool.some(growing) ? `Every object is awake and adding connections. ${nf.format(q)} calls wait in the queue.`
        : `All ${plan.size} objects serve about ${nf.format(Math.round(rpsCap))} req/s each. ${nf.format(q)} calls wait in the queue.`,
    }[regime];
    if (regime !== 'full' && q >= 1) text += ` ${nf.format(q)} call${q === 1 ? '' : 's'} wait in the queue.`;
    if (status.dataset.regime !== regime || status.lastChild.textContent !== text) {
      status.dataset.regime = regime;
      status.lastChild.textContent = text;
    }
  }

  // ── fit the viewBox to the content ──
  function fit() {
    const boxes = [L.plat, L.blocks, L.labels].map((g) => g.getBBox());
    const x0 = Math.min(...boxes.map((b) => b.x)) - 24, y0 = Math.min(...boxes.map((b) => b.y)) - 40;
    const x1 = Math.max(...boxes.map((b) => b.x + b.width)) + 24, y1 = Math.max(...boxes.map((b) => b.y + b.height)) + 16;
    svg.setAttribute('viewBox', `${f(x0)} ${f(y0)} ${f(x1 - x0)} ${f(y1 - y0)}`);
  }

  // ── controls ──
  const rateInput = $('rate');
  function setRate(v) {
    rate = v; rateInput.value = String(v); $('rate-out').textContent = nf.format(v); rateInput.style.setProperty('--p', `${(v / plan.max) * 100}%`);
    document.querySelectorAll('[data-rate]').forEach((b) => b.setAttribute('aria-pressed', String(Number(b.dataset.rate) === v)));
  }
  rateInput.addEventListener('input', () => setRate(Number(rateInput.value)));
  document.querySelectorAll('[data-rate]').forEach((b) => b.addEventListener('click', () => setRate(Number(b.dataset.rate))));
  // Links can open a load: ?rate=560
  const params = new URLSearchParams(location.search);
  const linkedRate = Number(params.get('rate'));
  if (Number.isFinite(linkedRate) && linkedRate >= 0 && params.has('rate')) rate = Math.round(linkedRate / 10) * 10; // applied once the plan is set
  // The plan pill: the tier's per-node limit; the pool may use 80% of it.
  const planButtons = [...document.querySelectorAll('[data-tier]')];
  const planGroup = planButtons[0]?.parentElement;
  function choosePlan(button) {
    setPlan(Number(button.dataset.tier));
    sizePool(plan.size);
    // The slider and the presets follow what this plan can serve.
    rateInput.max = String(plan.max);
    rateInput.step = String(plan.step);
    $('rate-max').textContent = nf.format(plan.max);
    const preset = (k) => Math.round((plan.ceiling * k) / plan.step) * plan.step;
    document.querySelectorAll('[data-rate]').forEach((b) => { if (b.dataset.k) b.dataset.rate = String(preset(Number(b.dataset.k))); });
    poolSub.textContent = `pool-0 to pool-${plan.size - 1}, admin object`;
    setRate(Math.min(rate, plan.max));
    planButtons.forEach((b) => { const on = b === button; b.setAttribute('aria-checked', String(on)); b.tabIndex = on ? 0 : -1; });
    planGroup?.style.setProperty('--i', String(planButtons.indexOf(button)));
    $('plan-note').textContent = `${nf.format(plan.tier)} connections per node. POOL_MAX_CONNECTIONS ${nf.format(plan.budget)} (80%) and POOL_SIZE ${plan.size} serve up to ${nf.format(Math.round(plan.ceiling / 100) * 100)} req/s. Past that, calls queue.`;
    readouts();
  }
  planButtons.forEach((b, k) => {
    b.addEventListener('click', () => choosePlan(b));
    b.addEventListener('keydown', (e) => {
      const d = e.key === 'ArrowRight' || e.key === 'ArrowDown' ? 1 : e.key === 'ArrowLeft' || e.key === 'ArrowUp' ? -1 : 0;
      if (!d) return;
      e.preventDefault();
      const next = planButtons[(k + d + planButtons.length) % planButtons.length];
      choosePlan(next); next.focus();
    });
  });

  // Settle into a running state, then animate.
  // Links can open a plan too: ?plan=M30
  const linkedPlan = planButtons.find((b) => b.textContent.trim().startsWith(params.get('plan') || '\u0000'));
  if (planButtons[0]) choosePlan(linkedPlan || planButtons[0]);
  for (let i = 0; i < 40; i++) frame(0.05);
  parts.splice(0).forEach((p) => p.node.remove());
  readouts();
  fit();
  let last = performance.now(), clock = 0;
  function loop(now) {
    const dt = Math.min(0.05, (now - last) / 1000); last = now;
    frame(dt);
    clock += dt;
    if (clock > 0.25) { clock = 0; readouts(); }
    requestAnimationFrame(loop);
  }
  requestAnimationFrame(loop);
})();

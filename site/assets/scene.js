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

  // Model constants (time runs faster than production).
  // Routing as in the library: fill pool-0 below RAMP, spill a growing share between RAMP and BUSY,
  // weighted round robin when every object is at RAMP or more, and a queue when all are full.
  const SIZE = 5, CAP = 90, RAMP = 0.6, BUSY = 0.85, IDLE_S = 5, CONNECT_S = 0.8, MAX_POOL = 8;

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
  const objects = POOL_Y.map((y, i) => Object.assign(block({ cx: TX.pool, cy: y, w: 60, d: 60, h: 34, kind: 'sleep', icon: 'moon', name: `pool-${i}` }), { i, state: 'asleep', load: 0, share: 0, quiet: 0, timer: 0 }));
  // The object beside the pool: the admin object (existing-app setup: dashboard traffic on its own
  // object, never refused). Hidden in the Worker client setup, where pool-0 coordinates the pool
  // and admin calls use a reserved lane inside every object.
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
  const beatLanes = objects.map(() => lane('violet', 'beat'));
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
  let rate = 60;
  let mode = 'app'; // 'app' (default): the app in the pool + admin object · 'client': mongoEdge, pool-0 coordinates
  const ADMIN_RATE = 6; // admin requests a second while anyone uses the API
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
    const target = { asleep: 0, connecting: 10, serving: 18, idle: 12 }[o.state];
    o.setLift(o.z + (target - o.z) * Math.min(1, dt * 6));
    const tone = o.i === 0 ? 'blue' : 'amber';
    o.setKind(o.state === 'serving' || o.state === 'idle' ? tone : KIND[o.state]);
    o.setIcon({ asleep: 'moon', connecting: 'plug', serving: 'box', idle: 'timer' }[o.state]);
  }

  /**
   * Steady-state load per object (0..1) for `r` requests a second, and the calls left waiting.
   * Ramp: an object at load x keeps (1 − f) of what reaches it, f = (x − RAMP) / (BUSY − RAMP), so
   * x = a for a ≤ RAMP, else x = 3.4a / (1 + 4a) for a = arriving / CAP (the fixed point; x < BUSY).
   */
  let regime = 'idle', waiting = 0, rampTo = 0;
  function targets(r) {
    const x = new Array(SIZE).fill(0);
    let inflow = r;
    rampTo = 0;
    for (let k = 0; k < SIZE && inflow > 0; k++) {
      const a = inflow / CAP;
      x[k] = k === SIZE - 1 ? a : a <= RAMP ? a : (3.4 * a) / (1 + 4 * a);
      inflow -= x[k] * CAP;
      if (inflow > 0.01) rampTo = k + 1;
    }
    waiting = 0;
    if (r <= 0) regime = 'idle';
    else if (x.every((v) => v >= RAMP)) {
      const each = r / (SIZE * CAP);
      x.fill(Math.min(1, each));
      if (each > 1) { waiting = r - SIZE * CAP; regime = 'full'; } else regime = 'round robin';
    } else regime = rampTo > 0 ? 'ramp' : 'fill';
    return x;
  }

  let target = targets(rate);
  function step(dt) {
    target = targets(rate);
    for (const o of objects) {
      o.share = target[o.i] * CAP;
      o.load += (target[o.i] - o.load) * Math.min(1, dt * 3);
      advance(o, target[o.i] > 0.005, dt);
    }
    if (mode === 'client') {
      // No object beside the pool: pool-0 keeps the pool table.
      coord.state = 'asleep';
      coord.awake = false;
      coord.load = 0;
    } else {
      // Its own object and connection: it wakes for admin work and sleeps after the idle time.
      advance(coord, rate > 0, dt);
      coord.awake = coord.state !== 'asleep';
      coord.setName('admin');
      coord.setKind(coord.state === 'serving' || coord.state === 'idle' ? 'violet' : KIND[coord.state]);
      coord.setIcon({ asleep: 'moon', connecting: 'plug', serving: 'shield-check', idle: 'timer' }[coord.state]);
      coord.load = coord.state === 'serving' ? ADMIN_RATE / CAP : 0;
    }
  }

  // ── particles ──
  const MAX_PARTS = 160;
  const parts = [];
  const pick = (weights) => { let r = Math.random(), i = 0; for (; i < weights.length - 1; i++) { r -= weights[i]; if (r <= 0) break; } return i; };
  function route() {
    let r = Math.random() * rate;
    for (const o of objects) { r -= o.share; if (r <= 0) return o; }
    return objects[SIZE - 1];
  }
  function spawn(beatFrom, admin = false) {
    if (parts.length >= MAX_PARTS) return;
    const segs = [];
    if (beatFrom) {
      segs.push([beatFrom, objects[0], 'p-lane', 22]);
    } else if (admin) {
      const w = workers[pick(WEIGHTS)];
      const device = devices[Math.floor(Math.random() * devices.length)];
      segs.push([device, w, 'p-violet', 40], [w, coord, 'p-lane', 30], [coord, primary, 'p-lane', 40]);
    } else {
      const w = workers[pick(WEIGHTS)];
      const device = devices[Math.floor(Math.random() * devices.length)];
      const o = route();
      const tone = regime === 'full' ? 'p-rose' : o.i === 0 ? 'p-blue' : 'p-amber';
      segs.push([device, w, 'p-violet', 40], [w, o, tone, 34], [o, primary, tone, 40]);
    }
    const node = el('circle', { r: beatFrom ? 3 : 4.2, class: `part ${segs[0][2]}` }, L.parts);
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
      // Heartbeats: every other serving object reports to pool-0 (pool-0 updates its own row locally).
      const b = beatLanes[oi];
      b.setAttribute('d', arc(o.top(), objects[0].top(), 22));
      b.style.opacity = mode === 'client' && oi > 0 && o.state === 'serving' ? 0.55 : 0;
    });
    coord.g.style.visibility = coord.shade.style.visibility = adminPlate.g.style.visibility = mode === 'client' ? 'hidden' : 'visible';
    workers.forEach((w, wi) => {
      adminLanes[wi].setAttribute('d', arc(w.top(), coord.top(), 26));
      adminLanes[wi].style.opacity = mode === 'app' && coord.state === 'serving' ? 0.28 : 0;
    });
    adminSock.setAttribute('d', arc(coord.top(), primary.top(), 36));
    adminSock.style.opacity = mode === 'app' ? (coord.state === 'asleep' ? 0 : coord.state === 'idle' ? 0.35 : 0.85) : 0;

    // particles
    if (!reduce) {
      spawnDebt += (Math.min(rate, 180) / 7) * dt;
      while (spawnDebt >= 1) { spawnDebt -= 1; spawn(false); }
      if (mode === 'client') {
        // About one heartbeat per second from each serving object other than pool-0, to pool-0.
        const reporting = objects.filter((o) => o.i > 0 && o.state === 'serving');
        beatDebt += reporting.length * 0.8 * dt;
        while (beatDebt >= 1) { beatDebt -= 1; if (reporting.length) spawn(reporting[Math.floor(Math.random() * reporting.length)]); }
      } else {
        // Admin requests go to their own object, even when every pool object is full.
        beatDebt += (coord.state === 'serving' ? 1.2 : 0) * dt;
        while (beatDebt >= 1) { beatDebt -= 1; spawn(null, true); }
      }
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
    { const [x, y] = P(...coord.top()); coordBadge.at(x, y - 24); coordBadge.g.style.visibility = mode === 'client' ? 'hidden' : 'visible'; }
    { const [x, y] = P(TX.clients, -150, 30); crowd.at(x, y - 10); }
    { const [x, y] = P(...primary.top()); dbBadge.at(x, y - 58); }
  }

  // ── readouts (4 times a second) ──
  const $ = (id) => document.getElementById(id);
  const nf = new Intl.NumberFormat('en-US');
  function connectionsOf(o) {
    if (o.state === 'asleep') return 0;
    if (o.state === 'connecting' || o.state === 'idle') return 1;
    return Math.max(1, Math.min(MAX_POOL, Math.ceil(Math.min(1, o.load) * MAX_POOL)));
  }
  function readouts() {
    const awake = objects.filter((o) => o.state !== 'asleep').length;
    const conns = objects.reduce((n, o) => n + connectionsOf(o), 0) + (mode === 'app' && coord.state !== 'asleep' ? (coord.state === 'serving' ? 2 : 1) : 0);
    const users = Math.round(rate * 42);
    $('m-awake').textContent = String(awake);
    $('m-awake-s').textContent = awake === 0 ? 'nothing billed' : `of ${SIZE} objects`;
    $('m-conn').textContent = String(conns);
    $('m-wait').textContent = nf.format(Math.round(waiting));
    const zeroAwake = objects[0].state !== 'asleep';
    const beats = objects.filter((o) => o.i > 0 && o.state === 'serving').length;
    $('m-side-k').textContent = mode === 'client' ? 'Coordinator: pool-0' : 'Admin object';
    $('m-coord').textContent = (mode === 'client' ? zeroAwake : coord.awake) ? 'awake' : 'asleep';
    $('m-coord-s').textContent = mode === 'client'
      ? (!zeroAwake ? 'sleeps with the pool' : beats ? `${beats} heartbeat${beats === 1 ? '' : 's'}/s in` : 'no extra object')
      : (coord.state === 'serving' ? `${ADMIN_RATE}/s, never refused` : coord.awake ? 'idle, then sleeps' : 'sleeps without admins');
    crowd.set(`${nf.format(users)} users`);
    workers.forEach((w, i) => workerBadges[i].set(`${w.colo} · ${Math.round(rate * WEIGHTS[i])}/s`));
    objects.forEach((o, i) => {
      const label = o.state === 'asleep' ? 'asleep'
        : o.state === 'connecting' ? 'connecting'
        : o.state === 'idle' ? `idle · ${Math.max(0, Math.ceil(IDLE_S - o.quiet))}s`
        : regime === 'full' ? '64/64 + queue'
        : `${Math.min(64, Math.round(o.load * 64))}/64`;
      const color = o.state === 'asleep' || o.state === 'idle' ? '--sleep' : o.state === 'connecting' ? '--cyan' : regime === 'full' ? '--rose' : o.i === 0 ? '--blue' : '--orange-2';
      objBadges[i].set(mode === 'client' && i === 0 && o.state !== 'asleep' ? `${label} · coordinator` : label, color);
    });
    if (mode === 'app') coordBadge.set(coord.state === 'serving' ? `admin · ${ADMIN_RATE}/s` : coord.state === 'asleep' ? 'admin · asleep' : `admin · ${coord.state}`, coord.state === 'serving' ? '--violet' : coord.state === 'connecting' ? '--cyan' : '--sleep');
    dbBadge.set(`primary · ${conns} conns`);
    const share = rampTo > 0 && target[0] > RAMP ? Math.round(Math.min(1, (target[0] - RAMP) / (BUSY - RAMP)) * 100) : 0;
    const text = {
      idle: mode === 'client' ? 'No traffic. Every object, pool-0 included, is asleep: nothing is billed.' : 'No traffic. Every object and the admin object are asleep: nothing is billed.',
      fill: 'Fill first. pool-0 serves everything on one warm connection; the rest sleep.',
      ramp: `Ramp. pool-0 is past 60%, so ${share}% of new calls start on the next object.`,
      'round robin': 'Round robin. Every object is busy, so calls spread by free capacity.',
      full: `Every object is full. ${nf.format(Math.round(waiting))} calls/s wait their turn, round robin, instead of failing.${mode === 'app' ? ' Admin requests still go straight through.' : ''}`,
    }[regime];
    $('timing').innerHTML = `<span class="h">routing:</span> <span class="d">${text}</span>`;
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
    rate = v; rateInput.value = String(v); $('rate-out').textContent = String(v);
    document.querySelectorAll('[data-rate]').forEach((b) => b.setAttribute('aria-pressed', String(Number(b.dataset.rate) === v)));
  }
  rateInput.addEventListener('input', () => setRate(Number(rateInput.value)));
  document.querySelectorAll('[data-rate]').forEach((b) => b.addEventListener('click', () => setRate(Number(b.dataset.rate))));
  function setMode(m) {
    mode = m;
    poolSub.textContent = m === 'client' ? 'pool-0 coordinates pool-1 to pool-4' : 'pool-0 to pool-4, admin object';
    coord.state = 'asleep'; coord.quiet = 0;
    document.querySelectorAll('[data-mode]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.mode === m)));
    const note = document.getElementById('mode-note');
    if (note) note.innerHTML = m === 'client'
      ? 'Your Worker calls <code>mongoEdge(…).db()</code>; pool objects run the queries, and pool-0 also coordinates the pool in its own SQLite: one class, no extra object. <a href="docs/database-client/">Database client</a>'
      : 'Your whole app (Mongoose, Express, Hono) runs in the pool; no query changes. Admin requests get their own object, served even when the pool is full. <a href="docs/existing-app/">Move an existing app</a>';
  }
  document.querySelectorAll('[data-mode]').forEach((b) => b.addEventListener('click', () => setMode(b.dataset.mode)));

  // Links can open a view: ?setup=app&rate=560
  const params = new URLSearchParams(location.search);
  setMode(params.get('setup') === 'client' ? 'client' : 'app');
  const linkedRate = Number(params.get('rate'));
  if (Number.isFinite(linkedRate) && linkedRate >= 0 && linkedRate <= 600 && params.has('rate')) setRate(Math.round(linkedRate / 5) * 5);

  // Settle into a running state, then animate.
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

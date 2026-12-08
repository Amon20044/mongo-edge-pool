// MEP site behavior: copy buttons, theme, menu, setup steps, calculator, search, contents highlight, star count.
// No dependencies. Every feature checks for its elements first, so one script serves every page.
(() => {
  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => [...r.querySelectorAll(s)];
  const base = document.body.dataset.base || './';
  const store = {
    get(k) { try { return localStorage.getItem(k); } catch { return null; } },
    set(k, v) { try { localStorage.setItem(k, v); } catch { /* private mode */ } },
  };

  // ── copy ──
  async function copy(text, button) {
    try { await navigator.clipboard.writeText(text); } catch {
      const t = document.createElement('textarea'); t.value = text; document.body.append(t); t.select(); document.execCommand('copy'); t.remove();
    }
    const label = button.querySelector('span:not(.count)');
    const before = label ? label.textContent : null;
    button.classList.add('copied');
    if (label) label.textContent = 'Copied';
    else button.setAttribute('aria-label', 'Copied');
    setTimeout(() => { button.classList.remove('copied'); if (label) label.textContent = before; }, 1400);
  }
  $$('[data-copy-text]').forEach((b) => b.addEventListener('click', () => copy(b.dataset.copyText, b)));
  $$('[data-copy-target]').forEach((b) => b.addEventListener('click', () => { const el = document.getElementById(b.dataset.copyTarget); copy(el.value ?? el.textContent, b); }));
  // Code cards (docs): the copy button sits in the header next to the language label.
  $$('.prose figure.code').forEach((fig) => {
    const b = document.createElement('button');
    b.type = 'button'; b.className = 'copy'; b.innerHTML = '<span>Copy</span>';
    b.setAttribute('aria-label', 'Copy code');
    b.addEventListener('click', () => copy(fig.querySelector('code')?.textContent ?? '', b));
    fig.querySelector('figcaption')?.append(b);
  });
  $$('.prose pre:not(.shiki)').forEach((pre) => {
    const b = document.createElement('button');
    b.type = 'button'; b.className = 'copy'; b.innerHTML = '<span>Copy</span>';
    b.addEventListener('click', () => copy(pre.querySelector('code')?.textContent ?? pre.textContent, b));
    pre.append(b);
  });

  // ── theme ──
  $$('[data-theme-toggle]').forEach((b) => b.addEventListener('click', () => {
    const dark = document.documentElement.dataset.theme
      ? document.documentElement.dataset.theme === 'dark'
      : matchMedia('(prefers-color-scheme: dark)').matches;
    const next = dark ? 'light' : 'dark';
    document.documentElement.dataset.theme = next;
    store.set('mep-theme', next);
  }));

  // ── menu ──
  const menu = $('[data-menu]');
  if (menu) menu.addEventListener('click', () => {
    const nav = $('#site-nav');
    const open = nav.classList.toggle('open');
    menu.setAttribute('aria-expanded', String(open));
  });

  // ── setup steps ──
  const steps = $('[data-steps]');
  if (steps) {
    const files = ['terminal', 'src/index.ts · the Durable Objects', 'src/index.ts · the Worker', 'wrangler.jsonc'];
    let current = 0;
    const show = (i) => {
      current = i;
      $$('li', steps).forEach((li, k) => (k === i ? li.setAttribute('aria-current', 'step') : li.removeAttribute('aria-current')));
      $$('[data-step-code]').forEach((pre) => { pre.hidden = Number(pre.dataset.stepCode) !== i; });
      $('[data-step-file]').textContent = files[i];
    };
    $$('li', steps).forEach((li, i) => {
      li.tabIndex = 0;
      li.addEventListener('click', () => show(i));
      li.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); show(i); } });
    });
    const btn = $('[data-copy-step]');
    btn.addEventListener('click', () => copy($(`[data-step-code="${current}"]`).textContent.replace(/^#.*\n/gm, '').trim(), btn));
  }

  // ── sliders: fill the track up to the thumb ──
  const fill = (r) => r.style.setProperty('--p', `${((r.value - r.min) / (r.max - r.min || 1)) * 100}%`);
  $$('input[type=range]').forEach(fill);
  document.addEventListener('input', (e) => { if (e.target.matches?.('input[type=range]')) fill(e.target); });

  // ── calculator ──
  // MEP against the two ways to reach MongoDB from Workers without it, at published prices.
  // Workers Paid ($5 a month, developers.cloudflare.com/workers/platform/pricing) includes 10M Worker
  // requests ($0.30 per million after), 1M Durable Object requests ($0.15 per million after; every
  // RPC call is one) and 400,000 GB-s of Durable Object time ($12.50 per million GB-s after, at
  // 128 MB per object, billed while awake). One query is one Worker request in every option.
  // CPU time (30M ms included) and SQLite rows are left out: a few ms of CPU per request, and MEP
  // writes a lease row only when a lease changes.
  // MEP (2.2): one object takes up to ~1,000 requests/s (Cloudflare's guidance) and grows its
  //   connections to what its calls need; it hibernates 60 s after its last call. Objects beyond
  //   the first send pool-0 a heartbeat at most once a second.
  // One Durable Object: Cloudflare's example keeps a MongoClient open, so it never hibernates.
  // Worker alone: a new MongoClient per request, ~300 ms to connect (Cloudflare's MongoDB guide).
  const calc = $('[data-calc]');
  if (calc) {
    const fmt = (n) => (n >= 1e9 ? `${(n / 1e9).toFixed(1)}B` : n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e4 ? `${Math.round(n / 1e3)}k` : Math.round(n).toLocaleString('en-US'));
    const money = (n) => (n < 0.005 ? '$0.00' : n < 1000 ? `$${n.toFixed(2)}` : `$${Math.round(n).toLocaleString('en-US')}`);
    const plural = (n, w) => `${fmt(n)} ${w}${n === 1 ? '' : 's'}`;
    const MAX_QPS = 5000;
    const qpsFrom = (v) => Math.max(1, Math.round(Math.pow(MAX_QPS, v / 100))); // 1 .. 5,000, log scale
    const inputs = { qps: $('#c-qps'), hours: $('#c-hours') };
    const out = (k, v) => { const o = $(`[data-out="${k}"]`, calc); if (o) o.textContent = v; };
    const res = (k, v) => { const o = $(`[data-r="${k}"]`, calc); if (o) o.textContent = v; };
    const bar = (k, frac) => { const o = $(`[data-bar="${k}"]`, calc); if (o) o.style.width = `${Math.min(100, frac * 100).toFixed(1)}%`; };
    const MONTH_S = 30 * 86400, DAYS = 30, QUERY_S = 0.03, CONNECT_S = 0.3, GB = 0.125, IDLE_TAIL_S = 60;
    const PLAN = 5, REQ_FREE = 1e6, GBS_FREE = 400000, WORKER_FREE = 10e6, PER_OBJECT = 1000, POOL_MAX = 100;
    const usage = (requests, gbs) => (Math.max(0, requests - REQ_FREE) * 0.15) / 1e6 + (Math.max(0, gbs - GBS_FREE) * 12.5) / 1e6;
    const workerUsage = (requests) => (Math.max(0, requests - WORKER_FREE) * 0.3) / 1e6;
    const update = () => {
      const qps = qpsFrom(Number(inputs.qps.value));
      const hours = Number(inputs.hours.value);
      out('qps', fmt(qps)); out('hours', String(hours));

      const busyS = (hours / 24) * MONTH_S;
      const queries = qps * busyS; // the rest of the day is idle
      const objects = Math.max(1, Math.ceil(qps / PER_OBJECT));
      const inFlight = Math.max(1, Math.ceil(qps * QUERY_S)); // Little's law: connections the calls need
      // MEP: awake only through the busy hours (plus the idle close each day); beats only past pool-0.
      const mepGbs = GB * objects * (busyS + (hours < 24 ? IDLE_TAIL_S * DAYS : 0));
      const beats = (objects - 1) * busyS;
      const mepReq = queries + beats;
      const workers = workerUsage(queries); // the same in every option
      const mepUse = usage(mepReq, mepGbs) + workers;
      // One Durable Object: awake all month; past ~1,000/s it cannot keep up.
      const oneGbs = GB * MONTH_S;
      const oneUse = usage(queries, oneGbs) + workers;
      const oneFits = qps <= PER_OBJECT;

      res('bill', money(PLAN + mepUse));
      res('bill-s', `Workers Paid $5 + ${money(mepUse)} usage${mepUse < 0.005 ? ', inside what the plan includes' : ''}`);
      bar('mep', mepGbs / GBS_FREE); bar('one', oneGbs / GBS_FREE);
      res('mep-pct', `${Math.round((mepGbs / GBS_FREE) * 100)}%`); res('one-pct', `${Math.round((oneGbs / GBS_FREE) * 100)}%`);

      const saved = oneUse - mepUse;
      res('one', money(PLAN + oneUse));
      res('one-s', oneFits ? "Cloudflare's example · awake all month" : `Cloudflare's example · one object tops out near ${fmt(PER_OBJECT)}/s`);
      res('one-w', !oneFits ? `MEP serves all ${fmt(qps)}/s on ${plural(objects, 'object')}`
        : saved >= 0.005 ? `MEP is ${money(saved)} less a month`
        : `Same bill, MEP uses ${Math.max(1, Math.round(oneGbs / mepGbs))}× less of the plan`);
      res('direct', money(PLAN + workers));
      res('direct-s', 'No Durable Objects · a new connection every request');
      res('direct-w', `MEP is ${Math.round((CONNECT_S - 0.035) * 1000)} ms faster per query`);

      // Cards: MEP first, then the others.
      res('req', fmt(mepReq)); res('req-u', 'a month');
      res('req-one', `${fmt(queries)}${oneFits ? '' : ', cannot keep up'}`);
      res('req-w', beats > 0 ? `One per query, plus ${fmt(beats)} heartbeats` : 'One per query, no extra');

      res('time', fmt(mepGbs)); res('time-u', 'GB-s');
      res('time-one', `${fmt(oneGbs)} GB-s, never sleeps`);
      res('time-w', hours < 24 ? `${Math.max(1, Math.round(oneGbs / mepGbs))}× less, asleep ${24 - hours} h a day` : 'Same, busy all day');

      const mepConn = Math.min(objects * POOL_MAX, inFlight) + objects * 2;
      res('conn', fmt(mepConn)); res('conn-u', 'at peak, 0 when idle');
      res('conn-one', `${fmt(Math.min(100, inFlight) + 2)} at peak, held open`);
      res('conn-direct', `${fmt(Math.ceil(qps * (CONNECT_S + QUERY_S)) * 3)} at peak, ${fmt(qps)} new a second`);
      res('conn-w', 'Grows with load, inside your Atlas limit');

      res('lat', '0 ms'); res('lat-u', 'warm connection');
      res('lat-one', '0 ms, warm connection');
      res('lat-direct', `~${Math.round(CONNECT_S * 1000)} ms, connects every time`);
      res('lat-w', `${Math.round((CONNECT_S - 0.035) * 1000)} ms faster than Worker alone`);

      res('cap', fmt(64 * PER_OBJECT)); res('cap-u', 'per second, up to 64 objects');
      res('cap-one', `~${fmt(PER_OBJECT)}/s on one thread`);
      res('cap-w', `${plural(objects, 'object')} awake at your peak`);

      res('burst', 'Waits'); res('burst-u', 'bounded queue, no lost calls');
      res('burst-one', 'No admission control');
      res('burst-w', '800 at once: all served, 0 errors');
    };
    Object.values(inputs).forEach((i) => i.addEventListener('input', update));
    update();
  }

  // ── search ──
  const dialog = $('[data-search]');
  if (dialog) {
    const input = $('[data-search-input]', dialog);
    const list = $('[data-search-results]', dialog);
    let index = null;
    let selected = 0;
    const esc = (s) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
    const mark = (text, terms) => terms.reduce((t, term) => t.replace(new RegExp(`(${term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')})`, 'gi'), '<mark>$1</mark>'), esc(text));
    const href = (u) => (u.startsWith('#') ? `${base}${u}` : `${base}${u === './' ? '' : u}`);
    async function load() {
      if (index) return index;
      try { index = await (await fetch(`${base}search.json`)).json(); } catch { index = []; }
      return index;
    }
    function draw(results, terms) {
      selected = 0;
      if (!results.length) { list.innerHTML = `<li class="search-empty">${terms.length ? 'No results. Try fewer words.' : 'Type to search the docs, guides and FAQ.'}</li>`; return; }
      list.innerHTML = results.map((r, i) => `<li><a href="${href(r.u)}" role="option" aria-selected="${i === 0}"><small>${esc(r.s)}${r.p ? ` · ${esc(r.p)}` : ''}</small><b>${mark(r.t, terms)}</b><span>${mark(r.x || '', terms)}</span></a></li>`).join('');
    }
    async function run() {
      const q = input.value.trim().toLowerCase();
      const terms = q.split(/\s+/).filter((t) => t.length > 1);
      if (!terms.length) { draw([], []); return; }
      const data = await load();
      const scored = [];
      for (const r of data) {
        const title = r.t.toLowerCase();
        const text = `${r.p || ''} ${r.x || ''}`.toLowerCase();
        let score = 0;
        let all = true;
        for (const t of terms) {
          const inTitle = title.includes(t);
          const inText = text.includes(t);
          if (!inTitle && !inText) { all = false; break; }
          score += (inTitle ? 10 : 0) + (inText ? 2 : 0) + (title.startsWith(t) ? 4 : 0);
        }
        if (all) scored.push([score + (r.p ? 0 : 3), r]);
      }
      scored.sort((a, b) => b[0] - a[0]);
      draw(scored.slice(0, 12).map(([, r]) => r), terms);
    }
    const open = () => { if (!dialog.open) dialog.showModal(); input.select(); load(); run(); };
    $$('[data-search-open]').forEach((b) => b.addEventListener('click', open));
    document.addEventListener('keydown', (e) => {
      if ((e.key === 'k' && (e.metaKey || e.ctrlKey)) || (e.key === '/' && !/INPUT|TEXTAREA/.test(document.activeElement.tagName))) { e.preventDefault(); open(); }
    });
    input.addEventListener('input', run);
    input.addEventListener('keydown', (e) => {
      const links = $$('a', list);
      if (!links.length) return;
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        links[selected].setAttribute('aria-selected', 'false');
        selected = (selected + (e.key === 'ArrowDown' ? 1 : -1) + links.length) % links.length;
        links[selected].setAttribute('aria-selected', 'true');
        links[selected].scrollIntoView({ block: 'nearest' });
      } else if (e.key === 'Enter') { e.preventDefault(); links[selected].click(); dialog.close(); }
    });
    list.addEventListener('click', (e) => { if (e.target.closest('a')) dialog.close(); });
    dialog.addEventListener('click', (e) => { if (e.target === dialog) dialog.close(); });
  }

  // ── info tooltips: one floating bubble, kept inside the window and above any scroll container ──
  const tips = $$('.tip[data-tip]');
  if (tips.length) {
    document.documentElement.classList.add('js-tips');
    const pop = document.createElement('div');
    pop.className = 'tip-pop';
    pop.setAttribute('role', 'tooltip');
    pop.id = 'tip-pop';
    document.body.append(pop);
    let current = null;
    const place = (el) => {
      const r = el.getBoundingClientRect();
      const w = pop.offsetWidth;
      const h = pop.offsetHeight;
      const left = Math.min(Math.max(12, r.left + r.width / 2 - w / 2), innerWidth - w - 12);
      const above = r.top - h - 10;
      const top = above > 8 ? above : r.bottom + 10;
      pop.style.transform = `translate(${Math.round(left)}px, ${Math.round(top + scrollY)}px)`;
    };
    const show = (el) => {
      current = el;
      pop.textContent = el.dataset.tip;
      pop.classList.add('on');
      el.setAttribute('aria-describedby', 'tip-pop');
      place(el);
    };
    const hide = () => {
      if (current) current.removeAttribute('aria-describedby');
      current = null;
      pop.classList.remove('on');
    };
    tips.forEach((el) => {
      el.addEventListener('mouseenter', () => show(el));
      el.addEventListener('mouseleave', hide);
      el.addEventListener('focus', () => show(el));
      el.addEventListener('blur', hide);
      el.addEventListener('click', (e) => { e.preventDefault(); current === el ? hide() : show(el); });
    });
    addEventListener('scroll', () => current && place(current), { passive: true });
    addEventListener('keydown', (e) => { if (e.key === 'Escape') hide(); });
  }

  // ── on this page ──
  const tocLinks = $$('.toc a');
  if (tocLinks.length && 'IntersectionObserver' in window) {
    const byId = new Map(tocLinks.map((a) => [decodeURIComponent(a.hash.slice(1)), a]));
    const io = new IntersectionObserver((entries) => {
      for (const e of entries) if (e.isIntersecting) { tocLinks.forEach((a) => a.classList.remove('active')); byId.get(e.target.id)?.classList.add('active'); }
    }, { rootMargin: '-80px 0px -70% 0px' });
    byId.forEach((_, id) => { const h = document.getElementById(id); if (h) io.observe(h); });
  }

  // ── GitHub stars ──
  const counters = $$('[data-stars]');
  if (counters.length) {
    const show = (n) => n > 0 && counters.forEach((c) => { c.textContent = n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n); c.hidden = false; });
    let cached = null;
    try { cached = JSON.parse(sessionStorage.getItem('mep-stars') || 'null'); } catch { /* ignore */ }
    if (cached && Date.now() - cached.at < 3600e3) show(cached.n);
    else fetch('https://api.github.com/repos/Amon20044/mongo-edge-pool').then((r) => (r.ok ? r.json() : null)).then((d) => {
      if (!d || typeof d.stargazers_count !== 'number') return;
      show(d.stargazers_count);
      try { sessionStorage.setItem('mep-stars', JSON.stringify({ n: d.stargazers_count, at: Date.now() })); } catch { /* ignore */ }
    }).catch(() => {});
  }
})();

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
    const files = ['terminal', 'src/index.ts · the pool object', 'src/index.ts · the Worker', 'wrangler.jsonc'];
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

  // ── calculator ──
  const calc = $('[data-calc]');
  if (calc) {
    const fmt = (n) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e4 ? `${Math.round(n / 1e3)}k` : Math.round(n).toLocaleString('en-US'));
    const money = (n) => (n < 0.01 ? '$0' : n < 10 ? `$${n.toFixed(2)}` : `$${Math.round(n).toLocaleString('en-US')}`);
    const usersFrom = (v) => Math.round(100 * Math.pow(5000, v / 100)); // 100 .. 500,000, log scale
    const inputs = { users: $('#c-users'), every: $('#c-every'), ms: $('#c-ms'), hours: $('#c-hours'), members: $('#c-members') };
    const out = (k, v) => { const o = $(`[data-out="${k}"]`, calc); if (o) o.textContent = v; };
    const res = (k) => $(`[data-r="${k}"]`, calc);
    const update = () => {
      const users = usersFrom(Number(inputs.users.value));
      const every = Number(inputs.every.value);
      const ms = Number(inputs.ms.value);
      const hours = Number(inputs.hours.value);
      const members = Number(inputs.members.value);
      out('users', fmt(users)); out('every', `${every} s`); out('ms', `${ms} ms`); out('hours', `${hours} h`); out('members', String(members));
      const rps = users / every;
      const perObject = Math.min(1000, (64 * 0.85) / (ms / 1000));
      const objects = Math.max(1, Math.ceil(rps / perObject));
      const poolSize = Math.max(2, objects + 1);
      const conns = (poolSize + 1) * (8 + 2 * members);
      const gbs = (h) => 0.125 * h * 3600 * 30;
      const price = 12.5 / 1e6;
      // Busy hours: the objects the peak needs. Quiet hours: pool-0 wakes for stray requests; counted as awake.
      const withMep = (objects * gbs(hours) + gbs(24 - hours) * (rps > 0 ? 1 : 0)) * price;
      const alwaysOn = (poolSize + 1) * gbs(24) * price;
      const saved = alwaysOn > 0 ? Math.max(0, 1 - withMep / alwaysOn) : 0;
      res('rps').textContent = fmt(rps);
      res('objects').textContent = String(objects);
      res('poolsize').textContent = String(poolSize);
      res('conns').textContent = String(conns);
      res('cost').textContent = `${money(withMep)} / month`;
      res('bar').style.width = `${Math.max(3, (1 - saved) * 100).toFixed(1)}%`;
      res('vs').textContent = `${Math.round(saved * 100)}% less than ${money(alwaysOn)} for the same objects always on. Before the 400,000 GB-s your plan includes.`;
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

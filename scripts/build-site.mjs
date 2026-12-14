// Builds the MEP website into _site/ (served at https://mep.heyamon.com and on GitHub Pages).
//
//   node scripts/build-site.mjs                    the site
//   node scripts/build-site.mjs --artifact <file>  the landing page as one self-contained HTML fragment
//   BASE_PATH=/mongo-edge-pool/ node ...           absolute base for 404.html when served from a subpath
//   SITE_MIRROR=1 node ...                         a mirror (GitHub Pages): every page redirects to its
//                                                  canonical URL on mep.heyamon.com
//
// Sources
//   site/index.html            landing page body ({{BASE}}, {{ICON:name}}, {{VERSION}}, <!--CHROME-->, <!--FOOTER-->)
//   site/assets/*              stylesheet, scripts and images, copied as is
//   site/icons/*.svg           Lucide icons (ISC), inlined as one sprite
//   docs/*.md                  reference docs        -> /docs/<slug>/
//   content/guides/*.md        guides (frontmatter)  -> /learn/<slug>/
//   content/faq.md             FAQ (## Question?)    -> /faq/
//   llms.txt                   the llms.txt index; guide links are added at build time
//
// Every page links with relative URLs, so the same build works at a domain root and under a subpath.

import { readFileSync, writeFileSync, mkdirSync, readdirSync, rmSync, copyFileSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Marked } from 'marked';
import { parse as parseYaml } from 'yaml';
import { createHighlighter } from 'shiki';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (path) => readFileSync(join(root, path), 'utf8');
const SITE = 'https://mep.heyamon.com/';
const REPO = 'https://github.com/Amon20044/mongo-edge-pool';
const NAME = 'MEP';
const FULL_NAME = 'MEP: Mongo Edge Pool';
const pkg = JSON.parse(read('package.json'));
const MIRROR = process.env.SITE_MIRROR === '1';
const TODAY = new Date().toISOString().slice(0, 10);
// IndexNow (Bing, Yandex, Seznam, Naver): a public key, served at /<key>.txt. Not a secret.
const INDEXNOW_KEY = '5d0f3a9c7e214b8a9f6c2e1d4b7a8c90';

// The people and things the pages are about, as schema.org entities with stable ids.
const AUTHOR = { '@type': 'Person', '@id': 'https://heyamon.com/#person', name: 'Amon Sharma', url: 'https://heyamon.com', sameAs: ['https://github.com/Amon20044'] };
const AUTHOR_REF = { '@id': AUTHOR['@id'] };
const WEBSITE_REF = { '@id': `${SITE}#website` };
const SOFTWARE_REF = { '@id': `${SITE}#software` };

/** The date of the last commit that touched any of `paths` (YYYY-MM-DD), or today outside git. */
const gitDates = new Map();
function gitDate(...paths) {
  const key = paths.join('\0');
  if (!gitDates.has(key)) {
    let date = '';
    try {
      date = execFileSync('git', ['log', '-1', '--format=%cs', '--', ...paths], { cwd: root, encoding: 'utf8' }).trim();
    } catch {
      // not a git checkout
    }
    gitDates.set(key, date || TODAY);
  }
  return gitDates.get(key);
}
/** The date of the commit that added `path`, or its last change. */
function gitCreated(path) {
  try {
    const all = execFileSync('git', ['log', '--diff-filter=A', '--format=%cs', '--', path], { cwd: root, encoding: 'utf8' }).trim().split('\n');
    return all[all.length - 1] || gitDate(path);
  } catch {
    return gitDate(path);
  }
}
const latest = (...dates) => dates.filter(Boolean).sort().at(-1) || TODAY;

const DOC_GROUPS = [
  ['Start here', ['get-started', 'existing-app', 'environment', 'database-client', 'benchmarks']],
  ['Concepts', ['architecture', 'algorithms', 'sizing-and-cost']],
  ['How-to', ['frameworks', 'operations', 'performance', 'custom-domains']],
  ['Reference', ['configuration', 'admission', 'api']],
];
const AUDIENCES = [
  ['beginner', 'New to this'],
  ['intermediate', 'Building an app'],
  ['advanced', 'Running in production'],
];

const escapeHtml = (text) => String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const stripTags = (html) => html.replace(/<[^>]+>/g, ' ').replace(/&[a-z#0-9]+;/g, ' ').replace(/\s+/g, ' ').trim();
const slugify = (text) => text.toLowerCase().replace(/<[^>]+>/g, '').replace(/&[a-z]+;/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
const plain = (md) => md.replace(/\[([^\]]+)\]\([^)]+\)/g, '$1').replace(/[`*_]/g, '').replace(/\s*\n\s*/g, ' ').trim();

function frontmatter(source) {
  const m = source.match(/^---\n([\s\S]*?)\n---\n?/);
  if (!m) return { data: {}, body: source };
  return { data: parseYaml(m[1]) || {}, body: source.slice(m[0].length) };
}

// ── icons and brand ────────────────────────────────────────────────────────────────────────────────

const sprite = readdirSync(join(root, 'site/icons'))
  .filter((file) => file.endsWith('.svg'))
  .sort()
  .map((file) => {
    const inner = read(`site/icons/${file}`)
      .replace(/<!--[\s\S]*?-->/g, '')
      .replace(/^[\s\S]*?<svg[^>]*>/, '')
      .replace(/<\/svg>\s*$/, '')
      .replace(/\s*\n\s*/g, '');
    return `<symbol id="i-${file.replace('.svg', '')}" viewBox="0 0 24 24">${inner}</symbol>`;
  })
  .join('');

// Content hashes for the assets: a deploy changes the URL, so no browser keeps a stale copy.
const assetHash = Object.fromEntries(['style.css', 'site.js', 'scene.js'].map((f) => [f, createHash('sha256').update(readFileSync(join(root, 'site/assets', f))).digest('hex').slice(0, 10)]));
const asset = (base, f) => `${base}assets/${f}?v=${assetHash[f]}`;

const icon = (name) => `<svg class="ic" aria-hidden="true"><use href="#i-${name}"/></svg>`;

// The mark: a pool of three objects, the first one awake.
const MARK = `<svg viewBox="0 0 32 32" aria-hidden="true"><defs><linearGradient id="mep-bg" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#2a2927"/><stop offset="1" stop-color="#121110"/></linearGradient><linearGradient id="mep-g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#ff9a6b"/><stop offset="1" stop-color="#ff5e1f"/></linearGradient></defs><rect width="32" height="32" rx="8.5" fill="url(#mep-bg)"/><rect x=".5" y=".5" width="31" height="31" rx="8" fill="none" stroke="#f0e3de" stroke-opacity=".1"/><path d="M7 21.3L16 25.55L16 28.15L7 23.9Z" fill="#272422"/><path d="M16 25.55L25 21.3L25 23.9L16 28.15Z" fill="#1e1c1a"/><path d="M16 17.05L25 21.3L16 25.55L7 21.3Z" fill="#3d3936"/><path d="M7 14.7L16 18.95L16 21.55L7 17.3Z" fill="#55504c"/><path d="M16 18.95L25 14.7L25 17.3L16 21.55Z" fill="#433f3c"/><path d="M16 10.45L25 14.7L16 18.95L7 14.7Z" fill="#86807c"/><path d="M7 14.7L16 10.45L25 14.7" fill="none" stroke="#b3aca7" stroke-width=".55" stroke-linejoin="round"/><path d="M7 8.1L16 12.35L16 14.95L7 10.7Z" fill="#d9480f"/><path d="M16 12.35L25 8.1L25 10.7L16 14.95Z" fill="#b23a0b"/><path d="M16 3.85L25 8.1L16 12.35L7 8.1Z" fill="url(#mep-g)"/><path d="M7 8.1L16 3.85L25 8.1" fill="none" stroke="#ffd2bd" stroke-width=".55" stroke-linejoin="round"/></svg>`;

// ── code highlighting (build time only: pages ship colored HTML, no client JavaScript) ────────────────

const CODE_THEMES = { light: 'github-light-default', dark: 'github-dark-default' };
const highlighter = await createHighlighter({ themes: Object.values(CODE_THEMES), langs: ['ts', 'js', 'jsonc', 'json', 'sh', 'txt', 'mermaid', 'toml', 'yaml', 'html', 'css'] });
const LANG_ALIASES = { typescript: 'ts', javascript: 'js', shell: 'sh', bash: 'sh', zsh: 'sh', console: 'sh', text: 'txt', plaintext: 'txt', '': 'txt' };
const LANG_LABELS = { ts: 'TypeScript', js: 'JavaScript', jsonc: 'JSONC', json: 'JSON', sh: 'Terminal', mermaid: 'Diagram', toml: 'TOML', yaml: 'YAML', html: 'HTML', css: 'CSS', txt: 'Text' };

/** A code block as a card: a language label and copy button above dual-theme highlighted code. */
function codeBlock(code, rawLang = '') {
  const requested = String(rawLang).trim().split(/\s+/)[0].toLowerCase();
  const lang = LANG_ALIASES[requested] ?? requested;
  const known = highlighter.getLoadedLanguages().includes(lang) ? lang : 'txt';
  const html = highlighter.codeToHtml(code.replace(/\n$/, ''), { lang: known, themes: CODE_THEMES, defaultColor: false });
  return `<figure class="code" data-lang="${known}"><figcaption><span>${LANG_LABELS[known] ?? known.toUpperCase()}</span></figcaption>${html}</figure>\n`;
}

// ── markdown ───────────────────────────────────────────────────────────────────────────────────────

let toc = [];
let linkBase = './';
let linkFrom = 'docs';

function rewriteHref(href) {
  if (/^(https?:|mailto:|#)/.test(href)) return href;
  if (href.startsWith('/') && !href.startsWith('//')) {
    const [raw, hash = ''] = href.slice(1).split('#');
    const path = raw.replace(/^guides\//, 'learn/').replace(/^guides$/, 'learn');
    const clean = path.replace(/\.md$/, '').replace(/\/?$/, path ? '/' : '');
    return `${linkBase}${clean}${hash ? `#${hash}` : ''}`;
  }
  const md = href.match(/^(?:\.\/)?([a-z0-9-]+)\.md(#.*)?$/);
  if (md) return `${linkBase}${linkFrom}/${md[1]}/${md[2] || ''}`;
  const docMd = href.match(/^(?:\.\.\/)?docs\/([a-z0-9-]+)\.md(#.*)?$/);
  if (docMd) return `${linkBase}docs/${docMd[1]}/${docMd[2] || ''}`;
  if (href === '../README.md#quick-start') return `${linkBase}docs/get-started/`;
  if (href.startsWith('../README.md') || href.startsWith('README.md')) return `${REPO}#readme`;
  // Any other path into the repository: a file opens as a blob, a folder as a tree.
  if (href.startsWith('../')) {
    const repoPath = href.slice(3).replace(/\/$/, '');
    return `${REPO}/${/\.[a-z0-9]+(#.*)?$/i.test(repoPath) ? 'blob' : 'tree'}/main/${repoPath}`;
  }
  return href;
}

const marked = new Marked({
  gfm: true,
  renderer: {
    heading({ tokens, depth }) {
      const html = this.parser.parseInline(tokens);
      if (depth === 1) return `<h1>${html}</h1>\n`;
      const id = slugify(html);
      if (depth <= 3) toc.push({ depth, id, text: stripTags(html) });
      return `<h${depth} id="${id}">${html}<a class="h-anchor" href="#${id}" aria-label="Link to this section">#</a></h${depth}>\n`;
    },
    link({ href, title, tokens }) {
      const text = this.parser.parseInline(tokens);
      const target = rewriteHref(href);
      const external = /^https?:/.test(target) && !target.startsWith(SITE);
      return `<a href="${escapeHtml(target)}"${title ? ` title="${escapeHtml(title)}"` : ''}${external ? ' rel="noopener"' : ''}>${text}</a>`;
    },
    code({ text, lang }) {
      return codeBlock(text, lang ?? '');
    },
    // GitHub-style alerts (> [!NOTE], [!TIP], [!IMPORTANT], [!WARNING], [!CAUTION]) render as callouts.
    blockquote({ tokens }) {
      const body = this.parser.parse(tokens);
      const m = body.match(/^<p>\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s*/);
      if (!m) return `<blockquote>\n${body}</blockquote>\n`;
      const kind = m[1].toLowerCase();
      const variant = kind === 'tip' ? 'hint' : kind; // `.tip` is the tooltip class
      const glyph = { note: 'info', tip: 'check', important: 'info', warning: 'triangle-alert', caution: 'triangle-alert' }[kind];
      return `<div class="callout ${variant}" role="note">${icon(glyph)}<div>${body.replace(m[0], '<p>')}</div></div>\n`;
    },
    table(token) {
      const cell = (c, tag) => `<${tag}${c.align ? ` style="text-align:${c.align}"` : ''}>${this.parser.parseInline(c.tokens)}</${tag}>`;
      const headRow = `<tr>${token.header.map((c) => cell(c, 'th')).join('')}</tr>`;
      const rows = token.rows.map((r) => `<tr>${r.map((c) => cell(c, 'td')).join('')}</tr>`).join('\n');
      return `<div class="table-wrap"><table><thead>${headRow}</thead><tbody>${rows}</tbody></table></div>\n`;
    },
  },
});

function render(markdown, base, from) {
  toc = [];
  linkBase = base;
  linkFrom = from;
  const html = marked.parse(markdown);
  return { html, toc: toc.slice() };
}

// ── content ────────────────────────────────────────────────────────────────────────────────────────

function loadDoc(slug) {
  const { data, body } = frontmatter(read(`docs/${slug}.md`));
  const title = data.title || body.match(/^# (.+)$/m)[1].trim();
  const rest = body.replace(/^# .+$/m, '').trim();
  const description = data.description || plain(rest.split(/\n\s*\n/)[0]);
  return { kind: 'doc', slug, title, navTitle: data.navTitle || title, description, markdown: body, path: `docs/${slug}/`, source: `docs/${slug}.md` };
}

const docGroups = DOC_GROUPS.map(([label, slugs]) => [label, slugs.filter((s) => existsSync(join(root, `docs/${s}.md`))).map(loadDoc)]).filter(([, list]) => list.length);
const docs = docGroups.flatMap(([, list]) => list);

const guideDir = join(root, 'content/guides');
const guides = (existsSync(guideDir) ? readdirSync(guideDir) : [])
  .filter((f) => f.endsWith('.md'))
  .map((file) => {
    const { data, body } = frontmatter(read(`content/guides/${file}`));
    const slug = data.slug || file.replace(/\.md$/, '');
    const h1 = (body.match(/^# (.+)$/m) || [])[1]?.trim() || data.title;
    return {
      kind: 'guide',
      slug,
      title: data.title || h1,
      h1,
      description: data.description || '',
      audience: ['beginner', 'intermediate', 'advanced'].includes(data.audience) ? data.audience : 'intermediate',
      keywords: data.keywords || [],
      updated: data.updated ? String(data.updated instanceof Date ? data.updated.toISOString().slice(0, 10) : data.updated) : null,
      minutes: data.readingMinutes || Math.max(2, Math.round(body.split(/\s+/).length / 220)),
      faq: Array.isArray(data.faq) ? data.faq : [],
      markdown: body,
      path: `learn/${slug}/`,
      source: `content/guides/${file}`,
    };
  })
  .sort((a, b) => AUDIENCES.findIndex(([k]) => k === a.audience) - AUDIENCES.findIndex(([k]) => k === b.audience) || a.h1.localeCompare(b.h1));

function loadFaq() {
  if (existsSync(join(root, 'content/faq.md'))) {
    const { data, body } = frontmatter(read('content/faq.md'));
    const items = [];
    const groups = [];
    let group = null;
    for (const block of body.split(/^(?=##? )/m)) {
      const h = block.match(/^(##?) (.+)\n?([\s\S]*)$/);
      if (!h) continue;
      if (h[1] === '#') {
        group = { title: h[2].trim(), items: [] };
        groups.push(group);
        if (h[3].trim()) group.intro = h[3].trim();
        continue;
      }
      const item = { question: h[2].trim(), answerMd: h[3].trim() };
      items.push(item);
      if (!group) { group = { title: '', items: [] }; groups.push(group); }
      group.items.push(item);
    }
    return { title: data.title || 'Frequently asked questions', description: data.description || 'Answers to common questions about MongoDB on Cloudflare Workers, connection pooling, Durable Objects and MEP.', groups: groups.filter((g) => g.items.length), items };
  }
  const items = guides.flatMap((g) => g.faq.map((f) => ({ question: f.question, answerMd: f.answer })));
  return { title: 'Frequently asked questions', description: 'Answers to common questions about MongoDB on Cloudflare Workers, connection pooling, Durable Objects and MEP.', groups: [{ title: '', items }], items };
}
const faq = loadFaq();

// ── page chrome ────────────────────────────────────────────────────────────────────────────────────

const baseFor = (path) => {
  const depth = path.split('/').filter(Boolean).length - (path.endsWith('.html') ? 1 : 0);
  return depth ? '../'.repeat(depth) : './';
};

function header(base, current) {
  const link = (href, label, key) => `<a href="${href}"${current === key ? ' aria-current="page"' : ''}>${label}</a>`;
  return `<svg width="0" height="0" style="position:absolute" aria-hidden="true" focusable="false"><defs>${sprite}</defs></svg>
<a class="skip" href="#main">Skip to content</a>
<header class="site-header">
  <div class="wrap">
    <a class="brand" href="${base}" aria-label="${FULL_NAME}, home">${MARK}<span>MEP</span></a>
    <nav class="nav" id="site-nav" aria-label="Site">
      ${link(`${base}docs/get-started/`, 'Get started', 'start')}
      ${link(`${base}docs/`, 'Docs', 'docs')}
      ${link(`${base}learn/`, 'Learn', 'learn')}
      ${link(`${base}faq/`, 'FAQ', 'faq')}
      ${docs.some((d) => d.slug === 'benchmarks') ? link(`${base}docs/benchmarks/`, 'Benchmarks', 'bench') : ''}
    </nav>
    <div class="header-actions">
      <button type="button" class="search-btn" data-search-open aria-label="Search the site">${icon('search')}<span>Search</span><kbd>⌘K</kbd></button>
      <button type="button" class="icon-btn" data-theme-toggle aria-label="Switch between light and dark">${icon('contrast')}</button>
      <a class="btn sm hide-sm" href="${REPO}" data-star>${icon('star')}Star<span class="count" data-stars hidden></span></a>
      <button type="button" class="icon-btn menu-btn" data-menu aria-controls="site-nav" aria-expanded="false" aria-label="Menu">${icon('menu')}</button>
    </div>
  </div>
</header>`;
}

function footer(base) {
  const learnLinks = guides.slice(0, 7).map((g) => `<li><a href="${base}${g.path}">${escapeHtml(g.h1)}</a></li>`).join('');
  return `<footer class="site-footer">
  <div class="wrap cols">
    <div class="about">
      <a class="brand" href="${base}">${MARK}<span>MEP</span></a>
      <p>Warm MongoDB connections for Cloudflare Workers, pooled in Durable Objects. Free and open source under the MIT license.</p>
    </div>
    <div><h4>Product</h4><ul>
      <li><a href="${base}docs/get-started/">Get started</a></li>
      <li><a href="${base}docs/">Documentation</a></li>
      ${docs.some((d) => d.slug === 'benchmarks') ? `<li><a href="${base}docs/benchmarks/">Benchmarks</a></li>` : ''}
      <li><a href="${base}#calculator">Pool calculator</a></li>
      <li><a href="https://www.npmjs.com/package/mongo-edge-pool">npm package</a></li>
      <li><a href="${REPO}/blob/main/CHANGELOG.md">Changelog</a></li>
    </ul></div>
    <div><h4>Learn</h4><ul>${learnLinks}<li><a href="${base}faq/">FAQ</a></li></ul></div>
    <div><h4>Cloudflare and MongoDB</h4><ul>
      <li><a href="https://developers.cloudflare.com/durable-objects/">Durable Objects docs</a></li>
      <li><a href="https://developers.cloudflare.com/workers/">Workers docs</a></li>
      <li><a href="https://developers.cloudflare.com/hyperdrive/">Hyperdrive</a></li>
      <li><a href="https://developers.cloudflare.com/durable-objects/platform/pricing/">Durable Objects pricing</a></li>
      <li><a href="https://www.mongodb.com/docs/drivers/node/current/">MongoDB Node.js driver</a></li>
      <li><a href="https://www.mongodb.com/docs/atlas/reference/atlas-limits/">Atlas connection limits</a></li>
    </ul></div>
    <div><h4>Open source</h4><ul>
      <li><a href="${REPO}">GitHub</a></li>
      <li><a href="${REPO}/issues">Issues</a></li>
      <li><a href="${REPO}/discussions">Discussions</a></li>
      <li><a href="https://layerscache.com">Lazy Layers cache</a></li>
      <li><a href="https://www.npmjs.com/package/lazy-layers-cache">lazy-layers-cache on npm</a></li>
      <li><a href="https://heyamon.com">heyamon.com</a></li>
      <li><a href="${base}llms.txt">llms.txt</a></li>
    </ul></div>
  </div>
  <div class="wrap legal">
    <span>© ${new Date().getFullYear()} MEP contributors · MIT license · Icons by <a href="https://lucide.dev">Lucide</a></span>
    <span>Made by <a href="https://heyamon.com">Amon</a> · Not affiliated with Cloudflare or MongoDB</span>
  </div>
</footer>
<dialog class="search-dialog" data-search aria-label="Search">
  <form method="dialog" role="search">${icon('search')}<input type="search" placeholder="Search docs, guides and questions" aria-label="Search" autocomplete="off" spellcheck="false" data-search-input><kbd>esc</kbd></form>
  <ul class="search-results" data-search-results role="listbox"></ul>
</dialog>
<script src="${asset(base, 'site.js')}" defer></script>`;
}

const FONTS = `<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Geist:wght@400;500;600&family=Geist+Mono:wght@400;500;600&display=swap">`;

const THEME_INIT = `<script>try{var t=localStorage.getItem('mep-theme');if(t)document.documentElement.dataset.theme=t}catch(e){}</script>`;

function page({ path, title, description, type = 'website', jsonLd, current, body, markdown, noindex = false, base = baseFor(path), extraHead = '', modified = null }) {
  const url = SITE + path;
  const image = `${SITE}assets/og.png`;
  const imageAlt = 'MEP: warm MongoDB connections for Cloudflare Workers, pooled in Durable Objects';
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<meta name="description" content="${escapeHtml(description)}">
${noindex ? '<meta name="robots" content="noindex">\n' : '<meta name="robots" content="index, follow, max-snippet:-1, max-image-preview:large">\n'}<link rel="canonical" href="${url}">
${MIRROR && !noindex ? `<meta http-equiv="refresh" content="0; url=${url}">\n` : ''}<meta name="author" content="${AUTHOR.name}">
<link rel="icon" href="${base}favicon.svg" type="image/svg+xml">
<link rel="apple-touch-icon" href="${base}apple-touch-icon.png">
<meta name="theme-color" content="#ffffff" media="(prefers-color-scheme: light)">
<meta name="theme-color" content="#121212" media="(prefers-color-scheme: dark)">
<meta property="og:type" content="${type}">
<meta property="og:site_name" content="${FULL_NAME}">
<meta property="og:title" content="${escapeHtml(title)}">
<meta property="og:description" content="${escapeHtml(description)}">
<meta property="og:url" content="${url}">
<meta property="og:image" content="${image}">
<meta property="og:image:width" content="1200">
<meta property="og:image:height" content="630">
<meta property="og:image:alt" content="${imageAlt}">
<meta property="og:locale" content="en_US">
${type === 'article' && modified ? `<meta property="article:modified_time" content="${modified}">\n` : ''}<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:title" content="${escapeHtml(title)}">
<meta name="twitter:description" content="${escapeHtml(description)}">
<meta name="twitter:image" content="${image}">
<meta name="twitter:image:alt" content="${imageAlt}">
<link rel="alternate" type="application/atom+xml" title="MEP guides" href="${base}feed.xml">
${markdown ? `<link rel="alternate" type="text/markdown" href="${markdown}">\n` : ''}<link rel="alternate" type="text/plain" title="llms.txt" href="${base}llms.txt">
${FONTS}
<link rel="stylesheet" href="${asset(base, 'style.css')}">
${THEME_INIT}
<script type="application/ld+json">${JSON.stringify(jsonLd).replace(/</g, '\\u003c')}</script>
${extraHead}</head>
<body data-base="${base}">
${header(base, current)}
${body}
${footer(base)}
</body>
</html>
`;
}

const breadcrumbs = (items) => ({
  '@type': 'BreadcrumbList',
  itemListElement: items.map(([name, path], i) => ({ '@type': 'ListItem', position: i + 1, name, item: SITE + path })),
});
const crumbsHtml = (base, items) =>
  `<nav class="crumbs" aria-label="Breadcrumb">${items.map(([name, path], i) => (i < items.length - 1 ? `<a href="${base}${path}">${escapeHtml(name)}</a><span aria-hidden="true">/</span>` : `<span>${escapeHtml(name)}</span>`)).join('')}</nav>`;
const tocHtml = (list) =>
  list.length > 1
    ? `<nav class="toc" aria-label="On this page"><span class="label">On this page</span>${list.map((t) => `<a href="#${t.id}"${t.depth === 3 ? ' class="l3"' : ''}>${escapeHtml(t.text)}</a>`).join('')}</nav>`
    : '<div></div>';
const answerFaq = (items) => items.map((f) => ({ '@type': 'Question', name: f.question, acceptedAnswer: { '@type': 'Answer', text: f.answerText } }));

// ── pages ──────────────────────────────────────────────────────────────────────────────────────────

const searchIndex = [];
function indexPage(entry, html, tocList) {
  searchIndex.push({ t: entry.title, u: entry.path, s: entry.section, x: entry.description });
  // One entry per h2 section, so a search lands on the right part of a long page.
  const parts = html.split(/<h2 id="/).slice(1);
  for (const part of parts) {
    const id = part.slice(0, part.indexOf('"'));
    const heading = tocList.find((t) => t.id === id);
    if (!heading) continue;
    const text = stripTags(part.slice(part.indexOf('</h2>') + 5)).slice(0, 220);
    searchIndex.push({ t: `${heading.text}`, p: entry.title, u: `${entry.path}#${id}`, s: entry.section, x: text });
  }
}

function sidebarDocs(base, currentSlug) {
  return `<nav class="sidebar" aria-label="Documentation">${docGroups
    .map(([label, list]) => `<div class="group"><span class="label">${label}</span>${list.map((d) => `<a href="${base}${d.path}"${d.slug === currentSlug ? ' aria-current="page"' : ''}>${escapeHtml(d.navTitle)}</a>`).join('')}</div>`)
    .join('')}<div class="group"><span class="label">Learn</span><a href="${base}learn/">All guides</a><a href="${base}faq/">FAQ</a></div></nav>`;
}

function sidebarGuides(base, currentSlug) {
  return `<nav class="sidebar" aria-label="Guides">${AUDIENCES.map(([key, label]) => {
    const list = guides.filter((g) => g.audience === key);
    return list.length ? `<div class="group"><span class="label">${label}</span>${list.map((g) => `<a href="${base}${g.path}"${g.slug === currentSlug ? ' aria-current="page"' : ''}>${escapeHtml(g.h1)}</a>`).join('')}</div>` : '';
  }).join('')}<div class="group"><span class="label">Reference</span><a href="${base}docs/">Documentation</a><a href="${base}faq/">FAQ</a></div></nav>`;
}

function docPage(doc) {
  const base = baseFor(doc.path);
  const { html, toc: list } = render(doc.markdown, base, 'docs');
  indexPage({ ...doc, section: 'Docs' }, html, list);
  const i = docs.indexOf(doc);
  const prev = docs[i - 1];
  const next = docs[i + 1];
  const group = docGroups.find(([, l]) => l.includes(doc))[0];
  const jsonLd = {
    '@context': 'https://schema.org',
    '@graph': [
      { '@type': 'TechArticle', '@id': `${SITE}${doc.path}#article`, headline: doc.title, description: doc.description, url: SITE + doc.path, mainEntityOfPage: SITE + doc.path, inLanguage: 'en', datePublished: gitCreated(doc.source), dateModified: gitDate(doc.source), author: AUTHOR, publisher: AUTHOR_REF, isPartOf: WEBSITE_REF, about: [SOFTWARE_REF, { '@type': 'Thing', name: 'MongoDB' }, { '@type': 'Thing', name: 'Cloudflare Workers' }, { '@type': 'Thing', name: 'Durable Objects' }, { '@type': 'Thing', name: 'Connection pooling' }], image: `${SITE}assets/og.png` },
      breadcrumbs([[FULL_NAME, ''], ['Docs', 'docs/'], [doc.title, doc.path]]),
    ],
  };
  const body = `<main id="main" class="wrap doc-layout">
  ${sidebarDocs(base, doc.slug)}
  <article class="article">
    ${crumbsHtml(base, [['Docs', 'docs/'], [group, 'docs/'], [doc.navTitle, doc.path]])}
    <div class="prose">
${html}
    </div>
    <div class="pager">${prev ? `<a href="${base}${prev.path}"><small>Previous</small>${escapeHtml(prev.navTitle)}</a>` : ''}${next ? `<a class="next" href="${base}${next.path}"><small>Next</small>${escapeHtml(next.navTitle)}</a>` : ''}</div>
    <div class="page-tools">
      <a href="${REPO}/edit/main/${doc.source}">${icon('file-code')}Edit this page on GitHub</a>
      <a href="../${doc.slug}.md">${icon('file-text')}View as Markdown</a>
    </div>
  </article>
  ${tocHtml(list)}
</main>`;
  return page({ path: doc.path, title: `${doc.title} · ${NAME}`, description: doc.description, type: 'article', jsonLd, current: doc.slug === 'get-started' ? 'start' : doc.slug === 'benchmarks' ? 'bench' : 'docs', body, markdown: `../${doc.slug}.md`, modified: gitDate(doc.source) });
}

function guidePage(g) {
  const base = baseFor(g.path);
  let md = g.markdown.replace(/^# .+$/m, '').trim();
  // The first paragraph is the short answer: shown in a box, the way answer engines quote it.
  const first = md.split(/\n\s*\n/)[0];
  const answer = !/^[#|`>-]/.test(first) ? first : null;
  if (answer) md = md.slice(first.length).trim();
  const { html, toc: list } = render(md, base, 'docs');
  const answerHtml = answer ? render(answer, base, 'docs').html : '';
  indexPage({ title: g.h1, path: g.path, description: g.description, section: 'Learn' }, html, list);
  const faqItems = g.faq.map((f) => ({ question: f.question, answerText: f.answer }));
  const related = guides.filter((o) => o !== g && (o.audience === g.audience || o.keywords.some((k) => g.keywords.includes(k)))).slice(0, 4);
  const jsonLd = {
    '@context': 'https://schema.org',
    '@graph': [
      { '@type': 'TechArticle', '@id': `${SITE}${g.path}#article`, headline: g.title, description: g.description, url: SITE + g.path, mainEntityOfPage: SITE + g.path, inLanguage: 'en', keywords: g.keywords.join(', '), proficiencyLevel: g.audience === 'beginner' ? 'Beginner' : g.audience === 'advanced' ? 'Expert' : 'Intermediate', datePublished: gitCreated(g.source), dateModified: latest(g.updated, gitDate(g.source)), timeRequired: `PT${g.minutes}M`, author: AUTHOR, publisher: AUTHOR_REF, isPartOf: WEBSITE_REF, about: SOFTWARE_REF, image: `${SITE}assets/og.png` },
      breadcrumbs([[FULL_NAME, ''], ['Learn', 'learn/'], [g.h1, g.path]]),
      ...(faqItems.length ? [{ '@type': 'FAQPage', mainEntity: answerFaq(faqItems) }] : []),
    ],
  };
  const level = AUDIENCES.find(([k]) => k === g.audience)[1];
  const body = `<main id="main" class="wrap doc-layout">
  ${sidebarGuides(base, g.slug)}
  <article class="article">
    ${crumbsHtml(base, [['Learn', 'learn/'], [g.h1, g.path]])}
    <div class="prose"><h1>${escapeHtml(g.h1)}</h1></div>
    <div class="article-meta"><span class="lvl ${g.audience}">${level}</span><span class="pill">${icon('timer')}${g.minutes} min read</span><span class="pill">Updated <time datetime="${latest(g.updated, gitDate(g.source))}">${latest(g.updated, gitDate(g.source))}</time></span><span class="pill">By <a href="https://heyamon.com" rel="author">${AUTHOR.name}</a></span></div>
    ${answerHtml ? `<div class="answer">${answerHtml.replace(/^<p>|<\/p>\s*$/g, '')}</div>` : ''}
    <div class="prose">
${html}
${faqItems.length ? `<h2 id="faq">Questions and answers<a class="h-anchor" href="#faq" aria-label="Link to this section">#</a></h2>\n<div class="faq">${g.faq.map((f) => `<details><summary>${escapeHtml(f.question)}</summary><div class="a">${escapeHtml(f.answer)}</div></details>`).join('')}</div>` : ''}
    </div>
    ${related.length ? `<section class="related"><h2>Read next</h2><div class="cards">${related.map((o) => `<a class="card-link" href="${base}${o.path}"><b>${escapeHtml(o.h1)}</b><span>${escapeHtml(o.description)}</span><small>${AUDIENCES.find(([k]) => k === o.audience)[1]}</small></a>`).join('')}</div></section>` : ''}
    <div class="page-tools">
      <a href="${REPO}/edit/main/${g.source}">${icon('file-code')}Edit this page on GitHub</a>
      <a href="../${g.slug}.md">${icon('file-text')}View as Markdown</a>
    </div>
  </article>
  ${tocHtml(faqItems.length ? [...list, { depth: 2, id: 'faq', text: 'Questions and answers' }] : list)}
</main>`;
  return page({ path: g.path, title: /\bMEP\b/.test(g.title) ? g.title : `${g.title} · MEP`, description: g.description, type: 'article', jsonLd, current: 'learn', body, markdown: `../${g.slug}.md`, modified: latest(g.updated, gitDate(g.source)) });
}

function docsIndexPage() {
  const path = 'docs/';
  const base = baseFor(path);
  searchIndex.push({ t: 'Documentation', u: path, s: 'Docs', x: 'Every MEP docs page: setup, architecture, sizing, operations and reference.' });
  const body = `<main id="main" class="wrap">
  <header class="index-head"><h1>MEP docs</h1><p>Set up the pool, understand how it routes traffic, size it for your load, and run it in production.</p></header>
  ${docGroups.map(([label, list]) => `<section class="section" style="padding-top:28px"><h2 class="group-title">${label}</h2><div class="index-grid">${list.map((d) => `<a class="card-link" href="${base}${d.path}"><b>${escapeHtml(d.navTitle)}</b><span>${escapeHtml(d.description)}</span></a>`).join('')}</div></section>`).join('')}
</main>`;
  const jsonLd = { '@context': 'https://schema.org', '@graph': [{ '@type': 'CollectionPage', name: 'MEP documentation', url: SITE + path, hasPart: docs.map((d) => ({ '@type': 'TechArticle', headline: d.title, url: SITE + d.path })) }, breadcrumbs([[FULL_NAME, ''], ['Docs', path]])] };
  return page({ path, title: `Documentation: MongoDB on Cloudflare Workers · MEP`, description: 'MEP documentation: get started, architecture, sizing and cost, frameworks, operations and admission control for MongoDB on Cloudflare Workers.', jsonLd, current: 'docs', body });
}

function learnIndexPage() {
  const path = 'learn/';
  const base = baseFor(path);
  searchIndex.push({ t: 'Learn', u: path, s: 'Learn', x: 'Guides from what load balancing is to running MongoDB on Cloudflare Workers in production.' });
  const body = `<main id="main" class="wrap">
  <header class="index-head"><h1>Guides, from the basics up.</h1><p>Start with what a load balancer or a connection pool is, then build and run MongoDB on Cloudflare Workers.</p></header>
  ${AUDIENCES.map(([key, label]) => {
    const list = guides.filter((g) => g.audience === key);
    return list.length ? `<section class="section" style="padding-top:28px"><h2 class="group-title">${label}</h2><div class="index-grid">${list.map((g) => `<a class="card-link" href="${base}${g.path}"><b>${escapeHtml(g.h1)}</b><span>${escapeHtml(g.description)}</span><small>${g.minutes} min read</small></a>`).join('')}</div></section>` : '';
  }).join('')}
</main>`;
  const jsonLd = { '@context': 'https://schema.org', '@graph': [{ '@type': 'CollectionPage', name: 'MEP guides', url: SITE + path, hasPart: guides.map((g) => ({ '@type': 'TechArticle', headline: g.title, url: SITE + g.path })) }, breadcrumbs([[FULL_NAME, ''], ['Learn', path]])] };
  return page({ path, title: `Learn: connection pooling and MongoDB on Workers · MEP`, description: 'Plain-language guides: what load balancing and connection pooling are, how to connect MongoDB to Cloudflare Workers, and how to fix too many connections.', jsonLd, current: 'learn', body });
}

function faqPage() {
  const path = 'faq/';
  const base = baseFor(path);
  const items = faq.items.map((f) => {
    const html = render(f.answerMd, base, 'docs').html;
    return { ...f, html, answerText: stripTags(html), id: slugify(f.question) };
  });
  const byQ = new Map(items.map((i) => [i.question, i]));
  for (const i of items) searchIndex.push({ t: i.question, p: 'FAQ', u: `${path}#${i.id}`, s: 'FAQ', x: i.answerText.slice(0, 220) });
  const groupsHtml = faq.groups
    .map((g) => `${g.title ? `<h2 id="${slugify(g.title)}" style="font-size:20px;margin:36px 0 12px">${escapeHtml(g.title)}</h2>` : ''}<div class="faq" style="margin:0">${g.items.map((it) => { const i = byQ.get(it.question); return `<details id="${i.id}"><summary>${escapeHtml(i.question)}</summary><div class="a prose">${i.html}</div></details>`; }).join('')}</div>`)
    .join('');
  const jsonLd = { '@context': 'https://schema.org', '@graph': [{ '@type': 'FAQPage', url: SITE + path, mainEntity: answerFaq(items) }, breadcrumbs([[FULL_NAME, ''], ['FAQ', path]])] };
  const body = `<main id="main" class="wrap" style="max-width:860px">
  <header class="index-head"><h1>${escapeHtml(faq.title)}</h1><p>${escapeHtml(faq.description)}</p></header>
  ${groupsHtml}
</main>`;
  return page({ path, title: `FAQ: MongoDB on Cloudflare Workers · MEP`, description: faq.description, jsonLd, current: 'faq', body });
}

const landing = {
  // Under 60 characters, the main query first, so search results show it whole.
  title: 'MongoDB connection pooling for Cloudflare Workers · MEP',
  description: 'The Hyperdrive-style pool for MongoDB and Mongoose on Cloudflare Workers: warm connections in Durable Objects that scale to zero. Free, MIT.',
};

function landingBody(base) {
  const html = read('site/index.html');
  const learn = (html.match(/<script type="text\/plain" id="ai-learn">([\s\S]*?)<\/script>/) || [])[1] || '';
  return html
    .replaceAll('{{LEARN_Q}}', encodeURIComponent(learn.trim().replaceAll('{{VERSION}}', pkg.version)))
    .replace('<!--CHROME-->', '')
    .replace('<!--FOOTER-->', '')
    .replaceAll('{{BASE}}', base)
    .replaceAll('{{VERSION}}', pkg.version)
    .replace(/\{\{ICON:([a-z0-9-]+)\}\}/g, (_, n) => icon(n));
}

function landingPage() {
  const path = '';
  const base = './';
  searchIndex.push({ t: 'MEP: Mongo Edge Pool', u: './', s: 'Home', x: landing.description });
  searchIndex.push({ t: 'What you get, measured: benchmarks', u: '#saves', s: 'Home', x: 'Median 7 to 9 ms per request on Cloudflare Singapore with MongoDB Atlas, 0 errors through a redeploy, 12,288 to 10 connections opened, 8.5 to 22 times more requests on time under overload with mep-server.' });
  searchIndex.push({ t: 'Cost calculator', u: '#calculator', s: 'Home', x: 'Your monthly MEP cost next to a new connection per request, a server you run, and Cloudflare Containers.' });
  searchIndex.push({ t: 'Simulator', u: '#simulator', s: 'Home', x: 'Watch the pool fill, ramp, round robin and queue as traffic grows.' });
  searchIndex.push({ t: 'Set it up with your AI', u: '#ai-setup', s: 'Home', x: 'One copyable prompt for Claude Code, Cursor, Copilot or Codex that installs and wires MEP.' });
  // The landing FAQ (site/index.html, #faq) as FAQPage data, from the same text the page shows.
  const strip = (h) => h.replace(/<[^>]+>/g, '').replace(/&amp;/g, '&').replace(/&hellip;|…/g, '…').replace(/\s+/g, ' ').trim();
  const faqSection = (read('site/index.html').match(/data-landing-faq>([\s\S]*?)<\/div>\s*<p class="faq-more"/) || [])[1] || '';
  const landingFaq = [...faqSection.matchAll(/<summary>([\s\S]*?)<\/summary><div class="a">([\s\S]*?)<\/div>/g)]
    .map(([, q, a]) => ({ question: strip(q), answerText: strip(a.replace(/\{\{BASE\}\}/g, SITE)) }));
  const jsonLd = {
    '@context': 'https://schema.org',
    '@graph': [
      ...(landingFaq.length ? [{ '@type': 'FAQPage', '@id': `${SITE}#faq`, mainEntity: answerFaq(landingFaq) }] : []),
      { '@type': 'WebSite', '@id': WEBSITE_REF['@id'], name: FULL_NAME, alternateName: ['MEP', 'Mongo Edge Pool', 'mongo-edge-pool'], url: SITE, description: landing.description, inLanguage: 'en', publisher: AUTHOR_REF, about: SOFTWARE_REF },
      AUTHOR,
      {
        '@type': ['SoftwareApplication', 'SoftwareSourceCode'],
        '@id': SOFTWARE_REF['@id'],
        name: FULL_NAME,
        alternateName: ['mongo-edge-pool', 'Mongo Edge Pool', 'MEP', 'Hyperdrive alternative for MongoDB', 'MongoDB connection pooler for Cloudflare Workers'],
        description: landing.description,
        url: SITE,
        sameAs: [REPO, 'https://www.npmjs.com/package/mongo-edge-pool'],
        applicationCategory: 'DeveloperApplication',
        applicationSubCategory: 'Database connection pooling',
        operatingSystem: 'Cloudflare Workers',
        softwareRequirements: 'Cloudflare Workers with nodejs_compat, SQLite-backed Durable Objects, the MongoDB Node.js driver',
        softwareVersion: pkg.version,
        version: pkg.version,
        dateModified: gitDate('src', 'package.json'),
        downloadUrl: 'https://www.npmjs.com/package/mongo-edge-pool',
        installUrl: `${SITE}docs/get-started/`,
        codeRepository: REPO,
        programmingLanguage: ['TypeScript', 'JavaScript'],
        runtimePlatform: 'Cloudflare Workers',
        license: 'https://opensource.org/licenses/MIT',
        isAccessibleForFree: true,
        offers: { '@type': 'Offer', price: '0', priceCurrency: 'USD' },
        keywords: pkg.keywords.join(', '),
        featureList: [
          'Warm, pooled MongoDB connections in Durable Objects',
          'Load-aware routing: fill, ramp, weighted round robin, wait queue',
          'Scale to zero: idle objects close their connection and hibernate',
          'Self-coordinating pool: pool-0 shares load and a global connection budget',
          'Every MongoDB driver method, cursors, transactions, idempotency keys',
          'Runs an existing Mongoose, Express or Hono app unchanged',
        ],
        author: AUTHOR_REF,
        publisher: AUTHOR_REF,
      },
    ],
  };
  return page({ path, base, title: landing.title, description: landing.description, jsonLd, current: 'home', body: landingBody(base), modified: gitDate('site/index.html'), extraHead: `<script src="${asset(base, 'scene.js')}" defer></script>\n` });
}

function notFoundPage() {
  const base = process.env.BASE_PATH || '/';
  const body = `<main id="main" class="wrap notfound">
  <h1 style="font-size:40px">This page doesn't exist.</h1>
  <p style="color:var(--fg-muted)">It may have moved when the docs were reorganized. Try search, or start from the docs.</p>
  <div style="display:flex;gap:10px;flex-wrap:wrap;justify-content:center"><a class="btn solid" href="${base}docs/">${icon('book-open')}Documentation</a><button type="button" class="btn" data-search-open>${icon('search')}Search</button></div>
</main>`;
  return page({ path: '404.html', base, title: `Page not found · ${FULL_NAME}`, description: landing.description, noindex: true, jsonLd: { '@context': 'https://schema.org', '@type': 'WebPage', name: 'Page not found' }, current: '', body });
}

// Old URLs (docs/<slug>.html) keep working.
const redirect = (to) => `<!doctype html><meta charset="utf-8"><title>Moved</title><link rel="canonical" href="${SITE}${to.replace(/^\.\.?\//, 'docs/')}"><meta name="robots" content="noindex"><meta http-equiv="refresh" content="0; url=${to}"><a href="${to}">This page moved.</a>\n`;

// ── llms.txt, sitemap ──────────────────────────────────────────────────────────────────────────────

function llmsTxt() {
  const src = read('llms.txt');
  if (!guides.length) return src;
  const section = `## Guides\n\n${guides.map((g) => `- [${g.h1}](${SITE}learn/${g.slug}.md): ${g.description}`).join('\n')}\n- [FAQ](${SITE}faq/): ${faq.description}\n\n`;
  return src.includes('## Optional') ? src.replace('## Optional', `${section}## Optional`) : `${src.trim()}\n\n${section}`;
}

/** Every .d.ts under dir, as paths relative to the repo, sorted. */
function listDeclarations(dir) {
  return readdirSync(dir, { withFileTypes: true, recursive: true })
    .filter((e) => e.isFile() && e.name.endsWith('.d.ts'))
    .map((e) => join(e.parentPath ?? e.path, e.name).slice(root.length + 1))
    .sort();
}

function llmsFull() {
  const readme = read('README.md').replace(/^<div align="center">[\s\S]*?<\/div>\s*---\s*/, '');
  const parts = [read('llms.txt').split('\n## ')[0].trim(), '', '---', '', '# README', '', readme.trim()];
  for (const d of docs) parts.push('', '---', '', `<!-- ${SITE}${d.path} -->`, '', d.markdown.trim());
  for (const g of guides) parts.push('', '---', '', `<!-- ${SITE}${g.path} -->`, '', g.markdown.trim());
  if (existsSync(join(root, 'content/faq.md'))) parts.push('', '---', '', `<!-- ${SITE}faq/ -->`, '', frontmatter(read('content/faq.md')).body.trim());
  // The exact API, so an assistant writes code against real signatures: the generated declarations
  // (run `npm run build` first; skipped with a warning when dist/ is missing).
  const declarations = existsSync(join(root, 'dist')) ? listDeclarations(join(root, 'dist')) : [];
  if (!declarations.length) console.warn('llms-full.txt: dist/ not built, so the API declarations are left out');
  for (const file of declarations) parts.push('', '---', '', `# API: ${file}`, '', '```ts', read(file).replace(/\n\/\/# sourceMappingURL=.*$/m, '').trim(), '```');
  return `${parts.join('\n')}\n`;
}

function sitemap() {
  // lastmod is the last commit that changed each page's source, so search engines can trust it.
  const docsDate = latest(...docs.map((d) => gitDate(d.source)));
  const guidesDate = latest(...guides.map((g) => latest(g.updated, gitDate(g.source))));
  const urls = [
    ['', latest(gitDate('site/index.html', 'site/assets'), gitDate('package.json'))],
    ['docs/', docsDate],
    ...(guides.length ? [['learn/', guidesDate]] : []),
    ...(faq.items.length ? [['faq/', gitDate('content/faq.md')]] : []),
    ...docs.map((d) => [d.path, gitDate(d.source)]),
    ...guides.map((g) => [g.path, latest(g.updated, gitDate(g.source))]),
  ];
  return `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${urls.map(([u, mod]) => `  <url><loc>${SITE}${u}</loc><lastmod>${mod}</lastmod></url>`).join('\n')}
</urlset>
`;
}

/** An Atom feed of the guides, newest change first. */
function feed() {
  const entries = guides
    .map((g) => ({ g, updated: latest(g.updated, gitDate(g.source)) }))
    .sort((a, b) => b.updated.localeCompare(a.updated));
  const x = (t) => escapeHtml(t);
  return `<?xml version="1.0" encoding="utf-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <title>MEP guides: MongoDB on Cloudflare Workers</title>
  <subtitle>Connection pooling, Durable Objects and MongoDB on Cloudflare Workers, explained.</subtitle>
  <link href="${SITE}feed.xml" rel="self"/>
  <link href="${SITE}learn/"/>
  <id>${SITE}learn/</id>
  <updated>${entries[0]?.updated ?? TODAY}T00:00:00Z</updated>
  <author><name>${AUTHOR.name}</name><uri>${AUTHOR.url}</uri></author>
${entries.map(({ g, updated }) => `  <entry>
    <title>${x(g.h1)}</title>
    <link href="${SITE}${g.path}"/>
    <id>${SITE}${g.path}</id>
    <published>${gitCreated(g.source)}T00:00:00Z</published>
    <updated>${updated}T00:00:00Z</updated>
    <summary>${x(g.description)}</summary>
  </entry>`).join('\n')}
</feed>
`;
}

/**
 * Cloudflare static-asset redirects: one permanent URL per page. A path without its trailing slash,
 * an old .html URL, and the old /guides/ paths move to the canonical URL with a 301.
 */
function redirectsFile() {
  const lines = ['/index.html / 301', '/docs /docs/ 301', '/faq /faq/ 301'];
  for (const d of docs) lines.push(`/docs/${d.slug} /docs/${d.slug}/ 301`, `/docs/${d.slug}.html /docs/${d.slug}/ 301`);
  if (guides.length) {
    lines.push('/learn /learn/ 301', '/guides /learn/ 301', '/guides/ /learn/ 301');
    for (const g of guides) lines.push(`/learn/${g.slug} /learn/${g.slug}/ 301`, `/guides/${g.slug} /learn/${g.slug}/ 301`, `/guides/${g.slug}/ /learn/${g.slug}/ 301`);
  }
  return `${lines.join('\n')}\n`;
}

/**
 * Cloudflare static-asset headers. The Markdown copies of each page name the HTML page as canonical,
 * so search engines index one URL per page while assistants can still read the Markdown.
 */
function headersFile() {
  const rules = [
    ['/*', ['X-Content-Type-Options: nosniff', 'Referrer-Policy: strict-origin-when-cross-origin']],
    ['/assets/*', ['Cache-Control: public, max-age=31536000, immutable']],
    ['/search.json', ['X-Robots-Tag: noindex']],
    ...docs.map((d) => [`/docs/${d.slug}.md`, [`Link: <${SITE}${d.path}>; rel="canonical"`]]),
    ...guides.map((g) => [`/learn/${g.slug}.md`, [`Link: <${SITE}${g.path}>; rel="canonical"`]]),
  ];
  return `${rules.map(([path, hs]) => `${path}\n${hs.map((h) => `  ${h}`).join('\n')}`).join('\n')}\n`;
}

// ── artifact fragment ──────────────────────────────────────────────────────────────────────────────

function artifactFragment() {
  return `<title>Mongo Edge Pool</title>
<meta name="claude:viewport-fit-sides" content="cover">
${FONTS}
<style>
${read('site/assets/style.css')}
</style>
${header(SITE, 'home')}
${landingBody(SITE)}
<script>${read('site/assets/scene.js')}</script>
<script>${read('site/assets/site.js')}</script>`;
}

// ── write ──────────────────────────────────────────────────────────────────────────────────────────

const artifactAt = process.argv.indexOf('--artifact');
if (artifactAt !== -1) {
  writeFileSync(process.argv[artifactAt + 1], artifactFragment());
  console.log(`artifact written to ${process.argv[artifactAt + 1]}`);
} else {
  const out = join(root, '_site');
  rmSync(out, { recursive: true, force: true });
  const write = (path, content) => {
    mkdirSync(dirname(join(out, path)), { recursive: true });
    writeFileSync(join(out, path), content);
  };
  let pages = 0;
  write('index.html', landingPage()); pages++;
  write('docs/index.html', docsIndexPage()); pages++;
  for (const d of docs) {
    write(`${d.path}index.html`, docPage(d)); pages++;
    write(`docs/${d.slug}.md`, d.markdown);
    // Old docs/<slug>.html URLs: a 301 in _redirects on Cloudflare; this page on a mirror.
    if (MIRROR) write(`docs/${d.slug}.html`, redirect(`./${d.slug}/`));
  }
  if (guides.length) {
    write('learn/index.html', learnIndexPage()); pages++;
    for (const g of guides) {
      write(`${g.path}index.html`, guidePage(g)); pages++;
      write(`learn/${g.slug}.md`, g.markdown);
    }
  }
  if (faq.items.length) { write('faq/index.html', faqPage()); pages++; }
  write('404.html', notFoundPage());
  write('search.json', JSON.stringify(searchIndex));
  write('llms.txt', llmsTxt());
  write('llms-full.txt', llmsFull());
  write('sitemap.xml', sitemap());
  write('feed.xml', feed());
  write('_redirects', redirectsFile());
  write('_headers', headersFile());
  write(`${INDEXNOW_KEY}.txt`, INDEXNOW_KEY);
  // Every crawler may read everything, search engines and AI assistants alike. A mirror points
  // crawlers at the canonical site instead.
  write('robots.txt', MIRROR ? `User-agent: *\nAllow: /\n\nSitemap: ${SITE}sitemap.xml\n` : `# MEP: Mongo Edge Pool. Search engines and AI assistants are welcome.\n# Plain-text docs for assistants: ${SITE}llms.txt and ${SITE}llms-full.txt\nUser-agent: *\nAllow: /\n\nSitemap: ${SITE}sitemap.xml\n`);
  write('.nojekyll', '');
  copyFileSync(join(root, 'site/favicon.svg'), join(out, 'favicon.svg'));
  copyFileSync(join(root, 'site/apple-touch-icon.png'), join(out, 'apple-touch-icon.png'));
  mkdirSync(join(out, 'assets'), { recursive: true });
  for (const file of readdirSync(join(root, 'site/assets'))) copyFileSync(join(root, 'site/assets', file), join(out, 'assets', file));
  console.log(`site written to ${out}: ${pages} pages, ${searchIndex.length} search entries`);
}

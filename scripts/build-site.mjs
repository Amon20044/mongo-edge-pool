// Builds the documentation site for GitHub Pages into _site/.
//
//   node scripts/build-site.mjs                    the site
//   node scripts/build-site.mjs --artifact <file>  the landing page as one self-contained HTML fragment
//
// Sources: site/index.html (landing page), site/assets/style.css, site/icons/*.svg (Lucide, ISC),
// docs/*.md (docs pages), README.md and llms.txt. Every page is static HTML with no runtime
// dependencies besides Google Fonts.

import { readFileSync, writeFileSync, mkdirSync, readdirSync, rmSync, copyFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Marked } from 'marked';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (path) => readFileSync(join(root, path), 'utf8');
const SITE = 'https://amon20044.github.io/mongo-edge-pool/';
const REPO = 'https://github.com/Amon20044/mongo-edge-pool';
const NAME = 'mongo-edge-pool';

const DOC_ORDER = ['architecture', 'sizing-and-cost', 'frameworks', 'operations', 'admission'];

const escapeHtml = (text) => String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const slugify = (text) => text.toLowerCase().replace(/<[^>]+>/g, '').replace(/&[a-z]+;/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

// ── shared pieces ──────────────────────────────────────────────────────────────────────────────────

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

const icon = (name) => `<svg class="ic" aria-hidden="true"><use href="#i-${name}"/></svg>`;

function chrome(base, current) {
  const link = (href, label, key, cls = '') =>
    `<a href="${href}"${cls ? ` class="${cls}"` : ''}${current === key ? ' aria-current="page"' : ''}>${label}</a>`;
  return `<svg width="0" height="0" style="position:absolute" aria-hidden="true" focusable="false"><defs>${sprite}</defs></svg>
<a class="skip" href="#content">Skip to content</a>
<div class="topbar">
  <div class="wrap">
    <a class="brand" href="${base}"><span class="mark">${icon('boxes')}</span>${NAME}</a>
    <span class="spacer"></span>
    <nav aria-label="Site">
      ${link(`${base}docs/architecture.html`, 'Docs', 'docs', 'hide-sm')}
      ${link(`${base}#get-started`, 'Get started', 'start', 'hide-sm')}
      ${link(`${base}llms.txt`, 'llms.txt', 'llms', 'hide-sm')}
      <a href="${REPO}">${icon('code')}GitHub</a>
    </nav>
  </div>
</div>`;
}

const footer = `<footer><div class="wrap"><span>${NAME} is released under the MIT license. Works with the <code>mongodb</code> driver, Mongoose, Hono and Express.</span><a href="${REPO}">github.com/Amon20044/mongo-edge-pool</a></div></footer>`;

const fonts = `<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700;800&family=JetBrains+Mono:wght@400;500;600;700&display=swap">`;

function head({ title, description, path, base, type = 'website', jsonLd, markdown }) {
  const url = SITE + path;
  const image = `${SITE}assets/og.png`;
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<meta name="description" content="${escapeHtml(description)}">
<link rel="canonical" href="${url}">
<link rel="icon" href="${base}favicon.svg" type="image/svg+xml">
<meta name="theme-color" content="#f6821f">
<meta property="og:type" content="${type}">
<meta property="og:site_name" content="${NAME}">
<meta property="og:title" content="${escapeHtml(title)}">
<meta property="og:description" content="${escapeHtml(description)}">
<meta property="og:url" content="${url}">
<meta property="og:image" content="${image}">
<meta property="og:image:width" content="1200">
<meta property="og:image:height" content="630">
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:title" content="${escapeHtml(title)}">
<meta name="twitter:description" content="${escapeHtml(description)}">
<meta name="twitter:image" content="${image}">
${markdown ? `<link rel="alternate" type="text/markdown" href="${markdown}">\n` : ''}<link rel="alternate" type="text/plain" title="llms.txt" href="${base}llms.txt">
${fonts}
<link rel="stylesheet" href="${base}assets/style.css">
<script type="application/ld+json">${JSON.stringify(jsonLd)}</script>
</head>
<body>`;
}

// ── markdown ───────────────────────────────────────────────────────────────────────────────────────

function rewriteHref(href) {
  if (/^[a-z0-9-]+\.md(#.*)?$/.test(href)) return href.replace(/\.md/, '.html');
  if (href === '../README.md#quick-start') return '../#get-started';
  if (href.startsWith('../README.md')) return `${REPO}#readme`;
  if (href.startsWith('../examples/')) return `${REPO}/tree/main/${href.slice(3)}`;
  return href;
}

const marked = new Marked({
  gfm: true,
  renderer: {
    heading({ tokens, depth }) {
      const html = this.parser.parseInline(tokens);
      if (depth === 1) return `<h1>${html}</h1>\n`;
      const id = slugify(html);
      return `<h${depth} id="${id}">${html}<a class="h-anchor" href="#${id}" aria-label="Link to this section">#</a></h${depth}>\n`;
    },
    link({ href, title, tokens }) {
      const text = this.parser.parseInline(tokens);
      const target = rewriteHref(href);
      const external = /^https?:/.test(target) && !target.startsWith(SITE);
      return `<a href="${escapeHtml(target)}"${title ? ` title="${escapeHtml(title)}"` : ''}${external ? ' rel="noopener"' : ''}>${text}</a>`;
    },
  },
});

function docMeta(markdown) {
  const title = markdown.match(/^# (.+)$/m)[1].trim();
  const body = markdown.replace(/^# .+$/m, '').trim();
  const firstParagraph = body.split(/\n\s*\n/)[0].replace(/\s*\n\s*/g, ' ');
  const description = firstParagraph.replace(/\[([^\]]+)\]\([^)]+\)/g, '$1').replace(/[`*]/g, '');
  return { title, description };
}

// ── pages ──────────────────────────────────────────────────────────────────────────────────────────

const docs = DOC_ORDER.map((slug) => {
  const markdown = read(`docs/${slug}.md`);
  return { slug, markdown, ...docMeta(markdown) };
});

const landing = {
  title: `${NAME}: MongoDB connection pooling for Cloudflare Workers`,
  description:
    'Use MongoDB from Cloudflare Workers with warm, pooled connections. A scale-to-zero pool of Durable Objects with progressive overflow, safe backpressure and Server-Timing. Zero dependencies, MIT license.',
};

function landingBody(base) {
  return read('site/index.html')
    .replace('<!--CHROME-->', chrome(base, 'home'))
    .replace('<main class="wrap">', '<main class="wrap" id="content">')
    .replaceAll('{{BASE}}', base)
    .replace(/<footer>[\s\S]*?<\/footer>/, footer);
}

function docPage(doc) {
  const base = '../';
  const nav = [`<a href="../">Overview</a>`, ...docs.map((d) => `<a href="${d.slug}.html"${d.slug === doc.slug ? ' aria-current="page"' : ''}>${escapeHtml(d.title)}</a>`)].join('\n    ');
  const index = docs.indexOf(doc);
  const prev = docs[index - 1];
  const next = docs[index + 1];
  const jsonLd = {
    '@context': 'https://schema.org',
    '@graph': [
      { '@type': 'TechArticle', headline: doc.title, description: doc.description, url: `${SITE}docs/${doc.slug}.html`, inLanguage: 'en', isPartOf: { '@type': 'WebSite', name: NAME, url: SITE } },
      {
        '@type': 'BreadcrumbList',
        itemListElement: [
          { '@type': 'ListItem', position: 1, name: NAME, item: SITE },
          { '@type': 'ListItem', position: 2, name: doc.title, item: `${SITE}docs/${doc.slug}.html` },
        ],
      },
    ],
  };
  return `${head({ title: `${doc.title} · ${NAME}`, description: doc.description, path: `docs/${doc.slug}.html`, base, type: 'article', jsonLd, markdown: `${doc.slug}.md` })}
${chrome(base, 'docs')}
<main id="content" class="wrap docs">
  <nav class="side" aria-label="Documentation">
    <span class="label">Documentation</span>
    ${nav}
  </nav>
  <article class="prose">
${marked.parse(doc.markdown)}
    <div class="page-foot">
      <span>${prev ? `<a href="${prev.slug}.html">← ${escapeHtml(prev.title)}</a>` : '<a href="../">← Overview</a>'}</span>
      <span>${next ? `<a href="${next.slug}.html">${escapeHtml(next.title)} →</a>` : ''}</span>
    </div>
    <div class="page-foot">
      <a href="${REPO}/edit/main/docs/${doc.slug}.md">${icon('file-code')}Edit this page on GitHub</a>
      <a href="${doc.slug}.md">View as Markdown</a>
    </div>
  </article>
</main>
${footer}
</body>
</html>
`;
}

function landingPage() {
  const base = './';
  const pkg = JSON.parse(read('package.json'));
  const jsonLd = {
    '@context': 'https://schema.org',
    '@graph': [
      {
        '@type': 'SoftwareSourceCode',
        name: NAME,
        description: landing.description,
        url: SITE,
        codeRepository: REPO,
        programmingLanguage: ['JavaScript', 'TypeScript'],
        runtimePlatform: 'Cloudflare Workers',
        license: 'https://opensource.org/licenses/MIT',
        version: pkg.version,
        keywords: pkg.keywords.join(', '),
      },
      { '@type': 'WebSite', name: NAME, url: SITE, description: landing.description },
    ],
  };
  return `${head({ ...landing, path: '', base, jsonLd })}
${landingBody(base)}
</body>
</html>
`;
}

function notFoundPage() {
  const base = SITE;
  return `${head({ title: `Page not found · ${NAME}`, description: landing.description, path: '404.html', base, jsonLd: { '@context': 'https://schema.org', '@type': 'WebPage', name: 'Page not found' } }).replace('<meta name="description"', '<meta name="robots" content="noindex">\n<meta name="description"')}
${chrome(base, '')}
<main id="content" class="wrap notfound">
  <h1>Page not found</h1>
  <p class="lead">This page does not exist. It may have moved when the documentation was reorganized.</p>
  <a class="btn primary" href="${base}">${icon('arrow-right')}Go to the overview</a>
</main>
${footer}
</body>
</html>
`;
}

function llmsFull() {
  const readme = read('README.md').replace(/^<div align="center">[\s\S]*?<\/div>\s*---\s*/, '');
  const parts = [read('llms.txt').split('\n## ')[0].trim(), '', '---', '', '# README', '', readme.trim()];
  for (const doc of docs) parts.push('', '---', '', `<!-- ${SITE}docs/${doc.slug}.html -->`, '', doc.markdown.trim());
  return `${parts.join('\n')}\n`;
}

function sitemap() {
  const today = new Date().toISOString().slice(0, 10);
  const urls = ['', ...docs.map((d) => `docs/${d.slug}.html`)];
  return `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${urls.map((u) => `  <url><loc>${SITE}${u}</loc><lastmod>${today}</lastmod></url>`).join('\n')}
</urlset>
`;
}

// ── artifact fragment ──────────────────────────────────────────────────────────────────────────────

function artifactFragment() {
  return `<title>Mongo Edge Pool</title>
<meta name="claude:viewport-fit-sides" content="cover">
${fonts}
<style>
${read('site/assets/style.css')}
</style>
${landingBody(SITE)}`;
}

// ── write ──────────────────────────────────────────────────────────────────────────────────────────

const artifactAt = process.argv.indexOf('--artifact');
if (artifactAt !== -1) {
  writeFileSync(process.argv[artifactAt + 1], artifactFragment());
  console.log(`artifact written to ${process.argv[artifactAt + 1]}`);
} else {
  const out = join(root, '_site');
  rmSync(out, { recursive: true, force: true });
  mkdirSync(join(out, 'docs'), { recursive: true });
  mkdirSync(join(out, 'assets'), { recursive: true });
  const write = (path, content) => writeFileSync(join(out, path), content);
  write('index.html', landingPage());
  for (const doc of docs) {
    write(`docs/${doc.slug}.html`, docPage(doc));
    write(`docs/${doc.slug}.md`, doc.markdown);
  }
  write('404.html', notFoundPage());
  write('llms.txt', read('llms.txt'));
  write('llms-full.txt', llmsFull());
  write('sitemap.xml', sitemap());
  write('robots.txt', `User-agent: *\nAllow: /\n\nSitemap: ${SITE}sitemap.xml\n`);
  write('.nojekyll', '');
  copyFileSync(join(root, 'site/favicon.svg'), join(out, 'favicon.svg'));
  copyFileSync(join(root, 'site/assets/style.css'), join(out, 'assets/style.css'));
  if (existsSync(join(root, 'site/assets/og.png'))) copyFileSync(join(root, 'site/assets/og.png'), join(out, 'assets/og.png'));
  console.log(`site written to ${out}: ${2 + docs.length * 2} pages, llms.txt, llms-full.txt, sitemap.xml`);
}

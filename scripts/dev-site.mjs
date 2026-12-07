// Local preview with live reload: `npm run site:dev`, then open http://localhost:4321
// Rebuilds _site/ whenever site/, docs/, content/, README.md, llms.txt or the build script changes,
// and tells open pages to reload over Server-Sent Events. No dependencies.
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { watch, existsSync, statSync, createReadStream, readFileSync } from 'node:fs';
import { join, extname, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const out = join(root, '_site');
const port = Number(process.env.PORT) || 4321;
const types = { '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.js': 'text/javascript', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.txt': 'text/plain; charset=utf-8', '.md': 'text/markdown; charset=utf-8', '.xml': 'application/xml', '.ico': 'image/x-icon', '.woff2': 'font/woff2' };
const clients = new Set();
const reloadTag = `<script>new EventSource('/__reload').onmessage=()=>location.reload()</script>`;

let building = false;
let again = false;
function build() {
  if (building) { again = true; return; }
  building = true;
  const t = Date.now();
  const p = spawn(process.execPath, [join(root, 'scripts/build-site.mjs')], { cwd: root, stdio: ['ignore', 'ignore', 'inherit'] });
  p.on('exit', (code) => {
    building = false;
    console.log(code === 0 ? `built in ${Date.now() - t} ms, reloading ${clients.size} page(s)` : `build failed (exit ${code})`);
    if (code === 0) for (const res of clients) res.write('data: reload\n\n');
    if (again) { again = false; build(); }
  });
}

let timer;
const onChange = (_e, file) => {
  if (file && /(^|\/)(\.|_site|node_modules)/.test(file)) return;
  clearTimeout(timer);
  timer = setTimeout(build, 120);
};
for (const p of ['site', 'docs', 'content', 'scripts', 'README.md', 'llms.txt', 'CHANGELOG.md']) {
  const full = join(root, p);
  if (existsSync(full)) watch(full, { recursive: true }, onChange);
}

createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname === '/__reload') {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
    res.write(': ok\n\n');
    clients.add(res);
    req.on('close', () => clients.delete(res));
    return;
  }
  let file = join(out, decodeURIComponent(url.pathname));
  if (!file.startsWith(out)) { res.writeHead(403).end(); return; }
  if (existsSync(file) && statSync(file).isDirectory()) file = join(file, 'index.html');
  else if (!existsSync(file) && existsSync(`${file}.html`)) file = `${file}.html`;
  let status = 200;
  if (!existsSync(file)) { status = 404; file = join(out, '404.html'); }
  if (!existsSync(file)) { res.writeHead(404).end('not built yet'); return; }
  const type = types[extname(file)] || 'application/octet-stream';
  res.setHeader('cache-control', 'no-store');
  if (type.startsWith('text/html') && !url.searchParams.has('static')) {
    res.writeHead(status, { 'content-type': type }).end(readFileSync(file, 'utf8').replace('</body>', `${reloadTag}</body>`));
  } else {
    res.writeHead(status, { 'content-type': type });
    createReadStream(file).pipe(res);
  }
}).listen(port, '127.0.0.1', () => {
  console.log(`MEP site: http://localhost:${port}  (watching for changes)`);
  build();
});

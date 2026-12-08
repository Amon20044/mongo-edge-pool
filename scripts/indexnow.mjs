// Tells IndexNow search engines (Bing, Yandex, Seznam, Naver, ...) that the site's pages changed,
// so they recrawl them without waiting. Run after a deploy of the site:
//
//   npm run site && <deploy> && npm run indexnow            every URL in _site/sitemap.xml
//   node scripts/indexnow.mjs /learn/foo/ /docs/bar/         only these paths
//   node scripts/indexnow.mjs --dry-run                      print what would be sent
//
// The key file (<key>.txt at the site root) is written by build-site.mjs and must be live first.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const root = join(import.meta.dirname, '..', '_site');
const SITE = 'https://mep.heyamon.com/';
const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run');
const paths = args.filter((a) => !a.startsWith('--'));

const keyFile = readdirSync(root).find((f) => /^[0-9a-f]{32}\.txt$/.test(f));
if (!keyFile) throw new Error('No IndexNow key file in _site/. Run `npm run site` first.');
const key = readFileSync(join(root, keyFile), 'utf8').trim();

const urlList = paths.length
  ? paths.map((p) => new URL(p.replace(/^\//, ''), SITE).href)
  : [...readFileSync(join(root, 'sitemap.xml'), 'utf8').matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]);

const body = { host: new URL(SITE).host, key, keyLocation: `${SITE}${keyFile}`, urlList };
if (dryRun) {
  console.log(JSON.stringify(body, null, 2));
} else {
  const live = await fetch(body.keyLocation);
  if (!live.ok || (await live.text()).trim() !== key) throw new Error(`${body.keyLocation} is not live yet; deploy the site first.`);
  const res = await fetch('https://api.indexnow.org/indexnow', {
    method: 'POST',
    headers: { 'content-type': 'application/json; charset=utf-8' },
    body: JSON.stringify(body),
  });
  // 200 = accepted, 202 = accepted while the key is being verified.
  console.log(`IndexNow: ${res.status} ${res.statusText} for ${urlList.length} URLs`);
  if (res.status >= 300) process.exitCode = 1;
}

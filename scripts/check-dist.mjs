// Fails the build if anything that looks like private deck data ended up in dist/.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

const banned = /\.(db|sqlite|apkg|colpkg|anki2|anki21b?)$/i;
const bad = [];
(function walk(dir) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p);
    else if (banned.test(name) || /(^|\/)cards\//.test(p.slice('dist/'.length))) bad.push(p);
  }
})('dist');
if (bad.length) {
  console.error('Refusing to ship deck data in dist/:\n' + bad.join('\n'));
  process.exit(1);
}
// GitHub Pages sends no custom HTTP headers, so the meta tag in index.html is
// the only Content-Security-Policy mechanism. Fail the build if Vite ever
// drops it from the built output.
if (!readFileSync('dist/index.html', 'utf8').includes('http-equiv="Content-Security-Policy"')) {
  console.error('Refusing to ship dist/index.html without a Content-Security-Policy meta tag.');
  process.exit(1);
}
const manifestPath = 'dist/manifest.webmanifest';
if (!existsSync(manifestPath)) {
  console.error('Refusing to ship without a generated PWA manifest.');
  process.exit(1);
}
const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
if (!manifest.id || !manifest.scope || !manifest.start_url || !Array.isArray(manifest.categories)) {
  console.error('PWA manifest is missing its id, scope, start_url, or categories.');
  process.exit(1);
}
if (manifest.theme_color !== '#f6f7f9') {
  console.error('PWA manifest theme_color does not match the light app theme.');
  process.exit(1);
}
if (!manifest.icons?.some((icon) => icon.sizes === '1024x1024')) {
  console.error('PWA manifest is missing the 1024px app icon.');
  process.exit(1);
}
if (!existsSync('dist/icon-1024.png') || !existsSync('dist/sw.js')) {
  console.error('PWA build is missing the 1024px icon or service worker.');
  process.exit(1);
}
for (const name of [
  'apple-splash-750x1334.png',
  'apple-splash-1080x2340.png',
  'apple-splash-1170x2532.png',
  'apple-splash-1179x2556.png',
  'apple-splash-1206x2622.png',
  'apple-splash-1284x2778.png',
  'apple-splash-1290x2796.png',
  'apple-splash-1320x2868.png',
]) {
  if (!existsSync(`dist/${name}`)) {
    console.error(`PWA build is missing startup image ${name}.`);
    process.exit(1);
  }
}
const sw = readFileSync('dist/sw.js', 'utf8');
if (!sw.includes('index.html')) {
  console.error('Service worker does not contain the offline app-shell fallback.');
  process.exit(1);
}
console.log('dist check passed: no deck data files; PWA manifest, icons, startup images, and service worker verified.');

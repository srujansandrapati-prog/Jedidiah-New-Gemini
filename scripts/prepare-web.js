import fs from 'node:fs';
import path from 'node:path';

const OUT = 'www';
const INCLUDE = ['index.html', 'manifest.webmanifest', 'sw.js', 'icons', 'css', 'js', 'vendor', 'models'];

fs.rmSync(OUT, { recursive: true, force: true });
fs.mkdirSync(OUT, { recursive: true });

for (const item of INCLUDE) {
  if (!fs.existsSync(item)) continue;
  fs.cpSync(item, path.join(OUT, item), { recursive: true });
}

console.log('[prepare-web] built www/ cleanly');

import fs from 'node:fs';
import path from 'node:path';
import { build } from 'esbuild';

const DIRECT_COPIES = [
  [['node_modules/chart.js/dist/chart.umd.min.js', 'node_modules/chart.js/dist/chart.umd.js'], 'vendor/chart.js/chart.umd.min.js'],
  [['node_modules/jszip/dist/jszip.min.js'], 'vendor/jszip/jszip.min.js'],
  [['node_modules/mathjax/es5/tex-svg.js'], 'vendor/mathjax-tex-svg/tex-svg.js'],
  [['node_modules/pdfjs-dist/build/pdf.min.mjs'], 'vendor/pdfjs/pdf.min.mjs'],
  [['node_modules/pdfjs-dist/build/pdf.worker.min.mjs'], 'vendor/pdfjs/pdf.worker.min.mjs']
];

function copyFirstAvailable(candidates, dest) {
  const src = candidates.find((p) => fs.existsSync(p));
  if (!src) {
    console.warn(`[vendor-fetch] missing ${candidates.join(' or ')} (skipping)`);
    return false;
  }
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(src, dest);
  console.log(`[vendor-fetch] copied ${src} -> ${dest}`);
  return true;
}

function copyTransformersDist() {
  const distDir = 'node_modules/@huggingface/transformers/dist';
  const outDir = 'vendor/transformers';
  if (!fs.existsSync(distDir)) {
    console.warn(`[vendor-fetch] missing ${distDir} (skipping)`);
    return;
  }

  fs.mkdirSync(outDir, { recursive: true });
  const files = fs.readdirSync(distDir);
  let copied = 0;

  for (const file of files) {
    if (
      file === 'transformers.min.js' ||
      file === 'transformers.web.min.js' ||
      file.startsWith('ort-wasm')
    ) {
      fs.copyFileSync(path.join(distDir, file), path.join(outDir, file));
      copied++;
    }
  }

  const primary = path.join(outDir, 'transformers.min.js');
  const webFallback = path.join(outDir, 'transformers.web.min.js');
  if (!fs.existsSync(primary) && fs.existsSync(webFallback)) {
    fs.copyFileSync(webFallback, primary);
  }

  console.log(`[vendor-fetch] copied ${copied} Transformers.js / ONNX assets -> ${outDir}`);
}

async function bundleFirebaseESM() {
  const outDir = 'vendor/firebase';
  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(outDir, { recursive: true });

  await build({
    entryPoints: {
      'firebase-app': 'firebase/app',
      'firebase-auth': 'firebase/auth',
      'firebase-firestore': 'firebase/firestore'
    },
    bundle: true,
    splitting: true,
    format: 'esm',
    platform: 'browser',
    target: ['es2020'],
    minify: true,
    outdir: outDir
  });

  console.log(`[vendor-fetch] bundled Firebase modular ESM -> ${outDir}`);
}

async function main() {
  for (const [candidates, dest] of DIRECT_COPIES) {
    copyFirstAvailable(candidates, dest);
  }
  copyTransformersDist();
  try {
    await bundleFirebaseESM();
  } catch (err) {
    console.error('[vendor-fetch] Firebase ESM bundling failed:', err.message);
    process.exit(1);
  }
}

main();

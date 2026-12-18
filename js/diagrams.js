import { db } from './core/db.js';
import { bus } from './core/bus.js';

const urlCache = new Map();
let jsZipLoader = null;
let pdfJsLoader = null;

export function diagramRecordId(examId, key) {
  return `${examId}::${String(key).trim()}`;
}

export function cleanDiagramKey(filename = '') {
  const base = String(filename).split('/').pop() || '';
  return base.replace(/\.[^.]+$/, '').trim();
}

export async function compressToWebP(source, { quality = 0.84, maxWidth = 1400 } = {}) {
  let canvas;
  if (source instanceof HTMLCanvasElement) {
    canvas = source;
  } else {
    const bitmap = await createImageBitmap(source);
    const scale = bitmap.width > maxWidth ? maxWidth / bitmap.width : 1;
    canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    canvas.getContext('2d').drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    bitmap.close?.();
  }

  return new Promise((resolve) => {
    canvas.toBlob(
      (blob) => {
        if (blob) return resolve(blob);
        canvas.toBlob((fallback) => resolve(fallback), 'image/png');
      },
      'image/webp',
      quality
    );
  });
}

export async function putDiagram(examId, key, blob, meta = {}) {
  const cleanKey = String(key).trim();
  const id = diagramRecordId(examId, cleanKey);

  if (urlCache.has(id)) {
    URL.revokeObjectURL(urlCache.get(id));
    urlCache.delete(id);
  }

  const webpBlob = blob.type === 'image/webp' ? blob : await compressToWebP(blob);
  const record = {
    id,
    examId,
    key: cleanKey,
    mime: webpBlob.type || 'image/webp',
    size: webpBlob.size,
    coordinates: meta.coordinates || null,
    page: meta.page || null,
    blob: webpBlob
  };

  await db.put('diagrams', record);
  bus.emit('diagrams:changed', { examId, key: cleanKey });
  return record;
}

export async function getDiagram(examId, key) {
  return db.get('diagrams', diagramRecordId(examId, key));
}

export async function getDiagramUrl(examId, key) {
  const id = diagramRecordId(examId, key);
  if (urlCache.has(id)) return urlCache.get(id);

  const rec = await db.get('diagrams', id);
  if (!rec?.blob) return null;

  const url = URL.createObjectURL(rec.blob);
  urlCache.set(id, url);
  return url;
}

export async function listExamDiagrams(examId) {
  const rows = await db.getByIndex('diagrams', 'examId', examId);
  return rows.sort((a, b) => a.key.localeCompare(b.key, undefined, { numeric: true }));
}

export async function deleteDiagram(examId, key) {
  const id = diagramRecordId(examId, key);
  if (urlCache.has(id)) {
    URL.revokeObjectURL(urlCache.get(id));
    urlCache.delete(id);
  }
  await db.hardDelete('diagrams', id);
  bus.emit('diagrams:changed', { examId, deletedKey: key });
}

export async function deleteAllExamDiagrams(examId) {
  const rows = await listExamDiagrams(examId);
  for (const r of rows) await deleteDiagram(examId, r.key);
}

export function revokeExamDiagramUrls(examId) {
  const prefix = `${examId}::`;
  for (const [id, url] of urlCache.entries()) {
    if (id.startsWith(prefix)) {
      URL.revokeObjectURL(url);
      urlCache.delete(id);
    }
  }
}

async function ensureJSZip() {
  if (window.JSZip) return window.JSZip;
  if (!jsZipLoader) {
    jsZipLoader = new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = './vendor/jszip/jszip.min.js';
      s.onload = () => (window.JSZip ? resolve(window.JSZip) : reject(new Error('JSZip failed to initialize')));
      s.onerror = () => reject(new Error('JSZip not found in ./vendor/jszip/. Run npm run vendor.'));
      document.head.appendChild(s);
    });
  }
  return jsZipLoader;
}

async function ensurePdfJs() {
  if (pdfJsLoader) return pdfJsLoader;
  pdfJsLoader = import('../vendor/pdfjs/pdf.min.mjs').then((mod) => {
    mod.GlobalWorkerOptions.workerSrc = './vendor/pdfjs/pdf.worker.min.mjs';
    return mod;
  });
  return pdfJsLoader;
}

export async function importDiagramImages(examId, fileList) {
  const files = Array.from(fileList || []).filter((f) => f.type.startsWith('image/'));
  let count = 0;
  for (const file of files) {
    const key = cleanDiagramKey(file.name);
    if (!key) continue;
    await putDiagram(examId, key, file);
    count++;
  }
  return { count };
}

export async function importDiagramsFromZip(examId, zipFile) {
  const JSZip = await ensureJSZip();
  const zip = await JSZip.loadAsync(zipFile);

  let coordsMap = {};
  const coordsEntry = Object.values(zip.files).find((f) => !f.dir && /coordinates\.json$/i.test(f.name));
  if (coordsEntry) {
    try {
      const parsed = JSON.parse(await coordsEntry.async('text'));
      if (Array.isArray(parsed)) {
        for (const item of parsed) if (item?.key) coordsMap[item.key] = item;
      } else if (parsed && typeof parsed === 'object') {
        coordsMap = parsed;
      }
    } catch {}
  }

  let count = 0;
  for (const entry of Object.values(zip.files)) {
    if (entry.dir) continue;
    if (!/\.(png|jpe?g|webp|gif)$/i.test(entry.name)) continue;
    if (entry.name.includes('__MACOSX')) continue;

    const key = cleanDiagramKey(entry.name);
    if (!key) continue;
    const blob = await entry.async('blob');
    const meta = coordsMap[key] || {};
    await putDiagram(examId, key, blob, { coordinates: meta, page: meta.page || null });
    count++;
  }
  return { count };
}

function normalizeCropRect(entry) {
  if (Array.isArray(entry.box_2d) && entry.box_2d.length === 4) {
    const [ymin, xmin, ymax, xmax] = entry.box_2d.map(Number);
    const div = Math.max(ymin, xmin, ymax, xmax) > 1.5 ? 1000 : 1;
    return {
      x: Math.max(0, xmin / div),
      y: Math.max(0, ymin / div),
      w: Math.max(0.01, (xmax - xmin) / div),
      h: Math.max(0.01, (ymax - ymin) / div)
    };
  }

  if (Number.isFinite(entry.x1) && Number.isFinite(entry.x2)) {
    const div = Math.max(entry.x1, entry.y1, entry.x2, entry.y2) > 1.5 ? 1000 : 1;
    return {
      x: Math.max(0, entry.x1 / div),
      y: Math.max(0, entry.y1 / div),
      w: Math.max(0.01, (entry.x2 - entry.x1) / div),
      h: Math.max(0.01, (entry.y2 - entry.y1) / div)
    };
  }

  const x = Number(entry.x ?? 0);
  const y = Number(entry.y ?? 0);
  const w = Number(entry.w ?? entry.width ?? 0.5);
  const h = Number(entry.h ?? entry.height ?? 0.3);
  const div = Math.max(x, y, w, h) > 1.5 ? (Math.max(x, y, w, h) > 100 ? 1000 : 100) : 1;
  return { x: x / div, y: y / div, w: w / div, h: h / div };
}

export async function autoCropFromPdf(examId, pdfFile, coordinatesInput, { scale = 2.0, onProgress = null } = {}) {
  const list = Array.isArray(coordinatesInput)
    ? coordinatesInput
    : Array.isArray(coordinatesInput?.diagrams)
    ? coordinatesInput.diagrams
    : [];

  if (!list.length) {
    throw new Error('coordinates.json must be an array of { key, page, box_2d | x,y,w,h } entries.');
  }

  const pdfjs = await ensurePdfJs();
  const data = await pdfFile.arrayBuffer();
  const pdfDoc = await pdfjs.getDocument({ data }).promise;

  const byPage = new Map();
  for (const item of list) {
    const pageNum = Math.max(1, Math.min(pdfDoc.numPages, Number(item.page) || 1));
    if (!byPage.has(pageNum)) byPage.set(pageNum, []);
    byPage.get(pageNum).push(item);
  }

  let cropped = 0;
  for (const [pageNum, entries] of byPage.entries()) {
    const page = await pdfDoc.getPage(pageNum);
    const viewport = page.getViewport({ scale });

    const pageCanvas = document.createElement('canvas');
    pageCanvas.width = Math.round(viewport.width);
    pageCanvas.height = Math.round(viewport.height);
    await page.render({ canvasContext: pageCanvas.getContext('2d'), viewport }).promise;

    for (const item of entries) {
      const key = String(item.key || '').trim();
      if (!key) continue;
      const rect = normalizeCropRect(item);

      const sx = Math.max(0, Math.floor(rect.x * pageCanvas.width));
      const sy = Math.max(0, Math.floor(rect.y * pageCanvas.height));
      const sw = Math.max(16, Math.min(pageCanvas.width - sx, Math.ceil(rect.w * pageCanvas.width)));
      const sh = Math.max(16, Math.min(pageCanvas.height - sy, Math.ceil(rect.h * pageCanvas.height)));

      const cropCanvas = document.createElement('canvas');
      cropCanvas.width = sw;
      cropCanvas.height = sh;
      cropCanvas.getContext('2d').drawImage(pageCanvas, sx, sy, sw, sh, 0, 0, sw, sh);

      const webpBlob = await compressToWebP(cropCanvas);
      await putDiagram(examId, key, webpBlob, { page: pageNum, coordinates: item });
      cropped++;
      if (onProgress) onProgress(cropped, list.length, key);
    }
  }
  return { count: cropped };
}

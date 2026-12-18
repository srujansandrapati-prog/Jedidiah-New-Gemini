import { db } from './core/db.js';
import { bus } from './core/bus.js';
import { todayISO } from './core/util.js';
import { platform } from './platform.js';

const BACKUP_FORMAT_VERSION = 1;
const SKIP_BY_DEFAULT = new Set(['embeddings']);

let jsZipLoader = null;

async function ensureJSZip() {
  if (window.JSZip) return window.JSZip;
  if (!jsZipLoader) {
    jsZipLoader = new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = './vendor/jszip/jszip.min.js';
      s.onload = () => (window.JSZip ? resolve(window.JSZip) : reject(new Error('JSZip failed to load')));
      s.onerror = () => reject(new Error('JSZip not found in ./vendor/jszip/. Run npm run vendor.'));
      document.head.appendChild(s);
    });
  }
  return jsZipLoader;
}

function safeFilename(raw = '') {
  return String(raw).replace(/[^a-zA-Z0-9._-]+/g, '_').slice(0, 120) || 'file';
}

function extFromMime(mime = '') {
  const map = {
    'image/webp': 'webp',
    'image/png': 'png',
    'image/jpeg': 'jpg',
    'image/gif': 'gif',
    'audio/mpeg': 'mp3',
    'audio/mp4': 'm4a',
    'audio/ogg': 'ogg',
    'audio/wav': 'wav',
    'audio/webm': 'webm',
    'video/mp4': 'mp4',
    'video/webm': 'webm',
    'application/pdf': 'pdf'
  };
  return map[mime] || (mime.split('/')[1]?.replace(/[^a-z0-9]/gi, '') || 'bin');
}

async function resolveMediaBlob(rec) {
  if (rec.blob instanceof Blob) return rec.blob;
  if (rec.nativePath) {
    try {
      const url = await platform.media.getUrl(rec.id);
      if (url) {
        const res = await fetch(url);
        if (res.ok) return await res.blob();
      }
    } catch {
      return null;
    }
  }
  return null;
}

export async function exportBackupZip({
  includeMedia = true,
  includeDiagrams = true,
  includeEmbeddings = false,
  onProgress = null
} = {}) {
  const JSZip = await ensureJSZip();
  const zip = new JSZip();
  const stores = db.listStores();
  const storeCounts = {};

  let step = 0;
  for (const storeName of stores) {
    step++;
    onProgress?.(step, stores.length + 1, `Packing ${storeName}...`);

    if (!includeEmbeddings && SKIP_BY_DEFAULT.has(storeName)) continue;
    if (!includeMedia && storeName === 'media') continue;
    if (!includeDiagrams && storeName === 'diagrams') continue;

    const rows = await db.getAll(storeName, { includeDeleted: true });

    if (storeName === 'diagrams') {
      const metaRows = [];
      for (const row of rows) {
        if (row.deleted) {
          metaRows.push({ ...row, blob: undefined });
          continue;
        }
        const blob = row.blob instanceof Blob ? row.blob : null;
        let blobPath = null;
        if (blob) {
          const ext = extFromMime(row.mime || blob.type || 'image/webp');
          blobPath = `blobs/diagrams/${safeFilename(row.id)}.${ext}`;
          zip.file(blobPath, blob);
        }
        const { blob: _omit, ...rest } = row;
        metaRows.push({ ...rest, blobPath });
      }
      zip.file('data/diagrams.json', JSON.stringify(metaRows));
      storeCounts.diagrams = metaRows.filter((r) => !r.deleted).length;
      continue;
    }

    if (storeName === 'media') {
      const metaRows = [];
      for (const row of rows) {
        if (row.deleted) {
          metaRows.push({ ...row, blob: undefined });
          continue;
        }
        const blob = await resolveMediaBlob(row);
        let blobPath = null;
        if (blob) {
          const ext = extFromMime(row.mime || blob.type);
          blobPath = `blobs/media/${safeFilename(row.id)}.${ext}`;
          zip.file(blobPath, blob);
        }
        const { blob: _omit, nativePath: _np, ...rest } = row;
        metaRows.push({ ...rest, blobPath });
      }
      zip.file('data/media.json', JSON.stringify(metaRows));
      storeCounts.media = metaRows.filter((r) => !r.deleted).length;
      continue;
    }

    zip.file(`data/${storeName}.json`, JSON.stringify(rows));
    storeCounts[storeName] = storeName === 'settings'
      ? rows.length
      : rows.filter((r) => !r.deleted).length;
  }

  const manifest = {
    app: 'Jedidiah',
    formatVersion: BACKUP_FORMAT_VERSION,
    exportedAt: Date.now(),
    exportedISO: new Date().toISOString(),
    includeMedia,
    includeDiagrams,
    storeCounts
  };
  zip.file('manifest.json', JSON.stringify(manifest, null, 2));

  onProgress?.(stores.length + 1, stores.length + 1, 'Compressing ZIP archive...');
  const zipBlob = await zip.generateAsync({
    type: 'blob',
    compression: 'DEFLATE',
    compressionOptions: { level: 6 }
  });

  const filename = `jedidiah-backup-${todayISO()}.zip`;
  const saveResult = await platform.files.saveZip(zipBlob, filename);

  await db.setSetting('lastBackupAt', Date.now());
  return { filename, sizeBytes: zipBlob.size, manifest, saveResult };
}

export async function inspectBackupZip(zipFile) {
  const JSZip = await ensureJSZip();
  const zip = await JSZip.loadAsync(zipFile);
  const manifestFile = zip.file('manifest.json');
  if (!manifestFile) throw new Error('Not a valid Jedidiah backup ZIP (missing manifest.json).');
  const manifest = JSON.parse(await manifestFile.async('text'));
  if (manifest.app !== 'Jedidiah') throw new Error(`Unexpected backup source: "${manifest.app || 'unknown'}".`);
  return manifest;
}

export async function restoreBackupZip(zipFile, { mode = 'merge', onProgress = null } = {}) {
  const JSZip = await ensureJSZip();
  const zip = await JSZip.loadAsync(zipFile);
  const manifestFile = zip.file('manifest.json');
  if (!manifestFile) throw new Error('Invalid backup archive: missing manifest.json.');

  const manifest = JSON.parse(await manifestFile.async('text'));
  const validStores = new Set(db.listStores());
  const dataEntries = Object.values(zip.files).filter(
    (f) => !f.dir && /^data\/[a-zA-Z0-9_-]+\.json$/.test(f.name)
  );

  const restoredCounts = {};

  for (let i = 0; i < dataEntries.length; i++) {
    const entry = dataEntries[i];
    const storeName = entry.name.replace(/^data\//, '').replace(/\.json$/, '');
    if (!validStores.has(storeName)) continue;

    onProgress?.(i + 1, dataEntries.length, `Restoring ${storeName}...`);
    const rows = JSON.parse(await entry.async('text'));
    if (!Array.isArray(rows)) continue;

    if (mode === 'replace') await db.clear(storeName);

    if (storeName === 'settings') {
      for (const row of rows) {
        if (!row?.key || row.key === 'schemaVersion') continue;
        if (mode === 'merge') {
          const local = await db.get('settings', row.key);
          if (local && (local.updatedAt || 0) > (row.updatedAt || 0)) continue;
        }
        await db.setSetting(row.key, row.value, row.updatedAt || Date.now());
      }
      restoredCounts.settings = rows.length;
      continue;
    }

    if (storeName === 'diagrams') {
      let count = 0;
      for (const meta of rows) {
        if (!meta?.id) continue;
        if (mode === 'merge') {
          const local = await db.get('diagrams', meta.id);
          if (local && (local.updatedAt || 0) > (meta.updatedAt || 0)) continue;
        }
        let blob = null;
        if (meta.blobPath && zip.file(meta.blobPath)) {
          const rawBlob = await zip.file(meta.blobPath).async('blob');
          blob = new Blob([rawBlob], { type: meta.mime || 'image/webp' });
        }
        const { blobPath: _bp, ...rest } = meta;
        await db.put('diagrams', { ...rest, blob }, { preserveTimestamp: true });
        count++;
      }
      restoredCounts.diagrams = count;
      continue;
    }

    if (storeName === 'media') {
      let count = 0;
      for (const meta of rows) {
        if (!meta?.id) continue;
        if (mode === 'merge') {
          const local = await db.get('media', meta.id);
          if (local && (local.updatedAt || 0) > (meta.updatedAt || 0)) continue;
        }
        let blob = null;
        if (meta.blobPath && zip.file(meta.blobPath)) {
          const rawBlob = await zip.file(meta.blobPath).async('blob');
          blob = new Blob([rawBlob], { type: meta.mime || 'application/octet-stream' });
        }
        const { blobPath: _bp, ...rest } = meta;
        if (blob && !rest.deleted) {
          const saved = await platform.media.put({ ...rest, blob });
          if (rest.updatedAt && saved) {
            await db.put('media', { ...saved, updatedAt: rest.updatedAt }, { preserveTimestamp: true });
          }
        } else {
          await db.put('media', rest, { preserveTimestamp: true });
        }
        count++;
      }
      restoredCounts.media = count;
      continue;
    }

    const toWrite = [];
    for (const row of rows) {
      if (!row?.id) continue;
      if (mode === 'merge') {
        const local = await db.get(storeName, row.id);
        if (local && (local.updatedAt || 0) > (row.updatedAt || 0)) continue;
      }
      toWrite.push(row);
    }

    if (toWrite.length) await db.putMany(storeName, toWrite);
    restoredCounts[storeName] = toWrite.length;
  }

  for (const ev of [
    'profiles:changed', 'schedule:changed', 'slotLogs:changed', 'sessions:changed',
    'exams:changed', 'attempts:changed', 'diagrams:changed', 'syllabus:changed',
    'mistakes:changed', 'formulas:changed', 'insights:changed', 'diary:changed',
    'word:changed', 'media:changed', 'alarms:resync-needed'
  ]) {
    bus.emit(ev, { restored: true });
  }

  return { manifest, restoredCounts };
}

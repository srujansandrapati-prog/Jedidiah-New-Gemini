import { db, SYNCABLE_STORES } from './core/db.js';
import { bus } from './core/bus.js';
import { platform } from './platform.js';

const SYNC_SETTINGS_KEYS = ['dailyGoalMin', 'activeTrackId'];
const BATCH_CHUNK_SIZE = 400;

let fbMods = null;
let firebaseApp = null;
let auth = null;
let firestore = null;
let currentUser = null;
let isSyncing = false;

async function loadFirebaseModules() {
  if (fbMods) return fbMods;
  try {
    const [appMod, authMod, fsMod] = await Promise.all([
      import('../vendor/firebase/firebase-app.js'),
      import('../vendor/firebase/firebase-auth.js'),
      import('../vendor/firebase/firebase-firestore.js')
    ]);
    fbMods = { appMod, authMod, fsMod };
    return fbMods;
  } catch (err) {
    throw new Error(`Vendored Firebase SDK not found in ./vendor/firebase/. Run npm run vendor (${err.message}).`);
  }
}

export async function getCloudConfig() {
  return db.getSetting('firebaseConfig', null);
}

export async function saveCloudConfig(configObj) {
  if (!configObj?.apiKey || !configObj?.projectId) {
    throw new Error('Firebase config must include at least "apiKey" and "projectId".');
  }
  await db.setSetting('firebaseConfig', {
    apiKey: String(configObj.apiKey).trim(),
    authDomain: String(configObj.authDomain || `${configObj.projectId}.firebaseapp.com`).trim(),
    projectId: String(configObj.projectId).trim(),
    storageBucket: String(configObj.storageBucket || '').trim(),
    messagingSenderId: String(configObj.messagingSenderId || '').trim(),
    appId: String(configObj.appId || '').trim()
  });
  firebaseApp = null;
  auth = null;
  firestore = null;
  bus.emit('cloud:status', getCloudStatus());
}

export async function isCloudSyncEnabled() {
  return Boolean(await db.getSetting('cloudSyncEnabled', false));
}

export async function setCloudSyncEnabled(enabled) {
  await db.setSetting('cloudSyncEnabled', Boolean(enabled));
  bus.emit('cloud:status', getCloudStatus());
}

export function getCloudStatus() {
  return {
    initialized: Boolean(firebaseApp),
    signedIn: Boolean(currentUser),
    syncing: isSyncing,
    user: currentUser
      ? { uid: currentUser.uid, email: currentUser.email || '', displayName: currentUser.displayName || '' }
      : null
  };
}

export async function initCloud({ silent = false } = {}) {
  const cfg = await getCloudConfig();
  if (!cfg?.apiKey || !cfg?.projectId) {
    if (!silent) throw new Error('Save your Firebase project config in Settings first.');
    return false;
  }

  const { appMod, authMod, fsMod } = await loadFirebaseModules();
  const existingApps = appMod.getApps();
  firebaseApp = existingApps.length ? existingApps[0] : appMod.initializeApp(cfg);
  auth = authMod.getAuth(firebaseApp);
  firestore = fsMod.getFirestore(firebaseApp);

  authMod.onAuthStateChanged(auth, (user) => {
    currentUser = user || null;
    bus.emit('cloud:status', getCloudStatus());
  });

  currentUser = auth.currentUser || null;
  return true;
}

export async function signInCloudGoogle() {
  await initCloud({ silent: false });
  const { authMod } = fbMods;

  if (platform.isNative) {
    const NativeAuth = window.Capacitor?.Plugins?.FirebaseAuthentication;
    if (!NativeAuth?.signInWithGoogle) {
      throw new Error('Native plugin @capacitor-firebase/authentication not available in this APK. Add google-services.json or sync from Web.');
    }
    const nativeRes = await NativeAuth.signInWithGoogle();
    const idToken = nativeRes?.credential?.idToken;
    if (!idToken) throw new Error('Google sign-in succeeded natively but no ID token was returned.');
    const cred = authMod.GoogleAuthProvider.credential(idToken);
    const userCred = await authMod.signInWithCredential(auth, cred);
    currentUser = userCred.user;
  } else {
    const provider = new authMod.GoogleAuthProvider();
    const userCred = await authMod.signInWithPopup(auth, provider);
    currentUser = userCred.user;
  }

  await setCloudSyncEnabled(true);
  bus.emit('cloud:status', getCloudStatus());
  return getCloudStatus().user;
}

export async function signOutCloud() {
  if (platform.isNative && window.Capacitor?.Plugins?.FirebaseAuthentication?.signOut) {
    await window.Capacitor.Plugins.FirebaseAuthentication.signOut().catch(() => {});
  }
  if (auth && fbMods) await fbMods.authMod.signOut(auth);
  currentUser = null;
  await setCloudSyncEnabled(false);
  bus.emit('cloud:status', getCloudStatus());
}

function sanitizeForFirestore(val) {
  if (val === null || val === undefined) return null;
  if (val instanceof Blob || val instanceof File || typeof val === 'function') return null;
  if (Array.isArray(val)) return val.map((item) => sanitizeForFirestore(item));
  if (typeof val === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(val)) {
      if (v === undefined || v instanceof Blob || v instanceof File || typeof v === 'function') continue;
      out[k] = sanitizeForFirestore(v);
    }
    return out;
  }
  return val;
}

function encodeDocId(id) {
  return encodeURIComponent(String(id));
}

async function commitInChunks(ops = []) {
  if (!ops.length) return;
  const { fsMod } = fbMods;
  for (let i = 0; i < ops.length; i += BATCH_CHUNK_SIZE) {
    const chunk = ops.slice(i, i + BATCH_CHUNK_SIZE);
    const batch = fsMod.writeBatch(firestore);
    for (const op of chunk) batch.set(op.ref, op.data, { merge: true });
    await batch.commit();
  }
}

export async function syncCloudNow({ onProgress = null } = {}) {
  if (isSyncing) return { skipped: true };
  if (!navigator.onLine) throw new Error('Device is offline — sync skipped.');

  await initCloud({ silent: false });
  if (!currentUser) throw new Error('Sign in with Google first to sync Zoraph data.');

  isSyncing = true;
  bus.emit('cloud:status', getCloudStatus());

  const { fsMod } = fbMods;
  const uidPath = currentUser.uid;
  const stores = [...SYNCABLE_STORES];
  const stats = { pushed: 0, pulled: 0, storesSynced: 0 };

  try {
    for (let i = 0; i < stores.length; i++) {
      const storeName = stores[i];
      onProgress?.(i + 1, stores.length + 1, `Syncing ${storeName}...`);

      const colRef = fsMod.collection(firestore, 'users', uidPath, storeName);
      const [localRows, remoteSnap] = await Promise.all([
        db.getAll(storeName, { includeDeleted: true }),
        fsMod.getDocs(colRef)
      ]);

      const localMap = new Map(localRows.map((r) => [r.id, r]));
      const remoteMap = new Map();
      remoteSnap.forEach((docSnap) => {
        const data = docSnap.data();
        const id = data?.id || decodeURIComponent(docSnap.id);
        remoteMap.set(id, { ...data, id });
      });

      const toPull = [];
      const toPush = [];

      const allIds = new Set([...localMap.keys(), ...remoteMap.keys()]);
      for (const id of allIds) {
        const local = localMap.get(id);
        const remote = remoteMap.get(id);
        const lTime = Number(local?.updatedAt || 0);
        const rTime = Number(remote?.updatedAt || 0);

        if (local && (!remote || lTime > rTime)) {
          toPush.push({
            ref: fsMod.doc(firestore, 'users', uidPath, storeName, encodeDocId(id)),
            data: sanitizeForFirestore({
              ...local,
              id,
              deleted: Boolean(local.deleted),
              updatedAt: lTime || Date.now()
            })
          });
        } else if (remote && (!local || rTime > lTime)) {
          toPull.push({
            ...remote,
            id,
            deleted: Boolean(remote.deleted),
            updatedAt: rTime || Date.now()
          });
        }
      }

      if (toPull.length) {
        await db.putMany(storeName, toPull);
        stats.pulled += toPull.length;
      }
      if (toPush.length) {
        await commitInChunks(toPush);
        stats.pushed += toPush.length;
      }
      stats.storesSynced++;
    }

    onProgress?.(stores.length + 1, stores.length + 1, 'Syncing exam settings...');
    const prefRef = fsMod.doc(firestore, 'users', uidPath, 'meta', 'examSettings');
    const prefSnap = await fsMod.getDoc(prefRef);
    const remotePrefs = prefSnap.exists() ? prefSnap.data() : {};
    const mergedPrefs = { ...remotePrefs };
    let prefsDirty = false;

    for (const key of SYNC_SETTINGS_KEYS) {
      const localRow = await db.get('settings', key);
      const lTime = Number(localRow?.updatedAt || 0);
      const rEntry = remotePrefs[key];
      const rTime = Number(rEntry?.updatedAt || 0);

      if (localRow && lTime > rTime) {
        mergedPrefs[key] = { value: localRow.value, updatedAt: lTime };
        prefsDirty = true;
      } else if (rEntry && rTime > lTime) {
        await db.setSetting(key, rEntry.value, rTime);
      }
    }

    if (prefsDirty) {
      await fsMod.setDoc(prefRef, sanitizeForFirestore(mergedPrefs), { merge: true });
    }

    await db.setSetting('lastCloudSyncAt', Date.now());

    for (const ev of ['exams:changed', 'attempts:changed', 'syllabus:changed', 'mistakes:changed', 'formulas:changed', 'sessions:changed', 'insights:changed']) {
      bus.emit(ev, { synced: true });
    }
    return stats;
  } finally {
    isSyncing = false;
    bus.emit('cloud:status', getCloudStatus());
  }
}

export async function pullLegacyZoraphTests() {
  await initCloud({ silent: false });
  if (!currentUser) throw new Error('Sign in with Google first.');

  const { fsMod } = fbMods;
  const legacyCol = fsMod.collection(firestore, 'users', currentUser.uid, 'tests');
  const snap = await fsMod.getDocs(legacyCol);
  let importedExams = 0;
  let importedQuestions = 0;

  for (const docSnap of snap.docs) {
    const t = docSnap.data();
    const examId = t.id || docSnap.id;
    const rawQs = Array.isArray(t.questions) ? t.questions : [];
    const existingExam = await db.get('exams', examId);
    if (existingExam && !existingExam.deleted) continue;

    const normalizedQs = rawQs.map((q, idx) => ({
      id: q.id || `${examId}_q${idx + 1}`,
      examId,
      number: Number(q.number || idx + 1),
      section: String(q.section || 'General').trim(),
      topic: String(q.topic || q.section || 'General').trim(),
      type: String(q.type || 'MCQ').toUpperCase(),
      marks: Number(q.marks || 1),
      passage: String(q.passage || '').trim(),
      text: String(q.text || q.question || '').trim(),
      options: Array.isArray(q.options)
        ? q.options.map((o, i) =>
            typeof o === 'string'
              ? { key: String.fromCharCode(65 + i), text: o }
              : { key: String(o.key || String.fromCharCode(65 + i)).toUpperCase(), text: String(o.text || '') }
          )
        : [],
      answer: q.answer,
      tolerance: Number.isFinite(Number(q.tolerance)) ? Number(q.tolerance) : 0.01,
      explanation: String(q.explanation || q.solution || '').trim()
    }));

    await db.put('exams', {
      id: examId,
      title: String(t.title || t.name || 'Zoraph Cloud Test').trim(),
      track: String(t.track || 'GATE EE').trim(),
      subject: String(t.subject || 'Full Syllabus').trim(),
      durationMinutes: Math.max(1, Number(t.durationMinutes || t.duration || 60)),
      sections: [...new Set(normalizedQs.map((q) => q.section))],
      markingScheme: Array.isArray(t.markingScheme) ? t.markingScheme : [],
      questionCount: normalizedQs.length,
      createdAt: t.createdAt || Date.now()
    });

    if (normalizedQs.length) {
      await db.putMany('questions', normalizedQs);
      importedQuestions += normalizedQs.length;
    }
    importedExams++;
  }

  if (importedExams > 0) bus.emit('exams:changed', { legacyPulled: importedExams });
  return { importedExams, importedQuestions };
}

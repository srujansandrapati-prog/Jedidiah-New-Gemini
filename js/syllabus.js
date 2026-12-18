import { db } from './core/db.js';
import { bus } from './core/bus.js';
import { uid, todayISO } from './core/util.js';

export const SYLLABUS_STATUSES = [
  'Not Started',
  'In Progress',
  'Completed',
  'Needs Revision',
  'Mastered'
];

export const STATUS_WEIGHT = {
  'Not Started': 0,
  'In Progress': 0.35,
  'Completed': 0.8,
  'Needs Revision': 0.6,
  'Mastered': 1
};

export async function listTracks() {
  const rows = await db.getAll('tracks');
  return rows.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
}

export async function getActiveTrackId() {
  const tracks = await listTracks();
  if (!tracks.length) return null;
  const saved = await db.getSetting('activeTrackId', null);
  if (saved && tracks.some((t) => t.id === saved)) return saved;
  await db.setSetting('activeTrackId', tracks[0].id);
  return tracks[0].id;
}

export async function setActiveTrackId(trackId) {
  await db.setSetting('activeTrackId', trackId);
  bus.emit('syllabus:changed', { activeTrackId: trackId });
}

export async function createTrack({ name, examDate = '', targetScore = '', description = '' }) {
  const cleanName = String(name || '').trim() || 'New Exam Track';
  const record = {
    id: uid('trk'),
    name: cleanName,
    examDate: String(examDate || '').trim(),
    targetScore: String(targetScore || '').trim(),
    description: String(description || '').trim(),
    createdAt: Date.now()
  };
  await db.put('tracks', record);
  await db.setSetting('activeTrackId', record.id);
  bus.emit('syllabus:changed', { createdTrackId: record.id });
  return record;
}

export async function updateTrack(trackId, patch) {
  const existing = await db.get('tracks', trackId);
  if (!existing) throw new Error('Track not found');
  const updated = {
    ...existing,
    name: patch.name !== undefined ? String(patch.name).trim() || existing.name : existing.name,
    examDate: patch.examDate !== undefined ? String(patch.examDate).trim() : existing.examDate,
    targetScore: patch.targetScore !== undefined ? String(patch.targetScore).trim() : existing.targetScore,
    description: patch.description !== undefined ? String(patch.description).trim() : existing.description
  };
  await db.put('tracks', updated);
  bus.emit('syllabus:changed', { updatedTrackId: trackId });
  return updated;
}

export async function deleteTrackCascade(trackId) {
  const nodes = await db.getByIndex('syllabus', 'trackId', trackId);
  for (const n of nodes) await db.softDelete('syllabus', n.id);
  await db.softDelete('tracks', trackId);
  const remaining = await listTracks();
  await db.setSetting('activeTrackId', remaining[0]?.id || null);
  bus.emit('syllabus:changed', { deletedTrackId: trackId });
}

export async function getTrackNodes(trackId) {
  if (!trackId) return [];
  const rows = await db.getByIndex('syllabus', 'trackId', trackId);
  return rows.sort((a, b) => (a.order ?? 0) - (b.order ?? 0) || (a.createdAt || 0) - (b.createdAt || 0));
}

export function buildSyllabusTree(flatNodes = []) {
  const byId = new Map();
  const roots = [];
  for (const n of flatNodes) byId.set(n.id, { ...n, children: [] });
  for (const node of byId.values()) {
    if (node.parentId && byId.has(node.parentId)) byId.get(node.parentId).children.push(node);
    else roots.push(node);
  }
  return roots;
}

export async function createSyllabusNode({
  trackId,
  parentId = '',
  title,
  status = 'Not Started',
  targetDate = '',
  notes = '',
  order = 0
}) {
  if (!trackId) throw new Error('Track ID is required');
  const cleanTitle = String(title || '').trim();
  if (!cleanTitle) throw new Error('Node title is required');

  const record = {
    id: uid('syl'),
    trackId,
    parentId: parentId || '',
    title: cleanTitle,
    status: SYLLABUS_STATUSES.includes(status) ? status : 'Not Started',
    targetDate: String(targetDate || '').trim(),
    notes: String(notes || '').trim(),
    revisionHistory: [],
    order: Number(order) || 0,
    createdAt: Date.now()
  };

  await db.put('syllabus', record);
  bus.emit('syllabus:changed', { trackId, nodeId: record.id });
  return record;
}

export async function updateSyllabusNode(nodeId, patch) {
  const existing = await db.get('syllabus', nodeId);
  if (!existing) throw new Error('Syllabus node not found');

  const nextStatus = patch.status && SYLLABUS_STATUSES.includes(patch.status)
    ? patch.status
    : existing.status;

  const history = Array.isArray(existing.revisionHistory) ? [...existing.revisionHistory] : [];
  if (patch.logRevision) {
    history.unshift({
      date: todayISO(),
      timestamp: Date.now(),
      status: nextStatus,
      note: String(patch.revisionNote || 'Revised topic').trim()
    });
  }

  const updated = {
    ...existing,
    title: patch.title !== undefined ? String(patch.title).trim() || existing.title : existing.title,
    status: nextStatus,
    targetDate: patch.targetDate !== undefined ? String(patch.targetDate).trim() : existing.targetDate,
    notes: patch.notes !== undefined ? String(patch.notes).trim() : existing.notes,
    revisionHistory: history
  };

  await db.put('syllabus', updated);
  bus.emit('syllabus:changed', { trackId: updated.trackId, nodeId });
  return updated;
}

export async function deleteSyllabusNodeCascade(nodeId) {
  const root = await db.get('syllabus', nodeId);
  if (!root) return;

  const trackNodes = await getTrackNodes(root.trackId);
  const toDelete = new Set([nodeId]);
  let expanded = true;
  while (expanded) {
    expanded = false;
    for (const n of trackNodes) {
      if (n.parentId && toDelete.has(n.parentId) && !toDelete.has(n.id)) {
        toDelete.add(n.id);
        expanded = true;
      }
    }
  }

  for (const id of toDelete) await db.softDelete('syllabus', id);
  bus.emit('syllabus:changed', { trackId: root.trackId, deletedNodeId: nodeId });
}

export function computeSyllabusSummary(nodes = []) {
  const counts = {};
  for (const st of SYLLABUS_STATUSES) counts[st] = 0;

  if (!nodes.length) {
    return { total: 0, counts, weightedPct: 0, completedPct: 0 };
  }

  const parentIds = new Set(nodes.map((n) => n.parentId).filter(Boolean));
  const leaves = nodes.filter((n) => !parentIds.has(n.id));
  const target = leaves.length ? leaves : nodes;

  let weightedSum = 0;
  let doneCount = 0;
  for (const n of target) {
    const st = SYLLABUS_STATUSES.includes(n.status) ? n.status : 'Not Started';
    counts[st]++;
    weightedSum += STATUS_WEIGHT[st] ?? 0;
    if (st === 'Completed' || st === 'Mastered') doneCount++;
  }

  return {
    total: target.length,
    counts,
    weightedPct: Math.round((weightedSum / target.length) * 100),
    completedPct: Math.round((doneCount / target.length) * 100)
  };
}

export async function seedStarterGateEETrack() {
  const track = await createTrack({
    name: 'GATE EE',
    examDate: '',
    targetScore: '75+ / 100',
    description: 'Core Electrical Engineering + Engineering Mathematics + General Aptitude'
  });

  const starterTree = [
    {
      title: 'Network Theory',
      topics: ['Network Graphs & KCL/KVL', 'Thevenin, Norton & Superposition', 'Transient & Steady-State RLC', 'Two-Port Networks']
    },
    {
      title: 'Signals & Systems',
      topics: ['Continuous & Discrete LTI Systems', 'Fourier Series & Transform', 'Laplace & Z-Transform', 'Sampling Theorem']
    },
    {
      title: 'Control Systems',
      topics: ['Block Diagrams & SFG', 'Time Response & Routh-Hurwitz', 'Root Locus', 'Bode & Nyquist Stability', 'State Space Analysis']
    },
    {
      title: 'Electrical Machines',
      topics: ['Single & 3-Phase Transformers', 'DC Machines', '3-Phase Induction Motors', 'Synchronous Machines']
    },
    {
      title: 'Power Systems',
      topics: ['Transmission Line Parameters & Performance', 'Per-Unit & Load Flow Analysis', 'Symmetrical & Unsymmetrical Faults', 'Power System Stability & Protection']
    },
    {
      title: 'Power Electronics',
      topics: ['Controlled Rectifiers', 'DC-DC Choppers (Buck/Boost)', 'Single & 3-Phase Inverters']
    },
    {
      title: 'Analog & Digital Electronics',
      topics: ['Op-Amp Circuits & Filters', 'BJT / MOSFET Biasing', 'Combinational & Sequential Logic', 'ADC / DAC & Microprocessors']
    },
    {
      title: 'Electromagnetic Fields & Measurements',
      topics: ['Electrostatics & Magnetostatics', 'Maxwell Equations & Waves', 'Bridges, CRO & Wattmeters']
    },
    {
      title: 'Engineering Mathematics & GA',
      topics: ['Linear Algebra & Calculus', 'Differential Equations & Complex Variables', 'Probability & Numerical Methods', 'General Aptitude']
    }
  ];

  const batch = [];
  const now = Date.now();
  starterTree.forEach((subj, sIdx) => {
    const subjId = uid('syl');
    batch.push({
      id: subjId, trackId: track.id, parentId: '', title: subj.title,
      status: 'Not Started', targetDate: '', notes: '', revisionHistory: [], order: sIdx, createdAt: now
    });
    subj.topics.forEach((topicTitle, tIdx) => {
      batch.push({
        id: uid('syl'), trackId: track.id, parentId: subjId, title: topicTitle,
        status: 'Not Started', targetDate: '', notes: '', revisionHistory: [], order: tIdx, createdAt: now
      });
    });
  });

  await db.putMany('syllabus', batch);
  bus.emit('syllabus:changed', { trackId: track.id, seeded: batch.length });
  return track;
}

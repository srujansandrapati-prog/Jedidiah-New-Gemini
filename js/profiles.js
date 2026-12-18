import { db } from './core/db.js';
import { bus } from './core/bus.js';
import { uid, weekdayShort } from './core/util.js';

export const PROFILE_KINDS = ['Regular', 'Mock Sunday', 'Revision', 'Exam Week', 'Custom'];
export const WEEKDAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

export async function listProfiles() {
  const rows = await db.getAll('profiles');
  return rows.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
}

export async function getActiveProfileId() {
  const profiles = await listProfiles();
  if (!profiles.length) {
    const created = await createProfile({
      name: 'Regular Prep Day',
      kind: 'Regular',
      activeDays: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'],
      isActive: true
    });
    return created.id;
  }

  const savedId = await db.getSetting('activeProfileId', null);
  if (savedId && profiles.some((p) => p.id === savedId)) {
    return savedId;
  }

  const todayDay = weekdayShort();
  const dayMatch = profiles.find((p) => Array.isArray(p.activeDays) && p.activeDays.includes(todayDay));
  const fallback = dayMatch || profiles.find((p) => p.isActive) || profiles[0];
  await db.setSetting('activeProfileId', fallback.id);
  return fallback.id;
}

export async function getActiveProfile() {
  const id = await getActiveProfileId();
  return db.get('profiles', id);
}

export async function setActiveProfile(profileId) {
  const profiles = await listProfiles();
  const target = profiles.find((p) => p.id === profileId);
  if (!target) throw new Error('Profile not found');

  await db.putMany(
    'profiles',
    profiles.map((p) => ({ ...p, isActive: p.id === profileId, updatedAt: Date.now() }))
  );
  await db.setSetting('activeProfileId', profileId);
  bus.emit('profiles:changed', { activeProfileId: profileId });
  bus.emit('alarms:resync-needed', { reason: 'profile-switched' });
  return target;
}

export async function createProfile({ name, kind = 'Regular', activeDays = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'], isActive = false }) {
  const cleanName = String(name || '').trim() || 'Untitled Profile';
  const record = {
    id: uid('prof'),
    name: cleanName,
    kind: PROFILE_KINDS.includes(kind) ? kind : 'Custom',
    activeDays: Array.isArray(activeDays) ? activeDays.filter((d) => WEEKDAYS.includes(d)) : [],
    isActive: Boolean(isActive),
    createdAt: Date.now()
  };

  await db.put('profiles', record);
  if (isActive) {
    await setActiveProfile(record.id);
  } else {
    bus.emit('profiles:changed', { created: record.id });
  }
  return record;
}

export async function updateProfile(id, patch) {
  const existing = await db.get('profiles', id);
  if (!existing) throw new Error('Profile not found');

  const updated = {
    ...existing,
    name: patch.name !== undefined ? String(patch.name).trim() || existing.name : existing.name,
    kind: patch.kind && PROFILE_KINDS.includes(patch.kind) ? patch.kind : existing.kind,
    activeDays: Array.isArray(patch.activeDays)
      ? patch.activeDays.filter((d) => WEEKDAYS.includes(d))
      : existing.activeDays
  };

  await db.put('profiles', updated);
  bus.emit('profiles:changed', { updated: id });
  bus.emit('alarms:resync-needed', { reason: 'profile-updated' });
  return updated;
}

export async function duplicateProfile(sourceId, newName = '') {
  const src = await db.get('profiles', sourceId);
  if (!src) throw new Error('Source profile not found');

  const copy = await createProfile({
    name: newName.trim() || `${src.name} (Copy)`,
    kind: src.kind,
    activeDays: [...(src.activeDays || [])],
    isActive: false
  });

  const srcSlots = await db.getByIndex('slots', 'profileId', sourceId);
  if (srcSlots.length) {
    const clonedSlots = srcSlots.map((s) => ({
      ...s,
      id: uid('slot'),
      profileId: copy.id,
      updatedAt: Date.now()
    }));
    await db.putMany('slots', clonedSlots);
  }

  bus.emit('profiles:changed', { duplicated: copy.id });
  bus.emit('schedule:changed', { profileId: copy.id });
  return copy;
}

export async function deleteProfile(profileId) {
  const profiles = await listProfiles();
  if (profiles.length <= 1) {
    throw new Error('At least one schedule profile is required.');
  }

  const slots = await db.getByIndex('slots', 'profileId', profileId);
  for (const s of slots) {
    await db.softDelete('slots', s.id);
  }
  await db.softDelete('profiles', profileId);

  const activeId = await db.getSetting('activeProfileId', null);
  if (activeId === profileId) {
    const remaining = profiles.find((p) => p.id !== profileId);
    if (remaining) await setActiveProfile(remaining.id);
  } else {
    bus.emit('profiles:changed', { deleted: profileId });
    bus.emit('alarms:resync-needed', { reason: 'profile-deleted' });
  }
}

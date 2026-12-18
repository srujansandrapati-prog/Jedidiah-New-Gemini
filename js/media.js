import { db } from './core/db.js';
import { bus } from './core/bus.js';
import { uid, formatDuration, escapeHTML } from './core/util.js';
import { toast } from './core/ui.js';
import { platform } from './platform.js';

export const MEDIA_PLAYLISTS = ['Focus Music', 'Songs', 'Lectures', 'General'];

const audioEl = new Audio();
audioEl.preload = 'metadata';

let queue = [];
let currentIndex = -1;
let currentTrack = null;
let currentObjectUrl = null;
let loopMode = false;
let shuffleMode = false;
let initialized = false;

export async function listMedia({ kind = 'ALL', playlist = 'ALL', search = '' } = {}) {
  const rows = await db.getAll('media');
  const q = String(search || '').trim().toLowerCase();

  return rows
    .filter((item) => {
      if (kind !== 'ALL' && item.kind !== kind) return false;
      if (playlist !== 'ALL' && (item.playlist || 'General') !== playlist) return false;
      if (q) {
        const hay = `${item.name || ''} ${item.artist || ''} ${item.playlist || ''} ${item.kind || ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    })
    .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
}

export async function addMediaFiles(fileList, { playlist = 'Focus Music', source = 'library' } = {}) {
  const files = Array.from(fileList || []);
  const saved = [];

  for (const file of files) {
    const mime = file.type || 'application/octet-stream';
    let kind = 'file';
    if (mime.startsWith('audio/')) kind = 'audio';
    else if (mime.startsWith('video/')) kind = 'video';
    else if (mime.startsWith('image/')) kind = 'image';
    else if (mime === 'application/pdf') kind = 'pdf';

    const cleanName = (file.name || 'Untitled').replace(/\.[^.]+$/, '');
    const record = {
      id: uid('med'),
      kind,
      source,
      playlist: kind === 'audio' ? playlist : 'General',
      name: cleanName,
      fileName: file.name || cleanName,
      artist: 'Local Library',
      mime,
      size: file.size || 0,
      blob: file,
      createdAt: Date.now()
    };

    await platform.media.put(record);
    saved.push(record);
  }

  if (saved.length) bus.emit('media:changed', { added: saved.length });
  return saved;
}

export async function updateMediaMeta(id, patch) {
  const existing = await db.get('media', id);
  if (!existing) return null;
  const updated = {
    ...existing,
    name: patch.name !== undefined ? String(patch.name).trim() || existing.name : existing.name,
    artist: patch.artist !== undefined ? String(patch.artist).trim() : existing.artist,
    playlist: patch.playlist !== undefined ? String(patch.playlist).trim() || 'General' : existing.playlist
  };
  await db.put('media', updated);
  bus.emit('media:changed', { updatedId: id });
  return updated;
}

export async function deleteMediaItem(id) {
  if (currentTrack?.id === id) stopPlayer();
  await db.softDelete('media', id);
  bus.emit('media:changed', { deletedId: id });
}

function updateMediaSession(track) {
  if (!('mediaSession' in navigator) || !track) return;
  try {
    navigator.mediaSession.metadata = new MediaMetadata({
      title: track.name || 'Jedidiah Audio',
      artist: track.artist || track.playlist || 'Jedidiah',
      album: 'Jedidiah Offline Library'
    });
    navigator.mediaSession.setActionHandler('play', () => audioEl.play().catch(() => {}));
    navigator.mediaSession.setActionHandler('pause', () => audioEl.pause());
    navigator.mediaSession.setActionHandler('previoustrack', () => playPrev());
    navigator.mediaSession.setActionHandler('nexttrack', () => playNext());
  } catch {}
}

export async function playAudioTrack(trackId, customQueue = null) {
  const audioList = customQueue || (await listMedia({ kind: 'audio' }));
  if (!audioList.length) {
    toast('No audio tracks in Media Library yet.', 'info');
    return false;
  }

  queue = audioList;
  const idx = trackId ? queue.findIndex((t) => t.id === trackId) : 0;
  currentIndex = idx >= 0 ? idx : 0;
  const target = queue[currentIndex];
  if (!target) return false;

  const url = await platform.media.getUrl(target.id);
  if (!url) {
    toast('Audio file could not be loaded from storage.', 'error');
    return false;
  }

  if (currentObjectUrl && currentObjectUrl.startsWith('blob:')) {
    URL.revokeObjectURL(currentObjectUrl);
  }
  currentObjectUrl = url;
  currentTrack = target;

  audioEl.src = url;
  audioEl.loop = loopMode;
  try {
    await audioEl.play();
  } catch (err) {
    toast(`Playback blocked: ${err.message}`, 'info');
  }

  updateMediaSession(target);
  renderMiniPlayer();
  bus.emit('player:changed', getPlayerState());
  return true;
}

export function togglePlayPause() {
  if (!currentTrack) return playAudioTrack(null);
  if (audioEl.paused) audioEl.play().catch(() => {});
  else audioEl.pause();
}

export function playNext() {
  if (!queue.length) return;
  if (shuffleMode && queue.length > 1) {
    let nextIdx = currentIndex;
    while (nextIdx === currentIndex) nextIdx = Math.floor(Math.random() * queue.length);
    playAudioTrack(queue[nextIdx].id, queue);
    return;
  }
  playAudioTrack(queue[(currentIndex + 1) % queue.length].id, queue);
}

export function playPrev() {
  if (!queue.length) return;
  if (audioEl.currentTime > 4) { audioEl.currentTime = 0; return; }
  playAudioTrack(queue[(currentIndex - 1 + queue.length) % queue.length].id, queue);
}

export function stopPlayer() {
  audioEl.pause();
  audioEl.removeAttribute('src');
  audioEl.load();
  if (currentObjectUrl && currentObjectUrl.startsWith('blob:')) {
    URL.revokeObjectURL(currentObjectUrl);
  }
  currentObjectUrl = null;
  currentTrack = null;
  currentIndex = -1;
  renderMiniPlayer();
  bus.emit('player:changed', getPlayerState());
}

export function getPlayerState() {
  return {
    track: currentTrack,
    playing: Boolean(currentTrack && !audioEl.paused),
    currentTime: audioEl.currentTime || 0,
    duration: Number.isFinite(audioEl.duration) ? audioEl.duration : 0,
    loop: loopMode,
    shuffle: shuffleMode
  };
}

export function renderMiniPlayer() {
  const dock = document.getElementById('mini-player-dock');
  if (!dock) return;

  if (!currentTrack) {
    dock.hidden = true;
    dock.innerHTML = '';
    return;
  }

  dock.hidden = false;
  const dur = Number.isFinite(audioEl.duration) && audioEl.duration > 0 ? audioEl.duration : 0;
  const cur = audioEl.currentTime || 0;
  const pct = dur > 0 ? Math.min(100, Math.round((cur / dur) * 100)) : 0;
  const playing = !audioEl.paused;

  dock.innerHTML = `
    <div class="mp-row">
      <div class="mp-info">
        <strong class="mp-title">${escapeHTML(currentTrack.name)}</strong>
        <span class="muted-small">${escapeHTML(currentTrack.playlist || 'Audio')} · <span id="mp-time">${formatDuration(cur)} / ${formatDuration(dur)}</span></span>
      </div>
      <div class="mp-controls">
        <button type="button" class="icon-btn" id="mp-prev" title="Previous">⏮</button>
        <button type="button" class="btn btn-primary btn-sm" id="mp-toggle">${playing ? '❚❚' : '▶'}</button>
        <button type="button" class="icon-btn" id="mp-next" title="Next">⏭</button>
        <button type="button" class="icon-btn ${loopMode ? 'mp-active-btn' : ''}" id="mp-loop" title="Loop Track">↻</button>
        <button type="button" class="icon-btn ${shuffleMode ? 'mp-active-btn' : ''}" id="mp-shuf" title="Shuffle">⇄</button>
        <button type="button" class="icon-btn" id="mp-close" title="Close Player">✕</button>
      </div>
    </div>
    <input id="mp-seek" class="mp-seek" type="range" min="0" max="100" value="${pct}" aria-label="Seek audio" />
  `;

  dock.querySelector('#mp-prev').onclick = () => playPrev();
  dock.querySelector('#mp-toggle').onclick = () => togglePlayPause();
  dock.querySelector('#mp-next').onclick = () => playNext();
  dock.querySelector('#mp-loop').onclick = () => {
    loopMode = !loopMode;
    audioEl.loop = loopMode;
    renderMiniPlayer();
  };
  dock.querySelector('#mp-shuf').onclick = () => {
    shuffleMode = !shuffleMode;
    renderMiniPlayer();
  };
  dock.querySelector('#mp-close').onclick = () => stopPlayer();

  const seek = dock.querySelector('#mp-seek');
  seek.oninput = () => {
    if (Number.isFinite(audioEl.duration) && audioEl.duration > 0) {
      audioEl.currentTime = (Number(seek.value) / 100) * audioEl.duration;
    }
  };
}

function updateMiniPlayerTimeOnly() {
  const dock = document.getElementById('mini-player-dock');
  if (!dock || dock.hidden || !currentTrack) return;
  const dur = Number.isFinite(audioEl.duration) && audioEl.duration > 0 ? audioEl.duration : 0;
  const cur = audioEl.currentTime || 0;
  const timeEl = dock.querySelector('#mp-time');
  const seekEl = dock.querySelector('#mp-seek');
  if (timeEl) timeEl.textContent = `${formatDuration(cur)} / ${formatDuration(dur)}`;
  if (seekEl && dur > 0) seekEl.value = String(Math.min(100, Math.round((cur / dur) * 100)));
}

export function initMedia() {
  if (initialized) return;
  initialized = true;

  audioEl.addEventListener('play', () => { renderMiniPlayer(); bus.emit('player:changed', getPlayerState()); });
  audioEl.addEventListener('pause', () => { renderMiniPlayer(); bus.emit('player:changed', getPlayerState()); });
  audioEl.addEventListener('timeupdate', updateMiniPlayerTimeOnly);
  audioEl.addEventListener('loadedmetadata', updateMiniPlayerTimeOnly);
  audioEl.addEventListener('ended', () => { if (!loopMode) playNext(); });
}

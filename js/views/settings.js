import { db } from '../core/db.js';
import { bus } from '../core/bus.js';
import { escapeHTML } from '../core/util.js';
import { getLang, setLang } from '../core/i18n.js';
import { openModal, confirmDialog, toast, emptyStateHTML } from '../core/ui.js';
import { platform } from '../platform.js';
import { triggerTestAlarm, getScheduledAlarms, syncAllAlarms } from '../alarms.js';
import {
  MEDIA_PLAYLISTS,
  listMedia,
  addMediaFiles,
  deleteMediaItem,
  playAudioTrack,
  getPlayerState
} from '../media.js';
import {
  getVoicePrefs,
  saveVoicePrefs,
  listAvailableVoices,
  hasTeluguVoice,
  speakWarm
} from '../voice.js';
import { openBrainModal } from '../brain.js';
import { exportBackupZip, inspectBackupZip, restoreBackupZip } from '../backup.js';
import { importLegacyJsonFile } from '../legacy-import.js';
import {
  getCloudConfig,
  saveCloudConfig,
  isCloudSyncEnabled,
  getCloudStatus,
  signInCloudGoogle,
  signOutCloud,
  syncCloudNow,
  pullLegacyZoraphTests
} from '../cloud.js';

function formatBytes(bytes = 0) {
  if (!bytes) return '0 KB';
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

async function openMediaPreviewModal(item) {
  const url = await platform.media.getUrl(item.id);
  if (!url) return toast('Could not load file from local storage.', 'error');

  let previewHTML = `<p class="muted-note">File stored locally (${formatBytes(item.size)}).</p>`;
  if (item.kind === 'image') {
    previewHTML = `<img src="${url}" alt="${escapeHTML(item.name)}" style="max-width:100%; border-radius:8px; display:block; margin:auto" />`;
  } else if (item.kind === 'video') {
    previewHTML = `<video controls src="${url}" style="width:100%; max-height:60dvh; border-radius:8px"></video>`;
  } else if (item.kind === 'pdf') {
    previewHTML = `<iframe src="${url}" title="${escapeHTML(item.name)}" style="width:100%; height:65dvh; border:1px solid var(--border-subtle); border-radius:8px"></iframe>`;
  }

  const cleanupUrl = () => {
    if (url.startsWith('blob:')) URL.revokeObjectURL(url);
  };

  openModal({
    title: item.name,
    bodyHTML: previewHTML,
    onMount: (card) => {
      card.style.width = 'min(760px, 100%)';
      card.querySelector('[data-close-modal]')?.addEventListener('click', cleanupUrl);
    },
    actions: [{ label: 'Close', className: 'btn-ghost', onClick: (close) => { cleanupUrl(); close(); } }]
  });
}

export async function mount({ viewEl, actionsEl, params }) {
  let activeTab = params?.tab || 'general';
  let mediaKindFilter = 'ALL';
  let mediaPlaylistFilter = 'ALL';
  let uploadPlaylist = 'Focus Music';

  actionsEl.innerHTML = `
    <button type="button" class="btn btn-secondary btn-sm" id="btn-open-brain">✦ Smart Brain</button>
    <button type="button" class="btn btn-primary btn-sm" id="btn-quick-backup">Export ZIP</button>
  `;

  actionsEl.querySelector('#btn-open-brain').onclick = () => openBrainModal();
  actionsEl.querySelector('#btn-quick-backup').onclick = async () => {
    try {
      toast('Building ZIP backup...', 'info');
      const res = await exportBackupZip();
      toast(`Backup ready: ${res.filename} (${formatBytes(res.sizeBytes)})`, 'success', 4500);
    } catch (err) {
      toast(err.message, 'error');
    }
  };

  async function render() {
    const tabsHTML = `
      <div class="subtab-bar">
        <button type="button" class="subtab-btn ${activeTab === 'general' ? 'active' : ''}" data-stab="general">General, Alarms &amp; Voice</button>
        <button type="button" class="subtab-btn ${activeTab === 'media' ? 'active' : ''}" data-stab="media">Media Library</button>
        <button type="button" class="subtab-btn ${activeTab === 'backup' ? 'active' : ''}" data-stab="backup">Backup &amp; Restore</button>
        <button type="button" class="subtab-btn ${activeTab === 'cloud' ? 'active' : ''}" data-stab="cloud">Cloud Sync (Zoraph)</button>
        <button type="button" class="subtab-btn ${activeTab === 'storage' ? 'active' : ''}" data-stab="storage">Storage &amp; Reset</button>
      </div>
    `;

    let paneHTML = '';

    if (activeTab === 'general') {
      const [wordEnabled, dailyGoal, perms, voicePrefs] = await Promise.all([
        db.getSetting('wordTabEnabled', true),
        db.getSetting('dailyGoalMin', 180),
        platform.alarms.permissions(),
        Promise.resolve(getVoicePrefs())
      ]);
      const lang = getLang();
      const voices = listAvailableVoices();
      const teluguAvailable = hasTeluguVoice();
      const armedAlarms = getScheduledAlarms();

      paneHTML = `
        <div class="grid-2">
          <section class="card">
            <div class="card-header"><h3 class="card-title">Preferences &amp; Workspace</h3></div>

            <div class="field">
              <label class="field-label" for="set-lang">Interface Language</label>
              <select id="set-lang" class="select">
                <option value="en" ${lang === 'en' ? 'selected' : ''}>English</option>
                <option value="te" ${lang === 'te' ? 'selected' : ''}>తెలుగు (Telugu)</option>
              </select>
            </div>

            <div class="field">
              <label class="field-label" for="set-goal">Daily Study Goal (Minutes)</label>
              <input id="set-goal" class="input" type="number" min="15" max="960" value="${dailyGoal}" />
            </div>

            <label class="check-inline" style="margin-bottom:12px">
              <input id="set-word-tab" type="checkbox" ${wordEnabled ? 'checked' : ''} />
              <span>Show optional "Word &amp; Prayer" tab under Diary (Exam workspace stays clean)</span>
            </label>

            <div class="action-row">
              <button type="button" class="btn btn-primary btn-sm" id="btn-save-general">Save Preferences</button>
              <button type="button" class="btn btn-secondary btn-sm" id="btn-launch-brain-card">Open Smart Brain Chat</button>
            </div>
          </section>

          <section class="card">
            <div class="card-header">
              <h3 class="card-title">Strict Alarms &amp; Diagnostics</h3>
              <span class="badge ${platform.isNative ? 'badge-green' : 'badge-warn'}">${platform.isNative ? 'Native Android' : 'Web Fallback'}</span>
            </div>

            <div class="slot-list" style="margin-bottom:12px">
              <div class="weak-row">
                <span>Armed Slot Alarms</span>
                <strong>${armedAlarms.length} active</strong>
              </div>
              <div class="weak-row">
                <span>Exact Alarm Permission</span>
                <span class="badge ${perms.exactAlarm ? 'badge-green' : 'badge-red'}">${perms.exactAlarm ? 'Granted' : 'Needs Permission'}</span>
              </div>
              <div class="weak-row">
                <span>Notifications</span>
                <span class="badge ${perms.notification === 'granted' ? 'badge-green' : 'badge-warn'}">${escapeHTML(perms.notification || 'default')}</span>
              </div>
            </div>

            <p class="muted-small" style="margin-bottom:10px">
              ${
                platform.isNative
                  ? 'Native alarms persist in SharedPreferences, survive reboot via BootReceiver, and self-rearm after each ring.'
                  : 'Honest web limit: in browser/PWA mode, alarms only fire while this tab stays open. Use the Android APK for lock-screen strict alarms.'
              }
            </p>

            <div class="action-row">
              <button type="button" class="btn btn-danger btn-sm" id="btn-test-strict-alarm">Test Strict Alarm (10s)</button>
              <button type="button" class="btn btn-secondary btn-sm" id="btn-resync-alarms">Re-Sync Alarms</button>
            </div>
          </section>
        </div>

        <section class="card" style="margin-top:16px">
          <div class="card-header">
            <h3 class="card-title">Voice &amp; Text-to-Speech</h3>
            <span class="badge ${teluguAvailable ? 'badge-green' : 'badge-warn'}">
              ${teluguAvailable ? 'Telugu TTS Voice Found' : 'No Telugu TTS Voice on Device'}
            </span>
          </div>

          <div class="grid-3">
            <div class="field">
              <label class="field-label" for="set-voice-uri">Preferred English Voice</label>
              <select id="set-voice-uri" class="select">
                <option value="">System Default (en-IN preferred)</option>
                ${voices
                  .filter((v) => /^en/i.test(v.lang))
                  .map(
                    (v) =>
                      `<option value="${escapeHTML(v.voiceURI)}" ${voicePrefs.voiceURI === v.voiceURI ? 'selected' : ''}>${escapeHTML(v.name)} (${escapeHTML(v.lang)})</option>`
                  )
                  .join('')}
              </select>
            </div>
            <div class="field">
              <label class="field-label" for="set-voice-rate">Speech Rate (${voicePrefs.rate}×)</label>
              <input id="set-voice-rate" class="input" type="range" min="0.7" max="1.3" step="0.05" value="${voicePrefs.rate}" />
            </div>
            <div class="field">
              <label class="field-label" for="set-voice-pitch">Pitch (${voicePrefs.pitch})</label>
              <input id="set-voice-pitch" class="input" type="range" min="0.8" max="1.2" step="0.05" value="${voicePrefs.pitch}" />
            </div>
          </div>

          <div class="action-row">
            <button type="button" class="btn btn-primary btn-sm" id="btn-save-voice">Save Voice Settings</button>
            <button type="button" class="btn btn-secondary btn-sm" id="btn-test-voice">Test Voice</button>
          </div>
        </section>
      `;

      viewEl.innerHTML = tabsHTML + paneHTML;
      bindTabSwitchers();

      viewEl.querySelector('#btn-save-general').onclick = async () => {
        const nextLang = viewEl.querySelector('#set-lang').value;
        const nextGoal = Math.max(15, Math.min(960, Number(viewEl.querySelector('#set-goal').value) || 180));
        const nextWord = viewEl.querySelector('#set-word-tab').checked;
        await setLang(nextLang);
        await db.setSetting('dailyGoalMin', nextGoal);
        await db.setSetting('wordTabEnabled', nextWord);
        toast('Preferences saved', 'success');
      };

      viewEl.querySelector('#btn-launch-brain-card').onclick = () => openBrainModal();

      viewEl.querySelector('#btn-test-strict-alarm').onclick = () => {
        triggerTestAlarm({ strict: true, challengeMix: ['math', 'mistakes'], difficulty: 'medium', delaySeconds: 10 });
      };

      viewEl.querySelector('#btn-resync-alarms').onclick = async () => {
        const list = await syncAllAlarms();
        toast(`Re-synced ${list.length} alarm(s) & refreshed challenge packs`, 'success');
      };

      viewEl.querySelector('#btn-save-voice').onclick = async () => {
        await saveVoicePrefs({
          voiceURI: viewEl.querySelector('#set-voice-uri').value,
          rate: Number(viewEl.querySelector('#set-voice-rate').value),
          pitch: Number(viewEl.querySelector('#set-voice-pitch').value)
        });
        toast('Voice preferences saved', 'success');
        render();
      };

      viewEl.querySelector('#btn-test-voice').onclick = () => {
        speakWarm('Jedidiah is ready for your study session. Stay steady and focused.', { force: true });
      };
      return;
    }

    if (activeTab === 'media') {
      const items = await listMedia({ kind: mediaKindFilter, playlist: mediaPlaylistFilter });
      const player = getPlayerState();

      paneHTML = `
        <section class="card">
          <div class="card-header">
            <div>
              <h3 class="card-title">Unified Media &amp; Focus Music Library</h3>
              <span class="muted-small">Stored offline (native filesystem on Android, IndexedDB on Web). Audio plays in the persistent dock across tabs.</span>
            </div>
          </div>

          <div class="exam-toolbar" style="margin-bottom:0">
            <select id="med-upload-pl" class="select" style="width:auto">
              ${MEDIA_PLAYLISTS.map((p) => `<option value="${p}" ${uploadPlaylist === p ? 'selected' : ''}>Upload Playlist: ${p}</option>`).join('')}
            </select>
            <label class="btn btn-primary btn-sm">
              + Add Audio / Video / Image / PDF
              <input id="med-file-input" type="file" accept="audio/*,video/*,image/*,.pdf" multiple hidden />
            </label>
            <select id="med-filter-kind" class="select" style="width:auto">
              <option value="ALL" ${mediaKindFilter === 'ALL' ? 'selected' : ''}>All Kinds</option>
              <option value="audio" ${mediaKindFilter === 'audio' ? 'selected' : ''}>Audio</option>
              <option value="image" ${mediaKindFilter === 'image' ? 'selected' : ''}>Images</option>
              <option value="video" ${mediaKindFilter === 'video' ? 'selected' : ''}>Video</option>
              <option value="pdf" ${mediaKindFilter === 'pdf' ? 'selected' : ''}>PDFs</option>
            </select>
            <select id="med-filter-pl" class="select" style="width:auto">
              <option value="ALL">All Playlists</option>
              ${MEDIA_PLAYLISTS.map((p) => `<option value="${p}" ${mediaPlaylistFilter === p ? 'selected' : ''}>${p}</option>`).join('')}
            </select>
          </div>
        </section>

        <div style="margin-top:16px">
          ${
            items.length
              ? `<div class="slot-list">
                  ${items
                    .map((m) => {
                      const isCurrent = player.track?.id === m.id;
                      return `
                        <div class="slot-row ${isCurrent ? 'status-active' : ''}">
                          <div class="slot-main-col">
                            <div class="slot-title-line">
                              <strong>${escapeHTML(m.name)}</strong>
                              <span class="badge badge-blue">${escapeHTML(m.kind.toUpperCase())}</span>
                              ${m.playlist ? `<span class="badge badge-subtle-dark">${escapeHTML(m.playlist)}</span>` : ''}
                            </div>
                            <div class="slot-meta-line">
                              <span>${formatBytes(m.size)}</span>
                              <span>· ${escapeHTML(m.source || 'library')}</span>
                            </div>
                          </div>
                          <div class="slot-actions-col">
                            ${
                              m.kind === 'audio'
                                ? `<button type="button" class="btn btn-primary btn-sm" data-med-play="${escapeHTML(m.id)}">${isCurrent && player.playing ? 'Playing' : '▶ Play'}</button>`
                                : `<button type="button" class="btn btn-secondary btn-sm" data-med-view="${escapeHTML(m.id)}">Open</button>`
                            }
                            <button type="button" class="btn btn-ghost btn-sm" data-med-del="${escapeHTML(m.id)}">Delete</button>
                          </div>
                        </div>
                      `;
                    })
                    .join('')}
                </div>`
              : emptyStateHTML('Media Library is Empty', 'Add focus tracks, original songs, study PDFs, or reference images for offline playback.')
          }
        </div>
      `;

      viewEl.innerHTML = tabsHTML + paneHTML;
      bindTabSwitchers();

      viewEl.querySelector('#med-upload-pl').onchange = (e) => { uploadPlaylist = e.target.value; };
      viewEl.querySelector('#med-filter-kind').onchange = (e) => { mediaKindFilter = e.target.value; render(); };
      viewEl.querySelector('#med-filter-pl').onchange = (e) => { mediaPlaylistFilter = e.target.value; render(); };

      viewEl.querySelector('#med-file-input').onchange = async (e) => {
        const files = e.target.files;
        if (!files?.length) return;
        const added = await addMediaFiles(files, { playlist: uploadPlaylist });
        toast(`Added ${added.length} media file(s)`, 'success');
        render();
      };

      const byId = new Map(items.map((m) => [m.id, m]));
      viewEl.querySelectorAll('[data-med-play]').forEach((btn) => {
        btn.onclick = () => playAudioTrack(btn.dataset.medPlay, items.filter((i) => i.kind === 'audio'));
      });
      viewEl.querySelectorAll('[data-med-view]').forEach((btn) => {
        btn.onclick = () => { const item = byId.get(btn.dataset.medView); if (item) openMediaPreviewModal(item); };
      });
      viewEl.querySelectorAll('[data-med-del]').forEach((btn) => {
        btn.onclick = async () => {
          const ok = await confirmDialog('Delete Media', 'Remove this file from your local library?');
          if (ok) await deleteMediaItem(btn.dataset.medDel);
        };
      });
      return;
    }

    if (activeTab === 'backup') {
      const lastBackupAt = await db.getSetting('lastBackupAt', null);

      paneHTML = `
        <div class="grid-2">
          <section class="card">
            <div class="card-header">
              <h3 class="card-title">Export Portable ZIP Backup</h3>
              <span class="muted-small">${lastBackupAt ? `Last: ${new Date(lastBackupAt).toLocaleDateString()}` : 'Never backed up'}</span>
            </div>
            <p class="muted-note" style="margin-top:0; margin-bottom:12px">
              Packs all IndexedDB stores, WebP diagrams, and binary media into a single portable .zip file.
            </p>
            <div class="slot-list" style="margin-bottom:14px">
              <label class="check-inline"><input id="bk-inc-diag" type="checkbox" checked /><span>Include Mock Test WebP Diagrams</span></label>
              <label class="check-inline"><input id="bk-inc-media" type="checkbox" checked /><span>Include Media &amp; Diary Attachments</span></label>
              <label class="check-inline"><input id="bk-inc-emb" type="checkbox" /><span>Include MiniLM Embeddings (recomputable)</span></label>
            </div>
            <button type="button" class="btn btn-primary" id="btn-run-export">Export Full ZIP Backup</button>
            <div id="bk-export-status" class="muted-small" style="margin-top:8px"></div>
          </section>

          <section class="card">
            <div class="card-header"><h3 class="card-title">Restore from ZIP Backup</h3></div>
            <p class="muted-note" style="margin-top:0; margin-bottom:12px">
              Choose Merge (keeps newer local records) or Replace (overwrites local stores cleanly).
            </p>
            <div class="field">
              <label class="field-label" for="bk-restore-mode">Restore Mode</label>
              <select id="bk-restore-mode" class="select">
                <option value="merge">Merge (Last-Write-Wins, safer)</option>
                <option value="replace">Replace Local Stores (Clean Restore)</option>
              </select>
            </div>
            <label class="btn btn-secondary">
              Select Jedidiah .zip File
              <input id="bk-restore-file" type="file" accept=".zip" hidden />
            </label>
            <div id="bk-restore-status" class="muted-small" style="margin-top:8px"></div>
          </section>
        </div>

        <section class="card" style="margin-top:16px">
          <div class="card-header"><h3 class="card-title">Import Legacy Jonathan / Zoraph JSON Backup</h3></div>
          <p class="muted-note" style="margin-top:0; margin-bottom:12px">
            Converts old Jonathan JSON backups (converting base64 media to binary files) or old Zoraph JSON exports into Jedidiah’s unified stores.
          </p>
          <label class="btn btn-secondary btn-sm">
            Choose Legacy .json File
            <input id="legacy-json-input" type="file" accept=".json" hidden />
          </label>
          <div id="legacy-status" class="muted-small" style="margin-top:8px"></div>
        </section>
      `;

      viewEl.innerHTML = tabsHTML + paneHTML;
      bindTabSwitchers();

      viewEl.querySelector('#btn-run-export').onclick = async () => {
        const statusEl = viewEl.querySelector('#bk-export-status');
        try {
          const res = await exportBackupZip({
            includeDiagrams: viewEl.querySelector('#bk-inc-diag').checked,
            includeMedia: viewEl.querySelector('#bk-inc-media').checked,
            includeEmbeddings: viewEl.querySelector('#bk-inc-emb').checked,
            onProgress: (step, total, msg) => { statusEl.textContent = `[${step}/${total}] ${msg}`; }
          });
          statusEl.textContent = `Saved ${res.filename} (${formatBytes(res.sizeBytes)})`;
          toast('ZIP backup exported!', 'success');
        } catch (err) {
          statusEl.textContent = err.message;
          toast(err.message, 'error');
        }
      };

      viewEl.querySelector('#bk-restore-file').onchange = async (e) => {
        const file = e.target.files?.[0];
        if (!file) return;
        const mode = viewEl.querySelector('#bk-restore-mode').value;
        const statusEl = viewEl.querySelector('#bk-restore-status');
        try {
          const manifest = await inspectBackupZip(file);
          const countSummary = Object.entries(manifest.storeCounts || {})
            .filter(([, v]) => v > 0)
            .map(([k, v]) => `${k}: ${v}`)
            .join(', ');
          const ok = await confirmDialog(
            `Restore Backup (${mode.toUpperCase()})?`,
            `Exported ${new Date(manifest.exportedAt).toLocaleString()}. Contains: ${countSummary || 'empty archive'}. Proceed?`
          );
          if (!ok) return;

          const res = await restoreBackupZip(file, {
            mode,
            onProgress: (step, total, msg) => { statusEl.textContent = `[${step}/${total}] ${msg}`; }
          });
          const totalRestored = Object.values(res.restoredCounts).reduce((a, b) => a + b, 0);
          statusEl.textContent = `Restore complete — ${totalRestored} records processed.`;
          toast('Backup restored successfully!', 'success');
        } catch (err) {
          statusEl.textContent = err.message;
          toast(err.message, 'error');
        }
      };

      viewEl.querySelector('#legacy-json-input').onchange = async (e) => {
        const file = e.target.files?.[0];
        if (!file) return;
        const statusEl = viewEl.querySelector('#legacy-status');
        try {
          statusEl.textContent = 'Importing legacy backup...';
          const sum = await importLegacyJsonFile(file);
          const details = Object.entries(sum)
            .filter(([k, v]) => k !== 'format' && v > 0)
            .map(([k, v]) => `${k}: ${v}`)
            .join(' · ');
          statusEl.textContent = `Imported (${sum.format}): ${details || 'no new rows'}`;
          toast('Legacy JSON imported!', 'success');
        } catch (err) {
          statusEl.textContent = err.message;
          toast(err.message, 'error');
        }
      };
      return;
    }

    if (activeTab === 'cloud') {
      const [cfg, enabled, lastSyncAt] = await Promise.all([
        getCloudConfig(),
        isCloudSyncEnabled(),
        db.getSetting('lastCloudSyncAt', null)
      ]);
      const st = getCloudStatus();

      paneHTML = `
        <section class="card">
          <div class="card-header">
            <div>
              <h3 class="card-title">Optional Firebase Sync — Zoraph Exam Data Only</h3>
              <span class="muted-small">Syncs exams, questions, attempts, bookmarks, tracks, syllabus, sessions, mistakes, formulas &amp; insights. Diary, media, diagrams, schedule &amp; alarms stay 100% local.</span>
            </div>
            <span class="badge ${st.signedIn ? 'badge-green' : 'badge-subtle-dark'}">
              ${st.signedIn ? `Signed in: ${escapeHTML(st.user?.email || st.user?.uid)}` : 'Offline Guest Mode'}
            </span>
          </div>

          <div class="field">
            <label class="field-label" for="cl-cfg-json">Firebase Web Config JSON (from your Zoraph Firebase Project)</label>
            <textarea id="cl-cfg-json" class="textarea mono-small" rows="6" placeholder='{"apiKey":"...","authDomain":"...","projectId":"...","appId":"..."}'>${cfg ? escapeHTML(JSON.stringify(cfg, null, 2)) : ''}</textarea>
          </div>

          <div class="action-row">
            <button type="button" class="btn btn-secondary btn-sm" id="btn-save-fb-cfg">Save Firebase Config</button>
            ${
              st.signedIn
                ? `<button type="button" class="btn btn-primary btn-sm" id="btn-sync-now" ${st.syncing ? 'disabled' : ''}>${st.syncing ? 'Syncing...' : 'Sync Zoraph Data Now'}</button>
                   <button type="button" class="btn btn-secondary btn-sm" id="btn-pull-legacy-zoraph">Pull Old Zoraph Cloud Tests</button>
                   <button type="button" class="btn btn-ghost btn-sm" id="btn-sign-out">Sign Out</button>`
                : `<button type="button" class="btn btn-primary btn-sm" id="btn-sign-in-google">Sign In with Google</button>`
            }
          </div>

          <div id="cl-status-line" class="muted-small" style="margin-top:10px">
            ${lastSyncAt ? `Last synced: ${new Date(lastSyncAt).toLocaleString()}` : enabled ? 'Sync enabled — tap Sync Now.' : 'Cloud sync is off. App runs fully offline.'}
          </div>
        </section>
      `;

      viewEl.innerHTML = tabsHTML + paneHTML;
      bindTabSwitchers();

      viewEl.querySelector('#btn-save-fb-cfg').onclick = async () => {
        try {
          const parsed = JSON.parse(viewEl.querySelector('#cl-cfg-json').value.trim());
          await saveCloudConfig(parsed);
          toast('Firebase config saved locally', 'success');
          render();
        } catch (err) {
          toast(`Config error: ${err.message}`, 'error');
        }
      };

      viewEl.querySelector('#btn-sign-in-google')?.addEventListener('click', async () => {
        try {
          const user = await signInCloudGoogle();
          toast(`Signed in as ${user?.email || 'Google User'}`, 'success');
          render();
        } catch (err) {
          toast(err.message, 'error', 5000);
        }
      });

      viewEl.querySelector('#btn-sync-now')?.addEventListener('click', async () => {
        const line = viewEl.querySelector('#cl-status-line');
        try {
          const res = await syncCloudNow({
            onProgress: (i, t, msg) => { line.textContent = `[${i}/${t}] ${msg}`; }
          });
          line.textContent = `Synced ${res.storesSynced} stores — pushed ${res.pushed}, pulled ${res.pulled}.`;
          toast('Zoraph cloud sync complete!', 'success');
        } catch (err) {
          line.textContent = err.message;
          toast(err.message, 'error', 5000);
        }
      });

      viewEl.querySelector('#btn-pull-legacy-zoraph')?.addEventListener('click', async () => {
        try {
          const res = await pullLegacyZoraphTests();
          toast(`Pulled ${res.importedExams} legacy exams (${res.importedQuestions} questions)`, 'success');
        } catch (err) {
          toast(err.message, 'error');
        }
      });

      viewEl.querySelector('#btn-sign-out')?.addEventListener('click', async () => {
        await signOutCloud();
        toast('Signed out — back to offline guest mode', 'info');
        render();
      });
      return;
    }

    const stores = db.listStores();
    const counts = await Promise.all(
      stores.map(async (name) => ({ name, count: (await db.getAll(name)).length }))
    );

    let quotaLine = 'Storage estimate unavailable on this browser.';
    if (navigator.storage?.estimate) {
      const est = await navigator.storage.estimate().catch(() => null);
      if (est) {
        quotaLine = `Using ${formatBytes(est.usage || 0)} of ${formatBytes(est.quota || 0)} available browser storage.`;
      }
    }

    paneHTML = `
      <section class="card">
        <div class="card-header">
          <h3 class="card-title">Local IndexedDB Footprint</h3>
          <span class="muted-small">${escapeHTML(quotaLine)}</span>
        </div>

        <div class="storage-grid">
          ${counts
            .map(
              (c) => `
            <div class="kpi-box">
              <span class="kpi-label">${escapeHTML(c.name)}</span>
              <strong class="kpi-val">${c.count}</strong>
            </div>
          `
            )
            .join('')}
        </div>

        <hr class="divider" />

        <div class="action-row">
          <button type="button" class="btn btn-secondary btn-sm" id="btn-clear-emb">Clear Cached AI Embeddings</button>
          <button type="button" class="btn btn-danger btn-sm" id="btn-factory-reset">Factory Reset All Local Data</button>
        </div>
      </section>
    `;

    viewEl.innerHTML = tabsHTML + paneHTML;
    bindTabSwitchers();

    viewEl.querySelector('#btn-clear-emb').onclick = async () => {
      await db.clear('embeddings');
      toast('Cleared cached MiniLM embeddings', 'success');
      render();
    };

    viewEl.querySelector('#btn-factory-reset').onclick = async () => {
      const ok = await confirmDialog(
        'Factory Reset Jedidiah?',
        'This permanently deletes all local schedules, mock tests, diagrams, diary entries, and media on this device. Export a ZIP backup first!'
      );
      if (!ok) return;
      for (const s of db.listStores()) await db.clear(s);
      toast('All local data cleared — reloading...', 'info');
      setTimeout(() => window.location.reload(), 600);
    };
  }

  function bindTabSwitchers() {
    viewEl.querySelectorAll('[data-stab]').forEach((btn) => {
      btn.onclick = () => { activeTab = btn.dataset.stab; render(); };
    });
  }

  await render();

  const unsubs = [
    bus.on('media:changed', () => { if (activeTab === 'media') render(); }),
    bus.on('player:changed', () => { if (activeTab === 'media') render(); }),
    bus.on('cloud:status', () => { if (activeTab === 'cloud') render(); })
  ];

  return () => unsubs.forEach((off) => off());
}

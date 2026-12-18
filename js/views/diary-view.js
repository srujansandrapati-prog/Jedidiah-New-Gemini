import { db } from '../core/db.js';
import { bus } from '../core/bus.js';
import { router } from '../core/router.js';
import { todayISO, escapeHTML } from '../core/util.js';
import { openModal, confirmDialog, toast, emptyStateHTML, captureInputFocus } from '../core/ui.js';
import { platform } from '../platform.js';
import {
  DIARY_MOODS,
  listDiaryEntries,
  getDiaryByDate,
  saveDiaryEntry,
  toggleDiaryBookmark,
  deleteDiaryEntry,
  attachMediaToDiary,
  resolveDiaryAttachments,
  getMonthCalendarData
} from '../diary.js';
import { getDaySnapshot, formatSnapshotSummaryLine } from '../day-snapshot.js';
import { attachPageFlip, playPageFlipSound } from '../page-flip.js';
import {
  SEARCHABLE_STORES,
  getSemanticStatus,
  initSemanticModel,
  syncSemanticIndex,
  unifiedSearch
} from '../search.js';
import {
  WORD_MOODS,
  WORD_LANGS,
  getDailyVerse,
  listWordItems,
  saveWordItem,
  togglePrayerAnswered,
  deleteWordItem,
  speakWordItem
} from '../word.js';

const MONTH_NAMES = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December'
];

function openWordItemModal(defaultKind = 'verse', existing = null) {
  openModal({
    title: existing ? 'Edit Entry' : 'Add to Word & Prayer Library',
    bodyHTML: `
      <div class="grid-3">
        <div class="field">
          <label class="field-label" for="wd-kind">Category</label>
          <select id="wd-kind" class="select">
            <option value="verse" ${(existing?.kind || defaultKind) === 'verse' ? 'selected' : ''}>Verse</option>
            <option value="story" ${(existing?.kind || defaultKind) === 'story' ? 'selected' : ''}>Story / Reflection</option>
            <option value="prayer" ${(existing?.kind || defaultKind) === 'prayer' ? 'selected' : ''}>Prayer Request</option>
          </select>
        </div>
        <div class="field">
          <label class="field-label" for="wd-mood">Mood</label>
          <select id="wd-mood" class="select">
            ${WORD_MOODS.map((m) => `<option value="${m}" ${(existing?.mood || 'peace') === m ? 'selected' : ''}>${m}</option>`).join('')}
          </select>
        </div>
        <div class="field">
          <label class="field-label" for="wd-lang">Language</label>
          <select id="wd-lang" class="select">
            ${WORD_LANGS.map((l) => `<option value="${l.id}" ${(existing?.lang || 'en') === l.id ? 'selected' : ''}>${l.label}</option>`).join('')}
          </select>
        </div>
      </div>
      <div class="field">
        <label class="field-label" for="wd-title">Reference / Title</label>
        <input id="wd-title" class="input" type="text" placeholder="e.g., Psalm 23:1 or Gratitude Prayer" value="${escapeHTML(existing?.title || '')}" />
      </div>
      <div class="field">
        <label class="field-label" for="wd-body">Text</label>
        <textarea id="wd-body" class="textarea" rows="4" placeholder="Write verse, story, or prayer in English or Telugu...">${escapeHTML(existing?.body || '')}</textarea>
      </div>
    `,
    actions: [
      { label: 'Cancel', className: 'btn-ghost', onClick: (close) => close() },
      {
        label: existing ? 'Update' : 'Save',
        className: 'btn-primary',
        onClick: async (close, card) => {
          try {
            await saveWordItem({
              id: existing?.id,
              kind: card.querySelector('#wd-kind').value,
              mood: card.querySelector('#wd-mood').value,
              lang: card.querySelector('#wd-lang').value,
              title: card.querySelector('#wd-title').value,
              body: card.querySelector('#wd-body').value
            });
            toast('Saved to Word & Prayer', 'success');
            close();
          } catch (err) {
            toast(err.message, 'error');
          }
        }
      }
    ]
  });
}

export async function mount({ viewEl, actionsEl, params }) {
  let activeTab = params?.tab || 'book';
  let pageCursor = 0;
  let spreadMode = window.innerWidth >= 900;
  let flipSoundOn = true;
  let cleanupFlip = null;

  let editDate = params?.date || todayISO();
  let editMediaIds = [];
  let loadedEditDate = null;

  const now = new Date();
  let calYear = now.getFullYear();
  let calMonth = now.getMonth();

  let searchQuery = '';
  let searchStoreFilter = 'ALL';
  let searchResults = [];
  let searchSemanticUsed = false;

  let wordKindFilter = 'ALL';
  let wordMoodFilter = 'ALL';
  let wordLangFilter = 'ALL';
  let wordSearch = '';

  const activeBlobUrls = new Set();

  function revokeActiveBlobUrls() {
    for (const url of activeBlobUrls) {
      if (typeof url === 'string' && url.startsWith('blob:')) {
        URL.revokeObjectURL(url);
      }
    }
    activeBlobUrls.clear();
  }

  function detachFlip() {
    if (cleanupFlip) {
      cleanupFlip();
      cleanupFlip = null;
    }
  }

  async function renderMediaStrip(mediaIds) {
    const items = await resolveDiaryAttachments(mediaIds);
    if (!items.length) return '';
    for (const m of items) {
      if (m.url && m.url.startsWith('blob:')) activeBlobUrls.add(m.url);
    }
    return `
      <div class="diary-media-strip">
        ${items
          .map((m) => {
            if (m.kind === 'image' && m.url) {
              return `<div class="diary-media-item"><img src="${m.url}" alt="${escapeHTML(m.name)}" /></div>`;
            }
            if (m.kind === 'audio' && m.url) {
              return `<div class="diary-media-item"><div class="muted-small">${escapeHTML(m.name)}</div><audio controls src="${m.url}"></audio></div>`;
            }
            if (m.kind === 'video' && m.url) {
              return `<div class="diary-media-item"><video controls src="${m.url}"></video></div>`;
            }
            return `<div class="diary-media-item"><span class="badge badge-blue">${escapeHTML(m.kind.toUpperCase())}</span> <span class="muted-small">${escapeHTML(m.name)}</span></div>`;
          })
          .join('')}
      </div>
    `;
  }

  async function renderBookPageHTML(entry) {
    if (!entry) {
      return `
        <article class="diary-page">
          <div class="empty-state" style="margin:auto">
            <h3>Blank Page</h3>
            <p>End of current spread. Write a new entry for today whenever you are ready.</p>
          </div>
        </article>
      `;
    }

    const [snap, mediaHTML] = await Promise.all([
      getDaySnapshot(entry.date),
      renderMediaStrip(entry.mediaIds || [])
    ]);
    const moodObj = DIARY_MOODS.find((m) => m.id === entry.mood) || DIARY_MOODS[0];

    return `
      <article class="diary-page">
        <div class="diary-page-head">
          <div>
            <div class="diary-page-date">${escapeHTML(entry.date)} · ${moodObj.icon} ${moodObj.label}</div>
            <h3 class="diary-page-title">${escapeHTML(entry.title || 'Daily Reflection')}</h3>
          </div>
          <div style="display:flex; gap:6px">
            <button type="button" class="btn btn-ghost btn-sm" data-page-bm="${escapeHTML(entry.id)}" title="Bookmark">${entry.bookmarked ? '★' : '☆'}</button>
            <button type="button" class="btn btn-ghost btn-sm" data-page-edit="${escapeHTML(entry.date)}">Edit</button>
          </div>
        </div>

        <div class="diary-snapshot-pill">
          <strong>Day Snapshot:</strong> ${escapeHTML(formatSnapshotSummaryLine(snap))}
        </div>

        <div class="diary-page-body">${escapeHTML(entry.text || '')}</div>

        ${mediaHTML}

        <div class="diary-page-footer">
          <span>${entry.wordCount || 0} words${entry.tags?.length ? ` · ${entry.tags.map((t) => `#${escapeHTML(t)}`).join(' ')}` : ''}</span>
          <button type="button" class="btn btn-ghost btn-sm" data-page-del="${escapeHTML(entry.id)}">Delete</button>
        </div>
      </article>
    `;
  }

  async function render() {
    const restoreFocus = captureInputFocus(viewEl);
    detachFlip();
    revokeActiveBlobUrls();

    const wordEnabled = Boolean(await db.getSetting('wordTabEnabled', true));
    if (!wordEnabled && activeTab === 'word') activeTab = 'book';

    actionsEl.innerHTML = `
      <button type="button" class="btn btn-secondary btn-sm" id="btn-diary-search">Search All</button>
      <button type="button" class="btn btn-primary btn-sm" id="btn-diary-write-today">+ Write Today</button>
    `;

    actionsEl.querySelector('#btn-diary-search').onclick = () => { activeTab = 'search'; render(); };
    actionsEl.querySelector('#btn-diary-write-today').onclick = () => {
      editDate = todayISO();
      loadedEditDate = null;
      activeTab = 'write';
      render();
    };

    const dailyVerse = wordEnabled ? await getDailyVerse() : null;

    const verseBannerHTML = dailyVerse
      ? `
        <div class="diary-verse-bar">
          <div class="diary-verse-text">
            <span class="diary-verse-ref">${escapeHTML(dailyVerse.title)}</span>
            <span>${escapeHTML(dailyVerse.body)}</span>
          </div>
          <button type="button" class="btn btn-ghost btn-sm" id="btn-speak-daily-verse" title="Read aloud">🔊 Listen</button>
        </div>
      `
      : '';

    const tabsHTML = `
      <div class="subtab-bar">
        <button type="button" class="subtab-btn ${activeTab === 'book' ? 'active' : ''}" data-dtab="book">Book View</button>
        <button type="button" class="subtab-btn ${activeTab === 'write' ? 'active' : ''}" data-dtab="write">Write</button>
        <button type="button" class="subtab-btn ${activeTab === 'calendar' ? 'active' : ''}" data-dtab="calendar">Calendar</button>
        <button type="button" class="subtab-btn ${activeTab === 'bookmarks' ? 'active' : ''}" data-dtab="bookmarks">Bookmarks</button>
        <button type="button" class="subtab-btn ${activeTab === 'search' ? 'active' : ''}" data-dtab="search">Unified Search</button>
        ${wordEnabled ? `<button type="button" class="subtab-btn ${activeTab === 'word' ? 'active' : ''}" data-dtab="word">Word &amp; Prayer</button>` : ''}
      </div>
    `;

    let paneHTML = '';

    if (activeTab === 'book') {
      const entries = await listDiaryEntries();
      if (params?.date && entries.length) {
        const idx = entries.findIndex((e) => e.date === params.date);
        if (idx >= 0) pageCursor = idx;
        delete params.date;
      }

      const step = spreadMode && window.innerWidth >= 820 ? 2 : 1;
      if (pageCursor >= entries.length) pageCursor = Math.max(0, entries.length - step);

      if (!entries.length) {
        paneHTML = emptyStateHTML(
          'Your Diary Book is Ready',
          'Write your first reflection. Every page automatically captures your daily study hours, completed slots, and mock scores.',
          '<button type="button" class="btn btn-primary btn-sm" id="btn-first-entry">Write Today\'s Page</button>'
        );
      } else {
        const leftEntry = entries[pageCursor];
        const rightEntry = step === 2 ? entries[pageCursor + 1] || null : null;
        const leftHTML = await renderBookPageHTML(leftEntry);
        const rightHTML = step === 2 ? await renderBookPageHTML(rightEntry) : '';

        paneHTML = `
          <div class="book-controls-bar">
            <div style="display:flex; gap:8px; align-items:center">
              <button type="button" class="btn btn-secondary btn-sm" id="btn-flip-prev" ${pageCursor <= 0 ? 'disabled' : ''}>← Newer</button>
              <span class="muted-small">Page ${pageCursor + 1}${step === 2 && rightEntry ? `–${pageCursor + 2}` : ''} of ${entries.length}</span>
              <button type="button" class="btn btn-secondary btn-sm" id="btn-flip-next" ${pageCursor + step >= entries.length ? 'disabled' : ''}>Older →</button>
            </div>
            <div style="display:flex; gap:8px; align-items:center">
              <button type="button" class="btn btn-ghost btn-sm" id="btn-toggle-spread">${spreadMode ? 'Single Page' : '2-Page Spread'}</button>
              <button type="button" class="btn btn-ghost btn-sm" id="btn-toggle-sound">${flipSoundOn ? '🔊 Page Sound' : '🔇 Muted'}</button>
            </div>
          </div>

          <div class="diary-book-stage">
            <div id="diary-book-el" class="diary-book ${step === 2 ? 'spread-mode' : ''}">
              ${leftHTML}
              ${rightHTML}
            </div>
          </div>
          <p class="muted-small" style="text-align:center">Tip: Drag horizontally across the book or press ← / → arrow keys to turn pages.</p>
        `;
      }

      viewEl.innerHTML = verseBannerHTML + tabsHTML + paneHTML;
      bindCommonHandlers(dailyVerse);

      viewEl.querySelector('#btn-first-entry')?.addEventListener('click', () => {
        editDate = todayISO();
        loadedEditDate = null;
        activeTab = 'write';
        render();
      });

      const turnNext = () => { if (pageCursor + step < entries.length) { pageCursor += step; render(); } };
      const turnPrev = () => { if (pageCursor > 0) { pageCursor = Math.max(0, pageCursor - step); render(); } };

      viewEl.querySelector('#btn-flip-next')?.addEventListener('click', () => { playPageFlipSound(!flipSoundOn); turnNext(); });
      viewEl.querySelector('#btn-flip-prev')?.addEventListener('click', () => { playPageFlipSound(!flipSoundOn); turnPrev(); });
      viewEl.querySelector('#btn-toggle-spread')?.addEventListener('click', () => { spreadMode = !spreadMode; render(); });
      viewEl.querySelector('#btn-toggle-sound')?.addEventListener('click', () => { flipSoundOn = !flipSoundOn; render(); });

      const bookEl = viewEl.querySelector('#diary-book-el');
      if (bookEl) {
        cleanupFlip = attachPageFlip(bookEl, { onNext: turnNext, onPrev: turnPrev, soundEnabled: () => flipSoundOn });
      }

      viewEl.querySelectorAll('[data-page-bm]').forEach((btn) => { btn.onclick = () => toggleDiaryBookmark(btn.dataset.pageBm); });
      viewEl.querySelectorAll('[data-page-edit]').forEach((btn) => {
        btn.onclick = () => { editDate = btn.dataset.pageEdit; loadedEditDate = null; activeTab = 'write'; render(); };
      });
      viewEl.querySelectorAll('[data-page-del]').forEach((btn) => {
        btn.onclick = async () => {
          const ok = await confirmDialog('Delete Diary Entry', 'Remove this diary page?');
          if (ok) await deleteDiaryEntry(btn.dataset.pageDel);
        };
      });
      return;
    }

    if (activeTab === 'write') {
      const [existing, snap] = await Promise.all([
        getDiaryByDate(editDate),
        getDaySnapshot(editDate)
      ]);
      if (loadedEditDate !== editDate) {
        editMediaIds = [...(existing?.mediaIds || [])];
        loadedEditDate = editDate;
      }
      const mediaHTML = await renderMediaStrip(editMediaIds);
      const currentMood = existing?.mood || 'focused';

      paneHTML = `
        <section class="card">
          <div class="card-header">
            <h3 class="card-title">${existing ? `Editing Entry — ${editDate}` : `New Diary Entry — ${editDate}`}</h3>
            <span class="diary-snapshot-pill">${escapeHTML(formatSnapshotSummaryLine(snap))}</span>
          </div>

          <form id="diary-write-form">
            <div class="grid-2">
              <div class="field">
                <label class="field-label" for="dw-date">Entry Date</label>
                <input id="dw-date" class="input" type="date" value="${escapeHTML(editDate)}" />
              </div>
              <div class="field">
                <label class="field-label" for="dw-title">Page Title</label>
                <input id="dw-title" class="input" type="text" placeholder="Headline for today..." value="${escapeHTML(existing?.title || '')}" />
              </div>
            </div>

            <div class="field">
              <label class="field-label">Mood</label>
              <div class="mood-picker-row">
                ${DIARY_MOODS.map(
                  (m) => `
                  <label class="energy-pill ${currentMood === m.id ? 'selected' : ''}">
                    <input type="radio" name="dw-mood" value="${m.id}" ${currentMood === m.id ? 'checked' : ''} hidden />
                    ${m.icon} ${m.label}
                  </label>
                `
                ).join('')}
              </div>
            </div>

            <div class="field">
              <label class="field-label" for="dw-text">Journal Entry (English / తెలుగు)</label>
              <textarea id="dw-text" class="textarea" rows="10" placeholder="Write freely about your day, prep breakthroughs, gratitude, or lessons...">${escapeHTML(existing?.text || '')}</textarea>
            </div>

            <div class="grid-2">
              <div class="field">
                <label class="field-label" for="dw-tags">Tags (comma separated)</label>
                <input id="dw-tags" class="input" type="text" placeholder="prep, gratitude, milestone" value="${escapeHTML((existing?.tags || []).join(', '))}" />
              </div>
              <div class="field">
                <label class="field-label">Attachments (Photo / Audio / Video / PDF)</label>
                <div style="display:flex; gap:8px; align-items:center">
                  <label class="btn btn-secondary btn-sm">
                    + Attach Media
                    <input id="dw-media-input" type="file" accept="image/*,audio/*,video/*,.pdf" multiple hidden />
                  </label>
                  <label class="check-inline">
                    <input id="dw-bm" type="checkbox" ${existing?.bookmarked ? 'checked' : ''} />
                    <span>Bookmark Page</span>
                  </label>
                </div>
              </div>
            </div>

            <div id="dw-media-preview">${mediaHTML}</div>

            <div class="action-row" style="margin-top:16px">
              <button type="submit" class="btn btn-primary">Save Diary Page</button>
              <button type="button" class="btn btn-ghost" id="dw-cancel">Back to Book</button>
            </div>
          </form>
        </section>
      `;

      viewEl.innerHTML = verseBannerHTML + tabsHTML + paneHTML;
      bindCommonHandlers(dailyVerse);

      viewEl.querySelector('#dw-date').onchange = (e) => {
        editDate = e.target.value || todayISO();
        loadedEditDate = null;
        render();
      };

      viewEl.querySelectorAll('.energy-pill').forEach((pill) => {
        pill.onclick = () => {
          viewEl.querySelectorAll('.energy-pill').forEach((p) => p.classList.remove('selected'));
          pill.classList.add('selected');
          pill.querySelector('input').checked = true;
        };
      });

      viewEl.querySelector('#dw-media-input').onchange = async (e) => {
        const files = Array.from(e.target.files || []);
        for (const f of files) {
          const rec = await attachMediaToDiary(f);
          if (rec) editMediaIds.push(rec.id);
        }
        revokeActiveBlobUrls();
        viewEl.querySelector('#dw-media-preview').innerHTML = await renderMediaStrip(editMediaIds);
        toast(`Attached ${files.length} file(s)`, 'success');
      };

      viewEl.querySelector('#dw-cancel').onclick = () => { activeTab = 'book'; render(); };

      viewEl.querySelector('#diary-write-form').onsubmit = async (e) => {
        e.preventDefault();
        await saveDiaryEntry({
          id: existing?.id || null,
          date: editDate,
          title: viewEl.querySelector('#dw-title').value,
          text: viewEl.querySelector('#dw-text').value,
          mood: viewEl.querySelector('input[name="dw-mood"]:checked')?.value || 'focused',
          tags: viewEl.querySelector('#dw-tags').value,
          mediaIds: editMediaIds,
          bookmarked: viewEl.querySelector('#dw-bm').checked,
          dailyVerseRef: dailyVerse?.title || ''
        });
        toast('Diary page saved!', 'success');
        loadedEditDate = null;
        pageCursor = 0;
        activeTab = 'book';
        render();
      };
      return;
    }

    if (activeTab === 'calendar') {
      const cal = await getMonthCalendarData(calYear, calMonth);
      const todayStr = todayISO();

      paneHTML = `
        <section class="card">
          <div class="cal-header">
            <button type="button" class="btn btn-ghost btn-sm" id="cal-prev">← Prev</button>
            <div>
              <strong>${MONTH_NAMES[calMonth]} ${calYear}</strong>
              <span class="muted-small" style="margin-left:8px">${cal.entryCount} entries</span>
            </div>
            <button type="button" class="btn btn-ghost btn-sm" id="cal-next">Next →</button>
          </div>

          <div class="cal-grid">
            ${['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].map((d) => `<div class="cal-dow">${d}</div>`).join('')}
            ${cal.cells
              .map((c) => {
                if (c.empty) return '<div class="cal-cell empty"></div>';
                const moodObj = DIARY_MOODS.find((m) => m.id === c.mood);
                return `
                  <button type="button" class="cal-cell ${c.hasEntry ? 'has-entry' : ''} ${c.dateISO === todayStr ? 'today' : ''}" data-cal-date="${c.dateISO}" data-has-entry="${c.hasEntry ? '1' : '0'}">
                    <span class="cal-day-num">${c.day}</span>
                    <span class="cal-indicators">${moodObj ? moodObj.icon : ''} ${c.bookmarked ? '★' : ''}</span>
                  </button>
                `;
              })
              .join('')}
          </div>
        </section>
      `;

      viewEl.innerHTML = verseBannerHTML + tabsHTML + paneHTML;
      bindCommonHandlers(dailyVerse);

      viewEl.querySelector('#cal-prev').onclick = () => {
        calMonth--;
        if (calMonth < 0) { calMonth = 11; calYear--; }
        render();
      };
      viewEl.querySelector('#cal-next').onclick = () => {
        calMonth++;
        if (calMonth > 11) { calMonth = 0; calYear++; }
        render();
      };
      viewEl.querySelectorAll('[data-cal-date]').forEach((btn) => {
        btn.onclick = () => {
          editDate = btn.dataset.calDate;
          loadedEditDate = null;
          if (btn.dataset.hasEntry === '1') { params.date = editDate; activeTab = 'book'; }
          else activeTab = 'write';
          render();
        };
      });
      return;
    }

    if (activeTab === 'bookmarks') {
      const bms = await listDiaryEntries({ onlyBookmarked: true });
      paneHTML = bms.length
        ? `<div class="slot-list">
            ${bms
              .map(
                (entry) => `
              <article class="card">
                <div class="card-header" style="margin-bottom:6px">
                  <div>
                    <span class="badge badge-blue">${escapeHTML(entry.date)}</span>
                    <strong style="margin-left:8px">${escapeHTML(entry.title || 'Bookmarked Page')}</strong>
                  </div>
                  <div style="display:flex; gap:6px">
                    <button type="button" class="btn btn-secondary btn-sm" data-bm-open="${escapeHTML(entry.date)}">Open in Book</button>
                    <button type="button" class="btn btn-ghost btn-sm" data-bm-unstar="${escapeHTML(entry.id)}">Remove ★</button>
                  </div>
                </div>
                <p class="muted-note">${escapeHTML((entry.text || '').slice(0, 260))}${(entry.text || '').length > 260 ? '…' : ''}</p>
              </article>
            `
              )
              .join('')}
          </div>`
        : emptyStateHTML('No Bookmarked Pages', 'Tap the ☆ star on any diary page to save favorite memories and reflections here.');

      viewEl.innerHTML = verseBannerHTML + tabsHTML + paneHTML;
      bindCommonHandlers(dailyVerse);

      viewEl.querySelectorAll('[data-bm-open]').forEach((btn) => {
        btn.onclick = () => { params.date = btn.dataset.bmOpen; activeTab = 'book'; render(); };
      });
      viewEl.querySelectorAll('[data-bm-unstar]').forEach((btn) => {
        btn.onclick = () => toggleDiaryBookmark(btn.dataset.bmUnstar);
      });
      return;
    }

    if (activeTab === 'search') {
      const semStatus = getSemanticStatus();
      const cachedCount = (await db.getAll('embeddings')).length;

      paneHTML = `
        <section class="card">
          <div class="card-header">
            <div>
              <h3 class="card-title">Unified Knowledge Search</h3>
              <span class="muted-small">Searches Diary, Mistake Notes, Formulas, Insights &amp; Question Explanations (Telugu-safe)</span>
            </div>
            <span class="badge ${semStatus.ready ? 'badge-green' : 'badge-blue'}">
              ${semStatus.ready ? `MiniLM Active (${cachedCount} vecs)` : 'Keyword Engine Active'}
            </span>
          </div>

          <form id="unified-search-form" class="exam-toolbar" style="margin-bottom:10px">
            <input id="us-input" class="input" type="search" placeholder="Search notes, formulas, mistakes, or Telugu reflections..." value="${escapeHTML(searchQuery)}" />
            <select id="us-store" class="select" style="width:auto; min-width:150px">
              <option value="ALL">All Sources</option>
              ${SEARCHABLE_STORES.map((s) => `<option value="${s.id}" ${searchStoreFilter === s.id ? 'selected' : ''}>${s.label}</option>`).join('')}
            </select>
            <button type="submit" class="btn btn-primary btn-sm">Search</button>
          </form>

          <div class="action-row" style="margin-top:0">
            <button type="button" class="btn btn-secondary btn-sm" id="btn-sync-local-ai">Load Local /models/ MiniLM &amp; Index</button>
            <button type="button" class="btn btn-ghost btn-sm" id="btn-sync-remote-ai">Download MiniLM Once &amp; Index</button>
            <span id="us-sync-status" class="muted-small" style="align-self:center"></span>
          </div>
        </section>

        <div id="us-results-wrap" style="margin-top:16px">
          ${
            searchQuery
              ? searchResults.length
                ? `<div class="muted-small" style="margin-bottom:8px">${searchResults.length} matches (${searchSemanticUsed ? 'Hybrid Semantic + Keyword' : 'Keyword'})</div>
                   <div class="slot-list">
                     ${searchResults
                       .map(
                         (r, idx) => `
                       <article class="card search-result-card" data-sr-idx="${idx}">
                         <div style="display:flex; justify-content:space-between; align-items:center; gap:8px">
                           <div>
                             <span class="badge badge-blue">${escapeHTML(r.store.toUpperCase())}</span>
                             <strong style="margin-left:6px">${escapeHTML(r.title)}</strong>
                           </div>
                           <span class="muted-small">${r.date || ''} · Score ${r.score}</span>
                         </div>
                         <p class="muted-note" style="margin-top:2px">${escapeHTML(r.snippet)}</p>
                       </article>
                     `
                       )
                       .join('')}
                   </div>`
                : emptyStateHTML('No Matching Entries', 'Try broader keywords or index your notes with MiniLM semantic search.')
              : ''
          }
        </div>
      `;

      viewEl.innerHTML = verseBannerHTML + tabsHTML + paneHTML;
      bindCommonHandlers(dailyVerse);

      const runSearch = async () => {
        const stores = searchStoreFilter === 'ALL' ? null : [searchStoreFilter];
        const res = await unifiedSearch(searchQuery, { stores, useSemantic: true });
        searchResults = res.results;
        searchSemanticUsed = res.semanticUsed;
        render();
      };

      viewEl.querySelector('#unified-search-form').onsubmit = async (e) => {
        e.preventDefault();
        searchQuery = viewEl.querySelector('#us-input').value.trim();
        searchStoreFilter = viewEl.querySelector('#us-store').value;
        await runSearch();
      };

      const triggerIndex = async (allowRemote) => {
        const statusEl = viewEl.querySelector('#us-sync-status');
        try {
          statusEl.textContent = allowRemote ? 'Loading MiniLM model (cached after first fetch)...' : 'Loading local /models/ MiniLM...';
          await initSemanticModel({ allowRemote });
          const res = await syncSemanticIndex({
            allowRemote,
            onProgress: (done, total) => { statusEl.textContent = `Embedding ${done} / ${total}...`; }
          });
          statusEl.textContent = `Ready — indexed ${res.totalIndexed} docs (${res.computed} newly computed).`;
          toast('Semantic index up to date', 'success');
          if (searchQuery) await runSearch();
        } catch (err) {
          statusEl.textContent = err.message;
          toast(err.message, 'error', 5000);
        }
      };

      viewEl.querySelector('#btn-sync-local-ai').onclick = () => triggerIndex(false);
      viewEl.querySelector('#btn-sync-remote-ai').onclick = () => triggerIndex(true);

      viewEl.querySelectorAll('[data-sr-idx]').forEach((cardEl) => {
        cardEl.onclick = () => {
          const item = searchResults[Number(cardEl.dataset.srIdx)];
          if (!item) return;
          if (item.route === 'diary' && item.params?.date) {
            params.date = item.params.date;
            activeTab = 'book';
            render();
          } else {
            router.navigate(item.route, item.params || {});
          }
        };
      });
      restoreFocus();
      return;
    }

    const wordItems = await listWordItems({
      kind: wordKindFilter,
      mood: wordMoodFilter,
      lang: wordLangFilter,
      search: wordSearch
    });

    paneHTML = `
      <div class="exam-toolbar">
        <input id="wd-search" class="input" type="search" placeholder="Search verses, reflections, or prayers..." value="${escapeHTML(wordSearch)}" />
        <select id="wd-f-kind" class="select" style="width:auto">
          <option value="ALL">All Types</option>
          <option value="verse" ${wordKindFilter === 'verse' ? 'selected' : ''}>Verses</option>
          <option value="story" ${wordKindFilter === 'story' ? 'selected' : ''}>Stories</option>
          <option value="prayer" ${wordKindFilter === 'prayer' ? 'selected' : ''}>Prayer List</option>
        </select>
        <select id="wd-f-mood" class="select" style="width:auto">
          <option value="ALL">All Moods</option>
          ${WORD_MOODS.map((m) => `<option value="${m}" ${wordMoodFilter === m ? 'selected' : ''}>${m}</option>`).join('')}
        </select>
        <select id="wd-f-lang" class="select" style="width:auto">
          <option value="ALL">All Languages</option>
          ${WORD_LANGS.map((l) => `<option value="${l.id}" ${wordLangFilter === l.id ? 'selected' : ''}>${l.label}</option>`).join('')}
        </select>
        <button type="button" class="btn btn-primary btn-sm" id="btn-add-word">+ Add Entry</button>
      </div>

      ${
        wordItems.length
          ? `<div class="exam-grid">
              ${wordItems
                .map(
                  (w) => `
                <article class="card word-card ${w.answered ? 'answered' : ''}">
                  <div class="card-header" style="margin-bottom:6px">
                    <div style="display:flex; gap:6px; flex-wrap:wrap">
                      <span class="badge badge-blue">${escapeHTML(w.kind.toUpperCase())}</span>
                      <span class="badge badge-subtle-dark">${escapeHTML(w.mood)}</span>
                      <span class="badge badge-subtle-dark">${w.lang === 'te' ? 'తెలుగు' : 'EN'}</span>
                      ${w.kind === 'prayer' && w.answered ? '<span class="badge badge-green">Answered</span>' : ''}
                    </div>
                    <button type="button" class="btn btn-ghost btn-sm" data-wd-speak="${escapeHTML(w.id)}" title="Speak aloud">🔊</button>
                  </div>
                  <h3 class="card-title">${escapeHTML(w.title)}</h3>
                  <p class="word-body">${escapeHTML(w.body)}</p>
                  <div class="action-row" style="margin-top:auto">
                    ${w.kind === 'prayer' ? `<button type="button" class="btn btn-secondary btn-sm" data-wd-ans="${escapeHTML(w.id)}">${w.answered ? 'Mark Open' : 'Mark Answered'}</button>` : ''}
                    <button type="button" class="btn btn-ghost btn-sm" data-wd-edit="${escapeHTML(w.id)}">Edit</button>
                    <button type="button" class="btn btn-ghost btn-sm" data-wd-del="${escapeHTML(w.id)}">Delete</button>
                  </div>
                </article>
              `
                )
                .join('')}
            </div>`
          : emptyStateHTML(
              'No Matching Entries',
              'Add your own verses, stories, or prayer requests in English or Telugu.',
              '<button type="button" class="btn btn-primary btn-sm" id="empty-add-word">+ Add First Entry</button>'
            )
      }
    `;

    viewEl.innerHTML = verseBannerHTML + tabsHTML + paneHTML;
    bindCommonHandlers(dailyVerse);

    viewEl.querySelector('#wd-search').oninput = (e) => { wordSearch = e.target.value; render(); };
    viewEl.querySelector('#wd-f-kind').onchange = (e) => { wordKindFilter = e.target.value; render(); };
    viewEl.querySelector('#wd-f-mood').onchange = (e) => { wordMoodFilter = e.target.value; render(); };
    viewEl.querySelector('#wd-f-lang').onchange = (e) => { wordLangFilter = e.target.value; render(); };
    viewEl.querySelector('#btn-add-word').onclick = () => openWordItemModal(wordKindFilter === 'ALL' ? 'verse' : wordKindFilter);
    viewEl.querySelector('#empty-add-word')?.addEventListener('click', () => openWordItemModal('prayer'));

    const wMap = new Map(wordItems.map((w) => [w.id, w]));
    viewEl.querySelectorAll('[data-wd-speak]').forEach((btn) => {
      btn.onclick = () => { const item = wMap.get(btn.dataset.wdSpeak); if (item) speakWordItem(item); };
    });
    viewEl.querySelectorAll('[data-wd-ans]').forEach((btn) => { btn.onclick = () => togglePrayerAnswered(btn.dataset.wdAns); });
    viewEl.querySelectorAll('[data-wd-edit]').forEach((btn) => {
      btn.onclick = () => { const item = wMap.get(btn.dataset.wdEdit); if (item) openWordItemModal(item.kind, item); };
    });
    viewEl.querySelectorAll('[data-wd-del]').forEach((btn) => {
      btn.onclick = async () => {
        const ok = await confirmDialog('Delete Entry', 'Remove this item from Word & Prayer?');
        if (ok) await deleteWordItem(btn.dataset.wdDel);
      };
    });

    restoreFocus();
  }

  function bindCommonHandlers(dailyVerse) {
    viewEl.querySelectorAll('[data-dtab]').forEach((btn) => {
      btn.onclick = () => { activeTab = btn.dataset.dtab; render(); };
    });
    viewEl.querySelector('#btn-speak-daily-verse')?.addEventListener('click', () => {
      if (dailyVerse) speakWordItem(dailyVerse);
    });
  }

  await render();

  const unsubs = [
    bus.on('diary:changed', render),
    bus.on('word:changed', render)
  ];

  return () => {
    detachFlip();
    revokeActiveBlobUrls();
    platform.tts.stop();
    unsubs.forEach((off) => off());
  };
}

import { db } from './core/db.js';
import { router } from './core/router.js';
import { todayISO, escapeHTML, formatDuration } from './core/util.js';
import { openModal, toast } from './core/ui.js';
import { normalizeText } from './keyword-index.js';
import { getTodaySlots, getLogsForDate, computeSlotStatus, getStreakAndProgress } from './schedule.js';
import { startTimer, stopAndSaveTimer, getActiveTimer } from './timers.js';
import { getMistakeStats } from './mistakes.js';
import { getDailyVerse } from './word.js';
import { unifiedSearch } from './search.js';
import { playAudioTrack, togglePlayPause, getPlayerState } from './media.js';
import { speakWarm, stopSpeaking, listenVoiceCommand } from './voice.js';

const chatHistory = [
  {
    role: 'assistant',
    text: 'Hi! Ask me about today’s schedule, start a focus timer, check due mistakes, play focus music, or search your diary & formulas (English or తెలుగు).'
  }
];

let speakReplies = false;

function matchesAny(norm, keywords) {
  return keywords.some((kw) => norm.includes(kw));
}

export async function processBrainQuery(rawInput = '') {
  const input = String(rawInput || '').trim();
  const norm = normalizeText(input);
  if (!norm) return { text: 'Type or speak a command to get started.' };

  if (matchesAny(norm, ['start timer', 'focus timer', 'study timer', 'pomodoro', 'టైమర్ స్టార్ట్', 'టైమర్ మొదలు'])) {
    const minsMatch = norm.match(/(\d{1,3})\s*(?:min|mins|minute|minutes|నిమిషాలు|m\b)?/);
    const minutes = minsMatch ? Math.max(5, Math.min(240, Number(minsMatch[1]))) : 45;
    const topicMatch = input.replace(/(?:start|focus|study)\s*timer|pomodoro|\d+\s*(?:mins?|minutes?)/gi, '').trim();
    const title = topicMatch || 'Smart Brain Focus';
    await startTimer({ title, mode: 'countdown', targetMinutes: minutes, openFocus: false });
    return {
      text: `Started a ${minutes}-minute focus timer for "${title}".`,
      actionLabel: 'Open Today',
      onAction: () => router.navigate('today')
    };
  }

  if (matchesAny(norm, ['stop timer', 'finish timer', 'end timer', 'టైమర్ ఆపు'])) {
    const active = getActiveTimer();
    if (!active) return { text: 'No study timer is running right now.' };
    const saved = await stopAndSaveTimer({ silent: true });
    return {
      text: saved
        ? `Stopped "${active.title}" and logged ${formatDuration(saved.durationSec)}.`
        : `Stopped "${active.title}" (under 10s, not logged).`
    };
  }

  if (matchesAny(norm, ['today', 'schedule', 'next slot', 'timetable', 'ఈరోజు', 'షెడ్యూల్', 'తర్వాత'])) {
    const dateISO = todayISO();
    const [slots, logs, stats] = await Promise.all([
      getTodaySlots(),
      getLogsForDate(dateISO),
      getStreakAndProgress(dateISO)
    ]);
    if (!slots.length) {
      return {
        text: `No slots scheduled for today yet. You have logged ${stats.todayMinutes} / ${stats.dailyGoalMin} min (streak: ${stats.streak} days).`,
        actionLabel: 'Edit Schedule',
        onAction: () => router.navigate('schedule')
      };
    }

    const now = new Date();
    const enriched = slots.map((s) => ({ s, st: computeSlotStatus(s, logs.get(s.id), now) }));
    const active = enriched.find((x) => x.st === 'active');
    const next = enriched.find((x) => x.st === 'upcoming');
    const done = enriched.filter((x) => x.st === 'done').length;

    const lines = [
      `Today: ${done}/${slots.length} slots done · ${stats.todayMinutes}/${stats.dailyGoalMin} min studied · ${stats.streak}-day streak.`
    ];
    if (active) lines.push(`Active now: ${active.s.title} (${active.s.start}–${active.s.end}).`);
    if (next) lines.push(`Up next: ${next.s.title} at ${next.s.start}.`);
    if (!active && !next) lines.push('All scheduled time blocks for today have passed.');

    return {
      text: lines.join('\n'),
      actionLabel: 'Open Today',
      onAction: () => router.navigate('today')
    };
  }

  if (matchesAny(norm, ['mistake', 'mistakes', 'weak', 'wrong', 'తప్పులు'])) {
    const stats = await getMistakeStats();
    return {
      text: `You have ${stats.total} logged mistakes (${stats.dueCount} due for spaced review) across ${stats.topics.length} topic(s).`,
      actionLabel: 'Open Mistake Log',
      onAction: () => router.navigate('progress', { tab: 'mistakes' })
    };
  }

  if (matchesAny(norm, ['formula', 'formulas', 'ఫార్ములా'])) {
    const count = (await db.getAll('formulas')).length;
    return {
      text: `You have ${count} formula card(s) saved for flashcard drills and strict alarms.`,
      actionLabel: 'Open Formula Cards',
      onAction: () => router.navigate('progress', { tab: 'formulas' })
    };
  }

  if (matchesAny(norm, ['verse', 'prayer', 'bible', 'word', 'వాక్యం', 'ప్రార్థన'])) {
    const v = await getDailyVerse();
    if (!v) return { text: 'No verses saved in your Word & Prayer library yet.' };
    return {
      text: `${v.title}: "${v.body}"`,
      actionLabel: 'Open Word & Prayer',
      onAction: () => router.navigate('diary', { tab: 'word' })
    };
  }

  if (matchesAny(norm, ['play music', 'focus music', 'play song', 'pause music', 'సంగీతం', 'పాట'])) {
    if (norm.includes('pause') || norm.includes('stop')) {
      const st = getPlayerState();
      if (st.playing) togglePlayPause();
      return { text: 'Paused the mini-player.' };
    }
    const ok = await playAudioTrack(null);
    return {
      text: ok ? 'Playing from your local Media Library in the mini-player dock.' : 'Upload audio tracks in Settings → Media Library first.',
      actionLabel: ok ? null : 'Open Media Library',
      onAction: ok ? null : () => router.navigate('settings', { tab: 'media' })
    };
  }

  if (matchesAny(norm, ['open mock', 'mock test', 'exam', 'మాక్ టెస్ట్'])) {
    router.navigate('mocktests');
    return { text: 'Opening Mock Tests library.' };
  }
  if (matchesAny(norm, ['open diary', 'write diary', 'డైరీ'])) {
    router.navigate('diary', { tab: 'write' });
    return { text: 'Opening Diary write view.' };
  }
  if (matchesAny(norm, ['open syllabus', 'syllabus', 'సిలబస్'])) {
    router.navigate('progress', { tab: 'syllabus' });
    return { text: 'Opening Syllabus Tree.' };
  }
  if (matchesAny(norm, ['progress', 'analytics'])) {
    router.navigate('progress', { tab: 'analytics' });
    return { text: 'Opening Analytics & Progress.' };
  }
  if (matchesAny(norm, ['backup', 'settings', 'సెట్టింగులు'])) {
    router.navigate('settings', { tab: 'backup' });
    return { text: 'Opening Backup & Restore settings.' };
  }

  const searchRes = await unifiedSearch(input, { limit: 4 });
  if (searchRes.results.length) {
    const top = searchRes.results[0];
    const summaryLines = searchRes.results.map(
      (r, idx) => `${idx + 1}. [${r.store.toUpperCase()}] ${r.title} — ${r.snippet.slice(0, 95)}`
    );
    return {
      text: `Found ${searchRes.results.length} matches in your offline vault:\n${summaryLines.join('\n')}`,
      actionLabel: `Open ${top.store}`,
      onAction: () => router.navigate(top.route, top.params || {})
    };
  }

  const counts = await Promise.all([
    db.getAll('exams').then((r) => r.length),
    db.getAll('diary').then((r) => r.length)
  ]);

  return {
    text: `I couldn’t find a direct match for "${input}" (vault has ${counts[0]} exams & ${counts[1]} diary pages). Try "today’s schedule", "start timer 45 min", "mistakes due", or "daily verse".`
  };
}

export function openBrainModal() {
  openModal({
    title: 'Jedidiah Smart Brain (Offline EN / తెలుగు)',
    bodyHTML: `
      <div class="brain-wrap">
        <div class="brain-quick-chips">
          <button type="button" class="day-filter-btn" data-bq="What is my schedule today?">Today’s Plan</button>
          <button type="button" class="day-filter-btn" data-bq="Start timer 45 min Study">45m Focus Timer</button>
          <button type="button" class="day-filter-btn" data-bq="How many mistakes are due?">Mistakes Due</button>
          <button type="button" class="day-filter-btn" data-bq="Daily verse">Daily Verse</button>
          <button type="button" class="day-filter-btn" data-bq="Play focus music">Focus Music</button>
        </div>

        <div id="brain-log" class="brain-log"></div>

        <form id="brain-form" class="brain-input-row">
          <input id="brain-input" class="input" type="text" placeholder="Ask or command in English / తెలుగు..." autocomplete="off" />
          <button type="button" class="btn btn-secondary btn-sm" id="brain-mic-btn" title="Voice input">🎤</button>
          <button type="submit" class="btn btn-primary btn-sm">Send</button>
        </form>

        <div style="display:flex; justify-content:space-between; align-items:center; margin-top:8px">
          <label class="check-inline" style="font-size:12px">
            <input id="brain-tts-toggle" type="checkbox" ${speakReplies ? 'checked' : ''} />
            <span>Speak replies aloud (TTS)</span>
          </label>
          <button type="button" class="btn btn-ghost btn-sm" id="brain-clear-btn">Clear Chat</button>
        </div>
      </div>
    `,
    onMount: (card, close) => {
      card.style.width = 'min(620px, 100%)';
      const logEl = card.querySelector('#brain-log');
      const inputEl = card.querySelector('#brain-input');

      function renderChat() {
        logEl.innerHTML = chatHistory
          .map(
            (msg, idx) => `
          <div class="brain-msg ${msg.role}">
            <div class="brain-bubble">${escapeHTML(msg.text).replace(/\n/g, '<br/>')}</div>
            ${
              msg.actionLabel
                ? `<button type="button" class="btn btn-secondary btn-sm" style="margin-top:6px" data-brain-act="${idx}">${escapeHTML(msg.actionLabel)} →</button>`
                : ''
            }
          </div>
        `
          )
          .join('');
        logEl.scrollTop = logEl.scrollHeight;

        logEl.querySelectorAll('[data-brain-act]').forEach((btn) => {
          btn.onclick = () => {
            const m = chatHistory[Number(btn.dataset.brainAct)];
            close();
            m?.onAction?.();
          };
        });
      }

      async function sendQuery(text) {
        const clean = String(text || '').trim();
        if (!clean) return;
        chatHistory.push({ role: 'user', text: clean });
        renderChat();

        const reply = await processBrainQuery(clean);
        chatHistory.push({ role: 'assistant', ...reply });
        renderChat();

        if (speakReplies) speakWarm(reply.text);
      }

      renderChat();

      card.querySelector('#brain-form').onsubmit = async (e) => {
        e.preventDefault();
        const q = inputEl.value;
        inputEl.value = '';
        await sendQuery(q);
      };

      card.querySelectorAll('[data-bq]').forEach((btn) => {
        btn.onclick = () => sendQuery(btn.dataset.bq);
      });

      card.querySelector('#brain-mic-btn').onclick = async () => {
        try {
          toast('Listening...', 'info', 1800);
          const transcript = await listenVoiceCommand('en-IN');
          if (transcript) await sendQuery(transcript);
        } catch (err) {
          toast(`Voice input unavailable: ${err.message}`, 'error');
        }
      };

      card.querySelector('#brain-tts-toggle').onchange = (e) => {
        speakReplies = e.target.checked;
        if (!speakReplies) stopSpeaking();
      };

      card.querySelector('#brain-clear-btn').onclick = () => {
        chatHistory.splice(1);
        renderChat();
      };

      setTimeout(() => inputEl.focus(), 60);
    },
    actions: [{ label: 'Close', className: 'btn-ghost', onClick: (close) => { stopSpeaking(); close(); } }]
  });
}

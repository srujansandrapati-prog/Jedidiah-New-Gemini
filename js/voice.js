import { db } from './core/db.js';
import { platform } from './platform.js';

let cachedVoices = [];
let prefs = { enabled: true, voiceURI: '', rate: 0.94, pitch: 1.0 };

function refreshVoices() {
  if (!('speechSynthesis' in window)) return [];
  cachedVoices = window.speechSynthesis.getVoices() || [];
  return cachedVoices;
}

export async function initVoice() {
  const saved = await db.getSetting('voicePrefs', null);
  if (saved && typeof saved === 'object') prefs = { ...prefs, ...saved };
  refreshVoices();
  if ('speechSynthesis' in window) window.speechSynthesis.onvoiceschanged = refreshVoices;
  return prefs;
}

export function getVoicePrefs() {
  return { ...prefs };
}

export async function saveVoicePrefs(patch) {
  prefs = {
    ...prefs,
    enabled: patch.enabled !== undefined ? Boolean(patch.enabled) : prefs.enabled,
    voiceURI: patch.voiceURI !== undefined ? String(patch.voiceURI) : prefs.voiceURI,
    rate: Number.isFinite(Number(patch.rate)) ? Math.max(0.6, Math.min(1.5, Number(patch.rate))) : prefs.rate,
    pitch: Number.isFinite(Number(patch.pitch)) ? Math.max(0.7, Math.min(1.4, Number(patch.pitch))) : prefs.pitch
  };
  await db.setSetting('voicePrefs', prefs);
  return prefs;
}

export function listAvailableVoices() {
  if (!cachedVoices.length) refreshVoices();
  return cachedVoices;
}

export function hasTeluguVoice() {
  return listAvailableVoices().some((v) => /^te(-|_|$)/i.test(v.lang));
}

function pickBestVoice(langHint = 'en-IN') {
  const voices = listAvailableVoices();
  if (!voices.length) return null;

  if (/^te/i.test(langHint)) {
    return voices.find((v) => /^te(-|_|$)/i.test(v.lang)) || null;
  }

  if (prefs.voiceURI) {
    const exact = voices.find((v) => v.voiceURI === prefs.voiceURI);
    if (exact) return exact;
  }

  return (
    voices.find((v) => /en-IN/i.test(v.lang)) ||
    voices.find((v) => /en-GB|en-US/i.test(v.lang)) ||
    voices[0]
  );
}

export function speakWarm(text, { lang = 'en-IN', force = false } = {}) {
  const clean = String(text || '').trim();
  if (!clean || (!prefs.enabled && !force)) return { spoke: false, reason: 'disabled' };
  if (!('speechSynthesis' in window)) return { spoke: false, reason: 'unsupported' };

  const containsTelugu = /[\u0C00-\u0C7F]/.test(clean);
  const targetLang = containsTelugu ? 'te-IN' : lang;
  const chosenVoice = pickBestVoice(targetLang);

  if (containsTelugu && !chosenVoice) {
    return { spoke: false, reason: 'no-telugu-voice' };
  }

  window.speechSynthesis.cancel();
  const utter = new SpeechSynthesisUtterance(clean);
  utter.lang = chosenVoice?.lang || targetLang;
  utter.rate = prefs.rate;
  utter.pitch = prefs.pitch;
  if (chosenVoice) utter.voice = chosenVoice;

  window.speechSynthesis.speak(utter);
  return { spoke: true, voice: chosenVoice?.name || utter.lang };
}

export function stopSpeaking() {
  if ('speechSynthesis' in window) window.speechSynthesis.cancel();
}

export async function listenVoiceCommand(lang = 'en-IN') {
  stopSpeaking();
  return platform.stt.listenOnce(lang);
}

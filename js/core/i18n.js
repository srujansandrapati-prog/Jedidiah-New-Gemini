import { db } from './db.js';
import { bus } from './bus.js';

const DICT = {
  en: {
    'nav.today': 'Today',
    'nav.schedule': 'Schedule',
    'nav.mocktests': 'Mock Tests',
    'nav.progress': 'Syllabus & Progress',
    'nav.diary': 'Diary',
    'nav.settings': 'Settings',
    'common.save': 'Save',
    'common.cancel': 'Cancel',
    'common.delete': 'Delete',
    'common.offlineReady': 'Offline-first storage active'
  },
  te: {
    'nav.today': 'ఈరోజు',
    'nav.schedule': 'షెడ్యూల్',
    'nav.mocktests': 'మాక్ టెస్టులు',
    'nav.progress': 'సిలబస్ & ప్రగతి',
    'nav.diary': 'డైరీ',
    'nav.settings': 'సెట్టింగులు',
    'common.save': 'సేవ్',
    'common.cancel': 'రద్దు',
    'common.delete': 'తొలగించు',
    'common.offlineReady': 'ఆఫ్‌లైన్ స్టోరేజ్ సిద్ధంగా ఉంది'
  }
};

let currentLang = 'en';

export async function initI18n() {
  currentLang = await db.getSetting('lang', 'en');
  document.documentElement.lang = currentLang;
  applyTranslations();
}

export function getLang() {
  return currentLang;
}

export function t(key, fallback = key) {
  return DICT[currentLang]?.[key] || DICT.en[key] || fallback;
}

export async function setLang(lang) {
  currentLang = lang === 'te' ? 'te' : 'en';
  await db.setSetting('lang', currentLang);
  document.documentElement.lang = currentLang;
  applyTranslations();
  bus.emit('lang:changed', currentLang);
}

export function applyTranslations(root = document) {
  root.querySelectorAll('[data-i18n]').forEach((el) => {
    const key = el.getAttribute('data-i18n');
    el.textContent = t(key, el.textContent);
  });
}

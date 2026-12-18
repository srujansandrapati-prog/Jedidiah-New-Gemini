const CACHE_NAME = 'jedidiah-shell-v2';

const CORE_ASSETS = [
  './',
  './index.html',
  './manifest.webmanifest',
  './icons/icon.svg',
  './css/app.css',
  './css/exam.css',
  './css/diary.css',
  './js/main.js',
  './js/platform.js',
  './js/core/util.js',
  './js/core/bus.js',
  './js/core/db.js',
  './js/core/migrate.js',
  './js/core/i18n.js',
  './js/core/ui.js',
  './js/core/router.js',
  './js/profiles.js',
  './js/schedule.js',
  './js/timetable-importer.js',
  './js/timers.js',
  './js/alarms.js',
  './js/challenges.js',
  './js/alarm-overlay.js',
  './js/marking.js',
  './js/diagrams.js',
  './js/rich-content.js',
  './js/question-importer.js',
  './js/exam-engine.js',
  './js/syllabus.js',
  './js/syllabus-importer.js',
  './js/mistakes.js',
  './js/formulas.js',
  './js/study-log.js',
  './js/analytics.js',
  './js/day-snapshot.js',
  './js/diary.js',
  './js/page-flip.js',
  './js/keyword-index.js',
  './js/embed-worker.js',
  './js/search.js',
  './js/word.js',
  './js/media.js',
  './js/voice.js',
  './js/brain.js',
  './js/backup.js',
  './js/legacy-import.js',
  './js/cloud.js',
  './js/views/today.js',
  './js/views/schedule.js',
  './js/views/mocktests.js',
  './js/views/progress.js',
  './js/views/diary-view.js',
  './js/views/settings.js'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then((cache) =>
        Promise.allSettled(
          CORE_ASSETS.map((asset) =>
            cache.add(asset).catch((err) => console.warn(`[SW] skip precache ${asset}:`, err.message))
          )
        )
      )
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
      )
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  if (req.mode === 'navigate') {
    event.respondWith(
      fetch(req)
        .then((res) => {
          if (res && res.status === 200) {
            const copy = res.clone();
            caches.open(CACHE_NAME).then((c) => c.put('./index.html', copy));
          }
          return res;
        })
        .catch(() => caches.match('./index.html'))
    );
    return;
  }

  event.respondWith(
    caches.match(req).then((cached) => {
      const networkFetch = fetch(req)
        .then((res) => {
          if (res && res.status === 200) {
            const copy = res.clone();
            caches.open(CACHE_NAME).then((c) => c.put(req, copy));
          }
          return res;
        })
        .catch(() => cached);

      return cached || networkFetch;
    })
  );
});

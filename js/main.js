import { db } from './core/db.js';
import { runMigrations } from './core/migrate.js';
import { initI18n, getLang, setLang, t } from './core/i18n.js';
import { router } from './core/router.js';
import { bus } from './core/bus.js';
import { emptyStateHTML, toast } from './core/ui.js';
import { platform } from './platform.js';
import { initTimers } from './timers.js';
import { initAlarms } from './alarms.js';
import { initVoice } from './voice.js';
import { initMedia } from './media.js';
import { openBrainModal } from './brain.js';
import { isCloudSyncEnabled, initCloud } from './cloud.js';

const ROUTE_META = {
  today: { module: './views/today.js', titleKey: 'nav.today' },
  schedule: { module: './views/schedule.js', titleKey: 'nav.schedule' },
  mocktests: { module: './views/mocktests.js', titleKey: 'nav.mocktests' },
  progress: { module: './views/progress.js', titleKey: 'nav.progress' },
  diary: { module: './views/diary-view.js', titleKey: 'nav.diary' },
  settings: { module: './views/settings.js', titleKey: 'nav.settings' }
};

function createLazyRoute(name, meta) {
  return async (ctx) => {
    document.getElementById('page-title').textContent = t(meta.titleKey, name);
    closeMobileDrawer();
    try {
      const mod = await import(meta.module);
      if (typeof mod.mount === 'function') return await mod.mount(ctx);
    } catch (err) {
      console.error(`[Route:${name}]`, err);
      ctx.viewEl.innerHTML = emptyStateHTML(`${t(meta.titleKey)} failed to load`, err?.message || 'Check console.');
    }
  };
}

function closeMobileDrawer() {
  document.getElementById('app').classList.remove('mobile-nav-open');
  document.getElementById('sidebar-backdrop').hidden = true;
}

async function initShellControls() {
  const app = document.getElementById('app');
  const backdrop = document.getElementById('sidebar-backdrop');
  const collapseBtn = document.getElementById('sidebar-collapse-btn');
  const mobileMenuBtn = document.getElementById('mobile-menu-btn');
  const langBtn = document.getElementById('lang-toggle-btn');
  const runtimeBadge = document.getElementById('runtime-badge');
  const navList = document.getElementById('nav-list');

  runtimeBadge.textContent = platform.isNative ? 'Android' : 'Web';

  if (navList && !document.getElementById('nav-brain-btn')) {
    const brainBtn = document.createElement('button');
    brainBtn.id = 'nav-brain-btn';
    brainBtn.type = 'button';
    brainBtn.className = 'nav-item nav-item-btn';
    brainBtn.innerHTML = `<span class="nav-icon" aria-hidden="true">✦</span><span class="nav-label">Smart Brain</span>`;
    brainBtn.onclick = () => { closeMobileDrawer(); openBrainModal(); };
    navList.appendChild(brainBtn);
  }

  const collapsed = await db.getSetting('sidebarCollapsed', false);
  app.classList.toggle('sidebar-collapsed', Boolean(collapsed));

  collapseBtn.addEventListener('click', async () => {
    const next = !app.classList.contains('sidebar-collapsed');
    app.classList.toggle('sidebar-collapsed', next);
    await db.setSetting('sidebarCollapsed', next);
  });

  mobileMenuBtn.addEventListener('click', () => {
    app.classList.add('mobile-nav-open');
    backdrop.hidden = false;
  });

  backdrop.addEventListener('click', closeMobileDrawer);

  langBtn.addEventListener('click', async () => {
    const next = getLang() === 'en' ? 'te' : 'en';
    await setLang(next);
    const meta = ROUTE_META[router.currentRoute];
    if (meta) document.getElementById('page-title').textContent = t(meta.titleKey);
    toast(next === 'te' ? 'తెలుగు UI సిద్ధం' : 'Switched to English', 'success');
  });

  bus.on('lang:changed', () => {
    const meta = ROUTE_META[router.currentRoute];
    if (meta) document.getElementById('page-title').textContent = t(meta.titleKey);
  });
}

function registerServiceWorker() {
  if (!platform.isNative && 'serviceWorker' in navigator) {
    navigator.serviceWorker.register('./sw.js').catch((err) => console.warn('[SW]', err));
  }
}

async function boot() {
  try {
    await runMigrations();
    await initI18n();
    await initShellControls();
    await initVoice();
    initMedia();
    await initTimers();
    await initAlarms();

    for (const [name, meta] of Object.entries(ROUTE_META)) {
      router.register(name, createLazyRoute(name, meta));
    }

    router.start('today');
    registerServiceWorker();

    if (navigator.onLine && (await isCloudSyncEnabled())) {
      initCloud({ silent: true }).catch(() => {});
    }
  } catch (err) {
    console.error('[Jedidiah Boot Error]', err);
    document.getElementById('view').innerHTML = emptyStateHTML('Startup Error', err.message);
  }
}

boot();

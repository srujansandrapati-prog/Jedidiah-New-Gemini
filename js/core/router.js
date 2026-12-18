import { bus } from './bus.js';

class Router {
  constructor() {
    this.routes = new Map();
    this.currentCleanup = null;
    this.currentRoute = null;
  }

  register(name, loader) {
    this.routes.set(name, loader);
  }

  navigate(route, params = {}) {
    const query = new URLSearchParams(params).toString();
    const target = query ? `#${route}?${query}` : `#${route}`;
    if (window.location.hash === target) {
      this._resolve();
    } else {
      window.location.hash = target;
    }
  }

  start(defaultRoute = 'today') {
    this.defaultRoute = defaultRoute;
    window.addEventListener('hashchange', () => this._resolve());
    this._resolve();
  }

  parseHash() {
    const raw = (window.location.hash || `#${this.defaultRoute}`).slice(1);
    const [path, qs = ''] = raw.split('?');
    const name = this.routes.has(path) ? path : this.defaultRoute;
    const params = Object.fromEntries(new URLSearchParams(qs).entries());
    return { name, params };
  }

  async _resolve() {
    const { name, params } = this.parseHash();
    const viewEl = document.getElementById('view');
    const actionsEl = document.getElementById('topbar-actions');

    if (typeof this.currentCleanup === 'function') {
      try {
        this.currentCleanup();
      } catch (err) {
        console.error('[Router cleanup]', err);
      }
      this.currentCleanup = null;
    }

    actionsEl.innerHTML = '';
    this.currentRoute = name;

    document.querySelectorAll('.nav-item').forEach((el) => {
      el.classList.toggle('active', el.dataset.route === name);
    });

    const loader = this.routes.get(name);
    if (!loader) return;

    try {
      const cleanup = await loader({ viewEl, actionsEl, params, route: name });
      this.currentCleanup = cleanup || null;
      bus.emit('route:changed', { route: name, params });
    } catch (err) {
      console.error(`[Router:${name}]`, err);
      viewEl.innerHTML = `<div class="card"><h3>View failed to load</h3><p>${err.message}</p></div>`;
    }
  }
}

export const router = new Router();

import { db } from './core/db.js';
import { bus } from './core/bus.js';

const Cap = window.Capacitor || null;
const isNative = Boolean(Cap?.isNativePlatform?.());
const Plugins = Cap?.Plugins || {};
let _wakeLockSentinel = null;

export const platform = {
  isNative,

  alarms: {
    async sync(alarmList = []) {
      if (isNative && Plugins.JonathanAlarm?.syncAlarms) {
        return Plugins.JonathanAlarm.syncAlarms({ alarms: JSON.stringify(alarmList) });
      }
      bus.emit('web-alarms:synced', alarmList);
      return { ok: true, mode: 'web' };
    },

    async cancel(id) {
      if (isNative && Plugins.JonathanAlarm?.cancelAlarm) {
        return Plugins.JonathanAlarm.cancelAlarm({ id });
      }
      return { ok: true };
    },

    async stopRinging() {
      if (isNative && Plugins.JonathanAlarm?.stopRinging) {
        return Plugins.JonathanAlarm.stopRinging();
      }
      return { ok: true };
    },

    async getPending() {
      if (isNative && Plugins.JonathanAlarm?.getPending) {
        return Plugins.JonathanAlarm.getPending();
      }
      return {};
    },

    onTriggered(callback) {
      if (isNative && Plugins.JonathanAlarm?.addListener) {
        return Plugins.JonathanAlarm.addListener('alarmTriggered', callback);
      }
      return bus.on('web-alarms:triggered', callback);
    },

    async permissions() {
      if (isNative && Plugins.JonathanAlarm?.checkPermissions) {
        return Plugins.JonathanAlarm.checkPermissions();
      }
      const notif = typeof Notification !== 'undefined' ? Notification.permission : 'denied';
      return { exactAlarm: true, fullScreen: false, notification: notif };
    }
  },

  tts: {
    speak(text, { lang = 'en-IN', rate = 0.95 } = {}) {
      if (!('speechSynthesis' in window)) return;
      window.speechSynthesis.cancel();
      const utter = new SpeechSynthesisUtterance(text);
      utter.lang = lang;
      utter.rate = rate;
      window.speechSynthesis.speak(utter);
    },
    stop() {
      if ('speechSynthesis' in window) window.speechSynthesis.cancel();
    }
  },

  stt: {
    listenOnce(lang = 'en-IN') {
      return new Promise((resolve, reject) => {
        const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
        if (!SR) return reject(new Error('Speech recognition unavailable on this device'));
        const rec = new SR();
        rec.lang = lang;
        rec.interimResults = false;
        rec.maxAlternatives = 1;
        rec.onresult = (e) => resolve(e.results[0][0].transcript);
        rec.onerror = (e) => reject(new Error(e.error));
        rec.start();
      });
    }
  },

  files: {
    async saveZip(blob, filename = 'jedidiah-backup.zip') {
      if (isNative && Plugins.Filesystem && Plugins.Share) {
        const base64 = await blobToBase64(blob);
        const written = await Plugins.Filesystem.writeFile({
          path: filename,
          data: base64,
          directory: 'CACHE'
        });
        await Plugins.Share.share({ title: filename, url: written.uri });
        return { shared: true, uri: written.uri };
      }
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 5000);
      return { downloaded: true };
    },

    pickFile(accept = '*/*') {
      return new Promise((resolve) => {
        const input = document.createElement('input');
        input.type = 'file';
        input.accept = accept;
        input.onchange = () => resolve(input.files?.[0] || null);
        input.click();
      });
    }
  },

  media: {
    async put(record) {
      if (isNative && Plugins.Filesystem && record.blob) {
        const ext = (record.mime || 'application/octet-stream').split('/')[1]?.replace(/[^a-z0-9]/gi, '') || 'bin';
        const path = `media/${record.id}.${ext}`;
        const base64 = await blobToBase64(record.blob);
        await Plugins.Filesystem.writeFile({ path, data: base64, directory: 'DATA', recursive: true });
        const { blob, ...meta } = record;
        return db.put('media', { ...meta, nativePath: path });
      }
      return db.put('media', record);
    },

    async getUrl(id) {
      const rec = await db.get('media', id);
      if (!rec) return null;
      if (rec.nativePath && isNative && Plugins.Filesystem) {
        const uri = await Plugins.Filesystem.getUri({ path: rec.nativePath, directory: 'DATA' });
        return Cap.convertFileSrc(uri.uri);
      }
      if (rec.blob) return URL.createObjectURL(rec.blob);
      return null;
    }
  },

  app: {
    onBack(handler) {
      if (isNative && Plugins.App?.addListener) {
        return Plugins.App.addListener('backButton', handler);
      }
      return { remove() {} };
    }
  },

  wakeLock: {
    async acquire() {
      try {
        if ('wakeLock' in navigator) _wakeLockSentinel = await navigator.wakeLock.request('screen');
      } catch {}
    },
    async release() {
      if (_wakeLockSentinel) {
        await _wakeLockSentinel.release().catch(() => {});
        _wakeLockSentinel = null;
      }
    }
  },

  async notify(title, body) {
    if (typeof Notification === 'undefined') return;
    if (Notification.permission === 'default') await Notification.requestPermission();
    if (Notification.permission === 'granted') {
      new Notification(title, { body, icon: './icons/icon.svg' });
    }
  }
};

function blobToBase64(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onloadend = () => resolve(String(reader.result).split(',')[1]);
    reader.onerror = reject;
    reader.readAsDataURL(blob);
  });
}

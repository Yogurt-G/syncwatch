import { defineStore } from 'pinia';
import { ref } from 'vue';
import { api, ApiError } from '@/api/http';
import type { WebdavEntry } from '@/types';

export const useWebdavStore = defineStore('webdav', () => {
  const config = ref<{ url: string; username: string; hasPassword: boolean; global?: boolean } | null>(null);
  const loaded = ref(false);
  const saving = ref(false);

  // 文件浏览状态（供房间内模态使用）
  const path = ref('/');
  const entries = ref<WebdavEntry[]>([]);
  const browsing = ref(false);
  const browseError = ref('');
  const history = ref<string[]>([]);

  async function loadConfig() {
    config.value = await api.getWebdav();
    loaded.value = true;
    return config.value;
  }

  async function save(p: { url: string; username: string; password?: string }) {
    saving.value = true;
    try {
      await api.putWebdav(p);
      await loadConfig();
    } finally {
      saving.value = false;
    }
  }

  async function remove() {
    await api.deleteWebdav();
    config.value = null;
  }

  async function browse(p: string, pushHistory = true) {
    browsing.value = true;
    browseError.value = '';
    try {
      if (pushHistory && p !== path.value) history.value.push(path.value);
      const r = await api.listWebdav(p);
      path.value = r.path;
      entries.value = r.entries;
    } catch (e) {
      browseError.value = (e as ApiError).message;
      if (history.value.length) history.value.pop();
    } finally {
      browsing.value = false;
    }
  }

  function up() {
    if (path.value === '/') return;
    const parent = path.value.replace(/\/[^/]+$/, '') || '/';
    void browse(parent, false);
  }

  function back() {
    const prev = history.value.pop();
    if (prev !== undefined) void browse(prev, false);
  }

  function reset() {
    path.value = '/';
    entries.value = [];
    history.value = [];
    browseError.value = '';
  }

  return { config, loaded, saving, path, entries, browsing, browseError, history, loadConfig, save, remove, browse, up, back, reset };
});

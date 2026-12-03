import { defineStore } from 'pinia';
import { ref } from 'vue';
import { api } from '@/api/http';
import type { Me } from '@/types';

export const useUserStore = defineStore('user', () => {
  const me = ref<Me | null>(null);
  const loading = ref(false);
  const error = ref('');

  async function load(force = false) {
    if (me.value && !force) return me.value;
    loading.value = true;
    error.value = '';
    try {
      me.value = await api.me();
    } catch (e) {
      error.value = (e as Error).message;
    } finally {
      loading.value = false;
    }
    return me.value;
  }

  async function setNickname(nickname: string) {
    const r = await api.setNickname(nickname);
    if (me.value) me.value.user = r.user;
    return r.user;
  }

  return { me, loading, error, load, setNickname };
});

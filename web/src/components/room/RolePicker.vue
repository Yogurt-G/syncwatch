<script setup lang="ts">
import { computed } from 'vue';
import type { RoleSeat } from '@/types';

/** 四个固定角色预设：进站选一个；选已被占用的角色会把对方顶掉 */
const ROLES = [
  { id: 0, name: '呆瓜', emoji: '🤪', color: '#f5a524' },
  { id: 1, name: '冰箱太毒', emoji: '🧊', color: '#3bb3f0' },
  { id: 2, name: 'q+1', emoji: '➕', color: '#8e6cff' },
  { id: 3, name: '马德堡', emoji: '🐴', color: '#42c98a' },
];

const props = defineProps<{ seats: RoleSeat[]; busy?: boolean; error?: string; evictedText?: string }>();
const emit = defineEmits<{ pick: [role: number] }>();

const cards = computed(() =>
  ROLES.map((r) => {
    const seat = props.seats.find((s) => s.role === r.id);
    return { ...r, seat };
  }),
);
</script>

<template>
  <div class="picker">
    <div class="card picker-card">
      <div class="logo">同映</div>
      <h2 v-if="evictedText" class="evicted">{{ evictedText }}</h2>
      <h2 v-else>选一个角色入座</h2>
      <p class="muted small">一共 4 个座位，同时最多 4 个人看；选一个已被占用的座位会把对方顶掉。</p>

      <div class="roles">
        <button v-for="r in cards" :key="r.id" class="role" :style="{ '--c': r.color }" :disabled="busy" @click="emit('pick', r.id)">
          <div class="emoji">{{ r.emoji }}</div>
          <div class="name">{{ r.name }}</div>
          <div class="seat">
            <template v-if="!r.seat?.userId">空位 · 入座</template>
            <template v-else>{{ r.seat.online ? '在看中' : '离线' }} · 顶替</template>
          </div>
        </button>
      </div>

      <div v-if="error" class="alert">{{ error }}</div>
      <div v-else-if="busy" class="muted small">入座中…</div>
    </div>
  </div>
</template>

<style scoped>
.picker { min-height: 100%; display: grid; place-items: center; padding: 24px; }
.picker-card { width: min(720px, 94vw); text-align: center; }
.logo { font-weight: 800; font-size: 22px; letter-spacing: 0.3em; color: var(--accent-2); margin-bottom: 10px; }
h2 { margin: 0 0 6px; font-size: 20px; }
h2.evicted { color: #f5a524; }
.roles { display: grid; grid-template-columns: repeat(auto-fit, minmax(140px, 1fr)); gap: 12px; margin: 22px 0 14px; }
.role { background: var(--bg-3); border: 2px solid var(--border); border-radius: 16px; padding: 18px 10px 14px; color: var(--text); cursor: pointer; transition: transform 0.12s, border-color 0.12s; }
.role:hover:not(:disabled) { transform: translateY(-3px); border-color: var(--c); }
.role:disabled { opacity: 0.6; cursor: wait; }
.emoji { font-size: 40px; line-height: 1; filter: drop-shadow(0 4px 10px color-mix(in srgb, var(--c) 60%, transparent)); }
.name { margin-top: 10px; font-size: 17px; font-weight: 700; color: var(--c); }
.seat { margin-top: 4px; font-size: 12px; color: var(--text-dim); }
</style>

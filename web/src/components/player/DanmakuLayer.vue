<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { usePlayerStore } from '@/stores/player';
import type { DanmakuItem } from '@/types';

/**
 * 外挂弹幕层：按播放进度从 player.danmaku（已按时间排序）里顺序取条目，
 * 滚动弹幕用 CSS 动画从右往左，暂停时动画同步暂停；轨道分配避免同屏重叠。
 */
interface Live {
  id: number;
  x: string;
  m: number;
  fs: number;
  color: string;
  top: number;
  dist: number;
  life: number;
  born: number;
}

const player = usePlayerStore();
const layerEl = ref<HTMLElement | null>(null);
const live = ref<Live[]>([]);
const pausedCls = ref(true);

const SCROLL_LIFE = 8; // 滚动弹幕从进入到完全划出的时长（秒，媒体时间）
const FIX_LIFE = 4; // 顶部/底部固定弹幕停留时长
const FIX_LANES = 4;

let nextId = 1;
let raf = 0;
let cursor = 0;
let lastCt = -1;
let w = 0;
let h = 0;
let ro: ResizeObserver | undefined;
let scrollFree: number[] = [];
let topFree: number[] = [];
let bottomFree: number[] = [];

function laneH() {
  return Math.max(26, Math.round(h / 22));
}
function scrollLanes() {
  return Math.max(4, Math.floor((h * 0.9) / laneH()));
}
function resetLanes() {
  scrollFree = Array(scrollLanes()).fill(-1e9);
  topFree = Array(FIX_LANES).fill(-1e9);
  bottomFree = Array(FIX_LANES).fill(-1e9);
}
function clearAll(ct: number) {
  live.value = [];
  cursor = lowerBound(ct);
  resetLanes();
}
function lowerBound(t: number) {
  const a = player.danmaku;
  let lo = 0;
  let hi = a.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (a[mid].t < t - 0.3) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}
/** 估算文字宽度：CJK 约 1em，其余约 0.56em */
function textWidth(x: string, fs: number) {
  let em = 0;
  for (const ch of x) em += ch.charCodeAt(0) > 0x2e80 ? 1 : 0.56;
  return em * fs + 24;
}
function takeLane(arr: number[], now: number): number {
  let best = 0;
  for (let i = 0; i < arr.length; i++) {
    if (arr[i] <= now) return i;
    if (arr[i] < arr[best]) best = i;
  }
  return best; // 全满：选最早空出的轨道，宁可叠一点也不丢弹幕
}

function spawn(it: DanmakuItem, ct: number) {
  const base = Math.min(30, Math.max(18, h / 26));
  const fs = Math.round(base * (it.s / 25));
  const color = `#${Math.max(0, Math.min(0xffffff, it.c)).toString(16).padStart(6, '0')}`;
  const lh = laneH();
  let top = 0;
  let dist = 0;
  let life = SCROLL_LIFE;
  if (it.m === 5 || it.m === 4) {
    const arr = it.m === 5 ? topFree : bottomFree;
    const lane = takeLane(arr, ct);
    arr[lane] = ct + FIX_LIFE;
    top = it.m === 5 ? 8 + lane * lh : h - h * 0.08 - (lane + 1) * lh;
    life = FIX_LIFE;
  } else {
    const tw = textWidth(it.x, fs);
    const lane = takeLane(scrollFree, ct);
    scrollFree[lane] = ct + SCROLL_LIFE * (tw / (w + tw));
    top = 8 + lane * lh;
    dist = -(w + tw);
  }
  live.value.push({ id: nextId++, x: it.x, m: it.m, fs, color, top, dist, life, born: performance.now() });
}

function styleOf(l: Live) {
  const fixed = l.m === 4 || l.m === 5;
  return {
    top: `${l.top}px`,
    'font-size': `${l.fs}px`,
    color: l.color,
    '--life': `${l.life}s`,
    '--dist': fixed ? '0px' : `${l.dist}px`,
  };
}

function tick() {
  raf = requestAnimationFrame(tick);
  const v = player.video as HTMLVideoElement | null;
  const ct = v ? v.currentTime : player.currentTime;
  const playing = player.isPlaying && player.danmakuOn;
  pausedCls.value = !playing;

  // 拖动进度（后退或大步前进）：清屏并把游标对到新位置
  if (lastCt < 0 || ct < lastCt - 1.5 || ct - lastCt > 5) clearAll(ct);
  lastCt = ct;

  const now = performance.now();
  if (live.value.length) live.value = live.value.filter((l) => now - l.born < l.life * 1000 + 400);

  if (!playing) return;
  const items = player.danmaku;
  while (cursor < items.length && items[cursor].t <= ct) {
    spawn(items[cursor], ct);
    cursor++;
  }
}

watch(() => player.danmaku, () => clearAll(player.currentTime));
watch(() => player.danmakuOn, (on) => { if (!on) live.value = []; });

onMounted(() => {
  const el = layerEl.value;
  if (el) {
    w = el.clientWidth;
    h = el.clientHeight;
    ro = new ResizeObserver(() => {
      w = el.clientWidth;
      h = el.clientHeight;
      resetLanes();
    });
    ro.observe(el);
  }
  resetLanes();
  raf = requestAnimationFrame(tick);
});
onBeforeUnmount(() => {
  cancelAnimationFrame(raf);
  ro?.disconnect();
});
</script>

<template>
  <div ref="layerEl" class="dm-layer" :class="{ paused: pausedCls }">
    <div v-for="l in live" :key="l.id" class="dm" :class="{ fixed: l.m === 4 || l.m === 5 }" :style="styleOf(l)">{{ l.x }}</div>
  </div>
</template>

<style scoped>
.dm-layer { position: absolute; inset: 0; overflow: hidden; pointer-events: none; z-index: 4; }
.dm {
  position: absolute; left: 100%; white-space: nowrap; line-height: 1.2; padding: 0 12px; border-radius: 6px;
  font-weight: 600; opacity: 0.9; will-change: transform;
  text-shadow: 0 0 2px #000, 0 1px 2px #000, 0 -1px 2px #000, 1px 0 2px #000, -1px 0 2px #000;
  animation: dm-scroll var(--life) linear forwards;
}
.dm.fixed { left: 50%; transform: translateX(-50%); animation-name: dm-fix; }
.dm-layer.paused .dm { animation-play-state: paused; }
@keyframes dm-scroll {
  from { transform: translateX(0); }
  to { transform: translateX(var(--dist)); }
}
@keyframes dm-fix {
  0% { opacity: 0; }
  6% { opacity: 0.9; }
  90% { opacity: 0.9; }
  100% { opacity: 0; }
}
</style>

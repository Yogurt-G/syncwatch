<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { usePlayerStore } from '@/stores/player';
import { useRoomStore } from '@/stores/room';
import { getDesktopVideo, isDesktop } from '@/desktop/mpv';
import { clock } from '@/lib/sync';
import DanmakuLayer from '@/components/player/DanmakuLayer.vue';

const player = usePlayerStore();
const room = useRoomStore();
const desktop = isDesktop;
const el = ref<HTMLVideoElement | null>(null);
const stageEl = ref<HTMLElement | null>(null);
const frameEl = ref<HTMLElement | null>(null);

// 播放器报「解不了编码」时，一键让服务器转码 720p（已是转码流则不再提供）
const retrying = ref(false);
const retryError = ref('');
const retryable = computed(() => !desktop && !!player.media && player.media.videoMode !== 'transcode' && !!player.media.path);
async function retryTranscode() {
  const m = player.media;
  if (!m) return;
  retrying.value = true;
  retryError.value = '';
  try {
    await room.selectMedia(m.path, m.name, 'transcode');
  } catch (e: any) {
    retryError.value = e?.message || '切换转码失败';
  } finally {
    retrying.value = false;
  }
}

// 网址加 ?debug=1：画面左下角显示同步/解码实时数据，用于排查卡顿
const debug = !desktop && new URLSearchParams(location.search).has('debug');
const dbg = ref('');
let dbgTimer = 0;
function updateDebug() {
  const v = player.video as HTMLVideoElement | null;
  if (!v) return;
  const d = player.desired;
  const target = clock.targetPosition(d.position, d.baseServerTime, d.rate, d.state === 'playing');
  const buffered = v.buffered.length ? v.buffered.end(v.buffered.length - 1) - v.currentTime : 0;
  const q = v.getVideoPlaybackQuality?.();
  const engine = player.preferNativeHls ? (player.hls ? 'hls.js(临时)' : 'iOS原生') : 'hls.js';
  dbg.value = [
    `引擎 ${engine}   加载态 ${player.loadState} / 期望 ${d.state}`,
    `进度 ${v.currentTime.toFixed(2)}s   目标 ${target.toFixed(2)}s   偏差 ${(v.currentTime - target).toFixed(2)}s`,
    `倍速 ${v.playbackRate.toFixed(2)}   缓冲前方 ${buffered.toFixed(1)}s   readyState ${v.readyState}`,
    `丢帧 ${q ? q.droppedVideoFrames : '?'} / 总帧 ${q ? q.totalVideoFrames : '?'}   ${v.videoWidth}x${v.videoHeight}`,
    `音轨 ${player.currentAudio}   音频已解码 ${(v as unknown as { webkitAudioDecodedByteCount?: number }).webkitAudioDecodedByteCount ?? '?'} B   静音 ${v.muted} 音量 ${v.volume.toFixed(2)}`,
    `时间 ${new Date().toLocaleTimeString('zh-CN', { hour12: false })}`,
  ].join('\n');
}

// 桌面端：视频由原生视图绘制在窗口之上，这里持续上报画面应覆盖的区域；没片源/出错时把它藏起来让覆盖层可见
let ro: ResizeObserver | null = null;
function reportRect() {
  if (!desktop || !frameEl.value || !window.desktop) return;
  const r = frameEl.value.getBoundingClientRect();
  const visible = !!room.media && player.loadState !== 'error' && r.width > 0 && r.height > 0;
  void window.desktop.setRect({ x: r.left, y: r.top, w: r.width, h: r.height, visible });
}

onMounted(() => {
  if (debug) dbgTimer = window.setInterval(updateDebug, 500);
  if (desktop) {
    const dv = getDesktopVideo();
    player.attach(dv);
    dv.addEventListener('mpvfullscreen', (e) => (player.isFullscreen = !!(e as CustomEvent).detail));
    if (frameEl.value) {
      ro = new ResizeObserver(reportRect);
      ro.observe(frameEl.value);
    }
    reportRect();
  } else if (el.value) player.attach(el.value);
  player.stageEl = stageEl.value;
  document.addEventListener('fullscreenchange', onFsChange);
  document.addEventListener('keydown', onKey);
  // attach 之后若已有片源（先收到快照再挂载），补一次加载/对齐
  if (player.media) {
    if (player.loadState === 'idle') void player.load(player.media);
    else player.align(true);
  }
});

onBeforeUnmount(() => {
  document.removeEventListener('fullscreenchange', onFsChange);
  document.removeEventListener('keydown', onKey);
  ro?.disconnect();
  window.clearInterval(dbgTimer);
  if (desktop) void window.desktop?.setRect({ x: 0, y: 0, w: 0, h: 0, visible: false });
});

watch([() => empty.value, () => player.loadState, () => player.media?.sourceId], () => nextTick(reportRect));

function onFsChange() {
  player.syncFullscreenFlag();
  if (player.isFullscreen) armAutoHide();
}

// 全屏下 3 秒不动鼠标就隐藏控制栏和光标
let hideTimer: number | undefined;
function armAutoHide() {
  window.clearTimeout(hideTimer);
  player.fsControlsHidden = false;
  if (!player.isFullscreen) return;
  hideTimer = window.setTimeout(() => (player.fsControlsHidden = true), 3000);
}

function toggleFs() {
  player.toggleFullscreen();
}

function onKey(e: KeyboardEvent) {
  const t = e.target as HTMLElement | null;
  if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return;
  if (!room.media) return;
  switch (e.key) {
    case ' ':
    case 'k':
      e.preventDefault();
      room.control(player.desired.state === 'playing' ? 'pause' : 'play');
      break;
    case 'f':
      e.preventDefault();
      toggleFs();
      break;
    case 'ArrowLeft':
      e.preventDefault();
      room.control('seek', { position: Math.max(0, player.currentTime - 10) });
      break;
    case 'ArrowRight':
      e.preventDefault();
      room.control('seek', { position: Math.min(player.duration || Infinity, player.currentTime + 10) });
      break;
    case 'm':
      player.toggleMute();
      break;
    case 'Escape':
      break;
  }
  armAutoHide();
}

const empty = computed(() => !room.media);
const bufferingUsers = computed(() =>
  Object.entries(room.remoteBuffers)
    .filter(([, b]) => b.buffering)
    .map(([uid]) => room.nicknameOf(uid))
);
</script>

<template>
  <div
    ref="stageEl"
    class="stage"
    :class="{ empty, fs: player.isFullscreen, 'hide-cursor': player.isFullscreen && player.fsControlsHidden }"
    @mousemove="armAutoHide"
    @touchstart="armAutoHide"
  >
    <div ref="frameEl" class="frame" @dblclick="toggleFs">
      <pre v-if="debug" class="debug-hud">{{ dbg }}</pre>
      <video v-if="!desktop" ref="el" playsinline preload="auto" crossorigin="use-credentials"></video>
      <div v-if="player.extSubtitleText && !empty && player.loadState === 'ready'" class="ext-sub">{{ player.extSubtitleText }}</div>
      <DanmakuLayer v-if="!desktop && !empty" />

      <div v-if="empty" class="stage-overlay">
        <div class="big">🎬</div>
        <h3>还没有片源</h3>
        <p class="muted small">点右上角「选片」，从网盘里挑一个视频。</p>
      </div>

      <div v-else-if="player.loadState === 'loading'" class="stage-overlay">
        <div class="spinner"></div>
        <p class="muted">{{ desktop ? '正在打开播放器…' : player.media?.mode === 'remux' ? '正在转封装为 HLS（首次点播需几秒到几十秒）…' : '加载中…' }}</p>
      </div>

      <div v-else-if="player.loadState === 'error'" class="stage-overlay">
        <div class="alert">{{ player.errorMessage }}</div>
        <button v-if="retryable" class="btn btn-primary" :disabled="retrying" @click="retryTranscode">
          {{ retrying ? '正在切换…' : '转码 720p 重试' }}
        </button>
        <p v-if="retryable" class="muted small" style="margin: 0">这台设备解不了当前编码时，让服务器实时转成 H.264 720p（画质有损，四人都会切到转码流）</p>
        <div v-if="retryError" class="alert">{{ retryError }}</div>
      </div>

      <div v-else-if="player.playBlocked && player.desired.state === 'playing'" class="stage-overlay light clickable" @click="player.unblock()">
        <button class="btn btn-primary">点击开始播放</button>
        <p class="small" style="color: #fff; margin: 0">浏览器拦截了自动播放，点击后与房间进度对齐</p>
      </div>

      <div v-else-if="!desktop && player.isBuffering && player.desired.state === 'playing'" class="stage-overlay light">
        <div class="spinner small"></div>
      </div>

      <div v-if="!desktop" class="stage-hud">
        <span v-if="player.isBuffering" class="tag">缓冲中</span>
        <span v-for="n in bufferingUsers" :key="n" class="tag">{{ n }} 缓冲中</span>
        <span v-if="player.media?.mode === 'remux'" class="tag">HLS</span>
        <span v-if="player.media?.videoMode === 'transcode'" class="tag">转码</span>
      </div>
    </div>

    <!-- 桌面端视频区被原生视图覆盖，状态标签放在画面下方 -->
    <div v-if="desktop" class="stage-hud desktop-hud">
      <span v-if="player.isBuffering" class="tag">缓冲中</span>
      <span v-for="n in bufferingUsers" :key="n" class="tag">{{ n }} 缓冲中</span>
      <span v-if="player.media" class="tag">mpv 直出</span>
    </div>

    <div class="controls-wrap" :class="{ hidden: player.isFullscreen && player.fsControlsHidden }">
      <slot />
    </div>
  </div>
</template>

<style scoped>
.stage { position: relative; display: flex; flex-direction: column; gap: 10px; min-height: 0; width: 100%; flex: 1; }
/* 播放时画面区域吃掉剩余高度（视频 object-fit:contain 自行留黑边），聊天栏不再被撑长 */
/* 画面吃掉剩余高度（object-fit:contain 留黑边）；max-height 兜底：Safari 下即使百分比链失效，也不会把控制栏挤出屏幕 */
.frame { position: relative; background: #000; border-radius: 14px; overflow: hidden; flex: 1 1 0; min-height: 220px; max-height: calc(100vh - 190px); max-height: calc(100dvh - 190px); width: 100%; }
.stage.empty .frame { flex: 0 0 auto; aspect-ratio: 16 / 9; max-height: calc(100vh - 220px); }
video { width: 100%; height: 100%; display: block; object-fit: contain; }
/* 外挂字幕：自绘，带黑边描影，放在画面下方 6% 处 */
.ext-sub { position: absolute; left: 50%; bottom: 6%; transform: translateX(-50%); max-width: 86%; padding: 4px 12px; border-radius: 6px; background: rgba(0, 0, 0, 0.55); color: #fff; font-size: clamp(16px, 2.4vw, 30px); line-height: 1.4; text-align: center; white-space: pre-line; pointer-events: none; z-index: 3; text-shadow: 0 1px 2px rgba(0, 0, 0, 0.9); }
.desktop-hud { position: static; flex-wrap: wrap; }
.debug-hud { position: absolute; left: 12px; bottom: 12px; z-index: 9; margin: 0; padding: 8px 10px; border-radius: 8px; background: rgba(0, 0, 0, 0.78); color: #9fe8a0; font: 12px/1.5 ui-monospace, Menlo, monospace; white-space: pre; pointer-events: none; }

.stage-overlay { position: absolute; inset: 0; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 8px; background: var(--bg-2); text-align: center; padding: 24px; }
.stage-overlay.light { background: rgba(0, 0, 0, 0.35); backdrop-filter: blur(2px); }
.stage-overlay.clickable { cursor: pointer; }
.big { font-size: 44px; }
.stage-overlay h3 { margin: 0; }
.stage-hud { position: absolute; left: 12px; top: 12px; display: flex; gap: 6px; pointer-events: none; }
.stage-hud .tag { background: rgba(0, 0, 0, 0.6); color: #fff; border-color: transparent; }
.spinner { width: 36px; height: 36px; border-radius: 50%; border: 3px solid var(--border); border-top-color: var(--accent); animation: spin 0.9s linear infinite; }
.spinner.small { width: 28px; height: 28px; border-color: rgba(255, 255, 255, 0.3); border-top-color: #fff; }
@keyframes spin { to { transform: rotate(360deg); } }

/* 全屏：画面撑满，控制栏浮在底部 */
.stage.fs { background: #000; width: 100vw; height: 100vh; gap: 0; }
.stage.fs .frame { flex: 1; aspect-ratio: auto; max-height: none; border-radius: 0; }
.stage.fs .controls-wrap {
  position: absolute; left: 0; right: 0; bottom: 0; z-index: 5;
  padding: 36px 14px 10px;
  background: linear-gradient(to top, rgba(0, 0, 0, 0.85), rgba(0, 0, 0, 0));
  transition: opacity 0.25s;
}
.stage.fs .controls-wrap.hidden { opacity: 0; pointer-events: none; }
.stage.hide-cursor { cursor: none; }
.stage.hide-cursor .controls-wrap.hidden { cursor: none; }
.stage:fullscreen { background: #000; }
</style>

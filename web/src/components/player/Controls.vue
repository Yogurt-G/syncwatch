<script setup lang="ts">
import { computed, ref } from 'vue';
import { usePlayerStore } from '@/stores/player';
import { useRoomStore } from '@/stores/room';
import { useWebdavStore } from '@/stores/webdav';
import { formatTime } from '@/lib/codec';

// 选片 / 选字幕 / 弹幕 的弹层在 Room.vue 里，这里只负责抛事件
const emit = defineEmits<{ 'pick-video': []; 'pick-subtitle': []; 'clear-subtitle': []; 'pick-danmaku': []; 'clear-danmaku': []; 'clear-media': [] }>();

const player = usePlayerStore();
const room = useRoomStore();
const webdav = useWebdavStore();
const hasWebdav = computed(() => !!webdav.config);

const canControl = computed(() => room.canControl && !!room.media);
const rates = [0.5, 0.75, 1, 1.25, 1.5, 2];
const showTracks = ref(false);
const showRates = ref(false);
const scrubbing = ref(false);
const scrubPos = ref(0);

const displayTime = computed(() => (scrubbing.value ? scrubPos.value : player.currentTime));
const progress = computed(() => (player.duration ? Math.min(100, (displayTime.value / player.duration) * 100) : 0));

function toggle() {
  if (!canControl.value) return;
  if (player.desired.state === 'playing') room.control('pause');
  else room.control('play');
}

function onScrub(e: Event) {
  scrubPos.value = Number((e.target as HTMLInputElement).value);
}

function commitScrub() {
  if (!canControl.value) return;
  room.control('seek', { position: scrubPos.value });
  scrubbing.value = false;
}

function setRate(r: number) {
  if (!canControl.value) return;
  room.control('rate', { rate: r });
}

function startScrub() {
  scrubbing.value = true;
  scrubPos.value = player.currentTime;
}
</script>

<template>
  <div class="controls" :class="{ disabled: !canControl }">
    <div class="progress-row">
      <span class="time">{{ formatTime(displayTime) }}</span>
      <input
        class="progress"
        type="range"
        min="0"
        :max="player.duration || 0"
        step="0.1"
        :value="displayTime"
        :disabled="!canControl"
        @pointerdown="startScrub"
        @input="onScrub"
        @change="commitScrub"
      />
      <span class="time">{{ formatTime(player.duration) }}</span>
    </div>

    <div class="bar">
      <button class="ctl" :disabled="!canControl" :title="player.desired.state === 'playing' ? '暂停' : '播放'" @click="toggle">
        <span v-if="player.desired.state === 'playing'">❚❚</span>
        <span v-else>▶</span>
      </button>

      <button class="ctl" title="静音" @click="player.toggleMute()">{{ player.muted ? '🔇' : '🔊' }}</button>
      <input class="vol" type="range" min="0" max="1" step="0.02" :value="player.muted ? 0 : player.volume" @input="player.setVolume(Number(($event.target as HTMLInputElement).value))" />

      <div class="rate">
        <button class="ctl" :disabled="!canControl" title="倍速" @click="showRates = !showRates; showTracks = false">{{ player.desired.rate }}×</button>
        <div v-if="showRates" class="menu" @click="showRates = false">
          <button v-for="r in rates" :key="r" :class="{ on: r === player.desired.rate }" @click="setRate(r)">{{ r }}×</button>
        </div>
      </div>

      <button v-if="player.danmakuInfo" class="ctl" :class="{ on: player.danmakuOn }" title="弹幕开关" @click="player.danmakuOn = !player.danmakuOn">弹幕{{ player.danmakuOn ? '开' : '关' }}</button>

      <div v-if="(player.canSwitchTracks && (player.audioTracks.length > 1 || player.subtitleTracks.length)) || player.extSubtitle" class="rate">
        <button class="ctl" title="音轨 / 字幕" @click="showTracks = !showTracks; showRates = false">音轨·字幕</button>
        <div v-if="showTracks" class="menu wide" @click="showTracks = false">
          <template v-if="player.extSubtitle">
            <div class="menu-title">外挂字幕 · {{ player.extSubtitle.name }}</div>
            <button :class="{ on: player.extSubtitleOn }" @click="player.toggleExtSubtitle()">{{ player.extSubtitleOn ? '✓ 显示中' : '已关闭（点击开启）' }}</button>
            <div class="sub-delay" @click.stop>
              <button @click="player.nudgeExtSubtitle(0.5)">延后 0.5s</button>
              <span class="muted small">延迟 {{ player.extSubtitleDelay.toFixed(1) }}s</span>
              <button @click="player.nudgeExtSubtitle(-0.5)">提前 0.5s</button>
            </div>
          </template>
          <template v-if="player.audioTracks.length > 1">
            <div class="menu-title">音轨</div>
            <button v-for="t in player.audioTracks" :key="'a' + t.index" :class="{ on: t.index === player.currentAudio }" @click="player.setAudioTrack(t.index)">
              {{ t.name }} <span class="muted small">{{ t.lang }}</span>
            </button>
          </template>
          <template v-if="player.subtitleTracks.length">
            <div class="menu-title">字幕</div>
            <button :class="{ on: player.currentSubtitle === -1 }" @click="player.setSubtitleTrack(-1)">关闭</button>
            <button v-for="t in player.subtitleTracks" :key="'s' + t.index" :class="{ on: t.index === player.currentSubtitle }" @click="player.setSubtitleTrack(t.index)">
              {{ t.name }} <span class="muted small">{{ t.lang }}</span>
            </button>
          </template>
        </div>
      </div>

      <span class="spacer"></span>
      <span v-if="!canControl" class="muted small">{{ room.media ? (room.isHost ? '' : '仅主控可操作') : '' }}</span>

      <button class="ctl txt" :disabled="!hasWebdav" :title="hasWebdav ? '' : '还没有人配置片源'" @click="emit('pick-video')">{{ room.media ? '换片' : '选片' }}</button>
      <button class="ctl txt" :disabled="!room.media || !hasWebdav" @click="emit('pick-subtitle')">{{ room.media?.subtitleUrl ? '换字幕' : '选字幕' }}</button>
      <button v-if="room.media?.subtitleUrl" class="ctl txt" @click="emit('clear-subtitle')">清除字幕</button>
      <button class="ctl txt" :disabled="!room.media || !hasWebdav" @click="emit('pick-danmaku')">{{ room.media?.danmakuUrl ? '换弹幕' : '选弹幕' }}</button>
      <button v-if="room.media?.danmakuUrl" class="ctl txt" @click="emit('clear-danmaku')">清除弹幕</button>
      <button v-if="room.media" class="ctl txt danger" title="停止播放并清空片源、字幕、弹幕" @click="emit('clear-media')">关闭播放源</button>
      <button class="ctl" :title="player.isFullscreen ? '退出全屏 (F / Esc)' : '全屏 (F，双击画面也可以)'" @click="player.toggleFullscreen()">
        <span v-if="player.isFullscreen">⤡</span>
        <span v-else>⛶</span>
      </button>
    </div>
  </div>
</template>

<style scoped>
.controls { background: var(--bg-2); border: 1px solid var(--border); border-radius: 12px; padding: 8px 12px 6px; }
.progress-row { display: flex; align-items: center; gap: 10px; }
.time { font-size: 12px; color: var(--text-dim); font-variant-numeric: tabular-nums; min-width: 44px; text-align: center; }
.progress { flex: 1; accent-color: var(--accent); }
.bar { display: flex; align-items: center; gap: 6px; margin-top: 4px; }
.ctl { background: none; border: 0; color: var(--text); padding: 6px 9px; border-radius: 8px; font-size: 15px; }
.ctl.on { color: var(--accent); }
.ctl.txt { font-size: 12px; padding: 5px 8px; border: 1px solid var(--border); border-radius: 999px; }
.ctl.txt:not(:disabled):hover { border-color: var(--accent); color: var(--accent); }
.ctl.txt:disabled { opacity: 0.4; cursor: not-allowed; }
.ctl.txt.danger:not(:disabled):hover { border-color: #e5484d; color: #e5484d; }
.ctl:hover { background: var(--bg-3); }
.ctl:disabled { opacity: 0.4; cursor: not-allowed; }
.vol { width: 80px; accent-color: var(--accent); }
.rate { position: relative; }
.rate > .ctl { font-size: 13px; }
.menu { position: absolute; left: 0; bottom: 110%; background: var(--bg-3); border: 1px solid var(--border); border-radius: 10px; padding: 6px; display: flex; flex-direction: column; min-width: 90px; box-shadow: 0 10px 30px rgba(0, 0, 0, 0.4); z-index: 10; }
.menu.wide { min-width: 180px; }
.menu button { background: none; border: 0; color: var(--text); padding: 6px 10px; border-radius: 6px; text-align: left; white-space: nowrap; }
.menu button:hover { background: var(--bg-2); }
.menu button.on { color: var(--accent-2); font-weight: 600; }
.menu-title { font-size: 11px; color: var(--text-dim); padding: 4px 10px 2px; }
.sub-delay { display: flex; align-items: center; gap: 6px; padding: 4px 6px; }
.sub-delay button { padding: 4px 8px; border: 1px solid var(--border); border-radius: 6px; font-size: 12px; }
.spacer { flex: 1; }
</style>

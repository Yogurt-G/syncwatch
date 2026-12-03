<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { useRoomStore } from '@/stores/room';
import { useVoiceStore } from '@/stores/voice';
import { useWebdavStore } from '@/stores/webdav';
import VideoStage from '@/components/player/VideoStage.vue';
import Controls from '@/components/player/Controls.vue';
import RolePicker from '@/components/room/RolePicker.vue';
import FileBrowser from '@/components/webdav/FileBrowser.vue';
import VoiceBar from '@/components/voice/VoiceBar.vue';
import ChatPanel from '@/components/chat/ChatPanel.vue';
import DebugHud from '@/components/player/DebugHud.vue';

// URL 带 ?debug 时显示诊断面板（排查"不播放 / 没有开始播放按钮 / 一直跳"）
const debug = new URLSearchParams(location.search).has('debug');

const room = useRoomStore();
const voice = useVoiceStore();
const webdav = useWebdavStore();

const showFiles = ref(false);
const showSubtitlePicker = ref(false);
const showDanmakuPicker = ref(false);
const showInvite = ref(false);
const copied = ref(false);
const pickingRole = ref(false);
let disposeVis: (() => void) | undefined;

const inviteUrl = computed(() => location.origin);
const hasWebdav = computed(() => !!webdav.config);
const watchers = computed(() => room.members.filter((m) => m.status === 'joined'));

onMounted(async () => {
  disposeVis = room.init();
  const ok = await room.enterSingle();
  if (!ok) {
    // 需要先选角色：先把网盘配置拉好，选角入座后再连语音
    await webdav.loadConfig().catch(() => null);
    return;
  }
  await Promise.all([webdav.loadConfig().catch(() => null), voice.load(room.roomId)]);
});

onBeforeUnmount(() => {
  voice.leave();
  room.leave();
  disposeVis?.();
});

async function pickRole(role: number) {
  pickingRole.value = true;
  const ok = await room.chooseRole(role);
  pickingRole.value = false;
  if (ok) {
    await Promise.all([webdav.loadConfig().catch(() => null), voice.load(room.roomId)]);
  }
}

async function copyInvite() {
  try {
    await navigator.clipboard.writeText(inviteUrl.value);
    copied.value = true;
    setTimeout(() => (copied.value = false), 1500);
  } catch {
    /* ignore */
  }
}

async function clearSubtitle() {
  try {
    await room.setSubtitle();
  } catch {
    /* 服务端会报错给 room.error，这里不额外处理 */
  }
}

async function clearMedia() {
  if (!confirm('确定关闭播放源？所有人都会停止播放，字幕和弹幕也会一并清除')) return;
  try {
    await room.clearMedia();
  } catch {
    /* ignore */
  }
}

async function clearDanmaku() {
  try {
    await room.setDanmaku();
  } catch {
    /* ignore */
  }
}
</script>

<template>
  <div class="room-page">
    <DebugHud v-if="debug" />

    <RolePicker v-if="room.needRole" :seats="room.seats" :busy="pickingRole" :error="room.error" :evicted-text="room.evictedText" @pick="pickRole" />

    <div v-else-if="room.error && !room.joined" class="card room-error">
      <h3>无法连接</h3>
      <div class="alert">{{ room.error }}</div>
    </div>

    <div v-else class="room-grid">
      <section class="stage-col">
        <header class="room-head">
          <div class="room-title">
            <span class="media-name">{{ room.media?.name || '还没选片，点右上角「选片」' }}</span>
            <span v-if="room.media?.videoMode === 'transcode'" class="tag" title="源编码浏览器不支持，服务器正在实时转成 H.264 720p">转码 720p</span>
            <span v-if="room.media?.subtitleUrl" class="tag" title="当前挂着外挂字幕">💬 外挂字幕</span>
            <span v-if="room.media?.danmakuUrl" class="tag" title="当前挂着弹幕">💢 弹幕</span>
          </div>
          <div class="room-actions">
            <div class="seats">
              <span v-for="m in watchers" :key="m.userId" class="seat-chip" :style="{ '--c': m.color || 'var(--text-dim)' }" :class="{ offline: !m.online, me: m.userId === room.myUserId }">
                {{ m.emoji || '👤' }} {{ m.nickname }}
              </span>
            </div>
            <button class="btn btn-sm" @click="showInvite = true">邀请好友</button>
          </div>
        </header>

        <VideoStage>
          <Controls
            @pick-video="showFiles = true"
            @pick-subtitle="showSubtitlePicker = true"
            @clear-subtitle="clearSubtitle"
            @pick-danmaku="showDanmakuPicker = true"
            @clear-danmaku="clearDanmaku"
            @clear-media="clearMedia"
          />
        </VideoStage>

        <VoiceBar />

        <transition name="toast">
          <div v-if="room.actionToast" class="toast">{{ room.actionToast }}</div>
        </transition>
      </section>
      <aside class="side-col">
        <ChatPanel />
      </aside>
    </div>

    <FileBrowser v-if="showFiles && hasWebdav" kind="video" @close="showFiles = false" />
    <div v-else-if="showFiles" class="modal-mask" @click.self="showFiles = false">
      <div class="modal" style="width: min(440px, 92vw)">
        <div class="modal-head">片源未配置</div>
        <div class="modal-body muted small">还没有人配置过片源（WebDAV）。请联系管理员在 server/.env 中配置 WEBDAV_URL。</div>
      </div>
    </div>
    <FileBrowser v-if="showSubtitlePicker && hasWebdav" kind="subtitle" @close="showSubtitlePicker = false" />
    <FileBrowser v-if="showDanmakuPicker && hasWebdav" kind="danmaku" @close="showDanmakuPicker = false" />

    <div v-if="showInvite" class="modal-mask" @click.self="showInvite = false">
      <div class="modal" style="width: min(440px, 92vw)">
        <div class="modal-head">邀请好友</div>
        <div class="modal-body">
          <p class="muted small">把网址发给好友，打开后选一个角色就能一起看（总共 4 个座位）。</p>
          <div class="invite-row">
            <input class="input" :value="inviteUrl" readonly />
            <button class="btn btn-primary" @click="copyInvite">{{ copied ? '已复制' : '复制' }}</button>
          </div>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
/* 顶栏 52px；用 dvh 兼容 Safari（不认 flex 子项的百分比高度）与 iPad 的动态工具栏 */
.room-page { height: calc(100vh - 52px); height: calc(100dvh - 52px); padding: 14px; overflow: hidden; }
.room-grid { display: grid; grid-template-columns: minmax(0, 1fr) 320px; grid-template-rows: minmax(0, 1fr); height: 100%; gap: 10px; }
.stage-col { display: flex; flex-direction: column; gap: 10px; min-width: 0; min-height: 0; position: relative; }
/* 右栏只放聊天（无成员列表），内部滚动，不撑长页面 */
.side-col { display: flex; flex-direction: column; min-height: 0; overflow: hidden; background: var(--bg-2); border: 1px solid var(--border); border-radius: 12px; }
.room-head { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; }
.room-title { display: flex; align-items: center; gap: 8px; min-width: 0; }
.media-name { font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; max-width: 40vw; }
.room-actions { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.seats { display: flex; gap: 6px; flex-wrap: wrap; margin-right: 6px; }
.seat-chip { display: inline-flex; align-items: center; gap: 4px; padding: 3px 10px; border-radius: 999px; font-size: 12px; color: var(--c); border: 1px solid color-mix(in srgb, var(--c) 45%, transparent); background: color-mix(in srgb, var(--c) 12%, transparent); }
.seat-chip.offline { opacity: 0.45; }
.seat-chip.me { box-shadow: 0 0 0 1px var(--c) inset; }
.toast { position: absolute; left: 50%; top: 64px; transform: translateX(-50%); max-width: 70%; text-align: center; background: rgba(20, 24, 32, 0.92); border: 1px solid var(--border); padding: 6px 14px; border-radius: 999px; font-size: 13px; pointer-events: none; z-index: 5; }
.toast-enter-active, .toast-leave-active { transition: opacity 0.25s, transform 0.25s; }
.toast-enter-from, .toast-leave-to { opacity: 0; transform: translate(-50%, -6px); }
.room-error { max-width: 480px; margin: 60px auto; }
.invite-row { display: flex; gap: 8px; }
.invite-row .input { flex: 1; }
@media (max-width: 960px) {
  .room-page { height: auto; padding: 10px; overflow: visible; }
  .room-grid { height: auto; grid-template-rows: auto; grid-template-columns: minmax(0, 1fr); }
  .side-col { height: 320px; }
  .media-name { max-width: 55vw; }
}
</style>

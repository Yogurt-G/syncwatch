<script setup lang="ts">
/** 诊断面板：URL 带 ?debug 时显示，用来排查"不播放 / 没有开始播放按钮 / 一直跳"这类本机状态问题 */
import { onBeforeUnmount, onMounted, ref } from 'vue';
import { usePlayerStore } from '@/stores/player';
import { useRoomStore } from '@/stores/room';

const player = usePlayerStore();
const room = useRoomStore();
const text = ref('');
let timer = 0;

function snapshot() {
  const el = player.video as (HTMLMediaElement & { webkitAudioDecodedByteCount?: number }) | null;
  const lines = [
    `DBG desired=${player.desired.state} pos=${player.desired.position.toFixed(1)} rate=${player.desired.rate}`,
    `DBG el=${el ? `paused=${el.paused} rs=${el.readyState} ns=${el.networkState} seeking=${el.seeking} ended=${el.ended} t=${el.currentTime.toFixed(1)} dur=${Number.isFinite(el.duration) ? el.duration.toFixed(1) : el.duration}` : 'none'}`,
    `DBG load=${player.loadState} playBlocked=${player.playBlocked} buffering=${player.isBuffering} hls=${!!player.hls} native=${player.preferNativeHls} mode=${player.media?.mode ?? '-'} remuxReady=${player.media?.remuxReady ?? '-'}`,
    `DBG host=${room.isHost} joined=${room.joined} snapshotState=${room.snapshot?.state ?? '-'} snapPos=${room.snapshot?.position?.toFixed(1) ?? '-'} audio=${player.currentAudio}/${player.audioTracks.length} wantAudio=${player.desiredAudioTrack ?? '-'} `,
    `DBG err=${player.errorMessage || '-'}`,
  ];
  return lines.join('\n');
}

onMounted(() => {
  text.value = snapshot();
  timer = window.setInterval(() => (text.value = snapshot()), 500);
});
onBeforeUnmount(() => window.clearInterval(timer));
</script>

<template>
  <pre class="debug-hud">{{ text }}</pre>
</template>

<style scoped>
.debug-hud {
  position: fixed;
  left: 6px;
  bottom: 6px;
  z-index: 9999;
  margin: 0;
  padding: 6px 8px;
  max-width: 70vw;
  font: 11px/1.35 ui-monospace, Menlo, monospace;
  color: #9f9;
  background: rgba(0, 0, 0, 0.75);
  border-radius: 6px;
  pointer-events: none;
  white-space: pre-wrap;
}
</style>

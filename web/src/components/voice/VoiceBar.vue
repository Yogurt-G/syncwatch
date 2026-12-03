<script setup lang="ts">
import { useVoiceStore } from '@/stores/voice';
import { useRoomStore } from '@/stores/room';

const voice = useVoiceStore();
const room = useRoomStore();

async function join() {
  await voice.join(room.roomId);
}
</script>

<template>
  <div v-if="voice.enabled" class="voice">
    <template v-if="voice.inCall">
      <span class="dot"></span>
      <span>语音中</span>
      <span class="muted small">{{ voice.participants.length ? `在线 ${voice.participants.length} 人` : '等待其他人加入' }}</span>
      <span class="spacer"></span>
      <span v-for="p in voice.participants.filter((x) => x.speaking)" :key="p.identity" class="tag tag-ok">{{ room.nicknameOf(p.identity) }} 说话中</span>
      <button class="btn btn-sm" :class="{ 'btn-primary': !voice.muted }" @click="voice.toggleMute()">{{ voice.muted ? '🎤 解除静音' : '🔇 静音' }}</button>
      <button class="btn btn-sm btn-danger" @click="voice.leave()">挂断</button>
    </template>
    <template v-else>
      <span class="muted small">语音通话（LiveKit）</span>
      <span class="spacer"></span>
      <span v-if="voice.error" class="small" style="color: var(--danger)">{{ voice.error }}</span>
      <button class="btn btn-sm" :disabled="voice.connecting" @click="join">{{ voice.connecting ? '连接中…' : '🎤 加入语音' }}</button>
    </template>
  </div>
</template>

<style scoped>
.voice { display: flex; align-items: center; gap: 10px; padding: 8px 12px; background: var(--bg-2); border: 1px solid var(--border); border-radius: 12px; flex-wrap: wrap; }
.dot { width: 8px; height: 8px; border-radius: 50%; background: var(--ok); box-shadow: 0 0 0 3px rgba(55, 201, 138, 0.25); }
.spacer { flex: 1; }
</style>

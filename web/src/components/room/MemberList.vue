<script setup lang="ts">
import { useRoomStore } from '@/stores/room';
import { useVoiceStore } from '@/stores/voice';

const room = useRoomStore();
const voice = useVoiceStore();

function bufferInfo(userId: string) {
  const b = room.remoteBuffers[userId];
  if (!b?.buffering) return '';
  return `缓冲中 · 已缓冲到 ${b.bufferedAhead?.toFixed(0) ?? 0}s`;
}
</script>

<template>
  <div class="members">
    <div class="group">
      <div class="group-title">在线 {{ room.onlineCount }} / 共 {{ room.joinedMembers.length }} 人</div>
      <div v-for="m in room.joinedMembers" :key="m.userId" class="member" :class="{ offline: !m.online, speaking: room.speaking[m.userId] || voice.participants.find(p => p.identity === m.userId)?.speaking }">
        <span class="avatar" :class="{ dim: !m.online }">{{ m.nickname.slice(0, 1) }}</span>
        <div class="info">
          <div class="name">
            {{ m.nickname }}
            <span v-if="m.userId === room.myUserId" class="muted small">(我)</span>
          </div>
          <div class="small muted">
            <span v-if="bufferInfo(m.userId)" class="tag">{{ bufferInfo(m.userId) }}</span>
            <span v-if="!m.online" class="tag">离线</span>
            <span v-if="room.speaking[m.userId]" class="tag tag-ok">说话中</span>
          </div>
        </div>
      </div>
    </div>

    <div v-if="room.joinedMembers.length === 1" class="muted small empty-hint">把网址发给好友，他们打开后会出现在这里。</div>
  </div>
</template>

<style scoped>
.members { padding: 12px; overflow: auto; flex: 1; }
.group { margin-bottom: 14px; }
.group-title { font-size: 12px; color: var(--text-dim); margin-bottom: 8px; }
.member { display: flex; align-items: center; gap: 10px; padding: 8px; border-radius: 10px; margin-bottom: 4px; }
.member:hover { background: var(--bg-3); }
.member.speaking { box-shadow: inset 0 0 0 1px var(--ok); }
.member.offline { opacity: 0.6; }
.avatar { width: 32px; height: 32px; border-radius: 50%; display: grid; place-items: center; background: var(--bg-3); color: var(--accent-2); font-weight: 600; flex-shrink: 0; }
.member.speaking .avatar { background: rgba(55, 201, 138, 0.2); color: var(--ok); }
.avatar.dim { filter: grayscale(1); }
.info { flex: 1; min-width: 0; }
.name { font-weight: 500; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.info .tag { margin-right: 4px; margin-top: 2px; }
.empty-hint { padding: 10px; }
</style>

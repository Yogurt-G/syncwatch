<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue';
import { useRoomStore } from '@/stores/room';

const room = useRoomStore();
const draft = ref('');
const listEl = ref<HTMLElement | null>(null);
const stickBottom = ref(true);

// 右栏只显示聊天消息；系统提示（入座/换片/顶替等）走顶部 toast，不进聊天列表
const visible = computed(() => room.messages.filter((m) => m.type !== 'system'));

function who(m: { userId: string; type: string }) {
  if (m.type === 'system') return '';
  if (m.userId === room.myUserId) return '我';
  return room.nicknameOf(m.userId);
}

function isMe(userId: string) {
  return userId === room.myUserId;
}

function timeOf(ts: number) {
  return new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

async function send() {
  const t = draft.value;
  draft.value = '';
  await room.sendChat(t);
  stickBottom.value = true;
  await scrollDown();
}

function onScroll() {
  const el = listEl.value;
  if (!el) return;
  stickBottom.value = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
}

async function scrollDown() {
  await nextTick();
  const el = listEl.value;
  if (el && stickBottom.value) el.scrollTop = el.scrollHeight;
}

watch(() => room.messages.length, scrollDown);
</script>

<template>
  <div class="chat">
    <div ref="listEl" class="chat-list" @scroll="onScroll">
      <div v-if="visible.length === 0" class="muted small chat-empty">还没有消息。说点什么吧。</div>
      <div v-for="m in visible" :key="m.id" class="msg" :class="{ me: isMe(m.userId) && m.type !== 'system', sys: m.type === 'system' }">
        <template v-if="m.type === 'system'">
          <span class="sys-text">{{ m.text }}</span>
        </template>
        <template v-else>
          <div class="msg-head">
            <span class="msg-who">{{ who(m) }}</span>
            <span class="msg-time">{{ timeOf(m.createdAt) }}</span>
          </div>
          <div class="bubble" :class="{ pending: m.pending }">{{ m.text }}</div>
        </template>
      </div>
    </div>
    <div class="chat-input">
      <input
        v-model="draft"
        class="input"
        maxlength="2000"
        placeholder="发消息…（Enter 发送，Shift+Enter 换行）"
        @keydown.enter.exact.prevent="send"
      />
      <button class="btn btn-primary" :disabled="!draft.trim()" @click="send">发送</button>
    </div>
  </div>
</template>

<style scoped>
.chat { display: flex; flex-direction: column; flex: 1; min-height: 0; }
.chat-list { flex: 1; overflow: auto; padding: 12px; display: flex; flex-direction: column; gap: 8px; }
.chat-empty { margin: auto; text-align: center; }
.msg { display: flex; flex-direction: column; align-self: flex-start; max-width: 90%; }
.msg.me { align-self: flex-end; align-items: flex-end; }
.msg.sys { align-self: center; max-width: 100%; }
.sys-text { font-size: 12px; color: var(--text-dim); background: var(--bg-3); padding: 3px 10px; border-radius: 999px; text-align: center; }
.msg-head { display: flex; gap: 6px; font-size: 11px; color: var(--text-dim); margin-bottom: 2px; }
.bubble { background: var(--bg-3); padding: 7px 11px; border-radius: 12px; white-space: pre-wrap; word-break: break-word; }
.msg.me .bubble { background: var(--accent); color: #fff; }
.bubble.pending { opacity: 0.6; }
.chat-input { display: flex; gap: 8px; padding: 10px; border-top: 1px solid var(--border); }
.chat-input .input { flex: 1; }
</style>

import { defineStore } from 'pinia';
import { computed, ref } from 'vue';
import { api } from '@/api/http';
import { socket } from '@/socket';
import type { ClientEvent, MediaInfo, MemberDto, RoleSeat, ServerEvent, Snapshot } from '@/types';
import { clock } from '@/lib/sync';
import { usePlayerStore } from './player';

type SendAck = { ok: boolean; error?: string };

export interface RemoteBuffer {
  buffering: boolean;
  since: number;
  bufferedAhead?: number;
}

export const useRoomStore = defineStore('room', () => {
  const roomId = ref('');
  const snapshot = ref<Snapshot | null>(null);
  const myUserId = ref('');
  const isHost = ref(false);
  const connected = ref(false);
  const joined = ref(false);
  const error = ref('');
  const lastSeq = ref(0);

  const speaking = ref<Record<string, boolean>>({});
  const remoteBuffers = ref<Record<string, RemoteBuffer>>({});
  const actionToast = ref('');
  // 顶部提示：每次新内容都重新计时，4 秒后自动消失
  let toastTimer = 0;
  function showToast(text: string) {
    actionToast.value = text;
    window.clearTimeout(toastTimer);
    toastTimer = window.setTimeout(() => (actionToast.value = ''), 4000);
  }

  const player = usePlayerStore();

  const room = computed(() => snapshot.value?.room ?? null);
  const media = computed(() => snapshot.value?.media ?? null);
  const members = computed<MemberDto[]>(() => snapshot.value?.members ?? []);
  const joinedMembers = computed(() => members.value.filter((m) => m.status === 'joined'));
  const pendingMembers = computed(() => members.value.filter((m) => m.status === 'pending'));
  const onlineCount = computed(() => joinedMembers.value.filter((m) => m.online).length);
  const canControl = computed(() => !!room.value && (isHost.value || room.value.controlPolicy === 'all'));
  const anyoneBuffering = computed(() => Object.values(remoteBuffers.value).some((b) => b.buffering));

  let clockTimer: number | undefined;
  let heartbeatTimer: number | undefined;
  let tickTimer: number | undefined;
  let autoPausedForBuffer = false;

  // ----- 消息 -----
  const messages = ref<(import('@/types').MessageDto & { pending?: boolean })[]>([]);
  let lastMessageAt = 0;

  async function enter(id: string) {
    roomId.value = id;
    error.value = '';
    try {
      const r = await api.room(id);
      applySnapshot(r.snapshot);
      myUserId.value = r.you.userId;
      isHost.value = r.you.isHost;
      await loadMessages();
    } catch (e) {
      error.value = (e as Error).message;
      return false;
    }
    bindSocket();
    if (!socket.connected) socket.connect();
    return true;
  }

  /** 单房间模式：打开站点即进入唯一房间。进站必须先选角色；服务端返回 needRole 时进入选角页 */
  const needRole = ref(false);
  const seats = ref<RoleSeat[]>([]);
  const evictedText = ref('');

  async function enterSingle() {
    error.value = '';
    try {
      const r = await api.roomSingle();
      if ('needRole' in r) {
        needRole.value = true;
        seats.value = r.seats;
        return false;
      }
      roomId.value = r.snapshot.room.id;
      applySnapshot(r.snapshot);
      myUserId.value = r.you.userId;
      isHost.value = r.you.isHost;
      await loadMessages();
    } catch (e) {
      error.value = (e as Error).message;
      return false;
    }
    bindSocket();
    if (!socket.connected) socket.connect();
    return true;
  }

  /** 选定角色入座（选了别人占着的角色会把对方顶掉） */
  async function chooseRole(role: number) {
    error.value = '';
    try {
      const r = await api.roomSingle(role);
      if ('needRole' in r) {
        needRole.value = true;
        seats.value = r.seats;
        return false;
      }
      needRole.value = false;
      evictedText.value = '';
      roomId.value = r.snapshot.room.id;
      applySnapshot(r.snapshot);
      myUserId.value = r.you.userId;
      isHost.value = r.you.isHost;
      await loadMessages();
    } catch (e) {
      error.value = (e as Error).message;
      return false;
    }
    bindSocket();
    if (!socket.connected) socket.connect();
    return true;
  }

  async function refreshSeats() {
    try {
      const r = await api.roomSingle();
      if ('needRole' in r) seats.value = r.seats;
      return 'needRole' in r;
    } catch {
      return false;
    }
  }

  /** 角色被顶替：断开连接、回到选角页 */
  async function onEvicted(text: string) {
    stopTimers();
    socket.off('event', onEvent);
    socket.off('presence', onPresence);
    socket.off('speaking', onSpeaking);
    socket.off('connect', onConnect);
    socket.disconnect();
    player.reset();
    roomId.value = '';
    snapshot.value = null;
    joined.value = false;
    remoteBuffers.value = {};
    autoPausedForBuffer = false;
    evictedText.value = text;
    needRole.value = true;
    await refreshSeats();
  }

  async function clearMedia() {
    await api.clearMedia(roomId.value);
  }

  async function setSubtitle(path?: string, name?: string) {
    const r = await api.setSubtitle(roomId.value, { path, name });
    return r.media as MediaInfo;
  }

  async function setDanmaku(path?: string, name?: string) {
    const r = await api.setDanmaku(roomId.value, { path, name });
    return r.media as MediaInfo;
  }

  function leave() {
    stopTimers();
    socket.off('event', onEvent);
    socket.off('presence', onPresence);
    socket.off('speaking', onSpeaking);
    socket.off('connect', onConnect);
    socket.disconnect();
    player.reset();
    roomId.value = '';
    snapshot.value = null;
    joined.value = false;
    messages.value = [];
    remoteBuffers.value = {};
    autoPausedForBuffer = false;
  }

  function applySnapshot(s: Snapshot) {
    const prevSource = snapshot.value?.media?.sourceId;
    snapshot.value = s;
    lastSeq.value = s.seq;
    isHost.value = s.room.hostUserId === myUserId.value || s.members.find((m) => m.userId === myUserId.value)?.isHost === true;
    player.applySnapshot(s);
    if (s.media && s.media.sourceId !== prevSource) {
      void player.load(s.media);
    } else if (s.media) {
      player.align(true);
      void player.applyExternalSubtitle(s.media);
      void player.applyExternalDanmaku(s.media);
    } else {
      player.reset();
    }
  }

  async function joinSocket() {
    if (!roomId.value) return;
    const ack = await new Promise<{ ok: boolean; snapshot?: Snapshot; you?: { userId: string; isHost: boolean }; error?: string }>((resolve) => {
      socket.timeout(8000).emit('join', { roomId: roomId.value }, (err, r) => resolve(err ? { ok: false, error: err.message } : r));
    });
    if (ack.ok && ack.snapshot) {
      joined.value = true;
      myUserId.value = ack.you!.userId;
      const prevSource = snapshot.value?.media?.sourceId;
      // 重连：仅当片源变化才重新加载，否则只对齐
      snapshot.value = ack.snapshot;
      lastSeq.value = ack.snapshot.seq;
      isHost.value = ack.you!.isHost;
      player.applySnapshot(ack.snapshot);
      if (ack.snapshot.media && ack.snapshot.media.sourceId !== prevSource) void player.load(ack.snapshot.media);
      else player.align(true);
    } else {
      error.value = ack.error || '加入房间失败';
    }
  }

  function bindSocket() {
    if (socket.listeners('event').length) return;
    socket.on('event', onEvent);
    socket.on('presence', onPresence);
    socket.on('speaking', onSpeaking);
    socket.on('connect', onConnect);
    socket.on('error:message', (m) => (error.value = m));
  }

  async function onConnect() {
    connected.value = true;
    await joinSocket();
  }

  function onPresence(list: MemberDto[]) {
    if (snapshot.value) snapshot.value.members = list;
  }

  function onSpeaking(p: { userId: string; speaking: boolean }) {
    speaking.value = { ...speaking.value, [p.userId]: p.speaking };
  }

  async function onEvent(e: ServerEvent) {
    if (e.seq && e.seq <= lastSeq.value && e.type !== 'media') return; // 过期事件
    if (e.seq) lastSeq.value = e.seq;
    switch (e.type) {
      case 'chat': {
        // 自己发的消息：服务端广播会回显一份，用回显替换掉本地先显示的那条，避免显示两条
        if (e.userId === myUserId.value) {
          const localIdx = messages.value.findIndex((m) => m.userId === myUserId.value && m.text === (e.text || '') && String(m.id).startsWith('local-'));
          if (localIdx >= 0) messages.value.splice(localIdx, 1);
        }
        messages.value.push({ id: e.eventId, userId: e.userId, type: 'text', text: e.text || '', meta: null, createdAt: e.serverTime });
        lastMessageAt = e.serverTime;
        break;
      }
      case 'buffer':
        remoteBuffers.value = {
          ...remoteBuffers.value,
          [e.userId]: { buffering: !!e.buffering, since: e.buffering ? Date.now() : 0, bufferedAhead: e.bufferedAhead },
        };
        break;
      case 'media':
        if (e.media) {
          if (snapshot.value?.media?.sourceId === e.media.sourceId) {
            // 同一部片：只是外挂字幕/弹幕变了，不重新加载
            snapshot.value.media = e.media;
            void player.applyExternalSubtitle(e.media);
            void player.applyExternalDanmaku(e.media);
            showToast(e.text || (e.media.subtitleUrl ? `已加载外挂字幕「${e.media.subtitleName}」` : '已关闭外挂字幕'));
            break;
          }
          if (snapshot.value) {
            snapshot.value.media = e.media;
            snapshot.value.state = 'paused';
            snapshot.value.position = 0;
            snapshot.value.baseServerTime = e.serverTime;
          }
          player.applySnapshot({ state: 'paused', position: 0, baseServerTime: e.serverTime, rate: 1, media: e.media });
        await player.load(e.media);
        showToast(`${e.username} 选择了《${e.media.name}》`);
      } else {
        if (snapshot.value) {
          snapshot.value.media = null;
          snapshot.value.state = 'idle';
          snapshot.value.position = 0;
          snapshot.value.baseServerTime = e.serverTime;
        }
        player.applySnapshot({ state: 'idle', position: 0, baseServerTime: e.serverTime, rate: 1, media: null });
        player.reset();
        showToast(e.text || `${e.username} 关闭了播放源`);
      }
      break;
      case 'system': {
        if (e.target?.action === 'evicted' && e.target.userId === myUserId.value) {
          void onEvicted(e.text || '你的角色被新观众顶替了');
          break;
        }
        if (e.target?.action === 'media_ready') player.onRemuxReady();
        const text = systemText(e);
        if (text) messages.value.push({ id: e.eventId, userId: 'system', type: 'system', text, meta: { action: e.target?.action, userId: e.target?.userId }, createdAt: e.serverTime });
        if (e.target?.action === 'media_error') {
          error.value = text;
          // 拉流中断：画面切到错误态，聊天区同时留一条系统消息
          player.isBuffering = false;
          player.loadState = 'error';
          player.errorMessage = text;
        }
        if (e.target?.action === 'host') {
          if (snapshot.value) snapshot.value.room.hostUserId = e.target.userId;
          isHost.value = e.target.userId === myUserId.value;
        }
        break;
      }
      case 'heartbeat':
        // 主控心跳：跟随端据此更新期望状态（含倍速）
        if (!isHost.value && player.desired.state !== 'paused') {
          player.applySnapshot({ state: 'playing', position: e.position ?? 0, baseServerTime: e.serverTime, rate: e.rate ?? 1, media: media.value });
        }
        break;
      default: {
        const mine = player.applyEvent(e, myUserId.value);
        if (!mine) showToast(player.lastAction);
        if (snapshot.value) {
          snapshot.value.state = player.desired.state;
          snapshot.value.position = player.desired.position;
          snapshot.value.baseServerTime = player.desired.baseServerTime;
          snapshot.value.rate = player.desired.rate;
        }
      }
    }
  }

  function systemText(e: ServerEvent): string {
    if (e.type !== 'system') return '';
    const a = e.target?.action;
    if (a === 'host') return `${nicknameOf(e.target!.userId)} 成为新的主控`;
    if (a === 'join') return `${nicknameOf(e.target!.userId)} 加入了房间`;
    if (a === 'policy') return `${e.username} 更新了房间设置`;
    return e.text || '';
  }

  function nicknameOf(userId: string) {
    return members.value.find((m) => m.userId === userId)?.nickname || '成员';
  }

  // ----- 发送 -----
  async function send(event: ClientEvent): Promise<SendAck> {
    if (!joined.value) return { ok: false, error: '尚未加入房间' };
    const ack = await new Promise<SendAck>((resolve) => {
      socket.timeout(5000).emit('event', { roomId: roomId.value, event }, (err, r) => resolve(err ? { ok: false, error: err.message } : { ok: r.ok, error: r.error }));
    });
    if (!ack.ok && ack.error) error.value = ack.error;
    return ack;
  }

  function control(type: 'play' | 'pause' | 'seek' | 'rate', extra: Partial<ClientEvent> = {}) {
    const el = player.video;
    const position = type === 'seek' ? (extra.position ?? 0) : el ? el.currentTime : 0;
    void send({ type, position, rate: player.desired.rate, ...extra });
  }

  // ----- 缓冲广播 -----
  function broadcastBuffer(buffering: boolean) {
    const el = player.video;
    const bufferedAhead = el && el.buffered.length ? el.buffered.end(el.buffered.length - 1) - el.currentTime : 0;
    void send({ type: 'buffer', buffering, bufferedAhead });
  }

  // ----- 定时器 -----
  function startTimers() {
    stopTimers();
    clockTimer = window.setInterval(async () => {
      const t0 = Date.now();
      socket.timeout(3000).emit('ping:clock', { t0 }, (err, r) => {
        if (!err && r) clock.update(r.t0, r.serverTime);
      });
    }, 30_000);
    tickTimer = window.setInterval(() => {
      player.correctionTick();
      if (isHost.value && player.media && player.desired.state === 'playing') {
        // 等待最慢者：任一成员缓冲超过 3s 则自动暂停
        if (room.value?.bufferPolicy === 'wait') {
          const now = Date.now();
          const stuck = Object.values(remoteBuffers.value).some((b) => b.buffering && now - b.since > 3000);
          if (stuck && !autoPausedForBuffer) {
            autoPausedForBuffer = true;
            control('pause');
          } else if (!stuck && autoPausedForBuffer && !anyoneBuffering.value && !player.isBuffering) {
            autoPausedForBuffer = false;
            control('play');
          }
        }
      }
    }, 1000);
    heartbeatTimer = window.setInterval(() => {
      if (isHost.value && player.media && player.desired.state !== 'idle') {
        // 本机确实在跟着房间时间线走 → 用真实播放位置当心跳；
        // 本机被拦截/卡住/误判 ended 时 → 用房间时间线推算的位置，别把自己的停滞或片尾位置塞给别人
        const el = player.video;
        const d = player.desired;
        const target = clock.targetPosition(d.position, d.baseServerTime, d.rate, d.state === 'playing');
        const live = !!el && !el.paused && !el.ended && Math.abs(el.currentTime - target) <= 3;
        void send({ type: 'heartbeat', position: live && el ? el.currentTime : Math.max(0, target), rate: d.rate });
      }
    }, 5000);
  }

  function stopTimers() {
    for (const t of [clockTimer, tickTimer, heartbeatTimer]) if (t) window.clearInterval(t);
    clockTimer = tickTimer = heartbeatTimer = undefined;
  }

  async function loadMessages() {
    try {
      const r = await api.messages(roomId.value, 0);
      messages.value = r.messages.map((m) => ({ ...m }));
      lastMessageAt = r.messages.reduce((mx, m) => Math.max(mx, m.createdAt), 0);
    } catch {
      /* ignore */
    }
  }

  async function sendChat(text: string) {
    const t = text.trim();
    if (!t) return;
    const localId = `local-${Date.now()}`;
    messages.value.push({ id: localId, userId: myUserId.value, type: 'text', text: t, meta: null, createdAt: Date.now(), pending: true });
    const ack = await send({ type: 'chat', text: t });
    const i = messages.value.findIndex((m) => m.id === localId);
    if (i < 0) return; // 已被服务端回显替换
    if (!ack.ok) messages.value[i].text = `${t}（发送失败：${ack.error}）`;
    messages.value[i].pending = false;
  }

  async function selectMedia(path: string, name?: string, mode?: 'auto' | 'proxy' | 'remux' | 'transcode') {
    const r = await api.setMedia(roomId.value, { path, name, mode });
    // 服务端已广播 media 事件；这里只做本地兜底
    return r.media as MediaInfo;
  }

  function setSpeaking(v: boolean) {
    if (roomId.value) socket.emit('speaking', { roomId: roomId.value, speaking: v });
  }

  // ----- 初始化 -----
  function init() {
    player.onBuffering((v) => broadcastBuffer(v));
    // 用户手动切音轨 → 广播 track 事件，房间里其他人一起切
    player.onAudioTrack((audioTrack) => void send({ type: 'track', audioTrack, position: player.desired.position, rate: player.desired.rate }));
    player.onTrackEnded(() => {
      // 只有真的到片尾才算播完。转封装还在进行时，后进来的人对齐到的房间进度往往就是列表边缘，
      // 播到边缘也会触发 ended——那是"在等新分片"，不是"播完了"，不能让主控据此暂停整个房间
      const realEnd = Number.isFinite(player.duration) && player.duration > 0 && player.duration - player.currentTime < 5;
      if (realEnd && isHost.value && player.desired.state === 'playing') {
        void send({ type: 'pause', position: player.duration || player.currentTime, rate: player.desired.rate });
      }
      if (realEnd && snapshot.value) snapshot.value.state = 'paused';
    });
    startTimers();
    const onVis = () => {
      if (document.visibilityState === 'visible' && roomId.value && joined.value) {
        void joinSocket(); // 回前台：重新拉快照硬对齐
      }
    };
    document.addEventListener('visibilitychange', onVis);
    return () => document.removeEventListener('visibilitychange', onVis);
  }

  return {
    roomId, snapshot, room, media, members, joinedMembers, pendingMembers, onlineCount, myUserId, isHost, canControl,
    connected, joined, error, lastSeq, speaking, remoteBuffers, anyoneBuffering, actionToast, messages, lastMessageAt,
    enter, enterSingle, leave, init, send, control, sendChat, selectMedia, setSpeaking, nicknameOf, applySnapshot,
    needRole, seats, evictedText, chooseRole, refreshSeats, clearMedia, setSubtitle, setDanmaku,
  };
});

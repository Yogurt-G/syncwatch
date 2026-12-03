import { defineStore } from 'pinia';
import { ref } from 'vue';
import type { Room as LkRoom, LocalAudioTrack, RemoteParticipant } from 'livekit-client';
import { api } from '@/api/http';
import { useRoomStore } from './room';

type LkModule = typeof import('livekit-client');

export const useVoiceStore = defineStore('voice', () => {
  const enabled = ref(false);
  const inCall = ref(false);
  const muted = ref(true);
  const connecting = ref(false);
  const error = ref('');
  const participants = ref<{ identity: string; speaking: boolean }[]>([]);

  let room: LkRoom | null = null;
  let mic: LocalAudioTrack | null = null;
  let lk: LkModule | null = null;

  async function load(roomId: string) {
    try {
      const r = await api.voice(roomId);
      enabled.value = r.enabled;
    } catch {
      enabled.value = false;
    }
  }

  async function join(roomId: string) {
    if (connecting.value || inCall.value) return;
    connecting.value = true;
    error.value = '';
    const r = await api.voice(roomId);
    if (!r.enabled || !r.url || !r.token) {
      enabled.value = false;
      connecting.value = false;
      return;
    }
    try {
      // 按需加载 livekit-client（约 500 KB gzip），未启用语音的用户不下载
      lk ??= await import('livekit-client');
      mic = await lk.createLocalAudioTrack();
      await mic.mute(); // 入房默认静音
      muted.value = true;
      room = new lk.Room({ adaptiveStream: false, dynacast: false });
      room.on(lk.RoomEvent.ActiveSpeakersChanged, (speakers) => {
        const set = new Set(speakers.map((s) => s.identity));
        participants.value = participants.value.map((p) => ({ ...p, speaking: set.has(p.identity) }));
        const roomStore = useRoomStore();
        roomStore.setSpeaking(set.has(room!.localParticipant.identity));
      });
      room.on(lk.RoomEvent.ParticipantConnected, (p: RemoteParticipant) => participants.value.push({ identity: p.identity, speaking: false }));
      room.on(lk.RoomEvent.ParticipantDisconnected, (p: RemoteParticipant) => (participants.value = participants.value.filter((x) => x.identity !== p.identity)));
      room.on(lk.RoomEvent.Disconnected, () => {
        inCall.value = false;
        participants.value = [];
      });
      await room.connect(r.url, r.token);
      await room.localParticipant.publishTrack(mic);
      participants.value = Array.from(room.remoteParticipants.values()).map((p) => ({ identity: p.identity, speaking: false }));
      inCall.value = true;
    } catch (e) {
      error.value = (e as Error).message;
      mic?.stop();
      mic = null;
    } finally {
      connecting.value = false;
    }
  }

  async function toggleMute() {
    if (!mic || !room) return;
    if (muted.value) {
      await mic.unmute();
      muted.value = false;
    } else {
      await mic.mute();
      muted.value = true;
    }
  }

  async function leave() {
    mic?.stop();
    mic = null;
    await room?.disconnect();
    room = null;
    inCall.value = false;
    participants.value = [];
    muted.value = true;
  }

  return { enabled, inCall, muted, connecting, error, participants, load, join, toggleMute, leave };
});

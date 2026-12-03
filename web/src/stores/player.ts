import { defineStore } from 'pinia';
import { computed, ref, shallowRef } from 'vue';
import type HlsType from 'hls.js';
import type { MediaInfo, ServerEvent, DanmakuItem } from '@/types';
import { clock, driftAction } from '@/lib/sync';
import { isDesktop, type MediaLike } from '@/desktop/mpv';

export interface Track {
  index: number;
  name: string;
  lang: string;
}

export type LoadState = 'idle' | 'loading' | 'ready' | 'error';

const NUDGE = 0.04;

/** iPhone / iPad 上的 Safari：改走系统原生 HLS（AVPlayer 硬解直通）。hls.js 在 iOS 上走 MSE，4K HEVC 会周期性掉帧。
 *  需要对比时可在网址后加 ?hlsjs=1 强制用 hls.js。 */
const isAppleMobileSafari =
  typeof navigator !== 'undefined' &&
  (/iP(hone|ad|od)/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)) &&
  !/CriOS|FxiOS|EdgiOS|Chrome/.test(navigator.userAgent);
// Mac Safari 的 MSE 解 4K HDR HEVC 会在某些片段上报解码错误，系统原生播放器（AVFoundation）则稳定；所有 Safari 都优先原生，?hlsjs=1 可强制 hls.js
const isSafari = typeof navigator !== 'undefined' && /Safari/i.test(navigator.userAgent) && !/Chrome|Chromium|CriOS|FxiOS|EdgiOS|Edg\//.test(navigator.userAgent);
const preferNativeHls = isSafari && !new URLSearchParams(location.search).has('hlsjs');
/** Safari 原生 HLS 暴露在 <video> 上的非标准轨道列表 */
type NativeVideo = HTMLMediaElement & { audioTracks?: { length: number; item(i: number): { language: string; enabled: boolean; name?: string } } };

/** 按需加载 hls.js（约 400 KB），只有转封装片源才需要 */
let hlsModule: Promise<typeof HlsType> | null = null;
function loadHls(): Promise<typeof HlsType> {
  hlsModule ??= import('hls.js').then((m) => m.default);
  return hlsModule;
}

/** 播放器 store：持有 <video> 与 hls 实例，负责把"期望状态"落到真实播放器上并持续纠偏 */
export const usePlayerStore = defineStore('player', () => {
  /** 网页端是 <video>；桌面端是 mpv 桥接对象（同一套属性/事件） */
  const video = shallowRef<MediaLike | null>(null);
  const hls = shallowRef<HlsType | null>(null);
  const media = ref<MediaInfo | null>(null);
  const loadState = ref<LoadState>('idle');
  const errorMessage = ref('');

  const isBuffering = ref(false);
  const playBlocked = ref(false);
  const nativeHlsReady = ref(false);
  /** 原生 HLS 等 seekable 的轮询句柄；非 0 表示还在等 */
  let nativeAlignTimer = 0;
  /** 本次片源是否已经因 hls.js 解码失败切过原生 */
  let nativeFallbackTried = false;
  const isPlaying = ref(false);
  const currentTime = ref(0);
  const duration = ref(0);
  const rate = ref(1);
  const volume = ref(Number(localStorage.getItem('sw.volume') ?? 1));
  const muted = ref(false);

  const audioTracks = ref<Track[]>([]);
  const subtitleTracks = ref<Track[]>([]);
  const currentAudio = ref(-1);
  const currentSubtitle = ref(-1);
  /** 房间选定的音轨（来自快照 / track 事件）；null = 还没人选过，各端用片源默认轨 */
  const desiredAudioTrack = ref<number | null>(null);

  // 期望状态（来自房间快照/事件，服务器时间轴）
  const desired = ref<{ state: 'idle' | 'playing' | 'paused'; position: number; baseServerTime: number; rate: number }>({
    state: 'idle',
    position: 0,
    baseServerTime: 0,
    rate: 1,
  });
  const lastAction = ref('');

  const canSwitchTracks = computed(() => !!media.value && media.value.mode === 'remux');

  function attach(el: MediaLike) {
    if (video.value === el) return;
    video.value = el;
    el.volume = volume.value;
    el.muted = muted.value;
    el.playbackRate = desired.value.rate;

    el.addEventListener('play', () => (isPlaying.value = true));
    el.addEventListener('pause', () => (isPlaying.value = false));
    let lastTime = -1;
    let lastAdvance = 0;
    el.addEventListener('timeupdate', () => {
      currentTime.value = el.currentTime;
      // 画面时间在往前走就一定不是卡缓冲（iOS 正常播放中也会触发 waiting/stalled）
      if (el.currentTime !== lastTime) {
        lastTime = el.currentTime;
        lastAdvance = Date.now();
        // 只有画面真的在往前走才算"播起来了"；Safari 被拦截时会闪一下 playing 事件然后立刻又暂停
        if (!el.paused) {
          pausedTicks = 0;
          playBlocked.value = false;
        }
        if (isBuffering.value && !el.seeking) setBuffering(false);
      }
    });
    el.addEventListener('durationchange', () => (duration.value = el.duration || 0));
    // 转圈需要"确认"：waiting 后 600ms 内画面没有继续前进才显示，避免 iOS 上正常播放时闪转圈
    let waitTimer: number | undefined;
    const armBuffering = () => {
      window.clearTimeout(waitTimer);
      waitTimer = window.setTimeout(() => {
        if (el.paused || el.seeking || el.ended) return;
        if (el.currentTime === lastTime && Date.now() - lastAdvance >= 500) setBuffering(true);
      }, 600);
    };
    el.addEventListener('waiting', armBuffering);
    el.addEventListener('stalled', armBuffering);
    el.addEventListener('playing', () => {
      window.clearTimeout(waitTimer);
      setBuffering(false);
    });
    el.addEventListener('canplay', () => {
      window.clearTimeout(waitTimer);
      setBuffering(false);
    });
    el.addEventListener('seeking', () => setBuffering(true));
    el.addEventListener('seeked', () => setBuffering(false));
    el.addEventListener('error', () => {
      const err = el.error as (MediaError & { message?: string }) | null;
      if (!media.value || !err) return;
      // hls.js 路径：解码错误先自愈（重建 SourceBuffer 重拉当前片段），最多两次
      if (err.code === 3 && hls.value && mediaRecoveries < 2) {
        mediaRecoveries++;
        try {
          hls.value.recoverMediaError();
          return;
        } catch {
          /* fallthrough */
        }
      }
      if (fallbackToNative()) return;
      loadState.value = 'error';
      errorMessage.value = err.message || `播放器错误 (${err.code})：浏览器可能不支持该编码`;
    });
    el.addEventListener('ended', () => onEnded?.());
  }

  /** 片尾：由 room store 注入，主控发 pause(片尾位置)，避免心跳把播放器拉回去循环 */
  let onEnded: (() => void) | null = null;
  function onTrackEnded(cb: () => void) {
    onEnded = cb;
  }

  /** 由 room store 注入：用户手动切音轨时广播给房间 */
  let onAudioTrackChange: ((i: number) => void) | null = null;
  function onAudioTrack(cb: (i: number) => void) {
    onAudioTrackChange = cb;
  }

  // ----- 全屏 -----
  /** 播放器外壳（含控制栏），全屏时整个进入；由 VideoStage 挂载时注入 */
  const stageEl = ref<HTMLElement | null>(null);
  const isFullscreen = ref(false);
  const fsControlsHidden = ref(false);

  function toggleFullscreen() {
    if (isDesktop) {
      void window.desktop?.command('cycle', 'fullscreen');
      return;
    }
    const stage = stageEl.value;
    if (document.fullscreenElement) return void document.exitFullscreen();
    if (stage && stage.requestFullscreen && document.fullscreenEnabled) {
      void stage.requestFullscreen().catch(() => {});
      return;
    }
    // iPhone Safari 不支持元素全屏，退回原生播放器全屏
    const v = video.value as (HTMLVideoElement & { webkitEnterFullscreen?: () => void; webkitSupportsFullscreen?: boolean }) | null;
    if (v && v.webkitSupportsFullscreen && v.webkitEnterFullscreen) v.webkitEnterFullscreen();
  }

  function syncFullscreenFlag() {
    isFullscreen.value = !!document.fullscreenElement;
    fsControlsHidden.value = false;
  }

  function setBuffering(v: boolean) {
    if (isBuffering.value === v) return;
    isBuffering.value = v;
    onBufferingChange?.(v);
  }
  /** 由 room store 注入：把本机缓冲状态广播出去 */
  let onBufferingChange: ((v: boolean) => void) | null = null;
  function onBuffering(cb: (v: boolean) => void) {
    onBufferingChange = cb;
  }

  function destroyEngine() {
    window.clearInterval(nativeTrackPoll);
    nativeTrackPoll = 0;
    hls.value?.destroy();
    hls.value = null;
    if (video.value) {
      video.value.removeAttribute('src');
      video.value.load();
    }
    audioTracks.value = [];
    subtitleTracks.value = [];
    nativeTextTracks = [];
    currentAudio.value = -1;
    currentSubtitle.value = -1;
  }

  let mediaRecoveries = 0;

  async function load(m: MediaInfo) {
    const el = video.value;
    if (!el) return;
    destroyEngine();
    mediaRecoveries = 0;
    nativeFallbackTried = false;
    window.clearInterval(nativeAlignTimer);
    nativeAlignTimer = 0;
    if (media.value?.sourceId !== m.sourceId) {
      nativeHlsReady.value = false;
      extSubtitleDelay.value = 0;
    }
    media.value = m;
    void applyExternalSubtitle(m);
    void applyExternalDanmaku(m);
    loadState.value = 'loading';
    errorMessage.value = '';
    isPlaying.value = false;
    currentTime.value = 0;
    duration.value = m.duration || 0;

    // iOS 原生 HLS 只能用于已写完 ENDLIST 的点播列表；转封装还在进行时先用 hls.js，完成后再切
    const useNative = m.mode === 'remux' && preferNativeHls && (m.remuxReady === true || nativeHlsReady.value);
    if (m.mode === 'remux' && !isDesktop && !useNative) {
      const Hls = await loadHls();
      // 加载期间用户可能已经换了片源
      if (media.value?.sourceId !== m.sourceId) return;
      if (Hls.isSupported()) {
        // 直接从房间进度对应的分片开始拉：hls.js 对还在增长的列表默认先冲到"直播边缘"下载几片再被我们 seek 回去，后进来的人白等几十秒
        const startPosition = desired.value.state === 'idle' ? 0 : Math.max(0, clock.targetPosition(desired.value.position, desired.value.baseServerTime, desired.value.rate, desired.value.state === 'playing'));
        const h = new Hls({ enableWorker: true, lowLatencyMode: false, backBufferLength: 60, startPosition });
        hls.value = h;
        h.loadSource(m.url);
        h.attachMedia(el as HTMLMediaElement);
        h.on(Hls.Events.MANIFEST_PARSED, (_e, data) => {
          loadState.value = 'ready';
          audioTracks.value = data.audioTracks.map((t, i) => ({ index: i, name: t.name || `音轨 ${i + 1}`, lang: t.lang || '' }));
          subtitleTracks.value = data.subtitleTracks.map((t, i) => ({ index: i, name: t.name || `字幕 ${i + 1}`, lang: t.lang || '' }));
          currentAudio.value = -1; // 实际默认轨由 AUDIO_TRACK_SWITCHED 回调给出
          currentSubtitle.value = -1;
          // 列表刚出来时 hls.js 会先选它自己的默认轨，房间已经选过的话立刻改过来
          applyDesiredAudioTrack();
        });
        h.on(Hls.Events.AUDIO_TRACK_SWITCHED, (_e, d) => {
          currentAudio.value = h.audioTrack;
          applyDesiredAudioTrack();
        });
        h.on(Hls.Events.SUBTITLE_TRACK_SWITCH, (_e, d) => (currentSubtitle.value = d.id));
        h.on(Hls.Events.ERROR, (_e, data) => {
          if (!data.fatal) return;
          if (data.type === Hls.ErrorTypes.MEDIA_ERROR && mediaRecoveries < 2) {
            mediaRecoveries++;
            h.recoverMediaError();
            return;
          }
          if (data.type === Hls.ErrorTypes.MEDIA_ERROR && fallbackToNative()) return;
          if (data.type === Hls.ErrorTypes.NETWORK_ERROR && data.details === Hls.ErrorDetails.MANIFEST_LOAD_ERROR) {
            errorMessage.value = '转封装会话已结束，请重新选择片源';
          } else {
            errorMessage.value = `加载失败：${data.details}`;
          }
          loadState.value = 'error';
          h.destroy();
        });
      } else if (el.canPlayType('application/vnd.apple.mpegurl')) {
        el.src = m.url;
      } else {
        loadState.value = 'error';
        errorMessage.value = '当前浏览器不支持 HLS';
        return;
      }
    } else {
      // 桌面端 mpv 直接拉原文件（directUrl），任何封装/编码都能解；网页端用服务端处理过的 url
      el.src = isDesktop ? m.directUrl || m.url : m.url;
      if (useNative) {
        // 原生 HLS：音轨/字幕由 Safari 解析，loadedmetadata 后从 <video> 上读取
        el.addEventListener('loadedmetadata', () => readNativeTracks(el as unknown as NativeVideo), { once: true });
        pollNativeTracks();
      }
    }
    el.load();
    el.addEventListener(
      'loadedmetadata',
      () => {
        if (loadState.value !== 'error') loadState.value = 'ready';
        if (!duration.value && el.duration && isFinite(el.duration)) duration.value = el.duration;
        if (useNative && !hls.value) {
          // Safari 原生 HLS：metadata 刚到时 seekable 可能还没覆盖目标位置，立刻 seek 会让它从目标分片起顺序下载到片尾然后黑屏
          el.pause();
          waitSeekableThenAlign();
        } else align(true);
      },
      { once: true }
    );
  }

  /** 等 <video> 的 seekable 范围覆盖目标位置再对齐（最多等 4s，超时照常对齐） */
  function waitSeekableThenAlign() {
    const el = video.value as HTMLMediaElement | null;
    window.clearInterval(nativeAlignTimer);
    if (!el) return;
    const started = Date.now();
    nativeAlignTimer = window.setInterval(() => {
      if (!media.value || video.value !== el) {
        window.clearInterval(nativeAlignTimer);
        nativeAlignTimer = 0;
        return;
      }
      const t = desired.value.state === 'idle' ? 0 : clock.targetPosition(desired.value.position, desired.value.baseServerTime, desired.value.rate, desired.value.state === 'playing');
      let covered = false;
      for (let i = 0; i < el.seekable.length; i++) {
        if (t >= el.seekable.start(i) - 0.5 && t <= el.seekable.end(i) + 0.5) covered = true;
      }
      if (covered || Date.now() - started > 4000) {
        window.clearInterval(nativeAlignTimer);
        nativeAlignTimer = 0;
        align(true);
      }
    }, 100);
  }

  /** hls.js 解码救不回来时：转封装已完成且是 Safari → 改走系统原生播放器（只试一次） */
  function fallbackToNative(): boolean {
    if (!preferNativeHls || !nativeHlsReady.value || nativeFallbackTried) return false;
    nativeFallbackTried = true;
    loadState.value = 'loading';
    errorMessage.value = '';
    void switchToNativeHls();
    return true;
  }

  /** 对齐到期望状态。hard=true 强制硬跳（切换片源、重连、回前台） */
  function align(hard = false) {
    const el = video.value;
    if (!el || desired.value.state === 'idle' || !media.value) return;
    const target = clock.targetPosition(desired.value.position, desired.value.baseServerTime, desired.value.rate, desired.value.state === 'playing');
    setRate(desired.value.rate);
    if (hard || Math.abs(el.currentTime - target) > 2) {
      el.currentTime = target;
    }
    if (desired.value.state === 'playing') {
      tryPlay();
    } else {
      el.pause();
    }
  }

  /** 尝试播放；被浏览器拦截时标记，由用户点击"开始播放"解除 */
  function tryPlay() {
    const el = video.value;
    if (!el) return;
    const target = clock.targetPosition(desired.value.position, desired.value.baseServerTime, desired.value.rate, desired.value.state === 'playing');
    if (el.ended) {
      if (Number.isFinite(el.duration) && Math.abs(target - el.duration) > 5) {
        // 房间进度根本不在片尾却被标成 ended（Safari/HLS 对齐到列表边缘时的假象）：重新对齐到房间进度再播，
        // 不能在这里把本机判成"已暂停"，否则后进来的主控会拿片尾位置当心跳，把其他人全拽到片尾
        el.currentTime = Math.max(0, target);
        setBuffering(true); // 转封装还没跟上：显示转圈等新分片，而不是黑屏发呆
      } else {
        // 目标位置已到片尾：停在片尾而不是从头重播
        el.pause();
        desired.value = { ...desired.value, state: 'paused', position: el.duration || desired.value.position, baseServerTime: clock.serverNow };
        return;
      }
    }
    el.play()
      .then(() => {
        // Safari 被拦截时 play() 可能 resolve 但画面仍是暂停的：只有真的不暂停了才清标记
        if (video.value && !video.value.paused) playBlocked.value = false;
      })
      .catch(() => {
        // 仍处于暂停说明确实没播起来（NotAllowedError / AbortError 等）
        if (el.paused && desired.value.state === 'playing') playBlocked.value = true;
      });
  }

  /** 用户点击"开始播放"后解除拦截 */
  function unblock() {
    playBlocked.value = false;
    pausedTicks = 0;
    const el = video.value;
    if (!el) return;
    // Safari 原生 HLS：在从没真正播起来的 <video> 上 seek 会卡死（seeking 一直是 true、readyState 停在 1、分片不下发），
    // 卡住之后再 play() 也会被忽略，用户点了按钮也没反应。
    // 所以在用户手势里：重置媒体元素 → 先 play() 让画面动起来 → 画面动了之后再对齐到房间进度
    if (preferNativeHls && !hls.value && el.seeking) {
      el.load();
      el.addEventListener('loadedmetadata', () => {
        readNativeTracks(el as unknown as NativeVideo);
        applyDesiredAudioTrack();
      }, { once: true });
      void el.play().catch(() => {});
      const onPlaying = () => {
        el.removeEventListener('playing', onPlaying);
        align(true);
      };
      el.addEventListener('playing', onPlaying);
      window.setTimeout(() => el.removeEventListener('playing', onPlaying), 3000);
      return;
    }
    align(true);
  }

  let pausedTicks = 0;
  /** 每秒纠偏：误差 <1.5s 不动，1.5–4s 变速追平，>4s 硬跳；iOS 原生播放器不能变速，>3s 才硬跳 */
  function correctionTick() {
    const el = video.value;
    if (!el || !media.value || desired.value.state !== 'playing') return;
    if (nativeAlignTimer) return; // 原生 HLS 还在等 seekable，别抢先 seek
    if (el.paused) {
      if (!playBlocked.value) {
        tryPlay(); // 被打断的播放自动重试
        // Safari 拦截自动播放时 play() 常常既不报错也不开始播（Promise 甚至会 resolve），光看 Promise 抓不到：
        // 以结果为准——连续两秒还是暂停、数据也有了，就亮出"点击开始播放"；计数只在画面真正前进时才清零
        pausedTicks++;
        if (pausedTicks >= 2 && !el.seeking && el.readyState >= 2) playBlocked.value = true;
      }
      return;
    }
    pausedTicks = 0;
    if (isBuffering.value || el.seeking) {
      setRate(desired.value.rate);
      return;
    }
    const target = clock.targetPosition(desired.value.position, desired.value.baseServerTime, desired.value.rate, true);
    const diff = el.currentTime - target;
    const action = driftAction(diff);
    // iOS 原生播放器（AVPlayer）对 playbackRate 变化很敏感，每次变速都会顿一下：只允许硬跳，不做微调
    const nativeIOS = preferNativeHls && !hls.value && media.value.mode === 'remux';
    if (action === 'jump' || (nativeIOS && Math.abs(diff) > 3)) {
      el.currentTime = target;
      setRate(desired.value.rate);
    } else if (action === 'nudge' && !nativeIOS) {
      setRate(desired.value.rate * (diff > 0 ? 1 - NUDGE : 1 + NUDGE));
    } else {
      setRate(desired.value.rate);
    }
  }

  /** 只在倍速真的变化时才写 playbackRate（WebKit 上重复赋值可能触发重新计时） */
  function setRate(r: number) {
    const el = video.value;
    if (el && Math.abs(el.playbackRate - r) > 1e-3) el.playbackRate = r;
  }

  /** 应用服务器事件。返回 true 表示事件来自自己（不需要再次跳转） */
  function applyEvent(e: ServerEvent, myUserId: string): boolean {
    const mine = e.userId === myUserId;
    const base = desired.value;
    switch (e.type) {
      case 'play':
        desired.value = { state: 'playing', position: e.position ?? base.position, baseServerTime: e.serverTime, rate: base.rate };
        break;
      case 'pause':
        desired.value = { state: 'paused', position: e.position ?? base.position, baseServerTime: e.serverTime, rate: base.rate };
        break;
      case 'seek':
        desired.value = { ...base, position: e.position ?? base.position, baseServerTime: e.serverTime };
        break;
      case 'rate':
        desired.value = { ...base, rate: e.rate ?? base.rate, position: e.position ?? base.position, baseServerTime: e.serverTime };
        break;
      case 'track':
        // 别人切了音轨：本机跟着切，不动进度
        desiredAudioTrack.value = e.audioTrack ?? null;
        applyDesiredAudioTrack();
        if (!mine) lastAction.value = `${e.username} 切换了音轨`;
        return mine;
      default:
        return mine;
    }
    // 自己的操作也要落到本机播放器（发送事件时并未直接操作 video），只是不弹提示
    if (!mine) lastAction.value = `${e.username} ${label(e.type)}`;
    align(e.type === 'seek');
    return mine;
  }

  function label(t: string) {
    return { play: '播放', pause: '暂停', seek: '拖动进度', rate: '调整倍速' }[t] ?? t;
  }

  function applySnapshot(s: { state: 'idle' | 'playing' | 'paused'; position: number; baseServerTime: number; rate: number; media: MediaInfo | null; audioTrack?: number | null }) {
    desired.value = { state: s.state, position: s.position, baseServerTime: s.baseServerTime, rate: s.rate };
    // 换片源时服务器会把音轨清回 null；undefined 视为"没变"（本地构造的快照）
    if (s.audioTrack !== undefined) desiredAudioTrack.value = s.audioTrack;
    applyDesiredAudioTrack();
  }

  function reset() {
    destroyEngine();
    window.clearInterval(nativeAlignTimer);
    nativeAlignTimer = 0;
    media.value = null;
    loadState.value = 'idle';
    errorMessage.value = '';
    desired.value = { state: 'idle', position: 0, baseServerTime: 0, rate: 1 };
    isPlaying.value = false;
    currentTime.value = 0;
    duration.value = 0;
    void applyExternalSubtitle(null);
    void applyExternalDanmaku(null);
    extSubtitleDelay.value = 0;
  }

  // ----- 用户操作 -----
  function setVolume(v: number) {
    volume.value = Math.min(1, Math.max(0, v));
    muted.value = volume.value === 0;
    if (video.value) {
      video.value.volume = volume.value;
      video.value.muted = muted.value;
    }
    localStorage.setItem('sw.volume', String(volume.value));
  }
  function toggleMute() {
    muted.value = !muted.value;
    if (video.value) video.value.muted = muted.value;
  }
  /** Safari 原生 HLS 的音轨/字幕轨直接挂在 <video> 上（非标准属性，用 any 访问） */
  function readNativeTracks(el: NativeVideo) {
    const at = el.audioTracks;
    if (at && at.length > 1) {
      audioTracks.value = Array.from({ length: at.length }, (_, i) => ({ index: i, name: at.item(i).name || at.item(i).language || `音轨 ${i + 1}`, lang: at.item(i).language || '' }));
      for (let i = 0; i < at.length; i++) if (at.item(i).enabled) currentAudio.value = i;
    }
    const tt = Array.from(el.textTracks).filter((t) => t.kind === 'subtitles' || t.kind === 'captions');
    if (tt.length) {
      nativeTextTracks = tt;
      subtitleTracks.value = tt.map((t, i) => ({ index: i, name: t.label || t.language || `字幕 ${i + 1}`, lang: t.language || '' }));
      currentSubtitle.value = tt.findIndex((t) => t.mode === 'showing');
    }
  }
  let nativeTextTracks: TextTrack[] = [];
  /** iOS Safari 的 <video>.audioTracks 要等真正开始播放后才会填进来，loadedmetadata 时往往还是空的：轮询直到出现为止 */
  let nativeTrackPoll = 0;
  function pollNativeTracks() {
    window.clearInterval(nativeTrackPoll);
    let tries = 0;
    nativeTrackPoll = window.setInterval(() => {
      const el = video.value as (HTMLMediaElement & { audioTracks?: { length: number } }) | null;
      tries++;
      if (!el || !media.value || hls.value || !preferNativeHls) {
        window.clearInterval(nativeTrackPoll);
        nativeTrackPoll = 0;
        return;
      }
      if (el.audioTracks && el.audioTracks.length > 1) {
        readNativeTracks(el as unknown as NativeVideo);
        applyDesiredAudioTrack();
        window.clearInterval(nativeTrackPoll);
        nativeTrackPoll = 0;
      } else if (tries > 40) {
        window.clearInterval(nativeTrackPoll);
        nativeTrackPoll = 0;
      }
    }, 1500);
  }

  // ----- 外挂字幕（OpenList 里的独立字幕文件，服务端已转成 WebVTT；自己解析、自己画，所有端一致且可调延迟） -----
  interface SubCue {
    start: number;
    end: number;
    text: string;
  }
  const extSubtitle = ref<{ name: string; url: string } | null>(null);
  const extCues = shallowRef<SubCue[]>([]);
  const extSubtitleOn = ref(true);
  /** 字幕延迟（秒）：正数 = 字幕比画面晚出现 */
  const extSubtitleDelay = ref(0);
  const extSubtitleText = computed(() => {
    if (!extSubtitleOn.value) return '';
    const cues = extCues.value;
    const t = currentTime.value - extSubtitleDelay.value;
    // 字幕大体按时间排序，线性查找足够（每秒最多 4 次 timeupdate）
    for (let i = 0; i < cues.length; i++) {
      const c = cues[i];
      if (c.start > t) break;
      if (c.end >= t) return c.text;
    }
    return '';
  });

  function vttTime(s: string): number {
    const m = /^(?:(\d+):)?(\d{1,2}):(\d{1,2})[.,](\d{1,3})$/.exec(s);
    if (!m) return NaN;
    return (Number(m[1]) || 0) * 3600 + Number(m[2]) * 60 + Number(m[3]) + Number(m[4]) / 1000;
  }

  function parseVtt(s: string): SubCue[] {
    const cues: SubCue[] = [];
    for (const block of s.replace(/\r/g, '').split(/\n{2,}/)) {
      const lines = block.split('\n');
      const i = lines.findIndex((l) => l.includes('-->'));
      if (i < 0) continue;
      const [a, b] = lines[i].split('-->');
      const start = vttTime(a.trim());
      const end = vttTime(b.trim().split(/\s+/)[0]);
      if (!isFinite(start) || !isFinite(end)) continue;
      const text = lines
        .slice(i + 1)
        .join('\n')
        .replace(/<[^>]+>/g, '')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&amp;/g, '&')
        .trim();
      if (text) cues.push({ start, end, text });
    }
    return cues.sort((x, y) => x.start - y.start);
  }

  /** 根据片源信息同步外挂字幕（房间共享：有人加载/关闭，所有人一起变） */
  // ---------- 外挂弹幕（OpenList 里的 Bilibili/弹弹play XML，服务端已解析成 JSON） ----------
  const danmakuInfo = ref<{ name: string; url: string } | null>(null);
  const danmaku = ref<DanmakuItem[]>([]);
  const danmakuOn = ref(true);
  async function applyExternalDanmaku(m: MediaInfo | null) {
    const url = m?.danmakuUrl;
    if (!url) {
      danmakuInfo.value = null;
      danmaku.value = [];
      return;
    }
    if (danmakuInfo.value?.url === url) return;
    danmakuInfo.value = { name: m?.danmakuName || '弹幕', url };
    danmakuOn.value = true;
    danmaku.value = [];
    try {
      const r = await fetch(url, { credentials: 'include' });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const data = (await r.json()) as { items: DanmakuItem[] };
      if (danmakuInfo.value?.url === url) danmaku.value = data.items || [];
    } catch {
      if (danmakuInfo.value?.url === url) danmakuInfo.value = { name: `${danmakuInfo.value.name}（加载失败）`, url: `${url}#failed` };
    }
  }

  async function applyExternalSubtitle(m: MediaInfo | null) {
    const url = m?.subtitleUrl;
    if (!url) {
      extSubtitle.value = null;
      extCues.value = [];
      return;
    }
    if (extSubtitle.value?.url === url) return;
    extSubtitle.value = { name: m?.subtitleName || '外挂字幕', url };
    extSubtitleOn.value = true;
    extCues.value = [];
    try {
      const r = await fetch(url, { credentials: 'include' });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const cues = parseVtt(await r.text());
      if (extSubtitle.value?.url === url) extCues.value = cues;
    } catch {
      if (extSubtitle.value?.url === url) extSubtitle.value = { name: `${extSubtitle.value.name}（加载失败）`, url: `${url}#failed` };
    }
    // 外挂优先：关掉内嵌字幕
    if (hls.value) hls.value.subtitleTrack = -1;
    else nativeTextTracks.forEach((t) => (t.mode = 'disabled'));
  }

  function toggleExtSubtitle() {
    extSubtitleOn.value = !extSubtitleOn.value;
  }

  function nudgeExtSubtitle(delta: number) {
    extSubtitleDelay.value = Math.round((extSubtitleDelay.value + delta) * 10) / 10;
  }

  /** 转封装完成（服务端 media_ready）后，iOS 端从 hls.js 切到系统原生播放器；会重新加载并对齐到当前进度 */
  /** 转封装完成（服务端 media_ready）。iPad/iPhone 立刻从 hls.js 切到原生（iOS 的 MSE 不稳）；
   *  Mac Safari 不打断正在播放的 hls.js，只在它真解不动时再切（fallbackToNative） */
  function onRemuxReady() {
    nativeHlsReady.value = true;
    if (isAppleMobileSafari && hls.value) void switchToNativeHls();
  }

  async function switchToNativeHls() {
    const m = media.value;
    if (!preferNativeHls || !m || !hls.value) return;
    nativeHlsReady.value = true;
    await load(m);
  }

  /** Safari 的 MSE 在 hls.js 切换独立音轨后，常常把旧音频清掉却不播新音频（画面正常、无声）。
   *  切轨后用 Safari 专有的 webkitAudioDecodedByteCount 验证音频是否真的在解码：
   *  没有就先微调一次 currentTime 让媒体元素重建音频渲染，仍不行再 recoverMediaError 重建 SourceBuffer */
  let reviveTimer = 0;
  function reviveSafariAudio() {
    type DecodedVideo = HTMLMediaElement & { webkitAudioDecodedByteCount?: number };
    const el = video.value as DecodedVideo | null;
    const h = hls.value;
    if (!el || !h || !preferNativeHls || typeof el.webkitAudioDecodedByteCount !== 'number') return;
    window.clearTimeout(reviveTimer);
    const before = el.webkitAudioDecodedByteCount;
    reviveTimer = window.setTimeout(() => {
      const v = video.value as DecodedVideo | null;
      if (!v || hls.value !== h || v.paused || desired.value.state !== 'playing') return;
      const mid = v.webkitAudioDecodedByteCount ?? 0;
      if (mid > before) return; // 音频在正常解码
      v.currentTime = v.currentTime + 0.05;
      reviveTimer = window.setTimeout(() => {
        const v2 = video.value as DecodedVideo | null;
        if (!v2 || hls.value !== h || v2.paused || desired.value.state !== 'playing') return;
        if ((v2.webkitAudioDecodedByteCount ?? 0) > mid + 2000) return;
        try {
          h.recoverMediaError();
        } catch {
          /* ignore */
        }
      }, 2500);
    }, 1500);
  }

  /** 把房间选定的音轨落到本机播放器（不回发事件）。音轨列表还没出来时先记着，列表出现后再调一次 */
  function applyDesiredAudioTrack() {
    const i = desiredAudioTrack.value;
    if (i === null || i < 0) return;
    if (hls.value) {
      if (hls.value.audioTracks.length > i && hls.value.audioTrack !== i) {
        hls.value.audioTrack = i;
        reviveSafariAudio();
      }
    } else if (preferNativeHls && video.value) {
      const at = (video.value as unknown as NativeVideo).audioTracks;
      if (at && at.length > i && !at.item(i).enabled) {
        for (let k = 0; k < at.length; k++) at.item(k).enabled = k === i;
        currentAudio.value = i;
      }
    } else currentAudio.value = i;
  }

  /** 用户手动切音轨：本机切 + 广播给房间，其他人一起切 */
  function setAudioTrack(i: number) {
    desiredAudioTrack.value = i;
    if (hls.value) {
      hls.value.audioTrack = i;
      currentAudio.value = i;
      reviveSafariAudio();
    } else if (preferNativeHls && video.value) {
      const at = (video.value as unknown as NativeVideo).audioTracks;
      if (at) for (let k = 0; k < at.length; k++) at.item(k).enabled = k === i;
      currentAudio.value = i;
    } else currentAudio.value = i;
    onAudioTrackChange?.(i);
  }
  function setSubtitleTrack(i: number) {
    if (i >= 0) extSubtitleOn.value = false; // 选了内嵌字幕就先关外挂
    if (hls.value) hls.value.subtitleTrack = i;
    else if (preferNativeHls) {
      nativeTextTracks.forEach((t, k) => (t.mode = k === i ? 'showing' : 'disabled'));
      currentSubtitle.value = i;
    } else currentSubtitle.value = i;
  }

  return {
    video, hls, media, loadState, errorMessage, isBuffering, playBlocked, isPlaying, currentTime, duration, rate, volume, muted,
    stageEl, isFullscreen, fsControlsHidden, toggleFullscreen, syncFullscreenFlag,
    audioTracks, subtitleTracks, currentAudio, currentSubtitle, desiredAudioTrack, canSwitchTracks, desired, lastAction,
    preferNativeHls, onRemuxReady, switchToNativeHls,
    extSubtitle, extSubtitleOn, extSubtitleDelay, extSubtitleText, applyExternalSubtitle, toggleExtSubtitle, nudgeExtSubtitle,
    danmakuInfo, danmaku, danmakuOn, applyExternalDanmaku,
    attach, load, align, correctionTick, applyEvent, applySnapshot, reset, onBuffering, onTrackEnded, unblock, tryPlay, onAudioTrack,
    setVolume, toggleMute, setAudioTrack, setSubtitleTrack,
  };
});

export interface CodecSupport {
  h264: boolean;
  hevc: boolean;
  vp9: boolean;
  av1: boolean;
}

async function can(mime: string): Promise<boolean> {
  if (!('MediaCapabilities' in window)) return mime.includes('avc1');
  try {
    const r = await navigator.mediaCapabilities.decodingInfo({ type: 'file', video: { contentType: mime, width: 1920, height: 1080, bitrate: 8_000_000, framerate: 30 } });
    return r.supported;
  } catch {
    return false;
  }
}

let cached: Promise<CodecSupport> | null = null;

export function probeCodecs(): Promise<CodecSupport> {
  if (!cached) {
    cached = Promise.all([
      can('video/mp4; codecs="avc1.640028"'),
      can('video/mp4; codecs="hvc1.1.6.L93.B0"'),
      can('video/webm; codecs="vp9"'),
      can('video/mp4; codecs="av01.0.08M.08"'),
    ]).then(([h264, hevc, vp9, av1]) => ({ h264, hevc, vp9, av1 }));
  }
  return cached;
}

export function formatBytes(n: number): string {
  if (!n) return '-';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  let v = n;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v.toFixed(v >= 100 ? 0 : v >= 10 ? 1 : 2)} ${units[i]}`;
}

export function formatTime(sec: number): string {
  if (!isFinite(sec) || sec < 0) sec = 0;
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = Math.floor(sec % 60);
  const mm = String(m).padStart(2, '0');
  const ss = String(s).padStart(2, '0');
  return h ? `${h}:${mm}:${ss}` : `${m}:${ss}`;
}

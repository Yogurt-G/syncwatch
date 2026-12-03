/** 服务器时钟偏移估计：offset = serverTime − 本地时间。多轮取样取 RTT 最小的一次。 */
export class ClockSync {
  private offset = 0;
  private rtt = Infinity;

  get serverNow(): number {
    return Date.now() + this.offset;
  }

  update(t0: number, serverTime: number): void {
    const t1 = Date.now();
    const rtt = t1 - t0;
    if (rtt < 0 || rtt > 5000) return; // 异常样本丢弃
    const sampleOffset = serverTime - (t0 + t1) / 2;
    if (rtt <= this.rtt) {
      this.rtt = rtt;
      this.offset = sampleOffset;
    } else {
      // 非 RTT 最小样本做轻度平滑，避免长期漂移
      this.offset = this.offset * 0.8 + sampleOffset * 0.2;
    }
  }

  /** 以服务器时间轴计算当前应处的播放位置（秒） */
  targetPosition(position: number, baseServerTime: number, rate: number, playing: boolean): number {
    if (!playing) return position;
    const elapsed = Math.max(0, this.serverNow - baseServerTime) / 1000;
    return position + elapsed * rate;
  }
}

export const clock = new ClockSync();

/** 漂移处理决策 */
export type DriftAction = 'none' | 'nudge' | 'jump';

export function driftAction(diff: number): DriftAction {
  const abs = Math.abs(diff);
  if (abs < 1.5) return 'none'; // 1.5 秒内不干预：好友同步观影感觉不到，也避免频繁干预
  if (abs <= 4) return 'nudge'; // 1.5–4 秒只轻微变速追平，不硬跳
  return 'jump';
}

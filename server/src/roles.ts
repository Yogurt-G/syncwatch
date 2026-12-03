/** 四个固定的角色预设：进站必须选一个，同一时刻每个角色只能由一个人占用，后来者顶掉原占用者 */
export interface RolePreset {
  id: number;
  name: string;
  emoji: string;
  color: string;
}

export const ROLE_PRESETS: readonly RolePreset[] = [
  { id: 0, name: '呆瓜', emoji: '🤪', color: '#f5a524' },
  { id: 1, name: '冰箱太毒', emoji: '🧊', color: '#3bb3f0' },
  { id: 2, name: 'q+1', emoji: '➕', color: '#8e6cff' },
  { id: 3, name: '马德堡', emoji: '🐴', color: '#42c98a' },
];

export function isRoleId(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v >= 0 && v < ROLE_PRESETS.length;
}

export function roleOf(id: number | null | undefined): RolePreset | undefined {
  return id === null || id === undefined ? undefined : ROLE_PRESETS[id];
}

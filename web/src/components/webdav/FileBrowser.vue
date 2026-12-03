<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { useWebdavStore } from '@/stores/webdav';
import { useRoomStore } from '@/stores/room';
import { formatBytes } from '@/lib/codec';

const emit = defineEmits<{ close: [] }>();
/** video：选片；subtitle：挑独立字幕文件（srt / ass / vtt）；danmaku：挑弹幕文件（.xml）挂到当前片子上 */
const props = withDefaults(defineProps<{ kind?: 'video' | 'subtitle' | 'danmaku' }>(), { kind: 'video' });
const webdav = useWebdavStore();
const room = useRoomStore();
const isSub = computed(() => props.kind === 'subtitle');
const isDm = computed(() => props.kind === 'danmaku');
const isExtra = computed(() => isSub.value || isDm.value);

const mode = ref<'auto' | 'proxy' | 'remux' | 'transcode'>('auto');
const loading = ref('');
const error = ref('');

const hasConfig = computed(() => !!webdav.config);
const crumbs = computed(() => {
  const parts = webdav.path.split('/').filter(Boolean);
  return [{ name: '根目录', path: '/' }, ...parts.map((p, i) => ({ name: p, path: '/' + parts.slice(0, i + 1).join('/') }))];
});

onMounted(async () => {
  await webdav.loadConfig().catch(() => null);
  if (hasConfig.value) {
    webdav.reset();
    await webdav.browse('/');
  }
});

function open(entry: { isDir: boolean; path: string }) {
  if (entry.isDir) void webdav.browse(entry.path);
}

function isPickable(e: { isVideo?: boolean; isSubtitle?: boolean; isDanmaku?: boolean }) {
  if (isSub.value) return !!e.isSubtitle;
  if (isDm.value) return !!e.isDanmaku;
  return !!e.isVideo;
}

async function pick(entry: { path: string; name: string }) {
  loading.value = entry.name;
  error.value = '';
  try {
    if (isSub.value) await room.setSubtitle(entry.path, entry.name);
    else if (isDm.value) await room.setDanmaku(entry.path, entry.name);
    else await room.selectMedia(entry.path, entry.name, mode.value);
    emit('close');
  } catch (e) {
    error.value = (e as Error).message;
  } finally {
    loading.value = '';
  }
}

function mtime(ms: number) {
  if (!ms) return '';
  return new Date(ms).toLocaleDateString();
}
</script>

<template>
  <div class="modal-mask" @click.self="emit('close')">
    <div class="modal" style="width: min(860px, 94vw); height: 86vh">
      <div class="modal-head">
        <span>{{ isSub ? '选字幕' : isDm ? '选弹幕' : '选片' }}</span>
        <button class="btn btn-sm" @click="emit('close')">关闭</button>
      </div>

      <div class="modal-body">
        <template v-if="hasConfig">
          <div class="toolbar">
            <div class="crumbs">
              <button v-for="c in crumbs" :key="c.path" class="crumb" @click="webdav.browse(c.path, false)">{{ c.name }}</button>
            </div>
            <label v-if="!isSub" class="mode">
              播放方式
              <select v-model="mode" class="input">
                <option value="auto">自动（MP4 直出，其余转封装；浏览器解不了的编码自动转码 720p）</option>
                <option value="proxy">直出（浏览器原生解码）</option>
                <option value="remux">转封装（支持多音轨 / 字幕切换）</option>
                <option value="transcode">转码 720p（画质有损，服务器 CPU 实时转，最多 1–2 人同时开）</option>
              </select>
            </label>
          </div>

          <div v-if="webdav.browseError" class="alert" style="margin-bottom: 10px">{{ webdav.browseError }}</div>
          <div v-if="error" class="alert" style="margin-bottom: 10px">{{ error }}</div>

          <div class="file-table">
            <div class="row head">
              <span class="c-name">名称</span><span class="c-size">大小</span><span class="c-time">修改时间</span><span class="c-act"></span>
            </div>
            <div v-if="webdav.path !== '/'" class="row" @click="webdav.up()">
              <span class="c-name">← 返回上一级</span><span class="c-size"></span><span class="c-time"></span><span class="c-act"></span>
            </div>
            <div v-for="e in webdav.entries" :key="e.path" class="row" :class="{ dir: e.isDir, video: isPickable(e) }" @click="e.isDir ? open(e) : isPickable(e) ? pick(e) : null">
              <span class="c-name">
                <span class="ico">{{ e.isDir ? '📁' : e.isSubtitle ? '💬' : e.isDanmaku ? '💢' : e.isVideo ? '🎬' : '📄' }}</span>
                {{ e.name }}
                <span v-if="loading === e.name" class="tag">加载中…</span>
              </span>
              <span class="c-size">{{ e.isDir ? '' : formatBytes(e.size) }}</span>
              <span class="c-time">{{ mtime(e.mtime) }}</span>
              <span class="c-act">
                <button v-if="!isSub && e.isVideo" class="btn btn-sm btn-primary" :disabled="!!loading" @click.stop="pick(e)">播放</button>
                <button v-else-if="isSub && e.isSubtitle" class="btn btn-sm btn-primary" :disabled="!!loading" @click.stop="pick(e)">使用</button>
                <button v-else-if="isDm && e.isDanmaku" class="btn btn-sm btn-primary" :disabled="!!loading" @click.stop="pick(e)">使用</button>
              </span>
            </div>
            <div v-if="webdav.browsing" class="muted small" style="padding: 12px">加载中…</div>
            <div v-else-if="!webdav.entries.length" class="muted small" style="padding: 12px">这个目录是空的。</div>
          </div>
          <p v-if="isSub" class="muted small" style="margin: 10px 0 0">支持 srt / ass / ssa / vtt；服务器会转成 WebVTT 后给所有人同时显示，可在播放器的「音轨·字幕」菜单里调延迟。</p>
          <p v-else class="muted small" style="margin: 10px 0 0">
            转封装模式会由服务器 ffmpeg 把视频流原样封装为 HLS（视频不转码，仅音频必要时转 AAC），支持音轨 / 字幕切换；首次点播需要几秒到几十秒。
          </p>
        </template>
      </div>
    </div>
  </div>
</template>

<style scoped>
.toolbar { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; margin-bottom: 8px; }
.crumbs { display: flex; gap: 2px; flex-wrap: wrap; }
.crumb { background: none; border: 0; color: var(--accent-2); padding: 4px 6px; }
.crumb:hover { text-decoration: underline; }
.crumb + .crumb::before { content: '/'; color: var(--text-dim); margin-right: 6px; }
.mode { display: flex; align-items: center; gap: 8px; color: var(--text-dim); font-size: 13px; }
.mode .input { width: auto; padding: 5px 8px; }
.file-table { border: 1px solid var(--border); border-radius: 10px; overflow: hidden; }
.row { display: grid; grid-template-columns: 1fr 90px 110px 80px; gap: 8px; align-items: center; padding: 8px 12px; border-bottom: 1px solid var(--border); }
.row:last-child { border-bottom: 0; }
.row.head { background: var(--bg-3); color: var(--text-dim); font-size: 12px; }
.row:not(.head):hover { background: var(--bg-3); }
.row.dir { color: var(--accent-2); }
.c-size, .c-time { color: var(--text-dim); font-size: 12px; text-align: right; }
.c-act { text-align: right; }
.ico { margin-right: 6px; }
@media (max-width: 640px) {
  .c-time, .row { grid-template-columns: 1fr 70px 80px; }
  .c-time { display: none; }
}
</style>

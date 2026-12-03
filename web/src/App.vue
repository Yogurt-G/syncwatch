<script setup lang="ts">
import { onMounted } from 'vue';
import { useUserStore } from '@/stores/user';

const user = useUserStore();

onMounted(async () => {
  // 没有 cookie 时首次 /api/me 会自动建号并下发 cookie；身份只由角色预设决定，不再显示/编辑用户名
  await user.load();
  if (user.me) user.load(true);
});
</script>

<template>
  <div class="app">
    <header class="topbar">
      <RouterLink to="/" class="brand">
        <span class="brand-mark">同</span>
        <span class="brand-name">同映</span>
      </RouterLink>
    </header>
    <main class="main">
      <RouterView />
    </main>
  </div>
</template>

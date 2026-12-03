import { createRouter, createWebHistory } from 'vue-router';
import Room from '@/pages/Room.vue';

// 单房间模式：整站只有一个房间，其余路径全部回到根
export const router = createRouter({
  history: createWebHistory(),
  routes: [
    { path: '/', name: 'room', component: Room },
    { path: '/:pathMatch(.*)*', redirect: '/' },
  ],
});

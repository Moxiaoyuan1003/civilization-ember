<script setup lang="ts">
/**
 * 播放器页（PlayerPage）。
 *
 * 沉浸层：隐藏侧边栏。结构 = PlayerHeader（操作）/ [PlayerStage 舞台 + TranscriptPanel 转写]。
 *
 * 一个刻意的设计：即便原片丢了（transcript-only），这页也不是空页——
 * 转写文稿照样能读、能按句定位。文明断层场景里，"片子没了但话还在"是常态。
 */

import { onMounted, onUnmounted, watch } from 'vue'
import { useRoute } from 'vue-router'
import { usePlayerStore } from '@/stores/player'
import PlayerHeader from '@/components/player/PlayerHeader.vue'
import PlayerStage from '@/components/player/PlayerStage.vue'
import TranscriptPanel from '@/components/player/TranscriptPanel.vue'

const route = useRoute()
const store = usePlayerStore()

/**
 * 深链：从搜索结果 / AI 出处带 ?location=03:20 进来时，
 * 等播放器加载完把播放头定到那个时间点（第 12 期）。
 */
function applyLocation(): void {
  const m = /^(\d+):(\d{1,2})$/.exec(String(route.query.location ?? ''))
  if (!m) return
  const sec = Number(m[1]) * 60 + Number(m[2])
  if (!Number.isFinite(sec) || sec <= 0) return
  // 转写有分段就落到对应句（高亮 + 发 seek 请求），没有分段就只定播放头
  const idx = store.segments.findIndex((s) => sec >= s.startSec && sec < s.endSec)
  if (idx >= 0) {
    store.seekToSegment(idx)
  } else {
    store.seekTarget = sec
    store.seekSeq += 1
  }
}

onMounted(async () => {
  await store.load(String(route.params.id))
  applyLocation()
})

// 同页切换载体时重新加载
watch(
  () => route.params.id,
  async (id) => {
    if (id) {
      await store.load(String(id))
      applyLocation()
    }
  }
)

// 同页换 location（搜索结果再点同一片的另一处）时重新定位
watch(
  () => route.query.location,
  () => {
    if (!store.loading) applyLocation()
  }
)

// 离开播放器前落一次进度
onUnmounted(() => {
  void store.flushProgress()
})
</script>

<template>
  <div class="player">
    <PlayerHeader />
    <div class="player__body">
      <PlayerStage />
      <TranscriptPanel v-if="store.transcriptOpen" />
    </div>
  </div>
</template>

<style scoped>
.player {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
  background: var(--bg-base);
}

.player__body {
  flex: 1;
  display: flex;
  min-height: 0;
}
</style>

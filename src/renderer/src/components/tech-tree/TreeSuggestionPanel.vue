<script setup lang="ts">
/**
 * 入树建议面板（TreeSuggestionPanel，第 16 期）。
 *
 * treeing 阶段只生成建议、不自动改树；这个面板把待确认的建议列出来，
 * 每条显示：载体名、建议节点名、归属层、来源（AI/启发式）、理由。
 * 用户点"采纳"→ 真正写进技术树（补引用或新建节点）；点"忽略"→ 标 rejected。
 *
 * 为什么面板浮在画布右下角而不是占一栏：
 * 技术树页已经有右侧详情面板，建议是"偶尔处理一次"的东西，
 * 浮层可以随时收起，不挤压画布。
 */

import { computed } from 'vue'
import { storeToRefs } from 'pinia'
import { useTechTreeStore } from '@/stores/techTree'
import { LAYERS } from '@shared/types/layer'
import { Check, X, Lightbulb, Sparkles } from 'lucide-vue-next'

const store = useTechTreeStore()
const { pendingSuggestions, tree } = storeToRefs(store)

/** 面板是否展开（默认收起，避免一进页面就挡住画布） */
const open = defineModel<boolean>('open', { default: false })

/** 采纳/忽略中（防连点） */
const busy = defineModel<string | null>('busy', { default: null })

/** 该建议是否指向已存在的节点（面板上标"补引用"而不是"新建"） */
function isExisting(nodeName: string): boolean {
  return (tree.value?.nodes ?? []).some((n) => n.name === nodeName)
}

/** 层名 */
function layerName(layer: number): string {
  return LAYERS[layer]?.name ?? `层 ${layer}`
}

async function accept(id: string): Promise<void> {
  busy.value = id
  try {
    await store.acceptSuggestion(id)
  } finally {
    busy.value = null
  }
}

async function reject(id: string): Promise<void> {
  busy.value = id
  try {
    await store.rejectSuggestion(id)
  } finally {
    busy.value = null
  }
}
</script>

<template>
  <div v-if="open" class="suggest-panel">
    <div class="suggest-panel__head">
      <Lightbulb :size="15" />
      <span>入树建议</span>
      <span class="suggest-panel__count">{{ pendingSuggestions.length }}</span>
      <button class="suggest-panel__close" title="收起" @click="open = false">
        <X :size="14" />
      </button>
    </div>

    <div v-if="pendingSuggestions.length === 0" class="suggest-panel__empty">
      暂无待确认的入树建议。摄取任务跑到 treeing 阶段后会自动生成。
    </div>

    <ul v-else class="suggest-panel__list">
      <li v-for="s in pendingSuggestions" :key="s.id" class="suggest-item">
        <div class="suggest-item__top">
          <span class="suggest-item__node">{{ s.nodeName }}</span>
          <span class="suggest-item__tag" :class="{ 'suggest-item__tag--existing': isExisting(s.nodeName) }">
            {{ isExisting(s.nodeName) ? '补引用' : '新建节点' }}
          </span>
          <span class="suggest-item__layer">{{ layerName(s.layer) }}</span>
        </div>
        <div class="suggest-item__carrier">
          <span class="suggest-item__source">
            <Sparkles v-if="s.source === 'ai'" :size="11" />
            {{ s.source === 'ai' ? 'AI 建议' : '规则建议' }}
          </span>
          <span>《{{ s.carrierTitle }}》</span>
        </div>
        <p class="suggest-item__reason">{{ s.reason }}</p>
        <div class="suggest-item__actions">
          <button
            class="suggest-item__btn suggest-item__btn--accept"
            :disabled="busy === s.id"
            @click="accept(s.id)"
          >
            <Check :size="13" />
            采纳
          </button>
          <button
            class="suggest-item__btn"
            :disabled="busy === s.id"
            @click="reject(s.id)"
          >
            <X :size="13" />
            忽略
          </button>
        </div>
      </li>
    </ul>
  </div>
</template>

<style scoped>
.suggest-panel {
  width: 320px;
  max-height: 60vh;
  display: flex;
  flex-direction: column;
  background: var(--bg-surface);
  border: 1px solid var(--border-color);
  border-radius: 10px;
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.25);
  overflow: hidden;
}

.suggest-panel__head {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 8px 10px;
  font-size: 13px;
  font-weight: 600;
  color: var(--text-primary);
  border-bottom: 1px solid var(--border-color);
}

.suggest-panel__count {
  padding: 0 6px;
  border-radius: 8px;
  background: var(--ember-500);
  color: #fff;
  font-size: 11px;
  line-height: 16px;
}

.suggest-panel__close {
  margin-left: auto;
  background: none;
  border: none;
  color: var(--text-muted);
  cursor: pointer;
  display: inline-flex;
}

.suggest-panel__empty {
  padding: 14px 12px;
  font-size: 12px;
  color: var(--text-muted);
  line-height: 1.6;
}

.suggest-panel__list {
  list-style: none;
  margin: 0;
  padding: 6px;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.suggest-item {
  padding: 8px;
  border: 1px solid var(--border-color);
  border-radius: 8px;
  background: var(--bg-elevated);
}

.suggest-item__top {
  display: flex;
  align-items: center;
  gap: 6px;
}

.suggest-item__node {
  font-size: 13px;
  font-weight: 600;
  color: var(--text-primary);
}

.suggest-item__tag {
  font-size: 11px;
  padding: 1px 6px;
  border-radius: 6px;
  border: 1px solid var(--border-color);
  color: var(--text-muted);
}

.suggest-item__tag--existing {
  color: var(--ember-400);
  border-color: var(--ember-500);
}

.suggest-item__layer {
  margin-left: auto;
  font-size: 11px;
  color: var(--text-muted);
}

.suggest-item__carrier {
  margin-top: 4px;
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  color: var(--text-secondary);
}

.suggest-item__source {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  font-size: 11px;
  color: var(--text-muted);
}

.suggest-item__reason {
  margin: 6px 0 0;
  font-size: 12px;
  line-height: 1.5;
  color: var(--text-secondary);
}

.suggest-item__actions {
  margin-top: 8px;
  display: flex;
  gap: 6px;
}

.suggest-item__btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 26px;
  padding: 0 10px;
  font-size: 12px;
  border-radius: 6px;
  border: 1px solid var(--border-color);
  background: var(--bg-surface);
  color: var(--text-secondary);
  cursor: pointer;
}

.suggest-item__btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.suggest-item__btn--accept {
  border-color: var(--ember-500);
  color: var(--ember-400);
}
</style>

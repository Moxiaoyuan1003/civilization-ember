/**
 * 入树建议（Treeing Suggestion）类型定义。
 *
 * 第 16 期的 treeing 阶段不"自动改树"——AI（或确定性启发式）只提出建议，
 * 由用户在技术树页的"入树建议"面板里逐条采纳/忽略，采纳后才真正写进技术树。
 *
 * 为什么不让 AI 直接改树：
 * - 技术树是全局共享数据（火种只有一份），一次错误的自动写入会污染整棵树；
 * - AI 可能不可用（没配 Key / 网络挂），启发式兜底也要走同一条"人确认"通道；
 * - 建议表独立成一张表，采纳/忽略都有记录，可追溯、可回滚。
 */

import type { LayerLevel } from './layer'

/** 建议状态：待确认 / 已采纳 / 已忽略 */
export type TreeSuggestionStatus = 'pending' | 'accepted' | 'rejected'

/** 建议来源：AI 生成 / 确定性启发式（无 AI 时兜底） */
export type TreeSuggestionSource = 'ai' | 'heuristic'

/**
 * 一条入树建议。
 *
 * 语义有两种，靠 nodeName 与现有节点的关系区分（采纳时自动处理）：
 * - nodeName 已存在于技术树：给该节点补一条引用（这个载体支撑了它）；
 * - nodeName 不存在：新建一个节点，并挂上本载体的引用。
 */
export interface TreeSuggestion {
  /** 建议唯一 id */
  id: string
  /** 提出建议的载体 id */
  carrierId: string
  /** 载体标题（列表展示用，冗余存一份避免每次回查） */
  carrierTitle: string
  /** 建议的节点名 */
  nodeName: string
  /** 归属层 0-6 */
  layer: LayerLevel
  /** 一句话摘要 */
  summary: string
  /** 为什么建议这个（给用户判断采纳与否的理由） */
  reason: string
  /** 建议的前置节点 id（可选；采纳新建节点时用它连一条依赖边） */
  prerequisiteId?: string
  /** 引用的位置（可选；不填采纳时按载体类型给默认值） */
  location?: string
  /** 状态 */
  status: TreeSuggestionStatus
  /** 来源 */
  source: TreeSuggestionSource
  /** 创建时间（ISO 字符串） */
  createdAt: string
}

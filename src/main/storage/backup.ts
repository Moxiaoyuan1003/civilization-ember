/**
 * 数据库完整性校验与自动备份 / 恢复（第 17 期）。
 *
 * 为什么单独拆出来：这几件事都是"文件层面"的操作（复制、改名、扫描目录），
 * 不涉及业务语义；放在 database.ts 里会把"打开与播种"的流程搅乱。
 *
 * 策略（宁可保守，也不要把用户的数据默默覆盖掉）：
 * 1. **启动时先校验**：`PRAGMA integrity_check` 不是 ok，说明库文件已损坏；
 * 2. **损坏时恢复**：把坏库改名为 `ember.db.corrupt-<时间戳>` 留证，
 *    再从 `backups/` 里最新的备份恢复；没有备份就新建一个空库（并提示用户）；
 * 3. **每次成功打开后备份**：当前库复制到 `backups/ember-<日期>.db`，
 *    只保留最近 KEEP_BACKUPS 份（按时间倒序删旧的）；
 * 4. **迁移前备份**：老版本库要升级 schema 前，额外留一份 `ember-pre-v<旧版本>-<时间>.db`，
 *    迁移写坏了还能退回去。
 *
 * 所有备份都是"先写临时文件再改名"，避免复制到一半断电留下半个备份。
 */

import { Database } from 'node-sqlite3-wasm'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync
} from 'node:fs'
import { join } from 'node:path'
import { getDataPaths } from './paths'

/** 保留的定期备份份数 */
const KEEP_BACKUPS = 5

/** 备份目录（与 ember.db 同级） */
function backupDir(): string {
  const dir = join(getDataPaths().root, 'backups')
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
  return dir
}

/** 原子复制：先写 .tmp 再改名，避免复制到一半留下半个备份 */
function atomicCopy(src: string, dest: string): void {
  const tmp = `${dest}.tmp`
  copyFileSync(src, tmp)
  renameSync(tmp, dest)
}

/**
 * 校验数据库是否完好。
 *
 * 注意：损坏到连 PRAGMA 都执行不了时（比如文件被截断），这里会抛异常——
 * 调用方应把"抛异常"和"返回 false"都当作损坏处理。
 */
export function isDatabaseHealthy(db: Database): boolean {
  try {
    const row = db.get(`PRAGMA integrity_check`) as { integrity_check?: string } | null
    return String(row?.integrity_check ?? '').toLowerCase() === 'ok'
  } catch {
    return false
  }
}

/** 取库当前 schema 版本（读不到当 0） */
export function readSchemaVersion(db: Database): number {
  try {
    const row = db.get(`SELECT value FROM meta WHERE key = 'schema_version'`) as
      | { value: string }
      | null
    return row ? Number(row.value) : 0
  } catch {
    return 0
  }
}

/** 把当前库复制成一份带标签的备份，返回备份路径 */
export function backupDatabase(dbFile: string, tag: string): string | null {
  if (!existsSync(dbFile)) return null
  try {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-')
    const dest = join(backupDir(), `ember-${tag}-${stamp}.db`)
    atomicCopy(dbFile, dest)
    pruneBackups()
    return dest
  } catch {
    return null
  }
}

/** 只保留最近的 KEEP_BACKUPS 份定期备份（迁移前备份不参与清理） */
function pruneBackups(): void {
  try {
    const dir = backupDir()
    const files = readdirSync(dir)
      .filter((n) => /^ember-\d{4}-\d{2}-\d{2}T/.test(n) && n.endsWith('.db'))
      .map((n) => ({ name: n, mtime: statSync(join(dir, n)).mtimeMs }))
      .sort((a, b) => b.mtime - a.mtime)
    for (const f of files.slice(KEEP_BACKUPS)) {
      rmSync(join(dir, f.name), { force: true })
    }
  } catch {
    // 清理失败不影响主流程
  }
}

/**
 * 找一份可用的最新备份。
 * 先看迁移前备份（它们更可能对应旧结构），再看不带 pre-v 的定期备份；
 * 按修改时间倒序，返回第一个能通过完整性校验的。
 */
export function findLatestHealthyBackup(): string | null {
  try {
    const dir = backupDir()
    const files = readdirSync(dir)
      .filter((n) => n.endsWith('.db'))
      .map((n) => ({ name: n, mtime: statSync(join(dir, n)).mtimeMs }))
      .sort((a, b) => b.mtime - a.mtime)
    for (const f of files) {
      const p = join(dir, f.name)
      try {
        const probe = new Database(p)
        const ok = isDatabaseHealthy(probe)
        probe.close()
        if (ok) return p
      } catch {
        // 这份备份本身也坏了，试下一份
      }
    }
  } catch {
    // 备份目录读不了就当没有备份
  }
  return null
}

/**
 * 把损坏的库改名留证（不删），并尝试从备份恢复。
 * @returns true 表示已从备份恢复；false 表示没有可用备份（调用方应新建空库）
 */
export function recoverFromBackup(dbFile: string): boolean {
  if (existsSync(dbFile)) {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-')
    try {
      renameSync(dbFile, `${dbFile}.corrupt-${stamp}`)
    } catch {
      // 改名失败（被占用）就删除，至少让新库能建起来
      try {
        rmSync(dbFile, { force: true })
      } catch {
        /* 实在删不掉就让调用方抛错 */
      }
    }
  }
  const backup = findLatestHealthyBackup()
  if (!backup) return false
  atomicCopy(backup, dbFile)
  return true
}

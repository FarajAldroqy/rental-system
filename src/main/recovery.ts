import fs from 'fs'
import { checkDatabaseBytes, listSafetySnapshots } from './db'
import { backupTime, listBackups, newestBackupFirst, readBackupFile } from './backup'
import { syncRenameSync } from './durable'
import { logError } from './log'

// استرجاع القاعدة عند تلف ملفها أو فقدانه: يُبحث عن أحدث حالة سليمة بين نسخ الأمان المحلية
// (مجلد snapshots بجانب القاعدة) والنسخ الاحتياطية، وكل مرشّح يُفحص كاملاً قبل اعتماده.

export interface RecoverySource {
  kind: 'snapshot' | 'backup'
  name: string
  path: string
  /** وقت حفظ هذه الحالة */
  time: Date
}

export interface RecoveryCandidate extends RecoverySource {
  bytes: Buffer
}

function stampNow(): string {
  const d = new Date()
  const p = (n: number): string => String(n).padStart(2, '0')
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
}

function backupSources(): RecoverySource[] {
  try {
    return listBackups()
      .map((b) => ({ name: b.name, path: b.path, size: b.size, mtime: Date.parse(b.mtime), time: backupTime(b.name, Date.parse(b.mtime)) }))
      .sort(newestBackupFirst)
      .map((b) => ({ kind: 'backup' as const, name: b.name, path: b.path, time: new Date(b.time) }))
  } catch (e) {
    logError(e, 'recovery: list backups')
    return []
  }
}

/** كل ما يمكن الاسترجاع منه، الأحدث أولاً */
export function listRecoverySources(file: string): RecoverySource[] {
  // نسخ الأمان مرتّبة برقمها التسلسلي (لا بالساعة)، والنسخ الاحتياطية بوقتها؛ تُدمج القائمتان حسب الوقت
  const snaps: RecoverySource[] = listSafetySnapshots(file).map((s) => ({ kind: 'snapshot', name: s.name, path: s.path, time: s.time }))
  const backups = backupSources()
  const out: RecoverySource[] = []
  let i = 0
  let j = 0
  while (i < snaps.length || j < backups.length) {
    if (j >= backups.length || (i < snaps.length && snaps[i].time.getTime() >= backups[j].time.getTime())) out.push(snaps[i++])
    else out.push(backups[j++])
  }
  return out
}

/** هل يوجد ما يدل على أن لهذا التثبيت بيانات سابقة؟ (فلا يُبدأ بقاعدة فارغة بصمت إن غاب ملف القاعدة) */
export function hasPriorData(file: string): boolean {
  try {
    if (fs.existsSync(`${file}.running`)) return true
    if (listSafetySnapshots(file).length) return true
    return listBackups().length > 0
  } catch (e) {
    logError(e, 'recovery: prior data')
    return false
  }
}

/**
 * أحدث حالة سليمة يمكن الاسترجاع منها. كل مرشّح يُقرأ ويُفك تشفيره وتُفحص بنيته كاملة؛
 * التالف منها (نسخة أُخذت من قاعدة تالفة في إصدار سابق، أو ملف مبتور) يُتجاوز إلى الأقدم.
 */
export async function findRecoveryCandidate(file: string, skip: Set<string> = new Set()): Promise<RecoveryCandidate | null> {
  for (const src of listRecoverySources(file)) {
    if (skip.has(src.path)) continue
    try {
      const bytes = src.kind === 'snapshot' ? await fs.promises.readFile(src.path) : await readBackupFile(src.path)
      const problem = await checkDatabaseBytes(bytes)
      if (!problem) return { ...src, bytes }
      logError(new Error(`${src.name}: ${problem}`), 'recovery: candidate rejected')
    } catch (e) {
      logError(e, `recovery: candidate ${src.name}`)
    }
  }
  return null
}

/** يُبعد ملف القاعدة التالف باسم آخر (لا يُحذف أبداً). يعيد الاسم الجديد إن وُجد الملف */
export function setAsideDamaged(file: string): string | null {
  const tag = stampNow()
  let moved: string | null = null
  for (const f of [file, `${file}.new`]) {
    try {
      if (!fs.existsSync(f)) continue
      let target = `${f}.corrupt-${tag}`
      for (let n = 2; fs.existsSync(target); n++) target = `${f}.corrupt-${tag}_${n}`
      fs.renameSync(f, target)
      if (f === file) moved = target
    } catch (e) {
      logError(e, 'recovery: set aside damaged file')
    }
  }
  return moved
}

/** يضع الحالة المسترجعة مكان القاعدة: الملف التالف يُبعد أولاً، ثم تُكتب الحالة كاملة وتُثبَّت قبل تسميتها */
export function restoreCandidate(file: string, bytes: Uint8Array): void {
  const tmp = `${file}.restore`
  const fd = fs.openSync(tmp, 'w')
  try {
    fs.writeFileSync(fd, bytes)
    fs.fsyncSync(fd)
  } finally {
    fs.closeSync(fd)
  }
  setAsideDamaged(file)
  fs.renameSync(tmp, file)
  syncRenameSync(file)
}

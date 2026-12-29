import fs from 'fs'
import path from 'path'
import crypto from 'crypto'
import { userDir, backupDir, loadSettings } from './settings'
import { fernetEncryptToFile, fernetDecrypt, fernetFileDigest, generateKey, isValidKey } from './fernet'
import { exportBuffer, isValidSqlite, integrityProblem, writeVersion, getDbPath } from './db'
import { writeFileDurableSync, syncRenameSync } from './durable'
import { logError } from './log'
import type { BackupFile } from '@shared/types'

// المفتاح الثابت المستخدم في النظام القديم — نحتفظ به فقط لقراءة نسخه الاحتياطية
const LEGACY_KEY = 'PQ8BLMZZYQedOIZbrV5XdKB3w4mNJz31kc2tyfp_VHg='

function keyFile(): string {
  return path.join(userDir(), 'backup.key')
}

function readKey(file: string): string | null {
  try {
    const k = fs.readFileSync(file, 'utf-8').trim()
    return isValidKey(k) ? k : null
  } catch {
    return null
  }
}

/**
 * مفتاح خاص بكل تثبيت (بدل المفتاح المكشوف في كود النظام القديم).
 * ضياع المفتاح = ضياع كل النسخ المشفّرة به، لذلك يُكتب بطريقة تتحمّل انقطاع الكهرباء وتُحفظ منه
 * نسخة ثانية (backup.key.bak)، ولا يُولَّد مفتاح جديد ما دامت إحدى النسختين مقروءة.
 */
export function getKey(): string {
  const main = keyFile()
  const spare = `${main}.bak`
  const fromMain = readKey(main)
  if (fromMain) {
    if (readKey(spare) !== fromMain) {
      try {
        writeFileDurableSync(spare, fromMain)
      } catch (e) {
        logError(e, 'backup key: write spare copy')
      }
    }
    return fromMain
  }
  const fromSpare = readKey(spare)
  if (fromSpare) {
    logError(new Error('ملف مفتاح النسخ الاحتياطية تالف أو مفقود: استُعيد من النسخة الثانية backup.key.bak'), 'backup key')
    try {
      writeFileDurableSync(main, fromSpare)
    } catch (e) {
      logError(e, 'backup key: restore from spare copy')
    }
    return fromSpare
  }
  // لا مفتاح مقروء: إن وُجد ملف تالف يُحفظ جانباً (لا يُحذف) ثم يُولَّد مفتاح جديد
  if (fs.existsSync(main)) {
    logError(new Error('ملف مفتاح النسخ الاحتياطية غير صالح: النسخ السابقة المشفّرة به لا يمكن فتحها بالمفتاح الجديد'), 'backup key')
    try {
      fs.renameSync(main, `${main}.invalid-${stamp()}`)
    } catch {
      /* ignore */
    }
  }
  const k = generateKey()
  fs.mkdirSync(userDir(), { recursive: true })
  writeFileDurableSync(main, k)
  try {
    writeFileDurableSync(spare, k)
  } catch (e) {
    logError(e, 'backup key: write spare copy')
  }
  return k
}

function stamp(): string {
  const d = new Date()
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

/**
 * يعطي الملف المكتمل اسمه النهائي. برامج الحماية والمزامنة (OneDrive) على ويندوز تقفل الملف الجديد
 * لحظات: نعيد المحاولة نحو 5 ثوانٍ، ثم ننسخه كحل أخير (القراءة مسموحة حتى أثناء الفحص).
 */
async function finalize(part: string, out: string): Promise<void> {
  for (let i = 0; ; i++) {
    try {
      await fs.promises.rename(part, out)
      return
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code || ''
      if (!['EPERM', 'EACCES', 'EBUSY'].includes(code)) throw e
      if (i >= 12) break
      await sleep(Math.min(600, 50 * (i + 1)))
    }
  }
  await fs.promises.copyFile(part, out)
  await fs.promises.unlink(part).catch(() => undefined) // إن بقي مقفولاً يُحذف مع النسخة التالية
}

// ---------------------------------------------------------------- حالة آخر نسخة
interface BackupState {
  /** مسار آخر نسخة أُنشئت وتُحقق منها */
  path: string
  size: number
  /** بصمة محتوى القاعدة الذي تحويه */
  sha256: string
}

function stateFile(): string {
  return path.join(userDir(), 'backup-state.json')
}

function readState(): BackupState | null {
  try {
    const s = JSON.parse(fs.readFileSync(stateFile(), 'utf-8'))
    return s && typeof s.path === 'string' && typeof s.sha256 === 'string' && typeof s.size === 'number' ? s : null
  } catch {
    return null
  }
}

function writeState(s: BackupState): void {
  try {
    writeFileDurableSync(stateFile(), JSON.stringify(s))
  } catch (e) {
    logError(e, 'backup state') // ضياعها لا يضر: تُنشأ نسخة جديدة في المرة القادمة
  }
}

/** عدّاد التعديلات عند آخر نسخة احتياطية في هذه الجلسة (لمعرفة هل تغيّرت البيانات بعدها) */
let backedUp: { db: string; version: number } | null = null

/** هل تغيّرت البيانات منذ آخر نسخة احتياطية في هذه الجلسة؟ (فحص فوري بلا قراءة للقرص) */
export function backupIsStale(): boolean {
  return !backedUp || backedUp.db !== getDbPath() || backedUp.version !== writeVersion()
}

/**
 * يتحقق أن ملف النسخة على القرص يُفك بمفتاحنا ويحوي المحتوى ذا البصمة المعطاة تماماً.
 * قفل عابر على الملف (برنامج الحماية يفحص الملف الجديد على ويندوز) ليس فشلاً في التحقق: تُعاد المحاولة.
 */
async function holds(file: string, sha256: string, size?: number): Promise<boolean> {
  for (let i = 0; ; i++) {
    try {
      if (size != null && (await fs.promises.stat(file)).size !== size) return false
      return (await fernetFileDigest(file, getKey())) === sha256
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code || ''
      if (!['EPERM', 'EACCES', 'EBUSY'].includes(code) || i >= 10) return false
      await sleep(Math.min(600, 50 * (i + 1)))
    }
  }
}

/**
 * نسخة احتياطية مشفّرة من القاعدة المفتوحة. الضمانات:
 *  - لا تُؤخذ نسخة من قاعدة لم تجتز فحص السلامة (فلا تحلّ نسخة تالفة محل نسخة سليمة أبداً).
 *  - تُكتب باسم مؤقت (.part)، ثم تُقرأ من القرص ويُفك تشفيرها وتُطابَق مع الأصل، ثم تأخذ اسمها النهائي.
 *    انقطاع الكهرباء أثناء الكتابة لا يترك نسخة مبتورة باسم نسخة سليمة.
 *  - لا تُحذف أي نسخة قديمة إلا بعد نجاح الجديدة والتحقق منها.
 *  - إن لم تتغيّر البيانات منذ آخر نسخة (وما زال ملفها سليماً) لا تُنشأ نسخة مكرّرة، فلا يُزيح فتحُ البرنامج
 *    وإغلاقه مراراً النسخَ الأقدم. force: نسخة جديدة في كل الأحوال (طلب المستخدم).
 */
export async function createBackup(opts: { force?: boolean } = {}): Promise<string> {
  const problem = integrityProblem()
  if (problem)
    throw new Error(`لم تُنشأ نسخة احتياطية لأن فحص سلامة قاعدة البيانات فشل (${problem}). النسخ الاحتياطية السابقة لم تُمسّ.`)
  const version = writeVersion()
  const db = getDbPath()
  const data = exportBuffer()
  const sha256 = crypto.createHash('sha256').update(data).digest('hex')
  const dir = path.resolve(backupDir())
  if (!opts.force) {
    const last = readState()
    if (last && last.sha256 === sha256 && path.dirname(path.resolve(last.path)) === dir && (await holds(last.path, sha256, last.size))) {
      backedUp = { db, version }
      return last.path
    }
  }
  await fs.promises.mkdir(dir, { recursive: true })
  const out = path.join(dir, nextBackupName(dir))
  const part = out + '.part'
  await fernetEncryptToFile(data, getKey(), part)
  if (!(await holds(part, sha256))) {
    await fs.promises.rm(part, { force: true }).catch(() => undefined)
    throw new Error('النسخة الاحتياطية المكتوبة على القرص لا تطابق البيانات (خلل في القرص أو في مجلد النسخ). النسخ السابقة لم تُمسّ.')
  }
  await finalize(part, out)
  syncRenameSync(out)
  writeState({ path: out, size: (await fs.promises.stat(out)).size, sha256 })
  backedUp = { db, version }
  try {
    prune(dir, loadSettings().max_backups, out)
  } catch (e) {
    logError(e, 'backup: prune')
  }
  return out
}

// ---------------------------------------------------------------- الاحتفاظ بالنسخ
/** إضافةً إلى آخر N نسخة (الإعدادات): آخر نسخة من كل يوم ومن كل شهر، فلا تُزاح نسخ الأيام السابقة بسرعة */
export const BACKUP_POLICY = { days: 7, months: 6, minBytes: 1024 }

export interface BackupEntry {
  name: string
  /** وقت النسخة (من اسمها، أو من تاريخ الملف إن لم يحمل الاسم وقتاً) */
  time: number
  size: number
  /** تاريخ الملف: آخر ما يُحتكم إليه في ترتيب نسخ تحمل الوقت نفسه */
  mtime?: number
}

/** وقت النسخة من اسمها backup_YYYYMMDD_HHMMSS (ثابت حتى لو نُسخ الملف فتغيّر تاريخه) */
export function backupTime(name: string, mtimeMs: number): number {
  const m = /^backup_(\d{4})(\d{2})(\d{2})_(\d{2})(\d{2})(\d{2})/.exec(name)
  if (!m) return mtimeMs
  const t = new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]).getTime()
  return Number.isFinite(t) ? t : mtimeMs
}

/** رقم النسخة ضمن الثانية الواحدة: backup_..._3.enc ← 3 (الاسم بلا لاحقة = 1) */
function backupSerial(name: string): number {
  const m = /^backup_\d{8}_\d{6}(?:_(\d+))?\.enc$/.exec(name)
  return m ? Number(m[1] || 1) : 0
}

/** ترتيب النسخ من الأحدث إلى الأقدم: وقت الاسم، ثم رقمها ضمن الثانية، ثم تاريخ الملف */
export function newestBackupFirst(a: BackupEntry, b: BackupEntry): number {
  return b.time - a.time || backupSerial(b.name) - backupSerial(a.name) || (b.mtime ?? 0) - (a.mtime ?? 0) || (a.name < b.name ? 1 : -1)
}

/** اسم النسخة التالية. نسختان في الثانية نفسها: الثانية تأخذ رقماً أعلى من كل ما في المجلد لتلك الثانية */
function nextBackupName(dir: string): string {
  const base = `backup_${stamp()}`
  let top = 0
  try {
    for (const f of fs.readdirSync(dir)) if (f.startsWith(base)) top = Math.max(top, backupSerial(f.replace(/\.part$/, '')))
  } catch {
    /* المجلد أُنشئ للتو */
  }
  return top ? `${base}_${top + 1}.enc` : `${base}.enc`
}

/**
 * النسخ التي تُحذف. يبقى: أحدث keepRecent نسخة + آخر نسخة من كل يوم (آخر 7 أيام فيها نسخ)
 * + آخر نسخة من كل شهر (آخر 6 أشهر) + أحدث نسخة حجمها ضعف النسخة الأخيرة على الأقل
 * (إن بدأت قاعدة جديدة فارغة لا تُزيح نسخُها آخرَ نسخة من البيانات الكاملة).
 * الملفات الأصغر من أن تكون نسخة (مبتورة من إصدار قديم) لا تُحسب ولا تُحذف.
 */
export function backupsToRemove<T extends BackupEntry>(items: T[], keepRecent: number, p = BACKUP_POLICY): T[] {
  const real = items.filter((f) => f.size >= p.minBytes).sort(newestBackupFirst)
  const keep = new Set<T>(real.slice(0, Math.max(1, keepRecent)))
  const days: string[] = []
  const months: string[] = []
  for (const f of real) {
    const d = new Date(f.time)
    const month = `${d.getFullYear()}-${d.getMonth()}`
    const day = `${month}-${d.getDate()}`
    if (!days.includes(day) && days.length < p.days) {
      days.push(day)
      keep.add(f)
    }
    if (!months.includes(month) && months.length < p.months) {
      months.push(month)
      keep.add(f)
    }
  }
  const newest = real[0]
  if (newest) {
    const muchBigger = (f: T): boolean => f.size >= newest.size * 2
    if (![...keep].some(muchBigger)) {
      const g = real.find(muchBigger)
      if (g) keep.add(g)
    }
  }
  return real.filter((f) => !keep.has(f))
}

function prune(dir: string, keep: number, protect: string): void {
  const names = fs.readdirSync(dir)
  // بقايا نسخ لم تكتمل (انقطاع أثناء الكتابة)
  for (const f of names) {
    if (/^backup_.*\.enc\.part$/.test(f) && path.join(dir, f) !== protect + '.part') {
      try {
        fs.unlinkSync(path.join(dir, f))
      } catch {
        /* ignore */
      }
    }
  }
  const entries: BackupEntry[] = []
  for (const name of names) {
    if (!/^backup_.*\.enc$/.test(name)) continue
    try {
      const st = fs.statSync(path.join(dir, name))
      if (st.isFile()) entries.push({ name, time: backupTime(name, st.mtimeMs), size: st.size, mtime: st.mtimeMs })
    } catch {
      /* حُذف أثناء القراءة */
    }
  }
  for (const f of backupsToRemove(entries, keep)) {
    const p = path.join(dir, f.name)
    if (p === protect) continue
    try {
      fs.unlinkSync(p)
    } catch {
      /* ignore */
    }
  }
}

export function listBackups(): BackupFile[] {
  const dir = backupDir()
  if (!fs.existsSync(dir)) return []
  const out: BackupFile[] = []
  for (const f of fs.readdirSync(dir)) {
    if (!/\.(enc|db)$/i.test(f) || f.startsWith('.') || f.startsWith('~$')) continue
    const p = path.join(dir, f)
    try {
      const st = fs.statSync(p)
      if (st.isFile()) out.push({ name: f, path: p, size: st.size, mtime: st.mtime.toISOString() })
    } catch {
      /* ملف حُذف أثناء القراءة */
    }
  }
  return out.sort((a, b) => b.mtime.localeCompare(a.mtime))
}

/** يقرأ ملف نسخة (.enc مشفّر أو .db عادي) ويعيد محتوى قاعدة SQLite */
export async function readBackupFile(file: string): Promise<Buffer> {
  const buf = await fs.promises.readFile(file)
  if (await isValidSqlite(buf)) return buf
  for (const key of [getKey(), LEGACY_KEY]) {
    try {
      const dec = fernetDecrypt(buf, key)
      if (await isValidSqlite(dec)) return dec
    } catch {
      /* try next key */
    }
  }
  throw new Error('تعذّر فك تشفير الملف أو أنه ليس قاعدة بيانات صالحة')
}

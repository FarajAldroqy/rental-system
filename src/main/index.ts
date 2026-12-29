import path from 'path'
import fs from 'fs'
import { app, BrowserWindow, dialog, shell, Menu, powerMonitor, screen } from 'electron'
import { openDatabase, closeDatabase, flushSync, setDbLogger, DatabaseCorruptError, DatabaseMissingError, type OpenReport } from './db'
import { registerIpc, exclusive } from './ipc'
import { userDir, backupDir, settingsProblem } from './settings'
import { createBackup, backupIsStale } from './backup'
import { findRecoveryCandidate, restoreCandidate, setAsideDamaged, hasPriorData } from './recovery'
import { cleanPrintTemp, closePrintWindows } from './print'
import { logError } from './log'
import { BRAND } from '@shared/brand'

// مجلد بيانات باسم لاتيني ثابت بدل اسم المنتج العربي.
// RENTAL_DATA_DIR: مجلد بيانات بديل (للاختبار أو للتشغيل المحمول) دون المساس بالبيانات الأصلية.
app.setPath('userData', process.env['RENTAL_DATA_DIR'] || path.join(app.getPath('appData'), BRAND.dataDir))

process.on('uncaughtException', (e) => logError(e, 'uncaughtException'))
process.on('unhandledRejection', (e) => logError(e, 'unhandledRejection'))
setDbLogger(logError)

let mainWindow: BrowserWindow | null = null
let dbReady = false
let quitState: 'no' | 'running' | 'done' = 'no'
let relaunchAfterQuit = false

// ---------------------------------------------------------------- النافذة الرئيسية
function showMainWindow(): void {
  if (!mainWindow || mainWindow.isDestroyed()) {
    if (dbReady) createWindow()
    return
  }
  if (mainWindow.isMinimized()) mainWindow.restore()
  mainWindow.show()
  mainWindow.focus()
}

function createWindow(): void {
  // حدّ أدنى صغير لا يتجاوز مساحة الشاشة الفعلية أبداً: على شاشات 1366×768 مع تكبير ويندوز 125% أو 150%
  // كان الحد القديم (1080×680) أكبر من الشاشة نفسها، فيخرج أسفل النافذة عن الشاشة ولا يمكن الوصول إليه بالتمرير.
  let area = { width: 1360, height: 860 }
  try {
    area = screen.getPrimaryDisplay().workAreaSize
  } catch (e) {
    logError(e, 'screen size')
  }
  const win = new BrowserWindow({
    width: Math.min(1360, area.width),
    height: Math.min(860, area.height),
    minWidth: Math.min(900, area.width),
    minHeight: Math.min(560, area.height),
    show: false,
    title: BRAND.appName,
    backgroundColor: '#f6f7fb',
    autoHideMenuBar: true,
    icon: path.join(app.getAppPath(), 'resources', 'icon.png'),
    webPreferences: {
      preload: path.join(__dirname, '../preload/index.js'),
      sandbox: false,
      contextIsolation: true,
      nodeIntegration: false,
      spellcheck: false
    }
  })
  mainWindow = win

  let shown = false
  const reveal = (): void => {
    if (shown || win.isDestroyed()) return
    shown = true
    win.maximize()
    win.show()
    void showStartupNotices()
  }
  win.once('ready-to-show', reveal)
  // لا تبقَ النافذة مخفية للأبد إن تعثّر تحميل الواجهة
  setTimeout(reveal, 8000)

  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^(https?|mailto):/i.test(url)) void shell.openExternal(url)
    return { action: 'deny' }
  })
  // إسقاط ملف على النافذة كان يستبدل الواجهة بمحتوى الملف دون طريق للعودة
  win.webContents.on('will-navigate', (e, url) => {
    const strip = (u: string): string => u.split('#')[0]
    if (strip(url) !== strip(win.webContents.getURL())) e.preventDefault()
  })

  // الواجهة تعطّلت: كل البيانات في العملية الرئيسية، فإعادة التحميل آمنة
  let reloads: number[] = []
  win.webContents.on('render-process-gone', (_e, details) => {
    logError(new Error(`renderer gone: ${details.reason} (exit ${details.exitCode})`), 'renderer')
    if (quitState !== 'no' || win.isDestroyed() || details.reason === 'clean-exit') return
    const now = Date.now()
    reloads = reloads.filter((t) => now - t < 60_000)
    if (reloads.length >= 3) {
      dialog.showErrorBox('تعذّر تشغيل الواجهة', 'تعطّلت واجهة البرنامج عدة مرات متتالية. أغلق البرنامج وأعد تشغيله.\nبياناتك محفوظة.')
      return
    }
    reloads.push(now)
    win.webContents.reload()
  })

  let hangDialog: AbortController | null = null
  win.on('unresponsive', () => {
    if (hangDialog || quitState !== 'no' || win.isDestroyed()) return
    logError(new Error('window unresponsive'), 'renderer')
    const ctl = (hangDialog = new AbortController())
    dialog
      .showMessageBox(win, {
        type: 'warning',
        title: BRAND.appName,
        message: 'الواجهة لا تستجيب',
        detail: 'يمكنك الانتظار قليلاً، أو إعادة تحميل الواجهة. بياناتك المحفوظة لن تتأثر.',
        buttons: ['انتظار', 'إعادة تحميل الواجهة'],
        defaultId: 0,
        cancelId: 0,
        noLink: true,
        signal: ctl.signal
      })
      .then((r) => {
        if (r.response === 1 && !win.isDestroyed()) win.webContents.forcefullyCrashRenderer()
      })
      .catch(() => undefined)
      .finally(() => {
        if (hangDialog === ctl) hangDialog = null
      })
  })
  win.on('responsive', () => hangDialog?.abort())

  // إنهاء جلسة ويندوز (إيقاف تشغيل/تسجيل خروج): نحفظ فوراً ما لم يُحفظ بعد
  win.on('session-end', emergencySave)

  win.webContents.on('did-fail-load', (_e, code, desc, url, isMainFrame) => {
    if (isMainFrame && code !== -3) logError(new Error(`did-fail-load ${code} ${desc} ${url}`), 'renderer')
  })

  if (!app.isPackaged && process.env['ELECTRON_RENDERER_URL']) {
    void win.loadURL(process.env['ELECTRON_RENDERER_URL'])
  } else {
    void win.loadFile(path.join(__dirname, '../renderer/index.html'))
  }

  win.on('closed', () => {
    if (mainWindow === win) mainWindow = null
    // إغلاق النافذة الرئيسية ينهي البرنامج كله؛ كانت نوافذ المعاينة المفتوحة تُبقيه يعمل
    // في الخلفية بلا نافذة، فيتعذّر فتحه من جديد.
    closePrintWindows()
    app.quit()
  })
}

function emergencySave(): void {
  try {
    flushSync()
  } catch (e) {
    logError(e, 'emergency save')
  }
}

// ---------------------------------------------------------------- فتح القاعدة مع الاسترجاع
function when(d: Date): string {
  const p = (n: number): string => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} الساعة ${p(d.getHours())}:${p(d.getMinutes())}`
}

/**
 * يفتح القاعدة. إن كان ملفها تالفاً أو مفقوداً يُبحث عن أحدث حالة سليمة (نسخ الأمان المحلية ثم النسخ
 * الاحتياطية، وكلٌّ منها يُفحص قبل عرضه) ويُعرض استرجاعها. لا يُكتب شيء ولا تُنشأ أي نسخة احتياطية
 * ما دامت القاعدة لم تُفتح سليمة: إغلاق البرنامج من هنا لا يغيّر أي ملف.
 */
async function openWithRecovery(): Promise<OpenReport | null> {
  const file = path.join(userDir(), 'rental.db')
  const title = 'خطأ في قاعدة البيانات'
  const tried = new Set<string>()
  let startNew = false
  for (;;) {
    try {
      // غياب الملف في تثبيت له بيانات سابقة (نسخ أمان أو نسخ احتياطية) لا يُعالَج بقاعدة فارغة صامتة
      const exists = fs.existsSync(file) || fs.existsSync(`${file}.new`)
      return await openDatabase(file, { create: startNew || exists || !hasPriorData(file) })
    } catch (e) {
      logError(e, 'open database')
      if (e instanceof DatabaseCorruptError) {
        const missing = e instanceof DatabaseMissingError
        let cand: Awaited<ReturnType<typeof findRecoveryCandidate>> = null
        try {
          cand = await findRecoveryCandidate(file, tried)
        } catch (err) {
          logError(err, 'find recovery candidate')
        }
        const message = missing ? 'ملف قاعدة البيانات غير موجود.' : 'ملف قاعدة البيانات تالف ولا يمكن فتحه.'
        const kept = missing ? '' : '\nالملف التالف لن يُحذف: سيُحفظ بجانب القاعدة باسم ينتهي بـ corrupt.'
        if (cand) {
          const source = cand.kind === 'snapshot' ? 'نسخة أمان محلية' : `النسخة الاحتياطية ${cand.name}`
          const buttons = missing ? ['استرجاع آخر حالة سليمة', 'بدء قاعدة بيانات جديدة', 'إغلاق البرنامج'] : ['استرجاع آخر حالة سليمة', 'إغلاق البرنامج']
          const choice = dialog.showMessageBoxSync({
            type: 'error',
            title,
            message,
            detail:
              `آخر حالة سليمة محفوظة للبيانات: ${when(cand.time)} (${source}).` +
              '\nالعمليات التي سُجّلت بعد هذا الوقت يجب إعادة إدخالها.' +
              kept +
              `\n\n${(e as Error).message}`,
            buttons,
            defaultId: 0,
            cancelId: buttons.length - 1,
            noLink: true
          })
          if (choice === buttons.length - 1) return null
          if (choice === 1 && missing) {
            startNew = true
            continue
          }
          tried.add(cand.path)
          try {
            restoreCandidate(file, cand.bytes)
          } catch (err) {
            logError(err, 'restore candidate')
            dialog.showErrorBox(title, `تعذّر استرجاع الحالة السليمة: ${(err as Error)?.message || err}\nلم يتغيّر أي ملف.`)
            return null
          }
          dialog.showMessageBoxSync({
            type: 'info',
            title: BRAND.appName,
            message: `تم استرجاع البيانات كما كانت في ${when(cand.time)}.`,
            detail: 'راجع آخر العمليات، وأعد إدخال ما سُجّل بعد هذا الوقت إن وُجد.',
            buttons: ['موافق']
          })
          continue
        }
        const choice = dialog.showMessageBoxSync({
          type: 'error',
          title,
          message,
          detail:
            'لا توجد أي حالة سليمة يمكن استرجاعها: لا نسخ أمان محلية ولا نسخ احتياطية صالحة في مجلد النسخ:' +
            `\n${backupDir()}` +
            '\nإن كانت لديك نسخة احتياطية في مكان آخر فأغلق البرنامج وضعها في هذا المجلد ثم أعد التشغيل، أو ابدأ بقاعدة بيانات جديدة فارغة.' +
            kept +
            `\n\n${(e as Error).message}`,
          buttons: ['بدء قاعدة بيانات جديدة', 'إغلاق البرنامج'],
          defaultId: 1,
          cancelId: 1,
          noLink: true
        })
        if (choice !== 0) return null
        if (!missing) setAsideDamaged(file)
        startNew = true
        continue
      }
      const choice = dialog.showMessageBoxSync({
        type: 'error',
        title,
        message: 'تعذّر فتح قاعدة البيانات',
        detail: `${(e as Error)?.message || e}\n\nتأكد أن الملف غير مفتوح في برنامج آخر وأن برنامج الحماية لا يمنع الوصول إليه.`,
        buttons: ['إعادة المحاولة', 'إغلاق البرنامج'],
        defaultId: 0,
        cancelId: 1,
        noLink: true
      })
      if (choice !== 0) return null
    }
  }
}

/** تنبيهات ما بعد الفتح (لا تمنع العمل): آخر عملية لم يكتمل حفظها، أو إعدادات عادت للافتراضي. تُعرض بعد ظهور النافذة */
let startupNotices: { message: string; detail: string }[] = []

function queueStartupNotices(report: OpenReport): void {
  const notices = startupNotices
  if (report.discardedPending)
    notices.push({
      message: 'انقطع التشغيل السابق أثناء حفظ آخر عملية ولم تكتمل كتابتها على القرص.',
      detail: 'فُتحت البيانات على آخر حالة سليمة قبلها. راجع آخر عملية أدخلتها قبل الانقطاع، وأعد إدخالها إن لم تجدها.'
    })
  const sp = settingsProblem()
  if (sp)
    notices.push({
      message: sp,
      detail: 'راجع صفحة الإعدادات: نسبة الغرامة، يوم الاستحقاق، اسم المكتب، ومجلد النسخ الاحتياطية.'
    })
}

async function showStartupNotices(): Promise<void> {
  const notices = startupNotices
  startupNotices = []
  for (const n of notices) {
    const opts = { type: 'warning' as const, title: BRAND.appName, message: n.message, detail: n.detail, buttons: ['موافق'], noLink: true }
    const w = mainWindow && !mainWindow.isDestroyed() ? mainWindow : null
    await (w ? dialog.showMessageBox(w, opts) : dialog.showMessageBox(opts)).catch(() => undefined)
  }
}

// ---------------------------------------------------------------- النسخ الاحتياطي التلقائي أثناء التشغيل
// النسخة عند الإغلاق لا تُؤخذ إن انقطعت الكهرباء أو تُرك البرنامج مفتوحاً أياماً، لذلك:
//  - بعد جلسة لم تُغلق بشكل نظيف تُؤخذ نسخة بُعيد التشغيل (القاعدة اجتازت فحص السلامة للتو).
//  - أثناء العمل تُؤخذ نسخة كل بضع ساعات إن تغيّرت البيانات.
const AUTO_BACKUP_GAP_S = 3 * 3600
const AUTO_BACKUP_CHECK_MS = 15 * 60_000
let lastAutoBackup = process.uptime()

function autoBackup(reason: string): void {
  if (quitState !== 'no' || !dbReady) return
  lastAutoBackup = process.uptime()
  exclusive(() => createBackup()).catch((e) => logError(e, `auto backup (${reason})`))
}

function startAutoBackups(report: OpenReport): void {
  if (report.unclean || report.discardedPending) setTimeout(() => autoBackup('after unclean shutdown'), 20_000).unref()
  setInterval(() => {
    if (process.uptime() - lastAutoBackup >= AUTO_BACKUP_GAP_S && backupIsStale()) autoBackup('periodic')
  }, AUTO_BACKUP_CHECK_MS).unref()
}

// ---------------------------------------------------------------- الإغلاق
function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`${what}: تجاوز المهلة (${ms}ms)`)), ms)
    p.then(
      (v) => {
        clearTimeout(t)
        resolve(v)
      },
      (e) => {
        clearTimeout(t)
        reject(e)
      }
    )
  })
}

/**
 * تسلسل الإغلاق: تُخفى النوافذ فوراً، ثم (دون تجميد) تُنتظر العمليات الجارية،
 * تُنشأ النسخة الاحتياطية المشفّرة التلقائية، وتُحفظ القاعدة وتُغلق.
 */
async function shutdown(): Promise<void> {
  for (const w of BrowserWindow.getAllWindows()) if (!w.isDestroyed()) w.hide()
  closePrintWindows()
  if (!dbReady) return
  let backupError: unknown = null
  try {
    // نسخة احتياطية مشفّرة تلقائياً عند إغلاق البرنامج (كما في النظام القديم)
    await exclusive(() => withTimeout(createBackup(), 120_000, 'backup at quit'))
  } catch (e) {
    backupError = e
    logError(e, 'backup at quit')
  }
  let saveError: unknown = null
  try {
    await exclusive(() => closeDatabase())
  } catch (e) {
    saveError = e
    logError(e, 'close database')
  }
  // فشل صامت للنسخ الاحتياطي يعني اكتشاف غياب النسخ يوم الحاجة إليها: نُعلم المستخدم (بعد حفظ القاعدة وإغلاقها)
  if (backupError || saveError) {
    const failure = saveError || backupError
    const reason = failure instanceof Error ? failure.message : String(failure)
    await dialog
      .showMessageBox({
        type: 'warning',
        title: BRAND.appName,
        message: saveError ? 'تعذّر حفظ آخر التغييرات عند الإغلاق' : 'تعذّر إنشاء النسخة الاحتياطية التلقائية',
        detail:
          (saveError
            ? 'العمليات التي ظهرت لها رسالة نجاح محفوظة مسبقاً؛ قد لا يُحفظ فقط سجل الدخول والخروج الأخير.'
            : 'بياناتك محفوظة في قاعدة البيانات، لكن لم تُنشأ نسخة احتياطية هذه المرة. تأكد من مجلد النسخ الاحتياطية في الإعدادات ومن أن برنامج الحماية لا يمنع الكتابة فيه.') +
          `

${reason}`,
        buttons: ['موافق'],
        noLink: true
      })
      .catch(() => undefined)
  }
}

// ---------------------------------------------------------------- دورة حياة التطبيق
// نسخة واحدة فقط من البرنامج: نسختان على نفس ملف البيانات تكتب إحداهما فوق الأخرى
if (!app.requestSingleInstanceLock()) {
  app.quit()
} else {
  app.on('second-instance', () => {
    // طلب فتح أثناء الإغلاق (والنسخة الاحتياطية ما زالت تُكتب): أعد التشغيل فور الانتهاء
    if (quitState !== 'no') relaunchAfterQuit = true
    else showMainWindow()
  })

  app.on('web-contents-created', (_e, wc) => {
    wc.setWindowOpenHandler(() => ({ action: 'deny' }))
  })

  void app.whenReady().then(async () => {
    Menu.setApplicationMenu(null)
    const report = await openWithRecovery()
    if (!report) {
      // القاعدة لم تُفتح: نخرج دون حفظ ودون نسخة احتياطية (لا شيء سليم يُنسخ)
      quitState = 'done'
      app.quit()
      return
    }
    dbReady = true
    cleanPrintTemp()
    registerIpc(() => mainWindow)
    queueStartupNotices(report)
    createWindow()
    powerMonitor.on('shutdown', emergencySave)
    startAutoBackups(report)

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0 && quitState === 'no') createWindow()
    })
  })

  app.on('before-quit', (e) => {
    if (quitState === 'done') return
    e.preventDefault()
    if (quitState === 'running') return
    quitState = 'running'
    void shutdown()
      .catch((err) => logError(err, 'shutdown'))
      .finally(() => {
        quitState = 'done'
        if (relaunchAfterQuit) app.relaunch()
        app.quit()
      })
  })

  app.on('window-all-closed', () => {
    app.quit()
  })
}

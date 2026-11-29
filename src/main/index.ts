import { app, BrowserWindow, dialog, session } from 'electron'
import { join } from 'path'
import { registerIPCHandlers } from './ipc-handlers'
import { initializeDatabase, closeDatabase } from './database'
import { getMCPClientManager } from './mcp/mcp-client-manager'
import { getDeploymentManager } from './server/deployment-manager'
import { getLocalAIBridge } from './network/local-ai-bridge'
import { getDocMindIntegration } from './integrations/docmind-integration'
import { getAutoUpdater } from './updater/auto-updater'
import { runQuitCleanup } from './quit-cleanup'
import { applyEnvFile } from './config/env-file'
import { applyInfomaniakConfig, resolveInfomaniakProductId } from './config/infomaniak-config'
import {
  startTranscriptionScheduler,
  stopTranscriptionScheduler
} from './ipc/transcription-handlers'
import { SimpleStore } from './utils/simple-store'
import { createLogger } from '../shared/logger'

const logger = createLogger('Main')

/**
 * Load configuration from a .env file before anything reads process.env.
 *
 * A packaged app deliberately does NOT look at the working directory — that
 * is whatever the OS happened to launch it from, and reading a stray file
 * found there would make the app's configuration depend on how it was
 * started. Only the app's own userData directory counts. In development the
 * project root is the file a developer expects to be used.
 *
 * Variables already present in the environment always win (see applyEnvFile).
 */
function loadEnvironmentFile(): void {
  const userDataEnv = join(app.getPath('userData'), '.env')
  const candidates = app.isPackaged ? [userDataEnv] : [join(process.cwd(), '.env'), userDataEnv]

  const applied = applyEnvFile(candidates)
  if (applied) {
    logger.info('Loaded environment file', { path: applied })
  }
}

loadEnvironmentFile()

let mainWindow: BrowserWindow | null = null

function createWindow(): void {
  const isMac = process.platform === 'darwin'

  mainWindow = new BrowserWindow({
    width: 1200,
    height: 800,
    minWidth: 900,
    minHeight: 600,
    title: 'Mingly',
    // macOS: frameless inset title bar with custom traffic light position
    // Windows/Linux: standard OS-native frame with title bar
    ...(isMac
      ? { titleBarStyle: 'hiddenInset', trafficLightPosition: { x: 16, y: 16 } }
      : { titleBarStyle: 'default' }),
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true, // Enabled: safeStorage replaces keytar
      webSecurity: true,
      allowRunningInsecureContent: false
    },
    backgroundColor: '#ffffff',
    show: false
  })

  // Show window when ready to prevent flicker
  mainWindow.once('ready-to-show', () => {
    mainWindow?.show()
  })

  // Prevent DevTools in production
  if (app.isPackaged) {
    mainWindow.webContents.on('devtools-opened', () => {
      mainWindow?.webContents.closeDevTools()
    })
  }

  // Block navigation to external URLs (prevents navigation-based attacks)
  mainWindow.webContents.on('will-navigate', (event, url) => {
    const allowedOrigins = ['http://localhost:5173', 'file://']
    if (!allowedOrigins.some(origin => url.startsWith(origin))) {
      event.preventDefault()
      console.warn(`[Security] Blocked navigation to: ${url}`)
    }
  })

  // Block new window creation (popup attacks)
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    console.warn(`[Security] Blocked window.open to: ${url}`)
    return { action: 'deny' }
  })

  // Load the app
  if (process.env.NODE_ENV === 'development' || !app.isPackaged) {
    // loadURL/loadFile reject when the renderer fails to load (dev server
    // down, missing bundle). Unobserved, that is a blank window with nothing
    // in the log to say why.
    mainWindow.loadURL('http://localhost:5173').catch((error) => {
      logger.error('Failed to load dev renderer', { error: String(error) })
    })
    mainWindow.webContents.openDevTools()
  } else {
    mainWindow.loadFile(join(__dirname, '../renderer/index.html')).catch((error) => {
      logger.error('Failed to load renderer bundle', { error: String(error) })
    })
  }

  mainWindow.on('closed', () => {
    mainWindow = null
  })
}

// App lifecycle
app.whenReady().then(async () => {
  // Set app name for macOS dock and menu bar
  if (process.platform === 'darwin') {
    app.setName('Mingly')
  }

  // Initialize database (sql.js / WASM)
  try {
    await initializeDatabase()
    console.log('Database initialized successfully')
  } catch (error) {
    // Not swallowed any more. initializeDatabase releases its handle on a
    // failed migration, so every later query throws and nothing is written --
    // continuing would start Mingly as a shell in which each feature fails on
    // its own, without the user ever learning why. Worse, before that change
    // the handle survived and the first write persisted a half migrated schema
    // over the user's database.
    //
    // So: say it once, and stop. The file on disk is untouched at this point,
    // which is what the message promises.
    console.error('Failed to initialize database:', error)
    dialog.showErrorBox(
      'Mingly kann die Datenbank nicht öffnen',
      'Die lokale Datenbank konnte nicht geöffnet werden, deshalb startet ' +
        'Mingly nicht. Die Datei auf der Festplatte wurde dabei nicht ' +
        'verändert.\n\n' +
        String(error)
    )
    app.quit()
    return
  }

  // Register all IPC handlers
  await registerIPCHandlers()

  // Register the Swiss endpoint from the stored settings (falling back to the
  // environment). Without this the registry would only ever see the env var,
  // which a packaged app does not have.
  try {
    const stored = SimpleStore.create().get('settings') as { infomaniakProductId?: string } | undefined
    applyInfomaniakConfig(resolveInfomaniakProductId(() => stored?.infomaniakProductId))
  } catch (error) {
    logger.warn('Could not apply the Infomaniak configuration', { error: String(error) })
  }

  // Work the transcription queue: resume jobs the last run left running, then
  // one pass after each previous one has finished. Nothing else would ever
  // call tick(), so without this a submitted recording sits in the queue.
  startTranscriptionScheduler()

  // Initialize deployment manager (auto-starts server if in server mode)
  try {
    await getDeploymentManager().initialize()
  } catch (error) {
    console.error('Failed to initialize deployment manager:', error)
  }

  // Initialize local AI bridge (registers network AI servers as chat providers)
  try {
    await getLocalAIBridge().initialize()
  } catch (error) {
    console.error('Failed to initialize local AI bridge:', error)
  }

  // Initialize DocMind integration (MCP + REST + Context Injection)
  try {
    const docMindResult = await getDocMindIntegration().initialize()
    console.log('DocMind integration initialized:', docMindResult)
  } catch (error) {
    console.error('Failed to initialize DocMind integration (non-blocking):', error)
  }

  // Set Content Security Policy headers — stricter in production
  const isDev = process.env.NODE_ENV === 'development' || !app.isPackaged
  const connectSrc = isDev
    ? "'self' https://api.anthropic.com https://api.openai.com https://generativelanguage.googleapis.com http://localhost:* http://127.0.0.1:* ws://localhost:*"
    : "'self' https://api.anthropic.com https://api.openai.com https://generativelanguage.googleapis.com http://localhost:* http://127.0.0.1:*"

  session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
    callback({
      responseHeaders: {
        ...details.responseHeaders,
        'Content-Security-Policy': [
          `default-src 'self'; script-src 'self'${isDev ? " 'unsafe-inline'" : ''}; style-src 'self' 'unsafe-inline'; connect-src ${connectSrc}; img-src 'self' data:; font-src 'self'; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'`
        ]
      }
    })
  })

  createWindow()

  // Initialize auto-updater (after window is created)
  if (mainWindow) {
    const updater = getAutoUpdater()
    updater.setWindow(mainWindow)
    updater.initialize()
  }

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow()
    }
  })
})
  // Not every step above is wrapped — registerIPCHandlers() is not — so this
  // chain can reject. Without a handler the only trace would be the generic
  // unhandledRejection log below, after startup has already half-finished.
  .catch((error) => {
    logger.error('Startup failed', { error: String(error) })
  })

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit()
  }
})

let quitCleanupStarted = false

app.on('before-quit', (event) => {
  // Electron does not await a 'before-quit' listener, so the cleanup cannot
  // just be awaited here — the previous `async` listener could be cut short at
  // its first `await`, with closeDatabase() never reached. See quit-cleanup.ts
  // for why that loses data.
  //
  // Instead the quit is held back exactly once, the cleanup runs to completion
  // (or to its timeout), and then the app quits for real. The flag is what lets
  // that second pass through.
  if (quitCleanupStarted) return
  quitCleanupStarted = true
  event.preventDefault()

  runQuitCleanup(
    {
      stopTranscriptionScheduler,
      stopAutoUpdater: () => getAutoUpdater().shutdown(),
      stopLocalAIBridge: () => getLocalAIBridge().shutdown(),
      disconnectDocMind: () => getDocMindIntegration().disconnectMCP(),
      shutdownDeploymentManager: () => getDeploymentManager().shutdown(),
      shutdownMCPClients: () => getMCPClientManager().shutdown(),
      closeDatabase,
    },
    {
      onError: (step, error) =>
        logger.warn(`Shutdown step failed: ${step}`, { error: String(error) }),
    },
  )
    .catch((error) => logger.error('Quit cleanup failed', { error: String(error) }))
    .finally(() => app.quit())
})

// Handle errors
process.on('uncaughtException', (error) => {
  console.error('Uncaught Exception:', error)
})

process.on('unhandledRejection', (reason, promise) => {
  console.error('Unhandled Rejection at:', promise, 'reason:', reason)
})

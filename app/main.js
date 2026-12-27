import {
  app, nativeTheme, BrowserWindow, Menu, ipcMain,
  screen, shell, dialog, globalShortcut, Tray,
  powerMonitor
} from 'electron'
import { EventEmitter } from 'node:events'
import { readFileSync, writeFileSync, existsSync, mkdirSync, unlinkSync } from 'node:fs'
import { dirname, join, resolve } from 'path'
import { resolveLocalImage } from './utils/imageResolver.js'
import BackgroundImages from './utils/backgroundImage.js'
import { resolveLocalAudio } from './utils/audioResolver.js'
import { fileURLToPath } from 'url'
import i18next from 'i18next'
import Backend from 'i18next-fs-backend'
import log from 'electron-log/main.js'
import Store from 'electron-store'
import humanizeDuration from 'humanize-duration'

import {
  canPostpone, canSkip, formatTimeRemaining,
  minutesRemaining, insideWindowsStore, insideFlatpak, insideWindowsPortable,
  shouldRelaunchWithX11, shouldSuggestX11OnWayland
} from './utils/utils.js'
import IdeasLoader from './utils/ideasLoader.js'
import BreaksPlanner from './breaksPlanner.js'
import AppIcon from './utils/appIcon.js'
import { UntilMorning } from './utils/untilMorning.js'
import AutostartManager from './utils/autostartManager.js'
import Command from './utils/commands.js'
import EventJournal from './utils/eventJournal.js'
import { GrowthControl, RHYTHM_SETTINGS, writeControlOutput } from './utils/growthControl.js'
import { registerBreakShortcuts } from './utils/breakShortcuts.js'
import { pauseMenu } from './utils/pauseMenu.js'
import defaultSettings from './utils/defaultSettings.js'
import { isWithinSnoozeWindow } from './utils/snoozeWindow.js'
import StatusMessages from './utils/statusMessages.js'
import DisplayManager from './utils/displayManager.js'

// 本地修改版：默认使用自身 exe 目录下的 user-data，与另行安装的正版 Stretchly 数据隔离，
// 避免单实例锁互相转发、设置串号。仅在独立运行目录（存在 Stretchly.exe）时启用，
// 源码目录直接跑 npm start / dev 时不触发，保持原行为。
{
  let dataDir = process.env.STRETCHLY_USER_DATA_DIR
  if (!dataDir) {
    try {
      const appPath = app.getAppPath()
      const installDir = dirname(dirname(appPath))
      if (existsSync(join(installDir, 'Stretchly.exe'))) {
        dataDir = join(installDir, 'user-data')
      }
    } catch {}
  }
  if (dataDir) {
    if (!existsSync(dataDir)) mkdirSync(dataDir, { recursive: true })
    app.setPath('userData', dataDir)
  }
}

const __filename = fileURLToPath(import.meta.url)
const __dirname = dirname(__filename)

let handlingUncaughtException = false
process.on('uncaughtException', (err, _) => {
  log.error(err)
  if (handlingUncaughtException) {
    return
  }
  handlingUncaughtException = true
  const dialogOpts = {
    type: 'error',
    title: 'Stretchly',
    message: 'An error occurred while running Stretchly and it will now quit. To report the issue, click Report.',
    buttons: ['Report', 'OK']
  }
  dialog.showMessageBox(dialogOpts).then(async (returnValue) => {
    if (returnValue.response === 0) {
      try {
        await shell.openExternal('https://github.com/hovancik/stretchly/issues')
      } catch (error) {
        log.error(error)
      }
    }
  }).catch((error) => {
    log.error(error)
  }).finally(() => {
    app.exit(1)
  })
})

nativeTheme.on('updated', function theThemeHasChanged () {
  if (!gotTheLock || !i18next.isInitialized) {
    return
  }
  updateTray()
})

let miniBreakIdeas
let longBreakIdeas
let backgroundImages
let breakPlanner
let appIcon = null
let autostartManager = null
let displayManager = null
let processWin = null
let miniBreakWins = null
let longBreakWins = null
let preferencesWin = null
let welcomeWin = null
let advancedPreferencesWin = null
let settings
let eventJournal = null
let growthControl = null
let rhythmExpirationTimer = null
let growthControlWatcherStarted = false
let pausedForSuspendOrLock = false
let nextIdea = null
let lastBreak = null
let danger = 0
let currentTrayIconPath = null
let currentTrayMenuTemplate = null
let trayUpdateIntervalObj = null

if (insideWindowsPortable()) {
  const portableDataPath = join(process.env.PORTABLE_EXECUTABLE_DIR, 'Data')
  if (!existsSync(portableDataPath)) {
    mkdirSync(portableDataPath, { recursive: true })
  }
  app.setPath('userData', portableDataPath)
}

log.initialize({ preload: true })

// Match the appId the installer stamps onto the shortcut so notifications show Stretchly.
// Skip the Store build (OS-assigned AUMID) and unpackaged dev runs.
if (process.platform === 'win32' && !insideWindowsStore() && app.isPackaged) {
  app.setAppUserModelId('net.hovancik.stretchly')
}

const commandLineArguments = process.argv
  .slice(app.isPackaged ? 1 : 2)
const startupCommand = new Command(commandLineArguments, app.getVersion())

function readForceX11OnWayland () {
  try {
    const config = JSON.parse(readFileSync(join(app.getPath('userData'), 'config.json'), 'utf8'))
    return config.forceX11OnWayland === true
  } catch {
    return false
  }
}

const gotTheLock = app.requestSingleInstanceLock(commandLineArguments)

if (!gotTheLock) {
  const cmd = new Command(commandLineArguments, app.getVersion(), false)
  cmd.runOrForward()
  app.quit()
} else if (shouldRelaunchWithX11(readForceX11OnWayland(), commandLineArguments,
  app.commandLine.getSwitchValue('ozone-platform'))) {
  log.info('Stretchly: relaunching with X11 backend because forceX11OnWayland is enabled')
  app.releaseSingleInstanceLock()
  app.relaunch({ args: process.argv.slice(1).concat(['--ozone-platform=x11']) })
  app.exit(0)
} else {
  app.on('second-instance', (event, commandLine, workingDirectory, commandLineArguments) => {
    log.info(`Stretchly: arguments received from second instance: ${commandLineArguments}`)
    const cmd = new Command(commandLineArguments, app.getVersion())

    if (!cmd.hasSupportedCommand) {
      return
    }

    if (!cmd.checkInMain()) {
      log.info(`Stretchly: command '${cmd.command}' executed in second instance, dropped in main instance`)
      return
    }

    switch (cmd.command) {
      case 'reset':
        log.info('Stretchly: resetting breaks (requested by second instance)')
        resetBreaks('cli')
        break

      case 'mini': {
        log.info('Stretchly: skip to Mini break (requested by second instance)')
        const delay = cmd.waitToMs()
        if (delay === -1) {
          log.error('Stretchly: error parsing wait interval to ms because of invalid value')
          return
        }
        if (cmd.options.title) nextIdea = cmd.options.title
        if (!cmd.options.noskip || delay) skipToMiniBreak(delay)
        break
      }

      case 'long': {
        log.info('Stretchly: skip to Long break (requested by second instance)')
        const delay = cmd.waitToMs()
        if (delay === -1) {
          log.error('Stretchly: error parsing wait interval to ms because of invalid value')
          return
        }
        nextIdea = [cmd.options.title ? cmd.options.title : null, cmd.options.text ? cmd.options.text : null]
        if (!cmd.options.noskip || delay) skipToLongBreak(delay)
        break
      }

      case 'last':
        log.info('Stretchly: start last break again (requested by second instance)')
        startLastBreakAgain()
        break

      case 'resume':
        log.info('Stretchly: resume Breaks (requested by second instance)')
        if (breakPlanner.isPaused) resumeBreaks(false, 'cli')
        break

      case 'toggle':
        log.info('Stretchly: toggle Breaks (requested by second instance)')
        if (breakPlanner.isPaused) resumeBreaks(false, 'cli')
        else pauseBreaks(1, 'cli')
        break

      case 'postpone':
      case 'skip':
      case 'finish': {
        log.info(`Stretchly: requesting to ${cmd.command} the current break (requested by second instance)`)
        const reference = breakPlanner?.scheduler?.reference
        let windows
        if (reference === 'finishMiniBreak') {
          windows = miniBreakWins
        } else if (reference === 'finishLongBreak') {
          windows = longBreakWins
        }
        const win = windows?.find(win =>
          !win.isDestroyed() &&
          (win.isVisible() || win.isMinimized()) &&
          !win.webContents.getURL().includes('?blank=1'))
        if (win) {
          win.webContents.send(`request-${cmd.command}-break`)
        } else {
          log.info(`Stretchly: cannot ${cmd.command} break (source: cli): no active break window`)
        }
        break
      }

      case 'events':
        exportGrowthEvents(cmd, getGrowthState(), workingDirectory)
        break

      case 'control':
        // Handled via the local request/response watcher so the CLI receives the JSON receipt.
        break

      case 'pause': {
        log.info('Stretchly: pause Breaks (requested by second instance)')
        const duration = cmd.durationToMs(settings)
        // -1 indicates an invalid value
        if (duration === -1) {
          log.error('Stretchly: error when parsing duration to ms because of invalid value')
          return
        }
        pauseBreaks(duration, 'cli')
        break
      }

      case 'preferences':
        log.info('Stretchly: open Preferences window (requested by second instance)')
        createPreferencesWindow()
        break
    }
  })
}

app.on('ready', () => {
  if (gotTheLock && startupCommand.hasSupportedCommand &&
      (startupCommand.command === 'events' || startupCommand.command === 'control')) {
    eventJournal = new EventJournal(app.getPath('userData'))
    growthControl = new GrowthControl(app.getPath('userData'))
    if (startupCommand.command === 'events') {
      exportGrowthEvents(startupCommand, { running: false, breaksPaused: false, activeBreak: null })
    } else {
      handleControlCommand(startupCommand, { runningInstance: false })
    }
    app.exit(0)
    return
  }
  initialize()
})
app.on('window-all-closed', () => {
  // do nothing, so app wont get closed
})
app.on('before-quit', (event) => {
  if ((breakPlanner?.scheduler?.reference === 'finishMiniBreak' && settings?.get('miniBreakStrictMode')) ||
      (breakPlanner?.scheduler?.reference === 'finishLongBreak' && settings?.get('longBreakStrictMode'))
  ) {
    log.info('Stretchly: preventing app closure (in break with strict mode)')
    event.preventDefault()
  } else {
    globalShortcut.unregisterAll()
    // Clean up D-Bus connections
    if (autostartManager) {
      autostartManager.disconnect()
    }
    if (processWin && !processWin.isDestroyed()) {
      processWin.destroy()
      processWin = null
    }
  }
})

async function initialize (isAppStart = true) {
  if (!gotTheLock) {
    return
  }
  // TODO maybe we should not reinitialize but handle everything when we save new values for preferences
  log.info(`Stretchly: ${isAppStart ? '' : 're'}initializing...`)
  EventEmitter.setMaxListeners(200) // for watching Store changes
  eventJournal = new EventJournal(app.getPath('userData'))
  growthControl = new GrowthControl(app.getPath('userData'))
  if (!settings) {
    settings = new Store({
      defaults: defaultSettings,
      beforeEachMigration: (store, context) => {
        log.info(`Stretchly: migrating preferences from Stretchly v${context.fromVersion} to v${context.toVersion}`)
      },
      migrations: {
        '1.13.0': store => {
          if (store.has('pauseBreaksShortcut')) {
            store.set('pauseBreaksToggleShortcut', store.get('pauseBreaksShortcut'))
            log.info(`Stretchly: settings pauseBreaksToggleShortcut to "${store.get('pauseBreaksShortcut')}"`)
            store.delete('pauseBreaksShortcut')
            log.info('Stretchly: removing pauseBreaksShortcut')
          } else {
            log.info('Stretchly: not migrating pauseBreaksShortcut')
          }
          if (store.has('pauseBreaksShortcut')) {
            store.delete('resumeBreaksShortcut')
            log.info('Stretchly: removing resumeBreaksShortcut')
          }
        },
        '1.17.0': store => {
          if (store.has('showBreakActionsInStrictMode')) {
            store.set('showTrayMenuInStrictMode', store.get('showBreakActionsInStrictMode'))
            log.info(`Stretchly: settings showTrayMenuInStrictMode to "${store.get('showBreakActionsInStrictMode')}"`)
            store.delete('showBreakActionsInStrictMode')
            log.info('Stretchly: removing showBreakActionsInStrictMode')
          } else {
            log.info('Stretchly: not migrating showBreakActionsInStrictMode')
          }
        },
        '1.19.0': store => {
          if (store.has('audio')) {
            const legacyAudio = store.get('audio')
            store.set('longBreakAudio', legacyAudio)
            log.info(`Stretchly: migrating audio to longBreakAudio with value "${legacyAudio}"`)
            store.delete('audio')
            log.info('Stretchly: removing audio')
          } else {
            log.info('Stretchly: not migrating audio to longBreakAudio')
          }
          if (store.has('microbreakStartSoundPlaying')) {
            const val = store.get('microbreakStartSoundPlaying') ? store.get('miniBreakAudio', defaultSettings.miniBreakEndSound) : 'silence'
            store.set('miniBreakStartSound', val)
            log.info(`Stretchly: migrating microbreakStartSoundPlaying to miniBreakStartSound with value "${val}"`)
            store.delete('microbreakStartSoundPlaying')
            log.info('Stretchly: removing microbreakStartSoundPlaying')
          } else {
            log.info('Stretchly: not migrating microbreakStartSoundPlaying')
          }
          if (store.has('breakStartSoundPlaying')) {
            const val = store.get('breakStartSoundPlaying') ? store.get('longBreakAudio', defaultSettings.longBreakEndSound) : 'silence'
            store.set('longBreakStartSound', val)
            log.info(`Stretchly: migrating breakStartSoundPlaying to longBreakStartSound with value "${val}"`)
            store.delete('breakStartSoundPlaying')
            log.info('Stretchly: removing breakStartSoundPlaying')
          } else {
            log.info('Stretchly: not migrating breakStartSoundPlaying')
          }
        },
        '1.20.0': store => {
          if (store.has('timeToBreakInTray')) {
            if (store.get('timeToBreakInTray')) {
              store.set('trayIconStyle', 'time')
              log.info('Stretchly: migrating timeToBreakInTray to trayIconStyle="time"')
            } else {
              store.set('trayIconStyle', 'default')
              log.info('Stretchly: migrating tray settings to trayIconStyle="default"')
            }
            store.delete('timeToBreakInTray')
          }
        },
        '1.22.0': store => {
          if (store.has('useMonochromeInvertedTrayIcon')) {
            if (store.get('useMonochromeInvertedTrayIcon')) {
              store.set('trayIconThemeSource', 'dark')
              log.info('Stretchly: migrating useMonochromeInvertedTrayIcon to trayIconThemeSource="dark"')
            } else {
              store.set('trayIconThemeSource', 'system')
              log.info('Stretchly: migrating useMonochromeInvertedTrayIcon to trayIconThemeSource="system"')
            }
            store.delete('useMonochromeInvertedTrayIcon')
          } else {
            log.info('Stretchly: not migrating useMonochromeInvertedTrayIcon')
          }
          if (store.get('appExclusionsCheckInterval') === 1000) {
            store.set('appExclusionsCheckInterval', 2000)
            log.info('Stretchly: migrating appExclusionsCheckInterval from 1000 to 2000')
          } else {
            log.info('Stretchly: not migrating appExclusionsCheckInterval')
          }
        },
        '1.23.0': store => {
          const legacyShortcuts = {
            pauseBreaksFor30MinutesShortcut: 1800000,
            pauseBreaksFor1HourShortcut: 3600000,
            pauseBreaksFor2HoursShortcut: 7200000,
            pauseBreaksFor5HoursShortcut: 18000000
          }
          if (Object.keys(legacyShortcuts).some(key => store.has(key))) {
            const entries = Object.entries(legacyShortcuts).map(([key, duration]) => {
              const shortcut = store.get(key)
              return { duration, shortcut: typeof shortcut === 'string' ? shortcut : '' }
            })
            store.set('pauseBreaksDurations', entries)
            log.info(`Stretchly: migrating pause durations and shortcuts to pauseBreaksDurations: ${JSON.stringify(entries)}`)
            for (const key of Object.keys(legacyShortcuts)) {
              if (store.has(key)) {
                store.delete(key)
                log.info(`Stretchly: removing ${key}`)
              }
            }
          } else {
            log.info('Stretchly: not migrating pauseBreaksDurations')
          }
          const legacyMiniBreakSettings = {
            microbreak: 'miniBreak',
            microbreakDuration: 'miniBreakDuration',
            microbreakInterval: 'miniBreakInterval',
            microbreakNotification: 'miniBreakNotification',
            microbreakNotificationInterval: 'miniBreakNotificationInterval',
            microbreakStrictMode: 'miniBreakStrictMode',
            microbreakPostpone: 'miniBreakPostpone',
            microbreakPostponeTime: 'miniBreakPostponeTime',
            microbreakPostponesLimit: 'miniBreakPostponesLimit',
            microbreakPostponableDurationPercent: 'miniBreakPostponableDurationPercent',
            microbreakIdeas: 'miniBreakIdeas',
            miniBreakAudio: 'miniBreakEndSound'
          }
          for (const [oldKey, newKey] of Object.entries(legacyMiniBreakSettings)) {
            if (store.has(oldKey)) {
              const value = store.get(oldKey)
              store.set(newKey, value)
              log.info(`Stretchly: migrating ${oldKey} to ${newKey} with value ${JSON.stringify(value)}`)
              store.delete(oldKey)
              log.info(`Stretchly: removing ${oldKey}`)
            } else {
              log.info(`Stretchly: not migrating ${oldKey}`)
            }
          }
          const legacyLongBreakSettings = {
            break: 'longBreak',
            breakDuration: 'longBreakDuration',
            breakInterval: 'longBreakInterval',
            breakNotification: 'longBreakNotification',
            breakNotificationInterval: 'longBreakNotificationInterval',
            breakStrictMode: 'longBreakStrictMode',
            breakPostpone: 'longBreakPostpone',
            breakPostponeTime: 'longBreakPostponeTime',
            breakPostponesLimit: 'longBreakPostponesLimit',
            breakPostponableDurationPercent: 'longBreakPostponableDurationPercent',
            breakIdeas: 'longBreakIdeas',
            mainColor: 'longBreakColor',
            longBreakAudio: 'longBreakEndSound'
          }
          for (const [oldKey, newKey] of Object.entries(legacyLongBreakSettings)) {
            if (store.has(oldKey)) {
              const value = store.get(oldKey)
              store.set(newKey, value)
              log.info(`Stretchly: migrating ${oldKey} to ${newKey} with value ${JSON.stringify(value)}`)
              store.delete(oldKey)
              log.info(`Stretchly: removing ${oldKey}`)
            } else {
              log.info(`Stretchly: not migrating ${oldKey}`)
            }
          }
        }
      },
      watch: true
    })
    log.info('Stretchly: loading preferences')
    Store.initRenderer()
    Object.entries(settings.store).forEach(([key, _]) => {
      settings.onDidChange(key, (newValue, oldValue) => {
        log.info(`Stretchly: setting '${key}' to '${JSON.stringify(newValue)}' (was '${JSON.stringify(oldValue)}')`)
      })
    })
  }
  backgroundImages = new BackgroundImages(settings.get('breakBackgroundImage'), settings.get('breakImageFolder'))

  if (!breakPlanner) {
    breakPlanner = new BreaksPlanner(settings)
    breakPlanner.nextBreak()
    breakPlanner.on('startMiniBreakNotification', () => { startMiniBreakNotification() })
    breakPlanner.on('startLongBreakNotification', () => { startLongBreakNotification() })
    breakPlanner.on('startMiniBreak', () => { startMiniBreak() })
    breakPlanner.on('finishMiniBreak', (shouldPlaySound, shouldPlanNext) => {
      if (settings.get('miniBreakManualFinish')) {
        enterMiniBreakManualContinuation(shouldPlaySound)
        return
      }
      decreaseDanger(1)
      finishMiniBreak(shouldPlaySound, shouldPlanNext, 'manual')
    })
    breakPlanner.on('startLongBreak', () => { startLongBreak() })
    breakPlanner.on('finishLongBreak', (shouldPlaySound, shouldPlanNext) => {
      if (settings.get('longBreakManualFinish')) {
        enterLongBreakManualContinuation(shouldPlaySound)
        return
      }
      decreaseDanger(2)
      finishLongBreak(shouldPlaySound, shouldPlanNext, 'manual')
    })
    breakPlanner.on('resumeBreaks', () => { resumeBreaks() })
    breakPlanner.on('updateToolTip', function () {
      updateTray()
    })
  } else {
    breakPlanner.clear()
    breakPlanner.appExclusionsManager.reinitialize(settings)
    breakPlanner.doNotDisturb(settings.get('monitorDnd'))
    breakPlanner.naturalBreaks(settings.get('naturalBreaks'))
    breakPlanner.nextBreak()
  }

  autostartManager = new AutostartManager({
    app,
    settings
  })

  if (!settings.get('_migratedOpenAtLogin')) {
    // one time migration with 1.20 or after
    settings.set('openAtLogin', await autostartManager.autoLaunchStatus())
    settings.set('_migratedOpenAtLogin', true)
    log.info('Stretchly: Migrated to openAtLogin')
  }

  const currentAutostartValue = await autostartManager.autoLaunchStatus()
  const openAtLogin = settings.get('openAtLogin')
  if (openAtLogin !== currentAutostartValue) {
    autostartManager.setAutostartEnabled(openAtLogin)
  }
  log.info(`Stretchly: attempting to set autostart to ${openAtLogin}`)

  const imagesDir = join(app.getPath('userData'), 'images')
  if (!existsSync(imagesDir)) {
    try {
      mkdirSync(imagesDir, { recursive: true })
    } catch (error) {
      log.error('Stretchly: error creating images directory', error)
    }
  }

  const audioDir = join(app.getPath('userData'), 'audio')
  if (!existsSync(audioDir)) {
    try {
      mkdirSync(audioDir, { recursive: true })
    } catch (error) {
      log.error('Stretchly: error creating audio directory', error)
    }
  }
  // Initialize portal early for Flatpak so it's ready when user opens preferences
  if (insideFlatpak()) {
    autostartManager.flatpakPortalManager.initialize().catch(err => {
      log.error('Stretchly: Failed to initialize portal manager during startup:', err)
    })
  }

  displayManager = new DisplayManager(settings)

  if (isAppStart && shouldSuggestX11OnWayland(settings.get('forceX11OnWayland'),
    app.commandLine.getSwitchValue('ozone-platform'))) {
    log.info('Stretchly: running on Wayland, where some features may not work: with multiple monitors, all break windows can open on one monitor, and global keyboard shortcuts may not register or work. Set forceX11OnWayland to true in preferences file to use the X11 backend, which shows breaks on all monitors')
  }

  try {
    await startI18next()
  } catch (err) {
    log.error(err.stack)
  }

  loadIdeas()

  startProcessWin()
  createWelcomeWindow()
  nativeTheme.themeSource = settings.get('themeSource')

  startPowerMonitoring()
  if (preferencesWin) {
    preferencesWin.webContents.send('renderSettings', settings.store)
  }
  if (welcomeWin) {
    welcomeWin.webContents.send('renderSettings', settings.store)
  }
  if (advancedPreferencesWin) {
    advancedPreferencesWin.webContents.send('renderSettings', settings.store)
  }
  globalShortcut.unregisterAll()

  registerBreakShortcuts({
    settings,
    log,
    globalShortcut,
    breakPlanner,
    functions: { pauseBreaks, resumeBreaks, skipToLongBreak, skipToMiniBreak, resetBreaks, startLastBreakAgain }
  })

  syncRhythmExpiration()
  if (!growthControlWatcherStarted) {
    startGrowthControlWatcher()
    growthControlWatcherStarted = true
  }
  if (isAppStart) {
    recordGrowthEvent('work.started', { source: 'stretchly' })
  }
  updateTray()
}

function startI18next () {
  return i18next
    .use(Backend)
    .init({
      lng: settings.get('language'),
      fallbackLng: 'en',
      debug: !app.isPackaged,
      backend: {
        loadPath: join(__dirname, '/locales/{{lng}}.json'),
        jsonIndent: 2
      }
    })
}

i18next.on('languageChanged', () => {
  if (!i18next.isInitialized) {
    return
  }
  if (welcomeWin) {
    welcomeWin.webContents.send('translate')
  }
  if (preferencesWin) {
    preferencesWin.webContents.send('translate')
  }
  updateTray()
  loadIdeas()
})

function onSuspendOrLock () {
  log.info('System: suspend or lock')
  if (settings.get('pauseForSuspendOrLock')) {
    if (breakPlanner.isPaused || breakPlanner.dndManager.isOnDnd ||
      breakPlanner.naturalBreaksManager.isSchedulerCleared ||
      breakPlanner.appExclusionsManager.isSchedulerCleared) {
      log.info('Stretchly: not pausing for suspendOrLock because paused already')
    } else {
      pausedForSuspendOrLock = true
      pauseBreaks(1)
      updateTray()
    }
  } else {
    log.info('Stretchly: not pausing for suspendOrLock because setting is disabled')
  }
}

function onResumeOrUnlock () {
  log.info('System: resume or unlock')
  if (pausedForSuspendOrLock) {
    pausedForSuspendOrLock = false
    resumeBreaks(false)
  } else {
    // correct the planner for the time spent in suspend
    breakPlanner.correctScheduler()
  }
  updateTray()
}

function startPowerMonitoring () {
  powerMonitor.removeListener('suspend', onSuspendOrLock)
  powerMonitor.removeListener('lock-screen', onSuspendOrLock)
  powerMonitor.removeListener('resume', onResumeOrUnlock)
  powerMonitor.removeListener('unlock-screen', onResumeOrUnlock)
  powerMonitor.on('suspend', onSuspendOrLock)
  powerMonitor.on('lock-screen', onSuspendOrLock)
  powerMonitor.on('resume', onResumeOrUnlock)
  powerMonitor.on('unlock-screen', onResumeOrUnlock)
}

function closeWindows (windowArray) {
  for (const window of windowArray) {
    if (!window || window.isDestroyed()) {
      continue
    }

    window.hide()
    if (windowArray[0] === window) {
      ipcMain.removeHandler('send-long-break-data')
      ipcMain.removeHandler('send-mini-break-data')
    }

    // Use destroy() for immediate, guaranteed cleanup on all platforms
    window.destroy()
  }
  return null
}

function trayIconUseDarkColors () {
  const source = settings.get('trayIconThemeSource')
  if (source === 'light') return false
  if (source === 'dark') return true
  if (process.platform === 'win32') return nativeTheme.shouldUseDarkColorsForSystemIntegratedUI
  return nativeTheme.shouldUseDarkColors
}

function trayIconPath () {
  const useDarkColors = trayIconUseDarkColors()
  const params = {
    paused:
      breakPlanner.isPaused ||
      breakPlanner.dndManager.isOnDnd ||
      breakPlanner.naturalBreaksManager.isSchedulerCleared ||
      breakPlanner.appExclusionsManager.isSchedulerCleared,
    monochrome: settings.get('useMonochromeTrayIcon'),
    inverted: useDarkColors,
    darkMode: useDarkColors,
    platform: process.platform,
    trayIconStyle: settings.get('trayIconStyle'),
    timeToBreak: minutesRemaining(breakPlanner.timeToNextBreak),
    percentage: breakPlanner.progressPercentage,
    reference: breakPlanner.scheduler.reference
  }
  const trayIconFileName = new AppIcon(params).trayIconFileName
  const pathToTrayIcon = join(__dirname, '/images/app-icons/', trayIconFileName)
  return pathToTrayIcon
}

function windowIconPath () {
  const params = {
    darkMode: nativeTheme.shouldUseDarkColors
  }
  const windowIconFileName = new AppIcon(params).windowIconFileName
  return join(__dirname, '/images/app-icons', windowIconFileName)
}

function startProcessWin () {
  if (processWin) {
    return
  }
  const modalPath = 'file://' + join(__dirname, '/process.html')

  processWin = new BrowserWindow({
    show: false,
    autoHideMenuBar: true,
    backgroundThrottling: false,
    webPreferences: {
      preload: join(__dirname, './process-preload.mjs'),
      sandbox: false
    }
  })
  processWin.webContents.loadURL(modalPath)
}

function createWelcomeWindow (isAppStart = true) {
  if (settings.get('isFirstRun') && isAppStart) {
    const modalPath = 'file://' + join(__dirname, '/welcome.html')
    welcomeWin = new BrowserWindow({
      x: displayManager.getDisplayX(-1, 1000),
      y: displayManager.getDisplayY(-1, 750),
      width: 1000,
      height: 750,
      show: false,
      autoHideMenuBar: true,
      icon: windowIconPath(),
      backgroundColor: 'EDEDED',
      webPreferences: {
        preload: join(__dirname, './welcome-preload.mjs'),
        sandbox: false
      }
    })
    welcomeWin.webContents.loadURL(modalPath)
    welcomeWin.once('ready-to-show', () => {
      welcomeWin.center()
      welcomeWin.show()
    })
    welcomeWin.once('closed', () => {
      welcomeWin = null
    })
  }
}

function createAdvancedPreferencesWindow () {
  if (advancedPreferencesWin) {
    advancedPreferencesWin.show()
    return
  }
  const modalPath = 'file://' + join(__dirname, '/advanced-preferences.html')
  advancedPreferencesWin = new BrowserWindow({
    x: displayManager.getDisplayX(-1, 735),
    y: displayManager.getDisplayY(),
    width: 735,
    show: false,
    autoHideMenuBar: true,
    icon: windowIconPath(),
    backgroundColor: 'EDEDED',
    webPreferences: {
      preload: join(__dirname, './advanced-preferences-preload.mjs'),
      sandbox: false
    }
  })
  advancedPreferencesWin.webContents.loadURL(modalPath)
  advancedPreferencesWin.once('ready-to-show', () => {
    advancedPreferencesWin.center()
    advancedPreferencesWin.show()
  })
  advancedPreferencesWin.once('closed', () => {
    advancedPreferencesWin = null
  })
}

function startMiniBreakNotification () {
  showNotification(i18next.t('main.miniBreakIn', { seconds: settings.get('miniBreakNotificationInterval') / 1000 }))
  log.info('Stretchly: showing Mini break notification')
  breakPlanner.nextBreakAfterNotification()
  updateTray()
}

function startLongBreakNotification () {
  showNotification(i18next.t('main.longBreakIn', { seconds: settings.get('longBreakNotificationInterval') / 1000 }))
  log.info('Stretchly: showing Long break notification')
  breakPlanner.nextBreakAfterNotification()
  updateTray()
}

function getBlurredBackgroundWindowOptions () {
  if (!settings.get('blurredBackground')) {
    return {}
  }

  switch (process.platform) {
    case 'darwin':
      return {
        vibrancy: 'hud',
        visualEffectState: 'active'
      }
    default:
      return {}
  }
}

function startMiniBreak () {
  // don't start another break if break running
  if (miniBreakWins) {
    log.warn('Stretchly: Mini break already running, not starting Mini break')
    return
  }

  const breakDuration = settings.get('miniBreakDuration')
  const strictMode = settings.get('miniBreakStrictMode')
  const postponesLimit = settings.get('miniBreakPostponesLimit')
  const postponableDurationPercent = settings.get('miniBreakPostponableDurationPercent')
  const postponable = settings.get('miniBreakPostpone') &&
    breakPlanner.postponesNumber < postponesLimit && postponesLimit > 0
  const showBreaksAsRegularWindows = settings.get('showBreaksAsRegularWindows')

  const modalPath = 'file://' + join(__dirname, '/miniBreak.html')
  miniBreakWins = []

  const idea = nextIdea || (settings.get('ideas') ? miniBreakIdeas.randomElement : [''])
  nextIdea = null
  lastBreak = { type: 'mini', idea }
  recordGrowthEvent('break.started', { breakType: 'mini', durationMs: breakDuration, source: 'stretchly' })
  const backgroundImage = backgroundImages.nextImage()

  if (!settings.get('silentNotifications')) {
    const sound = settings.get('miniBreakStartSound')
    if (sound !== 'silence') {
      processWin.webContents.send('play-sound', sound, settings.get('volume'))
    }
  }

  ipcMain.handle('send-mini-break-data', (event) => {
    const startTime = Date.now()
    const shortcut = settings.get('endBreakShortcut')
    if (shortcut) {
      globalShortcut.register(shortcut, () => {
        log.info('Stretchly: end break shortcut pressed during Mini break')
        const passedPercent = (Date.now() - startTime) / breakDuration * 100
        if (passedPercent >= 100) {
          decreaseDanger(1)
          finishMiniBreak(false)
          return
        }
        if (canPostpone(postponable, passedPercent, postponableDurationPercent)) {
          postponeMiniBreak()
        } else if (canSkip(strictMode, postponable, passedPercent, postponableDurationPercent)) {
          increaseDanger(1)
          finishMiniBreak(false)
        }
      })
    }
    return [idea, startTime, breakDuration, strictMode,
      postponable, postponableDurationPercent,
      calculateBackgroundColor(settings.get('miniBreakColor')), danger, settings.get('breakHealthMode'), backgroundImage,
      settings.get('snoozeEnabled'), settings.get('snoozeTime'),
      settings.get('snoozeStart'), settings.get('snoozeEnd'), settings.get('snoozeStyle')]
  })

  const contentDisplayId = displayManager.getContentDisplayId()
  const useContentScreen = settings.get('allScreens') && !showBreaksAsRegularWindows && contentDisplayId !== -1
  const emitOnId = useContentScreen ? contentDisplayId : 0

  for (let localDisplayId = 0; localDisplayId < displayManager.getDisplayCount(); localDisplayId++) {
    const isBlank = useContentScreen && localDisplayId !== contentDisplayId
    const windowOptions = {
      width: Math.floor(displayManager.getDisplayWidth(localDisplayId) * settings.get('breakWindowWidth')),
      height: Math.floor(displayManager.getDisplayHeight(localDisplayId) * settings.get('breakWindowHeight')),
      autoHideMenuBar: true,
      icon: windowIconPath(),
      resizable: false,
      frame: showBreaksAsRegularWindows,
      show: false,
      backgroundThrottling: false,
      transparent: !showBreaksAsRegularWindows,
      ...getBlurredBackgroundWindowOptions(),
      backgroundColor: calculateBackgroundColor(settings.get('miniBreakColor')),
      skipTaskbar: !showBreaksAsRegularWindows,
      focusable: showBreaksAsRegularWindows,
      alwaysOnTop: !showBreaksAsRegularWindows,
      hasShadow: false,
      title: 'Stretchly',
      titleBarStyle: process.platform === 'darwin' ? (showBreaksAsRegularWindows ? 'default' : 'hidden') : undefined,
      titleBarOverlay: process.platform === 'darwin' ? !showBreaksAsRegularWindows : undefined,
      webPreferences: {
        preload: join(__dirname, './miniBreak-preload.mjs'),
        sandbox: false
      }
    }

    if (settings.get('fullscreen') && process.platform !== 'darwin') {
      windowOptions.width = displayManager.getDisplayWidth(localDisplayId)
      windowOptions.height = displayManager.getDisplayHeight(localDisplayId)
      windowOptions.x = displayManager.getDisplayX(localDisplayId, 0, true)
      windowOptions.y = displayManager.getDisplayY(localDisplayId, 0, true)
    } else if (!(settings.get('fullscreen') && process.platform === 'win32')) {
      windowOptions.x = displayManager.getDisplayX(localDisplayId, windowOptions.width, false)
      windowOptions.y = displayManager.getDisplayY(localDisplayId, windowOptions.height, false)
    }

    let miniBreakWinLocal = new BrowserWindow(windowOptions)
    // seems to help with multiple-displays problems
    miniBreakWinLocal.setSize(windowOptions.width, windowOptions.height)

    miniBreakWinLocal.once('ready-to-show', () => {
      log.info('Stretchly: ready-to-show fired')
    })

    const onMiniBreakLoaded = (event) => {
      if (event.sender !== miniBreakWinLocal.webContents) return
      ipcMain.off('mini-break-loaded', onMiniBreakLoaded)
      log.info('Stretchly: Mini break window loaded')
      if (showBreaksAsRegularWindows) {
        miniBreakWinLocal.show()
      } else {
        miniBreakWinLocal.showInactive()
      }

      log.info(`Stretchly: showing window ${localDisplayId + 1} of ${displayManager.getDisplayCount()}`)
      if (process.platform === 'darwin') {
        if (showBreaksAsRegularWindows) {
          miniBreakWinLocal.setFullScreen(settings.get('fullscreen'))
        } else {
          miniBreakWinLocal.setMinimizable(false)
          miniBreakWinLocal.setClosable(false)
          miniBreakWinLocal.setKiosk(settings.get('fullscreen'))
        }
      }
      if (localDisplayId === emitOnId) {
        breakPlanner.emit('miniBreakStarted', true)
        log.info('Stretchly: starting Mini break')
      }
      if (!settings.get('fullscreen') && process.platform !== 'darwin') {
        setTimeout(() => {
          miniBreakWinLocal.center()
        }, 0)
      }
      updateTray()
    }
    ipcMain.on('mini-break-loaded', onMiniBreakLoaded)

    miniBreakWinLocal.loadURL(isBlank ? modalPath + '?blank=1' : modalPath)
    // kiosk fullscreen owns its own Space; CanJoinAllSpaces would eject it (menu bar returns)
    if (!(process.platform === 'darwin' && !showBreaksAsRegularWindows && settings.get('fullscreen'))) {
      miniBreakWinLocal.setVisibleOnAllWorkspaces(true)
    }
    miniBreakWinLocal.setAlwaysOnTop(!showBreaksAsRegularWindows, 'pop-up-menu')
    if (miniBreakWinLocal) {
      miniBreakWinLocal.on('close', (e) => {
        if (breakPlanner.scheduler.timeLeft > 0 && settings.get('miniBreakStrictMode')) {
          log.info('Stretchly: preventing closing break window as in strict mode')
          e.preventDefault()
        }
      })
      miniBreakWinLocal.once('closed', () => {
        ipcMain.off('mini-break-loaded', onMiniBreakLoaded)
        miniBreakWinLocal = null
      })
    }
    miniBreakWins.push(miniBreakWinLocal)

    if (!settings.get('allScreens')) {
      if (displayManager.getDisplayCount() > 1) {
        log.info('Stretchly: not showing on more Monitors as it is disabled.')
      }
      break
    }
  }
  if (process.platform === 'darwin') {
    if (app.dock.isVisible) {
      app.dock.hide()
    }
  }
}

function startLongBreak () {
  if (longBreakWins) {
    log.warn('Stretchly: Long break already running, not starting Long break')
    return
  }

  const breakDuration = settings.get('longBreakDuration')
  const strictMode = settings.get('longBreakStrictMode')
  const postponesLimit = settings.get('longBreakPostponesLimit')
  const postponableDurationPercent = settings.get('longBreakPostponableDurationPercent')
  const postponable = settings.get('longBreakPostpone') &&
    breakPlanner.postponesNumber < postponesLimit && postponesLimit > 0
  const showBreaksAsRegularWindows = settings.get('showBreaksAsRegularWindows')

  const modalPath = 'file://' + join(__dirname, '/longBreak.html')
  longBreakWins = []

  const defaultNextIdea = settings.get('ideas') ? longBreakIdeas.randomElement : ['', '']
  const idea = nextIdea ? (nextIdea.map((val, index) => val || defaultNextIdea[index])) : defaultNextIdea
  nextIdea = null
  lastBreak = { type: 'long', idea }
  recordGrowthEvent('break.started', { breakType: 'long', durationMs: breakDuration, source: 'stretchly' })
  const backgroundImage = backgroundImages.nextImage()

  if (!settings.get('silentNotifications')) {
    const sound = settings.get('longBreakStartSound')
    if (sound !== 'silence') {
      processWin.webContents.send('play-sound', sound, settings.get('volume'))
    }
  }

  ipcMain.handle('send-long-break-data', (event) => {
    const startTime = Date.now()
    const shortcut = settings.get('endBreakShortcut')
    if (shortcut) {
      globalShortcut.register(shortcut, () => {
        log.info('Stretchly: end break shortcut pressed during Long break')
        const passedPercent = (Date.now() - startTime) / breakDuration * 100
        if (passedPercent >= 100) {
          decreaseDanger(2)
          finishLongBreak(false)
          return
        }
        if (canPostpone(postponable, passedPercent, postponableDurationPercent)) {
          postponeLongBreak()
        } else if (canSkip(strictMode, postponable, passedPercent, postponableDurationPercent)) {
          increaseDanger(2)
          finishLongBreak(false)
        }
      })
    }
    return [idea, startTime, breakDuration, strictMode,
      postponable, postponableDurationPercent,
      calculateBackgroundColor(settings.get('longBreakColor')), danger, settings.get('breakHealthMode'), backgroundImage,
      settings.get('snoozeEnabled'), settings.get('snoozeTime'),
      settings.get('snoozeStart'), settings.get('snoozeEnd'), settings.get('snoozeStyle')]
  })

  const contentDisplayId = displayManager.getContentDisplayId()
  const useContentScreen = settings.get('allScreens') && !showBreaksAsRegularWindows && contentDisplayId !== -1
  const emitOnId = useContentScreen ? contentDisplayId : 0

  for (let localDisplayId = 0; localDisplayId < displayManager.getDisplayCount(); localDisplayId++) {
    const isBlank = useContentScreen && localDisplayId !== contentDisplayId
    const windowOptions = {
      width: Math.floor(displayManager.getDisplayWidth(localDisplayId) * settings.get('breakWindowWidth')),
      height: Math.floor(displayManager.getDisplayHeight(localDisplayId) * settings.get('breakWindowHeight')),
      autoHideMenuBar: true,
      icon: windowIconPath(),
      resizable: false,
      frame: showBreaksAsRegularWindows,
      show: false,
      backgroundThrottling: false,
      transparent: !showBreaksAsRegularWindows,
      ...getBlurredBackgroundWindowOptions(),
      backgroundColor: calculateBackgroundColor(settings.get('longBreakColor')),
      skipTaskbar: !showBreaksAsRegularWindows,
      focusable: showBreaksAsRegularWindows,
      alwaysOnTop: !showBreaksAsRegularWindows,
      hasShadow: false,
      title: 'Stretchly',
      titleBarStyle: process.platform === 'darwin' ? (showBreaksAsRegularWindows ? 'default' : 'hidden') : undefined,
      titleBarOverlay: process.platform === 'darwin' ? !showBreaksAsRegularWindows : undefined,
      webPreferences: {
        preload: join(__dirname, './longBreak-preload.mjs'),
        sandbox: false
      }
    }

    if (settings.get('fullscreen') && process.platform !== 'darwin') {
      windowOptions.width = displayManager.getDisplayWidth(localDisplayId)
      windowOptions.height = displayManager.getDisplayHeight(localDisplayId)
      windowOptions.x = displayManager.getDisplayX(localDisplayId, 0, true)
      windowOptions.y = displayManager.getDisplayY(localDisplayId, 0, true)
    } else if (!(settings.get('fullscreen') && process.platform === 'win32')) {
      windowOptions.x = displayManager.getDisplayX(localDisplayId, windowOptions.width, false)
      windowOptions.y = displayManager.getDisplayY(localDisplayId, windowOptions.height, false)
    }

    let longBreakWinLocal = new BrowserWindow(windowOptions)
    // seems to help with multiple-displays problems
    longBreakWinLocal.setSize(windowOptions.width, windowOptions.height)

    longBreakWinLocal.once('ready-to-show', () => {
      log.info('Stretchly: ready-to-show fired')
    })

    const onLongBreakLoaded = (event) => {
      if (event.sender !== longBreakWinLocal.webContents) return
      ipcMain.off('long-break-loaded', onLongBreakLoaded)
      log.info('Stretchly: Long break window loaded')
      if (showBreaksAsRegularWindows) {
        longBreakWinLocal.show()
      } else {
        longBreakWinLocal.showInactive()
      }

      log.info(`Stretchly: showing window ${localDisplayId + 1} of ${displayManager.getDisplayCount()}`)
      if (process.platform === 'darwin') {
        if (showBreaksAsRegularWindows) {
          longBreakWinLocal.setFullScreen(settings.get('fullscreen'))
        } else {
          longBreakWinLocal.setMinimizable(false)
          longBreakWinLocal.setClosable(false)
          longBreakWinLocal.setKiosk(settings.get('fullscreen'))
        }
      }
      if (localDisplayId === emitOnId) {
        breakPlanner.emit('longBreakStarted', true)
        log.info('Stretchly: starting Long break')
      }

      if (!settings.get('fullscreen') && process.platform !== 'darwin') {
        setTimeout(() => {
          longBreakWinLocal.center()
        }, 0)
      }
      updateTray()
    }
    ipcMain.on('long-break-loaded', onLongBreakLoaded)

    longBreakWinLocal.loadURL(isBlank ? modalPath + '?blank=1' : modalPath)
    // kiosk fullscreen owns its own Space; CanJoinAllSpaces would eject it (menu bar returns)
    if (!(process.platform === 'darwin' && !showBreaksAsRegularWindows && settings.get('fullscreen'))) {
      longBreakWinLocal.setVisibleOnAllWorkspaces(true)
    }
    longBreakWinLocal.setAlwaysOnTop(!showBreaksAsRegularWindows, 'pop-up-menu')
    if (longBreakWinLocal) {
      longBreakWinLocal.on('close', (e) => {
        if (breakPlanner.scheduler.timeLeft > 0 && settings.get('longBreakStrictMode')) {
          log.info('Stretchly: preventing closing break window as in strict mode')
          e.preventDefault()
        }
      })
      longBreakWinLocal.once('closed', () => {
        ipcMain.off('long-break-loaded', onLongBreakLoaded)
        longBreakWinLocal = null
      })
    }
    longBreakWins.push(longBreakWinLocal)

    if (!settings.get('allScreens')) {
      if (displayManager.getDisplayCount() > 1) {
        log.info('Stretchly: not showing on more Monitors as it is disabled.')
      }
      break
    }
  }
  if (process.platform === 'darwin') {
    if (app.dock.isVisible) {
      app.dock.hide()
    }
  }
}

function breakComplete (shouldPlaySound, windows, breakType) {
  if (settings.get('endBreakShortcut') && globalShortcut.isRegistered(settings.get('endBreakShortcut'))) {
    globalShortcut.unregister(settings.get('endBreakShortcut'))
  }
  if (shouldPlaySound && !settings.get('silentNotifications')) {
    const audio = breakType === 'mini' ? 'miniBreakEndSound' : 'longBreakEndSound'
    processWin.webContents.send('play-sound', settings.get(audio), settings.get('volume'))
  }
  if (process.platform === 'darwin') {
    // get focus on the last app
    Menu.sendActionToFirstResponder('hide:')
  }
  return closeWindows(windows)
}

function increaseDanger (amount) {
  if (!settings.get('breakHealthMode')) {
    return
  }
  danger = Math.min(danger + amount, 10)
  log.info(`Stretchly: danger increased to ${danger}`)
}

function decreaseDanger (amount) {
  if (!settings.get('breakHealthMode')) {
    return
  }
  danger = Math.max(danger - amount, 0)
  log.info(`Stretchly: danger decreased to ${danger}`)
}

function enterManualAwaitPhase (type, shouldPlaySound) {
  const isMini = type === 'mini'
  const manualSettingKey = isMini ? 'miniBreakManualFinish' : 'longBreakManualFinish'
  if (!settings.get(manualSettingKey)) return
  if (shouldPlaySound && !settings.get('silentNotifications')) {
    const audioKey = isMini ? 'miniBreakEndSound' : 'longBreakEndSound'
    processWin.webContents.send('play-sound', settings.get(audioKey), settings.get('volume'))
  }
  const wins = isMini ? miniBreakWins : longBreakWins
  if (wins) {
    wins.forEach(w => {
      if (w && !w.isDestroyed()) {
        w.webContents.send('enter-manual-await', isMini ? 'miniBreak' : 'longBreak')
      }
    })
  }
  log.info('Stretchly: entering manual finish phase (' + (isMini ? 'Mini' : 'Long') + ' break)')
}

const enterMiniBreakManualContinuation = (shouldPlaySound) => enterManualAwaitPhase('mini', shouldPlaySound)
const enterLongBreakManualContinuation = (shouldPlaySound) => enterManualAwaitPhase('long', shouldPlaySound)

function finishMiniBreak (shouldPlaySound = true, shouldPlanNext = true, source = 'scheduler') {
  recordGrowthEvent('break.ended', { breakType: 'mini', source })
  miniBreakWins = breakComplete(shouldPlaySound, miniBreakWins, 'mini')
  log.info(`Stretchly: finishing Mini break (shouldPlanNext: ${shouldPlanNext})`)
  if (shouldPlanNext) {
    breakPlanner.nextBreak()
    if (!breakPlanner.isPaused) {
      recordGrowthEvent('work.started', { source: 'stretchly' })
    }
  } else {
    breakPlanner.clear()
  }
  updateTray()
}

function finishLongBreak (shouldPlaySound = true, shouldPlanNext = true, source = 'scheduler') {
  recordGrowthEvent('break.ended', { breakType: 'long', source })
  longBreakWins = breakComplete(shouldPlaySound, longBreakWins, 'long')
  log.info(`Stretchly: finishing Long break (shouldPlanNext: ${shouldPlanNext})`)
  if (shouldPlanNext) {
    breakPlanner.nextBreak()
    if (!breakPlanner.isPaused) {
      recordGrowthEvent('work.started', { source: 'stretchly' })
    }
  } else {
    breakPlanner.clear()
  }
  updateTray()
}

function postponeMiniBreak (source = 'button') {
  recordGrowthEvent('break.postponed', { breakType: 'mini', source })
  increaseDanger(1)
  miniBreakWins = breakComplete(false, miniBreakWins, 'mini')
  breakPlanner.postponeCurrentBreak()
  log.info('Stretchly: postponing Mini break')
  updateTray()
}

function postponeLongBreak (source = 'button') {
  recordGrowthEvent('break.postponed', { breakType: 'long', source })
  increaseDanger(1)
  longBreakWins = breakComplete(false, longBreakWins, 'long')
  breakPlanner.postponeCurrentBreak()
  log.info('Stretchly: postponing Long break')
  updateTray()
}

function snoozeAllowed () {
  return settings.get('snoozeEnabled') &&
    isWithinSnoozeWindow(settings.get('snoozeStart'), settings.get('snoozeEnd'))
}

function snoozeMiniBreak (source = 'button') {
  recordGrowthEvent('break.snoozed', { breakType: 'mini', source })
  miniBreakWins = breakComplete(false, miniBreakWins, 'mini')
  breakPlanner.snoozeCurrentBreak()
  log.info('Stretchly: snoozing Mini break')
  updateTray()
}

function snoozeLongBreak (source = 'button') {
  recordGrowthEvent('break.snoozed', { breakType: 'long', source })
  longBreakWins = breakComplete(false, longBreakWins, 'long')
  breakPlanner.snoozeCurrentBreak()
  log.info('Stretchly: snoozing Long break')
  updateTray()
}

function skipToMiniBreak (delay) {
  if (miniBreakWins) {
    increaseDanger(1)
    miniBreakWins = breakComplete(false, miniBreakWins)
  }
  if (longBreakWins) {
    increaseDanger(2)
    longBreakWins = breakComplete(false, longBreakWins)
  }
  if (delay) {
    breakPlanner.skipToMiniBreak(delay)
    log.info(`Stretchly: skipping to Mini break in ${delay}ms`)
  } else {
    breakPlanner.skipToMiniBreak()
    log.info('Stretchly: skipping to Mini break')
  }
  updateTray()
}

function skipToLongBreak (delay) {
  if (miniBreakWins) {
    increaseDanger(1)
    miniBreakWins = breakComplete(false, miniBreakWins)
  }
  if (longBreakWins) {
    increaseDanger(2)
    longBreakWins = breakComplete(false, longBreakWins)
  }
  if (delay) {
    breakPlanner.skipToLongBreak(delay)
    log.info(`Stretchly: skipping to Long break in ${delay}ms`)
  } else {
    breakPlanner.skipToLongBreak()
    log.info('Stretchly: skipping to Long break')
  }
  updateTray()
}

function startLastBreakAgain () {
  if (!lastBreak) {
    log.info('Stretchly: no last break to start again')
    return
  }
  if (miniBreakWins || longBreakWins) {
    log.info('Stretchly: not starting last break again, a break is running')
    return
  }
  if (breakPlanner.isPaused || breakPlanner.dndManager.isOnDnd || breakPlanner.appExclusionsManager.isSchedulerCleared) {
    log.info('Stretchly: not starting last break again, breaks are paused')
    return
  }
  nextIdea = lastBreak.idea
  if (lastBreak.type === 'mini') {
    skipToMiniBreak()
  } else {
    skipToLongBreak()
  }
}

function resetBreaks (source = 'app') {
  recordGrowthEvent('breaks.reset', { source })
  if (miniBreakWins) {
    miniBreakWins = breakComplete(false, miniBreakWins)
  }
  if (longBreakWins) {
    longBreakWins = breakComplete(false, longBreakWins)
  }
  danger = 0
  log.info(`Stretchly: danger reset to ${danger}`)
  breakPlanner.reset()
  log.info('Stretchly: resetting breaks')
  updateTray()
}

function calculateBackgroundColor (color) {
  let opacityMultiplier = 1
  if (settings.get('transparentMode')) {
    opacityMultiplier = settings.get('opacity')
  }
  return color + Math.round(opacityMultiplier * 255).toString(16).padStart(2, '0')
}

function loadIdeas () {
  let longBreakIdeasData
  let miniBreakIdeasData
  if (settings.get('useIdeasFromSettings')) {
    longBreakIdeasData = settings.get('longBreakIdeas')
    miniBreakIdeasData = settings.get('miniBreakIdeas')
    log.info('Stretchly: loading custom break ideas from preferences file')
  } else {
    const t = i18next.getFixedT('en')
    miniBreakIdeasData = Object.keys(t('miniBreakIdeas',
      { returnObjects: true }))
      .map((item) => {
        return { data: i18next.t(`miniBreakIdeas.${item}.text`), enabled: true }
      })

    longBreakIdeasData = Object.keys(t('longBreakIdeas',
      { returnObjects: true }))
      .map((item) => {
        return { data: [i18next.t(`longBreakIdeas.${item}.title`), i18next.t(`longBreakIdeas.${item}.text`)], enabled: true }
      })
    log.info('Stretchly: loading default break ideas')
  }

  longBreakIdeas = new IdeasLoader(longBreakIdeasData).ideas()
  miniBreakIdeas = new IdeasLoader(miniBreakIdeasData).ideas()
}

function recordGrowthEvent (type, details = {}) {
  try {
    const scheduler = breakPlanner?.scheduler
    const planned = scheduler ? scheduler.now + scheduler.delay : undefined
    const payload = { ...details }
    if (payload.plannedUtcMs === undefined && Number.isFinite(planned)) {
      payload.plannedUtcMs = planned
    }
    eventJournal?.record(type, payload)
  } catch (error) {
    log.error(`Stretchly: failed to record growth event '${type}': ${error.message}`)
  }
}

function getGrowthState () {
  const activeBreak = miniBreakWins?.length
    ? 'mini'
    : (longBreakWins?.length ? 'long' : null)
  return {
    running: true,
    breaksPaused: Boolean(breakPlanner?.isPaused),
    activeBreak
  }
}

function exportGrowthEvents (command, currentState, workingDirectory = process.cwd()) {
  try {
    const options = command.options || {}
    const format = options.format === 'legacy' ? 'legacy' : 'contract'
    const payload = format === 'contract'
      ? eventJournal.exportContract({ since: options.since })
      : { ...eventJournal.export({ since: options.since }), currentState }
    const defaultName = format === 'contract'
      ? 'growth-events-export.json'
      : 'growth-events-legacy.json'
    const outputPath = resolve(workingDirectory, options.output || join(app.getPath('userData'), defaultName))
    mkdirSync(dirname(outputPath), { recursive: true })
    writeFileSync(outputPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8')
    log.info(`Stretchly: exported ${payload.length ?? payload.events.length} growth events (${format}) to ${outputPath}`)
  } catch (error) {
    log.error(`Stretchly: failed to export growth events: ${error.message}`)
  }
}

function executeGrowthCommand (command, payload, receipt) {
  const source = 'growth-control'
  switch (command) {
    case 'pause': {
      const duration = Number(payload.durationMs)
      const ms = Number.isFinite(duration) && duration > 0 ? duration : 1
      pauseBreaks(ms, source)
      return { ok: true, reason: ms > 1 ? `已暂停休息 ${ms}ms` : '已暂停休息至手动恢复' }
    }
    case 'resume':
      if (!breakPlanner?.isPaused) return { ok: true, reason: '当前未处于暂停状态' }
      resumeBreaks(false, source)
      return { ok: true, reason: '已恢复休息' }
    case 'postpone': {
      const reference = breakPlanner?.scheduler?.reference
      if (reference === 'finishMiniBreak') {
        postponeMiniBreak(source)
        return { ok: true, reason: '已延后当前小休息' }
      }
      if (reference === 'finishLongBreak') {
        postponeLongBreak(source)
        return { ok: true, reason: '已延后当前长休息' }
      }
      return { ok: false, reason: '当前没有进行中的休息，无法延后' }
    }
    case 'set_rhythm': {
      const originalSettings = {}
      const appliedSettings = {}
      for (const key of RHYTHM_SETTINGS) {
        if (payload.settings[key] !== undefined) {
          originalSettings[key] = settings.get(key)
          appliedSettings[key] = payload.settings[key]
          settings.set(key, payload.settings[key])
        }
      }
      return {
        ok: true,
        reason: `已应用节律配置，有效期至 ${new Date(receipt.expiresUtcMs).toISOString()}`,
        originalSettings,
        appliedSettings
      }
    }
    default:
      return { ok: false, reason: `不支持的命令：${command}` }
  }
}

function restoreGrowthRhythm (originalSettings) {
  for (const [key, value] of Object.entries(originalSettings || {})) {
    if (RHYTHM_SETTINGS.includes(key) && value !== undefined) {
      settings.set(key, value)
    }
  }
  log.info('Stretchly: restored growth rhythm settings')
  updateTray()
}

function syncRhythmExpiration () {
  if (rhythmExpirationTimer) {
    clearTimeout(rhythmExpirationTimer)
    rhythmExpirationTimer = null
  }
  const rhythm = growthControl?.getRhythm()
  if (!rhythm || rhythm.restoredUtcMs || !Number.isFinite(Number(rhythm.expiresUtcMs))) return
  const delay = Math.max(0, Number(rhythm.expiresUtcMs) - Date.now())
  rhythmExpirationTimer = setTimeout(() => {
    const record = growthControl.restoreIfExpired(restoreGrowthRhythm)
    if (record) log.info(`Stretchly: growth rhythm expiration: ${record.status}`)
    syncRhythmExpiration()
  }, Math.min(delay, 2147483647))
}

function handleControlCommand (cmd, { runningInstance }) {
  const options = cmd.options || {}
  try {
    if (options.list) {
      return writeControlOutput({ grants: growthControl.listGrants() })
    }
    if (options.receipts) {
      return writeControlOutput({ receipts: growthControl.listReceipts() })
    }
    if (options.grant) {
      const expires = options.expires !== undefined ? Number(options.expires) : null
      return writeControlOutput({ status: 'granted', grant: growthControl.grant(options.grant, { expiresUtcMs: expires }) })
    }
    if (options.revoke) {
      return writeControlOutput(growthControl.revoke(options.revoke))
    }
    if (options.restore) {
      if (!runningInstance) {
        return writeControlOutput({ status: 'failed', reason: 'Stretchly 主实例未运行，无法恢复节律配置' })
      }
      const receipt = growthControl.restore(options.restore, restoreGrowthRhythm)
      syncRhythmExpiration()
      return writeControlOutput(receipt)
    }
    if (options.apply) {
      if (!runningInstance) {
        return writeControlOutput(growthControl.apply(options.apply, options.payload,
          () => ({ ok: false, reason: 'Stretchly 主实例未运行' })))
      }
      const receipt = growthControl.apply(options.apply, options.payload, executeGrowthCommand)
      syncRhythmExpiration()
      return writeControlOutput(receipt)
    }
    return writeControlOutput({ status: 'failed', reason: '缺少 control 操作参数（--apply / --restore / --grant / --revoke / --list / --receipts）' })
  } catch (error) {
    return writeControlOutput({ status: 'failed', reason: error?.message || String(error) })
  }
}

function startGrowthControlWatcher () {
  const requestFile = join(app.getPath('userData'), 'growth-control-request.json')
  const responseFile = join(app.getPath('userData'), 'growth-control-response.json')
  setInterval(() => {
    let requestId = null
    let response
    try {
      if (!existsSync(requestFile)) return
      const raw = readFileSync(requestFile, 'utf8')
      const request = JSON.parse(raw)
      requestId = request?.requestId
      if (!requestId) return
      unlinkSync(requestFile)
      response = handleControlCommand({ options: request.options || {} }, { runningInstance: true })
    } catch (error) {
      log.error(`Stretchly: failed to handle growth control request: ${error.message}`)
      response = { status: 'failed', reason: error?.message || String(error) }
    }
    if (requestId) {
      try {
        writeFileSync(responseFile, `${JSON.stringify({ requestId, response })}\n`, 'utf8')
      } catch (error) {
        log.error(`Stretchly: failed to write growth control response: ${error.message}`)
      }
    }
  }, 100)
}

function pauseBreaks (milliseconds, source = 'app') {
  const wasPaused = breakPlanner.isPaused
  if (miniBreakWins) {
    increaseDanger(1)
    finishMiniBreak(false, true, 'pause')
  }
  if (longBreakWins) {
    increaseDanger(2)
    finishLongBreak(false, true, 'pause')
  }
  breakPlanner.pause(milliseconds)
  if (!wasPaused && breakPlanner.isPaused) {
    recordGrowthEvent('breaks.paused', { durationMs: milliseconds > 1 ? milliseconds : undefined, source })
  }
  log.info(`Stretchly: pausing breaks for ${milliseconds}ms`)
  updateTray()
}

function resumeBreaks (notify = true, source = 'app') {
  const wasPaused = breakPlanner.isPaused
  if (breakPlanner.dndManager.isOnDnd) {
    log.info('Stretchly: not resuming breaks because in Do Not Disturb')
  } else {
    breakPlanner.resume()
    if (wasPaused && !breakPlanner.isPaused) {
      recordGrowthEvent('breaks.resumed', { source })
    }
    log.info('Stretchly: resuming breaks')
    if (notify) {
      showNotification(i18next.t('main.resumingBreaks'))
    }
  }
  updateTray()
}

function createPreferencesWindow () {
  if (preferencesWin) {
    preferencesWin.show()
    return
  }
  const modalPath = 'file://' + join(__dirname, '/preferences.html')
  const maxHeight = screen
    .getDisplayNearestPoint(screen.getCursorScreenPoint())
    .workAreaSize.height * 0.9
  preferencesWin = new BrowserWindow({
    autoHideMenuBar: true,
    show: false,
    backgroundThrottling: false,
    icon: windowIconPath(),
    width: 600,
    height: 530,
    maxHeight: Math.round(maxHeight),
    x: displayManager.getDisplayX(-1, 600),
    y: displayManager.getDisplayY(-1, 530),
    backgroundColor: '#EDEDED',
    webPreferences: {
      preload: join(__dirname, './preferences-preload.mjs'),
      sandbox: false
    }
  })
  preferencesWin.webContents.loadURL(modalPath)
  preferencesWin.once('ready-to-show', () => {
    preferencesWin.center()
    preferencesWin.show()
  })
  preferencesWin.once('closed', () => {
    preferencesWin = null
  })
}

function updateTray () {
  if (process.platform === 'darwin') {
    if (app.dock.isVisible) {
      app.dock.hide()
    }
  }

  if (!appIcon && !settings.get('showTrayIcon')) {
    return
  }

  if (settings.get('showTrayIcon')) {
    if (!appIcon) {
      appIcon = new Tray(trayIconPath())
      appIcon.on('double-click', () => {
        createPreferencesWindow()
      })
      appIcon.on('click', () => {
        appIcon.popUpContextMenu(Menu.buildFromTemplate(currentTrayMenuTemplate))
      })
    }
    if (!trayUpdateIntervalObj) {
      trayUpdateIntervalObj = setInterval(updateTray, 10000)
    }

    updateToolTip()

    const newTrayIconPath = trayIconPath()
    if (newTrayIconPath !== currentTrayIconPath) {
      appIcon.setImage(newTrayIconPath)
      currentTrayIconPath = newTrayIconPath
    }

    const newTrayMenuTemplate = getTrayMenuTemplate()
    if (JSON.stringify(newTrayMenuTemplate) !== JSON.stringify(currentTrayMenuTemplate)) {
      const trayMenu = Menu.buildFromTemplate(newTrayMenuTemplate)
      appIcon.setContextMenu(trayMenu)
      currentTrayMenuTemplate = newTrayMenuTemplate
    }
  }
}

function getTrayMenuTemplate () {
  const trayMenu = []

  const statusMessage = new StatusMessages({
    breakPlanner,
    settings,
    i18next,
    humanizeDuration
  }).trayMessage

  if (statusMessage !== '') {
    const messages = statusMessage.split('\n')
    for (const index in messages) {
      trayMenu.push({
        label: messages[index],
        enabled: false
      })
    }

    trayMenu.push({
      type: 'separator'
    })
  }

  if ((breakPlanner.scheduler.reference === 'finishMiniBreak' && settings.get('miniBreakStrictMode') &&
        !settings.get('showTrayMenuInStrictMode')) ||
      (breakPlanner.scheduler.reference === 'finishLongBreak' && settings.get('longBreakStrictMode') &&
      !settings.get('showTrayMenuInStrictMode'))
  ) {
    // empty menu, we are in strict mode
    return trayMenu
  }

  if (!(breakPlanner.isPaused || breakPlanner.dndManager.isOnDnd || breakPlanner.appExclusionsManager.isSchedulerCleared)) {
    let submenu = []
    if (settings.get('miniBreak')) {
      submenu = submenu.concat([{
        label: i18next.t('main.toMiniBreak'),
        accelerator: settings.get('skipToNextMiniBreakShortcut') || null,
        click: () => skipToMiniBreak()
      }])
    }
    if (settings.get('longBreak')) {
      submenu = submenu.concat([{
        label: i18next.t('main.toLongBreak'),
        accelerator: settings.get('skipToNextLongBreakShortcut') || null,
        click: () => skipToLongBreak()
      }])
    }
    if (settings.get('longBreak') || settings.get('miniBreak')) {
      trayMenu.push({
        label: i18next.t('main.skipToTheNext'),
        submenu
      })
    }
  }

  if (breakPlanner.isPaused) {
    trayMenu.push({
      label: i18next.t('main.resume'),
      accelerator: settings.get('pauseBreaksToggleShortcut') || null,
      click: function () {
        resumeBreaks(false)
        updateTray()
      }
    })
  } else if (!(breakPlanner.dndManager.isOnDnd || breakPlanner.appExclusionsManager.isSchedulerCleared)) {
    trayMenu.push({
      label: i18next.t('main.pause'),
      submenu: [
        ...pauseMenu(settings, i18next, pauseBreaks),
        {
          label: i18next.t('main.untilMorning'),
          accelerator: settings.get('pauseBreaksUntilMorningShortcut') || null,
          click: function () {
            const untilMorning = new UntilMorning(settings).msToSunrise()
            pauseBreaks(untilMorning)
          }
        }, {
          type: 'separator'
        }, {
          label: i18next.t('main.indefinitely'),
          accelerator: settings.get('pauseBreaksToggleShortcut') || null,
          click: function () {
            pauseBreaks(1)
          }
        }
      ]
    }, {
      label: i18next.t('main.resetBreaks'),
      accelerator: settings.get('resetBreaksShortcut') || null,
      click: () => resetBreaks()
    })
  }

  trayMenu.push({
    type: 'separator'
  }, {
    label: i18next.t('main.preferences'),
    click: function () {
      createPreferencesWindow()
    }
  }, {
    label: i18next.t('main.advancedPreferences'),
    click: function () {
      createAdvancedPreferencesWindow()
    }
  }, {
    type: 'separator'
  }, {
    label: i18next.t('main.quitStretchly'),
    role: 'quit',
    click: function () {
      app.quit()
    }
  })

  return trayMenu
}

function updateToolTip () {
  let trayMessage = i18next.t('main.toolTipHeader')
  const message = new StatusMessages({
    breakPlanner,
    settings,
    i18next,
    humanizeDuration
  }).trayMessage
  if (message !== '') {
    trayMessage += '\n\n' + message
  }
  if (appIcon) {
    appIcon.setToolTip(trayMessage)
  }
}

function showNotification (text) {
  processWin.webContents.send('show-notification',
    text,
    settings.get('silentNotifications')
  )
}

ipcMain.on('postpone-mini-break', function (event, source = 'button') {
  log.info(`Stretchly: postponement requested during Mini break (source: ${source})`)
  postponeMiniBreak(source)
})

ipcMain.on('postpone-long-break', function (event, source = 'button') {
  log.info(`Stretchly: postponement requested during Long break (source: ${source})`)
  postponeLongBreak(source)
})

ipcMain.on('snooze-mini-break', function (event, source = 'button') {
  log.info(`Stretchly: snooze requested during Mini break (source: ${source})`)
  if (!snoozeAllowed()) {
    log.info('Stretchly: snooze ignored, disabled or outside configured time window')
    return
  }
  snoozeMiniBreak(source)
})

ipcMain.on('snooze-long-break', function (event, source = 'button') {
  log.info(`Stretchly: snooze requested during Long break (source: ${source})`)
  if (!snoozeAllowed()) {
    log.info('Stretchly: snooze ignored, disabled or outside configured time window')
    return
  }
  snoozeLongBreak(source)
})

ipcMain.on('finish-mini-break', function (event, shouldPlaySound, manualAwaiting, source = 'button') {
  const action = manualAwaiting ? 'break.manually-finished' : 'break.skipped'
  recordGrowthEvent(action, { breakType: 'mini', source })
  log.info(`Stretchly: ${manualAwaiting ? 'finish' : 'skip'} requested during Mini break (source: ${source})`)
  if (manualAwaiting) {
    decreaseDanger(1)
  } else {
    increaseDanger(1)
  }
  finishMiniBreak(shouldPlaySound, true, source)
})

ipcMain.on('finish-long-break', function (event, shouldPlaySound, manualAwaiting, source = 'button') {
  const action = manualAwaiting ? 'break.manually-finished' : 'break.skipped'
  recordGrowthEvent(action, { breakType: 'long', source })
  log.info(`Stretchly: ${manualAwaiting ? 'finish' : 'skip'} requested during Long break (source: ${source})`)
  if (manualAwaiting) {
    decreaseDanger(2)
  } else {
    increaseDanger(2)
  }
  finishLongBreak(shouldPlaySound, true, source)
})

ipcMain.on('save-setting', function (event, key, value) {
  if (key === 'naturalBreaks') {
    breakPlanner.naturalBreaks(value)
  }

  if (key === 'monitorDnd') {
    breakPlanner.doNotDisturb(value)
  }

  if (key === 'language') {
    i18next.changeLanguage(value)
  }

  if (key === 'themeSource') {
    nativeTheme.themeSource = value
  }

  if (key === 'longBreakEndSound') {
    settings.set('miniBreakEndSound', value)
  }

  if (key === 'longBreakColor') {
    settings.set('miniBreakColor', value)
  }

  if (key === 'showTrayIcon') {
    settings.set('showTrayIcon', value)
    if (value) {
      updateTray()
    } else {
      clearInterval(trayUpdateIntervalObj)
      trayUpdateIntervalObj = null
      appIcon.destroy()
      appIcon = null
    }
  }

  if (key === 'openAtLogin') {
    autostartManager.setAutostartEnabled(value)
  }

  if (key === 'breakHealthMode' && !value) {
    danger = 0
    log.info('Stretchly: danger reset after disabling breakHealthMode')
  }

  settings.set(key, value)

  updateTray()
})

ipcMain.on('update-tray', function (event) {
  updateTray()
})

ipcMain.on('restore-defaults', () => {
  const dialogOpts = {
    type: 'question',
    title: i18next.t('main.restoreDefaults'),
    message: i18next.t('main.warning'),
    buttons: [i18next.t('main.continue'), i18next.t('main.cancel')]
  }
  dialog.showMessageBox(dialogOpts).then(async (returnValue) => {
    if (returnValue.response === 0) {
      log.info('Stretchly: restoring default settings')
      settings.store = Object.assign(defaultSettings, { isFirstRun: false, __internal__: settings.get('__internal__') })
      initialize(false)
    }
  })
})

ipcMain.on('play-sound', (event, sound) => {
  processWin.webContents.send('play-sound', sound, settings.get('volume'))
})

ipcMain.handle('show-debug', (event) => {
  const reference = breakPlanner.scheduler.reference
  const timeleft = formatTimeRemaining(
    breakPlanner.scheduler.timeLeft, settings.get('language'),
    i18next, humanizeDuration
  )
  const breaknumber = breakPlanner.breakNumber
  const postponesnumber = breakPlanner.postponesNumber
  const doNotDisturb = breakPlanner.dndManager.isOnDnd
  let settingsFile = settings.path
  let logsFile = log.transports.file.getFile().path
  let imagesFolder = join(app.getPath('userData'), 'images')
  let audioFolder = join(app.getPath('userData'), 'audio')
  if (insideWindowsStore()) {
    settingsFile = settingsFile.replace('Roaming', 'Local\\Packages\\33881JanHovancik.stretchly_24fg4m0zq65je\\LocalCache\\Roaming')
    logsFile = logsFile.replace('Roaming', 'Local\\Packages\\33881JanHovancik.stretchly_24fg4m0zq65je\\LocalCache\\Roaming')
    imagesFolder = imagesFolder.replace('Roaming', 'Local\\Packages\\33881JanHovancik.stretchly_24fg4m0zq65je\\LocalCache\\Roaming')
    audioFolder = audioFolder.replace('Roaming', 'Local\\Packages\\33881JanHovancik.stretchly_24fg4m0zq65je\\LocalCache\\Roaming')
  }
  return [
    reference,
    timeleft,
    breaknumber,
    postponesnumber,
    settingsFile,
    logsFile,
    doNotDisturb,
    imagesFolder,
    audioFolder
  ]
})

ipcMain.on('open-preferences', function (event) {
  createPreferencesWindow()
})

ipcMain.handle('current-settings', (event) => {
  return settings.store
})

ipcMain.handle('i18next-translate', (event, key, options) => {
  return i18next.t(key, options)
})

ipcMain.handle('i18next-dir', (event) => {
  return i18next.dir()
})

ipcMain.handle('settings-get', (event, key) => {
  return settings.get(key)
})

ipcMain.on('close-current-window', (event) => {
  const win = BrowserWindow.fromWebContents(event.sender)
  if (win) {
    win.close()
  }
})

ipcMain.handle('get-window-bounds', (event) => {
  const win = BrowserWindow.fromWebContents(event.sender)
  return win.getBounds()
})

ipcMain.on('set-window-size', (event, width, height) => {
  const win = BrowserWindow.fromWebContents(event.sender)
  win.setSize(width, height)
})

ipcMain.handle('get-version', (event) => {
  return app.getVersion()
})

ipcMain.handle('resolve-local-image', (event, filename) => {
  const imagesPath = join(app.getPath('userData'), 'images')
  return resolveLocalImage(imagesPath, filename)
})

ipcMain.handle('resolve-local-audio', (event, filename) => {
  const audioPath = join(app.getPath('userData'), 'audio')
  return resolveLocalAudio(audioPath, filename)
})

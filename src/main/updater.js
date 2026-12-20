const { EventEmitter } = require('events');
const path = require('path');

function getUpdateChannel(version) {
  void version;
  return 'latest';
}

function normalizeReleaseNotes(input) {
  if (typeof input === 'string') {
    return input.trim() || null;
  }

  if (!Array.isArray(input)) {
    return null;
  }

  const notes = input
    .map((entry) => {
      if (typeof entry === 'string') return entry.trim();
      if (entry && typeof entry.note === 'string') return entry.note.trim();
      return '';
    })
    .filter(Boolean);

  return notes.length > 0 ? notes.join('\n\n') : null;
}

function buildUpdateSnapshot(version, supported) {
  return {
    supported,
    currentVersion: version,
    channel: getUpdateChannel(version),
    provider: 'github',
    status: supported ? 'idle' : 'unsupported',
    availableVersion: null,
    releaseName: null,
    releaseNotes: null,
    releaseDate: null,
    downloadPercent: null,
    lastCheckedAt: null,
    lastCheckSource: null,
    lastCheckSucceeded: false,
    error: null,
  };
}

function getRuntimeAppPath(app) {
  if (typeof process.env.FOCANA_E2E_APP_PATH === 'string' && process.env.FOCANA_E2E_APP_PATH.trim()) {
    return process.env.FOCANA_E2E_APP_PATH.trim();
  }

  try {
    if (app && typeof app.getPath === 'function') {
      const exePath = app.getPath('exe');
      if (typeof exePath === 'string' && exePath.trim()) {
        return exePath;
      }
    }
  } catch (error) {
    // Fall back to process.execPath below.
  }

  return typeof process.execPath === 'string' ? process.execPath : '';
}

function isMacAppRunningFromMountedVolume(app) {
  if (process.platform !== 'darwin') return false;
  const appPath = path.normalize(getRuntimeAppPath(app));
  return /^\/Volumes\/[^/]+\/.+\.app(?:\/|$)/.test(appPath);
}

function buildUpdateInfo(version) {
  return {
    version,
    releaseName: `Focana ${version}`,
    releaseNotes: `Focana ${version} includes the latest improvements.`,
    releaseDate: new Date().toISOString(),
  };
}

function readNonNegativeDelay(envName, fallbackMs) {
  const parsed = Number.parseInt(String(process.env[envName] || '').trim(), 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallbackMs;
}

class MockUpdater extends EventEmitter {
  constructor({ scenario = 'none', version = '9.9.9' } = {}) {
    super();
    this.autoDownload = true;
    this.autoInstallOnAppQuit = true;
    this.scenario = scenario;
    this.version = version;
    this.checkCount = 0;
  }

  async checkForUpdates() {
    this.checkCount += 1;
    this.emit('checking-for-update');
    await new Promise((resolve) => setTimeout(
      resolve,
      readNonNegativeDelay('FOCANA_E2E_UPDATER_CHECK_DELAY_MS', 20),
    ));

    if (this.scenario === 'error') {
      const error = new Error('Mock updater failed');
      this.emit('error', error);
      throw error;
    }

    const updateAvailable = this.scenario === 'available'
      || this.scenario === 'available-then-error'
      || (this.scenario === 'available-after-first' && this.checkCount > 1);

    if (updateAvailable) {
      const updateInfo = buildUpdateInfo(this.version);
      this.emit('update-available', updateInfo);
      await new Promise((resolve) => setTimeout(resolve, 20));
      this.emit('download-progress', {
        percent: 67,
        bytesPerSecond: 1024 * 64,
        transferred: 67,
        total: 100,
      });
      await new Promise((resolve) => setTimeout(resolve, 20));
      this.emit('update-downloaded', updateInfo);
      if (this.scenario === 'available-then-error') {
        const error = new Error('Mock updater failed after download');
        this.emit('error', error);
        throw error;
      }
      return { updateInfo };
    }

    const currentInfo = buildUpdateInfo(this.version);
    this.emit('update-not-available', currentInfo);
    return { updateInfo: currentInfo };
  }

  quitAndInstall() {
    this.emit('before-quit-for-update');
  }
}

function getUserFacingUpdateError(error) {
  const message = typeof error?.message === 'string' ? error.message : '';
  const code = typeof error?.code === 'string' ? error.code : '';

  if (code === 'ERR_UPDATER_CHANNEL_FILE_NOT_FOUND' || message.includes('latest-mac.yml')) {
    return 'Update metadata for this release was not found on GitHub. If you just published it, wait a minute and try again.';
  }

  if (code === 'ERR_UPDATER_LATEST_VERSION_NOT_FOUND') {
    return 'Could not find a published update on GitHub.';
  }

  if (code === 'ENOTFOUND' || code === 'ECONNRESET' || code === 'ETIMEDOUT' || message.includes('net::')) {
    return 'Could not reach GitHub to check for updates.';
  }

  return 'Could not check for updates.';
}

function createUpdaterService({ app, Notification, isAutomaticCheckAllowed = () => true }) {
  const appVersion = app.getVersion();
  const mockScenario = process.env.FOCANA_E2E_UPDATER_SCENARIO || '';
  const runningFromMountedVolume = isMacAppRunningFromMountedVolume(app);
  const supported = (Boolean(mockScenario) || app.isPackaged) && !runningFromMountedVolume;
  const notificationsEnabled = process.env.FOCANA_E2E !== '1';
  const snapshot = buildUpdateSnapshot(appVersion, supported);
  let currentState = supported
    ? snapshot
    : {
        ...snapshot,
        error: runningFromMountedVolume
          ? 'Move Focana to Applications before updating.'
          : 'Auto-updates are only available in packaged builds.',
      };
  let mainWindow = null;
  let startupCheckTimer = null;
  let periodicCheckTimer = null;
  let startupCheckScheduled = false;
  let checkPromise = null;
  let lastNotifiedVersion = null;
  let lastAutomaticCheckAt = 0;
  let automaticRequestCount = 0;
  let checkInvocationCount = 0;
  let deferredAutomaticSource = null;
  const startupCheckDelayMs = readNonNegativeDelay('FOCANA_UPDATE_STARTUP_DELAY_MS', 1500);
  const periodicCheckIntervalMs = readNonNegativeDelay('FOCANA_UPDATE_INTERVAL_MS', 6 * 60 * 60 * 1000);
  const automaticCheckMinIntervalMs = readNonNegativeDelay('FOCANA_UPDATE_MIN_INTERVAL_MS', 30 * 60 * 1000);
  const automaticChecksDisabled = process.env.FOCANA_DISABLE_AUTO_UPDATES === '1';

  const updater = supported
    ? (mockScenario
      ? new MockUpdater({
          scenario: mockScenario,
          version: process.env.FOCANA_E2E_UPDATER_VERSION || '9.9.9',
        })
      : require('electron-updater').autoUpdater)
    : null;

  function broadcastState() {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    if (mainWindow.webContents.isLoading()) return;
    mainWindow.webContents.send('updates:state-changed', currentState);
  }

  function setState(patch) {
    currentState = { ...currentState, ...patch };
    broadcastState();
  }

  function getState() {
    return { ...currentState };
  }

  function attachWindow(window) {
    if (!window || window.isDestroyed()) return;
    mainWindow = window;
    const pushSnapshot = () => {
      if (!window.isDestroyed()) {
        window.webContents.send('updates:state-changed', currentState);
      }
    };

    if (window.webContents.isLoading()) {
      window.webContents.once('did-finish-load', pushSnapshot);
    } else {
      pushSnapshot();
    }

    window.on('closed', () => {
      if (mainWindow === window) {
        mainWindow = null;
      }
    });
  }

  function notifyUpdateReady(version) {
    if (!notificationsEnabled) return;
    if (!version || lastNotifiedVersion === version) return;
    if (!Notification || typeof Notification.isSupported !== 'function' || !Notification.isSupported()) return;

    lastNotifiedVersion = version;

    try {
      new Notification({
        title: 'Update Ready',
        body: `Focana ${version} is ready to install.`,
        silent: false,
      }).show();
    } catch (error) {
      console.error('Failed to show update-ready notification:', error);
    }
  }

  async function checkForUpdates({ userInitiated = false, source = null } = {}) {
    if (!supported || !updater) {
      return getState();
    }

    if (currentState.status === 'downloaded' || currentState.status === 'installing') {
      return getState();
    }

    if (checkPromise) {
      return checkPromise;
    }

    const lastCheckedAt = new Date().toISOString();
    const checkSource = userInitiated
      ? 'manual'
      : (typeof source === 'string' && source.trim() ? source.trim() : 'startup');
    setState({
      status: 'checking',
      error: null,
      downloadPercent: null,
      lastCheckedAt,
      lastCheckSource: checkSource,
    });

    checkPromise = Promise.resolve()
      .then(() => {
        checkInvocationCount += 1;
        return updater.checkForUpdates();
      })
      .then(() => getState())
      .catch((error) => {
        console.error('Update check failed:', error);
        if (currentState.status === 'downloaded') {
          return getState();
        }

        if (userInitiated) {
          setState({
            status: 'error',
            error: getUserFacingUpdateError(error),
            downloadPercent: null,
            lastCheckSucceeded: false,
          });
        } else {
          setState({
            status: 'idle',
            error: null,
            downloadPercent: null,
            lastCheckSucceeded: false,
          });
        }
        return getState();
      })
      .finally(() => {
        checkPromise = null;
      });

    return checkPromise;
  }

  function requestAutomaticCheck(source = 'periodic') {
    if (!supported || !updater || automaticChecksDisabled) {
      return Promise.resolve(getState());
    }

    automaticRequestCount += 1;
    if (currentState.status === 'downloaded' || currentState.status === 'installing') {
      deferredAutomaticSource = null;
      return Promise.resolve(getState());
    }

    let allowed = true;
    try {
      allowed = isAutomaticCheckAllowed() !== false;
    } catch (error) {
      console.warn('Could not determine whether an automatic update check is safe:', error);
    }

    if (!allowed) {
      deferredAutomaticSource = source;
      return Promise.resolve(getState());
    }

    const now = Date.now();
    if (lastAutomaticCheckAt > 0 && now - lastAutomaticCheckAt < automaticCheckMinIntervalMs) {
      return checkPromise || Promise.resolve(getState());
    }

    deferredAutomaticSource = null;
    lastAutomaticCheckAt = now;
    return checkForUpdates({ source });
  }

  function requestSessionBoundaryCheck() {
    if (!deferredAutomaticSource) return Promise.resolve(getState());
    return requestAutomaticCheck('session-boundary');
  }

  async function quitAndInstall() {
    if (!supported || !updater || currentState.status !== 'downloaded') {
      return false;
    }

    setState({
      status: 'installing',
      error: null,
    });
    updater.quitAndInstall();
    return true;
  }

  function start() {
    if (!supported || !updater || startupCheckScheduled || automaticChecksDisabled) {
      return;
    }

    startupCheckScheduled = true;
    startupCheckTimer = setTimeout(() => {
      startupCheckTimer = null;
      void requestAutomaticCheck('startup');
    }, startupCheckDelayMs);

    if (periodicCheckIntervalMs > 0) {
      periodicCheckTimer = setInterval(() => {
        void requestAutomaticCheck('periodic');
      }, periodicCheckIntervalMs);
    }
  }

  if (updater) {
    updater.autoDownload = true;
    updater.autoInstallOnAppQuit = true;
    updater.allowPrerelease = false;

    updater.on('checking-for-update', () => {
      if (currentState.status === 'downloaded') {
        return;
      }

      setState({
        status: 'checking',
        error: null,
      });
    });

    updater.on('update-available', (info) => {
      if (currentState.status === 'downloaded') {
        return;
      }

      setState({
        status: 'downloading',
        availableVersion: info?.version || null,
        releaseName: info?.releaseName || null,
        releaseNotes: normalizeReleaseNotes(info?.releaseNotes),
        releaseDate: info?.releaseDate || null,
        downloadPercent: 0,
        lastCheckSucceeded: true,
        error: null,
      });
    });

    updater.on('download-progress', (progress) => {
      if (currentState.status === 'downloaded') {
        return;
      }

      const nextPercent = Number.isFinite(progress?.percent)
        ? Math.max(0, Math.min(100, Math.round(progress.percent)))
        : currentState.downloadPercent;

      setState({
        status: 'downloading',
        downloadPercent: nextPercent,
        error: null,
      });
    });

    updater.on('update-downloaded', (info) => {
      const version = info?.version || currentState.availableVersion || 'update';
      setState({
        status: 'downloaded',
        availableVersion: version,
        releaseName: info?.releaseName || currentState.releaseName,
        releaseNotes: normalizeReleaseNotes(info?.releaseNotes) || currentState.releaseNotes,
        releaseDate: info?.releaseDate || currentState.releaseDate,
        downloadPercent: 100,
        lastCheckSucceeded: true,
        error: null,
      });
      notifyUpdateReady(version);
    });

    updater.on('update-not-available', () => {
      if (currentState.status === 'downloaded') {
        return;
      }

      setState({
        status: 'idle',
        availableVersion: null,
        releaseName: null,
        releaseNotes: null,
        releaseDate: null,
        downloadPercent: null,
        lastCheckSucceeded: true,
        error: null,
      });
    });

    updater.on('error', (error) => {
      console.error('Updater error:', error);
      if (currentState.status === 'downloaded') {
        return;
      }

      const userInitiated = currentState.lastCheckSource === 'manual';
      if (userInitiated) {
        setState({
          status: 'error',
          error: getUserFacingUpdateError(error),
          downloadPercent: null,
          lastCheckSucceeded: false,
        });
      } else {
        setState({
          status: 'idle',
          error: null,
          downloadPercent: null,
          lastCheckSucceeded: false,
        });
      }
    });
  }

  return {
    attachWindow,
    checkForUpdates,
    getState,
    getDebugState() {
      return {
        automaticRequestCount,
        checkInvocationCount,
        checkInFlight: Boolean(checkPromise),
        deferredAutomaticSource,
        lastAutomaticCheckAt,
      };
    },
    quitAndInstall,
    requestAutomaticCheck,
    requestSessionBoundaryCheck,
    start,
    stop() {
      if (startupCheckTimer) {
        clearTimeout(startupCheckTimer);
        startupCheckTimer = null;
      }
      if (periodicCheckTimer) {
        clearInterval(periodicCheckTimer);
        periodicCheckTimer = null;
      }
    },
  };
}

module.exports = {
  createUpdaterService,
  getUpdateChannel,
  isMacAppRunningFromMountedVolume,
};

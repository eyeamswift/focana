const fs = require('fs');
const os = require('os');
const path = require('path');
const { test, expect, _electron: electron } = require('@playwright/test');

const APP_ROOT = path.resolve(__dirname, '..', '..');
const APP_VERSION = JSON.parse(
  fs.readFileSync(path.join(APP_ROOT, 'package.json'), 'utf8')
).version;
const TASK_INPUT_SELECTOR = '[data-testid="task-input"]';
const REENTRY_TASK_INPUT_SELECTOR = TASK_INPUT_SELECTOR;
const TASK_INPUT_MAX_LENGTH = 96;
const SELECT_ALL_SHORTCUT = process.platform === 'darwin' ? 'Meta+A' : 'Control+A';
const RUNNING_TASK_SELECTOR = '.focus-hero__task';
const PILL_TASK_SELECTOR = '.pill-content > .pill-task .pill-task-text';
const NAME_GATE_HEADING = 'One more thing. What should we call you?';
const SYSTEM_ENTRY_TEST_DELAY_MS = '900';
const ONE_MINUTE_TIMED_WRAP_OFFSET_MS = 65 * 1000;
const FORCE_BACKGROUND_AUDIT = process.env.FOCANA_E2E_BACKGROUND === '1';
const COMPACT_STATE_AUDIT_DIR = process.env.FOCANA_COMPACT_STATE_AUDIT_DIR
  ? path.resolve(process.env.FOCANA_COMPACT_STATE_AUDIT_DIR)
  : null;
const FOCUSED_CHECKIN_MESSAGES = [
  'Nice, keep going',
  'Good Job! 🍊',
  '🙂',
  'Great. You got this.',
  'You\'re doing good 👍🏾',
];

function buildExpiredTrialLicense(overrides = {}) {
  const now = Date.now();
  return {
    key: '',
    instanceId: '',
    status: 'unlicensed',
    activatedAt: null,
    lastValidatedAt: null,
    offlineGraceUntil: null,
    lastError: null,
    trialStartedAt: new Date(now - (31 * 24 * 60 * 60 * 1000)).toISOString(),
    trialEndsAt: new Date(now - (24 * 60 * 60 * 1000)).toISOString(),
    ...overrides,
  };
}

function buildSeedConfig(seedConfig = null) {
  return {
    userEmail: 'justin.franklin90@gmail.com',
    preferredName: 'Justin',
    emailPromptSkipped: true,
    ...(seedConfig || {}),
  };
}

function writeSeedConfig(storeDir, seedConfig = null) {
  fs.writeFileSync(
    path.join(storeDir, 'config.json'),
    JSON.stringify(buildSeedConfig(seedConfig), null, 2),
    'utf8'
  );
}

function createStoreDir(seedConfig = null) {
  const storeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'focana-e2e-'));
  writeSeedConfig(storeDir, seedConfig);
  return storeDir;
}

function removeStoreDir(storeDir) {
  fs.rmSync(storeDir, { recursive: true, force: true });
}

async function launchApp({
  seedConfig = null,
  background = true,
  waitForTaskInput = true,
  onPage = null,
  storeDir = null,
  extraEnv = null,
} = {}) {
  const effectiveStoreDir = storeDir || createStoreDir(seedConfig);
  const forceBackground = process.env.FOCANA_E2E_BACKGROUND === '1';
  if (storeDir && seedConfig) {
    writeSeedConfig(storeDir, seedConfig);
  }

  const electronApp = await electron.launch({
    cwd: APP_ROOT,
    args: ['.'],
    env: {
      ...process.env,
      FOCANA_E2E: '1',
      FOCANA_E2E_BACKGROUND: (forceBackground || background) ? '1' : '0',
      FOCANA_STORE_CWD: effectiveStoreDir,
      ELECTRON_DISABLE_SECURITY_WARNINGS: '1',
      ...(extraEnv || {}),
    },
  });

  let page = null;
  for (let attempt = 0; attempt < 40; attempt += 1) {
    page = electronApp.windows().find((win) => isMainAppWindow(win)) || null;
    if (page) break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  if (!page) {
    await electronApp.firstWindow();
    page = electronApp.windows().find((win) => isMainAppWindow(win)) || null;
  }
  if (!page) {
    throw new Error('Could not find the main app window.');
  }
  if (typeof onPage === 'function') {
    await onPage(page, electronApp);
  }
  if (waitForTaskInput) {
    await page.waitForSelector(TASK_INPUT_SELECTOR);
  }

  let didCleanup = false;
  return {
    electronApp,
    page,
    storeDir: effectiveStoreDir,
    async cleanup({ deleteStoreDir = !storeDir } = {}) {
      if (didCleanup) return;
      didCleanup = true;
      try {
        const appProcess = electronApp.process();
        let closeTimeoutId = null;
        const closedGracefully = await Promise.race([
          electronApp.close().then(() => true, () => false),
          new Promise((resolve) => {
            closeTimeoutId = setTimeout(() => resolve(false), 10000);
          }),
        ]);
        if (closeTimeoutId) clearTimeout(closeTimeoutId);

        if (!closedGracefully && appProcess && appProcess.exitCode === null) {
          appProcess.kill('SIGKILL');
          await Promise.race([
            new Promise((resolve) => appProcess.once('exit', resolve)),
            new Promise((resolve) => setTimeout(resolve, 2000)),
          ]);
        }
      } finally {
        if (deleteStoreDir) {
          removeStoreDir(effectiveStoreDir);
        }
      }
    },
  };
}

async function captureCompactStateScreenshot(page, fileName) {
  if (!COMPACT_STATE_AUDIT_DIR) return;
  fs.mkdirSync(COMPACT_STATE_AUDIT_DIR, { recursive: true });
  await page.screenshot({
    path: path.join(COMPACT_STATE_AUDIT_DIR, fileName),
    animations: 'disabled',
  });
}

async function installCompactEntryPaintObserver(page) {
  await page.evaluate(() => {
    window.__focanaCompactEntryPaintSamples = [];
    window.__focanaCompactEntryPaintObserver?.disconnect?.();

    const sample = (source) => {
      const container = document.querySelector('.app-container');
      if (!container) return;
      window.__focanaCompactEntryPaintSamples.push({
        source,
        mode: document.documentElement.getAttribute('data-window-mode'),
        width: window.innerWidth,
        height: window.innerHeight,
        transitioning: container.classList.contains('app-container--transitioning')
          || container.classList.contains('pill-mode--transitioning'),
        opacity: Number.parseFloat(window.getComputedStyle(container).opacity),
      });
    };

    const observer = new MutationObserver(() => sample('mutation'));
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-window-mode'],
      childList: true,
      subtree: true,
    });
    window.__focanaCompactEntryPaintObserver = observer;
    sample('installed');
  });
}

async function readUpdaterDebugState(page) {
  return page.evaluate(() => window.electronAPI.e2eGetUpdaterDebugState());
}

function captureRendererErrors(page, errors) {
  page.on('pageerror', (error) => {
    errors.push(`pageerror: ${error.message}`);
  });
  page.on('console', (message) => {
    if (message.type() === 'error') {
      errors.push(`console: ${message.text()}`);
    }
  });
}

async function triggerShortcutAction(electronApp, action) {
  await electronApp.evaluate(({ BrowserWindow }, incomingAction) => {
    const [win] = BrowserWindow.getAllWindows();
    if (!win) return;
    win.webContents.send('shortcut-triggered', incomingAction);
  }, action);
}

async function triggerCheckInYesShortcut(electronApp, payload = 'focused') {
  await electronApp.evaluate(({ BrowserWindow }, incomingPayload) => {
    const mainWindow = BrowserWindow.getAllWindows()
      .find((win) => !win.webContents.getURL().includes('floating-icon.html'));
    if (!mainWindow) return;
    mainWindow.webContents.send('scoped-checkin-shortcut', incomingPayload);
  }, payload);
}

async function readGlobalShortcutRegistrationState(electronApp) {
  return electronApp.evaluate(({ globalShortcut }) => ({
    keepForLater: globalShortcut.isRegistered('CommandOrControl+Shift+K'),
    checkInYes: globalShortcut.isRegistered('CommandOrControl+Shift+Y'),
    startPause: globalShortcut.isRegistered('CommandOrControl+Shift+S'),
    newTask: globalShortcut.isRegistered('CommandOrControl+N'),
    toggleCompact: globalShortcut.isRegistered('CommandOrControl+Shift+I'),
    completeTask: globalShortcut.isRegistered('CommandOrControl+Enter'),
    openParkingLotLegacy: globalShortcut.isRegistered('CommandOrControl+Shift+P'),
  }));
}

async function setE2EFrontmostApp(page, appInfo) {
  await page.evaluate((incomingAppInfo) => (
    window.electronAPI.e2eSetFrontmostApp(incomingAppInfo)
  ), appInfo);
}

async function readE2ELastActivatedApp(page) {
  return page.evaluate(() => window.electronAPI.e2eGetLastActivatedApp());
}

async function readE2ELastBringToFrontPayload(page) {
  return page.evaluate(() => window.electronAPI.e2eGetLastBringToFrontPayload());
}

async function readE2ELastExternalUrl(page) {
  return page.evaluate(() => window.electronAPI.e2eGetLastExternalUrl());
}

function parseTimerTextToSeconds(timerText) {
  if (typeof timerText !== 'string') return null;
  const hourMatch = timerText.match(/^(\d+):(\d{2}):(\d{2})$/);
  if (hourMatch) {
    const hours = Number(hourMatch[1]);
    const minutes = Number(hourMatch[2]);
    const seconds = Number(hourMatch[3]);
    if (!Number.isFinite(hours) || !Number.isFinite(minutes) || !Number.isFinite(seconds)) return null;
    return (hours * 3600) + (minutes * 60) + seconds;
  }

  const minuteMatch = timerText.match(/^(\d{2}):(\d{2})$/);
  if (!minuteMatch) return null;
  const minutes = Number(minuteMatch[1]);
  const seconds = Number(minuteMatch[2]);
  if (!Number.isFinite(minutes) || !Number.isFinite(seconds)) return null;
  return (minutes * 60) + seconds;
}

async function readDisplayedTimerSeconds(page) {
  const timerText = await page.evaluate(() => {
    const allText = Array.from(document.querySelectorAll('div, span'))
      .map((el) => (el.textContent || '').trim())
      .filter((text) => /^\d{2}:\d{2}$/.test(text) || /^\d+:\d{2}:\d{2}$/.test(text));
    return allText.length > 0 ? allText[0] : null;
  });

  return parseTimerTextToSeconds(timerText);
}

function isMainAppWindow(win) {
  const url = win.url();
  return url.includes('localhost:5173') || (url.includes('/index.html') && !url.includes('floating-icon.html'));
}

async function readMainWindowBounds(electronApp) {
  return electronApp.evaluate(({ BrowserWindow }) => {
    const main = BrowserWindow.getAllWindows().find((win) => !win.webContents.getURL().includes('floating-icon.html'));
    return main ? main.getBounds() : null;
  });
}

async function mainWindowMatchesAnchoredCompactPosition(electronApp, sourceBounds) {
  return electronApp.evaluate(({ BrowserWindow, screen }, payload) => {
    const main = BrowserWindow.getAllWindows().find((win) => !win.webContents.getURL().includes('floating-icon.html'));
    if (!main || !payload) return false;

    const currentBounds = main.getBounds();
    const display = screen.getDisplayMatching(payload);
    const candidateAreas = [display.workArea, display.bounds];
    const epsilon = 2;
    const right = payload.x + payload.width;
    const bottom = payload.y + payload.height;
    const leftArea = candidateAreas.find((area) => Math.abs(payload.x - area.x) <= epsilon);
    const rightArea = candidateAreas.find((area) => Math.abs(right - (area.x + area.width)) <= epsilon);
    const topArea = candidateAreas.find((area) => Math.abs(payload.y - area.y) <= epsilon);
    const bottomArea = candidateAreas.find((area) => Math.abs(bottom - (area.y + area.height)) <= epsilon);

    const expectedX = rightArea && !leftArea
      ? Math.round((rightArea.x + rightArea.width) - currentBounds.width)
      : leftArea && !rightArea
        ? Math.round(leftArea.x)
        : payload.x;
    const expectedY = bottomArea && !topArea
      ? Math.round((bottomArea.y + bottomArea.height) - currentBounds.height)
      : topArea && !bottomArea
        ? Math.round(topArea.y)
        : payload.y;

    return Math.abs(currentBounds.x - expectedX) <= epsilon
      && Math.abs(currentBounds.y - expectedY) <= epsilon;
  }, sourceBounds);
}

async function mainWindowMatchesFloatingRestorePosition(electronApp, floatingBounds) {
  return electronApp.evaluate(({ BrowserWindow, screen }, payload) => {
    const main = BrowserWindow.getAllWindows().find((win) => !win.webContents.getURL().includes('floating-icon.html'));
    if (!main || !payload) return false;

    const currentBounds = main.getBounds();
    const display = screen.getDisplayMatching(payload);
    const area = display.bounds;
    const expectedX = Math.max(area.x, Math.min(payload.x, area.x + area.width - currentBounds.width));
    const expectedY = Math.max(area.y, Math.min(payload.y, area.y + area.height - currentBounds.height));

    return Math.abs(currentBounds.x - expectedX) <= 2
      && Math.abs(currentBounds.y - expectedY) <= 2;
  }, floatingBounds);
}

async function readFloatingWindowBounds(electronApp) {
  return electronApp.evaluate(({ BrowserWindow }) => {
    const floating = BrowserWindow.getAllWindows().find((win) => win.webContents.getURL().includes('floating-icon.html'));
    return floating ? floating.getBounds() : null;
  });
}

async function floatingWindowMatchesNearestCorner(electronApp) {
  return electronApp.evaluate(({ BrowserWindow, screen }) => {
    const floating = BrowserWindow.getAllWindows().find((win) => win.webContents.getURL().includes('floating-icon.html'));
    const main = BrowserWindow.getAllWindows().find((win) => !win.webContents.getURL().includes('floating-icon.html'));
    if (!floating || !main) return false;

    const floatingBounds = floating.getBounds();
    const mainBounds = main.getBounds();
    const display = screen.getDisplayMatching(mainBounds);
    const workArea = display.workArea;
    const margin = 12;
    const sourceCenter = {
      x: mainBounds.x + (mainBounds.width / 2),
      y: mainBounds.y + (mainBounds.height / 2),
    };
    const candidates = [
      { x: workArea.x + margin, y: workArea.y + margin },
      { x: workArea.x + workArea.width - floatingBounds.width - margin, y: workArea.y + margin },
      { x: workArea.x + margin, y: workArea.y + workArea.height - floatingBounds.height - margin },
      { x: workArea.x + workArea.width - floatingBounds.width - margin, y: workArea.y + workArea.height - floatingBounds.height - margin },
    ];
    const nearest = candidates.reduce((closest, candidate) => {
      if (!closest) return candidate;
      const candidateCenter = {
        x: candidate.x + (floatingBounds.width / 2),
        y: candidate.y + (floatingBounds.height / 2),
      };
      const closestCenter = {
        x: closest.x + (floatingBounds.width / 2),
        y: closest.y + (floatingBounds.height / 2),
      };
      const candidateDistance = ((candidateCenter.x - sourceCenter.x) ** 2) + ((candidateCenter.y - sourceCenter.y) ** 2);
      const closestDistance = ((closestCenter.x - sourceCenter.x) ** 2) + ((closestCenter.y - sourceCenter.y) ** 2);
      return candidateDistance < closestDistance ? candidate : closest;
    }, null);

    return Math.abs(floatingBounds.x - nearest.x) <= 2
      && Math.abs(floatingBounds.y - nearest.y) <= 2;
  });
}

async function readWindowVisibilityState(electronApp) {
  return electronApp.evaluate(({ BrowserWindow }) => {
    const windows = BrowserWindow.getAllWindows();
    const main = windows.find((win) => !win.webContents.getURL().includes('floating-icon.html'));
    const floating = windows.find((win) => win.webContents.getURL().includes('floating-icon.html'));
    const mainOpacity = main && typeof main.getOpacity === 'function' ? main.getOpacity() : 1;
    return {
      mainVisible: Boolean(main && main.isVisible() && mainOpacity >= 0.99),
      floatingVisible: Boolean(floating && floating.isVisible()),
    };
  });
}

async function readWorkspaceVisibilityState(electronApp) {
  return electronApp.evaluate(({ BrowserWindow }) => {
    const windows = BrowserWindow.getAllWindows();
    const main = windows.find((win) => !win.webContents.getURL().includes('floating-icon.html'));
    const floating = windows.find((win) => win.webContents.getURL().includes('floating-icon.html'));
    return {
      mainVisibleOnAllWorkspaces: Boolean(main && main.isVisibleOnAllWorkspaces()),
      floatingVisibleOnAllWorkspaces: Boolean(floating && floating.isVisibleOnAllWorkspaces()),
    };
  });
}

async function installTimeOffsetControl(page) {
  await page.evaluate(() => {
    if (!window.__focanaE2ETimeControlInstalled) {
      window.__focanaE2EOriginalDateNow = Date.now.bind(Date);
      window.__focanaE2EOffsetMs = 0;
      Date.now = () => window.__focanaE2EOriginalDateNow() + (window.__focanaE2EOffsetMs || 0);
      window.__focanaE2ETimeControlInstalled = true;
      return;
    }

    window.__focanaE2EOffsetMs = 0;
  });
}

async function setTimeOffset(page, nextOffsetMs) {
  await page.evaluate((offsetMs) => {
    window.__focanaE2EOffsetMs = Number(offsetMs) || 0;
  }, nextOffsetMs);
}

async function waitForFloatingWindow(electronApp) {
  await expect.poll(() => {
    const windows = electronApp.windows();
    return windows.some((win) => win.url().includes('floating-icon.html'));
  }, { timeout: 7000 }).toBe(true);

  const floatingWindow = electronApp.windows().find((win) => win.url().includes('floating-icon.html'));
  expect(floatingWindow).toBeTruthy();
  return floatingWindow;
}

async function readFloatingPromptState(floatingWindow) {
  return floatingWindow.evaluate(() => ({
    mode: document.body?.dataset?.mode || null,
    stage: document.body?.dataset?.mode === 'prompt'
      ? (document.querySelector('.prompt-step.is-active')?.dataset?.stage || null)
      : null,
  }));
}

async function sendTrayThemeSelect(electronApp, nextTheme) {
  await electronApp.evaluate(({ BrowserWindow }, theme) => {
    const main = BrowserWindow.getAllWindows().find((win) => !win.webContents.getURL().includes('floating-icon.html'));
    main?.webContents.send('tray-theme-select', theme);
  }, nextTheme);
}

async function setAlwaysOnTopEnabled(page, enabled) {
  await page.evaluate(async (nextEnabled) => {
    await window.electronAPI.setAlwaysOnTop(nextEnabled);
  }, enabled);
}

async function setDndEnabled(electronApp, page, enabled) {
  await page.evaluate(async (nextEnabled) => {
    await window.electronAPI.storeSet('settings.doNotDisturbEnabled', nextEnabled);
    await window.electronAPI.storeSet('settings.doNotDisturbUntil', null);
  }, enabled);
  await electronApp.evaluate(({ BrowserWindow }, nextEnabled) => {
    const main = BrowserWindow.getAllWindows().find((win) => !win.webContents.getURL().includes('floating-icon.html'));
    main?.webContents.send('dnd-toggled', nextEnabled);
  }, enabled);
}

async function installFloatingPulseCounter(electronApp) {
  await electronApp.evaluate(({ BrowserWindow }) => {
    global.__focanaE2EFloatingPulseCount = 0;

    const floatingWindow = BrowserWindow.getAllWindows()
      .find((win) => win.webContents.getURL().includes('floating-icon.html'));

    if (!floatingWindow) {
      throw new Error('Floating window not found');
    }

    const webContents = floatingWindow.webContents;
    if (webContents.__focanaE2EPulsePatched) {
      return;
    }

    const originalSend = webContents.send.bind(webContents);
    webContents.send = (channel, ...args) => {
      if (channel === 'floating-icon-pulse') {
        global.__focanaE2EFloatingPulseCount = (global.__focanaE2EFloatingPulseCount || 0) + 1;
      }
      return originalSend(channel, ...args);
    };
    webContents.__focanaE2EPulsePatched = true;
  });
}

async function readFloatingPulseCount(electronApp) {
  return electronApp.evaluate(() => global.__focanaE2EFloatingPulseCount || 0);
}

async function readElapsedSecondsForSession(page, { mode, totalSeconds = null }) {
  const displayedSeconds = await readDisplayedTimerSeconds(page);
  if (!Number.isFinite(displayedSeconds)) {
    return null;
  }

  if (mode === 'timed') {
    return Math.max(0, (Number(totalSeconds) || 0) - displayedSeconds);
  }

  return displayedSeconds;
}

async function setElapsedSecondsForSession(page, targetElapsedSeconds, { mode, totalSeconds = null }) {
  const currentElapsedSeconds = await readElapsedSecondsForSession(page, { mode, totalSeconds });
  expect(currentElapsedSeconds).not.toBeNull();

  const currentOffsetMs = await page.evaluate(() => Number(window.__focanaE2EOffsetMs) || 0);
  const deltaSeconds = Number(targetElapsedSeconds) - Number(currentElapsedSeconds);
  await setTimeOffset(page, currentOffsetMs + (deltaSeconds * 1000));
}

async function readWindowMode(page) {
  return page.evaluate(() => document.documentElement.getAttribute('data-window-mode'));
}

async function readDisplayedTaskText(page) {
  const runningTask = page.locator(RUNNING_TASK_SELECTOR).first();
  if (await runningTask.isVisible().catch(() => false)) {
    return ((await runningTask.textContent().catch(() => '')) || '').trim();
  }

  const pillTask = page.locator(PILL_TASK_SELECTOR).first();
  if (await pillTask.isVisible().catch(() => false)) {
    return ((await pillTask.textContent().catch(() => '')) || '').trim();
  }

  const taskInput = page.locator(TASK_INPUT_SELECTOR).first();
  if (await taskInput.isVisible().catch(() => false)) {
    return ((await taskInput.inputValue().catch(() => '')) || '').trim();
  }

  return '';
}

async function setTextControlValue(page, locator, value, { maxLength = null } = {}) {
  const rawValue = String(value ?? '');
  const expectedValue = Number.isFinite(maxLength) ? rawValue.slice(0, maxLength) : rawValue;
  await expect(locator).toBeVisible();

  for (let attempt = 0; attempt < 3; attempt += 1) {
    await locator.click();
    await page.keyboard.press(SELECT_ALL_SHORTCUT);
    await page.keyboard.press('Backspace');
    await page.keyboard.insertText(rawValue);
    await page.waitForTimeout(25);
    if ((await locator.inputValue().catch(() => '')) === expectedValue) {
      return expectedValue;
    }
  }

  await locator.evaluate((input, nextValue) => {
    const proto = input instanceof window.HTMLTextAreaElement
      ? window.HTMLTextAreaElement.prototype
      : window.HTMLInputElement.prototype;
    const valueSetter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
    if (valueSetter) {
      valueSetter.call(input, nextValue);
    } else {
      input.value = nextValue;
    }
    input.dispatchEvent(new window.Event('input', { bubbles: true }));
    input.dispatchEvent(new window.Event('change', { bubbles: true }));
  }, expectedValue);
  await expect(locator).toHaveValue(expectedValue);
  return expectedValue;
}

async function setTaskComposerValue(page, taskName) {
  const taskInput = page.locator(TASK_INPUT_SELECTOR).first();
  return setTextControlValue(page, taskInput, taskName, { maxLength: TASK_INPUT_MAX_LENGTH });
}

async function startFreeflowSession(page, taskName) {
  await setTaskComposerValue(page, taskName);
  await page.locator(TASK_INPUT_SELECTOR).press('Enter');
  await page.getByRole('button', { name: 'Freeflow' }).click();
  await expect.poll(() => readWindowMode(page)).toBe('pill');
}

async function chooseTimedSessionLength(page, minutes) {
  const minutesInput = page.locator('.start-chooser__input').first();
  await expect(page.locator('.start-chooser').first()).toBeVisible();
  await expect(minutesInput).toBeVisible();
  await minutesInput.evaluate((input, value) => {
    const valueSetter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
    if (valueSetter) {
      valueSetter.call(input, value);
    } else {
      input.value = value;
    }
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
  }, String(minutes));
  await expect.poll(async () => page.locator('.start-chooser__input').first().inputValue()).toBe(String(minutes));
  await minutesInput.focus();
  await page.keyboard.press('Enter');
  await expect.poll(async () => {
    const mode = await readWindowMode(page);
    const chooserVisible = await page.locator('.start-chooser').first().isVisible().catch(() => false);
    return mode === 'pill' && !chooserVisible;
  }).toBe(true);
}

async function startTimedSession(page, taskName, minutes) {
  await setTaskComposerValue(page, taskName);
  await page.locator(TASK_INPUT_SELECTOR).press('Enter');
  await chooseTimedSessionLength(page, minutes);
}

async function setNumberInputValue(input, value) {
  await input.evaluate((element, nextValue) => {
    const valueSetter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
    if (valueSetter) {
      valueSetter.call(element, nextValue);
    } else {
      element.value = nextValue;
    }
    element.dispatchEvent(new Event('input', { bubbles: true }));
    element.dispatchEvent(new Event('change', { bubbles: true }));
  }, String(value));
}

async function startPomodoroSession(page, taskName, { workMinutes = 1, breakMinutes = 1 } = {}) {
  await setTaskComposerValue(page, taskName);
  await page.locator(TASK_INPUT_SELECTOR).press('Enter');
  await expect(page.locator('.start-chooser').first()).toBeVisible();
  await page.getByRole('button', { name: 'Custom' }).click();

  const workInput = page.getByLabel('Pomodoro work minutes');
  const breakInput = page.getByLabel('Pomodoro break minutes');
  await setNumberInputValue(workInput, workMinutes);
  await setNumberInputValue(breakInput, breakMinutes);
  await expect.poll(async () => workInput.inputValue()).toBe(String(workMinutes));
  await expect.poll(async () => breakInput.inputValue()).toBe(String(breakMinutes));

  await page.getByRole('button', { name: 'Start Pomodoro' }).click();
  await expect.poll(() => readWindowMode(page)).toBe('pill');
}

async function exitCompactMode(page) {
  await expect(page.locator('.pill')).toBeVisible();
  await expect.poll(async () => page.locator('.pill-mode--transitioning').count()).toBe(0);
  const pillBox = await page.locator('.pill').boundingBox();
  const pillHeight = pillBox?.height || 72;
  await page.locator('.pill').dblclick({
    position: {
      x: 12,
      y: Math.max(8, Math.min(pillHeight / 2, pillHeight - 8)),
    },
  });
  await expect.poll(() => readWindowMode(page)).toBe('full');
}

async function readAppRegion(locator) {
  return locator.evaluate((el) => {
    const styles = window.getComputedStyle(el);
    return styles.getPropertyValue('-webkit-app-region') || styles.webkitAppRegion || '';
  });
}

async function dismissSessionFeedbackIfPresent(page) {
  const feedbackThumb = page.getByTestId('post-session-feedback-down');
  if (await feedbackThumb.count()) {
    await feedbackThumb.click();
  }
}

async function fillSplitSessionNotes(page, {
  nextSteps = null,
  recap = null,
} = {}) {
  const notes = [nextSteps, recap]
    .map((value) => (typeof value === 'string' ? value.trim() : ''))
    .filter(Boolean);
  await page.locator('textarea[name="notes"]').fill(Array.from(new Set(notes)).join('\n\n'));
}

async function expectPostSessionPrompt(page, taskName = null, { surface = 'wrap' } = {}) {
  const isPause = surface === 'pause';
  await expect(page.getByRole('region', { name: isPause ? 'Paused Session' : 'Session Wrap' })).toBeVisible();
  await expect(page.getByTestId('post-session-eyebrow')).toHaveText(isPause ? /Paused session/i : /Session wrap/i);
  await expect(page.getByTestId('post-session-heading')).toHaveText(isPause ? "You're paused." : 'Nice work.');
  await expect(page.getByTestId('post-session-primary')).toBeVisible();
  await expect(page.getByTestId('post-session-break')).toBeVisible();
  await expect(page.getByTestId('post-session-new-task')).toBeVisible();
  await expect(page.getByTestId('post-session-done')).toBeVisible();
  if (taskName) {
    await expect(page.getByTestId('post-session-body')).toContainText(taskName);
  }
}

async function expectPauseSessionPrompt(page, taskName = null) {
  await expectPostSessionPrompt(page, taskName, { surface: 'pause' });
  await expect(page.getByTestId('post-session-dismiss')).toBeVisible();
  await expect(page.locator('.confetti-overlay')).toHaveCount(0);
}

async function openTimedSessionWrap(page, taskName, minutes = 1) {
  await installTimeOffsetControl(page);
  await startTimedSession(page, taskName, minutes);
  await setTimeOffset(page, (minutes * 60 * 1000) + 5000);
  await expectPostSessionPrompt(page, taskName);
}

async function continuePastFocusFactIfPresent(page) {
  const focusFact = page.getByTestId('focus-fact-card');
  const appeared = await focusFact.waitFor({ state: 'visible', timeout: 1200 })
    .then(() => true, () => false);
  if (!appeared) return false;
  await focusFact.getByRole('button', { name: 'Continue' }).click();
  await expect(focusFact).toHaveCount(0);
  return true;
}

async function expectWhatsNextPrompt(page) {
  await continuePastFocusFactIfPresent(page);
  await expect(page.locator(TASK_INPUT_SELECTOR)).toBeVisible();
  await expect(page.locator(TASK_INPUT_SELECTOR)).toHaveAttribute('placeholder', 'Where are we focusing next?');
  await expect(page.locator('.reentry-prompt')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Open To-Do', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Open Parking Lot', exact: true })).toBeVisible();
  await expectLocatorFullyInViewport(page.locator(TASK_INPUT_SELECTOR));
}

async function expectLocatorFullyInViewport(locator, { bottomPadding = 8 } = {}) {
  await expect.poll(async () => locator.evaluate((element, padding) => {
    const rect = element.getBoundingClientRect();
    return (
      rect.top >= 0
      && rect.left >= 0
      && rect.right <= window.innerWidth
      && rect.bottom <= window.innerHeight - padding
    );
  }, bottomPadding), { timeout: 7000 }).toBe(true);
}

async function installAttentionPulseObserver(page) {
  await page.evaluate(() => {
    window.__focanaE2EAttentionPulseHits = [];
    window.__focanaE2EAttentionPulseObserver?.disconnect?.();

    const pulseSelectors = [
      '.animate-pulse-gentle',
      '.animate-pulse-celebration',
      '.reentry-prompt--attention',
      '.task-composer--reentry-strong',
    ];
    const recordPulse = () => {
      const selector = pulseSelectors.find((candidate) => document.querySelector(candidate));
      if (!selector) return;
      window.__focanaE2EAttentionPulseHits.push({
        selector,
        at: Date.now(),
      });
    };

    const observer = new MutationObserver(recordPulse);
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['class'],
      subtree: true,
    });
    recordPulse();
    window.__focanaE2EAttentionPulseObserver = observer;
  });
}

async function readAttentionPulseHits(page) {
  return page.evaluate(() => window.__focanaE2EAttentionPulseHits || []);
}

async function seedPreviousSession(page, overrides = {}) {
  await page.evaluate(async (sessionOverride) => {
    const existing = await window.electronAPI.storeGet('sessions');
    const seedSession = {
      id: 'seed-session-1',
      task: 'seed session',
      durationMinutes: 18,
      mode: 'freeflow',
      completed: false,
      kept: true,
      notes: 'seed recap',
      recap: 'seed recap',
      nextSteps: 'seed next step',
      sessionFeedback: null,
      createdAt: new Date(Date.now() - 86400000).toISOString(),
      ...sessionOverride,
    };
    await window.electronAPI.storeSet('sessions', [seedSession, ...(Array.isArray(existing) ? existing : [])]);
  }, overrides);
}

async function expectCheckInToastMessage(page, allowedMessages) {
  const toast = page.locator('.toast-checkin').last();
  await expect(toast).toBeVisible();
  const text = (await toast.locator('p').textContent())?.trim();
  expect(allowedMessages).toContain(text);
}

test('first launch shows one-time name capture gate before app UI', async () => {
  const { page, cleanup } = await launchApp({
    seedConfig: {
      preferredName: '',
    },
    waitForTaskInput: false,
  });

  try {
    await expect(page.getByText(NAME_GATE_HEADING)).toBeVisible();
    await expect(page.locator(TASK_INPUT_SELECTOR)).toHaveCount(0);
    await expect(page.locator('button[aria-label="Open Settings"]')).toHaveCount(0);

    const continueBtn = page.getByRole('button', { name: 'Continue' });
    await expect(continueBtn).toBeDisabled();

    const nameInput = page.getByPlaceholder('Your name');
    await nameInput.fill('   ');
    await expect(continueBtn).toBeDisabled();

    await nameInput.fill('Ari');
    await expect(continueBtn).toBeEnabled();
    await nameInput.press('Enter');

    await expect(page.getByText(NAME_GATE_HEADING)).toHaveCount(0);
    await page.waitForSelector(TASK_INPUT_SELECTOR);

    const savedPreferredName = await page.evaluate(() => window.electronAPI.storeGet('preferredName'));
    expect(savedPreferredName).toBe('Ari');
  } finally {
    await cleanup();
  }
});

test('name capture gate cannot be skipped and remains until a name is provided', async () => {
  const { page, cleanup } = await launchApp({
    seedConfig: {
      preferredName: '',
    },
    waitForTaskInput: false,
  });

  try {
    await expect(page.getByText(NAME_GATE_HEADING)).toBeVisible();
    await expect(page.getByRole('button', { name: 'Skip' })).toHaveCount(0);
    await expect(page.locator(TASK_INPUT_SELECTOR)).toHaveCount(0);

    await page.reload();
    await expect(page.getByText(NAME_GATE_HEADING)).toBeVisible();
    await expect(page.locator(TASK_INPUT_SELECTOR)).toHaveCount(0);
  } finally {
    await cleanup();
  }
});

test('saved preferred name bypasses capture gate on launch', async () => {
  const { page, cleanup } = await launchApp({
    seedConfig: {
      preferredName: 'Existing User',
    },
  });

  try {
    await expect(page.getByText(NAME_GATE_HEADING)).toHaveCount(0);
    await expect(page.locator(TASK_INPUT_SELECTOR)).toBeVisible();
  } finally {
    await cleanup();
  }
});

test('fresh launch without persisted window state opens in the bottom-right work area', async () => {
  const { electronApp, cleanup } = await launchApp({
    background: false,
    seedConfig: {
      preferredName: 'Existing User',
    },
  });

  try {
    await expect.poll(async () => electronApp.evaluate(({ BrowserWindow, screen }) => {
      const main = BrowserWindow.getAllWindows().find((win) => !win.webContents.getURL().includes('floating-icon.html'));
      if (!main) return false;
      const bounds = main.getBounds();
      const workArea = screen.getDisplayMatching(bounds).workArea;
      const rightDelta = Math.abs((bounds.x + bounds.width) - (workArea.x + workArea.width));
      const bottomDelta = Math.abs((bounds.y + bounds.height) - (workArea.y + workArea.height));
      return rightDelta <= 2 && bottomDelta <= 2;
    }), { timeout: 7000 }).toBe(true);
  } finally {
    await cleanup();
  }
});

test('expired trial upgrade gate expands beyond the old 360px startup shell and opens checkout links', async () => {
  const { electronApp, page, cleanup } = await launchApp({
    seedConfig: {
      preferredName: '',
      license: buildExpiredTrialLicense(),
    },
    waitForTaskInput: false,
    extraEnv: {
      FOCANA_FORCE_LICENSE_GATE: '1',
    },
  });

  try {
    await expect(page.getByRole('heading', { name: 'Your free trial is complete' })).toBeVisible();
    await expect(page.getByText('After checkout, Lemon will email your Focana license key. Paste it here to unlock this Mac.')).toBeVisible();
    await expect.poll(async () => (await readMainWindowBounds(electronApp))?.height || 0, { timeout: 7000 })
      .toBeGreaterThan(360);

    await page.getByRole('button', { name: 'Start monthly - $10/mo' }).click();
    await expect.poll(() => readE2ELastExternalUrl(page)).toContain('enabled=1442573');

    await page.getByRole('button', { name: 'Buy lifetime - $79' }).click();
    await expect.poll(() => readE2ELastExternalUrl(page)).toContain('enabled=1611321');
  } finally {
    await cleanup();
  }
});

test('expired trial upgrade gate keeps its larger shell even when a running timer restores at startup', async () => {
  const restoredSessionStartedAt = new Date(Date.now() - (2 * 60 * 1000)).toISOString();
  const { electronApp, page, cleanup } = await launchApp({
    seedConfig: {
      preferredName: '',
      currentTask: {
        text: 'Restored startup task',
        contextNote: '',
      },
      timerState: {
        mode: 'freeflow',
        initialTime: 0,
        elapsedSeconds: 120,
        isRunning: true,
        timerVisible: true,
        sessionStartedAt: restoredSessionStartedAt,
        currentSessionId: 'restored-license-gate-session',
      },
      license: buildExpiredTrialLicense(),
    },
    waitForTaskInput: false,
    extraEnv: {
      FOCANA_FORCE_LICENSE_GATE: '1',
    },
  });

  try {
    await expect(page.getByRole('heading', { name: 'Your free trial is complete' })).toBeVisible();
    await expect.poll(async () => (await readMainWindowBounds(electronApp))?.height || 0, { timeout: 7000 })
      .toBeGreaterThan(360);

    await page.waitForTimeout(1200);

    await expect.poll(async () => (await readMainWindowBounds(electronApp))?.height || 0, { timeout: 3000 })
      .toBeGreaterThan(360);
  } finally {
    await cleanup();
  }
});

test('license activation flows into name capture and then into the app without bouncing back', async () => {
  const { page, cleanup } = await launchApp({
    seedConfig: {
      preferredName: '',
      license: buildExpiredTrialLicense(),
    },
    waitForTaskInput: false,
    extraEnv: {
      FOCANA_FORCE_LICENSE_GATE: '1',
    },
  });

  try {
    await expect(page.getByRole('heading', { name: 'Your free trial is complete' })).toBeVisible();
    await page.getByRole('button', { name: 'I have a license key' }).click();
    await page.getByPlaceholder('Paste your Focana license key').fill('password');
    await page.getByRole('button', { name: 'Activate license' }).click();

    await expect(page.getByText(NAME_GATE_HEADING)).toBeVisible();
    await page.getByPlaceholder('Your name').fill('Ari');
    await page.getByRole('button', { name: 'Continue' }).click();

    await expect(page.getByText(NAME_GATE_HEADING)).toHaveCount(0);
    await expect(page.getByRole('heading', { name: 'Your free trial is complete' })).toHaveCount(0);
    await page.waitForSelector(TASK_INPUT_SELECTOR);
  } finally {
    await cleanup();
  }
});

test('settings can update the preferred name and persist it', async () => {
  const { page, cleanup } = await launchApp({
    seedConfig: {
      preferredName: 'Ari',
    },
  });

  try {
    await page.getByRole('button', { name: 'Open Settings' }).click();
    const nameInput = page.getByLabel('What should Focana call you?');
    await nameInput.fill('Ari Franklin');
    await page.getByRole('button', { name: 'Save Settings' }).first().click();

    await expect.poll(async () => page.evaluate(() => window.electronAPI.storeGet('preferredName'))).toBe('Ari Franklin');
  } finally {
    await cleanup();
  }
});

test('theme is restored from electron-store and tray theme changes persist back to the store', async () => {
  const { electronApp, page, cleanup } = await launchApp({
    seedConfig: {
      settings: {
        theme: 'dark',
        themeManual: true,
      },
    },
  });

  try {
    await expect.poll(async () => page.evaluate(() => document.documentElement.getAttribute('data-theme'))).toBe('dark');

    await sendTrayThemeSelect(electronApp, 'light');

    await expect.poll(async () => page.evaluate(() => document.documentElement.getAttribute('data-theme'))).toBe('light');
    await expect.poll(async () => page.evaluate(() => window.electronAPI.storeGet('settings.theme'))).toBe('light');
    await expect.poll(async () => page.evaluate(() => window.electronAPI.storeGet('settings.themeManual'))).toBe(true);
  } finally {
    await cleanup();
  }
});

test('theme and always-on-top survive relaunch after tray and runtime changes', async () => {
  const storeDir = createStoreDir({
    settings: {
      theme: 'dark',
      themeManual: true,
      alwaysOnTop: true,
    },
  });

  let firstLaunch = null;
  let secondLaunch = null;

  try {
    firstLaunch = await launchApp({ background: false, storeDir });
    await expect.poll(async () => firstLaunch.page.evaluate(() => document.documentElement.getAttribute('data-theme'))).toBe('dark');
    await expect.poll(async () => firstLaunch.electronApp.evaluate(({ BrowserWindow }) => {
      const main = BrowserWindow.getAllWindows().find((win) => !win.webContents.getURL().includes('floating-icon.html'));
      return main ? main.isAlwaysOnTop() : null;
    })).toBe(FORCE_BACKGROUND_AUDIT ? false : true);

    await sendTrayThemeSelect(firstLaunch.electronApp, 'light');
    await setAlwaysOnTopEnabled(firstLaunch.page, false);

    await expect.poll(async () => firstLaunch.page.evaluate(() => window.electronAPI.storeGet('settings.theme'))).toBe('light');
    await expect.poll(async () => firstLaunch.page.evaluate(() => window.electronAPI.storeGet('settings.themeManual'))).toBe(true);
    await expect.poll(async () => firstLaunch.page.evaluate(() => window.electronAPI.storeGet('settings.alwaysOnTop'))).toBe(false);
    await firstLaunch.cleanup({ deleteStoreDir: false });
    firstLaunch = null;

    secondLaunch = await launchApp({ background: false, storeDir });
    await expect.poll(async () => secondLaunch.page.evaluate(() => document.documentElement.getAttribute('data-theme'))).toBe('light');
    await expect.poll(async () => secondLaunch.electronApp.evaluate(({ BrowserWindow }) => {
      const main = BrowserWindow.getAllWindows().find((win) => !win.webContents.getURL().includes('floating-icon.html'));
      return main ? main.isAlwaysOnTop() : null;
    })).toBe(false);
  } finally {
    if (secondLaunch) {
      await secondLaunch.cleanup({ deleteStoreDir: false });
    }
    if (firstLaunch) {
      await firstLaunch.cleanup({ deleteStoreDir: false });
    }
    removeStoreDir(storeDir);
  }
});

test('settings surfaces mocked update availability and install action', async () => {
  const { page, cleanup } = await launchApp({
    extraEnv: {
      FOCANA_E2E_UPDATER_SCENARIO: 'available',
      FOCANA_E2E_UPDATER_VERSION: '1.2.1',
    },
  });

  try {
    await expect(page.getByText('Update Ready')).toBeVisible();
    await expect(page.getByText('Focana 1.2.1 is downloaded and ready.')).toBeVisible();

    await page.getByRole('button', { name: 'Open Settings' }).click();

    await expect(page.getByText(`Current version ${APP_VERSION}. Update channel: latest.`)).toBeVisible();
    await expect(page.getByText('Focana 1.2.1 is ready to install.')).toBeVisible();

    await page.getByRole('button', { name: 'Restart to Update' }).last().click();

    await expect.poll(async () => {
      const state = await page.evaluate(() => window.electronAPI.getUpdateState());
      return state?.status || null;
    }).toBe('installing');
  } finally {
    await cleanup();
  }
});

test('downloaded update state survives a late updater error', async () => {
  const { page, cleanup } = await launchApp({
    extraEnv: {
      FOCANA_E2E_UPDATER_SCENARIO: 'available-then-error',
      FOCANA_E2E_UPDATER_VERSION: '1.2.2',
    },
  });

  try {
    await expect(page.getByText('Update Ready')).toBeVisible();

    await page.getByRole('button', { name: 'Open Settings' }).click();
    await expect(page.getByText('Focana 1.2.2 is ready to install.')).toBeVisible();
    await expect(page.getByRole('tabpanel').getByRole('button', { name: 'Restart to Update' })).toBeVisible();
    await expect(page.getByText('Could not check for updates.')).toHaveCount(0);
  } finally {
    await cleanup();
  }
});

test('settings explains when Focana is launched from a mounted DMG', async () => {
  const { page, cleanup } = await launchApp({
    extraEnv: {
      FOCANA_E2E_APP_PATH: '/Volumes/Focana 2.4.3/Focana.app/Contents/MacOS/Focana',
      FOCANA_E2E_UPDATER_SCENARIO: 'available',
    },
  });

  try {
    await page.getByRole('button', { name: 'Open Settings' }).click();
    await expect(page.getByText('Move Focana to Applications before updating.')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Check for Updates' })).toBeDisabled();
    await expect(page.getByText('Update Ready')).toHaveCount(0);
  } finally {
    await cleanup();
  }
});

test('manual update check reports when the app is already current', async () => {
  const { page, cleanup } = await launchApp({
    extraEnv: {
      FOCANA_E2E_UPDATER_SCENARIO: 'none',
      FOCANA_DISABLE_AUTO_UPDATES: '1',
    },
  });

  try {
    await page.getByRole('button', { name: 'Open Settings' }).click();
    await page.getByRole('button', { name: 'Check for Updates' }).click();

    await expect(page.getByText('You are up to date.')).toBeVisible();
  } finally {
    await cleanup();
  }
});

test('long-running app discovers an update on a restrained periodic check', async () => {
  const { page, cleanup } = await launchApp({
    extraEnv: {
      FOCANA_E2E_UPDATER_SCENARIO: 'available-after-first',
      FOCANA_E2E_UPDATER_VERSION: '2.4.12',
      FOCANA_UPDATE_STARTUP_DELAY_MS: '0',
      FOCANA_UPDATE_INTERVAL_MS: '120',
      FOCANA_UPDATE_MIN_INTERVAL_MS: '0',
    },
  });

  try {
    await expect.poll(async () => (await readUpdaterDebugState(page))?.checkInvocationCount, {
      timeout: 7000,
    }).toBeGreaterThanOrEqual(2);
    await expect.poll(async () => {
      const state = await page.evaluate(() => window.electronAPI.getUpdateState());
      return `${state?.status}:${state?.lastCheckSource}`;
    }).toBe('downloaded:periodic');
    await expect(page.getByText('Focana 2.4.12 is downloaded and ready.')).toBeVisible();
    await captureCompactStateScreenshot(page, 'update-ready-periodic-idle.png');
  } finally {
    await cleanup();
  }
});

test('activation and wake checks are rate-limited and never overlap', async () => {
  const { electronApp, page, cleanup } = await launchApp({
    extraEnv: {
      FOCANA_E2E_UPDATER_SCENARIO: 'none',
      FOCANA_UPDATE_STARTUP_DELAY_MS: '600000',
      FOCANA_UPDATE_INTERVAL_MS: '600000',
      FOCANA_UPDATE_MIN_INTERVAL_MS: '1000',
      FOCANA_E2E_UPDATER_CHECK_DELAY_MS: '120',
    },
  });

  try {
    await electronApp.evaluate(({ app }) => {
      app.emit('activate');
      app.emit('activate');
    });
    await expect.poll(async () => (await readUpdaterDebugState(page))?.checkInvocationCount).toBe(1);
    await expect.poll(async () => (await readUpdaterDebugState(page))?.checkInFlight).toBe(false);

    await electronApp.evaluate(({ powerMonitor }) => {
      powerMonitor.emit('resume');
    });
    await page.waitForTimeout(190);
    expect((await readUpdaterDebugState(page))?.checkInvocationCount).toBe(1);

    await page.waitForTimeout(900);
    await electronApp.evaluate(({ powerMonitor }) => {
      powerMonitor.emit('resume');
    });
    await expect.poll(async () => (await readUpdaterDebugState(page))?.checkInvocationCount).toBe(2);
    await expect.poll(async () => {
      const state = await page.evaluate(() => window.electronAPI.getUpdateState());
      return state?.lastCheckSource;
    }).toBe('wake');
  } finally {
    await cleanup();
  }
});

test('automatic update checks wait for an active focus session to pause', async () => {
  const rendererErrors = [];
  const { electronApp, page, cleanup } = await launchApp({
    onPage: (activePage) => captureRendererErrors(activePage, rendererErrors),
    extraEnv: {
      FOCANA_E2E_UPDATER_SCENARIO: 'available',
      FOCANA_E2E_UPDATER_VERSION: '2.4.12',
      FOCANA_UPDATE_STARTUP_DELAY_MS: '600000',
      FOCANA_UPDATE_INTERVAL_MS: '600000',
      FOCANA_UPDATE_MIN_INTERVAL_MS: '0',
    },
  });

  try {
    await startFreeflowSession(page, 'protect active focus from updates');
    await electronApp.evaluate(({ app, powerMonitor }) => {
      app.emit('activate');
      powerMonitor.emit('resume');
    });
    await page.waitForTimeout(400);

    const activeState = await readUpdaterDebugState(page);
    expect(activeState?.checkInvocationCount).toBe(0);
    expect(activeState?.deferredAutomaticSource).toBe('wake');
    await expect(page.getByText('Update Ready')).toHaveCount(0);

    await page.locator('.pill-timer-button').click();
    await page.locator('button[title="Pause"]').click();
    await expectPauseSessionPrompt(page, 'protect active focus from updates');
    await expect.poll(async () => {
      const state = await page.evaluate(() => window.electronAPI.getUpdateState());
      return `${state?.status}:${state?.lastCheckSource}`;
    }).toBe('downloaded:session-boundary');
    await expect(page.getByRole('region', { name: 'Paused Session' })).toBeVisible();
    expect(rendererErrors).toEqual([]);
  } finally {
    await cleanup();
  }
});

test('download-ready affordance waits for a natural stopping point and stays available', async () => {
  const rendererErrors = [];
  const { page, cleanup } = await launchApp({
    onPage: (activePage) => captureRendererErrors(activePage, rendererErrors),
    extraEnv: {
      FOCANA_E2E_UPDATER_SCENARIO: 'available',
      FOCANA_E2E_UPDATER_VERSION: '2.4.12',
      FOCANA_UPDATE_STARTUP_DELAY_MS: '600000',
      FOCANA_UPDATE_INTERVAL_MS: '600000',
    },
  });

  try {
    await startFreeflowSession(page, 'finish before restart');
    await page.evaluate(() => window.electronAPI.checkForAppUpdates());
    await expect.poll(async () => {
      const state = await page.evaluate(() => window.electronAPI.getUpdateState());
      return state?.status;
    }).toBe('downloaded');

    await exitCompactMode(page);
    await expect(page.getByText('Update Ready')).toHaveCount(0);
    await expect(page.locator(RUNNING_TASK_SELECTOR)).toContainText('finish before restart');

    await page.getByRole('button', { name: 'Complete Task' }).click();
    await page.getByRole('button', { name: 'Mark complete' }).click();
    await expectWhatsNextPrompt(page);
    await expect(page.getByText('Focana 2.4.12 is downloaded and ready.')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Restart to Update' })).toBeVisible();

    await page.getByRole('button', { name: 'Open Settings' }).click();
    await expect(page.getByRole('tabpanel').getByRole('button', { name: 'Restart to Update' })).toBeVisible();
    await page.getByRole('button', { name: 'Close' }).click();
    await expectWhatsNextPrompt(page);
    await expect(page.getByRole('button', { name: 'Restart to Update' })).toBeVisible();
    await captureCompactStateScreenshot(page, 'update-ready-post-completion.png');
    expect(rendererErrors).toEqual([]);
  } finally {
    await cleanup();
  }
});

test('launch at login defaults on and the settings toggle persists', async () => {
  const { page, cleanup } = await launchApp({ background: false });

  try {
    await expect.poll(async () => page.evaluate(() => window.electronAPI.getLaunchAtLogin())).toBe(true);

    await page.getByRole('button', { name: 'Open Settings' }).click();
    const launchAtLoginSwitch = page.getByText('Launch at login').locator('..').locator('..').getByRole('switch');
    await expect(launchAtLoginSwitch).toHaveAttribute('aria-checked', 'true');

    await launchAtLoginSwitch.click();
    await page.getByRole('button', { name: 'Save Settings' }).first().click();

    await expect.poll(async () => page.evaluate(() => window.electronAPI.getLaunchAtLogin())).toBe(false);
    await expect.poll(async () => page.evaluate(async () => {
      const settings = await window.electronAPI.storeGet('settings');
      return settings?.launchOnStartup;
    })).toBe(false);

    await page.getByRole('button', { name: 'Open Settings' }).click();
    const relaunchAtLoginSwitch = page.getByText('Launch at login').locator('..').locator('..').getByRole('switch');
    await expect(relaunchAtLoginSwitch).toHaveAttribute('aria-checked', 'false');

    await relaunchAtLoginSwitch.click();
    await page.getByRole('button', { name: 'Save Settings' }).first().click();

    await expect.poll(async () => page.evaluate(() => window.electronAPI.getLaunchAtLogin())).toBe(true);
    await expect.poll(async () => page.evaluate(async () => {
      const settings = await window.electronAPI.storeGet('settings');
      return settings?.launchOnStartup;
    })).toBe(true);
  } finally {
    await cleanup();
  }
});

test('manual launches keep the normal idle task shell instead of the login-first prompt', async () => {
  const { page, cleanup } = await launchApp({ background: false });

  try {
    await expect(page.getByRole('textbox', { name: 'What are we working on first?' })).toHaveCount(0);
    await expect(page.locator(TASK_INPUT_SELECTOR)).toBeVisible();
    await expect(page.getByRole('button', { name: 'Snooze' })).toHaveCount(0);
  } finally {
    await cleanup();
  }
});

test('manual launches with a saved task still keep the normal idle task shell', async () => {
  const { page, cleanup } = await launchApp({
    background: false,
    seedConfig: {
      sessions: [{
        id: 'manual-saved-session',
        task: 'manual-saved-task',
        durationMinutes: 12,
        mode: 'freeflow',
        completed: false,
        kept: true,
        notes: 'Saved context',
        recap: 'Saved context',
        nextSteps: 'Pick it up later',
        createdAt: new Date(Date.now() - 3600000).toISOString(),
      }],
    },
  });

  try {
    await expect(page.getByRole('heading', { name: 'Ready to resume?' })).toHaveCount(0);
    await expect(page.getByRole('heading', { name: "What's next?" })).toHaveCount(0);
    await expect(page.locator(TASK_INPUT_SELECTOR)).toBeVisible();
    await expect(page.locator(TASK_INPUT_SELECTOR)).toHaveAttribute('placeholder', 'Where are we focusing first?');
  } finally {
    await cleanup();
  }
});

test("login launch floats first, then opens What's next after the system-entry delay", async () => {
  const { electronApp, page, cleanup } = await launchApp({
    background: false,
    seedConfig: { userEmail: '' },
    waitForTaskInput: false,
    extraEnv: {
      FOCANA_E2E_LAUNCH_SOURCE: 'login',
      FOCANA_E2E_SYSTEM_ENTRY_DELAY_MS: SYSTEM_ENTRY_TEST_DELAY_MS,
    },
  });

  try {
    await expect.poll(async () => JSON.stringify(await readWindowVisibilityState(electronApp)), { timeout: 7000 })
      .toBe(JSON.stringify({ mainVisible: false, floatingVisible: true }));

    await expect.poll(async () => JSON.stringify(await readWindowVisibilityState(electronApp)), { timeout: 7000 })
      .toBe(JSON.stringify({ mainVisible: true, floatingVisible: false }));
    await expect(page.locator(TASK_INPUT_SELECTOR)).toHaveAttribute('placeholder', 'Where are we focusing first?');
    await expect(page.getByRole('button', { name: 'Freeflow' })).toHaveCount(0);
  } finally {
    await cleanup();
  }
});

test('login launch with a saved task opens Ready to resume after the system-entry delay', async () => {
  const { electronApp, page, cleanup } = await launchApp({
    background: false,
    waitForTaskInput: false,
    seedConfig: {
      sessions: [{
        id: 'login-saved-session',
        task: 'login-saved-task',
        durationMinutes: 18,
        mode: 'freeflow',
        completed: false,
        kept: true,
        notes: 'Login saved notes',
        recap: 'Login saved notes',
        nextSteps: 'Return to the login draft',
        createdAt: new Date(Date.now() - 3600000).toISOString(),
      }],
    },
    extraEnv: {
      FOCANA_E2E_LAUNCH_SOURCE: 'login',
      FOCANA_E2E_SYSTEM_ENTRY_DELAY_MS: SYSTEM_ENTRY_TEST_DELAY_MS,
    },
  });

  try {
    await expect(page.getByRole('heading', { name: 'Ready to resume?' })).toBeVisible();
    await expect(page.getByText('login-saved-task')).toBeVisible();
  } finally {
    await cleanup();
  }
});

test('resuming a saved planned task preserves subtasks and completion state', async () => {
  const savedTaskPlan = {
    version: 1,
    activeTaskId: 'saved-planned-task-main',
    items: [{
      id: 'saved-planned-task-main',
      title: 'resume-saved-plan',
      completed: false,
      completedAt: null,
      subtasks: [{
        id: 'saved-subtask-complete',
        title: 'Already handled',
        completed: true,
        completedAt: new Date(Date.now() - 30 * 60 * 1000).toISOString(),
      }, {
        id: 'saved-subtask-open',
        title: 'Pick up here',
        completed: false,
        completedAt: null,
      }],
    }],
  };

  const { page, cleanup } = await launchApp({
    background: false,
    waitForTaskInput: false,
    seedConfig: {
      sessions: [{
        id: 'saved-planned-session',
        task: 'resume-saved-plan',
        durationMinutes: 18,
        mode: 'freeflow',
        completed: false,
        kept: true,
        notes: 'Saved plan notes',
        recap: 'Saved plan notes',
        nextSteps: 'Pick up here',
        taskPlan: savedTaskPlan,
        createdAt: new Date(Date.now() - 3600000).toISOString(),
      }],
    },
    extraEnv: {
      FOCANA_E2E_LAUNCH_SOURCE: 'login',
      FOCANA_E2E_SYSTEM_ENTRY_DELAY_MS: SYSTEM_ENTRY_TEST_DELAY_MS,
    },
  });

  try {
    await expect(page.getByRole('heading', { name: 'Ready to resume?' })).toBeVisible();
    await page.getByRole('button', { name: 'Resume Previous Task' }).click();
    await page.getByRole('button', { name: 'Freeflow' }).click();

    await expect.poll(async () => page.evaluate(async () => {
      const currentTask = await window.electronAPI.storeGet('currentTask');
      const activeTask = currentTask?.taskPlan?.items?.find((item) => item.id === currentTask?.taskPlan?.activeTaskId) || null;
      return JSON.stringify({
        task: currentTask?.text || '',
        subtasks: (activeTask?.subtasks || []).map((subtask) => ({
          title: subtask.title,
          completed: subtask.completed === true,
        })),
      });
    }), { timeout: 7000 }).toBe(JSON.stringify({
      task: 'resume-saved-plan',
      subtasks: [
        { title: 'Already handled', completed: true },
        { title: 'Pick up here', completed: false },
      ],
    }));
  } finally {
    await cleanup();
  }
});

test('first-launch gates still win over login launch, and finishing them lands in the idle shell', async () => {
  const { page, cleanup } = await launchApp({
    background: false,
    waitForTaskInput: false,
    seedConfig: {
      preferredName: '',
    },
    extraEnv: {
      FOCANA_FORCE_LICENSE_GATE: '1',
      FOCANA_E2E_LAUNCH_SOURCE: 'login',
      FOCANA_E2E_SYSTEM_ENTRY_DELAY_MS: SYSTEM_ENTRY_TEST_DELAY_MS,
    },
  });

  try {
    await expect(page.getByText(NAME_GATE_HEADING)).toBeVisible();
    await expect(page.locator(TASK_INPUT_SELECTOR)).toHaveCount(0);

    await page.getByPlaceholder('Your name').fill('Ari');
    await page.getByRole('button', { name: 'Continue' }).click();

    await expect(page.getByText(NAME_GATE_HEADING)).toHaveCount(0);
    await expect(page.locator(TASK_INPUT_SELECTOR)).toBeVisible();
    await expect(page.locator(TASK_INPUT_SELECTOR)).toHaveAttribute('placeholder', 'Where are we focusing first?');
    await expect(page.getByRole('button', { name: 'Snooze' })).toHaveCount(0);
  } finally {
    await cleanup();
  }
});

test('restart launch with paused work opens Ready to resume immediately', async () => {
  const { page, cleanup } = await launchApp({
    background: false,
    waitForTaskInput: false,
    seedConfig: {
      currentTask: {
        text: 'restart-paused-task',
        recap: 'Paused context',
        nextSteps: 'Continue from the checklist',
      },
      timerState: {
        mode: 'freeflow',
        initialTime: 0,
        elapsedSeconds: 420,
        isRunning: false,
        timerVisible: true,
        currentSessionId: 'restart-paused-session',
      },
    },
    extraEnv: {
      FOCANA_E2E_LAUNCH_SOURCE: 'restart',
    },
  });

  try {
    await expect(page.getByRole('heading', { name: 'Ready to resume?' })).toBeVisible();
    await expect(page.getByText('restart-paused-task')).toBeVisible();
  } finally {
    await cleanup();
  }
});

test('restart launch with no task stays in the idle shell', async () => {
  const { page, cleanup } = await launchApp({
    background: false,
    extraEnv: {
      FOCANA_E2E_LAUNCH_SOURCE: 'restart',
    },
  });

  try {
    await expect(page.getByRole('heading', { name: 'Ready to resume?' })).toHaveCount(0);
    await expect(page.locator(TASK_INPUT_SELECTOR)).toBeVisible();
    await expect(page.locator(TASK_INPUT_SELECTOR)).toHaveAttribute('placeholder', 'Where are we focusing first?');
  } finally {
    await cleanup();
  }
});

test("wake plus login with nothing resumable floats first, then opens What's next", async () => {
  const { electronApp, page, cleanup } = await launchApp({
    background: true,
    waitForTaskInput: false,
    extraEnv: {
      FOCANA_E2E_SYSTEM_ENTRY_DELAY_MS: SYSTEM_ENTRY_TEST_DELAY_MS,
    },
  });

  try {
    await expect.poll(async () => JSON.stringify(await readWindowVisibilityState(electronApp)), { timeout: 7000 })
      .toBe(JSON.stringify({ mainVisible: false, floatingVisible: false }));
    await page.waitForTimeout(600);

    await electronApp.evaluate(({ powerMonitor }) => {
      powerMonitor.emit('suspend');
      powerMonitor.emit('resume');
    });

    await expect.poll(async () => JSON.stringify(await readWindowVisibilityState(electronApp)), { timeout: 7000 })
      .toBe(JSON.stringify({ mainVisible: false, floatingVisible: true }));

    await electronApp.evaluate(({ powerMonitor }) => {
      powerMonitor.emit('unlock-screen');
    });

    await expect.poll(async () => JSON.stringify(await readWindowVisibilityState(electronApp)), { timeout: 7000 })
      .toBe(JSON.stringify({ mainVisible: true, floatingVisible: false }));
    await expectWhatsNextPrompt(page);
  } finally {
    await cleanup();
  }
});

test("wake plus resume with nothing resumable floats first, then opens What's next", async () => {
  const { electronApp, page, cleanup } = await launchApp({
    background: true,
    waitForTaskInput: false,
    extraEnv: {
      FOCANA_E2E_SYSTEM_ENTRY_DELAY_MS: SYSTEM_ENTRY_TEST_DELAY_MS,
    },
  });

  try {
    await expect.poll(async () => JSON.stringify(await readWindowVisibilityState(electronApp)), { timeout: 7000 })
      .toBe(JSON.stringify({ mainVisible: false, floatingVisible: false }));
    await page.waitForTimeout(600);

    await electronApp.evaluate(({ powerMonitor }) => {
      powerMonitor.emit('suspend');
      powerMonitor.emit('resume');
    });

    await expect.poll(async () => JSON.stringify(await readWindowVisibilityState(electronApp)), { timeout: 7000 })
      .toBe(JSON.stringify({ mainVisible: false, floatingVisible: true }));

    await expect.poll(async () => JSON.stringify(await readWindowVisibilityState(electronApp)), { timeout: 7000 })
      .toBe(JSON.stringify({ mainVisible: true, floatingVisible: false }));
    await expectWhatsNextPrompt(page);
  } finally {
    await cleanup();
  }
});

test('wake default delay keeps the app floating past the old prompt-immediately window', async () => {
  const { electronApp, page, cleanup } = await launchApp({
    background: true,
    waitForTaskInput: false,
  });

  try {
    await expect.poll(async () => JSON.stringify(await readWindowVisibilityState(electronApp)), { timeout: 7000 })
      .toBe(JSON.stringify({ mainVisible: false, floatingVisible: false }));
    await page.waitForTimeout(600);

    await electronApp.evaluate(({ powerMonitor }) => {
      powerMonitor.emit('suspend');
      powerMonitor.emit('resume');
    });

    await expect.poll(async () => JSON.stringify(await readWindowVisibilityState(electronApp)), { timeout: 7000 })
      .toBe(JSON.stringify({ mainVisible: false, floatingVisible: true }));

    await page.waitForTimeout(4200);
    await expect.poll(async () => JSON.stringify(await readWindowVisibilityState(electronApp)), { timeout: 2000 })
      .toBe(JSON.stringify({ mainVisible: false, floatingVisible: true }));
    await expect(page.getByRole('heading', { name: "What's next?" })).toHaveCount(0);
  } finally {
    await cleanup();
  }
});

test('wake plus resume with an interrupted active session floats first, then opens Ready to resume', async () => {
  const { electronApp, page, cleanup } = await launchApp({
    background: false,
    extraEnv: {
      FOCANA_E2E_SYSTEM_ENTRY_DELAY_MS: SYSTEM_ENTRY_TEST_DELAY_MS,
    },
  });

  try {
    await startFreeflowSession(page, 'wake-resume-active-session');

    await electronApp.evaluate(({ powerMonitor }) => {
      powerMonitor.emit('suspend');
      powerMonitor.emit('resume');
    });

    await expect.poll(async () => JSON.stringify(await readWindowVisibilityState(electronApp)), { timeout: 7000 })
      .toBe(JSON.stringify({ mainVisible: false, floatingVisible: true }));

    await expect.poll(async () => JSON.stringify(await readWindowVisibilityState(electronApp)), { timeout: 7000 })
      .toBe(JSON.stringify({ mainVisible: true, floatingVisible: false }));
    await expect(page.getByRole('heading', { name: 'Ready to resume?' })).toBeVisible();
    await expect(page.getByRole('heading', { name: "What's next?" })).toHaveCount(0);
    await expect(page.getByText('wake-resume-active-session')).toBeVisible();
  } finally {
    await cleanup();
  }
});

test('wake reveal replaces an open Save and continue later notes panel with Ready to resume', async () => {
  const { electronApp, page, cleanup } = await launchApp({
    background: false,
    extraEnv: {
      FOCANA_E2E_SYSTEM_ENTRY_DELAY_MS: SYSTEM_ENTRY_TEST_DELAY_MS,
    },
  });

  try {
    await openTimedSessionWrap(page, 'wake-save-for-later-surface');
    await page.getByTestId('post-session-done').click();
    await expect(page.getByRole('heading', { name: 'Save and continue later' })).toBeVisible();

    await electronApp.evaluate(({ powerMonitor }) => {
      powerMonitor.emit('suspend');
      powerMonitor.emit('resume');
    });

    await expect.poll(async () => JSON.stringify(await readWindowVisibilityState(electronApp)), { timeout: 7000 })
      .toBe(JSON.stringify({ mainVisible: false, floatingVisible: true }));

    await expect.poll(async () => JSON.stringify(await readWindowVisibilityState(electronApp)), { timeout: 7000 })
      .toBe(JSON.stringify({ mainVisible: true, floatingVisible: false }));
    await expect(page.getByRole('heading', { name: 'Save and continue later' })).toHaveCount(0);
    await expect(page.getByRole('region', { name: 'Session Wrap' })).toHaveCount(0);
    await expect(page.getByRole('heading', { name: 'Ready to resume?' })).toBeVisible();
    await expect(page.getByText('wake-save-for-later-surface')).toBeVisible();
  } finally {
    await cleanup();
  }
});

test('wake resume start-new keeps the save-for-later draft stable through the re-entry cue loop', async () => {
  const { electronApp, page, cleanup } = await launchApp({
    background: false,
    extraEnv: {
      FOCANA_E2E_SYSTEM_ENTRY_DELAY_MS: SYSTEM_ENTRY_TEST_DELAY_MS,
    },
  });

  try {
    await installTimeOffsetControl(page);
    await startFreeflowSession(page, 'wake-start-new-draft');

    await electronApp.evaluate(({ powerMonitor }) => {
      powerMonitor.emit('suspend');
      powerMonitor.emit('resume');
    });

    await expect.poll(async () => JSON.stringify(await readWindowVisibilityState(electronApp)), { timeout: 7000 })
      .toBe(JSON.stringify({ mainVisible: false, floatingVisible: true }));

    await expect.poll(async () => JSON.stringify(await readWindowVisibilityState(electronApp)), { timeout: 7000 })
      .toBe(JSON.stringify({ mainVisible: true, floatingVisible: false }));
    await expect(page.getByRole('heading', { name: 'Ready to resume?' })).toBeVisible();

    const prompt = page.locator('.reentry-prompt').first();
    await page.getByRole('button', { name: 'Start Something New' }).click();
    await expect(page.getByText('Where did you leave off?')).toBeVisible();

    const notes = page.locator('textarea[name="notes"]');
    await setTextControlValue(page, notes, 'draft survives the reminder loop', { maxLength: 900 });
    await expect(notes).toHaveValue('draft survives the reminder loop');
    await expect(prompt).not.toHaveClass(/reentry-prompt--attention/);

    await setTimeOffset(page, (5 * 60 * 1000) + 35000);
    await page.waitForTimeout(1500);

    await expect(page.getByRole('heading', { name: 'Ready to resume?' })).toHaveCount(0);
    await expect(page.getByText('Where did you leave off?')).toBeVisible();
    await expect.poll(async () => (await notes.inputValue()).includes('draft survives the reminder loop')).toBe(true);
    await expect(prompt).not.toHaveClass(/reentry-prompt--attention/);
  } finally {
    await cleanup();
  }
});

test('wake plus resume with a saved resumable task keeps Ready to resume on repeated wake', async () => {
  const { electronApp, page, cleanup } = await launchApp({
    background: true,
    waitForTaskInput: false,
    seedConfig: {
      currentTask: {
        text: 'wake-resume-saved-task',
        recap: 'Resume notes',
        nextSteps: 'Re-open the draft',
      },
      timerState: {
        mode: 'freeflow',
        initialTime: 0,
        elapsedSeconds: 0,
        isRunning: false,
        timerVisible: false,
        currentSessionId: 'wake-resume-saved-session',
      },
      sessions: [{
        id: 'wake-resume-saved-session',
        task: 'wake-resume-saved-task',
        durationMinutes: 12,
        mode: 'freeflow',
        completed: false,
        kept: true,
        notes: 'Resume notes',
        recap: 'Resume notes',
        nextSteps: 'Re-open the draft',
        createdAt: new Date(Date.now() - 3600000).toISOString(),
      }],
    },
    extraEnv: {
      FOCANA_E2E_SYSTEM_ENTRY_DELAY_MS: SYSTEM_ENTRY_TEST_DELAY_MS,
    },
  });

  try {
    await expect.poll(async () => JSON.stringify(await readWindowVisibilityState(electronApp)), { timeout: 7000 })
      .toBe(JSON.stringify({ mainVisible: false, floatingVisible: false }));
    await page.waitForTimeout(600);

    await electronApp.evaluate(({ powerMonitor }) => {
      powerMonitor.emit('suspend');
      powerMonitor.emit('resume');
    });

    await expect.poll(async () => JSON.stringify(await readWindowVisibilityState(electronApp)), { timeout: 7000 })
      .toBe(JSON.stringify({ mainVisible: false, floatingVisible: true }));

    await expect.poll(async () => JSON.stringify(await readWindowVisibilityState(electronApp)), { timeout: 7000 })
      .toBe(JSON.stringify({ mainVisible: true, floatingVisible: false }));
    await expect(page.getByRole('heading', { name: 'Ready to resume?' })).toBeVisible();
    await expect(page.getByRole('heading', { name: "What's next?" })).toHaveCount(0);
    await expect(page.getByText('wake-resume-saved-task')).toBeVisible();
    await expect.poll(async () => page.evaluate(async () => {
      const settings = await window.electronAPI.storeGet('settings');
      return settings?.systemEntryPromptedSavedResumeSignatures || [];
    }), { timeout: 7000 }).toContain('session:wake-resume-saved-session');

    await page.getByRole('button', { name: 'Snooze' }).click();
    await page.getByRole('button', { name: '10 minutes' }).click();
    await expect.poll(async () => JSON.stringify(await readWindowVisibilityState(electronApp)), { timeout: 7000 })
      .toBe(JSON.stringify({ mainVisible: false, floatingVisible: true }));

    await electronApp.evaluate(({ powerMonitor }) => {
      powerMonitor.emit('suspend');
      powerMonitor.emit('resume');
    });

    await expect.poll(async () => JSON.stringify(await readWindowVisibilityState(electronApp)), { timeout: 7000 })
      .toBe(JSON.stringify({ mainVisible: true, floatingVisible: false }));
    await expect(page.getByRole('heading', { name: 'Ready to resume?' })).toBeVisible();
    await expect(page.getByRole('heading', { name: "What's next?" })).toHaveCount(0);
    await expect(page.getByText('wake-resume-saved-task')).toBeVisible();
  } finally {
    await cleanup();
  }
});

test('wake plus login with an interrupted active session floats first, then opens Ready to resume', async () => {
  const { electronApp, page, cleanup } = await launchApp({
    background: false,
    extraEnv: {
      FOCANA_E2E_SYSTEM_ENTRY_DELAY_MS: SYSTEM_ENTRY_TEST_DELAY_MS,
    },
  });

  try {
    await startFreeflowSession(page, 'wake-active-session');

    await electronApp.evaluate(({ powerMonitor }) => {
      powerMonitor.emit('suspend');
      powerMonitor.emit('resume');
    });

    await expect.poll(async () => JSON.stringify(await readWindowVisibilityState(electronApp)), { timeout: 7000 })
      .toBe(JSON.stringify({ mainVisible: false, floatingVisible: true }));

    await electronApp.evaluate(({ powerMonitor }) => {
      powerMonitor.emit('unlock-screen');
    });

    await expect.poll(async () => JSON.stringify(await readWindowVisibilityState(electronApp)), { timeout: 7000 })
      .toBe(JSON.stringify({ mainVisible: true, floatingVisible: false }));
    await expect(page.getByRole('heading', { name: 'Ready to resume?' })).toBeVisible();
    await expect(page.getByRole('heading', { name: "What's next?" })).toHaveCount(0);
    await expect(page.getByText('wake-active-session')).toBeVisible();
  } finally {
    await cleanup();
  }
});

test('wake plus login with a saved resumable task floats first, then opens Ready to resume', async () => {
  const { electronApp, page, cleanup } = await launchApp({
    background: true,
    waitForTaskInput: false,
    seedConfig: {
      currentTask: {
        text: 'wake-saved-resume',
        recap: 'Saved notes',
        nextSteps: 'Pick up the draft',
      },
      timerState: {
        mode: 'freeflow',
        initialTime: 0,
        elapsedSeconds: 0,
        isRunning: false,
        timerVisible: false,
        currentSessionId: 'wake-saved-session',
      },
      sessions: [{
        id: 'wake-saved-session',
        task: 'wake-saved-resume',
        durationMinutes: 18,
        mode: 'freeflow',
        completed: false,
        kept: true,
        notes: 'Saved notes',
        recap: 'Saved notes',
        nextSteps: 'Pick up the draft',
        createdAt: new Date(Date.now() - 3600000).toISOString(),
      }],
    },
    extraEnv: {
      FOCANA_E2E_SYSTEM_ENTRY_DELAY_MS: SYSTEM_ENTRY_TEST_DELAY_MS,
    },
  });

  try {
    await expect.poll(async () => JSON.stringify(await readWindowVisibilityState(electronApp)), { timeout: 7000 })
      .toBe(JSON.stringify({ mainVisible: false, floatingVisible: false }));
    await page.waitForTimeout(600);

    await electronApp.evaluate(({ powerMonitor }) => {
      powerMonitor.emit('suspend');
      powerMonitor.emit('resume');
      powerMonitor.emit('unlock-screen');
    });

    await expect.poll(async () => JSON.stringify(await readWindowVisibilityState(electronApp)), { timeout: 7000 })
      .toBe(JSON.stringify({ mainVisible: false, floatingVisible: true }));

    await expect.poll(async () => JSON.stringify(await readWindowVisibilityState(electronApp)), { timeout: 7000 })
      .toBe(JSON.stringify({ mainVisible: true, floatingVisible: false }));
    await expect(page.getByRole('heading', { name: 'Ready to resume?' })).toBeVisible();
    await expect(page.getByRole('heading', { name: "What's next?" })).toHaveCount(0);
    await expect(page.getByText('wake-saved-resume')).toBeVisible();
  } finally {
    await cleanup();
  }
});

test('quit confirmation appears on every explicit quit request and supports cancel', async () => {
  const { page, cleanup } = await launchApp({ background: false });

  try {
    await page.getByRole('button', { name: 'Open Settings' }).click();
    await page.getByRole('button', { name: 'Quit Focana' }).click();

    await expect(page.getByText('Quit Focana?')).toBeVisible();
    await expect(page.getByText('Quitting turns Focana off completely on this Mac. Minimize sends this window to Floating, and Hide removes Focana from view while keeping it running quietly in the background.')).toBeVisible();

    await page.getByRole('button', { name: 'Cancel' }).click();
    await expect(page.getByText('Quit Focana?')).toHaveCount(0);

    await page.getByRole('button', { name: 'Open Settings' }).click();
    await page.getByRole('button', { name: 'Quit Focana' }).click();
    await expect(page.getByText('Quit Focana?')).toBeVisible();

    await page.getByRole('button', { name: 'Quit' }).click();
    await expect.poll(() => page.isClosed(), { timeout: 7000 }).toBe(true);
  } finally {
    await cleanup({ deleteStoreDir: true });
  }
});

test('quit confirmation hide keeps the app resident with no visible windows', async () => {
  const { electronApp, page, cleanup } = await launchApp({ background: false });

  try {
    await page.getByRole('button', { name: 'Open Settings' }).click();
    await page.getByRole('button', { name: 'Quit Focana' }).click();
    await expect(page.getByText('Quit Focana?')).toBeVisible();

    await page.getByRole('button', { name: 'Hide' }).click();

    await expect.poll(async () => JSON.stringify(await readWindowVisibilityState(electronApp)), { timeout: 7000 })
      .toBe(JSON.stringify({ mainVisible: false, floatingVisible: false }));
    await expect.poll(() => page.isClosed(), { timeout: 7000 }).toBe(false);
  } finally {
    await cleanup();
  }
});

test('quit confirmation minimize sends the app to floating', async () => {
  const { electronApp, page, cleanup } = await launchApp({ background: false });

  try {
    await page.getByRole('button', { name: 'Open Settings' }).click();
    await page.getByRole('button', { name: 'Quit Focana' }).click();
    await expect(page.getByText('Quit Focana?')).toBeVisible();

    await page.getByRole('button', { name: 'Minimize', exact: true }).click();

    const floatingWindow = await waitForFloatingWindow(electronApp);
    await expect.poll(async () => JSON.stringify(await readWindowVisibilityState(electronApp)), { timeout: 7000 })
      .toBe(JSON.stringify({ mainVisible: false, floatingVisible: true }));
    await expect.poll(async () => JSON.stringify(await readFloatingPromptState(floatingWindow)), { timeout: 7000 })
      .toBe(JSON.stringify({ mode: 'icon', stage: null }));
  } finally {
    await cleanup();
  }
});

test('idle re-entry uses the same composer and a small floating reminder', async () => {
  const { electronApp, page, cleanup } = await launchApp({ background: false });
  try {
    await installTimeOffsetControl(page);
    await setTimeOffset(page, ONE_MINUTE_TIMED_WRAP_OFFSET_MS + 5 * 60 * 1000 + 2000);
    await expectWhatsNextPrompt(page);
    await expect.poll(async () => (await readMainWindowBounds(electronApp))?.height).toBeLessThan(400);
    await page.evaluate(() => window.electronAPI.enterFloatingMinimize());
    const floatingWindow = await waitForFloatingWindow(electronApp);
    await expect.poll(async () => JSON.stringify(await readFloatingPromptState(floatingWindow)), { timeout: 7000 })
      .toBe(JSON.stringify({ mode: 'prompt', stage: 'task-entry' }));
    await expect(floatingWindow.getByRole('button', { name: 'Open Focana' })).toBeVisible();
  } finally {
    await cleanup();
  }
});

test('manual startup shows the first-focus prompt copy', async () => {
  const { page, cleanup } = await launchApp();

  try {
    await expect(page.locator(TASK_INPUT_SELECTOR)).toHaveAttribute('placeholder', 'Where are we focusing first?');
  } finally {
    await cleanup();
  }
});

test('compact idle re-entry restores the normal composer', async () => {
  const { page, cleanup } = await launchApp({ background: false });
  try {
    await installTimeOffsetControl(page);
    await page.getByRole('button', { name: 'Enter Compact Mode' }).click();
    await expect.poll(() => readWindowMode(page)).toBe('pill');
    await setTimeOffset(page, ONE_MINUTE_TIMED_WRAP_OFFSET_MS + 5 * 60 * 1000 + 2000);
    await expect.poll(() => readWindowMode(page)).toBe('full');
    await expectWhatsNextPrompt(page);
  } finally {
    await cleanup();
  }
});

test('idle re-entry prompt can open To-Do and Parking Lot from the task-entry step', async () => {
  const { page, cleanup } = await launchApp({ background: false });

  try {
    await installTimeOffsetControl(page);
    await setTimeOffset(page, ONE_MINUTE_TIMED_WRAP_OFFSET_MS + (5 * 60 * 1000) + 2000);

    await expectWhatsNextPrompt(page);
    await page.getByRole('button', { name: 'Open To-Do', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'To-Do' })).toBeVisible();
    await page.locator('.dialog-close-btn').first().click();

    await expectWhatsNextPrompt(page);
    await page.getByRole('button', { name: 'Open Parking Lot', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Parking Lot' })).toBeVisible();
    await page.getByRole('button', { name: 'Close Parking Lot' }).click();

    await expectWhatsNextPrompt(page);
  } finally {
    await cleanup();
  }
});

test('the unified composer opens saved work and Parking Lot from navigation', async () => {
  const { page, cleanup } = await launchApp({
    seedConfig: {
      thoughts: [{ id: 'parked-1', text: 'Parked dashboard task', completed: false }],
      sessions: [{
        id: 'saved-1', task: 'Resume dashboard task', durationMinutes: 22,
        mode: 'freeflow', completed: false, kept: true, recap: 'Open source notes',
        createdAt: '2026-01-02T10:00:00.000Z',
      }],
    },
  });
  try {
    await page.getByRole('button', { name: 'Open To-Do', exact: true }).click();
    await expect(page.getByText('Resume dashboard task', { exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Preview Session Notes' }).click();
    await expect(page.getByText('Open source notes')).toBeVisible();
    await page.getByRole('button', { name: 'Cancel', exact: true }).click();
    await page.getByRole('button', { name: 'Close', exact: true }).last().click();
    await page.getByRole('button', { name: 'Open Parking Lot', exact: true }).click();
    await expect(page.getByText('Parked dashboard task', { exact: true })).toBeVisible();
  } finally {
    await cleanup();
  }
});

test('queued follow-ups appear in To-Do and require delete confirmation', async () => {
  const completedSession = {
    id: 'completed-parent', task: 'Prepare the quarterly report', completed: true,
    kept: true, durationMinutes: 10, createdAt: '2026-09-01T12:00:00.000Z',
    taskPlan: {
      version: 1, activeTaskId: 'parent',
      items: [
        { id: 'parent', title: 'Prepare the quarterly report', completed: true },
        { id: 'q1', title: 'Send the full project update with supporting documents', completed: false },
        { id: 'q2', title: 'Review tomorrow’s priorities', completed: false },
      ],
    },
  };
  const { electronApp, page, cleanup } = await launchApp({
    seedConfig: { settings: { theme: 'dark', themeManual: true }, sessions: [completedSession] },
  });
  try {
    await expect(page.locator(TASK_INPUT_SELECTOR)).toHaveAttribute('placeholder', 'Where are we focusing first?');
    await expectLocatorFullyInViewport(page.locator('#draft-project'));
    await captureCompactStateScreenshot(page, 'unified-first-dark.png');
    await installTimeOffsetControl(page);
    await setTimeOffset(page, ONE_MINUTE_TIMED_WRAP_OFFSET_MS + 5 * 60 * 1000 + 2000);
    await expectWhatsNextPrompt(page);
    await captureCompactStateScreenshot(page, 'unified-next-dark.png');
    await sendTrayThemeSelect(electronApp, 'light');
    await expect.poll(() => page.evaluate(() => document.documentElement.dataset.theme)).toBe('light');
    await captureCompactStateScreenshot(page, 'unified-next-light.png');
    await page.getByRole('button', { name: 'Open To-Do', exact: true }).click();
    const rows = page.getByTestId('todo-queued-task');
    await expect(rows).toHaveCount(2);
    await expect(rows.first()).toContainText('Send the full project update');
    await captureCompactStateScreenshot(page, 'unified-todo-queued.png');
    const deleteButton = rows.first().getByRole('button', { name: /Delete Send the full project update/ });
    await deleteButton.click();
    await expect(page.getByRole('heading', { name: 'Delete task?' })).toBeVisible();
    await page.getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect(rows).toHaveCount(2);
    await deleteButton.click();
    await page.getByRole('button', { name: 'Delete task', exact: true }).click();
    await expect(rows).toHaveCount(1);
    await expect.poll(async () => page.evaluate(async () => {
      const sessions = await window.electronAPI.storeGet('sessions');
      return sessions.find((item) => item.id === 'completed-parent')?.taskPlan.items.map((item) => item.id);
    })).toEqual(['parent', 'q2']);
    await rows.first().locator('.history-queued-task__start').click();
    await expect(page.locator(TASK_INPUT_SELECTOR)).toHaveValue('Review tomorrow’s priorities');
    await expect(page.getByRole('button', { name: 'Freeflow' })).toBeVisible();
  } finally {
    await cleanup();
  }
});

test('floating re-entry prompt requires explicit snooze selection for ten minute snooze', async () => {
  const { electronApp, page, cleanup } = await launchApp({ background: false });

  try {
    await installTimeOffsetControl(page);

    await page.getByRole('button', { name: 'Minimize to Floating' }).click();

    const floatingWindow = await waitForFloatingWindow(electronApp);
    await expect.poll(async () => JSON.stringify(await readWindowVisibilityState(electronApp)), { timeout: 10000 })
      .toBe(JSON.stringify({ mainVisible: false, floatingVisible: true }));

    await expect.poll(async () => JSON.stringify(await readFloatingPromptState(floatingWindow)), { timeout: 7000 })
      .toBe(JSON.stringify({ mode: 'icon', stage: null }));

    await setTimeOffset(page, (5 * 60 * 1000) + 5000);
    await expect.poll(async () => JSON.stringify(await readFloatingPromptState(floatingWindow)), { timeout: 10000 })
      .toBe(JSON.stringify({ mode: 'prompt', stage: 'task-entry' }));

    await floatingWindow.keyboard.press('Escape');
    await expect.poll(async () => JSON.stringify(await readFloatingPromptState(floatingWindow)), { timeout: 7000 })
      .toBe(JSON.stringify({ mode: 'prompt', stage: 'task-entry' }));

    await floatingWindow.mouse.click(8, 8);
    await expect.poll(async () => JSON.stringify(await readFloatingPromptState(floatingWindow)), { timeout: 7000 })
      .toBe(JSON.stringify({ mode: 'prompt', stage: 'task-entry' }));

    await floatingWindow.getByRole('button', { name: 'Snooze' }).click();
    await expect.poll(async () => JSON.stringify(await readFloatingPromptState(floatingWindow)), { timeout: 7000 })
      .toBe(JSON.stringify({ mode: 'prompt', stage: 'snooze-options' }));

    await floatingWindow.getByRole('button', { name: '10 minutes' }).click();
    await expect.poll(async () => JSON.stringify(await readFloatingPromptState(floatingWindow)), { timeout: 7000 })
      .toBe(JSON.stringify({ mode: 'icon', stage: null }));

    await setTimeOffset(page, 14 * 60 * 1000);
    await page.waitForTimeout(1200);
    await expect.poll(async () => JSON.stringify(await readFloatingPromptState(floatingWindow)), { timeout: 3000 })
      .toBe(JSON.stringify({ mode: 'icon', stage: null }));

    await setTimeOffset(page, (15 * 60 * 1000) + 3000);
    await expect.poll(async () => JSON.stringify(await readFloatingPromptState(floatingWindow)), { timeout: 7000 })
      .toBe(JSON.stringify({ mode: 'prompt', stage: 'task-entry' }));
  } finally {
    await cleanup();
  }
});

test('floating new-task reminder opens the unified composer', async () => {
  const { electronApp, page, cleanup } = await launchApp({ background: false });
  try {
    await installTimeOffsetControl(page);
    await page.getByRole('button', { name: 'Minimize to Floating' }).click();
    const floatingWindow = await waitForFloatingWindow(electronApp);
    await setTimeOffset(page, ONE_MINUTE_TIMED_WRAP_OFFSET_MS + 5 * 60 * 1000 + 2000);
    await expect.poll(async () => JSON.stringify(await readFloatingPromptState(floatingWindow)), { timeout: 7000 })
      .toBe(JSON.stringify({ mode: 'prompt', stage: 'task-entry' }));
    const openComposer = floatingWindow.getByRole('button', { name: 'Open Focana' });
    await expect(openComposer).toBeVisible();
    await expect(floatingWindow.locator('textarea')).toHaveCount(0);
    await captureCompactStateScreenshot(floatingWindow, 'unified-floating-reminder.png');
    await openComposer.click();
    await expect.poll(async () => JSON.stringify(await readWindowVisibilityState(electronApp)), { timeout: 7000 })
      .toBe(JSON.stringify({ mainVisible: true, floatingVisible: false }));
    await expectWhatsNextPrompt(page);
    await setTaskComposerValue(page, 'floating-reentry-start');
    await page.getByTestId('session-builder-quick-start').click();
    await expect.poll(() => readWindowMode(page)).toBe('pill');
    const timerState = await page.evaluate(() => window.electronAPI.storeGet('timerState'));
    expect(timerState.isRunning).toBe(true);
  } finally {
    await cleanup();
  }
});

test('save and continue later manual reopen stays in the idle shell until a system re-entry prompt is triggered', async () => {
  const { electronApp, page, cleanup } = await launchApp({ background: false });

  try {
    await openTimedSessionWrap(page, 'save-for-later-default-resume');
    await page.getByTestId('post-session-done').click();
    await expect(page.getByRole('heading', { name: 'Save and continue later' })).toBeVisible();
    await fillSplitSessionNotes(page, {
      nextSteps: 'pick this up tomorrow',
      recap: 'final QA pass still open',
    });
    await page.getByRole('button', { name: 'Save for later' }).click();

    await expect(page.getByTestId('focus-fact-card')).toBeVisible();
    await expect(page.getByTestId('focus-fact-card')).not.toContainText('save-for-later-default-resume');
    await page.getByTestId('focus-fact-card').getByRole('button', { name: 'Continue' }).click();

    await expect.poll(async () => JSON.stringify(await readWindowVisibilityState(electronApp)), { timeout: 7000 })
      .toBe(JSON.stringify({ mainVisible: false, floatingVisible: true }));

    await page.evaluate(() => {
      window.electronAPI.bringToFront?.();
    });

    await expect.poll(async () => JSON.stringify(await readWindowVisibilityState(electronApp)), { timeout: 7000 })
      .toBe(JSON.stringify({ mainVisible: true, floatingVisible: false }));
    await expect(page.getByRole('heading', { name: 'Ready to resume?' })).toHaveCount(0);
    await expect(page.locator(TASK_INPUT_SELECTOR)).toBeVisible();
    await expect(page.locator(TASK_INPUT_SELECTOR)).toHaveValue('save-for-later-default-resume');
  } finally {
    await cleanup();
  }
});

test('floating resumable re-entry comes back after save and continue later and start something new captures notes first', async () => {
  const { electronApp, page, cleanup } = await launchApp({ background: false });

  try {
    await openTimedSessionWrap(page, 'resume-choice-task');
    await page.getByTestId('post-session-done').click();
    await expect(page.getByRole('heading', { name: 'Save and continue later' })).toBeVisible();
    await page.getByRole('button', { name: 'Save for later' }).click();

    await continuePastFocusFactIfPresent(page);

    const floatingWindow = await waitForFloatingWindow(electronApp);
    await expect.poll(async () => JSON.stringify(await readWindowVisibilityState(electronApp)), { timeout: 7000 })
      .toBe(JSON.stringify({ mainVisible: false, floatingVisible: true }));
    await expect.poll(async () => page.evaluate(() => window.electronAPI.getFloatingMinimized()), { timeout: 7000, message: 'main window should already be minimized after Save and continue later' })
      .toBe(true);
    await page.waitForTimeout(1200);
    await setTimeOffset(page, ONE_MINUTE_TIMED_WRAP_OFFSET_MS + (5 * 60 * 1000) + 2000);
    await expect.poll(async () => JSON.stringify(await readFloatingPromptState(floatingWindow)), { timeout: 7000 })
      .toBe(JSON.stringify({ mode: 'prompt', stage: 'resume-choice' }));
    await expect(floatingWindow.locator('#prompt-resume-btn')).toBeVisible();
    await expect(floatingWindow.locator('#prompt-start-new-btn')).toBeVisible();
    const resumeBounds = await readFloatingWindowBounds(electronApp);
    expect(resumeBounds?.height).toBeGreaterThanOrEqual(276);

    await floatingWindow.locator('#prompt-resume-btn').click();
    await expect.poll(async () => JSON.stringify(await readFloatingPromptState(floatingWindow)), { timeout: 7000 })
      .toBe(JSON.stringify({ mode: 'prompt', stage: 'start-chooser' }));

    await floatingWindow.locator('#prompt-back-btn').click();
    await expect.poll(async () => JSON.stringify(await readFloatingPromptState(floatingWindow)), { timeout: 7000 })
      .toBe(JSON.stringify({ mode: 'prompt', stage: 'resume-choice' }));

    await floatingWindow.locator('#prompt-start-new-btn').click();
    await expect.poll(async () => JSON.stringify(await readWindowVisibilityState(electronApp)), { timeout: 7000 })
      .toBe(JSON.stringify({ mainVisible: true, floatingVisible: false }));
    await expect(page.getByRole('heading', { name: 'Save “resume-choice-task” for later' })).toBeVisible();
    await fillSplitSessionNotes(page, {
      nextSteps: 'restart with the handoff checklist',
      recap: 'latest notes captured from the floating resume prompt',
    });
    await page.getByRole('button', { name: 'Save and continue' }).click();
    await expectWhatsNextPrompt(page);
  } finally {
    await cleanup();
  }
});

test("resume save-for-later can mark complete with confetti and hand off directly into What's next", async () => {
  const { electronApp, page, cleanup } = await launchApp({ background: false });

  try {
    await openTimedSessionWrap(page, 'resume-mark-complete');
    await page.getByTestId('post-session-done').click();
    await expect(page.getByRole('heading', { name: 'Save and continue later' })).toBeVisible();
    await page.getByRole('button', { name: 'Save for later' }).click();

    await continuePastFocusFactIfPresent(page);

    await expect.poll(async () => JSON.stringify(await readWindowVisibilityState(electronApp)), { timeout: 7000 })
      .toBe(JSON.stringify({ mainVisible: false, floatingVisible: true }));
    const floatingWindow = await waitForFloatingWindow(electronApp);
    await setTimeOffset(page, ONE_MINUTE_TIMED_WRAP_OFFSET_MS + (5 * 60 * 1000) + 2000);
    await expect.poll(async () => JSON.stringify(await readFloatingPromptState(floatingWindow)), { timeout: 7000 })
      .toBe(JSON.stringify({ mode: 'prompt', stage: 'resume-choice' }));

    await floatingWindow.locator('#prompt-start-new-btn').click();
    await expect(page.getByRole('heading', { name: 'Save “resume-mark-complete” for later' })).toBeVisible();

    await fillSplitSessionNotes(page, {
      nextSteps: 'reopen the checklist and verify the last pass',
      recap: 'handoff notes captured before marking it complete',
    });
    await expect(page.getByTestId('reentry-mark-complete')).toBeVisible();
    await page.getByTestId('reentry-mark-complete').click();

    await expect(page.locator('.confetti-overlay')).toBeVisible();
    await expectWhatsNextPrompt(page);

    const savedSessions = await page.evaluate(() => window.electronAPI.storeGet('sessions'));
    const matchingSession = savedSessions.find((session) => session?.task === 'resume-mark-complete');
    expect(matchingSession).toBeTruthy();
    expect(matchingSession.completed).toBe(true);
    expect(matchingSession.nextSteps).toBe('');
    expect(matchingSession.recap).toBe('reopen the checklist and verify the last pass\n\nhandoff notes captured before marking it complete');
  } finally {
    await cleanup();
  }
});

test("marking a paused active task complete shows its queued tasks in What's next", async () => {
  const { page, cleanup } = await launchApp({ background: true });

  try {
    await setTaskComposerValue(page, 'resume-choice-task');
    await page.getByTestId('session-builder-add-next').click();
    await setTextControlValue(page, page.getByTestId('session-builder-next-input').nth(0), 'Send the project update');
    await page.getByTestId('session-builder-add-next').click();
    await setTextControlValue(page, page.getByTestId('session-builder-next-input').nth(1), 'Review tomorrow’s priorities');
    await page.locator(TASK_INPUT_SELECTOR).press('Enter');
    await page.getByRole('button', { name: 'Freeflow' }).click();
    await expect.poll(() => readWindowMode(page)).toBe('pill');
    await page.locator('.pill-timer-button').click();
    await page.locator('button[title="Pause"]').click();
    await expect.poll(() => readWindowMode(page), { timeout: 7000 }).toBe('full');
    await expectPauseSessionPrompt(page, 'resume-choice-task');

    await page.getByTestId('post-session-mark-complete').click();

    await expect(page.getByRole('region', { name: 'Session Wrap' })).toHaveCount(0);
    await expect.poll(() => readWindowMode(page), { timeout: 7000 }).toBe('full');
    await expectWhatsNextPrompt(page);
    await page.getByRole('button', { name: 'Open To-Do', exact: true }).click();
    const queuedTasks = page.getByTestId('todo-queued-task');
    await expect(queuedTasks).toHaveCount(2);
    await expect(queuedTasks.nth(0)).toContainText('Send the project update');
    await expect(queuedTasks.nth(1)).toContainText('Review tomorrow’s priorities');
    await expect(queuedTasks.nth(0)).toContainText('Up next');

    await queuedTasks.nth(0).locator('.history-queued-task__start').click();
    await expect(page.locator(REENTRY_TASK_INPUT_SELECTOR)).toHaveValue('Send the project update');
    await expect(page.getByRole('button', { name: 'Freeflow' })).toBeVisible();
  } finally {
    await cleanup();
  }
});

test("full-window completion shows one sourced Focus Fact before What's next", async () => {
  const rendererErrors = [];
  const { electronApp, page, cleanup } = await launchApp({
    background: true,
    onPage: (activePage) => captureRendererErrors(activePage, rendererErrors),
    extraEnv: {
      FOCANA_FOCUS_FACT_EMAIL_API_URL: 'http://127.0.0.1:9/focus-fact-email',
    },
  });

  try {
    await startFreeflowSession(page, 'full-complete-direct');
    await exitCompactMode(page);

    await page.getByRole('button', { name: 'Complete Task' }).click();
    await page.getByRole('button', { name: 'Mark complete' }).click();

    await expect(page.getByRole('region', { name: 'Session Wrap' })).toHaveCount(0);
    const focusFact = page.getByTestId('focus-fact-card');
    await expect(focusFact).toBeVisible();
    await expect(focusFact.locator('.focus-fact-card__eyebrow')).toHaveCount(0);
    await expectLocatorFullyInViewport(focusFact);
    await expect(focusFact).not.toContainText('full-complete-direct');
    await expect(focusFact.getByRole('button', { name: /Read .* in your browser/ })).toBeVisible();
    await captureCompactStateScreenshot(page, 'focus-fact-light.png');
    await focusFact.getByRole('button', { name: 'This Focus Fact was useful' }).click();
    const emailAction = page.getByTestId('focus-fact-email-action');
    await expect(emailAction).toBeVisible();
    await expect(focusFact.getByLabel('Email address')).toHaveCount(0);
    await expect(focusFact).toContainText('One article email only. This does not subscribe you to marketing.');
    await emailAction.click();
    await expect(focusFact.getByLabel('Email address')).toBeVisible();
    await focusFact.getByLabel('Email address').fill('reader@example.com');
    await emailAction.click();
    await expect(focusFact.getByRole('alert')).toHaveText('That email did not go through. You can try again.');
    await expect(emailAction).toBeEnabled();
    await expectLocatorFullyInViewport(emailAction);

    await focusFact.getByRole('button', { name: /Read .* in your browser/ }).click();
    const articleUrl = new URL(await readE2ELastExternalUrl(page));
    expect(articleUrl.origin).toBe('https://focana.app');
    expect(articleUrl.pathname).toBe('/blog/out-of-sight-out-of-mind-adhd');
    expect(articleUrl.searchParams.get('utm_source')).toBe('focana_desktop');
    expect(articleUrl.searchParams.get('utm_medium')).toBe('focus_fact');

    await sendTrayThemeSelect(electronApp, 'dark');
    await expect.poll(() => page.evaluate(() => document.documentElement.dataset.theme)).toBe('dark');
    await expect(focusFact).toBeVisible();
    await expectLocatorFullyInViewport(focusFact);
    await captureCompactStateScreenshot(page, 'focus-fact-dark.png');

    const focusFactsState = await page.evaluate(() => window.electronAPI.storeGet('focusFacts'));
    expect(focusFactsState.impressionDateKey).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(focusFactsState.reactions[focusFactsState.dailyFactId]).toBe('up');

    await focusFact.getByRole('button', { name: 'Continue' }).click();
    await expectWhatsNextPrompt(page);
    const savedSessions = await page.evaluate(() => window.electronAPI.storeGet('sessions'));
    const completedSession = savedSessions.find((session) => session?.task === 'full-complete-direct');
    expect(completedSession?.completed).toBe(true);
    expect(rendererErrors).toEqual([]);
  } finally {
    await cleanup();
  }
});

test("What's next waits before pulsing after direct completion", async () => {
  const { page, cleanup } = await launchApp({ background: false });

  try {
    await installTimeOffsetControl(page);
    await startFreeflowSession(page, 'whats-next-delayed-pulse');
    await exitCompactMode(page);
    await installAttentionPulseObserver(page);

    await page.getByRole('button', { name: 'Complete Task' }).click();
    await page.getByRole('button', { name: 'Mark complete' }).click();
    await expectWhatsNextPrompt(page);
    await page.waitForTimeout(900);
    expect(await readAttentionPulseHits(page)).toEqual([]);

    await setTimeOffset(page, (5 * 60 * 1000) + 1500);
    await expect.poll(async () => {
      const hits = await readAttentionPulseHits(page);
      return hits.some((hit) => (
        hit.selector === '.animate-pulse-gentle'
        || hit.selector === '.reentry-prompt--attention'
        || hit.selector === '.task-composer--reentry-strong'
      ));
    }, { timeout: 4000 }).toBe(true);
  } finally {
    await cleanup();
  }
});

test("compact complete button saves the task and opens What's next", async () => {
  const { page, cleanup } = await launchApp();

  try {
    await startFreeflowSession(page, 'compact-complete-direct');

    await page.locator('.pill-timer-button').click();
    await page.getByRole('button', { name: 'Complete task', exact: true }).click();
    await page.getByRole('button', { name: 'Mark complete' }).click();

    await expect.poll(() => readWindowMode(page), { timeout: 7000 }).toBe('full');
    await expect(page.getByRole('region', { name: 'Session Wrap' })).toHaveCount(0);
    await expectWhatsNextPrompt(page);
    const savedSessions = await page.evaluate(() => window.electronAPI.storeGet('sessions'));
    const completedSession = savedSessions.find((session) => session?.task === 'compact-complete-direct');
    expect(completedSession?.completed).toBe(true);
  } finally {
    await cleanup();
  }
});

test("complete shortcut saves the task and opens What's next", async () => {
  const { electronApp, page, cleanup } = await launchApp();

  try {
    await startFreeflowSession(page, 'shortcut-complete-direct');

    await triggerShortcutAction(electronApp, 'completeTask');

    await expect.poll(() => readWindowMode(page), { timeout: 7000 }).toBe('full');
    await expect(page.getByRole('region', { name: 'Session Wrap' })).toHaveCount(0);
    await expectWhatsNextPrompt(page);
    const savedSessions = await page.evaluate(() => window.electronAPI.storeGet('sessions'));
    const completedSession = savedSessions.find((session) => session?.task === 'shortcut-complete-direct');
    expect(completedSession?.completed).toBe(true);
  } finally {
    await cleanup();
  }
});

test('timed session expiry opens session wrap without an immediate pulse', async () => {
  const { page, cleanup } = await launchApp({ background: false });

  try {
    await installTimeOffsetControl(page);
    await startTimedSession(page, 'timeup-no-immediate-pulse', 1);
    await exitCompactMode(page);
    await installAttentionPulseObserver(page);

    await setTimeOffset(page, 65000);
    await expectPostSessionPrompt(page, 'timeup-no-immediate-pulse');
    await page.waitForTimeout(900);
    expect(await readAttentionPulseHits(page)).toEqual([]);
  } finally {
    await cleanup();
  }
});

test('pomodoro work expiry offers an optional break plan and waits on Ready to resume', async () => {
  const { electronApp, page, cleanup } = await launchApp({ background: false });

  try {
    await installTimeOffsetControl(page);
    await startPomodoroSession(page, 'pomodoro handoff', { workMinutes: 1, breakMinutes: 1 });
    await expect.poll(() => readWindowMode(page)).toBe('pill');
    const compactBoundsBeforeBreak = await readMainWindowBounds(electronApp);

    await setTimeOffset(page, 65000);
    await expect.poll(() => readWindowMode(page), { timeout: 7000 }).toBe('full');
    await expect(page.getByRole('heading', { name: 'Break time' })).toBeVisible();
    await expect(page.getByLabel('How are you going to break?')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Keep working' })).toBeVisible();
    await expect.poll(async () => (await readMainWindowBounds(electronApp))?.height || 0, { timeout: 7000 })
      .toBeLessThanOrEqual(330);

    await page.reload();
    await expect(page.getByRole('heading', { name: 'Break time' })).toBeVisible();
    await expect(page.getByLabel('How are you going to break?')).toBeVisible();
    await expect.poll(async () => (await readMainWindowBounds(electronApp))?.height || 0, { timeout: 7000 })
      .toBeLessThanOrEqual(330);

    const startBreakButton = page.getByRole('button', { name: 'Start break' });
    await expect(startBreakButton).toBeEnabled();
    await page.getByLabel('How are you going to break?').fill('Stretch and refill water');
    await startBreakButton.click();

    await expect(page.locator('.pomodoro-break-panel__timer')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Keep working' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Add break time' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Wrap up' })).toBeVisible();
    await expect.poll(async () => (await readMainWindowBounds(electronApp))?.height || 0, { timeout: 7000 })
      .toBeLessThanOrEqual(250);

    await installTimeOffsetControl(page);
    await setTimeOffset(page, 65000);
    await expect(page.getByRole('heading', { name: 'Ready to resume?' })).toBeVisible({ timeout: 7000 });
    await expect(page.getByText(/That's 1 minute on "pomodoro handoff"/)).toBeVisible();
    await expect(page.getByRole('button', { name: 'Keep working' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Add break time' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Wrap up' })).toBeVisible();
    await expect.poll(async () => (await readMainWindowBounds(electronApp))?.height || 0, { timeout: 7000 })
      .toBeLessThanOrEqual(250);

    await page.getByRole('button', { name: 'Keep working' }).click();
    await expect(page.getByRole('heading', { name: 'Ready to resume?' })).toHaveCount(0);
    await expect(page.locator('.start-chooser')).toBeVisible();

    const minutesInput = page.locator('.start-chooser__input').first();
    await setNumberInputValue(minutesInput, 5);
    await minutesInput.press('Enter');
    await expect.poll(async () => {
      const timerState = await page.evaluate(() => window.electronAPI.storeGet('timerState'));
      return timerState.mode === 'timed'
        && timerState.isRunning === true
        && timerState.seconds <= 300
        && timerState.seconds >= 295;
    }).toBe(true);
    await expect.poll(() => readWindowMode(page), { timeout: 7000 }).toBe('pill');
    const compactBoundsAfterResume = await readMainWindowBounds(electronApp);
    expect({ width: compactBoundsAfterResume?.width, height: compactBoundsAfterResume?.height })
      .toEqual({ width: compactBoundsBeforeBreak?.width, height: compactBoundsBeforeBreak?.height });
  } finally {
    await cleanup();
  }
});

test('timed session expiry opens session wrap and Enter from keep working restarts a timed session', async () => {
  const { page, cleanup } = await launchApp();

  try {
    await installTimeOffsetControl(page);
    await startTimedSession(page, 'timeup-audit', 1);

    await setTimeOffset(page, 65000);
    await expectPostSessionPrompt(page, 'timeup-audit');
    await expect(page.getByTestId('post-session-dismiss')).toHaveCount(0);
    await page.getByTestId('post-session-primary').click();
    await expect(page.getByRole('heading', { name: 'Keep working on timeup-audit.' })).toBeVisible();
    await expect(page.getByTestId('post-session-keep-working-minutes')).toHaveValue('1');
    await expect(page.getByRole('button', { name: 'Start timed session' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Freeflow' })).toBeVisible();
    await page.getByTestId('post-session-keep-working-minutes').fill('6');
    await page.getByTestId('post-session-keep-working-minutes').press('Enter');
    await expect.poll(() => readWindowMode(page)).toBe('pill');

    const keepGoingState = await page.evaluate(() => window.electronAPI.storeGet('timerState'));
    expect(keepGoingState.mode).toBe('timed');
    expect(keepGoingState.initialTime).toBe(360);
    expect(keepGoingState.isRunning).toBe(true);
    expect(keepGoingState.seconds).toBeGreaterThanOrEqual(359);
    expect(keepGoingState.seconds).toBeLessThanOrEqual(360);

    await expect.poll(async () => {
      const currentTaskSnapshot = await page.evaluate(() => window.electronAPI.storeGet('currentTask'));
      return JSON.stringify({
        text: currentTaskSnapshot?.text || '',
        recap: currentTaskSnapshot?.recap || '',
        nextSteps: currentTaskSnapshot?.nextSteps || '',
      });
    }).toBe(JSON.stringify({
      text: 'timeup-audit',
      recap: '',
      nextSteps: '',
    }));

    const currentTask = await page.evaluate(() => window.electronAPI.storeGet('currentTask'));
    expect(currentTask.text).toBe('timeup-audit');
    expect(currentTask.recap).toBe('');
    expect(currentTask.nextSteps).toBe('');

    const savedSessions = await page.evaluate(() => window.electronAPI.storeGet('sessions'));
    expect(savedSessions.some((session) => (
      session.task === 'timeup-audit'
      && session.durationMinutes === 1
      && session.completed === false
      && session.notes === ''
      && session.recap === ''
      && session.nextSteps === ''
    ))).toBe(true);
  } finally {
    await cleanup();
  }
});

test("timed session expiry mark complete opens What's next", async () => {
  const { page, cleanup } = await launchApp();

  try {
    await installTimeOffsetControl(page);
    await startTimedSession(page, 'timeup-mark-complete-next', 1);

    await setTimeOffset(page, 65000);
    await expectPostSessionPrompt(page, 'timeup-mark-complete-next');
    await page.getByTestId('post-session-mark-complete').click();

    await expectWhatsNextPrompt(page);
    const savedSessions = await page.evaluate(() => window.electronAPI.storeGet('sessions'));
    const matchingSession = savedSessions.find((session) => session?.task === 'timeup-mark-complete-next');
    expect(matchingSession?.completed).toBe(true);
  } finally {
    await cleanup();
  }
});

test('timed session expiry with next-up shows handoff choices and moves to next task after pickup note', async () => {
  const { page, cleanup } = await launchApp({ background: false });

  try {
    await installTimeOffsetControl(page);
    await setTaskComposerValue(page, 'Review onboarding copy');
    await page.getByTestId('session-builder-add-next').click();
    await setTextControlValue(page, page.getByTestId('session-builder-next-input').nth(0), 'Draft launch email');

    await page.locator(TASK_INPUT_SELECTOR).press('Enter');
    await chooseTimedSessionLength(page, 1);

    await setTimeOffset(page, 65000);
    await expect(page.getByRole('region', { name: 'Session Wrap' })).toBeVisible();
    await expect(page.getByRole('heading', { name: "What's next?" })).toHaveCount(0);
    await expect(page.getByTestId('post-session-body')).toContainText('Review onboarding copy');
    await expect(page.getByTestId('post-session-primary')).toContainText('Continue current task');
    await expect(page.getByTestId('post-session-move-next')).toContainText('Move onto Draft launch email');
    await expect(page.getByTestId('post-session-done')).toContainText('Done for now');
    await expect(page.getByTestId('post-session-break')).toHaveCount(0);
    await expect(page.getByTestId('post-session-new-task')).toHaveCount(0);
    await expect(page.getByTestId('post-session-mark-complete')).toHaveCount(0);

    await page.getByTestId('post-session-move-next').click();
    await expect(page.getByRole('heading', { name: 'Leave a pickup note' })).toBeVisible();
    await expect(page.getByText('Where did you leave off?')).toBeVisible();
    await page.locator('textarea[name="notes"]').fill('Left off after reviewing the first pass.');
    await page.getByRole('button', { name: 'Move onto Draft launch email' }).click();

    await expect(page.locator(TASK_INPUT_SELECTOR)).toHaveValue('Draft launch email');
    await expect(page.locator('.start-chooser')).toBeVisible();

    await expect.poll(async () => page.evaluate(async () => {
      const [currentTask, sessions] = await Promise.all([
        window.electronAPI.storeGet('currentTask'),
        window.electronAPI.storeGet('sessions'),
      ]);
      const savedSession = (sessions || []).find((session) => session?.task === 'Review onboarding copy');
      const plan = currentTask?.taskPlan || {};
      const active = Array.isArray(plan.items) ? plan.items.find((item) => item.id === plan.activeTaskId) : null;
      return JSON.stringify({
        currentTask: currentTask?.text || '',
        activeTitle: active?.title || '',
        savedCompleted: savedSession?.completed,
        savedKept: savedSession?.kept,
        savedRecap: savedSession?.recap || savedSession?.notes || '',
      });
    })).toBe(JSON.stringify({
      currentTask: 'Draft launch email',
      activeTitle: 'Draft launch email',
      savedCompleted: false,
      savedKept: true,
      savedRecap: 'Left off after reviewing the first pass.',
    }));
  } finally {
    await cleanup();
  }
});

test('timed session expiry with next-up asks for pickup note before done for now', async () => {
  const { page, cleanup } = await launchApp({ background: false });

  try {
    await installTimeOffsetControl(page);
    await setTaskComposerValue(page, 'Map interview themes');
    await page.getByTestId('session-builder-add-next').click();
    await setTextControlValue(page, page.getByTestId('session-builder-next-input').nth(0), 'Write synthesis notes');

    await page.locator(TASK_INPUT_SELECTOR).press('Enter');
    await chooseTimedSessionLength(page, 1);

    await setTimeOffset(page, 65000);
    await expect(page.getByRole('region', { name: 'Session Wrap' })).toBeVisible();
    await page.getByTestId('post-session-done').click();
    await expect(page.getByRole('heading', { name: 'Leave a pickup note' })).toBeVisible();
    await expect(page.getByText('Where did you leave off?')).toBeVisible();
    await page.locator('textarea[name="notes"]').fill('Stopped at the second theme cluster.');
    const doneForNowButton = page.getByRole('button', { name: 'Done for now' });
    await expect(doneForNowButton).toBeVisible();
    await expect(doneForNowButton).toBeEnabled();
    await doneForNowButton.click();

    await expect(page.getByTestId('focus-fact-card')).toBeVisible();
    await page.getByTestId('focus-fact-card').getByRole('button', { name: 'Continue' }).click();

    await expect.poll(async () => page.evaluate(async () => {
      const sessions = await window.electronAPI.storeGet('sessions');
      const savedSession = (sessions || []).find((session) => session?.task === 'Map interview themes');
      return JSON.stringify({
        savedCompleted: savedSession?.completed,
        savedKept: savedSession?.kept,
        savedRecap: savedSession?.recap || savedSession?.notes || '',
      });
    })).toBe(JSON.stringify({
      savedCompleted: false,
      savedKept: true,
      savedRecap: 'Stopped at the second theme cluster.',
    }));
  } finally {
    await cleanup();
  }
});

test('timed session expiry can switch into freeflow and restart freeflow check-ins from session wrap', async () => {
  const { page, cleanup } = await launchApp({
    seedConfig: {
      settings: {
        checkInEnabled: true,
        checkInIntervalFreeflow: 1,
      },
    },
  });

  try {
    await installTimeOffsetControl(page);
    await startTimedSession(page, 'timeup-freeflow-handoff', 1);

    await setTimeOffset(page, 65000);
    await expectPostSessionPrompt(page, 'timeup-freeflow-handoff');
    await page.getByTestId('post-session-primary').click();
    await page.getByRole('button', { name: 'Freeflow' }).click();

    await expect.poll(() => readWindowMode(page)).toBe('pill');

    const freeflowState = await page.evaluate(() => window.electronAPI.storeGet('timerState'));
    expect(freeflowState.mode).toBe('freeflow');
    expect(freeflowState.initialTime).toBe(0);
    expect(freeflowState.isRunning).toBe(true);
    expect(freeflowState.seconds).toBeGreaterThanOrEqual(0);
    expect(freeflowState.seconds).toBeLessThanOrEqual(1);

    await setTimeOffset(page, 126000);
    await expect(page.getByText('Still focused on')).toBeVisible();
    await expect(page.getByText('timeup-freeflow-handoff?')).toBeVisible();
  } finally {
    await cleanup();
  }
});

test('timed session expiry keep working stays in the full window when the session expired outside compact mode', async () => {
  const { electronApp, page, cleanup } = await launchApp({ background: false });

  try {
    await installTimeOffsetControl(page);
    await startTimedSession(page, 'timeup-full-window', 1);
    await exitCompactMode(page);

    const boundsBeforeExpire = await readMainWindowBounds(electronApp);
    expect(boundsBeforeExpire).toBeTruthy();

    await setTimeOffset(page, 65000);
    await expectPostSessionPrompt(page, 'timeup-full-window');
    await page.getByTestId('post-session-primary').click();
    await page.getByTestId('post-session-keep-working-minutes').fill('6');
    await page.getByRole('button', { name: 'Start timed session' }).click();

    await expect.poll(() => readWindowMode(page), { timeout: 7000 }).toBe('full');
    await expect.poll(async () => {
      const bounds = await readMainWindowBounds(electronApp);
      return bounds?.height || 0;
    }, { timeout: 7000 }).toBeGreaterThanOrEqual(160);

    await expect.poll(async () => page.evaluate(async () => {
      const timerState = await window.electronAPI.storeGet('timerState');
      return {
        isRunning: Boolean(timerState?.isRunning),
        initialTime: Number(timerState?.initialTime) || 0,
      };
    }), { timeout: 7000 }).toEqual({
      isRunning: true,
      initialTime: 360,
    });
  } finally {
    await cleanup();
  }
});

test('timed floating check-in restores a compact-started session into the compact prompt', async () => {
  const { electronApp, page, cleanup } = await launchApp({
    background: false,
    seedConfig: {
      settings: {
        checkInEnabled: true,
      },
    },
  });

  try {
    await installTimeOffsetControl(page);
    await startTimedSession(page, 'timed-floating-compact-origin', 1);

    await page.evaluate(() => {
      window.electronAPI.toggleFloatingMinimize();
    });

    await expect.poll(async () => JSON.stringify(await readWindowVisibilityState(electronApp)), { timeout: 7000 })
      .toBe(JSON.stringify({ mainVisible: false, floatingVisible: true }));

    await setTimeOffset(page, 25000);

    await expect.poll(() => readWindowMode(page), { timeout: 7000 }).toBe('pill');
    await expect.poll(async () => JSON.stringify(await readWindowVisibilityState(electronApp)), { timeout: 7000 })
      .toBe(JSON.stringify({ mainVisible: true, floatingVisible: false }));
    await expect(page.locator('.checkin-popup-compact')).toBeVisible();
    await expect(page.getByText('Still focused on')).toBeVisible();
    await expect(page.getByText('timed-floating-compact-origin?')).toBeVisible();

    await page.getByRole('button', { name: 'Yes' }).click();

    await expect(page.locator('.checkin-popup-compact')).toHaveCount(0);
    await expectCheckInToastMessage(page, FOCUSED_CHECKIN_MESSAGES);
    await expect(page.locator('.pill-success-cue--active')).toBeVisible();
    await expect.poll(async () => JSON.stringify(await readWindowVisibilityState(electronApp)), { timeout: 7000 })
      .toBe(JSON.stringify({ mainVisible: true, floatingVisible: false }));

    await expect.poll(async () => JSON.stringify(await readWindowVisibilityState(electronApp)), { timeout: 7000 })
      .toBe(JSON.stringify({ mainVisible: false, floatingVisible: true }));
  } finally {
    await cleanup();
  }
});

test('timed session expiry keep working freeflow returns to floating minimize when the session expired from floating mode', async () => {
  const { electronApp, page, cleanup } = await launchApp({
    background: false,
    seedConfig: {
      settings: {
        checkInEnabled: true,
        checkInIntervalFreeflow: 1,
      },
    },
  });

  try {
    await installTimeOffsetControl(page);
    await startTimedSession(page, 'timeup-floating-freeflow', 1);

    await page.evaluate(() => {
      window.electronAPI.toggleFloatingMinimize();
    });

    await expect.poll(async () => {
      const visibility = await readWindowVisibilityState(electronApp);
      return visibility.floatingVisible;
    }, { timeout: 7000 }).toBe(true);

    await setTimeOffset(page, 65000);

    await expect.poll(async () => {
      const visibility = await readWindowVisibilityState(electronApp);
      return visibility.mainVisible;
    }, { timeout: 7000 }).toBe(true);
    await expectPostSessionPrompt(page, 'timeup-floating-freeflow');
    await page.getByTestId('post-session-primary').click();
    await page.getByRole('button', { name: 'Freeflow' }).click();

    await expect.poll(async () => {
      const visibility = await readWindowVisibilityState(electronApp);
      return visibility.floatingVisible;
    }, { timeout: 7000 }).toBe(true);
    await expect.poll(async () => {
      const visibility = await readWindowVisibilityState(electronApp);
      return visibility.mainVisible;
    }, { timeout: 7000 }).toBe(false);

    const resumedState = await page.evaluate(() => window.electronAPI.storeGet('timerState'));
    expect(resumedState.mode).toBe('freeflow');
    expect(resumedState.isRunning).toBe(true);
    expect(resumedState.initialTime).toBe(0);
  } finally {
    await cleanup();
  }
});

test('timed session expiry opens session wrap without feedback on session 1', async () => {
  const { page, cleanup } = await launchApp();

  try {
    await installTimeOffsetControl(page);
    await startTimedSession(page, 'feedback-auto-advance', 1);

    await setTimeOffset(page, 65000);
    await expectPostSessionPrompt(page, 'feedback-auto-advance');
    await expect(page.getByTestId('post-session-feedback-row')).toHaveCount(0);
  } finally {
    await cleanup();
  }
});

test('selecting session feedback saves it on session 2+ and leaves a dimmed confirmation', async () => {
  const { page, cleanup } = await launchApp();

  try {
    await seedPreviousSession(page);
    await installTimeOffsetControl(page);
    await startTimedSession(page, 'feedback-select', 1);

    await setTimeOffset(page, 65000);
    await expectPostSessionPrompt(page, 'feedback-select');
    await expect(page.getByTestId('post-session-feedback-row')).toBeVisible({ timeout: 3000 });

    await page.getByTestId('post-session-feedback-up').click();

    await expect.poll(async () => {
      const queue = await page.evaluate(() => window.electronAPI.storeGet('feedbackQueue'));
      return Array.isArray(queue) ? queue.length : 0;
    }).toBe(1);

    const queue = await page.evaluate(() => window.electronAPI.storeGet('feedbackQueue'));
    expect(queue[0].feedback).toBe('up');
    expect(queue[0].surface).toBe('post_session_wrap');
    expect(queue[0].completionType).toBe('wrap');

    await expect.poll(async () => {
      const sessions = await page.evaluate(() => window.electronAPI.storeGet('sessions'));
      return sessions?.find((session) => session.task === 'feedback-select')?.sessionFeedback || null;
    }).toBe('up');

    await expect(page.getByTestId('post-session-feedback-confirmation')).toBeVisible();
    await page.waitForTimeout(1700);
    const opacity = await page.getByTestId('post-session-feedback-row').evaluate((node) => window.getComputedStyle(node).opacity);
    expect(Number(opacity)).toBeLessThan(1);
  } finally {
    await cleanup();
  }
});

test('selecting session feedback records an immediate sync attempt', async () => {
  const { page, cleanup } = await launchApp({
    extraEnv: {
      FOCANA_FEEDBACK_API_URL: 'http://127.0.0.1:9/app-feedback',
    },
  });

  try {
    await seedPreviousSession(page);
    await openTimedSessionWrap(page, 'feedback-sync-attempt');
    await expectPostSessionPrompt(page, 'feedback-sync-attempt');
    await expect(page.getByTestId('post-session-feedback-row')).toBeVisible({ timeout: 3000 });
    await page.getByTestId('post-session-feedback-down').click();

    await expect.poll(async () => {
      const queue = await page.evaluate(() => window.electronAPI.storeGet('feedbackQueue'));
      const item = Array.isArray(queue) ? queue[0] : null;
      return item
        ? JSON.stringify({
            attemptCount: item.attemptCount,
            hasLastAttemptAt: Boolean(item.lastAttemptAt),
            syncStatus: item.syncStatus,
            hasLastError: Boolean(item.lastError),
          })
        : null;
    }).toBe(JSON.stringify({
      attemptCount: 1,
      hasLastAttemptAt: true,
      syncStatus: 'failed',
      hasLastError: true,
    }));
  } finally {
    await cleanup();
  }
});

test('direct feedback enqueue records an immediate sync attempt', async () => {
  const { page, cleanup } = await launchApp({
    extraEnv: {
      FOCANA_FEEDBACK_API_URL: 'http://127.0.0.1:9/app-feedback',
    },
  });

  try {
    const enqueueResult = await page.evaluate(() => window.electronAPI.enqueueFeedback({
      id: 'direct-feedback-diag',
      sessionId: 'direct-feedback-session',
      feedback: 'up',
      surface: 'diag',
      completionType: 'completed',
      sessionMode: 'freeflow',
      sessionDurationMinutes: 12,
      clientCreatedAt: new Date().toISOString(),
      appVersion: '1.0.0-test',
      osVersion: 'diag-os',
      channel: 'latest',
      installId: 'diag-install',
      licenseInstanceId: 'diag-license',
      syncStatus: 'pending',
      attemptCount: 0,
      lastAttemptAt: null,
      syncedAt: null,
      lastError: null,
    }));

    await expect.poll(async () => {
      const queue = await page.evaluate(() => window.electronAPI.storeGet('feedbackQueue'));
      const item = Array.isArray(queue) ? queue.find((entry) => entry.id === 'direct-feedback-diag') : null;
      return item
        ? JSON.stringify({
            attemptCount: item.attemptCount,
            hasLastAttemptAt: Boolean(item.lastAttemptAt),
            syncStatus: item.syncStatus,
            hasLastError: Boolean(item.lastError),
          })
        : null;
    }).toBe(JSON.stringify({
      attemptCount: 1,
      hasLastAttemptAt: true,
      syncStatus: 'failed',
      hasLastError: true,
    }));
  } finally {
    await cleanup();
  }
});

test('quick capture thought persists after parking lot interactions', async () => {
  const { electronApp, page, cleanup } = await launchApp();
  try {
    const capturedThought = `quick-capture-${Date.now()}`;

    await triggerShortcutAction(electronApp, 'openParkingLot');
    await expect(page.locator('[data-quick-capture-textarea]')).toBeVisible();
    await page.locator('[data-quick-capture-textarea]').fill(capturedThought);
    await page.getByRole('button', { name: 'Save to Parking Lot (Enter)' }).click();

    await page.getByRole('button', { name: 'Open Parking Lot' }).click();
    await expect(page.getByText(capturedThought)).toBeVisible();

    await page.locator('.checkbox').first().click();
    await page.getByRole('button', { name: 'Close', exact: true }).click();

    await page.getByRole('button', { name: 'Open Parking Lot' }).click();
    await expect(page.getByText(capturedThought)).toBeVisible();
  } finally {
    await cleanup();
  }
});

test('floating minimize shows a timer pill while a timer is active', async () => {
  const { electronApp, page, cleanup } = await launchApp({ background: false });

  try {
    await page.locator(TASK_INPUT_SELECTOR).fill('shortcut-block');
    await page.locator(TASK_INPUT_SELECTOR).press('Enter');
    await page.getByRole('button', { name: 'Freeflow' }).click();

    await page.evaluate(() => {
      window.electronAPI.toggleFloatingMinimize();
    });

    await expect.poll(() => {
      const windows = electronApp.windows();
      return windows.some((win) => win.url().includes('floating-icon.html'));
    }, { timeout: 7000 }).toBe(true);

    const floatingWindow = await waitForFloatingWindow(electronApp);

    await expect.poll(async () => floatingWindow.evaluate(() => ({
      mode: document.body.dataset.mode,
      timeText: document.getElementById('timer-pill')?.textContent?.trim() || '',
    })), { timeout: 7000 }).toMatchObject({
      mode: 'timer',
      timeText: expect.stringMatching(/^\d{2}:\d{2}$/),
    });
  } finally {
    await cleanup();
  }
});

test('floating minimize keeps the timer pill visible when timer is visible but not running', async () => {
  const { electronApp, page, cleanup } = await launchApp({ background: false });

  try {
    await startFreeflowSession(page, 'paused-floating');
    await exitCompactMode(page);
    await triggerShortcutAction(electronApp, 'startPause');

    await page.evaluate(() => {
      window.electronAPI.toggleFloatingMinimize();
    });

    await expect.poll(() => {
      const windows = electronApp.windows();
      return windows.some((win) => win.url().includes('floating-icon.html'));
    }, { timeout: 7000 }).toBe(true);

    const floatingWindow = await waitForFloatingWindow(electronApp);

    await expect.poll(async () => floatingWindow.evaluate(() => ({
      mode: document.body.dataset.mode,
      timeText: document.getElementById('timer-pill')?.textContent?.trim() || '',
      toggleLabel: document.getElementById('timer-toggle-btn')?.getAttribute('aria-label') || '',
    })), { timeout: 7000 }).toMatchObject({
      mode: 'timer',
      timeText: expect.stringMatching(/^\d{2}:\d{2}$/),
      toggleLabel: 'Resume timer',
    });
  } finally {
    await cleanup();
  }
});

test('freeflow floating pulse mirrors compact cadence', async () => {
  const { electronApp, page, cleanup } = await launchApp({ background: false });

  try {
    await installTimeOffsetControl(page);
    await startFreeflowSession(page, 'floating-freeflow-pulse');

    await page.evaluate(() => {
      window.electronAPI.toggleFloatingMinimize();
    });

    await waitForFloatingWindow(electronApp);
    await installFloatingPulseCounter(electronApp);

    await expect.poll(() => readFloatingPulseCount(electronApp), { timeout: 1500 }).toBe(0);

    await setElapsedSecondsForSession(page, (5 * 60) - 5, { mode: 'freeflow' });
    await page.waitForTimeout(1200);
    await expect.poll(() => readFloatingPulseCount(electronApp), { timeout: 1500 }).toBe(0);

    await setElapsedSecondsForSession(page, (5 * 60) + 3, { mode: 'freeflow' });
    await expect.poll(() => readFloatingPulseCount(electronApp), { timeout: 4000 }).toBe(1);

    await setElapsedSecondsForSession(page, (10 * 60) + 6, { mode: 'freeflow' });
    await expect.poll(() => readFloatingPulseCount(electronApp), { timeout: 4000 }).toBe(2);
  } finally {
    await cleanup();
  }
});

test('timed floating pulse mirrors compact thresholds', async () => {
  const { electronApp, page, cleanup } = await launchApp({ background: false });

  try {
    await installTimeOffsetControl(page);
    await startTimedSession(page, 'floating-timed-pulse', 5);

    await page.evaluate(() => {
      window.electronAPI.toggleFloatingMinimize();
    });

    await waitForFloatingWindow(electronApp);
    await installFloatingPulseCounter(electronApp);

    await expect.poll(() => readFloatingPulseCount(electronApp), { timeout: 1500 }).toBe(0);

    await setElapsedSecondsForSession(page, 25, { mode: 'timed', totalSeconds: 5 * 60 });
    await page.waitForTimeout(1200);
    await expect.poll(() => readFloatingPulseCount(electronApp), { timeout: 1500 }).toBe(0);

    await setElapsedSecondsForSession(page, 31, { mode: 'timed', totalSeconds: 5 * 60 });
    await expect.poll(() => readFloatingPulseCount(electronApp), { timeout: 4000 }).toBe(1);

    await setElapsedSecondsForSession(page, 61, { mode: 'timed', totalSeconds: 5 * 60 });
    await expect.poll(() => readFloatingPulseCount(electronApp), { timeout: 4000 }).toBe(2);
  } finally {
    await cleanup();
  }
});

test("completing from the floating timer restores the main window and opens What's next", async () => {
  const { electronApp, page, cleanup } = await launchApp({ background: false });

  try {
    await startFreeflowSession(page, 'floating-complete');

    await page.evaluate(() => {
      window.electronAPI.toggleFloatingMinimize();
    });

    await expect.poll(() => {
      const windows = electronApp.windows();
      return windows.some((win) => win.url().includes('floating-icon.html'));
    }, { timeout: 7000 }).toBe(true);

    const floatingWindow = electronApp.windows().find((win) => win.url().includes('floating-icon.html'));
    expect(floatingWindow).toBeTruthy();

    await floatingWindow.locator('#icon-button').click();
    await expect(floatingWindow.locator('#timer-complete-btn')).toHaveAttribute('aria-label', 'Complete task');
    await floatingWindow.locator('#timer-complete-btn').click();

    await expect.poll(() => readWindowMode(page), { timeout: 7000 }).toBe('full');
    await page.getByRole('button', { name: 'Mark complete' }).click();
    await expect(page.getByRole('region', { name: 'Session Wrap' })).toHaveCount(0);
    await expectWhatsNextPrompt(page);
    const savedSessions = await page.evaluate(() => window.electronAPI.storeGet('sessions'));
    const completedSession = savedSessions.find((session) => session?.task === 'floating-complete');
    expect(completedSession?.completed).toBe(true);
  } finally {
    await cleanup();
  }
});

test('floating pause opens dismissible session wrap and returns to the floating paused timer', async () => {
  const { electronApp, page, cleanup } = await launchApp({ background: false });

  try {
    await startFreeflowSession(page, 'floating pause wrap');

    await page.evaluate(() => {
      window.electronAPI.toggleFloatingMinimize();
    });

    const floatingWindow = await waitForFloatingWindow(electronApp);
    await expect.poll(async () => floatingWindow.evaluate(() => ({
      mode: document.body.dataset.mode,
      toggleLabel: document.getElementById('timer-toggle-btn')?.getAttribute('aria-label') || '',
    })), { timeout: 7000 }).toMatchObject({
      mode: 'timer',
      toggleLabel: 'Pause timer',
    });

    await floatingWindow.locator('#icon-button').click();
    await floatingWindow.locator('#timer-toggle-btn').click();

    await expect.poll(async () => JSON.stringify(await readWindowVisibilityState(electronApp)), { timeout: 7000 })
      .toBe(JSON.stringify({ mainVisible: true, floatingVisible: false }));
    await expectPauseSessionPrompt(page, 'floating pause wrap');

    await page.getByTestId('post-session-dismiss').click();

    await expect.poll(async () => JSON.stringify(await readWindowVisibilityState(electronApp)), { timeout: 7000 })
      .toBe(JSON.stringify({ mainVisible: false, floatingVisible: true }));
    await expect.poll(async () => floatingWindow.evaluate(() => ({
      mode: document.body.dataset.mode,
      toggleLabel: document.getElementById('timer-toggle-btn')?.getAttribute('aria-label') || '',
    })), { timeout: 7000 }).toMatchObject({
      mode: 'timer',
      toggleLabel: 'Resume timer',
    });
  } finally {
    await cleanup();
  }
});

test('compact controls reveal in-place and auto-hide without shifting the pill width or drag anchor', async () => {
  const { electronApp, page, cleanup } = await launchApp({ background: false });

  try {
    await startFreeflowSession(page, 'compact-control-restore');

    const baseBounds = await readMainWindowBounds(electronApp);
    expect(baseBounds).toBeTruthy();

    const completeButton = page.getByRole('button', { name: 'Complete task', exact: true });
    await page.locator('.pill-timer-button').click();
    await expect(completeButton).toBeVisible();

    await expect.poll(async () => {
      const nextBounds = await readMainWindowBounds(electronApp);
      return nextBounds?.width || 0;
    }).toBe(baseBounds.width);

    await page.waitForTimeout(3400);

    await expect.poll(async () => {
      const nextBounds = await readMainWindowBounds(electronApp);
      return nextBounds?.width || 0;
    }).toBe(baseBounds.width);

    await expect.poll(async () => {
      const nextBounds = await readMainWindowBounds(electronApp);
      return JSON.stringify({
        x: nextBounds?.x || 0,
        width: nextBounds?.width || 0,
      });
    }).toBe(JSON.stringify({
      x: baseBounds.x,
      width: baseBounds.width,
    }));

    await page.evaluate(() => {
      window.electronAPI.pillDragStart();
      window.electronAPI.pillDragMove(-160, 0);
      window.electronAPI.pillDragEnd();
    });

    await expect.poll(async () => {
      const nextBounds = await readMainWindowBounds(electronApp);
      return nextBounds?.x || 0;
    }).toBeLessThan(baseBounds.x);

    const movedLeftBounds = await readMainWindowBounds(electronApp);
    expect(movedLeftBounds).toBeTruthy();
    expect(movedLeftBounds.x).toBeLessThan(baseBounds.x);

    await page.evaluate(() => {
      window.electronAPI.pillDragStart();
      window.electronAPI.pillDragMove(80, 0);
      window.electronAPI.pillDragEnd();
    });

    await expect.poll(async () => {
      const nextBounds = await readMainWindowBounds(electronApp);
      return nextBounds?.x || 0;
    }).toBeGreaterThan(movedLeftBounds.x);
  } finally {
    await cleanup();
  }
});

test('always-on-top persistence applies to floating icon mode', async () => {
  const { electronApp, page, cleanup } = await launchApp({ background: false });

  try {
    await expect.poll(async () => electronApp.evaluate(({ BrowserWindow }) => {
      const main = BrowserWindow.getAllWindows().find((win) => !win.webContents.getURL().includes('floating-icon.html'));
      return main ? main.isAlwaysOnTop() : null;
    })).toBe(FORCE_BACKGROUND_AUDIT ? false : true);

    await setAlwaysOnTopEnabled(page, false);
    await expect.poll(async () => page.evaluate(() => window.electronAPI.storeGet('settings.alwaysOnTop'))).toBe(false);
    await expect.poll(async () => electronApp.evaluate(({ BrowserWindow }) => {
      const main = BrowserWindow.getAllWindows().find((win) => !win.webContents.getURL().includes('floating-icon.html'));
      return main ? main.isAlwaysOnTop() : null;
    })).toBe(false);

    await page.evaluate(() => {
      window.electronAPI.toggleFloatingMinimize();
    });

    await expect.poll(async () => electronApp.evaluate(({ BrowserWindow }) => {
      const floating = BrowserWindow.getAllWindows().find((win) => win.webContents.getURL().includes('floating-icon.html'));
      return floating ? floating.isAlwaysOnTop() : null;
    }), { timeout: 7000 }).toBe(false);
  } finally {
    await cleanup();
  }
});

test('macOS always-on-top enables workspace visibility for main and floating windows', async () => {
  test.skip(process.platform !== 'darwin', 'macOS-only workspace visibility behavior');
  test.skip(FORCE_BACKGROUND_AUDIT, 'Background audits intentionally disable always-on-top and workspace activation.');

  const { electronApp, page, cleanup } = await launchApp({ background: false });

  try {
    await expect.poll(async () => {
      const state = await readWorkspaceVisibilityState(electronApp);
      return state.mainVisibleOnAllWorkspaces;
    }).toBe(true);

    await page.evaluate(() => {
      window.electronAPI.toggleFloatingMinimize();
    });

    await expect.poll(
      () => electronApp.windows().filter((win) => win.url().includes('floating-icon.html')).length,
      { timeout: 7000 },
    ).toBeGreaterThan(0);

    await expect.poll(async () => {
      const state = await readWorkspaceVisibilityState(electronApp);
      return state.floatingVisibleOnAllWorkspaces;
    }, { timeout: 7000 }).toBe(true);

    const floatingWindow = electronApp.windows().find((win) => win.url().includes('floating-icon.html'));
    expect(floatingWindow).toBeTruthy();
    await floatingWindow.evaluate(() => window.floatingAPI.expand());

    await expect.poll(async () => {
      const state = await readWorkspaceVisibilityState(electronApp);
      return state.mainVisibleOnAllWorkspaces;
    }, { timeout: 7000 }).toBe(true);
  } finally {
    await cleanup();
  }
});

test('settings opened from compact return to the previous compact position', async () => {
  const { electronApp, page, cleanup } = await launchApp({ background: false });

  try {
    await startFreeflowSession(page, 'compact-settings-position');

    const baseBounds = await readMainWindowBounds(electronApp);
    expect(baseBounds).toBeTruthy();

    await page.evaluate(() => {
      window.electronAPI.pillDragStart();
      window.electronAPI.pillDragMove(-160, -120);
      window.electronAPI.pillDragEnd();
    });

    await expect.poll(async () => {
      const nextBounds = await readMainWindowBounds(electronApp);
      return JSON.stringify({
        x: nextBounds?.x || 0,
        y: nextBounds?.y || 0,
      });
    }).not.toBe(JSON.stringify({
      x: baseBounds.x,
      y: baseBounds.y,
    }));

    const movedBounds = await readMainWindowBounds(electronApp);
    expect(movedBounds).toBeTruthy();

    await electronApp.evaluate(({ BrowserWindow }) => {
      const main = BrowserWindow.getAllWindows().find((win) => !win.webContents.getURL().includes('floating-icon.html'));
      main?.webContents.send('tray-open-settings');
    });

    await expect(page.getByRole('heading', { name: 'Settings', exact: true })).toBeVisible();
    await page.locator('.dialog-content-lg .dialog-close-btn').click();

    await expect.poll(() => readWindowMode(page), { timeout: 7000 }).toBe('pill');
    await expect.poll(async () => {
      const nextBounds = await readMainWindowBounds(electronApp);
      return JSON.stringify({
        x: nextBounds?.x || 0,
        y: nextBounds?.y || 0,
      });
    }, { timeout: 7000 }).toBe(JSON.stringify({
      x: movedBounds.x,
      y: movedBounds.y,
    }));
  } finally {
    await cleanup();
  }
});

test('quit confirmation requested from compact exits compact and returns to compact after cancel', async () => {
  const { electronApp, page, cleanup } = await launchApp({ background: false });

  try {
    await startFreeflowSession(page, 'compact-quit-dialog');
    await expect.poll(() => readWindowMode(page), { timeout: 7000 }).toBe('pill');

    await page.evaluate(() => {
      window.electronAPI.quitApp?.();
    });

    await expect.poll(() => readWindowMode(page), { timeout: 7000 }).toBe('full');
    await expect(page.getByText('Quit Focana?')).toBeVisible();

    await page.getByRole('button', { name: 'Cancel' }).click();

    await expect(page.getByText('Quit Focana?')).toHaveCount(0);
    await expect.poll(() => readWindowMode(page), { timeout: 7000 }).toBe('pill');
    await expect(page.locator(PILL_TASK_SELECTOR)).toContainText('compact-quit-dialog');
  } finally {
    await cleanup();
  }
});

test('parking lot opened from compact returns to the previous compact position', async () => {
  const { electronApp, page, cleanup } = await launchApp({ background: false });

  try {
    await startFreeflowSession(page, 'compact-parking-position');

    const baseBounds = await readMainWindowBounds(electronApp);
    expect(baseBounds).toBeTruthy();

    await page.evaluate(() => {
      window.electronAPI.pillDragStart();
      window.electronAPI.pillDragMove(-180, -100);
      window.electronAPI.pillDragEnd();
    });

    await expect.poll(async () => {
      const nextBounds = await readMainWindowBounds(electronApp);
      return JSON.stringify({
        x: nextBounds?.x || 0,
        y: nextBounds?.y || 0,
      });
    }).not.toBe(JSON.stringify({
      x: baseBounds.x,
      y: baseBounds.y,
    }));

    const movedBounds = await readMainWindowBounds(electronApp);
    expect(movedBounds).toBeTruthy();

    await electronApp.evaluate(({ BrowserWindow }) => {
      const main = BrowserWindow.getAllWindows().find((win) => !win.webContents.getURL().includes('floating-icon.html'));
      main?.webContents.send('tray-open-parking-lot');
    });

    await expect(page.getByRole('heading', { name: 'Parking Lot' })).toBeVisible();
    await page.getByRole('button', { name: 'Close Parking Lot' }).click();

    await expect.poll(() => readWindowMode(page), { timeout: 7000 }).toBe('pill');
    await expect.poll(async () => {
      const nextBounds = await readMainWindowBounds(electronApp);
      return JSON.stringify({
        x: nextBounds?.x || 0,
        y: nextBounds?.y || 0,
      });
    }, { timeout: 7000 }).toBe(JSON.stringify({
      x: movedBounds.x,
      y: movedBounds.y,
    }));
  } finally {
    await cleanup();
  }
});

test('parking lot task switch can be declined and returns to the previous running session view', async () => {
  const { electronApp, page, cleanup } = await launchApp({ background: false });

  try {
    await startFreeflowSession(page, 'compact-switch-decline');
    const beforeSeconds = await readDisplayedTimerSeconds(page);
    expect(beforeSeconds).not.toBeNull();

    await electronApp.evaluate(({ BrowserWindow }) => {
      const main = BrowserWindow.getAllWindows().find((win) => !win.webContents.getURL().includes('floating-icon.html'));
      main?.webContents.send('tray-open-parking-lot');
    });

    await expect(page.getByRole('heading', { name: 'Parking Lot' })).toBeVisible();
    await page.getByPlaceholder('Capture a thought... (Enter to add)').fill('switch later');
    await page.getByRole('button', { name: 'Add Note' }).click();
    await page.getByRole('button', { name: 'Start This Task' }).click();

    await expect(page.getByRole('heading', { name: 'End current session and switch tasks?' })).toBeVisible();
    await page.getByRole('button', { name: 'No, Keep This Session' }).click();

    await expect(page.getByText('Saved in Parking Lot')).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Parking Lot' })).toHaveCount(0);
    await expect.poll(() => readWindowMode(page), { timeout: 7000 }).toBe('pill');

    await page.waitForTimeout(1200);
    const afterSeconds = await readDisplayedTimerSeconds(page);
    expect(afterSeconds).not.toBeNull();
    expect(afterSeconds).toBeGreaterThan(beforeSeconds);

    const storedThoughts = await page.evaluate(() => window.electronAPI.storeGet('thoughts'));
    expect(storedThoughts.some((thought) => thought?.text === 'switch later')).toBe(true);
  } finally {
    await cleanup();
  }
});

test('parking lot task switch can stop the current session and seed the next task', async () => {
  const { page, cleanup } = await launchApp();

  try {
    await installTimeOffsetControl(page);
    await startFreeflowSession(page, 'switch-current-session');
    await exitCompactMode(page);
    await setTimeOffset(page, 6500);

    await page.getByRole('button', { name: 'Open Parking Lot' }).click();
    await page.getByPlaceholder('Capture a thought... (Enter to add)').fill('queued switch task');
    await page.getByRole('button', { name: 'Add Note' }).click();
    await page.getByRole('button', { name: 'Start This Task' }).click();

    await expect(page.getByRole('heading', { name: 'End current session and switch tasks?' })).toBeVisible();
    await page.getByRole('button', { name: 'Yes, End Session' }).click();

    await expect(page.locator(TASK_INPUT_SELECTOR)).toHaveValue('queued switch task');
    await expect(page.getByRole('button', { name: 'Freeflow' })).toBeVisible();

    const storedThoughts = await page.evaluate(() => window.electronAPI.storeGet('thoughts'));
    expect(storedThoughts.some((thought) => thought?.text === 'queued switch task')).toBe(true);

    const storedSessions = await page.evaluate(() => window.electronAPI.storeGet('sessions'));
    expect(storedSessions.some((session) => session?.task === 'switch-current-session')).toBe(true);
  } finally {
    await cleanup();
  }
});

test('header navigation gap stays draggable while controls remain clickable', async () => {
  const { page, cleanup } = await launchApp();

  try {
    const navRegion = await readAppRegion(page.locator('.full-header__nav'));
    const parkingLotRegion = await readAppRegion(page.getByRole('button', { name: 'Open Parking Lot' }));
    const settingsRegion = await readAppRegion(page.getByRole('button', { name: 'Open Settings' }));

    expect(navRegion).toContain('drag');
    expect(parkingLotRegion).toContain('no-drag');
    expect(settingsRegion).toContain('no-drag');
  } finally {
    await cleanup();
  }
});

test('manual re-entry into compact anchors from the current full-window position after exiting compact', async () => {
  const { electronApp, page, cleanup } = await launchApp({ background: false });

  try {
    await startFreeflowSession(page, 'compact-manual-return');

    const baseBounds = await readMainWindowBounds(electronApp);
    expect(baseBounds).toBeTruthy();

    await page.evaluate(() => {
      window.electronAPI.pillDragStart();
      window.electronAPI.pillDragMove(-170, -110);
      window.electronAPI.pillDragEnd();
    });

    await expect.poll(async () => {
      const nextBounds = await readMainWindowBounds(electronApp);
      return JSON.stringify({
        x: nextBounds?.x || 0,
        y: nextBounds?.y || 0,
      });
    }).not.toBe(JSON.stringify({
      x: baseBounds.x,
      y: baseBounds.y,
    }));

    await exitCompactMode(page);
    const fullBoundsAfterExit = await readMainWindowBounds(electronApp);
    expect(fullBoundsAfterExit).toBeTruthy();
    await page.locator('button[aria-label="Enter Compact Mode"]').click();

    await expect.poll(() => readWindowMode(page), { timeout: 7000 }).toBe('pill');
    await expect.poll(
      () => mainWindowMatchesAnchoredCompactPosition(electronApp, fullBoundsAfterExit),
      { timeout: 7000 },
    ).toBe(true);
  } finally {
    await cleanup();
  }
});

test('manual compact entry uses the current full-window position after the full window was moved', async () => {
  const { electronApp, page, cleanup } = await launchApp({ background: false });

  try {
    await startFreeflowSession(page, 'compact-full-handoff');
    await exitCompactMode(page);

    const fullBounds = await readMainWindowBounds(electronApp);
    expect(fullBounds).toBeTruthy();

    const movedFullBounds = await electronApp.evaluate(({ BrowserWindow }, currentBounds) => {
      const main = BrowserWindow.getAllWindows().find((win) => !win.webContents.getURL().includes('floating-icon.html'));
      if (!main) return null;
      main.setBounds({
        x: Math.max(0, (currentBounds?.x || 0) - 140),
        y: Math.max(0, (currentBounds?.y || 0) - 120),
        width: currentBounds?.width || 500,
        height: currentBounds?.height || 360,
      });
      return main.getBounds();
    }, fullBounds);
    expect(movedFullBounds).toBeTruthy();

    await page.locator('button[aria-label="Enter Compact Mode"]').click();

    await expect.poll(() => readWindowMode(page), { timeout: 7000 }).toBe('pill');
    await expect.poll(async () => {
      const nextBounds = await readMainWindowBounds(electronApp);
      return JSON.stringify({
        x: nextBounds?.x || 0,
        y: nextBounds?.y || 0,
      });
    }, { timeout: 7000 }).toBe(JSON.stringify({
      x: movedFullBounds.x,
      y: movedFullBounds.y,
    }));
  } finally {
    await cleanup();
  }
});

test('manual compact entry keeps the pill flush to the bottom-right work area', async () => {
  const { electronApp, page, cleanup } = await launchApp({ background: false });

  try {
    await startFreeflowSession(page, 'compact-work-area-anchor');
    await exitCompactMode(page);

    await electronApp.evaluate(({ BrowserWindow, screen }) => {
      const main = BrowserWindow.getAllWindows().find((win) => !win.webContents.getURL().includes('floating-icon.html'));
      if (!main) return;
      const currentBounds = main.getBounds();
      const workArea = screen.getDisplayMatching(currentBounds).workArea;
      main.setBounds({
        x: Math.round(workArea.x + workArea.width - currentBounds.width),
        y: Math.round(workArea.y + workArea.height - currentBounds.height),
        width: currentBounds.width,
        height: currentBounds.height,
      });
    });

    await page.locator('button[aria-label="Enter Compact Mode"]').click();
    await expect.poll(() => readWindowMode(page), { timeout: 7000 }).toBe('pill');
    await expect.poll(async () => electronApp.evaluate(({ BrowserWindow, screen }) => {
      const main = BrowserWindow.getAllWindows().find((win) => !win.webContents.getURL().includes('floating-icon.html'));
      if (!main) return false;
      const bounds = main.getBounds();
      const workArea = screen.getDisplayMatching(bounds).workArea;
      const rightDelta = Math.abs((bounds.x + bounds.width) - (workArea.x + workArea.width));
      const bottomDelta = Math.abs((bounds.y + bounds.height) - (workArea.y + workArea.height));
      return rightDelta <= 2 && bottomDelta <= 2;
    }), { timeout: 7000 }).toBe(true);
  } finally {
    await cleanup();
  }
});

test('idle compact mode without a task uses the timer-only pill width', async () => {
  const { electronApp, page, cleanup } = await launchApp({ background: false });

  try {
    await page.locator('button[aria-label="Enter Compact Mode"]').click();
    await expect.poll(() => readWindowMode(page), { timeout: 7000 }).toBe('pill');
    await expect.poll(async () => {
      const bounds = await readMainWindowBounds(electronApp);
      return bounds?.width || 0;
    }, { timeout: 7000 }).toBeLessThanOrEqual(154);
  } finally {
    await cleanup();
  }
});

test('compact mode shows the active task by default during a running session', async () => {
  const { electronApp, page, cleanup } = await launchApp({ background: false });

  try {
    await startFreeflowSession(page, 'compact visible task');
    await expect.poll(async () => {
      const bounds = await readMainWindowBounds(electronApp);
      return bounds?.width || 0;
    }, { timeout: 7000 }).toBeGreaterThan(130);
    await expect(page.locator('.pill-content > .pill-task .pill-task-text')).toContainText('compact visible task');
  } finally {
    await cleanup();
  }
});

test('session start keeps the compact surface hidden until pill geometry settles', async () => {
  const rendererErrors = [];
  const { electronApp, page, cleanup } = await launchApp({
    background: true,
    onPage: (activePage) => captureRendererErrors(activePage, rendererErrors),
  });

  try {
    await installCompactEntryPaintObserver(page);
    await setTaskComposerValue(page, 'atomic compact start');
    await page.locator(TASK_INPUT_SELECTOR).press('Enter');
    await page.getByRole('button', { name: 'Freeflow' }).click();
    await expect.poll(() => readWindowMode(page)).toBe('pill');
    await expect.poll(async () => page.locator('.pill-mode--transitioning').count()).toBe(0);

    const samples = await page.evaluate(() => window.__focanaCompactEntryPaintSamples || []);
    const exposedWrongGeometry = samples.filter((sample) => (
      sample.mode === 'pill'
      && sample.width >= 400
      && sample.transitioning === false
      && sample.opacity > 0
    ));
    expect(exposedWrongGeometry).toEqual([]);

    const settledBounds = await readMainWindowBounds(electronApp);
    expect(settledBounds.width).toBeLessThan(400);
    expect(settledBounds.height).toBeGreaterThanOrEqual(72);
    expect(settledBounds.height).toBeLessThanOrEqual(90);
    await expect(page.locator(PILL_TASK_SELECTOR)).toContainText('atomic compact start');

    const timerBefore = parseTimerTextToSeconds((await page.locator('.pill-timer').textContent()) || '');
    await page.waitForTimeout(1100);
    const timerAfter = parseTimerTextToSeconds((await page.locator('.pill-timer').textContent()) || '');
    expect(timerBefore).not.toBeNull();
    expect(timerAfter).toBeGreaterThan(timerBefore);
    await captureCompactStateScreenshot(page, 'atomic-session-start-compact.png');
    expect(rendererErrors).toEqual([]);
  } finally {
    await cleanup();
  }
});

test('compact mode shows short tasks that stay within the default pill metrics', async () => {
  const { electronApp, page, cleanup } = await launchApp({ background: false });

  try {
    await startFreeflowSession(page, 'List on Betalist');
    await expect.poll(async () => {
      const bounds = await readMainWindowBounds(electronApp);
      return bounds?.width || 0;
    }, { timeout: 7000 }).toBeGreaterThan(130);
    await expect(page.locator('.pill-content > .pill-task .pill-task-text')).toContainText('List on Betalist');
  } finally {
    await cleanup();
  }
});

test('compact mode shows the active task by default when a timed session starts', async () => {
  const { electronApp, page, cleanup } = await launchApp({ background: false });

  try {
    await startTimedSession(page, 'timed compact visible task', 5);
    await expect.poll(async () => {
      const bounds = await readMainWindowBounds(electronApp);
      return bounds?.width || 0;
    }, { timeout: 7000 }).toBeGreaterThan(130);
    await expect(page.locator('.pill-content > .pill-task .pill-task-text')).toContainText('timed compact visible task');
  } finally {
    await cleanup();
  }
});

test('compact mode keeps the info icon at rest and hides it when controls are open', async () => {
  const { page, cleanup } = await launchApp({ background: false });

  try {
    await startFreeflowSession(page, 'compact help icon');
    const helpButton = page.locator('.pill-help-btn');
    await expect(helpButton).toBeVisible();
    await helpButton.hover();
    await expect(page.locator('.pill-help-hint')).toBeVisible();

    await page.locator('.pill-timer-button').click();
    await expect(page.locator('.pill-controls--visible')).toBeVisible();
    await expect(helpButton).toBeHidden();
    await expect(page.locator('.pill-help-hint')).toHaveCount(0);
  } finally {
    await cleanup();
  }
});

test('compact mode double click exits to fullscreen without first opening controls', async () => {
  const { page, cleanup } = await launchApp({ background: false });

  try {
    await startFreeflowSession(page, 'compact double click');
    await page.locator('.pill').dblclick();
    await expect.poll(() => readWindowMode(page)).toBe('full');
    await expect(page.locator('.pill-controls--visible')).toHaveCount(0);
  } finally {
    await cleanup();
  }
});

test('compact mode keeps capped long tasks readable without overflowing the pill', async () => {
  const { electronApp, page, cleanup } = await launchApp({ background: false });

  try {
    await startFreeflowSession(page, 'Refine top of funnel strategy for beta list launch and newsletter positioning review across twitter substack ADHD engine landing page and first-run activation copy, then tighten the onboarding promise, rewrite the social proof section, draft the beta invite email, and map the follow-up conversion flow');
    await expect.poll(async () => {
      const bounds = await readMainWindowBounds(electronApp);
      return bounds?.height || 0;
    }, { timeout: 7000 }).toBeGreaterThanOrEqual(72);
    const pillTaskText = page.locator('.pill-content > .pill-task .pill-task-text');
    await expect(pillTaskText).toContainText('Refine top of funnel strategy');
    await expect.poll(async () => ((await pillTaskText.textContent()) || '').trim().length).toBeLessThanOrEqual(96);
  } finally {
    await cleanup();
  }
});

test('fullscreen idle state uses the draft composer instead of the running hero card', async () => {
  const { page, cleanup } = await launchApp({ background: false });

  try {
    await expect(page.locator('.task-composer.task-composer--draft')).toBeVisible();
    await expect(page.locator('.focus-hero')).toHaveCount(0);
  } finally {
    await cleanup();
  }
});

test('fullscreen running state shows the locked hero card and explains locked edits', async () => {
  const { page, cleanup } = await launchApp({ background: false });

  try {
    await startFreeflowSession(page, 'hero state task');
    await exitCompactMode(page);
    await expect(page.locator('.focus-hero')).toBeVisible();
    await expect(page.locator('.focus-timer-panel')).toHaveCount(0);
    await expect(page.locator('.focus-hero__eyebrow')).toHaveText('Focusing on');
    await expect(page.locator('.focus-hero')).toContainText('hero state task');
    await expect(page.locator('.focus-hero__clock')).toBeVisible();
    await page.locator('.focus-hero__lock-surface').click();
    await expect(page.getByText('Task is locked while timer is running. Pause or stop to edit.')).toBeVisible();
  } finally {
    await cleanup();
  }
});

test('fullscreen pause opens dismissible session wrap and returns to the paused composer', async () => {
  const { page, cleanup } = await launchApp({ background: false });

  try {
    await startFreeflowSession(page, 'paused hero state');
    await exitCompactMode(page);
    await page.getByRole('button', { name: 'Pause Timer' }).click();
    await expectPauseSessionPrompt(page, 'paused hero state');
    await expect(page.getByTestId('post-session-dismiss')).toBeVisible();
    await page.getByTestId('post-session-dismiss').click();

    await expect(page.getByRole('region', { name: 'Paused Session' })).toHaveCount(0);
    await expect(page.locator('.focus-hero')).toHaveCount(0);
    await expect(page.locator('.task-composer.task-composer--paused')).toBeVisible();
    await expect(page.locator(TASK_INPUT_SELECTOR)).toHaveValue('paused hero state');
    await page.getByRole('button', { name: 'Resume Timer' }).click();
    await expect(page.locator('.focus-hero')).toBeVisible();
    await expect(page.locator('.focus-hero')).toContainText('paused hero state');
  } finally {
    await cleanup();
  }
});

test('fullscreen pause session wrap dismisses with Escape', async () => {
  const { page, cleanup } = await launchApp({ background: false });

  try {
    await startFreeflowSession(page, 'pause escape dismiss');
    await exitCompactMode(page);
    await page.getByRole('button', { name: 'Pause Timer' }).click();
    await expectPauseSessionPrompt(page, 'pause escape dismiss');

    await page.keyboard.press('Escape');

    await expect(page.getByRole('region', { name: 'Paused Session' })).toHaveCount(0);
    await expect(page.locator('.task-composer.task-composer--paused')).toBeVisible();
    await expect(page.locator(TASK_INPUT_SELECTOR)).toHaveValue('pause escape dismiss');
  } finally {
    await cleanup();
  }
});

test('compact pause opens dismissible session wrap and returns to compact paused state', async () => {
  const { page, cleanup } = await launchApp({ background: false });

  try {
    await startFreeflowSession(page, 'compact pause wrap');
    await page.locator('.pill-timer-button').click();
    await page.locator('button[title="Pause"]').click();

    await expect.poll(() => readWindowMode(page), { timeout: 7000 }).toBe('full');
    await expectPauseSessionPrompt(page, 'compact pause wrap');
    await page.getByTestId('post-session-dismiss').click();

    await expect.poll(() => readWindowMode(page), { timeout: 7000 }).toBe('pill');
    await expect(page.getByRole('region', { name: 'Paused Session' })).toHaveCount(0);
    await expect(page.locator(PILL_TASK_SELECTOR)).toContainText('compact pause wrap');
  } finally {
    await cleanup();
  }
});

test('paused compact view keeps its task, timer, and resume control readable', async () => {
  const { page, cleanup } = await launchApp({
    background: false,
    seedConfig: { settings: { checkInEnabled: false } },
  });

  try {
    const pausedTask = 'Review résumé and payment processor handoff';
    await startFreeflowSession(page, pausedTask);
    await page.locator('.pill-timer-button').click();
    await page.locator('button[title="Pause"]').click();
    await expectPauseSessionPrompt(page, pausedTask);
    await page.getByTestId('post-session-dismiss').click();

    await expect.poll(() => readWindowMode(page), { timeout: 7000 }).toBe('pill');
    await expect(page.getByTestId('long-session-nudge')).toHaveCount(0);

    const timerBefore = await page.locator('.pill-timer').textContent();
    await page.waitForTimeout(1100);
    await expect(page.locator('.pill-timer')).toHaveText(timerBefore || '00:00');
    await captureCompactStateScreenshot(page, 'compact-paused.png');

    await page.locator('.pill-timer-button').click();
    await expect(page.locator('button[title="Resume"]')).toBeVisible();

    const geometry = await page.evaluate(() => {
      const rect = (selector) => {
        const element = document.querySelector(selector);
        if (!element) return null;
        const bounds = element.getBoundingClientRect();
        return {
          left: bounds.left,
          top: bounds.top,
          right: bounds.right,
          bottom: bounds.bottom,
          width: bounds.width,
          height: bounds.height,
        };
      };
      return {
        viewport: { width: window.innerWidth, height: window.innerHeight },
        pill: rect('.pill'),
        task: rect('.pill-task'),
        overflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        overflowY: document.documentElement.scrollHeight - document.documentElement.clientHeight,
      };
    });

    expect(geometry.pill).toBeTruthy();
    expect(geometry.task?.width || 0).toBeGreaterThanOrEqual(140);
    expect(geometry.pill.left).toBeGreaterThanOrEqual(0);
    expect(geometry.pill.top).toBeGreaterThanOrEqual(0);
    expect(geometry.pill.right).toBeLessThanOrEqual(geometry.viewport.width + 1);
    expect(geometry.pill.bottom).toBeLessThanOrEqual(geometry.viewport.height + 1);
    expect(geometry.overflowX).toBeLessThanOrEqual(0);
    expect(geometry.overflowY).toBeLessThanOrEqual(0);

  } finally {
    await cleanup();
  }
});

test('compact break prompt stacks below the pill and hands off to a readable break timer', async () => {
  const { electronApp, page, cleanup } = await launchApp({
    background: false,
    seedConfig: { settings: { checkInEnabled: false } },
  });

  try {
    await installTimeOffsetControl(page);
    await startFreeflowSession(page, 'Build payment processor');
    await setTimeOffset(page, 91 * 60 * 1000);

    const nudge = page.getByTestId('long-session-nudge');
    await expect(nudge).toBeVisible({ timeout: 7000 });
    await expect(nudge.getByRole('button', { name: 'Take a break' })).toBeVisible();
    await expect(nudge.getByRole('button', { name: 'Keep going' })).toBeVisible();
    await expect(nudge.getByRole('button', { name: 'Later' })).toBeVisible();

    const geometry = await page.evaluate(() => {
      const rect = (selector) => {
        const element = document.querySelector(selector);
        if (!element) return null;
        const bounds = element.getBoundingClientRect();
        return {
          left: bounds.left,
          top: bounds.top,
          right: bounds.right,
          bottom: bounds.bottom,
          width: bounds.width,
          height: bounds.height,
        };
      };
      return {
        viewport: { width: window.innerWidth, height: window.innerHeight },
        pill: rect('.pill'),
        pillContent: rect('.pill-content'),
        task: rect('.pill-task'),
        nudge: rect('[data-testid="long-session-nudge"]'),
        overflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        overflowY: document.documentElement.scrollHeight - document.documentElement.clientHeight,
      };
    });

    expect(geometry.pill).toBeTruthy();
    expect(geometry.pillContent).toBeTruthy();
    expect(geometry.nudge).toBeTruthy();
    expect(geometry.task?.width || 0).toBeGreaterThanOrEqual(140);
    expect(geometry.nudge.top).toBeGreaterThanOrEqual(geometry.pillContent.bottom - 2);
    expect(geometry.nudge.left).toBeGreaterThanOrEqual(geometry.pill.left - 1);
    expect(geometry.nudge.right).toBeLessThanOrEqual(geometry.pill.right + 1);
    expect(geometry.pill.right).toBeLessThanOrEqual(geometry.viewport.width + 1);
    expect(geometry.pill.bottom).toBeLessThanOrEqual(geometry.viewport.height + 1);
    expect(geometry.overflowX).toBeLessThanOrEqual(0);
    expect(geometry.overflowY).toBeLessThanOrEqual(0);

    await captureCompactStateScreenshot(page, 'compact-break-prompt.png');

    await nudge.getByRole('button', { name: 'Take a break' }).click();
    await expectPauseSessionPrompt(page, 'Build payment processor');
    await setTimeOffset(page, 0);
    await page.getByTestId('post-session-break').click();
    await expect(page.getByRole('heading', { name: 'You deserve a break.' })).toBeVisible();
    await page.getByRole('button', { name: 'BRB' }).click();

    const floatingWindow = await waitForFloatingWindow(electronApp);
    await expect.poll(async () => JSON.stringify(await readFloatingPromptState(floatingWindow)), { timeout: 7000 })
      .toBe(JSON.stringify({ mode: 'break-timer', stage: null }));

    const floatingGeometry = await floatingWindow.evaluate(() => {
      const timer = document.querySelector('#timer-pill')?.getBoundingClientRect();
      return {
        viewport: { width: window.innerWidth, height: window.innerHeight },
        timer: timer ? {
          left: timer.left,
          top: timer.top,
          right: timer.right,
          bottom: timer.bottom,
          width: timer.width,
          height: timer.height,
        } : null,
        overflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        overflowY: document.documentElement.scrollHeight - document.documentElement.clientHeight,
      };
    });
    expect(floatingGeometry.timer).toBeTruthy();
    expect(floatingGeometry.timer.width).toBeGreaterThan(100);
    expect(floatingGeometry.timer.left).toBeGreaterThanOrEqual(-2);
    expect(floatingGeometry.timer.top).toBeGreaterThanOrEqual(-2);
    expect(floatingGeometry.timer.right).toBeLessThanOrEqual(floatingGeometry.viewport.width + 1);
    expect(floatingGeometry.timer.bottom).toBeLessThanOrEqual(floatingGeometry.viewport.height + 1);
    expect(floatingGeometry.overflowX).toBeLessThanOrEqual(0);
    expect(floatingGeometry.overflowY).toBeLessThanOrEqual(0);

    await captureCompactStateScreenshot(floatingWindow, 'compact-active-break-timer.png');
  } finally {
    await cleanup();
  }
});

test("pause session wrap mark complete saves the task and opens What's next", async () => {
  const { page, cleanup } = await launchApp({ background: false });

  try {
    await startFreeflowSession(page, 'pause mark complete');
    await exitCompactMode(page);
    await page.getByRole('button', { name: 'Pause Timer' }).click();
    await expectPauseSessionPrompt(page, 'pause mark complete');

    await page.getByTestId('post-session-mark-complete').click();

    await expect(page.getByRole('region', { name: 'Paused Session' })).toHaveCount(0);
    await expect(page.getByTestId('focus-fact-card')).toHaveCount(0);
    await expectWhatsNextPrompt(page);
    const savedSessions = await page.evaluate(() => window.electronAPI.storeGet('sessions'));
    const completedSession = savedSessions.find((session) => session?.task === 'pause mark complete');
    expect(completedSession?.completed).toBe(true);
  } finally {
    await cleanup();
  }
});

test('pause session wrap keep working resumes the same active session', async () => {
  const { page, cleanup } = await launchApp({ background: false });

  try {
    await startFreeflowSession(page, 'pause keep working');
    await exitCompactMode(page);
    const sessionIdBefore = await page.evaluate(async () => {
      const timerState = await window.electronAPI.storeGet('timerState');
      return timerState?.currentSessionId || null;
    });
    expect(sessionIdBefore).toBeTruthy();

    await page.getByRole('button', { name: 'Pause Timer' }).click();
    await expectPauseSessionPrompt(page, 'pause keep working');
    await page.getByTestId('post-session-primary').click();
    await page.getByRole('button', { name: 'Freeflow' }).click();

    await expect(page.locator('.focus-hero')).toBeVisible();
    await expect(page.locator('.focus-hero')).toContainText('pause keep working');
    const stateAfter = await page.evaluate(async () => {
      const [timerState, sessions] = await Promise.all([
        window.electronAPI.storeGet('timerState'),
        window.electronAPI.storeGet('sessions'),
      ]);
      return {
        timerState,
        matchingCount: sessions.filter((session) => session?.task === 'pause keep working').length,
      };
    });
    expect(stateAfter.timerState?.isRunning).toBe(true);
    expect(stateAfter.timerState?.currentSessionId).toBe(sessionIdBefore);
    expect(stateAfter.matchingCount).toBe(1);
  } finally {
    await cleanup();
  }
});

test('long Freeflow pause can continue as a fresh timed countdown through compact and full sizes', async () => {
  const { page, cleanup } = await launchApp({
    background: true,
    seedConfig: {
      settings: {
        checkInEnabled: false,
      },
    },
  });

  try {
    await installTimeOffsetControl(page);
    await startFreeflowSession(page, 'long freeflow timed handoff');
    await setTimeOffset(page, ((8 * 60 * 60) + 10) * 1000);
    await expect.poll(() => readDisplayedTimerSeconds(page)).toBeGreaterThanOrEqual((8 * 60 * 60) + 10);

    await page.locator('.pill-timer-button').click();
    await page.locator('button[title="Pause"]').click();
    await expect.poll(() => readWindowMode(page), { timeout: 7000 }).toBe('full');
    await expectPauseSessionPrompt(page, 'long freeflow timed handoff');

    await page.getByTestId('post-session-primary').click();
    await setNumberInputValue(page.getByTestId('post-session-keep-working-minutes'), 25);
    await page.getByRole('button', { name: 'Start timed session' }).click();

    await expect.poll(() => readWindowMode(page), { timeout: 7000 }).toBe('pill');
    await expect.poll(() => readDisplayedTimerSeconds(page)).toBeGreaterThanOrEqual(1498);
    await expect.poll(() => readDisplayedTimerSeconds(page)).toBeLessThanOrEqual(1500);

    const timedBefore = await readDisplayedTimerSeconds(page);
    await setTimeOffset(page, (((8 * 60 * 60) + 20) * 1000));
    await expect.poll(() => readDisplayedTimerSeconds(page)).toBeLessThanOrEqual(timedBefore - 9);

    for (let transition = 0; transition < 3; transition += 1) {
      await exitCompactMode(page);
      await expect(page.locator('.focus-hero')).toContainText('long freeflow timed handoff');
      await expect(page.locator('.focus-hero__clock')).toHaveText(/^\d{2}:\d{2}$/);
      await page.locator('button[aria-label="Enter Compact Mode"]').click();
      await expect.poll(() => readWindowMode(page), { timeout: 7000 }).toBe('pill');
      await expect(page.locator('.pill-timer')).toHaveText(/^\d{2}:\d{2}$/);
    }

    const timerState = await page.evaluate(() => window.electronAPI.storeGet('timerState'));
    expect(timerState?.mode).toBe('timed');
    expect(timerState?.isRunning).toBe(true);
    expect(timerState?.initialTime).toBeGreaterThan((8 * 60 * 60) + (25 * 60));
  } finally {
    await cleanup();
  }
});

test('pause session wrap Save and continue later saves a kept session and clears the active timer', async () => {
  const { electronApp, page, cleanup } = await launchApp({ background: false });

  try {
    await startFreeflowSession(page, 'pause save for later');
    await exitCompactMode(page);
    await page.getByRole('button', { name: 'Pause Timer' }).click();
    await expectPauseSessionPrompt(page, 'pause save for later');
    await page.getByTestId('post-session-done').click();
    await expect(page.getByRole('heading', { name: 'Save and continue later' })).toBeVisible();
    await fillSplitSessionNotes(page, {
      nextSteps: 'return through the saved handoff',
      recap: 'paused work is safely saved',
    });
    await page.getByRole('button', { name: 'Save for later' }).click();

    await expect.poll(async () => JSON.stringify(await readWindowVisibilityState(electronApp)), { timeout: 7000 })
      .toBe(JSON.stringify({ mainVisible: false, floatingVisible: true }));
    const floatingWindow = await waitForFloatingWindow(electronApp);
    await expect(floatingWindow.locator('#icon-button')).toBeVisible();
    await expect.poll(async () => floatingWindow.evaluate(() => document.body.dataset.mode), { timeout: 7000 })
      .toBe('icon');
    const savedState = await page.evaluate(async () => {
      const [timerState, sessions] = await Promise.all([
        window.electronAPI.storeGet('timerState'),
        window.electronAPI.storeGet('sessions'),
      ]);
      const matchingSession = sessions.find((session) => session?.task === 'pause save for later') || null;
      return { timerState, matchingSession };
    });
    expect(savedState.timerState?.timerVisible).toBe(false);
    expect(savedState.timerState?.isRunning).toBe(false);
    expect(savedState.matchingSession?.kept).toBe(true);
    expect(savedState.matchingSession?.completed).toBe(false);
    expect(savedState.matchingSession?.nextSteps).toBe('');
    expect(savedState.matchingSession?.recap).toBe('return through the saved handoff\n\npaused work is safely saved');
  } finally {
    await cleanup();
  }
});

test('fullscreen hero keeps timed session context after exiting compact mode', async () => {
  const { page, cleanup } = await launchApp({ background: false });

  try {
    await startTimedSession(page, 'timed hero state', 5);
    await exitCompactMode(page);
    await expect(page.locator('.focus-hero')).toBeVisible();
    await expect(page.locator('.focus-hero')).toContainText('timed hero state');
    await expect(page.locator('.focus-hero__clock')).toHaveText(/^\d{1,2}:\d{2}$/);
  } finally {
    await cleanup();
  }
});

test("session builder completion opens What's next with queued tasks first", async () => {
  const rendererErrors = [];
  const { page, cleanup } = await launchApp({
    background: true,
    onPage: (activePage) => captureRendererErrors(activePage, rendererErrors),
    seedConfig: {
      settings: {
        theme: 'dark',
        themeManual: true,
      },
      sessions: [{
        id: 'saved-before-queue',
        task: 'Saved To-Do item',
        durationMinutes: 12,
        mode: 'freeflow',
        completed: false,
        kept: true,
        notes: '',
        createdAt: '2026-09-01T12:00:00.000Z',
      }],
    },
  });

  try {
    await setTaskComposerValue(page, 'Prepare launch email');
    await expect(page.getByTestId('session-builder')).toBeVisible();
    await expect(page.getByText('Focusing on:')).toHaveCount(0);
    await expect(page.getByTestId('session-builder-quick-start')).toBeVisible();
    await expect(page.getByTestId('session-builder-add-subtask')).toBeVisible();
    await expect(page.getByTestId('draft-task-next')).toBeVisible();
    await expect(page.getByTestId('draft-task-next')).toHaveText('Choose time');
    await expect(page.getByText('Next-up tasks')).toBeVisible();
    await expect.poll(async () => {
      const quickStartBox = await page.getByTestId('session-builder-quick-start').boundingBox();
      const chooseTimeBox = await page.getByTestId('draft-task-next').boundingBox();
      return Boolean(
        quickStartBox
        && chooseTimeBox
        && quickStartBox.x < chooseTimeBox.x
        && Math.abs(quickStartBox.y - chooseTimeBox.y) <= 6,
      );
    }).toBe(true);

    await page.getByTestId('session-builder-add-subtask').click();
    await setTextControlValue(page, page.getByTestId('session-builder-subtask-input').nth(0), 'Draft subject line');
    await page.getByTestId('session-builder-add-subtask').click();
    await setTextControlValue(page, page.getByTestId('session-builder-subtask-input').nth(1), 'Polish hero copy');
    await page.getByTestId('session-builder-add-next').click();
    await setTextControlValue(page, page.getByTestId('session-builder-next-input').nth(0), 'Update Product Hunt checklist');
    await page.getByTestId('session-builder-add-next').click();
    await setTextControlValue(page, page.getByTestId('session-builder-next-input').nth(1), 'Schedule launch follow-up');

    await expect(page.getByTestId('session-builder-subtask-input')).toHaveCount(2);
    await expect(page.getByTestId('session-builder-next-input')).toHaveCount(2);

    await page.getByTestId('draft-task-next').click();
    await expect(page.locator('.start-chooser')).toBeVisible();
    await expect(page.getByTestId('start-chooser-back')).toBeVisible();
    await expect(page.getByTestId('session-builder-add-subtask')).toHaveCount(0);
    await page.getByTestId('start-chooser-back').click();
    await expect(page.getByTestId('session-builder')).toBeVisible();
    await expect(page.locator('.start-chooser')).toHaveCount(0);
    await page.getByTestId('draft-task-next').click();
    await page.getByRole('button', { name: 'Freeflow' }).click();
    await expect.poll(() => readWindowMode(page)).toBe('pill');

    await expect.poll(async () => {
      const currentTask = await page.evaluate(() => window.electronAPI.storeGet('currentTask'));
      const plan = currentTask?.taskPlan || {};
      const active = Array.isArray(plan.items) ? plan.items.find((item) => item.id === plan.activeTaskId) : null;
      const next = Array.isArray(plan.items) ? plan.items.find((item) => item.id !== plan.activeTaskId) : null;
      return JSON.stringify({
        task: currentTask?.text || '',
        activeTitle: active?.title || '',
        subtaskTitles: (active?.subtasks || []).map((item) => item.title),
        nextTitle: next?.title || '',
      });
    }).toBe(JSON.stringify({
      task: 'Prepare launch email',
      activeTitle: 'Prepare launch email',
      subtaskTitles: ['Draft subject line', 'Polish hero copy'],
      nextTitle: 'Update Product Hunt checklist',
    }));

    await exitCompactMode(page);
    await expect(page.getByTestId('running-task-plan')).toBeVisible();
    await expect(page.getByTestId('running-plan-builder-toggle')).toBeVisible();
    await expect(page.getByTestId('running-plan-builder-toggle')).toContainText('Add/View subtasks or next-up tasks');
    await expect(page.getByTestId('running-plan-subtask-input')).toHaveCount(0);
    await page.getByTestId('running-plan-builder-toggle').click();
    await expect(page.getByTestId('running-plan-subtask-input').nth(0)).toHaveValue('Draft subject line');
    await expect(page.getByTestId('running-plan-subtask-input').nth(1)).toHaveValue('Polish hero copy');
    await expect(page.getByTestId('running-plan-next-input').nth(0)).toHaveValue('Update Product Hunt checklist');
    await expect(page.getByTestId('running-plan-next-input').nth(1)).toHaveValue('Schedule launch follow-up');

    await page.getByTestId('running-plan-subtask-checkbox').nth(0).check();
    await expect(page.getByTestId('task-plan-complete-prompt')).toHaveCount(0);
    await page.getByTestId('running-plan-subtask-checkbox').nth(1).check();
    await expect(page.getByTestId('task-plan-complete-prompt')).toBeVisible();
    await expect(page.getByTestId('task-plan-complete-prompt')).toContainText('Mark Prepare launch email complete?');

    await page.getByTestId('task-plan-complete-prompt').getByRole('button', { name: 'Mark complete' }).click();
    await expectWhatsNextPrompt(page);
    await expect(page.getByTestId('task-plan-transition')).toHaveCount(0);
    await expect(page.locator(REENTRY_TASK_INPUT_SELECTOR)).toHaveValue('');
    await page.getByRole('button', { name: 'Open To-Do', exact: true }).click();
    const queuedTasks = page.getByTestId('todo-queued-task');
    await expect(queuedTasks).toHaveCount(2);
    await expect(queuedTasks.nth(0)).toContainText('Update Product Hunt checklist');
    await expect(queuedTasks.nth(1)).toContainText('Schedule launch follow-up');
    await expect(queuedTasks.nth(0)).toContainText('Up next');
    await expect(page.getByText('Saved To-Do item', { exact: true })).toBeVisible();
    await captureCompactStateScreenshot(page, 'todo-queued-before-saved.png');

    await expect.poll(async () => page.evaluate(async () => {
      const [currentTask, timerState, sessions] = await Promise.all([
        window.electronAPI.storeGet('currentTask'),
        window.electronAPI.storeGet('timerState'),
        window.electronAPI.storeGet('sessions'),
      ]);
      const completedSession = (sessions || []).find((session) => session?.task === 'Prepare launch email');
      return JSON.stringify({
        currentTask: currentTask?.text || '',
        isRunning: Boolean(timerState?.isRunning),
        completed: Boolean(completedSession?.completed),
        completedPlanTask: Boolean(completedSession?.taskPlan?.items?.[0]?.completed),
      });
    })).toBe(JSON.stringify({
      currentTask: '',
      isRunning: false,
      completed: true,
      completedPlanTask: true,
    }));

    await queuedTasks.nth(0).locator('.history-queued-task__start').click();
    await expect(page.locator(REENTRY_TASK_INPUT_SELECTOR)).toHaveValue('Update Product Hunt checklist');
    await page.getByRole('button', { name: 'Freeflow' }).click();
    await expect.poll(async () => {
      const currentTask = await page.evaluate(() => window.electronAPI.storeGet('currentTask'));
      const planItems = Array.isArray(currentTask?.taskPlan?.items) ? currentTask.taskPlan.items : [];
      return JSON.stringify({
        task: currentTask?.text || '',
        queue: planItems.map((item) => item.title),
      });
    }).toBe(JSON.stringify({
      task: 'Update Product Hunt checklist',
      queue: ['Update Product Hunt checklist', 'Schedule launch follow-up'],
    }));
    expect(rendererErrors).toEqual([]);
  } finally {
    await cleanup();
  }
});

test('session builder quick start begins freeflow from the planning page', async () => {
  const { page, cleanup } = await launchApp({ background: false });

  try {
    await setTaskComposerValue(page, 'Quick start planned task');
    await page.getByTestId('session-builder-add-subtask').click();
    await setTextControlValue(page, page.getByTestId('session-builder-subtask-input').nth(0), 'Small first step');

    await page.getByTestId('session-builder-quick-start').click();
    await expect(page.locator('.start-chooser')).toHaveCount(0);
    await expect.poll(() => readWindowMode(page)).toBe('pill');

    await expect.poll(async () => {
      const [currentTask, timerState] = await Promise.all([
        page.evaluate(() => window.electronAPI.storeGet('currentTask')),
        page.evaluate(() => window.electronAPI.storeGet('timerState')),
      ]);
      const plan = currentTask?.taskPlan || {};
      const active = Array.isArray(plan.items) ? plan.items.find((item) => item.id === plan.activeTaskId) : null;
      return JSON.stringify({
        task: currentTask?.text || '',
        mode: timerState?.mode || '',
        isRunning: Boolean(timerState?.isRunning),
        subtask: active?.subtasks?.[0]?.title || '',
      });
    }).toBe(JSON.stringify({
      task: 'Quick start planned task',
      mode: 'freeflow',
      isRunning: true,
      subtask: 'Small first step',
    }));
  } finally {
    await cleanup();
  }
});

test('completing a focused subtask keeps its parent and sibling steps open', async () => {
  const { page, cleanup } = await launchApp({ background: true });

  try {
    await setTaskComposerValue(page, 'Focused subtask parent');
    await page.getByTestId('session-builder-add-subtask').click();
    await setTextControlValue(page, page.getByTestId('session-builder-subtask-input').nth(0), 'Focused first step');
    await page.getByTestId('session-builder-add-subtask').click();
    await setTextControlValue(page, page.getByTestId('session-builder-subtask-input').nth(1), 'Sibling step');

    await page.getByTestId('session-builder-quick-start').click();
    await expect.poll(() => readWindowMode(page)).toBe('pill');

    await page.locator('.pill-task').click();
    await page.getByTestId('compact-plan-subtask-focus').first().click();
    await exitCompactMode(page);

    await expect(page.getByRole('button', { name: 'Complete Step' })).toBeVisible();
    await page.getByRole('button', { name: 'Complete Step' }).click();
    await expect(page.getByText('Complete this step?')).toBeVisible();
    await expect(page.getByText(/Your main task and other steps will stay open/)).toBeVisible();
    await page.getByRole('button', { name: 'Complete step', exact: true }).click();

    await expect.poll(async () => page.evaluate(async () => {
      const [currentTask, timerState, sessions] = await Promise.all([
        window.electronAPI.storeGet('currentTask'),
        window.electronAPI.storeGet('timerState'),
        window.electronAPI.storeGet('sessions'),
      ]);
      const plan = currentTask?.taskPlan || {};
      const active = Array.isArray(plan.items) ? plan.items.find((item) => item.id === plan.activeTaskId) : null;
      const session = (sessions || []).find((item) => item?.task === 'Focused subtask parent');
      return JSON.stringify({
        parentCompleted: Boolean(active?.completed),
        activeSubtaskId: plan.activeSubtaskId || null,
        subtaskCompletion: (active?.subtasks || []).map((item) => item.completed === true),
        sessionCompleted: Boolean(session?.completed),
        timerRunning: Boolean(timerState?.isRunning),
      });
    })).toBe(JSON.stringify({
      parentCompleted: false,
      activeSubtaskId: null,
      subtaskCompletion: [true, false],
      sessionCompleted: false,
      timerRunning: true,
    }));
  } finally {
    await cleanup();
  }
});

test("normal completion routes a next-up-only plan to What's next", async () => {
  const { page, cleanup } = await launchApp({ background: false });

  try {
    await setTaskComposerValue(page, 'Primary without subtasks');
    await page.getByTestId('session-builder-add-next').click();
    await setTextControlValue(page, page.getByTestId('session-builder-next-input').nth(0), 'Follow-up task');

    await page.locator(TASK_INPUT_SELECTOR).press('Enter');
    await page.getByRole('button', { name: 'Freeflow' }).click();
    await expect.poll(() => readWindowMode(page)).toBe('pill');

    await exitCompactMode(page);
    await page.getByRole('button', { name: 'Complete Task' }).click();
    await page.getByRole('button', { name: 'Mark complete' }).click();

    await expectWhatsNextPrompt(page);
    await expect(page.getByTestId('task-plan-transition')).toHaveCount(0);
    await page.getByRole('button', { name: 'Open To-Do', exact: true }).click();
    const queuedTasks = page.getByTestId('todo-queued-task');
    await expect(queuedTasks).toHaveCount(1);
    await expect(queuedTasks.first()).toContainText('Follow-up task');
    await expect(page.locator(REENTRY_TASK_INPUT_SELECTOR)).toHaveValue('');

    await expect.poll(async () => page.evaluate(async () => {
      const [currentTask, timerState, sessions] = await Promise.all([
        window.electronAPI.storeGet('currentTask'),
        window.electronAPI.storeGet('timerState'),
        window.electronAPI.storeGet('sessions'),
      ]);
      const completedSession = (sessions || []).find((session) => session?.task === 'Primary without subtasks');
      return JSON.stringify({
        currentTask: currentTask?.text || '',
        isRunning: Boolean(timerState?.isRunning),
        completed: Boolean(completedSession?.completed),
        completedPlanTask: Boolean(completedSession?.taskPlan?.items?.[0]?.completed),
      });
    })).toBe(JSON.stringify({
      currentTask: '',
      isRunning: false,
      completed: true,
      completedPlanTask: true,
    }));

    await queuedTasks.first().locator('.history-queued-task__start').click();
    await expect(page.locator(REENTRY_TASK_INPUT_SELECTOR)).toHaveValue('Follow-up task');
  } finally {
    await cleanup();
  }
});

test('session builder compact preview reveals current plan detail', async () => {
  const { electronApp, page, cleanup } = await launchApp({ background: false });

  try {
    await setTaskComposerValue(page, 'Compact planned task');
    await page.getByTestId('session-builder-add-subtask').click();
    await setTextControlValue(page, page.getByTestId('session-builder-subtask-input').nth(0), 'Draft opener');
    await page.getByTestId('session-builder-add-next').click();
    await setTextControlValue(page, page.getByTestId('session-builder-next-input').nth(0), 'Review launch metrics');

    await page.locator(TASK_INPUT_SELECTOR).press('Enter');
    await page.getByRole('button', { name: 'Freeflow' }).click();
    await expect.poll(() => readWindowMode(page)).toBe('pill');

    await expect(page.locator('.pill-task-plan-summary')).toContainText('1 subtask - 1 next');
    const timerButton = page.locator('.pill-timer-button');
    const timerBox = await timerButton.boundingBox();
    expect(timerBox).toBeTruthy();
    const boundsBeforeTimerPointerMove = await readMainWindowBounds(electronApp);
    expect(boundsBeforeTimerPointerMove).toBeTruthy();

    await page.mouse.move(timerBox.x + timerBox.width / 2, timerBox.y + timerBox.height / 2);
    await page.mouse.down();
    await page.mouse.move(timerBox.x + timerBox.width / 2 + 60, timerBox.y + timerBox.height / 2 + 14);
    await page.mouse.up();
    await page.waitForTimeout(150);

    const boundsAfterTimerPointerMove = await readMainWindowBounds(electronApp);
    expect(Math.abs(boundsAfterTimerPointerMove.x - boundsBeforeTimerPointerMove.x)).toBeLessThanOrEqual(2);
    expect(Math.abs(boundsAfterTimerPointerMove.y - boundsBeforeTimerPointerMove.y)).toBeLessThanOrEqual(2);

    const taskButton = page.locator('.pill-task');
    const taskBox = await taskButton.boundingBox();
    expect(taskBox).toBeTruthy();
    const boundsBeforeTaskPointerMove = await readMainWindowBounds(electronApp);
    expect(boundsBeforeTaskPointerMove).toBeTruthy();

    await page.mouse.move(taskBox.x + taskBox.width / 2, taskBox.y + taskBox.height / 2);
    await page.mouse.down();
    await page.mouse.move(taskBox.x + taskBox.width / 2 + 60, taskBox.y + taskBox.height / 2 + 14);
    await page.waitForTimeout(80);

    const boundsDuringTaskPointerMove = await readMainWindowBounds(electronApp);
    expect(Math.abs(boundsDuringTaskPointerMove.x - boundsBeforeTaskPointerMove.x)).toBeLessThanOrEqual(2);
    expect(Math.abs(boundsDuringTaskPointerMove.y - boundsBeforeTaskPointerMove.y)).toBeLessThanOrEqual(2);

    await page.mouse.up();
    await page.waitForTimeout(150);

    await expect(page.getByTestId('compact-task-plan-preview')).toBeVisible();
    const previewBox = await page.getByTestId('compact-task-plan-preview').boundingBox();
    const viewport = await page.evaluate(() => ({
      width: window.innerWidth,
      height: window.innerHeight,
    }));
    expect(previewBox).toBeTruthy();
    expect(viewport).toBeTruthy();
    expect(previewBox.x).toBeLessThanOrEqual(8);
    expect(viewport.width - previewBox.x - previewBox.width).toBeLessThanOrEqual(8);
    expect(Math.abs(viewport.height - (previewBox.y + previewBox.height))).toBeLessThanOrEqual(2);
    await expect(page.getByRole('button', { name: 'Hide tasks' })).toBeVisible();
    await page.getByRole('button', { name: 'Hide tasks' }).click();
    await expect(page.getByTestId('compact-task-plan-preview')).toHaveCount(0);
    await taskButton.click();
    await expect(page.getByTestId('compact-task-plan-preview')).toBeVisible();
    await expect(page.getByTestId('compact-task-plan-preview')).toContainText('Draft opener');
    await expect(page.getByTestId('compact-task-plan-preview')).toContainText('Next up');
    await expect(page.getByTestId('compact-task-plan-preview')).toContainText('Review launch metrics');

    const checkbox = page.getByTestId('compact-plan-subtask-checkbox').first();
    const checkboxBox = await checkbox.boundingBox();
    expect(checkboxBox).toBeTruthy();
    const boundsBeforePointerMove = await readMainWindowBounds(electronApp);
    expect(boundsBeforePointerMove).toBeTruthy();

    await page.mouse.move(checkboxBox.x + checkboxBox.width / 2, checkboxBox.y + checkboxBox.height / 2);
    await page.mouse.down();
    await page.mouse.move(checkboxBox.x + checkboxBox.width / 2 + 80, checkboxBox.y + checkboxBox.height / 2 + 22);
    await page.mouse.up();
    await page.waitForTimeout(150);

    const boundsAfterPointerMove = await readMainWindowBounds(electronApp);
    expect(Math.abs(boundsAfterPointerMove.x - boundsBeforePointerMove.x)).toBeLessThanOrEqual(2);
    expect(Math.abs(boundsAfterPointerMove.y - boundsBeforePointerMove.y)).toBeLessThanOrEqual(2);

    await checkbox.click();
    await expect(page.getByTestId('compact-task-plan-preview')).not.toContainText('Draft opener');
    await expect(page.getByTestId('compact-task-plan-preview')).toBeVisible();
    await expect(page.getByRole('button', { name: /Show completed \(1\)/ })).toBeVisible();

    await page.getByRole('button', { name: /Show completed \(1\)/ }).click();
    await expect(page.getByTestId('compact-task-plan-preview')).toContainText('Draft opener');
    await expect(page.getByTestId('compact-plan-subtask-checkbox').first()).toBeChecked();

    await page.getByRole('button', { name: 'Show less' }).click();
    await expect(page.getByTestId('compact-task-plan-preview')).not.toContainText('Draft opener');

    const nextCheckbox = page.getByTestId('compact-plan-next-checkbox').first();
    await nextCheckbox.click();
    await expect(page.getByTestId('compact-task-plan-preview')).not.toContainText('Review launch metrics');
  } finally {
    await cleanup();
  }
});

test('session builder restores plan details after restarting during a planned session', async () => {
  const storeDir = createStoreDir();
  let firstLaunch = null;
  let secondLaunch = null;

  try {
    firstLaunch = await launchApp({ background: false, storeDir });
    await setTaskComposerValue(firstLaunch.page, 'Restart planned task');
    await firstLaunch.page.getByTestId('session-builder-add-subtask').click();
    await setTextControlValue(firstLaunch.page, firstLaunch.page.getByTestId('session-builder-subtask-input').nth(0), 'Draft cold open');
    await firstLaunch.page.getByTestId('session-builder-add-next').click();
    await setTextControlValue(firstLaunch.page, firstLaunch.page.getByTestId('session-builder-next-input').nth(0), 'Review launch metrics');

    await firstLaunch.page.locator(TASK_INPUT_SELECTOR).press('Enter');
    await firstLaunch.page.getByRole('button', { name: 'Freeflow' }).click();
    await expect.poll(() => readWindowMode(firstLaunch.page)).toBe('pill');

    await expect.poll(async () => {
      const currentTask = await firstLaunch.page.evaluate(() => window.electronAPI.storeGet('currentTask'));
      const plan = currentTask?.taskPlan || {};
      const active = Array.isArray(plan.items) ? plan.items.find((item) => item.id === plan.activeTaskId) : null;
      const next = Array.isArray(plan.items) ? plan.items.find((item) => item.id !== plan.activeTaskId) : null;
      return JSON.stringify({
        task: currentTask?.text || '',
        subtask: active?.subtasks?.[0]?.title || '',
        next: next?.title || '',
      });
    }).toBe(JSON.stringify({
      task: 'Restart planned task',
      subtask: 'Draft cold open',
      next: 'Review launch metrics',
    }));

    await firstLaunch.cleanup({ deleteStoreDir: false });
    firstLaunch = null;

    const storedAfterQuit = JSON.parse(fs.readFileSync(path.join(storeDir, 'config.json'), 'utf8'));
    expect(storedAfterQuit.currentTask?.text).toBe('Restart planned task');
    expect(storedAfterQuit.currentTask?.taskPlan?.items?.[0]?.subtasks?.[0]?.title).toBe('Draft cold open');
    expect(storedAfterQuit.currentTask?.taskPlan?.items?.[1]?.title).toBe('Review launch metrics');

    secondLaunch = await launchApp({ background: false, storeDir });
    await expect(secondLaunch.page.locator(TASK_INPUT_SELECTOR)).toHaveValue('Restart planned task');

    await secondLaunch.page.getByRole('button', { name: 'Resume Timer' }).click();
    await expect.poll(async () => {
      const timerState = await secondLaunch.page.evaluate(() => window.electronAPI.storeGet('timerState'));
      return Boolean(timerState?.isRunning);
    }).toBe(true);
    if (await readWindowMode(secondLaunch.page) === 'pill') {
      await exitCompactMode(secondLaunch.page);
    }

    await expect(secondLaunch.page.getByTestId('running-task-plan')).toBeVisible();
    await secondLaunch.page.getByTestId('running-plan-builder-toggle').click();
    await expect(secondLaunch.page.getByTestId('running-plan-subtask-input').nth(0)).toHaveValue('Draft cold open');
    await expect(secondLaunch.page.getByTestId('running-plan-next-input').nth(0)).toHaveValue('Review launch metrics');
  } finally {
    if (firstLaunch) await firstLaunch.cleanup({ deleteStoreDir: false });
    if (secondLaunch) await secondLaunch.cleanup({ deleteStoreDir: false });
    removeStoreDir(storeDir);
  }
});

test('quitting while a timer is running restores the task with a paused timer on relaunch', async () => {
  const storeDir = createStoreDir();
  let firstLaunch = null;
  let secondLaunch = null;

  try {
    firstLaunch = await launchApp({ background: false, storeDir });
    await startFreeflowSession(firstLaunch.page, 'resume after quit');

    await firstLaunch.page.waitForTimeout(2200);
    const beforeQuitState = await firstLaunch.page.evaluate(async () => window.electronAPI.storeGet('timerState'));
    expect(beforeQuitState?.isRunning).toBe(true);

    await firstLaunch.cleanup({ deleteStoreDir: false });
    firstLaunch = null;

    const storedAfterQuit = JSON.parse(fs.readFileSync(path.join(storeDir, 'config.json'), 'utf8'));
    expect(storedAfterQuit.currentTask?.text).toBe('resume after quit');
    expect(storedAfterQuit.currentTask?.startedAt ?? null).toBeNull();
    expect(storedAfterQuit.timerState?.isRunning).toBe(false);
    expect(storedAfterQuit.timerState?.sessionStartedAt ?? null).toBeNull();
    expect(storedAfterQuit.timerState?.elapsedSeconds).toBeGreaterThanOrEqual(1);

    secondLaunch = await launchApp({ background: false, storeDir });

    await expect.poll(async () => {
      const timerState = await secondLaunch.page.evaluate(async () => window.electronAPI.storeGet('timerState'));
      return JSON.stringify({
        isRunning: timerState?.isRunning ?? null,
        sessionStartedAt: timerState?.sessionStartedAt ?? null,
      });
    }, { timeout: 7000 }).toBe(JSON.stringify({
      isRunning: false,
      sessionStartedAt: null,
    }));

    await expect.poll(
      () => readDisplayedTimerSeconds(secondLaunch.page),
      { timeout: 7000 },
    ).not.toBeNull();
    const firstDisplayedSeconds = await readDisplayedTimerSeconds(secondLaunch.page);
    await expect(secondLaunch.page.locator(TASK_INPUT_SELECTOR)).toHaveValue('resume after quit');

    await secondLaunch.page.waitForTimeout(1800);
    const secondDisplayedSeconds = await readDisplayedTimerSeconds(secondLaunch.page);
    expect(secondDisplayedSeconds).toBe(firstDisplayedSeconds);
  } finally {
    await firstLaunch?.cleanup({ deleteStoreDir: false });
    await secondLaunch?.cleanup({ deleteStoreDir: true });
  }
});

test('compact drag can clamp flush to the left work area edge', async () => {
  const { electronApp, page, cleanup } = await launchApp({ background: false });

  try {
    await startFreeflowSession(page, 'compact-left-edge');
    await page.evaluate(() => {
      window.electronAPI.pillDragStart();
      window.electronAPI.pillDragMove(-4000, 0);
      window.electronAPI.pillDragEnd();
    });

    await expect.poll(async () => electronApp.evaluate(({ BrowserWindow, screen }) => {
      const main = BrowserWindow.getAllWindows().find((win) => !win.webContents.getURL().includes('floating-icon.html'));
      if (!main) return false;
      const bounds = main.getBounds();
      const workArea = screen.getDisplayMatching(bounds).workArea;
      return Math.abs(bounds.x - workArea.x) <= 2;
    }), { timeout: 7000 }).toBe(true);
  } finally {
    await cleanup();
  }
});

test('compact drag can clamp flush to the top work area edge', async () => {
  const { electronApp, page, cleanup } = await launchApp({ background: false });

  try {
    await startFreeflowSession(page, 'compact-top-edge');
    await page.evaluate(() => {
      window.electronAPI.pillDragStart();
      window.electronAPI.pillDragMove(0, -4000);
      window.electronAPI.pillDragEnd();
    });

    await expect.poll(async () => electronApp.evaluate(({ BrowserWindow, screen }) => {
      const main = BrowserWindow.getAllWindows().find((win) => !win.webContents.getURL().includes('floating-icon.html'));
      if (!main) return false;
      const bounds = main.getBounds();
      const workArea = screen.getDisplayMatching(bounds).workArea;
      return Math.abs(bounds.y - workArea.y) <= 2;
    }), { timeout: 7000 }).toBe(true);
  } finally {
    await cleanup();
  }
});

test('manual exit from compact restores a usable full window running shell', async () => {
  const { electronApp, page, cleanup } = await launchApp({ background: false });

  try {
    await startFreeflowSession(page, 'compact-full-shell');
    await exitCompactMode(page);

    await expect.poll(() => readWindowMode(page), { timeout: 7000 }).toBe('full');
    await expect(page.getByText('compact-full-shell')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Pause Timer' })).toBeVisible();
    await expect.poll(async () => (await readMainWindowBounds(electronApp))?.width || 0, { timeout: 7000 })
      .toBeGreaterThanOrEqual(432);
    await expect.poll(async () => (await readMainWindowBounds(electronApp))?.height || 0, { timeout: 7000 })
      .toBeGreaterThanOrEqual(120);
  } finally {
    await cleanup();
  }
});

test('open parking lot shortcut exits compact mode before showing quick capture', async () => {
  const { electronApp, page, cleanup } = await launchApp();
  try {
    await triggerShortcutAction(electronApp, 'toggleCompact');
    await expect.poll(() => readWindowMode(page)).toBe('pill');

    await triggerShortcutAction(electronApp, 'openParkingLot');
    await expect(page.locator('[data-quick-capture-textarea]')).toBeVisible();
    await expect.poll(() => readWindowMode(page)).toBe('full');
  } finally {
    await cleanup();
  }
});

test('keep-for-later save restores the previous compact view and returns focus to the prior app', async () => {
  const { electronApp, page, cleanup } = await launchApp({ background: false });
  try {
    await triggerShortcutAction(electronApp, 'toggleCompact');
    await expect.poll(() => readWindowMode(page), { timeout: 7000 }).toBe('pill');

    await setE2EFrontmostApp(page, {
      bundleId: 'com.example.Writer',
      name: 'Writer',
    });

    await triggerShortcutAction(electronApp, {
      action: 'openParkingLot',
      focusReturnSource: 'parkingLot',
    });

    await expect(page.locator('[data-quick-capture-textarea]')).toBeVisible();
    await expect.poll(() => readWindowMode(page), { timeout: 7000 }).toBe('full');

    await page.locator('[data-quick-capture-textarea]').fill('return me to compact');
    await page.getByRole('button', { name: 'Save to Parking Lot (Enter)' }).click();

    await expect(page.locator('[data-quick-capture-textarea]')).toHaveCount(0);
    await expect.poll(() => readWindowMode(page), { timeout: 7000 }).toBe('pill');
    await expect.poll(async () => JSON.stringify(await readE2ELastActivatedApp(page)), { timeout: 7000 })
      .toBe(JSON.stringify({
        bundleId: 'com.example.Writer',
        name: 'Writer',
      }));
  } finally {
    await cleanup();
  }
});

test('freeflow check-in appears at the configured interval', async () => {
  const { page, cleanup } = await launchApp({
    seedConfig: {
      settings: {
        checkInEnabled: true,
        checkInIntervalFreeflow: 5,
      },
    },
  });

  try {
    await installTimeOffsetControl(page);
    await expect.poll(async () => {
      const settings = await page.evaluate(() => window.electronAPI.storeGet('settings'));
      return settings?.checkInIntervalFreeflow ?? null;
    }).toBe(5);

    await startFreeflowSession(page, 'checkin-interval');
    await setTimeOffset(page, 301000);

    await expect(page.getByText('Still focused on')).toBeVisible();
    await expect(page.getByText('checkin-interval?')).toBeVisible();
  } finally {
    await cleanup();
  }
});

test('freeflow check-in stays on the compact prompt surface and returns to compact after responding', async () => {
  const { page, cleanup } = await launchApp({
    seedConfig: {
      settings: {
        checkInEnabled: true,
        checkInIntervalFreeflow: 5,
      },
    },
  });

  try {
    await installTimeOffsetControl(page);
    await startFreeflowSession(page, 'compact-checkin-return');

    await setTimeOffset(page, 301000);

    await expect.poll(() => readWindowMode(page), { timeout: 7000 }).toBe('pill');
    await expect(page.locator('.checkin-popup-compact')).toBeVisible();
    await expect(page.getByText('Still focused on')).toBeVisible();
    await expect(page.getByText('compact-checkin-return?')).toBeVisible();

    await page.getByRole('button', { name: 'Yes' }).click();

    await expect(page.locator('.checkin-popup-compact')).toHaveCount(0);
    await expectCheckInToastMessage(page, FOCUSED_CHECKIN_MESSAGES);
    await expect(page.locator('.pill-success-cue--active')).toBeVisible();
    await expect.poll(() => readWindowMode(page), { timeout: 7000 }).toBe('pill');
  } finally {
    await cleanup();
  }
});

test('compact-origin global check-in yes brings Focana forward and returns focus to the prior app', async () => {
  const { electronApp, page, cleanup } = await launchApp({
    background: false,
    seedConfig: {
      settings: {
        checkInEnabled: true,
        checkInIntervalFreeflow: 5,
      },
    },
  });

  try {
    await installTimeOffsetControl(page);
    await startFreeflowSession(page, 'compact-global-checkin-yes');

    await setE2EFrontmostApp(page, {
      bundleId: 'com.example.Writer',
      name: 'Writer',
    });

    await setTimeOffset(page, 301000);

    await expect.poll(async () => readE2ELastBringToFrontPayload(page), { timeout: 7000 })
      .toEqual({ focusReturnSource: 'checkin' });
    await expect.poll(() => readWindowMode(page), { timeout: 7000 }).toBe('pill');
    await expect(page.locator('.checkin-popup-compact')).toBeVisible();
    await expect(page.getByText('Still focused on')).toBeVisible();
    await expect(page.getByText('compact-global-checkin-yes?')).toBeVisible();

    await triggerCheckInYesShortcut(electronApp, {
      action: 'focused',
      focusReturnSource: 'checkin',
    });

    await expect(page.locator('.checkin-popup-compact')).toHaveCount(0);
    await expectCheckInToastMessage(page, FOCUSED_CHECKIN_MESSAGES);
    await expect(page.locator('.pill-success-cue--active')).toBeVisible();
    await expect.poll(() => readWindowMode(page), { timeout: 7000 }).toBe('pill');
    await expect.poll(async () => JSON.stringify(await readE2ELastActivatedApp(page)), { timeout: 7000 })
      .toBe(JSON.stringify({
        bundleId: 'com.example.Writer',
        name: 'Writer',
      }));
  } finally {
    await cleanup();
  }
});

test('freeflow compact-origin check-in expands to the full detour flow after No and returns to compact on dismiss', async () => {
  const { page, cleanup } = await launchApp({
    seedConfig: {
      settings: {
        checkInEnabled: true,
        checkInIntervalFreeflow: 5,
      },
    },
  });

  try {
    await installTimeOffsetControl(page);
    await startFreeflowSession(page, 'compact-checkin-detour');

    await setTimeOffset(page, 301000);

    await expect.poll(() => readWindowMode(page), { timeout: 7000 }).toBe('pill');
    await expect(page.locator('.checkin-popup-compact')).toBeVisible();
    await expect(page.getByText('Still focused on')).toBeVisible();
    await expect(page.getByText('compact-checkin-detour?')).toBeVisible();

    await page.getByRole('button', { name: 'No', exact: true }).click();

    await expect.poll(() => readWindowMode(page), { timeout: 7000 }).toBe('full');
    await expect(page.locator('.checkin-popup-compact')).toHaveCount(0);
    await expect(page.getByText('What happened?')).toBeVisible();

    await page.getByRole('button', { name: 'Took a detour' }).click();
    await expect(page.getByRole('button', { name: 'Jot it down' })).toBeVisible();
    await page.locator('button[title="Dismiss"]').click();

    await expect.poll(() => readWindowMode(page), { timeout: 7000 }).toBe('pill');
  } finally {
    await cleanup();
  }
});

test('freeflow check-in still uses the full prompt surface when compact mode is not active', async () => {
  const { page, cleanup } = await launchApp({
    seedConfig: {
      settings: {
        checkInEnabled: true,
        checkInIntervalFreeflow: 5,
      },
    },
  });

  try {
    await installTimeOffsetControl(page);
    await startFreeflowSession(page, 'full-window-checkin');
    await exitCompactMode(page);

    await setTimeOffset(page, 301000);

    await expect.poll(() => readWindowMode(page), { timeout: 7000 }).toBe('full');
    await expect(page.locator('.checkin-popup-compact')).toHaveCount(0);
    await expect(page.getByText('Still focused on')).toBeVisible();
    await expect(page.getByText('full-window-checkin?')).toBeVisible();
  } finally {
    await cleanup();
  }
});

test('freeflow full-window check-in shows a positive message after Yes', async () => {
  const { page, cleanup } = await launchApp({
    seedConfig: {
      settings: {
        checkInEnabled: true,
        checkInIntervalFreeflow: 5,
      },
    },
  });

  try {
    await installTimeOffsetControl(page);
    await startFreeflowSession(page, 'full-window-checkin-focused');
    await exitCompactMode(page);

    await setTimeOffset(page, 301000);

    await expect.poll(() => readWindowMode(page), { timeout: 7000 }).toBe('full');
    await expect(page.getByText('Still focused on')).toBeVisible();
    await expect(page.getByText('full-window-checkin-focused?')).toBeVisible();

    await page.getByRole('button', { name: 'Yes' }).click();

    await expectCheckInToastMessage(page, FOCUSED_CHECKIN_MESSAGES);
    await expect.poll(() => readWindowMode(page), { timeout: 7000 }).toBe('full');
  } finally {
    await cleanup();
  }
});

test('freeflow full-window check-in opens and dismisses the detour flow after No', async () => {
  const { page, cleanup } = await launchApp({
    seedConfig: {
      settings: {
        checkInEnabled: true,
        checkInIntervalFreeflow: 5,
      },
    },
  });

  try {
    await installTimeOffsetControl(page);
    await startFreeflowSession(page, 'full-window-checkin-detour');
    await exitCompactMode(page);

    await setTimeOffset(page, 301000);

    await expect.poll(() => readWindowMode(page), { timeout: 7000 }).toBe('full');
    await expect(page.getByText('Still focused on')).toBeVisible();
    await expect(page.getByText('full-window-checkin-detour?')).toBeVisible();

    await page.getByRole('button', { name: 'No', exact: true }).click();

    await expect(page.getByText('What happened?')).toBeVisible();
    await page.getByRole('button', { name: 'Took a detour' }).click();
    await expect(page.getByRole('button', { name: 'Jot it down' })).toBeVisible();
    await page.locator('button[title="Dismiss"]').click();

    await expect(page.getByText('What happened?')).toHaveCount(0);
    await expect(page.locator('.toast-checkin')).toHaveCount(0);
    await expect.poll(() => readWindowMode(page), { timeout: 7000 }).toBe('full');
  } finally {
    await cleanup();
  }
});

test("freeflow full-window check-in hands off directly into What's next after Finished", async () => {
  const { page, cleanup } = await launchApp({
    seedConfig: {
      settings: {
        checkInEnabled: true,
        checkInIntervalFreeflow: 5,
      },
    },
  });

  try {
    await installTimeOffsetControl(page);
    await startFreeflowSession(page, 'full-window-checkin-finished');
    await exitCompactMode(page);
    await installAttentionPulseObserver(page);

    await setTimeOffset(page, 301000);

    await expect.poll(() => readWindowMode(page), { timeout: 7000 }).toBe('full');
    await expect(page.getByText('Still focused on')).toBeVisible();
    await expect(page.getByText('full-window-checkin-finished?')).toBeVisible();

    await page.getByRole('button', { name: 'No', exact: true }).click();
    await expect(page.getByText('What happened?')).toBeVisible();
    await page.evaluate(() => {
      window.__focanaE2EAttentionPulseHits = [];
    });
    await page.getByRole('button', { name: 'Finished' }).click();

    await expect(page.getByRole('region', { name: 'Session Wrap' })).toHaveCount(0);
    await expect(page.getByRole('heading', { name: 'Start a new task' })).toHaveCount(0);
    await expect(page.getByText('What should happen to')).toHaveCount(0);
    await expectWhatsNextPrompt(page);
    await page.waitForTimeout(900);
    await expect(page.locator('.animate-pulse-gentle, .animate-pulse-celebration, .reentry-prompt--attention, .task-composer--reentry-strong')).toHaveCount(0);
    const savedSessions = await page.evaluate(() => window.electronAPI.storeGet('sessions'));
    const completedSession = savedSessions.find((session) => session?.task === 'full-window-checkin-finished');
    expect(completedSession?.completed).toBe(true);
    await expect.poll(() => readWindowMode(page), { timeout: 7000 }).toBe('full');
  } finally {
    await cleanup();
  }
});

test('missed freeflow check-in logs the miss without pausing the timer', async () => {
  const { page, cleanup } = await launchApp({
    seedConfig: {
      settings: {
        checkInEnabled: true,
        checkInIntervalFreeflow: 5,
      },
    },
  });

  try {
    await installTimeOffsetControl(page);
    await startFreeflowSession(page, 'missed-checkin-keeps-running');
    await exitCompactMode(page);

    const checkInAt = 301000;
    await setTimeOffset(page, checkInAt);

    await expect.poll(() => readWindowMode(page), { timeout: 7000 }).toBe('full');
    await expect(page.getByText('Still focused on')).toBeVisible();
    await expect(page.getByText('missed-checkin-keeps-running?')).toBeVisible();

    await setTimeOffset(page, checkInAt + 61000);
    await expect(page.getByText('Still focused on')).toHaveCount(0, { timeout: 7000 });
    await expect(page.getByRole('heading', { name: 'Ready to resume?' })).toHaveCount(0);

    const activeState = await page.evaluate(() => window.electronAPI.storeGet('timerState'));
    expect(activeState?.timerVisible).toBe(true);
    expect(activeState?.isRunning).toBe(true);
    expect(activeState?.currentSessionId).toBeTruthy();

    const missedRows = await page.evaluate((sessionId) => (
      window.electronAPI.checkInGetBySession(sessionId)
    ), activeState.currentSessionId);
    expect(missedRows.filter((row) => row?.status === 'missed')).toHaveLength(1);

    const oldResumeRetryAt = checkInAt + 61000 + (3 * 60 * 1000) + 1000;
    await setTimeOffset(page, oldResumeRetryAt);
    await expect(page.getByRole('heading', { name: 'Ready to resume?' })).toHaveCount(0);
    await expect.poll(async () => {
      const timerState = await page.evaluate(() => window.electronAPI.storeGet('timerState'));
      return JSON.stringify({
        timerVisible: timerState?.timerVisible ?? null,
        isRunning: timerState?.isRunning ?? null,
        currentSessionId: timerState?.currentSessionId ?? null,
      });
    }, { timeout: 7000 }).toBe(JSON.stringify({
      timerVisible: true,
      isRunning: true,
      currentSessionId: activeState.currentSessionId,
    }));
  } finally {
    await cleanup();
  }
});

test('freeflow check-in restores from floating minimize and snaps back to the nearest corner after detour dismiss', async () => {
  const { electronApp, page, cleanup } = await launchApp({
    background: false,
    seedConfig: {
      settings: {
        checkInEnabled: true,
        checkInIntervalFreeflow: 5,
      },
    },
  });

  try {
    await installTimeOffsetControl(page);
    await startFreeflowSession(page, 'floating-checkin-return');
    await exitCompactMode(page);

    await page.evaluate(() => {
      window.electronAPI.toggleFloatingMinimize();
    });

    await expect.poll(async () => JSON.stringify(await readWindowVisibilityState(electronApp)), { timeout: 7000 })
      .toBe(JSON.stringify({ mainVisible: false, floatingVisible: true }));

    await expect.poll(() => electronApp.windows().filter((win) => win.url().includes('floating-icon.html')).length, { timeout: 7000 })
      .toBeGreaterThan(0);
    const floatingWindow = electronApp.windows().find((win) => win.url().includes('floating-icon.html'));
    expect(floatingWindow).toBeTruthy();

    const baseFloatingBounds = await readFloatingWindowBounds(electronApp);
    expect(baseFloatingBounds).toBeTruthy();

    await floatingWindow.evaluate(() => {
      window.floatingAPI.dragStart();
      window.floatingAPI.dragMove(-150, 110);
      window.floatingAPI.dragEnd();
    });

    await expect.poll(async () => {
      const nextBounds = await readFloatingWindowBounds(electronApp);
      return JSON.stringify({
        x: nextBounds?.x || 0,
        y: nextBounds?.y || 0,
      });
    }).not.toBe(JSON.stringify({
      x: baseFloatingBounds.x,
      y: baseFloatingBounds.y,
    }));

    await setTimeOffset(page, 301000);

    await expect.poll(() => readWindowMode(page), { timeout: 7000 }).toBe('pill');
    await expect.poll(async () => JSON.stringify(await readWindowVisibilityState(electronApp)), { timeout: 7000 })
      .toBe(JSON.stringify({ mainVisible: true, floatingVisible: false }));
    await expect(page.locator('.checkin-popup-compact')).toBeVisible();
    await expect(page.getByText('Still focused on')).toBeVisible();
    await expect(page.getByText('floating-checkin-return?')).toBeVisible();

    await page.getByRole('button', { name: 'No', exact: true }).click();
    await expect.poll(() => readWindowMode(page), { timeout: 7000 }).toBe('full');
    await expect(page.getByText('What happened?')).toBeVisible();
    await page.getByRole('button', { name: 'Took a detour' }).click();
    await expect(page.getByRole('button', { name: 'Jot it down' })).toBeVisible();
    await page.locator('button[title="Dismiss"]').click();

    await expect.poll(async () => JSON.stringify(await readWindowVisibilityState(electronApp)), { timeout: 7000 })
      .toBe(JSON.stringify({ mainVisible: false, floatingVisible: true }));
    await expect.poll(() => floatingWindowMatchesNearestCorner(electronApp), { timeout: 7000 }).toBe(true);
  } finally {
    await cleanup();
  }
});

test('freeflow check-in restores from floating minimize and snaps back to the nearest corner after confirming focus', async () => {
  const { electronApp, page, cleanup } = await launchApp({
    background: false,
    seedConfig: {
      settings: {
        checkInEnabled: true,
        checkInIntervalFreeflow: 5,
      },
    },
  });

  try {
    await installTimeOffsetControl(page);
    await startFreeflowSession(page, 'floating-checkin-focused-return');
    await exitCompactMode(page);

    await page.evaluate(() => {
      window.electronAPI.toggleFloatingMinimize();
    });

    await expect.poll(async () => JSON.stringify(await readWindowVisibilityState(electronApp)), { timeout: 7000 })
      .toBe(JSON.stringify({ mainVisible: false, floatingVisible: true }));

    await expect.poll(() => electronApp.windows().filter((win) => win.url().includes('floating-icon.html')).length, { timeout: 7000 })
      .toBeGreaterThan(0);
    const floatingWindow = electronApp.windows().find((win) => win.url().includes('floating-icon.html'));
    expect(floatingWindow).toBeTruthy();

    const baseFloatingBounds = await readFloatingWindowBounds(electronApp);
    expect(baseFloatingBounds).toBeTruthy();

    await floatingWindow.evaluate(() => {
      window.floatingAPI.dragStart();
      window.floatingAPI.dragMove(-140, 100);
      window.floatingAPI.dragEnd();
    });

    await expect.poll(async () => {
      const nextBounds = await readFloatingWindowBounds(electronApp);
      return JSON.stringify({
        x: nextBounds?.x || 0,
        y: nextBounds?.y || 0,
      });
    }).not.toBe(JSON.stringify({
      x: baseFloatingBounds.x,
      y: baseFloatingBounds.y,
    }));

    await setTimeOffset(page, 301000);

    await expect.poll(() => readWindowMode(page), { timeout: 7000 }).toBe('pill');
    await expect.poll(async () => JSON.stringify(await readWindowVisibilityState(electronApp)), { timeout: 7000 })
      .toBe(JSON.stringify({ mainVisible: true, floatingVisible: false }));
    await expect(page.locator('.checkin-popup-compact')).toBeVisible();
    await expect(page.getByText('Still focused on')).toBeVisible();
    await expect(page.getByText('floating-checkin-focused-return?')).toBeVisible();

    await page.getByRole('button', { name: 'Yes' }).click();

    await expect(page.locator('.checkin-popup-compact')).toHaveCount(0);
    await expectCheckInToastMessage(page, FOCUSED_CHECKIN_MESSAGES);
    await expect(page.locator('.pill-success-cue--active')).toBeVisible();
    await expect.poll(async () => JSON.stringify(await readWindowVisibilityState(electronApp)), { timeout: 7000 })
      .toBe(JSON.stringify({ mainVisible: true, floatingVisible: false }));

    await expect.poll(async () => JSON.stringify(await readWindowVisibilityState(electronApp)), { timeout: 7000 })
      .toBe(JSON.stringify({ mainVisible: false, floatingVisible: true }));
    await expect.poll(() => floatingWindowMatchesNearestCorner(electronApp), { timeout: 7000 }).toBe(true);
  } finally {
    await cleanup();
  }
});

test('global check-in yes restores the floating view and returns focus to the prior app', async () => {
  const { electronApp, page, cleanup } = await launchApp({
    background: false,
    seedConfig: {
      settings: {
        checkInEnabled: true,
        checkInIntervalFreeflow: 5,
      },
    },
  });

  try {
    await installTimeOffsetControl(page);
    await startFreeflowSession(page, 'floating-checkin-global-shortcut-return');
    await exitCompactMode(page);

    await page.evaluate(() => {
      window.electronAPI.toggleFloatingMinimize();
    });

    await expect.poll(async () => JSON.stringify(await readWindowVisibilityState(electronApp)), { timeout: 7000 })
      .toBe(JSON.stringify({ mainVisible: false, floatingVisible: true }));

    await setE2EFrontmostApp(page, {
      bundleId: 'com.example.Writer',
      name: 'Writer',
    });

    await setTimeOffset(page, 301000);

    await expect.poll(() => readWindowMode(page), { timeout: 7000 }).toBe('pill');
    await expect.poll(async () => JSON.stringify(await readWindowVisibilityState(electronApp)), { timeout: 7000 })
      .toBe(JSON.stringify({ mainVisible: true, floatingVisible: false }));
    await expect(page.locator('.checkin-popup-compact')).toBeVisible();

    await triggerCheckInYesShortcut(electronApp, {
      action: 'focused',
      focusReturnSource: 'checkin',
    });

    await expect(page.locator('.checkin-popup-compact')).toHaveCount(0);
    await expect.poll(async () => JSON.stringify(await readWindowVisibilityState(electronApp)), { timeout: 7000 })
      .toBe(JSON.stringify({ mainVisible: false, floatingVisible: true }));
    await expect.poll(async () => JSON.stringify(await readE2ELastActivatedApp(page)), { timeout: 7000 })
      .toBe(JSON.stringify({
        bundleId: 'com.example.Writer',
        name: 'Writer',
      }));
  } finally {
    await cleanup();
  }
});

test('timed check-in stays on the compact prompt surface and returns to compact after responding', async () => {
  const { page, cleanup } = await launchApp({
    seedConfig: {
      settings: {
        checkInEnabled: true,
      },
    },
  });

  try {
    await installTimeOffsetControl(page);
    await startTimedSession(page, 'timed-compact-checkin', 5);

    await setTimeOffset(page, 121000);

    await expect.poll(() => readWindowMode(page), { timeout: 7000 }).toBe('pill');
    await expect(page.locator('.checkin-popup-compact')).toBeVisible();
    await expect(page.getByText('Still focused on')).toBeVisible();
    await expect(page.getByText('timed-compact-checkin?')).toBeVisible();

    await page.getByRole('button', { name: 'Yes' }).click();

    await expect(page.locator('.checkin-popup-compact')).toHaveCount(0);
    await expectCheckInToastMessage(page, FOCUSED_CHECKIN_MESSAGES);
    await expect(page.locator('.pill-success-cue--active')).toBeVisible();
    await expect.poll(() => readWindowMode(page), { timeout: 7000 }).toBe('pill');
  } finally {
    await cleanup();
  }
});

test('timed check-in restores from floating minimize into the compact prompt and snaps back to the nearest corner after confirming focus', async () => {
  const { electronApp, page, cleanup } = await launchApp({
    background: false,
    seedConfig: {
      settings: {
        checkInEnabled: true,
      },
    },
  });

  try {
    await installTimeOffsetControl(page);
    await startTimedSession(page, 'timed-floating-checkin', 5);
    await exitCompactMode(page);

    await page.evaluate(() => {
      window.electronAPI.toggleFloatingMinimize();
    });

    await expect.poll(async () => JSON.stringify(await readWindowVisibilityState(electronApp)), { timeout: 7000 })
      .toBe(JSON.stringify({ mainVisible: false, floatingVisible: true }));

    await expect.poll(() => electronApp.windows().filter((win) => win.url().includes('floating-icon.html')).length, { timeout: 7000 })
      .toBeGreaterThan(0);
    const floatingWindow = electronApp.windows().find((win) => win.url().includes('floating-icon.html'));
    expect(floatingWindow).toBeTruthy();

    const baseFloatingBounds = await readFloatingWindowBounds(electronApp);
    expect(baseFloatingBounds).toBeTruthy();

    await floatingWindow.evaluate(() => {
      window.floatingAPI.dragStart();
      window.floatingAPI.dragMove(-135, 90);
      window.floatingAPI.dragEnd();
    });

    await expect.poll(async () => {
      const nextBounds = await readFloatingWindowBounds(electronApp);
      return JSON.stringify({
        x: nextBounds?.x || 0,
        y: nextBounds?.y || 0,
      });
    }).not.toBe(JSON.stringify({
      x: baseFloatingBounds.x,
      y: baseFloatingBounds.y,
    }));

    await setTimeOffset(page, 121000);

    await expect.poll(() => readWindowMode(page), { timeout: 7000 }).toBe('pill');
    await expect.poll(async () => JSON.stringify(await readWindowVisibilityState(electronApp)), { timeout: 7000 })
      .toBe(JSON.stringify({ mainVisible: true, floatingVisible: false }));
    await expect(page.locator('.checkin-popup-compact')).toBeVisible();
    await expect(page.getByText('Still focused on')).toBeVisible();
    await expect(page.getByText('timed-floating-checkin?')).toBeVisible();

    await page.getByRole('button', { name: 'Yes' }).click();

    await expect(page.locator('.checkin-popup-compact')).toHaveCount(0);
    await expect.poll(async () => JSON.stringify(await readWindowVisibilityState(electronApp)), { timeout: 7000 })
      .toBe(JSON.stringify({ mainVisible: true, floatingVisible: false }));

    await expect.poll(async () => JSON.stringify(await readWindowVisibilityState(electronApp)), { timeout: 7000 })
      .toBe(JSON.stringify({ mainVisible: false, floatingVisible: true }));
    await expect.poll(() => floatingWindowMatchesNearestCorner(electronApp), { timeout: 7000 }).toBe(true);
  } finally {
    await cleanup();
  }
});

test('freeflow check-ins stay suppressed during DND and appear after DND is turned off', async () => {
  const { electronApp, page, cleanup } = await launchApp({
    seedConfig: {
      settings: {
        checkInEnabled: true,
        checkInIntervalFreeflow: 5,
        doNotDisturbEnabled: true,
      },
    },
  });

  try {
    await installTimeOffsetControl(page);
    await expect.poll(async () => {
      const settings = await page.evaluate(() => window.electronAPI.storeGet('settings'));
      return JSON.stringify({
        interval: settings?.checkInIntervalFreeflow ?? null,
        dnd: settings?.doNotDisturbEnabled ?? null,
      });
    }).toBe(JSON.stringify({ interval: 5, dnd: true }));

    await startFreeflowSession(page, 'dnd-ui-checkin');
    await setTimeOffset(page, 301000);
    await page.waitForTimeout(1000);
    await expect(page.getByText('Still focused on')).toHaveCount(0);

    await setDndEnabled(electronApp, page, false);
    await expect.poll(async () => page.evaluate(() => window.electronAPI.storeGet('settings.doNotDisturbEnabled'))).toBe(false);

    await expect(page.getByText('Still focused on')).toBeVisible({ timeout: 7000 });
    await expect(page.getByText('dnd-ui-checkin?')).toBeVisible({ timeout: 7000 });
  } finally {
    await cleanup();
  }
});

test('reusing a task from history does not overwrite historical session id or leave the window oversized', async () => {
  const originalCreatedAt = new Date('2026-01-01T12:00:00.000Z').toISOString();
  const seedSession = {
    id: 'hist-1',
    task: 'History seed task',
    durationMinutes: 22,
    mode: 'freeflow',
    completed: false,
    kept: true,
    notes: 'seed note',
    createdAt: originalCreatedAt,
  };

  const { electronApp, page, cleanup } = await launchApp({ background: false });

  try {
    await page.evaluate(async (session) => {
      await window.electronAPI.storeSet('sessions', [session]);
    }, seedSession);
    await page.reload();
    await page.waitForSelector(TASK_INPUT_SELECTOR);

    await page.getByRole('button', { name: 'Open To-Do' }).click();
    await expect(page.getByText('History seed task')).toBeVisible();
    await page.getByRole('button', { name: 'Preview Session Notes' }).first().click();
    await expect.poll(async () => electronApp.evaluate(({ BrowserWindow }) => {
      const main = BrowserWindow.getAllWindows().find((win) => !win.webContents.getURL().includes('floating-icon.html'));
      return main ? main.getBounds().height : null;
    })).toBeLessThanOrEqual(640);

    await page.getByRole('button', { name: 'Start This Task' }).click();
    await expect.poll(async () => electronApp.evaluate(({ BrowserWindow }) => {
      const main = BrowserWindow.getAllWindows().find((win) => !win.webContents.getURL().includes('floating-icon.html'));
      return main ? main.getBounds().height : null;
    })).toBeLessThanOrEqual(420);

    let mainPage = page;
    const taskInput = mainPage.locator(TASK_INPUT_SELECTOR);
    await expect(taskInput).toHaveValue('History seed task');
    await taskInput.press('Enter');
    await page.getByRole('button', { name: 'Freeflow' }).click();

    await page.waitForTimeout(500);

    const sessions = await page.evaluate(() => window.electronAPI.storeGet('sessions'));
    const original = sessions.find((item) => item.id === 'hist-1');
    expect(original).toBeTruthy();
    expect(original.task).toBe('History seed task');
    expect(original.durationMinutes).toBe(22);
    expect(original.createdAt).toBe(originalCreatedAt);

    const spawned = sessions.filter((item) => item.id !== 'hist-1' && item.task === 'History seed task');
    expect(spawned.length).toBeGreaterThan(0);
  } finally {
    await cleanup();
  }
});

test('update errors are shown as concise user-facing copy', async () => {
  const { page, cleanup } = await launchApp({
    extraEnv: {
      FOCANA_E2E_UPDATER_SCENARIO: 'error',
      FOCANA_DISABLE_AUTO_UPDATES: '1',
    },
  });

  try {
    await page.getByRole('button', { name: 'Open Settings' }).click();
    await page.getByRole('button', { name: 'Check for Updates' }).click();
    await expect(page.getByText('Could not check for updates.')).toBeVisible();
  } finally {
    await cleanup();
  }
});

test('automatic update check failures stay quiet until the user manually checks', async () => {
  const { page, cleanup } = await launchApp({
    extraEnv: {
      FOCANA_E2E_UPDATER_SCENARIO: 'error',
    },
  });

  try {
    await page.getByRole('button', { name: 'Open Settings' }).click();
    await expect(page.getByText('Updates are checked quietly at launch and while Focana stays open.')).toBeVisible();
    await expect(page.getByText('Could not check for updates.')).toHaveCount(0);

    await page.getByRole('button', { name: 'Check for Updates' }).click();
    await expect(page.getByText('Could not check for updates.')).toBeVisible();
  } finally {
    await cleanup();
  }
});

test('history renders safely when session createdAt is invalid', async () => {
  const badDateSession = {
    id: 'hist-bad-date',
    task: 'Bad date task',
    durationMinutes: 8,
    mode: 'freeflow',
    completed: false,
    notes: '',
    createdAt: 'not-a-real-date',
  };

  const { page, cleanup } = await launchApp();
  try {
    await page.evaluate(async (session) => {
      await window.electronAPI.storeSet('sessions', [session]);
    }, badDateSession);
    await page.reload();
    await page.waitForSelector(TASK_INPUT_SELECTOR);

    await page.getByRole('button', { name: 'Open To-Do' }).click();
    await page.getByRole('button', { name: 'Session records' }).click();
    await page.getByRole('tab', { name: 'Discarded' }).click();
    await expect(page.getByText('Bad date task')).toBeVisible();
    await expect(page.getByText('Unknown date')).toBeVisible();
  } finally {
    await cleanup();
  }
});

test('history delete requires explicit confirmation for single and bulk actions', async () => {
  const sessions = [
    {
      id: 'hist-delete-1',
      task: 'Delete me first',
      durationMinutes: 12,
      mode: 'freeflow',
      completed: false,
      notes: '',
      createdAt: new Date('2026-02-01T12:00:00.000Z').toISOString(),
    },
    {
      id: 'hist-delete-2',
      task: 'Delete me second',
      durationMinutes: 9,
      mode: 'freeflow',
      completed: false,
      notes: '',
      createdAt: new Date('2026-02-02T12:00:00.000Z').toISOString(),
    },
  ];

  const { page, cleanup } = await launchApp();

  try {
    await page.evaluate(async (nextSessions) => {
      await window.electronAPI.storeSet('sessions', nextSessions);
    }, sessions);
    await page.reload();

    await page.getByRole('button', { name: 'Open To-Do' }).click();
    await page.getByRole('button', { name: 'Session records' }).click();
    await page.getByRole('tab', { name: 'Discarded' }).click();
    await expect(page.getByText('Delete me first')).toBeVisible();

    await page.getByRole('button', { name: 'Delete Session' }).first().click();
    await expect(page.getByRole('heading', { name: 'Delete session?' })).toBeVisible();
    await page.getByRole('button', { name: 'Cancel' }).click();
    await expect(page.getByRole('heading', { name: 'Delete session?' })).toHaveCount(0);

    let storedSessions = await page.evaluate(() => window.electronAPI.storeGet('sessions'));
    expect(storedSessions).toHaveLength(2);

    await page.getByLabel('Select session Delete me first').check();
    await page.getByLabel('Select session Delete me second').check();
    await page.getByRole('button', { name: 'Delete Selected (2)' }).click();
    await expect(page.getByRole('heading', { name: 'Delete session?' })).toBeVisible();
    await page.getByRole('button', { name: 'Delete Sessions' }).click();

    await expect(page.getByText('No discarded sessions yet.')).toBeVisible();
    storedSessions = await page.evaluate(() => window.electronAPI.storeGet('sessions'));
    expect(storedSessions).toHaveLength(0);
  } finally {
    await cleanup();
  }
});

test('history can restore completed and discarded sessions back to Resume', async () => {
  const sessions = [
    {
      id: 'hist-complete-1',
      task: 'Completed restore me',
      durationMinutes: 15,
      mode: 'freeflow',
      completed: true,
      kept: false,
      notes: 'completed note',
      createdAt: new Date('2026-02-10T12:00:00.000Z').toISOString(),
    },
    {
      id: 'hist-discard-1',
      task: 'Discarded restore me',
      durationMinutes: 9,
      mode: 'freeflow',
      completed: false,
      kept: false,
      notes: 'discarded note',
      createdAt: new Date('2026-02-11T12:00:00.000Z').toISOString(),
    },
  ];

  const { page, cleanup } = await launchApp();

  try {
    await page.evaluate(async (nextSessions) => {
      await window.electronAPI.storeSet('sessions', nextSessions);
    }, sessions);
    await page.reload();

    await page.getByRole('button', { name: 'Open To-Do' }).click();
    await page.getByRole('button', { name: 'Session records' }).click();
    await page.getByRole('tab', { name: 'Completed' }).click();
    await expect(page.getByText('Completed restore me')).toBeVisible();
    await page.getByRole('button', { name: 'Restore to Resume' }).click();
    await expect(page.getByText('No completed sessions yet.')).toBeVisible();

    await page.getByRole('tab', { name: 'Discarded' }).click();
    await expect(page.getByText('Discarded restore me')).toBeVisible();
    await page.getByRole('button', { name: 'Restore to Resume' }).click();
    await expect(page.getByText('No discarded sessions yet.')).toBeVisible();

    await page.getByRole('tab', { name: 'Saved' }).click();
    await expect(page.getByText('Completed restore me')).toBeVisible();
    await expect(page.getByText('Discarded restore me')).toBeVisible();

    const storedSessions = await page.evaluate(() => window.electronAPI.storeGet('sessions'));
    const restoredCompleted = storedSessions.find((item) => item.id === 'hist-complete-1');
    const restoredDiscarded = storedSessions.find((item) => item.id === 'hist-discard-1');
    expect(restoredCompleted.completed).toBe(false);
    expect(restoredCompleted.kept).toBe(true);
    expect(restoredDiscarded.completed).toBe(false);
    expect(restoredDiscarded.kept).toBe(true);
  } finally {
    await cleanup();
  }
});

test('shortcuts tab explains the keep-for-later global shortcut and temporary check-in shortcut', async () => {
  const { page, cleanup } = await launchApp();
  try {
    await page.getByRole('button', { name: 'Open Settings' }).click();
    await page.getByRole('tab', { name: 'Shortcuts' }).click();

    await expect(page.getByText('Keyboard Shortcuts')).toBeVisible();
    await expect(page.getByText('Keep for Later', { exact: true })).toBeVisible();
    await expect(page.getByText('Global shortcut for quick Parking Lot capture from anywhere.')).toBeVisible();
    await expect(page.getByText('Check-in: Yes', { exact: true })).toBeVisible();
    await expect(page.getByText('Temporary global shortcut while the first check-in menu is visible.')).toBeVisible();
    await expect(page.getByText('Keep for Later is always global, and Check-in: Yes only goes global while a prompt is on screen.')).toBeVisible();
  } finally {
    await cleanup();
  }
});

test('keep-for-later is the only registered global shortcut on launch', async () => {
  const { electronApp, cleanup } = await launchApp();
  try {
    const registrationState = await readGlobalShortcutRegistrationState(electronApp);

    expect(registrationState).toEqual({
      keepForLater: true,
      checkInYes: false,
      startPause: false,
      newTask: false,
      toggleCompact: false,
      completeTask: false,
      openParkingLotLegacy: false,
    });
  } finally {
    await cleanup();
  }
});

test('check-in yes becomes a temporary global shortcut only while a prompt is visible', async () => {
  const { electronApp, page, cleanup } = await launchApp({
    background: false,
    seedConfig: {
      settings: {
        checkInEnabled: true,
        checkInIntervalFreeflow: 5,
      },
    },
  });

  try {
    await installTimeOffsetControl(page);
    await startFreeflowSession(page, 'global-checkin-yes');

    await expect.poll(async () => {
      const registrationState = await readGlobalShortcutRegistrationState(electronApp);
      return registrationState.checkInYes;
    }).toBe(false);

    await setTimeOffset(page, 301000);
    await expect(page.getByText('Still focused on')).toBeVisible();
    await expect(page.getByText('global-checkin-yes?')).toBeVisible();

    await expect.poll(async () => {
      const registrationState = await readGlobalShortcutRegistrationState(electronApp);
      return registrationState.checkInYes;
    }, { timeout: 7000 }).toBe(true);

    await triggerCheckInYesShortcut(electronApp);

    await expect(page.getByText('Still focused on')).toHaveCount(0);
    await expectCheckInToastMessage(page, FOCUSED_CHECKIN_MESSAGES);
    await expect.poll(async () => {
      const registrationState = await readGlobalShortcutRegistrationState(electronApp);
      return registrationState.checkInYes;
    }, { timeout: 7000 }).toBe(false);
  } finally {
    await cleanup();
  }
});

test('closing settings from the shortcuts tab leaves the task input usable', async () => {
  const { page, cleanup } = await launchApp();
  try {
    await page.getByRole('button', { name: 'Open Settings' }).click();
    await page.getByRole('tab', { name: 'Shortcuts' }).click();

    await page.locator('.dialog-content-lg .dialog-close-btn').click();
    await expect(page.getByRole('heading', { name: 'Settings' })).toHaveCount(0);

    const taskInput = page.locator(TASK_INPUT_SELECTOR);
    await taskInput.click();
    await page.keyboard.type('keyboard cleanup check');
    await expect(taskInput).toHaveValue('keyboard cleanup check');
  } finally {
    await cleanup();
  }
});

test('escape closes only the top-most dialog', async () => {
  const { electronApp, page, cleanup } = await launchApp();
  try {
    const nestedThought = `nested-${Date.now()}`;

    await triggerShortcutAction(electronApp, 'openParkingLot');
    await expect(page.locator('[data-quick-capture-textarea]')).toBeVisible();
    await page.locator('[data-quick-capture-textarea]').fill(nestedThought);
    await page.getByRole('button', { name: 'Save to Parking Lot (Enter)' }).click();

    await page.getByRole('button', { name: 'Open Parking Lot' }).click();
    await page.getByText(nestedThought).click();
    await expect(page.getByRole('heading', { name: 'Edit Note' })).toBeVisible();

    await page.keyboard.press('Escape');
    await expect(page.getByRole('heading', { name: 'Edit Note' })).toHaveCount(0);
    await expect(page.getByRole('heading', { name: 'Parking Lot' })).toBeVisible();
  } finally {
    await cleanup();
  }
});

test('timed start blocks values above 240 until a valid whole number is entered', async () => {
  const { page, cleanup } = await launchApp();

  try {
    const taskInput = page.locator(TASK_INPUT_SELECTOR);
    await taskInput.fill('Timed clamp task');
    await taskInput.press('Enter');

    const minutesInput = page.locator('.start-chooser__input').first();
    await minutesInput.fill('300');
    await minutesInput.press('Enter');

    await expect(page.getByRole('heading', { name: 'Timer input error' })).toBeVisible();
    await expect(page.getByText('240 minuntes max')).toBeVisible();

    const blockedState = await page.evaluate(() => window.electronAPI.storeGet('timerState'));
    expect(blockedState.isRunning).toBe(false);
    expect(blockedState.seconds).toBe(0);

    await page.getByRole('button', { name: 'OK' }).click();
    await minutesInput.fill('240');
    await minutesInput.press('Enter');

    await expect.poll(async () => {
      const timerState = await page.evaluate(() => window.electronAPI.storeGet('timerState'));
      return `${timerState.initialTime}:${timerState.isRunning}`;
    }).toBe(`${240 * 60}:true`);
  } finally {
    await cleanup();
  }
});

test('timed start only accepts whole numbers', async () => {
  const { page, cleanup } = await launchApp();

  try {
    const taskInput = page.locator(TASK_INPUT_SELECTOR);
    await taskInput.fill('Whole number validation task');
    await taskInput.press('Enter');

    const minutesInput = page.locator('.start-chooser__input').first();
    await minutesInput.fill('12.5');
    await minutesInput.press('Enter');

    await expect(page.getByRole('heading', { name: 'Timer input error' })).toBeVisible();
    await expect(page.getByText('Whole numbers only')).toBeVisible();

    const timerState = await page.evaluate(() => window.electronAPI.storeGet('timerState'));
    expect(timerState.isRunning).toBe(false);
    expect(timerState.seconds).toBe(0);
  } finally {
    await cleanup();
  }
});

test('window state with zero height is sanitized at startup', async () => {
  const { electronApp, cleanup } = await launchApp({
    seedConfig: {
      windowState: {
        x: 100,
        y: 100,
        width: 500,
        height: 0,
      },
    },
  });

  try {
    const height = await electronApp.evaluate(({ BrowserWindow }) => {
      const [win] = BrowserWindow.getAllWindows();
      return win ? win.getBounds().height : 0;
    });

    expect(height).toBeGreaterThanOrEqual(120);
  } finally {
    await cleanup();
  }
});

test('app starts with analytics disabled and emits no PostHog warnings', async () => {
  const consoleMessages = [];
  const { page, cleanup } = await launchApp({
    onPage: async (nextPage) => {
      nextPage.on('console', (message) => {
        consoleMessages.push(message.text());
      });
    },
  });

  try {
    await expect(page.locator(TASK_INPUT_SELECTOR)).toBeVisible();
    expect(consoleMessages.some((message) => message.includes('PostHog'))).toBe(false);
  } finally {
    await cleanup();
  }
});

test('post-session save-for-later keeps split notes after timed expiry', async () => {
  const { electronApp, page, cleanup } = await launchApp();

  try {
    await openTimedSessionWrap(page, 'stop-flow-unified');
    await expectPostSessionPrompt(page, 'stop-flow-unified');

    await page.getByTestId('post-session-new-task').click();
    await expect(page.getByRole('heading', { name: 'Start a new task' })).toBeVisible();
    await page.getByRole('button', { name: 'Save for later' }).click();
    await expect(page.getByRole('heading', { name: 'Save “stop-flow-unified” for later' })).toBeVisible();
    await expect.poll(async () => {
      const buttonBox = await page.getByRole('button', { name: 'Save and continue' }).boundingBox();
      if (!buttonBox) return false;
      const bounds = await readMainWindowBounds(electronApp);
      if (!bounds) return false;
      return (buttonBox.y + buttonBox.height) <= (bounds.height - 8);
    }, { timeout: 7000 }).toBe(true);

    await fillSplitSessionNotes(page, {
      nextSteps: 'resume from here',
      recap: 'left the final section half-drafted',
    });
    await page.getByRole('button', { name: 'Save and continue' }).click();

    await expect(page.locator(TASK_INPUT_SELECTOR)).toHaveValue('');

    const savedSessions = await page.evaluate(() => window.electronAPI.storeGet('sessions'));
    expect(savedSessions[0].completed).toBe(false);
    expect(savedSessions[0].kept).toBe(true);
    expect(savedSessions[0].notes).toBe('resume from here\n\nleft the final section half-drafted');
    expect(savedSessions[0].recap).toBe('resume from here\n\nleft the final section half-drafted');
    expect(savedSessions[0].nextSteps).toBe('');
  } finally {
    await cleanup();
  }
});

test('keep working from timed-expiry session wrap returns a compact-origin session to compact mode', async () => {
  const { page, cleanup } = await launchApp();

  try {
    await openTimedSessionWrap(page, 'stop-flow-resume-compact');
    await expectPostSessionPrompt(page, 'stop-flow-resume-compact');
    await page.getByTestId('post-session-primary').click();
    await expect(page.getByRole('heading', { name: 'Keep working on stop-flow-resume-compact.' })).toBeVisible();
    await page.getByRole('button', { name: 'Freeflow' }).click();

    await expect.poll(() => readWindowMode(page), { timeout: 7000 }).toBe('pill');
    const timerBefore = await page.locator('.pill-timer').textContent();
    await page.waitForTimeout(1200);
    const timerAfter = await page.locator('.pill-timer').textContent();
    expect(timerAfter).not.toBe(timerBefore);
  } finally {
    await cleanup();
  }
});

test("start-a-new-task mark-complete records completion and opens What's next", async () => {
  const { page, cleanup } = await launchApp();

  try {
    await openTimedSessionWrap(page, 'stop-flow-complete-message');
    await expectPostSessionPrompt(page, 'stop-flow-complete-message');
    await page.getByTestId('post-session-new-task').click();
    await page.getByRole('button', { name: 'Mark complete' }).click();

    await expectWhatsNextPrompt(page);
    const savedSessions = await page.evaluate(() => window.electronAPI.storeGet('sessions'));
    expect(savedSessions[0].task).toBe('stop-flow-complete-message');
    expect(savedSessions[0].completed).toBe(true);
  } finally {
    await cleanup();
  }
});

test('session-wrap CTA clicks dismiss feedback without recording sentiment', async () => {
  const { page, cleanup } = await launchApp();

  try {
    await seedPreviousSession(page);
    await openTimedSessionWrap(page, 'feedback-close');
    await expectPostSessionPrompt(page, 'feedback-close');
    await expect(page.getByTestId('post-session-feedback-row')).toBeVisible({ timeout: 3000 });

    await page.getByTestId('post-session-new-task').click();
    await expect(page.getByRole('heading', { name: 'Start a new task' })).toBeVisible();
    await expect(page.getByTestId('post-session-feedback-row')).toHaveCount(0);

    await expect.poll(async () => {
      const queue = await page.evaluate(() => window.electronAPI.storeGet('feedbackQueue'));
      return Array.isArray(queue) ? queue.length : 0;
    }).toBe(0);

    await expect.poll(async () => {
      const settings = await page.evaluate(() => window.electronAPI.storeGet('settings'));
      return settings?.postSessionFeedbackSkippedStreak || 0;
    }).toBe(1);
  } finally {
    await cleanup();
  }
});

test('post-session break keeps the app quiet until the preset ends, then shows the floating resume prompt', async () => {
  const { electronApp, page, cleanup } = await launchApp({ background: false });

  try {
    await openTimedSessionWrap(page, 'post-session-break');

    await page.getByTestId('post-session-break').click();
    await expect(page.getByRole('heading', { name: 'You deserve a break.' })).toBeVisible();
    await page.getByRole('button', { name: 'BRB' }).click();

    const floatingWindow = await waitForFloatingWindow(electronApp);
    await expect.poll(async () => JSON.stringify(await readFloatingPromptState(floatingWindow)), { timeout: 7000 })
      .toBe(JSON.stringify({ mode: 'break-timer', stage: null }));

    await setTimeOffset(page, ONE_MINUTE_TIMED_WRAP_OFFSET_MS + (5 * 60 * 1000) - 15000);
    await page.waitForTimeout(1200);
    await expect.poll(async () => JSON.stringify(await readFloatingPromptState(floatingWindow)), { timeout: 3000 })
      .toBe(JSON.stringify({ mode: 'break-timer', stage: null }));

    await setTimeOffset(page, ONE_MINUTE_TIMED_WRAP_OFFSET_MS + (5 * 60 * 1000) + 2000);
    await expect.poll(async () => JSON.stringify(await readFloatingPromptState(floatingWindow)), { timeout: 7000 })
      .toBe(JSON.stringify({ mode: 'prompt', stage: 'resume-choice' }));
    await expect(floatingWindow.locator('#prompt-dismiss-btn')).toHaveText('Back to Break Mode');

    await floatingWindow.locator('#prompt-dismiss-btn').click();
    await expect.poll(async () => JSON.stringify(await readFloatingPromptState(floatingWindow)), { timeout: 7000 })
      .toBe(JSON.stringify({ mode: 'break-timer', stage: null }));
  } finally {
    await cleanup();
  }
});

test('post-session break can hide the timer and minimize to the quiet logo', async () => {
  const { electronApp, page, cleanup } = await launchApp({ background: false });

  try {
    await openTimedSessionWrap(page, 'post-session-break-hide-timer');

    await page.getByTestId('post-session-break').click();
    await expect(page.getByRole('heading', { name: 'You deserve a break.' })).toBeVisible();
    await page.getByRole('button', { name: 'Hide timer' }).click();
    await page.getByRole('button', { name: 'BRB' }).click();

    const floatingWindow = await waitForFloatingWindow(electronApp);
    await expect.poll(async () => JSON.stringify(await readFloatingPromptState(floatingWindow)), { timeout: 7000 })
      .toBe(JSON.stringify({ mode: 'icon', stage: null }));

    await setTimeOffset(page, ONE_MINUTE_TIMED_WRAP_OFFSET_MS + (5 * 60 * 1000) + 2000);
    await expect.poll(async () => JSON.stringify(await readFloatingPromptState(floatingWindow)), { timeout: 7000 })
      .toBe(JSON.stringify({ mode: 'prompt', stage: 'resume-choice' }));
    await expect(floatingWindow.locator('#prompt-dismiss-btn')).toHaveText('Back to Break Mode');

    await floatingWindow.locator('#prompt-dismiss-btn').click();
    await expect.poll(async () => JSON.stringify(await readFloatingPromptState(floatingWindow)), { timeout: 7000 })
      .toBe(JSON.stringify({ mode: 'icon', stage: null }));
  } finally {
    await cleanup();
  }
});

test('post-session custom break minutes validate and restore hidden break mode', async () => {
  const { electronApp, page, cleanup } = await launchApp({ background: false });

  try {
    await openTimedSessionWrap(page, 'post-session-break-custom');

    await page.getByTestId('post-session-break').click();
    await expect(page.getByRole('heading', { name: 'You deserve a break.' })).toBeVisible();

    const brbButton = page.getByRole('button', { name: 'BRB' });
    const customMinutesInput = page.getByTestId('post-session-break-custom-minutes');
    await customMinutesInput.fill('0');
    await expect(brbButton).toBeDisabled();
    await customMinutesInput.fill('241');
    await expect(brbButton).toBeDisabled();
    await customMinutesInput.fill('7');
    await expect(brbButton).toBeEnabled();
    await expect(page.locator('.post-session-break-duration__hint')).toHaveText(/Resume around/);

    await page.getByRole('button', { name: 'Hide timer' }).click();
    await brbButton.click();

    const floatingWindow = await waitForFloatingWindow(electronApp);
    await expect.poll(async () => JSON.stringify(await readFloatingPromptState(floatingWindow)), { timeout: 7000 })
      .toBe(JSON.stringify({ mode: 'icon', stage: null }));

    const customBreakExpiresOffset = ONE_MINUTE_TIMED_WRAP_OFFSET_MS + (7 * 60 * 1000) + 2000;
    await setTimeOffset(page, customBreakExpiresOffset);
    await expect.poll(async () => JSON.stringify(await readFloatingPromptState(floatingWindow)), { timeout: 7000 })
      .toBe(JSON.stringify({ mode: 'prompt', stage: 'resume-choice' }));
    await expect(floatingWindow.locator('#prompt-dismiss-btn')).toHaveText('Back to Break Mode');

    await floatingWindow.locator('#prompt-dismiss-btn').click();
    await expect.poll(async () => JSON.stringify(await readFloatingPromptState(floatingWindow)), { timeout: 7000 })
      .toBe(JSON.stringify({ mode: 'icon', stage: null }));

    await setTimeOffset(page, customBreakExpiresOffset + (5 * 60 * 1000) + 2000);
    await expect.poll(async () => JSON.stringify(await readFloatingPromptState(floatingWindow)), { timeout: 3000 })
      .toBe(JSON.stringify({ mode: 'icon', stage: null }));

    await setTimeOffset(page, customBreakExpiresOffset + (7 * 60 * 1000) + 2000);
    await expect.poll(async () => JSON.stringify(await readFloatingPromptState(floatingWindow)), { timeout: 7000 })
      .toBe(JSON.stringify({ mode: 'prompt', stage: 'resume-choice' }));
  } finally {
    await cleanup();
  }
});

test('post-session hidden break icon single click peeks the timer temporarily without ending the break', async () => {
  const { electronApp, page, cleanup } = await launchApp({ background: false });

  try {
    await openTimedSessionWrap(page, 'post-session-break-hidden-peek');

    await page.getByTestId('post-session-break').click();
    await expect(page.getByRole('heading', { name: 'You deserve a break.' })).toBeVisible();
    await page.getByRole('button', { name: 'Hide timer' }).click();
    await page.getByRole('button', { name: 'BRB' }).click();

    const floatingWindow = await waitForFloatingWindow(electronApp);
    await expect.poll(async () => JSON.stringify(await readFloatingPromptState(floatingWindow)), { timeout: 7000 })
      .toBe(JSON.stringify({ mode: 'icon', stage: null }));

    await floatingWindow.locator('#icon-button').click();
    await expect.poll(async () => JSON.stringify(await readFloatingPromptState(floatingWindow)), { timeout: 3000 })
      .toBe(JSON.stringify({ mode: 'break-timer', stage: null }));

    await expect.poll(async () => JSON.stringify(await readFloatingPromptState(floatingWindow)), { timeout: 7000 })
      .toBe(JSON.stringify({ mode: 'icon', stage: null }));

    await floatingWindow.locator('#icon-button').dblclick();
    await expect.poll(async () => JSON.stringify(await readFloatingPromptState(floatingWindow)), { timeout: 3000 })
      .toBe(JSON.stringify({ mode: 'icon', stage: null }));
  } finally {
    await cleanup();
  }
});

test('post-session visible break timer single click keeps the break running', async () => {
  const { electronApp, page, cleanup } = await launchApp({ background: false });

  try {
    await openTimedSessionWrap(page, 'post-session-break-visible-click');

    await page.getByTestId('post-session-break').click();
    await expect(page.getByRole('heading', { name: 'You deserve a break.' })).toBeVisible();
    await page.getByRole('button', { name: 'BRB' }).click();

    const floatingWindow = await waitForFloatingWindow(electronApp);
    await expect.poll(async () => JSON.stringify(await readFloatingPromptState(floatingWindow)), { timeout: 7000 })
      .toBe(JSON.stringify({ mode: 'break-timer', stage: null }));

    await floatingWindow.locator('#icon-button').click();
    await expect.poll(async () => JSON.stringify(await readFloatingPromptState(floatingWindow)), { timeout: 3000 })
      .toBe(JSON.stringify({ mode: 'break-timer', stage: null }));
  } finally {
    await cleanup();
  }
});

test('post-session flow does not auto-open the parking lot, and start-a-new-task leaves parking lot items intact', async () => {
  const { page, cleanup } = await launchApp();

  try {
    await installTimeOffsetControl(page);
    await startTimedSession(page, 'post-session-start-next', 1);
    await exitCompactMode(page);

    await page.getByRole('button', { name: 'Open Parking Lot' }).click();
    const thoughtInput = page.getByPlaceholder('Capture a thought... (Enter to add)');
    await thoughtInput.fill('turn this into the next task');
    await page.getByRole('button', { name: 'Add Note' }).click();
    await page.getByRole('button', { name: 'Close', exact: true }).click();

    await setTimeOffset(page, 65000);
    await expectPostSessionPrompt(page, 'post-session-start-next');

    await expect(page.getByRole('heading', { name: 'These came up while you were in the zone' })).toHaveCount(0);
    await page.getByTestId('post-session-new-task').click();
    await page.getByRole('button', { name: 'Mark complete' }).click();

    await expect.poll(() => readWindowMode(page), { timeout: 7000 }).toBe('full');
    await expectWhatsNextPrompt(page);

    await page.getByRole('button', { name: 'Open Parking Lot', exact: true }).click();
    await expect(page.locator('p.line-clamp-2.break-words').filter({ hasText: 'turn this into the next task' })).toBeVisible();

    const storedThoughts = await page.evaluate(() => window.electronAPI.storeGet('thoughts'));
    expect(storedThoughts.some((thought) => thought?.text === 'turn this into the next task')).toBe(true);
  } finally {
    await cleanup();
  }
});

test('timer catches up after renderer blocking instead of drifting by one tick', async () => {
  const { page, cleanup } = await launchApp();

  try {
    await page.locator(TASK_INPUT_SELECTOR).fill('timer-catch-up');
    await page.locator(TASK_INPUT_SELECTOR).press('Enter');
    await page.getByRole('button', { name: 'Freeflow' }).click();

    await page.waitForTimeout(1100);
    const beforeSeconds = await readDisplayedTimerSeconds(page);
    expect(beforeSeconds).not.toBeNull();

    await page.evaluate(() => {
      const start = Date.now();
      while (Date.now() - start < 2400) {
        // Intentionally block the renderer thread to simulate throttling/stall.
      }
    });

    await page.waitForTimeout(400);
    const afterSeconds = await readDisplayedTimerSeconds(page);
    expect(afterSeconds).not.toBeNull();
    expect(afterSeconds).toBeGreaterThanOrEqual(beforeSeconds + 2);
  } finally {
    await cleanup();
  }
});

test('hour-plus timers stay visibly active in compact, full, and floating views', async () => {
  const { electronApp, page, cleanup } = await launchApp({
    background: false,
    seedConfig: {
      settings: {
        checkInEnabled: false,
      },
    },
  });

  try {
    await installTimeOffsetControl(page);
    await startFreeflowSession(page, 'hour-plus-display');

    await setTimeOffset(page, 3600000);
    await page.waitForTimeout(1200);

    const compactTimer = page.locator('.pill-timer').first();
    await expect(compactTimer).toHaveText(/\d+:\d{2}:\d{2}/);
    const compactBefore = parseTimerTextToSeconds((await compactTimer.textContent())?.trim() || '');
    await page.waitForTimeout(1100);
    const compactAfter = parseTimerTextToSeconds((await compactTimer.textContent())?.trim() || '');
    expect(compactBefore).not.toBeNull();
    expect(compactAfter).not.toBeNull();
    expect(compactAfter).toBeGreaterThan(compactBefore);

    await exitCompactMode(page);
    const fullTimer = page.locator('.focus-hero__clock').first();
    await expect(fullTimer).toHaveText(/\d+:\d{2}:\d{2}/);
    const fullBefore = parseTimerTextToSeconds((await fullTimer.textContent())?.trim() || '');
    await page.waitForTimeout(1100);
    const fullAfter = parseTimerTextToSeconds((await fullTimer.textContent())?.trim() || '');
    expect(fullBefore).not.toBeNull();
    expect(fullAfter).not.toBeNull();
    expect(fullAfter).toBeGreaterThan(fullBefore);

    await page.evaluate(() => {
      window.electronAPI.toggleFloatingMinimize();
    });
    const floatingWindow = await waitForFloatingWindow(electronApp);
    const floatingLabel = floatingWindow.locator('#timer-label');
    await expect(floatingLabel).toHaveText(/\d+:\d{2}:\d{2}/);
    const floatingBefore = parseTimerTextToSeconds((await floatingLabel.textContent())?.trim() || '');
    await floatingWindow.waitForTimeout(1100);
    const floatingAfter = parseTimerTextToSeconds((await floatingLabel.textContent())?.trim() || '');
    expect(floatingBefore).not.toBeNull();
    expect(floatingAfter).not.toBeNull();
    expect(floatingAfter).toBeGreaterThan(floatingBefore);
  } finally {
    await cleanup();
  }
});

test('editing a parking lot note preserves completion state', async () => {
  const { page, cleanup } = await launchApp();

  try {
    await page.getByRole('button', { name: 'Open Parking Lot' }).click();

    const thoughtInput = page.getByPlaceholder('Capture a thought... (Enter to add)');
    await thoughtInput.fill('stateful thought');
    await page.getByRole('button', { name: 'Add Note' }).click();

    await page.locator('.checkbox').first().click();
    await expect(page.getByRole('button', { name: 'Copy Selected' })).toBeVisible();

    await expect(page.getByRole('button', { name: 'Edit Note' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Start This Task' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Delete Note' })).toBeVisible();

    await page.getByRole('button', { name: 'Edit Note' }).click();
    await expect(page.getByRole('heading', { name: 'Edit Note' })).toBeVisible();
    await page.getByPlaceholder('Edit your note...').fill('updated thought');
    await page.getByRole('button', { name: 'Save' }).click();

    await expect(page.getByText('updated thought')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Copy Selected' })).toBeVisible();
  } finally {
    await cleanup();
  }
});

test('parking lot destructive actions require confirmation and Start This Task keeps the note', async () => {
  const { page, cleanup } = await launchApp();

  try {
    await page.getByRole('button', { name: 'Open Parking Lot' }).click();

    const thoughtInput = page.getByPlaceholder('Capture a thought... (Enter to add)');
    await thoughtInput.fill('delete me');
    await page.getByRole('button', { name: 'Add Note' }).click();
    await thoughtInput.fill('clear me');
    await page.getByRole('button', { name: 'Add Note' }).click();
    await thoughtInput.fill('startable note');
    await page.getByRole('button', { name: 'Add Note' }).click();

    await page.getByText('delete me').click();
    await expect(page.getByRole('heading', { name: 'Edit Note' })).toBeVisible();
    await page.getByRole('button', { name: 'Delete', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Delete note?' })).toBeVisible();
    await page.getByRole('button', { name: 'Cancel' }).last().click();
    await expect(page.getByPlaceholder('Edit your note...')).toHaveValue('delete me');

    await page.getByRole('button', { name: 'Delete', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Delete note?' })).toBeVisible();
    await page.getByRole('button', { name: 'Delete Note' }).last().click();
    await expect(page.getByText('delete me')).toHaveCount(0);

    await expect(page.locator('.checkbox')).toHaveCount(2);
    await page.locator('.checkbox').nth(1).click();
    await page.getByRole('button', { name: 'Clear' }).click();
    await expect(page.getByRole('heading', { name: 'Delete note?' })).toBeVisible();
    await page.getByRole('button', { name: 'Delete Notes' }).click();
    await expect(page.getByText('clear me')).toHaveCount(0);

    await page.getByRole('button', { name: 'Start This Task' }).click();
    await expect(page.locator(TASK_INPUT_SELECTOR)).toHaveValue('startable note');
    await expect(page.getByRole('button', { name: 'Freeflow' })).toBeVisible();

    await page.getByRole('button', { name: 'Open Parking Lot' }).click();
    await expect(page.locator('p.line-clamp-2.break-words').filter({ hasText: 'startable note' })).toBeVisible();

    const storedThoughts = await page.evaluate(() => window.electronAPI.storeGet('thoughts'));
    expect(storedThoughts.some((thought) => thought?.text === 'startable note')).toBe(true);
  } finally {
    await cleanup();
  }
});

test('system sleep pauses an active session without counting slept time', async () => {
  const { electronApp, page, cleanup } = await launchApp();

  try {
    await startFreeflowSession(page, 'sleep-pauses-session');
    await page.waitForTimeout(1400);

    const beforeSuspend = await readDisplayedTimerSeconds(page);
    expect(beforeSuspend).not.toBeNull();

    const staleRunningSnapshot = await page.evaluate(async () => {
      const [currentTask, timerState] = await Promise.all([
        window.electronAPI.storeGet('currentTask'),
        window.electronAPI.storeGet('timerState'),
      ]);
      return { currentTask, timerState };
    });

    await electronApp.evaluate(({ powerMonitor }) => {
      powerMonitor.emit('suspend');
    });

    await page.evaluate(async (snapshot) => {
      await window.electronAPI.storeSet('currentTask', snapshot.currentTask);
      await window.electronAPI.storeSet('timerState', snapshot.timerState);
    }, staleRunningSnapshot);

    await electronApp.evaluate(({ powerMonitor }) => {
      powerMonitor.emit('resume');
    });

    await expect(page.getByText('Session paused while your Mac slept')).toBeVisible();
    await expect.poll(async () => {
      const timerState = await page.evaluate(() => window.electronAPI.storeGet('timerState'));
      return JSON.stringify({
        isRunning: Boolean(timerState?.isRunning),
        hasSessionStartedAt: Boolean(timerState?.sessionStartedAt),
      });
    }).toBe(JSON.stringify({ isRunning: false, hasSessionStartedAt: false }));

    const afterSuspend = await readDisplayedTimerSeconds(page);
    expect(afterSuspend).not.toBeNull();
    expect(afterSuspend).toBeGreaterThanOrEqual(beforeSuspend);

    await page.waitForTimeout(1400);
    const afterWait = await readDisplayedTimerSeconds(page);
    expect(afterWait).toBe(afterSuspend);
  } finally {
    await cleanup();
  }
});

test('timed system sleep past the remaining duration wakes into Ready to resume instead of Session Wrap', async () => {
  const { electronApp, page, cleanup } = await launchApp({
    background: false,
    extraEnv: {
      FOCANA_E2E_SYSTEM_ENTRY_DELAY_MS: SYSTEM_ENTRY_TEST_DELAY_MS,
      FOCANA_E2E_WAKE_SYSTEM_ENTRY_DELAY_MS: '1800',
    },
  });

  try {
    await installTimeOffsetControl(page);
    await startTimedSession(page, 'timed-sleep-past-zero', 1);
    await page.waitForTimeout(700);

    await electronApp.evaluate(({ powerMonitor }) => {
      powerMonitor.emit('suspend');
    });

    await setTimeOffset(page, 70000);

    await electronApp.evaluate(({ powerMonitor }) => {
      powerMonitor.emit('resume');
    });

    await expect.poll(async () => JSON.stringify(await readWindowVisibilityState(electronApp)), { timeout: 7000 })
      .toBe(JSON.stringify({ mainVisible: false, floatingVisible: true }));

    await expect.poll(async () => JSON.stringify(await readWindowVisibilityState(electronApp)), { timeout: 7000 })
      .toBe(JSON.stringify({ mainVisible: true, floatingVisible: false }));
    await expect(page.getByRole('heading', { name: 'Ready to resume?' })).toBeVisible();
    await expect(page.getByText('timed-sleep-past-zero')).toBeVisible();
    await expect(page.getByRole('region', { name: 'Session Wrap' })).toHaveCount(0);
  } finally {
    await cleanup();
  }
});

test('minimize to floating icon restores idle task text', async () => {
  const { electronApp, page, cleanup } = await launchApp({ background: false });

  try {
    let mainPage = page;
    const taskInput = mainPage.locator(TASK_INPUT_SELECTOR);
    const minimizeFloatingButton = mainPage.locator('button[aria-label="Minimize to Floating"]');
    await setTaskComposerValue(mainPage, 'floating-state-test');
    await expect(taskInput).toHaveValue('floating-state-test');

    await expect(minimizeFloatingButton).toBeVisible();

    await mainPage.evaluate(() => {
      window.electronAPI.toggleFloatingMinimize();
    });

    await waitForFloatingWindow(electronApp);
    await expect.poll(async () => JSON.stringify(await readWindowVisibilityState(electronApp)), { timeout: 7000 })
      .toBe(JSON.stringify({ mainVisible: false, floatingVisible: true }));

    const floatingWindow = electronApp.windows().find((win) => win.url().includes('floating-icon.html'));
    expect(floatingWindow).toBeTruthy();
    await floatingWindow.evaluate(() => window.floatingAPI.expand());

    await expect.poll(async () => JSON.stringify(await readWindowVisibilityState(electronApp)), { timeout: 7000 })
      .toBe(JSON.stringify({ mainVisible: true, floatingVisible: false }));

    const resolvedMainWindow = electronApp.windows().find((win) => isMainAppWindow(win));
    expect(resolvedMainWindow).toBeTruthy();
    mainPage = resolvedMainWindow;

    const restoredTask = await mainPage.evaluate(async () => {
      const taskState = await window.electronAPI.storeGet('currentTask');
      return taskState?.text || '';
    });
    expect(restoredTask).toBe('floating-state-test');
    await expect(mainPage.locator(TASK_INPUT_SELECTOR)).toHaveValue('floating-state-test');
  } finally {
    await cleanup();
  }
});

test('manual minimize to floating does not immediately open an overdue re-entry prompt', async () => {
  const { electronApp, page, cleanup } = await launchApp({ background: false });

  try {
    await installTimeOffsetControl(page);
    await setTimeOffset(page, (5 * 60 * 1000) + 5000);

    await page.locator('button[aria-label="Minimize to Floating"]').click();

    const floatingWindow = await waitForFloatingWindow(electronApp);
    await expect.poll(async () => JSON.stringify(await readWindowVisibilityState(electronApp)), { timeout: 7000 })
      .toBe(JSON.stringify({ mainVisible: false, floatingVisible: true }));
    await expect.poll(async () => JSON.stringify(await readFloatingPromptState(floatingWindow)), { timeout: 3000 })
      .toBe(JSON.stringify({ mode: 'icon', stage: null }));
  } finally {
    await cleanup();
  }
});

test('manual re-entry into floating minimize snaps back to the nearest corner', async () => {
  const { electronApp, page, cleanup } = await launchApp({ background: false });

  try {
    await startFreeflowSession(page, 'floating-manual-position');
    await exitCompactMode(page);

    await page.evaluate(() => {
      window.electronAPI.toggleFloatingMinimize();
    });

    await expect.poll(
      () => electronApp.windows().filter((win) => win.url().includes('floating-icon.html')).length,
      { timeout: 7000 },
    ).toBeGreaterThan(0);

    const floatingWindow = electronApp.windows().find((win) => win.url().includes('floating-icon.html'));
    expect(floatingWindow).toBeTruthy();

    const baseFloatingBounds = await readFloatingWindowBounds(electronApp);
    expect(baseFloatingBounds).toBeTruthy();

    await floatingWindow.evaluate(() => {
      window.floatingAPI.dragStart();
      window.floatingAPI.dragMove(-170, 120);
      window.floatingAPI.dragEnd();
    });

    await expect.poll(async () => {
      const nextBounds = await readFloatingWindowBounds(electronApp);
      return JSON.stringify({
        x: nextBounds?.x || 0,
        y: nextBounds?.y || 0,
      });
    }).not.toBe(JSON.stringify({
      x: baseFloatingBounds.x,
      y: baseFloatingBounds.y,
    }));

    const movedFloatingBounds = await readFloatingWindowBounds(electronApp);
    expect(movedFloatingBounds).toBeTruthy();

    await floatingWindow.evaluate(() => window.floatingAPI.expand());
    await expect.poll(async () => JSON.stringify(await readWindowVisibilityState(electronApp)), { timeout: 7000 })
      .toBe(JSON.stringify({ mainVisible: true, floatingVisible: false }));

    const mainPage = electronApp.windows().find((win) => isMainAppWindow(win));
    expect(mainPage).toBeTruthy();

    await mainPage.evaluate(() => {
      window.electronAPI.toggleFloatingMinimize();
    });

    await expect.poll(
      () => electronApp.windows().filter((win) => win.url().includes('floating-icon.html')).length,
      { timeout: 7000 },
    ).toBeGreaterThan(0);
    await expect.poll(() => floatingWindowMatchesNearestCorner(electronApp), { timeout: 7000 }).toBe(true);
  } finally {
    await cleanup();
  }
});

test('floating drag can clamp flush to the left work area edge', async () => {
  const { electronApp, page, cleanup } = await launchApp({ background: false });

  try {
    await startFreeflowSession(page, 'floating-left-edge');
    await exitCompactMode(page);

    await page.evaluate(() => {
      window.electronAPI.toggleFloatingMinimize();
    });

    await expect.poll(async () => JSON.stringify(await readWindowVisibilityState(electronApp)), { timeout: 7000 })
      .toBe(JSON.stringify({ mainVisible: false, floatingVisible: true }));

    const floatingWindow = await waitForFloatingWindow(electronApp);

    await floatingWindow.evaluate(() => {
      window.floatingAPI.dragStart();
      window.floatingAPI.dragMove(-4000, 0);
    });

    const isClampedToLeftEdge = () => electronApp.evaluate(({ BrowserWindow, screen }) => {
      const floating = BrowserWindow.getAllWindows().find((win) => win.webContents.getURL().includes('floating-icon.html'));
      if (!floating) return false;
      const bounds = floating.getBounds();
      const workArea = screen.getDisplayMatching(bounds).workArea;
      return Math.abs(bounds.x - workArea.x) <= 2;
    });

    await expect.poll(isClampedToLeftEdge, { timeout: 7000, intervals: [25, 50, 100] }).toBe(true);
    await floatingWindow.evaluate(() => {
      window.floatingAPI.dragEnd();
    });
    await expect.poll(isClampedToLeftEdge, { timeout: 7000 }).toBe(true);
  } finally {
    await cleanup();
  }
});

test('expanding from a moved floating minimize restores the main window at the floating position', async () => {
  const { electronApp, page, cleanup } = await launchApp({ background: false });

  try {
    await startFreeflowSession(page, 'floating-expand-handoff');
    await exitCompactMode(page);

    await page.evaluate(() => {
      window.electronAPI.toggleFloatingMinimize();
    });

    await expect.poll(async () => JSON.stringify(await readWindowVisibilityState(electronApp)), { timeout: 7000 })
      .toBe(JSON.stringify({ mainVisible: false, floatingVisible: true }));

    const floatingWindow = electronApp.windows().find((win) => win.url().includes('floating-icon.html'));
    expect(floatingWindow).toBeTruthy();

    const baseFloatingBounds = await readFloatingWindowBounds(electronApp);
    expect(baseFloatingBounds).toBeTruthy();

    await floatingWindow.evaluate(() => {
      window.floatingAPI.dragStart();
      window.floatingAPI.dragMove(-160, 115);
      window.floatingAPI.dragEnd();
    });

    await expect.poll(async () => {
      const nextBounds = await readFloatingWindowBounds(electronApp);
      return JSON.stringify({
        x: nextBounds?.x || 0,
        y: nextBounds?.y || 0,
      });
    }).not.toBe(JSON.stringify({
      x: baseFloatingBounds.x,
      y: baseFloatingBounds.y,
    }));

    const movedFloatingBounds = await readFloatingWindowBounds(electronApp);
    expect(movedFloatingBounds).toBeTruthy();

    await floatingWindow.evaluate(() => window.floatingAPI.expand());

    await expect.poll(async () => JSON.stringify(await readWindowVisibilityState(electronApp)), { timeout: 7000 })
      .toBe(JSON.stringify({ mainVisible: true, floatingVisible: false }));
    await expect.poll(
      () => mainWindowMatchesFloatingRestorePosition(electronApp, movedFloatingBounds),
      { timeout: 7000 },
    ).toBe(true);
  } finally {
    await cleanup();
  }
});

test('exiting compact mode preserves the settled full-window height for multi-line tasks', async () => {
  const { electronApp, page, cleanup } = await launchApp({ background: false });

  try {
    await page.locator(TASK_INPUT_SELECTOR).fill('First line\nSecond line that keeps the textarea tall');

    const getMainHeight = async () => electronApp.evaluate(({ BrowserWindow }) => {
      const main = BrowserWindow.getAllWindows().find((win) => (
        !win.webContents.getURL().includes('floating-icon.html')
      ));
      return main ? main.getBounds().height : null;
    });

    await expect.poll(getMainHeight, { timeout: 7000 }).toBeLessThan(400);

    const initialHeight = await getMainHeight();
    expect(initialHeight).toBeGreaterThan(120);

    await page.locator('button[aria-label="Enter Compact Mode"]').click();
    await expect.poll(() => readWindowMode(page)).toBe('pill');
    await exitCompactMode(page);

    await expect.poll(getMainHeight, { timeout: 7000 }).toBeGreaterThanOrEqual(initialHeight);
  } finally {
    await cleanup();
  }
});

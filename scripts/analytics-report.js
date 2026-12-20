#!/usr/bin/env node

'use strict';

const fs = require('fs');
const path = require('path');

const DEFAULT_WINDOWS = [7, 30];
const DEFAULT_TOP_USERS = 25;
const DEFAULT_RECENT_DAYS = 14;
const DEFAULT_PAGE_SIZE = 1000;
const DEFAULT_ENV_CANDIDATES = [
  path.resolve(__dirname, '../web/.env'),
  path.resolve(__dirname, '../web/.env.local'),
  path.resolve(__dirname, '../.env'),
  path.resolve(__dirname, '../.env.local'),
];
const TRACK_REGEX = /track\(\s*['"]([^'"]+)['"]/g;
const SUPABASE_REPORT_QUERIES = [
  {
    pathname: '/rest/v1/app_focus_user_rollups',
    select: [
      'analytics_user_key',
      'customer_id',
      'customer_email',
      'customer_name',
      'installation_id',
      'install_id',
      'license_instance_id',
      'completed_subtasks_count',
      'checkins_shown_count',
      'missed_checkins_count',
      'detour_checkins_count',
    ],
  },
  {
    pathname: '/rest/v1/app_focus_sessions',
    select: [
      'id',
      'installation_id',
      'install_id',
      'license_instance_id',
      'customer_id',
      'mode',
      'started_at',
      'ended_at',
      'active_seconds',
      'outcome',
      'completed',
      'kept',
      'app_version',
      'channel',
    ],
  },
  {
    pathname: '/rest/v1/app_feedback_user_rollups',
    select: [
      'analytics_user_key',
      'user_resolution',
      'customer_id',
      'customer_email',
      'customer_name',
      'install_id',
      'license_instance_id',
      'feedback_row_count',
      'distinct_feedback_session_count',
      'total_feedback_session_minutes',
      'avg_feedback_session_minutes',
      'first_feedback_at',
      'last_feedback_at',
      'last_app_version',
      'last_channel',
    ],
  },
  {
    pathname: '/rest/v1/app_session_feedback',
    select: [
      'id',
      'session_id',
      'installation_id',
      'install_id',
      'license_instance_id',
      'feedback',
      'surface',
      'completion_type',
      'session_mode',
      'session_duration_minutes',
      'client_created_at',
      'received_at',
      'app_version',
      'channel',
    ],
  },
  {
    pathname: '/rest/v1/app_installations',
    select: [
      'id',
      'install_id',
      'license_instance_id',
      'app_version',
      'first_seen_at',
      'last_seen_at',
    ],
  },
];

function printHelp() {
  console.log(`Focana analytics report

Usage:
  node scripts/analytics-report.js [options]
  npm run metrics:report -- [options]

Options:
  --env-path=PATH       Load PUBLIC_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY from PATH
  --windows=7,30       Focus-activity windows in days (default: 7,30)
  --top-users=25       Number of people to show (default: 25)
  --all-users          Show every person in the console report
  --recent-days=14     Number of recent daily buckets to show (default: 14)
  --csv=PATH           Save the complete person-level usage report as CSV
  --json               Print machine-readable JSON
  --help               Show this help

Notes:
  - Usage comes from the opt-in Focus Insights ledger, not every Focana installation.
  - Names come from the preferred name/customer record; email is the fallback.
  - Task titles and notes are never queried or exported by this report.
  - The official PostHog CLI does not expose event-query commands, so this report audits
    current PostHog instrumentation from source and combines it with live Supabase data.
  - Environment variables override file values when both are present.`);
}

function parseArgs(argv) {
  const options = {
    envPath: '',
    windows: DEFAULT_WINDOWS.slice(),
    topUsers: DEFAULT_TOP_USERS,
    recentDays: DEFAULT_RECENT_DAYS,
    csvPath: '',
    allUsers: false,
    json: false,
  };

  for (const arg of argv) {
    if (arg === '--help' || arg === '-h') {
      options.help = true;
      continue;
    }
    if (arg === '--json') {
      options.json = true;
      continue;
    }
    if (arg === '--all-users') {
      options.allUsers = true;
      continue;
    }
    if (arg.startsWith('--env-path=')) {
      options.envPath = arg.slice('--env-path='.length).trim();
      if (!options.envPath) throw new Error('--env-path requires a file path.');
      continue;
    }
    if (arg.startsWith('--windows=')) {
      options.windows = parseNumberList(arg.slice('--windows='.length), '--windows');
      continue;
    }
    if (arg.startsWith('--top-users=')) {
      options.topUsers = parsePositiveInteger(arg.slice('--top-users='.length), '--top-users');
      continue;
    }
    if (arg.startsWith('--recent-days=')) {
      options.recentDays = parsePositiveInteger(arg.slice('--recent-days='.length), '--recent-days');
      continue;
    }
    if (arg.startsWith('--csv=')) {
      options.csvPath = arg.slice('--csv='.length).trim();
      if (!options.csvPath) throw new Error('--csv requires a file path.');
      continue;
    }
    throw new Error(`Unknown argument: ${arg}`);
  }

  return options;
}

function parsePositiveInteger(raw, flagName) {
  const normalized = String(raw).trim();
  if (!/^[1-9]\d*$/.test(normalized)) {
    throw new Error(`${flagName} must be a positive integer.`);
  }
  const value = Number(normalized);
  if (!Number.isSafeInteger(value)) {
    throw new Error(`${flagName} must be a safe positive integer.`);
  }
  return value;
}

function parseNumberList(raw, flagName) {
  const parts = String(raw).split(',');
  if (parts.length === 0 || parts.some((part) => !part.trim())) {
    throw new Error(`${flagName} must contain at least one positive integer.`);
  }
  const values = parts.map((part) => parsePositiveInteger(part, flagName));

  return Array.from(new Set(values)).sort((a, b) => a - b);
}

function findEnvPath(explicitPath) {
  if (explicitPath) {
    return path.resolve(process.cwd(), explicitPath);
  }

  for (const candidate of DEFAULT_ENV_CANDIDATES) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }

  return '';
}

function loadEnvFile(envPath) {
  if (!envPath || !fs.existsSync(envPath)) {
    return {};
  }

  const loaded = {};
  const content = fs.readFileSync(envPath, 'utf8');

  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;

    const match = line.match(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
    if (!match) continue;

    let value = match[2] ?? '';
    if (
      (value.startsWith('"') && value.endsWith('"'))
      || (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }

    loaded[match[1]] = value;
  }

  return loaded;
}

function resolveSupabaseConfig(envPath) {
  const fileEnv = loadEnvFile(envPath);
  const supabaseUrl = process.env.PUBLIC_SUPABASE_URL || fileEnv.PUBLIC_SUPABASE_URL || '';
  const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY || fileEnv.SUPABASE_SERVICE_ROLE_KEY || '';

  if (!supabaseUrl || !serviceRoleKey) {
    throw new Error(
      [
        'Missing PUBLIC_SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY.',
        envPath ? `Checked env file: ${envPath}` : 'No env file was found automatically.',
        'You can pass --env-path=... or export the variables directly.',
      ].join(' ')
    );
  }

  return {
    supabaseUrl,
    serviceRoleKey,
    envPath: envPath || null,
  };
}

function createHeaders(serviceRoleKey, extraHeaders = {}) {
  return {
    apikey: serviceRoleKey,
    Authorization: `Bearer ${serviceRoleKey}`,
    ...extraHeaders,
  };
}

function redactSecret(text, secret) {
  const value = String(text || '');
  return secret ? value.split(secret).join('[REDACTED]') : value;
}

async function fetchAllRows({
  supabaseUrl,
  serviceRoleKey,
  pathname,
  select,
  pageSize = DEFAULT_PAGE_SIZE,
  fetchImpl = fetch,
}) {
  if (!Number.isSafeInteger(pageSize) || pageSize <= 0) {
    throw new Error('pageSize must be a safe positive integer.');
  }
  const rows = [];
  let offset = 0;

  while (true) {
    const url = new URL(pathname, supabaseUrl);
    url.searchParams.set('select', select);

    const response = await fetchImpl(url, {
      headers: createHeaders(serviceRoleKey, {
        Range: `${offset}-${offset + pageSize - 1}`,
      }),
    });

    const text = await response.text();
    if (!response.ok) {
      throw new Error(`${pathname} query failed: ${redactSecret(text, serviceRoleKey) || response.status}`);
    }

    let batch;
    try {
      batch = text ? JSON.parse(text) : [];
    } catch (_) {
      throw new Error(`${pathname} query returned malformed JSON.`);
    }
    if (!Array.isArray(batch)) {
      throw new Error(`${pathname} query returned a non-array response.`);
    }
    rows.push(...batch);

    if (batch.length < pageSize) {
      break;
    }

    offset += pageSize;
  }

  return rows;
}

function collectTrackedEvents(rootDir) {
  const eventMap = new Map();
  const searchRoot = path.resolve(rootDir, 'src/renderer');

  walkFiles(searchRoot, (filePath) => {
    if (!/\.(js|jsx|ts|tsx)$/.test(filePath)) return;
    const content = fs.readFileSync(filePath, 'utf8');
    const relativePath = path.relative(rootDir, filePath);
    const lines = content.split(/\r?\n/);

    for (let index = 0; index < lines.length; index += 1) {
      let match;
      TRACK_REGEX.lastIndex = 0;
      while ((match = TRACK_REGEX.exec(lines[index])) !== null) {
        const eventName = match[1];
        const existing = eventMap.get(eventName) || [];
        existing.push(`${relativePath}:${index + 1}`);
        eventMap.set(eventName, existing);
      }
    }
  });

  return Array.from(eventMap.entries())
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([event, locations]) => ({
      event,
      locations,
    }));
}

function walkFiles(dirPath, visitor) {
  if (!fs.existsSync(dirPath)) return;
  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    const fullPath = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      walkFiles(fullPath, visitor);
    } else if (entry.isFile()) {
      visitor(fullPath);
    }
  }
}

function countBy(items, keyFn) {
  const counts = {};
  for (const item of items) {
    const key = normalizeBucketKey(keyFn(item));
    counts[key] = (counts[key] || 0) + 1;
  }
  return sortCountMap(counts);
}

function sortCountMap(map) {
  return Object.fromEntries(
    Object.entries(map).sort((a, b) => {
      if (b[1] !== a[1]) return b[1] - a[1];
      return a[0].localeCompare(b[0]);
    })
  );
}

function normalizeBucketKey(value) {
  if (value === null || value === undefined) return 'unknown';
  const text = String(value).trim();
  return text || 'unknown';
}

function numericSum(items, valueFn) {
  return items.reduce((total, item) => total + (Number(valueFn(item)) || 0), 0);
}

function round(value, digits = 2) {
  return Number((Number(value) || 0).toFixed(digits));
}

function isoDay(input) {
  if (input === null || input === undefined || (typeof input === 'string' && !input.trim())) return null;
  const date = new Date(input);
  if (Number.isNaN(date.getTime())) return null;
  return date.toISOString().slice(0, 10);
}

function isoTimestamp(input) {
  if (input === null || input === undefined || (typeof input === 'string' && !input.trim())) return null;
  const date = new Date(input);
  if (Number.isNaN(date.getTime())) return null;
  return date.toISOString();
}

function firstValidTimestamp(...inputs) {
  for (const input of inputs) {
    const timestamp = isoTimestamp(input);
    if (timestamp) return timestamp;
  }
  return null;
}

function labelForRollup(rollup) {
  if (rollup.customer_email) {
    return rollup.customer_name
      ? `${rollup.customer_name} <${rollup.customer_email}>`
      : rollup.customer_email;
  }
  if (rollup.customer_name) return rollup.customer_name;

  const key = String(rollup.analytics_user_key || '').slice(0, 8) || 'unknown';
  return `${rollup.user_resolution || 'user'}:${key}`;
}

function cleanText(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function buildFocusIdentityMaps(focusRollups) {
  const byAnalyticsKey = new Map();
  const byInstallationId = new Map();
  const byCustomerId = new Map();

  for (const row of focusRollups) {
    const analyticsKey = cleanText(row.analytics_user_key);
    const installationId = cleanText(row.installation_id);
    const customerId = cleanText(row.customer_id);
    if (analyticsKey) byAnalyticsKey.set(analyticsKey, row);
    if (installationId) byInstallationId.set(installationId, row);
    if (customerId) byCustomerId.set(customerId, row);
  }

  return { byAnalyticsKey, byInstallationId, byCustomerId };
}

function focusAnalyticsKey(session, installationsById) {
  const installation = installationsById.get(cleanText(session.installation_id));
  return cleanText(session.license_instance_id)
    || cleanText(installation?.license_instance_id)
    || cleanText(session.install_id)
    || `focus-session:${session.id}`;
}

function identityForFocusSession(session, analyticsKey, identityMaps) {
  return identityMaps.byAnalyticsKey.get(analyticsKey)
    || identityMaps.byInstallationId.get(cleanText(session.installation_id))
    || identityMaps.byCustomerId.get(cleanText(session.customer_id))
    || {};
}

function createUsageMetric() {
  return {
    sessions: 0,
    active_seconds: 0,
    completed_tasks: 0,
    kept_sessions: 0,
    active_days: new Set(),
  };
}

function addSessionToMetric(metric, session) {
  metric.sessions += 1;
  metric.active_seconds += Math.max(0, Number(session.active_seconds) || 0);
  if (session.completed === true) metric.completed_tasks += 1;
  if (session.kept === true) metric.kept_sessions += 1;
  const day = isoDay(session.started_at);
  if (day) metric.active_days.add(day);
}

function finalizeUsageMetric(metric) {
  return {
    sessions: metric.sessions,
    active_minutes: round(metric.active_seconds / 60, 1),
    active_hours: round(metric.active_seconds / 3600, 1),
    active_days: metric.active_days.size,
    completed_tasks: metric.completed_tasks,
    kept_sessions: metric.kept_sessions,
  };
}

function classifyFocusIdentity(person) {
  if (person.customer_name || person.customer_email) return 'identified';
  if (person.license_instance_id) return 'license_instance';
  if (person.install_id) return 'install';
  return 'session';
}

function labelForFocusPerson(person) {
  if (person.customer_name) return person.customer_name;
  if (person.customer_email) return person.customer_email;
  const installId = cleanText(person.install_id);
  if (installId) return `Anonymous install …${installId.slice(-8)}`;
  const key = cleanText(person.analytics_user_key);
  return `Anonymous user …${key.slice(-8) || 'unknown'}`;
}

function buildFocusPeople({ focusRollups, focusSessions, installations, windows, now = new Date() }) {
  const installationsById = new Map(
    installations.map((row) => [cleanText(row.id), row])
  );
  const identityMaps = buildFocusIdentityMaps(focusRollups);
  const cutoffs = Object.fromEntries(windows.map((days) => {
    const cutoff = new Date(now);
    cutoff.setDate(cutoff.getDate() - days);
    return [`${days}d`, cutoff];
  }));
  const people = new Map();

  for (const session of focusSessions) {
    const analyticsKey = focusAnalyticsKey(session, installationsById);
    const identity = identityForFocusSession(session, analyticsKey, identityMaps);
    const installation = installationsById.get(cleanText(session.installation_id)) || {};
    let person = people.get(analyticsKey);

    if (!person) {
      person = {
        analytics_user_key: analyticsKey,
        customer_id: cleanText(identity.customer_id || session.customer_id) || null,
        customer_name: cleanText(identity.customer_name) || null,
        customer_email: cleanText(identity.customer_email).toLowerCase() || null,
        installation_id: cleanText(identity.installation_id || session.installation_id) || null,
        install_id: cleanText(identity.install_id || session.install_id || installation.install_id) || null,
        license_instance_id: cleanText(identity.license_instance_id || session.license_instance_id || installation.license_instance_id) || null,
        first_focus_at: null,
        last_focus_at: null,
        last_app_version: 'unknown',
        last_channel: 'unknown',
        all_time: createUsageMetric(),
        windows: Object.fromEntries(windows.map((days) => [`${days}d`, createUsageMetric()])),
        modes: {},
      };
      people.set(analyticsKey, person);
    } else {
      person.customer_name ||= cleanText(identity.customer_name) || null;
      person.customer_email ||= cleanText(identity.customer_email).toLowerCase() || null;
      person.customer_id ||= cleanText(identity.customer_id || session.customer_id) || null;
    }

    const startedAt = isoTimestamp(session.started_at);
    const activityAt = firstValidTimestamp(session.ended_at, session.started_at);
    if (startedAt && (!person.first_focus_at || startedAt < person.first_focus_at)) {
      person.first_focus_at = startedAt;
    }
    if (activityAt && (!person.last_focus_at || activityAt >= person.last_focus_at)) {
      person.last_focus_at = activityAt;
      person.last_app_version = cleanText(session.app_version) || 'unknown';
      person.last_channel = cleanText(session.channel) || 'unknown';
    }

    addSessionToMetric(person.all_time, session);
    const mode = normalizeBucketKey(session.mode);
    person.modes[mode] = (person.modes[mode] || 0) + 1;

    const startedDate = startedAt ? new Date(startedAt) : null;
    for (const [windowKey, cutoff] of Object.entries(cutoffs)) {
      if (startedDate && startedDate >= cutoff && startedDate <= now) {
        addSessionToMetric(person.windows[windowKey], session);
      }
    }
  }

  return Array.from(people.values())
    .map((person) => {
      const rollup = identityMaps.byAnalyticsKey.get(person.analytics_user_key) || {};
      return {
        analytics_user_key: person.analytics_user_key,
        label: labelForFocusPerson(person),
        identity_status: classifyFocusIdentity(person),
        customer_name: person.customer_name,
        customer_email: person.customer_email,
        installation_id: person.installation_id,
        install_id: person.install_id,
        license_instance_id: person.license_instance_id,
        first_focus_at: person.first_focus_at,
        last_focus_at: person.last_focus_at,
        last_app_version: person.last_app_version,
        last_channel: person.last_channel,
        all_time: finalizeUsageMetric(person.all_time),
        windows: Object.fromEntries(
          Object.entries(person.windows).map(([key, metric]) => [key, finalizeUsageMetric(metric)])
        ),
        modes: sortCountMap(person.modes),
        completed_subtasks: Number(rollup.completed_subtasks_count) || 0,
        checkins_shown: Number(rollup.checkins_shown_count) || 0,
        missed_checkins: Number(rollup.missed_checkins_count) || 0,
        detour_checkins: Number(rollup.detour_checkins_count) || 0,
        usage_source: 'focus_ledger',
      };
    })
    .sort((a, b) => {
      const recentDiff = String(b.last_focus_at || '').localeCompare(String(a.last_focus_at || ''));
      if (recentDiff !== 0) return recentDiff;
      return b.all_time.active_minutes - a.all_time.active_minutes;
    });
}

function feedbackAnalyticsKey(row, installationsById) {
  const installation = installationsById.get(cleanText(row.installation_id));
  return cleanText(installation?.license_instance_id)
    || cleanText(row.license_instance_id)
    || cleanText(installation?.install_id)
    || cleanText(row.install_id)
    || `feedback:${row.id}`;
}

function buildFeedbackPeople({ feedbackRollups, feedbackRows, installations, windows, now = new Date() }) {
  const installationsById = new Map(installations.map((row) => [cleanText(row.id), row]));
  const rollupsByKey = new Map(
    feedbackRollups.map((row) => [cleanText(row.analytics_user_key), row])
  );
  const cutoffs = Object.fromEntries(windows.map((days) => {
    const cutoff = new Date(now);
    cutoff.setDate(cutoff.getDate() - days);
    return [`${days}d`, cutoff];
  }));
  const people = new Map();

  for (const row of feedbackRows) {
    const analyticsKey = feedbackAnalyticsKey(row, installationsById);
    const rollup = rollupsByKey.get(analyticsKey) || {};
    const installation = installationsById.get(cleanText(row.installation_id)) || {};
    let person = people.get(analyticsKey);
    if (!person) {
      person = {
        analytics_user_key: analyticsKey,
        customer_id: cleanText(rollup.customer_id) || null,
        customer_name: cleanText(rollup.customer_name) || null,
        customer_email: cleanText(rollup.customer_email).toLowerCase() || null,
        installation_id: cleanText(rollup.installation_id || row.installation_id) || null,
        install_id: cleanText(rollup.install_id || installation.install_id || row.install_id) || null,
        license_instance_id: cleanText(rollup.license_instance_id || installation.license_instance_id || row.license_instance_id) || null,
        first_focus_at: null,
        last_focus_at: null,
        last_app_version: 'unknown',
        last_channel: 'unknown',
        all_time: createUsageMetric(),
        windows: Object.fromEntries(windows.map((days) => [`${days}d`, createUsageMetric()])),
        modes: {},
      };
      people.set(analyticsKey, person);
    }

    const eventAt = firstValidTimestamp(row.client_created_at, row.received_at);
    if (eventAt && (!person.first_focus_at || eventAt < person.first_focus_at)) {
      person.first_focus_at = eventAt;
    }
    if (eventAt && (!person.last_focus_at || eventAt >= person.last_focus_at)) {
      person.last_focus_at = eventAt;
      person.last_app_version = cleanText(row.app_version || rollup.last_app_version) || 'unknown';
      person.last_channel = cleanText(row.channel || rollup.last_channel) || 'unknown';
    }

    const session = {
      active_seconds: Math.max(0, Number(row.session_duration_minutes) || 0) * 60,
      completed: row.completion_type === 'completed',
      kept: row.completion_type === 'kept',
      started_at: eventAt,
    };
    addSessionToMetric(person.all_time, session);
    const mode = normalizeBucketKey(row.session_mode);
    person.modes[mode] = (person.modes[mode] || 0) + 1;
    const eventDate = eventAt ? new Date(eventAt) : null;
    for (const [windowKey, cutoff] of Object.entries(cutoffs)) {
      if (eventDate && eventDate >= cutoff && eventDate <= now) {
        addSessionToMetric(person.windows[windowKey], session);
      }
    }
  }

  return Array.from(people.values()).map((person) => ({
    analytics_user_key: person.analytics_user_key,
    label: labelForFocusPerson(person),
    identity_status: classifyFocusIdentity(person),
    customer_name: person.customer_name,
    customer_email: person.customer_email,
    installation_id: person.installation_id,
    install_id: person.install_id,
    license_instance_id: person.license_instance_id,
    first_focus_at: person.first_focus_at,
    last_focus_at: person.last_focus_at,
    last_app_version: person.last_app_version,
    last_channel: person.last_channel,
    all_time: finalizeUsageMetric(person.all_time),
    windows: Object.fromEntries(
      Object.entries(person.windows).map(([key, metric]) => [key, finalizeUsageMetric(metric)])
    ),
    modes: sortCountMap(person.modes),
    completed_subtasks: 0,
    checkins_shown: 0,
    missed_checkins: 0,
    detour_checkins: 0,
    usage_source: 'session_feedback',
  }));
}

function mergeUsagePeople(focusPeople, feedbackPeople) {
  const merged = new Map(focusPeople.map((person) => [person.analytics_user_key, {
    ...person,
    feedback_sessions_observed: 0,
  }]));

  for (const feedbackPerson of feedbackPeople) {
    const existing = merged.get(feedbackPerson.analytics_user_key);
    if (!existing) {
      merged.set(feedbackPerson.analytics_user_key, {
        ...feedbackPerson,
        feedback_sessions_observed: feedbackPerson.all_time.sessions,
      });
      continue;
    }
    existing.customer_name ||= feedbackPerson.customer_name;
    existing.customer_email ||= feedbackPerson.customer_email;
    existing.customer_id ||= feedbackPerson.customer_id;
    existing.feedback_sessions_observed = feedbackPerson.all_time.sessions;
    existing.usage_source = 'focus_ledger';
    existing.label = labelForFocusPerson(existing);
    existing.identity_status = classifyFocusIdentity(existing);
  }

  return Array.from(merged.values()).sort((a, b) => {
    const recentDiff = String(b.last_focus_at || '').localeCompare(String(a.last_focus_at || ''));
    if (recentDiff !== 0) return recentDiff;
    return b.all_time.active_minutes - a.all_time.active_minutes;
  });
}

function buildRecentUsageDayBuckets({
  focusSessions,
  feedbackRows,
  installations,
  recentDays,
  now = new Date(),
}) {
  const installationsById = new Map(installations.map((row) => [cleanText(row.id), row]));
  const focusKeys = new Set(
    focusSessions.map((session) => focusAnalyticsKey(session, installationsById))
  );
  const buckets = new Map();
  for (let offset = recentDays - 1; offset >= 0; offset -= 1) {
    const day = new Date(now);
    day.setHours(0, 0, 0, 0);
    day.setDate(day.getDate() - offset);
    buckets.set(day.toISOString().slice(0, 10), { sessions: 0, active_seconds: 0, users: new Set() });
  }

  function addEvent(key, timestamp, activeSeconds) {
    const day = isoDay(timestamp);
    if (!day || !buckets.has(day)) return;
    const bucket = buckets.get(day);
    bucket.sessions += 1;
    bucket.active_seconds += Math.max(0, Number(activeSeconds) || 0);
    bucket.users.add(key);
  }

  for (const session of focusSessions) {
    addEvent(
      focusAnalyticsKey(session, installationsById),
      session.started_at,
      session.active_seconds
    );
  }
  for (const row of feedbackRows) {
    const key = feedbackAnalyticsKey(row, installationsById);
    if (focusKeys.has(key)) continue;
    addEvent(
      key,
      row.client_created_at || row.received_at,
      (Number(row.session_duration_minutes) || 0) * 60
    );
  }

  return Array.from(buckets.entries()).map(([day, bucket]) => ({
    day,
    active_users: bucket.users.size,
    sessions: bucket.sessions,
    active_minutes: round(bucket.active_seconds / 60, 1),
  }));
}

function buildRecentFocusDayBuckets(focusSessions, recentDays, now = new Date()) {
  const buckets = new Map();
  for (let offset = recentDays - 1; offset >= 0; offset -= 1) {
    const day = new Date(now);
    day.setHours(0, 0, 0, 0);
    day.setDate(day.getDate() - offset);
    buckets.set(day.toISOString().slice(0, 10), { sessions: 0, active_seconds: 0, users: new Set() });
  }

  for (const session of focusSessions) {
    const day = isoDay(session.started_at);
    if (!day || !buckets.has(day)) continue;
    const bucket = buckets.get(day);
    bucket.sessions += 1;
    bucket.active_seconds += Math.max(0, Number(session.active_seconds) || 0);
    bucket.users.add(cleanText(session.license_instance_id) || cleanText(session.install_id) || cleanText(session.installation_id));
  }

  return Array.from(buckets.entries()).map(([day, bucket]) => ({
    day,
    active_users: bucket.users.size,
    sessions: bucket.sessions,
    active_minutes: round(bucket.active_seconds / 60, 1),
  }));
}

function buildRecentDayBuckets(feedbackRows, recentDays, now = new Date()) {
  const today = new Date(now);
  const buckets = new Map();

  for (let offset = recentDays - 1; offset >= 0; offset -= 1) {
    const day = new Date(today);
    day.setHours(0, 0, 0, 0);
    day.setDate(day.getDate() - offset);
    buckets.set(day.toISOString().slice(0, 10), 0);
  }

  for (const row of feedbackRows) {
    const day = isoDay(firstValidTimestamp(row.client_created_at, row.received_at));
    if (day && buckets.has(day)) {
      buckets.set(day, buckets.get(day) + 1);
    }
  }

  return Array.from(buckets.entries()).map(([day, count]) => ({ day, count }));
}

function buildSessionLengthSummary(feedbackRows) {
  const byMode = {};
  let overallMin = null;
  let overallMax = null;
  let overallMinutes = 0;

  for (const row of feedbackRows) {
    const mode = normalizeBucketKey(row.session_mode);
    const duration = Number(row.session_duration_minutes) || 0;

    if (!byMode[mode]) {
      byMode[mode] = {
        sessions: 0,
        total_minutes: 0,
        min_minutes: null,
        max_minutes: null,
      };
    }

    byMode[mode].sessions += 1;
    byMode[mode].total_minutes += duration;
    byMode[mode].min_minutes = byMode[mode].min_minutes === null
      ? duration
      : Math.min(byMode[mode].min_minutes, duration);
    byMode[mode].max_minutes = byMode[mode].max_minutes === null
      ? duration
      : Math.max(byMode[mode].max_minutes, duration);

    overallMinutes += duration;
    overallMin = overallMin === null ? duration : Math.min(overallMin, duration);
    overallMax = overallMax === null ? duration : Math.max(overallMax, duration);
  }

  for (const values of Object.values(byMode)) {
    values.total_minutes = round(values.total_minutes);
    values.avg_minutes = round(values.total_minutes / Math.max(values.sessions, 1));
    values.min_minutes = round(values.min_minutes);
    values.max_minutes = round(values.max_minutes);
  }

  return {
    overall: {
      sessions: feedbackRows.length,
      total_minutes: round(overallMinutes),
      avg_minutes: round(overallMinutes / Math.max(feedbackRows.length, 1)),
      min_minutes: round(overallMin),
      max_minutes: round(overallMax),
    },
    by_mode: byMode,
  };
}

function buildSummary({
  focusRollups,
  focusSessions,
  feedbackRollups,
  feedbackRows,
  installations,
  windows,
  topUsers,
  allUsers = false,
  recentDays,
  trackedEvents,
  envPath,
  supabaseUrl,
  now = new Date(),
}) {
  const focusPeople = buildFocusPeople({ focusRollups, focusSessions, installations, windows, now });
  const feedbackPeople = buildFeedbackPeople({ feedbackRollups, feedbackRows, installations, windows, now });
  const people = mergeUsagePeople(focusPeople, feedbackPeople);
  const sessionLengths = buildSessionLengthSummary(feedbackRows);
  const windowSummaries = windows.map((days) => {
    const cutoff = new Date(now);
    cutoff.setDate(cutoff.getDate() - days);
    const activePeople = people.filter((person) => person.windows[`${days}d`]?.sessions > 0);

    return {
      days,
      active_users: activePeople.length,
      identified_users: activePeople.filter((person) => person.identity_status === 'identified').length,
      sessions: numericSum(activePeople, (person) => person.windows[`${days}d`].sessions),
      active_minutes: round(numericSum(activePeople, (person) => person.windows[`${days}d`].active_minutes), 1),
    };
  });

  const topFeedbackRollups = feedbackRollups
    .slice()
    .sort((a, b) => {
      const countDiff = (Number(b.feedback_row_count) || 0) - (Number(a.feedback_row_count) || 0);
      if (countDiff !== 0) return countDiff;
      return String(a.analytics_user_key || '').localeCompare(String(b.analytics_user_key || ''));
    })
    .slice(0, topUsers)
    .map((row) => ({
      label: labelForRollup(row),
      user_resolution: row.user_resolution || 'unknown',
      feedback_row_count: Number(row.feedback_row_count) || 0,
      distinct_feedback_session_count: Number(row.distinct_feedback_session_count) || 0,
      total_feedback_session_minutes: round(row.total_feedback_session_minutes),
      avg_feedback_session_minutes: round(row.avg_feedback_session_minutes),
      first_feedback_at: isoTimestamp(row.first_feedback_at),
      last_feedback_at: isoTimestamp(row.last_feedback_at),
      last_app_version: row.last_app_version || 'unknown',
      last_channel: row.last_channel || 'unknown',
    }));

  return {
    generated_at: now.toISOString(),
    source: {
      supabase_host: new URL(supabaseUrl).host,
      env_path: envPath,
      caveats: [
        'Focus Ledger usage is precise. For people without Focus Ledger data, the report falls back to sessions where completion feedback was recorded.',
        'Feedback-backed totals are a lower bound and are not app-open DAU/WAU.',
        'A preferred name is shown when it has synced to the customer record; otherwise email or an anonymous install label is used.',
        'Task titles, notes, and detour text are not queried or exported.',
        'The official PostHog CLI does not support analytics querying, so PostHog output here is an instrumentation audit from source.',
      ],
    },
    who: {
      tracked_users_total: people.length,
      precise_focus_ledger_users: people.filter((person) => person.usage_source === 'focus_ledger').length,
      feedback_fallback_users: people.filter((person) => person.usage_source === 'session_feedback').length,
      identified_users: people.filter((person) => person.identity_status === 'identified').length,
      anonymous_users: people.filter((person) => person.identity_status !== 'identified').length,
      users_by_identity_status: countBy(people, (person) => person.identity_status),
      active_windows: windowSummaries,
      installs_total: installations.length,
      installs_by_latest_app_version: countBy(installations, (row) => row.app_version || 'unknown'),
      people,
      people_display_limit: allUsers ? people.length : Math.min(topUsers, people.length),
    },
    usage: {
      sessions_total: numericSum(people, (person) => person.all_time.sessions),
      active_minutes_total: round(numericSum(people, (person) => person.all_time.active_minutes), 1),
      active_hours_total: round(numericSum(people, (person) => person.all_time.active_minutes) / 60, 1),
      completed_tasks_total: numericSum(people, (person) => person.all_time.completed_tasks),
      kept_sessions_total: numericSum(people, (person) => person.all_time.kept_sessions),
      sessions_by_mode: sortCountMap(people.reduce((totals, person) => {
        for (const [mode, count] of Object.entries(person.modes)) {
          totals[mode] = (totals[mode] || 0) + count;
        }
        return totals;
      }, {})),
      sessions_by_outcome: focusSessions.length > 0
        ? countBy(focusSessions, (row) => row.outcome || 'unknown')
        : countBy(feedbackRows, (row) => row.completion_type || 'unknown'),
      recent_focus_days: buildRecentUsageDayBuckets({
        focusSessions,
        feedbackRows,
        installations,
        recentDays,
        now,
      }),
    },
    feedback: {
      feedback_users_total: feedbackRollups.length,
      feedback_rows_total: feedbackRows.length,
      feedback_minutes_total: round(numericSum(feedbackRows, (row) => row.session_duration_minutes)),
      session_lengths: sessionLengths,
      recent_feedback_days: buildRecentDayBuckets(feedbackRows, recentDays, now),
      top_users: topFeedbackRollups,
    },
    in_what_ways: {
      feedback_by_surface: countBy(feedbackRows, (row) => row.surface || 'unknown'),
      feedback_by_completion_type: countBy(feedbackRows, (row) => row.completion_type || 'unknown'),
      feedback_by_session_mode: countBy(feedbackRows, (row) => row.session_mode || 'unknown'),
      thumbs: countBy(feedbackRows, (row) => row.feedback || 'unknown'),
      posthog: {
        distinct_id_strategy: 'license_instance_id first, then install_id',
        unique_event_count: trackedEvents.length,
        events: trackedEvents,
      },
    },
  };
}

function formatNumber(value) {
  return new Intl.NumberFormat('en-US').format(Number(value) || 0);
}

function formatWindowSummary(windowSummary) {
  return `${windowSummary.days}d: ${formatNumber(windowSummary.active_users)} active people (${formatNumber(windowSummary.identified_users)} identified) | ${formatNumber(windowSummary.sessions)} sessions | ${formatNumber(windowSummary.active_minutes)} min`;
}

function formatTopUser(row) {
  return `${row.label} | ${row.feedback_row_count} feedback rows | ${row.distinct_feedback_session_count} sessions | ${row.total_feedback_session_minutes} min | last ${row.last_feedback_at || 'unknown'}`;
}

function formatCountMap(map) {
  return Object.entries(map).map(([key, count]) => `${key}: ${formatNumber(count)}`);
}

function formatFocusPerson(person) {
  const email = person.customer_email && person.customer_email !== person.label
    ? ` <${person.customer_email}>`
    : '';
  const windows = Object.entries(person.windows)
    .map(([key, metric]) => `${key} ${metric.sessions} sessions/${metric.active_minutes} min/${metric.active_days} days`)
    .join(' | ');
  const source = person.usage_source === 'focus_ledger' ? 'ledger' : 'feedback fallback';
  return `${person.label}${email} | ${windows} | all ${person.all_time.sessions} sessions/${person.all_time.active_minutes} min | ${source} | last ${person.last_focus_at || 'unknown'}`;
}

function csvEscape(value) {
  const text = value === null || value === undefined ? '' : String(value);
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

function buildPeopleCsv(people, windows) {
  const baseColumns = [
    ['name', (person) => person.customer_name],
    ['email', (person) => person.customer_email],
    ['identity_status', (person) => person.identity_status],
    ['usage_source', (person) => person.usage_source],
    ['anonymous_label', (person) => person.identity_status === 'identified' ? '' : person.label],
    ['first_focus_at', (person) => person.first_focus_at],
    ['last_focus_at', (person) => person.last_focus_at],
    ['all_sessions', (person) => person.all_time.sessions],
    ['all_focus_minutes', (person) => person.all_time.active_minutes],
    ['all_active_days', (person) => person.all_time.active_days],
    ['completed_tasks', (person) => person.all_time.completed_tasks],
    ['kept_sessions', (person) => person.all_time.kept_sessions],
    ['completed_subtasks', (person) => person.completed_subtasks],
    ['checkins_shown', (person) => person.checkins_shown],
    ['missed_checkins', (person) => person.missed_checkins],
    ['detour_checkins', (person) => person.detour_checkins],
  ];
  const windowColumns = windows.flatMap((days) => {
    const key = `${days}d`;
    return [
      [`${key}_sessions`, (person) => person.windows[key].sessions],
      [`${key}_focus_minutes`, (person) => person.windows[key].active_minutes],
      [`${key}_active_days`, (person) => person.windows[key].active_days],
      [`${key}_completed_tasks`, (person) => person.windows[key].completed_tasks],
    ];
  });
  const tailColumns = [
    ['last_app_version', (person) => person.last_app_version],
    ['last_channel', (person) => person.last_channel],
    ['installation_id', (person) => person.installation_id],
    ['install_id', (person) => person.install_id],
    ['license_instance_id', (person) => person.license_instance_id],
  ];
  const columns = [...baseColumns, ...windowColumns, ...tailColumns];
  const lines = [columns.map(([name]) => csvEscape(name)).join(',')];
  for (const person of people) {
    lines.push(columns.map(([, getter]) => csvEscape(getter(person))).join(','));
  }
  return `${lines.join('\n')}\n`;
}

function printPrettyReport(summary) {
  console.log('Focana Analytics Snapshot');
  console.log(`Generated: ${summary.generated_at}`);
  console.log(`Supabase host: ${summary.source.supabase_host}`);
  console.log(`Env file: ${summary.source.env_path || 'process environment only'}`);
  console.log('');
  console.log('Caveats');
  for (const caveat of summary.source.caveats) {
    console.log(`- ${caveat}`);
  }
  console.log('');
  console.log('Who');
  console.log(`- People with recorded usage: ${formatNumber(summary.who.tracked_users_total)}`);
  console.log(`- Precise Focus Ledger: ${formatNumber(summary.who.precise_focus_ledger_users)}`);
  console.log(`- Session-feedback fallback: ${formatNumber(summary.who.feedback_fallback_users)}`);
  console.log(`- Identified by name/email: ${formatNumber(summary.who.identified_users)}`);
  console.log(`- Anonymous: ${formatNumber(summary.who.anonymous_users)}`);
  console.log(`- Total installs: ${formatNumber(summary.who.installs_total)}`);
  console.log(`- By identity: ${formatCountMap(summary.who.users_by_identity_status).join(' | ')}`);
  console.log(`- Latest install versions: ${formatCountMap(summary.who.installs_by_latest_app_version).join(' | ')}`);
  console.log('- Active windows:');
  for (const windowSummary of summary.who.active_windows) {
    console.log(`- ${formatWindowSummary(windowSummary)}`);
  }
  console.log('- People (most recently active first):');
  const displayedPeople = summary.who.people.slice(0, summary.who.people_display_limit);
  if (displayedPeople.length === 0) {
    console.log('  No Focus Insights sessions have synced yet.');
  } else {
    for (const person of displayedPeople) {
      console.log(`  ${formatFocusPerson(person)}`);
    }
  }
  if (summary.who.people_display_limit < summary.who.tracked_users_total) {
    console.log(`  Showing ${summary.who.people_display_limit} of ${summary.who.tracked_users_total}; use --all-users or --csv=PATH for everyone.`);
  }
  console.log('');
  console.log('Usage');
  console.log(`- Sessions: ${formatNumber(summary.usage.sessions_total)}`);
  console.log(`- Active focus time: ${formatNumber(summary.usage.active_minutes_total)} min (${formatNumber(summary.usage.active_hours_total)} hours)`);
  console.log(`- Completed tasks: ${formatNumber(summary.usage.completed_tasks_total)}`);
  console.log(`- Saved/kept sessions: ${formatNumber(summary.usage.kept_sessions_total)}`);
  console.log(`- Session modes: ${formatCountMap(summary.usage.sessions_by_mode).join(' | ')}`);
  console.log(`- Outcomes: ${formatCountMap(summary.usage.sessions_by_outcome).join(' | ')}`);
  console.log('- Recent focus days:');
  for (const bucket of summary.usage.recent_focus_days) {
    console.log(`  ${bucket.day}: ${formatNumber(bucket.active_users)} people | ${formatNumber(bucket.sessions)} sessions | ${formatNumber(bucket.active_minutes)} min`);
  }
  console.log('');
  console.log('Feedback (secondary signal)');
  console.log(`- People who left feedback: ${formatNumber(summary.feedback.feedback_users_total)}`);
  console.log(`- Feedback rows: ${formatNumber(summary.feedback.feedback_rows_total)}`);
  console.log(`- Feedback sentiment: ${formatCountMap(summary.in_what_ways.thumbs).join(' | ')}`);
  console.log('');
  console.log('In What Ways');
  console.log(`- Session mode: ${formatCountMap(summary.in_what_ways.feedback_by_session_mode).join(' | ')}`);
  console.log(`- Completion type: ${formatCountMap(summary.in_what_ways.feedback_by_completion_type).join(' | ')}`);
  console.log(`- Feedback surface: ${formatCountMap(summary.in_what_ways.feedback_by_surface).join(' | ')}`);
  console.log(`- PostHog event coverage (${formatNumber(summary.in_what_ways.posthog.unique_event_count)} events):`);
  for (const event of summary.in_what_ways.posthog.events) {
    console.log(`  ${event.event}`);
  }
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    printHelp();
    return;
  }

  if (typeof fetch !== 'function') {
    throw new Error('Global fetch is unavailable in this Node runtime.');
  }

  const envPath = findEnvPath(options.envPath || process.env.FOCANA_ANALYTICS_ENV_PATH || '');
  const config = resolveSupabaseConfig(envPath);
  const repoRoot = path.resolve(__dirname, '..');

  const [focusRollups, focusSessions, feedbackRollups, feedbackRows, installations] = await Promise.all(
    SUPABASE_REPORT_QUERIES.map((query) => fetchAllRows({
      supabaseUrl: config.supabaseUrl,
      serviceRoleKey: config.serviceRoleKey,
      pathname: query.pathname,
      select: query.select.join(','),
    }))
  );

  const trackedEvents = collectTrackedEvents(repoRoot);
  const summary = buildSummary({
    focusRollups,
    focusSessions,
    feedbackRollups,
    feedbackRows,
    installations,
    windows: options.windows,
    topUsers: options.topUsers,
    allUsers: options.allUsers,
    recentDays: options.recentDays,
    trackedEvents,
    envPath: config.envPath,
    supabaseUrl: config.supabaseUrl,
  });

  if (options.csvPath) {
    const csvPath = path.resolve(process.cwd(), options.csvPath);
    fs.mkdirSync(path.dirname(csvPath), { recursive: true });
    fs.writeFileSync(csvPath, buildPeopleCsv(summary.who.people, options.windows), 'utf8');
    if (!options.json) {
      console.log(`Saved complete person-level CSV: ${csvPath}`);
      console.log('');
    }
  }

  if (options.json) {
    console.log(JSON.stringify(summary, null, 2));
    return;
  }

  printPrettyReport(summary);
}

if (require.main === module) {
  main().catch((error) => {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`[analytics-report] ${message}`);
    process.exit(1);
  });
}

module.exports = {
  SUPABASE_REPORT_QUERIES,
  buildFocusPeople,
  buildPeopleCsv,
  buildSummary,
  fetchAllRows,
  parseArgs,
};

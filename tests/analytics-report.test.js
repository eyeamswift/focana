const test = require('node:test');
const assert = require('node:assert/strict');
const builderConfig = require('../electron-builder.config');

const {
  SUPABASE_REPORT_QUERIES,
  buildFocusPeople,
  buildPeopleCsv,
  buildSummary,
  fetchAllRows,
  parseArgs,
} = require('../scripts/analytics-report');

const NOW = new Date('2026-08-30T18:00:00.000Z');

function fixture() {
  return {
    focusRollups: [{
      analytics_user_key: 'license-1',
      customer_id: 'customer-1',
      customer_name: 'Avery',
      customer_email: 'avery@example.com',
      installation_id: 'installation-1',
      install_id: 'install-1',
      license_instance_id: 'license-1',
      completed_subtasks_count: 3,
      checkins_shown_count: 4,
      missed_checkins_count: 1,
      detour_checkins_count: 2,
    }],
    focusSessions: [{
      id: 'session-1',
      installation_id: 'installation-1',
      install_id: 'install-1',
      license_instance_id: null,
      customer_id: 'customer-1',
      mode: 'timed',
      started_at: '2026-08-29T15:00:00.000Z',
      ended_at: '2026-08-29T15:30:00.000Z',
      active_seconds: 1800,
      outcome: 'completed',
      completed: true,
      kept: false,
      app_version: '2.4.11',
      channel: 'latest',
    }, {
      id: 'session-2',
      installation_id: 'installation-2',
      install_id: 'install-2',
      license_instance_id: null,
      customer_id: null,
      mode: 'freeflow',
      started_at: '2026-08-10T15:00:00.000Z',
      ended_at: '2026-08-10T15:10:00.000Z',
      active_seconds: 600,
      outcome: 'kept',
      completed: false,
      kept: true,
      app_version: '2.4.10',
      channel: 'latest',
    }],
    installations: [{
      id: 'installation-1',
      install_id: 'install-1',
      license_instance_id: 'license-1',
      app_version: '2.4.11',
    }, {
      id: 'installation-2',
      install_id: 'install-2',
      license_instance_id: null,
      app_version: '2.4.10',
    }],
  };
}

test('analytics report arguments support complete CSV exports', () => {
  const options = parseArgs([
    '--windows=7,30,90',
    '--top-users=10',
    '--all-users',
    '--csv=reports/usage.csv',
  ]);

  assert.deepEqual(options.windows, [7, 30, 90]);
  assert.equal(options.topUsers, 10);
  assert.equal(options.allUsers, true);
  assert.equal(options.csvPath, 'reports/usage.csv');
});

test('analytics report rejects malformed CLI values instead of partially parsing them', () => {
  for (const argv of [
    ['--top-users=12people'],
    ['--top-users=0'],
    ['--recent-days=1.5'],
    ['--windows=7,nope,30'],
    ['--windows=7,,30'],
    ['--env-path='],
    ['--csv='],
    ['--not-a-real-option'],
  ]) {
    assert.throws(() => parseArgs(argv));
  }
});

test('Supabase report queries use an explicit content-free allowlist', () => {
  assert.deepEqual(SUPABASE_REPORT_QUERIES.map((query) => query.pathname), [
    '/rest/v1/app_focus_user_rollups',
    '/rest/v1/app_focus_sessions',
    '/rest/v1/app_feedback_user_rollups',
    '/rest/v1/app_session_feedback',
    '/rest/v1/app_installations',
  ]);

  const selectedFields = SUPABASE_REPORT_QUERIES.flatMap((query) => query.select);
  for (const forbiddenField of [
    'task_title',
    'task_notes',
    'notes',
    'detour_text',
    'detour_note',
  ]) {
    assert.equal(selectedFields.includes(forbiddenField), false);
  }
});

test('operator analytics tooling is excluded from desktop release packages', () => {
  assert.ok(builderConfig.files.includes('!scripts/analytics-report.js'));
});

test('Supabase row fetching paginates deterministically and redacts credentials from errors', async () => {
  const requests = [];
  const pages = [[{ id: 1 }, { id: 2 }], [{ id: 3 }]];
  const rows = await fetchAllRows({
    supabaseUrl: 'https://example.supabase.co',
    serviceRoleKey: 'service-role-secret',
    pathname: '/rest/v1/example',
    select: 'id',
    pageSize: 2,
    fetchImpl: async (url, options) => {
      requests.push({ url: String(url), range: options.headers.Range });
      return {
        ok: true,
        text: async () => JSON.stringify(pages.shift()),
      };
    },
  });

  assert.deepEqual(rows, [{ id: 1 }, { id: 2 }, { id: 3 }]);
  assert.deepEqual(requests, [{
    url: 'https://example.supabase.co/rest/v1/example?select=id',
    range: '0-1',
  }, {
    url: 'https://example.supabase.co/rest/v1/example?select=id',
    range: '2-3',
  }]);

  await assert.rejects(() => fetchAllRows({
    supabaseUrl: 'https://example.supabase.co',
    serviceRoleKey: 'service-role-secret',
    pathname: '/rest/v1/example',
    select: 'id',
    fetchImpl: async () => ({
      ok: false,
      status: 401,
      text: async () => 'Rejected service-role-secret',
    }),
  }), (error) => {
    assert.match(error.message, /Rejected \[REDACTED\]/);
    assert.doesNotMatch(error.message, /service-role-secret/);
    return true;
  });
});

test('focus usage joins preferred name and email through installation license identity', () => {
  const { focusRollups, focusSessions, installations } = fixture();
  const people = buildFocusPeople({
    focusRollups,
    focusSessions,
    installations,
    windows: [7, 30],
    now: NOW,
  });

  assert.equal(people.length, 2);
  assert.equal(people[0].label, 'Avery');
  assert.equal(people[0].customer_email, 'avery@example.com');
  assert.equal(people[0].identity_status, 'identified');
  assert.equal(people[0].all_time.active_minutes, 30);
  assert.equal(people[0].windows['7d'].sessions, 1);
  assert.equal(people[0].windows['7d'].active_days, 1);
  assert.equal(people[0].completed_subtasks, 3);

  assert.match(people[1].label, /^Anonymous install/);
  assert.equal(people[1].identity_status, 'install');
  assert.equal(people[1].windows['7d'].sessions, 0);
  assert.equal(people[1].windows['30d'].active_minutes, 10);
});

test('person-level CSV contains usage and identity but never task content', () => {
  const { focusRollups, focusSessions, installations } = fixture();
  const people = buildFocusPeople({
    focusRollups,
    focusSessions,
    installations,
    windows: [7, 30],
    now: NOW,
  });
  const csv = buildPeopleCsv(people, [7, 30]);

  assert.match(csv, /^name,email,identity_status,usage_source,/);
  assert.match(csv, /Avery,avery@example\.com,identified,focus_ledger/);
  assert.match(csv, /7d_focus_minutes/);
  assert.doesNotMatch(csv, /task_title/i);
  assert.doesNotMatch(csv, /(^|,)notes?(,|$)/im);
});

test('summary uses real Focus Ledger activity for active-user windows', () => {
  const { focusRollups, focusSessions, installations } = fixture();
  const summary = buildSummary({
    focusRollups,
    focusSessions,
    feedbackRollups: [],
    feedbackRows: [],
    installations,
    windows: [7, 30],
    topUsers: 25,
    recentDays: 14,
    trackedEvents: [],
    envPath: null,
    supabaseUrl: 'https://example.supabase.co',
    now: NOW,
  });

  assert.equal(summary.who.tracked_users_total, 2);
  assert.equal(summary.who.precise_focus_ledger_users, 2);
  assert.equal(summary.who.identified_users, 1);
  assert.deepEqual(summary.who.active_windows, [{
    days: 7,
    active_users: 1,
    identified_users: 1,
    sessions: 1,
    active_minutes: 30,
  }, {
    days: 30,
    active_users: 2,
    identified_users: 1,
    sessions: 2,
    active_minutes: 40,
  }]);
  assert.equal(summary.usage.sessions_total, 2);
  assert.equal(summary.usage.active_minutes_total, 40);
});

test('summary falls back to feedback-linked sessions when no Focus Ledger data exists', () => {
  const installations = [{
    id: 'installation-1',
    install_id: 'install-1',
    license_instance_id: 'license-1',
    app_version: '2.4.11',
  }];
  const summary = buildSummary({
    focusRollups: [],
    focusSessions: [],
    feedbackRollups: [{
      analytics_user_key: 'license-1',
      customer_id: 'customer-1',
      customer_name: 'Avery',
      customer_email: 'avery@example.com',
      installation_id: 'installation-1',
      install_id: 'install-1',
      license_instance_id: 'license-1',
      feedback_row_count: 1,
      distinct_feedback_session_count: 1,
      total_feedback_session_minutes: 25,
      avg_feedback_session_minutes: 25,
    }],
    feedbackRows: [{
      id: 'feedback-1',
      session_id: 'session-1',
      installation_id: 'installation-1',
      install_id: 'install-1',
      license_instance_id: 'license-1',
      feedback: 'up',
      surface: 'stop_yes_complete',
      completion_type: 'completed',
      session_mode: 'timed',
      session_duration_minutes: 25,
      client_created_at: '2026-08-29T15:00:00.000Z',
      app_version: '2.4.11',
      channel: 'latest',
    }],
    installations,
    windows: [7, 30],
    topUsers: 25,
    recentDays: 14,
    trackedEvents: [],
    envPath: null,
    supabaseUrl: 'https://example.supabase.co',
    now: NOW,
  });

  assert.equal(summary.who.tracked_users_total, 1);
  assert.equal(summary.who.precise_focus_ledger_users, 0);
  assert.equal(summary.who.feedback_fallback_users, 1);
  assert.equal(summary.who.people[0].label, 'Avery');
  assert.equal(summary.who.people[0].usage_source, 'session_feedback');
  assert.equal(summary.usage.sessions_total, 1);
  assert.equal(summary.usage.active_minutes_total, 25);
});

test('summary handles empty data and malformed timestamps without inventing activity dates', () => {
  const emptySummary = buildSummary({
    focusRollups: [],
    focusSessions: [],
    feedbackRollups: [],
    feedbackRows: [],
    installations: [],
    windows: [7, 30],
    topUsers: 25,
    recentDays: 3,
    trackedEvents: [],
    envPath: null,
    supabaseUrl: 'https://example.supabase.co',
    now: NOW,
  });

  assert.equal(emptySummary.who.tracked_users_total, 0);
  assert.equal(emptySummary.who.identified_users, 0);
  assert.equal(emptySummary.who.anonymous_users, 0);
  assert.equal(emptySummary.usage.sessions_total, 0);
  assert.deepEqual(emptySummary.usage.recent_focus_days.map((bucket) => bucket.sessions), [0, 0, 0]);
  assert.equal(buildPeopleCsv([], [7, 30]).split('\n').length, 2);

  const malformedSummary = buildSummary({
    focusRollups: [],
    focusSessions: [{
      id: 'session-invalid-time',
      installation_id: 'installation-1',
      install_id: 'install-1',
      license_instance_id: null,
      customer_id: null,
      mode: 'freeflow',
      started_at: 'not-a-timestamp',
      ended_at: '2026-08-29T16:00:00.000Z',
      active_seconds: 300,
      completed: false,
      kept: true,
      app_version: '2.4.12',
      channel: 'latest',
    }],
    feedbackRollups: [],
    feedbackRows: [{
      id: 'feedback-invalid-client-time',
      installation_id: 'installation-2',
      install_id: 'install-2',
      license_instance_id: null,
      session_mode: 'timed',
      session_duration_minutes: 12,
      completion_type: 'completed',
      client_created_at: 'not-a-timestamp',
      received_at: '2026-08-30T12:00:00.000Z',
      app_version: '2.4.12',
      channel: 'latest',
    }],
    installations: [],
    windows: [7],
    topUsers: 25,
    recentDays: 3,
    trackedEvents: [],
    envPath: null,
    supabaseUrl: 'https://example.supabase.co',
    now: NOW,
  });

  const ledgerPerson = malformedSummary.who.people.find((person) => person.install_id === 'install-1');
  const fallbackPerson = malformedSummary.who.people.find((person) => person.install_id === 'install-2');
  assert.equal(ledgerPerson.first_focus_at, null);
  assert.equal(ledgerPerson.last_focus_at, '2026-08-29T16:00:00.000Z');
  assert.equal(ledgerPerson.windows['7d'].sessions, 0);
  assert.equal(fallbackPerson.first_focus_at, '2026-08-30T12:00:00.000Z');
  assert.equal(fallbackPerson.last_focus_at, '2026-08-30T12:00:00.000Z');
  assert.equal(fallbackPerson.windows['7d'].sessions, 1);
  assert.equal(malformedSummary.who.identified_users, 0);
  assert.equal(malformedSummary.who.anonymous_users, 2);
});

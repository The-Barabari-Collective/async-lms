const assert = require('node:assert/strict');
const { mock, test } = require('node:test');

const pool = {};
require.cache[require.resolve('../config/pg')] = { exports: pool };
require.cache[require.resolve('../config/googleMeet')] = {
  loaded: true,
  exports: { getGoogleMeetConfig() { throw new Error('Meet credentials are missing'); } },
};
const enqueueMeetJob = mock.fn(async () => {});
require.cache[require.resolve('../services/meetQueue.service')] = {
  loaded: true, exports: { enqueueMeetJob },
};
const meetJobs = require('../services/meetJob.service');
let processJob;
require.cache[require.resolve('bullmq')] = {
  loaded: true, exports: { Worker: class {
    constructor(_queue, processor) { processJob = processor; }
    on() {}
  } },
};

const interval = mock.method(global, 'setInterval', () => {});
pool.query = async () => ({ rows: [] });
const { endMeetSpace, syncMeetSessions } = require('../meet-worker');
interval.mock.restore();
const { GoogleMeetError, GoogleMeetService } = require('../services/googleMeet.service');
const controller = require('../controllers/class.controller');

test('attendance applies report-wide sorting and filtering before selecting a page', async (t) => {
  const id = 'a43584be-c056-4c38-b746-b79af7e1442c';
  const attendanceQueries = [];
  pool.query = async (sql, params) => {
    if (sql.includes('FROM classes')) {
      return { rowCount: 1, rows: [{ status: 'ended', facilitator_id: 'owner' }] };
    }
    if (sql.includes('FROM attendance a')) {
      attendanceQueries.push({ sql, params });
      const size = params[2] === 0 ? 25 : 9;
      return { rows: Array.from({ length: size }, () => ({ total_count: 34 })) };
    }
    assert.match(sql, /FROM grouped_anonymous_users/);
    return { rows: [] };
  };
  const res = { json(body) { this.body = body; return this; } };
  t.mock.method(console, 'info', () => {});
  const req = { params: { id }, user: { id: 'owner', role: 'facilitator' } };
  await controller.attendance({ ...req, query: { sort: 'desc', status: 'absent', search: ' Sam ' } }, res);
  assert.match(attendanceQueries[0].sql, /ORDER BY a\.attendance_percentage DESC NULLS LAST, u\.full_name, a\.student_id\s+LIMIT/);
  assert.match(attendanceQueries[0].sql, /a\.attendance_status = \$4/);
  assert.deepEqual(attendanceQueries[0].params, [id, 25, 0, 'absent', 'Sam']);
  assert.equal(res.body.data.attendance.length, 25);

  await controller.attendance({ ...req, query: { page: '2', sort: 'asc' } }, res);
  assert.match(attendanceQueries[1].sql, /ORDER BY a\.attendance_percentage ASC NULLS LAST, u\.full_name, a\.student_id\s+LIMIT/);
  assert.deepEqual(attendanceQueries[1].params, [id, 25, 25, null, '']);
  assert.equal(res.body.data.attendance.length, 9);
  assert.deepEqual(res.body.pagination.attendance, { page: 2, limit: 25, totalCount: 34, totalPages: 2 });
});

test('participant pagination accepts an omitted collection and rejects invalid collections', async () => {
  const service = Object.create(GoogleMeetService.prototype);
  const participant = { name: 'conferenceRecords/rejoin/participants/student' };
  const request = mock.method(service, 'request', async (_method, _path, { params }) => ({
    data: params.pageToken ? { participants: [participant] } : { nextPageToken: 'next' },
  }));

  assert.deepEqual(await service.listParticipants('conferenceRecords/rejoin'), [participant]);
  assert.equal(request.mock.callCount(), 2);
  request.mock.mockImplementation(async () => ({ data: { participants: {} } }));
  await assert.rejects(service.listParticipants('conferenceRecords/rejoin'), /expected participants collection/);
});

test('retrying failed attendance commits the pending status and job before enqueueing', async () => {
  const id = 'a43584be-c056-4c38-b746-b79af7e1442c';
  const job = { id: 'job', state: 'pending' };
  const statements = [];
  let status = 'failed';
  pool.connect = async () => ({
    async query(sql) {
      statements.push(sql);
      if (sql.includes('FOR UPDATE')) {
        return { rowCount: 1, rows: [{ status, actual_end_at: new Date(), facilitator_id: 'owner' }] };
      }
      if (sql.includes('INSERT INTO meet_jobs')) return { rows: [job] };
      if (sql.includes("SET status = 'sync_pending'")) status = 'sync_pending';
    },
    release() {},
  });
  enqueueMeetJob.mock.resetCalls();
  enqueueMeetJob.mock.mockImplementation(async () => {
    assert.equal(statements.at(-1), 'COMMIT');
    assert.equal(status, 'sync_pending');
  });
  const req = { params: { id }, user: { id: 'owner', role: 'facilitator' } };
  const res = {
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
  };
  await controller.sync(req, res);
  assert.equal(res.statusCode, 202);
  assert.deepEqual(enqueueMeetJob.mock.calls[0].arguments, [job]);
  await controller.sync(req, res);
  assert.equal(res.statusCode, 202);
  assert.equal(enqueueMeetJob.mock.callCount(), 1);
});

test('recovery scans for stale jobs of any operation and terminal setup failure updates the class', async () => {
  const claimToken = '2026-12-08 10:00:00.000001+00';
  const job = { id: 'job', class_id: 'class', operation: 'create_meet_space', state: 'running', attempt_count: 2 };
  const claimed = { ...job, claim_token: claimToken };
  const statements = [];
  pool.query = async (sql, params) => {
    statements.push({ sql, params });
    if (sql.includes('ORDER BY available_at')) return { rows: [job] };
    if (sql.includes('SELECT * FROM meet_jobs WHERE id')) return { rows: [job] };
    if (sql.includes('RETURNING *, started_at::text AS claim_token')) return { rows: [claimed] };
    if (sql.includes('updated_at = NOW()') && sql.startsWith('UPDATE meet_jobs')) return { rowCount: 1 };
    if (sql.startsWith('WITH failed_job')) return { rowCount: 1 };
    assert.fail(`Unexpected recovery query: ${sql}`);
  };

  assert.deepEqual(await meetJobs.getDueMeetJobs(), [job]);
  assert.equal(await meetJobs.heartbeatMeetJob(claimed), true);
  await assert.rejects(
    processJob({ data: { meetJobId: job.id }, opts: { attempts: 3 } }),
    /Meet credentials are missing/,
  );
  const scan = statements.find(({ sql }) => sql.includes('ORDER BY available_at'));
  const claim = statements.find(({ sql }) => sql.includes('AS claim_token'));
  for (const { sql } of [scan, claim]) {
    assert.match(sql, /state = 'running' AND updated_at < NOW\(\) - INTERVAL '5 minutes'/);
    assert.doesNotMatch(sql, /sync_calendar_event/);
  }
  assert.deepEqual(statements[1].params, [job.id, claimToken]);
  const failure = statements.at(-1);
  assert.equal(failure.params[2], claimToken);
  assert.match(failure.sql, /SET status = 'failed'/);
  assert.match(failure.sql, /j\.operation = 'create_meet_space' AND c\.status = 'creating'/);
});

test('parallel classes retry a missing primary but skip empty secondary Meet records', async (t) => {
  const schedule = {
    status: 'sync_pending',
    scheduled_start_at: '2026-12-08T10:00:00Z',
    planned_end_at: '2026-12-08T11:00:00Z',
    actual_end_at: '2026-12-08T11:45:00Z',
    grace_period_minutes: 30,
    attendance_threshold_percent: 70,
  };
  const rows = {
    a: { ...schedule, meet_space_name: 'spaces/a', meet_uri: 'https://meet.google.com/aaa-bbbb-ccc',
      conference_record_name: 'conferenceRecords/rejoin' },
    b: { ...schedule, meet_space_name: 'spaces/b', meet_uri: 'https://meet.google.com/ddd-eeee-fff' },
  };
  const main = { name: 'conferenceRecords/main', startTime: '2026-12-08T09:55:00Z', endTime: '2026-12-08T10:45:00Z' };
  const rejoin = { name: 'conferenceRecords/rejoin', startTime: '2026-12-08T10:40:00Z', endTime: schedule.planned_end_at };
  const parallel = { name: 'conferenceRecords/parallel', startTime: schedule.scheduled_start_at, endTime: '2026-12-08T10:15:00Z' };
  const emptySecondary = { name: 'conferenceRecords/empty', startTime: '2026-12-08T10:00:00Z', endTime: '2026-12-08T10:00:19Z' };
  const earlier = { name: 'conferenceRecords/earlier', startTime: '2026-12-08T09:00:00Z', endTime: schedule.scheduled_start_at };
  const stored = { a: new Map(), b: new Map() };
  const attendance = {};
  const conferenceFilters = [];
  let failRejoinOnce = true;
  let participantsReady = false;
  const service = {
    async listConferenceRecords({ filter }) {
      conferenceFilters.push(filter);
      if (filter === 'space.meeting_code = "aaa-bbbb-ccc"') return [main, rejoin, earlier];
      assert.equal(filter, 'space.meeting_code = "ddd-eeee-fff"');
      return [emptySecondary, parallel];
    },
    async listParticipants(name) {
      assert.notEqual(name, earlier.name);
      if (name === emptySecondary.name) return [];
      if (name === parallel.name && !participantsReady) return [];
      if (name === rejoin.name && failRejoinOnce) {
        failRejoinOnce = false;
        throw new GoogleMeetError('Temporary Google error', { retryable: true });
      }
      return [{ name, signedinUser: { user: 'users/123' } }];
    },
    async listParticipantSessions(name) {
      const record = [main, rejoin, parallel].find((item) => item.name === name);
      return [{ name: `${name}/session`, startTime: record.startTime, endTime: record.endTime }];
    },
  };

  pool.query = async (sql, [id, second, , sessionName, , student, , joinedAt, leftAt]) => {
    if (sql.includes('SELECT id, meet_space_name')) return { rowCount: 1, rows: [{ ...rows[id] }] };
    if (sql.includes("SET status = 'processing'")) {
      if (!sql.includes(`'${rows[id].status}'`)) return { rowCount: 0 };
      rows[id].status = 'processing';
      return { rowCount: 1 };
    }
    if (sql.includes('COALESCE(conference_record_name')) rows[id].conference_record_name ??= second;
    else if (sql.includes('JOIN student_google_identities')) return { rows: [{ student_id: 'student' }] };
    else if (sql.includes('INSERT INTO meet_sessions')) {
      assert.match(sql, /ON CONFLICT \(class_id, participant_session_name\)/);
      stored[id].set(sessionName, { matched_student_id: student, joined_at: joinedAt, left_at: leftAt });
    } else if (sql.includes("SET status = 'ended'")) rows[id].status = 'ended';
    else assert.fail(`Unexpected worker query: ${sql}`);
  };
  pool.connect = async () => ({
    async query(sql, [id, , minutes, percentage, status] = []) {
      if (['BEGIN', 'COMMIT', 'ROLLBACK'].includes(sql)) return;
      if (sql.includes('FOR UPDATE')) return { rowCount: 1, rows: [rows[id]] };
      if (sql.includes('FROM class_students')) return { rows: [{ student_id: 'student' }] };
      if (sql.includes('FROM meet_sessions')) return { rows: [...stored[id].values()] };
      if (sql.includes('INSERT INTO attendance')) {
        assert.match(sql, /ON CONFLICT \(class_id, student_id\)/);
        attendance[id] = [minutes[0], percentage[0], status[0]];
      }
      else assert.fail(`Unexpected attendance query: ${sql}`);
    },
    release() {},
  });
  t.mock.method(console, 'info', () => {});

  await assert.rejects(
    syncMeetSessions({ class_id: 'b' }, service),
    { retryable: true, message: /has not returned any participants/ },
  );
  assert.equal(attendance.b, undefined);
  participantsReady = true;

  await Promise.all([
    assert.rejects(syncMeetSessions({ class_id: 'a' }, service), { retryable: true }),
    syncMeetSessions({ class_id: 'b' }, service),
  ]);
  assert.equal(rows.a.status, 'processing');
  assert.equal(stored.a.size, 1);
  await syncMeetSessions({ class_id: 'a' }, service);
  await syncMeetSessions({ class_id: 'a' }, service);
  assert.equal(stored.a.size, 2);
  assert.equal(rows.a.status, 'ended');
  assert.equal(rows.b.status, 'ended');
  assert.deepEqual(attendance, { a: [60, 100, 'present'], b: [15, 25, 'absent'] });
  assert.equal(conferenceFilters.length, 4);
});

test('End rejects a future class before queuing a job or contacting Google Meet', async (t) => {
  const id = 'a43584be-c056-4c38-b746-b79af7e1442c';
  const row = { status: 'scheduled', scheduled_start_at: new Date(Date.now() + 60_000) };
  const queries = [];
  pool.connect = async () => ({
    async query(sql) {
      queries.push(sql);
      if (sql.includes('FOR UPDATE')) return { rowCount: 1, rows: [row] };
    },
    release() {},
  });
  const res = {
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
  };
  t.mock.method(console, 'error', () => {});
  await controller.end({ params: { id }, user: { role: 'admin' } }, res);
  assert.equal(res.statusCode, 409);
  assert.match(res.body.message, /before its scheduled start/);
  assert.deepEqual(queries, ['BEGIN', 'SELECT * FROM classes WHERE id = $1 FOR UPDATE', 'ROLLBACK']);

  pool.query = async () => ({ rowCount: 1, rows: [{ ...row, meet_space_name: 'spaces/future', before_start: true }] });
  await assert.rejects(endMeetSpace({ class_id: id }, {
    endActiveConference: () => assert.fail('Google Meet must remain open'),
  }), /before its scheduled start/);
});

test('early-started class succeeds even when a brief empty session starts after scheduled_start_at', async (t) => {
  const classRow = {
    id: 'cb828c92-61e2-40f1-8ecc-f74a2c1e47e0',
    status: 'sync_pending',
    scheduled_start_at: '2026-12-30T11:30:00Z',
    planned_end_at: '2026-12-30T12:30:00Z',
    actual_end_at: '2026-12-30T12:01:54Z',
    grace_period_minutes: 0,
    attendance_threshold_percent: 70,
    meet_space_name: 'spaces/_J6pCbg4bu0B',
    meet_uri: 'https://meet.google.com/kge-vzib-mqx',
    conference_record_name: null,
  };
  const emptyPostStart = {
    name: 'conferenceRecords/empty-post-start',
    startTime: '2026-12-30T11:59:40Z',
    endTime: '2026-12-30T12:00:40Z',
  };
  const earlyMain = {
    name: 'conferenceRecords/early-main',
    startTime: '2026-12-30T11:26:02Z',
    endTime: '2026-12-30T11:44:26Z',
  };
  const savedSessions = [];
  let attendanceResult = null;
  const service = {
    async listConferenceRecords() {
      return [emptyPostStart, earlyMain];
    },
    async listParticipants(name) {
      if (name === emptyPostStart.name) return [];
      assert.equal(name, earlyMain.name);
      return [{ name: `${earlyMain.name}/p1`, signedinUser: { user: 'users/student-1' } }];
    },
    async listParticipantSessions(name) {
      assert.equal(name, `${earlyMain.name}/p1`);
      return [{ name: `${name}/s1`, startTime: '2026-12-30T11:30:00Z', endTime: '2026-12-30T11:44:26Z' }];
    },
  };

  pool.query = async (sql, bindings) => {
    if (sql.includes('SELECT id, meet_space_name')) return { rowCount: 1, rows: [{ ...classRow }] };
    if (sql.includes("SET status = 'processing'")) {
      classRow.status = 'processing';
      return { rowCount: 1 };
    }
    if (sql.includes('COALESCE(conference_record_name')) {
      classRow.conference_record_name ??= bindings[1];
      return { rowCount: 1 };
    }
    if (sql.includes('JOIN student_google_identities')) return { rows: [{ student_id: 'student-1' }] };
    if (sql.includes('INSERT INTO meet_sessions')) {
      savedSessions.push(bindings[3]);
      return { rowCount: 1 };
    }
    if (sql.includes("SET status = 'ended'")) {
      classRow.status = 'ended';
      return { rowCount: 1 };
    }
    assert.fail(`Unexpected worker query: ${sql}`);
  };
  pool.connect = async () => ({
    async query(sql, bindings = []) {
      if (['BEGIN', 'COMMIT', 'ROLLBACK'].includes(sql)) return;
      if (sql.includes('FOR UPDATE')) return { rowCount: 1, rows: [classRow] };
      if (sql.includes('FROM class_students')) return { rows: [{ student_id: 'student-1' }] };
      if (sql.includes('FROM meet_sessions')) {
        return {
          rows: [{
            matched_student_id: 'student-1',
            joined_at: '2026-12-30T11:30:00Z',
            left_at: '2026-12-30T11:44:26Z',
          }],
        };
      }
      if (sql.includes('INSERT INTO attendance')) {
        attendanceResult = bindings[4][0];
        return { rowCount: 1 };
      }
      assert.fail(`Unexpected attendance query: ${sql}`);
    },
    release() {},
  });
  t.mock.method(console, 'info', () => {});

  await syncMeetSessions({ class_id: classRow.id }, service);
  assert.equal(classRow.conference_record_name, earlyMain.name);
  assert.equal(classRow.status, 'ended');
  assert.equal(savedSessions.length, 1);
  assert.equal(attendanceResult, 'absent');
});

test('retrying a failed class replaces a previously saved empty conference_record_name', async (t) => {
  const emptyPostStart = {
    name: 'conferenceRecords/empty-post-start',
    startTime: '2026-12-30T11:59:40Z',
    endTime: '2026-12-30T12:00:40Z',
  };
  const earlyMain = {
    name: 'conferenceRecords/early-main',
    startTime: '2026-12-30T11:26:02Z',
    endTime: '2026-12-30T11:44:26Z',
  };
  const classRow = {
    id: 'cb828c92-61e2-40f1-8ecc-f74a2c1e47e0',
    status: 'sync_pending',
    scheduled_start_at: '2026-12-30T11:30:00Z',
    planned_end_at: '2026-12-30T12:30:00Z',
    actual_end_at: '2026-12-30T12:01:54Z',
    grace_period_minutes: 0,
    attendance_threshold_percent: 70,
    meet_space_name: 'spaces/_J6pCbg4bu0B',
    meet_uri: 'https://meet.google.com/kge-vzib-mqx',
    conference_record_name: emptyPostStart.name,
  };
  const savedSessions = [];
  const service = {
    async listConferenceRecords() {
      return [emptyPostStart, earlyMain];
    },
    async listParticipants(name) {
      if (name === emptyPostStart.name) return [];
      assert.equal(name, earlyMain.name);
      return [{ name: `${earlyMain.name}/p1`, signedinUser: { user: 'users/student-1' } }];
    },
    async listParticipantSessions(name) {
      assert.equal(name, `${earlyMain.name}/p1`);
      return [{ name: `${name}/s1`, startTime: '2026-12-30T11:30:00Z', endTime: '2026-12-30T11:44:26Z' }];
    },
  };

  pool.query = async (sql, bindings) => {
    if (sql.includes('SELECT id, meet_space_name')) return { rowCount: 1, rows: [{ ...classRow }] };
    if (sql.includes("SET status = 'processing'")) {
      classRow.status = 'processing';
      return { rowCount: 1 };
    }
    if (sql.includes('SET conference_record_name = $2')) {
      classRow.conference_record_name = bindings[1];
      return { rowCount: 1 };
    }
    if (sql.includes('JOIN student_google_identities')) return { rows: [{ student_id: 'student-1' }] };
    if (sql.includes('INSERT INTO meet_sessions')) {
      savedSessions.push(bindings[3]);
      return { rowCount: 1 };
    }
    if (sql.includes("SET status = 'ended'")) {
      classRow.status = 'ended';
      return { rowCount: 1 };
    }
    assert.fail(`Unexpected worker query: ${sql}`);
  };
  pool.connect = async () => ({
    async query(sql) {
      if (['BEGIN', 'COMMIT', 'ROLLBACK'].includes(sql)) return;
      if (sql.includes('FOR UPDATE')) return { rowCount: 1, rows: [classRow] };
      if (sql.includes('FROM class_students')) return { rows: [{ student_id: 'student-1' }] };
      if (sql.includes('FROM meet_sessions')) {
        return {
          rows: [{
            matched_student_id: 'student-1',
            joined_at: '2026-12-30T11:30:00Z',
            left_at: '2026-12-30T11:44:26Z',
          }],
        };
      }
      if (sql.includes('INSERT INTO attendance')) return { rowCount: 1 };
      assert.fail(`Unexpected attendance query: ${sql}`);
    },
    release() {},
  });
  t.mock.method(console, 'info', () => {});

  await syncMeetSessions({ class_id: classRow.id }, service);
  assert.equal(classRow.conference_record_name, earlyMain.name);
  assert.equal(classRow.status, 'ended');
  assert.equal(savedSessions.length, 1);
});

const test = require('node:test');
const assert = require('node:assert/strict');

function loadClassServiceWithPoolMock(mockPool) {
  const pgPath = require.resolve('../config/pg');
  const queuePath = require.resolve('../services/meetQueue.service');
  const servicePath = require.resolve('../services/class.service');

  const prevPg = require.cache[pgPath];
  const prevQueue = require.cache[queuePath];
  const prevService = require.cache[servicePath];

  require.cache[pgPath] = { id: pgPath, filename: pgPath, loaded: true, exports: mockPool };
  require.cache[queuePath] = {
    id: queuePath,
    filename: queuePath,
    loaded: true,
    exports: { enqueueMeetJob: async () => null },
  };
  delete require.cache[servicePath];

  const loaded = require('../services/class.service');

  return {
    service: loaded,
    restore() {
      if (prevPg) require.cache[pgPath] = prevPg;
      else delete require.cache[pgPath];
      if (prevQueue) require.cache[queuePath] = prevQueue;
      else delete require.cache[queuePath];
      if (prevService) require.cache[servicePath] = prevService;
      else delete require.cache[servicePath];
    },
  };
}

const VALID_SUBJECT = '11111111-1111-4111-8111-111111111111';
const VALID_STUDENT = '22222222-2222-4222-8222-222222222222';
const VALID_FACILITATOR = '33333333-3333-4333-8333-333333333333';
const VALID_COLLEGE = '66666666-6666-4666-8666-666666666666';

test('student lookup applies the same facilitator college scope as audience selection', async () => {
  const audit = [];
  const { service, restore } = loadClassServiceWithPoolMock({
    async query(sql, params) {
      audit.push({ sql, params });
      return { rowCount: 1, rows: [{ id: VALID_SUBJECT, college_id: VALID_COLLEGE, count: 1, batch: null }] };
    },
  });
  const scope = { subjectId: VALID_SUBJECT, facilitatorId: VALID_FACILITATOR, isAdmin: false };
  try {
    await service.listClassAudience(scope);
    await service.listClassStudents({ ...scope, search: 'student', limit: 20, offset: 0 });
    assert.equal(audit.filter(({ sql }) => sql.includes('FROM facilitator_subjects')).length, 2);
    const scopedQueries = audit.filter(({ sql }) => sql.includes('FROM facilitator_colleges'));
    assert.equal(scopedQueries.length, 2);
    for (const { sql, params } of scopedQueries) {
      assert.match(sql, /fc\.facilitator_id = \$3 AND fc\.college_id = c\.id AND fc\.is_deleted = false/);
      assert.deepEqual(params.slice(0, 3), [VALID_SUBJECT, false, VALID_FACILITATOR]);
    }
  } finally {
    restore();
  }
});

test('class validators reject empty title, invalid schedule, past start, and blank numeric fields', () => {
  const { service, restore } = loadClassServiceWithPoolMock({});
  try {
    assert.throws(
      () => service.validateTitle('   '),
      (err) => err.status === 400 && err.field === 'title',
    );
    assert.throws(
      () => service.validateTitle('a'.repeat(201)),
      (err) => err.status === 400 && err.field === 'title',
    );

    const futureStart = new Date(Date.now() + 30 * 60_000).toISOString();
    const earlierEnd = new Date(Date.now() + 15 * 60_000).toISOString();
    assert.throws(
      () => service.validateSchedule(futureStart, earlierEnd, { requireFutureStart: true }),
      (err) => err.status === 400 && err.field === 'plannedEndAt',
    );

    const pastStart = new Date(Date.now() - 10 * 60_000).toISOString();
    assert.throws(
      () => service.validateSchedule(pastStart, futureStart, { requireFutureStart: true }),
      (err) => err.status === 400 && err.field === 'scheduledStartAt',
    );

    const over24hEnd = new Date(Date.now() + 26 * 60 * 60_000).toISOString();
    assert.throws(
      () => service.validateSchedule(futureStart, over24hEnd, { requireFutureStart: true }),
      (err) => err.status === 400 && err.field === 'plannedEndAt',
    );

    assert.throws(
      () => service.validateThreshold(''),
      (err) => err.status === 400 && err.field === 'attendanceThresholdPercent',
    );
    assert.throws(
      () => service.validateThreshold(101),
      (err) => err.status === 400 && err.field === 'attendanceThresholdPercent',
    );
    assert.equal(service.validateAutoRecording(undefined, true), true);
    assert.equal(service.validateAutoRecording(false, true), false);
    assert.throws(
      () => service.validateAutoRecording('yes'),
      (err) => err.status === 400 && err.field === 'autoRecordingEnabled',
    );
    assert.throws(
      () => service.validateGracePeriod(''),
      (err) => err.status === 400 && err.field === 'gracePeriodMinutes',
    );
    assert.equal(service.validateGracePeriod(), 0);
    assert.equal(service.validateGracePeriod(0), 0);
    assert.throws(
      () => service.validateGracePeriod(-1),
      (err) => err.status === 400 && err.field === 'gracePeriodMinutes',
    );
  } finally {
    restore();
  }
});

test('createClass rejects duplicate active class title in the same course with HTTP 409', async () => {
  let rolledBack = false;
  let released = false;
  const mockClient = {
    async query(sql) {
      if (sql.includes('WHERE idempotency_key')) return { rowCount: 0, rows: [] };
      if (sql.includes('FROM subjects')) {
        return { rowCount: 1, rows: [{ id: VALID_SUBJECT, name: 'Web Dev', title: 'Web Dev' }] };
      }
      if (sql.includes('FROM facilitator_subjects')) return { rowCount: 1, rows: [{}] };
      if (sql.includes('LOWER(TRIM(title))')) {
        return { rowCount: 1, rows: [{ id: '44444444-4444-4444-8444-444444444444' }] };
      }
      if (sql === 'ROLLBACK') rolledBack = true;
      return { rowCount: 0, rows: [] };
    },
    release() {
      released = true;
    },
  };

  const { service, restore } = loadClassServiceWithPoolMock({
    connect: async () => mockClient,
  });

  try {
    const start = new Date(Date.now() + 10 * 60_000).toISOString();
    const end = new Date(Date.now() + 70 * 60_000).toISOString();
    await assert.rejects(
      () =>
        service.createClass({
          facilitatorId: VALID_FACILITATOR,
          isAdmin: false,
          input: {
            subjectId: VALID_SUBJECT,
            title: '  Class-1  ',
            collegeId: VALID_COLLEGE,
            batch: 'all',
            scheduledStartAt: start,
            plannedEndAt: end,
            attendanceThresholdPercent: 70,
            gracePeriodMinutes: 30,
          },
        }),
      (err) =>
        err.status === 409 &&
        err.field === 'title' &&
        err.message === 'A class with this title already exists for this course.',
    );
    assert.equal(rolledBack, true);
    assert.equal(released, true);
  } finally {
    restore();
  }
});

test('createClass freezes the server-selected roster and denies an unassigned college', async () => {
  const classId = '77777777-7777-4777-8777-777777777777';
  const statements = [];
  let collegeAllowed = false;
  const client = {
    async query(sql, params) {
      statements.push({ sql, params });
      if (sql.includes('FROM subjects')) return { rowCount: 1, rows: [{ id: VALID_SUBJECT }] };
      if (sql.includes('FROM facilitator_subjects')) return { rowCount: 1 };
      if (sql.includes('SELECT c.id FROM colleges')) {
        return { rows: collegeAllowed ? [{ id: VALID_COLLEGE }] : [] };
      }
      if (sql.includes('SELECT DISTINCT id FROM')) return { rows: [{ id: VALID_STUDENT }] };
      if (sql.includes('INSERT INTO classes')) return { rows: [{ id: classId }] };
      if (sql.includes('INSERT INTO meet_jobs')) return { rows: [{ id: 1 }] };
      return { rowCount: 0, rows: [] };
    },
    release() {},
  };
  const pool = { connect: async () => client };
  const { service, restore } = loadClassServiceWithPoolMock(pool);
  try {
    const input = {
      title: 'Class A',
      subjectId: VALID_SUBJECT,
      collegeId: VALID_COLLEGE,
      batch: '2027',
      scheduledStartAt: new Date(Date.now() + 600_000).toISOString(),
      plannedEndAt: new Date(Date.now() + 3_600_000).toISOString(),
      studentIds: [VALID_FACILITATOR],
    };
    const create = () => service.createClass({ facilitatorId: VALID_FACILITATOR, isAdmin: false, input });
    await assert.rejects(create, { status: 403, field: 'collegeId' });
    assert.equal(statements.some(({ sql }) => sql.includes('INSERT INTO classes')), false);

    collegeAllowed = true;
    const result = await create();
    assert.equal(result.rosterCount, 1);
    assert.equal(statements.find(({ sql }) => sql.includes('INSERT INTO classes')).params[6], 0);
    assert.deepEqual(statements.find(({ sql }) => sql.includes('SELECT DISTINCT id FROM')).params, [
      VALID_SUBJECT, false, VALID_FACILITATOR, [VALID_COLLEGE], '2027',
    ]);
    assert.deepEqual(statements.find(({ sql }) => sql.includes('INSERT INTO class_students')).params, [
      classId, VALID_SUBJECT, [VALID_STUDENT],
    ]);
    assert.deepEqual(statements.find(({ sql }) => sql.includes('INSERT INTO attendance')).params, [
      classId, [VALID_STUDENT],
    ]);

    statements.length = 0;
    collegeAllowed = false;
    input.collegeId = 'all';
    input.batch = 'all';
    await create();
    const rosterQuery = statements.find(({ sql }) => sql.includes('SELECT DISTINCT id FROM'));
    assert.match(rosterQuery.sql, /fc\.facilitator_id = \$3/);
    assert.deepEqual(rosterQuery.params, [VALID_SUBJECT, false, VALID_FACILITATOR, null, 'all']);
    assert.deepEqual(statements.find(({ sql }) => sql.includes('INSERT INTO classes')).params.slice(-3), [
      null, 'all', true,
    ]);
  } finally {
    restore();
  }
});

test('updateClass rejects edits once scheduled_start_at has passed with HTTP 409', async () => {
  let rolledBack = false;
  let released = false;
  const startedClassId = '55555555-5555-4555-8555-555555555555';
  const mockClient = {
    async query(sql) {
      if (sql.includes('SELECT * FROM classes')) {
        return {
          rowCount: 1,
          rows: [{
            id: startedClassId,
            subject_id: VALID_SUBJECT,
            facilitator_id: VALID_FACILITATOR,
            status: 'scheduled',
            scheduled_start_at: new Date(Date.now() - 5 * 60_000).toISOString(),
            planned_end_at: new Date(Date.now() + 55 * 60_000).toISOString(),
            attendance_threshold_percent: 70,
            grace_period_minutes: 30,
            recording_auto_enabled: true,
          }],
        };
      }
      if (sql === 'ROLLBACK') rolledBack = true;
      return { rowCount: 0, rows: [] };
    },
    release() {
      released = true;
    },
  };

  const { service, restore } = loadClassServiceWithPoolMock({
    connect: async () => mockClient,
  });

  try {
    await assert.rejects(
      () =>
        service.updateClass({
          facilitatorId: VALID_FACILITATOR,
          isAdmin: false,
          classId: startedClassId,
          input: { title: 'Updated Mid-Class Title' },
        }),
      (err) =>
        err.status === 409 &&
        err.message === 'Classes cannot be edited once they have started',
    );
    assert.equal(rolledBack, true);
    assert.equal(released, true);
  } finally {
    restore();
  }
});

test('rescheduling queues Calendar sync for existing and pre-Calendar classes', async () => {
  const classId = '88888888-8888-4888-8888-888888888888';
  const start = new Date(Date.now() + 30 * 60_000);
  const end = new Date(start.getTime() + 60 * 60_000);
  const row = {
    id: classId,
    title: 'REST APIs',
    subject_id: VALID_SUBJECT,
    facilitator_id: VALID_FACILITATOR,
    status: 'scheduled',
    meet_uri: 'https://meet.google.com/abc-defg-hij',
    scheduled_start_at: start,
    planned_end_at: end,
    attendance_threshold_percent: 70,
    grace_period_minutes: 30,
    recording_auto_enabled: true,
    calendar_sync_revision: 0,
  };
  const statements = [];
  const client = {
    async query(sql, params) {
      statements.push({ sql, params });
      if (sql.includes('SELECT * FROM classes')) return { rowCount: 1, rows: [row] };
      if (sql.includes('UPDATE classes')) {
        return { rows: [{ ...row, calendar_sync_revision: row.calendar_sync_revision + Number(params[7]) }] };
      }
      if (sql.includes('INSERT INTO meet_jobs')) return { rows: [{}] };
      return { rows: [] };
    },
    release() {},
  };
  const { service, restore } = loadClassServiceWithPoolMock({ connect: async () => client });
  const update = (input) => service.updateClass({
    facilitatorId: VALID_FACILITATOR, isAdmin: false, classId, input,
  });
  try {
    for (const revision of [0, 1]) {
      row.calendar_sync_revision = revision;
      statements.length = 0;
      await update({ plannedEndAt: new Date(end.getTime() + 10 * 60_000).toISOString() });
      const queued = statements.find(({ sql }) => sql.includes('INSERT INTO meet_jobs'));
      assert.deepEqual(queued.params.slice(0, 3), [
        classId, 'sync_calendar_event', `class:${classId}:calendar:${revision + 1}`,
      ]);
      assert.equal(statements.at(-1).sql, 'COMMIT');
    }

    statements.length = 0;
    await update({ attendanceThresholdPercent: 80 });
    assert.equal(statements.some(({ sql }) => sql.includes('INSERT INTO meet_jobs')), false);
  } finally {
    restore();
  }
});

test('editing the audience replaces the roster and revokes removed students’ join tickets', async () => {
  const id = '99999999-9999-4999-8999-999999999999';
  const course = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const start = new Date(Date.now() + 60 * 60_000);
  const row = {
    id, facilitator_id: VALID_FACILITATOR, subject_id: VALID_SUBJECT, title: 'Workshop',
    status: 'scheduled', scheduled_start_at: start,
    planned_end_at: new Date(start.getTime() + 60 * 60_000),
    attendance_threshold_percent: 70, grace_period_minutes: 30, recording_auto_enabled: true,
    target_college_id: VALID_COLLEGE, target_batch: '2027',
  };
  const queries = [];
  let batchHasStudents = false;
  const client = {
    async query(sql, params) {
      queries.push({ sql, params });
      if (sql.includes('SELECT * FROM classes')) return { rowCount: 1, rows: [row] };
      if (sql.includes('FROM subjects') || sql.includes('FROM facilitator_subjects')) {
        return { rowCount: 1, rows: [{}] };
      }
      if (sql.includes('SELECT c.id FROM colleges')) return { rows: [{ id: VALID_COLLEGE }] };
      if (sql.includes('SELECT DISTINCT id FROM')) {
        return { rows: batchHasStudents ? [{ id: VALID_STUDENT }] : [] };
      }
      if (sql.includes('UPDATE classes')) return { rows: [{ ...row, subject_id: course }] };
      return { rowCount: 0, rows: [] };
    },
    release() {},
  };
  const { service, restore } = loadClassServiceWithPoolMock({ connect: async () => client });
  const save = () => service.updateClass({
    classId: id, facilitatorId: VALID_FACILITATOR, isAdmin: false,
    input: { subjectId: course, collegeId: VALID_COLLEGE, batch: '2028' },
  });
  try {
    await assert.rejects(save, { status: 400, field: 'batch' });
    assert.equal(queries.at(-1).sql, 'ROLLBACK');
    assert.equal(queries.some(({ sql }) => sql.includes('UPDATE class_students')), false);

    queries.length = 0;
    batchHasStudents = true;
    await save();
    const roster = [VALID_STUDENT];
    const revoke = queries.find(({ sql }) => sql.includes('UPDATE class_access_tickets'));
    assert.match(revoke.sql, /NOT \(student_id = ANY\(\$2::uuid\[\]\)\)/);
    assert.deepEqual(revoke.params, [id, roster]);
    assert.deepEqual(queries.find(({ sql }) => sql.includes('INSERT INTO class_students')).params, [id, course, roster]);
    assert.deepEqual(queries.find(({ sql }) => sql.includes('INSERT INTO attendance')).params, [id, roster]);
    assert.equal(queries.find(({ sql }) => sql.includes('UPDATE classes')).params[5], 30);
    assert.deepEqual(queries.find(({ sql }) => sql.includes('UPDATE classes')).params.slice(8), [
      course, true, VALID_COLLEGE, '2028', false, [VALID_COLLEGE],
    ]);
    assert.equal(queries.at(-1).sql, 'COMMIT');
  } finally {
    restore();
  }
});

test('createClass supports multiple selected colleges via collegeIds', async () => {
  const VALID_COLLEGE_2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const classId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  const statements = [];
  let allowedCount = 2;
  const client = {
    async query(sql, params) {
      statements.push({ sql, params });
      if (sql.includes('FROM subjects')) return { rowCount: 1, rows: [{ id: VALID_SUBJECT }] };
      if (sql.includes('FROM facilitator_subjects')) return { rowCount: 1 };
      if (sql.includes('SELECT c.id FROM colleges')) {
        return { rows: allowedCount === 2 ? [{ id: VALID_COLLEGE }, { id: VALID_COLLEGE_2 }] : [{ id: VALID_COLLEGE }] };
      }
      if (sql.includes('SELECT DISTINCT id FROM')) return { rows: [{ id: VALID_STUDENT }] };
      if (sql.includes('INSERT INTO classes')) return { rows: [{ id: classId }] };
      if (sql.includes('INSERT INTO meet_jobs')) return { rows: [{ id: 1 }] };
      return { rowCount: 0, rows: [] };
    },
    release() {},
  };
  const { service, restore } = loadClassServiceWithPoolMock({ connect: async () => client });
  try {
    const start = new Date(Date.now() + 600_000).toISOString();
    const end = new Date(Date.now() + 3_600_000).toISOString();

    allowedCount = 1;
    await assert.rejects(
      () => service.createClass({
        facilitatorId: VALID_FACILITATOR,
        isAdmin: false,
        input: {
          title: 'Multi College Class',
          subjectId: VALID_SUBJECT,
          collegeIds: [VALID_COLLEGE, VALID_COLLEGE_2],
          batch: '2027',
          scheduledStartAt: start,
          plannedEndAt: end,
        },
      }),
      { status: 403, field: 'collegeId' },
    );

    allowedCount = 2;
    statements.length = 0;
    const result = await service.createClass({
      facilitatorId: VALID_FACILITATOR,
      isAdmin: false,
      input: {
        title: 'Multi College Class',
        subjectId: VALID_SUBJECT,
        collegeIds: [VALID_COLLEGE, VALID_COLLEGE_2],
        batch: '2027',
        scheduledStartAt: start,
        plannedEndAt: end,
      },
    });
    assert.equal(result.rosterCount, 1);
    assert.deepEqual(statements.find(({ sql }) => sql.includes('SELECT DISTINCT id FROM')).params, [
      VALID_SUBJECT, false, VALID_FACILITATOR, [VALID_COLLEGE, VALID_COLLEGE_2], '2027',
    ]);
    assert.deepEqual(statements.find(({ sql }) => sql.includes('INSERT INTO classes')).params.slice(-4), [
      [VALID_COLLEGE, VALID_COLLEGE_2], null, '2027', false,
    ]);

    await assert.rejects(
      () => service.createClass({
        facilitatorId: VALID_FACILITATOR,
        isAdmin: false,
        input: {
          title: 'Ambiguous All Class',
          subjectId: VALID_SUBJECT,
          collegeIds: ['all', VALID_COLLEGE],
          batch: '2027',
          scheduledStartAt: start,
          plannedEndAt: end,
        },
      }),
      { status: 400, field: 'collegeId' },
    );
  } finally {
    restore();
  }
});

test('updateClass supports multi-college edits, batch changes, ticket revocation, and rejects post-start edits', async () => {
  const VALID_COLLEGE_2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const VALID_STUDENT_2 = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
  const classId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
  const futureStart = new Date(Date.now() + 60 * 60_000);
  const futureEnd = new Date(futureStart.getTime() + 60 * 60_000);

  let row = {
    id: classId,
    facilitator_id: VALID_FACILITATOR,
    subject_id: VALID_SUBJECT,
    title: 'Multi-College Workshop',
    status: 'scheduled',
    scheduled_start_at: futureStart,
    planned_end_at: futureEnd,
    attendance_threshold_percent: 70,
    grace_period_minutes: 30,
    recording_auto_enabled: true,
    target_college_id: VALID_COLLEGE,
    target_college_ids: [VALID_COLLEGE],
    target_all_colleges: false,
    target_batch: '2027',
  };

  let rosterStudents = [{ id: VALID_STUDENT }, { id: VALID_STUDENT_2 }];
  const queries = [];
  const client = {
    async query(sql, params) {
      queries.push({ sql, params });
      if (sql.includes('SELECT * FROM classes')) return { rowCount: 1, rows: [row] };
      if (sql.includes('FROM subjects') || sql.includes('FROM facilitator_subjects')) {
        return { rowCount: 1, rows: [{}] };
      }
      if (sql.includes('SELECT c.id FROM colleges')) {
        return { rows: (params[0] || []).map((id) => ({ id })) };
      }
      if (sql.includes('SELECT DISTINCT id FROM')) return { rows: rosterStudents };
      if (sql.includes('UPDATE classes')) return { rows: [row] };
      return { rowCount: 0, rows: [] };
    },
    release() {},
  };

  const { service, restore } = loadClassServiceWithPoolMock({ connect: async () => client });
  try {
    // 1. [collegeA] -> [collegeA, collegeB]
    queries.length = 0;
    rosterStudents = [{ id: VALID_STUDENT }, { id: VALID_STUDENT_2 }];
    await service.updateClass({
      classId,
      facilitatorId: VALID_FACILITATOR,
      isAdmin: false,
      input: { collegeIds: [VALID_COLLEGE, VALID_COLLEGE_2], batch: '2027' },
    });
    assert.deepEqual(queries.find(({ sql }) => sql.includes('UPDATE classes')).params.slice(8), [
      VALID_SUBJECT, true, null, '2027', false, [VALID_COLLEGE, VALID_COLLEGE_2],
    ]);
    assert.deepEqual(queries.find(({ sql }) => sql.includes('INSERT INTO class_students')).params, [
      classId, VALID_SUBJECT, [VALID_STUDENT, VALID_STUDENT_2],
    ]);
    assert.equal(queries.at(-1).sql, 'COMMIT');

    // 2. [collegeA, collegeB] -> [collegeB], revoking removed students' join tickets
    row = {
      ...row,
      target_college_id: null,
      target_college_ids: [VALID_COLLEGE, VALID_COLLEGE_2],
    };
    queries.length = 0;
    rosterStudents = [{ id: VALID_STUDENT_2 }];
    await service.updateClass({
      classId,
      facilitatorId: VALID_FACILITATOR,
      isAdmin: false,
      input: { collegeIds: [VALID_COLLEGE_2], batch: '2027' },
    });
    const revoke = queries.find(({ sql }) => sql.includes('UPDATE class_access_tickets'));
    assert.match(revoke.sql, /NOT \(student_id = ANY\(\$2::uuid\[\]\)\)/);
    assert.deepEqual(revoke.params, [classId, [VALID_STUDENT_2]]);
    assert.deepEqual(queries.find(({ sql }) => sql.includes('UPDATE classes')).params.slice(8), [
      VALID_SUBJECT, true, VALID_COLLEGE_2, '2027', false, [VALID_COLLEGE_2],
    ]);
    assert.equal(queries.at(-1).sql, 'COMMIT');

    // 3. Multi-college batch change ([collegeA, collegeB], '2027' -> '2028')
    row = {
      ...row,
      target_college_id: null,
      target_college_ids: [VALID_COLLEGE, VALID_COLLEGE_2],
      target_batch: '2027',
    };
    queries.length = 0;
    rosterStudents = [{ id: VALID_STUDENT }];
    await service.updateClass({
      classId,
      facilitatorId: VALID_FACILITATOR,
      isAdmin: false,
      input: { collegeIds: [VALID_COLLEGE, VALID_COLLEGE_2], batch: '2028' },
    });
    assert.deepEqual(queries.find(({ sql }) => sql.includes('UPDATE classes')).params.slice(8), [
      VALID_SUBJECT, true, null, '2028', false, [VALID_COLLEGE, VALID_COLLEGE_2],
    ]);
    assert.equal(queries.at(-1).sql, 'COMMIT');

    // 4. Editing after scheduled start is rejected with HTTP 409
    row = {
      ...row,
      scheduled_start_at: new Date(Date.now() - 5 * 60_000),
    };
    queries.length = 0;
    await assert.rejects(
      () => service.updateClass({
        classId,
        facilitatorId: VALID_FACILITATOR,
        isAdmin: false,
        input: { collegeIds: [VALID_COLLEGE], batch: '2027' },
      }),
      { status: 409, message: 'Classes cannot be edited once they have started' },
    );
    assert.equal(queries.at(-1).sql, 'ROLLBACK');
  } finally {
    restore();
  }
});

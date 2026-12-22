const crypto = require('crypto');
const pool = require('../config/pg');
const { createMeetJob } = require('./meetJob.service');
const { enqueueMeetJob } = require('./meetQueue.service');
const { GoogleMeetService } = require('./googleMeet.service');
const { queueCalendarSync } = require('./googleCalendar.service');

let googleMeetService;
function getMeetService() {
  if (!googleMeetService) googleMeetService = new GoogleMeetService();
  return googleMeetService;
}

const ONE_MINUTE_MS = 60 * 1000;
const MAX_CLASS_DURATION_MS = 24 * 60 * ONE_MINUTE_MS;
const START_PAST_GRACE_MS = 2 * ONE_MINUTE_MS;
const FACILITATOR_PRESTART_MINUTES = 5;

function createHttpError(status, message, field, errors) {
  const error = new Error(message);
  error.status = status;
  if (field) error.field = field;
  if (errors) error.errors = errors;
  return error;
}

function normalizeIds(values) {
  return [...new Set((Array.isArray(values) ? values : []).map(String))];
}

function isUuid(value) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}

function parseDate(value, field, label) {
  const date = new Date(value);
  if (!value || Number.isNaN(date.getTime())) {
    throw createHttpError(400, `${label} must be a valid date and time.`, field);
  }
  return date;
}

function validateTitle(value) {
  const title = typeof value === 'string' ? value.trim() : '';
  if (!title) {
    throw createHttpError(400, 'Class title is required.', 'title');
  }
  if (title.length > 200) {
    throw createHttpError(400, 'Class title must be 200 characters or fewer.', 'title');
  }
  return title;
}

function validateSchedule(startValue, endValue, { requireFutureStart = false } = {}) {
  const start = parseDate(startValue, 'scheduledStartAt', 'Start time');
  const end = parseDate(endValue, 'plannedEndAt', 'End time');
  if (requireFutureStart && start.getTime() < Date.now() - START_PAST_GRACE_MS) {
    throw createHttpError(400, 'Start time cannot be in the past.', 'scheduledStartAt');
  }
  if (end <= start) {
    throw createHttpError(400, 'End time must be after the start time.', 'plannedEndAt');
  }
  if (end.getTime() - start.getTime() > MAX_CLASS_DURATION_MS) {
    throw createHttpError(400, 'Class duration cannot exceed 24 hours.', 'plannedEndAt');
  }
  return { start, end };
}

function parseNumericInput(value, fallback) {
  if (value === undefined) return fallback;
  if (value === null || typeof value === 'boolean') return Number.NaN;
  if (typeof value === 'string' && !value.trim()) return Number.NaN;
  return Number(value);
}

function validateThreshold(value, fallback = 70) {
  const threshold = parseNumericInput(value, fallback);
  if (!Number.isFinite(threshold) || threshold < 0 || threshold > 100) {
    throw createHttpError(
      400,
      'Attendance threshold must be between 0 and 100.',
      'attendanceThresholdPercent',
    );
  }
  return threshold;
}

function requireUuid(value, field) {
  if (!isUuid(String(value || ''))) {
    const message =
      field === 'subjectId'
        ? 'Please select a valid course.'
        : `${field} must be a valid UUID`;
    throw createHttpError(400, message, field);
  }
}

async function assertUniqueClassTitle(client, subjectId, title, excludeClassId = null) {
  const normalized = title.trim().toLowerCase();
  await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [
    `class-title:${subjectId}:${normalized}`,
  ]);
  const duplicate = await client.query(
    `SELECT id
       FROM classes
      WHERE subject_id = $1
        AND LOWER(TRIM(title)) = $2
        AND status NOT IN ('cancelled', 'failed')
        AND ($3::uuid IS NULL OR id <> $3)
      LIMIT 1`,
    [subjectId, normalized, excludeClassId],
  );
  if (duplicate.rowCount) {
    throw createHttpError(
      409,
      'A class with this title already exists for this course.',
      'title',
    );
  }
}

async function verifySubjectAccess(client, facilitatorId, subjectId, isAdmin) {
  const subject = await client.query(
    `SELECT id, name, name AS title
       FROM subjects
      WHERE id = $1
        AND is_deleted = false`,
    [subjectId],
  );
  if (!subject.rowCount) {
    const error = new Error('Subject was not found');
    error.status = 404;
    throw error;
  }
  if (!isAdmin) {
    const access = await client.query(
      `SELECT 1 FROM facilitator_subjects
        WHERE facilitator_id = $1
          AND subject_id = $2
          AND is_deleted = false`,
      [facilitatorId, subjectId],
    );
    if (!access.rowCount) {
      const error = new Error('You are not assigned to this subject');
      error.status = 403;
      throw error;
    }
  }
  return subject.rows[0];
}

async function getEligibleStudents(client, subjectId, studentIds, facilitatorId, isAdmin) {
  const ids = normalizeIds(studentIds);
  if (!ids.length || ids.some((id) => !isUuid(id))) {
    throw createHttpError(
      400,
      'At least one enrolled student is required for this course.',
      'subjectId',
    );
  }
  await verifySubjectAccess(client, facilitatorId, subjectId, isAdmin);
  const result = await client.query(
    `SELECT DISTINCT id FROM (${audienceQuery}) audience WHERE id = ANY($4::uuid[])`,
    [subjectId, isAdmin, facilitatorId, ids],
  );
  const found = new Set(result.rows.map((row) => row.id));
  const invalid = ids.filter((id) => !found.has(id));
  if (invalid.length) {
    throw createHttpError(
      400,
      'Every selected student must belong to the eligible course and college audience.',
      'studentIds',
    );
  }
  return result.rows;
}

const audienceQuery = `
  SELECT DISTINCT u.id, u.full_name, u.email, c.id AS college_id, c.name AS college_name,
         COALESCE(NULLIF(BTRIM(sp.expected_graduation_year::text), ''), sp.year::text) AS batch
    FROM user_subjects us
    JOIN users u ON u.id = us.user_id
    JOIN roles r ON r.id = u.role_id AND r.role_key = 'STUDENT'
    JOIN student_profiles sp ON sp.user_id = u.id
    JOIN colleges c ON c.id = sp.college_id
   WHERE us.subject_id = $1 AND u.deleted_at IS NULL
     AND c.is_deleted = false AND c.deleted_at IS NULL
     AND ($2::boolean OR EXISTS (
       SELECT 1 FROM facilitator_colleges fc
        WHERE fc.facilitator_id = $3 AND fc.college_id = c.id AND fc.is_deleted = false
     ))`;

async function listClassStudents({ facilitatorId, isAdmin, subjectId, search, limit, offset }) {
  requireUuid(subjectId, 'subjectId');
  await verifySubjectAccess(pool, facilitatorId, subjectId, isAdmin);
  const { rows } = await pool.query(
    `SELECT id, full_name, email, COUNT(*) OVER ()::int AS total_count
       FROM (SELECT DISTINCT id, full_name, email FROM (${audienceQuery}) audience) students
      WHERE full_name ILIKE $4 OR email ILIKE $4
      ORDER BY full_name, id LIMIT $5 OFFSET $6`,
    [subjectId, isAdmin, facilitatorId, `%${search}%`, limit, offset],
  );
  return rows;
}

async function listClassAudience({ facilitatorId, isAdmin, subjectId }) {
  requireUuid(subjectId, 'subjectId');
  await verifySubjectAccess(pool, facilitatorId, subjectId, isAdmin);
  const { rows } = await pool.query(
    `SELECT college_id, college_name, batch, COUNT(DISTINCT id)::int AS count
       FROM (${audienceQuery}) audience
      GROUP BY GROUPING SETS ((college_id, college_name, batch), (batch))
      ORDER BY college_name NULLS FIRST, college_id, batch DESC NULLS LAST`,
    [subjectId, isAdmin, facilitatorId],
  );
  const colleges = new Map();
  for (const row of rows) {
    const id = row.college_id ?? 'all';
    if (!colleges.has(id)) {
      colleges.set(id, { id, name: row.college_name ?? 'All colleges', studentCount: 0, batches: [] });
    }
    const college = colleges.get(id);
    college.studentCount += row.count;
    if (row.batch !== null) college.batches.push({ value: row.batch, studentCount: row.count });
  }
  return [...colleges.values()];
}

async function resolveClassAudience(client, facilitatorId, isAdmin, input) {
  let allColleges = false;
  let collegeId = null;
  let collegeIds = [];

  if (Array.isArray(input.collegeIds)) {
    const normalized = normalizeIds(input.collegeIds);
    if (!normalized.length) {
      throw createHttpError(400, 'Select at least one eligible college.', 'collegeId');
    }
    if (normalized.includes('all')) {
      if (normalized.length > 1) {
        throw createHttpError(
          400,
          'Cannot combine "all" with specific college IDs.',
          'collegeId',
        );
      }
      allColleges = true;
    } else {
      for (const id of normalized) {
        requireUuid(id, 'collegeId');
      }
      collegeIds = normalized;
      collegeId = collegeIds.length === 1 ? collegeIds[0] : null;
    }
  } else {
    allColleges = input.collegeId === 'all';
    collegeId = allColleges ? null : input.collegeId;
    if (!allColleges) requireUuid(collegeId, 'collegeId');
    collegeIds = allColleges ? [] : [collegeId];
  }

  const batch = typeof input.batch === 'string' ? input.batch.trim() : '';
  if (!batch || batch.length > 100) {
    throw createHttpError(400, 'Select a valid batch.', 'batch');
  }
  if (!allColleges) {
    if (collegeIds.length === 1) {
      const { rowCount } = await client.query(
        `SELECT 1 FROM colleges c
        WHERE c.id = $1 AND c.is_deleted = false AND c.deleted_at IS NULL
          AND ($2::boolean OR EXISTS (
            SELECT 1 FROM facilitator_colleges fc
             WHERE fc.facilitator_id = $3 AND fc.college_id = c.id AND fc.is_deleted = false
          ))`,
        [collegeIds[0], isAdmin, facilitatorId],
      );
      if (!rowCount) throw createHttpError(403, 'You cannot schedule classes for this college.', 'collegeId');
    } else {
      const { rows: allowedRows } = await client.query(
        `SELECT c.id FROM colleges c
        WHERE c.id = ANY($1::uuid[]) AND c.is_deleted = false AND c.deleted_at IS NULL
          AND ($2::boolean OR EXISTS (
            SELECT 1 FROM facilitator_colleges fc
             WHERE fc.facilitator_id = $3 AND fc.college_id = c.id AND fc.is_deleted = false
          ))`,
        [collegeIds, isAdmin, facilitatorId],
      );
      if (allowedRows.length !== collegeIds.length) {
        throw createHttpError(403, 'You cannot schedule classes for one or more selected colleges.', 'collegeId');
      }
    }
  }
  const { rows } = collegeIds.length > 1
    ? await client.query(
      `SELECT DISTINCT id FROM (${audienceQuery}) audience
        WHERE college_id = ANY($4::uuid[])
          AND ($5 = 'all' OR batch = $5)`,
      [input.subjectId, isAdmin, facilitatorId, collegeIds, batch],
    )
    : await client.query(
      `SELECT DISTINCT id FROM (${audienceQuery}) audience
        WHERE ($4::uuid IS NULL OR college_id = $4)
          AND ($5 = 'all' OR batch = $5)`,
      [input.subjectId, isAdmin, facilitatorId, collegeId, batch],
    );
  if (!rows.length) {
    throw createHttpError(400, 'No eligible students match this course, college, and batch.', 'batch');
  }
  return {
    students: rows,
    batch,
    collegeId,
    collegeIds: allColleges ? null : collegeIds,
    allColleges,
  };
}

async function createClass({ facilitatorId, isAdmin, input }) {
  const startedAt = Date.now();
  requireUuid(input.subjectId, 'subjectId');
  const title = validateTitle(input.title);
  const { start, end } = validateSchedule(input.scheduledStartAt, input.plannedEndAt, {
    requireFutureStart: true,
  });
  const threshold = validateThreshold(input.attendanceThresholdPercent);
  const gracePeriodMinutes = validateGracePeriod(input.gracePeriodMinutes);
  const autoRecordingEnabled = validateAutoRecording(input.autoRecordingEnabled, true);
  const idempotencyKey = String(input.idempotencyKey || crypto.randomUUID()).trim();
  if (!idempotencyKey || idempotencyKey.length > 200) {
    const error = new Error('idempotencyKey must be a non-empty value of at most 200 characters');
    error.status = 400;
    throw error;
  }

  const client = await pool.connect();
  let transactionFinished = false;
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
      `class-create:${idempotencyKey}`,
    ]);
    const existing = await client.query(
      `SELECT *
         FROM classes
        WHERE idempotency_key = $1
        FOR UPDATE`,
      [idempotencyKey],
    );
    if (existing.rowCount) {
      if (existing.rows[0].facilitator_id !== facilitatorId) {
        throw createHttpError(409, 'This scheduling request key is already in use.');
      }
      let jobToEnqueue = null;
      if (existing.rows[0].status === 'creating') {
        jobToEnqueue = await createMeetJob({
          client,
          classId: existing.rows[0].id,
          operation: 'create_meet_space',
          idempotencyKey: `class:${existing.rows[0].id}:create-meet-space`,
        });
        if (['running', 'succeeded'].includes(jobToEnqueue.state)) {
          jobToEnqueue = null;
        }
      }
      await client.query('COMMIT');
      transactionFinished = true;
      if (jobToEnqueue) await enqueueMeetJob(jobToEnqueue);
      return { class: existing.rows[0], existing: true };
    }

    const subject = await verifySubjectAccess(client, facilitatorId, input.subjectId, isAdmin);
    await assertUniqueClassTitle(client, input.subjectId, title);
    const { students, batch, collegeId, collegeIds, allColleges } = await resolveClassAudience(client, facilitatorId, isAdmin, input);
    const classResult = await client.query(
      `INSERT INTO classes
         (subject_id, facilitator_id, title, scheduled_start_at,
          planned_end_at, attendance_threshold_percent, grace_period_minutes,
          recording_auto_enabled, recording_status, idempotency_key, target_college_ids,
          target_college_id, target_batch, target_all_colleges)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
       RETURNING *`,
      [
        input.subjectId,
        facilitatorId,
        title,
        start,
        end,
        threshold,
        gracePeriodMinutes,
        autoRecordingEnabled,
        autoRecordingEnabled ? 'scheduled' : 'not_enabled',
        idempotencyKey,
        collegeIds,
        collegeId,
        batch,
        allColleges,
      ],
    );
    const classRow = classResult.rows[0];
    const studentIds = students.map((student) => student.id);
    await client.query(
      `INSERT INTO class_students
         (class_id, student_id, source_subject_id)
       SELECT $1, student_id, $2
       FROM unnest($3::uuid[]) AS selected(student_id)`,
      [classRow.id, input.subjectId, studentIds],
    );
    await client.query(
      `INSERT INTO attendance (class_id, student_id)
       SELECT $1, student_id
       FROM unnest($2::uuid[]) AS selected(student_id)
       ON CONFLICT (class_id, student_id) DO NOTHING`,
      [classRow.id, studentIds],
    );
    const job = await createMeetJob({
      client,
      classId: classRow.id,
      operation: 'create_meet_space',
      idempotencyKey: `class:${classRow.id}:create-meet-space`,
    });
    await client.query('COMMIT');
    transactionFinished = true;
    console.info(JSON.stringify({
      component: 'class-service',
      operation: 'create_class',
      classId: classRow.id,
      stage: 'total',
      elapsedMilliseconds: Date.now() - startedAt,
      rosterCount: students.length,
    }));
    await enqueueMeetJob(job);
    return { class: classRow, subject, rosterCount: students.length, existing: false };
  } catch (error) {
    if (!transactionFinished) await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

async function updateClass({ facilitatorId, isAdmin, classId, input }) {
  requireUuid(classId, 'classId');
  const startedAt = Date.now();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const current = await client.query(
      `SELECT * FROM classes
        WHERE id = $1
        FOR UPDATE`,
      [classId],
    );
    if (!current.rowCount) {
      const error = new Error('Class was not found');
      error.status = 404;
      throw error;
    }
    const row = current.rows[0];
    if (!isAdmin && row.facilitator_id !== facilitatorId) {
      const error = new Error('You do not own this class');
      error.status = 403;
      throw error;
    }
    if (!['creating', 'scheduled'].includes(row.status)) {
      const error = new Error('Only creating or scheduled classes can be edited');
      error.status = 409;
      throw error;
    }
    if (Date.now() >= new Date(row.scheduled_start_at).getTime()) {
      const error = new Error('Classes cannot be edited once they have started');
      error.status = 409;
      throw error;
    }
    const { start, end } = validateSchedule(
      input.scheduledStartAt || row.scheduled_start_at,
      input.plannedEndAt || row.planned_end_at,
      { requireFutureStart: input.scheduledStartAt !== undefined },
    );
    const nextTitle = input.title === undefined ? null : validateTitle(input.title);
    const subjectId = input.subjectId === undefined ? row.subject_id : input.subjectId;
    requireUuid(subjectId, 'subjectId');
    const subjectChanged = subjectId !== row.subject_id;
    if (nextTitle !== null || subjectChanged) {
      await assertUniqueClassTitle(client, subjectId, nextTitle ?? row.title, classId);
    }
    const threshold = validateThreshold(
      input.attendanceThresholdPercent,
      Number(row.attendance_threshold_percent),
    );
    const gracePeriodMinutes = input.gracePeriodMinutes === undefined
      ? Number(row.grace_period_minutes ?? 0)
      : validateGracePeriod(input.gracePeriodMinutes);
    const autoRecordingEnabled = validateAutoRecording(
      input.autoRecordingEnabled,
      Boolean(row.recording_auto_enabled),
    );
    const selectedIds = input.studentIds === undefined
      ? null
      : normalizeIds(input.studentIds);
    const storedCollege = row.target_all_colleges ? 'all' : row.target_college_id;
    const storedColleges = row.target_all_colleges
      ? ['all']
      : (Array.isArray(row.target_college_ids) && row.target_college_ids.length
          ? row.target_college_ids
          : (row.target_college_id ? [row.target_college_id] : []));
    const incomingColleges = Array.isArray(input.collegeIds)
      ? normalizeIds(input.collegeIds)
      : (input.collegeId !== undefined ? [String(input.collegeId)] : null);
    const collegesChanged = incomingColleges !== null && (
      incomingColleges.includes('all') !== storedColleges.includes('all') ||
      (!incomingColleges.includes('all') && (
        incomingColleges.length !== storedColleges.length ||
        incomingColleges.some((id) => !storedColleges.includes(id))
      ))
    );
    const audienceChanged = subjectChanged ||
      collegesChanged ||
      (input.batch !== undefined && input.batch !== row.target_batch);
    if (selectedIds && (audienceChanged || row.target_batch)) {
      throw createHttpError(400, 'Use the audience fields to update this roster.', 'studentIds');
    }
    if (selectedIds && (!selectedIds.length || selectedIds.some((id) => !isUuid(id)))) {
      const error = new Error('studentIds must contain valid student UUIDs');
      error.status = 400;
      throw error;
    }
    let audience;
    if (audienceChanged) {
      await verifySubjectAccess(client, facilitatorId, subjectId, isAdmin);
      audience = await resolveClassAudience(client, facilitatorId, isAdmin, {
        subjectId,
        ...(Array.isArray(input.collegeIds)
          ? { collegeIds: input.collegeIds }
          : {
              collegeId: input.collegeId === undefined ? storedCollege : input.collegeId,
              ...(input.collegeId === undefined && storedColleges.length > 1 ? { collegeIds: storedColleges } : {}),
            }),
        batch: input.batch === undefined ? row.target_batch : input.batch,
      });
    }
    if (audience || selectedIds) {
      const students = audience?.students ?? await getEligibleStudents(client, subjectId, selectedIds, facilitatorId, isAdmin);
      const studentIds = students.map((student) => student.id);
      await client.query(
        `WITH removed AS (
           UPDATE class_students
              SET roster_status = 'removed', removed_at = NOW(), roster_reason = 'removed_by_facilitator'
            WHERE class_id = $1 AND roster_status = 'eligible' AND NOT (student_id = ANY($2::uuid[]))
            RETURNING student_id
         )
         UPDATE class_access_tickets
            SET state = 'rejected', rejection_reason = 'roster_removed'
          WHERE class_id = $1 AND state = 'issued' AND student_id IN (SELECT student_id FROM removed)`,
        [classId, studentIds],
      );
      await client.query(
        `INSERT INTO class_students
           (class_id, student_id, source_subject_id, roster_status, removed_at)
         SELECT $1, student_id, $2, 'eligible', NULL
         FROM unnest($3::uuid[]) AS selected(student_id)
         ON CONFLICT (class_id, student_id)
         DO UPDATE SET source_subject_id = EXCLUDED.source_subject_id,
                       roster_status = 'eligible', removed_at = NULL, roster_reason = NULL`,
        [classId, subjectId, studentIds],
      );
      await client.query(
        `INSERT INTO attendance (class_id, student_id)
         SELECT $1, student_id
         FROM unnest($2::uuid[]) AS selected(student_id)
         ON CONFLICT (class_id, student_id) DO NOTHING`,
        [classId, studentIds],
      );
    }
    if (autoRecordingEnabled !== Boolean(row.recording_auto_enabled) && row.meet_space_name) {
      await getMeetService().setAutoRecording({ name: row.meet_space_name }, autoRecordingEnabled);
    }
    const calendarChanged = row.status === 'scheduled' && Boolean(row.meet_uri) && (
      subjectChanged ||
      (nextTitle !== null && nextTitle !== row.title) ||
      start.getTime() !== new Date(row.scheduled_start_at).getTime() ||
      end.getTime() !== new Date(row.planned_end_at).getTime()
    );
    const updated = await client.query(
      `UPDATE classes
          SET title = COALESCE($2, title),
              scheduled_start_at = $3,
              planned_end_at = $4,
              attendance_threshold_percent = $5,
              grace_period_minutes = $6,
              recording_auto_enabled = $7,
              recording_status = CASE
                WHEN $7 THEN CASE WHEN recording_status = 'not_enabled' THEN 'scheduled' ELSE recording_status END
                ELSE 'not_enabled'
              END,
              calendar_sync_revision = calendar_sync_revision + CASE WHEN $8 THEN 1 ELSE 0 END,
              calendar_sync_status = CASE WHEN $8 THEN 'pending' ELSE calendar_sync_status END,
              subject_id = $9,
              target_college_id = CASE WHEN $10 THEN $11 ELSE target_college_id END,
              target_batch = CASE WHEN $10 THEN $12 ELSE target_batch END,
              target_all_colleges = CASE WHEN $10 THEN $13 ELSE target_all_colleges END,
              target_college_ids = CASE WHEN $10 THEN $14 ELSE target_college_ids END,
              updated_at = NOW()
        WHERE id = $1
        RETURNING *`,
      [classId, nextTitle, start, end, threshold, gracePeriodMinutes, autoRecordingEnabled, calendarChanged,
        subjectId, Boolean(audience), audience?.collegeId, audience?.batch, audience?.allColleges, audience?.collegeIds],
    );
    if (calendarChanged) await queueCalendarSync(client, updated.rows[0]);
    await client.query('COMMIT');
    console.info(JSON.stringify({
      component: 'class-service',
      operation: 'update_class',
      classId,
      stage: 'database_transaction',
      elapsedMilliseconds: Date.now() - startedAt,
    }));
    return updated.rows[0];
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

function getJoinState(row, now = new Date()) {
  if (!row.meet_space_name || !row.meet_uri) return 'creating';
  if (['ending', 'sync_pending', 'processing'].includes(row.status)) return row.status;
  if (['ended', 'cancelled', 'failed'].includes(row.status)) return 'ended';
  if (now < new Date(row.scheduled_start_at)) return 'too_early';
  if (row.actual_end_at && now >= new Date(row.actual_end_at)) return 'ended';
  const graceEnd = new Date(row.planned_end_at).getTime() +
    Number(row.grace_period_minutes ?? 0) * ONE_MINUTE_MS;
  if (now.getTime() >= graceEnd) return 'ended';
  return 'joinable';
}

function getFacilitatorJoinState(row, now = new Date()) {
  if (!row.meet_space_name || !row.meet_uri) return 'creating';
  if (['ending', 'sync_pending', 'processing'].includes(row.status)) return row.status;
  if (['ended', 'cancelled', 'failed'].includes(row.status)) return 'ended';
  const earliestJoin = new Date(row.scheduled_start_at).getTime() -
    FACILITATOR_PRESTART_MINUTES * ONE_MINUTE_MS;
  if (now.getTime() < earliestJoin) return 'too_early';
  if (row.actual_end_at && now >= new Date(row.actual_end_at)) return 'ended';
  return 'joinable';
}

function validateGracePeriod(value, fallback = 0) {
  const minutes = parseNumericInput(value, fallback);
  if (!Number.isInteger(minutes) || minutes < 0 || minutes > 24 * 60) {
    throw createHttpError(
      400,
      'Grace period must be a whole number between 0 and 1440 minutes.',
      'gracePeriodMinutes',
    );
  }
  return minutes;
}

function validateAutoRecording(value, fallback = true) {
  if (value === undefined) return fallback;
  if (typeof value !== 'boolean') {
    throw createHttpError(
      400,
      'Auto-recording setting must be true or false.',
      'autoRecordingEnabled',
    );
  }
  return value;
}

module.exports = {
  ONE_MINUTE_MS,
  FACILITATOR_PRESTART_MINUTES,
  createClass,
  listClassAudience,
  listClassStudents,
  updateClass,
  validateTitle,
  validateSchedule,
  validateThreshold,
  validateGracePeriod,
  validateAutoRecording,
  getJoinState,
  getFacilitatorJoinState,
  normalizeIds,
  requireUuid,
};

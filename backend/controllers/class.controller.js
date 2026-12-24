const crypto = require('crypto');
const pool = require('../config/pg');
const attendanceDashboard = require('../services/attendanceDashboard.service');
const { enqueueMeetJob } = require('../services/meetQueue.service');
const { createMeetJob } = require('../services/meetJob.service');
const { recordingStudents } = require('../services/recordingEligibility');
const {
  createClass,
  listClassAudience,
  listClassStudents,
  updateClass,
  getJoinState,
  getFacilitatorJoinState,
  requireUuid,
} = require('../services/class.service');

function sendError(res, error) {
  console.error('[classes]', error);
  return res.status(error.status || 500).json({
    message: error.status ? error.message : 'Unable to process class request',
    ...(error.status && error.field ? { field: error.field } : {}),
    ...(error.status && error.errors ? { errors: error.errors } : {}),
  });
}

function isAdmin(req) {
  return req.user?.role === 'admin';
}

function getPagination(req, defaultLimit = 20, maxLimit = 100) {
  const page = Math.max(1, Number.parseInt(req.query.page, 10) || 1);
  const limit = Math.min(
    maxLimit,
    Math.max(1, Number.parseInt(req.query.limit, 10) || defaultLimit),
  );
  return { page, limit, offset: (page - 1) * limit };
}

function pagination(page, limit, totalCount) {
  return {
    page,
    limit,
    totalCount: Number(totalCount),
    totalPages: Math.max(1, Math.ceil(Number(totalCount) / limit)),
  };
}

function safeClass(row) {
  return {
    id: row.id,
    subjectId: row.subject_id,
    title: row.title,
    scheduledStartAt: row.scheduled_start_at,
    plannedEndAt: row.planned_end_at,
    actualEndAt: row.actual_end_at,
    attendanceThresholdPercent: Number(row.attendance_threshold_percent),
    gracePeriodMinutes: Number(row.grace_period_minutes || 0),
    status: row.status,
    autoRecordingEnabled: Boolean(row.recording_auto_enabled),
    recordingStatus: row.recording_status,
    hasMeetSpace: Boolean(row.meet_space_name && row.meet_uri),
    rosterCount: Number(row.roster_count || 0),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function classSchedulingDetails(row) {
  const collegeIds = row.target_all_colleges
    ? ['all']
    : (Array.isArray(row.target_college_ids) && row.target_college_ids.length
        ? row.target_college_ids
        : (row.target_college_id ? [row.target_college_id] : []));
  const collegeNames = Array.isArray(row.target_college_names)
    ? row.target_college_names.filter(Boolean)
    : (row.target_college_name ? [row.target_college_name] : []);
  const collegeOptions = Array.isArray(row.target_college_options)
    ? row.target_college_options.filter((option) => option?.id && option?.name)
    : (row.target_college_id && row.target_college_name
        ? [{ id: row.target_college_id, name: row.target_college_name }]
        : []);
  return {
    collegeId: row.target_all_colleges ? 'all' : (row.target_college_id ?? null),
    collegeIds,
    collegeName: row.target_all_colleges
      ? 'All colleges'
      : (collegeNames.length ? collegeNames.join(', ') : null),
    collegeOptions,
    batch: row.target_batch ?? null,
    calendarSyncStatus: row.calendar_sync_status === 'syncing'
      ? 'pending'
      : row.calendar_sync_status || 'not_started',
    calendarEventExists: Boolean(row.google_calendar_event_id),
  };
}

exports.audience = async (req, res) => {
  try {
    const data = await listClassAudience({
      facilitatorId: req.user.id,
      isAdmin: isAdmin(req),
      subjectId: req.query.subjectId,
    });
    return res.json({ success: true, data });
  } catch (error) {
    return sendError(res, error);
  }
};

// Keep the recordings tab focused on ended classes that either have a playable
// clip or are still inside the post-class discovery window.
const recordingsFilter = `AND c.status <> 'cancelled'
  AND c.actual_end_at IS NOT NULL
  AND (
    c.recording_status = 'processing'
    OR EXISTS (
      SELECT 1 FROM class_recordings cr
       WHERE cr.class_id = c.id AND cr.available
    )
  )`;

exports.create = async (req, res) => {
  const startedAt = Date.now();
  try {
    const result = await createClass({
      facilitatorId: req.user.id,
      isAdmin: isAdmin(req),
      input: req.body || {},
    });
    const response = {
      success: true,
      data: { ...safeClass(result.class), ...classSchedulingDetails(result.class) },
      message: result.existing ? 'Existing class returned' : 'Class created and Meet setup queued',
    };
    console.info(JSON.stringify({
      component: 'class-controller',
      operation: 'create_class',
      classId: result.class.id,
      stage: 'http_response',
      elapsedMilliseconds: Date.now() - startedAt,
    }));
    return res.status(result.existing ? 200 : 202).json(response);
  } catch (error) {
    return sendError(res, error);
  }
};

exports.update = async (req, res) => {
  const startedAt = Date.now();
  try {
    const result = await updateClass({
      facilitatorId: req.user.id,
      isAdmin: isAdmin(req),
      classId: req.params.id,
      input: req.body || {},
    });
    console.info(JSON.stringify({
      component: 'class-controller',
      operation: 'update_class',
      classId: req.params.id,
      stage: 'http_response',
      elapsedMilliseconds: Date.now() - startedAt,
    }));
    return res.json({ success: true, data: { ...safeClass(result), ...classSchedulingDetails(result) } });
  } catch (error) {
    return sendError(res, error);
  }
};

exports.getOne = async (req, res) => {
  try {
    if (!req.user) return res.status(401).json({ message: 'Authentication required' });
    requireUuid(req.params.id, 'classId');
    const result = await pool.query(
      `SELECT c.*, s.name AS subject_title, college.name AS target_college_name,
              target_colleges.target_college_names, target_colleges.target_college_options,
              (SELECT COUNT(*)::int
                 FROM class_students cs
                WHERE cs.class_id = c.id
                  AND cs.roster_status = 'eligible') AS roster_count
         FROM classes c
         JOIN subjects s ON s.id = c.subject_id
         LEFT JOIN colleges college ON college.id = c.target_college_id
         LEFT JOIN LATERAL (
           SELECT ARRAY_AGG(col.name ORDER BY col.name) AS target_college_names,
                  JSONB_AGG(
                    JSONB_BUILD_OBJECT('id', col.id, 'name', col.name)
                    ORDER BY col.name
                  ) AS target_college_options
             FROM colleges col
            WHERE col.id = ANY(
              COALESCE(
                c.target_college_ids,
                CASE WHEN c.target_college_id IS NOT NULL THEN ARRAY[c.target_college_id] ELSE ARRAY[]::uuid[] END
              )
            )
         ) target_colleges ON true
        WHERE c.id = $1`,
      [req.params.id],
    );
    if (!result.rowCount) return res.status(404).json({ message: 'Class was not found' });
    const row = result.rows[0];
    const isAdminUser = req.user.role === 'admin';
    const isOwnerFacilitator =
      req.user.role === 'facilitator' && row.facilitator_id === req.user.id;
    const isStudent = req.user.role === 'student';
    if (req.user.role === 'facilitator' && !isOwnerFacilitator) {
      return res.status(403).json({
        message: 'You do not own this class',
      });
    }
    if (!isAdminUser && !isOwnerFacilitator && !isStudent) {
      return res.status(403).json({
        message: 'You do not have access to this class',
      });
    }
    if (isStudent) {
      const enrollment = await pool.query(
        `SELECT 1 FROM class_students
          WHERE class_id = $1 AND student_id = $2 AND roster_status = 'eligible'`,
        [req.params.id, req.user.id],
      );
      if (!enrollment.rowCount) return res.status(403).json({ message: 'You are not enrolled in this class' });
    }
    const data = { ...safeClass(row), subjectTitle: row.subject_title, rosterCount: row.roster_count };
    if (isStudent || isOwnerFacilitator) {
      data.recordingStatus = row.recording_status;
      data.autoRecordingEnabled = row.recording_auto_enabled;
    }
    if (req.user.role === 'admin' || req.user.role === 'facilitator') {
      Object.assign(data, classSchedulingDetails(row));
      data.canJoin = ['scheduled', 'active'].includes(row.status) &&
        getFacilitatorJoinState(row) === 'joinable';
      if (row.status === 'ended') {
        const counts = await pool.query(
          `SELECT COUNT(*) FILTER (WHERE a.attended_minutes > 0)::int AS attended,
                  COUNT(*) FILTER (WHERE a.attendance_status = 'present')::int AS present
             FROM attendance a
             JOIN class_students cs ON cs.class_id = a.class_id AND cs.student_id = a.student_id
            WHERE a.class_id = $1 AND cs.roster_status = 'eligible'`,
          [row.id],
        );
        data.attendanceCounts = counts.rows[0];
      }
      const { page, limit, offset } = getPagination(req);
      const roster = await pool.query(
        `SELECT cs.student_id, u.full_name, u.email, cs.roster_status,
                sgi.status AS meet_identity_status,
                COUNT(*) OVER ()::int AS total_count
           FROM class_students cs
           JOIN users u ON u.id = cs.student_id
           LEFT JOIN student_google_identities sgi
             ON sgi.student_id = cs.student_id
            AND sgi.status <> 'revoked'
          WHERE cs.class_id = $1
            AND cs.roster_status = 'eligible'
          ORDER BY u.full_name, cs.student_id
          LIMIT $2 OFFSET $3`,
        [req.params.id, limit, offset],
      );
      data.students = roster.rows.map((student) => ({
        studentId: student.student_id,
        fullName: student.full_name,
        email: student.email,
        rosterStatus: student.roster_status,
        meetIdentityStatus: student.meet_identity_status || null,
      }));
      return res.json({
        success: true,
        data,
        pagination: pagination(page, limit, roster.rows[0]?.total_count || 0),
      });
    }
    return res.json({ success: true, data });
  } catch (error) {
    return sendError(res, error);
  }
};

const upcomingClassesFilter = `AND (
  c.status IN ('active', 'ending')
  OR (
    c.status IN ('creating', 'scheduled')
    AND c.planned_end_at + c.grace_period_minutes * INTERVAL '1 minute' > NOW()
  )
)`;
const upcomingClassesOrder = `(c.scheduled_start_at < NOW()) ASC,
  CASE WHEN c.scheduled_start_at >= NOW() THEN c.scheduled_start_at END ASC,
  c.scheduled_start_at DESC, c.id ASC`;
const recentClassesOrder = 'c.scheduled_start_at DESC, c.id DESC';

exports.listStudentClasses = async (req, res) => {
  if (req.user?.role !== 'student') return res.status(403).json({ message: 'Student access required' });
  try {
    const { page, limit, offset } = getPagination(req, 20);
    const recordings = req.query.recordings === 'true';
    const upcoming = req.query.status === 'upcoming' && !recordings;
    const result = await pool.query(
      `SELECT c.*, s.name AS subject_title, u.full_name AS facilitator_name,
              sgi.status AS identity_status,
              COUNT(*) OVER ()::int AS total_count
         FROM classes c
         ${recordings
           ? 'JOIN users student ON student.id = $1 AND student.deleted_at IS NULL'
           : `JOIN class_students cs ON cs.class_id = c.id AND cs.student_id = $1
                                      AND cs.roster_status = 'eligible'`}
         JOIN subjects s ON s.id = c.subject_id
         JOIN users u ON u.id = c.facilitator_id
         LEFT JOIN student_google_identities sgi
           ON sgi.student_id = $1 AND sgi.status <> 'revoked'
        WHERE ${recordings ? `EXISTS (${recordingStudents('$1')}) ${recordingsFilter}` : 'TRUE'}
          ${upcoming ? upcomingClassesFilter : ''}
        ORDER BY ${upcoming ? upcomingClassesOrder : recentClassesOrder}
        LIMIT $2 OFFSET $3`,
      [req.user.id, limit, offset],
    );
    const totalCount = result.rows[0]?.total_count || 0;
    return res.json({
      success: true,
      data: result.rows.map((row) => {
        const joinState = getJoinState(row);
        return {
          ...safeClass(row),
          recordingStatus: row.recording_status,
          autoRecordingEnabled: row.recording_auto_enabled,
          subjectTitle: row.subject_title,
          facilitatorName: row.facilitator_name,
          meetIdentityStatus: row.identity_status || null,
          joinState,
          canJoin: joinState === 'joinable' && row.identity_status === 'verified',
        };
      }),
      pagination: pagination(page, limit, totalCount),
    });
  } catch (error) {
    return sendError(res, error);
  }
};

exports.listClasses = async (req, res) => {
  try {
    if (req.query.recordings === 'true' && req.user.role !== 'facilitator') {
      return res.status(403).json({ message: 'Facilitator access required' });
    }
    const { page, limit, offset } = getPagination(req, 15);
    const statusFilter = String(req.query.status || '').trim().toLowerCase();
    const params = [];
    let ownerClause = '';
    if (!isAdmin(req)) {
      params.push(req.user.id);
      ownerClause = 'AND c.facilitator_id = $1';
    }
    let statusClause = '';
    if (statusFilter === 'upcoming') {
      statusClause = upcomingClassesFilter;
    } else if (statusFilter === 'past') {
      statusClause = `AND c.status IN ('ended', 'sync_pending', 'processing', 'cancelled', 'failed')`;
    } else if (statusFilter && statusFilter !== 'all') {
      return res.status(400).json({ message: 'status must be upcoming, past, or all' });
    }
    const limitIndex = params.length + 1;
    const offsetIndex = params.length + 2;
    params.push(limit, offset);
    const result = await pool.query(
      `SELECT c.*, s.name AS subject_title, college.name AS target_college_name,
              target_colleges.target_college_names, target_colleges.target_college_options,
              (SELECT COUNT(*)::int
                 FROM class_students cs
                WHERE cs.class_id = c.id
                  AND cs.roster_status = 'eligible') AS roster_count,
              COUNT(*) OVER ()::int AS total_count
         FROM classes c
         JOIN subjects s ON s.id = c.subject_id
         LEFT JOIN colleges college ON college.id = c.target_college_id
         LEFT JOIN LATERAL (
           SELECT ARRAY_AGG(col.name ORDER BY col.name) AS target_college_names,
                  JSONB_AGG(
                    JSONB_BUILD_OBJECT('id', col.id, 'name', col.name)
                    ORDER BY col.name
                  ) AS target_college_options
             FROM colleges col
            WHERE col.id = ANY(
              COALESCE(
                c.target_college_ids,
                CASE WHEN c.target_college_id IS NOT NULL THEN ARRAY[c.target_college_id] ELSE ARRAY[]::uuid[] END
              )
            )
         ) target_colleges ON true
        WHERE true
          ${ownerClause}
          ${statusClause}
          ${req.query.recordings === 'true' ? recordingsFilter : ''}
        ORDER BY ${statusFilter === 'upcoming' ? upcomingClassesOrder : recentClassesOrder}
        LIMIT $${limitIndex} OFFSET $${offsetIndex}`,
      params,
    );
    const totalCount = result.rows[0]?.total_count || 0;
    const now = new Date();
    return res.json({
      success: true,
      data: result.rows.map((row) => ({
        ...safeClass(row),
        ...(req.user.role === 'facilitator' && {
          recordingStatus: row.recording_status, autoRecordingEnabled: row.recording_auto_enabled,
        }),
        ...classSchedulingDetails(row),
        subjectTitle: row.subject_title,
        ...(statusFilter === 'upcoming' && {
          canJoin: ['scheduled', 'active'].includes(row.status) &&
            getFacilitatorJoinState(row, now) === 'joinable',
        }),
      })),
      pagination: pagination(page, limit, totalCount),
    });
  } catch (error) {
    return sendError(res, error);
  }
};

exports.listClassStudents = async (req, res) => {
  try {
    const { page, limit, offset } = getPagination(req, 50);
    const students = await listClassStudents({
      subjectId: req.query.subjectId,
      facilitatorId: req.user.id,
      isAdmin: isAdmin(req),
      search: String(req.query.search || '').trim(),
      limit,
      offset,
    });
    const totalCount = students[0]?.total_count || 0;
    return res.json({
      success: true,
      data: students.map(({ id, full_name, email }) => ({
        studentId: id,
        fullName: full_name,
        email,
      })),
      pagination: pagination(page, limit, totalCount),
    });
  } catch (error) {
    return sendError(res, error);
  }
};

exports.join = async (req, res) => {
  if (req.user?.role !== 'student') return res.status(403).json({ message: 'Student access required' });
  try {
    requireUuid(req.params.id, 'classId');
    const result = await pool.query(
      `SELECT c.*, cs.roster_status, sgi.status AS identity_status
         FROM classes c
         JOIN class_students cs ON cs.class_id = c.id AND cs.student_id = $2
         LEFT JOIN student_google_identities sgi
           ON sgi.student_id = $2 AND sgi.status <> 'revoked'
        WHERE c.id = $1`,
      [req.params.id, req.user.id],
    );
    if (!result.rowCount) return res.status(404).json({ message: 'Class was not found or you are not enrolled' });
    const row = result.rows[0];
    const joinState = getJoinState(row);
    if (joinState !== 'joinable') return res.status(409).json({ message: `Class is ${joinState}`, joinState });
    if (row.roster_status !== 'eligible') return res.status(403).json({ message: 'You are not eligible for this class' });
    if (row.identity_status !== 'verified') return res.status(403).json({ message: 'Link and verify your Meet account before joining' });

    const rawTicket = crypto.randomBytes(32).toString('base64url');
    const ticketHash = crypto.createHash('sha256').update(rawTicket).digest('hex');
    const expiresAt = new Date(Date.now() + 5 * 60 * 1000);
    const ticket = await pool.query(
      `INSERT INTO class_access_tickets
         (class_id, student_id, ticket_hash, expires_at)
       VALUES ($1, $2, $3, $4)
       RETURNING id`,
      [req.params.id, req.user.id, ticketHash, expiresAt],
    );
    await pool.query(
      `INSERT INTO class_access_events
         (class_id, student_id, ticket_id, event_type, request_id)
       VALUES ($1, $2, $3, 'issued', $4)`,
      [req.params.id, req.user.id, ticket.rows[0].id, req.id || null],
    );
    const base = `${req.protocol}://${req.get('host')}`;
    return res.status(201).json({
      success: true,
      data: { accessUrl: `${base}/api/v1/classes/${req.params.id}/access/${rawTicket}` },
    });
  } catch (error) {
    return sendError(res, error);
  }
};

exports.facilitatorAccess = async (req, res) => {
  try {
    requireUuid(req.params.id, 'classId');
    const result = await pool.query(
      `SELECT facilitator_id, meet_space_name, meet_uri, status,
              scheduled_start_at, actual_end_at
         FROM classes
        WHERE id = $1`,
      [req.params.id],
    );
    if (!result.rowCount) return res.status(404).json({ message: 'Class was not found' });
    const row = result.rows[0];
    if (!isAdmin(req) && row.facilitator_id !== req.user.id) {
      return res.status(403).json({ message: 'You do not own this class' });
    }
    if (!isAdmin(req) && getFacilitatorJoinState(row) !== 'joinable') {
      return res.status(409).json({ message: 'Facilitator access is not currently available' });
    }
    if (!row.meet_uri || ['cancelled', 'failed'].includes(row.status)) {
      return res.status(409).json({ message: 'Meet is not available for this class' });
    }
    return res.json({ success: true, data: { url: row.meet_uri } });
  } catch (error) {
    return sendError(res, error);
  }
};

async function findAccessTicket(ticketValue) {
  const hash = crypto.createHash('sha256').update(String(ticketValue || '')).digest('hex');
  const result = await pool.query(
    `SELECT t.*, c.meet_uri, c.status AS class_status, cs.roster_status
       FROM class_access_tickets t
       JOIN classes c ON c.id = t.class_id
       LEFT JOIN class_students cs ON cs.class_id = t.class_id AND cs.student_id = t.student_id
      WHERE t.ticket_hash = $1`,
    [hash],
  );
  if (!result.rowCount) {
    throw Object.assign(new Error('Access ticket is invalid'), { status: 404 });
  }
  return result.rows[0];
}

function validateAccessTicket(ticket, classId) {
  if (String(ticket.class_id) !== String(classId) ||
      ticket.state !== 'issued' || new Date(ticket.expires_at) <= new Date() ||
      ticket.roster_status !== 'eligible' ||
      !['scheduled', 'active'].includes(ticket.class_status)) {
    throw Object.assign(new Error('Access ticket is expired or no longer valid'), { status: 410 });
  }
}

function escapeHtml(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

exports.access = async (req, res) => {
  try {
    const ticket = await findAccessTicket(req.params.ticket);
    validateAccessTicket(ticket, req.params.id);
    const action = `/api/v1/classes/${encodeURIComponent(req.params.id)}/access/${encodeURIComponent(req.params.ticket)}`;
    return res.type('html').send(`<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>Join class</title>
  </head>
  <body style="min-height:100vh;margin:0;padding:16px;display:grid;place-items:center;background:#f4f7fb;color:#172033;font-family:Inter,ui-sans-serif,system-ui,-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif">
    <main style="width:100%;max-width:460px;padding:clamp(28px,6vw,40px);box-sizing:border-box;text-align:center;background:#fff;border:1px solid #e3eaf3;border-radius:20px;box-shadow:0 18px 45px rgba(23,32,51,.1)">
      <div aria-hidden="true" style="width:56px;height:56px;margin:0 auto 22px;display:grid;place-items:center;border-radius:16px;color:#2563eb;background:#eaf2ff;font-size:26px">↗</div>
      <h1 style="margin:0;font-size:clamp(1.7rem,4vw,2rem);line-height:1.2;letter-spacing:-.02em">Join class</h1>
      <p style="margin:14px 0 28px;color:#60708a;font-size:1rem;line-height:1.6">You're ready to join. Click the button below to enter the Google Meet class.</p>
      <form method="post" action="${escapeHtml(action)}">
        <button type="submit" style="width:100%;min-height:50px;padding:12px 20px;border:0;border-radius:10px;color:#fff;background:#2563eb;font:inherit;font-weight:700;cursor:pointer">Join Google Meet</button>
      </form>
    </main>
  </body>
</html>`);
  } catch (error) {
    return sendError(res, error);
  }
};

exports.consumeAccess = async (req, res) => {
  try {
    requireUuid(req.params.id, 'classId');
    const hash = crypto.createHash('sha256').update(String(req.params.ticket || '')).digest('hex');
    const client = await pool.connect();
    let transactionFinished = false;
    try {
      await client.query('BEGIN');
      await client.query('SELECT id FROM classes WHERE id = $1 FOR SHARE', [req.params.id]);
      const result = await client.query(
        `SELECT t.*, c.meet_uri, c.status AS class_status, cs.roster_status
           FROM class_access_tickets t
           JOIN classes c ON c.id = t.class_id
           LEFT JOIN class_students cs ON cs.class_id = t.class_id AND cs.student_id = t.student_id
          WHERE t.ticket_hash = $1 AND t.class_id = $2
          FOR UPDATE OF t`,
        [hash, req.params.id],
      );
      if (!result.rowCount) throw Object.assign(new Error('Access ticket is invalid'), { status: 404 });
      const ticket = result.rows[0];
      try {
        validateAccessTicket(ticket, req.params.id);
      } catch (error) {
        await client.query(
          `UPDATE class_access_tickets SET state = 'rejected', rejection_reason = 'invalid_or_expired' WHERE id = $1`,
          [ticket.id],
        );
        await client.query('COMMIT');
        transactionFinished = true;
        throw error;
      }
      await client.query(
        `UPDATE class_access_tickets
            SET state = 'consumed', consumed_at = NOW()
          WHERE id = $1`,
        [ticket.id],
      );
      await client.query(
        `INSERT INTO class_access_events (class_id, student_id, ticket_id, event_type)
         VALUES ($1, $2, $3, 'consumed')`,
        [ticket.class_id, ticket.student_id, ticket.id],
      );
      await client.query('COMMIT');
      transactionFinished = true;
      return res.redirect(303, ticket.meet_uri);
    } catch (error) {
      if (!transactionFinished) await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  } catch (error) {
    return sendError(res, error);
  }
};

exports.end = async (req, res) => {
  const startedAt = Date.now();
  try {
    requireUuid(req.params.id, 'classId');
    const client = await pool.connect();
    let job;
    try {
      await client.query('BEGIN');
      const result = await client.query('SELECT * FROM classes WHERE id = $1 FOR UPDATE', [req.params.id]);
      if (!result.rowCount) throw Object.assign(new Error('Class was not found'), { status: 404 });
      const row = result.rows[0];
      if (!isAdmin(req) && row.facilitator_id !== req.user.id) throw Object.assign(new Error('You do not own this class'), { status: 403 });
      if (['ended', 'sync_pending', 'processing'].includes(row.status)) {
        await client.query('COMMIT');
        console.info(JSON.stringify({
          component: 'class-controller',
          operation: 'end_class',
          classId: req.params.id,
          stage: 'http_response',
          elapsedMilliseconds: Date.now() - startedAt,
          alreadyEnding: true,
        }));
        return res.json({ success: true, data: safeClass(row), message: 'Class is already ending or ended' });
      }
      if (!['scheduled', 'active', 'ending'].includes(row.status)) throw Object.assign(new Error('Class cannot be ended in its current state'), { status: 409 });
      if (Date.now() < new Date(row.scheduled_start_at).getTime()) {
        throw Object.assign(new Error('Class cannot be ended before its scheduled start'), { status: 409 });
      }
      await client.query(`UPDATE classes SET status = 'ending', updated_at = NOW() WHERE id = $1`, [req.params.id]);
      job = await createMeetJob({
        client,
        classId: req.params.id,
        operation: 'end_meet_space',
        idempotencyKey: `class:${req.params.id}:end-meet-space`,
      });
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
    await enqueueMeetJob(job);
    console.info(JSON.stringify({
      component: 'class-controller',
      operation: 'end_class',
      classId: req.params.id,
      stage: 'http_response',
      elapsedMilliseconds: Date.now() - startedAt,
    }));
    return res.status(202).json({ success: true, message: 'Class ending queued' });
  } catch (error) {
    return sendError(res, error);
  }
};

exports.sync = async (req, res) => {
  const startedAt = Date.now();
  try {
    requireUuid(req.params.id, 'classId');
    const client = await pool.connect();
    let job;
    try {
      await client.query('BEGIN');
      const result = await client.query('SELECT * FROM classes WHERE id = $1 FOR UPDATE', [req.params.id]);
      if (!result.rowCount) throw Object.assign(new Error('Class was not found'), { status: 404 });
      const row = result.rows[0];
      if (!isAdmin(req) && row.facilitator_id !== req.user.id) throw Object.assign(new Error('You do not own this class'), { status: 403 });
      if (!row.actual_end_at || !['sync_pending', 'processing', 'failed'].includes(row.status)) {
        const message = row.status === 'ended'
          ? 'Attendance is already completed and cannot be resynchronized'
          : 'Class is not ready for attendance synchronization';
        throw Object.assign(new Error(message), { status: 409 });
      }
      if (row.status === 'failed') {
        job = await createMeetJob({
          client,
          classId: req.params.id,
          operation: 'sync_meet_sessions',
          idempotencyKey: `class:${req.params.id}:sync-meet-sessions`,
        });
        await client.query("UPDATE classes SET status = 'sync_pending', updated_at = NOW() WHERE id = $1", [req.params.id]);
      }
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
    if (!job) return res.status(202).json({ success: true, message: 'Attendance synchronization is already in progress' });
    await enqueueMeetJob(job);
    console.info(JSON.stringify({
      component: 'class-controller',
      operation: 'sync_attendance',
      classId: req.params.id,
      stage: 'http_response',
      elapsedMilliseconds: Date.now() - startedAt,
    }));
    return res.status(202).json({ success: true, message: 'Attendance synchronization queued' });
  } catch (error) {
    return sendError(res, error);
  }
};

exports.attendance = async (req, res) => {
  const startedAt = Date.now();
  try {
    if (!req.user) return res.status(401).json({ message: 'Authentication required' });
    if (req.user?.role === 'student') {
      return res.status(403).json({
        message: 'Students must access their attendance via the individual student endpoint',
      });
    }
    if (!['facilitator', 'admin'].includes(req.user.role)) {
      return res.status(403).json({ message: 'Attendance access required' });
    }
    requireUuid(req.params.id, 'classId');
    const classResult = await pool.query(
      `SELECT facilitator_id, status, conference_record_name FROM classes WHERE id = $1`,
      [req.params.id],
    );
    if (!classResult.rowCount) return res.status(404).json({ message: 'Class was not found' });
    if (req.user.role === 'facilitator' && classResult.rows[0].facilitator_id !== req.user.id) {
      return res.status(403).json({ message: 'You do not own this class' });
    }
    const status = classResult.rows[0].status;
    if (['ending', 'sync_pending', 'processing'].includes(status)) {
      console.info(JSON.stringify({
        component: 'class-controller',
        operation: 'read_attendance',
        classId: req.params.id,
        stage: 'not_ready_response',
        elapsedMilliseconds: Date.now() - startedAt,
        status,
      }));
      return res.status(202).json({
        success: true,
        ready: false,
        status,
        message: 'Attendance synchronization is still in progress',
        data: { attendance: [], anonymousUsers: [] },
      });
    }
    if (status !== 'ended') {
      return res.status(409).json({
        success: false,
        ready: false,
        status,
        message: 'Attendance is not available for this class state',
      });
    }
    const { page, limit, offset } = getPagination(req, 25);
    const { sort, status: statusFilter, search } = req.query;
    const attendanceOrder = sort === 'desc'
      ? 'a.attendance_percentage DESC NULLS LAST,'
      : sort === 'asc' ? 'a.attendance_percentage ASC NULLS LAST,' : '';
    const filteredStatus = ['present', 'absent'].includes(statusFilter) ? statusFilter : null;
    const searchText = typeof search === 'string' ? search.trim() : '';
    const [result, sessions] = await Promise.all([
      pool.query(
        `SELECT a.id, a.class_id, a.student_id, a.attended_minutes,
                a.attendance_percentage, a.attendance_status, a.calculated_at,
                a.updated_at, u.full_name, u.email,
                COUNT(*) OVER ()::int AS total_count
           FROM attendance a
           JOIN users u ON u.id = a.student_id
          WHERE a.class_id = $1
            AND EXISTS (
              SELECT 1 FROM class_students cs
              WHERE cs.class_id = a.class_id AND cs.student_id = a.student_id
                AND cs.roster_status = 'eligible'
            )
            AND ($4::text IS NULL OR a.attendance_status = $4)
            AND ($5 = '' OR strpos(lower(u.full_name), lower($5)) > 0
                         OR strpos(lower(u.email), lower($5)) > 0)
          ORDER BY ${attendanceOrder} u.full_name, a.student_id
          LIMIT $2 OFFSET $3`,
        [req.params.id, limit, offset, filteredStatus, searchText],
      ),
      pool.query(
        `WITH anonymous_sessions AS (
          SELECT participant_type,
                 meet_user_id,
                 joined_at,
                 left_at,
                 COALESCE(NULLIF(participant_name, participant_session_name),
                          'Anonymous participant') AS display_name
            FROM meet_sessions
           WHERE class_id = $1
             AND matched_student_id IS NULL
        ),
        grouped_anonymous_users AS (
          SELECT MAX(display_name) AS display_name,
                 (ARRAY_AGG(participant_type ORDER BY joined_at))[1] AS participant_type,
                 MIN(joined_at) AS joined_at,
                 MAX(left_at) AS left_at
            FROM anonymous_sessions
           GROUP BY COALESCE(
             'meet-user:' || meet_user_id,
             'display-name:' || LOWER(TRIM(display_name))
           )
        )
        SELECT participant_type, joined_at, left_at, display_name,
               COUNT(*) OVER ()::int AS total_count
          FROM grouped_anonymous_users
         ORDER BY joined_at, display_name
         LIMIT $2 OFFSET $3`,
        [req.params.id, limit, offset],
      ),
    ]);
    const totalCount = result.rows[0]?.total_count || 0;
    const attendance = result.rows.map(({ total_count, ...row }) => row);
    const sessionTotalCount = sessions.rows[0]?.total_count || 0;
    const anonymousUsers = sessions.rows.map(({ total_count, ...row }) => ({
      participantType: row.participant_type,
      joinedAt: row.joined_at,
      leftAt: row.left_at,
      displayName: row.display_name,
    }));
    const response = {
      success: true,
      ready: true,
      status,
      data: {
        hasConferenceRecord: Boolean(classResult.rows[0].conference_record_name),
        attendance,
        anonymousUsers,
      },
      pagination: {
        attendance: pagination(page, limit, totalCount),
        anonymousUsers: pagination(page, limit, sessionTotalCount),
      },
    };
    console.info(JSON.stringify({
      component: 'class-controller',
      operation: 'read_attendance',
      classId: req.params.id,
      stage: 'http_response',
      elapsedMilliseconds: Date.now() - startedAt,
      attendanceCount: attendance.length,
      anonymousUserCount: anonymousUsers.length,
    }));
    return res.json(response);
  } catch (error) {
    return sendError(res, error);
  }
};

exports.studentAttendance = async (req, res) => {
  const startedAt = Date.now();
  try {
    if (!req.user) return res.status(401).json({ message: 'Authentication required' });
    requireUuid(req.params.id, 'classId');
    const targetStudentId = req.params.studentId === 'me'
      ? req.user.id
      : req.params.studentId;
    requireUuid(targetStudentId, 'studentId');

    if (!['student', 'facilitator', 'admin'].includes(req.user.role)) {
      return res.status(403).json({ message: 'Attendance access required' });
    }
    if (req.user.role === 'student' && req.user.id !== targetStudentId) {
      return res.status(403).json({ message: 'Students can only view their own attendance' });
    }

    const classResult = await pool.query(
      `SELECT id, title, facilitator_id, scheduled_start_at, planned_end_at,
              actual_end_at, attendance_threshold_percent, status
         FROM classes
        WHERE id = $1`,
      [req.params.id],
    );
    if (!classResult.rowCount) return res.status(404).json({ message: 'Class was not found' });
    const classRow = classResult.rows[0];
    if (req.user.role === 'facilitator' && classRow.facilitator_id !== req.user.id) {
      return res.status(403).json({ message: 'You do not own this class' });
    }

    const status = classRow.status;
    if (['ending', 'sync_pending', 'processing'].includes(status)) {
      console.info(JSON.stringify({
        component: 'class-controller',
        operation: 'read_student_attendance',
        classId: req.params.id,
        studentId: targetStudentId,
        stage: 'not_ready_response',
        elapsedMilliseconds: Date.now() - startedAt,
        status,
      }));
      return res.status(202).json({
        success: true,
        ready: false,
        status,
        message: 'Attendance synchronization is still in progress',
        data: { class: safeClass(classRow), student: null, summary: null, sessions: [] },
      });
    }
    if (status !== 'ended') {
      return res.status(409).json({
        success: false,
        ready: false,
        status,
        message: 'Attendance is not available for this class state',
      });
    }

    const attendanceResult = await pool.query(
      `SELECT a.student_id, a.attended_minutes, a.attendance_percentage,
              a.attendance_status, a.calculated_at,
              u.full_name, u.email,
              cs.roster_status
         FROM class_students cs
         JOIN users u ON u.id = cs.student_id
         LEFT JOIN attendance a
           ON a.class_id = cs.class_id
          AND a.student_id = cs.student_id
        WHERE cs.class_id = $1
          AND cs.student_id = $2
          AND cs.roster_status = 'eligible'`,
      [req.params.id, targetStudentId],
    );
    if (!attendanceResult.rowCount) {
      return res.status(404).json({ message: 'Student is not enrolled in this class' });
    }

    const { page, limit, offset } = getPagination(req, 50);
    const sessionsResult = await pool.query(
      `SELECT joined_at, left_at, COUNT(*) OVER ()::int AS total_count
         FROM meet_sessions
        WHERE class_id = $1
          AND matched_student_id = $2
        ORDER BY joined_at ASC, id
        LIMIT $3 OFFSET $4`,
      [req.params.id, targetStudentId, limit, offset],
    );
    const totalCount = sessionsResult.rows[0]?.total_count || 0;
    const attendanceRow = attendanceResult.rows[0];
    const sessions = sessionsResult.rows.map(({ total_count, ...session }, index) => {
      const joinedAt = new Date(session.joined_at);
      const leftAt = session.left_at ? new Date(session.left_at) : null;
      const durationMinutes = leftAt
        ? Number(((leftAt.getTime() - joinedAt.getTime()) / 60000).toFixed(2))
        : null;
      return {
        sessionIndex: (page - 1) * limit + index + 1,
        joinedAt: session.joined_at,
        leftAt: session.left_at,
        durationMinutes,
      };
    });

    console.info(JSON.stringify({
      component: 'class-controller',
      operation: 'read_student_attendance',
      classId: req.params.id,
      studentId: targetStudentId,
      stage: 'http_response',
      elapsedMilliseconds: Date.now() - startedAt,
      sessionCount: sessions.length,
    }));
    return res.json({
      success: true,
      ready: true,
      status,
      data: {
        class: {
          id: classRow.id,
          title: classRow.title,
          scheduledStartAt: classRow.scheduled_start_at,
          plannedEndAt: classRow.planned_end_at,
          actualEndAt: classRow.actual_end_at,
          attendanceThresholdPercent: Number(classRow.attendance_threshold_percent),
        },
        student: {
          id: attendanceRow.student_id,
          fullName: attendanceRow.full_name,
          email: attendanceRow.email,
        },
        summary: {
          attendedMinutes: attendanceRow.attended_minutes === null
            ? null
            : Number(attendanceRow.attended_minutes),
          attendancePercentage: attendanceRow.attendance_percentage === null
            ? null
            : Number(attendanceRow.attendance_percentage),
          attendanceStatus: attendanceRow.attendance_status,
          calculatedAt: attendanceRow.calculated_at,
        },
        sessions,
      },
      pagination: pagination(page, limit, totalCount),
    });
  } catch (error) {
    return sendError(res, error);
  }
};

exports.dashboardOverview = async (req, res) => {
  try {
    const data = await attendanceDashboard.getOverview(pool, req.user);
    return res.json({ success: true, data });
  } catch (error) {
    return sendError(res, error);
  }
};

exports.dashboardTrends = async (req, res) => {
  try {
    const trends = await attendanceDashboard.getTrends(pool, req.user, req.query);
    return res.json({ success: true, ...trends });
  } catch (error) {
    return sendError(res, error);
  }
};

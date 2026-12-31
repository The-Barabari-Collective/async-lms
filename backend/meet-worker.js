require('dotenv').config();

const { Worker } = require('bullmq');
const {
  MEET_QUEUE_NAME,
  redisConnection,
  enqueueMeetJob,
} = require('./services/meetQueue.service');
const { GoogleMeetService, GoogleMeetError } = require('./services/googleMeet.service');
const {
  createMeetJob,
  getMeetJob,
  getMeetJobAvailability,
  claimMeetJob,
  heartbeatMeetJob,
  markMeetJobSucceeded,
  markMeetJobRetrying,
  markMeetJobFailed,
  getDueMeetJobs,
} = require('./services/meetJob.service');
const {
  ATTENDANCE_INITIAL_CHECK_INTERVAL_MS,
  nextAttendanceCheckDelay,
  calculateAttendanceMetrics,
  createConferenceNotReadyError,
} = require('./services/attendance.service');
const pool = require('./config/pg');
const { normalizeMeetUserId } = require('./utils/meetIdentity');
const {
  syncRecordings, nextRecordingCheckDelay, selectConferenceRecord,
  listOverlappingConferenceRecords, getMeetingCode,
} = require('./services/meetArtifacts.service');
const { recordingFailureCode } = require('./services/recordingDiagnostics');
const { initializeRecordingAccess, reconcileDueRecordingAccess } = require('./services/recordingAccess.service');
const { queueCalendarSync, syncCalendarEvent, markCalendarSyncFailed } = require('./services/googleCalendar.service');

const WORKER_CONCURRENCY = parseInt(
  process.env.MEET_WORKER_CONCURRENCY || '2',
  10,
);
const MAX_RETRY_DELAY_MS = 30 * 60 * 1000;
const PARTICIPANT_SESSION_CONCURRENCY = 5;

let googleMeetService;

function logTiming(operation, classId, stage, startedAt, details = {}) {
  console.info(JSON.stringify({
    component: 'meet-worker',
    operation,
    classId,
    stage,
    elapsedMilliseconds: Date.now() - startedAt,
    ...details,
  }));
}

async function mapWithConcurrency(items, concurrency, callback) {
  const results = new Array(items.length);
  let nextIndex = 0;
  async function worker() {
    while (true) {
      const index = nextIndex++;
      if (index >= items.length) return;
      results[index] = await callback(items[index], index);
    }
  }
  await Promise.all(
    Array.from(
      { length: Math.min(concurrency, items.length) },
      () => worker(),
    ),
  );
  return results;
}

function getService() {
  if (!googleMeetService) googleMeetService = new GoogleMeetService();
  return googleMeetService;
}

async function processMeetJob(job) {
  const meetJob = await getMeetJob(job.data.meetJobId);
  if (!meetJob) {
    throw new Error(`Meet job ${job.data.meetJobId} was not found`);
  }

  if (meetJob.state === 'succeeded') return;

  let claimedJob = await claimMeetJob(meetJob.id);
  while (!claimedJob) {
    const current = await getMeetJobAvailability(meetJob.id);
    if (!current) throw new Error(`Meet job ${meetJob.id} disappeared during claim`);
    if (current.state === 'succeeded' || current.state === 'running') return;
    if (current.state === 'retrying' || current.state === 'pending') {
      const waitMs = Math.max(
        new Date(current.available_at).getTime() - Date.now(),
        0,
      );
      if (waitMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, waitMs));
      }
      claimedJob = await claimMeetJob(meetJob.id);
      continue;
    }
    job.discard();
    throw new Error(`Meet job ${meetJob.id} cannot be claimed from state ${current.state}`);
  }

  const heartbeat = setInterval(() => {
    void heartbeatMeetJob(claimedJob).then((ownsJob) => {
      if (!ownsJob) clearInterval(heartbeat);
    }).catch((error) => {
      console.error(`[meet-worker] heartbeat failed for job=${claimedJob.id}: ${error.message}`);
    });
  }, 30_000);
  const attemptsRemaining = claimedJob.attempt_count < (job.opts.attempts || 3);
  const startedAt = Date.now();
  try {
    await executeOperation(claimedJob);
    await markMeetJobSucceeded(claimedJob);
  } catch (error) {
    const retryable =
      (error instanceof GoogleMeetError && error.retryable) ||
      (claimedJob.operation === 'sync_calendar_event' && error.retryable) ||
      isTransientInfrastructureError(error);
    if (claimedJob.operation === 'sync_recordings') {
      if (retryable) {
        const { rows: [item] } = await pool.query(
          'SELECT actual_end_at FROM classes WHERE id = $1', [claimedJob.class_id],
        );
        const delay = nextRecordingCheckDelay(item?.actual_end_at);
        if (delay !== null) {
          await markMeetJobRetrying(claimedJob, error, delay);
          return;
        }
      }
      await pool.query(
        `UPDATE classes SET recording_status = CASE
           WHEN EXISTS (SELECT 1 FROM class_recordings WHERE class_id = $1 AND available) THEN 'available'
           ELSE $2 END, recording_checked_at = NOW() WHERE id = $1`,
        [claimedJob.class_id, error.noRecording ? 'not_found' : 'failed'],
      );
      await markMeetJobFailed(claimedJob, recordingFailureCode(error));
      return;
    }
    if (claimedJob.operation === 'sync_meet_sessions') {
      if (retryable) {
        const { rows: [item] } = await pool.query(
          'SELECT actual_end_at FROM classes WHERE id = $1', [claimedJob.class_id],
        );
        const delay = nextAttendanceCheckDelay(item?.actual_end_at);
        if (delay !== null) {
          await markMeetJobRetrying(claimedJob, error, delay);
          logTiming(claimedJob.operation, claimedJob.class_id, 'retry_scheduled', startedAt, {
            attempt: claimedJob.attempt_count,
            retryDelayMilliseconds: delay,
            reason: error.attendanceReadiness || error.code || error.name,
            googleStatus: error.status,
          });
          return 'retry_scheduled';
        }
      }
      await markMeetJobFailed(claimedJob, error);
      logTiming(claimedJob.operation, claimedJob.class_id, 'attendance_failed', startedAt, {
        attempt: claimedJob.attempt_count,
        reason: error.attendanceReadiness || error.code || error.name,
        googleStatus: error.status,
      });
      return 'attendance_failed';
    }
    const retryDelay = Math.min(
      5000 * 2 ** Math.max(claimedJob.attempt_count - 1, 0),
      MAX_RETRY_DELAY_MS,
    );

    if (claimedJob.operation === 'sync_calendar_event') {
      if (retryable && claimedJob.attempt_count < 3) {
        await markMeetJobRetrying(claimedJob, error, retryDelay);
        return;
      }
      await markCalendarSyncFailed(claimedJob);
      await markMeetJobFailed(claimedJob, error);
      return;
    }

    if (retryable && attemptsRemaining) {
      await markMeetJobRetrying(claimedJob, error, retryDelay);
      throw error;
    }

    await markMeetJobFailed(claimedJob, error);
    throw error;
  } finally {
    clearInterval(heartbeat);
  }
}

async function executeOperation(meetJob) {
  if (meetJob.operation === 'sync_calendar_event') return syncCalendarEvent(meetJob);
  const service = getService();

  switch (meetJob.operation) {
    case 'create_meet_space':
      return createMeetSpace(meetJob, service);
    case 'end_meet_space':
      return endMeetSpace(meetJob, service);
    case 'sync_meet_sessions':
      return syncMeetSessions(meetJob, service);
    case 'sync_recordings':
      return syncRecordings(meetJob, service);
    case 'cleanup_memberships':
      throw new Error(`Meet operation is not implemented in Phase 2: ${meetJob.operation}`);
    case 'calculate_attendance':
      throw new Error(`Meet operation is not implemented in Phase 2: ${meetJob.operation}`);
    default:
      throw new Error(`Unsupported Meet operation: ${meetJob.operation}`);
  }
}

async function createMeetSpace(meetJob, service) {
  const startedAt = Date.now();
  const classResult = await pool.query(
    `SELECT c.id, c.status, c.meet_space_name, c.meet_uri, c.facilitator_id,
            c.recording_auto_enabled, u.email AS facilitator_email
       FROM classes c
       JOIN users u ON u.id = c.facilitator_id
      WHERE c.id = $1`,
    [meetJob.class_id],
  );
  if (!classResult.rowCount) throw new Error(`Class ${meetJob.class_id} was not found`);

  const existing = classResult.rows[0];
  if (existing.meet_space_name && existing.meet_uri && existing.status === 'scheduled') {
    return existing;
  }

  const autoRecordingEnabled = existing.recording_auto_enabled !== false;
  let space = existing;
  if (!space.meet_space_name || !space.meet_uri) {
    const createStartedAt = Date.now();
    space = await service.createRecordingSpace(autoRecordingEnabled);
    logTiming('create_meet_space', meetJob.class_id, 'google_meet_create', createStartedAt);
    if (!space.name || !space.meetingUri) {
      throw new Error('Google Meet returned an incomplete space response');
    }

    const persistSpaceStartedAt = Date.now();
    const persistResult = await pool.query(
      `UPDATE classes
          SET meet_space_name = $2,
              meet_uri = $3,
              updated_at = NOW()
        WHERE id = $1
          AND status = 'creating'`,
      [meetJob.class_id, space.name, space.meetingUri],
    );
    logTiming('create_meet_space', meetJob.class_id, 'space_persist', persistSpaceStartedAt);
    if (!persistResult.rowCount) {
      throw new Error(
        `Class ${meetJob.class_id} changed state while Meet space was being created`,
      );
    }
  } else {
    space = { name: space.meet_space_name, meetingUri: space.meet_uri };
  }

  const recordingStartedAt = Date.now();
  await service.setAutoRecording(space, autoRecordingEnabled);
  logTiming('create_meet_space', meetJob.class_id, 'google_meet_recording_confirmed', recordingStartedAt, {
    autoRecordingEnabled,
  });

  const cohostStartedAt = Date.now();
  try {
    await service.addCohost(space.name, existing.facilitator_email);
    logTiming('create_meet_space', meetJob.class_id, 'google_meet_cohost', cohostStartedAt, {
      facilitatorEmail: existing.facilitator_email,
    });
  } catch (error) {
    console.error(JSON.stringify({
      component: 'meet-worker',
      operation: 'create_meet_space',
      classId: meetJob.class_id,
      stage: 'google_meet_cohost_failure',
      facilitatorEmail: existing.facilitator_email,
      error: error.message,
    }));
    // Automatic recording starts when an eligible host/co-host joins. Do not
    // publish this class as ready when the facilitator co-host setup failed.
    throw error;
  }

  const updateStartedAt = Date.now();
  const client = await pool.connect();
  let updateResult;
  try {
    await client.query('BEGIN');
    updateResult = await client.query(
      `UPDATE classes
        SET status = 'scheduled',
            recording_status = CASE WHEN $2 THEN 'scheduled' ELSE 'not_enabled' END,
            recording_auto_enabled = $2,
            calendar_sync_revision = 1,
            calendar_sync_status = 'pending',
            updated_at = NOW()
      WHERE id = $1
        AND status = 'creating'
      RETURNING id, calendar_sync_revision`,
      [meetJob.class_id, autoRecordingEnabled],
    );
    if (updateResult.rowCount) await queueCalendarSync(client, updateResult.rows[0]);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
  logTiming('create_meet_space', meetJob.class_id, 'class_persist', updateStartedAt);
  if (!updateResult.rowCount) {
    const current = await pool.query(
      'SELECT status, meet_space_name, meet_uri FROM classes WHERE id = $1',
      [meetJob.class_id],
    );
    const row = current.rows[0];
    if (row?.meet_space_name === space.name && row?.meet_uri === space.meetingUri) {
      return row;
    }
    throw new Error(
      `Class ${meetJob.class_id} changed state while Meet space was being created`,
    );
  }

  logTiming('create_meet_space', meetJob.class_id, 'total', startedAt);
  return space;
}

async function endMeetSpace(meetJob, service) {
  const startedAt = Date.now();
  const result = await pool.query(
    `SELECT status, meet_space_name, NOW() < scheduled_start_at AS before_start
       FROM classes WHERE id = $1`,
    [meetJob.class_id],
  );
  if (!result.rowCount) throw new Error(`Class ${meetJob.class_id} was not found`);
  if (!result.rows[0].meet_space_name) {
    throw new Error(`Class ${meetJob.class_id} has no Meet space`);
  }

  if (['ended', 'sync_pending', 'processing'].includes(result.rows[0].status)) {
    if (result.rows[0].status === 'sync_pending') {
      await ensureSessionSyncQueued(meetJob.class_id);
    }
    console.info(JSON.stringify({
      component: 'meet-worker',
      operation: 'end_meet_space',
      classId: meetJob.class_id,
      stage: 'skip_already_ended',
      status: result.rows[0].status,
    }));
    return;
  }
  if (result.rows[0].before_start) {
    throw new Error(`Class ${meetJob.class_id} cannot be ended before its scheduled start`);
  }

  try {
    const endConferenceStartedAt = Date.now();
    await service.endActiveConference(result.rows[0].meet_space_name);
    logTiming('end_meet_space', meetJob.class_id, 'google_meet_end_conference', endConferenceStartedAt);
  } catch (error) {
    const status = error?.status ?? error?.cause?.response?.status;
    const message = error?.message || '';
    const isNoActiveConference =
      status === 400 &&
      /FAILED_PRECONDITION|no active conference|active conference/i.test(message);
    if (!isNoActiveConference) throw error;
    console.info(
      `[meet-worker] No active conference for ${result.rows[0].meet_space_name}; continuing attendance sync.`,
    );
  }
  const restrictStartedAt = Date.now();
  await service.restrictSpace(result.rows[0].meet_space_name);
  logTiming('end_meet_space', meetJob.class_id, 'google_meet_restrict_space', restrictStartedAt);

  const updateStartedAt = Date.now();
  const endResult = await pool.query(
    `WITH closed AS (
       UPDATE classes
        SET actual_end_at = COALESCE(actual_end_at, NOW()),
            status = 'sync_pending',
            recording_status = CASE WHEN recording_status = 'scheduled'
              THEN 'processing' ELSE recording_status END,
            updated_at = NOW()
      WHERE id = $1
        AND status <> 'cancelled'
       RETURNING id, actual_end_at, recording_status
     ), recording_job AS (
       INSERT INTO meet_jobs (class_id, operation, idempotency_key, available_at)
       SELECT id, 'sync_recordings', 'class:' || id || ':sync-recordings',
              actual_end_at + INTERVAL '2 minutes'
         FROM closed WHERE recording_status = 'processing'
       ON CONFLICT (idempotency_key) DO NOTHING
     ) SELECT actual_end_at FROM closed`,
    [meetJob.class_id],
  );
  logTiming('end_meet_space', meetJob.class_id, 'class_persist', updateStartedAt);
  if (!endResult.rowCount) {
    throw new Error(`Class ${meetJob.class_id} cannot be closed from its current state`);
  }
  await enqueueSessionSync(meetJob.class_id);
  logTiming('end_meet_space', meetJob.class_id, 'total', startedAt);
}

async function syncMeetSessions(meetJob, service) {
  const startedAt = Date.now();
  const result = await pool.query(
    `SELECT id, meet_space_name, meet_uri, scheduled_start_at, actual_end_at,
            status, conference_record_name
       FROM classes
      WHERE id = $1`,
    [meetJob.class_id],
  );
  if (!result.rowCount) throw new Error(`Class ${meetJob.class_id} was not found`);
  const classRow = result.rows[0];
  if (classRow.status === 'ended') return;
  if (!classRow.meet_space_name || !classRow.meet_uri) {
    throw new Error(`Class ${meetJob.class_id} has no Meet space`);
  }

  const meetingCode = getMeetingCode(classRow.meet_uri);
  if (!meetingCode) {
    throw new Error(`Class ${meetJob.class_id} has no usable Meet code`);
  }

  const conferenceRecords = await service.listConferenceRecords({
    filter: `space.meeting_code = "${meetingCode}"`,
  });
  logTiming('sync_meet_sessions', meetJob.class_id, 'conference_records', startedAt, {
    count: conferenceRecords.length,
  });
  const overlappingRecords = listOverlappingConferenceRecords(conferenceRecords, classRow);
  if (!overlappingRecords.length) {
    const error = createConferenceNotReadyError(meetJob.class_id);
    throw attendanceNotReady('conference_record_pending', error.message);
  }
  const processingResult = await pool.query(
    `UPDATE classes SET status = 'processing', updated_at = NOW()
      WHERE id = $1 AND status IN ('sync_pending', 'failed', 'processing')`,
    [meetJob.class_id],
  );
  if (!processingResult.rowCount) {
    throw new Error(`Class ${meetJob.class_id} is no longer eligible for attendance synchronization`);
  }
  const primary = selectConferenceRecord(overlappingRecords, classRow) ??
    selectConferenceRecord(overlappingRecords, { ...classRow, conference_record_name: null });
  if (!classRow.conference_record_name) {
    await pool.query(
      `UPDATE classes SET conference_record_name = COALESCE(conference_record_name, $2), updated_at = NOW()
         WHERE id = $1`,
      [meetJob.class_id, primary.name],
    );
  }
  const participantSessionStartedAt = Date.now();
  let emptyConferences = 0;
  const populatedConferences = [];
  for (const record of overlappingRecords) {
    const participants = await service.listParticipants(record.name);
    if (!participants.length) {
      emptyConferences++;
      continue;
    }
    const sessionsByParticipant = await mapWithConcurrency(participants, PARTICIPANT_SESSION_CONCURRENCY, async (participant) => {
      const sessions = await service.listParticipantSessions(participant.name);
      return { participant, sessions };
    });
    if (sessionsByParticipant.some(({ sessions }) => !sessions.some((session) => session.startTime))) {
      throw attendanceNotReady('participant_sessions_pending', 'Google Meet has not returned all participant sessions yet');
    }
    await mapWithConcurrency(sessionsByParticipant, PARTICIPANT_SESSION_CONCURRENCY, ({ participant, sessions }) =>
      saveMeetSessions(meetJob.class_id, record, participant, sessions));
    populatedConferences.push(record);
  }
  if (!populatedConferences.length) {
    throw attendanceNotReady('participants_pending', 'Google Meet has not returned any participants yet');
  }
  if (
    classRow.conference_record_name &&
    !populatedConferences.some((record) => record.name === classRow.conference_record_name)
  ) {
    const bestPopulated = selectConferenceRecord(populatedConferences, {
      ...classRow,
      conference_record_name: null,
    });
    if (bestPopulated?.name) {
      await pool.query(
        `UPDATE classes SET conference_record_name = $2, updated_at = NOW()
           WHERE id = $1`,
        [meetJob.class_id, bestPopulated.name],
      );
    }
  }
  logTiming('sync_meet_sessions', meetJob.class_id, 'participant_sessions', participantSessionStartedAt, {
    concurrency: PARTICIPANT_SESSION_CONCURRENCY,
    conferences: overlappingRecords.length,
    emptySecondaryConferences: emptyConferences,
  });
  await calculateAttendance(meetJob.class_id);
  logTiming('sync_meet_sessions', meetJob.class_id, 'attendance_calculated', startedAt);
  await pool.query(
    `UPDATE classes SET status = 'ended', updated_at = NOW()
      WHERE id = $1 AND status = 'processing'`,
    [meetJob.class_id],
  );
  logTiming('sync_meet_sessions', meetJob.class_id, 'total', startedAt);
}

function attendanceNotReady(reason, message) {
  const error = new GoogleMeetError(message, { retryable: true });
  error.attendanceReadiness = reason;
  return error;
}

function getParticipantDisplayName(participant) {
  return participant.signedinUser?.displayName ||
    participant.anonymousUser?.displayName ||
    participant.phoneUser?.displayName ||
    null;
}

async function saveMeetSessions(classId, conferenceRecord, participant, sessions) {
  const validSessions = sessions.filter((session) => session.startTime);
  if (!validSessions.length) return;
  const meetUserId = normalizeMeetUserId(participant.signedinUser?.user);
  const participantType = meetUserId
    ? 'signed_in'
    : participant.anonymousUser
      ? 'anonymous'
      : participant.phoneUser
        ? 'phone'
        : 'unknown';
  const matched = meetUserId
    ? await pool.query(
        `SELECT cst.student_id
           FROM class_students cst
           JOIN student_google_identities sgi
             ON sgi.student_id = cst.student_id
            AND sgi.meet_user_id = $2
            AND sgi.status = 'verified'
          WHERE cst.class_id = $1
            AND cst.roster_status = 'eligible'
          LIMIT 1`,
        [classId, meetUserId],
      )
    : { rows: [] };
  const values = [];
  const placeholders = [];
  for (const session of validSessions) {
    const joinedAt = new Date(session.startTime);
    const endTime = session.endTime || conferenceRecord.endTime || conferenceRecord.end_time;
    const leftAt = endTime ? new Date(endTime) : null;
    if (Number.isNaN(joinedAt.getTime()) || (leftAt && Number.isNaN(leftAt.getTime()))) {
      throw new Error(`Invalid participant session timestamps for ${session.name}`);
    }
    const offset = values.length;
    placeholders.push(
      `($${offset + 1}, $${offset + 2}, $${offset + 3}, $${offset + 4}, $${offset + 5}, ` +
      `$${offset + 6}, $${offset + 7}, $${offset + 8}, $${offset + 9}, NOW())`,
    );
    values.push(
      classId,
      conferenceRecord.name || null,
      getParticipantDisplayName(participant),
      session.name,
      meetUserId,
      matched.rows[0]?.student_id || null,
      participantType,
      joinedAt,
      leftAt,
    );
  }

  await pool.query(
    `INSERT INTO meet_sessions
       (class_id, conference_record_name, participant_name,
        participant_session_name, meet_user_id, matched_student_id,
        participant_type, joined_at, left_at, synced_at)
     VALUES ${placeholders.join(', ')}
     ON CONFLICT (class_id, participant_session_name)
     DO UPDATE SET
       conference_record_name = EXCLUDED.conference_record_name,
       participant_name = EXCLUDED.participant_name,
       meet_user_id = EXCLUDED.meet_user_id,
       matched_student_id = EXCLUDED.matched_student_id,
       participant_type = EXCLUDED.participant_type,
       joined_at = EXCLUDED.joined_at,
       left_at = EXCLUDED.left_at,
       synced_at = NOW()`,
    values,
  );
}

async function enqueueSessionSync(classId) {
  const syncJob = await createMeetJob({
    classId,
    operation: 'sync_meet_sessions',
    idempotencyKey: `class:${classId}:sync-meet-sessions`,
    availableAt: new Date(Date.now() + ATTENDANCE_INITIAL_CHECK_INTERVAL_MS),
  });
  await enqueueMeetJob(syncJob, { delay: ATTENDANCE_INITIAL_CHECK_INTERVAL_MS });
}

async function ensureSessionSyncQueued(classId) {
  const idempotencyKey = `class:${classId}:sync-meet-sessions`;
  const existing = await pool.query(
    `SELECT state
       FROM meet_jobs
      WHERE idempotency_key = $1`,
    [idempotencyKey],
  );
  const state = existing.rows[0]?.state;
  if (state && ['pending', 'retrying', 'running', 'succeeded'].includes(state)) {
    return;
  }
  await enqueueSessionSync(classId);
}

async function calculateAttendance(classId) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const classResult = await client.query(
      `SELECT scheduled_start_at, planned_end_at, actual_end_at,
              grace_period_minutes, attendance_threshold_percent
         FROM classes WHERE id = $1 FOR UPDATE`,
      [classId],
    );
    if (!classResult.rowCount || !classResult.rows[0].actual_end_at) {
      throw new Error(`Class ${classId} has no actual end time for attendance calculation`);
    }
    const [roster, sessions] = await Promise.all([
      client.query(
        `SELECT student_id FROM class_students
          WHERE class_id = $1 AND roster_status = 'eligible'`,
        [classId],
      ),
      client.query(
        `SELECT matched_student_id, joined_at, left_at
           FROM meet_sessions
          WHERE class_id = $1 AND matched_student_id IS NOT NULL
          ORDER BY matched_student_id, joined_at`,
        [classId],
      ),
    ]);
    const metrics = calculateAttendanceMetrics(classResult.rows[0], roster.rows, sessions.rows);
    const studentIds = metrics.map((metric) => metric.studentId);
    const minutesValues = metrics.map((metric) => metric.attendedMinutes);
    const percentageValues = metrics.map((metric) => metric.attendancePercentage);
    const statusValues = metrics.map((metric) => metric.attendanceStatus);
    if (studentIds.length) {
      await client.query(
        `INSERT INTO attendance
           (class_id, student_id, attended_minutes, attendance_percentage,
            attendance_status, calculated_at, updated_at)
         SELECT $1, student_id, attended_minutes, attendance_percentage,
                attendance_status, NOW(), NOW()
           FROM unnest(
             $2::uuid[], $3::numeric[], $4::numeric[], $5::text[]
           ) AS values(student_id, attended_minutes, attendance_percentage, attendance_status)
         ON CONFLICT (class_id, student_id)
         DO UPDATE SET attended_minutes = EXCLUDED.attended_minutes,
                       attendance_percentage = EXCLUDED.attendance_percentage,
                       attendance_status = EXCLUDED.attendance_status,
                       calculated_at = NOW(), updated_at = NOW()`,
        [classId, studentIds, minutesValues, percentageValues, statusValues],
      );
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

function isTransientInfrastructureError(error) {
  return [
    'ECONNRESET',
    'ECONNREFUSED',
    'ETIMEDOUT',
    'EAI_AGAIN',
    '57P01',
    '55P03',
    '40001',
  ].includes(error?.code);
}

async function recoverDueMeetJobs() {
  try {
    const jobs = await getDueMeetJobs();
    for (const meetJob of jobs) {
      try {
        await enqueueMeetJob(meetJob);
      } catch (error) {
        console.error(
          `[meet-worker] failed to recover meet job=${meetJob.id}: ${error.message}`,
        );
      }
    }
  } catch (error) {
    console.error(`[meet-worker] failed to scan due Meet jobs: ${error.message}`);
  }
}

function startMeetWorker() {
  const worker = new Worker(MEET_QUEUE_NAME, processMeetJob, {
    connection: redisConnection,
    concurrency: WORKER_CONCURRENCY,
  });
  const recoveryInterval = setInterval(recoverDueMeetJobs, 10 * 1000);
  recoverDueMeetJobs();
  let accessReconciliation;
  let accessInitialized = false;
  let nextInitialization = 0;
  function sweepRecordingAccess() {
    if (accessReconciliation || Date.now() < nextInitialization) return;
    accessReconciliation = (async () => {
      if (!accessInitialized) {
        try {
          await initializeRecordingAccess(getService);
          accessInitialized = true;
        } catch (error) {
          nextInitialization = Date.now() + 60_000;
          console.error('[recording-access] startup validation failed', error.message);
          return;
        }
      }
      await reconcileDueRecordingAccess(getService);
    })()
      .catch((error) => console.error('[recording-access] sweep failed', error.code || error.name))
      .finally(() => { accessReconciliation = null; });
  }
  const accessInterval = setInterval(sweepRecordingAccess, 10 * 1000);
  sweepRecordingAccess();

  worker.on('completed', (job, outcome) => {
    console.log(`[meet-worker] ${outcome || 'completed'} job=${job.id} operation=${job.name}`);
  });

  worker.on('failed', (job, error) => {
    console.error(
      `[meet-worker] failed job=${job?.id || 'unknown'} operation=${job?.name || 'unknown'}: ${error.message}`,
    );
  });

  worker.on('error', (error) => {
    console.error(`[meet-worker] worker error: ${error.message}`);
  });

  let shuttingDown = false;
  async function shutdown() {
    if (shuttingDown) return;
    shuttingDown = true;
    clearInterval(recoveryInterval);
    clearInterval(accessInterval);
    try {
      await worker.close();
      await accessReconciliation;
      await redisConnection.quit();
      await pool.end();
      process.exit(0);
    } catch (error) {
      console.error(`[meet-worker] shutdown failed: ${error.message}`);
      process.exit(1);
    }
  }
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  console.log(
    `[meet-worker] listening on ${MEET_QUEUE_NAME} with concurrency=${WORKER_CONCURRENCY}`,
  );
}

startMeetWorker();

module.exports = { syncMeetSessions, endMeetSpace };

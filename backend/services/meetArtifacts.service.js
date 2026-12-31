const pool = require('../config/pg');
const { getFile } = require('./googleDrive.service');
const { GoogleMeetError } = require('./googleMeet.service');

const RECORDING_CHECK_INTERVAL_MS = 10 * 60 * 1000;
const RECORDING_CHECK_WINDOW_MS = 3 * 60 * 60 * 1000;

function nextRecordingCheckDelay(actualEndAt, now = Date.now()) {
  if (!actualEndAt) return null;
  const elapsed = now - new Date(actualEndAt).getTime();
  if (!Number.isFinite(elapsed) || elapsed < 0 || elapsed >= RECORDING_CHECK_WINDOW_MS) return null;
  const nextSlot = (Math.floor(elapsed / RECORDING_CHECK_INTERVAL_MS) + 1) *
    RECORDING_CHECK_INTERVAL_MS;
  return nextSlot - elapsed;
}

async function syncRecordings(meetJob, service) {
  const id = meetJob.class_id;
  const { rows: [item] } = await pool.query('SELECT * FROM classes WHERE id = $1', [id]);
  if (!item?.actual_end_at || item.status === 'cancelled') return;
  await pool.query('UPDATE classes SET recording_checked_at = NOW() WHERE id = $1', [id]);
  const code = getMeetingCode(item.meet_uri);
  if (!code || !/^[a-z-]+$/i.test(code)) throw new GoogleMeetError('Invalid Meet code');
  const records = await service.listConferenceRecords({ filter: `space.meeting_code = "${code}"` });
  const conferences = listOverlappingConferenceRecords(records, item);
  if (!item.conference_record_name && conferences.length) {
    const primary = selectConferenceRecord(conferences, item);
    await pool.query(
      `UPDATE classes SET conference_record_name = COALESCE(conference_record_name, $2)
         WHERE id = $1`, [id, primary.name],
    );
  }

  const recordings = [];
  let pending = false;
  let syncError;
  for (const { name: conference } of conferences) {
    try {
      const clips = await service.listRecordings(conference);
      pending ||= clips.length === 0;
      for (const recording of clips) recordings.push({ conference, recording });
    } catch (error) {
      if (!syncError || error.retryable) syncError = error;
    }
  }

  if (!recordings.length) {
    if (syncError) throw syncError;
    const error = new GoogleMeetError('No Meet recording found yet', { retryable: true });
    error.noRecording = true;
    throw error;
  }

  for (const { conference, recording } of recordings) {
    const file = recording.driveDestination?.file;
    const ready = recording.state === 'FILE_GENERATED' && Boolean(file);
    let metadata = null;
    if (ready) {
      try {
        metadata = (await getFile(service, file)).data;
        if (metadata.trashed || metadata.capabilities?.canDownload !== true ||
          !metadata.mimeType?.startsWith('video/')) {
          throw new GoogleMeetError('The Drive recording cannot be played');
        }
      } catch (error) {
        if (!syncError || error.retryable) syncError = error;
        continue;
      }
    }
    await pool.query(
      `INSERT INTO class_recordings (class_id, conference_record_name, meet_recording_name,
         google_state, drive_file_id, mime_type, size_bytes, started_at, ended_at, available)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
       ON CONFLICT (meet_recording_name) DO UPDATE SET google_state = EXCLUDED.google_state,
         drive_file_id = EXCLUDED.drive_file_id, mime_type = EXCLUDED.mime_type,
         size_bytes = EXCLUDED.size_bytes, ended_at = EXCLUDED.ended_at, available = EXCLUDED.available,
         drive_access_check_at = NOW()
       WHERE class_recordings.class_id = EXCLUDED.class_id`,
      [id, conference, recording.name, recording.state, file, metadata?.mimeType,
        metadata?.size, recording.startTime, recording.endTime, ready],
    );
    pending ||= !ready;
  }
  await pool.query(
    `UPDATE classes SET recording_status = 'available'
      WHERE id = $1 AND status <> 'cancelled' AND recording_status <> 'available'
        AND EXISTS (SELECT 1 FROM class_recordings WHERE class_id = $1 AND available)`,
    [id],
  );
  if (syncError?.retryable) throw syncError;
  if (pending) throw new GoogleMeetError('Meet is still generating clips', { retryable: true });
  if (syncError) throw syncError;
}

function overlappingConferences(records, classRow) {
  const scheduledStart = new Date(classRow.scheduled_start_at).getTime();
  const actualEnd = new Date(classRow.actual_end_at || Date.now()).getTime();
  return records
    .map((record) => {
      const start = new Date(record.startTime || record.start_time || 0).getTime();
      const end = new Date(record.endTime || record.end_time || classRow.actual_end_at || 0).getTime();
      if (!record.name || !Number.isFinite(start) || !Number.isFinite(end) ||
          Math.min(end, actualEnd) <= Math.max(start, scheduledStart)) {
        return null;
      }
      const overlapStart = Math.max(start, scheduledStart);
      const overlapEnd = Math.min(end, actualEnd);
      return {
        record,
        overlap: Math.max(overlapEnd - overlapStart, 0),
        startsAtOrAfterScheduled: start >= scheduledStart,
      };
    })
    .filter(Boolean);
}

function selectConferenceRecord(records, classRow) {
  if (classRow.conference_record_name) {
    return records.find((record) => record.name === classRow.conference_record_name) || null;
  }
  const candidates = overlappingConferences(records, classRow);
  return candidates
    .sort((left, right) =>
      right.overlap - left.overlap ||
      Number(right.startsAtOrAfterScheduled) - Number(left.startsAtOrAfterScheduled),
    )[0]?.record || null;
}

function getMeetingCode(meetingUri) {
  try {
    const url = new URL(meetingUri);
    return url.hostname === 'meet.google.com'
      ? url.pathname.replace(/^\/+/, '').split('/')[0]
      : null;
  } catch {
    return null;
  }
}

function listOverlappingConferenceRecords(records, classRow) {
  return overlappingConferences(records, classRow).map(({ record }) => record);
}

module.exports = {
  syncRecordings, nextRecordingCheckDelay, selectConferenceRecord,
  listOverlappingConferenceRecords, getMeetingCode,
};

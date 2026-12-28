const DEFAULT_LEASE_SECONDS = 60;

/**
 * Claims due outbox events using a short transaction with FOR UPDATE SKIP LOCKED,
 * commits the processing lease, executes the enqueue/handler outside the TX,
 * and marks the event dispatched (or schedules retry / dead_letter on failure).
 */
async function processOutboxBatch(pool, enqueueFn, options = {}) {
  const { batchSize = 20, leaseSeconds = DEFAULT_LEASE_SECONDS } = options;

  // 1. Recover expired leases from crashed workers
  await pool.query(
    `UPDATE task_outbox_events
        SET status = 'failed',
            last_error = COALESCE(last_error, 'Processing lease expired')
      WHERE status = 'processing'
        AND lease_expires_at IS NOT NULL
        AND lease_expires_at < clock_timestamp()`
  );

  // 2. Claim due events in a short transaction
  const client = await pool.connect();
  let claimed = [];
  try {
    await client.query('BEGIN');
    const { rows } = await client.query(
      `SELECT id, task_id, event_key, event_type, run_at, payload, attempts, max_attempts
         FROM task_outbox_events
        WHERE status IN ('pending', 'failed')
          AND COALESCE(next_retry_at, run_at) <= clock_timestamp()
        ORDER BY COALESCE(next_retry_at, run_at) ASC
        LIMIT $1
        FOR UPDATE SKIP LOCKED`,
      [batchSize]
    );

    if (rows.length > 0) {
      const ids = rows.map((r) => r.id);
      await client.query(
        `UPDATE task_outbox_events
            SET status = 'processing',
                claimed_at = clock_timestamp(),
                lease_expires_at = clock_timestamp() + make_interval(secs => $2)
          WHERE id = ANY($1::uuid[])`,
        [ids, leaseSeconds]
      );
      claimed = rows;
    }
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }

  // 3. Enqueue / dispatch outside DB transaction, then finalize each row
  let dispatched = 0;
  let failed = 0;
  for (const evt of claimed) {
    try {
      await enqueueFn({
        jobId: `outbox:${evt.event_key}`,
        eventKey: evt.event_key,
        eventType: evt.event_type,
        taskId: evt.task_id,
        runAt: evt.run_at,
        payload: evt.payload,
      });

      await pool.query(
        `UPDATE task_outbox_events
            SET status = 'dispatched',
                dispatched_at = clock_timestamp(),
                lease_expires_at = NULL
          WHERE id = $1`,
        [evt.id]
      );
      dispatched++;
    } catch (err) {
      const nextAttempts = Number(evt.attempts || 0) + 1;
      const exhausted = nextAttempts >= Number(evt.max_attempts || 5);
      const backoffSeconds = Math.min(3600, Math.pow(2, nextAttempts) * 15);
      await pool.query(
        `UPDATE task_outbox_events
            SET status = $2,
                attempts = $3,
                next_retry_at = CASE WHEN $2 = 'dead_letter' THEN NULL ELSE clock_timestamp() + make_interval(secs => $4) END,
                lease_expires_at = NULL,
                last_error = $5
          WHERE id = $1`,
        [evt.id, exhausted ? 'dead_letter' : 'failed', nextAttempts, backoffSeconds, String(err.message || err).slice(0, 500)]
      );
      failed++;
    }
  }

  return { claimed: claimed.length, dispatched, failed };
}

/**
 * Durable worker-side idempotency handler for scheduled task transitions.
 * Checks authoritative PostgreSQL state before applying any status change.
 */
async function executeScheduledTaskEvent(pool, event) {
  const { taskId, eventType } = event;
  if (!taskId || !eventType) return { skipped: true };

  if (eventType === 'activate_task') {
    const { rowCount } = await pool.query(
      `UPDATE batch_tasks
          SET status = 'live', updated_at = clock_timestamp()
        WHERE id = $1
          AND status = 'scheduled'
          AND is_deleted = false
          AND (start_at IS NULL OR start_at <= clock_timestamp())`,
      [taskId]
    );
    return { updated: rowCount > 0 };
  }

  if (eventType === 'close_task') {
    const { rowCount } = await pool.query(
      `UPDATE batch_tasks
          SET status = 'closed', updated_at = clock_timestamp()
        WHERE id = $1
          AND status IN ('live', 'scheduled', 'paused')
          AND is_deleted = false
          AND end_at IS NOT NULL
          AND end_at <= clock_timestamp()`,
      [taskId]
    );
    return { updated: rowCount > 0 };
  }

  return { skipped: true };
}

module.exports = {
  processOutboxBatch,
  executeScheduledTaskEvent,
};

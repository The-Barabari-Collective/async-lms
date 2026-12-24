const crypto = require('crypto');

function createHttpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

function shuffleArray(arr) {
  const copy = [...arr];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

/**
 * Adds MCQ questions to a Quiz task definition.
 */
async function addQuizQuestions(pool, taskId, questions = [], { replace = false } = {}) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    if (replace) {
      const { rows: attempts } = await client.query(
        `SELECT 1 FROM task_quiz_attempts a
           JOIN task_quiz_sessions s ON s.id = a.session_id
          WHERE s.task_id = $1 LIMIT 1`,
        [taskId]
      );
      if (attempts.length > 0) {
        throw createHttpError(409, 'Cannot replace quiz questions after students have started attempts');
      }
      await client.query('DELETE FROM task_quiz_session_participants WHERE task_id = $1', [taskId]);
      await client.query('DELETE FROM task_quiz_session_answer_keys WHERE session_id IN (SELECT id FROM task_quiz_sessions WHERE task_id = $1)', [taskId]);
      await client.query('DELETE FROM task_quiz_session_questions WHERE task_id = $1', [taskId]);
      await client.query('DELETE FROM task_quiz_sessions WHERE task_id = $1', [taskId]);
      await client.query('DELETE FROM task_quiz_questions WHERE task_id = $1', [taskId]);
    }
    const inserted = [];
    for (let i = 0; i < questions.length; i++) {
      const q = questions[i];
      const { rows: [row] } = await client.query(
        `INSERT INTO task_quiz_questions (task_id, question_text, options_json, correct_option_id, marks, order_index)
         VALUES ($1, $2, $3::jsonb, $4, $5, $6) RETURNING id, task_id, question_text, marks, order_index`,
        [taskId, q.question_text, JSON.stringify(q.options || []), String(q.correct_option_id), Number(q.marks) || 1, q.order_index ?? i]
      );
      inserted.push(row);
    }
    await client.query('COMMIT');
    return inserted;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Starts a classroom quiz session, snapshotting student-visible questions into
 * task_quiz_session_questions (WITHOUT correct_option_id) and server-only answer keys
 * into task_quiz_session_answer_keys, and enrolling eligible participants.
 */
async function startQuizSession(pool, taskId, { college_id, grad_year = null, section_label = null, started_at = null, ends_at = null, duration_minutes = 20 }) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const { rows: questions } = await client.query(
      'SELECT * FROM task_quiz_questions WHERE task_id = $1 ORDER BY order_index ASC',
      [taskId]
    );
    if (questions.length === 0) throw createHttpError(400, 'Quiz has no questions');

    const { rows: [session] } = await client.query(
      `INSERT INTO task_quiz_sessions (task_id, college_id, grad_year, section_label, started_at, ends_at, status)
       VALUES (
         $1, $2, $3, $4,
         COALESCE($5::timestamptz, clock_timestamp()),
         COALESCE($6::timestamptz, COALESCE($5::timestamptz, clock_timestamp()) + make_interval(mins => $7)),
         CASE WHEN $5::timestamptz IS NOT NULL AND $5::timestamptz > clock_timestamp() THEN 'scheduled' ELSE 'live' END
       )
       RETURNING *`,
      [taskId, college_id, grad_year, section_label, started_at, ends_at, Math.max(1, Number(duration_minutes) || 20)]
    );

    const answerKey = {};
    for (const q of questions) {
      const studentSnapshot = {
        id: q.id,
        question_text: q.question_text,
        options: q.options_json,
        marks: Number(q.marks),
      };
      await client.query(
        `INSERT INTO task_quiz_session_questions (session_id, task_id, question_id, question_snapshot_json, marks, order_index)
         VALUES ($1, $2, $3, $4::jsonb, $5, $6)`,
        [session.id, taskId, q.id, JSON.stringify(studentSnapshot), q.marks, q.order_index]
      );
      answerKey[q.id] = { correct_option_id: q.correct_option_id, marks: Number(q.marks) };
    }

    await client.query(
      'INSERT INTO task_quiz_session_answer_keys (session_id, answer_key_json) VALUES ($1, $2::jsonb)',
      [session.id, JSON.stringify(answerKey)]
    );

    await client.query(
      `INSERT INTO task_quiz_session_participants (session_id, task_id, student_id, eligibility_status)
       SELECT $1, $2, tp.student_id, 'eligible'
         FROM task_participants tp
        WHERE tp.task_id = $2
          AND tp.eligibility_status = 'eligible'
          AND tp.college_id = $3
          AND ($4::text IS NULL OR tp.grad_year = $4)
       ON CONFLICT (session_id, student_id) DO NOTHING`,
      [session.id, taskId, college_id, grad_year]
    );

    await client.query('COMMIT');
    return session;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Ensures a quiz task has a session per target (college_id, grad_year) cohort.
 * Safe to call repeatedly (skips cohorts that already have an active session).
 */
async function ensureQuizSessionsForTask(pool, taskId) {
  const { rows: [task] } = await pool.query(
    'SELECT id, task_type, start_at, end_at, attempt_duration_minutes FROM batch_tasks WHERE id = $1 AND is_deleted = false',
    [taskId]
  );
  if (!task || task.task_type !== 'quiz') return [];

  const { rows: qCountRow } = await pool.query(
    'SELECT COUNT(*)::int AS cnt FROM task_quiz_questions WHERE task_id = $1',
    [taskId]
  );
  if (!qCountRow[0]?.cnt) return [];

  const { rows: existingAny } = await pool.query(
    `SELECT id FROM task_quiz_sessions
      WHERE task_id = $1
        AND (started_at IS DISTINCT FROM $2::timestamptz OR ends_at IS DISTINCT FROM $3::timestamptz)
      LIMIT 1`,
    [taskId, task.start_at, task.end_at]
  );
  if (existingAny.length > 0) {
    await pool.query(
      `UPDATE task_quiz_sessions
          SET started_at = COALESCE($2::timestamptz, started_at),
              ends_at = COALESCE($3::timestamptz, ends_at),
              status = CASE
                WHEN $2::timestamptz IS NOT NULL AND $2::timestamptz > clock_timestamp() THEN 'scheduled'
                WHEN $3::timestamptz IS NOT NULL AND $3::timestamptz < clock_timestamp() THEN 'closed'
                ELSE 'live'
              END
        WHERE task_id = $1`,
      [taskId, task.start_at, task.end_at]
    );
    if (task.end_at) {
      await pool.query(
        `UPDATE task_quiz_attempts
            SET ends_at = $2::timestamptz
          WHERE session_id IN (SELECT id FROM task_quiz_sessions WHERE task_id = $1)
            AND status = 'in_progress'`,
        [taskId, task.end_at]
      );
    }
  }

  const { rows: cohorts } = await pool.query(
    `SELECT DISTINCT college_id, grad_year
       FROM task_participants
      WHERE task_id = $1 AND eligibility_status = 'eligible'`,
    [taskId]
  );

  const created = [];
  for (const c of cohorts) {
    const { rows: existing } = await pool.query(
      `SELECT id FROM task_quiz_sessions
        WHERE task_id = $1
          AND college_id IS NOT DISTINCT FROM $2
          AND grad_year IS NOT DISTINCT FROM $3
        LIMIT 1`,
      [taskId, c.college_id, c.grad_year]
    );
    if (existing.length > 0) continue;

    const sess = await startQuizSession(pool, taskId, {
      college_id: c.college_id,
      grad_year: c.grad_year,
      started_at: task.start_at,
      ends_at: task.end_at,
      duration_minutes: task.attempt_duration_minutes || 45,
    });
    created.push(sess);
  }
  return created;
}

function buildQuizReview(sessionQuestions, answerKey, answersList) {
  const ansMap = new Map((answersList || []).map((a) => [a.question_id, a.selected_option_id]));
  let totalScore = 0;
  let maxScore = 0;
  const review = [];
  for (const row of sessionQuestions) {
    const snap = row.question_snapshot_json || {};
    const qid = row.question_id || snap.id;
    const k = answerKey?.[qid];
    const qMax = Number(k?.marks ?? snap.marks ?? row.marks ?? 1);
    const selectedOptionId = ansMap.get(qid) || null;
    const correctOptionId = k?.correct_option_id || null;
    const isCorrect = Boolean(correctOptionId && selectedOptionId === correctOptionId);
    const awarded = isCorrect ? qMax : 0;
    totalScore += awarded;
    maxScore += qMax;
    review.push({
      question_id: qid,
      question_text: snap.question_text || '',
      options: Array.isArray(snap.options) ? snap.options : [],
      selected_option_id: selectedOptionId,
      correct_option_id: correctOptionId,
      is_correct: isCorrect,
      marks_awarded: awarded,
      max_marks: qMax,
    });
  }
  return { totalScore, maxScore, review };
}

/**
 * Joins or resumes a refresh-safe quiz attempt. Never exposes correct_option_id.
 */
async function joinOrResumeQuizAttempt(pool, sessionId, studentId) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const { rows: [part] } = await client.query(
      `SELECT p.*, s.status AS session_status, s.started_at AS session_started_at, s.ends_at AS session_ends_at,
              (s.started_at IS NULL OR clock_timestamp() >= s.started_at) AS within_start,
              (s.ends_at IS NULL OR clock_timestamp() <= s.ends_at) AS within_end
         FROM task_quiz_session_participants p
         JOIN task_quiz_sessions s ON s.id = p.session_id
        WHERE p.session_id = $1 AND p.student_id = $2 AND p.eligibility_status = 'eligible'
        FOR UPDATE OF p`,
      [sessionId, studentId]
    );
    if (!part) throw createHttpError(403, 'You are not registered for this quiz session');

    const { rows: existing } = await client.query(
      'SELECT * FROM task_quiz_attempts WHERE session_id = $1 AND student_id = $2',
      [sessionId, studentId]
    );
    const hasCompletedAttempt = Boolean(existing[0] && existing[0].status !== 'in_progress');

    if (!hasCompletedAttempt) {
      if (!['live', 'scheduled'].includes(part.session_status)) throw createHttpError(403, 'Quiz session is not active');
      if (!part.within_start) throw createHttpError(403, 'Quiz has not started yet');
      if (!part.within_end) throw createHttpError(403, 'Quiz window has ended');
    }

    const { rows: sessionQuestions } = await client.query(
      `SELECT question_id, question_snapshot_json, marks, order_index
         FROM task_quiz_session_questions
        WHERE session_id = $1
        ORDER BY order_index ASC`,
      [sessionId]
    );

    let attempt = existing[0];
    if (!attempt) {
      const qOrder = shuffleArray(sessionQuestions.map((q) => q.question_id));
      const optOrders = {};
      for (const q of sessionQuestions) {
        const opts = Array.isArray(q.question_snapshot_json?.options) ? q.question_snapshot_json.options : [];
        optOrders[q.question_id] = shuffleArray(opts.map((o) => o.id));
      }

      const { rows: [created] } = await client.query(
        `INSERT INTO task_quiz_attempts (session_id, student_id, question_order_json, option_orders_json, started_at, ends_at, status)
         VALUES ($1, $2, $3::jsonb, $4::jsonb, clock_timestamp(), $5, 'in_progress')
         RETURNING *`,
        [sessionId, studentId, JSON.stringify(qOrder), JSON.stringify(optOrders), part.session_ends_at]
      );
      attempt = created;

      await client.query(
        `UPDATE task_quiz_session_participants
            SET join_status = 'joined', joined_at = clock_timestamp(), attempt_status = 'in_progress'
          WHERE session_id = $1 AND student_id = $2`,
        [sessionId, studentId]
      );
    }

    const { rows: savedAnswers } = await client.query(
      'SELECT question_id, selected_option_id FROM task_quiz_attempt_answers WHERE attempt_id = $1',
      [attempt.id]
    );

    let reviewData = null;
    if (attempt.status !== 'in_progress') {
      const { rows: [keyRow] } = await client.query(
        'SELECT answer_key_json FROM task_quiz_session_answer_keys WHERE session_id = $1',
        [sessionId]
      );
      reviewData = buildQuizReview(sessionQuestions, keyRow?.answer_key_json || {}, savedAnswers);
    }

    await client.query('COMMIT');
    return {
      attempt: {
        id: attempt.id,
        session_id: attempt.session_id,
        question_order: attempt.question_order_json,
        option_orders: attempt.option_orders_json,
        started_at: attempt.started_at,
        ends_at: attempt.ends_at,
        status: attempt.status,
        score: attempt.score,
      },
      questions: sessionQuestions.map((q) => q.question_snapshot_json),
      saved_answers: savedAnswers,
      ...(reviewData ? { max_score: reviewData.maxScore, review: reviewData.review } : {}),
    };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Auto-saves an answer inside an active, non-expired quiz attempt.
 */
async function saveQuizAnswer(pool, sessionId, studentId, { question_id, selected_option_id }) {
  const { rows: [attempt] } = await pool.query(
    `SELECT id, status, ends_at, (clock_timestamp() <= ends_at) AS within_time
       FROM task_quiz_attempts
      WHERE session_id = $1 AND student_id = $2`,
    [sessionId, studentId]
  );
  if (!attempt) throw createHttpError(404, 'Quiz attempt not found');
  if (attempt.status !== 'in_progress' || !attempt.within_time) {
    throw createHttpError(403, 'Quiz attempt is already closed');
  }

  await pool.query(
    `INSERT INTO task_quiz_attempt_answers (attempt_id, session_id, question_id, selected_option_id, saved_at)
     VALUES ($1, $2, $3, $4, clock_timestamp())
     ON CONFLICT (attempt_id, question_id) DO UPDATE
       SET selected_option_id = EXCLUDED.selected_option_id,
           saved_at = clock_timestamp()`,
    [attempt.id, sessionId, question_id, selected_option_id]
  );
  return { saved: true, question_id };
}

/**
 * Submits and auto-grades a quiz attempt against task_quiz_session_answer_keys.
 */
async function submitAndGradeQuizAttempt(pool, sessionId, studentId, { autoSubmitted = false } = {}) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const { rows: [attempt] } = await client.query(
      'SELECT * FROM task_quiz_attempts WHERE session_id = $1 AND student_id = $2 FOR UPDATE',
      [sessionId, studentId]
    );
    if (!attempt) throw createHttpError(404, 'Quiz attempt not found');

    const { rows: sessionInfo } = await client.query(
      'SELECT task_id FROM task_quiz_sessions WHERE id = $1',
      [sessionId]
    );
    const taskId = sessionInfo[0]?.task_id;

    const { rows: sessionQuestions } = await client.query(
      `SELECT question_id, question_snapshot_json, marks, order_index
         FROM task_quiz_session_questions
        WHERE session_id = $1
        ORDER BY order_index ASC`,
      [sessionId]
    );
    const { rows: [keyRow] } = await client.query(
      'SELECT answer_key_json FROM task_quiz_session_answer_keys WHERE session_id = $1',
      [sessionId]
    );
    const answerKey = keyRow?.answer_key_json || {};
    const { rows: answers } = await client.query(
      'SELECT id, question_id, selected_option_id FROM task_quiz_attempt_answers WHERE attempt_id = $1',
      [attempt.id]
    );

    const { totalScore, maxScore, review } = buildQuizReview(sessionQuestions, answerKey, answers);

    if (attempt.status !== 'in_progress') {
      await client.query('COMMIT');
      return {
        attempt_id: attempt.id,
        status: attempt.status,
        already_submitted: true,
        score: Number(attempt.score ?? totalScore),
        max_score: maxScore,
        review,
      };
    }

    for (const ans of answers) {
      const k = answerKey[ans.question_id];
      const isCorrect = Boolean(k && ans.selected_option_id === k.correct_option_id);
      const awarded = isCorrect ? Number(k.marks || 1) : 0;
      await client.query(
        'UPDATE task_quiz_attempt_answers SET is_correct = $2, marks_awarded = $3 WHERE id = $1',
        [ans.id, isCorrect, awarded]
      );
    }

    const finalStatus = autoSubmitted ? 'auto_submitted' : 'submitted';
    await client.query(
      `UPDATE task_quiz_attempts
          SET score = $2, status = $3, submitted_at = clock_timestamp()
        WHERE id = $1`,
      [attempt.id, totalScore, finalStatus]
    );
    await client.query(
      `UPDATE task_quiz_session_participants
          SET attempt_status = $3
        WHERE session_id = $1 AND student_id = $2`,
      [sessionId, studentId, finalStatus]
    );

    // Bridge quiz submission & auto-grade into batch_task_submissions / evaluation_results
    if (taskId) {
      await client.query(
        `INSERT INTO batch_task_submissions (task_id, student_id, status)
         VALUES ($1, $2, 'submitted') ON CONFLICT DO NOTHING`,
        [taskId, studentId]
      );
      const { rows: [subRow] } = await client.query(
        'SELECT * FROM batch_task_submissions WHERE task_id = $1 AND student_id = $2 FOR UPDATE',
        [taskId, studentId]
      );
      if (subRow) {
        const { rows: [verCount] } = await client.query(
          'SELECT COALESCE(MAX(version_number), 0)::int AS max_ver FROM submission_versions WHERE submission_id = $1',
          [subRow.id]
        );
        const nextVer = (verCount?.max_ver || 0) + 1;
        const payloadObj = { submissionType: 'quiz', session_id: sessionId, attempt_id: attempt.id, raw_score: totalScore, max_score: maxScore };
        const payloadJson = JSON.stringify(payloadObj);
        const contentHash = crypto.createHash('sha256').update(payloadJson).digest('hex');
        const { rows: [ver] } = await client.query(
          `INSERT INTO submission_versions (
            submission_id, task_id, version_number, submitted_by, submitted_at,
            submission_payload, content_hash, is_late
          ) VALUES ($1, $2, $3, $4, clock_timestamp(), $5::jsonb, $6, false)
          RETURNING *`,
          [subRow.id, taskId, nextVer, studentId, payloadJson, contentHash]
        );
        await client.query(
          `UPDATE batch_task_submissions
              SET current_version_id = $2, status = 'submitted', updated_at = clock_timestamp()
            WHERE id = $1`,
          [subRow.id, ver.id]
        );

        const pctScore = maxScore > 0 ? Math.round((totalScore / maxScore) * 100) : 0;
        const correctCount = review.filter((r) => r.is_correct).length;
        const feedbackJson = {
          summary: `Scored ${totalScore} / ${maxScore} (${correctCount} of ${review.length} questions correct).`,
          raw_score: totalScore,
          max_score: maxScore,
          breakdown: review.map((r, idx) => ({
            criterion: `Q${idx + 1}: ${r.question_text.slice(0, 80)}`,
            score: r.marks_awarded,
            max_score: r.max_marks,
            feedback: r.is_correct ? 'Correct answer' : 'Incorrect answer',
          })),
        };
        await client.query(
          `INSERT INTO batch_task_evaluation_results (
            task_id, submission_id, submission_version_id, auto_score, final_score, feedback, status
          ) VALUES ($1, $2, $3, $4, $4, $5::jsonb, 'completed')
          ON CONFLICT (submission_version_id) DO UPDATE
            SET auto_score = EXCLUDED.auto_score,
                final_score = EXCLUDED.final_score,
                feedback = EXCLUDED.feedback,
                status = 'completed'`,
          [taskId, subRow.id, ver.id, pctScore, JSON.stringify(feedbackJson)]
        );
      }
    }

    await client.query('COMMIT');
    return { attempt_id: attempt.id, status: finalStatus, score: totalScore, max_score: maxScore, review };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

module.exports = {
  addQuizQuestions,
  startQuizSession,
  ensureQuizSessionsForTask,
  joinOrResumeQuizAttempt,
  saveQuizAnswer,
  submitAndGradeQuizAttempt,
};

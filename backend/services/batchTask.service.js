const crypto = require('crypto');
const { ensureQuizSessionsForTask } = require('./quizSession.service');
const { notifyUsers } = require('./notificationService');

const TASK_TYPE_LABELS = {
  assignment: 'College Assignment',
  project: 'Group Project',
  weekly_task: 'Weekly Task',
  hackathon: 'Hackathon',
  quiz: 'Classroom Quiz',
};

const VALID_TASK_TYPES = new Set(['assignment', 'project', 'weekly_task', 'hackathon', 'quiz']);
const VALID_PARTICIPANT_MODES = new Set(['individual', 'group']);
const VALID_EVALUATION_MODES = new Set(['auto', 'manual', 'hybrid']);

let statementColsEnsured = false;
async function ensureStatementColumns(pool) {
  if (statementColsEnsured) return;
  await pool.query(
    `ALTER TABLE batch_tasks
       ADD COLUMN IF NOT EXISTS instruction_file_url TEXT,
       ADD COLUMN IF NOT EXISTS instruction_file_name TEXT`
  );
  await pool.query(
    `ALTER TABLE task_problem_statements
       ADD COLUMN IF NOT EXISTS max_score INT NOT NULL DEFAULT 100,
       ADD COLUMN IF NOT EXISTS instruction_file_url TEXT,
       ADD COLUMN IF NOT EXISTS instruction_file_name TEXT`
  );
  statementColsEnsured = true;
}

function clampPagination(page, limit) {
  const safePage = Math.max(1, parseInt(page, 10) || 1);
  const safeLimit = Math.min(100, Math.max(1, parseInt(limit, 10) || 20));
  return { page: safePage, limit: safeLimit, offset: (safePage - 1) * safeLimit };
}

function createHttpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

/**
 * Creates a new Batch Task strictly in 'draft' status, records college targets
 * (preventing mixed NULL + specific grad_year), and snapshots eligible participants.
 */
function assertPowerBiReference(evaluatorType, testCases) {
  if (String(evaluatorType || '').toLowerCase() !== 'powerbi') return;
  let tc = testCases;
  if (typeof tc === 'string') {
    try { tc = JSON.parse(tc); } catch { tc = null; }
  }
  const refUrl = String(tc?.referencePack?.sourceUrl || tc?.referenceDocUrl || '').trim();
  if (!refUrl) {
    throw createHttpError(400, 'Power BI tasks require a Reference Document / Google Drive link before saving or evaluating.');
  }
}

async function createDraftTask(pool, actor, input) {
  const {
    task_type,
    participant_mode = 'individual',
    evaluation_mode = 'auto',
    scope_type = 'subject',
    subject_id = null,
    topic_id = null,
    title,
    description = null,
    instruction_file_url = null,
    instruction_file_name = null,
    available_from = null,
    due_at = null,
    start_at = null,
    end_at = null,
    attempt_duration_minutes = null,
    grace_minutes = 0,
    evaluator_type = null,
    rubric = null,
    test_cases = null,
    allowed_deliverables = null,
    leader_only_submit = false,
    plagiarism_check_enabled = false,
    max_attempts = 1,
    targets = [],
  } = input;

  if (!VALID_TASK_TYPES.has(task_type)) throw createHttpError(400, 'Invalid task_type');
  if (!VALID_PARTICIPANT_MODES.has(participant_mode)) throw createHttpError(400, 'Invalid participant_mode');
  if (!VALID_EVALUATION_MODES.has(evaluation_mode)) throw createHttpError(400, 'Invalid evaluation_mode');
  if (!title || !String(title).trim()) throw createHttpError(400, 'Title is required');
  if (scope_type === 'module' && !topic_id) throw createHttpError(400, 'topic_id is required for module scope');
  if (task_type === 'hackathon' && (!start_at || !end_at)) {
    throw createHttpError(400, 'Hackathons require both start_at and end_at');
  }
  if (task_type === 'weekly_task' && !end_at && !attempt_duration_minutes) {
    throw createHttpError(400, 'Weekly tasks require end_at or attempt_duration_minutes');
  }
  assertPowerBiReference(evaluator_type, test_cases);

  // Validate no mixed NULL (all-years) + specific grad_year for same college
  const byCollege = new Map();
  for (const t of targets) {
    if (!t?.college_id) continue;
    const key = String(t.college_id);
    const set = byCollege.get(key) || { hasAll: false, years: new Set() };
    if (t.grad_year == null || t.grad_year === '') set.hasAll = true;
    else set.years.add(String(t.grad_year));
    if (set.hasAll && set.years.size > 0) {
      throw createHttpError(400, 'Cannot mix all-years and specific graduation years for the same college');
    }
    byCollege.set(key, set);
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await ensureStatementColumns(pool);

    const { rows: [task] } = await client.query(
      `INSERT INTO batch_tasks (
        task_type, participant_mode, evaluation_mode, scope_type, subject_id, topic_id,
        title, description, instruction_file_url, instruction_file_name, status, available_from, due_at, start_at, end_at,
        attempt_duration_minutes, grace_minutes, evaluator_type, rubric, test_cases,
        allowed_deliverables, leader_only_submit, plagiarism_check_enabled, max_attempts, created_by
      ) VALUES (
        $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'draft',$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24
      ) RETURNING *`,
      [
        task_type, participant_mode, evaluation_mode, scope_type, subject_id, topic_id,
        String(title).trim(), description, instruction_file_url, instruction_file_name, available_from, due_at, start_at, end_at,
        attempt_duration_minutes, grace_minutes, evaluator_type,
        rubric ? JSON.stringify(rubric) : null,
        test_cases ? JSON.stringify(test_cases) : null,
        allowed_deliverables ? JSON.stringify(allowed_deliverables) : null,
        Boolean(leader_only_submit), Boolean(plagiarism_check_enabled), max_attempts, actor.id,
      ]
    );

    for (const [collegeId, info] of byCollege.entries()) {
      if (info.hasAll) {
        await client.query(
          'INSERT INTO task_college_targets (task_id, college_id, grad_year) VALUES ($1, $2, NULL)',
          [task.id, collegeId]
        );
      } else {
        for (const yr of info.years) {
          await client.query(
            'INSERT INTO task_college_targets (task_id, college_id, grad_year) VALUES ($1, $2, $3)',
            [task.id, collegeId, yr]
          );
        }
      }
    }

    // Snapshot eligible students from student_profiles (+ optional user_subjects when subject_id set)
    if (byCollege.size > 0) {
      await client.query(
        `INSERT INTO task_participants (task_id, student_id, college_id, grad_year, eligibility_status)
         SELECT DISTINCT $1, u.id, sp.college_id, COALESCE(sp.expected_graduation_year::text, sp.year::text), 'eligible'
           FROM users u
           JOIN student_profiles sp ON sp.user_id = u.id
           JOIN task_college_targets tct ON tct.task_id = $1 AND tct.college_id = sp.college_id
          WHERE u.deleted_at IS NULL
            AND (tct.grad_year IS NULL OR COALESCE(sp.expected_graduation_year::text, sp.year::text) = tct.grad_year)
            AND ($2::uuid IS NULL OR EXISTS (SELECT 1 FROM user_subjects us WHERE us.user_id = u.id AND us.subject_id = $2))
         ON CONFLICT (student_id, task_id) DO NOTHING`,
        [task.id, subject_id]
      );
    }

    await client.query('COMMIT');
    return task;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Paginated task list for Admin / Facilitator with strict role scoping.
 */
async function listTasks(pool, actor, filters = {}) {
  const { page, limit, offset } = clampPagination(filters.page, filters.limit);
  const params = [];
  const where = ['bt.is_deleted = false'];

  if (filters.task_type && VALID_TASK_TYPES.has(filters.task_type)) {
    params.push(filters.task_type);
    where.push(`bt.task_type = $${params.length}`);
  }
  if (filters.status) {
    params.push(String(filters.status).toLowerCase());
    where.push(`bt.status = $${params.length}`);
  }
  if (filters.search) {
    params.push(`%${String(filters.search).trim()}%`);
    where.push(`bt.title ILIKE $${params.length}`);
  }
  if (filters.college_id) {
    params.push(filters.college_id);
    where.push(`EXISTS (SELECT 1 FROM task_college_targets tct WHERE tct.task_id = bt.id AND tct.college_id = $${params.length})`);
  }
  if (actor.role !== 'admin') {
    const allowedColleges = Array.isArray(actor.college_ids) ? actor.college_ids : [];
    params.push(actor.id);
    const createdIdx = params.length;
    params.push(allowedColleges);
    const collegesIdx = params.length;
    where.push(`(bt.created_by = $${createdIdx} OR EXISTS (SELECT 1 FROM task_college_targets tct WHERE tct.task_id = bt.id AND tct.college_id = ANY($${collegesIdx}::uuid[])))`);
  }

  const whereSql = where.join(' AND ');
  const countRes = await pool.query(`SELECT COUNT(*)::int AS total FROM batch_tasks bt WHERE ${whereSql}`, params);
  const total = countRes.rows[0]?.total || 0;

  params.push(limit, offset);
  const { rows } = await pool.query(
    `SELECT bt.*,
            subj.name AS subject_name,
            (SELECT COUNT(*)::int FROM task_participants tp WHERE tp.task_id = bt.id AND tp.eligibility_status = 'eligible') AS participant_count,
            (SELECT COUNT(*)::int FROM task_groups tg WHERE tg.task_id = bt.id AND tg.is_archived = false) AS group_count,
            (SELECT COUNT(*)::int FROM batch_task_submissions bts WHERE bts.task_id = bt.id AND bts.status <> 'not_started') AS submission_count,
            COALESCE(
              (SELECT json_agg(json_build_object(
                        'college_id', tct.college_id,
                        'college_name', c.name,
                        'grad_year', tct.grad_year,
                        'participant_count', (
                          SELECT COUNT(*)::int
                            FROM task_participants tp
                            JOIN student_profiles sp ON sp.user_id = tp.student_id
                           WHERE tp.task_id = bt.id
                             AND tp.eligibility_status = 'eligible'
                             AND sp.college_id = tct.college_id
                             AND (tct.grad_year IS NULL OR COALESCE(sp.expected_graduation_year::text, sp.year::text) = tct.grad_year)
                        ),
                        'group_count', (
                          SELECT COUNT(DISTINCT tg.id)::int
                            FROM task_groups tg
                            JOIN task_group_members tgm ON tgm.group_id = tg.id AND tgm.task_id = tg.task_id AND tgm.left_at IS NULL
                            JOIN student_profiles sp ON sp.user_id = tgm.student_id
                           WHERE tg.task_id = bt.id
                             AND tg.is_archived = false
                             AND sp.college_id = tct.college_id
                             AND (tct.grad_year IS NULL OR COALESCE(sp.expected_graduation_year::text, sp.year::text) = tct.grad_year)
                        ),
                        'submission_count', (
                          SELECT COUNT(*)::int
                            FROM batch_task_submissions bts
                            LEFT JOIN task_groups tg ON tg.id = bts.group_id AND tg.task_id = bts.task_id
                            LEFT JOIN submission_versions sv ON sv.id = bts.current_version_id AND sv.submission_id = bts.id
                            JOIN student_profiles sp ON sp.user_id = COALESCE(bts.student_id, tg.leader_id, sv.submitted_by)
                           WHERE bts.task_id = bt.id
                             AND bts.status <> 'not_started'
                             AND sp.college_id = tct.college_id
                             AND (tct.grad_year IS NULL OR COALESCE(sp.expected_graduation_year::text, sp.year::text) = tct.grad_year)
                        )
                      ) ORDER BY c.name ASC, tct.grad_year ASC NULLS LAST)
                 FROM task_college_targets tct
                 JOIN colleges c ON c.id = tct.college_id
                WHERE tct.task_id = bt.id),
              '[]'::json
            ) AS college_targets
       FROM batch_tasks bt
       LEFT JOIN subjects subj ON subj.id = bt.subject_id
      WHERE ${whereSql}
      ORDER BY bt.created_at DESC
      LIMIT $${params.length - 1} OFFSET $${params.length}`,
    params
  );

  return {
    items: rows,
    pagination: { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) },
  };
}

/**
 * Lists groups and their active members for a Batch Task (paginated).
 */
async function listTaskGroups(pool, taskId, filters = {}) {
  const { page, limit, offset } = clampPagination(filters.page, filters.limit || 50);
  const countRes = await pool.query(
    'SELECT COUNT(*)::int AS total FROM task_groups WHERE task_id = $1 AND is_archived = false',
    [taskId]
  );
  const total = countRes.rows[0]?.total || 0;

  const { rows } = await pool.query(
    `SELECT tg.*,
            COALESCE(
              json_agg(
                json_build_object('student_id', tgm.student_id, 'full_name', u.full_name, 'email', u.email, 'role', tgm.role)
                ORDER BY tgm.joined_at ASC
              ) FILTER (WHERE tgm.id IS NOT NULL),
              '[]'::json
            ) AS members
       FROM task_groups tg
       LEFT JOIN task_group_members tgm ON tgm.group_id = tg.id AND tgm.task_id = tg.task_id AND tgm.left_at IS NULL
       LEFT JOIN users u ON u.id = tgm.student_id
      WHERE tg.task_id = $1 AND tg.is_archived = false
      GROUP BY tg.id
      ORDER BY tg.name ASC
      LIMIT $2 OFFSET $3`,
    [taskId, limit, offset]
  );

  return {
    items: rows,
    pagination: { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) },
  };
}

/**
 * Auto-builds groups of configurable size (default 5) inside a single transaction,
 * assigning the first member as leader after membership insertion (deferred-trigger safe).
 */
async function autoBuildGroups(pool, taskId, { group_size = 5 } = {}) {
  const size = Math.max(1, Math.min(50, parseInt(group_size, 10) || 5));
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows: [task] } = await client.query('SELECT * FROM batch_tasks WHERE id = $1 FOR UPDATE', [taskId]);
    if (!task) throw createHttpError(404, 'Task not found');
    if (task.status === 'live' || task.status === 'closed') {
      throw createHttpError(409, 'Cannot auto-rebuild groups once task is live');
    }

    // Archive existing active memberships & groups cleanly
    await client.query(
      'UPDATE task_group_members SET left_at = clock_timestamp() WHERE task_id = $1 AND left_at IS NULL',
      [taskId]
    );
    await client.query('UPDATE task_groups SET is_archived = true, leader_id = NULL WHERE task_id = $1', [taskId]);

    const { rows: participants } = await client.query(
      `SELECT tp.student_id,
              sp.college_id,
              COALESCE(sp.expected_graduation_year::text, sp.year::text, 'N/A') AS grad_year
         FROM task_participants tp
         JOIN student_profiles sp ON sp.user_id = tp.student_id
        WHERE tp.task_id = $1 AND tp.eligibility_status = 'eligible'
        ORDER BY sp.college_id ASC NULLS LAST, COALESCE(sp.expected_graduation_year::text, sp.year::text, 'N/A') ASC, tp.student_id ASC`,
      [taskId]
    );

    // Partition by (college_id, grad_year) so different colleges/batches never share a group
    const cohortBuckets = new Map();
    for (const p of participants) {
      const key = `${p.college_id || 'none'}::${p.grad_year || 'N/A'}`;
      if (!cohortBuckets.has(key)) cohortBuckets.set(key, []);
      cohortBuckets.get(key).push(p);
    }

    const createdGroups = [];
    let globalIdx = 0;
    for (const cohortList of cohortBuckets.values()) {
      for (let i = 0; i < cohortList.length; i += size) {
        const slice = cohortList.slice(i, i + size);
        globalIdx += 1;
        const { rows: [grp] } = await client.query(
          `INSERT INTO task_groups (task_id, name, leader_id, max_size)
           VALUES ($1, $2, NULL, $3) RETURNING *`,
          [taskId, `Group ${globalIdx}`, size]
        );
        for (let m = 0; m < slice.length; m++) {
          await client.query(
            `INSERT INTO task_group_members (task_id, group_id, student_id, role, joined_at)
             VALUES ($1, $2, $3, $4, clock_timestamp())`,
            [taskId, grp.id, slice[m].student_id, m === 0 ? 'leader' : 'member']
          );
        }
        if (slice.length > 0) {
          await client.query('UPDATE task_groups SET leader_id = $2 WHERE id = $1', [grp.id, slice[0].student_id]);
          grp.leader_id = slice[0].student_id;
        }
        createdGroups.push(grp);
      }
    }

    await client.query('COMMIT');
    return createdGroups;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Moves a student to another group transactionally (locking target group to enforce max_size),
 * preserving historical left_at without overlapping intervals.
 */
async function moveStudentGroup(pool, actor, taskId, { student_id, to_group_id, set_as_leader = false }) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows: [targetGrp] } = await client.query(
      'SELECT * FROM task_groups WHERE id = $1 AND task_id = $2 AND is_archived = false FOR UPDATE',
      [to_group_id, taskId]
    );
    if (!targetGrp) throw createHttpError(404, 'Target group not found');
    if (targetGrp.is_frozen) throw createHttpError(409, 'Group membership is frozen');

    const { rows: [cnt] } = await client.query(
      'SELECT COUNT(*)::int AS active_count FROM task_group_members WHERE group_id = $1 AND task_id = $2 AND left_at IS NULL',
      [to_group_id, taskId]
    );
    if (cnt.active_count >= targetGrp.max_size) {
      throw createHttpError(409, `Target group has reached max_size (${targetGrp.max_size})`);
    }

    // Enforce same-college & same-batch cohort isolation
    const { rows: [movingSp] } = await client.query(
      `SELECT college_id, COALESCE(expected_graduation_year::text, year::text, 'N/A') AS grad_year
         FROM student_profiles WHERE user_id = $1`,
      [student_id]
    );
    const { rows: targetCohorts } = await client.query(
      `SELECT DISTINCT sp.college_id, COALESCE(sp.expected_graduation_year::text, sp.year::text, 'N/A') AS grad_year
         FROM task_group_members tgm
         JOIN student_profiles sp ON sp.user_id = tgm.student_id
        WHERE tgm.group_id = $1 AND tgm.task_id = $2 AND tgm.left_at IS NULL`,
      [to_group_id, taskId]
    );
    if (movingSp && targetCohorts.length > 0) {
      const sameCohort = targetCohorts.every(
        (tc) => String(tc.college_id) === String(movingSp.college_id) && String(tc.grad_year) === String(movingSp.grad_year)
      );
      if (!sameCohort) {
        throw createHttpError(409, 'Cannot move student into a group from a different college or batch');
      }
    }

    await client.query(
      `UPDATE task_group_members SET left_at = clock_timestamp()
        WHERE task_id = $1 AND student_id = $2 AND left_at IS NULL`,
      [taskId, student_id]
    );
    await client.query(
      `INSERT INTO task_group_members (task_id, group_id, student_id, role, joined_at)
       VALUES ($1, $2, $3, $4, clock_timestamp() + interval '1 millisecond')`,
      [taskId, to_group_id, student_id, set_as_leader ? 'leader' : 'member']
    );
    if (set_as_leader) {
      await client.query('UPDATE task_groups SET leader_id = $2 WHERE id = $1', [to_group_id, student_id]);
    }
    await client.query(
      `INSERT INTO task_status_events (entity_type, entity_id, from_status, to_status, actor_id, reason)
       VALUES ('task_group_member', $1, 'moved', 'active', $2, $3)`,
      [to_group_id, actor.id, `Moved student ${student_id} to group ${to_group_id}`]
    );

    await client.query('COMMIT');
    return { moved: true, to_group_id, student_id };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Adds a problem statement to a task and optionally maps statements to groups/students.
 */
async function createProblemStatement(pool, taskId, {
  title,
  description = null,
  instruction_file_url = null,
  instruction_file_name = null,
  max_score = 100,
  evaluator_type = null,
  rubric_json = null,
  test_cases_json = null,
}) {
  if (!title || !String(title).trim()) throw createHttpError(400, 'Statement title is required');
  await ensureStatementColumns(pool);
  const parsedScore = Math.max(1, parseInt(max_score, 10) || 100);
  const { rows: [stmt] } = await pool.query(
    `INSERT INTO task_problem_statements (
       task_id, title, description, instruction_file_url, instruction_file_name,
       max_score, evaluator_type, rubric_json, test_cases_json
     )
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9::jsonb) RETURNING *`,
    [
      taskId,
      String(title).trim(),
      description,
      instruction_file_url,
      instruction_file_name,
      parsedScore,
      evaluator_type,
      rubric_json ? JSON.stringify(rubric_json) : null,
      test_cases_json ? JSON.stringify(test_cases_json) : null,
    ]
  );
  return stmt;
}

async function allocateStatements(pool, actor, taskId, { mode = 'even', mappings = [] } = {}) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows: [task] } = await client.query('SELECT * FROM batch_tasks WHERE id = $1 FOR UPDATE', [taskId]);
    if (!task) throw createHttpError(404, 'Task not found');

    const { rows: stmts } = await client.query(
      'SELECT id FROM task_problem_statements WHERE task_id = $1 AND is_archived = false ORDER BY id ASC',
      [taskId]
    );
    if (stmts.length === 0) throw createHttpError(400, 'No problem statements found for task');

    if (task.participant_mode === 'group') {
      if (mode === 'manual' && mappings.length > 0) {
        for (const m of mappings) {
          await client.query(
            `INSERT INTO task_group_statement_map (task_id, group_id, statement_id, mapped_by)
             VALUES ($1, $2, $3, $4)
             ON CONFLICT (task_id, group_id) DO UPDATE SET statement_id = EXCLUDED.statement_id, mapped_by = EXCLUDED.mapped_by`,
            [taskId, m.group_id, m.statement_id, actor.id]
          );
        }
      } else {
        const { rows: groups } = await client.query(
          'SELECT id FROM task_groups WHERE task_id = $1 AND is_archived = false ORDER BY name ASC',
          [taskId]
        );
        for (let i = 0; i < groups.length; i++) {
          const stmtId = stmts[i % stmts.length].id;
          await client.query(
            `INSERT INTO task_group_statement_map (task_id, group_id, statement_id, mapped_by)
             VALUES ($1, $2, $3, $4)
             ON CONFLICT (task_id, group_id) DO UPDATE SET statement_id = EXCLUDED.statement_id, mapped_by = EXCLUDED.mapped_by`,
            [taskId, groups[i].id, stmtId, actor.id]
          );
        }
      }
    } else {
      const { rows: students } = await client.query(
        "SELECT student_id FROM task_participants WHERE task_id = $1 AND eligibility_status = 'eligible' ORDER BY student_id ASC",
        [taskId]
      );
      for (let i = 0; i < students.length; i++) {
        const stmtId = stmts[i % stmts.length].id;
        await client.query(
          `INSERT INTO task_student_statement_map (task_id, student_id, statement_id, mapped_by)
           VALUES ($1, $2, $3, $4)
           ON CONFLICT (task_id, student_id) DO UPDATE SET statement_id = EXCLUDED.statement_id, mapped_by = EXCLUDED.mapped_by`,
          [taskId, students[i].student_id, stmtId, actor.id]
        );
      }
    }

    await client.query('COMMIT');
    return { allocated: true, mode };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Records an assigned judge's rubric score and recalculates canonical final_score
 * with configurable weights and tie-break order.
 */
async function submitJudgeScore(pool, judgeId, taskId, { submission_version_id, rubric_scores = {}, total_score, comments = null, auto_weight = 0.5, judge_weight = 0.5 }) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows: [assigned] } = await client.query(
      'SELECT id FROM task_judges WHERE task_id = $1 AND judge_id = $2',
      [taskId, judgeId]
    );
    if (!assigned) throw createHttpError(403, 'You are not an assigned judge for this task');

    await client.query(
      `INSERT INTO task_judge_evaluations (task_id, submission_version_id, judge_id, rubric_scores, total_score, comments)
       VALUES ($1, $2, $3, $4::jsonb, $5, $6)
       ON CONFLICT (submission_version_id, judge_id) DO UPDATE
         SET rubric_scores = EXCLUDED.rubric_scores, total_score = EXCLUDED.total_score, comments = EXCLUDED.comments`,
      [taskId, submission_version_id, judgeId, JSON.stringify(rubric_scores), total_score, comments]
    );

    const { rows: [agg] } = await client.query(
      'SELECT ROUND(AVG(total_score), 2) AS avg_judge FROM task_judge_evaluations WHERE submission_version_id = $1',
      [submission_version_id]
    );

    const { rows: [sub] } = await client.query(
      'SELECT submission_id FROM submission_versions WHERE id = $1 AND task_id = $2',
      [submission_version_id, taskId]
    );
    if (!sub) throw createHttpError(404, 'Submission version not found for this task');

    await client.query(
      `INSERT INTO batch_task_evaluation_results (
         task_id, submission_id, submission_version_id, judge_score, final_score, status
       ) VALUES ($1, $2, $3, $4, ROUND($4, 2), 'completed')
       ON CONFLICT (submission_version_id) DO UPDATE
         SET judge_score = EXCLUDED.judge_score,
             final_score = CASE
               WHEN batch_task_evaluation_results.auto_score IS NOT NULL
                 THEN ROUND((batch_task_evaluation_results.auto_score * $5) + (EXCLUDED.judge_score * $6), 2)
               ELSE EXCLUDED.judge_score
             END,
             status = 'completed'`,
      [taskId, sub.submission_id, submission_version_id, agg.avg_judge, auto_weight, judge_weight]
    );

    await client.query('COMMIT');
    return { judge_score: agg.avg_judge };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

async function getHackathonLeaderboard(pool, taskId, filters = {}) {
  const { page, limit, offset } = clampPagination(filters.page, filters.limit || 25);
  const { rows } = await pool.query(
    `SELECT tg.id AS group_id, tg.name AS group_name,
            r.final_score, r.judge_score, r.auto_score, sv.submitted_at
       FROM batch_task_evaluation_results r
       JOIN batch_task_submissions bts ON bts.id = r.submission_id AND bts.task_id = r.task_id
       JOIN submission_versions sv ON sv.id = r.submission_version_id
       LEFT JOIN task_groups tg ON tg.id = bts.group_id AND tg.task_id = bts.task_id
      WHERE r.task_id = $1 AND r.is_published = true AND r.published_at IS NOT NULL
      ORDER BY r.final_score DESC NULLS LAST, r.judge_score DESC NULLS LAST, sv.submitted_at ASC
      LIMIT $2 OFFSET $3`,
    [taskId, limit, offset]
  );
  return { items: rows, pagination: { page, limit } };
}

/**
 * Returns pre-publish validation counts and potential conflicts before scheduling/publishing.
 */
async function getPrePublishValidation(pool, taskId) {
  const { rows: [task] } = await pool.query('SELECT * FROM batch_tasks WHERE id = $1 AND is_deleted = false', [taskId]);
  if (!task) throw createHttpError(404, 'Task not found');

  const { rows: [counts] } = await pool.query(
    `SELECT
       (SELECT COUNT(*)::int FROM task_participants WHERE task_id = $1 AND eligibility_status = 'eligible') AS eligible_students,
       (SELECT COUNT(*)::int FROM task_groups WHERE task_id = $1 AND is_archived = false) AS groups_count,
       (SELECT COUNT(*)::int FROM task_problem_statements WHERE task_id = $1 AND is_archived = false) AS statements_count`,
    [taskId]
  );

  let unassignedStudents = 0;
  let unmappedGroups = 0;
  if (task.participant_mode === 'group') {
    const { rows: [gStats] } = await pool.query(
      `SELECT
         (SELECT COUNT(*)::int FROM task_participants tp
           WHERE tp.task_id = $1 AND tp.eligibility_status = 'eligible'
             AND NOT EXISTS (SELECT 1 FROM task_group_members tgm WHERE tgm.task_id = $1 AND tgm.student_id = tp.student_id AND tgm.left_at IS NULL)) AS unassigned_students,
         (SELECT COUNT(*)::int FROM task_groups tg
           WHERE tg.task_id = $1 AND tg.is_archived = false
             AND NOT EXISTS (SELECT 1 FROM task_group_statement_map m WHERE m.task_id = $1 AND m.group_id = tg.id)) AS unmapped_groups`,
      [taskId]
    );
    unassignedStudents = gStats?.unassigned_students || 0;
    unmappedGroups = gStats?.unmapped_groups || 0;
  }

  const warnings = [];
  if (counts.eligible_students === 0) warnings.push('No eligible students matched target colleges/graduation years');
  if (task.participant_mode === 'group' && unassignedStudents > 0) warnings.push(`${unassignedStudents} eligible student(s) are not assigned to a group`);
  if (task.task_type === 'hackathon' && unmappedGroups > 0) warnings.push(`${unmappedGroups} group(s) do not have a mapped problem statement`);
  if (task.evaluation_mode !== 'manual' && task.task_type !== 'quiz' && !task.evaluator_type) warnings.push('No code_evaluator type selected');

  return {
    task_id: task.id,
    status: task.status,
    eligible_students: counts.eligible_students,
    groups_count: counts.groups_count,
    statements_count: counts.statements_count,
    unassigned_students: unassignedStudents,
    unmapped_groups: unmappedGroups,
    warnings,
    ready: counts.eligible_students > 0 && warnings.length === 0,
  };
}

/**
 * Transitions a draft task to 'scheduled' or 'live' and records outbox events
 * inside the same database transaction.
 */
async function scheduleOrPublishTask(pool, actor, taskId, { publish_mode = 'manual', start_at = null, end_at = null } = {}) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows: [task] } = await client.query(
      'SELECT * FROM batch_tasks WHERE id = $1 AND is_deleted = false FOR UPDATE',
      [taskId]
    );
    if (!task) throw createHttpError(404, 'Task not found');
    if (task.status === 'cancelled' || task.status === 'archived') {
      throw createHttpError(409, `Cannot publish a ${task.status} task`);
    }

    const nextStatus = publish_mode === 'scheduled' ? 'scheduled' : 'live';
    const effStart = start_at || task.start_at;
    const effEnd = end_at || task.end_at;
    if (nextStatus === 'scheduled' && !effStart) {
      throw createHttpError(400, 'start_at is required for scheduled publishing');
    }

    const { rows: [updated] } = await client.query(
      `UPDATE batch_tasks
          SET status = $2, publish_mode = $3, start_at = COALESCE($4, start_at), end_at = COALESCE($5, end_at), updated_at = clock_timestamp()
        WHERE id = $1 RETURNING *`,
      [taskId, nextStatus, publish_mode, effStart, effEnd]
    );

    if (nextStatus === 'scheduled' && effStart) {
      await client.query(
        `INSERT INTO task_outbox_events (task_id, event_key, event_type, run_at, payload)
         VALUES ($1, $2, 'activate_task', $3, $4::jsonb)
         ON CONFLICT (event_key) DO UPDATE SET run_at = EXCLUDED.run_at, status = 'pending'`,
        [taskId, `activate:${taskId}`, effStart, JSON.stringify({ taskId })]
      );
    }
    if (effEnd) {
      await client.query(
        `INSERT INTO task_outbox_events (task_id, event_key, event_type, run_at, payload)
         VALUES ($1, $2, 'close_task', $3, $4::jsonb)
         ON CONFLICT (event_key) DO UPDATE SET run_at = EXCLUDED.run_at, status = 'pending'`,
        [taskId, `close:${taskId}`, effEnd, JSON.stringify({ taskId })]
      );
    }

    await client.query(
      `INSERT INTO task_status_events (entity_type, entity_id, from_status, to_status, actor_id, reason)
       VALUES ('batch_task', $1, $2, $3, $4, $5)`,
      [taskId, task.status, nextStatus, actor.id, `Task ${nextStatus}`]
    );

    await client.query('COMMIT');
    if (updated.task_type === 'quiz') {
      await ensureQuizSessionsForTask(pool, taskId).catch(() => {});
    }
    if (task.status === 'draft') {
      const typeLabel = TASK_TYPE_LABELS[updated.task_type] || 'Task';
      const whenIso = updated.start_at || updated.due_at;
      const whenText = whenIso
        ? ` (${updated.start_at ? 'Starts' : 'Due'} ${new Date(whenIso).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', dateStyle: 'medium', timeStyle: 'short' })} IST)`
        : '';
      pool
        .query(
          "SELECT student_id FROM task_participants WHERE task_id = $1 AND eligibility_status = 'eligible'",
          [taskId]
        )
        .then(({ rows }) =>
          notifyUsers({
            userIds: rows.map((r) => r.student_id),
            type: 'new_assignment',
            title: `New ${typeLabel}: ${updated.title}`,
            body: `A new ${typeLabel.toLowerCase()} "${updated.title}" has been assigned to you.${whenText}`,
            link: `/dashboard/student/batch-tasks/${updated.id}`,
            meta: { taskId: updated.id, taskType: updated.task_type },
          })
        )
        .catch(() => {});
    }
    return updated;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Student task detail read endpoint enforcing independent available_from & start_at,
 * active group membership, own-group-only statement visibility, and strict
 * is_published = true AND published_at IS NOT NULL result gating.
 */
async function getStudentTaskDetail(pool, taskId, studentId) {
  const { rows: [row] } = await pool.query(
    `SELECT bt.*,
            tp.eligibility_status,
            (bt.available_from IS NULL OR clock_timestamp() >= bt.available_from) AS avail_ok,
            (bt.start_at IS NULL OR clock_timestamp() >= bt.start_at) AS start_ok
       FROM batch_tasks bt
       JOIN task_participants tp ON tp.task_id = bt.id AND tp.student_id = $2
      WHERE bt.id = $1 AND bt.is_deleted = false`,
    [taskId, studentId]
  );
  if (!row || row.eligibility_status !== 'eligible') throw createHttpError(403, 'Not eligible for this task');
  if (!['live', 'scheduled', 'closed'].includes(row.status)) throw createHttpError(403, 'Task is not accessible');
  if (!row.avail_ok) throw createHttpError(403, 'Task is not available yet');

  let group = null;
  let statement = null;
  if (row.participant_mode === 'group') {
    const { rows: [grp] } = await pool.query(
      `SELECT tg.id, tg.name, tg.leader_id
         FROM task_group_members tgm
         JOIN task_groups tg ON tg.id = tgm.group_id AND tg.task_id = tgm.task_id
        WHERE tgm.task_id = $1 AND tgm.student_id = $2 AND tgm.left_at IS NULL`,
      [taskId, studentId]
    );
    group = grp || null;
    if (group) {
      const { rows: members } = await pool.query(
        `SELECT u.id, u.full_name, u.email, ($3::uuid IS NOT NULL AND u.id = $3) AS is_leader
           FROM task_group_members tgm
           JOIN users u ON u.id = tgm.student_id
          WHERE tgm.task_id = $1 AND tgm.group_id = $2 AND tgm.left_at IS NULL
          ORDER BY ($3::uuid IS NOT NULL AND u.id = $3) DESC, tgm.joined_at ASC`,
        [taskId, group.id, group.leader_id || null]
      );
      group.members = members;

      await ensureStatementColumns(pool);
      const { rows: [stmt] } = await pool.query(
        `SELECT tps.id, tps.title, tps.description, tps.evaluator_type,
                tps.max_score, tps.instruction_file_url, tps.instruction_file_name
           FROM task_group_statement_map m
           JOIN task_problem_statements tps ON tps.id = m.statement_id AND tps.task_id = m.task_id
          WHERE m.task_id = $1 AND m.group_id = $2`,
        [taskId, group.id]
      );
      statement = stmt || null;
    }
  } else {
    await ensureStatementColumns(pool);
    const { rows: [stmt] } = await pool.query(
      `SELECT tps.id, tps.title, tps.description, tps.evaluator_type,
              tps.max_score, tps.instruction_file_url, tps.instruction_file_name
         FROM task_student_statement_map m
         JOIN task_problem_statements tps ON tps.id = m.statement_id AND tps.task_id = m.task_id
        WHERE m.task_id = $1 AND m.student_id = $2`,
      [taskId, studentId]
    );
    statement = stmt || null;
  }

  const { rows: [currentSubmission] } = await pool.query(
    `SELECT bts.id AS submission_id, bts.status AS submission_status,
            sv.id AS version_id, sv.version_number, sv.submitted_at, sv.submitted_by,
            sub_user.full_name AS submitted_by_name, sv.submission_payload,
            COALESCE(
              (SELECT json_agg(json_build_object('artifact_type', sa.artifact_type, 'url', sa.url, 'mime_type', sa.mime_type))
                 FROM submission_artifacts sa WHERE sa.version_id = sv.id),
              '[]'::json
            ) AS artifacts
       FROM batch_task_submissions bts
       JOIN submission_versions sv ON sv.id = bts.current_version_id AND sv.submission_id = bts.id
       LEFT JOIN users sub_user ON sub_user.id = sv.submitted_by
      WHERE bts.task_id = $1
        AND (($2::uuid IS NOT NULL AND bts.group_id = $2) OR ($2::uuid IS NULL AND bts.student_id = $3))
      LIMIT 1`,
    [taskId, group?.id || null, studentId]
  );

  const { rows: [publishedResult] } = await pool.query(
    `SELECT r.id AS result_id, r.final_score, r.feedback, r.failure_reason, r.published_at, r.submission_version_id,
            r.student_recheck_status, r.student_recheck_comment, r.student_recheck_at
       FROM batch_task_evaluation_results r
       JOIN batch_task_submissions s ON s.id = r.submission_id AND s.task_id = r.task_id
      WHERE r.task_id = $1
        AND r.is_published = true
        AND r.published_at IS NOT NULL
        AND (($2::uuid IS NOT NULL AND s.group_id = $2) OR ($2::uuid IS NULL AND s.student_id = $3))
      ORDER BY r.published_at DESC LIMIT 1`,
    [taskId, group?.id || null, studentId]
  );

  let quizSession = null;
  if (row.task_type === 'quiz') {
    await ensureQuizSessionsForTask(pool, taskId).catch(() => {});
    const { rows: [qs] } = await pool.query(
      `SELECT s.id AS session_id, s.status AS session_status, s.started_at, s.ends_at,
              qa.id AS attempt_id, qa.status AS attempt_status, qa.score AS attempt_score,
              qa.submitted_at AS attempt_submitted_at,
              (SELECT COUNT(*)::int FROM task_quiz_session_questions sq WHERE sq.session_id = s.id) AS question_count,
              (SELECT COALESCE(SUM(sq.marks), 0)::numeric FROM task_quiz_session_questions sq WHERE sq.session_id = s.id) AS total_marks
         FROM task_quiz_session_participants p
         JOIN task_quiz_sessions s ON s.id = p.session_id
         LEFT JOIN task_quiz_attempts qa ON qa.session_id = s.id AND qa.student_id = p.student_id
        WHERE p.task_id = $1 AND p.student_id = $2 AND p.eligibility_status = 'eligible'
        ORDER BY s.started_at DESC NULLS LAST, s.id DESC LIMIT 1`,
      [taskId, studentId]
    );
    quizSession = qs || null;
  }

  return {
    task: row,
    group,
    statement,
    current_submission: currentSubmission || null,
    published_result: publishedResult || null,
    quiz_session: quizSession,
  };
}

/**
 * Paginated student Batch Tasks overview enforcing eligibility, independent
 * available_from & start_at gates, and strict published result visibility.
 */
async function listStudentTasksOverview(pool, studentId, filters = {}) {
  const { page, limit, offset } = clampPagination(filters.page, filters.limit);
  const params = [studentId];
  const where = [
    'bt.is_deleted = false',
    "tp.eligibility_status = 'eligible'",
    "bt.status IN ('live', 'scheduled', 'closed')",
    '(bt.available_from IS NULL OR clock_timestamp() >= bt.available_from)',
  ];

  if (filters.task_type && VALID_TASK_TYPES.has(filters.task_type)) {
    params.push(filters.task_type);
    where.push(`bt.task_type = $${params.length}`);
  }

  const whereSql = where.join(' AND ');
  const countRes = await pool.query(
    `SELECT COUNT(*)::int AS total
       FROM batch_tasks bt
       JOIN task_participants tp ON tp.task_id = bt.id AND tp.student_id = $1
      WHERE ${whereSql}`,
    params
  );
  const total = countRes.rows[0]?.total || 0;

  params.push(limit, offset);
  const { rows } = await pool.query(
    `SELECT bt.id, bt.title,
            COALESCE(NULLIF(TRIM(bt.description), ''), NULLIF(TRIM(tps.description), ''), tps.title) AS description,
            bt.task_type, bt.participant_mode,
            bt.evaluation_mode, bt.status, bt.available_from, bt.due_at, bt.start_at,
            bt.end_at, bt.attempt_duration_minutes, bt.grace_minutes,
            bts.id AS submission_id, bts.status AS submission_status, bts.updated_at AS last_submitted_at,
            COALESCE(bts.student_marked_completed, false) AS student_marked_completed,
            sv.submitted_by, sub_user.full_name AS submitted_by_name,
            r.final_score AS published_score, r.published_at
       FROM batch_tasks bt
       JOIN task_participants tp ON tp.task_id = bt.id AND tp.student_id = $1
       LEFT JOIN task_group_members tgm ON tgm.task_id = bt.id AND tgm.student_id = $1 AND tgm.left_at IS NULL
       LEFT JOIN task_group_statement_map tgsm ON tgsm.task_id = bt.id AND tgsm.group_id = tgm.group_id
       LEFT JOIN task_problem_statements tps ON tps.id = tgsm.statement_id AND tps.task_id = bt.id
       LEFT JOIN batch_task_submissions bts
              ON bts.task_id = bt.id
             AND ((bt.participant_mode = 'group' AND bts.group_id = tgm.group_id)
               OR (bt.participant_mode = 'individual' AND bts.student_id = $1))
       LEFT JOIN submission_versions sv ON sv.id = bts.current_version_id AND sv.submission_id = bts.id
       LEFT JOIN users sub_user ON sub_user.id = sv.submitted_by
       LEFT JOIN batch_task_evaluation_results r
              ON r.submission_version_id = bts.current_version_id
             AND r.is_published = true
             AND r.published_at IS NOT NULL
      WHERE ${whereSql}
      ORDER BY COALESCE(bt.due_at, bt.end_at, bt.created_at) ASC
      LIMIT $${params.length - 1} OFFSET $${params.length}`,
    params
  );

  return {
    items: rows,
    pagination: { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) },
  };
}

/**
 * Lists groups and their active members for a Batch Task (paginated).
 */
async function listTaskGroups(pool, taskId, filters = {}) {
  const { page, limit, offset } = clampPagination(filters.page, filters.limit || 50);
  const countRes = await pool.query(
    'SELECT COUNT(*)::int AS total FROM task_groups WHERE task_id = $1 AND is_archived = false',
    [taskId]
  );
  const total = countRes.rows[0]?.total || 0;

  const { rows } = await pool.query(
    `SELECT tg.*,
            COALESCE(
              json_agg(
                json_build_object('student_id', tgm.student_id, 'full_name', u.full_name, 'email', u.email, 'role', tgm.role)
                ORDER BY tgm.joined_at ASC
              ) FILTER (WHERE tgm.id IS NOT NULL),
              '[]'::json
            ) AS members
       FROM task_groups tg
       LEFT JOIN task_group_members tgm ON tgm.group_id = tg.id AND tgm.task_id = tg.task_id AND tgm.left_at IS NULL
       LEFT JOIN users u ON u.id = tgm.student_id
      WHERE tg.task_id = $1 AND tg.is_archived = false
      GROUP BY tg.id
      ORDER BY tg.name ASC
      LIMIT $2 OFFSET $3`,
    [taskId, limit, offset]
  );

  return {
    items: rows,
    pagination: { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) },
  };
}

/**
 * Auto-builds groups of configurable size (default 5) inside a single transaction,
 * assigning the first member as leader after membership insertion (deferred-trigger safe).
 */
async function autoBuildGroups(pool, taskId, { group_size = 5 } = {}) {
  const size = Math.max(1, Math.min(50, parseInt(group_size, 10) || 5));
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows: [task] } = await client.query('SELECT * FROM batch_tasks WHERE id = $1 FOR UPDATE', [taskId]);
    if (!task) throw createHttpError(404, 'Task not found');
    if (task.status === 'live' || task.status === 'closed') {
      throw createHttpError(409, 'Cannot auto-rebuild groups once task is live');
    }

    // Archive existing active memberships & groups cleanly
    await client.query(
      'UPDATE task_group_members SET left_at = clock_timestamp() WHERE task_id = $1 AND left_at IS NULL',
      [taskId]
    );
    await client.query('UPDATE task_groups SET is_archived = true, leader_id = NULL WHERE task_id = $1', [taskId]);

    const { rows: participants } = await client.query(
      `SELECT tp.student_id,
              sp.college_id,
              COALESCE(sp.expected_graduation_year::text, sp.year::text, 'N/A') AS grad_year
         FROM task_participants tp
         JOIN student_profiles sp ON sp.user_id = tp.student_id
        WHERE tp.task_id = $1 AND tp.eligibility_status = 'eligible'
        ORDER BY sp.college_id ASC NULLS LAST, COALESCE(sp.expected_graduation_year::text, sp.year::text, 'N/A') ASC, tp.student_id ASC`,
      [taskId]
    );

    // Partition by (college_id, grad_year) so different colleges/batches never share a group
    const cohortBuckets = new Map();
    for (const p of participants) {
      const key = `${p.college_id || 'none'}::${p.grad_year || 'N/A'}`;
      if (!cohortBuckets.has(key)) cohortBuckets.set(key, []);
      cohortBuckets.get(key).push(p);
    }

    const createdGroups = [];
    let globalIdx = 0;
    for (const cohortList of cohortBuckets.values()) {
      for (let i = 0; i < cohortList.length; i += size) {
        const slice = cohortList.slice(i, i + size);
        globalIdx += 1;
        const { rows: [grp] } = await client.query(
          `INSERT INTO task_groups (task_id, name, leader_id, max_size)
           VALUES ($1, $2, NULL, $3) RETURNING *`,
          [taskId, `Group ${globalIdx}`, size]
        );
        for (let m = 0; m < slice.length; m++) {
          await client.query(
            `INSERT INTO task_group_members (task_id, group_id, student_id, role, joined_at)
             VALUES ($1, $2, $3, $4, clock_timestamp())`,
            [taskId, grp.id, slice[m].student_id, m === 0 ? 'leader' : 'member']
          );
        }
        if (slice.length > 0) {
          await client.query('UPDATE task_groups SET leader_id = $2 WHERE id = $1', [grp.id, slice[0].student_id]);
          grp.leader_id = slice[0].student_id;
        }
        createdGroups.push(grp);
      }
    }

    await client.query('COMMIT');
    return createdGroups;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Moves a student to another group transactionally (locking target group to enforce max_size),
 * preserving historical left_at without overlapping intervals.
 */
async function moveStudentGroup(pool, actor, taskId, { student_id, to_group_id, set_as_leader = false }) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows: [targetGrp] } = await client.query(
      'SELECT * FROM task_groups WHERE id = $1 AND task_id = $2 AND is_archived = false FOR UPDATE',
      [to_group_id, taskId]
    );
    if (!targetGrp) throw createHttpError(404, 'Target group not found');
    if (targetGrp.is_frozen) throw createHttpError(409, 'Group membership is frozen');

    const { rows: [cnt] } = await client.query(
      'SELECT COUNT(*)::int AS active_count FROM task_group_members WHERE group_id = $1 AND task_id = $2 AND left_at IS NULL',
      [to_group_id, taskId]
    );
    if (cnt.active_count >= targetGrp.max_size) {
      throw createHttpError(409, `Target group has reached max_size (${targetGrp.max_size})`);
    }

    // Enforce same-college & same-batch cohort isolation
    const { rows: [movingSp] } = await client.query(
      `SELECT college_id, COALESCE(expected_graduation_year::text, year::text, 'N/A') AS grad_year
         FROM student_profiles WHERE user_id = $1`,
      [student_id]
    );
    const { rows: targetCohorts } = await client.query(
      `SELECT DISTINCT sp.college_id, COALESCE(sp.expected_graduation_year::text, sp.year::text, 'N/A') AS grad_year
         FROM task_group_members tgm
         JOIN student_profiles sp ON sp.user_id = tgm.student_id
        WHERE tgm.group_id = $1 AND tgm.task_id = $2 AND tgm.left_at IS NULL`,
      [to_group_id, taskId]
    );
    if (movingSp && targetCohorts.length > 0) {
      const sameCohort = targetCohorts.every(
        (tc) => String(tc.college_id) === String(movingSp.college_id) && String(tc.grad_year) === String(movingSp.grad_year)
      );
      if (!sameCohort) {
        throw createHttpError(409, 'Cannot move student into a group from a different college or batch');
      }
    }

    await client.query(
      `UPDATE task_group_members SET left_at = clock_timestamp()
        WHERE task_id = $1 AND student_id = $2 AND left_at IS NULL`,
      [taskId, student_id]
    );
    await client.query(
      `INSERT INTO task_group_members (task_id, group_id, student_id, role, joined_at)
       VALUES ($1, $2, $3, $4, clock_timestamp() + interval '1 millisecond')`,
      [taskId, to_group_id, student_id, set_as_leader ? 'leader' : 'member']
    );
    if (set_as_leader) {
      await client.query('UPDATE task_groups SET leader_id = $2 WHERE id = $1', [to_group_id, student_id]);
    }
    await client.query(
      `INSERT INTO task_status_events (entity_type, entity_id, from_status, to_status, actor_id, reason)
       VALUES ('task_group_member', $1, 'moved', 'active', $2, $3)`,
      [to_group_id, actor.id, `Moved student ${student_id} to group ${to_group_id}`]
    );

    await client.query('COMMIT');
    return { moved: true, to_group_id, student_id };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Adds a problem statement to a task and optionally maps statements to groups/students.
 */
async function createProblemStatement(pool, taskId, {
  title,
  description = null,
  instruction_file_url = null,
  instruction_file_name = null,
  max_score = 100,
  evaluator_type = null,
  rubric_json = null,
  test_cases_json = null,
}) {
  if (!title || !String(title).trim()) throw createHttpError(400, 'Statement title is required');
  await ensureStatementColumns(pool);
  const parsedScore = Math.max(1, parseInt(max_score, 10) || 100);
  const { rows: [stmt] } = await pool.query(
    `INSERT INTO task_problem_statements (
       task_id, title, description, instruction_file_url, instruction_file_name,
       max_score, evaluator_type, rubric_json, test_cases_json
     )
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9::jsonb) RETURNING *`,
    [
      taskId,
      String(title).trim(),
      description,
      instruction_file_url,
      instruction_file_name,
      parsedScore,
      evaluator_type,
      rubric_json ? JSON.stringify(rubric_json) : null,
      test_cases_json ? JSON.stringify(test_cases_json) : null,
    ]
  );
  return stmt;
}

async function allocateStatements(pool, actor, taskId, { mode = 'even', mappings = [] } = {}) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows: [task] } = await client.query('SELECT * FROM batch_tasks WHERE id = $1 FOR UPDATE', [taskId]);
    if (!task) throw createHttpError(404, 'Task not found');

    const { rows: stmts } = await client.query(
      'SELECT id FROM task_problem_statements WHERE task_id = $1 AND is_archived = false ORDER BY id ASC',
      [taskId]
    );
    if (stmts.length === 0) throw createHttpError(400, 'No problem statements found for task');

    if (task.participant_mode === 'group') {
      if (mode === 'manual' && mappings.length > 0) {
        for (const m of mappings) {
          await client.query(
            `INSERT INTO task_group_statement_map (task_id, group_id, statement_id, mapped_by)
             VALUES ($1, $2, $3, $4)
             ON CONFLICT (task_id, group_id) DO UPDATE SET statement_id = EXCLUDED.statement_id, mapped_by = EXCLUDED.mapped_by`,
            [taskId, m.group_id, m.statement_id, actor.id]
          );
        }
      } else {
        const { rows: groups } = await client.query(
          'SELECT id FROM task_groups WHERE task_id = $1 AND is_archived = false ORDER BY name ASC',
          [taskId]
        );
        for (let i = 0; i < groups.length; i++) {
          const stmtId = stmts[i % stmts.length].id;
          await client.query(
            `INSERT INTO task_group_statement_map (task_id, group_id, statement_id, mapped_by)
             VALUES ($1, $2, $3, $4)
             ON CONFLICT (task_id, group_id) DO UPDATE SET statement_id = EXCLUDED.statement_id, mapped_by = EXCLUDED.mapped_by`,
            [taskId, groups[i].id, stmtId, actor.id]
          );
        }
      }
    } else {
      const { rows: students } = await client.query(
        "SELECT student_id FROM task_participants WHERE task_id = $1 AND eligibility_status = 'eligible' ORDER BY student_id ASC",
        [taskId]
      );
      for (let i = 0; i < students.length; i++) {
        const stmtId = stmts[i % stmts.length].id;
        await client.query(
          `INSERT INTO task_student_statement_map (task_id, student_id, statement_id, mapped_by)
           VALUES ($1, $2, $3, $4)
           ON CONFLICT (task_id, student_id) DO UPDATE SET statement_id = EXCLUDED.statement_id, mapped_by = EXCLUDED.mapped_by`,
          [taskId, students[i].student_id, stmtId, actor.id]
        );
      }
    }

    await client.query('COMMIT');
    return { allocated: true, mode };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Records an assigned judge's rubric score and recalculates canonical final_score
 * with configurable weights and tie-break order.
 */
async function submitJudgeScore(pool, judgeId, taskId, { submission_version_id, rubric_scores = {}, total_score, comments = null, auto_weight = 0.5, judge_weight = 0.5 }) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows: [assigned] } = await client.query(
      'SELECT id FROM task_judges WHERE task_id = $1 AND judge_id = $2',
      [taskId, judgeId]
    );
    if (!assigned) throw createHttpError(403, 'You are not an assigned judge for this task');

    await client.query(
      `INSERT INTO task_judge_evaluations (task_id, submission_version_id, judge_id, rubric_scores, total_score, comments)
       VALUES ($1, $2, $3, $4::jsonb, $5, $6)
       ON CONFLICT (submission_version_id, judge_id) DO UPDATE
         SET rubric_scores = EXCLUDED.rubric_scores, total_score = EXCLUDED.total_score, comments = EXCLUDED.comments`,
      [taskId, submission_version_id, judgeId, JSON.stringify(rubric_scores), total_score, comments]
    );

    const { rows: [agg] } = await client.query(
      'SELECT ROUND(AVG(total_score), 2) AS avg_judge FROM task_judge_evaluations WHERE submission_version_id = $1',
      [submission_version_id]
    );

    const { rows: [sub] } = await client.query(
      'SELECT submission_id FROM submission_versions WHERE id = $1 AND task_id = $2',
      [submission_version_id, taskId]
    );
    if (!sub) throw createHttpError(404, 'Submission version not found for this task');

    await client.query(
      `INSERT INTO batch_task_evaluation_results (
         task_id, submission_id, submission_version_id, judge_score, final_score, status
       ) VALUES ($1, $2, $3, $4, ROUND($4, 2), 'completed')
       ON CONFLICT (submission_version_id) DO UPDATE
         SET judge_score = EXCLUDED.judge_score,
             final_score = CASE
               WHEN batch_task_evaluation_results.auto_score IS NOT NULL
                 THEN ROUND((batch_task_evaluation_results.auto_score * $5) + (EXCLUDED.judge_score * $6), 2)
               ELSE EXCLUDED.judge_score
             END,
             status = 'completed'`,
      [taskId, sub.submission_id, submission_version_id, agg.avg_judge, auto_weight, judge_weight]
    );

    await client.query('COMMIT');
    return { judge_score: agg.avg_judge };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

async function getHackathonLeaderboard(pool, taskId, filters = {}) {
  const { page, limit, offset } = clampPagination(filters.page, filters.limit || 25);
  const { rows } = await pool.query(
    `SELECT tg.id AS group_id, tg.name AS group_name,
            r.final_score, r.judge_score, r.auto_score, sv.submitted_at
       FROM batch_task_evaluation_results r
       JOIN batch_task_submissions bts ON bts.id = r.submission_id AND bts.task_id = r.task_id
       JOIN submission_versions sv ON sv.id = r.submission_version_id
       LEFT JOIN task_groups tg ON tg.id = bts.group_id AND tg.task_id = bts.task_id
      WHERE r.task_id = $1 AND r.is_published = true AND r.published_at IS NOT NULL
      ORDER BY r.final_score DESC NULLS LAST, r.judge_score DESC NULLS LAST, sv.submitted_at ASC
      LIMIT $2 OFFSET $3`,
    [taskId, limit, offset]
  );
  return { items: rows, pagination: { page, limit } };
}

/**
 * Starts an individual timed attempt for a Weekly Task, locking task_participants
 * to enforce max_attempts (infra_failed does not consume an attempt) and computing
 * attempt_ends_at against due_at, end_at, and attempt_duration_minutes.
 */
async function startWeeklyAttempt(pool, taskId, studentId) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const { rows: [task] } = await client.query(
      `SELECT bt.*, tp.eligibility_status
         FROM batch_tasks bt
         JOIN task_participants tp ON tp.task_id = bt.id AND tp.student_id = $2
        WHERE bt.id = $1 AND bt.is_deleted = false
        FOR UPDATE OF tp`,
      [taskId, studentId]
    );
    if (!task || task.eligibility_status !== 'eligible') throw createHttpError(403, 'Not eligible for this task');
    if (!['live', 'scheduled'].includes(task.status)) throw createHttpError(403, 'Task is not active');

    const { rows: [gate] } = await client.query(
      `SELECT
         (available_from IS NULL OR clock_timestamp() >= available_from) AS avail_ok,
         (start_at IS NULL OR clock_timestamp() >= start_at) AS start_ok,
         (end_at IS NULL OR clock_timestamp() <= end_at) AS before_end,
         (due_at IS NULL OR clock_timestamp() <= due_at) AS before_due
       FROM batch_tasks WHERE id = $1`,
      [taskId]
    );
    if (!gate.avail_ok || !gate.start_ok) throw createHttpError(403, 'Task is not open yet');
    if (!gate.before_end || !gate.before_due) throw createHttpError(403, 'Task deadline has passed');

    const { rows: activeRows } = await client.query(
      `SELECT * FROM task_attempts
        WHERE task_id = $1 AND student_id = $2 AND status = 'in_progress'
        ORDER BY attempt_number DESC LIMIT 1`,
      [taskId, studentId]
    );
    if (activeRows.length > 0) {
      await client.query('COMMIT');
      return activeRows[0];
    }

    const { rows: [cnt] } = await client.query(
      `SELECT COUNT(*)::int AS used, COALESCE(MAX(attempt_number), 0)::int AS max_num
         FROM task_attempts
        WHERE task_id = $1 AND student_id = $2 AND status <> 'infra_failed'`,
      [taskId, studentId]
    );
    if (cnt.used >= task.max_attempts) throw createHttpError(403, 'Maximum attempts reached');

    const durationMins = task.attempt_duration_minutes || 60;
    const { rows: [attempt] } = await client.query(
      `INSERT INTO task_attempts (task_id, student_id, attempt_number, attempt_started_at, attempt_ends_at, status)
       VALUES (
         $1, $2, $3, clock_timestamp(),
         LEAST(
           COALESCE($4::timestamptz, 'infinity'::timestamptz),
           COALESCE($5::timestamptz, 'infinity'::timestamptz),
           clock_timestamp() + make_interval(mins => $6)
         ),
         'in_progress'
       )
       RETURNING *`,
      [taskId, studentId, cnt.max_num + 1, task.due_at, task.end_at, durationMins]
    );

    await client.query('COMMIT');
    return attempt;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Atomic, idempotent submission transaction handling concurrent first-time
 * group submissions via INSERT ... ON CONFLICT DO NOTHING -> SELECT ... FOR UPDATE,
 * fresh clock_timestamp() deadline checks, and immutable submission_versions.
 */
async function submitBatchTaskWork(pool, { taskId, studentId, attemptId = null, payload = {}, artifacts = [], idempotencyKey = null }) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const { rows: [task] } = await client.query(
      `SELECT bt.*, tp.eligibility_status
         FROM batch_tasks bt
         JOIN task_participants tp ON tp.task_id = bt.id AND tp.student_id = $2
        WHERE bt.id = $1 AND bt.is_deleted = false`,
      [taskId, studentId]
    );
    if (!task || task.eligibility_status !== 'eligible') throw createHttpError(403, 'Not eligible for this task');
    if (!['live', 'scheduled'].includes(task.status)) throw createHttpError(403, 'Task is not accepting submissions');

    let groupId = null;
    let rosterSnapshot = null;
    let statementId = null;

    if (task.participant_mode === 'group') {
      if (attemptId) throw createHttpError(400, 'Group submissions cannot reference individual attempts');
      const { rows: [grp] } = await client.query(
        `SELECT tg.id, tg.leader_id
           FROM task_group_members tgm
           JOIN task_groups tg ON tg.id = tgm.group_id AND tg.task_id = tgm.task_id
          WHERE tgm.task_id = $1 AND tgm.student_id = $2 AND tgm.left_at IS NULL`,
        [taskId, studentId]
      );
      if (!grp) throw createHttpError(403, 'You are not an active member of any group for this task');
      if (task.leader_only_submit && grp.leader_id !== studentId) {
        throw createHttpError(403, 'Only the group leader can submit for this task');
      }
      groupId = grp.id;

      const { rows: roster } = await client.query(
        `SELECT student_id, role, joined_at FROM task_group_members
          WHERE group_id = $1 AND task_id = $2 AND left_at IS NULL`,
        [groupId, taskId]
      );
      rosterSnapshot = roster;

      const { rows: [gMap] } = await client.query(
        'SELECT statement_id FROM task_group_statement_map WHERE task_id = $1 AND group_id = $2',
        [taskId, groupId]
      );
      statementId = gMap?.statement_id || null;
    } else {
      const { rows: [sMap] } = await client.query(
        'SELECT statement_id FROM task_student_statement_map WHERE task_id = $1 AND student_id = $2',
        [taskId, studentId]
      );
      statementId = sMap?.statement_id || null;
    }

    // Check fresh availability & earliest deadline inside the transaction
    let attemptEndsAt = null;
    if (attemptId) {
      const { rows: [att] } = await client.query(
        'SELECT attempt_ends_at FROM task_attempts WHERE id = $1 AND task_id = $2 AND student_id = $3',
        [attemptId, taskId, studentId]
      );
      if (!att) throw createHttpError(403, 'Invalid attempt for this student and task');
      attemptEndsAt = att.attempt_ends_at;
    }

    const { rows: [clockCheck] } = await client.query(
      `SELECT
         ($1::timestamptz IS NULL OR clock_timestamp() >= $1) AS avail_ok,
         ($2::timestamptz IS NULL OR clock_timestamp() >= $2) AS start_ok,
         LEAST($3::timestamptz, $4::timestamptz, $5::timestamptz) AS effective_deadline,
         (LEAST($3::timestamptz, $4::timestamptz, $5::timestamptz) IS NULL
          OR clock_timestamp() <= LEAST($3::timestamptz, $4::timestamptz, $5::timestamptz) + make_interval(mins => $6)) AS within_grace,
         (LEAST($3::timestamptz, $4::timestamptz, $5::timestamptz) IS NOT NULL
          AND clock_timestamp() > LEAST($3::timestamptz, $4::timestamptz, $5::timestamptz)) AS is_late`,
      [task.available_from, task.start_at, task.due_at, task.end_at, attemptEndsAt, task.grace_minutes || 0]
    );

    if (!clockCheck.avail_ok || !clockCheck.start_ok) throw createHttpError(403, 'Task is not open yet');
    if (!clockCheck.within_grace) throw createHttpError(403, 'Submission deadline and grace period have passed');

    // Step 1: Ensure parent submission container exists safely under concurrency
    if (groupId) {
      await client.query(
        `INSERT INTO batch_task_submissions (task_id, group_id, statement_id, status)
         VALUES ($1, $2, $3, 'draft') ON CONFLICT DO NOTHING`,
        [taskId, groupId, statementId]
      );
    } else {
      await client.query(
        `INSERT INTO batch_task_submissions (task_id, student_id, attempt_id, statement_id, status)
         VALUES ($1, $2, $3, $4, 'draft') ON CONFLICT DO NOTHING`,
        [taskId, studentId, attemptId, statementId]
      );
    }

    // Step 2: Lock parent submission row
    const { rows: [submission] } = await client.query(
      groupId
        ? 'SELECT * FROM batch_task_submissions WHERE task_id = $1 AND group_id = $2 FOR UPDATE'
        : 'SELECT * FROM batch_task_submissions WHERE task_id = $1 AND student_id = $2 AND attempt_id IS NOT DISTINCT FROM $3 FOR UPDATE',
      groupId ? [taskId, groupId] : [taskId, studentId, attemptId]
    );

    // Step 3: Idempotency check
    if (idempotencyKey) {
      const { rows: existing } = await client.query(
        'SELECT * FROM submission_versions WHERE submission_id = $1 AND idempotency_key = $2',
        [submission.id, idempotencyKey]
      );
      if (existing.length > 0) {
        await client.query('COMMIT');
        return { submission, version: existing[0], deduplicated: true };
      }
    }

    const { rows: [verMeta] } = await client.query(
      'SELECT COALESCE(MAX(version_number), 0)::int AS max_ver FROM submission_versions WHERE submission_id = $1',
      [submission.id]
    );
    const nextVersion = verMeta.max_ver + 1;
    const payloadJson = JSON.stringify(payload || {});
    const contentHash = crypto.createHash('sha256').update(payloadJson).digest('hex');

    const { rows: [version] } = await client.query(
      `INSERT INTO submission_versions (
        submission_id, task_id, version_number, submitted_by, submitted_at,
        submission_payload, content_hash, team_roster_snapshot, is_late, idempotency_key
      ) VALUES ($1, $2, $3, $4, clock_timestamp(), $5::jsonb, $6, $7::jsonb, $8, $9)
      RETURNING *`,
      [
        submission.id, taskId, nextVersion, studentId, payloadJson, contentHash,
        rosterSnapshot ? JSON.stringify(rosterSnapshot) : null,
        Boolean(clockCheck.is_late), idempotencyKey,
      ]
    );

    for (const art of artifacts) {
      const { rows: [savedArt] } = await client.query(
        `INSERT INTO submission_artifacts (version_id, artifact_type, url, file_key, mime_type, file_size_bytes, checksum_sha256)
         VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
        [
          version.id, art.artifact_type, art.url || null, art.file_key || null,
          art.mime_type || null, art.file_size_bytes || null, art.checksum_sha256 || null,
        ]
      );
      await client.query(
        `INSERT INTO submission_artifact_validations (artifact_id, validation_status)
         VALUES ($1, $2)`,
        [savedArt.id, art.validation_status || 'pending']
      );
    }

    const newStatus = clockCheck.is_late ? 'late_submitted' : (nextVersion > 1 ? 'resubmitted' : 'submitted');
    const { rows: [updatedSub] } = await client.query(
      `UPDATE batch_task_submissions
          SET current_version_id = $2, status = $3, updated_at = clock_timestamp()
        WHERE id = $1 RETURNING *`,
      [submission.id, version.id, newStatus]
    );

    await client.query('COMMIT');
    return { submission: updatedSub, version, deduplicated: false };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

async function previewEligibleStudents(pool, { college_ids = [], grad_years = [], subject_id = null } = {}) {
  const colleges = Array.isArray(college_ids) ? college_ids.filter(Boolean) : [];
  if (colleges.length === 0) return [];
  const rawYears = Array.isArray(grad_years) && grad_years.length > 0 ? grad_years.map(String) : null;
  const includeUnknown = rawYears ? rawYears.some((y) => y.toLowerCase() === 'unknown' || y.toLowerCase() === 'unknown batch') : false;
  const years = rawYears ? rawYears.filter((y) => y.toLowerCase() !== 'unknown' && y.toLowerCase() !== 'unknown batch') : null;
  const subj = subject_id || null;

  const { rows } = await pool.query(
    `SELECT DISTINCT u.id, u.full_name AS name, u.email, sp.college_id,
            c.name AS college_name,
            COALESCE(sp.expected_graduation_year::text, sp.year::text) AS grad_year
       FROM users u
       JOIN roles r ON r.id = u.role_id
       JOIN student_profiles sp ON sp.user_id = u.id
       LEFT JOIN colleges c ON c.id = sp.college_id
      WHERE u.deleted_at IS NULL
        AND r.role_key = 'STUDENT'
        AND sp.college_id = ANY($1::uuid[])
        AND (
          $2::text[] IS NULL
          OR COALESCE(sp.expected_graduation_year::text, sp.year::text) = ANY($2::text[])
          OR ($4::boolean AND sp.expected_graduation_year IS NULL AND sp.year IS NULL)
        )
        AND ($3::uuid IS NULL OR EXISTS (SELECT 1 FROM user_subjects us WHERE us.user_id = u.id AND us.subject_id = $3))
      ORDER BY u.full_name ASC NULLS LAST, u.email ASC`,
    [colleges, years && years.length > 0 ? years : (includeUnknown ? [] : null), subj, includeUnknown]
  );
  return rows;
}

async function saveCustomGroups(pool, actor, taskId, { groups = [] } = {}) {
  if (!Array.isArray(groups) || groups.length === 0) {
    throw createHttpError(400, 'At least one group is required');
  }
  const seenStudents = new Set();
  for (const g of groups) {
    const members = Array.from(new Set((Array.isArray(g.student_ids) ? g.student_ids : []).filter(Boolean)));
    for (const sid of members) {
      if (seenStudents.has(sid)) throw createHttpError(400, 'A student cannot belong to multiple groups');
      seenStudents.add(sid);
    }
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows: [task] } = await client.query('SELECT * FROM batch_tasks WHERE id = $1 FOR UPDATE', [taskId]);
    if (!task) throw createHttpError(404, 'Task not found');
    if (task.status === 'closed' || task.status === 'cancelled') {
      throw createHttpError(409, 'Cannot rebuild groups once task is closed');
    }
    if (task.status === 'live') {
      const { rows: [hasSub] } = await client.query(
        "SELECT 1 FROM batch_task_submissions WHERE task_id = $1 AND status <> 'not_started' LIMIT 1",
        [taskId]
      );
      if (hasSub) {
        throw createHttpError(409, 'Cannot rebuild groups after submissions have started');
      }
    }

    // Enforce same-college & same-batch cohort isolation for every group
    if (seenStudents.size > 0) {
      const { rows: spRows } = await client.query(
        `SELECT user_id, college_id, COALESCE(expected_graduation_year::text, year::text, 'N/A') AS grad_year
           FROM student_profiles
          WHERE user_id = ANY($1::uuid[])`,
        [Array.from(seenStudents)]
      );
      const cohortByStudent = new Map(
        spRows.map((r) => [String(r.user_id), `${r.college_id || 'none'}::${r.grad_year || 'N/A'}`])
      );
      for (const g of groups) {
        const members = Array.from(new Set((Array.isArray(g.student_ids) ? g.student_ids : []).filter(Boolean)));
        const groupCohorts = new Set(members.map((sid) => cohortByStudent.get(String(sid))).filter(Boolean));
        if (groupCohorts.size > 1) {
          throw createHttpError(400, 'All members in a group must belong to the same college and batch');
        }
      }
    }

    await client.query(
      'UPDATE task_group_members SET left_at = clock_timestamp() WHERE task_id = $1 AND left_at IS NULL',
      [taskId]
    );
    await client.query('UPDATE task_groups SET is_archived = true, leader_id = NULL WHERE task_id = $1', [taskId]);

    const createdGroups = [];
    for (let i = 0; i < groups.length; i++) {
      const g = groups[i];
      const members = Array.from(new Set((Array.isArray(g.student_ids) ? g.student_ids : []).filter(Boolean)));
      const maxSize = Math.max(1, Math.min(50, parseInt(g.max_size, 10) || members.length || 5));
      const groupName = String(g.name || `Group ${i + 1}`).trim() || `Group ${i + 1}`;
      const leaderId = members.includes(g.leader_id) ? g.leader_id : (members[0] || null);

      const { rows: [grp] } = await client.query(
        `INSERT INTO task_groups (task_id, name, leader_id, max_size)
         VALUES ($1, $2, NULL, $3) RETURNING *`,
        [taskId, groupName, maxSize]
      );

      for (const sid of members) {
        await client.query(
          `INSERT INTO task_group_members (task_id, group_id, student_id, role, joined_at)
           VALUES ($1, $2, $3, $4, clock_timestamp() + interval '1 millisecond')`,
          [taskId, grp.id, sid, sid === leaderId ? 'leader' : 'member']
        );
      }

      if (leaderId) {
        await client.query('UPDATE task_groups SET leader_id = $2 WHERE id = $1', [grp.id, leaderId]);
        grp.leader_id = leaderId;
      }
      createdGroups.push(grp);
    }

    await client.query(
      `INSERT INTO task_status_events (entity_type, entity_id, from_status, to_status, actor_id, reason)
       VALUES ('batch_task', $1, 'draft', 'groups_saved', $2, $3)`,
      [taskId, actor.id, `Saved ${createdGroups.length} custom group(s)`]
    );

    await client.query('COMMIT');
    return createdGroups;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

async function getManageTaskDetail(pool, actor, taskId) {
  const { rows: [task] } = await pool.query(
    'SELECT * FROM batch_tasks WHERE id = $1 AND is_deleted = false',
    [taskId]
  );
  if (!task) throw createHttpError(404, 'Batch task not found');
  if (actor.role !== 'admin' && task.created_by !== actor.id) {
    throw createHttpError(403, 'Only task creator or admin can view/edit this task');
  }

  await ensureStatementColumns(pool);
  const [stmtRes, targetRes, groupRes, quizRes] = await Promise.all([
    pool.query(
      `SELECT id, title, description, instruction_file_url, instruction_file_name,
              max_score, evaluator_type, rubric_json, test_cases_json
         FROM task_problem_statements
        WHERE task_id = $1
        ORDER BY id ASC`,
      [taskId]
    ),
    pool.query(
      'SELECT college_id, grad_year FROM task_college_targets WHERE task_id = $1',
      [taskId]
    ),
    pool.query(
      `SELECT tg.id, tg.name, tg.leader_id, tg.max_size, tgsm.statement_id,
              COALESCE(
                json_agg(
                  json_build_object(
                    'id', u.id,
                    'name', u.full_name,
                    'email', u.email,
                    'college_name', c.name,
                    'grad_year', COALESCE(sp.expected_graduation_year::text, sp.year::text)
                  ) ORDER BY tgm.joined_at ASC
                ) FILTER (WHERE u.id IS NOT NULL),
                '[]'::json
              ) AS members
         FROM task_groups tg
         LEFT JOIN task_group_statement_map tgsm ON tgsm.task_id = tg.task_id AND tgsm.group_id = tg.id
         LEFT JOIN task_group_members tgm ON tgm.group_id = tg.id AND tgm.task_id = tg.task_id AND tgm.left_at IS NULL
         LEFT JOIN users u ON u.id = tgm.student_id
         LEFT JOIN student_profiles sp ON sp.user_id = u.id
         LEFT JOIN colleges c ON c.id = sp.college_id
        WHERE tg.task_id = $1 AND tg.is_archived = false
        GROUP BY tg.id, tgsm.statement_id
        ORDER BY tg.name ASC`,
      [taskId]
    ),
    pool.query(
      `SELECT id, question_text, options_json AS options, correct_option_id, marks, order_index
         FROM task_quiz_questions
        WHERE task_id = $1
        ORDER BY order_index ASC`,
      [taskId]
    ),
  ]);

  return {
    task,
    statements: stmtRes.rows || [],
    college_targets: targetRes.rows || [],
    groups: groupRes.rows || [],
    quiz_questions: quizRes.rows || [],
  };
}

async function updateTaskDetails(pool, actor, taskId, payload = {}) {
  const { rows: [existing] } = await pool.query(
    'SELECT * FROM batch_tasks WHERE id = $1 AND is_deleted = false',
    [taskId]
  );
  if (!existing) throw createHttpError(404, 'Batch task not found');
  if (actor.role !== 'admin' && existing.created_by !== actor.id) {
    throw createHttpError(403, 'Only task creator or admin can edit this task');
  }

  const nextTitle = payload.title !== undefined ? String(payload.title).trim() : existing.title;
  if (!nextTitle) throw createHttpError(400, 'Task title cannot be empty');

  const nextDesc = payload.description !== undefined ? (payload.description ? String(payload.description) : null) : existing.description;
  const nextInstUrl = payload.instruction_file_url !== undefined ? (payload.instruction_file_url || null) : existing.instruction_file_url;
  const nextInstName = payload.instruction_file_name !== undefined ? (payload.instruction_file_name || null) : existing.instruction_file_name;
  const nextDueAt = payload.due_at !== undefined ? (payload.due_at || null) : existing.due_at;
  const nextStartAt = payload.start_at !== undefined ? (payload.start_at || null) : existing.start_at;
  const nextEndAt = payload.end_at !== undefined ? (payload.end_at || null) : existing.end_at;
  let nextStatus = payload.status !== undefined && VALID_TASK_STATUSES.has(payload.status) ? payload.status : existing.status;
  const effectiveCutoff = nextEndAt || nextDueAt;
  if (nextStatus === 'closed' && effectiveCutoff && new Date(effectiveCutoff).getTime() > Date.now()) {
    nextStatus = nextStartAt && new Date(nextStartAt).getTime() > Date.now() ? 'scheduled' : 'live';
  }
  const nextEvalType = payload.evaluator_type !== undefined ? (payload.evaluator_type || null) : existing.evaluator_type;
  const nextEvalMode = payload.evaluation_mode !== undefined ? payload.evaluation_mode : existing.evaluation_mode;
  const nextRubric = payload.rubric !== undefined ? payload.rubric : existing.rubric;
  const nextTestCases = payload.test_cases !== undefined ? payload.test_cases : existing.test_cases;
  assertPowerBiReference(nextEvalType, nextTestCases);
  const nextDeliverables = payload.allowed_deliverables !== undefined ? payload.allowed_deliverables : existing.allowed_deliverables;
  const nextGrace = payload.grace_minutes !== undefined ? (Number(payload.grace_minutes) || 0) : existing.grace_minutes;
  const nextLeaderOnly = payload.leader_only_submit !== undefined ? Boolean(payload.leader_only_submit) : existing.leader_only_submit;
  const nextPlagiarism = payload.plagiarism_check_enabled !== undefined ? Boolean(payload.plagiarism_check_enabled) : existing.plagiarism_check_enabled;
  const nextSubjectId = payload.subject_id !== undefined ? (payload.subject_id || null) : existing.subject_id;
  const nextTopicId = payload.topic_id !== undefined ? (payload.topic_id || null) : existing.topic_id;
  const nextScopeType = payload.scope_type !== undefined ? payload.scope_type : existing.scope_type;

  const { rows: [updated] } = await pool.query(
    `UPDATE batch_tasks
        SET title = $2,
            description = $3,
            instruction_file_url = $4,
            instruction_file_name = $5,
            due_at = $6,
            start_at = $7,
            end_at = $8,
            status = $9,
            evaluator_type = $10,
            evaluation_mode = $11,
            rubric = $12,
            test_cases = $13,
            allowed_deliverables = $14,
            grace_minutes = $15,
            leader_only_submit = $16,
            plagiarism_check_enabled = $17,
            subject_id = $18,
            topic_id = $19,
            scope_type = $20,
            updated_at = clock_timestamp()
      WHERE id = $1
      RETURNING *`,
    [
      taskId, nextTitle, nextDesc, nextInstUrl, nextInstName,
      nextDueAt, nextStartAt, nextEndAt, nextStatus, nextEvalType, nextEvalMode,
      nextRubric ? JSON.stringify(nextRubric) : null,
      nextTestCases ? JSON.stringify(nextTestCases) : null,
      nextDeliverables ? JSON.stringify(nextDeliverables) : null,
      nextGrace, nextLeaderOnly, nextPlagiarism,
      nextSubjectId, nextTopicId, nextScopeType,
    ]
  );

  if (updated.task_type === 'quiz' && (payload.start_at !== undefined || payload.end_at !== undefined)) {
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
      [taskId, nextStartAt, nextEndAt]
    );
    if (nextEndAt) {
      await pool.query(
        `UPDATE task_quiz_attempts
            SET ends_at = $2::timestamptz
          WHERE session_id IN (SELECT id FROM task_quiz_sessions WHERE task_id = $1)
            AND status = 'in_progress'`,
        [taskId, nextEndAt]
      );
    }
  }

  if (Array.isArray(payload.statements)) {
    await ensureStatementColumns(pool);
    for (const st of payload.statements) {
      if (!st?.title || !String(st.title).trim()) continue;
      if (st.id && /^[0-9a-f-]{36}$/i.test(String(st.id))) {
        await pool.query(
          `UPDATE task_problem_statements
              SET title = $3,
                  description = $4,
                  instruction_file_url = $5,
                  instruction_file_name = $6,
                  max_score = $7,
                  evaluator_type = $8,
                  rubric_json = $9,
                  test_cases_json = $10
            WHERE id = $1 AND task_id = $2`,
          [
            st.id, taskId, String(st.title).trim(), st.description || null,
            st.instruction_file_url || null, st.instruction_file_name || null,
            Number(st.max_score) || 100, st.evaluator_type || null,
            st.rubric_json ? JSON.stringify(st.rubric_json) : null,
            st.test_cases_json ? JSON.stringify(st.test_cases_json) : null,
          ]
        );
      } else {
        await pool.query(
          `INSERT INTO task_problem_statements (
            task_id, title, description, instruction_file_url, instruction_file_name,
            max_score, evaluator_type, rubric_json, test_cases_json
          ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
          [
            taskId, String(st.title).trim(), st.description || null,
            st.instruction_file_url || null, st.instruction_file_name || null,
            Number(st.max_score) || 100, st.evaluator_type || null,
            st.rubric_json ? JSON.stringify(st.rubric_json) : null,
            st.test_cases_json ? JSON.stringify(st.test_cases_json) : null,
          ]
        );
      }
    }
  }

  return updated;
}

async function softDeleteTask(pool, actor, taskId, { college_id = null, grad_year = null } = {}) {
  const { rows: [existing] } = await pool.query(
    'SELECT * FROM batch_tasks WHERE id = $1 AND is_deleted = false',
    [taskId]
  );
  if (!existing) throw createHttpError(404, 'Batch task not found');
  if (actor.role !== 'admin' && existing.created_by !== actor.id) {
    throw createHttpError(403, 'Only task creator or admin can delete this task');
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    if (college_id) {
      const normalizedYear = grad_year && String(grad_year).trim() && String(grad_year).trim() !== 'N/A'
        ? String(grad_year).trim()
        : null;

      await client.query(
        `DELETE FROM task_college_targets
          WHERE task_id = $1
            AND college_id = $2
            AND (grad_year IS NOT DISTINCT FROM $3)`,
        [taskId, college_id, normalizedYear]
      );

      await client.query(
        `UPDATE task_participants tp
            SET eligibility_status = 'removed'
           FROM student_profiles sp
          WHERE tp.task_id = $1
            AND tp.student_id = sp.user_id
            AND sp.college_id = $2
            AND ($3::text IS NULL OR COALESCE(sp.expected_graduation_year::text, sp.year::text) = $3)`,
        [taskId, college_id, normalizedYear]
      );

      await client.query(
        `UPDATE task_groups tg
            SET is_archived = true, leader_id = NULL
          WHERE tg.task_id = $1
            AND tg.is_archived = false
            AND EXISTS (
              SELECT 1 FROM task_group_members tgm
              JOIN student_profiles sp ON sp.user_id = tgm.student_id
              WHERE tgm.group_id = tg.id AND tgm.task_id = tg.task_id AND tgm.left_at IS NULL
                AND sp.college_id = $2
                AND ($3::text IS NULL OR COALESCE(sp.expected_graduation_year::text, sp.year::text) = $3)
            )
            AND NOT EXISTS (
              SELECT 1 FROM batch_task_submissions bts
              WHERE bts.group_id = tg.id AND bts.task_id = tg.task_id AND bts.status <> 'not_started'
            )`,
        [taskId, college_id, normalizedYear]
      );

      const { rows: [rem] } = await client.query(
        'SELECT COUNT(*)::int AS cnt FROM task_college_targets WHERE task_id = $1',
        [taskId]
      );
      if ((rem?.cnt || 0) > 0) {
        await client.query(
          `INSERT INTO task_status_events (entity_type, entity_id, from_status, to_status, actor_id, reason)
           VALUES ('batch_task_target', $1, $2, 'target_removed', $3, $4)`,
          [taskId, existing.status, actor.id, `Removed target college=${college_id} grad_year=${normalizedYear || 'ALL'}`]
        );
        await client.query('COMMIT');
        return { deleted: false, removedTarget: true, id: taskId };
      }
    }

    await client.query(
      `UPDATE batch_tasks
          SET is_deleted = true,
              status = 'cancelled',
              updated_at = clock_timestamp()
        WHERE id = $1`,
      [taskId]
    );
    await client.query(
      `INSERT INTO task_status_events (entity_type, entity_id, from_status, to_status, actor_id, reason)
       VALUES ('batch_task', $1, $2, 'deleted', $3, 'Task deleted from Batch Tasks Hub')`,
      [taskId, existing.status, actor.id]
    );
    await client.query('COMMIT');
    return { deleted: true, id: taskId };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

module.exports = {
  clampPagination,
  createDraftTask,
  listTasks,
  getManageTaskDetail,
  updateTaskDetails,
  softDeleteTask,
  getPrePublishValidation,
  scheduleOrPublishTask,
  getStudentTaskDetail,
  listStudentTasksOverview,
  listTaskGroups,
  autoBuildGroups,
  previewEligibleStudents,
  saveCustomGroups,
  moveStudentGroup,
  createProblemStatement,
  allocateStatements,
  submitJudgeScore,
  getHackathonLeaderboard,
  startWeeklyAttempt,
  submitBatchTaskWork,
};

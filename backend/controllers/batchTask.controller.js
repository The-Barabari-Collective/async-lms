const pool = require('../config/pg');
const { validateDeployedUrl } = require('../utils/deployedUrlGuard');
const { storeFile } = require('../services/fileStorageService');
const {
  createDraftTask,
  assertTaskAccess,
  assertParticipantAccess,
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
} = require('../services/batchTask.service');
const {
  addQuizQuestions,
  startQuizSession,
  joinOrResumeQuizAttempt,
  saveQuizAnswer,
  submitAndGradeQuizAttempt,
} = require('../services/quizSession.service');
const {
  runBatchTaskEvaluation,
  stopBatchTaskEvaluation,
  getBatchTaskResultsPaginated,
  getBatchTaskResultDetail,
  updateBatchTaskResultReview,
  setBatchTaskResultsPublished,
  requestBatchTaskRecheck,
} = require('../services/batchTaskEvaluation.service');

function handleErr(res, err) {
  const status = err.status || 500;
  if (status >= 500) console.error('[BatchTaskController]', err);
  return res.status(status).json({ success: false, message: err.message || 'Internal server error' });
}

exports.createTask = async (req, res) => {
  try {
    const task = await createDraftTask(pool, req.user, req.body || {});
    return res.status(201).json({ success: true, data: task });
  } catch (err) {
    return handleErr(res, err);
  }
};

exports.manageTasks = async (req, res) => {
  try {
    const result = await listTasks(pool, req.user, req.query || {});
    return res.json({ success: true, data: result.items, pagination: result.pagination });
  } catch (err) {
    return handleErr(res, err);
  }
};

exports.getManageDetail = async (req, res) => {
  try {
    const data = await getManageTaskDetail(pool, req.user, req.params.id);
    return res.json({ success: true, data });
  } catch (err) {
    return handleErr(res, err);
  }
};

exports.updateTask = async (req, res) => {
  try {
    const updated = await updateTaskDetails(pool, req.user, req.params.id, req.body || {});
    return res.json({ success: true, data: updated });
  } catch (err) {
    return handleErr(res, err);
  }
};

exports.deleteTask = async (req, res) => {
  try {
    const result = await softDeleteTask(pool, req.user, req.params.id, {
      college_id: req.query?.college_id || null,
      grad_year: req.query?.grad_year || null,
    });
    return res.json({ success: true, data: result });
  } catch (err) {
    return handleErr(res, err);
  }
};

exports.prePublishCheck = async (req, res) => {
  try {
    await assertTaskAccess(pool, req.user, req.params.id);
    const summary = await getPrePublishValidation(pool, req.params.id);
    return res.json({ success: true, data: summary });
  } catch (err) {
    return handleErr(res, err);
  }
};

exports.publishOrSchedule = async (req, res) => {
  try {
    const task = await scheduleOrPublishTask(pool, req.user, req.params.id, req.body || {});
    return res.json({ success: true, data: task });
  } catch (err) {
    return handleErr(res, err);
  }
};

exports.runEvaluation = async (req, res) => {
  try {
    await assertTaskAccess(pool, req.user, req.params.id);
    const result = await runBatchTaskEvaluation(pool, req.user, req.params.id, req.body || {});
    return res.json({ success: true, data: result });
  } catch (err) {
    return handleErr(res, err);
  }
};

exports.stopEvaluation = async (req, res) => {
  try {
    await assertTaskAccess(pool, req.user, req.params.id);
    const result = await stopBatchTaskEvaluation(pool, req.user, req.params.id);
    return res.json({ success: true, data: result });
  } catch (err) {
    return handleErr(res, err);
  }
};

exports.getTaskResults = async (req, res) => {
  try {
    await assertTaskAccess(pool, req.user, req.params.id);
    res.set('Cache-Control', 'no-store');
    const result = await getBatchTaskResultsPaginated(pool, req.params.id, req.query || {});
    return res.json({
      success: true,
      data: result.items,
      counts: result.counts,
      cohort_batches: result.cohort_batches,
      pagination: result.pagination,
    });
  } catch (err) {
    return handleErr(res, err);
  }
};

exports.getTaskResultDetail = async (req, res) => {
  try {
    await assertTaskAccess(pool, req.user, req.params.id);
    const detail = await getBatchTaskResultDetail(pool, req.params.id, req.params.submissionId);
    return res.json({ success: true, data: detail });
  } catch (err) {
    return handleErr(res, err);
  }
};

exports.reviewTaskResult = async (req, res) => {
  try {
    await assertTaskAccess(pool, req.user, req.params.id);
    const updated = await updateBatchTaskResultReview(pool, req.user, req.params.id, req.params.resultId, req.body || {});
    return res.json({ success: true, data: updated });
  } catch (err) {
    return handleErr(res, err);
  }
};

exports.publishResults = async (req, res) => {
  try {
    await assertTaskAccess(pool, req.user, req.params.id);
    const result = await setBatchTaskResultsPublished(pool, req.user, req.params.id, req.body || {});
    return res.json({ success: true, data: result });
  } catch (err) {
    return handleErr(res, err);
  }
};

exports.getGroups = async (req, res) => {
  try {
    await assertTaskAccess(pool, req.user, req.params.id);
    const result = await listTaskGroups(pool, req.params.id, req.query || {});
    return res.json({ success: true, data: result.items, pagination: result.pagination });
  } catch (err) {
    return handleErr(res, err);
  }
};

exports.buildGroups = async (req, res) => {
  try {
    await assertTaskAccess(pool, req.user, req.params.id);
    const groups = await autoBuildGroups(pool, req.params.id, req.body || {});
    return res.status(201).json({ success: true, data: groups });
  } catch (err) {
    return handleErr(res, err);
  }
};

exports.previewStudents = async (req, res) => {
  try {
    const students = await previewEligibleStudents(pool, req.body || {});
    return res.json({ success: true, data: students });
  } catch (err) {
    return handleErr(res, err);
  }
};

exports.saveGroups = async (req, res) => {
  try {
    await assertTaskAccess(pool, req.user, req.params.id);
    const groups = await saveCustomGroups(pool, req.user, req.params.id, req.body || {});
    return res.status(201).json({ success: true, data: groups });
  } catch (err) {
    return handleErr(res, err);
  }
};

exports.moveGroupMember = async (req, res) => {
  try {
    await assertTaskAccess(pool, req.user, req.params.id);
    const result = await moveStudentGroup(pool, req.user, req.params.id, req.body || {});
    return res.json({ success: true, data: result });
  } catch (err) {
    return handleErr(res, err);
  }
};

exports.addStatement = async (req, res) => {
  try {
    await assertTaskAccess(pool, req.user, req.params.id);
    const stmt = await createProblemStatement(pool, req.params.id, req.body || {});
    return res.status(201).json({ success: true, data: stmt });
  } catch (err) {
    return handleErr(res, err);
  }
};

exports.allocateStatements = async (req, res) => {
  try {
    await assertTaskAccess(pool, req.user, req.params.id);
    const result = await allocateStatements(pool, req.user, req.params.id, req.body || {});
    return res.json({ success: true, data: result });
  } catch (err) {
    return handleErr(res, err);
  }
};

exports.submitJudgeReview = async (req, res) => {
  try {
    await assertTaskAccess(pool, req.user, req.params.id);
    const result = await submitJudgeScore(pool, req.user.id, req.params.id, req.body || {});
    return res.json({ success: true, data: result });
  } catch (err) {
    return handleErr(res, err);
  }
};

exports.leaderboard = async (req, res) => {
  try {
    await assertParticipantAccess(pool, req.user, req.params.id);
    const result = await getHackathonLeaderboard(pool, req.params.id, req.query || {});
    return res.json({ success: true, data: result.items, pagination: result.pagination });
  } catch (err) {
    return handleErr(res, err);
  }
};

exports.addQuizQuestions = async (req, res) => {
  try {
    await assertTaskAccess(pool, req.user, req.params.id);
    const rows = await addQuizQuestions(pool, req.params.id, req.body?.questions || [], {
      replace: Boolean(req.body?.replace),
    });
    return res.status(201).json({ success: true, data: rows });
  } catch (err) {
    return handleErr(res, err);
  }
};

exports.startQuizSession = async (req, res) => {
  try {
    await assertTaskAccess(pool, req.user, req.params.id);
    const session = await startQuizSession(pool, req.params.id, req.body || {});
    return res.status(201).json({ success: true, data: session });
  } catch (err) {
    return handleErr(res, err);
  }
};

exports.joinQuizSession = async (req, res) => {
  try {
    const data = await joinOrResumeQuizAttempt(pool, req.params.sessionId, req.user.id);
    return res.json({ success: true, data });
  } catch (err) {
    return handleErr(res, err);
  }
};

exports.saveQuizAnswer = async (req, res) => {
  try {
    const data = await saveQuizAnswer(pool, req.params.sessionId, req.user.id, req.body || {});
    return res.json({ success: true, data });
  } catch (err) {
    return handleErr(res, err);
  }
};

exports.submitQuizAttempt = async (req, res) => {
  try {
    const data = await submitAndGradeQuizAttempt(pool, req.params.sessionId, req.user.id, req.body || {});
    return res.json({ success: true, data });
  } catch (err) {
    return handleErr(res, err);
  }
};

exports.getStudentOverview = async (req, res) => {
  try {
    const result = await listStudentTasksOverview(pool, req.user.id, req.query || {});
    return res.json({ success: true, data: result.items, pagination: result.pagination });
  } catch (err) {
    return handleErr(res, err);
  }
};

exports.getStudentDetail = async (req, res) => {
  try {
    const detail = await getStudentTaskDetail(pool, req.params.id, req.user.id);
    return res.json({ success: true, data: detail });
  } catch (err) {
    return handleErr(res, err);
  }
};

exports.startAttempt = async (req, res) => {
  try {
    const attempt = await startWeeklyAttempt(pool, req.params.id, req.user.id);
    return res.status(201).json({ success: true, data: attempt });
  } catch (err) {
    return handleErr(res, err);
  }
};

exports.uploadSubmissionFile = async (req, res) => {
  try {
    await assertParticipantAccess(pool, req.user, req.params.id);
    if (!req.file) {
      return res.status(400).json({ success: false, message: 'No file uploaded' });
    }
    const saved = await storeFile(req.file, {
      s3KeyPrefix: `batch-task-submissions/${req.params.id}`,
      localSubPath: 'batch-submissions',
    });
    return res.json({
      success: true,
      data: {
        url: saved.url,
        file_name: saved.name,
        mime_type: req.file.mimetype,
        file_size_bytes: req.file.size,
      },
    });
  } catch (err) {
    return handleErr(res, err);
  }
};

exports.submitWork = async (req, res) => {
  try {
    const { attempt_id = null, payload = {}, artifacts = [] } = req.body || {};
    for (const art of artifacts) {
      if (art?.artifact_type === 'deployed_url' && art?.url) {
        const check = await validateDeployedUrl(art.url);
        if (!check.valid) {
          return res.status(400).json({ success: false, message: check.reason });
        }
        art.validation_status = 'valid';
      }
    }
    const idempotencyKey = req.headers['x-idempotency-key'] || null;
    const result = await submitBatchTaskWork(pool, {
      taskId: req.params.id,
      studentId: req.user.id,
      attemptId: attempt_id,
      payload,
      artifacts,
      idempotencyKey,
    });
    return res.status(201).json({ success: true, data: result });
  } catch (err) {
    return handleErr(res, err);
  }
};

exports.toggleCompleted = async (req, res) => {
  try {
    const completed = Boolean(req.body?.completed);
    const { rows } = await pool.query(
      `UPDATE batch_task_submissions bts
          SET student_marked_completed = $3,
              updated_at = NOW()
        WHERE bts.task_id = $1
          AND (
            bts.student_id = $2
            OR (
              bts.group_id IS NOT NULL
              AND EXISTS (
                SELECT 1
                  FROM task_group_members tgm
                 WHERE tgm.group_id = bts.group_id
                   AND tgm.task_id = bts.task_id
                   AND tgm.student_id = $2
                   AND tgm.left_at IS NULL
              )
            )
          )
        RETURNING bts.id, bts.student_marked_completed`,
      [req.params.id, req.user.id, completed]
    );
    if (rows.length === 0) {
      return res.status(404).json({ success: false, message: 'Submit your work before marking this task as completed.' });
    }
    return res.json({ success: true, data: rows[0] });
  } catch (err) {
    return handleErr(res, err);
  }
};

exports.requestRecheck = async (req, res) => {
  try {
    const data = await requestBatchTaskRecheck(
      pool,
      req.user.id,
      req.params.id,
      req.params.resultId,
      req.body?.comment
    );
    return res.json({ success: true, data });
  } catch (err) {
    return handleErr(res, err);
  }
};

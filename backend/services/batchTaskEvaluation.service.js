const axios = require('axios');
const { clampPagination } = require('./batchTask.service');
const { presignS3Url } = require('../utils/s3');
const { applyResultLevelToCriterion, computeReviewReasons } = require('../utils/reviewQueueHelper');

const BATCH_EVALUATOR_TYPES = new Set(['javascript', 'visual', 'python', 'excel', 'sql', 'powerbi']);

function getEvaluatorBaseUrl() {
  return (process.env.CENTRAL_EVALUATOR_URL || 'http://127.0.0.1:4000').replace('localhost', '127.0.0.1');
}

function getEvaluatorHeaders() {
  return {
    'Content-Type': 'application/json',
    'x-api-key': process.env.CENTRAL_EVALUATOR_API_KEY || '',
  };
}

/**
 * Dispatches Batch Task submissions (all 4 non-quiz types) to code_evaluator
 * and records runs exclusively in batch_task_evaluations / batch_task_evaluation_runs /
 * batch_task_evaluation_results — zero mutations to Evaluation Center tables.
 */
async function runBatchTaskEvaluation(pool, actor, taskId, { scope = 'pending', submissionVersionIds = null, evaluatorTypeOverride = null } = {}) {
  const { rows: [task] } = await pool.query(
    'SELECT * FROM batch_tasks WHERE id = $1 AND is_deleted = false',
    [taskId]
  );
  if (!task) {
    const err = new Error('Batch task not found');
    err.status = 404;
    throw err;
  }
  if (task.task_type === 'quiz') {
    const err = new Error('Classroom quizzes use MCQ auto-grading, not code_evaluator');
    err.status = 400;
    throw err;
  }

  const versionParams = [taskId];
  let versionFilter = '';
  if (Array.isArray(submissionVersionIds) && submissionVersionIds.length > 0) {
    versionParams.push(submissionVersionIds);
    versionFilter = `AND sv.id = ANY($${versionParams.length}::uuid[])`;
  } else if (scope === 'pending') {
    versionFilter = `AND NOT EXISTS (
      SELECT 1 FROM batch_task_evaluation_results r
       WHERE r.submission_version_id = sv.id AND r.status = 'completed'
    )`;
  }

  const { rows: versions } = await pool.query(
    `SELECT bts.id AS submission_id, bts.student_id, bts.group_id,
            COALESCE(u.full_name, sub_user.full_name) AS student_name,
            sv.id AS version_id, sv.submitted_by, sv.submission_payload,
            tps.id AS statement_id, tps.title AS statement_title,
            tps.evaluator_type AS stmt_evaluator_type,
            tps.rubric_json AS stmt_rubric,
            tps.test_cases_json AS stmt_test_cases,
            COALESCE(
              json_agg(
                json_build_object('artifact_type', sa.artifact_type, 'url', sa.url, 'file_key', sa.file_key)
              ) FILTER (WHERE sa.id IS NOT NULL),
              '[]'::json
            ) AS artifacts
       FROM batch_task_submissions bts
       JOIN submission_versions sv ON sv.id = bts.current_version_id AND sv.submission_id = bts.id
       LEFT JOIN users u ON u.id = bts.student_id
       LEFT JOIN users sub_user ON sub_user.id = sv.submitted_by
       LEFT JOIN task_group_statement_map tgsm ON tgsm.task_id = bts.task_id AND tgsm.group_id = bts.group_id
       LEFT JOIN task_problem_statements tps ON tps.id = COALESCE(bts.statement_id, tgsm.statement_id) AND tps.task_id = bts.task_id
       LEFT JOIN submission_artifacts sa ON sa.version_id = sv.id
      WHERE bts.task_id = $1
        AND bts.current_version_id IS NOT NULL
        ${versionFilter}
      GROUP BY bts.id, sv.id, tps.id, u.full_name, sub_user.full_name`,
    versionParams
  );

  if (versions.length === 0) {
    return { evaluation: null, dispatchedCount: 0 };
  }

  const cleanOverride = evaluatorTypeOverride && String(evaluatorTypeOverride).trim().toLowerCase() !== 'auto'
    ? String(evaluatorTypeOverride).trim().toLowerCase()
    : null;
  const hasAnyEvaluator = Boolean(cleanOverride) || Boolean(task.evaluator_type) || versions.some((v) => Boolean(v.stmt_evaluator_type));
  if (!hasAnyEvaluator) {
    const err = new Error('No evaluator_type configured for this task');
    err.status = 400;
    throw err;
  }

  const { rows: [evalRow] } = await pool.query(
    `INSERT INTO batch_task_evaluations (
      task_id, run_number, evaluation_mode, evaluator_type, status, created_by
    ) VALUES (
      $1,
      COALESCE((SELECT MAX(run_number) FROM batch_task_evaluations WHERE task_id = $1), 0) + 1,
      $2, $3, 'running', $4
    ) RETURNING *`,
    [taskId, task.evaluation_mode, cleanOverride || task.evaluator_type || 'multi_statement', actor.id]
  );

  const baseUrl = getEvaluatorBaseUrl();
  const headers = getEvaluatorHeaders();
  let dispatchedCount = 0;

  const normalizeSubmissionUrl = async (raw) => {
    const link = (raw || '').trim();
    if (!link) return null;
    if (link.includes('.amazonaws.com/')) {
      return await presignS3Url(link).catch(() => link);
    }
    if (link.includes('drive.google.com') || link.includes('docs.google.com')) {
      const m = link.match(/\/file\/d\/([a-zA-Z0-9_-]+)/) ||
                link.match(/[?&]id=([a-zA-Z0-9_-]+)/) ||
                link.match(/\/d\/([a-zA-Z0-9_-]+)/);
      if (m && m[1]) return `https://drive.google.com/uc?export=download&id=${m[1]}`;
    }
    if (link.includes('github.com') && link.includes('/blob/')) {
      const m = link.match(/^(https?:\/\/github\.com\/[^/]+\/[^/]+)(?:\/blob\/.*)?/i);
      if (m && m[1]) return m[1];
    }
    if (link.includes('raw.githubusercontent.com')) {
      try {
        const parts = new URL(link).pathname.split('/').filter(Boolean);
        if (parts.length >= 2) return `https://github.com/${parts[0]}/${parts[1]}`;
      } catch {}
    }
    if (link.includes('.github.io')) {
      try {
        const parsed = new URL(link);
        const host = parsed.hostname.toLowerCase();
        if (host.endsWith('.github.io')) {
          const username = host.replace('.github.io', '');
          const parts = parsed.pathname.split('/').filter(Boolean);
          const repo = parts[0] || `${username}.github.io`;
          return `https://github.com/${username}/${repo}`;
        }
      } catch {}
    }
    return link;
  };

  const extractInputs = async (v) => {
    const arts = Array.isArray(v.artifacts) ? v.artifacts : [];
    const rawGithub = arts.find((a) => a.artifact_type === 'github')?.url || null;
    const deployedUrl = arts.find((a) => a.artifact_type === 'deployed_url')?.url || null;
    const rawFile = arts.find((a) => ['zip', 'url', 'docs'].includes(a.artifact_type))?.url || null;
    const rawShots = arts.filter((a) => a.artifact_type === 'screenshot' && a.url);
    const github = await normalizeSubmissionUrl(rawGithub);
    const presignedFile = await normalizeSubmissionUrl(rawFile);
    const screenshots = await Promise.all(
      rawShots.slice(0, 10).map(async (a) => ({ name: a.file_name || 'screenshot.png', url: await normalizeSubmissionUrl(a.url) }))
    );
    return {
      repoUrl: github || presignedFile,
      fileUrl: presignedFile || github,
      deployedUrl,
      screenshots,
    };
  };

  // Group versions by effective statement (or task default) so each statement uses its own evaluator, rubric & test cases
  const buckets = new Map();
  for (const v of versions) {
    const key = cleanOverride ? '__override__' : (v.statement_id || '__task__');
    if (!buckets.has(key)) buckets.set(key, []);
    buckets.get(key).push(v);
  }

  const postEvaluate = async (payload) => {
    try {
      return await axios.post(`${baseUrl}/evaluate`, payload, { headers, timeout: 45000 });
    } catch (apiErr) {
      await pool.query("UPDATE batch_task_evaluations SET status = 'failed' WHERE id = $1", [evalRow.id]).catch(() => {});
      if (apiErr.response) {
        const err = new Error(apiErr.response.data?.error || apiErr.response.data?.message || 'Evaluator rejected request');
        err.status = apiErr.response.status >= 400 && apiErr.response.status < 500 ? 400 : 502;
        throw err;
      }
      const err = new Error(`Central Evaluator (code_evaluator) is unreachable at ${baseUrl}. Please start code_evaluator on port 4000.`);
      err.status = 503;
      throw err;
    }
  };

  for (const bucketVersions of buckets.values()) {
    const sample = bucketVersions[0];
    const evalType = cleanOverride || String(sample.stmt_evaluator_type || task.evaluator_type || '').toLowerCase();
    if (!evalType) continue;
    const effectiveRubric = sample.stmt_rubric || task.rubric || undefined;
    const effectiveTests = sample.stmt_test_cases || task.test_cases || undefined;
    const effectiveTitle = sample.statement_title ? `${task.title} — ${sample.statement_title}` : task.title;

    if (BATCH_EVALUATOR_TYPES.has(evalType)) {
      let formattedPowerBi = null;
      if (evalType === 'powerbi') {
        let tcObj = effectiveTests;
        if (typeof tcObj === 'string') {
          try { tcObj = JSON.parse(tcObj); } catch { tcObj = null; }
        }
        const refUrl = String(tcObj?.referencePack?.sourceUrl || tcObj?.referenceDocUrl || '').trim();
        if (!refUrl) {
          const err = new Error('Power BI evaluation cannot start without a Reference Document / Google Drive link.');
          err.status = 400;
          throw err;
        }
        const manifestObj = tcObj && typeof tcObj === 'object' && !Array.isArray(tcObj)
          ? tcObj
          : { testCases: Array.isArray(tcObj) ? tcObj : [] };
        const tcList = Array.isArray(manifestObj.testCases) ? manifestObj.testCases : [];
        let rList = effectiveRubric;
        if (typeof rList === 'string') {
          try { rList = JSON.parse(rList); } catch { rList = []; }
        }
        const rawCrit = Array.isArray(rList) ? rList : (Array.isArray(rList?.criteria) ? rList.criteria : []);
        const criteria = rawCrit.map((c, idx) => {
          const cid = c.criterion_id || c.id || `crit_${idx + 1}`;
          const cname = String(c.name || c.title || `Criterion ${idx + 1}`).trim();
          const matchedIds = tcList
            .filter((t) => String(t.criterion_id || '') === String(cid) || String(t.criterion || '').trim().toLowerCase() === cname.toLowerCase())
            .map((t) => t.test_id)
            .filter(Boolean);
          return {
            criterion_id: cid,
            name: cname,
            weight: Number(c.weight ?? c.max_marks ?? c.score ?? 0),
            max_marks: Number(c.max_marks ?? c.weight ?? c.score ?? 0),
            test_case_ids: Array.from(new Set([...(Array.isArray(c.test_case_ids) ? c.test_case_ids : []), ...matchedIds])),
            ...(c.aggregation_policy ? { aggregation_policy: c.aggregation_policy } : {}),
          };
        });
        formattedPowerBi = { rubric: { criteria }, manifest: manifestObj, testCases: tcList };
      }

      const chunkSize = (evalType === 'excel' || evalType === 'powerbi') ? 25 : bucketVersions.length;
      for (let i = 0; i < bucketVersions.length; i += chunkSize) {
        const chunk = bucketVersions.slice(i, i + chunkSize);
        const submissionsPayload = await Promise.all(
          chunk.map(async (v) => {
            const inp = await extractInputs(v);
            return {
              submissionId: v.version_id,
              repoUrl: inp.repoUrl,
              fileUrl: inp.fileUrl,
              deployedUrl: inp.deployedUrl,
              screenshots: inp.screenshots,
              studentName: v.student_name || undefined,
              studentId: v.student_id || v.submitted_by || undefined,
            };
          })
        );
        const payload = {
          type: evalType,
          assignmentId: task.id,
          assignmentTitle: effectiveTitle,
          rubric: formattedPowerBi ? formattedPowerBi.rubric : effectiveRubric,
          rubricText: effectiveRubric ? JSON.stringify(effectiveRubric) : 'Standard evaluation',
          testCases: formattedPowerBi ? formattedPowerBi.testCases : effectiveTests,
          ...(formattedPowerBi ? { manifest: formattedPowerBi.manifest } : {}),
          expectedUrl: task.expected_url || 'https://example.com',
          skipCache: true,
          reEvaluate: true,
          submissions: submissionsPayload,
        };

        const resp = await postEvaluate(payload);
        const jobs = resp.data?.jobs || (resp.data?.jobId ? [resp.data] : []);
        for (let j = 0; j < chunk.length; j++) {
          const v = chunk[j];
          const jobId = jobs[j]?.jobId || jobs[j]?.id || `bt-${evalRow.id}-${v.version_id}`;
          await recordEvaluationRunAndCanonicalResult(pool, {
            evaluationId: evalRow.id,
            taskId: task.id,
            submissionId: v.submission_id,
            versionId: v.version_id,
            jobId,
          });
          dispatchedCount++;
        }
      }
    } else {
      const formattedRubric = Array.isArray(effectiveRubric)
        ? { criteria: effectiveRubric }
        : effectiveRubric && Array.isArray(effectiveRubric.criteria)
          ? effectiveRubric
          : { criteria: [{ name: 'Overall Implementation', weight: 100 }] };

      for (const v of bucketVersions) {
        const inp = await extractInputs(v);
        const resp = await postEvaluate({
          type: evalType,
          submissionId: v.version_id,
          repoUrl: inp.repoUrl,
          deployedUrl: inp.deployedUrl,
          rubric: formattedRubric,
        });
        const jobId = resp.data?.jobId || resp.data?.id || `bt-${evalRow.id}-${v.version_id}`;
        await recordEvaluationRunAndCanonicalResult(pool, {
          evaluationId: evalRow.id,
          taskId: task.id,
          submissionId: v.submission_id,
          versionId: v.version_id,
          jobId,
        });
        dispatchedCount++;
      }
    }
  }

  return { evaluation: evalRow, dispatchedCount };
}

async function recordEvaluationRunAndCanonicalResult(pool, { evaluationId, taskId, submissionId, versionId, jobId }) {
  const { rows: [run] } = await pool.query(
    `INSERT INTO batch_task_evaluation_runs (
      evaluation_id, task_id, submission_version_id, job_id, status, started_at
    ) VALUES ($1, $2, $3, $4, 'pending', clock_timestamp())
    ON CONFLICT (job_id) DO UPDATE SET status = EXCLUDED.status
    RETURNING id`,
    [evaluationId, taskId, versionId, jobId]
  );

  await pool.query(
    `INSERT INTO batch_task_evaluation_results (
      task_id, submission_id, submission_version_id, latest_run_id, status
    ) VALUES ($1, $2, $3, $4, 'queued')
    ON CONFLICT (submission_version_id) DO UPDATE
      SET latest_run_id = EXCLUDED.latest_run_id,
          status = 'queued',
          auto_score = NULL,
          judge_score = NULL,
          final_score = NULL,
          feedback = NULL,
          failure_reason = NULL`,
    [taskId, submissionId, versionId, run.id]
  );
}

/**
 * Polls code_evaluator (/jobs/batch-status + /status/:type/:jobId fallback) for any
 * queued/running Batch Task results and persists completed scores/feedback or failure
 * reasons into PostgreSQL.
 */
const syncInFlight = new Map();
const lastSyncAt = new Map();
const SYNC_TTL_MS = 4000;

async function syncQueuedRunsWithEvaluator(pool, taskId) {
  const key = String(taskId);
  if (syncInFlight.has(key)) return syncInFlight.get(key);
  if (Date.now() - (lastSyncAt.get(key) || 0) < SYNC_TTL_MS) return;
  const p = _syncQueuedRunsWithEvaluatorImpl(pool, taskId).finally(() => {
    syncInFlight.delete(key);
    lastSyncAt.set(key, Date.now());
  });
  syncInFlight.set(key, p);
  return p;
}

async function _syncQueuedRunsWithEvaluatorImpl(pool, taskId) {
  const { rows: queued } = await pool.query(
    `SELECT r.id AS result_id, run.id AS run_id, run.job_id,
            COALESCE(e.evaluator_type, bt.evaluator_type) AS evaluator_type
       FROM batch_task_evaluation_results r
       JOIN batch_task_evaluation_runs run ON run.id = r.latest_run_id
       LEFT JOIN batch_task_evaluations e ON e.id = run.evaluation_id
       LEFT JOIN batch_tasks bt ON bt.id = r.task_id
      WHERE r.task_id = $1
        AND r.status IN ('queued', 'running', 'pending')
        AND run.job_id IS NOT NULL`,
    [taskId]
  );
  if (queued.length === 0) return;

  const baseUrl = getEvaluatorBaseUrl();
  const headers = getEvaluatorHeaders();

  const inferType = (item) => {
    const jid = String(item.job_id || '');
    if (jid.includes('-')) {
      const prefix = jid.split('-')[0].toLowerCase();
      if (prefix === 'js') return 'javascript';
      if (['visual', 'javascript', 'python', 'excel', 'sql', 'powerbi', 'react', 'backend', 'fullstack'].includes(prefix)) {
        return prefix;
      }
    }
    return String(item.evaluator_type || '').toLowerCase() || undefined;
  };

  // Group by evaluator type and query /jobs/batch-status in one call per type
  const byType = new Map();
  for (const item of queued) {
    const t = inferType(item) || '__default__';
    if (!byType.has(t)) byType.set(t, []);
    byType.get(t).push(item);
  }

  const batchMap = new Map();
  for (const [t, items] of byType.entries()) {
    try {
      const resp = await axios.post(
        `${baseUrl}/jobs/batch-status`,
        { type: t === '__default__' ? undefined : t, jobIds: items.map((i) => i.job_id) },
        { headers, timeout: 10000 }
      );
      if (resp.data?.success && Array.isArray(resp.data.statuses)) {
        for (const s of resp.data.statuses) {
          if (s && s.id) batchMap.set(String(s.id), s);
        }
      }
    } catch {
      // fall through to individual status lookup if needed
    }
  }

  await Promise.allSettled(
    queued.map(async (item) => {
      try {
        let data = batchMap.get(String(item.job_id)) || null;
        if (!data) {
          const t = inferType(item);
          if (t) {
            const fallbackUrl = `${baseUrl}/jobs/${encodeURIComponent(t)}/${encodeURIComponent(item.job_id)}`;
            const resp = await axios.get(fallbackUrl, { headers, timeout: 5000 });
            data = resp.data?.job || resp.data || null;
          }
        }
        if (!data) return;

        const extractFinal = (d) => {
          const candidates = [
            d?.result?.results,
            d?.result?.evaluation,
            d?.result?.result,
            d?.result,
          ];
          const resData = candidates.find((c) => {
            if (!c) return false;
            if (Array.isArray(c)) return c.length > 0;
            return typeof c === 'object' && Object.keys(c).length > 0;
          }) || {};
          return Array.isArray(resData) ? resData[0] : resData;
        };

        const st = String(data.status || data.state || '').toLowerCase();
        if (st === 'completed' || st === 'evaluated') {
          let finalData = extractFinal(data);

          // BullMQ can briefly report state=completed before returnvalue flushes to Redis.
          if (!finalData || (typeof finalData === 'object' && Object.keys(finalData).length === 0)) {
            const t = inferType(item);
            if (t) {
              await new Promise((r) => setTimeout(r, 1200));
              try {
                const retryResp = await axios.get(
                  `${baseUrl}/jobs/${encodeURIComponent(t)}/${encodeURIComponent(item.job_id)}`,
                  { headers, timeout: 5000 }
                );
                const retryData = retryResp.data?.job || retryResp.data || null;
                if (retryData) {
                  data = retryData;
                  finalData = extractFinal(data);
                }
              } catch {
                // fall through
              }
            }
          }

          if (!finalData || (typeof finalData === 'object' && Object.keys(finalData).length === 0)) {
            const ageMs = data?.processedOn ? Date.now() - Number(data.processedOn) : 0;
            if (ageMs > 0 && ageMs < 15000) return;
            const reason = 'Grader returned empty evaluation result';
            await pool.query(
              "UPDATE batch_task_evaluation_runs SET status = 'failed', finished_at = clock_timestamp(), failure_reason = $2 WHERE id = $1",
              [item.run_id, reason]
            );
            await pool.query(
              "UPDATE batch_task_evaluation_results SET status = 'failed', failure_reason = $2 WHERE id = $1",
              [item.result_id, reason]
            );
            return;
          }

          const isConfigOrNotEvaluable =
            finalData?.evaluation_status === 'EVALUATION_ERROR' ||
            finalData?.evaluation_status === 'NOT_EVALUABLE';
          let rawScore = isConfigOrNotEvaluable
            ? null
            : (finalData?.totalScore ??
               finalData?.finalScore ??
               finalData?.score ??
               finalData?.marks ??
               finalData?.overallScore ??
               finalData?.percentage ??
               data.result?.score ??
               data.result?.totalScore ??
               data.score ??
               null);
          if (rawScore !== null && typeof rawScore === 'object' && rawScore.score !== undefined) {
            rawScore = rawScore.score;
          }
          let numericScore = rawScore !== null && Number.isFinite(Number(rawScore)) ? Number(rawScore) : null;

          let feedbackObj =
            finalData?.rubricFeedback ||
            finalData?.feedback ||
            finalData?.error ||
            'Evaluation completed.';
          if (typeof feedbackObj === 'string') {
            try {
              const parsedFb = JSON.parse(feedbackObj);
              feedbackObj = parsedFb && typeof parsedFb === 'object'
                ? parsedFb
                : { summary: feedbackObj.trim() || 'Evaluation completed.', strengths: [], issues: [], breakdown: [] };
            } catch {
              feedbackObj = { summary: feedbackObj.trim() || 'Evaluation completed.', strengths: [], issues: [], breakdown: [] };
            }
          }

          if (feedbackObj && typeof feedbackObj === 'object') {
            if (!feedbackObj.cell_evidence && (finalData?.cell_evidence || finalData?.assertion_results)) {
              feedbackObj.cell_evidence = finalData.cell_evidence || finalData.assertion_results;
            }
            const bList = feedbackObj.breakdown || feedbackObj.rubric_breakdown;
            if (Array.isArray(bList) && bList.length > 0) {
              const bMax = bList.reduce((acc, it) => acc + Number(it.max ?? it.max_marks ?? it.weight ?? 0), 0);
              const bSum = bList.reduce((acc, it) => acc + Number(it.awarded ?? it.score ?? it.points ?? it.marks ?? 0), 0);
              if (bMax > 0) {
                numericScore = Math.min(100, Math.round((bSum / bMax) * 100 * 100) / 100);
              } else if (bSum > 0) {
                numericScore = Math.min(100, Math.round(bSum * 100) / 100);
              }
            }
          }

          const bList = feedbackObj && typeof feedbackObj === 'object' ? (feedbackObj.breakdown || feedbackObj.rubric_breakdown) : null;
          const hasScoredBreakdown = Array.isArray(bList) && bList.some((it) => Number(it?.awarded ?? it?.score ?? it?.points ?? it?.marks ?? 0) > 0);
          const isExplicitFailure =
            isConfigOrNotEvaluable ||
            finalData?.evaluation_status === 'FAILED' ||
            finalData?.success === false ||
            (finalData?.status === 'failed' && finalData?.evaluation_status !== 'COMPLETED' && Number(numericScore || 0) === 0 && !hasScoredBreakdown);

          if (isExplicitFailure) {
            const reason = String(finalData?.error || feedbackObj?.summary || finalData?.message || 'Evaluation failed');
            await pool.query(
              "UPDATE batch_task_evaluation_runs SET status = 'failed', finished_at = clock_timestamp(), failure_reason = $2 WHERE id = $1",
              [item.run_id, reason]
            );
            await pool.query(
              "UPDATE batch_task_evaluation_results SET status = 'failed', failure_reason = $2, feedback = $3::jsonb WHERE id = $1",
              [item.result_id, reason, JSON.stringify(feedbackObj)]
            );
            return;
          }

          await Promise.all([
            pool.query(
              "UPDATE batch_task_evaluation_runs SET status = 'completed', finished_at = clock_timestamp() WHERE id = $1",
              [item.run_id]
            ),
            pool.query(
              `UPDATE batch_task_evaluation_results
                  SET status = 'completed',
                      auto_score = $2,
                      judge_score = NULL,
                      final_score = $2,
                      feedback = $3::jsonb,
                      failure_reason = NULL
                WHERE id = $1`,
              [item.result_id, numericScore, JSON.stringify(feedbackObj)]
            ),
          ]);
        } else if (st === 'failed' || st === 'error') {
          const reason = String(data.failedReason || data.error || data.result?.error || data.message || 'Evaluation failed');
          await pool.query(
            "UPDATE batch_task_evaluation_runs SET status = 'failed', finished_at = clock_timestamp(), failure_reason = $2 WHERE id = $1",
            [item.run_id, reason]
          );
          await pool.query(
            "UPDATE batch_task_evaluation_results SET status = 'failed', failure_reason = $2 WHERE id = $1",
            [item.result_id, reason]
          );
        }
      } catch {
        // evaluator unreachable or job still pending; keep queued for next poll
      }
    })
  );
}

/**
 * Paginated Batch Tasks Results query (isolated from Evaluation Center)
 * with cohort summary, filter pill counts, sort, and submission links.
 */
async function getBatchTaskResultsPaginated(pool, taskId, filters = {}) {
  await syncQueuedRunsWithEvaluator(pool, taskId).catch(() => {});
  const { page, limit, offset } = clampPagination(filters.page, filters.limit);

  if (String(filters.include_pending || '') === 'true') {
    const { rows: [taskRow] } = await pool.query(
      'SELECT participant_mode FROM batch_tasks WHERE id = $1 AND is_deleted = false',
      [taskId]
    );
    if (taskRow?.participant_mode === 'group') {
      const gParams = [taskId];
      const gWhere = ['tg.task_id = $1', 'tg.is_archived = false'];
      if (filters.college_id) {
        gParams.push(String(filters.college_id).trim());
        gWhere.push(`sp.college_id = $${gParams.length}`);
      }
      if (filters.grad_year) {
        gParams.push(String(filters.grad_year).trim());
        gWhere.push(`COALESCE(sp.expected_graduation_year::text, sp.year::text) = $${gParams.length}`);
      }
      const gJoins = `
        FROM task_groups tg
        LEFT JOIN batch_task_submissions bts ON bts.task_id = tg.task_id AND bts.group_id = tg.id
        LEFT JOIN submission_versions sv ON sv.id = bts.current_version_id AND sv.submission_id = bts.id
        LEFT JOIN users sub_user ON sub_user.id = sv.submitted_by
        LEFT JOIN student_profiles sp ON sp.user_id = COALESCE(
          tg.leader_id,
          sv.submitted_by,
          (SELECT tgm2.student_id FROM task_group_members tgm2
            WHERE tgm2.group_id = tg.id AND tgm2.task_id = tg.task_id AND tgm2.left_at IS NULL
            ORDER BY tgm2.joined_at ASC LIMIT 1)
        )
        LEFT JOIN colleges c ON c.id = sp.college_id
      `;
      const gWhereSql = gWhere.join(' AND ');
      const countRes = await pool.query(`SELECT COUNT(*)::int AS total ${gJoins} WHERE ${gWhereSql}`, gParams);
      const total = countRes.rows[0]?.total || 0;

      gParams.push(limit, offset);
      const { rows } = await pool.query(
        `SELECT COALESCE(bts.id, tg.id) AS submission_id,
                bts.student_id,
                tg.id AS group_id,
                CASE WHEN sv.id IS NOT NULL THEN COALESCE(bts.status, 'submitted') ELSE 'pending' END AS submission_status,
                bts.current_version_id,
                sv.version_number,
                CASE WHEN sv.id IS NOT NULL THEN sv.submitted_at ELSE NULL END AS submitted_at,
                CASE WHEN sv.id IS NOT NULL THEN sv.submitted_by ELSE NULL END AS submitted_by,
                CASE WHEN sv.id IS NOT NULL THEN sub_user.full_name ELSE NULL END AS submitted_by_name,
                CASE WHEN sv.id IS NOT NULL THEN sub_user.email ELSE NULL END AS submitted_by_email,
                tg.name AS group_name,
                tg.leader_id AS group_leader_id,
                c.name AS college_name,
                COALESCE(sp.expected_graduation_year::text, sp.year::text) AS grad_year,
                CASE WHEN sv.id IS NOT NULL THEN (
                  SELECT sa.url FROM submission_artifacts sa WHERE sa.version_id = sv.id ORDER BY sa.id ASC LIMIT 1
                ) ELSE NULL END AS submission_link,
                COALESCE(
                  (SELECT json_agg(
                     json_build_object('id', mu.id, 'full_name', mu.full_name, 'is_leader', (tg.leader_id IS NOT NULL AND mu.id = tg.leader_id))
                     ORDER BY (tg.leader_id IS NOT NULL AND mu.id = tg.leader_id) DESC, tgm.joined_at ASC
                   )
                   FROM task_group_members tgm
                   JOIN users mu ON mu.id = tgm.student_id
                   WHERE tgm.group_id = tg.id AND tgm.task_id = tg.task_id AND tgm.left_at IS NULL),
                  '[]'::json
                ) AS group_members
           ${gJoins}
          WHERE ${gWhereSql}
          ORDER BY tg.name ASC
          LIMIT $${gParams.length - 1} OFFSET $${gParams.length}`,
        gParams
      );

      return {
        items: rows,
        counts: null,
        cohort_batches: [],
        pagination: { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) },
      };
    }
  }

  const params = [taskId];
  const where = ['bts.task_id = $1'];

  const pill = String(filters.filter || '').toLowerCase();
  if (pill === 'evaluated') {
    where.push(`COALESCE(r.status, 'pending') IN ('completed', 'published')`);
  } else if (pill === 'not_evaluated') {
    where.push(`COALESCE(r.status, 'pending') IN ('pending', 'queued', 'running')`);
  } else if (pill === 'published') {
    where.push('r.is_published = true AND r.published_at IS NOT NULL');
  } else if (pill === 'not_published') {
    where.push('(r.is_published IS NULL OR r.is_published = false)');
  } else if (pill === 'updated') {
    where.push('COALESCE(sv.version_number, 1) > 1');
  } else if (pill === 'recheck') {
    where.push(`r.student_recheck_status = 'requested'`);
  } else if (pill === 'needs_review') {
    where.push(`(
      r.student_recheck_status = 'requested'
      OR r.escalated_to_lead = true
      OR COALESCE((r.feedback->>'pending_marks')::numeric, 0) > 0
      OR (r.final_score IS NOT NULL AND ABS(r.final_score - 70) <= 3)
      OR (jsonb_array_length(COALESCE(r.feedback->'integrity_flags', '[]'::jsonb)) > 0 AND COALESCE(r.integrity_decision, '') <> 'dismissed')
    )`);
  } else if (pill === 'failed') {
    where.push(`COALESCE(r.status, 'pending') = 'failed'`);
  } else {
    if (filters.status) {
      params.push(String(filters.status).toLowerCase());
      where.push(`COALESCE(r.status, 'pending') = $${params.length}`);
    }
    if (filters.published === 'true') where.push('r.is_published = true AND r.published_at IS NOT NULL');
    if (filters.published === 'false') where.push('(r.is_published IS NULL OR r.is_published = false)');
  }

  if (filters.college_id) {
    params.push(String(filters.college_id).trim());
    where.push(`sp.college_id = $${params.length}`);
  }
  if (filters.grad_year) {
    params.push(String(filters.grad_year).trim());
    where.push(`COALESCE(sp.expected_graduation_year::text, sp.year::text) = $${params.length}`);
  }
  if (filters.search) {
    params.push(`%${String(filters.search).trim()}%`);
    where.push(`(u.full_name ILIKE $${params.length} OR tg.name ILIKE $${params.length} OR sub_user.full_name ILIKE $${params.length} OR c.name ILIKE $${params.length})`);
  }

  const sortMap = {
    name_asc: 'COALESCE(tg.name, u.full_name, sub_user.full_name) ASC NULLS LAST',
    name_desc: 'COALESCE(tg.name, u.full_name, sub_user.full_name) DESC NULLS LAST',
    score_desc: 'r.final_score DESC NULLS LAST, bts.updated_at DESC',
    score_asc: 'r.final_score ASC NULLS LAST, bts.updated_at DESC',
    oldest_pending: 'sv.submitted_at ASC NULLS LAST, bts.updated_at ASC',
    recent: 'bts.updated_at DESC',
  };
  const orderSql = sortMap[String(filters.sort || '').toLowerCase()] || sortMap.recent;

  const baseJoins = `
    FROM batch_task_submissions bts
    LEFT JOIN submission_versions sv ON sv.id = bts.current_version_id AND sv.submission_id = bts.id
    LEFT JOIN users sub_user ON sub_user.id = sv.submitted_by
    LEFT JOIN users u ON u.id = bts.student_id
    LEFT JOIN task_groups tg ON tg.id = bts.group_id AND tg.task_id = bts.task_id
    LEFT JOIN student_profiles sp ON sp.user_id = COALESCE(bts.student_id, tg.leader_id, sv.submitted_by)
    LEFT JOIN colleges c ON c.id = sp.college_id
    LEFT JOIN task_group_statement_map tgsm ON tgsm.task_id = bts.task_id AND tgsm.group_id = bts.group_id
    LEFT JOIN task_problem_statements tps ON tps.id = COALESCE(bts.statement_id, tgsm.statement_id) AND tps.task_id = bts.task_id
    LEFT JOIN batch_task_evaluation_results r ON r.submission_version_id = bts.current_version_id
  `;

  const whereSql = where.join(' AND ');
  const countRes = await pool.query(
    `SELECT COUNT(*)::int AS total ${baseJoins} WHERE ${whereSql}`,
    params
  );
  const total = countRes.rows[0]?.total || 0;

  // Task-wide (or active college/batch-filtered) pill counts and cohort summary
  const summaryWhere = ['bts.task_id = $1'];
  const summaryParams = [taskId];
  if (filters.college_id) {
    summaryParams.push(String(filters.college_id).trim());
    summaryWhere.push(`sp.college_id = $${summaryParams.length}`);
  }
  if (filters.grad_year) {
    summaryParams.push(String(filters.grad_year).trim());
    summaryWhere.push(`COALESCE(sp.expected_graduation_year::text, sp.year::text) = $${summaryParams.length}`);
  }
  const summaryWhereSql = summaryWhere.join(' AND ');

  const [countsRes, cohortRes] = await Promise.all([
    pool.query(
      `SELECT
         COUNT(*)::int AS all,
         COUNT(*) FILTER (WHERE COALESCE(r.status, 'pending') IN ('completed', 'published'))::int AS evaluated,
         COUNT(*) FILTER (WHERE COALESCE(r.status, 'pending') IN ('pending', 'queued', 'running'))::int AS not_evaluated,
         COUNT(*) FILTER (WHERE COALESCE(r.status, 'pending') IN ('queued', 'running'))::int AS running,
         COUNT(*) FILTER (WHERE r.is_published = true AND r.published_at IS NOT NULL)::int AS published,
         COUNT(*) FILTER (WHERE r.is_published IS NULL OR r.is_published = false)::int AS not_published,
         COUNT(*) FILTER (WHERE COALESCE(sv.version_number, 1) > 1)::int AS updated,
         COUNT(*) FILTER (WHERE r.student_recheck_status = 'requested')::int AS recheck_requested,
         COUNT(*) FILTER (WHERE COALESCE(r.status, 'pending') = 'failed')::int AS failed,
         ROUND(AVG(r.final_score) FILTER (WHERE r.final_score IS NOT NULL)::numeric, 1)::float AS avg_score,
         MAX(r.final_score) FILTER (WHERE r.final_score IS NOT NULL)::float AS highest_score,
         MIN(r.final_score) FILTER (WHERE r.final_score IS NOT NULL)::float AS lowest_score,
         COUNT(*) FILTER (WHERE r.final_score IS NOT NULL AND r.final_score < 25)::int AS bucket_0_24,
         COUNT(*) FILTER (WHERE r.final_score >= 25 AND r.final_score < 50)::int AS bucket_25_49,
         COUNT(*) FILTER (WHERE r.final_score >= 50 AND r.final_score < 75)::int AS bucket_50_74,
         COUNT(*) FILTER (WHERE r.final_score >= 75)::int AS bucket_75_100
       ${baseJoins}
       WHERE ${summaryWhereSql}`,
      summaryParams
    ),
    pool.query(
      `SELECT
         sp.college_id,
         COALESCE(sp.expected_graduation_year::text, sp.year::text, 'N/A') AS grad_year,
         COALESCE(c.name, 'Unassigned') AS college_name,
         COUNT(*)::int AS submissions,
         ROUND(AVG(r.final_score)::numeric, 1)::float AS avg_score
       ${baseJoins}
       WHERE bts.task_id = $1
       GROUP BY 1, 2, 3
       ORDER BY 2 DESC, 3 ASC`,
      [taskId]
    ),
  ]);

  params.push(limit, offset);
  const { rows } = await pool.query(
    `SELECT bts.id AS submission_id, bts.student_id, bts.group_id, bts.status AS submission_status,
            bts.current_version_id, sv.version_number, sv.submitted_at, sv.submitted_by,
            sub_user.full_name AS submitted_by_name,
            sub_user.email AS submitted_by_email,
            u.full_name AS student_name,
            u.email AS student_email,
            tg.name AS group_name,
            tg.leader_id AS group_leader_id,
            c.name AS college_name,
            COALESCE(sp.expected_graduation_year::text, sp.year::text) AS grad_year,
            tps.title AS statement_title,
            tps.evaluator_type AS statement_evaluator_type,
            (SELECT sa.url FROM submission_artifacts sa WHERE sa.version_id = sv.id ORDER BY sa.id ASC LIMIT 1) AS submission_link,
            COALESCE(
              (SELECT json_agg(
                 json_build_object('id', mu.id, 'full_name', mu.full_name, 'is_leader', (tg.leader_id IS NOT NULL AND mu.id = tg.leader_id))
                 ORDER BY (tg.leader_id IS NOT NULL AND mu.id = tg.leader_id) DESC, tgm.joined_at ASC
               )
               FROM task_group_members tgm
               JOIN users mu ON mu.id = tgm.student_id
               WHERE bts.group_id IS NOT NULL AND tgm.group_id = bts.group_id AND tgm.task_id = bts.task_id AND tgm.left_at IS NULL),
              '[]'::json
            ) AS group_members,
            r.id AS result_id, r.auto_score, r.judge_score, r.final_score,
            r.feedback, r.failure_reason, r.status AS evaluation_status,
            r.is_published, r.published_at,
            r.student_recheck_status, r.student_recheck_comment, r.student_recheck_at,
            r.integrity_decision, r.integrity_reason, r.escalated_to_lead
       ${baseJoins}
      WHERE ${whereSql}
      ORDER BY ${orderSql}
      LIMIT $${params.length - 1} OFFSET $${params.length}`,
    params
  );

  return {
    items: rows.map((row) => ({ ...row, review_reasons: computeReviewReasons(row) })),
    counts: countsRes.rows[0] || {
      all: 0, evaluated: 0, not_evaluated: 0, running: 0,
      published: 0, not_published: 0, updated: 0, failed: 0,
      avg_score: null, highest_score: null, lowest_score: null,
      bucket_0_24: 0, bucket_25_49: 0, bucket_50_74: 0, bucket_75_100: 0,
    },
    cohort_batches: cohortRes.rows || [],
    pagination: { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) },
  };
}

/**
 * Fetches complete submission + rubric breakdown + AI summary/strengths/issues
 * for the View Details page/modal.
 */
async function getBatchTaskResultDetail(pool, taskId, submissionId) {
  await syncQueuedRunsWithEvaluator(pool, taskId).catch(() => {});
  const { rows: [row] } = await pool.query(
    `SELECT bts.id AS submission_id, bts.task_id, bts.student_id, bts.group_id, bts.status AS submission_status,
            bts.current_version_id, sv.version_number, sv.submitted_at, sv.submitted_by, sv.submission_payload,
            sub_user.full_name AS submitted_by_name, sub_user.email AS submitted_by_email,
            u.full_name AS student_name, u.email AS student_email,
            tg.name AS group_name, tg.leader_id AS group_leader_id,
            COALESCE(
              (SELECT json_agg(
                 json_build_object('id', mu.id, 'full_name', mu.full_name, 'email', mu.email, 'is_leader', (tg.leader_id IS NOT NULL AND mu.id = tg.leader_id))
                 ORDER BY (tg.leader_id IS NOT NULL AND mu.id = tg.leader_id) DESC, tgm.joined_at ASC
               )
               FROM task_group_members tgm
               JOIN users mu ON mu.id = tgm.student_id
               WHERE bts.group_id IS NOT NULL AND tgm.group_id = bts.group_id AND tgm.task_id = bts.task_id AND tgm.left_at IS NULL),
              '[]'::json
            ) AS group_members,
            c.name AS college_name,
            COALESCE(sp.expected_graduation_year::text, sp.year::text) AS grad_year,
            bt.title AS task_title, bt.task_type, bt.evaluator_type AS task_evaluator_type, bt.rubric AS task_rubric,
            tps.title AS statement_title, tps.evaluator_type AS statement_evaluator_type,
            tps.max_score AS statement_max_score, tps.rubric_json AS statement_rubric,
            r.id AS result_id, r.auto_score, r.judge_score, r.final_score,
            r.feedback, r.failure_reason, r.status AS evaluation_status,
            r.is_published, r.published_at,
            r.student_recheck_status, r.student_recheck_comment, r.student_recheck_at,
            r.integrity_decision, r.integrity_reason, r.escalated_to_lead,
            COALESCE(
              (SELECT json_agg(json_build_object('artifact_type', sa.artifact_type, 'url', sa.url, 'mime_type', sa.mime_type))
                 FROM submission_artifacts sa WHERE sa.version_id = sv.id),
              '[]'::json
            ) AS artifacts
       FROM batch_task_submissions bts
       JOIN batch_tasks bt ON bt.id = bts.task_id
       LEFT JOIN submission_versions sv ON sv.id = bts.current_version_id AND sv.submission_id = bts.id
       LEFT JOIN users sub_user ON sub_user.id = sv.submitted_by
       LEFT JOIN users u ON u.id = bts.student_id
       LEFT JOIN task_groups tg ON tg.id = bts.group_id AND tg.task_id = bts.task_id
       LEFT JOIN student_profiles sp ON sp.user_id = COALESCE(bts.student_id, tg.leader_id, sv.submitted_by)
       LEFT JOIN colleges c ON c.id = sp.college_id
       LEFT JOIN task_group_statement_map tgsm ON tgsm.task_id = bts.task_id AND tgsm.group_id = bts.group_id
       LEFT JOIN task_problem_statements tps ON tps.id = COALESCE(bts.statement_id, tgsm.statement_id) AND tps.task_id = bts.task_id
       LEFT JOIN batch_task_evaluation_results r ON r.submission_version_id = bts.current_version_id
      WHERE bts.task_id = $1 AND bts.id = $2`,
    [taskId, submissionId]
  );
  if (!row) {
    const err = new Error('Submission result not found');
    err.status = 404;
    throw err;
  }
  return { ...row, review_reasons: computeReviewReasons(row) };
}

/**
 * Allows facilitator/admin to review & override scores, rubric breakdown, summary,
 * strengths, and areas for improvement on a canonical Batch Task result.
 */
async function updateBatchTaskResultReview(pool, actor, taskId, resultId, { final_score, feedback, integrity_action, integrity_reason }) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows: [existing] } = await client.query(
      'SELECT * FROM batch_task_evaluation_results WHERE id = $1 AND task_id = $2 FOR UPDATE',
      [resultId, taskId]
    );
    if (!existing) {
      const err = new Error('Result record not found');
      err.status = 404;
      throw err;
    }

    let mergedFeedback = feedback !== undefined ? { ...feedback } : (existing.feedback && typeof existing.feedback === 'object' ? { ...existing.feedback } : null);
    let nextScore = final_score !== undefined && final_score !== null
      ? Math.max(0, Math.min(100, Number(final_score)))
      : existing.final_score;

    if (mergedFeedback && Array.isArray(mergedFeedback.breakdown) && mergedFeedback.breakdown.length > 0) {
      mergedFeedback.breakdown = mergedFeedback.breakdown.map((c) => {
        const leveled = c?.result_level ? applyResultLevelToCriterion(c, c.result_level, c.reason) : c;
        const maxVal = Number(leveled.max ?? leveled.max_points ?? 100);
        const rawAwarded = Number(leveled.awarded ?? 0);
        return { ...leveled, max: maxVal, awarded: Math.round(Math.min(Math.max(0, Number.isFinite(rawAwarded) ? rawAwarded : 0), maxVal) * 100) / 100 };
      });
      nextScore = Math.round(mergedFeedback.breakdown.reduce((s, c) => s + Number(c.awarded || 0), 0) * 100) / 100;
      const remainingPending = mergedFeedback.breakdown
        .filter((c) => c?.manual_review_required === true && c?.confirmed_by_facilitator !== true)
        .reduce((s, c) => s + Number(c.max ?? c.max_points ?? 0), 0);
      mergedFeedback.pending_marks = Math.round(remainingPending * 100) / 100;
      mergedFeedback.is_provisional = remainingPending > 0;
    }

    let nextIntegrityDecision = existing.integrity_decision || null;
    let nextIntegrityReason = existing.integrity_reason || null;
    let nextEscalated = Boolean(existing.escalated_to_lead);

    if (integrity_action === 'confirm_zero') {
      const cleanReason = String(integrity_reason || '').trim();
      if (!cleanReason) {
        const err = new Error('A reason is required to confirm 0 marks for an integrity violation.');
        err.status = 400;
        throw err;
      }
      nextScore = 0;
      nextIntegrityDecision = 'confirmed_zero';
      nextIntegrityReason = cleanReason;
      nextEscalated = false;
    } else if (integrity_action === 'escalate') {
      nextIntegrityDecision = 'escalated';
      nextIntegrityReason = String(integrity_reason || '').trim() || existing.integrity_reason || 'Escalated to lead facilitator';
      nextEscalated = true;
    } else if (integrity_action === 'dismiss') {
      nextIntegrityDecision = 'dismissed';
      nextIntegrityReason = String(integrity_reason || '').trim() || existing.integrity_reason || null;
      nextEscalated = false;
    }

    const { rows: [updated] } = await client.query(
      `UPDATE batch_task_evaluation_results
          SET final_score = $3,
              judge_score = $3,
              feedback = $4::jsonb,
              integrity_decision = $5,
              integrity_reason = $6,
              escalated_to_lead = $7::boolean,
              is_published = CASE WHEN $7::boolean THEN false ELSE is_published END,
              published_at = CASE WHEN $7::boolean THEN NULL ELSE published_at END,
              status = CASE WHEN status IN ('pending', 'queued', 'running', 'failed') THEN 'completed' ELSE status END
        WHERE id = $1 AND task_id = $2
        RETURNING *`,
      [resultId, taskId, nextScore, mergedFeedback ? JSON.stringify(mergedFeedback) : null, nextIntegrityDecision, nextIntegrityReason, nextEscalated]
    );

    await client.query(
      `INSERT INTO task_status_events (entity_type, entity_id, from_status, to_status, actor_id, reason)
       VALUES ('batch_task_result_review', $1, $2, $3, $4, $5)`,
      [resultId, String(existing.final_score ?? ''), String(nextScore ?? ''), actor.id, 'Facilitator reviewed/updated score & feedback']
    );

    await client.query('COMMIT');
    return updated;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Publishes or unpublishes canonical Batch Task results with audit logging.
 */
async function setBatchTaskResultsPublished(pool, actor, taskId, { resultIds = [], publish = true }) {
  if (!Array.isArray(resultIds) || resultIds.length === 0) return { updatedCount: 0 };

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    if (publish) {
      const escCheck = await client.query(
        `SELECT id FROM batch_task_evaluation_results WHERE task_id = $1 AND id = ANY($2::uuid[]) AND escalated_to_lead = true`,
        [taskId, resultIds]
      );
      if (escCheck.rowCount > 0) {
        const err = new Error(`${escCheck.rowCount} result(s) are escalated to lead facilitator and cannot be published until resolved.`);
        err.status = 409;
        throw err;
      }
    }
    const { rows } = await client.query(
      `UPDATE batch_task_evaluation_results
          SET is_published = $3::boolean,
              published_at = CASE WHEN $3::boolean THEN clock_timestamp() ELSE NULL END,
              published_by = CASE WHEN $3::boolean THEN $4::uuid ELSE NULL::uuid END,
              published_snapshot = CASE WHEN $3::boolean THEN jsonb_build_object(
                'final_score', final_score,
                'feedback', feedback,
                'failure_reason', failure_reason,
                'status', status,
                'published_at', clock_timestamp()
              ) ELSE published_snapshot END,
              student_recheck_status = CASE WHEN $3::boolean AND student_recheck_status = 'requested' THEN 'resolved' ELSE student_recheck_status END,
              status = CASE WHEN $3::boolean AND status = 'completed' THEN 'published'
                            WHEN NOT $3::boolean AND status = 'published' THEN 'completed'
                            ELSE status END
        WHERE task_id = $1 AND id = ANY($2::uuid[])
        RETURNING id`,
      [taskId, resultIds, Boolean(publish), actor.id]
    );

    await client.query(
      `INSERT INTO task_status_events (entity_type, entity_id, from_status, to_status, actor_id, reason)
       VALUES ('batch_task_results', $1, $2, $3, $4, $5)`,
      [taskId, publish ? 'unpublished' : 'published', publish ? 'published' : 'unpublished', actor.id, `Updated ${rows.length} result(s)`]
    );

    await client.query('COMMIT');
    return { updatedCount: rows.length };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Stops/cancels any in-progress evaluation runs for a Batch Task, marks queued/running
 * results as failed ('Stopped by facilitator'), and cancels jobs in code_evaluator.
 */
async function stopBatchTaskEvaluation(pool, actor, taskId) {
  const client = await pool.connect();
  let jobIds = [];
  let stoppedCount = 0;
  try {
    await client.query('BEGIN');
    const { rows: pending } = await client.query(
      `SELECT r.id AS result_id, r.latest_run_id, run.job_id
         FROM batch_task_evaluation_results r
         LEFT JOIN batch_task_evaluation_runs run ON run.id = r.latest_run_id
        WHERE r.task_id = $1
          AND r.status IN ('pending', 'queued', 'evaluating')
        FOR UPDATE OF r`,
      [taskId]
    );

    jobIds = pending.map((p) => p.job_id).filter(Boolean);
    const runIds = pending.map((p) => p.latest_run_id).filter(Boolean);
    const resultIds = pending.map((p) => p.result_id);

    if (runIds.length > 0) {
      await client.query(
        `UPDATE batch_task_evaluation_runs
            SET status = 'failed',
                finished_at = clock_timestamp(),
                failure_reason = 'Stopped by facilitator'
          WHERE id = ANY($1::uuid[])`,
        [runIds]
      );
    }

    if (resultIds.length > 0) {
      const { rowCount } = await client.query(
        `UPDATE batch_task_evaluation_results
            SET status = 'failed',
                failure_reason = 'Stopped by facilitator',
                feedback = COALESCE(feedback, '{}'::jsonb) || '{"summary":"Evaluation stopped by facilitator."}'::jsonb
          WHERE id = ANY($1::uuid[])`,
        [resultIds]
      );
      stoppedCount = rowCount || 0;
    }

    await client.query(
      `UPDATE batch_task_evaluations
          SET status = 'cancelled'
        WHERE task_id = $1 AND status = 'running'`,
      [taskId]
    );

    await client.query(
      `INSERT INTO task_status_events (entity_type, entity_id, from_status, to_status, actor_id, reason)
       VALUES ('batch_task_evaluation', $1, 'running', 'cancelled', $2, $3)`,
      [taskId, actor.id, `Stopped ${stoppedCount} queued/running submission(s)`]
    );

    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }

  if (jobIds.length > 0) {
    const baseUrl = getEvaluatorBaseUrl();
    const headers = getEvaluatorHeaders();
    await axios.post(`${baseUrl}/jobs/cancel`, { jobIds }, { headers, timeout: 5000 }).catch(() => {});
  }

  return { stoppedCount, cancelledJobIds: jobIds };
}

async function requestBatchTaskRecheck(pool, studentId, taskId, resultId, comment) {
  const cleanComment = String(comment || '').trim();
  if (!cleanComment) {
    const err = new Error('Please enter a comment explaining what should be re-checked.');
    err.status = 400;
    throw err;
  }
  const { rows } = await pool.query(
    `UPDATE batch_task_evaluation_results r
        SET student_recheck_status = 'requested',
            student_recheck_comment = $4,
            student_recheck_at = NOW()
       FROM batch_task_submissions bts
      WHERE r.id = $1
        AND r.task_id = $2
        AND r.submission_id = bts.id
        AND r.is_published = true
        AND (bts.student_id = $3 OR EXISTS (
          SELECT 1 FROM task_group_members tgm
          WHERE tgm.group_id = bts.group_id AND tgm.task_id = bts.task_id AND tgm.student_id = $3 AND tgm.left_at IS NULL
        ))
      RETURNING r.id, r.student_recheck_status, r.student_recheck_comment, r.student_recheck_at`,
    [resultId, taskId, studentId, cleanComment]
  );
  if (rows.length === 0) {
    const err = new Error('Published result not found for this student.');
    err.status = 404;
    throw err;
  }
  return rows[0];
}

module.exports = {
  runBatchTaskEvaluation,
  stopBatchTaskEvaluation,
  getBatchTaskResultsPaginated,
  getBatchTaskResultDetail,
  updateBatchTaskResultReview,
  setBatchTaskResultsPublished,
  requestBatchTaskRecheck,
};

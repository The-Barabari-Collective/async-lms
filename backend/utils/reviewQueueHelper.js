/**
 * Shared Diagram 2 Facilitator Review Queue helpers.
 * Used by both curriculum/project/college evaluations (evaluation.controller.js)
 * and batch tasks (batchTaskEvaluation.service.js).
 */

const RESULT_LEVEL_MULTIPLIERS = {
  FULLY_CORRECT: 1.0,
  MOSTLY_CORRECT: 0.8,
  PARTIALLY_CORRECT: 0.5,
  INCORRECT: 0.1,
  NOT_ATTEMPTED: 0.0,
};

function round1(val) {
  return Math.round(Number(val) * 10) / 10;
}

/**
 * Deterministically applies a 5-tier result level to a criterion object.
 */
function applyResultLevelToCriterion(criterion, resultLevel, reason) {
  const key = String(resultLevel || '').trim().toUpperCase();
  const multiplier = RESULT_LEVEL_MULTIPLIERS[key];
  if (multiplier === undefined) return criterion;

  const maxVal = Number(criterion.max ?? criterion.max_points ?? criterion.weight ?? 100);
  const safeMax = Number.isFinite(maxVal) && maxVal >= 0 ? maxVal : 100;
  const awarded = round1(safeMax * multiplier);

  return {
    ...criterion,
    max: safeMax,
    awarded,
    result_level: key,
    manual_review_required: false,
    confirmed_by_facilitator: true,
    status: key === 'NOT_ATTEMPTED' || key === 'INCORRECT' ? 'FAILED' : 'PASSED',
    ...(reason !== undefined && String(reason).trim()
      ? { reason: String(reason).trim() }
      : {}),
  };
}

/**
 * Parses feedback / breakdown safely from string or object.
 */
function safeParseFeedback(rawFeedback, rawBreakdown) {
  let fb = {};
  if (typeof rawFeedback === 'string') {
    try { fb = JSON.parse(rawFeedback); } catch { fb = {}; }
  } else if (rawFeedback && typeof rawFeedback === 'object') {
    fb = rawFeedback;
  }

  let breakdown = Array.isArray(rawBreakdown) ? rawBreakdown : null;
  if (!breakdown) {
    breakdown = Array.isArray(fb.breakdown)
      ? fb.breakdown
      : Array.isArray(fb.rubric_breakdown)
        ? fb.rubric_breakdown
        : [];
  }
  return { fb, breakdown };
}

/**
 * Computes Diagram 2 "Why is it here?" review_reasons for a result row.
 */
function computeReviewReasons(row, passMark = 70) {
  const reasons = [];
  const { fb, breakdown } = safeParseFeedback(row.feedback, row.rubric_breakdown);

  const pendingMarks = Number(
    row.pending_marks ?? fb.pending_marks ?? 0
  );
  const hasPendingCriterion = breakdown.some(
    (c) =>
      (c?.manual_review_required === true && c?.confirmed_by_facilitator !== true) ||
      String(c?.status || '').toUpperCase() === 'PENDING'
  );
  if ((Number.isFinite(pendingMarks) && pendingMarks > 0) || hasPendingCriterion) {
    reasons.push('pending');
  }

  const hasUnconfirmedAi = breakdown.some(
    (c) =>
      (c?.vision_assessment || c?.ai_judged === true) &&
      c?.confirmed_by_facilitator !== true
  );
  if (hasUnconfirmedAi) {
    reasons.push('ai_judged');
  }

  const flags = Array.isArray(row.integrity_flags)
    ? row.integrity_flags
    : Array.isArray(fb.integrity_flags)
      ? fb.integrity_flags
      : Array.isArray(fb.flags)
        ? fb.flags
        : [];
  if ((flags.length > 0 || row.duplicate_hash === true) && row.integrity_decision !== 'dismissed') {
    reasons.push('integrity_flag');
  }

  const score = row.marks !== null && row.marks !== undefined
    ? Number(row.marks)
    : row.final_score !== null && row.final_score !== undefined
      ? Number(row.final_score)
      : null;
  if (score !== null && Number.isFinite(score) && Math.abs(score - passMark) <= 3) {
    reasons.push('near_pass');
  }

  if (row.student_recheck_status === 'requested') {
    reasons.push('recheck_requested');
  }

  return reasons;
}

module.exports = {
  RESULT_LEVEL_MULTIPLIERS,
  applyResultLevelToCriterion,
  computeReviewReasons,
  safeParseFeedback,
};

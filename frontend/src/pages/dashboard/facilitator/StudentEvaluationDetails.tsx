import { useState, useEffect, useMemo } from 'react';
import { useParams, useNavigate, useLocation } from 'react-router';
import { 
  ArrowLeft, 
  ExternalLink, 
  FileText, 
  CheckCircle2, 
  AlertTriangle, 
  RefreshCw, 
  Award, 
  User, 
  Building2, 
  Calendar,
  Layers,
  ChevronRight,
  Sparkles,
  Database,
  FileSpreadsheet,
  Code2
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import apiClient from '@/services/api';
import toast from 'react-hot-toast';

const getEvaluatorInfo = (evaluation: any, studentResult: any) => {
  let rawType = (
    evaluation?.evaluator_type ||
    evaluation?.assignment_evaluator_type ||
    ''
  ).toString().trim().toUpperCase();

  // If generic or missing, detect from rubric criteria, feedback, or assignment title
  if (!rawType || rawType === 'JS' || rawType === 'NONE' || rawType === 'AI') {
    const criteriaTexts = Array.isArray(studentResult?.feedback?.breakdown || studentResult?.feedback?.rubric_breakdown)
      ? (studentResult?.feedback?.breakdown || studentResult?.feedback?.rubric_breakdown)
          .map((c: any) => `${c.criteria || c.name || ''} ${c.description || ''}`)
          .join(' ')
      : '';
    const feedbackSummary = typeof studentResult?.feedback === 'string'
      ? studentResult?.feedback
      : (studentResult?.feedback?.summary || studentResult?.feedback?.error || '');
    const title = evaluation?.assignment_name || '';
    const combined = `${title} ${criteriaTexts} ${feedbackSummary}`.toLowerCase();

    if (
      combined.includes('power bi') ||
      combined.includes('powerbi') ||
      combined.includes('.pbix') ||
      combined.includes('power query') ||
      combined.includes('dax')
    ) {
      rawType = 'POWERBI';
    } else if (
      combined.includes('formula_range_check') ||
      combined.includes('acceptedfunctions') ||
      combined.includes('vlookup') ||
      combined.includes('pivot_check') ||
      combined.includes('excel') ||
      combined.includes('spreadsheet') ||
      combined.includes('sumif')
    ) {
      rawType = 'EXCEL';
    } else if (
      combined.includes('inner join') ||
      combined.includes('left join') ||
      combined.includes('right join') ||
      combined.includes('full outer') ||
      combined.includes('cross join') ||
      combined.includes('data modeling') ||
      combined.includes('data model') ||
      combined.includes('create table') ||
      combined.includes('alter table') ||
      combined.includes('schema') ||
      combined.includes('foreign key') ||
      combined.includes('primary key') ||
      combined.includes('database') ||
      combined.includes('query') ||
      combined.includes('sql') ||
      combined.includes('select ')
    ) {
      rawType = 'SQL';
    } else if (
      combined.includes('def ') ||
      combined.includes('pytest') ||
      combined.includes('python')
    ) {
      rawType = 'PYTHON';
    } else if (
      combined.includes('components render') ||
      combined.includes('state updates') ||
      combined.includes('props') ||
      combined.includes('react')
    ) {
      rawType = 'REACT';
    }
  }

  const type = rawType || 'JS';

  switch (type) {
    case 'SQL':
      return {
        type: 'SQL',
        label: 'SQL Evaluator',
        badgeClass: 'bg-amber-50 text-amber-700 border-amber-200/80',
        icon: Database,
      };
    case 'EXCEL':
      return {
        type: 'EXCEL',
        label: 'Excel Evaluator',
        badgeClass: 'bg-emerald-50 text-emerald-700 border-emerald-200/80',
        icon: FileSpreadsheet,
      };
    case 'PYTHON':
      return {
        type: 'PYTHON',
        label: 'Python Evaluator',
        badgeClass: 'bg-sky-50 text-sky-700 border-sky-200/80',
        icon: Code2,
      };
    case 'REACT':
      return {
        type: 'REACT',
        label: 'React Evaluator',
        badgeClass: 'bg-cyan-50 text-cyan-700 border-cyan-200/80',
        icon: Layers,
      };
    case 'JS':
    case 'JAVASCRIPT':
      return {
        type: 'JS',
        label: 'JavaScript Evaluator',
        badgeClass: 'bg-indigo-50 text-indigo-700 border-indigo-200/80',
        icon: Code2,
      };
    case 'POWERBI':
      return {
        type: 'POWERBI',
        label: 'Power BI Evaluator',
        badgeClass: 'bg-amber-50 text-amber-700 border-amber-200/80',
        icon: Layers,
      };
    case 'AI':
    case 'BACKEND':
      return {
        type: 'AI',
        label: 'AI Evaluator',
        badgeClass: 'bg-purple-50 text-purple-700 border-purple-200/80',
        icon: Sparkles,
      };
    default:
      return {
        type: type,
        label: `${type} Evaluator`,
        badgeClass: 'bg-slate-100 text-slate-700 border-slate-200',
        icon: Layers,
      };
  }
};

export default function StudentEvaluationDetails() {
  const { id, submissionId } = useParams<{ id: string; submissionId: string }>();
  const navigate = useNavigate();
  const location = useLocation();

  const [loading, setLoading] = useState(true);
  const [reEvaluating, setReEvaluating] = useState(false);
  const [evaluation, setEvaluation] = useState<any>(location.state?.evaluation || null);
  const [studentResult, setStudentResult] = useState<any>(location.state?.studentResult || null);
  const [queueResults, setQueueResults] = useState<any[]>([]);
  const [isEditing, setIsEditing] = useState(false);
  const [savingReview, setSavingReview] = useState(false);
  const [integrityReasonDraft, setIntegrityReasonDraft] = useState('');
  const [showZeroConfirm, setShowZeroConfirm] = useState(false);
  const [draftBreakdown, setDraftBreakdown] = useState<any[]>([]);
  const [draftMarks, setDraftMarks] = useState<number>(0);
  const [draftSummary, setDraftSummary] = useState('');
  const [draftStrengthsText, setDraftStrengthsText] = useState('');
  const [draftIssuesText, setDraftIssuesText] = useState('');
  const [draftComment, setDraftComment] = useState('');

  const evaluatorInfo = useMemo(() => getEvaluatorInfo(evaluation, studentResult), [evaluation, studentResult]);

  const fetchDetails = async (showSkeleton = true) => {
    if (!id) return;
    try {
      if (showSkeleton) setLoading(true);
      const res = await apiClient.get(`/evaluations/assignment/${id}/results`, {
        params: { _t: Date.now() },
      });
      const evalData = res.data?.evaluation || null;
      const resultsList = res.data?.results || [];
      setEvaluation(evalData);
      setQueueResults(resultsList);

      const found = resultsList.find(
        (r: any) =>
          String(r.submission_id) === String(submissionId) ||
          String(r.id) === String(submissionId)
      );
      if (found) {
        setStudentResult(found);
      } else if (!studentResult) {
        toast.error('Student evaluation record not found');
      }
    } catch (err: any) {
      console.error('Failed to load student evaluation details:', err);
      toast.error('Failed to load evaluation details');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (!studentResult) {
      fetchDetails(true);
    } else {
      setLoading(false);
      // Background re-fetch to ensure up-to-date status
      fetchDetails(false);
    }
  }, [id, submissionId]);

  // Active polling while evaluation is running or pending
  useEffect(() => {
    const isPending = studentResult?.status === 'pending' || reEvaluating;
    const evalId = evaluation?.id || id;
    if (!evalId || !isPending) return;

    let retries = 0;
    const maxRetries = 120; // ~5 minutes at 2.5s interval

    const poll = async () => {
      if (retries >= maxRetries) return;
      retries++;
      try {
        // Sync with central evaluator to process and save completed results
        await apiClient.get(`/evaluations/sync/${evalId}`, {
          params: { _t: Date.now() },
        });
        await fetchDetails(false);
      } catch (err) {
        console.error('Failed to sync student evaluation status:', err);
      }
    };

    const interval = setInterval(poll, 2500);
    return () => clearInterval(interval);
  }, [studentResult?.status, reEvaluating, evaluation?.id, id]);

  const handleReEvaluate = async () => {
    const subId = studentResult?.submission_id || submissionId;
    const evalId = evaluation?.id || id;
    if (!subId || !evalId) {
      toast.error('Missing submission or evaluation reference');
      return;
    }

    setReEvaluating(true);
    // Optimistically update status to 'pending' so UI shows Evaluating... and triggers the polling loop immediately
    setStudentResult((prev: any) => prev ? { ...prev, status: 'pending' } : prev);

    try {
      const type = evaluatorInfo?.type || evaluation?.evaluator_type || undefined;
      const res = await apiClient.post('/evaluations/re-evaluate', {
        submissionIds: [subId],
        submissionId: subId,
        evaluationId: evalId,
        evaluatorType: type,
      });
      if (res.data?.success) {
        toast.success('Re-evaluation queued! Refreshing in a few moments...');
      } else {
        toast.error(res.data?.message || 'Failed to trigger re-evaluation');
      }
    } catch (err: any) {
      console.error('Re-evaluate error:', err);
      toast.error(err?.response?.data?.message || 'Re-evaluation request failed');
    } finally {
      setReEvaluating(false);
    }
  };

  // ─── Parse Feedback Defensively ───
  const parseFeedback = (raw: any) => {
    if (!raw) return { summary: '', strengths: [], issues: [], breakdown: [], cellEvidence: [] };

    let parsed: any = raw;
    if (typeof raw === 'string') {
      const str = raw.trim();
      if (!str || str === '""' || str === "''" || str === '"{}"' || str === '{}') {
        return { summary: '', strengths: [], issues: [], breakdown: [], cellEvidence: [] };
      }
      try {
        parsed = JSON.parse(str);
      } catch {
        return { summary: str, strengths: [], issues: [], breakdown: [], cellEvidence: [] };
      }
    }

    if (typeof parsed === 'string') {
      return { summary: parsed, strengths: [], issues: [], breakdown: [], cellEvidence: [] };
    }

    if (Array.isArray(parsed)) {
      return {
        summary: 'Multiple evaluation issues encountered during grading.',
        strengths: [],
        issues: parsed.map((e: any) => e.feedback || e.error || JSON.stringify(e)),
        breakdown: [],
        cellEvidence: [],
      };
    }

    // Safely unwrap double-stringified summary
    if (typeof parsed.summary === 'string' && parsed.summary.trim().startsWith('{')) {
      try {
        const inner = JSON.parse(parsed.summary);
        if (inner && typeof inner === 'object') {
          parsed = {
            ...parsed,
            ...inner,
            summary: inner.summary || inner.feedback || parsed.summary,
            strengths: Array.isArray(inner.strengths) && inner.strengths.length > 0 ? inner.strengths : parsed.strengths,
            issues: Array.isArray(inner.issues) && inner.issues.length > 0 ? inner.issues : parsed.issues,
            breakdown: (Array.isArray(inner.breakdown) && inner.breakdown.length > 0)
              ? inner.breakdown
              : (Array.isArray(inner.rubric_breakdown) ? inner.rubric_breakdown : parsed.breakdown),
          };
        }
      } catch {}
    }

    const summary = parsed.summary || parsed.feedback || '';
    const strengths = Array.isArray(parsed.strengths) ? parsed.strengths : [];
    const issues = Array.isArray(parsed.issues) ? parsed.issues : [];
    const breakdown = Array.isArray(parsed.breakdown) && parsed.breakdown.length > 0
      ? parsed.breakdown
      : (Array.isArray(parsed.rubric_breakdown) && parsed.rubric_breakdown.length > 0 ? parsed.rubric_breakdown : []);

    const cellEvidence = Array.isArray(parsed.cell_evidence)
      ? parsed.cell_evidence
      : (Array.isArray(parsed.assertion_results) ? parsed.assertion_results : []);

    return { summary, strengths, issues, breakdown, cellEvidence };
  };

  const { summary, strengths, issues, breakdown, cellEvidence } = parseFeedback(studentResult?.feedback);

  const rubricCriteria = useMemo(() => {
    const raw = evaluation?.rubric;
    if (!raw) return [];
    if (Array.isArray(raw)) return raw;
    if (typeof raw === 'string') {
      try {
        const parsed = JSON.parse(raw);
        return Array.isArray(parsed) ? parsed : [];
      } catch {
        return [];
      }
    }
    return [];
  }, [evaluation?.rubric]);

  const breakdownSum = useMemo(() => {
    if (!Array.isArray(breakdown) || breakdown.length === 0) return null;
    return breakdown.reduce((sum: number, item: any) => {
      const s = Number(item.score ?? item.awarded ?? item.points ?? item.marks ?? 0);
      return sum + (isNaN(s) ? 0 : s);
    }, 0);
  }, [breakdown]);

  const draftBreakdownSum = useMemo(() => {
    if (!isEditing || !Array.isArray(draftBreakdown) || draftBreakdown.length === 0) return null;
    return draftBreakdown.reduce((sum: number, item: any) => {
      const s = Number(item.awarded ?? item.score ?? item.points ?? item.marks ?? 0);
      return sum + (isNaN(s) ? 0 : s);
    }, 0);
  }, [isEditing, draftBreakdown]);

  // Authoritative grade: Rubric breakdown sum is the mathematical source of truth; preserve null for non-evaluable/error rows
  const rawMarks = isEditing
    ? (draftBreakdownSum !== null ? draftBreakdownSum : draftMarks)
    : (breakdownSum !== null ? breakdownSum : (studentResult?.marks ?? null));
  const marks = rawMarks !== null ? Math.min(Number(evaluation?.max_score ?? 100), Math.round(Number(rawMarks) * 100) / 100) : null;
  const maxScore = Number(evaluation?.max_score ?? 100);
  const percentage = marks !== null ? Math.min(100, Math.round((marks / (maxScore || 100)) * 100)) : 0;

  const status = studentResult?.status || 'evaluated';
  const failureReason = String(
    summary ||
    issues?.[0] ||
    (typeof studentResult?.feedback === 'string' ? studentResult.feedback : '') ||
    studentResult?.error_message ||
    studentResult?.error ||
    ''
  ).toLowerCase();

  const isPermissionOrAccessFailure =
    !failureReason.includes('cannot access') &&
    !failureReason.includes('exception') &&
    (
      failureReason.includes('permission') ||
      failureReason.includes('access denied') ||
      failureReason.includes('access restricted') ||
      failureReason.includes('private') ||
      failureReason.includes('restricted') ||
      failureReason.includes('anyone with the link') ||
      failureReason.includes('returned an html web page instead of')
    );

  const isFailed = status === 'failed' || Boolean(
    (marks === 0 || studentResult?.marks === 0) &&
    (isPermissionOrAccessFailure || failureReason.includes('evaluation failed'))
  );

  const isRowUnevaluated = Boolean(
    !isFailed && (
      status === 'not_evaluated' ||
      status === 'not_started' ||
      status === 'unevaluated' ||
      status === 'cancelled' ||
      status === 'stopped' ||
      (!studentResult?.id && (status === 'pending' || !studentResult?.status))
    )
  );

  const isPending = Boolean(
    !isFailed && !isRowUnevaluated && (status === 'pending' || status === 'evaluating' || status === 'running')
  );

  const conciseFailureBadge = useMemo(() => {
    if (isPermissionOrAccessFailure) return 'Permission Denied';
    if (failureReason.includes('google drive') || failureReason.includes('drive.google')) return 'Drive Link Restricted';
    if (failureReason.includes('timeout')) return 'Evaluation Timeout';
    if (/\binvalid format\b|\bunsupported format\b|\bfile format\b|\bwrong format\b|\bformat error\b/.test(failureReason) || failureReason.includes('xlsx') || failureReason.includes('sql')) return 'Invalid Format';
    if (failureReason.includes('not found') || failureReason.includes('empty')) return 'File Not Found';
    return '';
  }, [failureReason, isPermissionOrAccessFailure]);

  const assignmentName = evaluation?.assignment_name || evaluation?.assignment_id || 'Assignment Evaluation';

  // Determine back navigation link based on current path
  const isFacilitator = location.pathname.includes('/facilitator/');
  const returnSearch = location.state?.returnSearch || location.search || '';
  const basePath = isFacilitator ? '/dashboard/facilitator' : '/dashboard/admin';
  const backUrl = location.state?.from || `${basePath}/results/${id}${returnSearch}`;

  const handleBack = () => {
    // If user navigated within the app, go back in history to avoid pushing duplicate entries
    if (window.history.state && window.history.state.idx > 0) {
      navigate(-1);
    } else {
      navigate(backUrl, { replace: true });
    }
  };

  const startEditing = () => {
    const cloned = (breakdown || []).map((item: any, idx: number) => {
      const critMax = Number(
        item.max ?? item.max_score ?? item.max_points ?? item.weight ?? item.maxScore ??
        rubricCriteria[idx]?.weight ?? rubricCriteria[idx]?.max ?? 20
      );
      const critScore = Number(item.awarded ?? item.score ?? item.points ?? item.marks ?? 0);
      return {
        ...item,
        max: critMax,
        awarded: Math.min(critMax, Math.max(0, isNaN(critScore) ? 0 : critScore)),
        reason: item.reason ?? item.reasoning ?? item.description ?? item.feedback ?? '',
      };
    });
    setDraftBreakdown(cloned);
    setDraftMarks(Number(marks ?? 0));
    setDraftSummary(summary || '');
    setDraftStrengthsText((strengths || []).join('\n'));
    setDraftIssuesText((issues || []).join('\n'));
    setDraftComment(studentResult?.facilitator_comment || '');
    setIsEditing(true);
  };

  const nextPendingResult = useMemo(() => {
    const currentId = String(studentResult?.submission_id || studentResult?.id || submissionId || '');
    return [...queueResults]
      .filter((r) => String(r.submission_id || r.id) !== currentId)
      .filter((r) => (Array.isArray(r.review_reasons) && r.review_reasons.length > 0) || Boolean(r.escalated_to_lead))
      .sort((a, b) => {
        const tA = new Date(a.submission_updated_at || a.evaluated_at || a.created_at || 0).getTime();
        const tB = new Date(b.submission_updated_at || b.evaluated_at || b.created_at || 0).getTime();
        return tA - tB;
      })[0] || null;
  }, [queueResults, studentResult, submissionId]);

  const handleConfirmAiCriterion = async (critIdx: number, candidateLevel: string) => {
    if (!studentResult?.id) return;
    try {
      setSavingReview(true);
      const nextBreakdown = breakdown.map((c: any, idx: number) =>
        idx === critIdx ? { ...c, result_level: candidateLevel || 'FULLY_CORRECT' } : c
      );
      const res = await apiClient.patch(`/evaluations/results/${studentResult.id}/review`, {
        breakdown: nextBreakdown,
      });
      if (res.data?.success && res.data?.result) {
        setStudentResult((prev: any) => ({ ...prev, ...res.data.result }));
        toast.success('AI proposal confirmed!');
      }
    } catch (err: any) {
      toast.error(err?.response?.data?.message || 'Failed to confirm AI criterion');
    } finally {
      setSavingReview(false);
    }
  };

  const handleIntegrityAction = async (action: 'dismiss' | 'confirm_zero' | 'escalate') => {
    if (!studentResult?.id) return;
    if (action === 'confirm_zero' && !integrityReasonDraft.trim()) {
      toast.error('Please enter a reason before confirming 0 marks.');
      return;
    }
    try {
      setSavingReview(true);
      const res = await apiClient.patch(`/evaluations/results/${studentResult.id}/review`, {
        integrity_action: action,
        integrity_reason: integrityReasonDraft.trim() || undefined,
      });
      if (res.data?.success && res.data?.result) {
        setStudentResult((prev: any) => ({ ...prev, ...res.data.result }));
        setShowZeroConfirm(false);
        setIntegrityReasonDraft('');
        toast.success(
          action === 'confirm_zero'
            ? 'Integrity violation confirmed (0 marks)'
            : action === 'escalate'
              ? 'Escalated to lead facilitator (publish blocked)'
              : 'Integrity flag dismissed'
        );
      }
    } catch (err: any) {
      toast.error(err?.response?.data?.message || 'Failed to update integrity decision');
    } finally {
      setSavingReview(false);
    }
  };

  const handleSaveReview = async (publish: boolean) => {
    if (!studentResult?.id) {
      toast.error('No evaluation result record to update');
      return;
    }
    try {
      setSavingReview(true);
      const nextStrengths = draftStrengthsText.split('\n').map((s) => s.trim()).filter(Boolean);
      const nextIssues = draftIssuesText.split('\n').map((s) => s.trim()).filter(Boolean);
      const res = await apiClient.patch(`/evaluations/results/${studentResult.id}/review`, {
        breakdown: draftBreakdown,
        marks: draftBreakdown.length > 0 ? undefined : draftMarks,
        feedback: {
          summary: draftSummary,
          strengths: nextStrengths,
          issues: nextIssues,
        },
        facilitator_comment: draftComment,
        publish,
      });
      if (res.data?.success && res.data?.result) {
        setStudentResult((prev: any) => ({ ...prev, ...res.data.result }));
        setIsEditing(false);
        toast.success(publish ? 'Saved & published to student!' : 'Draft review saved!');
      }
    } catch (err: any) {
      toast.error(err?.response?.data?.message || 'Failed to save review');
    } finally {
      setSavingReview(false);
    }
  };

  const handleTogglePublish = async (publish: boolean) => {
    if (!studentResult?.id) return;
    try {
      setSavingReview(true);
      await apiClient.post('/evaluations/publish', { resultIds: [studentResult.id], publish });
      setStudentResult((prev: any) => ({ ...prev, is_published: publish }));
      toast.success(publish ? 'Published to student!' : 'Unpublished from student view');
    } catch (err: any) {
      toast.error(err?.response?.data?.message || 'Failed to update publish status');
    } finally {
      setSavingReview(false);
    }
  };

  return (
    <div className="min-h-screen bg-slate-50/50 pb-16">
      {/* ─── Top Navigation Bar ─── */}
      <div className="bg-white border-b border-slate-200 sticky top-0 z-20 shadow-xs">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-3.5 flex items-center justify-between">
          <div className="flex items-center gap-3">
            <button
              type="button"
              onClick={handleBack}
              className="p-2 rounded-lg text-slate-600 hover:text-slate-900 hover:bg-slate-100 transition flex items-center gap-1.5 text-xs font-semibold cursor-pointer"
              title="Back to Results"
            >
              <ArrowLeft size={16} />
              <span>Back to Results</span>
            </button>
            <div className="h-4 w-px bg-slate-200 hidden sm:block" />
            <div className="hidden sm:flex items-center gap-2 text-xs text-slate-500">
              <button
                type="button"
                onClick={handleBack}
                className="truncate max-w-[200px] hover:text-slate-800 hover:underline cursor-pointer text-left font-normal"
                title="Back to Results"
              >
                {assignmentName}
              </button>
              <ChevronRight size={13} className="text-slate-400" />
              <span className="font-semibold text-slate-800">
                {studentResult?.student_name || 'Student Evaluation'}
              </span>
            </div>
          </div>

          <div className="flex items-center gap-2 flex-wrap">
            {!isPending && !isRowUnevaluated && studentResult?.id && !isEditing && (
              <>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={startEditing}
                  className="text-xs font-semibold gap-1.5 border-slate-200 hover:bg-slate-50 cursor-pointer"
                >
                  Edit Score & Feedback
                </Button>
                {studentResult?.status === 'completed' && (
                  <Button
                    size="sm"
                    onClick={() => handleTogglePublish(!studentResult?.is_published)}
                    disabled={savingReview}
                    className={`text-xs font-semibold cursor-pointer ${
                      studentResult?.is_published
                        ? 'bg-slate-100 text-slate-700 hover:bg-slate-200 border border-slate-200'
                        : 'bg-emerald-600 text-white hover:bg-emerald-700'
                    }`}
                  >
                    {studentResult?.is_published ? 'Unpublish' : 'Publish to Student'}
                  </Button>
                )}
              </>
            )}
            {isEditing && (
              <>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => setIsEditing(false)}
                  disabled={savingReview}
                  className="text-xs font-semibold border-slate-200 cursor-pointer"
                >
                  Cancel
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => handleSaveReview(false)}
                  disabled={savingReview}
                  className="text-xs font-semibold border-blue-200 text-blue-700 hover:bg-blue-50 cursor-pointer"
                >
                  {savingReview ? 'Saving...' : 'Save Draft'}
                </Button>
                <Button
                  size="sm"
                  onClick={() => handleSaveReview(true)}
                  disabled={savingReview}
                  className="text-xs font-semibold bg-emerald-600 hover:bg-emerald-700 text-white cursor-pointer"
                >
                  {savingReview ? 'Saving...' : 'Save & Publish'}
                </Button>
              </>
            )}
            {nextPendingResult && (
              <Button
                variant="outline"
                size="sm"
                onClick={() => {
                  const nextSid = nextPendingResult.submission_id || nextPendingResult.id;
                  navigate(`${basePath}/results/${id}/student/${nextSid}`, {
                    state: { evaluation, studentResult: nextPendingResult, from: location.state?.from },
                  });
                }}
                className="text-xs font-semibold border-amber-300 text-amber-800 bg-amber-50 hover:bg-amber-100 cursor-pointer"
              >
                Next Pending →
              </Button>
            )}
            <Button
              variant="outline"
              size="sm"
              onClick={handleReEvaluate}
              disabled={reEvaluating || isEditing}
              className="text-xs font-semibold gap-1.5 border-slate-200 hover:bg-slate-50"
            >
              <RefreshCw size={13} className={reEvaluating ? 'animate-spin' : ''} />
              {reEvaluating ? 'Evaluating...' : isRowUnevaluated ? 'Evaluate' : 'Re-evaluate'}
            </Button>

            {studentResult?.submission_link && (
              <a
                href={studentResult.submission_link}
                target="_blank"
                rel="noreferrer"
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold text-white bg-blue-600 hover:bg-blue-700 transition shadow-xs"
              >
                <ExternalLink size={13} />
                <span>Open Submission</span>
              </a>
            )}
            {studentResult?.submission_file_url && (
              <a
                href={studentResult.submission_file_url}
                target="_blank"
                rel="noreferrer"
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold text-white bg-blue-600 hover:bg-blue-700 transition shadow-xs"
              >
                <FileText size={13} />
                <span>View File</span>
              </a>
            )}
          </div>
        </div>
      </div>

      <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 pt-6 space-y-6">
        {loading ? (
          <div className="space-y-6">
            <Skeleton className="h-32 w-full rounded-2xl" />
            <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
              <Skeleton className="h-64 lg:col-span-1 rounded-2xl" />
              <Skeleton className="h-64 lg:col-span-2 rounded-2xl" />
            </div>
          </div>
        ) : (
          <>
            {/* ─── Diagram 2: Why It's In Review & Integrity Action Banner ─── */}
            {((Array.isArray(studentResult?.review_reasons) && studentResult.review_reasons.length > 0) || studentResult?.escalated_to_lead) && (
              <div className="bg-amber-50/90 border border-amber-200 rounded-2xl p-4 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2 flex-wrap">
                    <span className="text-xs font-bold uppercase tracking-wider text-amber-900">
                      Why It&apos;s In Review:
                    </span>
                    {studentResult?.escalated_to_lead && (
                      <span className="text-xs font-bold px-2.5 py-0.5 rounded-full bg-purple-100 text-purple-900 border border-purple-300">
                        Escalated to Lead (Publish Blocked)
                      </span>
                    )}
                    {(studentResult?.review_reasons || []).map((r: string) => (
                      <span key={r} className="text-xs font-semibold px-2.5 py-0.5 rounded-full bg-white text-amber-900 border border-amber-300">
                        {r === 'ai_judged' ? 'AI-Judged' : r === 'integrity_flag' ? 'Integrity Flag' : r === 'near_pass' ? 'Near Pass' : r === 'recheck_requested' ? 'Re-check Requested' : 'Pending'}
                      </span>
                    ))}
                  </div>
                  {(studentResult?.review_reasons?.includes('integrity_flag') || studentResult?.escalated_to_lead) && (
                    <div className="flex items-center gap-2 flex-wrap">
                      <button
                        type="button"
                        disabled={savingReview}
                        onClick={() => handleIntegrityAction('dismiss')}
                        className="px-2.5 py-1 text-xs font-semibold rounded-lg bg-white border border-slate-300 text-slate-700 hover:bg-slate-50 cursor-pointer"
                      >
                        Dismiss Flag
                      </button>
                      <button
                        type="button"
                        disabled={savingReview}
                        onClick={() => setShowZeroConfirm((v) => !v)}
                        className="px-2.5 py-1 text-xs font-semibold rounded-lg bg-red-600 text-white hover:bg-red-700 cursor-pointer"
                      >
                        Confirm 0 (Violation)
                      </button>
                      <button
                        type="button"
                        disabled={savingReview}
                        onClick={() => handleIntegrityAction('escalate')}
                        className="px-2.5 py-1 text-xs font-semibold rounded-lg bg-purple-600 text-white hover:bg-purple-700 cursor-pointer"
                      >
                        Escalate to Lead
                      </button>
                    </div>
                  )}
                </div>
                {showZeroConfirm && (
                  <div className="flex flex-col sm:flex-row gap-2 pt-1">
                    <input
                      type="text"
                      value={integrityReasonDraft}
                      onChange={(e) => setIntegrityReasonDraft(e.target.value)}
                      placeholder="Enter required reason for confirming 0 marks..."
                      className="flex-1 px-3 py-1.5 text-xs rounded-lg border border-red-300 bg-white focus:outline-none"
                    />
                    <button
                      type="button"
                      disabled={savingReview || !integrityReasonDraft.trim()}
                      onClick={() => handleIntegrityAction('confirm_zero')}
                      className="px-3 py-1.5 text-xs font-semibold rounded-lg bg-red-700 text-white hover:bg-red-800 disabled:opacity-50 cursor-pointer"
                    >
                      Save 0 Marks
                    </button>
                  </div>
                )}
              </div>
            )}

            {/* ─── Hero Overview Card ─── */}
            <div className="bg-white rounded-2xl border border-slate-200/80 p-5 sm:p-6 shadow-xs relative overflow-hidden">
              <div className="flex flex-col md:flex-row md:items-center justify-between gap-6">
                {/* Student Info */}
                <div className="space-y-2">
                  <div className="flex items-center gap-2.5">
                    <div className="w-10 h-10 rounded-xl bg-blue-50 border border-blue-100 flex items-center justify-center text-blue-600 font-bold text-sm">
                      {studentResult?.student_name ? studentResult.student_name.charAt(0).toUpperCase() : <User size={18} />}
                    </div>
                    <div>
                      <h1 className="text-xl sm:text-2xl font-bold text-slate-900 tracking-tight">
                        {studentResult?.student_name || 'Unknown Student'}
                      </h1>
                      <p className="text-xs text-slate-500 font-medium">
                        Submission ID: <span className="font-mono text-slate-600">{studentResult?.submission_id || submissionId}</span>
                      </p>
                    </div>
                  </div>

                  {/* Metadata Chips */}
                  <div className="flex flex-wrap items-center gap-2 pt-2 text-xs text-slate-600">
                    {studentResult?.college_name && (
                      <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md bg-slate-100/80 font-medium">
                        <Building2 size={13} className="text-slate-500" />
                        {studentResult.college_name}
                      </span>
                    )}
                    {studentResult?.expected_graduation_year && (
                      <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md bg-slate-100/80 font-medium">
                        <Calendar size={13} className="text-slate-500" />
                        Batch {studentResult.expected_graduation_year}
                      </span>
                    )}
                    {evaluatorInfo && (
                      <span className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md border font-semibold uppercase text-[11px] ${evaluatorInfo.badgeClass}`}>
                        <evaluatorInfo.icon size={13} />
                        {evaluatorInfo.label}
                      </span>
                    )}
                  </div>
                </div>

                {/* Score & Status Pill */}
                <div className="flex items-center gap-4 bg-slate-50/80 p-4 rounded-xl border border-slate-100 shrink-0">
                  <div className="text-right">
                    <p className="text-[11px] uppercase tracking-wider font-semibold text-slate-400">Total Score</p>
                    <div className="flex items-baseline justify-end gap-1">
                      {isEditing && draftBreakdown.length === 0 ? (
                        <input
                          type="number"
                          min={0}
                          max={maxScore}
                          step={0.5}
                          value={draftMarks}
                          onChange={(e) => setDraftMarks(Math.min(maxScore, Math.max(0, Number(e.target.value) || 0)))}
                          className="w-20 text-right text-2xl font-extrabold text-slate-900 border border-blue-300 rounded-lg px-2 py-0.5 bg-white"
                        />
                      ) : (
                        <span className="text-3xl sm:text-4xl font-extrabold text-slate-900 tracking-tight">
                          {isPending || isRowUnevaluated || marks === null || (isFailed && !(Number(marks) > 0)) ? '—' : marks}
                        </span>
                      )}
                      <span className="text-sm font-semibold text-slate-400">/ {maxScore}</span>
                    </div>
                    <p className="text-xs font-semibold text-slate-500">
                      {isPending ? 'Evaluating...' : isRowUnevaluated ? 'Not evaluated' : isFailed ? 'Evaluation failed' : `${percentage}% overall`}
                    </p>
                  </div>

                  <div className="h-12 w-px bg-slate-200" />

                  <div className="flex flex-col items-center justify-center gap-1.5">
                    {isPending ? (
                      <span className="px-3 py-1 rounded-full text-xs font-semibold bg-amber-50 text-amber-700 border border-amber-200 animate-pulse">
                        Evaluating
                      </span>
                    ) : isRowUnevaluated ? (
                      <span className="px-3 py-1 rounded-full text-xs font-semibold bg-orange-50 text-orange-700 border border-orange-200">
                        Not evaluated
                      </span>
                    ) : isFailed ? (
                      <div className="flex flex-col items-center">
                        <span className="px-3 py-1 rounded-full text-xs font-semibold bg-red-50 text-red-700 border border-red-200">
                          Failed
                        </span>
                        {conciseFailureBadge && (
                          <span className="text-[10px] text-red-500 font-medium mt-1">
                            {conciseFailureBadge}
                          </span>
                        )}
                      </div>
                    ) : (
                      <>
                        <span className="px-3 py-1 rounded-full text-xs font-semibold bg-emerald-50 text-emerald-700 border border-emerald-200 flex items-center gap-1">
                          <CheckCircle2 size={13} /> Evaluated
                        </span>
                        <span className={`px-2.5 py-0.5 rounded-full text-[11px] font-semibold border ${
                          studentResult?.is_published
                            ? 'bg-teal-50 text-teal-800 border-teal-200'
                            : 'bg-amber-50 text-amber-800 border-amber-200'
                        }`}>
                          {studentResult?.is_published ? 'Published to Student' : 'Not Published (Draft)'}
                        </span>
                      </>
                    )}
                  </div>
                </div>
              </div>
            </div>

            {/* ─── Two-Column Details Layout ─── */}
            <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
              {/* Left Column: Rubric Breakdown (5 cols) */}
              <div className="lg:col-span-5 space-y-6">
                <div className="bg-white rounded-2xl border border-slate-200/80 p-5 shadow-xs">
                  <div className="flex items-center justify-between pb-3.5 border-b border-slate-100 mb-4">
                    <div className="flex items-center gap-2">
                      <Award size={18} className="text-blue-600" />
                      <h2 className="text-base font-bold text-slate-900">Rubric Criteria Breakdown</h2>
                    </div>
                    <span className="text-xs font-semibold text-slate-400">
                      {breakdown.length} {breakdown.length === 1 ? 'Criterion' : 'Criteria'}
                    </span>
                  </div>

                  {breakdown.length === 0 ? (
                    <div className="py-8 text-center text-slate-400 text-xs">
                      No criterion breakdown data returned for this submission.
                    </div>
                  ) : (
                    <div className="space-y-4">
                      {(isEditing ? draftBreakdown : breakdown).map((item: any, idx: number) => {
                        const critScore = Number(item.awarded ?? item.score ?? item.points ?? item.marks ?? 0);
                        const critMax = Number(
                          item.max ??
                          item.max_score ??
                          item.max_points ??
                          item.weight ??
                          item.maxScore ??
                          rubricCriteria[idx]?.weight ??
                          rubricCriteria[idx]?.max ??
                          20
                        );
                        const critPct = Math.min(100, Math.round((critScore / (critMax || 1)) * 100));

                        const criterionTitle =
                          item.item ||
                          item.criterion ||
                          item.name ||
                          item.title ||
                          item.label ||
                          rubricCriteria[idx]?.name ||
                          rubricCriteria[idx]?.title ||
                          rubricCriteria[idx]?.item ||
                          `Criterion ${idx + 1}`;

                        const explanation =
                          item.reason ||
                          item.reasoning ||
                          item.description ||
                          item.feedback ||
                          rubricCriteria[idx]?.description ||
                          '';

                        return (
                          <div key={idx} className="p-3.5 rounded-xl border border-slate-100 bg-slate-50/50 space-y-2">
                            <div className="flex items-start justify-between gap-2">
                              <div className="min-w-0 flex-1">
                                <h3 className="text-xs sm:text-sm font-bold text-slate-800 break-words">
                                  {criterionTitle}
                                </h3>
                                {isEditing ? (
                                  <div className="space-y-2 mt-1.5">
                                    <div className="flex flex-wrap gap-1">
                                      {[
                                        { key: 'FULLY_CORRECT', label: '100%', mult: 1.0 },
                                        { key: 'MOSTLY_CORRECT', label: '80%', mult: 0.8 },
                                        { key: 'PARTIALLY_CORRECT', label: '50%', mult: 0.5 },
                                        { key: 'INCORRECT', label: '10%', mult: 0.1 },
                                        { key: 'NOT_ATTEMPTED', label: '0%', mult: 0.0 },
                                      ].map((tier) => (
                                        <button
                                          key={tier.key}
                                          type="button"
                                          onClick={() => {
                                            const next = [...draftBreakdown];
                                            next[idx] = {
                                              ...next[idx],
                                              result_level: tier.key,
                                              awarded: Math.round(critMax * tier.mult * 10) / 10,
                                            };
                                            setDraftBreakdown(next);
                                          }}
                                          className={`px-2 py-0.5 text-[11px] font-semibold rounded border cursor-pointer ${
                                            item.result_level === tier.key
                                              ? 'bg-blue-600 text-white border-blue-600'
                                              : 'bg-white text-slate-700 border-slate-300 hover:bg-slate-50'
                                          }`}
                                        >
                                          {tier.label}
                                        </button>
                                      ))}
                                    </div>
                                    <textarea
                                      rows={2}
                                      value={item.reason ?? ''}
                                      onChange={(e) => {
                                        const next = [...draftBreakdown];
                                        next[idx] = { ...next[idx], reason: e.target.value };
                                        setDraftBreakdown(next);
                                      }}
                                      placeholder="Criterion feedback / reason..."
                                      className="w-full text-xs text-slate-700 bg-white border border-slate-200 rounded-lg p-2 focus:outline-none focus:ring-2 focus:ring-blue-100"
                                    />
                                  </div>
                                ) : (
                                  <>
                                    {explanation && (
                                      <p className="text-[11px] text-slate-500 mt-1 leading-relaxed">
                                        {explanation}
                                      </p>
                                    )}
                                    {item.vision_assessment && !item.confirmed_by_facilitator && (
                                      <div className="mt-2 p-2.5 rounded-lg bg-amber-50 border border-amber-200 space-y-1.5">
                                        <div className="flex items-center justify-between gap-2 flex-wrap">
                                          <span className="text-[11px] font-bold text-amber-900">
                                            AI Proposal ({item.vision_assessment.model || 'deepseek-flash'}): {item.vision_assessment.candidate_result_level || 'UNABLE_TO_VERIFY'}
                                          </span>
                                          <div className="flex items-center gap-1.5">
                                            <button
                                              type="button"
                                              disabled={savingReview}
                                              onClick={() => handleConfirmAiCriterion(idx, item.vision_assessment.candidate_result_level)}
                                              className="px-2 py-0.5 text-[11px] font-semibold rounded bg-emerald-600 text-white hover:bg-emerald-700 cursor-pointer"
                                            >
                                              Agree &amp; Confirm
                                            </button>
                                            <button
                                              type="button"
                                              onClick={startEditing}
                                              className="px-2 py-0.5 text-[11px] font-semibold rounded bg-white border border-amber-300 text-amber-900 hover:bg-amber-100 cursor-pointer"
                                            >
                                              Change Level
                                            </button>
                                          </div>
                                        </div>
                                        {Array.isArray(item.vision_assessment.findings) && item.vision_assessment.findings.length > 0 && (
                                          <ul className="list-disc pl-4 text-[11px] text-amber-800 space-y-0.5">
                                            {item.vision_assessment.findings.slice(0, 3).map((f: string, fIdx: number) => (
                                              <li key={fIdx}>{f}</li>
                                            ))}
                                          </ul>
                                        )}
                                      </div>
                                    )}
                                  </>
                                )}
                              </div>
                              {isEditing ? (
                                <div className="flex items-center gap-1 shrink-0">
                                  <input
                                    type="number"
                                    min={0}
                                    max={critMax}
                                    step={0.5}
                                    value={critScore}
                                    onChange={(e) => {
                                      const val = Math.min(critMax, Math.max(0, Number(e.target.value) || 0));
                                      const next = [...draftBreakdown];
                                      next[idx] = { ...next[idx], awarded: val };
                                      setDraftBreakdown(next);
                                    }}
                                    className="w-16 text-right text-xs font-bold text-slate-900 bg-white border border-blue-300 rounded-lg px-2 py-1"
                                  />
                                  <span className="text-xs font-semibold text-slate-500">/ {critMax}</span>
                                </div>
                              ) : (
                                <span className="px-2 py-0.5 rounded text-xs font-bold text-slate-900 bg-white border border-slate-200 shrink-0">
                                  {critScore} / {critMax} pts
                                </span>
                              )}
                            </div>

                            {/* Progress bar */}
                            <div className="w-full bg-slate-200 rounded-full h-1.5 overflow-hidden">
                              <div
                                className={`h-1.5 rounded-full transition-all duration-300 ${
                                  critPct >= 80 ? 'bg-emerald-500' : critPct >= 50 ? 'bg-amber-500' : 'bg-red-500'
                                }`}
                                style={{ width: `${critPct}%` }}
                              />
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>

                {/* Submission Links Card */}
                <div className="bg-white rounded-2xl border border-slate-200/80 p-5 shadow-xs space-y-3">
                  <h3 className="text-xs uppercase tracking-wider font-bold text-slate-400">Submission Deliverables</h3>
                  {Boolean(
                    (studentResult?.submission_updated_at || studentResult?.updated_at) &&
                    studentResult?.evaluated_at &&
                    new Date(studentResult.submission_updated_at || studentResult.updated_at).getTime() > new Date(studentResult.evaluated_at).getTime() + 2000
                  ) && (
                    <div className="flex items-center gap-2 p-3 bg-amber-50 border border-amber-200 rounded-xl text-amber-900 text-xs">
                      <RefreshCw size={15} className="text-amber-600 shrink-0" />
                      <div>
                        <p className="font-bold">Submission Updated After Evaluation</p>
                        <p className="text-[11px] text-amber-700">
                          Student resubmitted on {new Date(studentResult.submission_updated_at || studentResult.updated_at).toLocaleString()}. Please review and re-evaluate the new deliverables.
                        </p>
                      </div>
                    </div>
                  )}
                  <div className="space-y-2">
                    {studentResult?.submission_link && (
                      <a
                        href={studentResult.submission_link}
                        target="_blank"
                        rel="noreferrer"
                        className="flex items-center justify-between p-3 rounded-xl border border-slate-100 hover:border-blue-200 hover:bg-blue-50/50 transition group"
                      >
                        <div className="flex items-center gap-2.5 truncate">
                          <ExternalLink size={16} className="text-blue-600 shrink-0" />
                          <span className="text-xs font-semibold text-slate-800 group-hover:text-blue-600 truncate">
                            {studentResult.submission_link}
                          </span>
                        </div>
                        <span className="text-[11px] font-semibold text-blue-600 shrink-0">Open ↗</span>
                      </a>
                    )}
                    {studentResult?.submission_file_url && (
                      <a
                        href={studentResult.submission_file_url}
                        target="_blank"
                        rel="noreferrer"
                        className="flex items-center justify-between p-3 rounded-xl border border-slate-100 hover:border-blue-200 hover:bg-blue-50/50 transition group"
                      >
                        <div className="flex items-center gap-2.5 truncate">
                          <FileText size={16} className="text-blue-600 shrink-0" />
                          <span className="text-xs font-semibold text-slate-800 group-hover:text-blue-600 truncate">
                            {studentResult.submission_file_name || 'Download Submitted File'}
                          </span>
                        </div>
                        <span className="text-[11px] font-semibold text-blue-600 shrink-0">Download ↗</span>
                      </a>
                    )}
                    {!studentResult?.submission_link && !studentResult?.submission_file_url && (
                      <p className="text-xs text-slate-400 italic">No deliverable link or file attached.</p>
                    )}
                    {(studentResult?.submission_updated_at || studentResult?.updated_at || studentResult?.submitted_at) && (
                      <div className="pt-2 border-t border-slate-100 flex items-center justify-between text-[11px] text-slate-500">
                        <span>Submitted: {studentResult?.submitted_at ? new Date(studentResult.submitted_at).toLocaleDateString() : '—'}</span>
                        {(studentResult?.submission_updated_at || studentResult?.updated_at) && (
                          <span className="font-semibold text-slate-700">
                            Updated: {new Date(studentResult.submission_updated_at || studentResult.updated_at).toLocaleDateString()}
                          </span>
                        )}
                      </div>
                    )}
                  </div>
                </div>
              </div>

              {/* Right Column: AI Qualitative Feedback & Assertions (7 cols) */}
              <div className="lg:col-span-7 space-y-6">
                {/* Facilitator / Admin Extra Comment */}
                {(isEditing || studentResult?.facilitator_comment) && (
                  <div className="bg-white rounded-2xl border border-blue-200/80 p-5 shadow-xs space-y-3">
                    <div className="flex items-center gap-2 pb-3 border-b border-slate-100">
                      <User size={18} className="text-blue-600" />
                      <h2 className="text-base font-bold text-slate-900">Facilitator / Admin Comment</h2>
                    </div>
                    {isEditing ? (
                      <textarea
                        rows={3}
                        value={draftComment}
                        onChange={(e) => setDraftComment(e.target.value)}
                        placeholder="Add an extra note or explanation for the student (visible once published)..."
                        className="w-full text-xs sm:text-sm text-slate-700 bg-slate-50 border border-slate-200 rounded-xl p-3 focus:outline-none focus:ring-2 focus:ring-blue-100"
                      />
                    ) : (
                      <div className="text-xs sm:text-sm text-slate-700 leading-relaxed whitespace-pre-line bg-blue-50/50 p-4 rounded-xl border border-blue-100">
                        {studentResult.facilitator_comment}
                      </div>
                    )}
                  </div>
                )}

                {/* AI Executive Summary */}
                <div className="bg-white rounded-2xl border border-slate-200/80 p-5 shadow-xs space-y-3">
                  <div className="flex items-center gap-2 pb-3 border-b border-slate-100">
                    <Sparkles size={18} className="text-indigo-600" />
                    <h2 className="text-base font-bold text-slate-900">AI Evaluation Summary</h2>
                  </div>

                  {isEditing ? (
                    <textarea
                      rows={4}
                      value={draftSummary}
                      onChange={(e) => setDraftSummary(e.target.value)}
                      placeholder="Edit evaluation summary..."
                      className="w-full text-xs sm:text-sm text-slate-700 bg-slate-50 border border-slate-200 rounded-xl p-3 focus:outline-none focus:ring-2 focus:ring-blue-100"
                    />
                  ) : summary ? (
                    <div className="text-xs sm:text-sm text-slate-700 leading-relaxed space-y-2 whitespace-pre-line bg-indigo-50/40 p-4 rounded-xl border border-indigo-100/60">
                      {summary}
                    </div>
                  ) : (
                    <p className="text-xs text-slate-400 italic py-2">No summary feedback available.</p>
                  )}
                </div>

                {/* Key Strengths Card */}
                {(isEditing || strengths.length > 0) && (
                  <div className="bg-white rounded-2xl border border-slate-200/80 p-5 shadow-xs space-y-3">
                    <div className="flex items-center gap-2 pb-3 border-b border-slate-100">
                      <CheckCircle2 size={18} className="text-emerald-600" />
                      <h2 className="text-sm sm:text-base font-bold text-slate-900">Key Strengths</h2>
                    </div>
                    {isEditing ? (
                      <textarea
                        rows={4}
                        value={draftStrengthsText}
                        onChange={(e) => setDraftStrengthsText(e.target.value)}
                        placeholder="One strength per line..."
                        className="w-full text-xs sm:text-sm text-slate-700 bg-slate-50 border border-slate-200 rounded-xl p-3 focus:outline-none focus:ring-2 focus:ring-blue-100"
                      />
                    ) : (
                      <ul className="space-y-2">
                        {strengths.map((item: string, i: number) => (
                          <li key={i} className="flex items-start gap-2.5 text-xs sm:text-sm text-slate-700 bg-emerald-50/40 p-3 rounded-xl border border-emerald-100/60">
                            <span className="text-emerald-600 font-bold mt-0.5">•</span>
                            <span>{item}</span>
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                )}

                {/* Areas for Improvement / Issues Card */}
                {(isEditing || issues.length > 0) && (
                  <div className="bg-white rounded-2xl border border-slate-200/80 p-5 shadow-xs space-y-3">
                    <div className="flex items-center gap-2 pb-3 border-b border-slate-100">
                      <AlertTriangle size={18} className="text-amber-600" />
                      <h2 className="text-sm sm:text-base font-bold text-slate-900">Areas for Improvement</h2>
                    </div>
                    {isEditing ? (
                      <textarea
                        rows={5}
                        value={draftIssuesText}
                        onChange={(e) => setDraftIssuesText(e.target.value)}
                        placeholder="One issue per line..."
                        className="w-full text-xs sm:text-sm text-slate-700 bg-slate-50 border border-slate-200 rounded-xl p-3 focus:outline-none focus:ring-2 focus:ring-blue-100"
                      />
                    ) : (
                      <ul className="space-y-2">
                        {issues.map((item: string, i: number) => (
                          <li key={i} className="flex items-start gap-2.5 text-xs sm:text-sm text-slate-700 bg-amber-50/40 p-3 rounded-xl border border-amber-100/60">
                            <span className="text-amber-600 font-bold mt-0.5">•</span>
                            <span>{item}</span>
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                )}

                {/* Cell-Level / Test Assertions Evidence */}
                {cellEvidence.length > 0 && (
                  <div className="bg-white rounded-2xl border border-slate-200/80 p-5 shadow-xs space-y-3">
                    <div className="flex items-center justify-between pb-3 border-b border-slate-100">
                      <div className="flex items-center gap-2">
                        <Layers size={18} className="text-slate-600" />
                        <h2 className="text-sm sm:text-base font-bold text-slate-900">Evaluation Assertions & Evidence</h2>
                      </div>
                      <span className="text-xs text-slate-400 font-semibold">{cellEvidence.length} Checks</span>
                    </div>

                    <div className="max-h-[360px] overflow-y-auto space-y-2 pr-1 custom-scrollbar">
                      {cellEvidence.map((ev: any, i: number) => {
                        const passed = ev.passed === true;
                        const cellLoc = ev.cell ? `[${ev.sheet ? `${ev.sheet}!` : ''}${ev.cell}] ` : (ev.sheet ? `[${ev.sheet}] ` : '');

                        return (
                          <div
                            key={i}
                            className={`p-3 rounded-xl border text-xs flex items-start gap-2.5 ${
                              passed ? 'bg-emerald-50/30 border-emerald-100 text-emerald-900' : 'bg-red-50/30 border-red-100 text-red-900'
                            }`}
                          >
                            <span className={`font-bold mt-0.5 ${passed ? 'text-emerald-600' : 'text-red-600'}`}>
                              {passed ? '✓' : '✗'}
                            </span>
                            <div className="flex-1 space-y-0.5">
                              <p className="font-semibold">
                                {cellLoc}{ev.reason || ev.criterion || 'Assertion Check'}
                              </p>
                              {ev.expectedValue !== undefined && (
                                <p className="text-[11px] opacity-80">
                                  Expected: <span className="font-mono">{String(ev.expectedValue)}</span>
                                  {ev.actualValue !== undefined && (
                                    <> | Actual: <span className="font-mono">{String(ev.actualValue)}</span></>
                                  )}
                                </p>
                              )}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                )}
              </div>
            </div>
          </>
        )}
      </div>
    </div>
  );
}

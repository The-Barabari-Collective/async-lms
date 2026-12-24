import { useCallback, useEffect, useState } from 'react';
import {
  AlertTriangle,
  ArrowLeft,
  Building2,
  Calendar,
  CheckCircle2,
  Edit3,
  ExternalLink,
  Layers,
  Loader2,
  RefreshCw,
  Save,
  Sparkles,
  Users,
} from 'lucide-react';
import { batchTasksApi } from '@/services/batchTasks';
import toast from 'react-hot-toast';

interface CriterionItem {
  item?: string;
  criterion?: string;
  name?: string;
  title?: string;
  label?: string;
  criteria?: string;
  awarded?: number;
  score?: number;
  points?: number;
  marks?: number;
  max?: number;
  max_score?: number;
  max_points?: number;
  maxScore?: number;
  weight?: number;
  reason?: string;
  reasoning?: string;
  description?: string;
  feedback?: string;
  status?: string;
}

interface ParsedFeedback {
  summary: string;
  strengths: string[];
  issues: string[];
  breakdown: CriterionItem[];
}

function parseFeedback(raw: unknown): ParsedFeedback {
  if (!raw) return { summary: '', strengths: [], issues: [], breakdown: [] };
  let parsed: Record<string, unknown> = {};
  if (typeof raw === 'string') {
    try {
      const first = JSON.parse(raw);
      parsed = typeof first === 'object' && first ? first : { summary: raw };
    } catch {
      return { summary: raw, strengths: [], issues: [], breakdown: [] };
    }
  } else if (typeof raw === 'object') {
    parsed = raw as Record<string, unknown>;
  }

  if (typeof parsed.summary === 'string' && parsed.summary.trim().startsWith('{')) {
    try {
      const inner = JSON.parse(parsed.summary) as Record<string, unknown>;
      parsed = { ...parsed, ...inner };
    } catch {
      // keep outer summary
    }
  }

  const summary = String(parsed.summary || parsed.feedback || parsed.error || '');
  const strengths = Array.isArray(parsed.strengths) ? parsed.strengths.map(String) : [];
  const issues = Array.isArray(parsed.issues)
    ? parsed.issues.map(String)
    : Array.isArray(parsed.improvements)
      ? parsed.improvements.map(String)
      : [];
  const breakdown = Array.isArray(parsed.breakdown)
    ? (parsed.breakdown as CriterionItem[])
    : Array.isArray(parsed.rubric_breakdown)
      ? (parsed.rubric_breakdown as CriterionItem[])
      : [];

  return { summary, strengths, issues, breakdown };
}

interface BatchTaskResultDetailsModalProps {
  taskId: string;
  taskType?: string;
  submissionId: string | null;
  onClose: () => void;
  onSaved: () => void;
}

export default function BatchTaskResultDetailsModal({
  taskId,
  taskType,
  submissionId,
  onClose,
  onSaved,
}: BatchTaskResultDetailsModalProps) {
  const [loading, setLoading] = useState(false);
  const [detail, setDetail] = useState<Record<string, unknown> | null>(null);
  const [isEditing, setIsEditing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [reEvaluating, setReEvaluating] = useState(false);
  const [publishing, setPublishing] = useState(false);

  const [draftScore, setDraftScore] = useState<string>('0');
  const [draftSummary, setDraftSummary] = useState('');
  const [draftStrengths, setDraftStrengths] = useState('');
  const [draftIssues, setDraftIssues] = useState('');
  const [draftBreakdown, setDraftBreakdown] = useState<CriterionItem[]>([]);

  const applyDetail = useCallback((d: Record<string, unknown>) => {
    setDetail(d);
    const fb = parseFeedback(d.feedback);
    setDraftScore(d.final_score != null ? String(d.final_score) : '0');
    setDraftSummary(fb.summary);
    setDraftStrengths(fb.strengths.join('\n'));
    setDraftIssues(fb.issues.join('\n'));
    setDraftBreakdown(fb.breakdown.map((c) => ({ ...c })));
  }, []);

  const loadDetail = useCallback(async (silent = false) => {
    if (!submissionId) return null;
    if (!silent) setLoading(true);
    try {
      const res = await batchTasksApi.getResultDetail(taskId, submissionId);
      const d = res.data?.data || {};
      applyDetail(d);
      return d;
    } catch {
      if (!silent) toast.error('Failed to load evaluation details');
      return null;
    } finally {
      if (!silent) setLoading(false);
    }
  }, [taskId, submissionId, applyDetail]);

  useEffect(() => {
    if (!submissionId) {
      setDetail(null);
      setIsEditing(false);
      return;
    }
    loadDetail(false);
  }, [submissionId, loadDetail]);

  if (!submissionId) return null;

  const fb = parseFeedback(detail?.feedback);
  const artifacts = Array.isArray(detail?.artifacts)
    ? (detail.artifacts as { artifact_type: string; url: string }[])
    : [];

  const handleSaveReview = async () => {
    const resultId = detail?.result_id as string | undefined;
    if (!resultId) {
      toast.error('Run evaluation first before saving a review');
      return;
    }
    setSaving(true);
    try {
      const bSum = draftBreakdown.reduce((sum, item) => sum + Number(item.awarded ?? item.score ?? item.points ?? item.marks ?? 0), 0);
      const bMax = draftBreakdown.reduce((sum, item) => sum + Number(item.max ?? item.max_score ?? item.max_points ?? item.weight ?? item.maxScore ?? 0), 0);
      const computedBreakdownSum = draftBreakdown.length > 0
        ? (bMax > 0 && bMax !== 100 ? Math.round((bSum / bMax) * 100 * 100) / 100 : bSum)
        : Number(draftScore);
      const finalScore = Number.isFinite(computedBreakdownSum) ? Math.max(0, Math.min(100, computedBreakdownSum)) : Number(draftScore) || 0;

      await batchTasksApi.reviewResult(taskId, resultId, {
        final_score: finalScore,
        feedback: {
          summary: draftSummary,
          strengths: draftStrengths.split('\n').map((s) => s.trim()).filter(Boolean),
          issues: draftIssues.split('\n').map((s) => s.trim()).filter(Boolean),
          breakdown: draftBreakdown,
        },
      });
      toast.success('Evaluation review saved');
      setIsEditing(false);
      await loadDetail(true);
      onSaved();
    } catch {
      toast.error('Failed to save review');
    } finally {
      setSaving(false);
    }
  };

  const handleTogglePublish = async () => {
    const resultId = detail?.result_id as string | undefined;
    if (!resultId) return;
    const nextPublish = !detail?.is_published;
    setPublishing(true);
    try {
      await batchTasksApi.publishResults(taskId, [resultId], nextPublish);
      toast.success(nextPublish ? 'Result published to student' : 'Result unpublished');
      await loadDetail(true);
      onSaved();
    } catch {
      toast.error('Failed to update publish status');
    } finally {
      setPublishing(false);
    }
  };

  const handleReEvaluate = async () => {
    const versionId = detail?.current_version_id as string | undefined;
    if (!versionId) {
      toast.error('No submission version found to evaluate');
      return;
    }
    setReEvaluating(true);
    try {
      await batchTasksApi.evaluate(taskId, { submissionVersionIds: [versionId] });
      toast.success('Re-evaluation started');
      await loadDetail(true);
      for (let i = 0; i < 60; i++) {
        await new Promise((r) => setTimeout(r, 2000));
        const latest = await loadDetail(true);
        const st = String(latest?.evaluation_status || '').toLowerCase();
        if (st && st !== 'queued' && st !== 'running' && st !== 'pending') {
          break;
        }
      }
      onSaved();
    } catch (err: unknown) {
      const msg = (err as { response?: { data?: { message?: string } } })?.response?.data?.message || 'Re-evaluation failed';
      toast.error(msg);
    } finally {
      setReEvaluating(false);
    }
  };

  const displayName = String(detail?.group_name || detail?.student_name || detail?.submitted_by_name || 'Student');
  const initials = displayName.trim().slice(0, 1).toUpperCase() || 'S';
  const taskTitle = String(detail?.task_title || 'Batch Task');
  const isQuiz = (taskType || String(detail?.task_type || '')).toLowerCase() === 'quiz';
  const evalTypeLabel = String(detail?.statement_evaluator_type || detail?.task_evaluator_type || 'AUTO').toUpperCase();
  const evalStatus = String(detail?.evaluation_status || 'pending').toLowerCase();
  const isRunning = reEvaluating || evalStatus === 'queued' || evalStatus === 'running';
  const effectiveFb: ParsedFeedback = isRunning
    ? { summary: '', strengths: [], issues: [], breakdown: [] }
    : fb;
  const numericScore = isRunning
    ? 0
    : (detail?.final_score != null ? Number(detail.final_score) : null);
  const primaryArtifactUrl = artifacts[0]?.url || '';

  return (
    <div className='space-y-4'>
      {/* Top Action Bar (matching Image 3) */}
      <div className='bg-white rounded-xl border border-slate-200 px-4 py-3 flex flex-wrap items-center justify-between gap-3'>
        <div className='flex items-center gap-2.5 text-xs sm:text-sm min-w-0'>
          <button
            type='button'
            onClick={onClose}
            className='inline-flex items-center gap-1.5 font-semibold text-slate-700 hover:text-[#333D7C] cursor-pointer shrink-0'
          >
            <ArrowLeft className='w-4 h-4' /> Back to Results
          </button>
          <span className='text-slate-300'>|</span>
          <span className='text-slate-400 truncate max-w-[180px]'>{taskTitle}</span>
          <span className='text-slate-300'>&gt;</span>
          <span className='font-semibold text-slate-800 truncate'>{displayName}</span>
        </div>

        <div className='flex flex-wrap items-center gap-2 shrink-0'>
          {!isQuiz && (
            <>
              {Boolean(detail?.result_id) && !isEditing && (
                <button
                  type='button'
                  onClick={() => setIsEditing(true)}
                  className='inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold border border-slate-200 bg-white text-slate-700 hover:bg-slate-50 cursor-pointer'
                >
                  <Edit3 className='w-3.5 h-3.5' /> Edit Score &amp; Feedback
                </button>
              )}
              {isEditing && (
                <>
                  <button
                    type='button'
                    disabled={saving}
                    onClick={handleSaveReview}
                    className='inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg text-xs font-semibold bg-[#333D7C] text-white hover:bg-[#283063] disabled:opacity-50 cursor-pointer'
                  >
                    <Save className='w-3.5 h-3.5' /> {saving ? 'Saving...' : 'Save Changes'}
                  </button>
                  <button
                    type='button'
                    onClick={() => { setIsEditing(false); if (detail) applyDetail(detail); }}
                    className='px-3 py-1.5 rounded-lg text-xs font-semibold border border-slate-200 text-slate-600 hover:bg-slate-50 cursor-pointer'
                  >
                    Cancel
                  </button>
                </>
              )}
              {Boolean(detail?.result_id) && (
                <button
                  type='button'
                  disabled={publishing}
                  onClick={handleTogglePublish}
                  className='inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold border border-slate-200 bg-slate-50 text-slate-700 hover:bg-slate-100 disabled:opacity-50 cursor-pointer'
                >
                  {detail?.is_published ? 'Unpublish' : 'Publish'}
                </button>
              )}
              <button
                type='button'
                disabled={reEvaluating || !detail?.current_version_id}
                onClick={handleReEvaluate}
                className='inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold border border-slate-200 bg-white text-slate-700 hover:bg-slate-50 disabled:opacity-50 cursor-pointer'
              >
                <RefreshCw className={`w-3.5 h-3.5 ${reEvaluating ? 'animate-spin' : ''}`} />
                {reEvaluating ? 'Re-evaluating...' : 'Re-evaluate'}
              </button>
            </>
          )}
          {primaryArtifactUrl && (
            <a
              href={primaryArtifactUrl}
              target='_blank'
              rel='noopener noreferrer'
              className='inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg text-xs font-semibold bg-[#2563EB] text-white hover:bg-[#1D4ED8]'
            >
              <ExternalLink className='w-3.5 h-3.5' /> Open Submission
            </a>
          )}
        </div>
      </div>

      {/* Student & Score Header Card (matching Image 1) */}
      <div className='bg-white rounded-2xl border border-slate-200 p-5 flex flex-col md:flex-row md:items-center justify-between gap-4'>
        <div className='flex items-start gap-3.5 min-w-0'>
          <div className='w-11 h-11 rounded-xl bg-blue-50 border border-blue-100 text-[#2563EB] font-bold text-base flex items-center justify-center shrink-0'>
            {initials}
          </div>
          <div className='space-y-2 min-w-0'>
            <div>
              <h2 className='text-lg font-bold text-slate-900 truncate'>{displayName}</h2>
              <p className='text-xs text-slate-400 font-mono truncate'>
                Submission ID: {String(detail?.submission_id || submissionId)}
              </p>
            </div>
            <div className='flex flex-wrap items-center gap-2 text-xs text-slate-600'>
              {Boolean(detail?.college_name) && (
                <span className='inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-slate-50 border border-slate-200'>
                  <Building2 className='w-3.5 h-3.5 text-slate-400' /> {String(detail?.college_name)}
                </span>
              )}
              {Boolean(detail?.grad_year) && (
                <span className='inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-slate-50 border border-slate-200'>
                  <Calendar className='w-3.5 h-3.5 text-slate-400' /> Batch {String(detail?.grad_year)}
                </span>
              )}
              <span className='inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-slate-50 border border-slate-200 font-semibold text-slate-700'>
                <Layers className='w-3.5 h-3.5 text-slate-400' /> {isQuiz ? 'CLASSROOM QUIZ' : `${evalTypeLabel} EVALUATOR`}
              </span>
              {Boolean(detail?.statement_title) && (
                <span className='inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-indigo-50 border border-indigo-200 text-indigo-700 font-semibold'>
                  {String(detail?.statement_title)}
                </span>
              )}
            </div>
          </div>
        </div>

        <div className='rounded-xl border border-slate-200 bg-slate-50/70 px-4 py-3 flex items-center gap-4 shrink-0 self-start md:self-auto'>
          <div>
            <p className='text-[10px] font-bold tracking-wider uppercase text-slate-400'>Total Score</p>
            <div className='flex items-baseline gap-1 mt-0.5'>
              <span className='text-2xl font-extrabold text-slate-900'>
                {numericScore != null ? numericScore : '—'}
              </span>
              <span className='text-xs font-semibold text-slate-400'>/ 100</span>
            </div>
            <p className='text-[11px] text-slate-500'>
              {isRunning
                ? 'Re-evaluating...'
                : numericScore != null
                  ? `${Math.round(numericScore)}% overall`
                  : 'Not evaluated'}
            </p>
          </div>
          <div className='flex flex-col gap-1.5 items-end'>
            {isQuiz ? (
              <span className='inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[11px] font-semibold border bg-emerald-50 text-emerald-700 border-emerald-200'>
                <CheckCircle2 className='w-3 h-3' /> Completed
              </span>
            ) : (
              <>
                <span
                  className={`inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[11px] font-semibold border ${
                    evalStatus === 'completed' || evalStatus === 'published'
                      ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                      : evalStatus === 'failed'
                        ? 'bg-red-50 text-red-700 border-red-200'
                        : 'bg-amber-50 text-amber-700 border-amber-200'
                  }`}
                >
                  <CheckCircle2 className='w-3 h-3' />
                  {evalStatus === 'completed' || evalStatus === 'published'
                    ? 'Evaluated'
                    : evalStatus === 'failed'
                      ? 'Failed'
                      : evalStatus === 'queued' || evalStatus === 'running'
                        ? 'Running'
                        : 'Pending'}
                </span>
                <span
                  className={`px-2.5 py-0.5 rounded-full text-[11px] font-semibold border ${
                    detail?.is_published
                      ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                      : 'bg-amber-50 text-amber-800 border-amber-200'
                  }`}
                >
                  {detail?.is_published ? 'Published to Student' : 'Not Published'}
                </span>
              </>
            )}
          </div>
        </div>
      </div>

      {/* Body */}
      <div className='space-y-5'>
        {loading ? (
          <div className='bg-white rounded-2xl border border-slate-200 flex items-center justify-center h-48 text-sm text-slate-500 gap-2'>
            <Loader2 className='w-4 h-4 animate-spin' /> Loading submission details...
          </div>
        ) : (
          <div className='space-y-5'>
              {/* Failure banner if failed */}
              {Boolean(detail?.failure_reason) && (
                <div className='rounded-xl border border-red-200 bg-red-50 p-4 flex items-start gap-2.5 text-sm text-red-700'>
                  <AlertTriangle className='w-4 h-4 shrink-0 mt-0.5' />
                  <div>
                    <p className='font-semibold'>Evaluation Failed</p>
                    <p className='text-xs mt-0.5'>{String(detail?.failure_reason)}</p>
                  </div>
                </div>
              )}

              {/* Team Members (Group Projects / Hackathons) */}
              {Array.isArray(detail?.group_members) && (detail.group_members as { id: string; full_name: string; email?: string; is_leader?: boolean }[]).length > 0 && (
                <div className='rounded-xl border border-slate-200 bg-white p-4 space-y-2.5'>
                  <div className='flex items-center justify-between'>
                    <h3 className='text-xs font-bold uppercase tracking-wider text-slate-500 flex items-center gap-1.5'>
                      <Users className='w-3.5 h-3.5 text-[#333D7C]' />
                      Team Members ({(detail.group_members as unknown[]).length})
                    </h3>
                    {Boolean(detail?.submitted_by_name) && (
                      <span className='text-xs text-slate-500'>
                        Submitted by <strong className='text-slate-800'>{String(detail.submitted_by_name)}</strong>
                        {detail?.version_number ? ` (v${String(detail.version_number)})` : ''}
                      </span>
                    )}
                  </div>
                  <div className='flex flex-wrap gap-2'>
                    {(detail.group_members as { id: string; full_name: string; email?: string; is_leader?: boolean }[]).map((m) => (
                      <div
                        key={m.id}
                        className='inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-xs border border-slate-200 bg-slate-50 text-slate-800'
                        title={m.email || m.full_name}
                      >
                        <span className='font-medium'>{m.full_name}</span>
                        {m.is_leader && (
                          <span className='px-1.5 py-0.2 rounded bg-indigo-50 text-indigo-700 border border-indigo-200 text-[10px] font-semibold'>
                            Leader
                          </span>
                        )}
                        {detail?.submitted_by === m.id && (
                          <span className='px-1.5 py-0.2 rounded bg-emerald-50 text-emerald-700 border border-emerald-200 text-[10px] font-semibold'>
                            Submitter
                          </span>
                        )}
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {/* Submitted Artifacts / Links */}
              {artifacts.length > 0 && (
                <div className='rounded-xl border border-slate-200 bg-white p-4 flex flex-wrap items-center gap-2'>
                  <span className='text-xs font-semibold text-slate-500 mr-1'>Submitted Artifacts:</span>
                  {artifacts.map((art, i) => (
                    <a
                      key={i}
                      href={art.url}
                      target='_blank'
                      rel='noopener noreferrer'
                      className='inline-flex items-center gap-1.5 px-3 py-1 rounded-lg text-xs font-semibold bg-indigo-50 text-[#333D7C] border border-indigo-100 hover:bg-indigo-100'
                    >
                      <span className='uppercase text-[10px]'>{art.artifact_type}</span>
                      <ExternalLink className='w-3 h-3' />
                    </a>
                  ))}
                </div>
              )}

              <div className='grid grid-cols-1 lg:grid-cols-12 gap-5'>
                {/* Left Column: Rubric Criteria Breakdown (5 cols) */}
                <div className='lg:col-span-5 rounded-xl border border-slate-200 bg-white p-5 space-y-4'>
                  <div className='flex items-center justify-between'>
                    <h3 className='text-sm font-bold text-[#1e293b]'>
                      {isQuiz ? 'Question Breakdown' : 'Rubric Criteria Breakdown'}
                    </h3>
                    <span className='text-xs font-semibold text-slate-500'>
                      {effectiveFb.breakdown.length}{' '}
                      {isQuiz
                        ? (effectiveFb.breakdown.length === 1 ? 'Question' : 'Questions')
                        : (effectiveFb.breakdown.length === 1 ? 'Criterion' : 'Criteria')}
                    </span>
                  </div>

                  {isEditing && draftBreakdown.length === 0 && (
                    <div>
                      <label className='block text-xs font-semibold text-slate-600 mb-1'>Total Score (0-100)</label>
                      <input
                        type='number'
                        min={0}
                        max={100}
                        value={draftScore}
                        onChange={(e) => setDraftScore(e.target.value)}
                        className='w-full px-3 py-2 text-sm rounded-lg border border-slate-200'
                      />
                    </div>
                  )}

                  {(isEditing ? draftBreakdown : effectiveFb.breakdown).length === 0 ? (
                    <p className='text-xs text-slate-400 italic py-4'>
                      {isRunning ? 'Re-evaluating submission... criteria will appear once completed.' : 'No criterion breakdown data returned for this submission.'}
                    </p>
                  ) : (
                    <div className='space-y-3'>
                      {(isEditing ? draftBreakdown : effectiveFb.breakdown).map((item, idx) => {
                        const critScore = Number(item.awarded ?? item.score ?? item.points ?? item.marks ?? 0);
                        const critMax = Number(
                          item.max ??
                          item.max_score ??
                          item.max_points ??
                          item.weight ??
                          item.maxScore ??
                          20
                        );
                        const critPct = Math.min(100, Math.round((critScore / (critMax || 1)) * 100));
                        const criterionTitle =
                          item.item ||
                          item.criterion ||
                          item.name ||
                          item.title ||
                          item.label ||
                          item.criteria ||
                          `Criterion ${idx + 1}`;
                        const explanation =
                          item.reason ||
                          item.reasoning ||
                          item.description ||
                          item.feedback ||
                          '';

                        return (
                          <div key={idx} className='p-3.5 rounded-xl border border-slate-100 bg-slate-50/70 space-y-2'>
                            <div className='flex items-start justify-between gap-2'>
                              <div className='min-w-0 flex-1'>
                                <h4 className='text-xs font-bold text-slate-800 break-words'>{criterionTitle}</h4>
                                {isEditing ? (
                                  <textarea
                                    rows={2}
                                    value={explanation}
                                    onChange={(e) => {
                                      const next = [...draftBreakdown];
                                      next[idx] = { ...next[idx], reason: e.target.value, feedback: e.target.value };
                                      setDraftBreakdown(next);
                                    }}
                                    placeholder='Criterion feedback / reason...'
                                    className='w-full mt-1.5 px-2.5 py-1.5 text-xs rounded-lg border border-slate-200 bg-white'
                                  />
                                ) : (
                                  explanation && <p className='text-[11px] text-slate-500 mt-1 leading-relaxed'>{explanation}</p>
                                )}
                              </div>
                              {isEditing ? (
                                <div className='flex items-center gap-1 shrink-0'>
                                  <input
                                    type='number'
                                    min={0}
                                    max={critMax}
                                    step={0.5}
                                    value={critScore}
                                    onChange={(e) => {
                                      const val = Math.min(critMax, Math.max(0, Number(e.target.value) || 0));
                                      const next = [...draftBreakdown];
                                      next[idx] = { ...next[idx], awarded: val, score: val };
                                      setDraftBreakdown(next);
                                    }}
                                    className='w-16 px-2 py-1 text-xs font-bold text-right rounded-lg border border-slate-200 bg-white'
                                  />
                                  <span className='text-xs font-semibold text-slate-500'>/ {critMax}</span>
                                </div>
                              ) : (
                                <span className='px-2 py-0.5 rounded text-xs font-bold text-slate-900 bg-white border border-slate-200 shrink-0'>
                                  {critScore} / {critMax} pts
                                </span>
                              )}
                            </div>
                            <div className='w-full bg-slate-200 rounded-full h-1.5 overflow-hidden'>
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

                {/* Right Column: Quiz Summary (for quiz) or AI Summary / Strengths / Improvements */}
                <div className='lg:col-span-7 space-y-4'>
                  {isQuiz ? (
                    (() => {
                      const totalQuestions = effectiveFb.breakdown.length;
                      const correctAnswers = effectiveFb.breakdown.filter(
                        (item) => Number(item.awarded ?? item.score ?? item.points ?? item.marks ?? 0) > 0
                      ).length;
                      const incorrectAnswers = Math.max(0, totalQuestions - correctAnswers);
                      return (
                        <div className='rounded-xl border border-slate-200 bg-white p-5 space-y-4'>
                          <div className='flex items-center justify-between gap-2'>
                            <h3 className='text-sm font-bold text-[#1e293b] flex items-center gap-1.5'>
                              <CheckCircle2 className='w-4 h-4 text-emerald-600' /> Quiz Summary
                            </h3>
                            {effectiveFb.summary && (
                              <span className='text-xs font-medium text-slate-500'>{effectiveFb.summary}</span>
                            )}
                          </div>
                          <div className='grid grid-cols-2 sm:grid-cols-4 gap-3'>
                            <div className='rounded-xl border border-slate-200 bg-slate-50/70 p-3.5'>
                              <p className='text-[11px] font-semibold text-slate-500'>Total Questions</p>
                              <p className='text-xl font-extrabold text-slate-900 mt-1'>{totalQuestions}</p>
                            </div>
                            <div className='rounded-xl border border-emerald-200 bg-emerald-50/60 p-3.5'>
                              <p className='text-[11px] font-semibold text-emerald-700'>Correct Answers</p>
                              <p className='text-xl font-extrabold text-emerald-700 mt-1'>{correctAnswers}</p>
                            </div>
                            <div className='rounded-xl border border-red-200 bg-red-50/60 p-3.5'>
                              <p className='text-[11px] font-semibold text-red-700'>Incorrect Answers</p>
                              <p className='text-xl font-extrabold text-red-700 mt-1'>{incorrectAnswers}</p>
                            </div>
                            <div className='rounded-xl border border-indigo-200 bg-indigo-50/60 p-3.5'>
                              <p className='text-[11px] font-semibold text-indigo-700'>Score</p>
                              <p className='text-xl font-extrabold text-indigo-700 mt-1'>
                                {numericScore != null ? `${Math.round(numericScore)}%` : '—'}
                              </p>
                            </div>
                          </div>
                        </div>
                      );
                    })()
                  ) : (
                    <>
                      <div className='rounded-xl border border-slate-200 bg-white p-5 space-y-2.5'>
                        <h3 className='text-sm font-bold text-[#1e293b] flex items-center gap-1.5'>
                          <Sparkles className='w-4 h-4 text-indigo-600' /> AI Evaluation Summary
                        </h3>
                        {isEditing ? (
                          <textarea
                            rows={4}
                            value={draftSummary}
                            onChange={(e) => setDraftSummary(e.target.value)}
                            placeholder='Edit evaluation summary...'
                            className='w-full px-3 py-2 text-xs rounded-lg border border-slate-200'
                          />
                        ) : effectiveFb.summary ? (
                          <p className='text-xs sm:text-sm text-slate-700 leading-relaxed whitespace-pre-wrap'>{effectiveFb.summary}</p>
                        ) : (
                          <p className='text-xs text-slate-400 italic'>
                            {isRunning ? 'Re-evaluating...' : 'No summary feedback available.'}
                          </p>
                        )}
                      </div>

                      <div className='rounded-xl border border-slate-200 bg-white p-5 space-y-2.5'>
                        <h3 className='text-sm font-bold text-[#1e293b] flex items-center gap-1.5'>
                          <CheckCircle2 className='w-4 h-4 text-emerald-600' /> Key Strengths
                        </h3>
                        {isEditing ? (
                          <textarea
                            rows={3}
                            value={draftStrengths}
                            onChange={(e) => setDraftStrengths(e.target.value)}
                            placeholder='One strength per line...'
                            className='w-full px-3 py-2 text-xs rounded-lg border border-slate-200'
                          />
                        ) : effectiveFb.strengths.length > 0 ? (
                          <ul className='space-y-1.5'>
                            {effectiveFb.strengths.map((s, i) => (
                              <li key={i} className='flex items-start gap-2 text-xs sm:text-sm text-slate-700'>
                                <CheckCircle2 className='w-3.5 h-3.5 text-emerald-600 shrink-0 mt-0.5' />
                                <span>{s}</span>
                              </li>
                            ))}
                          </ul>
                        ) : (
                          <p className='text-xs text-slate-400 italic'>
                            {isRunning ? 'Re-evaluating...' : 'No strengths recorded.'}
                          </p>
                        )}
                      </div>

                      <div className='rounded-xl border border-slate-200 bg-white p-5 space-y-2.5'>
                        <h3 className='text-sm font-bold text-[#1e293b] flex items-center gap-1.5'>
                          <AlertTriangle className='w-4 h-4 text-amber-600' /> Areas for Improvement
                        </h3>
                        {isEditing ? (
                          <textarea
                            rows={3}
                            value={draftIssues}
                            onChange={(e) => setDraftIssues(e.target.value)}
                            placeholder='One improvement item per line...'
                            className='w-full px-3 py-2 text-xs rounded-lg border border-slate-200'
                          />
                        ) : effectiveFb.issues.length > 0 ? (
                          <ul className='space-y-1.5'>
                            {effectiveFb.issues.map((item, i) => (
                              <li key={i} className='flex items-start gap-2 text-xs sm:text-sm text-slate-700'>
                                <AlertTriangle className='w-3.5 h-3.5 text-amber-600 shrink-0 mt-0.5' />
                                <span>{item}</span>
                              </li>
                            ))}
                          </ul>
                        ) : (
                          <p className='text-xs text-slate-400 italic'>
                            {isRunning ? 'Re-evaluating...' : 'No improvement items recorded.'}
                          </p>
                        )}
                      </div>
                    </>
                  )}
                </div>
              </div>
            </div>
          )}
      </div>
    </div>
  );
}

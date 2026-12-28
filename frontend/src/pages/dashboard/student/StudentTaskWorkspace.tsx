import { useEffect, useMemo, useState } from 'react';
import { useNavigate, useParams } from 'react-router';
import {
  ArrowLeft,
  Clock,
  Users,
  CheckCircle2,
  AlertTriangle,
  Send,
  Upload,
  FileText,
  ExternalLink,
  Eye,
  Sparkles,
  Trophy,
  X,
} from 'lucide-react';
import { batchTasksApi, type BatchTaskItem } from '@/services/batchTasks';
import { FormattedContent } from '@/utils/contentFormat';
import { useUrlPermissionGuard } from '@/hooks/useUrlPermissionGuard';
import { UrlPermissionStatusBanner } from '@/components/common/assignment/UrlPermissionStatusBanner';
import {
  ALL_SUBMISSION_TYPES,
  SUBMISSION_TYPE_CONFIGS,
  type SubmissionType,
} from '@/utils/types';
import toast from 'react-hot-toast';

interface StudentTaskDetailResponse {
  task: BatchTaskItem;
  group?: {
    id: string;
    name: string;
    leader_id?: string | null;
    members?: { id: string; full_name: string; email?: string; is_leader?: boolean }[];
  } | null;
  statement?: {
    id: string;
    title: string;
    description?: string | null;
    evaluator_type?: string | null;
    max_score?: number;
    instruction_file_url?: string | null;
    instruction_file_name?: string | null;
  } | null;
  current_submission?: {
    submission_id: string;
    submission_status: string;
    version_number?: number | null;
    submitted_at?: string | null;
    submitted_by?: string | null;
    submitted_by_name?: string | null;
    submission_payload?: {
      submissionType?: string;
      notes?: string;
      submissionLink?: string;
      fileName?: string | null;
    } | null;
    artifacts?: { artifact_type: string; url: string }[];
  } | null;
  published_result?: {
    result_id?: string | null;
    final_score?: number | null;
    feedback?: {
      summary?: string;
      strengths?: string[];
      issues?: string[];
      improvements?: string[];
      breakdown?: Record<string, unknown>[];
      rubric_breakdown?: Record<string, unknown>[];
    } | string | null;
    failure_reason?: string | null;
    published_at?: string;
    student_recheck_status?: string | null;
    student_recheck_comment?: string | null;
    student_recheck_at?: string | null;
  } | null;
  quiz_session?: {
    session_id: string;
    session_status: string;
    started_at?: string | null;
    ends_at?: string | null;
    attempt_id?: string | null;
    attempt_status?: string | null;
    attempt_score?: number | null;
    attempt_submitted_at?: string | null;
    question_count?: number;
    total_marks?: number;
  } | null;
}

const VALID_SUBMISSION_TYPES = new Set<SubmissionType>(ALL_SUBMISSION_TYPES);

export default function StudentTaskWorkspace() {
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const [detail, setDetail] = useState<StudentTaskDetailResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [activeType, setActiveType] = useState<SubmissionType>('github');
  const [solutionUrl, setSolutionUrl] = useState('');
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [notes, setNotes] = useState('');
  const [screenshotFiles, setScreenshotFiles] = useState<File[]>([]);
  const [recheckOpen, setRecheckOpen] = useState(false);
  const [recheckComment, setRecheckComment] = useState('');
  const [sendingRecheck, setSendingRecheck] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [submitSuccess, setSubmitSuccess] = useState<string | null>(null);
  const [attemptId, setAttemptId] = useState<string | null>(null);
  const [attemptEndsAt, setAttemptEndsAt] = useState<string | null>(null);
  const [secondsLeft, setSecondsLeft] = useState<number | null>(null);
  const [feedbackModalOpen, setFeedbackModalOpen] = useState(false);

  const {
    permissionStatus,
    checkUrl,
    recheck,
    resetPermission: resetUrlGuard,
  } = useUrlPermissionGuard(solutionUrl, activeType !== 'file');
  const checkingUrl = Boolean(permissionStatus.isChecking);
  const isUrlBlocked =
    permissionStatus.verdict === 'DEFINITE_RESTRICTED' ||
    permissionStatus.verdict === 'SSRF_BLOCKED' ||
    permissionStatus.verdict === 'INVALID_URL';

  const allowedTypes = useMemo<SubmissionType[]>(() => {
    const raw = detail?.task?.allowed_deliverables;
    const filtered = Array.isArray(raw)
      ? raw.filter((t): t is SubmissionType => VALID_SUBMISSION_TYPES.has(t as SubmissionType))
      : [];
    return filtered.length > 0 ? filtered : ['file', 'github', 'url'];
  }, [detail?.task?.allowed_deliverables]);

  useEffect(() => {
    if (allowedTypes.length > 0 && !allowedTypes.includes(activeType)) {
      setActiveType(allowedTypes[0]);
      setSolutionUrl('');
      setSelectedFile(null);
      resetUrlGuard();
    }
  }, [allowedTypes, activeType, resetUrlGuard]);

  useEffect(() => {
    const isBeforeStart =
      Boolean(detail?.task?.start_at) &&
      new Date(detail!.task.start_at!).getTime() > Date.now();
    const targetIso = isBeforeStart
      ? detail!.task.start_at
      : attemptEndsAt || detail?.task?.end_at || detail?.task?.due_at;
    if (!targetIso) return;
    const updateTimer = () => {
      const diff = Math.max(0, Math.floor((new Date(targetIso).getTime() - Date.now()) / 1000));
      setSecondsLeft(diff);
    };
    updateTimer();
    const timer = setInterval(updateTimer, 1000);
    return () => clearInterval(timer);
  }, [attemptEndsAt, detail]);

  const formatCountdown = (totalSec: number) => {
    const h = String(Math.floor(totalSec / 3600)).padStart(2, '0');
    const m = String(Math.floor((totalSec % 3600) / 60)).padStart(2, '0');
    const s = String(totalSec % 60).padStart(2, '0');
    return `${h}:${m}:${s}`;
  };

  const handleStartAttempt = async () => {
    if (!id) return;
    setError(null);
    try {
      const res = await batchTasksApi.startAttempt(id);
      const data = res.data.data as { id?: string; attempt_ends_at?: string };
      if (data.id) setAttemptId(data.id);
      if (data.attempt_ends_at) setAttemptEndsAt(data.attempt_ends_at);
    } catch (err: unknown) {
      const msg = (err as { response?: { data?: { message?: string } } })?.response?.data?.message || 'Unable to start attempt';
      setError(msg);
    }
  };

  const hydrateSubmissionForm = (data: StudentTaskDetailResponse) => {
    const sub = data.current_submission;
    if (!sub) return;
    const rawAllowed = data.task?.allowed_deliverables;
    const validAllowed = Array.isArray(rawAllowed)
      ? rawAllowed.filter((t): t is SubmissionType => VALID_SUBMISSION_TYPES.has(t as SubmissionType))
      : [];
    const effectiveAllowed: SubmissionType[] = validAllowed.length > 0 ? validAllowed : ['file', 'github', 'url'];

    const payloadType = sub.submission_payload?.submissionType;
    const firstArtType = sub.artifacts?.[0]?.artifact_type;
    let resolvedType: SubmissionType = effectiveAllowed[0];
    if (payloadType && effectiveAllowed.includes(payloadType as SubmissionType)) {
      resolvedType = payloadType as SubmissionType;
    } else if (firstArtType === 'github' && effectiveAllowed.includes('github')) {
      resolvedType = 'github';
    } else if (firstArtType === 'deployed_url' && effectiveAllowed.includes('url')) {
      resolvedType = 'url';
    } else if (firstArtType === 'zip' && effectiveAllowed.includes('file')) {
      resolvedType = 'file';
    }

    const link = sub.submission_payload?.submissionLink || sub.artifacts?.[0]?.url || '';
    setActiveType(resolvedType);
    setSolutionUrl(resolvedType === 'file' ? '' : link);
    setNotes(sub.submission_payload?.notes || '');
  };

  useEffect(() => {
    if (!id) return;
    setLoading(true);
    setError(null);
    batchTasksApi
      .studentDetail(id)
      .then((res) => {
        const data = res.data.data as unknown as StudentTaskDetailResponse;
        setDetail(data);
        hydrateSubmissionForm(data);
      })
      .catch((err: unknown) => {
        const msg = (err as { response?: { data?: { message?: string } } })?.response?.data?.message || 'Unable to load task';
        setError(msg);
      })
      .finally(() => setLoading(false));
  }, [id]);

  const handleFileChange = (file: File | null) => {
    if (!file) return;
    if (file.size > 100 * 1024 * 1024) {
      toast.error('File size must be 100MB or less');
      return;
    }
    setSelectedFile(file);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!id) return;
    setError(null);
    setSubmitSuccess(null);

    const cfg = SUBMISSION_TYPE_CONFIGS[activeType];
    const artifacts: {
      artifact_type: string;
      url?: string;
      mime_type?: string;
      file_size_bytes?: number;
    }[] = [];

    try {
      setSubmitting(true);

      if (activeType === 'file') {
        if (!selectedFile) {
          setSubmitting(false);
          return toast.error('Please select a file to upload');
        }
        const upRes = await batchTasksApi.uploadSubmissionFile(id, selectedFile);
        const uploaded = upRes.data.data;
        const isZip = selectedFile.name.toLowerCase().endsWith('.zip') || uploaded.mime_type?.includes('zip');
        artifacts.push({
          artifact_type: isZip ? 'zip' : 'docs',
          url: uploaded.url,
          mime_type: uploaded.mime_type,
          file_size_bytes: uploaded.file_size_bytes,
        });
      } else {
        const trimmedUrl = solutionUrl.trim();
        if (!trimmedUrl) {
          setSubmitting(false);
          return toast.error(`Please enter your ${cfg?.label || activeType} URL`);
        }
        if (!/^https?:\/\//i.test(trimmedUrl)) {
          setSubmitting(false);
          return toast.error(`Please provide a valid ${cfg?.shortLabel || activeType} URL starting with https://`);
        }

        // Pre-submission URL Permission Guard (blocks private GitHub repos & restricted Google/Figma links)
        const guardResult = await checkUrl(trimmedUrl, true);
        if (guardResult.verdict === 'DEFINITE_RESTRICTED') {
          setSubmitting(false);
          return toast.error(
            guardResult.message || 'Access Denied: Your repository or document is private. Please enable public/view access before submitting.'
          );
        }
        if (guardResult.verdict === 'SSRF_BLOCKED' || guardResult.verdict === 'INVALID_URL') {
          setSubmitting(false);
          return toast.error(guardResult.message || 'Invalid submission link.');
        }

        const artifactType = activeType === 'github' ? 'github' : activeType === 'url' ? 'deployed_url' : 'docs';
        artifacts.push({ artifact_type: artifactType, url: trimmedUrl });
      }

      if (screenshotFiles.length > 0) {
        for (const shot of screenshotFiles.slice(0, 5)) {
          const shotRes = await batchTasksApi.uploadSubmissionFile(id, shot);
          const up = shotRes.data.data;
          artifacts.push({
            artifact_type: 'screenshot',
            url: up.url,
            mime_type: up.mime_type,
            file_size_bytes: up.file_size_bytes,
          });
        }
      }

      const idemKey = `sub-${id}-${Date.now()}`;
      const res = await batchTasksApi.submitWork(
        id,
        {
          attempt_id: attemptId,
          payload: {
            submissionType: activeType,
            notes: notes.trim(),
            submissionLink: activeType === 'file' ? artifacts[0]?.url : solutionUrl.trim(),
            fileName: selectedFile?.name || null,
          },
          artifacts,
        },
        idemKey
      );
      const versionNum = (res.data.data as { version?: { version_number?: number } })?.version?.version_number;
      setSubmitSuccess(`Submitted successfully (Version v${versionNum || 1}).`);
      setSelectedFile(null);
      toast.success(`Submitted Version v${versionNum || 1}`);
      const refreshed = await batchTasksApi.studentDetail(id);
      const refreshedData = refreshed.data.data as unknown as StudentTaskDetailResponse;
      setDetail(refreshedData);
      hydrateSubmissionForm(refreshedData);
    } catch (err: unknown) {
      const msg = (err as { response?: { data?: { message?: string } } })?.response?.data?.message || 'Submission failed';
      setError(msg);
      toast.error(msg);
    } finally {
      setSubmitting(false);
    }
  };

  if (loading) {
    return <div className='p-8 max-w-5xl mx-auto text-slate-500 text-sm'>Loading task workspace...</div>;
  }

  if (error && !detail) {
    return (
      <div className='p-8 max-w-5xl mx-auto space-y-4'>
        <button onClick={() => navigate('/dashboard/student/assignments')} className='inline-flex items-center gap-1.5 text-sm text-slate-600 hover:text-slate-900 cursor-pointer'>
          <ArrowLeft className='w-4 h-4' /> Back to Assignments
        </button>
        <div className='p-4 rounded-xl border border-red-200 bg-red-50 text-red-700 text-sm flex items-center gap-2'>
          <AlertTriangle className='w-4 h-4 shrink-0' /> {error}
        </div>
      </div>
    );
  }

  const task = detail?.task;
  if (!task) return null;

  const currentTypeCfg = SUBMISSION_TYPE_CONFIGS[activeType];
  const briefMarkdown = detail.statement?.description || task.description;
  const instructionUrl = detail.statement?.instruction_file_url || task.instruction_file_url;
  const instructionName = detail.statement?.instruction_file_name || task.instruction_file_name;

  return (
    <div className='p-4 sm:p-6 md:p-8 max-w-6xl mx-auto space-y-6'>
      <div className='flex items-center justify-between gap-4 flex-wrap'>
        <button onClick={() => navigate('/dashboard/student/assignments')} className='inline-flex items-center gap-1.5 text-sm font-medium text-slate-600 hover:text-slate-900 cursor-pointer'>
          <ArrowLeft className='w-4 h-4' /> Back to Assignments
        </button>
        <div className='flex items-center gap-2'>
          {task.task_type === 'weekly_task' && !attemptId && (
            <button
              type='button'
              onClick={handleStartAttempt}
              className='px-3 py-1.5 rounded-lg text-xs font-semibold bg-[#333D7C] text-white hover:bg-[#283063] cursor-pointer'
            >
              Start Timed Attempt
            </button>
          )}
          {secondsLeft !== null && (
            <span className='inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-mono font-bold bg-red-50 text-red-700 border border-red-200'>
              <Clock className='w-3.5 h-3.5' /> {formatCountdown(secondsLeft)}
            </span>
          )}
        </div>
      </div>

      {detail.published_result && (() => {
        const rawFb = detail.published_result.feedback;
        let parsedFb: Record<string, unknown> = {};
        if (typeof rawFb === 'string') {
          try { parsedFb = JSON.parse(rawFb); } catch { parsedFb = { summary: rawFb }; }
        } else if (rawFb && typeof rawFb === 'object') {
          parsedFb = rawFb as Record<string, unknown>;
        }
        const summaryText = String(parsedFb.summary || '');
        const strengthsList = Array.isArray(parsedFb.strengths) ? parsedFb.strengths.map(String) : [];
        const issuesList = Array.isArray(parsedFb.issues)
          ? parsedFb.issues.map(String)
          : Array.isArray(parsedFb.improvements)
            ? parsedFb.improvements.map(String)
            : [];
        const breakdownList = (Array.isArray(parsedFb.breakdown)
          ? parsedFb.breakdown
          : Array.isArray(parsedFb.rubric_breakdown)
            ? parsedFb.rubric_breakdown
            : []) as Record<string, unknown>[];
        const pubScore = detail.published_result.final_score != null ? Number(detail.published_result.final_score) : null;
        const primaryLink = detail.current_submission?.artifacts?.[0]?.url || '';

        return (
          <>
            <div className='rounded-xl border border-emerald-200 bg-emerald-50/70 p-5 space-y-2'>
              <div className='flex flex-wrap items-center justify-between gap-3'>
                <div className='flex items-center gap-2 text-emerald-800 font-bold text-base'>
                  <CheckCircle2 className='w-5 h-5' /> Published Score: {pubScore ?? '—'} / 100
                </div>
                <div className='flex items-center gap-2 flex-wrap'>
                  {detail.published_result.result_id && (
                    <button
                      type='button'
                      onClick={() => {
                        setRecheckComment(detail.published_result?.student_recheck_comment || '');
                        setRecheckOpen((v) => !v);
                      }}
                      className='inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold bg-amber-50 border border-amber-300 text-amber-800 hover:bg-amber-100 cursor-pointer'
                    >
                      {detail.published_result.student_recheck_status === 'requested'
                        ? 'Re-check Requested'
                        : 'Request Re-check'}
                    </button>
                  )}
                  <button
                    type='button'
                    onClick={() => setFeedbackModalOpen(true)}
                    className='inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg text-xs font-semibold bg-white border border-emerald-300 text-emerald-800 hover:bg-emerald-100/60 shadow-2xs cursor-pointer'
                  >
                    <Eye className='w-3.5 h-3.5' /> View Detailed Feedback
                  </button>
                </div>
              </div>
              {detail.published_result.student_recheck_status === 'requested' && detail.published_result.student_recheck_comment && (
                <div className='rounded-lg bg-amber-50 border border-amber-200 px-3 py-2 text-xs text-amber-900'>
                  <strong>Your Re-check Comment:</strong> {detail.published_result.student_recheck_comment}
                </div>
              )}
              {recheckOpen && detail.published_result.result_id && (
                <div className='rounded-xl bg-white border border-amber-200 p-3.5 space-y-2.5'>
                  <label className='block text-xs font-semibold text-slate-700'>
                    Tell your facilitator what was missed or why the score needs a re-check
                  </label>
                  <textarea
                    rows={2}
                    value={recheckComment}
                    onChange={(e) => setRecheckComment(e.target.value)}
                    placeholder='e.g. I implemented the delete button, but did not receive marks for it.'
                    className='w-full px-3 py-2 text-xs rounded-lg border border-slate-200 focus:outline-none focus:ring-2 focus:ring-amber-200'
                  />
                  <div className='flex items-center justify-end gap-2'>
                    <button
                      type='button'
                      onClick={() => setRecheckOpen(false)}
                      className='px-3 py-1.5 text-xs font-semibold text-slate-600 hover:bg-slate-100 rounded-lg cursor-pointer'
                    >
                      Cancel
                    </button>
                    <button
                      type='button'
                      disabled={sendingRecheck || !recheckComment.trim()}
                      onClick={async () => {
                        if (!id || !detail.published_result?.result_id) return;
                        setSendingRecheck(true);
                        try {
                          await batchTasksApi.requestRecheck(id, detail.published_result.result_id, recheckComment.trim());
                          toast.success('Re-check comment sent to facilitator');
                          setRecheckOpen(false);
                          const refreshed = await batchTasksApi.studentDetail(id);
                          setDetail(refreshed.data.data as unknown as StudentTaskDetailResponse);
                        } catch (err: any) {
                          toast.error(err?.response?.data?.message || 'Failed to send re-check request');
                        } finally {
                          setSendingRecheck(false);
                        }
                      }}
                      className='px-3.5 py-1.5 text-xs font-semibold rounded-lg bg-amber-600 text-white hover:bg-amber-700 disabled:opacity-50 cursor-pointer'
                    >
                      {sendingRecheck ? 'Sending...' : 'Send to Facilitator'}
                    </button>
                  </div>
                </div>
              )}
              {detail.published_result.failure_reason && (
                <p className='text-sm text-red-700'>Reason: {detail.published_result.failure_reason}</p>
              )}
              {summaryText && <p className='text-sm text-emerald-900'>{summaryText}</p>}
            </div>

            {feedbackModalOpen && (
              <div className='fixed inset-0 z-50 bg-slate-900/50 backdrop-blur-xs flex items-center justify-center p-3 sm:p-5'>
                <div className='w-full max-w-2xl max-h-[88vh] rounded-2xl bg-white border border-slate-200 shadow-2xl flex flex-col overflow-hidden'>
                  <div className='px-6 py-4 border-b border-slate-100 flex items-start justify-between gap-3'>
                    <div>
                      <div className='flex items-center gap-2 text-[11px] font-bold uppercase tracking-wider text-indigo-700'>
                        <span>{task.task_type.replace('_', ' ')}</span>
                        {detail.statement && <span className='text-slate-400'>• {detail.statement.title}</span>}
                      </div>
                      <h2 className='text-lg font-bold text-slate-900 mt-0.5'>{task.title}</h2>
                    </div>
                    <button
                      type='button'
                      onClick={() => setFeedbackModalOpen(false)}
                      className='p-1.5 rounded-lg text-slate-400 hover:text-slate-700 hover:bg-slate-100 cursor-pointer'
                    >
                      <X className='w-4 h-4' />
                    </button>
                  </div>

                  <div className='flex-1 overflow-y-auto p-6 space-y-5'>
                    {/* Score Banner Card */}
                    <div className='rounded-2xl bg-gradient-to-r from-[#1e2653] to-[#333D7C] text-white p-5 flex flex-wrap items-center justify-between gap-4'>
                      <div className='flex items-center gap-4'>
                        <div className='w-12 h-12 rounded-xl bg-white/10 border border-white/20 flex items-center justify-center'>
                          <Trophy className='w-6 h-6 text-amber-300' />
                        </div>
                        <div>
                          <div className='flex items-baseline gap-1'>
                            <span className='text-3xl font-extrabold'>{pubScore ?? '—'}</span>
                            <span className='text-sm text-indigo-200'>/ 100</span>
                          </div>
                          <p className='text-xs text-indigo-200 mt-0.5'>
                            {pubScore != null ? `Overall Score: ${Math.round(pubScore)}%` : 'Evaluated'}
                          </p>
                        </div>
                      </div>
                      {primaryLink && (
                        <a
                          href={primaryLink}
                          target='_blank'
                          rel='noopener noreferrer'
                          className='inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-white/15 hover:bg-white/25 border border-white/20 text-xs font-semibold text-white'
                        >
                          <ExternalLink className='w-3.5 h-3.5' /> View Submitted Work
                        </a>
                      )}
                    </div>

                    {/* Summary */}
                    {summaryText && (
                      <div className='rounded-xl border border-slate-200 bg-slate-50/70 p-4 space-y-1.5'>
                        <h3 className='text-xs font-bold uppercase tracking-wider text-indigo-700 flex items-center gap-1.5'>
                          <Sparkles className='w-3.5 h-3.5' /> Evaluator Feedback Summary
                        </h3>
                        <p className='text-xs sm:text-sm text-slate-700 leading-relaxed whitespace-pre-wrap'>{summaryText}</p>
                      </div>
                    )}

                    {/* Rubric Criteria Breakdown */}
                    <div className='space-y-3'>
                      <div className='flex items-center justify-between'>
                        <h3 className='text-sm font-bold text-slate-900'>Rubric Criteria Breakdown</h3>
                        <span className='text-xs font-semibold text-slate-500'>
                          {breakdownList.length} {breakdownList.length === 1 ? 'Criterion' : 'Criteria'}
                        </span>
                      </div>
                      {breakdownList.length === 0 ? (
                        <p className='text-xs text-slate-400 italic'>No criterion-level breakdown available.</p>
                      ) : (
                        <div className='space-y-2.5'>
                          {breakdownList.map((item, idx) => {
                            const critScore = Number(item.awarded ?? item.score ?? item.points ?? item.marks ?? 0);
                            const critMax = Number(item.max ?? item.max_score ?? item.max_points ?? item.weight ?? item.maxScore ?? 20);
                            const critPct = Math.min(100, Math.round((critScore / (critMax || 1)) * 100));
                            const critTitle = String(item.item || item.criterion || item.name || item.title || item.label || item.criteria || `Criterion ${idx + 1}`);
                            const critDesc = String(item.reason || item.reasoning || item.description || item.feedback || '');
                            return (
                              <div key={idx} className='p-3.5 rounded-xl border border-slate-200 bg-white space-y-2'>
                                <div className='flex items-start justify-between gap-2'>
                                  <div className='min-w-0 flex-1'>
                                    <h4 className='text-xs sm:text-sm font-bold text-slate-800 break-words'>{critTitle}</h4>
                                    {critDesc && <p className='text-[11px] text-slate-500 mt-1 leading-relaxed'>{critDesc}</p>}
                                  </div>
                                  <span className='px-2 py-0.5 rounded text-xs font-bold text-slate-900 bg-slate-50 border border-slate-200 shrink-0'>
                                    {critScore} / {critMax} pts
                                  </span>
                                </div>
                                <div className='w-full bg-slate-200 rounded-full h-1.5 overflow-hidden'>
                                  <div
                                    className={`h-1.5 rounded-full ${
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

                    {/* Key Strengths */}
                    {strengthsList.length > 0 && (
                      <div className='rounded-xl border border-emerald-200 bg-emerald-50/40 p-4 space-y-2'>
                        <h3 className='text-xs font-bold uppercase tracking-wider text-emerald-800 flex items-center gap-1.5'>
                          <CheckCircle2 className='w-3.5 h-3.5' /> Key Strengths
                        </h3>
                        <ul className='space-y-1.5'>
                          {strengthsList.map((s, i) => (
                            <li key={i} className='flex items-start gap-2 text-xs sm:text-sm text-slate-700'>
                              <CheckCircle2 className='w-3.5 h-3.5 text-emerald-600 shrink-0 mt-0.5' />
                              <span>{s}</span>
                            </li>
                          ))}
                        </ul>
                      </div>
                    )}

                    {/* Areas for Improvement */}
                    {issuesList.length > 0 && (
                      <div className='rounded-xl border border-amber-200 bg-amber-50/40 p-4 space-y-2'>
                        <h3 className='text-xs font-bold uppercase tracking-wider text-amber-800 flex items-center gap-1.5'>
                          <AlertTriangle className='w-3.5 h-3.5' /> Areas for Improvement
                        </h3>
                        <ul className='space-y-1.5'>
                          {issuesList.map((it, i) => (
                            <li key={i} className='flex items-start gap-2 text-xs sm:text-sm text-slate-700'>
                              <AlertTriangle className='w-3.5 h-3.5 text-amber-600 shrink-0 mt-0.5' />
                              <span>{it}</span>
                            </li>
                          ))}
                        </ul>
                      </div>
                    )}
                  </div>

                  <div className='px-6 py-3 border-t border-slate-100 bg-slate-50/70 flex items-center justify-end'>
                    <button
                      type='button'
                      onClick={() => setFeedbackModalOpen(false)}
                      className='px-4 py-2 rounded-lg text-xs font-semibold bg-[#1e293b] text-white hover:bg-slate-800 cursor-pointer'
                    >
                      Close
                    </button>
                  </div>
                </div>
              </div>
            )}
          </>
        );
      })()}

      <div className='space-y-6'>
        {/* Top: Full-Width Rich Rendered Brief */}
        <div className='rounded-2xl border border-slate-200 bg-white p-6 sm:p-8 space-y-5'>
          <div className='space-y-2'>
            <div className='flex items-center gap-2 flex-wrap'>
              <span className='px-2.5 py-0.5 rounded-md text-xs font-semibold bg-[#333D7C]/10 text-[#333D7C] uppercase'>
                {task.task_type.replace('_', ' ')}
              </span>
              {detail.group && (
                <span className='inline-flex items-center gap-1 px-2.5 py-0.5 rounded-md text-xs font-semibold bg-emerald-50 text-emerald-700'>
                  <Users className='w-3.5 h-3.5' /> {detail.group.name}
                </span>
              )}
            </div>
            <h1 className='text-2xl font-bold text-[#1e293b]'>{task.title}</h1>
            {detail.statement && (
              <div className='pt-1 text-sm font-semibold text-indigo-700'>
                Assigned Problem Statement: {detail.statement.title}
                {detail.statement.max_score ? ` (${detail.statement.max_score} pts)` : ''}
              </div>
            )}
            {Array.isArray(detail.group?.members) && detail.group.members.length > 0 && (
              <div className='pt-2 flex flex-wrap items-center gap-2'>
                <span className='text-xs font-semibold text-slate-500'>Team:</span>
                {detail.group.members.map((m) => (
                  <span
                    key={m.id}
                    className='inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-xs border border-slate-200 bg-slate-50 text-slate-700'
                  >
                    <span>{m.full_name}</span>
                    {m.is_leader && (
                      <span className='px-1 rounded bg-indigo-50 text-indigo-700 text-[10px] font-semibold'>Leader</span>
                    )}
                    {detail.current_submission?.submitted_by === m.id && (
                      <span className='px-1 rounded bg-emerald-50 text-emerald-700 text-[10px] font-semibold'>Submitter</span>
                    )}
                  </span>
                ))}
              </div>
            )}
          </div>

          {briefMarkdown ? (
            <div className='prose prose-slate prose-sm max-w-none border-t border-slate-100 pt-4'>
              <FormattedContent content={briefMarkdown} />
            </div>
          ) : (
            <p className='text-sm text-slate-400 italic border-t border-slate-100 pt-4'>No detailed instructions provided.</p>
          )}

          {instructionUrl && (
            <div className='pt-4 border-t border-slate-100'>
              <a
                href={instructionUrl}
                target='_blank'
                rel='noopener noreferrer'
                className='inline-flex items-center gap-2 text-sm font-semibold text-[#333D7C] hover:underline'
              >
                <FileText className='w-4 h-4' />
                <span>{instructionName || 'Download Full Instructions'}</span>
                <ExternalLink className='w-3.5 h-3.5' />
              </a>
            </div>
          )}
        </div>

        {/* Group / Latest Submission Status Banner */}
        {detail.current_submission && (
          <div className='rounded-xl border border-indigo-200 bg-indigo-50/50 p-4 flex flex-wrap items-center justify-between gap-3'>
            <div className='space-y-0.5 text-xs sm:text-sm'>
              <p className='font-semibold text-slate-800'>
                {detail.group ? 'Group Submission' : 'Latest Submission'}:{' '}
                <span className='text-indigo-700'>
                  Submitted by {detail.current_submission.submitted_by_name || 'teammate'}
                  {detail.current_submission.version_number ? ` (v${detail.current_submission.version_number})` : ''}
                </span>
              </p>
              {detail.current_submission.submitted_at && (
                <p className='text-xs text-slate-500'>
                  {new Date(detail.current_submission.submitted_at).toLocaleString()}
                </p>
              )}
            </div>
            {Array.isArray(detail.current_submission.artifacts) && detail.current_submission.artifacts.length > 0 && (
              <div className='flex flex-wrap items-center gap-2'>
                {detail.current_submission.artifacts.map((art, i) => (
                  <a
                    key={i}
                    href={art.url}
                    target='_blank'
                    rel='noopener noreferrer'
                    className='inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-xs font-semibold bg-white border border-indigo-200 text-indigo-700 hover:bg-indigo-50'
                  >
                    <span className='uppercase text-[10px]'>{art.artifact_type}</span>
                    <ExternalLink className='w-3 h-3' />
                  </a>
                ))}
              </div>
            )}
          </div>
        )}

        {/* Bottom: Classroom Quiz Launcher OR Assignment Submission Form */}
        {detail.task.task_type === 'quiz' ? (() => {
          const qs = detail.quiz_session;
          const startMs = (qs?.started_at || detail.task.start_at) ? new Date((qs?.started_at || detail.task.start_at)!).getTime() : null;
          const endMs = (qs?.ends_at || detail.task.end_at) ? new Date((qs?.ends_at || detail.task.end_at)!).getTime() : null;
          const nowMs = Date.now();
          const notStarted = startMs !== null && nowMs < startMs;
          const windowClosed = endMs !== null && nowMs > endMs;
          const isCompleted = qs?.attempt_status === 'submitted' || qs?.attempt_status === 'auto_submitted';
          const isInProgress = qs?.attempt_status === 'in_progress';

          return (
            <div className='rounded-2xl border border-slate-200 bg-white p-6 sm:p-8 space-y-5'>
              <div className='flex flex-wrap items-center justify-between gap-3'>
                <div>
                  <h2 className='text-lg font-bold text-[#1e293b]'>Classroom Quiz</h2>
                  <p className='text-xs text-slate-500 mt-0.5'>
                    {qs?.question_count ?? 0} Question(s) • {qs?.total_marks ?? 0} Total Marks
                  </p>
                </div>
                {secondsLeft !== null && !isCompleted && (
                  <span className={`inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-mono font-bold border ${
                    notStarted ? 'bg-amber-50 text-amber-700 border-amber-200' : 'bg-red-50 text-red-700 border-red-200'
                  }`}>
                    <Clock className='w-3.5 h-3.5' />
                    {notStarted ? `Starts in ${formatCountdown(secondsLeft)}` : `Ends in ${formatCountdown(secondsLeft)}`}
                  </span>
                )}
              </div>

              <div className='grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs'>
                <div className='rounded-xl border border-slate-100 bg-slate-50 p-3'>
                  <span className='text-slate-400 font-semibold uppercase tracking-wider text-[10px]'>Start Time (IST)</span>
                  <p className='font-semibold text-slate-800 mt-0.5'>
                    {startMs ? new Date(startMs).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' }) : 'Open Now'}
                  </p>
                </div>
                <div className='rounded-xl border border-slate-100 bg-slate-50 p-3'>
                  <span className='text-slate-400 font-semibold uppercase tracking-wider text-[10px]'>End Time (IST)</span>
                  <p className='font-semibold text-slate-800 mt-0.5'>
                    {endMs ? new Date(endMs).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' }) : 'No hard cutoff'}
                  </p>
                </div>
              </div>

              {isCompleted && qs ? (
                <div className='rounded-xl border border-emerald-200 bg-emerald-50/70 p-4 flex flex-wrap items-center justify-between gap-3'>
                  <div>
                    <div className='flex items-center gap-2 text-emerald-800 font-bold text-sm'>
                      <CheckCircle2 className='w-4 h-4' /> Quiz Completed
                    </div>
                    <p className='text-xs text-emerald-700 mt-0.5'>
                      Score: <span className='font-bold'>{qs.attempt_score ?? 0} / {qs.total_marks ?? 0}</span>
                    </p>
                  </div>
                  <button
                    type='button'
                    onClick={() => navigate(`/dashboard/student/quiz-session/${qs.session_id}`)}
                    className='inline-flex items-center gap-1.5 px-4 py-2 rounded-lg text-xs font-semibold bg-emerald-600 text-white hover:bg-emerald-700 cursor-pointer'
                  >
                    <Eye className='w-3.5 h-3.5' /> View Answers &amp; Review
                  </button>
                </div>
              ) : notStarted ? (
                <div className='space-y-3'>
                  <div className='p-3.5 rounded-xl bg-amber-50 border border-amber-200 text-xs text-amber-800'>
                    This quiz is scheduled to open at <strong>{new Date(startMs!).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' })} IST</strong>. You can start as soon as the countdown finishes.
                  </div>
                  <button
                    type='button'
                    disabled
                    className='w-full py-2.5 px-4 rounded-lg text-sm font-semibold bg-slate-200 text-slate-500 cursor-not-allowed min-h-[44px]'
                  >
                    Start Quiz (Opens at {new Date(startMs!).toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata' })} IST)
                  </button>
                </div>
              ) : windowClosed ? (
                <div className='p-4 rounded-xl bg-slate-100 border border-slate-200 text-xs text-slate-600 text-center font-medium'>
                  The quiz submission window has closed.
                </div>
              ) : qs ? (
                <button
                  type='button'
                  onClick={() => {
                    if (endMs !== null && Date.now() > endMs) {
                      toast.error('Time has ended — you can no longer attempt this quiz.', { id: 'quiz-window-ended' });
                      setSecondsLeft(0);
                      return;
                    }
                    navigate(`/dashboard/student/quiz-session/${qs.session_id}`);
                  }}
                  className='w-full inline-flex items-center justify-center gap-2 px-4 py-3 text-sm font-semibold rounded-lg bg-[#333D7C] text-white hover:bg-[#283063] cursor-pointer min-h-[44px]'
                >
                  <Send className='w-4 h-4' /> {isInProgress ? 'Resume Quiz' : 'Start Quiz'}
                </button>
              ) : (
                <div className='p-4 rounded-xl bg-amber-50 border border-amber-200 text-xs text-amber-800'>
                  No quiz questions or active session found for your batch yet. Please check with your facilitator.
                </div>
              )}
            </div>
          );
        })() : (
        <form onSubmit={handleSubmit} className='rounded-2xl border border-slate-200 bg-white p-6 sm:p-8 space-y-5'>
          <div className='flex flex-wrap items-center justify-between gap-2'>
            <h2 className='text-lg font-bold text-[#1e293b]'>
              {detail.current_submission ? 'Update Submission' : 'Submit Assignment'}
            </h2>
            {detail.current_submission && (
              <span className='inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-semibold bg-emerald-50 text-emerald-700 border border-emerald-200'>
                <CheckCircle2 className='w-3.5 h-3.5' /> Already Submitted (v{detail.current_submission.version_number || 1})
              </span>
            )}
          </div>

          {error && <div className='p-3 rounded-lg bg-red-50 border border-red-200 text-red-700 text-xs'>{error}</div>}
          {submitSuccess && <div className='p-3 rounded-lg bg-emerald-50 border border-emerald-200 text-emerald-700 text-xs'>{submitSuccess}</div>}

          <div className='space-y-1.5'>
            <p className='text-xs font-medium text-slate-500'>Choose submission method:</p>
            <div className='flex flex-wrap gap-1.5 bg-slate-100 p-1.5 rounded-xl'>
              {allowedTypes.map((type) => {
                const cfg = SUBMISSION_TYPE_CONFIGS[type];
                const isSelected = activeType === type;
                return (
                  <button
                    key={type}
                    type='button'
                    onClick={() => {
                      setActiveType(type);
                      setSolutionUrl('');
                      setSelectedFile(null);
                      resetUrlGuard();
                    }}
                    className={`flex items-center justify-center gap-1.5 py-2 px-2 text-xs font-semibold rounded-lg transition-all cursor-pointer ${
                      isSelected
                        ? 'bg-[#333D7C] text-white shadow-xs'
                        : 'text-slate-600 hover:text-slate-900 hover:bg-white/60'
                    }`}
                  >
                    <span>{cfg?.emoji || '📄'}</span>
                    <span className='truncate'>{cfg?.shortLabel || type}</span>
                  </button>
                );
              })}
            </div>
          </div>

          {activeType === 'file' ? (
            <label
              onDragOver={(e) => e.preventDefault()}
              onDrop={(e) => {
                e.preventDefault();
                handleFileChange(e.dataTransfer.files?.[0] || null);
              }}
              className='flex flex-col items-center justify-center border-2 border-dashed border-slate-200 rounded-xl p-6 text-center cursor-pointer hover:bg-slate-50 transition-colors'
            >
              <Upload className='w-6 h-6 text-slate-400 mb-2' />
              <span className='text-sm font-medium text-slate-700'>
                {selectedFile
                  ? selectedFile.name
                  : detail.current_submission?.submission_payload?.fileName
                    ? `Already submitted: ${detail.current_submission.submission_payload.fileName} (click or drag to replace)`
                    : 'Click to upload or drag and drop'}
              </span>
              <span className='text-[11px] text-slate-400 mt-1'>
                PDF, DOCX, XLSX, PBIX, PPTX, ZIP (Max 100MB)
              </span>
              <input
                type='file'
                accept='.pdf,.docx,.doc,.xlsx,.xls,.pptx,.txt,.zip,.pbix'
                className='hidden'
                onChange={(e) => handleFileChange(e.target.files?.[0] || null)}
              />
            </label>
          ) : (
            <div className='space-y-2'>
              <label className='block text-xs font-semibold text-slate-600'>
                {currentTypeCfg?.label || 'Submission URL'}
              </label>
              <input
                type='url'
                value={solutionUrl}
                onChange={(e) => setSolutionUrl(e.target.value)}
                placeholder={currentTypeCfg?.placeholder || 'https://...'}
                className='w-full px-3 py-2.5 text-sm rounded-lg border border-slate-200 focus:outline-none focus:ring-2 focus:ring-indigo-100'
              />
              {currentTypeCfg?.helperText && (
                <p className='text-[11px] text-slate-500'>{currentTypeCfg.helperText}</p>
              )}

              <UrlPermissionStatusBanner status={permissionStatus} onRecheck={() => recheck()} />
            </div>
          )}

          <div>
            <label className='block text-xs font-semibold text-slate-600 mb-1'>
              Screenshots (Optional, PNG/JPG up to 5 images)
            </label>
            <input
              type='file'
              accept='.png,.jpg,.jpeg'
              multiple
              onChange={(e) => {
                const files = Array.from(e.target.files || []).filter((f) => f.size <= 10 * 1024 * 1024).slice(0, 5);
                setScreenshotFiles(files);
              }}
              className='block w-full text-xs text-slate-600 file:mr-3 file:py-1.5 file:px-3 file:rounded-lg file:border file:border-slate-200 file:text-xs file:font-semibold file:bg-slate-50 file:text-slate-700 hover:file:bg-slate-100'
            />
            {screenshotFiles.length > 0 && (
              <p className='text-[11px] text-indigo-700 mt-1'>
                {screenshotFiles.length} screenshot(s) selected: {screenshotFiles.map((f) => f.name).join(', ')}
              </p>
            )}
          </div>

          <div>
            <label className='block text-xs font-semibold text-slate-600 mb-1'>Submission Notes</label>
            <textarea
              rows={2}
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              placeholder='Describe what changed in this version...'
              className='w-full px-3 py-2 text-sm rounded-lg border border-slate-200'
            />
          </div>

          {detail.task.start_at && Date.now() < new Date(detail.task.start_at).getTime() && (
            <div className='p-3 rounded-lg bg-amber-50 border border-amber-200 text-amber-800 text-xs'>
              Scheduled to open at <strong>{new Date(detail.task.start_at).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' })} IST</strong>. Submissions will unlock once the start time is reached.
            </div>
          )}

          <button
            type='submit'
            disabled={
              submitting ||
              Boolean(detail.task.start_at && Date.now() < new Date(detail.task.start_at).getTime()) ||
              (activeType !== 'file' && (checkingUrl || isUrlBlocked))
            }
            className='w-full inline-flex items-center justify-center gap-1.5 px-4 py-2.5 text-sm font-semibold rounded-lg bg-[#333D7C] text-white hover:bg-[#283063] disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer min-h-[44px]'
          >
            <Send className='w-4 h-4' />{' '}
            {submitting
              ? 'Submitting...'
              : detail.current_submission
                ? 'Update Submission'
                : 'Submit Assignment'}
          </button>
        </form>
        )}
      </div>
    </div>
  );
}

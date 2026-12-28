import { useEffect, useState } from 'react';
import { useLocation, useNavigate, useParams } from 'react-router';
import { CheckCircle2, Pencil, Trash2, ArrowRight, Loader2, Clock, Eye, X, FileText, ListChecks, FlaskConical } from 'lucide-react';
import { batchTasksApi, type BatchTaskItem, type BatchTaskType } from '@/services/batchTasks';
import { FormattedContent } from '@/utils/contentFormat';
import toast from 'react-hot-toast';

interface SuccessNavState {
  isUpdate?: boolean;
  courseName?: string;
  collegeNames?: string[];
  batchNames?: string[];
  topicName?: string;
  publishConfig?: {
    publish_mode: 'manual' | 'scheduled';
    start_at?: string;
    end_at?: string;
  };
}

interface ManageDetailPayload {
  task: BatchTaskItem & Record<string, unknown>;
  statements: {
    id?: string;
    title?: string;
    description?: string;
    max_score?: number;
    evaluator_type?: string;
    rubric?: unknown;
    rubric_json?: unknown;
    test_cases?: unknown;
    test_cases_json?: unknown;
  }[];
  college_targets: { college_id: string; college_name?: string; grad_year?: string | null }[];
  groups?: { id: string; name: string }[];
  quiz_questions?: {
    id?: string;
    question_text?: string;
    options?: unknown;
    correct_option_id?: string | number | null;
    marks?: number;
  }[];
}

const toRecordArray = (val: unknown): Record<string, unknown>[] => {
  if (Array.isArray(val)) return val as Record<string, unknown>[];
  if (typeof val === 'string' && val.trim().startsWith('[')) {
    try {
      const parsed = JSON.parse(val);
      return Array.isArray(parsed) ? (parsed as Record<string, unknown>[]) : [];
    } catch {
      return [];
    }
  }
  return [];
};

const TYPE_THEMES: Record<
  BatchTaskType,
  {
    label: string;
    badgeBg: string;
    badgeText: string;
    iconBg: string;
    iconColor: string;
    buttonBg: string;
    pillBg: string;
  }
> = {
  assignment: {
    label: 'College Assignment',
    badgeBg: 'bg-indigo-50 border-indigo-200',
    badgeText: 'text-[#333D7C]',
    iconBg: 'bg-indigo-50',
    iconColor: 'text-[#333D7C]',
    buttonBg: 'bg-[#333D7C] hover:bg-[#283063]',
    pillBg: 'bg-indigo-50 text-[#333D7C] border-indigo-200',
  },
  project: {
    label: 'Group Project',
    badgeBg: 'bg-emerald-50 border-emerald-200',
    badgeText: 'text-emerald-700',
    iconBg: 'bg-emerald-50',
    iconColor: 'text-emerald-600',
    buttonBg: 'bg-emerald-600 hover:bg-emerald-700',
    pillBg: 'bg-emerald-50 text-emerald-700 border-emerald-200',
  },
  weekly_task: {
    label: 'Weekly Task',
    badgeBg: 'bg-amber-50 border-amber-200',
    badgeText: 'text-amber-700',
    iconBg: 'bg-amber-50',
    iconColor: 'text-amber-600',
    buttonBg: 'bg-amber-600 hover:bg-amber-700',
    pillBg: 'bg-amber-50 text-amber-700 border-amber-200',
  },
  hackathon: {
    label: 'Hackathon',
    badgeBg: 'bg-violet-50 border-violet-200',
    badgeText: 'text-violet-700',
    iconBg: 'bg-violet-50',
    iconColor: 'text-violet-600',
    buttonBg: 'bg-violet-600 hover:bg-violet-700',
    pillBg: 'bg-violet-50 text-violet-700 border-violet-200',
  },
  quiz: {
    label: 'Classroom Quiz',
    badgeBg: 'bg-sky-50 border-sky-200',
    badgeText: 'text-sky-700',
    iconBg: 'bg-sky-50',
    iconColor: 'text-sky-600',
    buttonBg: 'bg-sky-600 hover:bg-sky-700',
    pillBg: 'bg-sky-50 text-sky-700 border-sky-200',
  },
};

const formatIstDateTime = (iso?: string | null) =>
  iso
    ? new Date(iso).toLocaleString('en-IN', {
        timeZone: 'Asia/Kolkata',
        dateStyle: 'medium',
        timeStyle: 'short',
      })
    : '—';

export default function BatchTaskSuccessPage() {
  const { id } = useParams<{ id: string }>();
  const location = useLocation();
  const navigate = useNavigate();
  const navState = (location.state as SuccessNavState | null) || null;

  const dashboardType = location.pathname.includes('/dashboard/admin') ? 'admin' : 'facilitator';
  const basePath = `/dashboard/${dashboardType}`;

  const [detail, setDetail] = useState<ManageDetailPayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [publishing, setPublishing] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [previewOpen, setPreviewOpen] = useState(false);
  const [previewTab, setPreviewTab] = useState<'instructions' | 'rubrics' | 'test_cases' | 'questions'>('instructions');
  const [previewStmtIdx, setPreviewStmtIdx] = useState(0);

  useEffect(() => {
    if (!id) return;
    setLoading(true);
    batchTasksApi
      .getManageDetail(id)
      .then((res) => setDetail(res.data.data as unknown as ManageDetailPayload))
      .catch(() => toast.error('Unable to load task details'))
      .finally(() => setLoading(false));
  }, [id]);

  if (loading) {
    return (
      <div className='min-h-[70vh] flex items-center justify-center text-sm text-slate-500 gap-2'>
        <Loader2 className='w-4 h-4 animate-spin' /> Loading confirmation details...
      </div>
    );
  }

  if (!detail?.task) {
    return (
      <div className='min-h-[70vh] flex items-center justify-center px-4'>
        <div className='max-w-md w-full text-center space-y-4'>
          <h1 className='text-xl font-bold text-slate-900'>Task Not Found</h1>
          <button
            type='button'
            onClick={() => navigate(`${basePath}/batch-tasks`)}
            className='px-4 py-2 rounded-lg text-sm font-semibold bg-[#333D7C] text-white cursor-pointer'
          >
            Go to Batch Tasks
          </button>
        </div>
      </div>
    );
  }

  const t = detail.task;
  const theme = TYPE_THEMES[t.task_type] || TYPE_THEMES.assignment;
  const isDraft = t.status === 'draft';

  const rawRubrics = t.task_type === 'quiz' ? [] : toRecordArray(t.rubric);
  const rawTestCases = t.task_type === 'quiz' ? [] : toRecordArray(t.test_cases);
  const quizQs = Array.isArray(detail.quiz_questions) ? detail.quiz_questions : [];
  const stmts = Array.isArray(detail.statements) ? detail.statements : [];
  const activeStmt = stmts[previewStmtIdx] || stmts[0];
  const previewInstructions = String(activeStmt?.description || t.description || '');
  const stmtRubrics = toRecordArray(activeStmt?.rubric_json ?? activeStmt?.rubric);
  const stmtTestCases = toRecordArray(activeStmt?.test_cases_json ?? activeStmt?.test_cases);
  const previewRubrics = stmtRubrics.length > 0 ? stmtRubrics : rawRubrics;
  const previewTestCases = stmtTestCases.length > 0 ? stmtTestCases : rawTestCases;
  const groups = Array.isArray(detail.groups) ? detail.groups : [];

  const totalMarks =
    t.task_type === 'quiz'
      ? quizQs.reduce((sum, q) => sum + (Number(q.marks) || 1), 0)
      : stmts.length > 0
        ? stmts.reduce((sum, s) => sum + (Number(s.max_score) || 100), 0)
        : rawRubrics.reduce((sum, r) => sum + (Number(r.weight ?? r.maxScore ?? r.points ?? 0) || 0), 0) || 100;
  const previewMarks = activeStmt?.max_score != null ? Number(activeStmt.max_score) : totalMarks;

  const collegeLabel =
    navState?.collegeNames && navState.collegeNames.length > 0
      ? navState.collegeNames.join(', ')
      : detail.college_targets?.length
        ? `${detail.college_targets.length} target(s)`
        : 'All Colleges';

  const batchList =
    navState?.batchNames && navState.batchNames.length > 0
      ? navState.batchNames
      : Array.from(new Set((detail.college_targets || []).map((c) => c.grad_year).filter(Boolean) as string[]));

  const handleConfirmPublish = async () => {
    if (!id) return;
    try {
      setPublishing(true);
      const startAtIso = navState?.publishConfig?.start_at || (t.start_at ? String(t.start_at) : undefined);
      const endAtIso = navState?.publishConfig?.end_at || (t.end_at ? String(t.end_at) : undefined);
      const mode =
        navState?.publishConfig?.publish_mode ||
        (startAtIso && new Date(startAtIso).getTime() > Date.now() ? 'scheduled' : 'manual');

      const res = await batchTasksApi.publish(id, {
        publish_mode: mode,
        start_at: startAtIso,
        end_at: endAtIso,
      });
      const updated = res.data.data;
      setDetail((prev) => (prev ? { ...prev, task: { ...prev.task, status: updated.status } } : prev));
      toast.success(
        updated.status === 'scheduled'
          ? `${theme.label} scheduled successfully`
          : `${theme.label} is now live for students`,
      );
    } catch (err: unknown) {
      const msg = (err as { response?: { data?: { message?: string } } })?.response?.data?.message || 'Failed to publish task';
      toast.error(msg);
    } finally {
      setPublishing(false);
    }
  };

  const handleDelete = async () => {
    if (!id) return;
    if (!window.confirm(`Delete this ${theme.label}?`)) return;
    try {
      setDeleting(true);
      await batchTasksApi.remove(id);
      toast.success(`${theme.label} deleted`);
      navigate(`${basePath}/batch-tasks?tab=${t.task_type}`);
    } catch {
      toast.error('Failed to delete task');
    } finally {
      setDeleting(false);
    }
  };

  return (
    <div className='min-h-[85vh] bg-slate-50/60 flex items-center justify-center px-3.5 sm:px-6 py-8'>
      <div className='max-w-2xl w-full space-y-6 animate-in fade-in duration-300'>
        {/* Status Icon & Heading */}
        <div className='text-center space-y-2.5'>
          <div className='flex justify-center'>
            <div className={`w-14 h-14 sm:w-16 sm:h-16 rounded-full ${isDraft ? theme.iconBg : 'bg-emerald-50'} flex items-center justify-center`}>
              {isDraft ? (
                <Clock className={`w-8 h-8 sm:w-9 sm:h-9 ${theme.iconColor}`} />
              ) : (
                <CheckCircle2 className='w-8 h-8 sm:w-10 sm:h-10 text-emerald-500' />
              )}
            </div>
          </div>
          <div className='flex justify-center'>
            <span className={`px-2.5 py-0.5 rounded-full text-[11px] font-bold border uppercase tracking-wide ${theme.badgeBg} ${theme.badgeText}`}>
              {theme.label}
            </span>
          </div>
          <h1 className='text-xl sm:text-2xl font-bold text-slate-900 tracking-tight'>
            {navState?.isUpdate
              ? isDraft
                ? `Confirm & Update ${theme.label}`
                : `${theme.label} Updated Successfully`
              : isDraft
                ? `Confirm & Publish ${theme.label}`
                : t.status === 'scheduled'
                  ? `${theme.label} Scheduled Successfully`
                  : `${theme.label} Created Successfully`}
          </h1>
          <p className='text-xs sm:text-sm text-slate-500'>
            {navState?.isUpdate
              ? isDraft
                ? 'Review your updated details below. Confirm to publish it to students, or continue editing.'
                : 'Your changes have been saved and are up to date for students.'
              : isDraft
                ? 'Review the summary below. Confirm to publish it to students, or edit/delete before publishing.'
                : t.status === 'scheduled'
                  ? 'Your task is scheduled and will open automatically at the configured start time.'
                  : 'Your task is now live and visible to students.'}
          </p>
        </div>

        {/* Preview Card */}
        <div className='bg-white rounded-2xl border border-slate-200 shadow-sm p-5 sm:p-6 space-y-5'>
          <div className='flex items-center justify-between gap-2'>
            <h2 className='text-sm sm:text-base font-semibold text-slate-900'>
              {theme.label} Preview
            </h2>
            <div className='flex items-center gap-2'>
              <button
                type='button'
                onClick={() => {
                  setPreviewStmtIdx(0);
                  setPreviewTab('instructions');
                  setPreviewOpen(true);
                }}
                className='inline-flex items-center gap-1.5 px-3 py-1 rounded-lg border border-slate-200 bg-slate-50 hover:bg-slate-100 text-xs font-semibold text-slate-700 cursor-pointer'
              >
                <Eye className='w-3.5 h-3.5' />
                {t.task_type === 'quiz' ? 'Preview Quiz' : 'Preview Student View'}
              </button>
              <span
                className={`px-2.5 py-0.5 rounded-full text-[11px] font-semibold capitalize ${
                  isDraft
                    ? 'bg-slate-100 text-slate-600'
                    : t.status === 'scheduled'
                      ? 'bg-sky-50 text-sky-700'
                      : 'bg-emerald-50 text-emerald-700'
                }`}
              >
                {t.status}
              </span>
            </div>
          </div>

          <div className='grid grid-cols-1 sm:grid-cols-2 gap-y-4 gap-x-8'>
            <div className='space-y-1'>
              <p className='text-[10px] sm:text-xs font-semibold text-slate-400 uppercase tracking-wider'>Title</p>
              <p className='text-xs sm:text-sm font-medium text-slate-800 break-words'>{t.title || '—'}</p>
            </div>

            <div className='space-y-1'>
              <p className='text-[10px] sm:text-xs font-semibold text-slate-400 uppercase tracking-wider'>Course</p>
              <p className='text-xs sm:text-sm font-medium text-slate-800 break-words'>
                {navState?.courseName || t.subject_name || '—'}
              </p>
            </div>

            <div className='space-y-1'>
              <p className='text-[10px] sm:text-xs font-semibold text-slate-400 uppercase tracking-wider'>College</p>
              <p className='text-xs sm:text-sm font-medium text-slate-800 break-words'>{collegeLabel}</p>
            </div>

            <div className='space-y-1'>
              <p className='text-[10px] sm:text-xs font-semibold text-slate-400 uppercase tracking-wider'>Batches</p>
              <p className='text-xs sm:text-sm font-medium text-slate-800'>
                {batchList.length > 0 ? batchList.join(', ') : 'All Batches'}
              </p>
            </div>

            {t.task_type === 'quiz' || t.task_type === 'hackathon' || t.task_type === 'weekly_task' ? (
              <>
                <div className='space-y-1'>
                  <p className='text-[10px] sm:text-xs font-semibold text-slate-400 uppercase tracking-wider'>Start Time (IST)</p>
                  <p className='text-xs sm:text-sm font-medium text-slate-800'>{formatIstDateTime(t.start_at)}</p>
                </div>
                <div className='space-y-1'>
                  <p className='text-[10px] sm:text-xs font-semibold text-slate-400 uppercase tracking-wider'>End Time (IST)</p>
                  <p className='text-xs sm:text-sm font-medium text-slate-800'>{formatIstDateTime(t.end_at)}</p>
                </div>
              </>
            ) : (
              <div className='space-y-1'>
                <p className='text-[10px] sm:text-xs font-semibold text-slate-400 uppercase tracking-wider'>Due Date (IST)</p>
                <p className='text-xs sm:text-sm font-medium text-slate-800'>{formatIstDateTime(t.due_at)}</p>
              </div>
            )}

            <div className='space-y-1'>
              <p className='text-[10px] sm:text-xs font-semibold text-slate-400 uppercase tracking-wider'>Total Marks</p>
              <p className='text-xs sm:text-sm font-medium text-slate-800'>{totalMarks}</p>
            </div>
          </div>

          {stmts.length > 0 && (
            <div className='pt-3 border-t border-slate-100 space-y-2'>
              <p className='text-[10px] sm:text-xs font-semibold text-slate-400 uppercase tracking-wider'>
                Problem Statements ({stmts.length}) {groups.length > 0 ? `• ${groups.length} Group(s)` : ''}
              </p>
              <div className='flex flex-wrap gap-1.5'>
                {stmts.map((s, i) => (
                  <span key={s.id || i} className={`px-2.5 py-1 rounded-full text-xs font-medium border ${theme.pillBg}`}>
                    {s.title || `Problem ${i + 1}`} ({s.max_score ?? 100} pts)
                  </span>
                ))}
              </div>
            </div>
          )}

          {t.task_type === 'quiz' && (
            <div className='pt-3 border-t border-slate-100 flex flex-wrap gap-2 text-xs text-slate-600'>
              <span className={`px-2.5 py-1 rounded-full font-medium border ${theme.pillBg}`}>
                {quizQs.length} Question(s)
              </span>
              <span className={`px-2.5 py-1 rounded-full font-medium border ${theme.pillBg}`}>
                {totalMarks} Total Marks
              </span>
            </div>
          )}
        </div>

        {/* Action Buttons */}
        <div className='flex flex-wrap items-center justify-center gap-3'>
          <button
            type='button'
            onClick={() => navigate(`${basePath}/batch-tasks/create?edit=${t.id}`)}
            className='inline-flex items-center gap-1.5 px-4 py-2.5 rounded-xl border border-slate-200 bg-white text-xs sm:text-sm font-semibold text-slate-700 hover:bg-slate-50 cursor-pointer'
          >
            <Pencil className='w-4 h-4' /> Edit {theme.label}
          </button>

          <button
            type='button'
            disabled={deleting}
            onClick={handleDelete}
            className='inline-flex items-center gap-1.5 px-4 py-2.5 rounded-xl border border-red-200 bg-white text-xs sm:text-sm font-semibold text-red-600 hover:bg-red-50 disabled:opacity-50 cursor-pointer'
          >
            <Trash2 className='w-4 h-4' /> {deleting ? 'Deleting...' : `Delete ${theme.label}`}
          </button>

          {isDraft ? (
            <button
              type='button'
              disabled={publishing}
              onClick={handleConfirmPublish}
              className={`inline-flex items-center gap-1.5 px-5 py-2.5 rounded-xl text-xs sm:text-sm font-semibold text-white disabled:opacity-50 cursor-pointer ${theme.buttonBg}`}
            >
              {publishing
                ? 'Publishing...'
                : navState?.isUpdate
                  ? 'Confirm & Update'
                  : 'Confirm & Publish'} <ArrowRight className='w-4 h-4' />
            </button>
          ) : (
            <button
              type='button'
              onClick={() => navigate(`${basePath}/batch-tasks?tab=${t.task_type}`)}
              className={`inline-flex items-center gap-1.5 px-5 py-2.5 rounded-xl text-xs sm:text-sm font-semibold text-white cursor-pointer ${theme.buttonBg}`}
            >
              Go to Batch Tasks <ArrowRight className='w-4 h-4' />
            </button>
          )}
        </div>
      </div>

      {/* Student-View Preview Modal (Instructions, Rubrics & Test Cases) */}
      {previewOpen && (
        <div className='fixed inset-0 z-50 bg-slate-900/50 backdrop-blur-[1px] flex items-center justify-center p-3 sm:p-6'>
          <div className='bg-white rounded-2xl border border-slate-200 shadow-xl w-full max-w-3xl max-h-[88vh] flex flex-col overflow-hidden'>
            <div className='px-5 py-4 border-b border-slate-200 flex items-start justify-between gap-3'>
              <div className='min-w-0'>
                <div className='flex items-center gap-2 flex-wrap'>
                  <span className={`px-2 py-0.5 rounded-full text-[10px] font-bold border uppercase ${theme.badgeBg} ${theme.badgeText}`}>
                    {theme.label}
                  </span>
                  <span className='text-xs text-slate-500 font-medium'>
                    {navState?.courseName || t.subject_name || 'Course'} • {previewMarks} Marks
                  </span>
                </div>
                <h3 className='text-base sm:text-lg font-bold text-slate-900 mt-1 truncate'>
                  {activeStmt?.title ? `${t.title} — ${activeStmt.title}` : t.title}
                </h3>
              </div>
              <button
                type='button'
                onClick={() => setPreviewOpen(false)}
                className='p-1.5 rounded-lg text-slate-400 hover:text-slate-700 hover:bg-slate-100 cursor-pointer'
              >
                <X className='w-4 h-4' />
              </button>
            </div>

            {stmts.length > 0 && (
              <div className='px-5 py-2.5 bg-slate-50 border-b border-slate-200 flex items-center gap-2 overflow-x-auto'>
                <span className='text-[11px] font-bold uppercase tracking-wider text-slate-400 shrink-0'>
                  Problems:
                </span>
                {stmts.map((s, idx) => (
                  <button
                    key={s.id || idx}
                    type='button'
                    onClick={() => setPreviewStmtIdx(idx)}
                    className={`px-3 py-1 rounded-full text-xs font-semibold shrink-0 border cursor-pointer ${
                      previewStmtIdx === idx
                        ? `${theme.buttonBg} text-white border-transparent`
                        : 'bg-white text-slate-600 border-slate-200 hover:bg-slate-100'
                    }`}
                  >
                    Problem {idx + 1}: {s.title || `Problem ${idx + 1}`}
                  </button>
                ))}
              </div>
            )}

            <div className='px-5 pt-3 border-b border-slate-200 flex items-center gap-2'>
              <button
                type='button'
                onClick={() => setPreviewTab('instructions')}
                className={`inline-flex items-center gap-1.5 px-3 py-2 text-xs font-semibold border-b-2 -mb-px cursor-pointer ${
                  previewTab === 'instructions'
                    ? 'border-[#333D7C] text-[#333D7C]'
                    : 'border-transparent text-slate-500 hover:text-slate-800'
                }`}
              >
                <FileText className='w-3.5 h-3.5' /> Instructions
              </button>
              {t.task_type === 'quiz' ? (
                <button
                  type='button'
                  onClick={() => setPreviewTab('questions')}
                  className={`inline-flex items-center gap-1.5 px-3 py-2 text-xs font-semibold border-b-2 -mb-px cursor-pointer ${
                    previewTab === 'questions'
                      ? 'border-[#333D7C] text-[#333D7C]'
                      : 'border-transparent text-slate-500 hover:text-slate-800'
                  }`}
                >
                  <ListChecks className='w-3.5 h-3.5' /> Questions ({quizQs.length})
                </button>
              ) : (
                <>
                  <button
                    type='button'
                    onClick={() => setPreviewTab('rubrics')}
                    className={`inline-flex items-center gap-1.5 px-3 py-2 text-xs font-semibold border-b-2 -mb-px cursor-pointer ${
                      previewTab === 'rubrics'
                        ? 'border-[#333D7C] text-[#333D7C]'
                        : 'border-transparent text-slate-500 hover:text-slate-800'
                    }`}
                  >
                    <ListChecks className='w-3.5 h-3.5' /> Rubrics ({previewRubrics.length})
                  </button>
                  <button
                    type='button'
                    onClick={() => setPreviewTab('test_cases')}
                    className={`inline-flex items-center gap-1.5 px-3 py-2 text-xs font-semibold border-b-2 -mb-px cursor-pointer ${
                      previewTab === 'test_cases'
                        ? 'border-[#333D7C] text-[#333D7C]'
                        : 'border-transparent text-slate-500 hover:text-slate-800'
                    }`}
                  >
                    <FlaskConical className='w-3.5 h-3.5' /> Test Cases ({previewTestCases.length})
                  </button>
                </>
              )}
            </div>

            <div className='p-5 overflow-y-auto flex-1 space-y-4'>
              {previewTab === 'instructions' && (
                previewInstructions ? (
                  <div className='prose prose-sm max-w-none text-slate-700'>
                    <FormattedContent content={previewInstructions} />
                  </div>
                ) : (
                  <p className='text-sm text-slate-400 italic'>No instructions provided.</p>
                )
              )}

              {previewTab === 'questions' && (
                quizQs.length > 0 ? (
                  <div className='space-y-3'>
                    {quizQs.map((q, qIdx) => {
                      const opts = toRecordArray(q.options);
                      const correctId = q.correct_option_id != null ? String(q.correct_option_id) : '';
                      return (
                        <div key={q.id || qIdx} className='p-4 rounded-xl border border-slate-200 bg-slate-50/60 space-y-2.5'>
                          <div className='flex items-start justify-between gap-2'>
                            <p className='text-sm font-semibold text-slate-900'>
                              Q{qIdx + 1}. {q.question_text || 'Question'}
                            </p>
                            <span className={`px-2 py-0.5 rounded-full text-[11px] font-bold border shrink-0 ${theme.pillBg}`}>
                              {Number(q.marks) || 1} {Number(q.marks) === 1 ? 'mark' : 'marks'}
                            </span>
                          </div>
                          <div className='grid grid-cols-1 sm:grid-cols-2 gap-2'>
                            {opts.map((opt, optIdx) => {
                              const optId = String(opt.id ?? optIdx);
                              const optLabel = String(opt.text ?? opt.label ?? opt.value ?? '');
                              const isCorrect = correctId !== '' && optId === correctId;
                              return (
                                <div
                                  key={optId}
                                  className={`px-3 py-2 rounded-lg border text-xs flex items-center justify-between gap-2 ${
                                    isCorrect
                                      ? 'bg-emerald-50 border-emerald-300 text-emerald-900 font-semibold'
                                      : 'bg-white border-slate-200 text-slate-700'
                                  }`}
                                >
                                  <span className='min-w-0 break-words'>
                                    <span className='font-bold mr-1.5'>{String.fromCharCode(65 + optIdx)}.</span>
                                    {optLabel}
                                  </span>
                                  {isCorrect && (
                                    <span className='inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-emerald-600 text-white text-[10px] font-bold shrink-0'>
                                      <CheckCircle2 className='w-3 h-3' /> Correct
                                    </span>
                                  )}
                                </div>
                              );
                            })}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                ) : (
                  <p className='text-sm text-slate-400 italic'>No quiz questions configured.</p>
                )
              )}

              {previewTab === 'rubrics' && (
                previewRubrics.length > 0 ? (
                  <div className='space-y-2.5'>
                    {previewRubrics.map((r, idx) => (
                      <div key={idx} className='p-3.5 rounded-xl border border-slate-200 bg-slate-50/70 flex items-start justify-between gap-3'>
                        <div className='space-y-1 min-w-0'>
                          <p className='text-sm font-semibold text-slate-800'>
                            {String(r.name || r.criteria || r.title || `Criterion ${idx + 1}`)}
                          </p>
                          {Boolean(r.description || r.details) && (
                            <p className='text-xs text-slate-600 leading-relaxed'>
                              {String(r.description || r.details)}
                            </p>
                          )}
                        </div>
                        <span className={`px-2.5 py-0.5 rounded-full text-xs font-bold border shrink-0 ${theme.pillBg}`}>
                          {Number(r.weight ?? r.maxScore ?? r.points ?? 0)} pts
                        </span>
                      </div>
                    ))}
                  </div>
                ) : (
                  <p className='text-sm text-slate-400 italic'>No rubrics configured.</p>
                )
              )}

              {previewTab === 'test_cases' && (
                previewTestCases.length > 0 ? (
                  <div className='space-y-2.5'>
                    {previewTestCases.map((tc, idx) => (
                      <div key={idx} className='p-3.5 rounded-xl border border-slate-200 bg-slate-50/70 space-y-1.5'>
                        <div className='flex items-center justify-between gap-2'>
                          <p className='text-sm font-semibold text-slate-800'>
                            {String(tc.name || tc.title || `Test Case ${idx + 1}`)}
                          </p>
                          {(tc.points != null || tc.marks != null) && (
                            <span className={`px-2 py-0.5 rounded-full text-xs font-bold border ${theme.pillBg}`}>
                              {Number(tc.points ?? tc.marks ?? 0)} pts
                            </span>
                          )}
                        </div>
                        {Boolean(tc.description) && (
                          <p className='text-xs text-slate-600'>{String(tc.description)}</p>
                        )}
                        {(tc.input !== undefined || tc.expected_output !== undefined || tc.expectedOutput !== undefined) && (
                          <div className='grid grid-cols-1 sm:grid-cols-2 gap-2 pt-1 text-xs'>
                            {tc.input !== undefined && (
                              <div className='bg-white border border-slate-200 rounded-lg p-2'>
                                <span className='font-semibold text-slate-500 block mb-0.5'>Input</span>
                                <code className='text-slate-800 break-all'>{typeof tc.input === 'string' ? tc.input : JSON.stringify(tc.input)}</code>
                              </div>
                            )}
                            {(tc.expected_output !== undefined || tc.expectedOutput !== undefined) && (
                              <div className='bg-white border border-slate-200 rounded-lg p-2'>
                                <span className='font-semibold text-slate-500 block mb-0.5'>Expected Output</span>
                                <code className='text-slate-800 break-all'>
                                  {typeof (tc.expected_output ?? tc.expectedOutput) === 'string'
                                    ? String(tc.expected_output ?? tc.expectedOutput)
                                    : JSON.stringify(tc.expected_output ?? tc.expectedOutput)}
                                </code>
                              </div>
                            )}
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                ) : (
                  <p className='text-sm text-slate-400 italic'>No test cases configured.</p>
                )
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

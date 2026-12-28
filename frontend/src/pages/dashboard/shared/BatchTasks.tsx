import { useCallback, useEffect, useState } from 'react';
import { useLocation, useNavigate, useSearchParams } from 'react-router';
import {
  Plus,
  Search,
  BarChart2,
  ChevronLeft,
  ChevronRight,
  Play,
  CheckCircle2,
  AlertTriangle,
  ArrowLeft,
  Eye,
  ExternalLink,
  Loader2,
  Award,
  RefreshCw,
  Square,
  Pencil,
  Trash2,
  Users,
  X,
} from 'lucide-react';
import {
  batchTasksApi,
  type BatchTaskCohortSummary,
  type BatchTaskItem,
  type BatchTaskResultCounts,
  type BatchTaskResultRow,
  type BatchTaskType,
  type PaginationMeta,
} from '@/services/batchTasks';
import BatchTaskResultDetailsModal from './BatchTaskResultDetailsModal';
import toast from 'react-hot-toast';

const TASK_TABS: { id: BatchTaskType; label: string }[] = [
  { id: 'assignment', label: 'College Assignments' },
  { id: 'project', label: 'Group Projects' },
  { id: 'weekly_task', label: 'Weekly Tasks' },
  { id: 'hackathon', label: 'Hackathons' },
  { id: 'quiz', label: 'Classroom Quizzes' },
];

const STATUS_BADGE: Record<string, string> = {
  draft: 'bg-slate-100 text-slate-700',
  scheduled: 'bg-blue-50 text-blue-700',
  live: 'bg-emerald-50 text-emerald-700',
  paused: 'bg-amber-50 text-amber-700',
  closed: 'bg-slate-100 text-slate-600',
  cancelled: 'bg-red-50 text-red-700',
};

export default function BatchTasks() {
  const navigate = useNavigate();
  const location = useLocation();
  const [searchParams, setSearchParams] = useSearchParams();
  const basePath = location.pathname.includes('/dashboard/admin') ? '/dashboard/admin' : '/dashboard/facilitator';
  const paramTab = searchParams.get('tab') as BatchTaskType | null;
  const initialTab: BatchTaskType = TASK_TABS.some((t) => t.id === paramTab) ? (paramTab as BatchTaskType) : 'assignment';
  const urlTaskId = searchParams.get('task');
  const urlSubId = searchParams.get('submission');
  const urlCollegeId = searchParams.get('college');
  const urlGradYear = searchParams.get('grad_year');
  const view: 'hub' | 'results' = urlTaskId ? 'results' : 'hub';
  const detailSubmissionId = urlTaskId ? urlSubId : null;

  const [activeType, setActiveType] = useState<BatchTaskType>(initialTab);
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState('');
  const [page, setPage] = useState(1);
  const [tasks, setTasks] = useState<BatchTaskItem[]>([]);
  const [pagination, setPagination] = useState<PaginationMeta>({ page: 1, limit: 15, total: 0, totalPages: 1 });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // Create modal state
  const [createOpen, setCreateOpen] = useState(false);
  const [creating, setCreating] = useState(false);
  const [formTitle, setFormTitle] = useState('');
  const [formDesc, setFormDesc] = useState('');
  const [formMode, setFormMode] = useState<'individual' | 'group'>('individual');
  const [formEvalMode, setFormEvalMode] = useState<'auto' | 'manual' | 'hybrid'>('auto');
  const [formEvaluator, setFormEvaluator] = useState('sql');
  const [formDueAt, setFormDueAt] = useState('');
  const [formStartAt, setFormStartAt] = useState('');
  const [formEndAt, setFormEndAt] = useState('');
  const [formDuration, setFormDuration] = useState('45');

  // Results sub-view state
  const [selectedTask, setSelectedTask] = useState<BatchTaskItem | null>(null);
  const [results, setResults] = useState<BatchTaskResultRow[]>([]);
  const [resCounts, setResCounts] = useState<BatchTaskResultCounts>({
    all: 0, evaluated: 0, not_evaluated: 0, running: 0,
    published: 0, not_published: 0, updated: 0, recheck_requested: 0, failed: 0,
  });
  const [cohortBatches, setCohortBatches] = useState<BatchTaskCohortSummary[]>([]);
  const [resPage, setResPage] = useState(1);
  const [resPagination, setResPagination] = useState<PaginationMeta>({ page: 1, limit: 20, total: 0, totalPages: 1 });
  const [resLoading, setResLoading] = useState(false);
  const [resFilter, setResFilter] = useState<'all' | 'needs_review' | 'evaluated' | 'not_evaluated' | 'published' | 'not_published' | 'updated' | 'recheck' | 'failed'>('all');
  const [commentModal, setCommentModal] = useState<{ studentName: string; comment: string; at?: string | null } | null>(null);
  const [resSearch, setResSearch] = useState('');
  const [resSort, setResSort] = useState<'recent' | 'oldest_pending' | 'name_asc' | 'name_desc' | 'score_desc' | 'score_asc'>('recent');
  const [evalOverride, setEvalOverride] = useState('auto');
  const [evaluating, setEvaluating] = useState(false);
  const [stoppingEval, setStoppingEval] = useState(false);
  const [selectedSubmissionIds, setSelectedSubmissionIds] = useState<string[]>([]);
  const [selectedHubRowKeys, setSelectedHubRowKeys] = useState<string[]>([]);
  const [hubViewMode, setHubViewMode] = useState<'combined' | 'separated'>('combined');
  const [expandedTaskIds, setExpandedTaskIds] = useState<string[]>([]);
  const [hubCollegeFilter, setHubCollegeFilter] = useState('');
  const [hubBatchFilter, setHubBatchFilter] = useState('');

  const [subPopupTask, setSubPopupTask] = useState<{ task: BatchTaskItem; collegeId?: string; collegeName?: string; gradYear?: string | null } | null>(null);
  const [subPopupRows, setSubPopupRows] = useState<BatchTaskResultRow[]>([]);
  const [subPopupLoading, setSubPopupLoading] = useState(false);
  const [subPopupPagination, setSubPopupPagination] = useState<PaginationMeta>({ page: 1, limit: 5, total: 0, totalPages: 1 });
  const [expandedTeamRowId, setExpandedTeamRowId] = useState<string | null>(null);

  const updateUrlParams = useCallback((next: { tab?: BatchTaskType; task?: string | null; submission?: string | null; college?: string | null; gradYear?: string | null }) => {
    const params = new URLSearchParams();
    const tabVal = next.tab ?? activeType;
    if (tabVal) params.set('tab', tabVal);
    if (next.task) params.set('task', next.task);
    if (next.task && next.college) params.set('college', next.college);
    if (next.task && next.gradYear) params.set('grad_year', next.gradYear);
    if (next.task && next.submission) params.set('submission', next.submission);
    setSearchParams(params);
  }, [activeType, setSearchParams]);

  const loadTasks = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await batchTasksApi.manage({
        task_type: activeType,
        status: statusFilter || undefined,
        search: search || undefined,
        page,
        limit: 15,
      });
      setTasks(res.data.data || []);
      if (res.data.pagination) setPagination(res.data.pagination);
    } catch {
      setError('Failed to load batch tasks. Please retry.');
    } finally {
      setLoading(false);
    }
  }, [activeType, statusFilter, search, page]);

  useEffect(() => {
    loadTasks();
  }, [loadTasks]);

  const loadResults = useCallback(async (
    task: BatchTaskItem,
    targetPage = resPage,
    filter = resFilter,
    searchQuery = resSearch,
    sortBy = resSort,
    silent = false,
    collegeId = urlCollegeId,
    gradYear = urlGradYear,
  ) => {
    if (!silent) setResLoading(true);
    try {
      const res = await batchTasksApi.getResults(task.id, {
        page: targetPage,
        limit: 20,
        filter: filter === 'all' ? undefined : filter,
        search: searchQuery || undefined,
        sort: sortBy,
        college_id: collegeId || undefined,
        grad_year: gradYear || undefined,
      });
      setResults(res.data.data || []);
      if (res.data.counts) setResCounts(res.data.counts);
      if (res.data.cohort_batches) setCohortBatches(res.data.cohort_batches);
      if (res.data.pagination) setResPagination(res.data.pagination);
    } finally {
      if (!silent) setResLoading(false);
    }
  }, [resPage, resFilter, resSearch, resSort, urlCollegeId, urlGradYear]);

  useEffect(() => {
    if (view !== 'results' || !selectedTask || resCounts.running <= 0) return;
    const timer = setInterval(() => {
      loadResults(selectedTask, resPage, resFilter, resSearch, resSort, true);
    }, 2000);
    return () => clearInterval(timer);
  }, [view, selectedTask, resCounts.running, resPage, resFilter, resSearch, resSort, loadResults]);

  const handleOpenResults = useCallback((task: BatchTaskItem, collegeId?: string | null, gradYear?: string | null) => {
    updateUrlParams({ tab: task.task_type || activeType, task: task.id, college: collegeId || null, gradYear: gradYear || null, submission: null });
  }, [activeType, updateUrlParams]);

  const handleOpenEditPage = (taskIds: string[]) => {
    const uniqueIds = Array.from(new Set(taskIds.filter(Boolean)));
    if (uniqueIds.length === 0) return;
    const selectedTypes = new Set(
      tasks.filter((t) => uniqueIds.includes(t.id)).map((t) => t.task_type)
    );
    if (selectedTypes.size > 1) {
      toast.error('Please select tasks of the same type to bulk edit');
      return;
    }
    navigate(`${basePath}/batch-tasks/create?edit=${uniqueIds.join(',')}`);
  };

  const handleDeleteTask = async (
    t: BatchTaskItem,
    ct?: { college_id: string; college_name: string; grad_year?: string | null } | null,
  ) => {
    const targetLabel = ct
      ? `${ct.college_name}${ct.grad_year ? ` (Batch ${ct.grad_year})` : ''}`
      : 'all batches';
    if (!window.confirm(`Delete "${t.title}" for ${targetLabel}?`)) return;
    try {
      await batchTasksApi.remove(t.id, ct ? { college_id: ct.college_id, grad_year: ct.grad_year || undefined } : undefined);
      toast.success(ct ? `Removed ${targetLabel}` : 'Task deleted');
      loadTasks();
    } catch {
      toast.error('Failed to delete task');
    }
  };

  const handleOpenSubmissionsPopup = async (task: BatchTaskItem, collegeId?: string, collegeName?: string, gradYear?: string | null, page = 1) => {
    setSubPopupTask({ task, collegeId, collegeName, gradYear });
    setExpandedTeamRowId(null);
    setSubPopupLoading(true);
    try {
      const res = await batchTasksApi.getResults(task.id, {
        page,
        limit: 5,
        college_id: collegeId || undefined,
        grad_year: gradYear || undefined,
        include_pending: 'true',
      });
      setSubPopupRows(res.data.data || []);
      if (res.data.pagination) {
        setSubPopupPagination(res.data.pagination);
      } else {
        const len = (res.data.data || []).length;
        setSubPopupPagination({ page, limit: 5, total: len, totalPages: 1 });
      }
    } catch {
      toast.error('Failed to load submissions');
      setSubPopupRows([]);
      setSubPopupPagination({ page: 1, limit: 5, total: 0, totalPages: 1 });
    } finally {
      setSubPopupLoading(false);
    }
  };

  // Sync Results data whenever URL ?task= changes (handles initial reload, clicks, and browser Back/Forward)
  useEffect(() => {
    const urlTab = searchParams.get('tab') as BatchTaskType | null;
    if (urlTab && TASK_TABS.some((t) => t.id === urlTab) && urlTab !== activeType) {
      setActiveType(urlTab);
    }

    if (!urlTaskId) {
      if (selectedTask) setSelectedTask(null);
      return;
    }

    if (selectedTask?.id === urlTaskId) return;

    const match = tasks.find((t) => t.id === urlTaskId);
    if (match || !loading) {
      const targetTask: BatchTaskItem = match || {
        id: urlTaskId,
        title: 'Batch Task',
        task_type: (urlTab && TASK_TABS.some((t) => t.id === urlTab) ? urlTab : activeType) as BatchTaskType,
        participant_mode: 'individual',
        evaluation_mode: 'auto',
        evaluator_type: null,
        status: 'live',
        due_at: null,
        start_at: null,
        end_at: null,
        submission_count: 0,
        created_at: '',
      };
      setSelectedTask(targetTask);
      setResPage(1);
      setResFilter('all');
      setResSearch('');
      setResSort('recent');
      setEvalOverride('auto');
      setSelectedSubmissionIds([]);
      loadResults(targetTask, 1, 'all', '', 'recent', false, urlCollegeId, urlGradYear);
    }
  }, [searchParams, urlTaskId, urlCollegeId, urlGradYear, tasks, loading, activeType, selectedTask, loadResults]);

  const handleCreateDraft = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!formTitle.trim()) return;
    setCreating(true);
    try {
      await batchTasksApi.create({
        task_type: activeType,
        participant_mode: activeType === 'project' || activeType === 'hackathon' ? formMode : 'individual',
        evaluation_mode: activeType === 'quiz' ? 'auto' : formEvalMode,
        title: formTitle.trim(),
        description: formDesc.trim() || null,
        evaluator_type: activeType === 'quiz' ? null : formEvaluator,
        due_at: formDueAt ? new Date(formDueAt).toISOString() : null,
        start_at: formStartAt ? new Date(formStartAt).toISOString() : null,
        end_at: formEndAt ? new Date(formEndAt).toISOString() : null,
        attempt_duration_minutes: activeType === 'weekly_task' ? Number(formDuration) || 45 : null,
      });
      setCreateOpen(false);
      setFormTitle('');
      setFormDesc('');
      setPage(1);
      loadTasks();
    } catch (err: unknown) {
      const msg = (err as { response?: { data?: { message?: string } } })?.response?.data?.message || 'Could not create task';
      setError(msg);
    } finally {
      setCreating(false);
    }
  };

  const handlePublishTask = async (task: BatchTaskItem) => {
    await batchTasksApi.publish(task.id, { publish_mode: 'manual' });
    loadTasks();
  };

  const selectedResultIds = results
    .filter((r) => selectedSubmissionIds.includes(r.submission_id) && Boolean(r.result_id))
    .map((r) => r.result_id!);

  const handleBulkPublishResults = async (publish: boolean) => {
    if (!selectedTask || selectedResultIds.length === 0) return;
    try {
      await batchTasksApi.publishResults(selectedTask.id, selectedResultIds, publish);
      toast.success(publish ? `Published ${selectedResultIds.length} result(s)` : `Unpublished ${selectedResultIds.length} result(s)`);
      setSelectedSubmissionIds([]);
      loadResults(selectedTask, resPage, resFilter, resSearch, resSort);
    } catch {
      toast.error('Failed to update publish status');
    }
  };

  const handleRunEvaluation = async () => {
    if (!selectedTask) return;
    setEvaluating(true);
    try {
      const versionIds = results
        .filter((r) => selectedSubmissionIds.includes(r.submission_id) && Boolean(r.current_version_id))
        .map((r) => r.current_version_id!);
      const resp = await batchTasksApi.evaluate(selectedTask.id, {
        scope: versionIds.length > 0 ? 'all' : 'pending',
        submissionVersionIds: versionIds.length > 0 ? versionIds : undefined,
        evaluatorTypeOverride: evalOverride,
      });
      const count = resp.data?.data?.dispatchedCount ?? 0;
      toast.success(count > 0 ? `Dispatched ${count} submission(s) for evaluation` : 'No pending submissions to evaluate');
      setSelectedSubmissionIds([]);
      await loadResults(selectedTask, resPage, resFilter, resSearch, resSort);
    } catch (err: unknown) {
      const msg = (err as { response?: { data?: { message?: string } } })?.response?.data?.message || 'Failed to dispatch evaluation';
      toast.error(msg);
    } finally {
      setEvaluating(false);
    }
  };

  const handleStopEvaluation = async () => {
    if (!selectedTask) return;
    setStoppingEval(true);
    try {
      const resp = await batchTasksApi.stopEvaluation(selectedTask.id);
      const stopped = resp.data?.data?.stoppedCount ?? 0;
      toast.success(stopped > 0 ? `Stopped ${stopped} running evaluation(s)` : 'Evaluation stopped');
      setEvaluating(false);
      await loadResults(selectedTask, resPage, resFilter, resSearch, resSort);
    } catch {
      toast.error('Failed to stop evaluation');
    } finally {
      setStoppingEval(false);
    }
  };

  return (
    <div className='p-4 sm:p-6 md:p-8 max-w-7xl mx-auto space-y-6'>
      {/* Header */}
      <div className='flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4'>
        <div>
          <h1 className='text-2xl font-bold text-[#1e293b]'>
            {view === 'results' && selectedTask ? `Results: ${selectedTask.title}` : 'Batch Tasks'}
          </h1>
          <p className='text-sm text-slate-500 mt-1'>
            {view === 'results'
              ? 'Isolated Batch Tasks results — Evaluation Center curriculum grading remains separate.'
              : 'Create and manage assignments, group projects, timed tasks, hackathons, and classroom quizzes.'}
          </p>
        </div>

        <div className='flex items-center gap-2.5'>
          {view === 'results' ? (
            <button
              onClick={() => updateUrlParams({ tab: activeType, task: null, submission: null })}
              className='inline-flex items-center gap-1.5 px-3.5 py-2 text-sm font-medium rounded-lg border border-slate-200 bg-white text-slate-700 hover:bg-slate-50 cursor-pointer min-h-[40px]'
            >
              <ArrowLeft className='w-4 h-4' /> Back to Batch Tasks
            </button>
          ) : (
            <button
              onClick={() => navigate(`${basePath}/batch-tasks/create`, { state: { defaultType: activeType } })}
              className='inline-flex items-center gap-1.5 px-4 py-2 text-sm font-semibold rounded-lg bg-[#333D7C] text-white hover:bg-[#283063] cursor-pointer min-h-[40px]'
            >
              <Plus className='w-4 h-4' /> Create Task
            </button>
          )}
        </div>
      </div>

      {/* 5 Task-Type Tabs */}
      <div className='flex items-center gap-1 border-b border-slate-200 overflow-x-auto [&::-webkit-scrollbar]:hidden'>
        {TASK_TABS.map((tab) => (
          <button
            key={tab.id}
            onClick={() => {
              setActiveType(tab.id);
              setPage(1);
              updateUrlParams({ tab: tab.id, task: null, submission: null });
            }}
            className={`px-4 py-2.5 text-sm font-semibold border-b-2 -mb-px transition-colors shrink-0 cursor-pointer min-h-[44px] ${
              activeType === tab.id
                ? 'border-[#333D7C] text-[#333D7C]'
                : 'border-transparent text-slate-500 hover:text-slate-800'
            }`}
          >
            {tab.label}
          </button>
        ))}
      </div>

      {error && (
        <div className='flex items-center gap-2 p-3 rounded-lg border border-red-200 bg-red-50 text-red-700 text-sm'>
          <AlertTriangle className='w-4 h-4 shrink-0' />
          <span>{error}</span>
        </div>
      )}

      {view === 'hub' ? (
        <>
          {/* Filters */}
          <div className='flex flex-wrap items-center gap-3'>
            <div className='relative flex-1 min-w-[220px] max-w-sm'>
              <Search className='w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2' />
              <input
                type='text'
                value={search}
                onChange={(e) => { setSearch(e.target.value); setPage(1); }}
                placeholder='Search batch tasks...'
                className='w-full pl-9 pr-3 py-2 text-sm rounded-lg border border-slate-200 bg-white focus:outline-none focus:ring-2 focus:ring-[#333D7C]/20'
              />
            </div>
            <select
              value={statusFilter}
              onChange={(e) => { setStatusFilter(e.target.value); setPage(1); }}
              className='px-3 py-2 text-sm rounded-lg border border-slate-200 bg-white text-slate-700'
            >
              <option value=''>All Statuses</option>
              <option value='draft'>Draft</option>
              <option value='scheduled'>Scheduled</option>
              <option value='live'>Live</option>
              <option value='closed'>Closed</option>
            </select>
            {(() => {
              const allTargets = tasks.flatMap((t) => t.college_targets || []);
              const uniqueColleges = Array.from(
                new Map(allTargets.map((ct) => [ct.college_id, ct.college_name])).entries()
              );
              const uniqueBatches = Array.from(
                new Set(allTargets.map((ct) => ct.grad_year || 'N/A'))
              ).sort();
              return (
                <>
                  <select
                    value={hubCollegeFilter}
                    onChange={(e) => setHubCollegeFilter(e.target.value)}
                    className='px-3 py-2 text-sm rounded-lg border border-slate-200 bg-white text-slate-700'
                  >
                    <option value=''>All Colleges</option>
                    {uniqueColleges.map(([cid, cname]) => (
                      <option key={cid} value={cid}>{cname}</option>
                    ))}
                  </select>
                  <select
                    value={hubBatchFilter}
                    onChange={(e) => setHubBatchFilter(e.target.value)}
                    className='px-3 py-2 text-sm rounded-lg border border-slate-200 bg-white text-slate-700'
                  >
                    <option value=''>All Batches</option>
                    {uniqueBatches.map((b) => (
                      <option key={b} value={b}>{b}</option>
                    ))}
                  </select>
                </>
              );
            })()}
            <div className='inline-flex items-center rounded-lg border border-slate-200 bg-white p-0.5'>
              <button
                type='button'
                onClick={() => { setHubViewMode('combined'); setExpandedTaskIds([]); }}
                className={`px-3 py-1.5 rounded-md text-xs font-semibold cursor-pointer transition-colors ${
                  hubViewMode === 'combined' ? 'bg-[#333D7C] text-white' : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                Combined
              </button>
              <button
                type='button'
                onClick={() => setHubViewMode('separated')}
                className={`px-3 py-1.5 rounded-md text-xs font-semibold cursor-pointer transition-colors ${
                  hubViewMode === 'separated' ? 'bg-[#333D7C] text-white' : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                Separate by College &amp; Batch
              </button>
            </div>
            {selectedHubRowKeys.length > 0 && (() => {
              const selectedTaskIds = Array.from(new Set(selectedHubRowKeys.map((k) => k.split('::')[0])));
              return (
                <button
                  type='button'
                  onClick={() => handleOpenEditPage(selectedTaskIds)}
                  className='inline-flex items-center gap-1.5 px-3.5 py-2 text-xs sm:text-sm font-semibold rounded-lg bg-[#333D7C] text-white hover:bg-[#283063] cursor-pointer'
                >
                  <Pencil className='w-3.5 h-3.5' />
                  Edit Selected ({selectedHubRowKeys.length})
                </button>
              );
            })()}
          </div>

          {/* Tasks Table */}
          <div className='rounded-xl border border-slate-200 bg-white overflow-hidden'>
            <div className='overflow-x-auto'>
              <table className='w-full text-sm text-left'>
                <thead className='bg-slate-50 border-b border-slate-200 text-slate-600 font-semibold'>
                  <tr>
                    <th className='px-4 py-3 w-10'>
                      {(() => {
                        const allRowKeys = tasks.flatMap((t) => {
                          const rawTargets = Array.isArray(t.college_targets) ? t.college_targets : [];
                          const filteredTargets = rawTargets.filter((ct) =>
                            (!hubCollegeFilter || ct.college_id === hubCollegeFilter) &&
                            (!hubBatchFilter || (ct.grad_year || 'N/A') === hubBatchFilter)
                          );
                          const isSeparated = hubViewMode === 'separated' || expandedTaskIds.includes(t.id) || Boolean(hubCollegeFilter || hubBatchFilter);
                          if (!isSeparated || filteredTargets.length === 0) return [`${t.id}::all::na`];
                          return filteredTargets.map((ct, idx) => `${t.id}::${ct.college_id}::${ct.grad_year || idx}`);
                        });
                        return (
                          <input
                            type='checkbox'
                            checked={allRowKeys.length > 0 && allRowKeys.every((rk) => selectedHubRowKeys.includes(rk))}
                            onChange={(e) => {
                              if (e.target.checked) setSelectedHubRowKeys(allRowKeys);
                              else setSelectedHubRowKeys([]);
                            }}
                          />
                        );
                      })()}
                    </th>
                    <th className='px-4 py-3'>Task Title</th>
                    <th className='px-4 py-3'>Course</th>
                    <th className='px-4 py-3'>College</th>
                    <th className='px-4 py-3'>Batch</th>
                    <th className='px-4 py-3'>Evaluator</th>
                    <th className='px-4 py-3'>Submissions</th>
                    <th className='px-4 py-3'>Due Date</th>
                    <th className='px-4 py-3'>Status</th>
                    <th className='px-4 py-3 text-right'>Actions</th>
                  </tr>
                </thead>
                <tbody className='divide-y divide-slate-100'>
                  {loading ? (
                    <tr>
                      <td colSpan={10} className='px-4 py-10 text-center text-slate-400'>Loading tasks...</td>
                    </tr>
                  ) : tasks.length === 0 ? (
                    <tr>
                      <td colSpan={10} className='px-4 py-10 text-center text-slate-500'>
                        No {TASK_TABS.find((t) => t.id === activeType)?.label.toLowerCase()} yet. Click <strong>Create Task</strong> to start a draft.
                      </td>
                    </tr>
                  ) : (
                    tasks.flatMap((t) => {
                      const rawTargets = Array.isArray(t.college_targets) ? t.college_targets : [];
                      const filteredTargets = rawTargets.filter((ct) =>
                        (!hubCollegeFilter || ct.college_id === hubCollegeFilter) &&
                        (!hubBatchFilter || (ct.grad_year || 'N/A') === hubBatchFilter)
                      );
                      if ((hubCollegeFilter || hubBatchFilter) && filteredTargets.length === 0) {
                        return [];
                      }

                      const isExpanded = expandedTaskIds.includes(t.id);
                      const showCombined = hubViewMode === 'combined' && !isExpanded && !hubCollegeFilter && !hubBatchFilter;
                      const dueRaw = t.due_at || t.end_at;
                      const dueFormatted = dueRaw
                        ? new Date(dueRaw).toLocaleString('en-US', { month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' })
                        : '—';

                      if (showCombined) {
                        const rowKey = `${t.id}::all::na`;
                        const distinctColleges = Array.from(new Set(rawTargets.map((ct) => ct.college_name).filter(Boolean)));
                        const distinctBatches = Array.from(new Set(rawTargets.map((ct) => ct.grad_year || 'N/A')));
                        const collegeLabel =
                          distinctColleges.length === 0
                            ? 'All Colleges'
                            : distinctColleges.length === 1
                              ? distinctColleges[0]
                              : `All Colleges (${distinctColleges.length})`;
                        const batchLabel =
                          distinctBatches.length === 0
                            ? 'All Batches'
                            : distinctBatches.length === 1
                              ? distinctBatches[0]
                              : `All Batches (${distinctBatches.length})`;
                        const subCount = t.submission_count ?? 0;
                        const totalCount = t.participant_mode === 'group' ? (t.group_count ?? 0) : (t.participant_count ?? 0);

                        return [(
                          <tr key={rowKey} className='hover:bg-slate-50/70'>
                            <td className='px-4 py-3'>
                              <input
                                type='checkbox'
                                checked={selectedHubRowKeys.includes(rowKey)}
                                onChange={(e) =>
                                  setSelectedHubRowKeys((prev) =>
                                    e.target.checked ? [...prev, rowKey] : prev.filter((k) => k !== rowKey)
                                  )
                                }
                              />
                            </td>
                            <td className='px-4 py-3 font-medium text-[#1e293b] max-w-[220px] truncate' title={t.title}>
                              {t.title}
                            </td>
                            <td className='px-4 py-3 text-slate-600'>{t.subject_name || '—'}</td>
                            <td className='px-4 py-3 text-slate-700 font-medium'>{collegeLabel}</td>
                            <td className='px-4 py-3 text-slate-600'>
                              <span>{batchLabel}</span>
                            </td>
                            <td className='px-4 py-3 text-slate-600 uppercase text-xs font-semibold'>
                              {t.evaluator_type || (t.task_type === 'quiz' ? 'MCQ Auto' : 'Manual')}
                            </td>
                            <td className='px-4 py-3'>
                              <div className='flex items-center gap-2'>
                                <span className='font-semibold text-orange-600 whitespace-nowrap'>
                                  {t.participant_mode === 'group'
                                    ? `${subCount} / ${totalCount} groups`
                                    : `${subCount} / ${totalCount}`}
                                </span>
                                <button
                                  type='button'
                                  onClick={() => handleOpenSubmissionsPopup(t)}
                                  className='inline-flex items-center gap-1 px-2 py-1 rounded text-[11px] font-semibold bg-slate-100 text-slate-700 hover:bg-indigo-50 hover:text-[#333D7C] cursor-pointer whitespace-nowrap'
                                  title='View submitted links & student/team details'
                                >
                                  <Eye className='w-3 h-3' /> View
                                </button>
                              </div>
                            </td>
                            <td className='px-4 py-3 text-slate-600 whitespace-nowrap text-xs'>{dueFormatted}</td>
                            <td className='px-4 py-3'>
                              <span className={`px-2 py-0.5 rounded-md text-xs font-semibold capitalize ${STATUS_BADGE[t.status] || 'bg-slate-100 text-slate-700'}`}>
                                {t.status}
                              </span>
                            </td>
                            <td className='px-4 py-3 text-right whitespace-nowrap'>
                              <div className='inline-flex items-center gap-1.5'>
                                {t.status === 'draft' && (
                                  <button
                                    onClick={() => handlePublishTask(t)}
                                    className='inline-flex items-center gap-1 px-2 py-1.5 rounded-md text-xs font-semibold bg-emerald-50 text-emerald-700 hover:bg-emerald-100 cursor-pointer'
                                  >
                                    <Play className='w-3 h-3' /> Go Live
                                  </button>
                                )}
                                <button
                                  type='button'
                                  onClick={() => handleOpenResults(t)}
                                  className='inline-flex items-center gap-1 px-2.5 py-1.5 rounded-md text-xs font-semibold border border-slate-200 text-slate-700 hover:bg-slate-50 cursor-pointer'
                                >
                                  <BarChart2 className='w-3.5 h-3.5' /> Results
                                </button>
                                <button
                                  type='button'
                                  onClick={() => handleOpenEditPage([t.id])}
                                  className='p-1.5 rounded-md text-blue-600 hover:bg-blue-50 cursor-pointer'
                                  title='Edit full assignment, rubrics & test cases'
                                >
                                  <Pencil className='w-3.5 h-3.5' />
                                </button>
                                <button
                                  type='button'
                                  onClick={() => handleDeleteTask(t)}
                                  className='p-1.5 rounded-md text-red-600 hover:bg-red-50 cursor-pointer'
                                  title='Delete task'
                                >
                                  <Trash2 className='w-3.5 h-3.5' />
                                </button>
                              </div>
                            </td>
                          </tr>
                        )];
                      }

                      const targets = filteredTargets.length > 0 ? filteredTargets : [null];
                      return targets.map((ct, idx) => {
                        const rowKey = `${t.id}::${ct?.college_id || 'all'}::${ct?.grad_year || idx}`;
                        const subCount = ct ? ct.submission_count : (t.submission_count ?? 0);
                        const totalCount = ct
                          ? (t.participant_mode === 'group' ? ct.group_count : ct.participant_count)
                          : (t.participant_mode === 'group' ? (t.group_count ?? 0) : (t.participant_count ?? 0));

                        return (
                          <tr key={rowKey} className='hover:bg-slate-50/70 bg-slate-50/30'>
                            <td className='px-4 py-3'>
                              <input
                                type='checkbox'
                                checked={selectedHubRowKeys.includes(rowKey)}
                                onChange={(e) =>
                                  setSelectedHubRowKeys((prev) =>
                                    e.target.checked ? [...prev, rowKey] : prev.filter((k) => k !== rowKey)
                                  )
                                }
                              />
                            </td>
                            <td className='px-4 py-3 font-medium text-[#1e293b] max-w-[220px]'>
                              <span className='block truncate' title={t.title}>{t.title}</span>
                            </td>
                            <td className='px-4 py-3 text-slate-600'>{t.subject_name || '—'}</td>
                            <td className='px-4 py-3 text-slate-700'>{ct ? ct.college_name : 'All / Custom'}</td>
                            <td className='px-4 py-3 text-slate-500'>{ct?.grad_year || 'N/A'}</td>
                            <td className='px-4 py-3 text-slate-600 uppercase text-xs font-semibold'>
                              {t.evaluator_type || (t.task_type === 'quiz' ? 'MCQ Auto' : 'Manual')}
                            </td>
                            <td className='px-4 py-3'>
                              <div className='flex items-center gap-2'>
                                <span className='font-semibold text-orange-600 whitespace-nowrap'>
                                  {t.participant_mode === 'group'
                                    ? `${subCount} / ${totalCount} groups`
                                    : `${subCount} / ${totalCount}`}
                                </span>
                                <button
                                  type='button'
                                  onClick={() => handleOpenSubmissionsPopup(t, ct?.college_id, ct?.college_name, ct?.grad_year)}
                                  className='inline-flex items-center gap-1 px-2 py-1 rounded text-[11px] font-semibold bg-slate-100 text-slate-700 hover:bg-indigo-50 hover:text-[#333D7C] cursor-pointer whitespace-nowrap'
                                  title='View submitted links & student/team details'
                                >
                                  <Eye className='w-3 h-3' /> View
                                </button>
                              </div>
                            </td>
                            <td className='px-4 py-3 text-slate-600 whitespace-nowrap text-xs'>{dueFormatted}</td>
                            <td className='px-4 py-3'>
                              <span className={`px-2 py-0.5 rounded-md text-xs font-semibold capitalize ${STATUS_BADGE[t.status] || 'bg-slate-100 text-slate-700'}`}>
                                {t.status}
                              </span>
                            </td>
                            <td className='px-4 py-3 text-right whitespace-nowrap'>
                              <div className='inline-flex items-center gap-1.5'>
                                {t.status === 'draft' && (
                                  <button
                                    onClick={() => handlePublishTask(t)}
                                    className='inline-flex items-center gap-1 px-2 py-1.5 rounded-md text-xs font-semibold bg-emerald-50 text-emerald-700 hover:bg-emerald-100 cursor-pointer'
                                  >
                                    <Play className='w-3 h-3' /> Go Live
                                  </button>
                                )}
                                <button
                                  type='button'
                                  onClick={() => handleOpenResults(t, ct?.college_id, ct?.grad_year)}
                                  className='inline-flex items-center gap-1 px-2.5 py-1.5 rounded-md text-xs font-semibold border border-slate-200 text-slate-700 hover:bg-slate-50 cursor-pointer'
                                >
                                  <BarChart2 className='w-3.5 h-3.5' /> Results
                                </button>
                                <button
                                  type='button'
                                  onClick={() => handleOpenEditPage([t.id])}
                                  className='p-1.5 rounded-md text-blue-600 hover:bg-blue-50 cursor-pointer'
                                  title='Edit full assignment, rubrics & test cases'
                                >
                                  <Pencil className='w-3.5 h-3.5' />
                                </button>
                                <button
                                  type='button'
                                  onClick={() => handleDeleteTask(t, ct)}
                                  className='p-1.5 rounded-md text-red-600 hover:bg-red-50 cursor-pointer'
                                  title='Delete this batch target'
                                >
                                  <Trash2 className='w-3.5 h-3.5' />
                                </button>
                              </div>
                            </td>
                          </tr>
                        );
                      });
                    })
                  )}
                </tbody>
              </table>
            </div>

            {/* Pagination Footer */}
            <div className='flex items-center justify-between px-4 py-3 border-t border-slate-200 bg-slate-50/50 text-xs text-slate-600'>
              <span>
                Page {pagination.page} of {pagination.totalPages} ({pagination.total} total)
              </span>
              <div className='flex items-center gap-1.5'>
                <button
                  disabled={pagination.page <= 1}
                  onClick={() => setPage((p) => Math.max(1, p - 1))}
                  className='p-1.5 rounded-md border border-slate-200 bg-white disabled:opacity-40 cursor-pointer'
                  aria-label='Previous page'
                >
                  <ChevronLeft className='w-4 h-4' />
                </button>
                <button
                  disabled={pagination.page >= pagination.totalPages}
                  onClick={() => setPage((p) => p + 1)}
                  className='p-1.5 rounded-md border border-slate-200 bg-white disabled:opacity-40 cursor-pointer'
                  aria-label='Next page'
                >
                  <ChevronRight className='w-4 h-4' />
                </button>
              </div>
            </div>
          </div>
        </>
      ) : detailSubmissionId && selectedTask ? (
        <BatchTaskResultDetailsModal
          taskId={selectedTask.id}
          taskType={selectedTask.task_type}
          submissionId={detailSubmissionId}
          onClose={() => updateUrlParams({ tab: selectedTask.task_type || activeType, task: selectedTask.id, submission: null })}
          onSaved={() => loadResults(selectedTask, resPage, resFilter, resSearch, resSort)}
        />
      ) : (
        /* Isolated Batch Tasks Results Sub-View (Parity with ResultsPage) */
        <div className='space-y-5'>
          {(urlCollegeId || urlGradYear) && selectedTask && (
            <div className='flex items-center justify-between px-4 py-2.5 rounded-xl border border-indigo-200 bg-indigo-50/70 text-xs'>
              <span className='font-semibold text-indigo-800'>
                Filtered to {cohortBatches[0]?.college_name || 'Selected College'}{urlGradYear ? ` • Batch ${urlGradYear}` : ''} for separate evaluation
              </span>
              <button
                type='button'
                onClick={() => updateUrlParams({ tab: selectedTask.task_type || activeType, task: selectedTask.id, college: null, gradYear: null, submission: null })}
                className='font-semibold text-[#333D7C] hover:underline cursor-pointer'
              >
                Show All
              </button>
            </div>
          )}

          {/* Cohort Live Progress / Evaluation Summary Bar */}
          {selectedTask?.task_type !== 'quiz' && resCounts.all > 0 && (() => {
            const processed = resCounts.evaluated + resCounts.failed;
            const pct = Math.round((processed / resCounts.all) * 100);
            const isRunning = evaluating || resCounts.running > 0;
            return (
              <div className='bg-gradient-to-r from-blue-50 via-indigo-50 to-purple-50 border border-blue-200/80 rounded-2xl p-4 sm:p-5 shadow-xs'>
                <div className='flex flex-col sm:flex-row sm:items-center justify-between gap-3 mb-3'>
                  <div className='flex items-center gap-3'>
                    <div className={`w-10 h-10 rounded-xl text-white flex items-center justify-center shadow-xs shrink-0 ${
                      isRunning ? 'bg-blue-600' : pct === 100 ? 'bg-emerald-600' : 'bg-indigo-600'
                    }`}>
                      {isRunning ? <Loader2 className='w-5 h-5 animate-spin' /> : pct === 100 ? <CheckCircle2 className='w-5 h-5' /> : <Award className='w-5 h-5' />}
                    </div>
                    <div>
                      <h3 className='text-sm sm:text-base font-bold text-slate-900 flex items-center gap-2 flex-wrap'>
                        {isRunning ? 'Batch Evaluation in Progress' : pct === 100 ? 'Evaluation Completed' : 'Evaluation Progress'}
                        <span className='text-[11px] font-semibold text-emerald-700 bg-emerald-100/80 px-2.5 py-0.5 rounded-full'>
                          {resCounts.evaluated} evaluated
                        </span>
                        {resCounts.running > 0 && (
                          <span className='text-[11px] font-semibold text-blue-700 bg-blue-100/80 px-2.5 py-0.5 rounded-full'>
                            {resCounts.running} running
                          </span>
                        )}
                        {resCounts.failed > 0 && (
                          <span className='text-[11px] font-semibold text-red-700 bg-red-100/80 px-2.5 py-0.5 rounded-full'>
                            {resCounts.failed} failed
                          </span>
                        )}
                        {resCounts.not_evaluated > 0 && (
                          <span className='text-[11px] font-semibold text-orange-700 bg-orange-100/80 px-2.5 py-0.5 rounded-full'>
                            {resCounts.not_evaluated} not evaluated
                          </span>
                        )}
                      </h3>
                      <p className='text-xs text-slate-500 font-medium mt-0.5'>
                        {processed} of {resCounts.all} evaluated ({pct}%)
                        {isRunning ? ' • Auto-syncing status in real-time' : ' • Cohort results summary'}
                      </p>
                    </div>
                  </div>
                  <div className='flex items-center gap-3 shrink-0'>
                    {isRunning && (
                      <button
                        type='button'
                        disabled={stoppingEval}
                        onClick={handleStopEvaluation}
                        className='inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold bg-red-600 text-white hover:bg-red-700 disabled:opacity-50 cursor-pointer shadow-xs'
                      >
                        <Square className='w-3 h-3 fill-current' /> {stoppingEval ? 'Stopping...' : 'Stop Evaluation'}
                      </button>
                    )}
                    <span className={`text-xl sm:text-2xl font-extrabold ${pct === 100 ? 'text-emerald-700' : 'text-blue-700'}`}>
                      {pct}%
                    </span>
                  </div>
                </div>

                {/* Animated Left-to-Right Progress Track */}
                <div className='relative w-full bg-slate-200/80 rounded-full h-2.5 overflow-hidden'>
                  <div
                    className={`h-2.5 rounded-full transition-all duration-500 ease-out ${
                      pct === 100 ? 'bg-gradient-to-r from-emerald-500 to-teal-500' : 'bg-gradient-to-r from-blue-600 via-indigo-600 to-blue-500'
                    }`}
                    style={{ width: `${Math.max(pct > 0 ? 4 : isRunning ? 18 : 0, pct)}%` }}
                  />
                  {isRunning && (
                    <div
                      className='absolute inset-y-0 left-0 w-1/3 bg-gradient-to-r from-transparent via-white/60 to-transparent animate-[pulse_1.2s_ease-in-out_infinite]'
                      style={{ transform: 'translateX(40%)' }}
                    />
                  )}
                </div>
              </div>
            );
          })()}

          {/* Graduation Year Results Summary Table */}
          {cohortBatches.length > 0 && (
            <div className='rounded-xl border border-slate-200 bg-white overflow-hidden'>
              <div className='px-4 py-3 border-b border-slate-100 flex items-center justify-between'>
                <h3 className='text-sm font-bold text-[#1e293b]'>Graduation Year Results</h3>
                <button
                  type='button'
                  onClick={() => selectedTask && loadResults(selectedTask, resPage, resFilter, resSearch, resSort)}
                  className='inline-flex items-center gap-1 text-xs font-semibold text-slate-600 hover:text-slate-900 cursor-pointer'
                >
                  <RefreshCw className='w-3.5 h-3.5' /> Refresh
                </button>
              </div>
              <div className='overflow-x-auto'>
                <table className='w-full text-xs text-left'>
                  <thead className='bg-slate-50 border-b border-slate-100 text-slate-500 uppercase tracking-wider font-semibold'>
                    <tr>
                      <th className='px-4 py-2.5'>Graduation Year</th>
                      <th className='px-4 py-2.5'>College</th>
                      <th className='px-4 py-2.5 text-right'>Submissions</th>
                      <th className='px-4 py-2.5 text-right'>Avg Score</th>
                    </tr>
                  </thead>
                  <tbody className='divide-y divide-slate-100'>
                    {cohortBatches.map((cb, idx) => (
                      <tr key={idx} className='hover:bg-slate-50/60'>
                        <td className='px-4 py-2.5 font-medium text-slate-800'>{cb.grad_year}</td>
                        <td className='px-4 py-2.5 text-slate-600'>{cb.college_name}</td>
                        <td className='px-4 py-2.5 text-right font-semibold text-slate-800'>{cb.submissions}</td>
                        <td className='px-4 py-2.5 text-right font-bold text-[#1e293b]'>{cb.avg_score != null ? cb.avg_score.toFixed(1) : '—'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          {/* Summary Stats + Score Distribution Bar Graph */}
          {(() => {
            const scored = results
              .map((r) => (r.final_score != null ? Number(r.final_score) : NaN))
              .filter((s) => Number.isFinite(s));
            const avg = resCounts.avg_score != null
              ? Number(resCounts.avg_score).toFixed(1)
              : (scored.length ? (scored.reduce((a, b) => a + b, 0) / scored.length).toFixed(1) : '—');
            const highest = resCounts.highest_score != null
              ? Number(resCounts.highest_score)
              : (scored.length ? Math.max(...scored) : '—');
            const lowest = resCounts.lowest_score != null
              ? Number(resCounts.lowest_score)
              : (scored.length ? Math.min(...scored) : '—');
            const buckets = [
              { label: '0-24', count: resCounts.bucket_0_24 ?? scored.filter((s) => s < 25).length },
              { label: '25-49', count: resCounts.bucket_25_49 ?? scored.filter((s) => s >= 25 && s < 50).length },
              { label: '50-74', count: resCounts.bucket_50_74 ?? scored.filter((s) => s >= 50 && s < 75).length },
              { label: '75-100', count: resCounts.bucket_75_100 ?? scored.filter((s) => s >= 75).length },
            ];
            const maxBucket = Math.max(1, ...buckets.map((b) => b.count));
            return (
              <div className='grid grid-cols-1 lg:grid-cols-3 gap-4'>
                <div className='lg:col-span-2 grid grid-cols-2 sm:grid-cols-4 gap-3'>
                  <div className='rounded-xl border border-slate-200 bg-white p-4'>
                    <div className='text-xs text-slate-500 font-medium'>Total Submissions</div>
                    <div className='text-2xl font-bold text-[#1e293b] mt-1'>{resCounts.all}</div>
                  </div>
                  <div className='rounded-xl border border-slate-200 bg-white p-4'>
                    <div className='text-xs text-slate-500 font-medium'>Average Score</div>
                    <div className='text-2xl font-bold text-[#333D7C] mt-1'>{avg}</div>
                  </div>
                  <div className='rounded-xl border border-slate-200 bg-white p-4'>
                    <div className='text-xs text-slate-500 font-medium'>Highest Score</div>
                    <div className='text-2xl font-bold text-emerald-600 mt-1'>{highest}</div>
                  </div>
                  <div className='rounded-xl border border-slate-200 bg-white p-4'>
                    <div className='text-xs text-slate-500 font-medium'>Lowest Score</div>
                    <div className='text-2xl font-bold text-amber-600 mt-1'>{lowest}</div>
                  </div>
                </div>
                <div className='rounded-xl border border-slate-200 bg-white p-4'>
                  <div className='text-xs font-semibold text-slate-600 mb-3'>Score Distribution</div>
                  <div className='flex items-end gap-3 h-20'>
                    {buckets.map((b) => (
                      <div key={b.label} className='flex-1 flex flex-col items-center gap-1'>
                        <div className='w-full bg-slate-100 rounded-t h-14 flex items-end overflow-hidden'>
                          <div className='w-full bg-[#333D7C] rounded-t transition-all' style={{ height: `${Math.round((b.count / maxBucket) * 100)}%` }} />
                        </div>
                        <span className='text-[10px] font-semibold text-slate-500'>{b.label} ({b.count})</span>
                      </div>
                    ))}
                  </div>
                </div>
              </div>
            );
          })()}

          {/* Student Results Toolbar + Filter Pills */}
          <div className='rounded-xl border border-slate-200 bg-white p-4 space-y-3'>
            <div className='flex flex-wrap items-center justify-between gap-3'>
              <div className='flex flex-wrap items-center gap-2'>
                <h3 className='text-sm font-bold text-[#1e293b] mr-1'>Student Results</h3>
                <div className='relative'>
                  <Search className='w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2' />
                  <input
                    value={resSearch}
                    onChange={(e) => {
                      const val = e.target.value;
                      setResSearch(val);
                      setResPage(1);
                      if (selectedTask) loadResults(selectedTask, 1, resFilter, val, resSort);
                    }}
                    placeholder='Search...'
                    className='pl-8 pr-3 py-1.5 text-xs rounded-lg border border-slate-200 bg-white w-44'
                  />
                </div>
                <select
                  value={resSort}
                  onChange={(e) => {
                    const nextSort = e.target.value as typeof resSort;
                    setResSort(nextSort);
                    setResPage(1);
                    if (selectedTask) loadResults(selectedTask, 1, resFilter, resSearch, nextSort);
                  }}
                  className='px-2.5 py-1.5 text-xs rounded-lg border border-slate-200 bg-white text-slate-700'
                >
                  <option value='recent'>Sort: Latest</option>
                  <option value='oldest_pending'>Sort: Oldest First (Queue)</option>
                  <option value='name_asc'>Sort: Name (A → Z)</option>
                  <option value='name_desc'>Sort: Name (Z → A)</option>
                  <option value='score_desc'>Sort: Score (High → Low)</option>
                  <option value='score_asc'>Sort: Score (Low → High)</option>
                </select>
                <button
                  type='button'
                  onClick={() => {
                    const esc = (v: unknown) => `"${String(v ?? '').replace(/"/g, '""')}"`;
                    const header = ['Student / Group', 'Email', 'Status', 'Score', 'Review Reasons', 'Published'].map(esc).join(',');
                    const csvRows = results.map((r) => [
                      r.group_name || r.student_name || r.submitted_by_name || '',
                      r.student_email || r.submitted_by_email || '',
                      r.evaluation_status || r.submission_status || '',
                      r.final_score ?? '',
                      (r.review_reasons || []).join('; '),
                      r.is_published ? 'Yes' : 'No',
                    ].map(esc).join(','));
                    const blob = new Blob([[header, ...csvRows].join('\n')], { type: 'text/csv;charset=utf-8;' });
                    const url = URL.createObjectURL(blob);
                    const a = document.createElement('a');
                    a.href = url;
                    a.download = `${(selectedTask?.title || 'batch-task-results').replace(/[^a-z0-9-_]+/gi, '_')}.csv`;
                    a.click();
                    URL.revokeObjectURL(url);
                  }}
                  className='px-2.5 py-1.5 text-xs font-medium rounded-lg border border-slate-200 bg-white text-slate-700 hover:bg-slate-50 cursor-pointer'
                >
                  Export CSV
                </button>
                {(() => {
                  const resColleges = Array.from(
                    new Map(
                      cohortBatches
                        .filter((cb) => cb.college_id)
                        .map((cb) => [String(cb.college_id), cb.college_name])
                    ).entries()
                  );
                  const resBatches = Array.from(new Set(cohortBatches.map((cb) => cb.grad_year).filter(Boolean))).sort();
                  return (
                    <>
                      {resColleges.length > 0 && (
                        <select
                          value={urlCollegeId || ''}
                          onChange={(e) => {
                            const nextCol = e.target.value || null;
                            setResPage(1);
                            if (selectedTask) {
                              updateUrlParams({
                                tab: selectedTask.task_type || activeType,
                                task: selectedTask.id,
                                college: nextCol,
                                gradYear: urlGradYear,
                                submission: null,
                              });
                              loadResults(selectedTask, 1, resFilter, resSearch, resSort, false, nextCol, urlGradYear);
                            }
                          }}
                          className='px-2.5 py-1.5 text-xs rounded-lg border border-slate-200 bg-white text-slate-700'
                        >
                          <option value=''>All Colleges</option>
                          {resColleges.map(([cid, cname]) => (
                            <option key={cid} value={cid}>{cname}</option>
                          ))}
                        </select>
                      )}
                      {resBatches.length > 0 && (
                        <select
                          value={urlGradYear || ''}
                          onChange={(e) => {
                            const nextBatch = e.target.value || null;
                            setResPage(1);
                            if (selectedTask) {
                              updateUrlParams({
                                tab: selectedTask.task_type || activeType,
                                task: selectedTask.id,
                                college: urlCollegeId,
                                gradYear: nextBatch,
                                submission: null,
                              });
                              loadResults(selectedTask, 1, resFilter, resSearch, resSort, false, urlCollegeId, nextBatch);
                            }
                          }}
                          className='px-2.5 py-1.5 text-xs rounded-lg border border-slate-200 bg-white text-slate-700'
                        >
                          <option value=''>All Batches</option>
                          {resBatches.map((b) => (
                            <option key={b} value={b}>Batch {b}</option>
                          ))}
                        </select>
                      )}
                    </>
                  );
                })()}
              </div>

              <div className='flex flex-wrap items-center gap-2'>
                {selectedTask && selectedTask.task_type !== 'quiz' && (
                  <>
                    <select
                      value={evalOverride}
                      onChange={(e) => setEvalOverride(e.target.value)}
                      className='px-2.5 py-1.5 text-xs rounded-lg border border-slate-200 bg-white text-slate-700'
                    >
                      <option value='auto'>Auto (based on task)</option>
                      <option value='visual'>Visual / DOM Evaluator</option>
                      <option value='javascript'>JavaScript Evaluator</option>
                      <option value='python'>Python Evaluator</option>
                      <option value='sql'>SQL Evaluator</option>
                      <option value='excel'>Excel Evaluator</option>
                      <option value='react'>React Evaluator</option>
                      <option value='backend'>Backend Evaluator</option>
                      <option value='fullstack'>Fullstack Evaluator</option>
                    </select>
                    <button
                      type='button'
                      disabled={evaluating}
                      onClick={handleRunEvaluation}
                      className='px-3 py-1.5 rounded-lg text-xs font-semibold bg-indigo-600 text-white hover:bg-indigo-700 disabled:opacity-50 cursor-pointer'
                    >
                      {evaluating
                        ? 'Evaluating...'
                        : selectedSubmissionIds.length > 0
                          ? `Re-evaluate Selected (${selectedSubmissionIds.length})`
                          : 'Evaluate Pending'}
                    </button>
                  </>
                )}
                {selectedTask?.task_type !== 'quiz' && (
                  <>
                    <button
                      type='button'
                      disabled={selectedResultIds.length === 0}
                      onClick={() => handleBulkPublishResults(true)}
                      className='inline-flex items-center gap-1 px-3 py-1.5 rounded-lg text-xs font-semibold bg-emerald-600 text-white disabled:opacity-40 cursor-pointer'
                    >
                      <CheckCircle2 className='w-3.5 h-3.5' /> Publish Selected ({selectedResultIds.length})
                    </button>
                    <button
                      type='button'
                      disabled={selectedResultIds.length === 0}
                      onClick={() => handleBulkPublishResults(false)}
                      className='px-3 py-1.5 rounded-lg text-xs font-semibold border border-slate-200 bg-white text-slate-700 disabled:opacity-40 cursor-pointer'
                    >
                      Unpublish
                    </button>
                  </>
                )}
              </div>
            </div>

            {/* Filter Pills */}
            {selectedTask?.task_type !== 'quiz' && (
              <div className='flex flex-wrap items-center gap-2'>
                {[
                  { id: 'all', label: 'All', count: resCounts.all },
                  { id: 'needs_review', label: 'Needs Review', count: results.filter((r) => (r.review_reasons?.length || 0) > 0 || r.escalated_to_lead).length },
                  { id: 'evaluated', label: 'Evaluated', count: resCounts.evaluated },
                  { id: 'not_evaluated', label: 'Not evaluated', count: resCounts.not_evaluated },
                  { id: 'published', label: 'Published', count: resCounts.published },
                  { id: 'not_published', label: 'Not Published', count: resCounts.not_published },
                  { id: 'updated', label: 'Updated Submissions', count: resCounts.updated },
                  { id: 'recheck', label: 'Re-check Requested', count: resCounts.recheck_requested || 0 },
                  { id: 'failed', label: 'Failed', count: resCounts.failed },
                ].map((pill) => {
                  const active = resFilter === pill.id;
                  return (
                    <button
                      key={pill.id}
                      type='button'
                      onClick={() => {
                        const nextFilter = pill.id as typeof resFilter;
                        setResFilter(nextFilter);
                        setResPage(1);
                        if (selectedTask) loadResults(selectedTask, 1, nextFilter, resSearch, resSort);
                      }}
                      className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full text-xs font-semibold border cursor-pointer transition-colors ${
                        active
                          ? 'bg-[#1e293b] text-white border-[#1e293b]'
                          : 'bg-white text-slate-600 border-slate-200 hover:bg-slate-50'
                      }`}
                    >
                      <span>{pill.label}</span>
                      <span className={`px-1.5 py-0.2 rounded-full text-[10px] ${active ? 'bg-white/20 text-white' : 'bg-slate-100 text-slate-700'}`}>
                        {pill.count}
                      </span>
                    </button>
                  );
                })}
              </div>
            )}
          </div>

          <div className='rounded-xl border border-slate-200 bg-white overflow-hidden'>
            <div className='overflow-x-auto'>
              <table className='w-full text-sm text-left'>
                <thead className='bg-slate-50 border-b border-slate-200 text-slate-600 font-semibold text-xs uppercase tracking-wider'>
                  <tr>
                    {selectedTask?.task_type !== 'quiz' && (
                      <th className='px-4 py-3 w-8'>
                        <input
                          type='checkbox'
                          checked={results.length > 0 && results.every((r) => selectedSubmissionIds.includes(r.submission_id))}
                          onChange={(e) => {
                            if (e.target.checked) setSelectedSubmissionIds(results.map((r) => r.submission_id));
                            else setSelectedSubmissionIds([]);
                          }}
                        />
                      </th>
                    )}
                    <th className='px-4 py-3'>Student / Group</th>
                    <th className='px-4 py-3'>Status</th>
                    <th className='px-4 py-3'>Score</th>
                    <th className='px-4 py-3 text-right'>Action</th>
                  </tr>
                </thead>
                <tbody className='divide-y divide-slate-100'>
                  {resLoading ? (
                    <tr><td colSpan={selectedTask?.task_type === 'quiz' ? 4 : 5} className='px-4 py-10 text-center text-slate-400'>Loading results...</td></tr>
                  ) : results.length === 0 ? (
                    <tr><td colSpan={selectedTask?.task_type === 'quiz' ? 4 : 5} className='px-4 py-10 text-center text-slate-500'>No submissions matched the selected filter.</td></tr>
                  ) : (
                    results.map((r) => {
                      const st = (r.evaluation_status || 'pending').toLowerCase();
                      const isFailed = st === 'failed';
                      const isDone = st === 'completed' || st === 'published';
                      return (
                        <tr key={r.submission_id} className='hover:bg-slate-50/60'>
                          {selectedTask?.task_type !== 'quiz' && (
                            <td className='px-4 py-3'>
                              <input
                                type='checkbox'
                                checked={selectedSubmissionIds.includes(r.submission_id)}
                                onChange={(e) =>
                                  setSelectedSubmissionIds((prev) =>
                                    e.target.checked ? [...prev, r.submission_id] : prev.filter((sid) => sid !== r.submission_id)
                                  )
                                }
                              />
                            </td>
                          )}
                          <td className={r.group_name ? 'px-4 py-3.5 max-w-md' : 'px-4 py-3'}>
                            {r.group_name ? (
                              <div className='space-y-1'>
                                <div className='font-semibold text-[#1e293b]'>
                                  {selectedTask?.title || r.group_name}
                                </div>
                                <div className='text-xs text-slate-600 flex flex-wrap items-center gap-1.5'>
                                  <span className='font-semibold text-slate-800'>{r.group_name}</span>
                                  {Array.isArray(r.group_members) && r.group_members.length > 0 && (
                                    <span
                                      className='px-1.5 py-0.5 rounded bg-slate-100 text-slate-700 font-medium'
                                      title={r.group_members.map((m) => `${m.full_name}${m.is_leader ? ' (Leader)' : ''}`).join(', ')}
                                    >
                                      Team ({r.group_members.length})
                                    </span>
                                  )}
                                  {r.submitted_by_name && <span>• Submitted by {r.submitted_by_name}</span>}
                                  {r.version_number && <span>• v{r.version_number}</span>}
                                  {r.college_name && <span>• {r.college_name}</span>}
                                </div>
                                {r.statement_title && (
                                  <div
                                    className='text-xs text-indigo-700 bg-indigo-50 border border-indigo-100 rounded-md px-2 py-0.5 truncate max-w-sm'
                                    title={r.statement_title}
                                  >
                                    Problem: <span className='font-medium'>{r.statement_title}</span>
                                  </div>
                                )}
                              </div>
                            ) : (
                              <>
                                <div className='font-semibold text-[#1e293b]'>
                                  {r.student_name || r.submitted_by_name || 'Participant'}
                                </div>
                                <div className='text-xs text-slate-500 flex flex-wrap items-center gap-1.5 mt-0.5'>
                                  {r.version_number && <span>• v{r.version_number}</span>}
                                  {r.college_name && <span>• {r.college_name}</span>}
                                  {r.statement_title && (
                                    <span className='px-1.5 py-0.2 rounded bg-indigo-50 text-indigo-700 font-medium truncate max-w-xs' title={r.statement_title}>
                                      {r.statement_title}
                                    </span>
                                  )}
                                </div>
                              </>
                            )}
                          </td>
                          <td className='px-4 py-3 space-y-1'>
                            {selectedTask?.task_type === 'quiz' ? (
                              <div className='flex flex-wrap items-center gap-1.5'>
                                <span className='px-2 py-0.5 rounded-full text-[11px] font-semibold bg-emerald-50 text-emerald-700 border border-emerald-200'>
                                  Completed
                                </span>
                              </div>
                            ) : (
                              <>
                                <div className='flex flex-wrap items-center gap-1.5'>
                                  <span
                                    className={`px-2 py-0.5 rounded-full text-[11px] font-semibold ${
                                      isFailed
                                        ? 'bg-red-50 text-red-700 border border-red-200'
                                        : isDone
                                          ? 'bg-emerald-50 text-emerald-700 border border-emerald-200'
                                          : 'bg-blue-50 text-blue-700 border border-blue-200'
                                    }`}
                                  >
                                    {isFailed ? 'Failed' : isDone ? 'Evaluated' : st === 'queued' || st === 'running' ? 'Running' : 'Not Evaluated'}
                                  </span>
                                  <span
                                    className={`px-2 py-0.5 rounded-full text-[11px] font-semibold ${
                                      r.is_published
                                        ? 'bg-emerald-50 text-emerald-700 border border-emerald-200'
                                        : 'bg-amber-50 text-amber-800 border border-amber-200'
                                    }`}
                                  >
                                    {r.is_published ? 'Published' : 'Not Published'}
                                  </span>
                                </div>
                                {r.failure_reason && (
                                  <p className='text-[11px] text-red-600 font-medium'>{r.failure_reason}</p>
                                )}
                              </>
                            )}
                          </td>
                          <td className='px-4 py-3 font-bold text-[#1e293b]'>
                            {r.final_score != null ? r.final_score : '—'}
                          </td>
                          <td className='px-4 py-3 text-right whitespace-nowrap space-x-2'>
                            {r.student_recheck_comment ? (
                              <button
                                type='button'
                                onClick={() => setCommentModal({ studentName: r.student_name || r.group_name || 'Student', comment: r.student_recheck_comment || '', at: r.student_recheck_at })}
                                className='inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs font-semibold border border-amber-300 bg-amber-50 text-amber-800 hover:bg-amber-100 cursor-pointer'
                              >
                                View Comment
                              </button>
                            ) : (
                              <span className='text-[11px] text-slate-400 mr-1'>No comments</span>
                            )}
                            <button
                              type='button'
                              onClick={() => {
                                if (selectedTask) {
                                  updateUrlParams({ tab: selectedTask.task_type || activeType, task: selectedTask.id, submission: r.submission_id });
                                }
                              }}
                              className='inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs font-semibold border border-indigo-200 bg-indigo-50/70 text-[#333D7C] hover:bg-indigo-100 cursor-pointer'
                            >
                              <Eye className='w-3.5 h-3.5' /> View Details
                            </button>
                            {r.submission_link && (
                              <a
                                href={r.submission_link}
                                target='_blank'
                                rel='noopener noreferrer'
                                className='inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs font-semibold border border-slate-200 bg-white text-slate-700 hover:bg-slate-50'
                              >
                                <ExternalLink className='w-3.5 h-3.5' /> Link
                              </a>
                            )}
                          </td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>
            <div className='flex items-center justify-between px-4 py-3 border-t border-slate-200 bg-slate-50/50 text-xs text-slate-600'>
              <span>Page {resPagination.page} of {resPagination.totalPages} ({resPagination.total} total)</span>
              <div className='flex items-center gap-1.5'>
                <button
                  disabled={resPagination.page <= 1}
                  onClick={() => { const next = resPage - 1; setResPage(next); if (selectedTask) loadResults(selectedTask, next, resFilter, resSearch, resSort); }}
                  className='p-1.5 rounded-md border border-slate-200 bg-white disabled:opacity-40 cursor-pointer'
                ><ChevronLeft className='w-4 h-4' /></button>
                <button
                  disabled={resPagination.page >= resPagination.totalPages}
                  onClick={() => { const next = resPage + 1; setResPage(next); if (selectedTask) loadResults(selectedTask, next, resFilter, resSearch, resSort); }}
                  className='p-1.5 rounded-md border border-slate-200 bg-white disabled:opacity-40 cursor-pointer'
                ><ChevronRight className='w-4 h-4' /></button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Create Draft Modal */}
      {createOpen && (
        <div className='fixed inset-0 z-50 bg-slate-900/40 flex items-center justify-center p-4'>
          <form onSubmit={handleCreateDraft} className='w-full max-w-lg rounded-xl bg-white border border-slate-200 p-6 space-y-4'>
            <h2 className='text-lg font-bold text-[#1e293b]'>Create {TASK_TABS.find((t) => t.id === activeType)?.label.slice(0, -1) || 'Batch Task'} (Draft)</h2>
            <div>
              <label className='block text-xs font-semibold text-slate-600 mb-1'>Title *</label>
              <input
                required
                value={formTitle}
                onChange={(e) => setFormTitle(e.target.value)}
                className='w-full px-3 py-2 text-sm rounded-lg border border-slate-200'
                placeholder='e.g. SQL Window Functions Sprint'
              />
            </div>
            <div>
              <label className='block text-xs font-semibold text-slate-600 mb-1'>Description</label>
              <textarea
                rows={3}
                value={formDesc}
                onChange={(e) => setFormDesc(e.target.value)}
                className='w-full px-3 py-2 text-sm rounded-lg border border-slate-200'
              />
            </div>
            <div className='grid grid-cols-2 gap-3'>
              {(activeType === 'project' || activeType === 'hackathon') && (
                <div>
                  <label className='block text-xs font-semibold text-slate-600 mb-1'>Participation</label>
                  <select value={formMode} onChange={(e) => setFormMode(e.target.value as 'individual' | 'group')} className='w-full px-3 py-2 text-sm rounded-lg border border-slate-200'>
                    <option value='group'>Group</option>
                    <option value='individual'>Individual</option>
                  </select>
                </div>
              )}
              {activeType !== 'quiz' && (
                <>
                  <div>
                    <label className='block text-xs font-semibold text-slate-600 mb-1'>Evaluation Mode</label>
                    <select value={formEvalMode} onChange={(e) => setFormEvalMode(e.target.value as 'auto' | 'manual' | 'hybrid')} className='w-full px-3 py-2 text-sm rounded-lg border border-slate-200'>
                      <option value='auto'>Auto (code_evaluator)</option>
                      <option value='hybrid'>Hybrid (Auto + Judge)</option>
                      <option value='manual'>Manual</option>
                    </select>
                  </div>
                  <div>
                    <label className='block text-xs font-semibold text-slate-600 mb-1'>code_evaluator</label>
                    <select value={formEvaluator} onChange={(e) => setFormEvaluator(e.target.value)} className='w-full px-3 py-2 text-sm rounded-lg border border-slate-200'>
                      <option value='sql'>SQL</option>
                      <option value='excel'>Excel</option>
                      <option value='javascript'>JavaScript</option>
                      <option value='python'>Python</option>
                      <option value='react'>React</option>
                      <option value='backend'>Backend</option>
                      <option value='fullstack'>Fullstack</option>
                      <option value='visual'>Visual</option>
                    </select>
                  </div>
                </>
              )}
            </div>
            <div className='grid grid-cols-2 gap-3'>
              {activeType === 'assignment' || activeType === 'project' ? (
                <div>
                  <label className='block text-xs font-semibold text-slate-600 mb-1'>Due At</label>
                  <input type='datetime-local' value={formDueAt} onChange={(e) => setFormDueAt(e.target.value)} className='w-full px-3 py-2 text-sm rounded-lg border border-slate-200' />
                </div>
              ) : null}
              {activeType === 'weekly_task' && (
                <div>
                  <label className='block text-xs font-semibold text-slate-600 mb-1'>Attempt Duration (mins)</label>
                  <input type='number' min={1} value={formDuration} onChange={(e) => setFormDuration(e.target.value)} className='w-full px-3 py-2 text-sm rounded-lg border border-slate-200' />
                </div>
              )}
              {activeType === 'hackathon' && (
                <>
                  <div>
                    <label className='block text-xs font-semibold text-slate-600 mb-1'>Start At *</label>
                    <input required type='datetime-local' value={formStartAt} onChange={(e) => setFormStartAt(e.target.value)} className='w-full px-3 py-2 text-sm rounded-lg border border-slate-200' />
                  </div>
                  <div>
                    <label className='block text-xs font-semibold text-slate-600 mb-1'>End At *</label>
                    <input required type='datetime-local' value={formEndAt} onChange={(e) => setFormEndAt(e.target.value)} className='w-full px-3 py-2 text-sm rounded-lg border border-slate-200' />
                  </div>
                </>
              )}
            </div>
            <div className='flex justify-end gap-2 pt-2'>
              <button type='button' onClick={() => setCreateOpen(false)} className='px-4 py-2 text-sm rounded-lg border border-slate-200 text-slate-700 cursor-pointer'>Cancel</button>
              <button type='submit' disabled={creating} className='px-4 py-2 text-sm font-semibold rounded-lg bg-[#333D7C] text-white disabled:opacity-50 cursor-pointer'>
                {creating ? 'Saving...' : 'Save as Draft'}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Submissions Quick-View Popup */}
      {subPopupTask && (
        <div className='fixed inset-0 z-50 bg-slate-900/50 backdrop-blur-xs flex items-center justify-center p-4'>
          <div className='w-full max-w-4xl max-h-[85vh] rounded-2xl bg-white border border-slate-200 shadow-2xl flex flex-col overflow-hidden'>
            <div className='px-5 py-4 border-b border-slate-200 bg-slate-50/70 flex items-center justify-between gap-3'>
              <div>
                <h2 className='text-base font-bold text-[#1e293b]'>
                  Submissions — {subPopupTask.task.title}
                </h2>
                <p className='text-xs text-slate-500'>
                  {subPopupTask.collegeName ? `College: ${subPopupTask.collegeName}` : ''}
                  {subPopupTask.gradYear ? ` • Batch ${subPopupTask.gradYear}` : ''}
                  {(subPopupTask.collegeName || subPopupTask.gradYear) ? ' • ' : ''}
                  {subPopupTask.task.participant_mode === 'group' ? 'Group submissions with submitter & team details' : 'Student submissions & links'}
                </p>
              </div>
              <button
                type='button'
                onClick={() => setSubPopupTask(null)}
                className='p-1.5 rounded-lg text-slate-400 hover:text-slate-700 hover:bg-slate-100 cursor-pointer'
              >
                <X className='w-4 h-4' />
              </button>
            </div>

            <div className='flex-1 overflow-y-auto p-5'>
              {subPopupLoading ? (
                <div className='flex items-center justify-center py-12 text-sm text-slate-500 gap-2'>
                  <Loader2 className='w-4 h-4 animate-spin' /> Loading submissions...
                </div>
              ) : subPopupRows.length === 0 ? (
                <div className='text-center py-12 text-sm text-slate-500'>No groups or submissions found.</div>
              ) : (
                <div className='space-y-3'>
                  {subPopupRows.map((row) => {
                    const isGroup = Boolean(row.group_name);
                    const captain = Array.isArray(row.group_members) ? row.group_members.find((m) => m.is_leader) : null;
                    const submitterName = row.submitted_by_name || row.student_name || '—';
                    const submitterEmail = row.submitted_by_email || row.student_email || '—';
                    const isTeamOpen = expandedTeamRowId === row.submission_id;
                    const isSubmitted = Boolean(
                      row.submitted_at ||
                      row.submission_link ||
                      (row.submission_status && row.submission_status !== 'pending' && row.submission_status !== 'not_started')
                    );

                    return (
                      <div key={row.submission_id} className='rounded-xl border border-slate-200 p-4 bg-white space-y-2.5'>
                        <div className='flex flex-wrap items-start justify-between gap-3'>
                          <div className='space-y-1'>
                            <div className='flex items-center gap-2 flex-wrap'>
                              <span className='font-bold text-sm text-[#1e293b]'>
                                {isGroup ? row.group_name : submitterName}
                              </span>
                              <span
                                className={`inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-semibold border ${
                                  isSubmitted
                                    ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                                    : 'bg-amber-50 text-amber-700 border-amber-200'
                                }`}
                              >
                                {isSubmitted ? 'Submitted' : 'Pending'}
                              </span>
                              {row.college_name && (
                                <span className='text-xs text-slate-500'>• {row.college_name}</span>
                              )}
                              {row.grad_year && (
                                <span className='text-xs text-slate-500'>• Batch {row.grad_year}</span>
                              )}
                              {isSubmitted && row.submitted_at && (
                                <span className='text-xs text-slate-400'>
                                  • Submitted {new Date(row.submitted_at).toLocaleString()}
                                </span>
                              )}
                            </div>

                            {isGroup ? (
                              <div className='text-xs text-slate-600 space-y-0.5'>
                                <div>
                                  Captain: <strong className='text-slate-800'>{captain?.full_name || '—'}</strong>
                                  {isSubmitted && (
                                    <>
                                      {' • '}
                                      Submitted by: <strong className='text-slate-800'>{submitterName}</strong>
                                    </>
                                  )}
                                </div>
                                {isSubmitted && (
                                  <div>
                                    Submitter Email: <span className='font-mono text-slate-700'>{submitterEmail}</span>
                                  </div>
                                )}
                              </div>
                            ) : (
                              <div className='text-xs text-slate-600'>
                                Email: <span className='font-mono text-slate-700'>{submitterEmail}</span>
                              </div>
                            )}
                          </div>

                          <div className='flex items-center gap-2 shrink-0'>
                            {isGroup && Array.isArray(row.group_members) && row.group_members.length > 0 && (
                              <button
                                type='button'
                                onClick={() => setExpandedTeamRowId(isTeamOpen ? null : row.submission_id)}
                                className='inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs font-semibold border border-slate-200 bg-slate-50 text-slate-700 hover:bg-slate-100 cursor-pointer'
                              >
                                <Users className='w-3.5 h-3.5' />
                                {isTeamOpen ? 'Hide Team' : `Team (${row.group_members.length})`}
                              </button>
                            )}
                            {isSubmitted && (
                              row.submission_link ? (
                                <a
                                  href={row.submission_link}
                                  target='_blank'
                                  rel='noopener noreferrer'
                                  className='inline-flex items-center gap-1 px-3 py-1.5 rounded-lg text-xs font-semibold bg-[#333D7C] text-white hover:bg-[#283063]'
                                >
                                  <ExternalLink className='w-3.5 h-3.5' /> Open Link
                                </a>
                              ) : (
                                <span className='text-xs text-slate-400 italic'>No link</span>
                              )
                            )}
                          </div>
                        </div>

                        {isTeamOpen && Array.isArray(row.group_members) && (
                          <div className='pt-2 border-t border-slate-100 flex flex-wrap gap-2'>
                            {row.group_members.map((m) => (
                              <span
                                key={m.id}
                                className='inline-flex items-center gap-1 px-2.5 py-1 rounded-md text-xs bg-slate-50 border border-slate-200 text-slate-700'
                              >
                                <span>{m.full_name}</span>
                                {m.is_leader && (
                                  <span className='px-1 rounded bg-indigo-50 text-indigo-700 text-[10px] font-semibold'>Captain</span>
                                )}
                              </span>
                            ))}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>

            {!subPopupLoading && subPopupRows.length > 0 && (
              <div className='px-5 py-3 border-t border-slate-200 bg-slate-50/70 flex items-center justify-between text-xs text-slate-500'>
                <span>
                  Page {subPopupPagination.page} of {subPopupPagination.totalPages} ({subPopupPagination.total} total)
                </span>
                <div className='flex items-center gap-2'>
                  <button
                    type='button'
                    disabled={subPopupPagination.page <= 1}
                    onClick={() => handleOpenSubmissionsPopup(subPopupTask.task, subPopupTask.collegeId, subPopupTask.collegeName, subPopupTask.gradYear, subPopupPagination.page - 1)}
                    className='p-1.5 rounded-lg border border-slate-200 bg-white hover:bg-slate-50 disabled:opacity-40 cursor-pointer disabled:cursor-not-allowed'
                  >
                    <ChevronLeft className='w-4 h-4' />
                  </button>
                  <button
                    type='button'
                    disabled={subPopupPagination.page >= subPopupPagination.totalPages}
                    onClick={() => handleOpenSubmissionsPopup(subPopupTask.task, subPopupTask.collegeId, subPopupTask.collegeName, subPopupTask.gradYear, subPopupPagination.page + 1)}
                    className='p-1.5 rounded-lg border border-slate-200 bg-white hover:bg-slate-50 disabled:opacity-40 cursor-pointer disabled:cursor-not-allowed'
                  >
                    <ChevronRight className='w-4 h-4' />
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      {commentModal && (
        <div className='fixed inset-0 z-50 bg-slate-900/50 backdrop-blur-xs flex items-center justify-center p-4'>
          <div className='w-full max-w-md rounded-2xl bg-white border border-slate-200 shadow-2xl p-5 space-y-3'>
            <div className='flex items-center justify-between'>
              <h3 className='text-sm font-bold text-slate-900'>Student Re-check Comment — {commentModal.studentName}</h3>
              <button
                type='button'
                onClick={() => setCommentModal(null)}
                className='p-1 rounded-lg text-slate-400 hover:text-slate-700 hover:bg-slate-100 cursor-pointer'
              >
                <X className='w-4 h-4' />
              </button>
            </div>
            <div className='rounded-xl bg-amber-50 border border-amber-200 p-3.5 text-xs text-slate-800 whitespace-pre-wrap'>
              {commentModal.comment}
            </div>
            {commentModal.at && (
              <p className='text-[11px] text-slate-400'>
                Submitted: {new Date(commentModal.at).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' })}
              </p>
            )}
            <div className='flex justify-end'>
              <button
                type='button'
                onClick={() => setCommentModal(null)}
                className='px-4 py-1.5 rounded-lg text-xs font-semibold bg-slate-900 text-white hover:bg-slate-800 cursor-pointer'
              >
                Close
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

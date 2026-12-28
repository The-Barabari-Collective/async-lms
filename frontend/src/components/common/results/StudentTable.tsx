import { useState, useEffect, useMemo, useRef, Fragment } from 'react';
import { Search, ChevronLeft, ChevronRight, Square, Eye, ExternalLink, Filter, ArrowUpDown, ArrowUp, ArrowDown, XCircle } from 'lucide-react';
import { Link, useLocation, useSearchParams } from 'react-router';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import { getEffectiveScore } from '@/utils/scoreUtils';
import apiClient from '@/services/api';

type Result = {
  submission_id?: string;
  id?: string;
  student_name: string;
  marks: number;
  feedback: string | Record<string, any> | null;
  submission_link?: string;
  submission_file_url?: string;
  status?: string;
  is_published?: boolean;
  published_at?: string | null;
  has_resubmission?: boolean;
  facilitator_comment?: string | null;
  student_recheck_status?: string | null;
  student_recheck_comment?: string | null;
  student_recheck_at?: string | null;
  student_email?: string | null;
  evaluated_at?: string | null;
  created_at?: string | null;
  review_reasons?: string[];
  escalated_to_lead?: boolean;
  integrity_decision?: string | null;
  submission_updated_at?: string | null;
};

type Props = {
  results: Result[];
  evaluation?: any;
  assignmentId?: string;
  onRefresh?: () => void;
};




const StudentTable = ({ results, evaluation, assignmentId, onRefresh }: Props) => {
  const location = useLocation();
  const [searchParams, setSearchParams] = useSearchParams();
  const basePath = location.pathname.includes('/facilitator/') ? '/dashboard/facilitator' : '/dashboard/admin';
  const storageKey = `student_table_state_${assignmentId || evaluation?.assignment_id || location.pathname}`;
  const [savedTableState] = useState<Record<string, any>>(() => {
    try {
      const raw = sessionStorage.getItem(storageKey);
      return raw ? JSON.parse(raw) : {};
    } catch {
      return {};
    }
  });

  const [selectedSubmissions, setSelectedSubmissions] = useState<string[]>([]);
  const [bulkEvaluatorType, setBulkEvaluatorType] = useState<string>('');
  const [bulkReEvaluating, setBulkReEvaluating] = useState(false);
  const [bulkPublishing, setBulkPublishing] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [searchQuery, setSearchQuery] = useState<string>(savedTableState.searchQuery || '');
  const [sortOrder, setSortOrder] = useState<'alpha' | 'score_desc' | 'score_asc' | 'oldest_pending'>(
    ['score_desc', 'score_asc', 'oldest_pending'].includes(savedTableState.sortOrder)
      ? savedTableState.sortOrder
      : 'alpha'
  );
  const [statusFilter, setStatusFilter] = useState<'all' | 'needs_review' | 'evaluated' | 'not_evaluated' | 'failed' | 'published' | 'not_published' | 'updated' | 'recheck'>(
    ['needs_review', 'evaluated', 'not_evaluated', 'failed', 'published', 'not_published', 'updated', 'recheck'].includes(savedTableState.statusFilter)
      ? savedTableState.statusFilter
      : 'all'
  );
  const [commentModal, setCommentModal] = useState<{ studentName: string; comment: string; at?: string | null } | null>(null);
  const [failureReasonFilter, setFailureReasonFilter] = useState<string>(savedTableState.failureReasonFilter || 'all');

  const pageParam = Number(searchParams.get('page'));
  const sizeParam = searchParams.get('size');
  const [currentPage, setCurrentPage] = useState<number>(
    pageParam > 0 ? pageParam : (Number(savedTableState.currentPage) > 0 ? Number(savedTableState.currentPage) : 1)
  );
  const [pageSize, setPageSize] = useState<number>(() => {
    if (sizeParam === 'all' || sizeParam === '-1') return -1;
    const n = Number(sizeParam);
    if (n === 10 || n === 20 || n === 50) return n;
    const savedSize = Number(savedTableState.pageSize);
    if (savedSize === -1 || savedSize === 10 || savedSize === 20 || savedSize === 50) return savedSize;
    return 20; // Default 20 submissions per page for facilitators
  });

  useEffect(() => {
    try {
      sessionStorage.setItem(
        storageKey,
        JSON.stringify({ searchQuery, sortOrder, statusFilter, failureReasonFilter, currentPage, pageSize })
      );
    } catch {
      // ignore storage quota errors
    }
  }, [storageKey, searchQuery, sortOrder, statusFilter, failureReasonFilter, currentPage, pageSize]);

  const getFailureReason = (item: any): string => {
    if (typeof item.feedback === 'string' && item.feedback.trim()) {
      return item.feedback;
    }
    if (item.feedback && typeof item.feedback === 'object') {
      return item.feedback.summary || item.feedback.error || item.feedback.message || item.feedback.issues?.[0] || JSON.stringify(item.feedback);
    }
    return item.error_message || item.error || '';
  };

  const isRowFailed = (item: any): boolean => {
    if (item.status === 'pending' || item.status === 'evaluating' || item.status === 'running') return false;
    if (item.status === 'failed') return true;
    const reason = (getFailureReason(item) || '').toLowerCase();
    return Boolean(
      (item.marks === 0 || item.marks === null || item.marks === undefined) &&
      (
        reason.includes('private or restricted') ||
        reason.includes('permission denied') ||
        reason.includes('access denied') ||
        reason.includes('evaluation failed') ||
        reason.includes('anyone with the link') ||
        reason.includes('returned an html web page instead of')
      )
    );
  };

  const isRowEvaluating = (item: any) => {
    if (isRowFailed(item)) return false;
    const rowId = item.submission_id || item.id;
    if (bulkReEvaluating && selectedSubmissions.includes(rowId)) return true;
    return Boolean(
      (item.status === 'pending' || item.status === 'evaluating' || item.status === 'running') && item.id
    );
  };

  const isRowUnevaluated = (item: any) => {
    if (isRowFailed(item)) return false;
    return Boolean(
      item.status === 'not_evaluated' ||
      item.status === 'not_started' ||
      item.status === 'unevaluated' ||
      item.status === 'cancelled' ||
      item.status === 'stopped' ||
      (!item.id && (item.status === 'pending' || !item.status))
    );
  };



  const getConciseFailureBadge = (item: any): string => {
    const reason = (getFailureReason(item) || '').toLowerCase();
    const isInternalException = reason.includes('exception') || reason.includes('cannot access local variable') || reason.includes('inspection failed');
    if (!isInternalException && (
      reason.includes('permission') ||
      reason.includes('access denied') ||
      reason.includes('access restricted') ||
      reason.includes('unauthorized') ||
      reason.includes('forbidden') ||
      reason.includes('private') ||
      reason.includes('restricted') ||
      reason.includes('anyone with the link')
    )) {
      return 'Permission Denied';
    }
    if (reason.includes('google drive') || reason.includes('drive.google') || reason.includes('download')) {
      return 'Drive Link Restricted';
    }
    if (reason.includes('timeout') || reason.includes('timed out')) {
      return 'Evaluation Timeout';
    }
    if (/\binvalid format\b|\bunsupported format\b|\bfile format\b|\bwrong format\b|\bformat error\b/.test(reason) || reason.includes('unsupported') || reason.includes('extension') || reason.includes('xlsx') || reason.includes('host') || reason.includes('source') || reason.includes('invalid url')) {
      return 'Invalid Format';
    }
    if (reason.includes('empty') || reason.includes('not found') || reason.includes('404')) {
      return 'File Not Found';
    }
    if (reason.includes('interrupted') || reason.includes('stalled') || reason.includes('worker') || reason.includes('retry evaluation') || reason.includes('re-evaluate') || reason.includes('not queued')) {
      return 'Worker Interrupted';
    }
    if (reason.includes('syntax') || reason.includes('corrupt') || reason.includes('parse')) {
      return 'Syntax / Parse Error';
    }
    return 'Other Error';
  };

  // Keep refs to latest values so setInterval callbacks are never stale
  const onRefreshRef = useRef(onRefresh);
  const resultsRef = useRef(results);
  useEffect(() => { onRefreshRef.current = onRefresh; }, [onRefresh]);
  useEffect(() => { resultsRef.current = results; }, [results]);

  const hasPending = results.some((r) => isRowEvaluating(r));
  const hasActiveEvaluation = hasPending || bulkReEvaluating;

  // Poll for updates whenever any row is pending or bulk evaluation is active
  useEffect(() => {
    if (!evaluation?.id || (!hasPending && !hasActiveEvaluation)) return;

    let retries = 0;
    const MAX_RETRIES = 120; // ~5 minutes at 2.5s interval
    let lastCompletedCount = resultsRef.current.filter(
      (r) => (r.status === 'completed' || r.status === 'failed') && r.id
    ).length;

    let isSyncing = false;
    const interval = setInterval(async () => {
      const isStillPending = resultsRef.current.some((r) => isRowEvaluating(r)) || bulkReEvaluating;
      if (!isStillPending || retries >= MAX_RETRIES) {
        clearInterval(interval);
        return;
      }
      if (isSyncing) return; // Prevent concurrent in-flight sync requests from piling up
      isSyncing = true;
      retries++;
      try {
        const { data } = await apiClient.get(`/evaluations/sync/${evaluation.id}`, {
          params: { _t: Date.now() },
        });
        const newCount = data?.progress?.completed ?? 0;
        const isFinished = data?.progress?.isFinished ?? false;

        if (isFinished) {
          clearInterval(interval);
          onRefreshRef.current?.();
          return;
        }

        // Refresh when a new job completed, or periodically every 4 polls (~12s) as a safety net
        if (newCount > lastCompletedCount || retries % 4 === 0) {
          lastCompletedCount = newCount;
          onRefreshRef.current?.();
        }
      } catch (err) {
        console.error('Failed to sync evaluation status:', err);
      } finally {
        isSyncing = false;
      }
    }, 3000);

    return () => clearInterval(interval);
  }, [evaluation?.id, hasPending, hasActiveEvaluation, bulkReEvaluating]);

  const statusCounts = useMemo(() => {
    let evaluated = 0;
    let not_evaluated = 0;
    let failed = 0;
    let published = 0;
    let not_published = 0;
    let updated = 0;
    let recheck = 0;
    let needs_review = 0;
    for (const r of results) {
      if (r.has_resubmission) updated++;
      if (r.student_recheck_status === 'requested') recheck++;
      if ((Array.isArray(r.review_reasons) && r.review_reasons.length > 0) || r.escalated_to_lead) needs_review++;
      if (isRowFailed(r)) {
        failed++;
        if (r.is_published) published++;
        else not_published++;
      } else if (isRowUnevaluated(r)) {
        not_evaluated++;
      } else if (r.status === 'completed' || r.status === 'evaluated' || (!isRowEvaluating(r) && r.status !== 'cancelled' && r.status !== 'stopped')) {
        evaluated++;
        if (r.is_published) published++;
        else not_published++;
      }
    }
    return {
      all: results.length,
      evaluated,
      not_evaluated,
      failed,
      published,
      not_published,
      updated,
      recheck,
      needs_review,
    };
  }, [results]);

  const failureReasonCounts = useMemo(() => {
    const counts: Record<string, number> = {};
    for (const r of results) {
      if (isRowFailed(r)) {
        const badge = getConciseFailureBadge(r);
        counts[badge] = (counts[badge] || 0) + 1;
      }
    }
    return counts;
  }, [results]);

  const availableFailureTypes = useMemo(() => {
    const totalFailed = statusCounts.failed;
    const entries = Object.entries(failureReasonCounts)
      .filter(([_, count]) => count > 0)
      .map(([label, count]) => ({
        id: label,
        label,
        count,
      }))
      .sort((a, b) => b.count - a.count);

    return [
      { id: 'all', label: 'All Failed', count: totalFailed },
      ...entries,
    ];
  }, [failureReasonCounts, statusCounts.failed]);

  const filteredResults = useMemo(() => {
    const q = searchQuery.toLowerCase().trim();
    let list = results;

    if (q) {
      list = list.filter((r) => {
        const name = (r.student_name || '').toLowerCase();
        const feedback = (typeof r.feedback === 'string' ? r.feedback : r.feedback ? JSON.stringify(r.feedback) : '').toLowerCase();
        return name.includes(q) || feedback.includes(q);
      });
    }

    if (statusFilter === 'evaluated') {
      list = list.filter((r) => !isRowFailed(r) && !isRowUnevaluated(r) && !isRowEvaluating(r) && r.status !== 'cancelled' && r.status !== 'stopped');
    } else if (statusFilter === 'not_evaluated') {
      list = list.filter((r) => isRowUnevaluated(r) && !isRowFailed(r));
    } else if (statusFilter === 'published') {
      list = list.filter((r) => (r.status === 'completed' || r.status === 'failed') && Boolean(r.is_published));
    } else if (statusFilter === 'not_published') {
      list = list.filter((r) => (r.status === 'completed' || r.status === 'failed') && !r.is_published);
    } else if (statusFilter === 'updated') {
      list = list.filter((r) => Boolean(r.has_resubmission));
    } else if (statusFilter === 'recheck') {
      list = list.filter((r) => r.student_recheck_status === 'requested');
    } else if (statusFilter === 'needs_review') {
      list = list.filter((r) => (Array.isArray(r.review_reasons) && r.review_reasons.length > 0) || Boolean(r.escalated_to_lead));
    } else if (statusFilter === 'failed') {
      list = list.filter((r) => {
        if (!isRowFailed(r)) return false;
        if (failureReasonFilter !== 'all') {
          return getConciseFailureBadge(r).toLowerCase() === failureReasonFilter.toLowerCase();
        }
        return true;
      });
    }

    return [...list].sort((a, b) => {
      if (sortOrder === 'oldest_pending') {
        const tA = new Date(a.submission_updated_at || a.evaluated_at || a.created_at || 0).getTime();
        const tB = new Date(b.submission_updated_at || b.evaluated_at || b.created_at || 0).getTime();
        if (tA !== tB) return tA - tB;
      }
      if (sortOrder === 'score_desc' || sortOrder === 'score_asc') {
        const isAUnscored = isRowEvaluating(a) || isRowUnevaluated(a) || isRowFailed(a);
        const isBUnscored = isRowEvaluating(b) || isRowUnevaluated(b) || isRowFailed(b);
        const rawScoreA = isAUnscored ? -1 : getEffectiveScore(a);
        const rawScoreB = isBUnscored ? -1 : getEffectiveScore(b);
        const scoreA = rawScoreA != null ? rawScoreA : -1;
        const scoreB = rawScoreB != null ? rawScoreB : -1;
        if (scoreA !== scoreB) {
          if (sortOrder === 'score_desc') {
            return scoreB - scoreA;
          } else {
            if (scoreA === -1) return 1;
            if (scoreB === -1) return -1;
            return scoreA - scoreB;
          }
        }
      }
      const nameA = (a.student_name || '').trim();
      const nameB = (b.student_name || '').trim();
      const cmp = nameA.localeCompare(nameB, undefined, { sensitivity: 'base' });
      if (cmp !== 0) return cmp;
      return String(a.submission_id || a.id || '').localeCompare(String(b.submission_id || b.id || ''));
    });
  }, [results, searchQuery, statusFilter, failureReasonFilter, sortOrder]);

  const totalPages = useMemo(() => {
    if (pageSize === -1) return 1;
    return Math.max(1, Math.ceil(filteredResults.length / pageSize));
  }, [filteredResults.length, pageSize]);

  useEffect(() => {
    if (results.length > 0 && currentPage > totalPages) {
      setCurrentPage(totalPages);
    }
  }, [results.length, totalPages, currentPage]);

  const paginatedResults = useMemo(() => {
    if (pageSize === -1) return filteredResults;
    const start = (currentPage - 1) * pageSize;
    return filteredResults.slice(start, start + pageSize);
  }, [filteredResults, currentPage, pageSize]);

  const handlePageChange = (p: number) => {
    const clamped = Math.max(1, Math.min(totalPages, p));
    setCurrentPage(clamped);
    setSearchParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        if (clamped > 1) {
          next.set('page', String(clamped));
        } else {
          next.delete('page');
        }
        return next;
      },
      { replace: true }
    );
  };

  const handlePageSizeChange = (s: number) => {
    setPageSize(s);
    setCurrentPage(1);
    setSearchParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        next.delete('page');
        if (s === -1) {
          next.set('size', 'all');
        } else if (s !== 20) {
          next.set('size', String(s));
        } else {
          next.delete('size'); // Default 20 keeps URL clean
        }
        return next;
      },
      { replace: true }
    );
  };

  const isInitialFilterMount = useRef(true);
  useEffect(() => {
    if (isInitialFilterMount.current) {
      isInitialFilterMount.current = false;
      return;
    }
    setCurrentPage(1);
    if (searchParams.get('page')) {
      setSearchParams(
        (prev) => {
          const next = new URLSearchParams(prev);
          next.delete('page');
          return next;
        },
        { replace: true }
      );
    }
  }, [searchQuery, statusFilter, failureReasonFilter, sortOrder]);

  const showingStart = filteredResults.length === 0 ? 0 : pageSize === -1 ? 1 : (currentPage - 1) * pageSize + 1;
  const showingEnd = pageSize === -1 ? filteredResults.length : Math.min(currentPage * pageSize, filteredResults.length);

  const handleBulkReevaluate = async () => {
    if (!onRefresh || selectedSubmissions.length === 0) return;
    // When bulkEvaluatorType is empty ("Auto"), send undefined so backend resolves
    // from assignment's true configured evaluator_type, rather than reusing a stale record!
    const type = bulkEvaluatorType || undefined;

    try {
      setBulkReEvaluating(true);
      await apiClient.post('/evaluations/re-evaluate', {
        evaluationId: evaluation?.id,
        assignmentId: assignmentId,
        submissionIds: selectedSubmissions,
        evaluatorType: type
      });
      setSelectedSubmissions([]); // Clear selection on success
      await onRefresh();
    } catch (err: any) {
      alert("Failed to bulk re-evaluate: " + (err.response?.data?.message || err.message));
    } finally {
      setBulkReEvaluating(false);
    }
  };

  const selectedPublishableResultIds = useMemo(() => {
    return results
      .filter((r) => selectedSubmissions.includes(r.submission_id || r.id || '') && (r.status === 'completed' || r.status === 'failed') && r.id)
      .map((r) => r.id as string);
  }, [results, selectedSubmissions]);

  const handleBulkPublish = async (publish: boolean) => {
    if (selectedPublishableResultIds.length === 0) return;
    try {
      setBulkPublishing(true);
      await apiClient.post('/evaluations/publish', {
        resultIds: selectedPublishableResultIds,
        publish,
      });
      setSelectedSubmissions([]);
      await onRefresh?.();
    } catch (err: any) {
      alert(`Failed to ${publish ? 'publish' : 'unpublish'} results: ` + (err.response?.data?.message || err.message));
    } finally {
      setBulkPublishing(false);
    }
  };

  const handleStopEvaluation = async () => {
    if (!evaluation?.id && !assignmentId) return;
    if (!window.confirm('Are you sure you want to stop the ongoing evaluation?')) return;

    try {
      setStopping(true);
      await apiClient.post('/evaluations/stop', {
        evaluationId: evaluation?.id,
        assignmentId: assignmentId
      });
      onRefresh?.();
    } catch (err: any) {
      alert("Failed to stop evaluation: " + (err.response?.data?.message || err.message));
    } finally {
      setStopping(false);
    }
  };

  const handleSelectAll = (e: React.ChangeEvent<HTMLInputElement>) => {
    if (e.target.checked) {
      setSelectedSubmissions(filteredResults.map(r => r.submission_id || r.id || '').filter(Boolean));
    } else {
      setSelectedSubmissions([]);
    }
  };

  const handleSelect = (id: string) => {
    setSelectedSubmissions(prev => 
      prev.includes(id) ? prev.filter(sId => sId !== id) : [...prev, id]
    );
  };

  const allSelectedAreUnevaluated =
    selectedSubmissions.length > 0 &&
    selectedSubmissions.every((id) => {
      const item = results.find((r) => (r.submission_id || r.id || '') === id);
      return item && isRowUnevaluated(item);
    });

  return (
    <div className="mt-4 sm:mt-6 border border-slate-200 bg-white rounded-2xl overflow-hidden shadow-xs min-w-0">
      <div className="p-3.5 sm:p-4 border-b border-slate-100 bg-slate-50/50 space-y-3">
        {/* Top Tier: Title, Search, and Action Controls */}
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
          <div className="flex flex-col sm:flex-row sm:items-center gap-2.5 sm:gap-3 flex-1 min-w-0">
            <h2 className="font-bold text-xs sm:text-sm text-slate-900 shrink-0">Student Results</h2>
            <div className="relative w-full sm:w-72">
              <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-slate-400" />
              <input
                type="text"
                placeholder="Search student or feedback..."
                className="w-full pl-9 pr-3 py-1.5 text-xs sm:text-sm bg-white border border-slate-200 rounded-xl focus:outline-none focus:ring-2 focus:ring-blue-100 focus:border-blue-400 min-h-[36px]"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
              />
            </div>

            <div className="relative shrink-0 flex items-center gap-2">
              <select
                value={sortOrder}
                onChange={(e) => setSortOrder(e.target.value as 'alpha' | 'score_desc' | 'score_asc' | 'oldest_pending')}
                className="w-full sm:w-auto text-xs sm:text-sm font-medium border border-slate-200 bg-white rounded-xl px-3 py-1.5 text-slate-700 min-h-[36px] focus:outline-none focus:ring-2 focus:ring-blue-100 cursor-pointer shadow-2xs"
                aria-label="Sort student results"
              >
                <option value="alpha">Sort: Name (A → Z)</option>
                <option value="oldest_pending">Sort: Oldest First (Queue)</option>
                <option value="score_desc">Sort: Score (Highest first)</option>
                <option value="score_asc">Sort: Score (Lowest first)</option>
              </select>
              <button
                type="button"
                onClick={() => {
                  const esc = (v: unknown) => `"${String(v ?? '').replace(/"/g, '""')}"`;
                  const header = ['Student Name', 'Email', 'Status', 'Score', 'Review Reasons', 'Published'].map(esc).join(',');
                  const rowsCsv = filteredResults.map((r) => [
                    r.student_name || '',
                    r.student_email || '',
                    r.status || '',
                    getEffectiveScore(r) ?? '',
                    (r.review_reasons || []).join('; '),
                    r.is_published ? 'Yes' : 'No',
                  ].map(esc).join(','));
                  const blob = new Blob([[header, ...rowsCsv].join('\n')], { type: 'text/csv;charset=utf-8;' });
                  const url = URL.createObjectURL(blob);
                  const a = document.createElement('a');
                  a.href = url;
                  a.download = `${(evaluation?.assignment_name || 'evaluation-results').replace(/[^a-z0-9-_]+/gi, '_')}.csv`;
                  a.click();
                  URL.revokeObjectURL(url);
                }}
                className="text-xs sm:text-sm font-medium px-3 py-1.5 bg-white text-slate-700 border border-slate-200 rounded-xl hover:bg-slate-50 min-h-[36px] whitespace-nowrap cursor-pointer"
                title="Export visible rows to CSV"
              >
                Export CSV
              </button>
            </div>
          </div>

          {evaluation && (
            <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2 w-full sm:w-auto shrink-0">
              <select
                value={bulkEvaluatorType}
                onChange={(e) => setBulkEvaluatorType(e.target.value)}
                className="text-xs sm:text-sm border border-slate-200 bg-white rounded-xl px-3 py-1.5 text-slate-700 min-h-[36px] focus:outline-none focus:ring-2 focus:ring-blue-100 cursor-pointer"
              >
                <option value="">Auto (based on {evaluation?.is_project || evaluation?.project_id ? 'project' : 'assignment'})</option>
                <option value="REACT">React</option>
                <option value="JS">JavaScript</option>
                <option value="VISUAL">Visual</option>
                <option value="backend">Backend (Node)</option>
                <option value="python">Python</option>
                <option value="fullstack">Fullstack</option>
                <option value="EXCEL">Excel</option>
                <option value="SQL">SQL</option>
                <option value="POWERBI">Power BI</option>
              </select>
              <button 
                className="text-xs sm:text-sm font-semibold px-4 py-1.5 bg-blue-600 text-white rounded-xl hover:bg-blue-700 disabled:opacity-50 min-h-[36px] transition shadow-xs flex items-center justify-center whitespace-nowrap cursor-pointer"
                onClick={handleBulkReevaluate}
                disabled={bulkReEvaluating || bulkPublishing || stopping || selectedSubmissions.length === 0}
              >
                {bulkReEvaluating ? 'Evaluating...' : (evaluation?.id && !allSelectedAreUnevaluated ? 'Re-evaluate Selected' : 'Evaluate Selected')}
              </button>
              <button
                className="text-xs sm:text-sm font-semibold px-3.5 py-1.5 bg-emerald-600 text-white rounded-xl hover:bg-emerald-700 disabled:opacity-50 min-h-[36px] transition shadow-xs flex items-center justify-center whitespace-nowrap cursor-pointer"
                onClick={() => handleBulkPublish(true)}
                disabled={bulkPublishing || bulkReEvaluating || selectedPublishableResultIds.length === 0}
                title="Make selected evaluated scores & feedback visible to students"
              >
                {bulkPublishing ? 'Updating...' : 'Publish Selected'}
              </button>
              <button
                className="text-xs sm:text-sm font-medium px-3 py-1.5 bg-white text-slate-700 border border-slate-200 rounded-xl hover:bg-slate-50 disabled:opacity-50 min-h-[36px] transition flex items-center justify-center whitespace-nowrap cursor-pointer"
                onClick={() => handleBulkPublish(false)}
                disabled={bulkPublishing || bulkReEvaluating || selectedPublishableResultIds.length === 0}
                title="Hide selected results from students"
              >
                Unpublish
              </button>
              {hasActiveEvaluation && (
                <button 
                  className="text-xs sm:text-sm px-3.5 py-1.5 bg-red-600 text-white rounded-xl hover:bg-red-700 disabled:opacity-50 flex items-center justify-center gap-1.5 transition-colors font-medium shadow-sm min-h-[36px] whitespace-nowrap cursor-pointer"
                  onClick={handleStopEvaluation}
                  disabled={stopping}
                  title="Stop ongoing evaluations"
                >
                  <Square size={13} className="fill-current" />
                  {stopping ? 'Stopping...' : 'Stop Evaluation'}
                </button>
              )}
            </div>
          )}
        </div>

        {/* Bottom Tier: Status Filter Tabs & Failure Breakdown Sub-Filters */}
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 pt-0.5 flex-wrap">
          {/* Status Filter Tabs */}
          <div className="flex items-center gap-1.5 flex-wrap">
            {[
              { id: 'all', label: 'All', count: statusCounts.all },
              { id: 'needs_review', label: 'Needs Review', count: statusCounts.needs_review, activeColor: 'bg-rose-600 text-white border-rose-600' },
              { id: 'evaluated', label: 'Evaluated', count: statusCounts.evaluated, activeColor: 'bg-emerald-600 text-white border-emerald-600' },
              { id: 'not_evaluated', label: 'Not evaluated', count: statusCounts.not_evaluated, activeColor: 'bg-orange-600 text-white border-orange-600' },
              { id: 'published', label: 'Published', count: statusCounts.published, activeColor: 'bg-teal-600 text-white border-teal-600' },
              { id: 'not_published', label: 'Not Published', count: statusCounts.not_published, activeColor: 'bg-amber-600 text-white border-amber-600' },
              { id: 'updated', label: 'Updated Submissions', count: statusCounts.updated, activeColor: 'bg-blue-600 text-white border-blue-600' },
          { id: 'recheck', label: 'Re-check Requested', count: statusCounts.recheck, activeColor: 'bg-amber-600 text-white border-amber-600' },
              { id: 'failed', label: 'Failed', count: statusCounts.failed, activeColor: 'bg-red-600 text-white border-red-600' },
            ].map((tab) => {
              const isActive = statusFilter === tab.id;
              return (
                <button
                  key={tab.id}
                  onClick={() => {
                    setStatusFilter(tab.id as any);
                    setFailureReasonFilter('all');
                    setCurrentPage(1);
                  }}
                  className={cn(
                    'px-3 py-1.5 text-xs font-semibold rounded-xl border transition whitespace-nowrap flex items-center gap-1.5 min-h-[34px] cursor-pointer shrink-0',
                    isActive
                      ? (tab.activeColor || 'bg-slate-900 text-white border-slate-900 shadow-2xs')
                      : 'bg-white text-slate-600 border-slate-200 hover:bg-slate-100 hover:text-slate-900 shadow-2xs',
                  )}
                >
                  <span>{tab.label}</span>
                  <span
                    className={cn(
                      'text-[10px] px-1.5 py-0.2 rounded-full font-bold',
                      isActive ? 'bg-white/25 text-white' : 'bg-slate-100 text-slate-600',
                    )}
                  >
                    {tab.count}
                  </span>
                </button>
              );
            })}
          </div>

          {/* Dynamic Failure Reason Sub-Filter Bar (visible when Failed tab is active and failure types exist) */}
          {statusFilter === 'failed' && availableFailureTypes.length > 1 && (
            <div className="flex items-center gap-2 flex-wrap bg-red-50/80 border border-red-200/90 rounded-xl px-3 py-1.5 shadow-2xs animate-in fade-in duration-200">
              <span className="text-xs font-bold text-red-900 flex items-center gap-1.5 shrink-0">
                <Filter className="w-3.5 h-3.5 text-red-600" />
                Filter by Failure:
              </span>
              <div className="flex items-center gap-1.5 flex-wrap">
                {availableFailureTypes.map((type) => {
                  const isSelected = failureReasonFilter.toLowerCase() === type.id.toLowerCase();
                  return (
                    <button
                      key={type.id}
                      onClick={() => {
                        setFailureReasonFilter(type.id);
                        setCurrentPage(1);
                      }}
                      className={cn(
                        'px-2.5 py-1 text-xs font-medium rounded-lg border transition whitespace-nowrap flex items-center gap-1.5 cursor-pointer shrink-0',
                        isSelected
                          ? 'bg-red-600 text-white border-red-600 font-semibold shadow-2xs'
                          : 'bg-white text-slate-700 border-red-200/80 hover:bg-red-100/70 hover:text-red-900 shadow-2xs'
                      )}
                    >
                      <span>{type.label}</span>
                      <span
                        className={cn(
                          'text-[10px] px-1.5 py-0.2 rounded-full font-bold',
                          isSelected ? 'bg-white/25 text-white' : 'bg-red-100 text-red-700'
                        )}
                      >
                        {type.count}
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>
          )}
        </div>
      </div>

      {/* Mobile Card View (< md) */}
      <div className="md:hidden divide-y divide-slate-100">
        {results.length === 0 ? (
          <div className="p-4 text-center text-slate-400 text-xs">No students available</div>
        ) : filteredResults.length === 0 ? (
          <div className="p-4 text-center text-slate-400 text-xs">No matching student results found</div>
        ) : (
          paginatedResults.map((item, i) => {
            const rowId = item.submission_id || item.id || '';
            return (
              <div key={i} className="p-3.5 space-y-2.5 bg-white">
                <div className="flex items-start justify-between gap-2">
                  <div className="flex items-center gap-2 min-w-0 flex-1">
                    <input 
                      type="checkbox" 
                      checked={selectedSubmissions.includes(rowId)}
                      onChange={() => handleSelect(rowId)}
                      className="w-4 h-4 rounded border-slate-300 shrink-0"
                    />
                    <span className="font-bold text-xs sm:text-sm text-slate-900 truncate">
                      {item.student_name}
                    </span>
                  </div>

                  <div className="flex items-center gap-1.5 shrink-0">
                    {isRowEvaluating(item) ? (
                      <span className="text-amber-700 text-[10px] font-bold bg-amber-50 px-2 py-0.5 rounded-full border border-amber-200 animate-pulse">
                        Evaluating...
                      </span>
                    ) : item.status === 'cancelled' || item.status === 'stopped' ? (
                      <span className="text-slate-500 text-[10px] font-bold bg-slate-100 px-2 py-0.5 rounded-full border border-slate-200" title="Evaluation stopped — select and click Evaluate Selected">
                        Stopped
                      </span>
                    ) : isRowUnevaluated(item) ? (
                      <span className="text-orange-600 text-[10px] font-bold bg-orange-50 px-2 py-0.5 rounded-full border border-orange-200" title="Not evaluated yet — select and click Evaluate Selected">
                        Not evaluated
                      </span>
                    ) : isRowFailed(item) ? (
                      <div className="flex flex-col items-end gap-1">
                        <span className="text-red-600 text-[10px] font-bold bg-red-50 px-2 py-0.5 rounded-full border border-red-200 cursor-help" title={getFailureReason(item)}>
                          Failed
                        </span>
                        {getConciseFailureBadge(item) && (
                          <span className="text-[9px] text-red-500 font-medium max-w-[100px] truncate" title={getFailureReason(item)}>
                            {getConciseFailureBadge(item)}
                          </span>
                        )}
                        <span className={cn(
                          'text-[9px] font-bold px-1.5 py-0.5 rounded-full border',
                          item.is_published
                            ? 'bg-teal-50 text-teal-800 border-teal-200'
                            : 'bg-amber-50 text-amber-800 border-amber-200'
                        )}>
                          {item.is_published ? 'Published' : 'Not Published'}
                        </span>
                      </div>
                    ) : (
                      <div className="flex flex-col items-end gap-1">
                        <span className="text-green-700 text-[10px] font-bold bg-green-50 px-2 py-0.5 rounded-full border border-green-200">
                          Evaluated
                        </span>
                        <span className={cn(
                          'text-[9px] font-bold px-1.5 py-0.5 rounded-full border',
                          item.is_published
                            ? 'bg-teal-50 text-teal-800 border-teal-200'
                            : 'bg-amber-50 text-amber-800 border-amber-200'
                        )}>
                          {item.is_published ? 'Published' : 'Not Published'}
                        </span>
                        {item.has_resubmission && (
                          <span className="text-[9px] font-bold px-1.5 py-0.5 rounded-full bg-blue-50 text-blue-800 border border-blue-200">
                            Updated
                          </span>
                        )}
                      </div>
                    )}

                    {isRowEvaluating(item) ? (
                      <span className="font-semibold text-xs text-amber-700 bg-amber-50 px-2 py-0.5 rounded-md border border-amber-200 animate-pulse">
                        Evaluating...
                      </span>
                    ) : isRowUnevaluated(item) || item.status === 'cancelled' || isRowFailed(item) ? (
                      <span className="font-medium text-xs text-slate-400 bg-slate-50 px-2 py-0.5 rounded-md border border-slate-200">
                        —
                      </span>
                    ) : (
                      <span className="font-extrabold text-xs text-slate-900 bg-slate-100 px-2 py-0.5 rounded-md">
                        {getEffectiveScore(item)} pts
                      </span>
                    )}
                  </div>
                </div>

                {/* Action Bar */}
                <div className="flex items-center justify-end gap-2 pt-2 border-t border-slate-100">
                  <Link
                    to={{
                      pathname: `${basePath}/results/${assignmentId || evaluation?.id}/student/${rowId}`,
                      search: location.search,
                    }}
                    state={{
                      studentResult: item,
                      evaluation,
                      returnSearch: location.search,
                      from: `${basePath}/results/${assignmentId || evaluation?.id}${location.search}`,
                    }}
                    className="inline-flex items-center gap-1 text-xs font-semibold text-blue-600 bg-blue-50 hover:bg-blue-100 px-2.5 py-1.5 rounded-lg transition"
                    title="View detailed student evaluation result"
                  >
                    <Eye size={13} />
                    <span>View Details</span>
                  </Link>
                  {item.submission_link ? (
                    <a href={item.submission_link} target="_blank" rel="noreferrer" className="text-slate-600 hover:text-slate-800 text-xs font-medium bg-slate-100 px-2.5 py-1.5 rounded-lg transition flex items-center gap-1">
                      <ExternalLink size={12} /> Link
                    </a>
                  ) : item.submission_file_url ? (
                    <a href={item.submission_file_url} target="_blank" rel="noreferrer" className="text-slate-600 hover:text-slate-800 text-xs font-medium bg-slate-100 px-2.5 py-1.5 rounded-lg transition flex items-center gap-1">
                      <ExternalLink size={12} /> File
                    </a>
                  ) : null}
                </div>
              </div>
            );
          })
        )}
      </div>

      {/* Desktop Table View (>= md) */}
      <div className="hidden md:block overflow-x-auto custom-scrollbar w-full min-w-0">
        <table className="w-full min-w-[700px] text-xs sm:text-sm border-separate border-spacing-0">
          <thead className="bg-slate-50/60 text-slate-500 text-[11px] sm:text-xs uppercase">
            <tr>
              <th className="p-3 text-left w-12">
                <input 
                  type="checkbox" 
                  onChange={handleSelectAll}
                  checked={filteredResults.length > 0 && selectedSubmissions.length === filteredResults.length}
                  className="w-4 h-4 rounded border-slate-300"
                />
              </th>
              <th className="p-3 text-left font-semibold">
                <button
                  type="button"
                  onClick={() => setSortOrder(sortOrder === 'alpha' ? 'score_desc' : 'alpha')}
                  className="inline-flex items-center gap-1.5 hover:text-slate-900 transition-colors cursor-pointer select-none"
                  title="Toggle alphabetical / score sort"
                >
                  <span>Student</span>
                  {sortOrder === 'alpha' && <ArrowDown className="w-3.5 h-3.5 text-blue-600" />}
                </button>
              </th>
              <th className="p-3 font-semibold text-center">Status</th>
              <th className="p-3 font-semibold text-center">
                <button
                  type="button"
                  onClick={() => {
                    setSortOrder((prev) =>
                      prev === 'score_desc' ? 'score_asc' : prev === 'score_asc' ? 'alpha' : 'score_desc'
                    );
                  }}
                  className="inline-flex items-center justify-center gap-1.5 hover:text-slate-900 transition-colors cursor-pointer select-none mx-auto"
                  title="Sort by score: Highest -> Lowest -> Alphabetical"
                >
                  <span>Score</span>
                  {sortOrder === 'score_desc' ? (
                    <ArrowDown className="w-3.5 h-3.5 text-blue-600" />
                  ) : sortOrder === 'score_asc' ? (
                    <ArrowUp className="w-3.5 h-3.5 text-blue-600" />
                  ) : (
                    <ArrowUpDown className="w-3 h-3 text-slate-400" />
                  )}
                </button>
              </th>
              <th className="p-3 font-semibold text-right">Action</th>
            </tr>
          </thead>

          <tbody>
            {filteredResults.length === 0 ? (
              <tr>
                <td colSpan={5} className="p-4 text-center text-slate-400 text-xs sm:text-sm">
                  No matching student results found.
                </td>
              </tr>
            ) : (
              paginatedResults.map((item, i) => {
                const rowId = item.submission_id || item.id || '';
                return (
                <tr key={i} className="border-t border-slate-100 hover:bg-slate-50/60 transition">
                  <td className="p-3 text-left">
                    <input 
                      type="checkbox" 
                      checked={selectedSubmissions.includes(rowId)}
                      onChange={() => handleSelect(rowId)}
                      className="w-4 h-4 rounded border-slate-300"
                    />
                  </td>
                  <td className="p-3 font-medium text-slate-900">{item.student_name}</td>
                  <td className="p-3 text-center">
                    {isRowEvaluating(item) ? (
                      <span className="text-amber-700 text-xs font-semibold bg-amber-50 px-2.5 py-0.5 rounded-full border border-amber-200 animate-pulse">
                        Evaluating...
                      </span>
                    ) : item.status === 'cancelled' || item.status === 'stopped' ? (
                      <span className="text-slate-600 text-xs font-semibold bg-slate-100 px-2.5 py-0.5 rounded-full border border-slate-200" title="Evaluation stopped — select and click Evaluate Selected">
                        Stopped
                      </span>
                    ) : isRowUnevaluated(item) ? (
                      <span className="text-orange-600 text-xs font-semibold bg-orange-50 px-2.5 py-0.5 rounded-full border border-orange-200" title="Not evaluated yet — select and click Evaluate Selected">
                        Not evaluated
                      </span>
                    ) : isRowFailed(item) ? (
                      <div className="flex flex-col items-center gap-1">
                        <div className="flex items-center gap-1 flex-wrap justify-center">
                          <span className="text-red-600 text-xs font-semibold bg-red-50 px-2.5 py-0.5 rounded-full border border-red-200 cursor-help" title={getFailureReason(item)}>
                            Failed
                          </span>
                          <span className={cn(
                            'text-[10px] font-semibold px-2 py-0.5 rounded-full border',
                            item.is_published
                              ? 'bg-teal-50 text-teal-800 border-teal-200'
                              : 'bg-amber-50 text-amber-800 border-amber-200'
                          )}>
                            {item.is_published ? 'Published' : 'Not Published'}
                          </span>
                        </div>
                        {getConciseFailureBadge(item) && (
                          <span className="text-[10px] text-red-500 font-medium max-w-[130px] truncate" title={getFailureReason(item)}>
                            {getConciseFailureBadge(item)}
                          </span>
                        )}
                      </div>
                    ) : (
                      <div className="flex flex-col items-center gap-1">
                        <div className="flex items-center gap-1 flex-wrap justify-center">
                          <span className="text-green-700 text-xs font-semibold bg-green-50 px-2.5 py-0.5 rounded-full border border-green-200">
                            Evaluated
                          </span>
                          <span className={cn(
                            'text-[10px] font-semibold px-2 py-0.5 rounded-full border',
                            item.is_published
                              ? 'bg-teal-50 text-teal-800 border-teal-200'
                              : 'bg-amber-50 text-amber-800 border-amber-200'
                          )}>
                            {item.is_published ? 'Published' : 'Not Published'}
                          </span>
                        </div>
                        {item.has_resubmission && (
                          <span className="text-[10px] font-semibold px-2 py-0.5 rounded-full bg-blue-50 text-blue-800 border border-blue-200" title="Student resubmitted after last evaluation">
                            Updated Submission
                          </span>
                        )}
                        {(item.escalated_to_lead || (Array.isArray(item.review_reasons) && item.review_reasons.length > 0)) && (
                          <div className="flex items-center gap-1 flex-wrap justify-center">
                            {item.escalated_to_lead && (
                              <span className="text-[10px] font-semibold px-2 py-0.5 rounded-full bg-purple-50 text-purple-800 border border-purple-200">
                                Escalated
                              </span>
                            )}
                            {(item.review_reasons || []).map((reason) => (
                              <span key={reason} className="text-[10px] font-semibold px-2 py-0.5 rounded-full bg-rose-50 text-rose-800 border border-rose-200">
                                {reason === 'ai_judged' ? 'AI-Judged' : reason === 'integrity_flag' ? 'Integrity' : reason === 'near_pass' ? 'Near Pass' : reason === 'recheck_requested' ? 'Re-check' : 'Pending'}
                              </span>
                            ))}
                          </div>
                        )}
                      </div>
                    )}
                  </td>
                  <td className="p-3 text-center font-bold text-slate-900">
                    {isRowEvaluating(item) ? (
                      <span className="text-amber-700 text-xs font-semibold bg-amber-50 px-2 py-0.5 rounded border border-amber-200 animate-pulse">
                        Evaluating...
                      </span>
                    ) : isRowUnevaluated(item) || item.status === 'cancelled' || isRowFailed(item) ? (
                      <span className="text-slate-400 font-medium text-xs sm:text-sm">
                        —
                      </span>
                    ) : (
                      getEffectiveScore(item)
                    )}
                  </td>
                  <td className="p-3 text-right">
                    <div className="flex items-center justify-end gap-2">
                      {item.student_recheck_comment ? (
                        <button
                          type="button"
                          onClick={() => setCommentModal({ studentName: item.student_name || 'Student', comment: item.student_recheck_comment || '', at: item.student_recheck_at })}
                          className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs font-semibold text-amber-800 bg-amber-50 hover:bg-amber-100 border border-amber-200 transition cursor-pointer"
                        >
                          View Comment
                        </button>
                      ) : (
                        <span className="text-[11px] text-slate-400">No comments</span>
                      )}
                      <Link
                        to={{
                          pathname: `${basePath}/results/${assignmentId || evaluation?.id}/student/${rowId}`,
                          search: location.search,
                        }}
                        state={{
                          studentResult: item,
                          evaluation,
                          returnSearch: location.search,
                          from: `${basePath}/results/${assignmentId || evaluation?.id}${location.search}`,
                        }}
                        className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs font-semibold text-blue-600 bg-blue-50 hover:bg-blue-100 border border-blue-200/60 transition shadow-2xs"
                        title="View detailed student feedback and rubric breakdown"
                      >
                        <Eye size={13} />
                        <span>View Details</span>
                      </Link>
                      {item.submission_link ? (
                        <a href={item.submission_link} target="_blank" rel="noreferrer" className="text-slate-500 hover:text-slate-800 text-xs font-medium px-2 py-1 rounded-md hover:bg-slate-100 transition flex items-center gap-1" title="View Submitted Link">
                          <ExternalLink size={12} /> Link
                        </a>
                      ) : item.submission_file_url ? (
                        <a href={item.submission_file_url} target="_blank" rel="noreferrer" className="text-slate-500 hover:text-slate-800 text-xs font-medium px-2 py-1 rounded-md hover:bg-slate-100 transition flex items-center gap-1" title="Download Submitted File">
                          <ExternalLink size={12} /> File
                        </a>
                      ) : null}
                    </div>
                  </td>
                </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>

      {/* Pagination Footer */}
      {filteredResults.length > 0 && (
        <div className="px-4 py-3 border-t border-slate-100 flex flex-col sm:flex-row items-center justify-between gap-3 bg-slate-50/80">
          <div className="flex flex-wrap items-center justify-center sm:justify-start gap-3 w-full sm:w-auto">
            <p className="text-[11px] sm:text-xs text-slate-500 font-medium">
              Showing <span className="font-bold text-slate-800">{showingStart}</span> to{' '}
              <span className="font-bold text-slate-800">{showingEnd}</span> of{' '}
              <span className="font-bold text-slate-800">{filteredResults.length}</span> results
            </p>

            <div className="flex items-center gap-1.5 pl-2.5 border-l border-slate-200">
              <label htmlFor="student-table-pagesize" className="text-[11px] sm:text-xs text-slate-500 font-medium whitespace-nowrap">
                Rows per page:
              </label>
              <select
                id="student-table-pagesize"
                value={pageSize}
                onChange={(e) => handlePageSizeChange(Number(e.target.value))}
                className="h-7 px-2 text-xs font-semibold text-slate-700 bg-white border border-slate-200 rounded-lg shadow-2xs hover:bg-slate-50 focus:outline-none focus:ring-1 focus:ring-[#1e2653] cursor-pointer"
                aria-label="Select rows per page"
              >
                <option value={10}>10</option>
                <option value={20}>20</option>
                <option value={50}>50</option>
                <option value={-1}>All</option>
              </select>
            </div>
          </div>

          {totalPages > 1 && (
            <div className="flex items-center gap-1.5 shrink-0">
              <Button
                variant="outline"
                size="sm"
                disabled={currentPage <= 1}
                onClick={() => handlePageChange(currentPage - 1)}
                className="rounded-lg h-7 px-2 text-xs text-slate-700 bg-white shadow-2xs hover:bg-slate-50 disabled:opacity-40 cursor-pointer"
              >
                <ChevronLeft className="h-3.5 w-3.5 mr-0.5" />
                Prev
              </Button>

              <div className="flex items-center gap-1 mx-0.5">
                {Array.from({ length: totalPages }, (_, i) => i + 1)
                  .filter((p) => p === 1 || p === totalPages || Math.abs(p - currentPage) <= 1)
                  .map((p, idx, arr) => (
                    <Fragment key={p}>
                      {idx > 0 && arr[idx - 1] !== p - 1 && (
                        <span className="text-slate-300 text-xs px-0.5 select-none">...</span>
                      )}
                      <button
                        onClick={() => handlePageChange(p)}
                        className={cn(
                          'w-6 h-6 rounded-md text-xs font-bold transition-all flex items-center justify-center cursor-pointer',
                          currentPage === p
                            ? 'bg-[#1e2653] text-white shadow-xs'
                            : 'text-slate-600 bg-white border border-slate-200 hover:bg-slate-100',
                        )}
                      >
                        {p}
                      </button>
                    </Fragment>
                  ))}
              </div>

              <Button
                variant="outline"
                size="sm"
                disabled={currentPage >= totalPages}
                onClick={() => handlePageChange(currentPage + 1)}
                className="rounded-lg h-7 px-2 text-xs text-slate-700 bg-white shadow-2xs hover:bg-slate-50 disabled:opacity-40 cursor-pointer"
              >
                Next
                <ChevronRight className="h-3.5 w-3.5 ml-0.5" />
              </Button>
            </div>
          )}
        </div>
      )}

      {commentModal && (
        <div className="fixed inset-0 z-50 bg-slate-900/50 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="w-full max-w-md rounded-2xl bg-white border border-slate-200 shadow-2xl p-5 space-y-3">
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-bold text-slate-900">Student Re-check Comment — {commentModal.studentName}</h3>
              <button
                type="button"
                onClick={() => setCommentModal(null)}
                className="p-1 rounded-lg text-slate-400 hover:text-slate-700 hover:bg-slate-100 cursor-pointer"
              >
                <XCircle className="w-4 h-4" />
              </button>
            </div>
            <div className="rounded-xl bg-amber-50 border border-amber-200 p-3.5 text-xs text-slate-800 whitespace-pre-wrap">
              {commentModal.comment}
            </div>
            {commentModal.at && (
              <p className="text-[11px] text-slate-400">
                Submitted: {new Date(commentModal.at).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' })}
              </p>
            )}
            <div className="flex justify-end">
              <Button size="sm" onClick={() => setCommentModal(null)}>Close</Button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

export default StudentTable;
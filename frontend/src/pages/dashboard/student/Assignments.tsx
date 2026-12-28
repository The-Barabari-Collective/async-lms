import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router';
import toast from 'react-hot-toast';
import { CollegeAssignmentCard } from '@/components/common/student/CollegeAssignmentCard';
import { FileText, ChevronLeft, ChevronRight } from 'lucide-react';
import { Skeleton } from '@/components/ui/skeleton';
// Hidden for now while Curriculum & College assignments are disabled in UI
// import apiClient from '@/services/api';
import { batchTasksApi, type BatchTaskItem, type BatchTaskType, type PaginationMeta } from '@/services/batchTasks';
import type { CollegeAssignment } from '@/utils/types';

type TabType = 'All' | 'Pending' | 'Completed';
type TypeFilter = 'all' | 'legacy' | BatchTaskType;

const TYPE_FILTERS: { id: TypeFilter; label: string }[] = [
  { id: 'all', label: 'All Types' },
  // { id: 'legacy', label: 'Curriculum & College' }, // Hidden for now
  { id: 'assignment', label: 'Batch Assignments' },
  { id: 'project', label: 'Group Projects' },
  { id: 'weekly_task', label: 'Weekly Tasks' },
  { id: 'hackathon', label: 'Hackathons' },
  { id: 'quiz', label: 'Quizzes' },
];

const BATCH_CARD_THEMES: Record<string, { bodyBg: string; typeBadge: string }> = {
  assignment: { bodyBg: 'bg-[#EEF2FF]', typeBadge: 'bg-[#3B5BDB] text-white' },
  project: { bodyBg: 'bg-[#ECFDF5]', typeBadge: 'bg-emerald-600 text-white' },
  weekly_task: { bodyBg: 'bg-[#FEFCE8]', typeBadge: 'bg-amber-500 text-white' },
  hackathon: { bodyBg: 'bg-[#FFF1F2]', typeBadge: 'bg-rose-600 text-white' },
  quiz: { bodyBg: 'bg-[#F0F9FF]', typeBadge: 'bg-sky-600 text-white' },
};

const stripMdSnippet = (text: string) =>
  text.replace(/[#*_`>~-]/g, ' ').replace(/\s+/g, ' ').trim();

export default function Assignments() {
  const navigate = useNavigate();
  const [assignments, setAssignments] = useState<CollegeAssignment[]>([]);
  const [batchTasks, setBatchTasks] = useState<BatchTaskItem[]>([]);
  const [btPagination, setBtPagination] = useState<PaginationMeta>({ page: 1, limit: 9, total: 0, totalPages: 1 });
  const [btPage, setBtPage] = useState(1);
  const [loading, setLoading] = useState(true);
  const [activeTab, setActiveTab] = useState<TabType>('All');
  const [typeFilter, setTypeFilter] = useState<TypeFilter>('all');

  const fetchAssignments = (pageToLoad = btPage, typeToLoad = typeFilter) => {
    setLoading(true);
    // Curriculum & College assignments hidden for now (data stays in DB)
    const legacyReq = Promise.resolve([] as CollegeAssignment[]);

    const batchReq =
      typeToLoad === 'legacy'
        ? Promise.resolve({ items: [] as BatchTaskItem[], pagination: { page: 1, limit: 9, total: 0, totalPages: 1 } })
        : batchTasksApi
            .studentOverview({
              page: pageToLoad,
              limit: 9,
              task_type: typeToLoad === 'all' ? undefined : typeToLoad,
            })
            .then((res) => ({ items: res.data.data || [], pagination: res.data.pagination }))
            .catch(() => ({ items: [] as BatchTaskItem[], pagination: { page: 1, limit: 9, total: 0, totalPages: 1 } }));

    Promise.all([legacyReq, batchReq])
      .then(([legacyData, btData]) => {
        setAssignments(legacyData);
        setBatchTasks(btData.items);
        if (btData.pagination) setBtPagination(btData.pagination);
      })
      .finally(() => setLoading(false));
  };

  useEffect(() => {
    fetchAssignments(btPage, typeFilter);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [btPage, typeFilter]);

  const isSubmitted = (item: CollegeAssignment) =>
    Boolean(item.submission_link || item.submission_file_url);

  const isBtSubmitted = (item: BatchTaskItem) =>
    Boolean(item.student_marked_completed);

  const handleToggleBtCompleted = async (e: React.MouseEvent, bt: BatchTaskItem) => {
    e.stopPropagation();
    const nextVal = !bt.student_marked_completed;
    try {
      await batchTasksApi.toggleCompleted(bt.id, nextVal);
      setBatchTasks((prev) => prev.map((x) => (x.id === bt.id ? { ...x, student_marked_completed: nextVal } : x)));
      toast.success(nextVal ? 'Moved to Completed' : 'Moved back to Pending');
    } catch (err: any) {
      toast.error(err?.response?.data?.message || 'Submit your work before marking completed');
    }
  };

  const filteredAssignments = assignments.filter((item) => {
    if (activeTab === 'Pending' && isSubmitted(item)) return false;
    if (activeTab === 'Completed' && !isSubmitted(item)) return false;
    return true;
  });

  const filteredBatchTasks = batchTasks.filter((item) => {
    if (activeTab === 'Pending' && isBtSubmitted(item)) return false;
    if (activeTab === 'Completed' && !isBtSubmitted(item)) return false;
    return true;
  });

  const tabs: { id: TabType; label: string; count: number }[] = [
    { id: 'All', label: 'All', count: assignments.length + batchTasks.length },
    {
      id: 'Pending',
      label: 'Pending',
      count: assignments.filter((a) => !isSubmitted(a)).length + batchTasks.filter((b) => !isBtSubmitted(b)).length,
    },
    {
      id: 'Completed',
      label: 'Completed',
      count: assignments.filter(isSubmitted).length + batchTasks.filter(isBtSubmitted).length,
    },
  ];

  return (
    <div className='p-4 sm:p-6 md:p-8 max-w-7xl mx-auto space-y-6 sm:space-y-8'>
      <div>
        <h1 className='text-2xl sm:text-3xl font-bold text-[#1e293b]'>Assignments</h1>
        <p className='text-slate-500 mt-1 text-sm sm:text-base'>Track and submit your projects</p>
      </div>

      <div className='flex items-center gap-1 border-b border-slate-200 overflow-x-auto [&::-webkit-scrollbar]:hidden'>
        {tabs.map((tab) => (
          <button
            key={tab.id}
            onClick={() => setActiveTab(tab.id)}
            className={`flex items-center gap-2 px-3.5 sm:px-4 py-2.5 text-xs sm:text-sm font-semibold border-b-2 -mb-px transition-colors shrink-0 min-h-[40px] ${
              activeTab === tab.id
                ? 'border-[#333D7C] text-[#333D7C]'
                : 'border-transparent text-slate-500 hover:text-slate-700 hover:border-slate-300'
            }`}
          >
            {tab.label}
            <span
              className={`text-[10px] sm:text-[11px] font-bold px-1.5 py-0.5 rounded-full ${
                activeTab === tab.id
                  ? 'bg-[#333D7C]/10 text-[#333D7C]'
                  : 'bg-slate-100 text-slate-500'
              }`}
            >
              {tab.count}
            </span>
          </button>
        ))}
      </div>

      {/* Type Filter Pills */}
      <div className='flex items-center gap-2 flex-wrap'>
        {TYPE_FILTERS.map((f) => (
          <button
            key={f.id}
            onClick={() => { setTypeFilter(f.id); setBtPage(1); }}
            className={`px-3 py-1.5 rounded-full text-xs font-semibold border transition-colors cursor-pointer ${
              typeFilter === f.id
                ? 'bg-[#333D7C] text-white border-[#333D7C]'
                : 'bg-white text-slate-600 border-slate-200 hover:bg-slate-50'
            }`}
          >
            {f.label}
          </button>
        ))}
      </div>

      {loading ? (
        <div className='grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4 sm:gap-6 lg:gap-8'>
          {[...Array(6)].map((_, i) => (
            <div
              key={i}
              className='bg-white rounded-2xl sm:rounded-[2rem] border border-slate-100 shadow-sm p-5 sm:p-8 space-y-4 sm:space-y-5'
            >
              <div className='flex items-start justify-between'>
                <Skeleton className='h-10 w-10 sm:h-11 sm:w-11 rounded-2xl' />
                <Skeleton className='h-5 w-20 rounded-full' />
              </div>
              <Skeleton className='h-6 w-3/4' />
              <Skeleton className='h-4 w-full' />
              <Skeleton className='h-4 w-2/3' />
              <Skeleton className='h-11 w-full rounded-xl mt-2' />
            </div>
          ))}
        </div>
      ) : filteredAssignments.length > 0 || filteredBatchTasks.length > 0 ? (
        <div className='space-y-6'>
          <div className='grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4 sm:gap-6 lg:gap-8'>
            {filteredBatchTasks.map((bt) => {
              const cardTheme = BATCH_CARD_THEMES[bt.task_type] || BATCH_CARD_THEMES.assignment;
              const statusLabel =
                bt.published_score != null ? `Score: ${bt.published_score}` : bt.submission_status || 'Pending';
              return (
                <div
                  key={`bt-${bt.id}`}
                  onClick={() => navigate(`/dashboard/student/batch-tasks/${bt.id}`)}
                  className='bg-white rounded-2xl border border-slate-200 p-2 flex flex-col justify-between hover:shadow-md hover:border-slate-300 transition-all cursor-pointer'
                >
                  <div className={`${cardTheme.bodyBg} rounded-xl p-4 sm:p-5 flex-1 flex flex-col justify-between gap-3`}>
                    <div className='space-y-2.5'>
                      <div className='flex items-center justify-between gap-2 flex-wrap'>
                        <div className='flex items-center gap-1.5 flex-wrap'>
                          <span className={`px-2.5 py-0.5 rounded-full text-[11px] font-bold uppercase tracking-wide ${cardTheme.typeBadge}`}>
                            {bt.task_type.replace('_', ' ')}
                          </span>
                          <span className='px-2.5 py-0.5 rounded-full text-[11px] font-semibold bg-white text-slate-700 border border-slate-200/80 capitalize'>
                            {statusLabel}
                          </span>
                        </div>
                      </div>
                      <h3 className='text-base font-bold text-[#0f172a] line-clamp-2'>{bt.title}</h3>
                      {bt.description && (
                        <p className='text-xs text-slate-600 line-clamp-2 leading-relaxed'>
                          {stripMdSnippet(bt.description)}
                        </p>
                      )}
                    </div>
                    {bt.participant_mode === 'group' && bt.submitted_by_name && (
                      <p className='text-xs font-semibold text-indigo-700 pt-1'>
                        Submitted by teammate: {bt.submitted_by_name}
                      </p>
                    )}
                  </div>
                  <div className='px-3 py-2.5 flex items-center justify-between gap-2 text-xs'>
                    <div className='flex items-center gap-2 min-w-0'>
                      {bt.submission_id && bt.submission_status !== 'not_started' && (
                        <label
                          onClick={(e) => e.stopPropagation()}
                          className='inline-flex items-center gap-1.5 text-[11px] font-semibold text-slate-700 cursor-pointer select-none'
                          title='Mark task as completed'
                        >
                          <input
                            type='checkbox'
                            checked={Boolean(bt.student_marked_completed)}
                            onChange={(e) => handleToggleBtCompleted(e as unknown as React.MouseEvent, bt)}
                            className='rounded border-slate-300 text-emerald-600 focus:ring-emerald-500 cursor-pointer'
                          />
                          <span>{bt.student_marked_completed ? 'Completed' : 'Mark Done'}</span>
                        </label>
                      )}
                      {(!bt.submission_id || bt.submission_status === 'not_started') && (
                        <span className='text-slate-600 font-medium truncate'>
                          {bt.due_at || bt.end_at
                            ? `Due: ${new Date(bt.due_at || bt.end_at!).toLocaleDateString()}`
                            : 'No hard deadline'}
                        </span>
                      )}
                    </div>
                    <span className='inline-flex items-center gap-1 px-3.5 py-1.5 rounded-full bg-slate-950 text-white text-xs font-semibold hover:bg-slate-800 shrink-0'>
                      {bt.task_type === 'quiz' ? 'Open Quiz' : 'Open'} &rarr;
                    </span>
                  </div>
                </div>
              );
            })}
            {filteredAssignments.map((item) => (
              <CollegeAssignmentCard
                key={item.id}
                assignment={item}
                onClick={() => navigate(`/dashboard/student/assignments/${item.id}`)}
              />
            ))}
          </div>

          {btPagination.total > 0 && (
            <div className='flex items-center justify-between px-4 py-3 rounded-xl border border-slate-200 bg-white text-xs text-slate-600'>
              <span>Page {btPagination.page} of {btPagination.totalPages} ({btPagination.total} total)</span>
              <div className='flex items-center gap-1.5'>
                <button
                  disabled={btPagination.page <= 1}
                  onClick={() => setBtPage((p) => Math.max(1, p - 1))}
                  className='p-1.5 rounded-md border border-slate-200 bg-white disabled:opacity-40 cursor-pointer'
                ><ChevronLeft className='w-4 h-4' /></button>
                <button
                  disabled={btPagination.page >= btPagination.totalPages}
                  onClick={() => setBtPage((p) => p + 1)}
                  className='p-1.5 rounded-md border border-slate-200 bg-white disabled:opacity-40 cursor-pointer'
                ><ChevronRight className='w-4 h-4' /></button>
              </div>
            </div>
          )}
        </div>
      ) : (
        <div className='flex flex-col items-center justify-center h-60 text-slate-400 gap-3'>
          <FileText className='w-10 h-10 text-slate-300' />
          <p className='text-sm'>
            {activeTab === 'All'
              ? "You don't have any assignments yet."
              : `No ${activeTab.toLowerCase()} assignments.`}
          </p>
        </div>
      )}
    </div>
  );
}

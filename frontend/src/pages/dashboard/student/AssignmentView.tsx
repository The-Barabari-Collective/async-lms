import { useEffect, useMemo, useState, useRef } from 'react';
import { useParams, useNavigate } from 'react-router';
import {
  Loader2,
  XCircle,
  ClipboardList,
  CheckCircle2,
  ArrowRight,
  PartyPopper,
  AlertTriangle,
  Upload,
  FileText,
  ExternalLink,
} from 'lucide-react';
import apiClient from '@/services/api';
import { Card } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import toast from 'react-hot-toast';
import { getErrorMessage } from '@/lib/utils';
import { fireConfetti } from '@/lib/confetti';
import { notifyCourseProgressUpdated } from '@/utils/progressEvents';
import { AssignmentRubricsViewer } from '@/components/common/assignment/AssignmentRubricsViewer';
import { FormattedContent } from '@/utils/contentFormat';
import { AssignmentTestCasesViewer } from '@/components/common/assignment/AssignmentTestCasesViewer';
import { AssignmentEvaluationStatusCard, type AssignmentEvaluationData } from '@/components/common/assignment/AssignmentEvaluationStatusCard';
import { StudentAssignmentFeedbackModal } from '@/components/common/student/StudentAssignmentFeedbackModal';
import { UrlPermissionStatusBanner } from '@/components/common/assignment/UrlPermissionStatusBanner';
import { useUrlPermissionGuard } from '@/hooks/useUrlPermissionGuard';
import type { SubmissionType, StudentAssignmentOverviewItem } from '@/utils/types';
import { SUBMISSION_TYPE_CONFIGS, ALL_SUBMISSION_TYPES } from '@/utils/types';

const SUBMISSION_REGEX: Record<SubmissionType, { pattern: RegExp; example: string }> = {
  file: { pattern: /.+/, example: 'Any uploaded file' },
  github: {
    pattern: /^https?:\/\/(www\.)?(github\.com|gitlab\.com|bitbucket\.org)\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+/i,
    example: 'https://github.com/username/repository',
  },
  docs: {
    pattern: /^https?:\/\/(drive\.google\.com|docs\.google\.com|[A-Za-z0-9-]+\.sharepoint\.com|1drv\.ms)/i,
    example: 'https://docs.google.com/document/d/...',
  },
  figma: {
    pattern: /^https?:\/\/(www\.)?figma\.com\/(file|design|proto|board)\/[A-Za-z0-9]+/i,
    example: 'https://www.figma.com/design/... or https://www.figma.com/proto/...',
  },
  excel: {
    pattern: /^https?:\/\/(docs\.google\.com\/spreadsheets|[A-Za-z0-9-]+\.sharepoint\.com|1drv\.ms)/i,
    example: 'https://docs.google.com/spreadsheets/d/...',
  },
  drive: {
    pattern: /^https?:\/\/(drive\.google\.com|docs\.google\.com)/i,
    example: 'https://drive.google.com/file/d/.../view',
  },
  url: {
    pattern: /^https?:\/\/.+/i,
    example: 'https://your-deployed-app.vercel.app',
  },
};

/* =======================
   Course-wide "next item" navigation
======================= */

type FlatItem =
  | { type: 'subtopic'; id: string; slug: string; title: string }
  | { type: 'quiz'; id: string; title: string }
  | { type: 'assignment'; id: string; title: string }
  | { type: 'capstone'; id: string; title: string };

function flattenCourseStructure(topics: any[]): FlatItem[] {
  const flat: FlatItem[] = [];
  topics.forEach((topic) => {
    (topic.units || []).forEach((unit: any) => {
      (unit.subtopics || []).forEach((sub: any) =>
        flat.push({ type: 'subtopic', id: sub.id, slug: sub.slug, title: sub.title }),
      );
      (unit.quizzes || []).forEach((quiz: any) =>
        flat.push({ type: 'quiz', id: quiz.id, title: `Unit Quiz: ${unit.title}` }),
      );
      (unit.assignments || []).forEach((a: any) =>
        flat.push({ type: 'assignment', id: a.id, title: a.title }),
      );
    });
    if (topic.capstone) {
      flat.push({ type: 'capstone', id: topic.capstone.id, title: topic.capstone.title });
    }
  });
  return flat;
}

function buildItemUrl(slug: string, item: FlatItem): string {
  const isFacilitator = typeof window !== 'undefined' && window.location.pathname.startsWith('/dashboard/facilitator');
  const base = isFacilitator ? `/dashboard/facilitator/courses/${slug}` : `/dashboard/student/courses/${slug}`;
  if (item.type === 'subtopic') return `${base}/lesson/${item.slug}`;
  if (item.type === 'quiz') return `${base}/quiz/${item.id}`;
  if (item.type === 'capstone') return `${base}/capstone/${item.id}`;
  return `${base}/assignment/${item.id}`;
}

interface AssignmentDetail {
  id: string;
  title: string;
  instructions?: string;
  max_score: number;
  evaluator_type?: string | null;
  test_cases?: any;
  rubric?: any;
  unit_title?: string;
  subject_title?: string;
  allowed_submission_types?: SubmissionType[];
  submission_type?: SubmissionType | null;
  submission_link?: string | null;
  submission_file_url?: string | null;
  submission_file_name?: string | null;
  submitted_at?: string | null;
  updated_at?: string | null;
  evaluation_result_id?: string | null;
  student_recheck_status?: string | null;
  student_recheck_comment?: string | null;
  evaluation?: AssignmentEvaluationData | null;
}

export default function AssignmentView() {
  const { assignmentId, slug } = useParams();
  const navigate = useNavigate();
  const [assignment, setAssignment] = useState<AssignmentDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);
  const [courseStructure, setCourseStructure] = useState<any[]>([]);

  const [activeType, setActiveType] = useState<SubmissionType>('github');
  const [solutionUrl, setSolutionUrl] = useState('');
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [urlValidationError, setUrlValidationError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [feedbackModalOpen, setFeedbackModalOpen] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [screenshotFiles, setScreenshotFiles] = useState<File[]>([]);

  const {
    permissionStatus,
    checkUrl,
    recheck,
  } = useUrlPermissionGuard(solutionUrl, activeType !== 'file');

  const overviewItem: StudentAssignmentOverviewItem | null = useMemo(() => {
    if (!assignment || !assignment.evaluation) return null;
    return {
      id: assignment.id,
      title: assignment.title,
      type: 'CURRICULUM',
      course_name: assignment.subject_title || (slug ? slug.replace(/-/g, ' ').toUpperCase() : 'Course Assignment'),
      max_score: assignment.max_score || 100,
      status: assignment.evaluation.status === 'evaluated' ? 'evaluated' : 'pending_evaluation',
      marks: assignment.evaluation.marks,
      submission_link: assignment.submission_link,
      feedback: assignment.evaluation.feedback,
      facilitator_comment: assignment.evaluation.facilitator_comment,
      navigation_url: window.location.pathname,
    };
  }, [assignment, slug]);

  useEffect(() => {
    if (!slug) return;
    apiClient
      .get(`/subjects/${slug}`)
      .then((res) => setCourseStructure(res.data?.data || []))
      .catch(() => {});
  }, [slug]);

  const nextItem = useMemo(() => {
    if (!courseStructure.length || !assignmentId) return undefined;
    const flat = flattenCourseStructure(courseStructure);
    const currentIndex = flat.findIndex(
      (item) => item.type === 'assignment' && item.id === assignmentId,
    );
    if (currentIndex === -1) return undefined;
    return flat[currentIndex + 1] ?? null;
  }, [courseStructure, assignmentId]);

  const isFacilitator = typeof window !== 'undefined' && window.location.pathname.startsWith('/dashboard/facilitator');
  const baseCourseUrl = isFacilitator ? `/dashboard/facilitator/courses/${slug}` : `/dashboard/student/courses/${slug}`;

  const goToNext = () => {
    if (!slug) return;
    if (nextItem) {
      navigate(buildItemUrl(slug, nextItem));
    } else {
      if (!isFacilitator) fireConfetti();
      toast.success(isFacilitator ? 'End of curriculum preview reached' : '🎉 Course completed! Great work!');
      setTimeout(() => navigate(baseCourseUrl), 800);
    }
  };

  const fetchAssignment = async () => {
    if (!assignmentId) return;
    try {
      setLoading(true);
      setError(false);
      const res = await apiClient.get<{
        success: boolean;
        data: AssignmentDetail;
      }>(`/students/assignments/${assignmentId}`);
      const data = res.data.data;
      setAssignment(data);

      const rawAvailable = Array.isArray(data.allowed_submission_types) && data.allowed_submission_types.length > 0
        ? data.allowed_submission_types
        : ALL_SUBMISSION_TYPES;
      const validAvailable = rawAvailable.filter((t) => t in SUBMISSION_TYPE_CONFIGS);
      const available: SubmissionType[] = validAvailable.length > 0 ? [...validAvailable] : [...ALL_SUBMISSION_TYPES];

      // Universal requirement: direct file uploading is accessible for every evaluator and assignment
      if (!available.includes('file')) {
        available.unshift('file');
      }

      if (data.submission_type && available.includes(data.submission_type)) {
        setActiveType(data.submission_type);
      } else if (available.length > 0) {
        setActiveType(available[0]);
      }

      if (data.submission_link) {
        setSolutionUrl(data.submission_link);
      }
    } catch {
      setError(true);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    fetchAssignment();
  }, [assignmentId]);

  const allowedTypes: SubmissionType[] = useMemo(() => {
    const raw = Array.isArray(assignment?.allowed_submission_types) && assignment.allowed_submission_types.length > 0
      ? assignment.allowed_submission_types
      : ALL_SUBMISSION_TYPES;
    const valid = raw.filter((t) => t in SUBMISSION_TYPE_CONFIGS);
    const list: SubmissionType[] = valid.length > 0 ? [...valid] : [...ALL_SUBMISSION_TYPES];
    if (!list.includes('file')) {
      list.unshift('file');
    }
    return list;
  }, [assignment?.allowed_submission_types]);

  const handleTypeSelect = (type: SubmissionType) => {
    setActiveType(type);
    setUrlValidationError(null);
    if (assignment?.submission_type === type && assignment.submission_link) {
      setSolutionUrl(assignment.submission_link);
    } else {
      setSolutionUrl('');
    }
  };

  const handleUrlChange = (value: string) => {
    setSolutionUrl(value);
    if (!value.trim()) {
      setUrlValidationError(null);
      return;
    }
    const validator = SUBMISSION_REGEX[activeType];
    if (validator && !validator.pattern.test(value.trim())) {
      setUrlValidationError(`Invalid format. Example: ${validator.example}`);
    } else {
      setUrlValidationError(null);
    }
  };

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file) {
      if (file.size > 100 * 1024 * 1024) {
        toast.error('File size must be under 100MB');
        return;
      }
      setSelectedFile(file);
    }
  };

  const onDrop = (e: React.DragEvent) => {
    e.preventDefault();
    const file = e.dataTransfer.files[0];
    if (file) {
      if (file.size > 100 * 1024 * 1024) {
        toast.error('File size must be under 100MB');
        return;
      }
      setSelectedFile(file);
    }
  };

  const handleSubmit = async () => {
    if (activeType === 'file') {
      if (!selectedFile && !assignment?.submission_file_url) {
        toast.error('Please select a file to upload');
        return;
      }
      if (!selectedFile && isSubmitted && assignment?.submission_type === 'file') {
        toast.error('Please select a new file to update your submission');
        return;
      }
    } else {
      if (!solutionUrl.trim()) {
        toast.error(`Please enter your ${currentTypeConfig.label} URL`);
        return;
      }
      const validator = SUBMISSION_REGEX[activeType];
      if (validator && !validator.pattern.test(solutionUrl.trim())) {
        toast.error(`Please provide a valid ${currentTypeConfig.shortLabel} URL`);
        return;
      }

      // Pre-submission URL Permission Guard
      const guardResult = await checkUrl(solutionUrl, true);
      if (guardResult.verdict === 'DEFINITE_RESTRICTED') {
        toast.error(
          guardResult.message || 'Access Denied: Your document is private. Please update sharing permissions before submitting.'
        );
        return;
      }
      if (guardResult.verdict === 'SSRF_BLOCKED' || guardResult.verdict === 'INVALID_URL') {
        toast.error(guardResult.message || 'Invalid submission link.');
        return;
      }
    }

    try {
      setSubmitting(true);
      const formData = new FormData();
      formData.append('submission_type', activeType);

      if (activeType === 'file') {
        if (selectedFile) {
          formData.append('submission_file', selectedFile);
        }
      } else {
        formData.append('submission_link', solutionUrl.trim());
      }
      for (const shot of screenshotFiles.slice(0, 5)) {
        formData.append('screenshots', shot);
      }

      const res = await apiClient.post<{
        success: boolean;
        data: Partial<AssignmentDetail>;
      }>(`/students/assignments/${assignmentId}/submit`, formData);

      setAssignment((prev) => (prev ? { ...prev, ...res.data.data } : prev));
      setSelectedFile(null);
      setScreenshotFiles([]);
      toast.success(isSubmitted ? 'Submission updated successfully!' : 'Assignment submitted successfully!');
      notifyCourseProgressUpdated();
    } catch (error) {
      toast.error(getErrorMessage(error, 'Failed to submit assignment'));
    } finally {
      setSubmitting(false);
    }
  };

  if (loading) {
    return (
      <div className='flex h-[60vh] items-center justify-center'>
        <Loader2 className='h-10 w-10 animate-spin text-[#333D7C]' />
      </div>
    );
  }

  if (error || !assignment) {
    return (
      <div className='flex h-[60vh] flex-col items-center justify-center gap-3 p-10 text-center'>
        <XCircle className='h-12 w-12 text-red-400' />
        <p className='text-lg font-semibold text-slate-700'>Failed to load assignment</p>
        <p className='text-sm text-slate-500'>Please try refreshing the page.</p>
      </div>
    );
  }

  const isSubmitted = Boolean(assignment.submission_link || assignment.submission_file_url);
  const currentTypeConfig = SUBMISSION_TYPE_CONFIGS[activeType] || SUBMISSION_TYPE_CONFIGS.file;

  return (
    <div className='p-4 sm:p-6 md:p-8 max-w-4xl mx-auto space-y-6 sm:space-y-8'>
      {/* Header */}
      <header className='space-y-3'>
        <div className='flex items-start gap-3'>
          <div className='w-10 h-10 sm:w-11 sm:h-11 rounded-2xl bg-[#333D7C]/10 text-[#333D7C] flex items-center justify-center shrink-0 mt-0.5'>
            <ClipboardList className='h-5 w-5' />
          </div>
          <h1 className='text-2xl sm:text-3xl font-bold text-[#1e293b] leading-tight'>
            {assignment.title}
          </h1>
        </div>
        <div className='flex flex-wrap gap-1.5 sm:gap-2'>
          <Badge className='bg-[#333D7C]/10 text-[#333D7C] border-none text-xs'>Assignment</Badge>
          <Badge className='bg-slate-100 text-slate-600 border-none text-xs'>
            Max: {assignment.max_score} pts
          </Badge>
          {assignment.unit_title && (
            <Badge className='bg-slate-100 text-slate-500 border-none text-xs'>
              {assignment.unit_title}
            </Badge>
          )}
          {assignment.evaluator_type && (
            <Badge className='bg-indigo-50 text-indigo-700 border-indigo-200 text-xs font-semibold uppercase'>
              {assignment.evaluator_type} Evaluator
            </Badge>
          )}
          {isSubmitted && (
            <Badge className='bg-emerald-50 text-emerald-700 border-none text-xs'>
              <CheckCircle2 className='h-3 w-3 mr-1' />
              Submitted
            </Badge>
          )}
        </div>
      </header>

      {/* Instructions */}
      <Card className='overflow-hidden rounded-2xl sm:rounded-[2rem] border border-slate-100 shadow-sm p-0'>
        <div className='px-4 sm:px-8 pt-5 sm:pt-6'>
          <p className='text-xs font-semibold uppercase tracking-widest text-slate-400'>Instructions</p>
          <p className='text-xs sm:text-sm text-slate-500 mt-0.5'>Read carefully before submitting</p>
        </div>
        <div className='px-4 py-5 sm:px-8 sm:py-6'>
          <FormattedContent
            content={assignment.instructions}
            className='prose prose-slate max-w-full overflow-x-auto text-sm sm:text-base lg:prose-lg'
            fallback={<p className='italic text-slate-400 text-sm'>No instructions provided.</p>}
          />
        </div>
      </Card>

      {/* Grading Rubric */}
      {assignment.rubric && (
        <AssignmentRubricsViewer rubric={assignment.rubric} maxScore={assignment.max_score} />
      )}

      {/* Test Cases */}
      {assignment.test_cases && (
        <AssignmentTestCasesViewer
          testCases={assignment.test_cases}
          evaluatorType={assignment.evaluator_type}
          isStaff={false}
        />
      )}

      {/* Evaluation Results / Status Card */}
      <AssignmentEvaluationStatusCard
        evaluation={assignment.evaluation}
        submittedAt={assignment.submitted_at}
        updatedAt={assignment.updated_at}
        submissionLink={assignment.submission_link}
        submissionFileName={assignment.submission_file_name}
        onOpenFeedbackModal={() => setFeedbackModalOpen(true)}
        onRefresh={fetchAssignment}
        isRefreshing={loading}
        resultId={!isFacilitator ? assignment.evaluation_result_id : null}
        recheckStatus={assignment.student_recheck_status}
        recheckComment={assignment.student_recheck_comment}
        onRequestRecheck={
          !isFacilitator && assignment.evaluation_result_id
            ? async (comment) => {
                try {
                  await apiClient.post(`/evaluations/results/${assignment.evaluation_result_id}/recheck`, { comment });
                  toast.success('Re-check comment sent to facilitator');
                  await fetchAssignment();
                } catch (err: any) {
                  toast.error(err?.response?.data?.message || 'Failed to send re-check request');
                  throw err;
                }
              }
            : undefined
        }
      />

      {/* Submission Card */}
      <Card className='overflow-hidden rounded-2xl sm:rounded-[2rem] border border-slate-100 shadow-sm p-0'>
        <div className='px-4 sm:px-8 pt-5 sm:pt-6'>
          <p className='text-xs font-semibold uppercase tracking-widest text-slate-400'>Your Submission</p>
          <p className='text-xs sm:text-sm text-slate-500 mt-0.5'>
            {isSubmitted
              ? 'Already submitted — you can resubmit or update your deliverable below'
              : 'Choose an accepted submission method and deliver your work'}
          </p>
        </div>

        <div className='px-4 py-5 sm:px-8 sm:py-6 space-y-4'>
          {/* Method Tabs if multiple options allowed */}
          {allowedTypes.length > 1 && (
            <div className='space-y-1.5'>
              <p className='text-xs font-medium text-slate-500'>Choose submission method:</p>
              <div className='grid grid-cols-2 sm:grid-cols-3 gap-1.5 bg-slate-100 p-1.5 rounded-xl'>
                {allowedTypes.map((type) => {
                  const cfg = SUBMISSION_TYPE_CONFIGS[type];
                  const isSelected = activeType === type;
                  return (
                    <button
                      key={type}
                      type='button'
                      onClick={() => handleTypeSelect(type)}
                      className={`flex items-center justify-center gap-1.5 py-2 px-2 text-xs font-semibold rounded-lg transition-all ${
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
          )}

          {/* Cloud Permissions Warning */}
          {(currentTypeConfig.requiresPermissionsWarning ||
            /drive\.google\.com|docs\.google\.com|1drv\.ms|onedrive\.live\.com|sharepoint\.com/i.test(solutionUrl)) && (
            <div className='flex items-start gap-2.5 p-3 rounded-xl bg-amber-50 border border-amber-200/80 text-amber-800 text-xs'>
              <AlertTriangle className='w-4 h-4 text-amber-600 shrink-0 mt-0.5' />
              <div>
                <span className='font-semibold'>Sharing Permission Notice:</span> If submitting via Google Sheets, Google Drive, or OneDrive, ensure your link is set to{' '}
                <span className='font-semibold underline'>&quot;Anyone with the link can view&quot;</span> without requiring sign-in or access requests. You can also upload your file directly.
              </div>
            </div>
          )}

          {/* Input Area Based on Selected Method */}
          {activeType === 'file' ? (
            <div
              onClick={() => fileInputRef.current?.click()}
              onDragOver={(e) => e.preventDefault()}
              onDrop={onDrop}
              className={`border-2 border-dashed rounded-2xl p-6 sm:p-8 text-center space-y-3 transition-all group cursor-pointer ${
                selectedFile
                  ? 'border-emerald-400 bg-emerald-50/50'
                  : 'border-slate-200 hover:border-[#333D7C] hover:bg-slate-50/50'
              }`}
            >
              <input
                type='file'
                className='hidden'
                ref={fileInputRef}
                onChange={handleFileChange}
                accept='.pdf,.docx,.doc,.txt,.xlsx,.xls,.pptx,.ppt,.zip,.rar,.sql,.py,.js,.pbix'
              />
              <div
                className={`w-12 h-12 rounded-2xl flex items-center justify-center mx-auto transition-transform group-hover:scale-110 ${
                  selectedFile ? 'bg-emerald-100 text-emerald-600' : 'bg-[#333D7C]/10 text-[#333D7C]'
                }`}
              >
                <Upload className='w-5 h-5' />
              </div>
              <div className='space-y-1'>
                <p className='text-xs sm:text-sm font-semibold text-[#1e293b] break-all'>
                  {selectedFile
                    ? selectedFile.name
                    : assignment.submission_file_name
                    ? `Current: ${assignment.submission_file_name}`
                    : 'Click to upload or drag and drop your deliverable'}
                </p>
                <p className='text-[11px] sm:text-xs text-slate-400'>
                  {selectedFile
                    ? `${(selectedFile.size / 1024 / 1024).toFixed(2)} MB`
                    : 'PDF, DOCX, XLSX, PBIX, PPTX, ZIP (Max 100MB)'}
                </p>
              </div>
            </div>
          ) : (
            <div className='space-y-2'>
              <div className='relative'>
                <div className='absolute left-3.5 top-3.5 text-lg select-none'>
                  {currentTypeConfig.emoji}
                </div>
                <textarea
                  value={solutionUrl}
                  onChange={(e) => handleUrlChange(e.target.value)}
                  placeholder={currentTypeConfig.placeholder}
                  className={`w-full rounded-2xl border-2 px-11 py-3 text-xs sm:text-sm outline-none transition-all placeholder:text-slate-300 min-h-24 resize-none ${
                    urlValidationError
                      ? 'border-red-300 bg-red-50/20 focus:border-red-500'
                      : 'border-slate-100 focus:border-[#333D7C]'
                  }`}
                />
              </div>
              {urlValidationError ? (
                <p className='text-xs text-red-500 font-medium px-1 flex items-center gap-1'>
                  <span>⚠️</span> {urlValidationError}
                </p>
              ) : (
                <p className='text-[11px] text-slate-400 italic px-1'>
                  {currentTypeConfig.helperText}
                </p>
              )}
              <UrlPermissionStatusBanner
                status={permissionStatus}
                onRecheck={recheck}
              />
            </div>
          )}

          {/* Optional Screenshots (PNG/JPG) */}
          <div className='space-y-1'>
            <label className='block text-xs font-semibold text-slate-600'>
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
              <p className='text-[11px] text-indigo-700'>
                {screenshotFiles.length} screenshot(s): {screenshotFiles.map((f) => f.name).join(', ')}
              </p>
            )}
          </div>

          {/* Active Deliverable Summary */}
          {isSubmitted && (
            <div className='p-3.5 rounded-xl bg-slate-50 border border-slate-200/70 space-y-1.5'>
              <div className='flex items-center justify-between text-xs text-slate-500'>
                <span className='font-medium'>
                  {assignment.updated_at && assignment.submitted_at && new Date(assignment.updated_at).getTime() > new Date(assignment.submitted_at).getTime() + 1000
                    ? 'Last Updated:'
                    : 'Submitted On:'}
                </span>
                <span>
                  {assignment.updated_at || assignment.submitted_at
                    ? new Date(assignment.updated_at || assignment.submitted_at!).toLocaleString()
                    : 'Recently'}
                </span>
              </div>
              {assignment.submission_type && (
                <div className='flex items-center justify-between text-xs text-slate-500'>
                  <span className='font-medium'>Submitted Via:</span>
                  <span className='font-semibold text-slate-700 capitalize flex items-center gap-1'>
                    <span>{SUBMISSION_TYPE_CONFIGS[assignment.submission_type]?.emoji || '📄'}</span>
                    <span>{SUBMISSION_TYPE_CONFIGS[assignment.submission_type]?.label || assignment.submission_type}</span>
                  </span>
                </div>
              )}
              {assignment.submission_link && (
                <div className='flex items-center justify-between gap-2 text-xs'>
                  <span className='text-slate-500 truncate'>Link:</span>
                  <a
                    href={assignment.submission_link}
                    target='_blank'
                    rel='noopener noreferrer'
                    className='text-[#333D7C] hover:underline font-semibold flex items-center gap-1 truncate'
                  >
                    <span className='truncate max-w-[280px] sm:max-w-md'>{assignment.submission_link}</span>
                    <ExternalLink className='w-3 h-3 shrink-0' />
                  </a>
                </div>
              )}
              {assignment.submission_file_url && (
                <div className='flex items-center justify-between gap-2 text-xs'>
                  <span className='text-slate-500'>File:</span>
                  <a
                    href={assignment.submission_file_url}
                    target='_blank'
                    rel='noopener noreferrer'
                    className='text-[#333D7C] hover:underline font-semibold flex items-center gap-1'
                  >
                    <FileText className='w-3 h-3' />
                    <span className='truncate'>{assignment.submission_file_name || 'Download Deliverable'}</span>
                  </a>
                </div>
              )}
            </div>
          )}

          {isFacilitator ? (
            <div className='flex items-center justify-between p-4 bg-amber-500/10 border border-amber-500/20 rounded-xl text-amber-800 dark:text-amber-300 text-sm'>
              <span className='font-semibold'>Instructor Preview: Student submissions are disabled in preview mode.</span>
              <Badge variant='outline' className='bg-amber-100 dark:bg-amber-950 text-amber-800 dark:text-amber-300 border-amber-300'>Preview Mode</Badge>
            </div>
          ) : (
            <div className='flex justify-end pt-2'>
              <Button
                onClick={handleSubmit}
                loading={submitting}
                disabled={activeType !== 'file' && (permissionStatus.verdict === 'DEFINITE_RESTRICTED' || permissionStatus.isChecking)}
                className='bg-[#333D7C] hover:bg-[#2a3268] h-11 px-8 font-semibold w-full sm:w-auto shadow-sm disabled:opacity-50'
              >
                {isSubmitted ? 'Update Submission' : 'Submit Assignment'}
              </Button>
            </div>
          )}
        </div>
      </Card>

      {(isSubmitted || isFacilitator) && nextItem !== undefined && (
        <div className='flex justify-end'>
          <Button
            onClick={goToNext}
            className='bg-emerald-600 hover:bg-emerald-700 gap-2 h-11 px-6 font-semibold w-full sm:w-auto min-h-[44px]'
          >
            {nextItem ? (
              <span className='flex items-center gap-1.5 truncate'>
                <span className='truncate'>Next: {nextItem.title}</span>
                <ArrowRight className='h-4 w-4 shrink-0' />
              </span>
            ) : (
              <>
                {isFacilitator ? 'Back to Course' : 'Finish Course'}
                <PartyPopper className='h-4 w-4 shrink-0' />
              </>
            )}
          </Button>
        </div>
      )}

      {/* Detailed Rubric & Breakdown Modal */}
      <StudentAssignmentFeedbackModal
        isOpen={feedbackModalOpen}
        onClose={() => setFeedbackModalOpen(false)}
        assignment={overviewItem}
      />
    </div>
  );
}

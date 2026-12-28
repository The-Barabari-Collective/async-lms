import { useEffect, useRef, useState } from 'react';
import { useLocation, useNavigate, useSearchParams } from 'react-router';
import {
  ArrowLeft,
  Upload,
  Plus,
  Trash2,
  Loader2,
  Sparkles,
  Eye,
  Check,
  Users,
  ChevronDown,
  Search,
  Copy,
  AlertCircle,
  CheckCircle2,
  Crown,
  Maximize2,
} from 'lucide-react';
import MarkdownEditor from '@/components/common/MarkdownEditor';
import AdminAssignmentPreviewModal from '@/components/common/admin/AdminAssignmentPreviewModal';
import { PowerBiReferenceTools } from '@/components/common/assignment/PowerBiReferenceTools';
import GroupFormationBoardModal, {
  splitStudentsIntoGroups,
  type DraftGroupCard,
  type GroupStudent,
} from './GroupFormationBoardModal';
import apiClient from '@/services/api';
import { batchTasksApi, type BatchTaskType } from '@/services/batchTasks';
import { ALL_SUBMISSION_TYPES, type SubmissionType } from '@/utils/types';
import { FormattedContent } from '@/utils/contentFormat';
import toast from 'react-hot-toast';

interface SimpleOption {
  id: string;
  label: string;
}

interface ProblemStatementDraft {
  id: string;
  title: string;
  description: string;
  instructionUrl: string;
  instructionName: string;
  evaluator_type: string;
  referenceDocUrl: string;
  maxScore: string;
  rubricViewMode: 'json' | 'builder';
  rubrics: { id: number; criteria: string; description: string; maxScore: number }[];
  rubricJson: string;
  testCaseViewMode: 'json' | 'builder';
  testCases: { id: number; input: string; output: string; score: number }[];
  testCasesJson: string;
}

function extractReferenceDocUrl(raw: unknown): string {
  if (!raw) return '';
  let obj: any = raw;
  if (typeof obj === 'string') {
    try { obj = JSON.parse(obj); } catch { return ''; }
  }
  return String(obj?.referencePack?.sourceUrl || obj?.referenceDocUrl || '');
}

const DEFAULT_RUBRIC_ITEMS = [
  { id: 1, criteria: 'Correctness & Functionality', description: 'Fulfills primary requirements and handles edge cases.', maxScore: 50 },
  { id: 2, criteria: 'Structure & Quality', description: 'Clean formatting, modular architecture, and standards.', maxScore: 50 },
];

const DEFAULT_RUBRIC_JSON = JSON.stringify(
  DEFAULT_RUBRIC_ITEMS.map((r) => ({ name: r.criteria, description: r.description, weight: r.maxScore })),
  null,
  2,
);

const DEFAULT_TEST_CASES_JSON = '';
const REQUIRES_TEST_CASES = new Set(['JS', 'PYTHON', 'EXCEL', 'SQL', 'POWERBI']);

function createEmptyStatement(idx = 0): ProblemStatementDraft {
  return {
    id: `${Date.now()}-${idx}`,
    title: '',
    description: '',
    instructionUrl: '',
    instructionName: '',
    evaluator_type: '',
    referenceDocUrl: '',
    maxScore: '100',
    rubricViewMode: 'json',
    rubrics: DEFAULT_RUBRIC_ITEMS.map((r, i) => ({ ...r, id: Date.now() + i })),
    rubricJson: DEFAULT_RUBRIC_JSON,
    testCaseViewMode: 'json',
    testCases: [],
    testCasesJson: DEFAULT_TEST_CASES_JSON,
  };
}

interface ParsedQuizQuestion {
  question_text: string;
  options: { id: string; text: string }[];
  correct_option_id: string;
  marks: number;
}

const TASK_TYPE_OPTIONS: { id: BatchTaskType; label: string }[] = [
  { id: 'assignment', label: 'College Assignment' },
  { id: 'project', label: 'Group Project' },
  { id: 'weekly_task', label: 'Weekly / Minor Task' },
  { id: 'hackathon', label: 'Hackathon' },
  { id: 'quiz', label: 'Classroom Quiz' },
];

/**
 * Parses a curriculum-style Markdown (.md) quiz file into MCQ questions + answer keys.
 * Supports: "## Q1. Question text", "- A) Option", "**Answer:** B" (or "Answer: B").
 */
function parseQuizMarkdown(mdText: string): ParsedQuizQuestion[] {
  const blocks = mdText.split(/\n(?=##\s+|Q\d+[\.\):])/i).map((b) => b.trim()).filter(Boolean);
  const parsed: ParsedQuizQuestion[] = [];

  for (const block of blocks) {
    const lines = block.split('\n').map((l) => l.trim()).filter(Boolean);
    if (lines.length < 3) continue;
    const questionText = lines[0].replace(/^#+\s*/, '').replace(/^Q\d+[\.\):]\s*/i, '').trim();
    const options: { id: string; text: string }[] = [];
    let correctId = 'A';

    for (let i = 1; i < lines.length; i++) {
      const optMatch = lines[i].match(/^[-*]?\s*([A-Da-d])[\.\)]\s*(.+)$/);
      if (optMatch) {
        options.push({ id: optMatch[1].toUpperCase(), text: optMatch[2].trim() });
        continue;
      }
      const ansMatch = lines[i].match(/\*?\*?Answer\*?\*?:\s*([A-Da-d])/i);
      if (ansMatch) {
        correctId = ansMatch[1].toUpperCase();
      }
    }

    if (questionText && options.length >= 2) {
      parsed.push({ question_text: questionText, options, correct_option_id: correctId, marks: 1 });
    }
  }
  return parsed;
}

const QUIZ_JSON_TEMPLATE = JSON.stringify(
  [
    {
      question_text: 'What keyword declares a block-scoped variable?',
      question_type: 'multiple_choice',
      points: 1,
      explanation: 'let is block-scoped, var is function-scoped.',
      options: [
        { option_text: 'var', is_correct: false },
        { option_text: 'let', is_correct: true },
        { option_text: 'const', is_correct: false },
        { option_text: 'def', is_correct: false },
      ],
    },
    {
      question_text: 'const variables can be reassigned.',
      question_type: 'true_false',
      points: 1,
      correct_answer: 'False',
    },
  ],
  null,
  2,
);

function parseQuizJson(raw: string): ParsedQuizQuestion[] {
  const data = JSON.parse(raw);
  if (!Array.isArray(data) || data.length === 0) {
    throw new Error('JSON must be a non-empty array [ ... ]');
  }

  return data.map((q, idx) => {
    const qText = String(q?.question_text || '').trim();
    if (!qText) throw new Error(`Question ${idx + 1} is missing "question_text"`);

    const marks = Number(q?.points ?? q?.marks ?? 1);
    const qType = q?.question_type;

    if (qType === 'true_false') {
      const correctAns = String(q?.correct_answer || '').toLowerCase();
      if (correctAns !== 'true' && correctAns !== 'false') {
        throw new Error(`Question ${idx + 1}: true_false requires "correct_answer" ("True" or "False")`);
      }
      return {
        question_text: qText,
        options: [
          { id: 'A', text: 'True' },
          { id: 'B', text: 'False' },
        ],
        correct_option_id: correctAns === 'true' ? 'A' : 'B',
        marks: Number.isFinite(marks) && marks > 0 ? marks : 1,
      };
    }

    if (qType && qType !== 'multiple_choice') {
      throw new Error(`Question ${idx + 1}: unsupported question_type "${qType}" (use "multiple_choice" or "true_false")`);
    }

    if (!Array.isArray(q?.options) || q.options.length < 2) {
      throw new Error(`Question ${idx + 1} needs an "options" array with at least 2 items`);
    }

    let correctId = String(q?.correct_option_id || '').toUpperCase();
    const mappedOptions = q.options.map((opt: { id?: string; text?: string; option_text?: string; is_correct?: boolean }, optIdx: number) => {
      const id = String(opt?.id || String.fromCharCode(65 + optIdx)).toUpperCase();
      const text = String(opt?.option_text ?? opt?.text ?? '').trim();
      if (!text) throw new Error(`Question ${idx + 1}, option ${id} is empty`);
      if (opt?.is_correct) correctId = id;
      return { id, text };
    });

    if (!correctId || !mappedOptions.some((o: { id: string }) => o.id === correctId)) {
      throw new Error(`Question ${idx + 1} must mark one option with "is_correct": true`);
    }

    return {
      question_text: qText,
      options: mappedOptions,
      correct_option_id: correctId,
      marks: Number.isFinite(marks) && marks > 0 ? marks : 1,
    };
  });
}

function toIstInput(iso: string): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(new Date(iso));
  const get = (t: string) => parts.find((p) => p.type === t)?.value || '00';
  const hh = get('hour') === '24' ? '00' : get('hour');
  return `${get('year')}-${get('month')}-${get('day')}T${hh}:${get('minute')}`;
}

function fromIstInput(val: string): string {
  return new Date(val.length === 16 ? `${val}:00+05:30` : val).toISOString();
}

export default function CreateBatchTaskPage() {
  const navigate = useNavigate();
  const location = useLocation();
  const state = (location.state as { defaultType?: BatchTaskType } | null) || {};
  const basePath = location.pathname.includes('/dashboard/admin') ? '/dashboard/admin' : '/dashboard/facilitator';

  const [taskType, setTaskType] = useState<BatchTaskType>(state.defaultType || 'assignment');
  const [title, setTitle] = useState('');
  const [assignmentDescription, setAssignmentDescription] = useState('');
  const [courseId, setCourseId] = useState('');
  const [topicId, setTopicId] = useState('');
  const [selectedColleges, setSelectedColleges] = useState<string[]>([]);
  const [selectedBatches, setSelectedBatches] = useState<string[]>([]);

  // Timing
  const [dueAt, setDueAt] = useState('');
  const [startAt, setStartAt] = useState('');
  const [endAt, setEndAt] = useState('');
  const [graceMinutes, setGraceMinutes] = useState('0');

  // Evaluation & Rubrics & Test Cases
  const [instructionUrl, setInstructionUrl] = useState('');
  const [instructionName, setInstructionName] = useState('');
  const [uploadingDoc, setUploadingDoc] = useState(false);
  const [evaluatorType, setEvaluatorType] = useState('');
  const [referenceDocUrl, setReferenceDocUrl] = useState('');
  const [weightage, setWeightage] = useState('100');
  const [enablePlagiarism, setEnablePlagiarism] = useState(false);
  const [rubricViewMode, setRubricViewMode] = useState<'json' | 'builder'>('json');
  const [rubrics, setRubrics] = useState<{ id: number; criteria: string; description: string; maxScore: number }[]>([
    { id: 1, criteria: 'Correctness & Functionality', description: 'Fulfills primary requirements and handles edge cases.', maxScore: 50 },
    { id: 2, criteria: 'Structure & Quality', description: 'Clean formatting, modular architecture, and standards.', maxScore: 50 },
  ]);
  const [rubricJson, setRubricJson] = useState('[\n  {\n    "name": "Correctness & Functionality",\n    "description": "Fulfills primary requirements and handles edge cases.",\n    "weight": 50\n  },\n  {\n    "name": "Structure & Quality",\n    "description": "Clean formatting, modular architecture, and standards.",\n    "weight": 50\n  }\n]');
  const [testCaseViewMode, setTestCaseViewMode] = useState<'json' | 'builder'>('json');
  const [testCases, setTestCases] = useState<{ id: number; input: string; output: string; score: number }[]>([]);
  const [testCasesJson, setTestCasesJson] = useState('');
  const [allowedTypes, setAllowedTypes] = useState<SubmissionType[]>(['file', 'github', 'url']);

  // Group Project / Hackathon state
  const [groupSize, setGroupSize] = useState('5');
  const [autoBuildGroups, setAutoBuildGroups] = useState(true);
  const [leaderOnlySubmit, setLeaderOnlySubmit] = useState(false);
  const [eligibleStudents, setEligibleStudents] = useState<GroupStudent[]>([]);
  const [loadingStudents, setLoadingStudents] = useState(false);
  const [studentLoadError, setStudentLoadError] = useState('');
  const [draftGroups, setDraftGroups] = useState<DraftGroupCard[]>([]);
  const [groupBoardOpen, setGroupBoardOpen] = useState(false);
  const [statements, setStatements] = useState<ProblemStatementDraft[]>(() => [createEmptyStatement(0)]);

  // Quiz .md / JSON state
  const [quizInputMode, setQuizInputMode] = useState<'md' | 'json'>('md');
  const [quizQuestions, setQuizQuestions] = useState<ParsedQuizQuestion[]>([]);
  const [quizFileName, setQuizFileName] = useState('');
  const [quizJsonRaw, setQuizJsonRaw] = useState('');
  const [quizJsonError, setQuizJsonError] = useState('');
  const [quizTemplateCopied, setQuizTemplateCopied] = useState(false);
  const [quizInstructionPreview, setQuizInstructionPreview] = useState(false);
  const [quizQuestionsDirty, setQuizQuestionsDirty] = useState(false);

  // Dropdown options
  const [courses, setCourses] = useState<SimpleOption[]>([]);
  const [topics, setTopics] = useState<SimpleOption[]>([]);
  const [colleges, setColleges] = useState<SimpleOption[]>([]);
  const [batches, setBatches] = useState<string[]>([]);
  const [evaluators, setEvaluators] = useState<{ id: string; label: string }[]>([]);

  const [genRubricLoading, setGenRubricLoading] = useState(false);
  const [genTestsLoading, setGenTestsLoading] = useState(false);
  const [previewOpen, setPreviewOpen] = useState(false);
  const [submitting, setSubmitting] = useState(false);

  const [searchParams] = useSearchParams();
  const editParam = searchParams.get('edit') || '';
  const editTaskIds = editParam.split(',').map((s) => s.trim()).filter(Boolean);
  const isEditMode = editTaskIds.length > 0;
  const isBulkEdit = editTaskIds.length > 1;
  const [loadingEdit, setLoadingEdit] = useState(false);
  const preserveEditGroupsRef = useRef(false);
  const [groupsDirty, setGroupsDirty] = useState(false);

  useEffect(() => {
    if (!isEditMode || editTaskIds.length === 0) return;
    let cancelled = false;
    setLoadingEdit(true);
    batchTasksApi
      .getManageDetail(editTaskIds[0])
      .then((res) => {
        if (cancelled) return;
        const { task: t, statements: stmts, college_targets: tgts, groups: grps, quiz_questions: qqs } = res.data.data;
        setTaskType(t.task_type);
        setTitle(t.title || '');
        setAssignmentDescription(String(t.description || ''));
        setInstructionUrl(String(t.instruction_file_url || ''));
        setInstructionName(String(t.instruction_file_name || ''));
        setCourseId(String(t.subject_id || ''));
        setTopicId(String(t.topic_id || ''));
        setEvaluatorType(String(t.evaluator_type || '').toUpperCase());
        setGraceMinutes(String(t.grace_minutes ?? 0));
        setLeaderOnlySubmit(Boolean(t.leader_only_submit));
        setEnablePlagiarism(Boolean(t.plagiarism_check_enabled));
        if (t.due_at) setDueAt(toIstInput(String(t.due_at)));
        if (t.start_at) setStartAt(toIstInput(String(t.start_at)));
        if (t.end_at) setEndAt(toIstInput(String(t.end_at)));
        if (Array.isArray(t.allowed_deliverables) && t.allowed_deliverables.length > 0) {
          setAllowedTypes(t.allowed_deliverables as SubmissionType[]);
        }
        if (t.rubric) {
          const rStr = typeof t.rubric === 'string' ? t.rubric : JSON.stringify(t.rubric, null, 2);
          setRubricJson(rStr);
          try {
            const arr = typeof t.rubric === 'string' ? JSON.parse(t.rubric) : t.rubric;
            if (Array.isArray(arr)) {
              setRubrics(
                arr.map((item: Record<string, unknown>, i: number) => ({
                  id: Date.now() + i,
                  criteria: String(item.name || item.criteria || `Criterion ${i + 1}`),
                  description: String(item.description || ''),
                  maxScore: Number(item.weight ?? item.maxScore ?? item.max ?? 20),
                })),
              );
            }
          } catch {}
        }
        if (t.test_cases) {
          const tcStr = typeof t.test_cases === 'string' ? t.test_cases : JSON.stringify(t.test_cases, null, 2);
          setTestCasesJson(tcStr);
          setReferenceDocUrl(extractReferenceDocUrl(t.test_cases));
        }
        if (Array.isArray(tgts) && tgts.length > 0) {
          setSelectedColleges(Array.from(new Set(tgts.map((x) => x.college_id).filter(Boolean))));
          setSelectedBatches(Array.from(new Set(tgts.map((x) => x.grad_year).filter((y): y is string => Boolean(y)))));
        }
        if (Array.isArray(stmts) && stmts.length > 0) {
          setStatements(
            stmts.map((st, idx) => {
              const rRaw = st.rubric_json ? JSON.stringify(st.rubric_json, null, 2) : DEFAULT_RUBRIC_JSON;
              const tcRaw = st.test_cases_json ? JSON.stringify(st.test_cases_json, null, 2) : '';
              let parsedR = DEFAULT_RUBRIC_ITEMS.map((r, i) => ({ ...r, id: Date.now() + i }));
              if (Array.isArray(st.rubric_json)) {
                parsedR = (st.rubric_json as Record<string, unknown>[]).map((item, i) => ({
                  id: Date.now() + idx * 100 + i,
                  criteria: String(item.name || item.criteria || `Criterion ${i + 1}`),
                  description: String(item.description || ''),
                  maxScore: Number(item.weight ?? item.maxScore ?? 20),
                }));
              }
              return {
                id: String(st.id || `${Date.now()}-${idx}`),
                title: String(st.title || ''),
                description: String(st.description || ''),
                instructionUrl: String(st.instruction_file_url || ''),
                instructionName: String(st.instruction_file_name || ''),
                evaluator_type: String(st.evaluator_type || '').toUpperCase(),
                referenceDocUrl: extractReferenceDocUrl(st.test_cases_json),
                maxScore: String(st.max_score ?? 100),
                rubricViewMode: 'json' as const,
                rubrics: parsedR,
                rubricJson: rRaw,
                testCaseViewMode: 'json' as const,
                testCases: [],
                testCasesJson: tcRaw,
              };
            }),
          );
        }
        if (Array.isArray(qqs) && qqs.length > 0) {
          setQuizQuestionsDirty(false);
          setQuizQuestions(
            qqs.map((q) => ({
              question_text: q.question_text,
              options: Array.isArray(q.options) ? q.options : [],
              correct_option_id: String(q.correct_option_id || 'A'),
              marks: Number(q.marks) || 1,
            })),
          );
        }
        if (Array.isArray(grps) && grps.length > 0) {
          preserveEditGroupsRef.current = true;
          setGroupsDirty(false);
          setGroupSize(String(grps[0].max_size || 5));
          setDraftGroups(
            grps.map((g) => ({
              id: g.id,
              name: g.name,
              leaderId: g.leader_id || null,
              statementId: g.statement_id || null,
              students: Array.isArray(g.members)
                ? g.members.map((m) => ({
                    id: m.id,
                    name: m.name,
                    email: String(m.email || ''),
                    college_name: m.college_name || null,
                    grad_year: m.grad_year || null,
                  }))
                : [],
            })),
          );
        }
      })
      .catch(() => {
        if (!cancelled) toast.error('Failed to load task details for editing');
      })
      .finally(() => {
        if (!cancelled) setLoadingEdit(false);
      });
    return () => {
      cancelled = true;
    };
  }, [editParam]);

  // Compact dropdown filter state
  const [collegeMenuOpen, setCollegeMenuOpen] = useState(false);
  const [batchMenuOpen, setBatchMenuOpen] = useState(false);
  const [collegeSearch, setCollegeSearch] = useState('');
  const collegeMenuRef = useRef<HTMLDivElement>(null);
  const batchMenuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const onOutside = (e: MouseEvent) => {
      if (collegeMenuRef.current && !collegeMenuRef.current.contains(e.target as Node)) setCollegeMenuOpen(false);
      if (batchMenuRef.current && !batchMenuRef.current.contains(e.target as Node)) setBatchMenuOpen(false);
    };
    document.addEventListener('mousedown', onOutside);
    return () => document.removeEventListener('mousedown', onOutside);
  }, []);

  useEffect(() => {
    apiClient
      .get('/college-assignments/courses')
      .then((r) => {
        const raw = r.data?.data || [];
        const list = (Array.isArray(raw) ? raw : []).map((c: any) => ({
          id: String(c?.value ?? c?.id ?? ''),
          label: String(c?.label ?? c?.name ?? c?.title ?? ''),
        })).filter((c) => c.id && c.label);
        setCourses(list);
      })
      .catch(() => {});
    apiClient
      .get('/facilitator/colleges')
      .then((r) => {
        const raw = r.data?.data || r.data?.colleges || [];
        const list = (Array.isArray(raw) ? raw : []).map((c: any) => ({
          id: String(c?.id ?? c?.value ?? ''),
          label: String(c?.name ?? c?.label ?? c?.title ?? ''),
        })).filter((c) => c.id && c.label);
        setColleges(list);
      })
      .catch(() => {});
    apiClient
      .get('/evaluations/evaluators')
      .then((r) => {
        const raw = r.data?.data || r.data?.evaluators || [];
        const list = (Array.isArray(raw) ? raw : []).map((ev: any) => ({
          id: String(ev?.id ?? ev?.value ?? ev ?? ''),
          label: String(ev?.label ?? ev?.name ?? ev?.id ?? ev ?? ''),
        }));
        setEvaluators(list.filter((e) => e.id));
      })
      .catch(() => {});
  }, []);

  // Cascade batches when college selection changes
  useEffect(() => {
    const params = selectedColleges.length === 1 ? { college_id: selectedColleges[0] } : undefined;
    apiClient
      .get('/facilitator/batches', { params })
      .then((r) => {
        const raw = r.data?.data || r.data?.batches || [];
        const list = (Array.isArray(raw) ? raw : [])
          .map((item: unknown) => (typeof item === 'string' ? item : String((item as { name?: string; id?: string })?.name ?? (item as { id?: string })?.id ?? '')))
          .filter(Boolean);
        setBatches(list);
      })
      .catch(() => {});
  }, [selectedColleges]);

  useEffect(() => {
    if (taskType !== 'project' && taskType !== 'hackathon') return;
    if (selectedColleges.length === 0) {
      setEligibleStudents([]);
      setDraftGroups([]);
      setStudentLoadError('');
      return;
    }
    let cancelled = false;
    setLoadingStudents(true);
    setStudentLoadError('');
    batchTasksApi
      .previewStudents({
        college_ids: selectedColleges,
        grad_years: selectedBatches,
        subject_id: courseId || null,
      })
      .then((res) => {
        if (cancelled) return;
        const students = res.data?.data || [];
        setEligibleStudents(students);
        if (preserveEditGroupsRef.current) {
          preserveEditGroupsRef.current = false;
        } else {
          setDraftGroups(
            splitStudentsIntoGroups(students, Number(groupSize) || 5, statements, taskType === 'hackathon'),
          );
        }
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          const msg = (err as { response?: { data?: { message?: string } }; message?: string })?.response?.data?.message
            || (err as { message?: string })?.message
            || 'Failed to load students';
          setStudentLoadError(msg);
          setEligibleStudents([]);
          setDraftGroups([]);
        }
      })
      .finally(() => {
        if (!cancelled) setLoadingStudents(false);
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [taskType, selectedColleges, selectedBatches, courseId]);

  const handleResplitGroups = (nextSize: number) => {
    setGroupSize(String(nextSize));
    setGroupsDirty(true);
    setDraftGroups(
      splitStudentsIntoGroups(eligibleStudents, nextSize, statements, taskType === 'hackathon'),
    );
  };

  useEffect(() => {
    setTopicId('');
    if (!courseId) { setTopics([]); return; }
    apiClient
      .get(`/college-assignments/courses/${courseId}/topics`)
      .then((r) => {
        const raw = r.data?.data || [];
        const list = (Array.isArray(raw) ? raw : []).map((t: any) => ({
          id: String(t?.id ?? t?.value ?? ''),
          label: String(t?.title ?? t?.label ?? t?.name ?? ''),
        })).filter((t) => t.id && t.label);
        setTopics(list);
      })
      .catch(() => setTopics([]));
  }, [courseId]);

  const handleInstructionUpload = async (file: File) => {
    setUploadingDoc(true);
    try {
      const fd = new FormData();
      fd.append('file', file);
      const res = await apiClient.post('/college-assignments/upload-instruction', fd);
      setInstructionUrl(res.data?.url || res.data?.data?.url || '');
      setInstructionName(file.name);
      toast.success('Instruction document uploaded');
    } catch {
      toast.error('Failed to upload instruction document');
    } finally {
      setUploadingDoc(false);
    }
  };

  const updateStatement = (idx: number, patch: Partial<ProblemStatementDraft>) => {
    setStatements((prev) => prev.map((s, i) => (i === idx ? { ...s, ...patch } : s)));
  };

  const handleStatementInstructionUpload = async (idx: number, file: File) => {
    setUploadingDoc(true);
    try {
      const fd = new FormData();
      fd.append('file', file);
      const res = await apiClient.post('/college-assignments/upload-instruction', fd);
      updateStatement(idx, {
        instructionUrl: res.data?.url || res.data?.data?.url || '',
        instructionName: file.name,
      });
      toast.success('Instruction document uploaded');
    } catch {
      toast.error('Failed to upload instruction document');
    } finally {
      setUploadingDoc(false);
    }
  };

  const switchStatementRubricMode = (idx: number, mode: 'json' | 'builder') => {
    const stmt = statements[idx];
    if (!stmt || stmt.rubricViewMode === mode) return;
    if (mode === 'builder') {
      try {
        const parsed = JSON.parse(stmt.rubricJson);
        if (Array.isArray(parsed)) {
          updateStatement(idx, {
            rubricViewMode: mode,
            rubrics: parsed.map((r: { name?: string; criteria?: string; description?: string; weight?: number; score?: number; maxScore?: number }, rIdx: number) => ({
              id: Date.now() + rIdx,
              criteria: String(r.name ?? r.criteria ?? ''),
              description: String(r.description ?? ''),
              maxScore: Number(r.weight ?? r.score ?? r.maxScore ?? 10),
            })),
          });
          return;
        }
      } catch {
        // keep existing builder rows
      }
    } else if (stmt.rubrics.length > 0) {
      updateStatement(idx, {
        rubricViewMode: mode,
        rubricJson: JSON.stringify(stmt.rubrics.map((r) => ({ name: r.criteria, description: r.description, weight: r.maxScore })), null, 2),
      });
      return;
    }
    updateStatement(idx, { rubricViewMode: mode });
  };

  const switchStatementTestCaseMode = (idx: number, mode: 'json' | 'builder') => {
    const stmt = statements[idx];
    if (!stmt || stmt.testCaseViewMode === mode) return;
    if (mode === 'builder') {
      try {
        const parsed = JSON.parse(stmt.testCasesJson);
        if (Array.isArray(parsed)) {
          updateStatement(idx, {
            testCaseViewMode: mode,
            testCases: parsed.map((t: { input?: unknown; output?: unknown; expectedOutput?: unknown; score?: number }, tIdx: number) => ({
              id: Date.now() + tIdx,
              input: typeof t.input === 'string' ? t.input : JSON.stringify(t.input ?? ''),
              output: typeof (t.output ?? t.expectedOutput) === 'string' ? String(t.output ?? t.expectedOutput) : JSON.stringify(t.output ?? t.expectedOutput ?? ''),
              score: Number(t.score ?? 10),
            })),
          });
          return;
        }
      } catch {
        // keep existing builder rows
      }
    } else if (stmt.testCases.length > 0) {
      updateStatement(idx, {
        testCaseViewMode: mode,
        testCasesJson: JSON.stringify(stmt.testCases.map((t) => ({ input: t.input, output: t.output, score: t.score })), null, 2),
      });
      return;
    }
    updateStatement(idx, { testCaseViewMode: mode });
  };

  const canGenerateEvaluation = Boolean(evaluatorType && (assignmentDescription.trim() || instructionUrl));

  const handleAutoGenerateRubric = async (targetIdx?: number) => {
    const stmt = targetIdx != null ? statements[targetIdx] : null;
    const desc = stmt ? stmt.description.trim() : assignmentDescription.trim();
    const hasFile = stmt ? Boolean(stmt.instructionUrl) : Boolean(instructionUrl);
    const evalT = stmt ? stmt.evaluator_type : evaluatorType;
    const effectiveTitle = (stmt ? stmt.title : title).trim() || title.trim() || 'Untitled Task';
    const effectiveInstructions = desc || (hasFile ? `See attached instruction file for ${effectiveTitle}` : '');
    if (!evalT) return toast.error('Select an Evaluator first');
    if (!effectiveInstructions) return toast.error('Add Instructions first');
    setGenRubricLoading(true);
    try {
      const res = await apiClient.post<{ success?: boolean; rubric?: string | unknown }>('/evaluations/generate-rubric', {
        title: effectiveTitle,
        instructions: effectiveInstructions,
        evaluatorType: evalT,
      });
      const raw = res.data?.rubric;
      const formatted = typeof raw === 'string' ? raw : JSON.stringify(raw || [], null, 2);
      let parsedList: { id: number; criteria: string; description: string; maxScore: number }[] | null = null;
      try {
        const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
        if (Array.isArray(parsed)) {
          parsedList = parsed.map((r: { name?: string; criteria?: string; description?: string; weight?: number; score?: number; maxScore?: number }, rIdx: number) => ({
            id: Date.now() + rIdx,
            criteria: String(r.name ?? r.criteria ?? `Criterion ${rIdx + 1}`),
            description: String(r.description ?? ''),
            maxScore: Number(r.weight ?? r.score ?? r.maxScore ?? 10),
          }));
        }
      } catch {
        // leave builder unchanged if response isn't a JSON array
      }

      if (targetIdx != null) {
        updateStatement(targetIdx, {
          rubricJson: formatted,
          ...(parsedList ? { rubrics: parsedList } : {}),
        });
      } else {
        setRubricJson(formatted);
        if (parsedList) setRubrics(parsedList);
      }
      toast.success('Rubric generated');
    } catch (err: unknown) {
      const msg = (err as { response?: { data?: { message?: string } } })?.response?.data?.message || 'Failed to auto-generate rubric';
      toast.error(msg);
    } finally {
      setGenRubricLoading(false);
    }
  };

  const handleAutoGenerateTests = async (targetIdx?: number) => {
    const stmt = targetIdx != null ? statements[targetIdx] : null;
    const desc = stmt ? stmt.description.trim() : assignmentDescription.trim();
    const hasFile = stmt ? Boolean(stmt.instructionUrl) : Boolean(instructionUrl);
    const evalT = stmt ? stmt.evaluator_type : evaluatorType;
    const effectiveTitle = (stmt ? stmt.title : title).trim() || title.trim() || 'Untitled Task';
    const effectiveInstructions = desc || (hasFile ? `See attached instruction file for ${effectiveTitle}` : '');
    if (!evalT) return toast.error('Select an Evaluator first');
    if (!effectiveInstructions) return toast.error('Add Instructions first');

    let rubricPayload: unknown = null;
    try {
      const rawR = stmt ? stmt.rubricJson : rubricJson;
      rubricPayload = rawR.trim() ? JSON.parse(rawR) : (stmt ? stmt.rubrics : rubrics).map((r) => ({ name: r.criteria, description: r.description, weight: r.maxScore }));
    } catch {
      rubricPayload = (stmt ? stmt.rubrics : rubrics).map((r) => ({ name: r.criteria, description: r.description, weight: r.maxScore }));
    }
    const upperEval = evalT.toUpperCase();
    const hasRubric = Array.isArray(rubricPayload) ? rubricPayload.length > 0 : Boolean(rubricPayload);
    if ((upperEval === 'EXCEL' || upperEval === 'POWERBI') && !hasRubric) {
      return toast.error(`Generate the Rubric first so ${upperEval === 'POWERBI' ? 'Power BI' : 'Excel'} test cases bind to your criteria`);
    }
    const refUrl = (stmt ? stmt.referenceDocUrl : referenceDocUrl).trim();
    if (upperEval === 'POWERBI' && !refUrl) {
      return toast.error('Add the Power BI Reference Document / Google Drive link before generating test cases');
    }

    setGenTestsLoading(true);
    try {
      const res = await apiClient.post<{ success?: boolean; testCases?: string | unknown }>('/evaluations/generate-test-cases', {
        title: effectiveTitle,
        instructions: effectiveInstructions,
        evaluatorType: evalT,
        rubric: rubricPayload,
        ...(upperEval === 'POWERBI' ? { referenceDocUrl: refUrl } : {}),
      });
      const raw = res.data?.testCases;
      const formatted = typeof raw === 'string' ? raw : JSON.stringify(raw || {}, null, 2);
      let parsedCases: { id: number; input: string; output: string; score: number }[] | null = null;
      try {
        const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
        const list = Array.isArray(parsed) ? parsed : (Array.isArray((parsed as { testCases?: unknown[] })?.testCases) ? (parsed as { testCases: unknown[] }).testCases : null);
        if (list) {
          parsedCases = list.map((item: any, tIdx: number) => {
            const isExcelItem = item.criterion || item.type || item.range || item.anchor || item.expectedValue !== undefined;
            return {
              id: Date.now() + tIdx,
              input: isExcelItem
                ? `[${item.criterion || 'Excel'}] ${item.type || 'check'}${item.range ? ` (${item.range})` : item.cell ? ` (${item.cell})` : item.anchor ? ` (Anchor: "${item.anchor}")` : ''}`
                : typeof item.input === 'object' ? JSON.stringify(item.input) : String(item.input || ''),
              output: isExcelItem
                ? (item.expectedValue !== undefined ? `Expected: ${item.expectedValue}` : item.acceptedFunctions ? `Allowed: ${item.acceptedFunctions.join(', ')}` : item.output || 'Verified')
                : typeof (item.expected ?? item.output) === 'object' ? JSON.stringify(item.expected ?? item.output) : String(item.expected ?? item.output ?? ''),
              score: Number(item.score || item.points || 10),
            };
          });
        }
      } catch {
        // leave builder unchanged if response is a non-array spec
      }

      if (targetIdx != null) {
        updateStatement(targetIdx, {
          testCasesJson: formatted,
          ...(parsedCases ? { testCases: parsedCases } : {}),
        });
      } else {
        setTestCasesJson(formatted);
        if (parsedCases) setTestCases(parsedCases);
      }
      toast.success('Test cases generated');
    } catch (err: unknown) {
      const msg = (err as { response?: { data?: { message?: string } } })?.response?.data?.message || 'Failed to auto-generate test cases';
      toast.error(msg);
    } finally {
      setGenTestsLoading(false);
    }
  };

  const handleQuizMdUpload = async (file: File) => {
    const text = await file.text();
    const parsed = parseQuizMarkdown(text);
    setQuizFileName(file.name);
    setQuizJsonError('');
    setQuizQuestions(parsed);
    setQuizQuestionsDirty(true);
    if (parsed.length === 0) toast.error('No valid MCQ blocks found in .md file');
    else toast.success(`Parsed ${parsed.length} quiz question(s) from ${file.name}`);
  };

  const handleParseQuizJson = () => {
    setQuizJsonError('');
    try {
      const parsed = parseQuizJson(quizJsonRaw);
      setQuizFileName('');
      setQuizQuestions(parsed);
      setQuizQuestionsDirty(true);
      toast.success(`Parsed ${parsed.length} quiz question(s) from JSON`);
    } catch (err) {
      const msg = (err as Error).message || 'Invalid JSON format';
      setQuizJsonError(msg);
      setQuizQuestions([]);
    }
  };

  const handleCopyQuizTemplate = async () => {
    try {
      await navigator.clipboard.writeText(QUIZ_JSON_TEMPLATE);
      setQuizTemplateCopied(true);
      setTimeout(() => setQuizTemplateCopied(false), 2000);
    } catch {
      toast.error('Failed to copy JSON template');
    }
  };

  const toggleCollege = (cid: string) => {
    setSelectedColleges((prev) => (prev.includes(cid) ? prev.filter((id) => id !== cid) : [...prev, cid]));
  };

  const toggleBatch = (b: string) => {
    setSelectedBatches((prev) => (prev.includes(b) ? prev.filter((x) => x !== b) : [...prev, b]));
  };

  const toggleAllowedType = (t: SubmissionType) => {
    setAllowedTypes((prev) => (prev.includes(t) ? prev.filter((x) => x !== t) : [...prev, t]));
  };

  const switchRubricMode = (mode: 'json' | 'builder') => {
    if (mode === rubricViewMode) return;
    if (mode === 'builder') {
      try {
        const parsed = JSON.parse(rubricJson);
        if (Array.isArray(parsed)) {
          setRubrics(
            parsed.map((r: { name?: string; criteria?: string; description?: string; weight?: number; score?: number; maxScore?: number }, idx: number) => ({
              id: Date.now() + idx,
              criteria: String(r.name ?? r.criteria ?? ''),
              description: String(r.description ?? ''),
              maxScore: Number(r.weight ?? r.score ?? r.maxScore ?? 10),
            })),
          );
        }
      } catch {
        // keep existing builder rows if JSON isn't parseable yet
      }
    } else if (rubrics.length > 0) {
      setRubricJson(JSON.stringify(rubrics.map((r) => ({ name: r.criteria, description: r.description, weight: r.maxScore })), null, 2));
    }
    setRubricViewMode(mode);
  };

  const switchTestCaseMode = (mode: 'json' | 'builder') => {
    if (mode === testCaseViewMode) return;
    if (mode === 'builder') {
      try {
        const parsed = JSON.parse(testCasesJson);
        if (Array.isArray(parsed)) {
          setTestCases(
            parsed.map((t: { input?: unknown; output?: unknown; expectedOutput?: unknown; score?: number }, idx: number) => ({
              id: Date.now() + idx,
              input: typeof t.input === 'string' ? t.input : JSON.stringify(t.input ?? ''),
              output: typeof (t.output ?? t.expectedOutput) === 'string' ? String(t.output ?? t.expectedOutput) : JSON.stringify(t.output ?? t.expectedOutput ?? ''),
              score: Number(t.score ?? 10),
            })),
          );
        }
      } catch {
        // keep existing builder rows if JSON isn't a test case array
      }
    } else if (testCases.length > 0) {
      setTestCasesJson(JSON.stringify(testCases.map((t) => ({ input: t.input, output: t.output, score: t.score })), null, 2));
    }
    setTestCaseViewMode(mode);
  };

  const handleSave = async (publishNow: boolean) => {
    if (!title.trim()) return toast.error('Title is required');
    if (!courseId) return toast.error('Please select a Course');
    if (selectedColleges.length === 0) return toast.error('Please select at least one College');
    if (selectedBatches.length === 0) return toast.error('Please select at least one Graduation Year / Batch');
    if ((taskType === 'hackathon' || taskType === 'quiz') && (!startAt || !endAt)) {
      return toast.error(`${taskType === 'quiz' ? 'Classroom Quiz' : 'Hackathon'} requires both Start At and End At`);
    }
    if (startAt && endAt && new Date(endAt).getTime() <= new Date(startAt).getTime()) {
      return toast.error('End At must be after Start At');
    }
    if (taskType === 'quiz' && quizQuestions.length === 0) {
      return toast.error('Please upload or paste at least one quiz question');
    }

    const isGroupTask = taskType === 'project' || taskType === 'hackathon';
    const validStmts = statements.filter((s) => s.title.trim().length > 0);
    if (isGroupTask && validStmts.length === 0) {
      return toast.error('Add at least one Problem Statement with a title');
    }
    if (isGroupTask && (!isEditMode || groupsDirty) && draftGroups.filter((g) => g.students.length > 0).length === 0) {
      return toast.error('You have to form groups and assign a problem statement to all student groups');
    }

    let parsedRubric = null;
    let parsedTests = null;
    const parsedStatements: {
      draftId: string;
      title: string;
      description: string;
      instruction_file_url: string | null;
      instruction_file_name: string | null;
      max_score: number;
      evaluator_type: string | null;
      rubric_json: unknown;
      test_cases_json: unknown;
    }[] = [];

    try {
      if (isGroupTask) {
        for (const s of validStmts) {
          const rJson = s.rubricViewMode === 'builder'
            ? s.rubrics.map((r) => ({ name: r.criteria, score: r.maxScore, description: r.description }))
            : s.rubricJson.trim()
              ? JSON.parse(s.rubricJson)
              : null;
          const tJson = s.testCaseViewMode === 'builder'
            ? s.testCases.map((t) => ({ input: t.input, output: t.output, score: t.score }))
            : s.testCasesJson.trim()
              ? JSON.parse(s.testCasesJson)
              : null;
          if (!Array.isArray(rJson) || rJson.length === 0) {
            return toast.error(`You have to create rubrics for Problem "${s.title.trim()}"`);
          }
          let finalStmtTests = tJson;
          if ((s.evaluator_type || '').toUpperCase() === 'POWERBI') {
            const stmtRef = (s.referenceDocUrl || extractReferenceDocUrl(tJson)).trim();
            if (!stmtRef) {
              return toast.error(`Power BI Reference Document / Google Drive link is required for Problem "${s.title.trim()}"`);
            }
            const tcArr = Array.isArray(tJson) ? tJson : (Array.isArray(tJson?.testCases) ? tJson.testCases : []);
            finalStmtTests = (tJson && typeof tJson === 'object' && !Array.isArray(tJson) && tJson.referencePack?.sourceUrl)
              ? tJson
              : { version: 'v1', referencePack: { version: 'v1', approved: true, sourceUrl: stmtRef }, testCases: tcArr };
          }
          parsedStatements.push({
            draftId: s.id,
            title: s.title.trim(),
            description: s.description,
            instruction_file_url: s.instructionUrl || null,
            instruction_file_name: s.instructionName || null,
            max_score: Math.max(1, Number(s.maxScore) || 100),
            evaluator_type: s.evaluator_type || null,
            rubric_json: rJson,
            test_cases_json: finalStmtTests,
          });
        }
      } else {
        if (rubricViewMode === 'builder') {
          parsedRubric = rubrics.map((r) => ({ name: r.criteria, score: r.maxScore, description: r.description }));
        } else if (rubricJson.trim()) {
          parsedRubric = JSON.parse(rubricJson);
        }
        if (testCaseViewMode === 'builder') {
          parsedTests = testCases.map((t) => ({ input: t.input, output: t.output, score: t.score }));
        } else if (testCasesJson.trim()) {
          parsedTests = JSON.parse(testCasesJson);
        }
        if (taskType !== 'quiz' && (!Array.isArray(parsedRubric) || parsedRubric.length === 0)) {
          return toast.error('You have to create rubrics before saving');
        }
        if (taskType !== 'quiz' && (evaluatorType || '').toUpperCase() === 'POWERBI') {
          const refUrl = (referenceDocUrl || extractReferenceDocUrl(parsedTests)).trim();
          if (!refUrl) {
            return toast.error('Power BI Reference Document / Google Drive link is required before creating or saving');
          }
          const tcArr = Array.isArray(parsedTests) ? parsedTests : (Array.isArray(parsedTests?.testCases) ? parsedTests.testCases : []);
          parsedTests = (parsedTests && typeof parsedTests === 'object' && !Array.isArray(parsedTests) && parsedTests.referencePack?.sourceUrl)
            ? parsedTests
            : { version: 'v1', referencePack: { version: 'v1', approved: true, sourceUrl: refUrl }, testCases: tcArr };
        }
      }
    } catch {
      return toast.error('Rubric or Test Cases JSON is invalid');
    }

    const targets: { college_id: string; grad_year: string | null }[] = [];
    for (const cid of selectedColleges) {
      if (selectedBatches.length === 0) targets.push({ college_id: cid, grad_year: null });
      else for (const yr of selectedBatches) targets.push({ college_id: cid, grad_year: yr });
    }

    const primaryEvalType = isGroupTask
      ? (parsedStatements[0]?.evaluator_type || null)
      : (taskType === 'quiz' ? null : evaluatorType || null);

    setSubmitting(true);
    try {
      if (isEditMode) {
        const updatePayload: Record<string, unknown> = {
          title: title.trim(),
          description: assignmentDescription || null,
          instruction_file_url: instructionUrl || null,
          instruction_file_name: instructionName || null,
          due_at: dueAt ? fromIstInput(dueAt) : null,
          start_at: startAt ? fromIstInput(startAt) : null,
          end_at: endAt ? fromIstInput(endAt) : null,
          grace_minutes: Number(graceMinutes) || 0,
          evaluator_type: primaryEvalType,
          evaluation_mode: taskType === 'quiz' ? 'auto' : !primaryEvalType ? 'manual' : taskType === 'hackathon' ? 'hybrid' : 'auto',
          scope_type: topicId ? 'module' : 'subject',
          subject_id: courseId || null,
          topic_id: topicId || null,
          rubric: parsedRubric,
          test_cases: parsedTests,
          allowed_deliverables: allowedTypes,
          leader_only_submit: leaderOnlySubmit,
          plagiarism_check_enabled: enablePlagiarism,
        };
        if (!isBulkEdit && isGroupTask && parsedStatements.length > 0) {
          updatePayload.statements = parsedStatements.map((s) => ({
            id: /^[0-9a-f-]{36}$/i.test(s.draftId) ? s.draftId : undefined,
            title: s.title,
            description: s.description,
            instruction_file_url: s.instruction_file_url,
            instruction_file_name: s.instruction_file_name,
            max_score: s.max_score,
            evaluator_type: s.evaluator_type,
            rubric_json: s.rubric_json,
            test_cases_json: s.test_cases_json,
          }));
        }
        await Promise.all(editTaskIds.map((tid) => batchTasksApi.update(tid, updatePayload)));
        if (!isBulkEdit && isGroupTask && groupsDirty) {
          const singleTaskId = editTaskIds[0];
          const nonEmptyGroups = draftGroups.filter((g) => g.students.length > 0);
          if (nonEmptyGroups.length > 0) {
            const savedRes = await batchTasksApi.saveGroups(
              singleTaskId,
              nonEmptyGroups.map((g) => ({
                name: g.name,
                max_size: Math.max(Number(groupSize) || 5, g.students.length),
                leader_id: g.leaderId,
                student_ids: g.students.map((s) => s.id),
              })),
            );
            const savedGroupRecords = savedRes.data?.data || [];
            const detailAfter = await batchTasksApi.getManageDetail(singleTaskId);
            const persistedStmts = detailAfter.data?.data?.statements || [];
            const stmtTitleToId = new Map(
              persistedStmts.map((ps) => [String(ps.title || '').trim(), String(ps.id)]),
            );
            if (savedGroupRecords.length > 0 && persistedStmts.length > 0) {
              const mappings = savedGroupRecords.map((savedGrp, idx) => {
                const draftGrp = nonEmptyGroups[idx];
                const draftStmtObj = statements.find((st) => st.id === draftGrp?.statementId);
                const mappedId =
                  (draftGrp?.statementId && persistedStmts.some((ps) => String(ps.id) === draftGrp.statementId)
                    ? draftGrp.statementId
                    : null) ||
                  (draftStmtObj ? stmtTitleToId.get(draftStmtObj.title.trim()) : null) ||
                  String(persistedStmts[idx % persistedStmts.length].id);
                return { group_id: savedGrp.id, statement_id: mappedId };
              });
              await apiClient.post(`/batch-tasks/${singleTaskId}/allocate-statements`, { mode: 'manual', mappings });
            }
          }
        }
        if (!isBulkEdit && taskType === 'quiz' && quizQuestionsDirty && quizQuestions.length > 0) {
          await apiClient.post(`/batch-tasks/${editTaskIds[0]}/quiz-questions`, {
            questions: quizQuestions,
            replace: true,
          });
        }
        toast.success(isBulkEdit ? `Updated ${editTaskIds.length} tasks` : 'Task updated successfully');
        if (isBulkEdit) {
          navigate(`${basePath}/batch-tasks?tab=${taskType}`);
        } else {
          const courseName = courses.find((c) => c.id === courseId)?.label || '';
          const collegeNames = colleges.filter((c) => selectedColleges.includes(c.id)).map((c) => c.label);
          navigate(`${basePath}/batch-tasks/success/${editTaskIds[0]}`, {
            state: {
              isUpdate: true,
              courseName,
              collegeNames,
              batchNames: selectedBatches,
            },
          });
        }
        return;
      }

      const createdRes = await batchTasksApi.create({
        task_type: taskType,
        participant_mode: isGroupTask ? 'group' : 'individual',
        evaluation_mode: taskType === 'quiz' ? 'auto' : !primaryEvalType ? 'manual' : taskType === 'hackathon' ? 'hybrid' : 'auto',
        scope_type: topicId ? 'module' : 'subject',
        subject_id: courseId || null,
        topic_id: topicId || null,
        title: title.trim(),
        description: assignmentDescription || null,
        instruction_file_url: instructionUrl || null,
        instruction_file_name: instructionName || null,
        due_at: dueAt ? fromIstInput(dueAt) : null,
        start_at: startAt ? fromIstInput(startAt) : null,
        end_at: endAt ? fromIstInput(endAt) : null,
        attempt_duration_minutes: null,
        grace_minutes: Number(graceMinutes) || 0,
        evaluator_type: primaryEvalType,
        rubric: parsedRubric,
        test_cases: parsedTests,
        allowed_deliverables: allowedTypes,
        leader_only_submit: leaderOnlySubmit,
        plagiarism_check_enabled: enablePlagiarism,
        targets,
      });

      const taskId = createdRes.data.data.id;

      let savedGroupRecords: { id: string; name: string }[] = [];
      if (isGroupTask) {
        const nonEmptyGroups = draftGroups.filter((g) => g.students.length > 0);
        if (nonEmptyGroups.length > 0) {
          const savedRes = await batchTasksApi.saveGroups(
            taskId,
            nonEmptyGroups.map((g) => ({
              name: g.name,
              max_size: Math.max(Number(groupSize) || 5, g.students.length),
              leader_id: g.leaderId,
              student_ids: g.students.map((s) => s.id),
            })),
          );
          savedGroupRecords = savedRes.data?.data || [];
        } else if (autoBuildGroups) {
          await apiClient.post(`/batch-tasks/${taskId}/groups/auto-build`, { group_size: Number(groupSize) || 5 });
        }

        const stmtIdMap = new Map<string, string>();
        const createdStmtIds: string[] = [];
        for (const s of parsedStatements) {
          const stmtRes = await apiClient.post<{ data?: { id: string } }>(`/batch-tasks/${taskId}/statements`, {
            title: s.title,
            description: s.description,
            instruction_file_url: s.instruction_file_url,
            instruction_file_name: s.instruction_file_name,
            max_score: s.max_score,
            evaluator_type: s.evaluator_type,
            rubric_json: s.rubric_json,
            test_cases_json: s.test_cases_json,
          });
          const createdId = stmtRes.data?.data?.id;
          if (createdId) {
            stmtIdMap.set(s.draftId, createdId);
            createdStmtIds.push(createdId);
          }
        }
        if (savedGroupRecords.length > 0 && createdStmtIds.length > 0) {
          const mappings = savedGroupRecords.map((savedGrp, idx) => {
            const draftGrp = nonEmptyGroups[idx];
            const mappedStmtId = draftGrp?.statementId ? stmtIdMap.get(draftGrp.statementId) : null;
            return {
              group_id: savedGrp.id,
              statement_id: mappedStmtId || createdStmtIds[idx % createdStmtIds.length],
            };
          });
          await apiClient.post(`/batch-tasks/${taskId}/allocate-statements`, { mode: 'manual', mappings });
        } else if (createdStmtIds.length > 0) {
          await apiClient.post(`/batch-tasks/${taskId}/allocate-statements`, { mode: 'even' });
        }
      }

      if (taskType === 'quiz' && quizQuestions.length > 0) {
        await apiClient.post(`/batch-tasks/${taskId}/quiz-questions`, { questions: quizQuestions });
      }

      const courseName = courses.find((c) => c.id === courseId)?.label || '';
      const collegeNames = colleges.filter((c) => selectedColleges.includes(c.id)).map((c) => c.label);
      const publishConfig = publishNow
        ? {
            publish_mode: (startAt && new Date(fromIstInput(startAt)).getTime() > Date.now() ? 'scheduled' : 'manual') as 'manual' | 'scheduled',
            start_at: startAt ? fromIstInput(startAt) : undefined,
            end_at: endAt ? fromIstInput(endAt) : undefined,
          }
        : undefined;

      toast.success(publishNow ? 'Draft created — confirm to publish' : 'Saved as Draft');
      navigate(`${basePath}/batch-tasks/success/${taskId}`, {
        state: {
          courseName,
          collegeNames,
          batchNames: selectedBatches,
          publishConfig,
        },
      });
    } catch (err: unknown) {
      const msg = (err as { response?: { data?: { message?: string } } })?.response?.data?.message || 'Failed to save task';
      toast.error(msg);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className='p-4 sm:p-6 md:p-8 max-w-4xl mx-auto space-y-6'>
      <div className='flex items-center justify-between gap-4'>
        <button onClick={() => navigate(`${basePath}/batch-tasks`)} className='inline-flex items-center gap-1.5 text-sm font-medium text-slate-600 hover:text-slate-900 cursor-pointer'>
          <ArrowLeft className='w-4 h-4' /> Back to Batch Tasks
        </button>
        <div className='flex items-center gap-2'>
          <button type='button' onClick={() => setPreviewOpen(true)} className='inline-flex items-center gap-1.5 px-3 py-2 rounded-lg border border-slate-200 bg-white text-xs font-semibold text-slate-700 cursor-pointer'>
            <Eye className='w-4 h-4' /> Preview Student View
          </button>
        </div>
      </div>

      {/* Task Type Selector */}
      <div className='rounded-xl border border-slate-200 bg-white p-5 space-y-3'>
        <div className='flex items-center justify-between gap-2'>
          <h1 className='text-xl font-bold text-[#1e293b]'>
            {isBulkEdit
              ? `Bulk Edit ${editTaskIds.length} Tasks`
              : isEditMode
                ? `Edit ${TASK_TYPE_OPTIONS.find((o) => o.id === taskType)?.label || 'Batch Task'}`
                : 'Create Batch Task'}
          </h1>
          {loadingEdit && (
            <span className='inline-flex items-center gap-1.5 text-xs text-slate-500'>
              <Loader2 className='w-3.5 h-3.5 animate-spin' /> Loading task...
            </span>
          )}
        </div>
        <div className='flex flex-wrap gap-2'>
          {TASK_TYPE_OPTIONS.map((opt) => (
            <button
              key={opt.id}
              type='button'
              disabled={isEditMode}
              onClick={() => setTaskType(opt.id)}
              className={`px-3.5 py-2 rounded-lg text-xs font-semibold border cursor-pointer disabled:opacity-60 disabled:cursor-not-allowed ${
                taskType === opt.id ? 'bg-[#333D7C] text-white border-[#333D7C]' : 'bg-slate-50 text-slate-700 border-slate-200 hover:bg-slate-100'
              }`}
            >
              {opt.label}
            </button>
          ))}
        </div>
      </div>

      {/* 1. Basic Information */}
      <div className='rounded-xl border border-slate-200 bg-white p-6 space-y-4'>
        <h2 className='text-base font-bold text-[#1e293b]'>Basic Information</h2>
        <div>
          <label className='block text-xs font-semibold text-slate-600 mb-1'>Title *</label>
          <input value={title} onChange={(e) => setTitle(e.target.value)} placeholder='e.g. React Hooks Unit Test 3' className='w-full px-3 py-2 text-sm rounded-lg border border-slate-200' />
        </div>

        <div className='grid grid-cols-1 sm:grid-cols-2 gap-4'>
          <div>
            <label className='block text-xs font-semibold text-slate-600 mb-1'>Course</label>
            <select value={courseId} onChange={(e) => setCourseId(e.target.value)} className='w-full px-3 py-2 text-sm rounded-lg border border-slate-200 bg-white'>
              <option value=''>Select Course</option>
              {courses.map((c) => <option key={c.id} value={c.id}>{c.label}</option>)}
            </select>
          </div>
          <div>
            <label className='block text-xs font-semibold text-slate-600 mb-1'>Subject / Module</label>
            <select value={topicId} onChange={(e) => setTopicId(e.target.value)} disabled={!courseId} className='w-full px-3 py-2 text-sm rounded-lg border border-slate-200 bg-white disabled:opacity-50'>
              <option value=''>Whole Course</option>
              {topics.map((t) => <option key={t.id} value={t.id}>{t.label}</option>)}
            </select>
          </div>
        </div>

        {/* Compact Multi-Select Dropdown Filters for Colleges & Graduation Years */}
        <div className='grid grid-cols-1 sm:grid-cols-2 gap-4'>
          <div className='relative' ref={collegeMenuRef}>
            <label className='block text-xs font-semibold text-slate-600 mb-1'>College</label>
            <button
              type='button'
              onClick={() => setCollegeMenuOpen((o) => !o)}
              className='w-full px-3 py-2 text-sm rounded-lg border border-slate-200 bg-white flex items-center justify-between text-left cursor-pointer hover:border-slate-300'
            >
              <span className={selectedColleges.length ? 'text-[#1e293b] font-medium truncate' : 'text-slate-500'}>
                {selectedColleges.length === 0
                  ? 'Select Colleges'
                  : selectedColleges.length === 1
                    ? colleges.find((c) => c.id === selectedColleges[0])?.label || '1 college selected'
                    : `${selectedColleges.length} colleges selected`}
              </span>
              <ChevronDown className='w-4 h-4 text-slate-400 shrink-0' />
            </button>
            {collegeMenuOpen && (
              <div className='absolute z-30 mt-1.5 w-full rounded-xl border border-slate-200 bg-white shadow-lg p-2 space-y-2'>
                <div className='relative'>
                  <Search className='w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2' />
                  <input
                    type='text'
                    value={collegeSearch}
                    onChange={(e) => setCollegeSearch(e.target.value)}
                    placeholder='Filter colleges...'
                    className='w-full pl-8 pr-2 py-1.5 text-xs rounded-md border border-slate-200 focus:outline-none'
                  />
                </div>
                <div className='max-h-44 overflow-y-auto space-y-1'>
                  {colleges
                    .filter((c) => c.label.toLowerCase().includes(collegeSearch.toLowerCase()))
                    .map((c) => (
                      <label key={c.id} className='flex items-center gap-2 px-2 py-1.5 rounded-md hover:bg-slate-50 text-xs text-slate-700 cursor-pointer'>
                        <input type='checkbox' checked={selectedColleges.includes(c.id)} onChange={() => toggleCollege(c.id)} />
                        <span className='truncate'>{c.label}</span>
                      </label>
                    ))}
                </div>
                <div className='flex items-center justify-between pt-1 border-t border-slate-100 text-xs'>
                  <button type='button' onClick={() => setSelectedColleges([])} className='text-slate-500 hover:text-slate-800 cursor-pointer'>Clear</button>
                  <button type='button' onClick={() => setCollegeMenuOpen(false)} className='font-semibold text-[#333D7C] cursor-pointer'>Done</button>
                </div>
              </div>
            )}
          </div>

          <div className='relative' ref={batchMenuRef}>
            <label className='block text-xs font-semibold text-slate-600 mb-1'>Graduation Year / Batch</label>
            <button
              type='button'
              onClick={() => setBatchMenuOpen((o) => !o)}
              className='w-full px-3 py-2 text-sm rounded-lg border border-slate-200 bg-white flex items-center justify-between text-left cursor-pointer hover:border-slate-300'
            >
              <span className={selectedBatches.length ? 'text-[#1e293b] font-medium truncate' : 'text-slate-500'}>
                {selectedBatches.length === 0
                  ? 'All Graduation Years'
                  : selectedBatches.join(', ')}
              </span>
              <ChevronDown className='w-4 h-4 text-slate-400 shrink-0' />
            </button>
            {batchMenuOpen && (
              <div className='absolute z-30 mt-1.5 w-full rounded-xl border border-slate-200 bg-white shadow-lg p-2 space-y-2'>
                <div className='max-h-44 overflow-y-auto space-y-1'>
                  {batches.length === 0 ? (
                    <p className='text-xs text-slate-400 px-2 py-1'>No batches found</p>
                  ) : (
                    batches.map((b) => (
                      <label key={b} className='flex items-center gap-2 px-2 py-1.5 rounded-md hover:bg-slate-50 text-xs text-slate-700 cursor-pointer'>
                        <input type='checkbox' checked={selectedBatches.includes(b)} onChange={() => toggleBatch(b)} />
                        <span>{b}</span>
                      </label>
                    ))
                  )}
                </div>
                <div className='flex items-center justify-between pt-1 border-t border-slate-100 text-xs'>
                  <button type='button' onClick={() => setSelectedBatches([])} className='text-slate-500 hover:text-slate-800 cursor-pointer'>All Years</button>
                  <button type='button' onClick={() => setBatchMenuOpen(false)} className='font-semibold text-[#333D7C] cursor-pointer'>Done</button>
                </div>
              </div>
            )}
          </div>
        </div>

        {/* Deadlines & Timers */}
        <div className='grid grid-cols-1 sm:grid-cols-3 gap-4'>
          {(taskType === 'assignment' || taskType === 'project') && (
            <div>
              <label className='block text-xs font-semibold text-slate-600 mb-1'>Deadline (Due At)</label>
              <input type='datetime-local' value={dueAt} onChange={(e) => setDueAt(e.target.value)} className='w-full px-3 py-2 text-sm rounded-lg border border-slate-200' />
            </div>
          )}
          {(taskType === 'hackathon' || taskType === 'weekly_task' || taskType === 'quiz') && (
            <>
              <div>
                <label className='block text-xs font-semibold text-slate-600 mb-1'>Start At {taskType === 'hackathon' || taskType === 'quiz' ? '*' : ''}</label>
                <input required={taskType === 'hackathon' || taskType === 'quiz'} type='datetime-local' value={startAt} onChange={(e) => setStartAt(e.target.value)} className='w-full px-3 py-2 text-sm rounded-lg border border-slate-200' />
              </div>
              <div>
                <label className='block text-xs font-semibold text-slate-600 mb-1'>End At {taskType === 'hackathon' || taskType === 'quiz' ? '*' : ''}</label>
                <input required={taskType === 'hackathon' || taskType === 'quiz'} type='datetime-local' value={endAt} onChange={(e) => setEndAt(e.target.value)} className='w-full px-3 py-2 text-sm rounded-lg border border-slate-200' />
              </div>
            </>
          )}
          <div>
            <label className='block text-xs font-semibold text-slate-600 mb-1'>Grace Period (mins)</label>
            <input type='number' min={0} value={graceMinutes} onChange={(e) => setGraceMinutes(e.target.value)} className='w-full px-3 py-2 text-sm rounded-lg border border-slate-200' />
          </div>
        </div>
      </div>

      {/* Quiz Instructions + .md / JSON Uploader + Preview */}
      {taskType === 'quiz' ? (
        <div className='rounded-xl border border-slate-200 bg-white p-6 space-y-5'>
          <div className='space-y-2'>
            <div className='flex flex-wrap items-center justify-between gap-2'>
              <label className='block text-xs font-semibold text-slate-600'>
                Quiz Instructions (Markdown / .md)
              </label>
              <div className='flex items-center gap-2'>
                <label className='inline-flex items-center gap-1 px-2.5 py-1 rounded-lg border border-slate-200 bg-slate-50 hover:bg-slate-100 text-xs font-semibold text-slate-700 cursor-pointer'>
                  <Upload className='w-3.5 h-3.5' /> Upload .md
                  <input
                    type='file'
                    accept='.md'
                    className='hidden'
                    onChange={async (e) => {
                      const file = e.target.files?.[0];
                      e.target.value = '';
                      if (!file) return;
                      if (!file.name.toLowerCase().endsWith('.md')) {
                        return toast.error('Only .md Markdown files are allowed for Quiz Instructions');
                      }
                      const text = await file.text();
                      setAssignmentDescription(text);
                      toast.success(`Loaded instructions from ${file.name}`);
                    }}
                  />
                </label>
                <div className='inline-flex rounded-lg border border-slate-200 bg-slate-50 p-0.5'>
                  <button
                    type='button'
                    onClick={() => setQuizInstructionPreview(false)}
                    className={`px-2.5 py-1 rounded-md text-xs font-semibold cursor-pointer ${
                      !quizInstructionPreview ? 'bg-white text-[#333D7C] shadow-xs' : 'text-slate-600 hover:text-slate-900'
                    }`}
                  >
                    Write
                  </button>
                  <button
                    type='button'
                    onClick={() => setQuizInstructionPreview(true)}
                    className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-md text-xs font-semibold cursor-pointer ${
                      quizInstructionPreview ? 'bg-white text-[#333D7C] shadow-xs' : 'text-slate-600 hover:text-slate-900'
                    }`}
                  >
                    <Eye className='w-3 h-3' /> Preview
                  </button>
                </div>
              </div>
            </div>

            {quizInstructionPreview ? (
              <div className='min-h-[110px] rounded-lg border border-slate-200 bg-slate-50/50 p-4'>
                {assignmentDescription.trim() ? (
                  <FormattedContent content={assignmentDescription} />
                ) : (
                  <p className='text-xs text-slate-400 italic'>Nothing to preview yet. Write Markdown or upload a .md file.</p>
                )}
              </div>
            ) : (
              <textarea
                rows={4}
                value={assignmentDescription}
                onChange={(e) => setAssignmentDescription(e.target.value)}
                placeholder='Write Markdown instructions (e.g. ## Rules, - 1 mark per question) or upload a .md file...'
                className='w-full px-3 py-2 text-sm font-mono rounded-lg border border-slate-200 focus:outline-none focus:ring-2 focus:ring-indigo-100'
              />
            )}
          </div>
          <div className='flex flex-col sm:flex-row sm:items-center justify-between gap-3'>
            <div>
              <h2 className='text-base font-bold text-[#1e293b]'>Classroom Quiz Questions</h2>
              <p className='text-xs text-slate-500 mt-0.5'>Upload a Markdown file or paste curriculum-format JSON. Answers remain hidden until submit/publish.</p>
            </div>
            <div className='inline-flex rounded-lg border border-slate-200 bg-slate-50 p-1 self-start'>
              <button
                type='button'
                onClick={() => setQuizInputMode('md')}
                className={`px-3 py-1.5 rounded-md text-xs font-semibold cursor-pointer ${
                  quizInputMode === 'md' ? 'bg-white text-[#333D7C] shadow-xs' : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                Upload .md File
              </button>
              <button
                type='button'
                onClick={() => setQuizInputMode('json')}
                className={`px-3 py-1.5 rounded-md text-xs font-semibold cursor-pointer ${
                  quizInputMode === 'json' ? 'bg-white text-[#333D7C] shadow-xs' : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                Paste JSON
              </button>
            </div>
          </div>

          {quizInputMode === 'md' ? (
            <label className='flex flex-col items-center justify-center border-2 border-dashed border-slate-200 rounded-xl p-6 cursor-pointer hover:bg-slate-50'>
              <Upload className='w-6 h-6 text-slate-400 mb-2' />
              <span className='text-sm font-medium text-slate-700'>{quizFileName || 'Click to upload Quiz .md file'}</span>
              <span className='text-[11px] text-slate-400 mt-1'>Format: ## Q1. Question, - A) Option, **Answer:** A</span>
              <input type='file' accept='.md,.txt' className='hidden' onChange={(e) => e.target.files?.[0] && handleQuizMdUpload(e.target.files[0])} />
            </label>
          ) : (
            <div className='space-y-3'>
              <details className='text-xs text-slate-500 border border-slate-200 rounded-lg'>
                <summary className='flex items-center justify-between px-3 py-2 cursor-pointer font-medium text-slate-700 hover:bg-slate-50 rounded-lg'>
                  <span>View JSON format / example template</span>
                  <button
                    type='button'
                    onClick={(e) => {
                      e.preventDefault();
                      handleCopyQuizTemplate();
                    }}
                    className='inline-flex items-center gap-1 rounded border border-slate-200 bg-white px-2 py-1 text-[11px] font-semibold text-slate-600 hover:border-indigo-300 hover:text-indigo-600 cursor-pointer'
                  >
                    {quizTemplateCopied ? <><Check className='w-3 h-3 text-emerald-500' /> Copied</> : <><Copy className='w-3 h-3' /> Copy Example</>}
                  </button>
                </summary>
                <pre className='p-3 text-[11px] text-slate-700 bg-slate-50 overflow-x-auto rounded-b-lg border-t border-slate-200'>
                  {QUIZ_JSON_TEMPLATE}
                </pre>
              </details>

              <textarea
                rows={10}
                value={quizJsonRaw}
                onChange={(e) => {
                  setQuizJsonRaw(e.target.value);
                  setQuizJsonError('');
                }}
                placeholder='Paste curriculum JSON array [ { "question_text": "...", "question_type": "multiple_choice", "options": [...] } ]'
                className='w-full rounded-lg border border-slate-200 px-3 py-2 font-mono text-xs text-slate-800 focus:outline-none focus:ring-2 focus:ring-indigo-100'
              />

              {quizJsonError && (
                <div className='flex items-start gap-2 rounded-lg bg-red-50 border border-red-200 px-3 py-2 text-xs text-red-700'>
                  <AlertCircle className='w-4 h-4 shrink-0 mt-0.5' />
                  <span>{quizJsonError}</span>
                </div>
              )}

              <div className='flex justify-end'>
                <button
                  type='button'
                  disabled={!quizJsonRaw.trim()}
                  onClick={handleParseQuizJson}
                  className='px-4 py-2 rounded-lg text-xs font-semibold bg-[#333D7C] text-white hover:bg-[#283063] disabled:opacity-50 cursor-pointer'
                >
                  Parse &amp; Preview JSON
                </button>
              </div>
            </div>
          )}

          {quizQuestions.length > 0 && (
            <div className='border-t border-slate-200 pt-4 space-y-3'>
              <div className='flex items-center justify-between text-xs'>
                <span className='text-emerald-700 font-semibold flex items-center gap-1.5'>
                  <CheckCircle2 className='w-4 h-4' /> {quizQuestions.length} question(s) ready ({quizQuestions.reduce((sum, q) => sum + (q.marks || 1), 0)} total marks)
                </span>
                <button
                  type='button'
                  onClick={() => {
                    setQuizQuestions([]);
                    setQuizFileName('');
                    setQuizQuestionsDirty(true);
                  }}
                  className='text-slate-500 hover:text-red-600 font-medium cursor-pointer'
                >
                  Clear
                </button>
              </div>

              <div className='max-h-72 overflow-y-auto space-y-2.5 pr-1'>
                {quizQuestions.map((q, idx) => (
                  <div key={idx} className='rounded-lg border border-slate-200 bg-slate-50/70 p-3 space-y-2'>
                    <div className='flex items-start justify-between gap-2'>
                      <p className='text-xs font-semibold text-[#1e293b]'>
                        Q{idx + 1}. {q.question_text}
                      </p>
                      <span className='shrink-0 rounded bg-slate-200/70 px-1.5 py-0.5 text-[10px] font-semibold text-slate-600'>
                        {q.marks} pt{q.marks === 1 ? '' : 's'}
                      </span>
                    </div>
                    <div className='grid grid-cols-1 sm:grid-cols-2 gap-1.5'>
                      {q.options.map((opt) => {
                        const isCorrect = opt.id === q.correct_option_id;
                        return (
                          <div
                            key={opt.id}
                            className={`flex items-center gap-1.5 rounded-md border px-2 py-1 text-[11px] ${
                              isCorrect
                                ? 'border-emerald-300 bg-emerald-50 text-emerald-800 font-semibold'
                                : 'border-slate-200 bg-white text-slate-600'
                            }`}
                          >
                            <span className='font-bold'>{opt.id}.</span>
                            <span className='truncate'>{opt.text}</span>
                            {isCorrect && <Check className='w-3 h-3 ml-auto shrink-0 text-emerald-600' />}
                          </div>
                        );
                      })}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      ) : (
        <>
          {(taskType === 'project' || taskType === 'hackathon') ? (
            <>
              {/* 2. Unified Problem Statements (TOP) */}
              <div className='rounded-xl border border-slate-200 bg-white p-6 space-y-5'>
                <div className='flex flex-col sm:flex-row sm:items-center justify-between gap-3'>
                  <div>
                    <h2 className='text-base font-bold text-[#1e293b]'>
                      {taskType === 'hackathon' ? 'Hackathon Problem Statements' : 'Project Problem Statements'}
                    </h2>
                    <p className='text-xs text-slate-500 mt-0.5'>
                      Create one or more problem statements with instructions, evaluator, rubrics, and test cases, then assign them to groups below.
                    </p>
                  </div>
                  <button
                    type='button'
                    onClick={() => setStatements((prev) => [...prev, createEmptyStatement(prev.length)])}
                    className='inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg text-xs font-semibold bg-[#333D7C] text-white hover:bg-[#283063] cursor-pointer self-start sm:self-auto'
                  >
                    <Plus className='w-3.5 h-3.5' /> Add Problem Statement
                  </button>
                </div>

                <div className='space-y-5'>
                  {statements.map((stmt, idx) => {
                    const canGenStmt = Boolean(stmt.evaluator_type && (stmt.description.trim() || stmt.instructionUrl));
                    return (
                      <div key={stmt.id} className='rounded-xl border border-slate-200 bg-slate-50/40 p-5 space-y-4'>
                        <div className='flex items-center justify-between gap-3'>
                          <span className='px-2.5 py-1 rounded-md text-xs font-bold bg-indigo-50 text-[#333D7C]'>
                            Problem #{idx + 1}
                          </span>
                          {statements.length > 1 && (
                            <button
                              type='button'
                              onClick={() => setStatements((prev) => prev.filter((_, i) => i !== idx))}
                              className='inline-flex items-center gap-1 px-2.5 py-1 rounded-md text-xs font-medium text-red-600 hover:bg-red-50 cursor-pointer'
                            >
                              <Trash2 className='w-3.5 h-3.5' /> Remove
                            </button>
                          )}
                        </div>

                        <div>
                          <label className='block text-xs font-semibold text-slate-600 mb-1'>Problem Statement Title *</label>
                          <input
                            value={stmt.title}
                            onChange={(e) => updateStatement(idx, { title: e.target.value })}
                            placeholder={`e.g. Problem Statement ${idx + 1}`}
                            className='w-full px-3 py-2 text-sm rounded-lg border border-slate-200 bg-white'
                          />
                        </div>

                        <label className='flex flex-col items-center justify-center border-2 border-dashed border-slate-200 rounded-xl p-4 bg-white cursor-pointer hover:bg-slate-50'>
                          {uploadingDoc ? <Loader2 className='w-5 h-5 animate-spin text-slate-500' /> : <Upload className='w-5 h-5 text-slate-400 mb-1' />}
                          <span className='text-xs font-medium text-slate-600'>
                            {stmt.instructionName || 'Upload Instruction Document (PDF, DOCX, TXT, MD)'}
                          </span>
                          <input
                            type='file'
                            accept='.pdf,.docx,.txt,.md'
                            className='hidden'
                            onChange={(e) => e.target.files?.[0] && handleStatementInstructionUpload(idx, e.target.files[0])}
                          />
                        </label>

                        <div>
                          <label className='block text-xs font-semibold text-slate-600 mb-1'>Instructions (Markdown)</label>
                          <MarkdownEditor value={stmt.description} onChange={(val) => updateStatement(idx, { description: val })} />
                        </div>

                        <div className='grid grid-cols-1 sm:grid-cols-2 gap-4'>
                          <div>
                            <label className='block text-xs font-semibold text-slate-600 mb-1'>Evaluator</label>
                            <select
                              value={stmt.evaluator_type}
                              onChange={(e) => updateStatement(idx, { evaluator_type: e.target.value })}
                              className='w-full px-3 py-2 text-sm rounded-lg border border-slate-200 bg-white'
                            >
                              <option value=''>Select Evaluator</option>
                              {evaluators.map((ev) => <option key={ev.id} value={ev.id}>{ev.label}</option>)}
                            </select>
                          </div>
                          <div>
                            <label className='block text-xs font-semibold text-slate-600 mb-1'>Score / Weightage</label>
                            <input
                              type='number'
                              min={1}
                              value={stmt.maxScore}
                              onChange={(e) => updateStatement(idx, { maxScore: e.target.value })}
                              className='w-full px-3 py-2 text-sm rounded-lg border border-slate-200 bg-white'
                            />
                          </div>
                        </div>

                        {/* Statement Rubrics */}
                        <div className='rounded-xl border border-slate-200 bg-white p-4 space-y-3'>
                          <div className='flex flex-col sm:flex-row sm:items-center justify-between gap-2'>
                            <h3 className='text-sm font-bold text-[#1e293b]'>Evaluation Rubrics</h3>
                            <div className='flex items-center gap-2 flex-wrap'>
                              <div className='flex items-center gap-0.5 border border-slate-200 rounded-lg p-0.5 bg-slate-50'>
                                <button
                                  type='button'
                                  onClick={() => switchStatementRubricMode(idx, 'json')}
                                  className={`px-2.5 py-1 rounded-md text-xs font-medium cursor-pointer ${
                                    stmt.rubricViewMode === 'json' ? 'bg-white text-slate-900 shadow-xs font-semibold' : 'text-slate-500'
                                  }`}
                                >
                                  JSON
                                </button>
                                <button
                                  type='button'
                                  onClick={() => switchStatementRubricMode(idx, 'builder')}
                                  className={`px-2.5 py-1 rounded-md text-xs font-medium cursor-pointer ${
                                    stmt.rubricViewMode === 'builder' ? 'bg-white text-slate-900 shadow-xs font-semibold' : 'text-slate-500'
                                  }`}
                                >
                                  Builder
                                </button>
                              </div>
                              <button
                                type='button'
                                disabled={genRubricLoading || !canGenStmt}
                                title={!canGenStmt ? 'Select an Evaluator and add Instructions first' : undefined}
                                onClick={() => handleAutoGenerateRubric(idx)}
                                className='inline-flex items-center gap-1 px-3 py-1.5 rounded-lg text-xs font-semibold bg-emerald-50 text-emerald-700 hover:bg-emerald-100 disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer'
                              >
                                <Sparkles className='w-3.5 h-3.5' /> {genRubricLoading ? 'Generating...' : 'Auto-Generate Rubric'}
                              </button>
                            </div>
                          </div>

                          {stmt.rubricViewMode === 'json' ? (
                            <textarea
                              rows={5}
                              value={stmt.rubricJson}
                              onChange={(e) => updateStatement(idx, { rubricJson: e.target.value })}
                              className='w-full font-mono text-xs p-3 rounded-lg border border-slate-200 bg-slate-50/50 focus:bg-white'
                            />
                          ) : (
                            <div className='space-y-2'>
                              <div className='flex items-center justify-between'>
                                <span className='text-xs font-semibold text-slate-600'>
                                  Total: <span className='text-emerald-600'>{stmt.rubrics.reduce((s, r) => s + r.maxScore, 0)} Points</span>
                                </span>
                                <button
                                  type='button'
                                  onClick={() => updateStatement(idx, { rubrics: [...stmt.rubrics, { id: Date.now(), criteria: '', description: '', maxScore: 10 }] })}
                                  className='inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-xs font-semibold border border-emerald-200 text-emerald-700 hover:bg-emerald-50 cursor-pointer'
                                >
                                  <Plus className='w-3.5 h-3.5' /> Add Criteria
                                </button>
                              </div>
                              {stmt.rubrics.map((r) => (
                                <div key={r.id} className='grid grid-cols-1 sm:grid-cols-[1.2fr_2fr_80px_32px] gap-2 items-center p-2 rounded-lg border border-slate-200 bg-slate-50/60'>
                                  <input
                                    value={r.criteria}
                                    onChange={(e) => updateStatement(idx, { rubrics: stmt.rubrics.map((x) => (x.id === r.id ? { ...x, criteria: e.target.value } : x)) })}
                                    placeholder='Criterion'
                                    className='px-2.5 py-1.5 text-xs font-semibold rounded-md border border-slate-200 bg-white'
                                  />
                                  <input
                                    value={r.description}
                                    onChange={(e) => updateStatement(idx, { rubrics: stmt.rubrics.map((x) => (x.id === r.id ? { ...x, description: e.target.value } : x)) })}
                                    placeholder='Description'
                                    className='px-2.5 py-1.5 text-xs rounded-md border border-slate-200 bg-white'
                                  />
                                  <input
                                    type='number'
                                    min={0}
                                    value={r.maxScore}
                                    onChange={(e) => updateStatement(idx, { rubrics: stmt.rubrics.map((x) => (x.id === r.id ? { ...x, maxScore: Number(e.target.value) } : x)) })}
                                    className='px-2 py-1.5 text-xs font-semibold text-center rounded-md border border-slate-200 bg-white'
                                  />
                                  <button
                                    type='button'
                                    onClick={() => updateStatement(idx, { rubrics: stmt.rubrics.filter((x) => x.id !== r.id) })}
                                    className='p-1 text-slate-400 hover:text-red-600 cursor-pointer'
                                  >
                                    <Trash2 className='w-3.5 h-3.5' />
                                  </button>
                                </div>
                              ))}
                            </div>
                          )}
                        </div>

                        {/* Power BI Reference Document / Drive Link */}
                        {(stmt.evaluator_type || '').toUpperCase() === 'POWERBI' && (
                          <div className='rounded-xl border border-indigo-200 bg-indigo-50/40 p-3.5 space-y-1.5'>
                            <label className='block text-xs font-semibold text-slate-800'>
                              Power BI Reference Document / Google Drive Link <span className='text-rose-500'>*</span>
                            </label>
                            <input
                              type='url'
                              value={stmt.referenceDocUrl}
                              onChange={(e) => updateStatement(idx, { referenceDocUrl: e.target.value })}
                              placeholder='https://drive.google.com/... or https://docs.google.com/...'
                              className='w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs text-slate-800 placeholder:text-slate-400 focus:border-indigo-500 focus:outline-none'
                            />
                            <p className='text-[11px] text-slate-500'>
                              Required before saving or generating Power BI test cases. View access is verified automatically.
                            </p>
                            <PowerBiReferenceTools
                              referenceUrl={stmt.referenceDocUrl}
                              rubricJson={stmt.rubricJson}
                              testCasesJson={stmt.testCasesJson}
                              onManifestUpdate={(nextJson) => updateStatement(idx, { testCasesJson: nextJson })}
                            />
                          </div>
                        )}

                        {/* Statement Test Cases */}
                        <div className='rounded-xl border border-slate-200 bg-white p-4 space-y-3'>
                          <div className='flex flex-col sm:flex-row sm:items-center justify-between gap-2'>
                            <div>
                              <h3 className='text-sm font-bold text-[#1e293b]'>
                                Test Cases {REQUIRES_TEST_CASES.has((stmt.evaluator_type || '').toUpperCase())
                                  ? <span className='text-red-500'>*</span>
                                  : <span className='text-xs font-normal text-slate-400'>(Optional for this evaluator)</span>}
                              </h3>
                            </div>
                            <div className='flex items-center gap-2 flex-wrap'>
                              <div className='flex items-center gap-0.5 border border-slate-200 rounded-lg p-0.5 bg-slate-50'>
                                <button
                                  type='button'
                                  onClick={() => switchStatementTestCaseMode(idx, 'json')}
                                  className={`px-2.5 py-1 rounded-md text-xs font-medium cursor-pointer ${
                                    stmt.testCaseViewMode === 'json' ? 'bg-white text-slate-900 shadow-xs font-semibold' : 'text-slate-500'
                                  }`}
                                >
                                  JSON / Spec
                                </button>
                                <button
                                  type='button'
                                  onClick={() => switchStatementTestCaseMode(idx, 'builder')}
                                  className={`px-2.5 py-1 rounded-md text-xs font-medium cursor-pointer ${
                                    stmt.testCaseViewMode === 'builder' ? 'bg-white text-slate-900 shadow-xs font-semibold' : 'text-slate-500'
                                  }`}
                                >
                                  Builder
                                </button>
                              </div>
                              <button
                                type='button'
                                disabled={genTestsLoading || !canGenStmt}
                                title={!canGenStmt ? 'Select an Evaluator and add Instructions first' : undefined}
                                onClick={() => handleAutoGenerateTests(idx)}
                                className='inline-flex items-center gap-1 px-3 py-1.5 rounded-lg text-xs font-semibold bg-indigo-50 text-indigo-700 hover:bg-indigo-100 disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer'
                              >
                                <Sparkles className='w-3.5 h-3.5' /> {genTestsLoading ? 'Generating...' : 'Auto-Generate Test Cases'}
                              </button>
                            </div>
                          </div>

                          {stmt.testCaseViewMode === 'json' ? (
                            <textarea
                              rows={5}
                              value={stmt.testCasesJson}
                              onChange={(e) => updateStatement(idx, { testCasesJson: e.target.value })}
                              className='w-full font-mono text-xs p-3 rounded-lg border border-slate-200 bg-slate-50/50 focus:bg-white'
                            />
                          ) : (
                            <div className='space-y-2'>
                              <div className='flex items-center justify-between'>
                                <span className='text-xs font-semibold text-slate-600'>
                                  Total: <span className='text-indigo-600'>{stmt.testCases.reduce((s, t) => s + t.score, 0)} Points</span>
                                </span>
                                <button
                                  type='button'
                                  onClick={() => updateStatement(idx, { testCases: [...stmt.testCases, { id: Date.now(), input: '', output: '', score: 10 }] })}
                                  className='inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-xs font-semibold border border-indigo-200 text-indigo-700 hover:bg-indigo-50 cursor-pointer'
                                >
                                  <Plus className='w-3.5 h-3.5' /> Add Test Case
                                </button>
                              </div>
                              {stmt.testCases.map((tc) => (
                                <div key={tc.id} className='grid grid-cols-1 sm:grid-cols-[1fr_1fr_80px_32px] gap-2 items-center p-2 rounded-lg border border-slate-200 bg-slate-50/60'>
                                  <input
                                    value={tc.input}
                                    onChange={(e) => updateStatement(idx, { testCases: stmt.testCases.map((x) => (x.id === tc.id ? { ...x, input: e.target.value } : x)) })}
                                    placeholder='Input'
                                    className='px-2.5 py-1.5 font-mono text-xs rounded-md border border-slate-200 bg-white'
                                  />
                                  <input
                                    value={tc.output}
                                    onChange={(e) => updateStatement(idx, { testCases: stmt.testCases.map((x) => (x.id === tc.id ? { ...x, output: e.target.value } : x)) })}
                                    placeholder='Expected Output'
                                    className='px-2.5 py-1.5 font-mono text-xs rounded-md border border-slate-200 bg-white'
                                  />
                                  <input
                                    type='number'
                                    min={0}
                                    value={tc.score}
                                    onChange={(e) => updateStatement(idx, { testCases: stmt.testCases.map((x) => (x.id === tc.id ? { ...x, score: Number(e.target.value) } : x)) })}
                                    className='px-2 py-1.5 text-xs font-semibold text-center rounded-md border border-slate-200 bg-white'
                                  />
                                  <button
                                    type='button'
                                    onClick={() => updateStatement(idx, { testCases: stmt.testCases.filter((x) => x.id !== tc.id) })}
                                    className='p-1 text-slate-400 hover:text-red-600 cursor-pointer'
                                  >
                                    <Trash2 className='w-3.5 h-3.5' />
                                  </button>
                                </div>
                              ))}
                            </div>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>

                <label className='flex items-center gap-2 text-xs font-medium text-slate-700 cursor-pointer pt-1'>
                  <input type='checkbox' checked={enablePlagiarism} onChange={(e) => setEnablePlagiarism(e.target.checked)} /> Enable Plagiarism / Similarity Check (Flags for review)
                </label>
              </div>

              {/* 3. Group Formation (DOWN — after Problem Statements) */}
              <div className='rounded-xl border border-slate-200 bg-white p-6 space-y-4'>
                <div className='flex flex-col sm:flex-row sm:items-center justify-between gap-3'>
                  <div className='flex items-center gap-2'>
                    <Users className='w-4 h-4 text-[#333D7C]' />
                    <h2 className='text-base font-bold text-[#1e293b]'>Group Formation</h2>
                    {selectedColleges.length > 0 && (
                      <span className='px-2 py-0.5 rounded-full text-xs font-semibold bg-indigo-50 text-[#333D7C]'>
                        {loadingStudents ? 'Loading students...' : `${eligibleStudents.length} students • ${draftGroups.length} groups`}
                      </span>
                    )}
                  </div>
                  <button
                    type='button'
                    disabled={eligibleStudents.length === 0}
                    onClick={() => setGroupBoardOpen(true)}
                    className='inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg text-xs font-semibold bg-[#333D7C] text-white hover:bg-[#283063] disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer self-start sm:self-auto'
                  >
                    <Maximize2 className='w-3.5 h-3.5' /> Open Full Group Board
                  </button>
                </div>

                {statements.every((s) => !s.title.trim()) && (
                  <div className='rounded-lg border border-amber-200 bg-amber-50 px-3.5 py-2.5 text-xs text-amber-800 font-medium'>
                    You have to create at least one Problem Statement above first to assign problems to groups.
                  </div>
                )}

                <div className='grid grid-cols-1 sm:grid-cols-3 gap-4 items-center'>
                  <div>
                    <label className='block text-xs font-semibold text-slate-600 mb-1'>Students per Group</label>
                    <input
                      type='number'
                      min={1}
                      max={50}
                      value={groupSize}
                      onChange={(e) => {
                        setGroupSize(e.target.value);
                        const n = Number(e.target.value);
                        if (autoBuildGroups && n >= 1 && eligibleStudents.length > 0) {
                          handleResplitGroups(n);
                        }
                      }}
                      className='w-full px-3 py-2 text-sm rounded-lg border border-slate-200'
                    />
                  </div>
                  <label className='flex items-center gap-2 text-xs font-medium text-slate-700 pt-4 cursor-pointer'>
                    <input type='checkbox' checked={autoBuildGroups} onChange={(e) => setAutoBuildGroups(e.target.checked)} /> Auto-build groups on create
                  </label>
                  <label className='flex items-center gap-2 text-xs font-medium text-slate-700 pt-4 cursor-pointer'>
                    <input type='checkbox' checked={leaderOnlySubmit} onChange={(e) => setLeaderOnlySubmit(e.target.checked)} /> Leader-only submission
                  </label>
                </div>

                {selectedColleges.length === 0 ? (
                  <div className='rounded-lg border border-dashed border-slate-200 bg-slate-50/70 p-4 text-xs text-slate-500'>
                    Select at least one <strong>College</strong> above to load students and organize group cards.
                  </div>
                ) : loadingStudents ? (
                  <div className='flex items-center gap-2 text-xs text-slate-500 py-3'>
                    <Loader2 className='w-4 h-4 animate-spin' /> Loading eligible students...
                  </div>
                ) : studentLoadError ? (
                  <div className='rounded-lg border border-red-200 bg-red-50 p-4 text-xs text-red-700'>
                    Failed to load students: {studentLoadError} (restart the backend server if you haven&apos;t yet).
                  </div>
                ) : eligibleStudents.length === 0 ? (
                  <div className='rounded-lg border border-dashed border-amber-200 bg-amber-50/60 p-4 text-xs text-amber-800'>
                    No students matched the selected College / Course / Graduation Year filters.
                  </div>
                ) : (
                  <div className='space-y-2.5'>
                    <div className='grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3 max-h-64 overflow-y-auto pr-1'>
                      {draftGroups.map((grp) => {
                        const assignedStmt = statements.find((s) => s.id === grp.statementId && s.title.trim())?.title;
                        return (
                          <div key={grp.id} className='rounded-xl border border-slate-200 bg-slate-50/70 p-3 space-y-2'>
                            <div className='flex items-center justify-between gap-2'>
                              <span className='text-xs font-bold text-[#1e293b] truncate'>{grp.name}</span>
                              <span className='text-[11px] font-semibold px-1.5 py-0.5 rounded bg-white border border-slate-200 text-slate-600'>
                                {grp.students.length} members
                              </span>
                            </div>
                            <div className='text-[11px] font-medium text-indigo-700 bg-indigo-50 border border-indigo-100 rounded-md px-2 py-1 truncate'>
                              Problem: {assignedStmt || (statements.some((s) => s.title.trim()) ? 'Auto-assign evenly' : 'No problem created yet')}
                            </div>
                            <div className='flex flex-wrap gap-1'>
                              {grp.students.map((s) => {
                                const isLeader = grp.leaderId === s.id;
                                return (
                                  <span
                                    key={s.id}
                                    className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[11px] border ${
                                      isLeader
                                        ? 'bg-amber-50 border-amber-200 text-amber-800 font-semibold'
                                        : 'bg-white border-slate-200 text-slate-700'
                                    }`}
                                  >
                                    {isLeader && <Crown className='w-2.5 h-2.5 text-amber-600' />}
                                    {s.name || s.email}
                                  </span>
                                );
                              })}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                    <p className='text-[11px] text-slate-500'>
                      Click <strong>Open Full Group Board</strong> to drag &amp; drop students between groups, swap members, change leaders, or assign problem statements to each group.
                    </p>
                  </div>
                )}
              </div>
            </>
          ) : (
            <>
              {/* 2. Evaluation Setup (Assignments & Weekly Tasks) */}
              <div className='rounded-xl border border-slate-200 bg-white p-6 space-y-4'>
                <h2 className='text-base font-bold text-[#1e293b]'>Evaluation Setup</h2>
                <label className='flex flex-col items-center justify-center border-2 border-dashed border-slate-200 rounded-xl p-5 cursor-pointer hover:bg-slate-50'>
                  {uploadingDoc ? <Loader2 className='w-5 h-5 animate-spin text-slate-500' /> : <Upload className='w-5 h-5 text-slate-400 mb-1' />}
                  <span className='text-xs font-medium text-slate-600'>{instructionName || 'Upload Instruction Document (PDF, DOCX, TXT, MD)'}</span>
                  <input type='file' accept='.pdf,.docx,.txt,.md' className='hidden' onChange={(e) => e.target.files?.[0] && handleInstructionUpload(e.target.files[0])} />
                </label>
                <div>
                  <label className='block text-xs font-semibold text-slate-600 mb-1'>Assignment Instructions (Markdown)</label>
                  <MarkdownEditor value={assignmentDescription} onChange={setAssignmentDescription} />
                </div>
                <div className='grid grid-cols-1 sm:grid-cols-2 gap-4'>
                  <div>
                    <label className='block text-xs font-semibold text-slate-600 mb-1'>Evaluator</label>
                    <select value={evaluatorType} onChange={(e) => setEvaluatorType(e.target.value)} className='w-full px-3 py-2 text-sm rounded-lg border border-slate-200 bg-white'>
                      <option value=''>Select Evaluator</option>
                      {evaluators.map((ev) => <option key={ev.id} value={ev.id}>{ev.label}</option>)}
                    </select>
                  </div>
                  <div>
                    <label className='block text-xs font-semibold text-slate-600 mb-1'>Weightage (%)</label>
                    <input type='number' value={weightage} onChange={(e) => setWeightage(e.target.value)} className='w-full px-3 py-2 text-sm rounded-lg border border-slate-200' />
                  </div>
                </div>
                <label className='flex items-center gap-2 text-xs font-medium text-slate-700 cursor-pointer'>
                  <input type='checkbox' checked={enablePlagiarism} onChange={(e) => setEnablePlagiarism(e.target.checked)} /> Enable Plagiarism / Similarity Check (Flags for review)
                </label>
              </div>

          {/* 3. Rubrics & 4. Test Cases (Assignments & Weekly Tasks) */}
          {(evaluatorType || '').toUpperCase() === 'POWERBI' && (
            <div className='rounded-xl border border-indigo-200 bg-indigo-50/40 p-4 space-y-1.5'>
              <label className='block text-xs font-semibold text-slate-800'>
                Power BI Reference Document / Google Drive Link <span className='text-rose-500'>*</span>
              </label>
              <input
                type='url'
                value={referenceDocUrl}
                onChange={(e) => setReferenceDocUrl(e.target.value)}
                placeholder='https://drive.google.com/... or https://docs.google.com/...'
                className='w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs text-slate-800 placeholder:text-slate-400 focus:border-indigo-500 focus:outline-none'
              />
              <p className='text-[11px] text-slate-500'>
                Required before creating/saving or generating Power BI test cases. View access is checked automatically and saved inside <code className='text-indigo-700'>referencePack</code>.
              </p>
              <PowerBiReferenceTools
                referenceUrl={referenceDocUrl}
                rubricJson={rubricJson}
                testCasesJson={testCasesJson}
                onManifestUpdate={setTestCasesJson}
              />
            </div>
          )}

          <div className='rounded-xl border border-slate-200 bg-white p-6 space-y-3'>
            <div className='flex flex-col sm:flex-row sm:items-center justify-between gap-3'>
              <div>
                <h2 className='text-base font-bold text-[#1e293b]'>Evaluation Rubrics</h2>
                <p className='text-xs text-slate-500 mt-0.5'>Weighted grading criteria for AI or manual grading</p>
              </div>
              <div className='flex items-center gap-2 flex-wrap'>
                <div className='flex items-center gap-0.5 border border-slate-200 rounded-lg p-0.5 bg-slate-50'>
                  <button
                    type='button'
                    onClick={() => switchRubricMode('json')}
                    className={`px-2.5 py-1 rounded-md text-xs font-medium cursor-pointer ${
                      rubricViewMode === 'json' ? 'bg-white text-slate-900 shadow-xs font-semibold' : 'text-slate-500 hover:text-slate-800'
                    }`}
                  >
                    JSON
                  </button>
                  <button
                    type='button'
                    onClick={() => switchRubricMode('builder')}
                    className={`px-2.5 py-1 rounded-md text-xs font-medium cursor-pointer ${
                      rubricViewMode === 'builder' ? 'bg-white text-slate-900 shadow-xs font-semibold' : 'text-slate-500 hover:text-slate-800'
                    }`}
                  >
                    Builder
                  </button>
                </div>
                <button
                  type='button'
                  disabled={genRubricLoading || !canGenerateEvaluation}
                  title={!canGenerateEvaluation ? 'Select an Evaluator and add Assignment Instructions first' : undefined}
                  onClick={() => handleAutoGenerateRubric()}
                  className='inline-flex items-center gap-1 px-3 py-1.5 rounded-lg text-xs font-semibold bg-emerald-50 text-emerald-700 hover:bg-emerald-100 disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer'
                >
                  <Sparkles className='w-3.5 h-3.5' /> {genRubricLoading ? 'Generating...' : 'Auto-Generate Rubric'}
                </button>
              </div>
            </div>

            {rubricViewMode === 'json' ? (
              <div className='space-y-1.5'>
                <textarea rows={7} value={rubricJson} onChange={(e) => setRubricJson(e.target.value)} className='w-full font-mono text-xs p-3 rounded-lg border border-slate-200 bg-slate-50/50 focus:bg-white' />
                <p className='text-[11px] text-slate-400'>The sum of criteria weights should equal 100 for percentage-based grading.</p>
              </div>
            ) : (
              <div className='space-y-3'>
                <div className='flex items-center justify-between'>
                  <div className='inline-flex items-center gap-1.5 px-2.5 py-1 bg-slate-100 text-slate-700 rounded-lg text-xs font-semibold'>
                    <span>Total:</span>
                    <span className='text-emerald-600'>{rubrics.reduce((s, r) => s + r.maxScore, 0)} Points</span>
                  </div>
                  <button
                    type='button'
                    onClick={() => setRubrics((prev) => [...prev, { id: Date.now(), criteria: '', description: '', maxScore: 10 }])}
                    className='inline-flex items-center gap-1 px-3 py-1.5 rounded-lg text-xs font-semibold border border-emerald-200 text-emerald-700 hover:bg-emerald-50 cursor-pointer'
                  >
                    <Plus className='w-3.5 h-3.5' /> Add Criteria
                  </button>
                </div>

                {rubrics.length === 0 ? (
                  <div className='py-6 text-center border-2 border-dashed border-slate-200 rounded-xl bg-slate-50/50 text-xs text-slate-500'>
                    No rubric criteria added yet. Click &ldquo;Add Criteria&rdquo; or &ldquo;Auto-Generate Rubric&rdquo;.
                  </div>
                ) : (
                  <div className='space-y-2'>
                    <div className='hidden sm:grid sm:grid-cols-[1.2fr_2fr_90px_36px] gap-2.5 px-2 text-[11px] font-semibold text-slate-500 uppercase'>
                      <span>Criterion Name</span>
                      <span>Description</span>
                      <span className='text-center'>Max Score</span>
                      <span></span>
                    </div>
                    {rubrics.map((r) => (
                      <div key={r.id} className='grid grid-cols-1 sm:grid-cols-[1.2fr_2fr_90px_36px] gap-2.5 items-center p-2.5 rounded-xl border border-slate-200 bg-slate-50/60'>
                        <input
                          value={r.criteria}
                          onChange={(e) => setRubrics((prev) => prev.map((x) => (x.id === r.id ? { ...x, criteria: e.target.value } : x)))}
                          placeholder='e.g. Code Structure'
                          className='px-2.5 py-1.5 text-xs font-semibold rounded-lg border border-slate-200 bg-white'
                        />
                        <input
                          value={r.description}
                          onChange={(e) => setRubrics((prev) => prev.map((x) => (x.id === r.id ? { ...x, description: e.target.value } : x)))}
                          placeholder='e.g. Fulfills primary requirements...'
                          className='px-2.5 py-1.5 text-xs rounded-lg border border-slate-200 bg-white'
                        />
                        <input
                          type='number'
                          min={0}
                          value={r.maxScore}
                          onChange={(e) => setRubrics((prev) => prev.map((x) => (x.id === r.id ? { ...x, maxScore: Number(e.target.value) } : x)))}
                          className='px-2 py-1.5 text-xs font-semibold text-center rounded-lg border border-slate-200 bg-white'
                        />
                        <button
                          type='button'
                          onClick={() => setRubrics((prev) => prev.filter((x) => x.id !== r.id))}
                          className='p-1.5 text-slate-400 hover:text-red-600 rounded-lg cursor-pointer justify-self-end sm:justify-self-center'
                          title='Delete criterion'
                        >
                          <Trash2 className='w-4 h-4' />
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>

          {(evaluatorType || '').toUpperCase() === 'POWERBI' && (
            <div className='rounded-xl border border-indigo-200 bg-indigo-50/40 p-4 space-y-1.5'>
              <label className='block text-xs font-semibold text-slate-800'>
                Power BI Reference Document / Google Drive Link <span className='text-rose-500'>*</span>
              </label>
              <input
                type='url'
                value={referenceDocUrl}
                onChange={(e) => setReferenceDocUrl(e.target.value)}
                placeholder='https://drive.google.com/... or https://docs.google.com/...'
                className='w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs text-slate-800 placeholder:text-slate-400 focus:border-indigo-500 focus:outline-none'
              />
              <p className='text-[11px] text-slate-500'>
                Required before creating/saving or generating Power BI test cases. View access is checked automatically and saved inside <code className='text-indigo-700'>referencePack</code>.
              </p>
              <PowerBiReferenceTools
                referenceUrl={referenceDocUrl}
                rubricJson={rubricJson}
                testCasesJson={testCasesJson}
                onManifestUpdate={setTestCasesJson}
              />
            </div>
          )}

          <div className='rounded-xl border border-slate-200 bg-white p-6 space-y-3'>
            <div className='flex flex-col sm:flex-row sm:items-center justify-between gap-3'>
              <div>
                <h2 className='text-base font-bold text-[#1e293b]'>
                  Test Cases {REQUIRES_TEST_CASES.has((evaluatorType || '').toUpperCase())
                    ? <span className='text-red-500'>*</span>
                    : <span className='text-xs font-normal text-slate-400'>(Optional for this evaluator)</span>}
                </h2>
                <p className='text-xs text-slate-500 mt-0.5'>Automated testing rules or input/output cases</p>
              </div>
              <div className='flex items-center gap-2 flex-wrap'>
                <div className='flex items-center gap-0.5 border border-slate-200 rounded-lg p-0.5 bg-slate-50'>
                  <button
                    type='button'
                    onClick={() => switchTestCaseMode('json')}
                    className={`px-2.5 py-1 rounded-md text-xs font-medium cursor-pointer ${
                      testCaseViewMode === 'json' ? 'bg-white text-slate-900 shadow-xs font-semibold' : 'text-slate-500 hover:text-slate-800'
                    }`}
                  >
                    JSON / Spec
                  </button>
                  <button
                    type='button'
                    onClick={() => switchTestCaseMode('builder')}
                    className={`px-2.5 py-1 rounded-md text-xs font-medium cursor-pointer ${
                      testCaseViewMode === 'builder' ? 'bg-white text-slate-900 shadow-xs font-semibold' : 'text-slate-500 hover:text-slate-800'
                    }`}
                  >
                    Builder
                  </button>
                </div>
                <button
                  type='button'
                  disabled={genTestsLoading || !canGenerateEvaluation}
                  title={!canGenerateEvaluation ? 'Select an Evaluator and add Assignment Instructions first' : undefined}
                  onClick={() => handleAutoGenerateTests()}
                  className='inline-flex items-center gap-1 px-3 py-1.5 rounded-lg text-xs font-semibold bg-indigo-50 text-indigo-700 hover:bg-indigo-100 disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer'
                >
                  <Sparkles className='w-3.5 h-3.5' /> {genTestsLoading ? 'Generating...' : 'Auto-Generate Test Cases'}
                </button>
              </div>
            </div>

            {testCaseViewMode === 'json' ? (
              <div className='space-y-1.5'>
                <textarea rows={7} value={testCasesJson} onChange={(e) => setTestCasesJson(e.target.value)} className='w-full font-mono text-xs p-3 rounded-lg border border-slate-200 bg-slate-50/50 focus:bg-white' />
                <p className='text-[11px] text-slate-400'>For React, Fullstack, or Backend tasks, you can paste JSON rules or switch to Builder for input/output test cases.</p>
              </div>
            ) : (
              <div className='space-y-3'>
                <div className='flex items-center justify-between'>
                  <div className='inline-flex items-center gap-1.5 px-2.5 py-1 bg-slate-100 text-slate-700 rounded-lg text-xs font-semibold'>
                    <span>Total:</span>
                    <span className='text-indigo-600'>{testCases.reduce((s, t) => s + t.score, 0)} Points</span>
                  </div>
                  <button
                    type='button'
                    onClick={() => setTestCases((prev) => [...prev, { id: Date.now(), input: '', output: '', score: 10 }])}
                    className='inline-flex items-center gap-1 px-3 py-1.5 rounded-lg text-xs font-semibold border border-indigo-200 text-indigo-700 hover:bg-indigo-50 cursor-pointer'
                  >
                    <Plus className='w-3.5 h-3.5' /> Add Test Case
                  </button>
                </div>

                {testCases.length === 0 ? (
                  <div className='py-6 text-center border-2 border-dashed border-slate-200 rounded-xl bg-slate-50/50 text-xs text-slate-500'>
                    No test cases added yet. Click &ldquo;Add Test Case&rdquo; or &ldquo;Auto-Generate Test Cases&rdquo;.
                  </div>
                ) : (
                  <div className='space-y-2'>
                    <div className='hidden sm:grid sm:grid-cols-[1fr_1fr_90px_36px] gap-2.5 px-2 text-[11px] font-semibold text-slate-500 uppercase'>
                      <span>Input (Arguments)</span>
                      <span>Expected Output</span>
                      <span className='text-center'>Score</span>
                      <span></span>
                    </div>
                    {testCases.map((tc) => (
                      <div key={tc.id} className='grid grid-cols-1 sm:grid-cols-[1fr_1fr_90px_36px] gap-2.5 items-center p-2.5 rounded-xl border border-slate-200 bg-slate-50/60'>
                        <input
                          value={tc.input}
                          onChange={(e) => setTestCases((prev) => prev.map((x) => (x.id === tc.id ? { ...x, input: e.target.value } : x)))}
                          placeholder='e.g. 5, 10'
                          className='px-2.5 py-1.5 font-mono text-xs rounded-lg border border-slate-200 bg-white'
                        />
                        <input
                          value={tc.output}
                          onChange={(e) => setTestCases((prev) => prev.map((x) => (x.id === tc.id ? { ...x, output: e.target.value } : x)))}
                          placeholder='e.g. 15'
                          className='px-2.5 py-1.5 font-mono text-xs rounded-lg border border-slate-200 bg-white'
                        />
                        <input
                          type='number'
                          min={0}
                          value={tc.score}
                          onChange={(e) => setTestCases((prev) => prev.map((x) => (x.id === tc.id ? { ...x, score: Number(e.target.value) } : x)))}
                          className='px-2 py-1.5 text-xs font-semibold text-center rounded-lg border border-slate-200 bg-white'
                        />
                        <button
                          type='button'
                          onClick={() => setTestCases((prev) => prev.filter((x) => x.id !== tc.id))}
                          className='p-1.5 text-slate-400 hover:text-red-600 rounded-lg cursor-pointer justify-self-end sm:justify-self-center'
                          title='Delete test case'
                        >
                          <Trash2 className='w-4 h-4' />
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>
          </>
          )}

          {/* 5. Allowed Submission Methods (Exact CreateAssignment.tsx Parity) */}
          <div className='rounded-xl border border-slate-200 bg-white p-6 space-y-4'>
            <div className='flex flex-col sm:flex-row sm:items-center justify-between gap-2.5'>
              <div>
                <h2 className='text-sm sm:text-base font-semibold text-slate-900'>Allowed Submission Methods</h2>
                <p className='text-xs text-slate-500 mt-0.5'>Choose which formats learners can submit for this assignment</p>
              </div>
              <button
                type='button'
                onClick={() => setAllowedTypes([...ALL_SUBMISSION_TYPES])}
                className='text-xs h-8 px-3 rounded-md border border-blue-200 text-blue-600 hover:bg-blue-50 font-medium cursor-pointer self-start sm:self-auto'
              >
                Select All
              </button>
            </div>
            <div className='grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3 mt-2'>
              {[
                {
                  id: 'file' as SubmissionType,
                  title: 'Document / File Upload',
                  desc: 'Direct file upload: PDF, DOCX, XLSX, TXT, ZIP',
                  iconBg: 'bg-blue-50 text-blue-600 border-blue-100',
                  renderIcon: () => (
                    <svg className='w-5 h-5' viewBox='0 0 24 24' fill='none' stroke='currentColor' strokeWidth='2' strokeLinecap='round' strokeLinejoin='round'>
                      <path d='M14.5 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7.5L14.5 2z' />
                      <polyline points='14 2 14 8 20 8' />
                      <path d='M12 18v-6' />
                      <path d='M9 15l3-3 3 3' />
                    </svg>
                  ),
                },
                {
                  id: 'github' as SubmissionType,
                  title: 'GitHub / Git Repository',
                  desc: 'Public code repository: GitHub, GitLab, Bitbucket',
                  iconBg: 'bg-slate-900 text-white border-slate-800',
                  renderIcon: () => (
                    <svg className='w-5 h-5' viewBox='0 0 24 24' fill='currentColor'>
                      <path fillRule='evenodd' clipRule='evenodd' d='M12 2C6.477 2 2 6.484 2 12.017c0 4.425 2.865 8.18 6.839 9.504.5.092.682-.217.682-.483 0-.237-.008-.868-.013-1.703-2.782.605-3.369-1.343-3.369-1.343-.454-1.158-1.11-1.466-1.11-1.466-.908-.62.069-.608.069-.608 1.003.07 1.53 1.032 1.53 1.032.892 1.53 2.341 1.088 2.91.832.092-.647.35-1.088.636-1.338-2.22-.253-4.555-1.113-4.555-4.951 0-1.093.39-1.988 1.029-2.688-.103-.253-.446-1.272.098-2.65 0 0 .84-.27 2.75 1.026A9.564 9.564 0 0112 6.844c.85.004 1.705.115 2.504.337 1.909-1.296 2.747-1.027 2.747-1.027.546 1.379.202 2.398.1 2.651.64.7 1.028 1.595 1.028 2.688 0 3.848-2.339 4.695-4.566 4.943.359.309.678.92.678 1.855 0 1.338-.012 2.419-.012 2.747 0 .268.18.58.688.482A10.019 10.019 0 0022 12.017C22 6.484 17.522 2 12 2z' />
                    </svg>
                  ),
                },
                {
                  id: 'docs' as SubmissionType,
                  title: 'Google Docs / Office 365',
                  desc: 'Cloud document links with sharing permissions',
                  iconBg: 'bg-blue-50 border-blue-100',
                  renderIcon: () => (
                    <svg className='w-5 h-5' viewBox='0 0 24 24' fill='none'>
                      <path d='M14 2H6C4.89543 2 4 2.89543 4 4V20C4 21.1046 4.89543 22 6 22H18C19.1046 22 20 21.1046 20 20V8L14 2Z' fill='#4285F4' />
                      <path d='M14 2V8H20L14 2Z' fill='#A1C2FA' />
                      <path d='M8 12.5H16M8 16.5H13' stroke='white' strokeWidth='1.5' strokeLinecap='round' />
                    </svg>
                  ),
                },
                {
                  id: 'figma' as SubmissionType,
                  title: 'Figma Design / Prototype',
                  desc: 'Figma files, interactive prototypes, or FigJam boards',
                  iconBg: 'bg-purple-50 border-purple-100',
                  renderIcon: () => (
                    <svg className='w-5 h-5' viewBox='0 0 38 57' fill='none'>
                      <path d='M19 28.5C19 23.2533 23.2533 19 28.5 19C33.7467 19 38 23.2533 38 28.5C38 33.7467 33.7467 38 28.5 38C23.2533 38 19 33.7467 19 28.5Z' fill='#1ABCFE' />
                      <path d='M0 47.5C0 42.2533 4.25329 38 9.5 38H19V47.5C19 52.7467 14.7467 57 9.5 57C4.25329 57 0 52.7467 0 47.5Z' fill='#0ACF83' />
                      <path d='M19 0V19H28.5C33.7467 19 38 14.7467 38 9.5C38 4.25329 33.7467 0 28.5 0H19Z' fill='#FF7262' />
                      <path d='M0 9.5C0 14.7467 4.25329 19 9.5 19H19V0H9.5C4.25329 0 0 4.25329 0 9.5Z' fill='#F24E1E' />
                      <path d='M0 28.5C0 33.7467 4.25329 38 9.5 38H19V19H9.5C4.25329 19 0 23.2533 0 28.5Z' fill='#A259FF' />
                    </svg>
                  ),
                },
                {
                  id: 'excel' as SubmissionType,
                  title: 'Google Sheets / Excel Online',
                  desc: 'Cloud spreadsheets for data and financial models',
                  iconBg: 'bg-emerald-50 border-emerald-100',
                  renderIcon: () => (
                    <svg className='w-5 h-5' viewBox='0 0 24 24' fill='none'>
                      <path d='M14 2H6C4.89543 2 4 2.89543 4 4V20C4 21.1046 4.89543 22 6 22H18C19.1046 22 20 21.1046 20 20V8L14 2Z' fill='#0F9D58' />
                      <path d='M14 2V8H20L14 2Z' fill='#87CEAC' />
                      <rect x='7.5' y='11.5' width='9' height='7' rx='0.5' stroke='white' strokeWidth='1.2' fill='none' />
                      <path d='M7.5 14H16.5M12 11.5V18.5' stroke='white' strokeWidth='1.2' />
                    </svg>
                  ),
                },
                {
                  id: 'drive' as SubmissionType,
                  title: 'Google Drive',
                  desc: 'Files or folders in Google Drive (Anyone with link)',
                  iconBg: 'bg-emerald-50 border-emerald-100',
                  renderIcon: () => (
                    <svg className='w-5 h-5' viewBox='0 0 87.3 78'>
                      <path d='M6.6 66.85l3.85 6.65c.8 1.4 1.95 2.5 3.3 3.3l13.75-23.8H0c0 1.55.4 3.1 1.2 4.5z' fill='#0066DA'/>
                      <path d='M43.65 25L29.9 1.2c-1.35.8-2.5 1.9-3.3 3.3l-25.4 44C.4 50 0 51.55 0 53.1h27.5z' fill='#00AC47'/>
                      <path d='M73.55 76.8c1.35-.8 2.5-1.9 3.3-3.3l1.6-2.75 7.65-13.25c.8-1.4 1.2-2.95 1.2-4.5H59.8l5.85 10.1z' fill='#EA4335'/>
                      <path d='M43.65 25L57.4 1.2C56.05.4 54.5 0 52.9 0H34.4c-1.6 0-3.15.45-4.5 1.2z' fill='#00832D'/>
                      <path d='M59.8 53.1H27.5L13.75 76.8c1.35.8 2.9 1.2 4.5 1.2h50.8c1.6 0 3.15-.45 4.5-1.2z' fill='#2684FC'/>
                      <path d='M73.4 26.5l-12.7-22c-.8-1.4-1.95-2.5-3.3-3.3L43.65 25l16.15 28.1H87.3c0-1.55-.4-3.1-1.2-4.5z' fill='#FFBA00'/>
                    </svg>
                  ),
                },
                {
                  id: 'url' as SubmissionType,
                  title: 'General URL / Live App',
                  desc: 'Deployed web applications, portfolios, or external links',
                  iconBg: 'bg-amber-50 text-amber-600 border-amber-100',
                  renderIcon: () => (
                    <svg className='w-5 h-5' viewBox='0 0 24 24' fill='none' stroke='currentColor' strokeWidth='2' strokeLinecap='round' strokeLinejoin='round'>
                      <circle cx='12' cy='12' r='10' />
                      <line x1='2' y1='12' x2='22' y2='12' />
                      <path d='M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z' />
                    </svg>
                  ),
                },
              ].map((item) => {
                const isSelected = allowedTypes.includes(item.id);
                return (
                  <div
                    key={item.id}
                    onClick={() => toggleAllowedType(item.id)}
                    className={`relative flex items-start gap-3 p-3.5 rounded-xl border-2 transition-all cursor-pointer select-none ${
                      isSelected
                        ? 'border-blue-600 bg-blue-50/40 shadow-sm'
                        : 'border-slate-200 bg-white hover:border-slate-300 opacity-60 hover:opacity-80'
                    }`}
                  >
                    <div className={`w-9 h-9 rounded-xl flex items-center justify-center shrink-0 border shadow-xs ${item.iconBg}`}>
                      {item.renderIcon()}
                    </div>
                    <div className='flex-1 min-w-0'>
                      <div className='flex items-center justify-between gap-1'>
                        <h4 className='text-xs sm:text-sm font-semibold text-slate-900 truncate'>{item.title}</h4>
                        <div
                          className={`w-4 h-4 rounded-full flex items-center justify-center shrink-0 transition-colors ${
                            isSelected ? 'bg-blue-600 text-white' : 'border border-slate-300'
                          }`}
                        >
                          {isSelected && <Check className='w-2.5 h-2.5 stroke-[3]' />}
                        </div>
                      </div>
                      <p className='text-[11px] text-slate-500 leading-tight mt-0.5'>{item.desc}</p>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        </>
      )}

      {/* Footer Actions */}
      <div className='flex justify-end gap-3 pb-10'>
        <button type='button' onClick={() => navigate(`${basePath}/batch-tasks?tab=${taskType}`)} className='px-4 py-2.5 rounded-lg text-sm font-medium border border-slate-200 bg-white text-slate-700 cursor-pointer'>Cancel</button>
        {isEditMode ? (
          <button type='button' disabled={submitting || loadingEdit} onClick={() => handleSave(false)} className='px-5 py-2.5 rounded-lg text-sm font-semibold bg-[#333D7C] text-white hover:bg-[#283063] disabled:opacity-50 cursor-pointer'>
            {submitting ? 'Saving...' : isBulkEdit ? `Update ${editTaskIds.length} Tasks` : 'Save Changes'}
          </button>
        ) : (
          <>
            <button type='button' disabled={submitting} onClick={() => handleSave(false)} className='px-4 py-2.5 rounded-lg text-sm font-semibold border border-slate-200 bg-white text-[#1e293b] cursor-pointer'>Save as Draft</button>
            <button type='button' disabled={submitting} onClick={() => handleSave(true)} className='px-5 py-2.5 rounded-lg text-sm font-semibold bg-[#333D7C] text-white hover:bg-[#283063] disabled:opacity-50 cursor-pointer'>
              {submitting ? 'Saving...' : 'Create & Go Live'}
            </button>
          </>
        )}
      </div>

      <AdminAssignmentPreviewModal
        isOpen={previewOpen}
        onClose={() => setPreviewOpen(false)}
        assignmentData={{
          title: title || 'Untitled Batch Task',
          instructions: assignmentDescription,
          max_score: Number(weightage) || 100,
          evaluator_type: evaluatorType || null,
          allowed_submission_types: allowedTypes,
        }}
      />

      <GroupFormationBoardModal
        isOpen={groupBoardOpen}
        onClose={() => setGroupBoardOpen(false)}
        groups={draftGroups}
        allStudents={eligibleStudents}
        groupSize={Number(groupSize) || 5}
        showStatementSelector={taskType === 'project' || taskType === 'hackathon'}
        statements={statements.filter((s) => s.title.trim().length > 0).map((s) => ({ id: s.id, title: s.title.trim() }))}
        onChangeGroups={(next) => {
          setGroupsDirty(true);
          setDraftGroups(next);
        }}
        onResplit={handleResplitGroups}
      />
    </div>
  );
}

import { useEffect, useState } from 'react';
import { useNavigate, useParams } from 'react-router';
import { Clock, CheckCircle2, AlertTriangle, ArrowLeft, XCircle } from 'lucide-react';
import apiClient from '@/services/api';
import toast from 'react-hot-toast';

interface QuizQuestion {
  id: string;
  question_text: string;
  options: { id: string; text: string }[];
  marks: number;
}

interface QuizReviewItem {
  question_id: string;
  question_text: string;
  options: { id: string; text: string }[];
  selected_option_id: string | null;
  correct_option_id: string | null;
  is_correct: boolean;
  marks_awarded: number;
  max_marks: number;
}

interface QuizJoinResponse {
  attempt: {
    id: string;
    session_id: string;
    question_order: string[];
    option_orders: Record<string, string[]>;
    ends_at: string;
    status: string;
    score?: number | null;
  };
  questions: QuizQuestion[];
  saved_answers: { question_id: string; selected_option_id: string }[];
  max_score?: number;
  review?: QuizReviewItem[];
}

interface QuizSubmitResponse {
  attempt_id: string;
  status: string;
  score?: number;
  max_score?: number;
  review?: QuizReviewItem[];
}

export default function StudentQuizPlayer() {
  const { sessionId } = useParams<{ sessionId: string }>();
  const navigate = useNavigate();
  const [data, setData] = useState<QuizJoinResponse | null>(null);
  const [answers, setAnswers] = useState<Record<string, string>>({});
  const [currentIdx, setCurrentIdx] = useState(0);
  const [secondsLeft, setSecondsLeft] = useState<number | null>(null);
  const [savingId, setSavingId] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [submitted, setSubmitted] = useState(false);
  const [submitResult, setSubmitResult] = useState<{ score: number; maxScore: number; review: QuizReviewItem[] } | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!sessionId) return;
    apiClient
      .post<{ success: boolean; data: QuizJoinResponse }>(`/batch-tasks/quiz-sessions/${sessionId}/join`)
      .then((res) => {
        const d = res.data.data;
        setData(d);
        const map: Record<string, string> = {};
        for (const a of d.saved_answers || []) map[a.question_id] = a.selected_option_id;
        setAnswers(map);
        if (d.attempt.status !== 'in_progress') {
          setSubmitted(true);
          if (d.review) {
            setSubmitResult({
              score: Number(d.attempt.score ?? 0),
              maxScore: Number(d.max_score ?? d.review.reduce((s, r) => s + r.max_marks, 0)),
              review: d.review,
            });
          }
        }
      })
      .catch((err: unknown) => {
        const msg = (err as { response?: { data?: { message?: string } } })?.response?.data?.message || 'Unable to join quiz session';
        if (/ended|closed/i.test(msg)) {
          toast.error('Time has ended — you can no longer attempt this quiz.', { id: 'quiz-window-ended' });
        } else {
          toast.error(msg, { id: 'quiz-join-error' });
        }
        setError(msg);
      });
  }, [sessionId]);

  useEffect(() => {
    if (!data?.attempt?.ends_at || submitted) return;
    const tick = () => {
      const diff = Math.max(0, Math.floor((new Date(data.attempt.ends_at).getTime() - Date.now()) / 1000));
      setSecondsLeft(diff);
      if (diff === 0 && sessionId) {
        apiClient
          .post<{ success: boolean; data: QuizSubmitResponse }>(`/batch-tasks/quiz-sessions/${sessionId}/submit`, { autoSubmitted: true })
          .then((res) => {
            const r = res.data.data;
            if (r?.review) {
              setSubmitResult({ score: Number(r.score ?? 0), maxScore: Number(r.max_score ?? 0), review: r.review });
            }
          })
          .finally(() => setSubmitted(true));
      }
    };
    tick();
    const timer = setInterval(tick, 1000);
    return () => clearInterval(timer);
  }, [data, submitted, sessionId]);

  const handleSelect = async (questionId: string, optionId: string) => {
    if (!sessionId || submitted) return;
    setAnswers((prev) => ({ ...prev, [questionId]: optionId }));
    setSavingId(questionId);
    try {
      await apiClient.post(`/batch-tasks/quiz-sessions/${sessionId}/answer`, { question_id: questionId, selected_option_id: optionId });
    } catch (err: unknown) {
      const msg = (err as { response?: { data?: { message?: string } } })?.response?.data?.message || 'Unable to save answer';
      if (/ended|closed/i.test(msg)) {
        toast.error('Time has ended — you can no longer attempt this quiz.', { id: 'quiz-window-ended' });
        setError('Quiz window has ended');
      } else {
        toast.error(msg);
      }
    } finally {
      setSavingId(null);
    }
  };

  const handleSubmit = async () => {
    if (!sessionId || submitted || submitting) return;
    try {
      setSubmitting(true);
      const res = await apiClient.post<{ success: boolean; data: QuizSubmitResponse }>(`/batch-tasks/quiz-sessions/${sessionId}/submit`, { autoSubmitted: false });
      const r = res.data.data;
      if (r?.review) {
        setSubmitResult({ score: Number(r.score ?? 0), maxScore: Number(r.max_score ?? 0), review: r.review });
      }
      setSubmitted(true);
    } finally {
      setSubmitting(false);
    }
  };

  if (error) {
    const isEnded = /ended|closed/i.test(error);
    return (
      <div className='p-6 sm:p-8 max-w-2xl mx-auto space-y-4'>
        <button onClick={() => navigate('/dashboard/student/assignments')} className='inline-flex items-center gap-1.5 text-sm text-slate-600 hover:text-slate-900 cursor-pointer'>
          <ArrowLeft className='w-4 h-4' /> Back to Assignments
        </button>
        <div className={`rounded-2xl border p-6 space-y-3 ${isEnded ? 'border-amber-200 bg-amber-50/80' : 'border-red-200 bg-red-50'}`}>
          <div className={`flex items-center gap-2 font-bold text-base ${isEnded ? 'text-amber-900' : 'text-red-800'}`}>
            {isEnded ? <Clock className='w-5 h-5 shrink-0' /> : <AlertTriangle className='w-5 h-5 shrink-0' />}
            {isEnded ? 'Quiz Time Has Ended' : 'Unable to Open Quiz'}
          </div>
          <p className={`text-sm ${isEnded ? 'text-amber-800' : 'text-red-700'}`}>
            {isEnded
              ? 'The submission window for this quiz has closed, so you can no longer attempt or submit answers.'
              : error}
          </p>
          <button
            type='button'
            onClick={() => navigate('/dashboard/student/assignments')}
            className='px-4 py-2 rounded-lg text-xs font-semibold bg-[#333D7C] text-white hover:bg-[#283063] cursor-pointer'
          >
            Back to Assignments
          </button>
        </div>
      </div>
    );
  }

  if (!data) return <div className='p-8 max-w-3xl mx-auto text-sm text-slate-500'>Loading classroom quiz...</div>;

  if (submitted) {
    const scorePct = submitResult && submitResult.maxScore > 0
      ? Math.round((submitResult.score / submitResult.maxScore) * 100)
      : 0;
    return (
      <div className='p-4 sm:p-6 md:p-8 max-w-3xl mx-auto space-y-6'>
        <div className='rounded-2xl border border-emerald-200 bg-emerald-50 p-6 flex flex-wrap items-center justify-between gap-4'>
          <div className='space-y-1'>
            <div className='flex items-center gap-2 text-emerald-800 font-bold text-lg'>
              <CheckCircle2 className='w-5 h-5' /> Quiz Submitted
            </div>
            {submitResult ? (
              <p className='text-sm text-emerald-900'>
                Your Score: <strong className='text-base'>{submitResult.score} / {submitResult.maxScore}</strong> ({scorePct}%)
              </p>
            ) : (
              <p className='text-sm text-emerald-900'>Your answers have been recorded.</p>
            )}
          </div>
          <button onClick={() => navigate('/dashboard/student/assignments')} className='px-4 py-2 rounded-lg text-sm font-semibold bg-[#333D7C] text-white cursor-pointer'>
            Back to Assignments
          </button>
        </div>

        {submitResult && submitResult.review.length > 0 && (
          <div className='space-y-3'>
            <h3 className='text-sm font-bold text-slate-700 uppercase tracking-wider'>Answer Review</h3>
            {submitResult.review.map((item, idx) => (
              <div key={item.question_id} className='rounded-xl border border-slate-200 bg-white p-5 space-y-3'>
                <div className='flex items-start justify-between gap-3'>
                  <p className='text-sm font-semibold text-[#1e293b]'>
                    Q{idx + 1}. {item.question_text}
                  </p>
                  <span className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs font-semibold shrink-0 ${
                    item.is_correct ? 'bg-emerald-50 text-emerald-700' : 'bg-red-50 text-red-700'
                  }`}>
                    {item.is_correct ? <CheckCircle2 className='w-3.5 h-3.5' /> : <XCircle className='w-3.5 h-3.5' />}
                    {item.marks_awarded} / {item.max_marks}
                  </span>
                </div>
                <div className='space-y-1.5'>
                  {item.options.map((opt, oi) => {
                    const isSelected = item.selected_option_id === opt.id;
                    const isCorrect = item.correct_option_id === opt.id;
                    return (
                      <div
                        key={opt.id}
                        className={`px-3.5 py-2 rounded-lg border text-xs flex items-center justify-between gap-2 ${
                          isCorrect
                            ? 'border-emerald-300 bg-emerald-50 text-emerald-900 font-semibold'
                            : isSelected
                              ? 'border-red-300 bg-red-50 text-red-900 font-medium'
                              : 'border-slate-100 bg-slate-50/50 text-slate-600'
                        }`}
                      >
                        <span><strong className='mr-2'>{String.fromCharCode(65 + oi)}.</strong>{opt.text}</span>
                        {isCorrect && <span className='text-[10px] font-bold uppercase text-emerald-700'>Correct</span>}
                        {!isCorrect && isSelected && <span className='text-[10px] font-bold uppercase text-red-700'>Your Answer</span>}
                      </div>
                    );
                  })}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    );
  }

  const orderedIds = data.attempt.question_order || [];
  const qMap = new Map(data.questions.map((q) => [q.id, q]));
  const orderedQuestions = orderedIds.map((id) => qMap.get(id)).filter(Boolean) as QuizQuestion[];
  const q = orderedQuestions[currentIdx];
  const optOrder = q ? data.attempt.option_orders?.[q.id] || q.options.map((o) => o.id) : [];
  const orderedOptions = q ? optOrder.map((oid) => q.options.find((o) => o.id === oid)).filter(Boolean) as { id: string; text: string }[] : [];

  const formatTimer = (sec: number) => {
    const h = String(Math.floor(sec / 3600)).padStart(2, '0');
    const m = String(Math.floor((sec % 3600) / 60)).padStart(2, '0');
    const s = String(sec % 60).padStart(2, '0');
    return `${h}:${m}:${s}`;
  };

  return (
    <div className='p-4 sm:p-6 md:p-8 max-w-3xl mx-auto space-y-5'>
      <div className='flex flex-wrap items-center justify-between gap-3'>
        <button onClick={() => navigate('/dashboard/student/assignments')} className='inline-flex items-center gap-1.5 text-sm text-slate-600 hover:text-slate-900 cursor-pointer'>
          <ArrowLeft className='w-4 h-4' /> Back to Assignments
        </button>
        <div className='flex items-center gap-3'>
          <span className='text-xs font-semibold text-slate-500'>
            Answered {Object.keys(answers).length} / {orderedQuestions.length}
          </span>
          {secondsLeft !== null && (
            <span className='inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-mono font-bold bg-red-50 text-red-700 border border-red-200'>
              <Clock className='w-3.5 h-3.5' /> {formatTimer(secondsLeft)}
            </span>
          )}
        </div>
      </div>

      {/* Question Navigator */}
      <div className='flex flex-wrap gap-1.5'>
        {orderedQuestions.map((oq, i) => {
          const isCurrent = i === currentIdx;
          const isAnswered = Boolean(answers[oq.id]);
          return (
            <button
              key={oq.id}
              type='button'
              onClick={() => setCurrentIdx(i)}
              className={`w-8 h-8 rounded-lg text-xs font-bold border transition-colors cursor-pointer ${
                isCurrent
                  ? 'bg-[#333D7C] text-white border-[#333D7C]'
                  : isAnswered
                    ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                    : 'bg-white text-slate-600 border-slate-200 hover:bg-slate-50'
              }`}
            >
              {i + 1}
            </button>
          );
        })}
      </div>

      {q && (
        <div className='rounded-2xl border border-slate-200 bg-white p-6 space-y-5'>
          <div className='flex items-start justify-between gap-3'>
            <h2 className='text-base font-bold text-[#1e293b]'>
              <span className='text-[#333D7C] mr-1.5'>Q{currentIdx + 1}.</span>
              {q.question_text}
            </h2>
            <span className='px-2 py-0.5 rounded-md bg-slate-100 text-slate-600 text-[11px] font-semibold shrink-0'>
              {q.marks} {q.marks === 1 ? 'mark' : 'marks'}
            </span>
          </div>
          <div className='space-y-2.5'>
            {orderedOptions.map((opt, oi) => {
              const selected = answers[q.id] === opt.id;
              return (
                <button
                  key={opt.id}
                  type='button'
                  onClick={() => handleSelect(q.id, opt.id)}
                  className={`w-full text-left px-4 py-3 rounded-xl border text-sm transition-colors cursor-pointer flex items-center gap-3 ${
                    selected
                      ? 'border-[#333D7C] bg-[#333D7C]/5 font-semibold text-[#1e293b]'
                      : 'border-slate-200 hover:bg-slate-50 text-slate-700'
                  }`}
                >
                  <span className={`w-6 h-6 rounded-full text-xs font-bold flex items-center justify-center shrink-0 border ${
                    selected ? 'bg-[#333D7C] text-white border-[#333D7C]' : 'bg-slate-50 text-slate-500 border-slate-200'
                  }`}>
                    {String.fromCharCode(65 + oi)}
                  </span>
                  <span>{opt.text}</span>
                </button>
              );
            })}
          </div>
          <div className='flex items-center justify-between pt-2 border-t border-slate-100 text-xs text-slate-500'>
            <span>{savingId === q.id ? 'Saving...' : answers[q.id] ? 'Answer saved' : 'Select an option'}</span>
            <div className='flex items-center gap-2'>
              <button disabled={currentIdx === 0} onClick={() => setCurrentIdx((i) => i - 1)} className='px-3 py-1.5 rounded-lg border border-slate-200 disabled:opacity-40 cursor-pointer'>Prev</button>
              {currentIdx < orderedQuestions.length - 1 ? (
                <button onClick={() => setCurrentIdx((i) => i + 1)} className='px-3 py-1.5 rounded-lg bg-[#333D7C] text-white cursor-pointer'>Next</button>
              ) : (
                <button disabled={submitting} onClick={handleSubmit} className='px-4 py-1.5 rounded-lg bg-emerald-600 text-white font-semibold disabled:opacity-50 cursor-pointer'>
                  {submitting ? 'Submitting...' : 'Submit Quiz'}
                </button>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

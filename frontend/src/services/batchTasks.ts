import apiClient from './api';

export type BatchTaskType = 'assignment' | 'project' | 'weekly_task' | 'hackathon' | 'quiz';
export type ParticipantMode = 'individual' | 'group';
export type EvaluationMode = 'auto' | 'manual' | 'hybrid';

export interface PaginationMeta {
  page: number;
  limit: number;
  total: number;
  totalPages: number;
}

export interface BatchTaskItem {
  id: string;
  title: string;
  description?: string | null;
  task_type: BatchTaskType;
  participant_mode: ParticipantMode;
  evaluation_mode: EvaluationMode;
  status: string;
  evaluator_type?: string | null;
  subject_name?: string | null;
  instruction_file_url?: string | null;
  instruction_file_name?: string | null;
  allowed_deliverables?: string[] | null;
  available_from?: string | null;
  due_at?: string | null;
  start_at?: string | null;
  end_at?: string | null;
  attempt_duration_minutes?: number | null;
  grace_minutes?: number;
  participant_count?: number;
  group_count?: number;
  college_targets?: {
    college_id: string;
    college_name: string;
    grad_year?: string | null;
    participant_count: number;
    group_count: number;
    submission_count: number;
  }[];
  submission_count?: number;
  submission_id?: string | null;
  submission_status?: string | null;
  submitted_by?: string | null;
  submitted_by_name?: string | null;
  published_score?: number | null;
  published_at?: string | null;
  student_marked_completed?: boolean;
  created_at?: string;
}

export interface BatchTaskResultRow {
  submission_id: string;
  current_version_id?: string | null;
  student_id?: string | null;
  group_id?: string | null;
  student_name?: string | null;
  group_name?: string | null;
  group_members?: { id: string; full_name: string; is_leader?: boolean }[];
  submitted_by_name?: string | null;
  submitted_by_email?: string | null;
  student_email?: string | null;
  submitted_at?: string | null;
  college_name?: string | null;
  grad_year?: string | null;
  statement_title?: string | null;
  statement_evaluator_type?: string | null;
  submission_link?: string | null;
  version_number?: number | null;
  submission_status: string;
  result_id?: string | null;
  auto_score?: number | null;
  judge_score?: number | null;
  final_score?: number | null;
  feedback?: Record<string, unknown> | string | null;
  failure_reason?: string | null;
  evaluation_status?: string | null;
  is_published?: boolean;
  published_at?: string | null;
  student_recheck_status?: string | null;
  student_recheck_comment?: string | null;
  student_recheck_at?: string | null;
  review_reasons?: string[];
  integrity_decision?: string | null;
  integrity_reason?: string | null;
  escalated_to_lead?: boolean;
}

export interface BatchTaskResultCounts {
  all: number;
  evaluated: number;
  not_evaluated: number;
  running: number;
  published: number;
  not_published: number;
  updated: number;
  recheck_requested?: number;
  failed: number;
  avg_score?: number | null;
  highest_score?: number | null;
  lowest_score?: number | null;
  bucket_0_24?: number;
  bucket_25_49?: number;
  bucket_50_74?: number;
  bucket_75_100?: number;
}

export interface BatchTaskCohortSummary {
  college_id?: string | null;
  grad_year: string;
  college_name: string;
  submissions: number;
  avg_score: number | null;
}

export const batchTasksApi = {
  manage: (params: Record<string, string | number | undefined>) =>
    apiClient.get<{ success: boolean; data: BatchTaskItem[]; pagination: PaginationMeta }>('/batch-tasks/manage', { params }),

  create: (payload: Record<string, unknown>) =>
    apiClient.post<{ success: boolean; data: BatchTaskItem }>('/batch-tasks', payload),

  getManageDetail: (taskId: string) =>
    apiClient.get<{
      success: boolean;
      data: {
        task: BatchTaskItem & Record<string, unknown>;
        statements: Record<string, unknown>[];
        college_targets: { college_id: string; grad_year?: string | null }[];
        groups?: {
          id: string;
          name: string;
          leader_id?: string | null;
          max_size?: number;
          statement_id?: string | null;
          members?: { id: string; name: string; email?: string; college_name?: string | null; grad_year?: string | null }[];
        }[];
        quiz_questions?: {
          id?: string;
          question_text: string;
          options: { id: string; text: string }[];
          correct_option_id: string;
          marks: number;
        }[];
      };
    }>(`/batch-tasks/${taskId}/manage-detail`),

  update: (taskId: string, payload: Record<string, unknown>) =>
    apiClient.patch<{ success: boolean; data: BatchTaskItem }>(`/batch-tasks/${taskId}`, payload),

  remove: (taskId: string, params?: { college_id?: string; grad_year?: string | null }) =>
    apiClient.delete<{ success: boolean; data: { deleted: boolean; removedTarget?: boolean; id: string } }>(
      `/batch-tasks/${taskId}`,
      { params },
    ),

  previewStudents: (payload: { college_ids: string[]; grad_years: string[]; subject_id: string | null }) =>
    apiClient.post<{
      success: boolean;
      data: { id: string; name: string; email: string; college_id?: string; college_name?: string | null; grad_year?: string | null }[];
    }>('/batch-tasks/preview-students', payload),

  saveGroups: (
    taskId: string,
    groups: { name: string; max_size: number; leader_id: string | null; student_ids: string[] }[],
  ) => apiClient.post<{ success: boolean; data: { id: string; name: string; leader_id?: string | null }[] }>(`/batch-tasks/${taskId}/groups/save`, { groups }),

  prePublishCheck: (taskId: string) =>
    apiClient.get<{ success: boolean; data: { eligible_students: number; groups_count: number; warnings: string[]; ready: boolean } }>(
      `/batch-tasks/${taskId}/pre-publish`
    ),

  publish: (taskId: string, payload: { publish_mode: 'manual' | 'scheduled'; start_at?: string; end_at?: string }) =>
    apiClient.post<{ success: boolean; data: BatchTaskItem }>(`/batch-tasks/${taskId}/publish`, payload),

  evaluate: (
    taskId: string,
    payload: { scope?: 'pending' | 'all'; submissionVersionIds?: string[]; evaluatorTypeOverride?: string } = { scope: 'pending' },
  ) =>
    apiClient.post<{ success: boolean; data: { dispatchedCount: number } }>(`/batch-tasks/${taskId}/evaluate`, payload),

  stopEvaluation: (taskId: string) =>
    apiClient.post<{ success: boolean; data: { stoppedCount: number } }>(`/batch-tasks/${taskId}/evaluate/stop`),

  getResults: (taskId: string, params: Record<string, string | number | undefined>) =>
    apiClient.get<{
      success: boolean;
      data: BatchTaskResultRow[];
      counts?: BatchTaskResultCounts;
      cohort_batches?: BatchTaskCohortSummary[];
      pagination: PaginationMeta;
    }>(`/batch-tasks/${taskId}/results`, { params }),

  getResultDetail: (taskId: string, submissionId: string) =>
    apiClient.get<{ success: boolean; data: Record<string, unknown> }>(`/batch-tasks/${taskId}/results/${submissionId}`),

  reviewResult: (taskId: string, resultId: string, payload: { final_score?: number; feedback?: Record<string, unknown> }) =>
    apiClient.patch<{ success: boolean; data: Record<string, unknown> }>(`/batch-tasks/${taskId}/results/${resultId}`, payload),

  publishResults: (taskId: string, resultIds: string[], publish: boolean) =>
    apiClient.post<{ success: boolean; data: { updatedCount: number } }>(`/batch-tasks/${taskId}/results/publish`, { resultIds, publish }),

  studentOverview: (params: Record<string, string | number | undefined>) =>
    apiClient.get<{ success: boolean; data: BatchTaskItem[]; pagination: PaginationMeta }>('/batch-tasks/student/overview', { params }),

  studentDetail: (taskId: string) =>
    apiClient.get<{ success: boolean; data: Record<string, unknown> }>(`/batch-tasks/${taskId}/student`),

  startAttempt: (taskId: string) =>
    apiClient.post<{ success: boolean; data: Record<string, unknown> }>(`/batch-tasks/${taskId}/attempts`),

  submitWork: (taskId: string, payload: Record<string, unknown>, idempotencyKey?: string) =>
    apiClient.post<{ success: boolean; data: Record<string, unknown> }>(
      `/batch-tasks/${taskId}/submit`,
      payload,
      idempotencyKey ? { headers: { 'X-Idempotency-Key': idempotencyKey } } : undefined
    ),

  uploadSubmissionFile: (taskId: string, file: File) => {
    const fd = new FormData();
    fd.append('file', file);
    return apiClient.post<{
      success: boolean;
      data: { url: string; file_name: string; mime_type: string; file_size_bytes: number };
    }>(`/batch-tasks/${taskId}/upload-submission`, fd);
  },

  toggleCompleted: (taskId: string, completed: boolean) =>
    apiClient.patch<{ success: boolean; data: { id: string; student_marked_completed: boolean } }>(`/batch-tasks/${taskId}/complete`, { completed }),

  requestRecheck: (taskId: string, resultId: string, comment: string) =>
    apiClient.post<{ success: boolean; data: { id: string; student_recheck_status: string; student_recheck_comment: string } }>(`/batch-tasks/${taskId}/results/${resultId}/recheck`, { comment }),
};

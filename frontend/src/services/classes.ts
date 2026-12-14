import { isAxiosError } from 'axios';
import api from './api';
import type { UpcomingClass } from './attendance';

export type ClassFilter = 'all' | 'upcoming' | 'past';
type Pagination = { totalPages: number };
export type StudentClass = UpcomingClass & {
  facilitatorName: string;
  joinState: string;
  meetIdentityStatus: string | null;
};

export type ClassRecordingStatus = {
  status: string;
  classTitle: string;
  subjectTitle: string;
  scheduledStartAt: string;
  plannedEndAt: string;
  autoRecordingEnabled: boolean;
  classEnded: boolean;
  lastCheckedAt: string | null;
  canRefetch: boolean;
  syncInProgress?: boolean;
  diagnostic?: { code: string; message: string } | null;
  clips: { id: string; started_at: string | null; ended_at: string | null }[];
};

export async function getClassRecordingStatus(id: string) {
  const { data } = await api.get<{ data: ClassRecordingStatus }>(`/classes/${id}/recordings`);
  return data.data;
}

export async function refetchClassRecordings(id: string) {
  const { data } = await api.post(`/classes/${id}/recordings/refetch`);
  return data;
}

export async function listStudentClasses(
  page: number,
  recordings = false,
  status: 'all' | 'upcoming' = 'all',
) {
  const { data } = await api.get<{ data: StudentClass[]; pagination: Pagination }>('/classes/student', {
    params: { page, status, ...(recordings && { recordings: true }) },
  });
  return data;
}

export async function joinStudentClass(id: string) {
  const { data } = await api.post<{ data: { accessUrl: string } }>(`/classes/${id}/join`);
  return data.data.accessUrl;
}
export type ClassDetails = UpcomingClass & {
  subjectId: string;
  attendanceThresholdPercent: number;
  gracePeriodMinutes: number;
  createdAt: string;
  updatedAt: string;
  attendanceCounts?: { attended: number; present: number };
  students: { studentId: string; fullName: string; email: string; meetIdentityStatus: string | null }[];
};
export type AttendanceRow = {
  student_id: string;
  full_name: string;
  email: string;
  attended_minutes: number | string;
  attendance_percentage: number | string;
  attendance_status: string;
};

export function classError(error: unknown) {
  return (isAxiosError<{ message?: string }>(error) && error.response?.data?.message)
    || (error instanceof Error ? error.message : 'Something went wrong. Please try again.');
}

export function classErrorDetails(error: unknown): { message: string; field?: string } {
  if (isAxiosError<{ message?: string; field?: string }>(error) && error.response?.data) {
    return {
      message: error.response.data.message || classError(error),
      field: error.response.data.field,
    };
  }
  return { message: classError(error) };
}

export async function listClasses(status: ClassFilter, page: number, recordings = false) {
  const { data } = await api.get<{ data: UpcomingClass[]; pagination: Pagination }>('/classes', {
    params: { status, page, ...(recordings && { recordings: true }) },
  });
  return data;
}

export async function listClassCourses() {
  const { data } = await api.get<{ data: { id: string; name: string }[] }>('/subjects/dropdown');
  return data.data;
}

type ClassCollege = {
  id: string;
  name: string;
  studentCount: number;
  batches: { value: string; studentCount: number }[];
};

export async function loadClassAudience(subjectId: string, signal: AbortSignal) {
  const { data } = await api.get<{ data: ClassCollege[] }>('/classes/audience', {
    params: { subjectId },
    signal,
  });
  return data.data;
}

export async function createScheduledClass(input: {
  title: string;
  subjectId: string;
  collegeId: string;
  batch: string;
  scheduledStartAt: string;
  plannedEndAt: string;
  attendanceThresholdPercent: number;
  gracePeriodMinutes?: number;
  autoRecordingEnabled: boolean;
  idempotencyKey: string;
}) {
  await api.post('/classes', input, { timeout: 15000 });
}

export async function updateScheduledClass(
  id: string,
  input: {
    title?: string;
    subjectId?: string;
    collegeId?: string;
    batch?: string;
    scheduledStartAt?: string;
    plannedEndAt?: string;
    attendanceThresholdPercent?: number;
    gracePeriodMinutes?: number;
    autoRecordingEnabled?: boolean;
  },
) {
  const { data } = await api.patch<{ data: ClassDetails }>(`/classes/${id}`, input, {
    timeout: 15000,
  });
  return data.data;
}

export async function endScheduledClass(id: string) {
  await api.post(`/classes/${id}/end`, undefined, { timeout: 15000 });
}

export async function retryClassAttendance(id: string) {
  await api.post(`/classes/${id}/sync`, undefined, { timeout: 15000 });
}

export async function getClassDetails(id: string, page: number) {
  const { data } = await api.get<{ data: ClassDetails; pagination: Pagination }>(`/classes/${id}`, {
    params: { page, limit: 25 },
  });
  return data;
}

export type AttendanceFilters = {
  sort: 'default' | 'desc' | 'asc';
  status: 'all' | 'present' | 'absent';
  search: string;
};

export async function getClassAttendance(id: string, page: number, filters?: AttendanceFilters) {
  const { data } = await api.get<{
    ready: boolean;
    data: {
      hasConferenceRecord?: boolean;
      attendance: AttendanceRow[];
      anonymousUsers: {
        displayName: string;
        participantType: string;
        joinedAt: string;
        leftAt: string | null;
        isFacilitator: boolean;
      }[];
    };
    pagination?: {
      attendance: Pagination & { page: number; limit: number; totalCount: number };
      anonymousUsers: Pagination;
    };
  }>(`/classes/${id}/attendance`, { params: { page, ...filters } });
  return data;
}

export async function getStudentClassAttendance(id: string, studentId: string, page: number) {
  const { data } = await api.get<{
    ready: boolean;
    data: {
      student: { fullName: string; email: string };
      summary: { attendedMinutes: number | null; attendancePercentage: number | null; attendanceStatus: string | null };
      sessions: { sessionIndex: number; joinedAt: string; leftAt: string | null; durationMinutes: number | null }[];
    };
    pagination?: Pagination;
  }>(`/classes/${id}/attendance/students/${studentId}`, { params: { page } });
  return data;
}

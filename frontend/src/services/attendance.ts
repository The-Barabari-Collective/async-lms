import apiClient from './api';

export interface AttendanceStats {
  totalStudents: number;
  studentsDeltaMonth: number;
  totalCohorts: number;
  cohortsDeltaMonth: number;
  totalColleges: number;
  collegesDeltaMonth: number;
  highestAttendingBatch: {
    name: string;
    averageAttendance: number;
  };
  lowestAttendingBatch: {
    name: string;
    averageAttendance: number;
  };
}

export interface TopStudent {
  id: string;
  fullName: string;
  email: string;
  attendancePercent: number;
}

export interface BatchOption {
  id: string;
  name: string;
  collegeId: string;
}

export interface CollegeOption {
  id: string;
  name: string;
}

export interface RecentStudent {
  id: string;
  fullName: string;
  email: string;
  createdAt: string;
}

export interface SubjectOption {
  id: string;
  name: string;
}

export interface AttendanceOverviewData {
  stats: AttendanceStats;
  topStudents: TopStudent[];
  recentStudents: RecentStudent[];
  batches: BatchOption[];
  colleges: CollegeOption[];
  subjects: SubjectOption[];
}

export interface AttendanceTrendPoint {
  date: string;
  day: string;
  onlineAttendancePercent: number;
  totalClasses: number;
}

export interface UpcomingClass {
  id: string;
  title: string;
  scheduledStartAt: string;
  plannedEndAt: string;
  actualEndAt?: string;
  recordingStatus?: string;
  autoRecordingEnabled?: boolean;
  calendarSyncStatus?: 'not_started' | 'pending' | 'synced' | 'failed';
  calendarEventExists?: boolean;
  subjectId?: string;
  collegeId?: string | null;
  collegeIds?: string[];
  collegeName?: string | null;
  collegeOptions?: Array<{ id: string; name: string }>;
  batch?: string | null;
  attendanceThresholdPercent?: number;
  gracePeriodMinutes?: number;
  status: string;
  hasMeetSpace: boolean;
  canJoin: boolean;
  rosterCount: number;
  subjectTitle?: string;
}

export const getAttendanceOverview = async (): Promise<AttendanceOverviewData> => {
  const response = await apiClient.get<{ success: boolean; data: AttendanceOverviewData }>(
    '/classes/dashboard/overview',
  );
  return response.data.data;
};

export interface AttendanceTrendsResponse {
  data: AttendanceTrendPoint[];
  mode?: string;
  selectedDate?: string;
  rangeStart?: string;
  rangeEnd?: string;
}

export const getAttendanceTrends = async (
  timeRange = '30d',
  batchId = 'all',
  date?: string | null,
  subjectId = 'all',
  collegeId = 'all',
): Promise<AttendanceTrendsResponse> => {
  const response = await apiClient.get<{
    success: boolean;
    data: AttendanceTrendPoint[];
    mode?: string;
    selectedDate?: string;
    rangeStart?: string;
    rangeEnd?: string;
  }>('/classes/dashboard/trends', {
    params: {
      timeRange,
      batchId,
      collegeId,
      ...(date ? { date } : {}),
      ...(subjectId && subjectId !== 'all' ? { subjectId } : {}),
    },
  });
  return {
    data: response.data.data,
    mode: response.data.mode,
    selectedDate: response.data.selectedDate,
    rangeStart: response.data.rangeStart,
    rangeEnd: response.data.rangeEnd,
  };
};

export const getUpcomingClasses = async (): Promise<UpcomingClass[]> => {
  const response = await apiClient.get<{ success: boolean; data: UpcomingClass[] }>(
    '/classes',
    {
      params: { status: 'upcoming', limit: 5 },
    },
  );
  return response.data.data;
};

export const getFacilitatorAccess = async (classId: string): Promise<string> => {
  const response = await apiClient.get<{ success: boolean; data: { url: string } }>(
    `/classes/${classId}/facilitator-access`,
  );
  return response.data.data.url;
};

import { useRef, useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  AlertCircle,
  AlertTriangle,
  ArrowLeft,
  BookOpen,
  Calendar,
  CalendarCheck,
  CheckCircle2,
  ChevronDown,
  Clock,
  ExternalLink,
  MoreVertical,
  OctagonX,
  Pencil,
  Plus,
  RefreshCw,
  Timer,
  UserCheck,
  Users,
  Video,
} from 'lucide-react';
import {
  AttendanceSessionsTable,
  AttendanceSummaryCards,
  ClassPagination,
} from '@/components/common/classes/ClassUi';
import {
  ClassRecordingStatus,
  RecordingStatusBadge,
} from '@/components/common/classes/ClassRecordingStatus';
import { StudentAttendanceTable } from '@/components/common/classes/StudentAttendanceTable';
import {
  formatClassDateTime,
  formatDurationBetween,
  formatDurationMinutes,
  formatScheduleRange,
} from '@/utils/classSchedule';
import { Button } from '@/components/ui/button';
import { DatePicker } from '@/components/ui/date-picker';
import { TimePicker } from '@/components/ui/time-picker';
import {
  getTodayLocalDate,
  parse24HourTime,
  parseLocalDate,
  serialize24HourTime,
  serializeLocalDate,
} from '@/utils/dateTimeInputs';
import { Input } from '@/components/ui/input';
import { Checkbox } from '@/components/ui/checkbox';
import { Switch } from '@/components/ui/switch';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Skeleton } from '@/components/ui/skeleton';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { cn } from '@/lib/utils';
import { getFacilitatorAccess } from '@/services/attendance';
import type { UpcomingClass } from '@/services/attendance';
import {
  classError,
  classErrorDetails,
  createScheduledClass,
  endScheduledClass,
  getClassAttendance,
  getClassDetails,
  getStudentClassAttendance,
  listClasses,
  listClassCourses,
  loadClassAudience,
  retryClassAttendance,
  updateScheduledClass,
} from '@/services/classes';
import type { AttendanceFilters, AttendanceRow, ClassCollege, ClassFilter } from '@/services/classes';

const pendingStatuses = ['creating', 'ending', 'sync_pending', 'processing'];
const primaryButton =
  'bg-[#333d7c] text-white hover:bg-[#1e2653] rounded-xl h-10 px-4 font-semibold shadow-xs';
const selectInputClass =
  'h-10 w-full min-w-0 truncate rounded-xl border border-slate-200 bg-background px-3.5 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-[#333d7c]/20 disabled:opacity-60';
const invalidInputClass =
  'border-rose-400 focus-visible:border-rose-500 focus-visible:ring-rose-200';

const formatMetric = (value: number | string | null, unit: string) =>
  value == null
    ? '—'
    : `${Number(value).toLocaleString(undefined, { maximumFractionDigits: 2 })}${unit}`;

const statusLabels: Record<string, string> = {
  creating: 'Setting up Meet',
  active: 'In progress',
  scheduled: 'Scheduled',
  ended: 'Ended',
  ending: 'Ending class',
  sync_pending: 'Processing attendance',
  processing: 'Processing attendance',
};
const statusLabel = (status: string) =>
  statusLabels[status] ?? status.replaceAll('_', ' ');
const canEnd = (item: Pick<UpcomingClass, 'status' | 'scheduledStartAt'>) =>
  ['scheduled', 'active', 'ending'].includes(item.status) &&
  Date.now() >= Date.parse(item.scheduledStartAt);
const canEdit = (
  item: Pick<UpcomingClass, 'status' | 'scheduledStartAt'>,
  nowMs = Date.now(),
) =>
  ['creating', 'scheduled'].includes(item.status) &&
  nowMs < Date.parse(item.scheduledStartAt);

function toLocalDateInput(iso: string) {
  const date = new Date(iso);
  if (!Number.isFinite(date.getTime())) return '';
  return serializeLocalDate({
    year: date.getFullYear(),
    month: date.getMonth(),
    day: date.getDate(),
  });
}

function toLocalTimeInput(iso: string) {
  const date = new Date(iso);
  if (!Number.isFinite(date.getTime())) return '';
  return serialize24HourTime({
    hour24: date.getHours(),
    minute: date.getMinutes(),
  });
}

function suggestEndTime(startTime: string): string {
  const parsed = parse24HourTime(startTime);
  if (!parsed) return '';
  const startMinutes = parsed.hour24 * 60 + parsed.minute;
  if (startMinutes >= 23 * 60 + 59) return '';
  const endMinutes = Math.min(startMinutes + 60, 23 * 60 + 59);
  return serialize24HourTime({
    hour24: Math.floor(endMinutes / 60),
    minute: endMinutes % 60,
  });
}

function getDurationMinutes(startTime: string, endTime: string): number | null {
  const startParsed = parse24HourTime(startTime);
  const endParsed = parse24HourTime(endTime);
  if (!startParsed || !endParsed) return null;
  const diff =
    endParsed.hour24 * 60 +
    endParsed.minute -
    (startParsed.hour24 * 60 + startParsed.minute);
  return diff > 0 ? diff : null;
}

function classStatus(item: UpcomingClass, refreshedAt: number) {
  if (
    item.status === 'scheduled' &&
    refreshedAt >= Date.parse(item.scheduledStartAt)
  ) {
    return refreshedAt < Date.parse(item.plannedEndAt)
      ? 'In scheduled session'
      : 'Awaiting manual end';
  }
  return statusLabel(item.status);
}

function getFacilitatorStatusMeta(item: UpcomingClass, refreshedAt: number) {
  const label = classStatus(item, refreshedAt);

  if (pendingStatuses.includes(item.status)) {
    return {
      label,
      badge: 'bg-amber-50 text-amber-700 border-amber-200',
      iconWrap: 'bg-amber-50 text-amber-600',
      icon: Clock,
      isLive: false,
    };
  }
  if (item.status === 'ended') {
    return {
      label,
      badge: 'bg-emerald-50 text-emerald-700 border-emerald-200',
      iconWrap: 'bg-emerald-50 text-emerald-600',
      icon: CalendarCheck,
      isLive: false,
    };
  }
  if (item.status === 'failed') {
    return {
      label,
      badge: 'bg-rose-50 text-rose-700 border-rose-200',
      iconWrap: 'bg-rose-50 text-rose-600',
      icon: AlertCircle,
      isLive: false,
    };
  }
  if (item.status === 'cancelled') {
    return {
      label,
      badge: 'bg-slate-100 text-slate-600 border-slate-200',
      iconWrap: 'bg-slate-100 text-slate-500',
      icon: Video,
      isLive: false,
    };
  }
  if (label === 'Awaiting manual end') {
    return {
      label,
      badge: 'bg-amber-50 text-amber-700 border-amber-200',
      iconWrap: 'bg-amber-50 text-amber-600',
      icon: AlertTriangle,
      isLive: false,
    };
  }
  if (item.status === 'active' || label === 'In scheduled session') {
    return {
      label,
      badge: 'bg-emerald-50 text-emerald-700 border-emerald-200',
      iconWrap: 'bg-emerald-50 text-emerald-600',
      icon: Video,
      isLive: true,
    };
  }
  return {
    label,
    badge: 'bg-indigo-50 text-[#333d7c] border-indigo-200',
    iconWrap: 'bg-[#333d7c]/10 text-[#333d7c]',
    icon: Video,
    isLive: false,
  };
}

function QueryError({
  error,
  retry,
  box = false,
}: {
  error: unknown;
  retry: () => void;
  box?: boolean;
}) {
  return (
    <div
      role='alert'
      className={cn(
        'flex flex-wrap items-center justify-between gap-3 text-sm text-rose-700',
        box && 'rounded-2xl border border-rose-200 bg-rose-50 p-4 sm:p-5',
      )}
    >
      <div className='flex items-center gap-2'>
        <AlertCircle className='w-4 h-4 shrink-0' />
        <span>{classError(error)}</span>
      </div>
      <Button
        type='button'
        variant='outline'
        size='sm'
        className='bg-white rounded-xl'
        onClick={retry}
      >
        Retry
      </Button>
    </div>
  );
}

type ClassFormField =
  | 'course'
  | 'college'
  | 'batch'
  | 'title'
  | 'date'
  | 'start'
  | 'end'
  | 'threshold';

type ClassFieldErrors = Partial<Record<ClassFormField, string>>;

const backendFieldMap: Record<string, ClassFormField> = {
  subjectId: 'course',
  collegeId: 'college',
  batch: 'batch',
  title: 'title',
  scheduledStartAt: 'start',
  plannedEndAt: 'end',
  attendanceThresholdPercent: 'threshold',
};

function FieldError({ id, message }: { id: string; message?: string }) {
  if (!message) return null;
  return (
    <p id={id} className='text-xs font-medium text-rose-600'>
      {message}
    </p>
  );
}

function validateClassFormFields({
  title,
  date,
  start,
  end,
  threshold,
  requireFutureStart,
}: {
  title: string;
  date: string;
  start: string;
  end: string;
  threshold: string;
  requireFutureStart: boolean;
}) {
  const errors: ClassFieldErrors = {};
  const trimmedTitle = title.trim();
  const parsedDate = date ? parseLocalDate(date) : null;
  const parsedStart = start ? parse24HourTime(start) : null;
  const parsedEnd = end ? parse24HourTime(end) : null;

  const startDate =
    parsedDate && parsedStart
      ? new Date(
          parsedDate.year,
          parsedDate.month,
          parsedDate.day,
          parsedStart.hour24,
          parsedStart.minute,
        )
      : null;
  const endDate =
    parsedDate && parsedEnd
      ? new Date(
          parsedDate.year,
          parsedDate.month,
          parsedDate.day,
          parsedEnd.hour24,
          parsedEnd.minute,
        )
      : null;

  if (!trimmedTitle) {
    errors.title = 'Class title is required.';
  } else if (trimmedTitle.length > 200) {
    errors.title = 'Class title must be 200 characters or fewer.';
  }

  if (!date) {
    errors.date = 'Class date is required.';
  } else if (!parsedDate) {
    errors.date = 'Enter a valid class date.';
  } else if (requireFutureStart && date < getTodayLocalDate()) {
    errors.date = 'Class date cannot be in the past.';
  }

  if (!start) {
    errors.start = 'Start time is required.';
  } else if (!parsedStart) {
    errors.start = 'Enter a valid start time.';
  } else if (
    requireFutureStart &&
    startDate &&
    !errors.date &&
    startDate.getTime() < Date.now() - 2 * 60_000
  ) {
    errors.start = 'Start time cannot be in the past.';
  }

  if (!end) {
    errors.end = 'End time is required.';
  } else if (!parsedEnd) {
    errors.end = 'Enter a valid end time.';
  } else if (parsedStart) {
    const startMinutes = parsedStart.hour24 * 60 + parsedStart.minute;
    const endMinutes = parsedEnd.hour24 * 60 + parsedEnd.minute;
    if (endMinutes <= startMinutes) {
      errors.end = 'End time must be after the start time.';
    }
  }

  const thresholdNum = threshold.trim() ? Number(threshold) : Number.NaN;
  if (!threshold.trim()) {
    errors.threshold = 'Attendance threshold is required.';
  } else if (!Number.isFinite(thresholdNum) || thresholdNum < 0 || thresholdNum > 100) {
    errors.threshold = 'Enter a percentage between 0 and 100.';
  }

  return {
    errors,
    trimmedTitle,
    startDate,
    endDate,
    thresholdNum,
  };
}

function AutoRecordingToggle({
  id,
  checked,
  disabled,
  onChange,
}: {
  id: string;
  checked: boolean;
  disabled?: boolean;
  onChange: (checked: boolean) => void;
}) {
  return (
    <div className='flex items-center justify-between gap-4 rounded-xl border border-slate-200/80 bg-slate-50/70 px-3.5 py-3'>
      <div className='space-y-0.5'>
        <label htmlFor={id} className='text-sm font-medium text-slate-800 cursor-pointer'>
          Record class automatically
        </label>
        <p className='text-xs text-slate-500'>
          Automatically record the Google Meet session when the facilitator joins.
        </p>
      </div>
      <Switch
        id={id}
        checked={checked}
        disabled={disabled}
        onCheckedChange={onChange}
      />
    </div>
  );
}

function ClassAttendancePolicyFields({
  idPrefix,
  threshold,
  onThresholdChange,
  fieldErrors,
}: {
  idPrefix: string;
  threshold: string;
  onThresholdChange: (next: string) => void;
  fieldErrors: ClassFieldErrors;
}) {
  return (
    <div className='grid grid-cols-1 sm:grid-cols-2 gap-3'>
      <div className='grid gap-1.5 content-start'>
        <label
          htmlFor={`${idPrefix}-threshold`}
          className='text-sm font-medium text-slate-700'
        >
          Attendance threshold (%)
        </label>
        <Input
          id={`${idPrefix}-threshold`}
          name='threshold'
          type='number'
          min={0}
          max={100}
          step='0.01'
          value={threshold}
          aria-invalid={Boolean(fieldErrors.threshold) || undefined}
          aria-describedby={
            fieldErrors.threshold ? `${idPrefix}-threshold-error` : undefined
          }
          onChange={(event) => onThresholdChange(event.target.value)}
          className={cn(
            'h-10 rounded-xl',
            fieldErrors.threshold && invalidInputClass,
          )}
        />
        <FieldError
          id={`${idPrefix}-threshold-error`}
          message={fieldErrors.threshold}
        />
      </div>

      {/* Temporarily disabled as per the updated attendance policy.
          Grace period functionality will be revisited in a future iteration.
      <div className='grid gap-1.5 content-start'>
        <div className='flex items-center gap-1.5'>
          <label
            htmlFor={`${idPrefix}-grace`}
            className='text-sm font-medium text-slate-700'
          >
            Grace period (minutes)
          </label>
          <div className='relative inline-flex items-center group'>
            <button
              type='button'
              aria-label='How grace period works'
              aria-describedby={`${idPrefix}-grace-tooltip`}
              className='inline-flex h-5 w-5 items-center justify-center rounded-full text-slate-400 hover:bg-indigo-50 hover:text-[#333d7c] focus:bg-indigo-50 focus:text-[#333d7c] focus:outline-none focus:ring-2 focus:ring-[#333d7c]/20'
            >
              <Info className='h-3.5 w-3.5' aria-hidden='true' />
            </button>
            <div
              id={`${idPrefix}-grace-tooltip`}
              role='tooltip'
              className='pointer-events-none invisible opacity-0 group-hover:visible group-hover:opacity-100 group-focus-within:visible group-focus-within:opacity-100 transition-opacity duration-150 absolute bottom-full right-0 mb-2 z-50 w-72 sm:w-80 rounded-xl border border-slate-200 bg-slate-900 p-3 text-xs leading-relaxed text-slate-100 shadow-lg'
            >
              <p className='font-semibold text-white mb-1'>
                Grace period
              </p>
              <p className='text-slate-200'>
                If your class runs past its scheduled end time, attendance can
                still count during these extra minutes. Attendance stops
                counting when the class ends or the grace period runs out,
                whichever comes first.
              </p>
              <p className='mt-1.5 text-slate-300'>
                If your class is scheduled to end at 8:30 PM and you set a
                30-minute grace period, attendance counts until 8:45 PM if the
                class ends then, or until 9:00 PM if it runs longer.
              </p>
            </div>
          </div>
        </div>
        <Input
          id={`${idPrefix}-grace`}
          name='grace'
          type='number'
          min={1}
          max={1440}
          value={grace}
          aria-invalid={Boolean(fieldErrors.grace) || undefined}
          aria-describedby={
            fieldErrors.grace ? `${idPrefix}-grace-error` : undefined
          }
          onChange={(event) => onGraceChange(event.target.value)}
          className={cn(
            'h-10 rounded-xl',
            fieldErrors.grace && invalidInputClass,
          )}
        />
        <FieldError id={`${idPrefix}-grace-error`} message={fieldErrors.grace} />
      </div> */}
    </div>
  );
}

function ClassScheduleFields({
  idPrefix,
  date,
  start,
  end,
  onDateChange,
  onStartChange,
  onEndChange,
  fieldErrors,
  disabled = false,
  minDate,
}: {
  idPrefix: string;
  date: string;
  start: string;
  end: string;
  onDateChange: (next: string) => void;
  onStartChange: (next: string) => void;
  onEndChange: (next: string) => void;
  fieldErrors: ClassFieldErrors;
  disabled?: boolean;
  minDate?: string;
}) {
  const durationMinutes = getDurationMinutes(start, end);

  return (
    <div className='grid gap-3'>
      <p className='text-xs text-slate-500'>
        Times use your device time zone (
        {Intl.DateTimeFormat().resolvedOptions().timeZone}).
      </p>

      <div className='grid gap-1.5'>
        <label
          htmlFor={`${idPrefix}-date`}
          className='text-sm font-medium text-slate-700'
        >
          Class date
        </label>
        <DatePicker
          id={`${idPrefix}-date`}
          name='date'
          value={date}
          onChange={onDateChange}
          minDate={minDate}
          invalid={Boolean(fieldErrors.date)}
          aria-describedby={
            fieldErrors.date ? `${idPrefix}-date-error` : undefined
          }
          disabled={disabled}
        />
        <FieldError id={`${idPrefix}-date-error`} message={fieldErrors.date} />
      </div>

      <div className='grid grid-cols-2 gap-3'>
        <div className='grid gap-1.5 content-start'>
          <label
            htmlFor={`${idPrefix}-start`}
            className='text-sm font-medium text-slate-700'
          >
            Start time
          </label>
          <TimePicker
            id={`${idPrefix}-start`}
            name='start'
            value={start}
            onChange={onStartChange}
            invalid={Boolean(fieldErrors.start)}
            aria-describedby={
              fieldErrors.start ? `${idPrefix}-start-error` : undefined
            }
            disabled={disabled}
          />
          <FieldError
            id={`${idPrefix}-start-error`}
            message={fieldErrors.start}
          />
        </div>

        <div className='grid gap-1.5 content-start'>
          <label
            htmlFor={`${idPrefix}-end`}
            className='text-sm font-medium text-slate-700'
          >
            End time
          </label>
          <TimePicker
            id={`${idPrefix}-end`}
            name='end'
            value={end}
            onChange={onEndChange}
            invalid={Boolean(fieldErrors.end)}
            aria-describedby={
              fieldErrors.end ? `${idPrefix}-end-error` : undefined
            }
            disabled={disabled}
          />
          <FieldError id={`${idPrefix}-end-error`} message={fieldErrors.end} />
        </div>
      </div>

      {durationMinutes !== null && (
        <div
          aria-live='polite'
          className='flex items-center gap-1.5 rounded-xl border border-slate-200/80 bg-slate-50/70 px-3 py-2 text-xs text-slate-600'
        >
          <Clock className='h-3.5 w-3.5 shrink-0 text-[#333d7c]' aria-hidden='true' />
          <span>
            Scheduled duration:{' '}
            <span className='font-semibold text-[#1e2653]'>
              {formatDurationMinutes(durationMinutes)}
            </span>
          </span>
        </div>
      )}
    </div>
  );
}

function ClassIntegrations({ item }: { item?: UpcomingClass }) {
  const calendarStatus = item?.calendarSyncStatus;
  const updating = item?.calendarEventExists;
  const calendarText = {
    not_started: !item || item.status === 'creating'
      ? 'Sends to the facilitator’s email after Meet setup.'
      : 'No Calendar invitation has been sent.',
    pending: updating ? 'Updating the invitation with the saved class details.' : 'Sending the invitation to the facilitator.',
    synced: 'In sync with the saved class schedule.',
    failed: updating ? 'The update failed. Calendar may still show the previous time.' : 'The Calendar invitation could not be sent.',
  }[calendarStatus ?? 'not_started'];

  return (
    <section aria-label='Google Meet and Calendar' aria-live='polite'
      className='grid gap-3 rounded-xl border border-slate-200 bg-slate-50 p-3.5 sm:grid-cols-2'>
      <div className='flex items-start gap-2.5'>
        <Video className='mt-0.5 h-4 w-4 shrink-0 text-indigo-600' aria-hidden='true' />
        <div>
          <p className='text-sm font-semibold text-slate-800'>Google Meet</p>
          <p className='text-xs leading-relaxed text-slate-600'>
            {item?.hasMeetSpace && item.status !== 'creating'
              ? 'Meeting link created.'
              : item?.status === 'failed'
                ? 'Meeting setup failed.'
                : item ? 'Setting up the meeting and facilitator co-host.' : 'Creates a meeting and adds the facilitator as co-host.'}
          </p>
        </div>
      </div>
      <div className='flex items-start gap-2.5'>
        <Calendar className='mt-0.5 h-4 w-4 shrink-0 text-indigo-600' aria-hidden='true' />
        <div>
          <p className='text-sm font-semibold text-slate-800'>Calendar invitation</p>
          <p className={cn('text-xs leading-relaxed', calendarStatus === 'failed' ? 'text-rose-700' : 'text-slate-600')}>
            {calendarText}
          </p>
        </div>
      </div>
    </section>
  );
}

function summarizeCollegeAudience(
  audienceData: ClassCollege[] | undefined,
  selectedCollegeIds: string[],
  batch: string,
) {
  if (!audienceData?.length) {
    return { batches: [] as { value: string; studentCount: number }[], studentCount: 0 };
  }
  if (selectedCollegeIds.includes('all')) {
    const allEntry = audienceData.find((item) => item.id === 'all');
    const batches = allEntry?.batches ?? [];
    const studentCount = batch === 'all'
      ? (allEntry?.studentCount ?? 0)
      : (batches.find((item) => item.value === batch)?.studentCount ?? 0);
    return { batches, studentCount };
  }
  const selected = audienceData.filter((item) => selectedCollegeIds.includes(item.id));
  const batchCounts = new Map<string, number>();
  let totalStudents = 0;
  for (const college of selected) {
    totalStudents += college.studentCount;
    for (const entry of college.batches) {
      batchCounts.set(entry.value, (batchCounts.get(entry.value) ?? 0) + entry.studentCount);
    }
  }
  const batches = [...batchCounts.entries()]
    .map(([value, studentCount]) => ({ value, studentCount }))
    .sort((a, b) => b.value.localeCompare(a.value, undefined, { numeric: true }));
  const studentCount = batch === 'all'
    ? totalStudents
    : (batchCounts.get(batch) ?? 0);
  return { batches, studentCount };
}

function sameIdSet(a: string[], b: string[]) {
  if (a.includes('all') || b.includes('all')) {
    return a.includes('all') && b.includes('all');
  }
  if (a.length !== b.length) return false;
  const setB = new Set(b);
  return a.every((id) => setB.has(id));
}

function CollegeMultiSelect({
  id,
  colleges,
  selectedIds,
  disabled,
  invalid,
  describedBy,
  fallbackLabel,
  fallbackColleges = [],
  optionsLoaded = true,
  onChange,
}: {
  id: string;
  colleges: ClassCollege[];
  selectedIds: string[];
  disabled: boolean;
  invalid?: boolean;
  describedBy?: string;
  fallbackLabel?: string | null;
  fallbackColleges?: Array<{ id: string; name: string }>;
  optionsLoaded?: boolean;
  onChange: (nextIds: string[]) => void;
}) {
  const individualColleges = colleges.filter((option) => option.id !== 'all');
  const isAllSelected = selectedIds.includes('all');
  const availableIds = new Set(individualColleges.map((option) => option.id));
  const unavailableIds = !isAllSelected && optionsLoaded
    ? selectedIds.filter((optionId) => optionId !== 'all' && !availableIds.has(optionId))
    : [];
  const selectedNames = individualColleges
    .filter((option) => selectedIds.includes(option.id))
    .map((option) => option.name);
  const fallbackNames = new Map(fallbackColleges.map((option) => [option.id, option.name]));
  const unavailableLabel = (collegeId: string) => {
    const savedName = fallbackNames.get(collegeId);
    if (savedName) return `${savedName} (not available)`;
    if (selectedIds.length === 1 && fallbackLabel && fallbackLabel !== 'All colleges') {
      return `${fallbackLabel} (not available)`;
    }
    return 'College (not available)';
  };
  const displayNames = [
    ...selectedNames,
    ...unavailableIds.map(unavailableLabel),
  ];

  let triggerLabel = 'All Colleges';
  if (isAllSelected) {
    triggerLabel = 'All Colleges';
  } else if (selectedIds.length === 0) {
    triggerLabel = 'Select colleges';
  } else if (displayNames.length > 0) {
    triggerLabel = displayNames.join(', ');
  } else if (fallbackLabel) {
    triggerLabel = fallbackLabel;
  } else {
    triggerLabel = `${selectedIds.length} ${selectedIds.length === 1 ? 'college' : 'colleges'} selected`;
  }

  function toggleAll() {
    onChange(isAllSelected ? [] : ['all']);
  }

  function toggleCollege(collegeId: string) {
    if (isAllSelected) {
      onChange(
        individualColleges
          .map((option) => option.id)
          .filter((optionId) => optionId !== collegeId),
      );
      return;
    }
    if (selectedIds.includes(collegeId)) {
      onChange(selectedIds.filter((optionId) => optionId !== collegeId));
    } else {
      onChange([...selectedIds, collegeId]);
    }
  }

  const collegeOptionItemClass =
    'flex cursor-pointer items-center gap-2.5 rounded-lg px-2.5 py-2 text-sm text-slate-700 hover:bg-transparent focus:bg-transparent focus:text-slate-900';
  const collegeCheckboxClass =
    'pointer-events-none border-slate-300 bg-white data-[state=checked]:!border-[#333d7c] data-[state=checked]:!bg-[#333d7c] data-[state=checked]:!text-white [&_svg]:!text-white';

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          id={id}
          type='button'
          disabled={disabled}
          aria-invalid={invalid || undefined}
          aria-describedby={describedBy}
          title={triggerLabel}
          className={cn(
            selectInputClass,
            'flex items-center justify-between gap-2 text-left font-normal',
            !disabled && !isAllSelected && selectedIds.length === 0 && 'text-slate-400',
            invalid && 'border-rose-400 focus:ring-rose-200',
          )}
        >
          <span className='truncate'>{triggerLabel}</span>
          <ChevronDown className='h-4 w-4 shrink-0 text-slate-400' />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align='start'
        className='w-[var(--radix-dropdown-menu-trigger-width)] max-h-64 overflow-y-auto rounded-xl p-1'
      >
        <DropdownMenuItem
          role='menuitemcheckbox'
          aria-checked={isAllSelected}
          onSelect={(event) => {
            event.preventDefault();
            toggleAll();
          }}
          className={cn(collegeOptionItemClass, 'font-medium')}
        >
          <Checkbox
            checked={isAllSelected}
            aria-hidden='true'
            className={collegeCheckboxClass}
          />
          <span>All Colleges</span>
        </DropdownMenuItem>
        {(individualColleges.length > 0 || unavailableIds.length > 0) && <DropdownMenuSeparator />}
        {individualColleges.map((option) => {
          const checked = isAllSelected || selectedIds.includes(option.id);
          return (
            <DropdownMenuItem
              key={option.id}
              role='menuitemcheckbox'
              aria-checked={checked}
              onSelect={(event) => {
                event.preventDefault();
                toggleCollege(option.id);
              }}
              className={collegeOptionItemClass}
            >
              <Checkbox
                checked={checked}
                aria-hidden='true'
                className={collegeCheckboxClass}
              />
              <span className='truncate'>{option.name}</span>
            </DropdownMenuItem>
          );
        })}
        {unavailableIds.map((missingId) => (
          <DropdownMenuItem
            key={missingId}
            role='menuitemcheckbox'
            aria-checked={true}
            onSelect={(event) => {
              event.preventDefault();
              toggleCollege(missingId);
            }}
            className={cn(collegeOptionItemClass, 'text-amber-700 focus:text-amber-800')}
          >
            <Checkbox
              checked={true}
              aria-hidden='true'
              className={collegeCheckboxClass}
            />
            <span className='truncate'>{unavailableLabel(missingId)}</span>
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function CreateClassDialog({
  close,
  created,
}: {
  close: () => void;
  created: () => void;
}) {
  const [course, setCourse] = useState('');
  const [collegeIds, setCollegeIds] = useState<string[]>(['all']);
  const [batch, setBatch] = useState('all');
  const [title, setTitle] = useState('');
  const [date, setDate] = useState(() => getTodayLocalDate());
  const [start, setStart] = useState('');
  const [end, setEnd] = useState('');
  const [endManuallyEdited, setEndManuallyEdited] = useState(false);
  const [threshold, setThreshold] = useState('70');
  const [autoRecordingEnabled, setAutoRecordingEnabled] = useState(true);
  const [fieldErrors, setFieldErrors] = useState<ClassFieldErrors>({});
  const [formError, setFormError] = useState('');
  const submission = useRef<{ fingerprint: string; key: string } | null>(null);
  const courses = useQuery({
    queryKey: ['class-courses'],
    queryFn: listClassCourses,
  });
  const audience = useQuery({
    queryKey: ['class-audience', course],
    queryFn: ({ signal }) => loadClassAudience(course, signal),
    enabled: Boolean(course),
    staleTime: 0,
  });
  const { batches: availableBatches, studentCount } = summarizeCollegeAudience(
    audience.data,
    collegeIds,
    batch,
  );
  const hasSelectedColleges = collegeIds.length > 0 && Boolean(audience.data?.length);
  const create = useMutation({
    mutationFn: createScheduledClass,
    onSuccess: created,
    onError: (error) => {
      const { message, field } = classErrorDetails(error);
      const mappedField = field ? backendFieldMap[field] : undefined;
      if (mappedField) {
        setFieldErrors((prev) => ({ ...prev, [mappedField]: message }));
        setFormError('');
      } else {
        setFormError(message);
      }
    },
  });

  function clearFieldError(...fields: ClassFormField[]) {
    setFormError('');
    if (create.isError) create.reset();
    setFieldErrors((prev) => {
      let changed = false;
      const next = { ...prev };
      for (const field of fields) {
        if (next[field]) {
          delete next[field];
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (create.isPending) return;

    const {
      errors,
      trimmedTitle,
      startDate,
      endDate,
      thresholdNum,
    } = validateClassFormFields({
      title,
      date,
      start,
      end,
      threshold,
      requireFutureStart: true,
    });

    if (!course) {
      errors.course = 'Please select a course.';
    } else if (!hasSelectedColleges) {
      errors.college = 'Select at least one eligible college.';
    } else if (!studentCount) {
      errors.batch = 'Select a batch with enrolled students.';
    }

    if (Object.keys(errors).length > 0) {
      setFieldErrors(errors);
      setFormError('');
      return;
    }

    const payload = {
      title: trimmedTitle,
      subjectId: course,
      collegeIds,
      batch,
      scheduledStartAt: startDate!.toISOString(),
      plannedEndAt: endDate!.toISOString(),
      attendanceThresholdPercent: thresholdNum,
      autoRecordingEnabled,
    };
    const fingerprint = JSON.stringify(payload);
    if (submission.current?.fingerprint !== fingerprint) {
      submission.current = { fingerprint, key: crypto.randomUUID() };
    }
    setFieldErrors({});
    setFormError('');
    create.mutate({ ...payload, idempotencyKey: submission.current.key });
  }

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !create.isPending) close();
      }}
    >
      <DialogContent className='max-h-[90dvh] overflow-y-auto sm:max-w-lg'>
        <DialogHeader>
          <DialogTitle className='text-xl font-bold text-[#1e2653]'>
            Schedule a class
          </DialogTitle>
          <DialogDescription>
            Choose one or more colleges (or all colleges), then select a batch.
          </DialogDescription>
        </DialogHeader>
        <form noValidate className='space-y-4 pt-1' onSubmit={submit}>
          <fieldset disabled={create.isPending} className='grid gap-4'>
            <div className='grid gap-2'>
              <label
                htmlFor='schedule-course'
                className='text-sm font-medium text-slate-700'
              >
                Course
              </label>
              <select
                id='schedule-course'
                value={course}
                aria-invalid={Boolean(fieldErrors.course) || undefined}
                aria-describedby={
                  fieldErrors.course ? 'schedule-course-error' : undefined
                }
                onChange={(event) => {
                  setCourse(event.target.value);
                  setCollegeIds(['all']);
                  setBatch('all');
                  clearFieldError('course', 'college', 'batch');
                }}
                className={cn(
                  selectInputClass,
                  fieldErrors.course && 'border-rose-400 focus:ring-rose-200',
                )}
              >
                <option value=''>
                  {courses.isPending ? 'Loading courses…' : 'Select a course'}
                </option>
                {courses.data?.map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.name}
                  </option>
                ))}
              </select>
              <FieldError
                id='schedule-course-error'
                message={fieldErrors.course}
              />
            </div>
            {courses.isError && (
              <QueryError
                error={courses.error}
                retry={() => void courses.refetch()}
                box
              />
            )}
            {courses.data?.length === 0 && (
              <p className='rounded-xl border border-slate-200 bg-slate-50 p-3 text-sm text-slate-600'>
                You have no assigned courses.
              </p>
            )}
            <fieldset className='min-w-0 rounded-xl border border-slate-200 p-4'>
              <legend className='px-1.5 text-sm font-semibold text-slate-800'>Class audience</legend>
              <div className='mt-1 flex min-w-0 flex-col gap-4'>
                <div className='flex min-w-0 flex-col gap-2'>
                  <label htmlFor='schedule-college' className='text-sm font-medium text-slate-700'>
                    College
                  </label>
                  <CollegeMultiSelect
                    id='schedule-college'
                    colleges={audience.data ?? []}
                    selectedIds={collegeIds}
                    disabled={!audience.data?.length || audience.isError}
                    invalid={Boolean(fieldErrors.college)}
                    describedBy={fieldErrors.college ? 'schedule-college-error' : undefined}
                    onChange={(nextIds) => {
                      setCollegeIds(nextIds);
                      const nextSummary = summarizeCollegeAudience(audience.data, nextIds, batch);
                      if (batch !== 'all' && !nextSummary.batches.some((option) => option.value === batch)) {
                        setBatch('all');
                      }
                      clearFieldError('college', 'batch');
                    }}
                  />
                  <FieldError id='schedule-college-error' message={fieldErrors.college} />
                </div>
                <div className='flex min-w-0 flex-col gap-2'>
                  <label htmlFor='schedule-batch' className='text-sm font-medium text-slate-700'>
                    Batch
                  </label>
                  <select
                    id='schedule-batch'
                    value={batch}
                    disabled={!hasSelectedColleges}
                    aria-invalid={Boolean(fieldErrors.batch) || undefined}
                    aria-describedby={fieldErrors.batch ? 'schedule-batch-error' : undefined}
                    className={cn(
                      selectInputClass,
                      fieldErrors.batch && 'border-rose-400 focus:ring-rose-200',
                    )}
                    onChange={(event) => {
                      setBatch(event.target.value);
                      clearFieldError('batch');
                    }}
                  >
                    <option value='all'>All batches</option>
                    {availableBatches.map((option) => (
                      <option key={option.value} value={option.value}>{option.value}</option>
                    ))}
                  </select>
                  <FieldError id='schedule-batch-error' message={fieldErrors.batch} />
                </div>
                <div
                  aria-live='polite'
                  className='rounded-lg bg-slate-50 px-3 py-2 text-sm text-slate-600'
                >
                  {!course ? (
                    'Choose a course to see eligible colleges and batches.'
                  ) : audience.isFetching ? (
                    'Loading enrolled students…'
                  ) : audience.isError ? (
                    <QueryError
                      error={audience.error}
                      retry={() => void audience.refetch()}
                    />
                  ) : studentCount ? (
                    `${studentCount} ${studentCount === 1 ? 'student' : 'students'} on the class roster`
                  ) : (
                    'No eligible students match this audience.'
                  )}
                </div>
              </div>
            </fieldset>
            <div className='grid gap-1.5'>
              <label
                htmlFor='schedule-title'
                className='text-sm font-medium text-slate-700'
              >
                Class title
              </label>
              <Input
                id='schedule-title'
                name='title'
                value={title}
                aria-invalid={Boolean(fieldErrors.title) || undefined}
                aria-describedby={
                  fieldErrors.title ? 'schedule-title-error' : undefined
                }
                onChange={(event) => {
                  setTitle(event.target.value);
                  clearFieldError('title');
                }}
                placeholder='e.g. Week 4: REST APIs'
                className={cn(
                  'h-10 rounded-xl',
                  fieldErrors.title && invalidInputClass,
                )}
              />
              <FieldError
                id='schedule-title-error'
                message={fieldErrors.title}
              />
            </div>
            <ClassScheduleFields
              idPrefix='schedule'
              date={date}
              start={start}
              end={end}
              minDate={getTodayLocalDate()}
              onDateChange={(next) => {
                setDate(next);
                clearFieldError('date', 'start');
              }}
              onStartChange={(next) => {
                setStart(next);
                if (!endManuallyEdited) {
                  const suggested = suggestEndTime(next);
                  if (suggested) setEnd(suggested);
                }
                clearFieldError('start', 'end');
              }}
              onEndChange={(next) => {
                setEnd(next);
                setEndManuallyEdited(Boolean(next));
                clearFieldError('end');
              }}
              fieldErrors={fieldErrors}
              disabled={create.isPending}
            />
            <ClassAttendancePolicyFields
              idPrefix='schedule'
              threshold={threshold}
              onThresholdChange={(next) => {
                setThreshold(next);
                clearFieldError('threshold');
              }}
              fieldErrors={fieldErrors}
            />
            <AutoRecordingToggle
              id='schedule-recording'
              checked={autoRecordingEnabled}
              disabled={create.isPending}
              onChange={(checked) => {
                setAutoRecordingEnabled(checked);
                setFormError('');
              }}
            />
            <ClassIntegrations />
          </fieldset>
          {formError && (
            <div
              role='alert'
              className='flex items-center gap-2 rounded-xl border border-rose-200 bg-rose-50 px-3.5 py-2.5 text-sm text-rose-700'
            >
              <AlertCircle className='w-4 h-4 shrink-0' />
              <span>{formError}</span>
            </div>
          )}
          <div className='flex justify-end gap-2 pt-2'>
            <Button
              type='button'
              variant='outline'
              className='rounded-xl'
              disabled={create.isPending}
              onClick={close}
            >
              Cancel
            </Button>
            <Button
              className={primaryButton}
              disabled={create.isPending}
            >
              {create.isPending ? 'Scheduling…' : 'Schedule class'}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function EditClassDialog({
  item,
  close,
  updated,
}: {
  item: UpcomingClass;
  close: () => void;
  updated: (item: UpcomingClass) => void;
}) {
  const initialDate = toLocalDateInput(item.scheduledStartAt);
  const initialStart = toLocalTimeInput(item.scheduledStartAt);
  const initialEnd = toLocalTimeInput(item.plannedEndAt);
  const initialCourse = item.subjectId ?? '';
  const initialColleges = item.collegeIds?.length
    ? item.collegeIds
    : [item.collegeId ?? 'all'];
  const initialBatch = item.batch ?? 'all';
  const [course, setCourse] = useState(initialCourse);
  const [collegeIds, setCollegeIds] = useState<string[]>(initialColleges);
  const [batch, setBatch] = useState(initialBatch);
  const [title, setTitle] = useState(item.title);
  const [date, setDate] = useState(initialDate);
  const [start, setStart] = useState(initialStart);
  const [end, setEnd] = useState(initialEnd);
  const [endManuallyEdited, setEndManuallyEdited] = useState(true);
  const [threshold, setThreshold] = useState(
    String(item.attendanceThresholdPercent ?? 70),
  );
  const [autoRecordingEnabled, setAutoRecordingEnabled] = useState(
    item.autoRecordingEnabled ?? true,
  );
  const [fieldErrors, setFieldErrors] = useState<ClassFieldErrors>({});
  const [formError, setFormError] = useState('');
  const timeChanged = date !== initialDate || start !== initialStart || end !== initialEnd;
  const calendarDetailsChanged = timeChanged || title.trim() !== item.title || course !== initialCourse;
  const audienceChanged = course !== initialCourse || !sameIdSet(collegeIds, initialColleges) || batch !== initialBatch;
  const courses = useQuery({ queryKey: ['class-courses'], queryFn: listClassCourses });
  const audience = useQuery({
    queryKey: ['class-audience', course],
    queryFn: ({ signal }) => loadClassAudience(course, signal),
    enabled: Boolean(course),
  });
  const { batches: availableBatches, studentCount: audienceCount } = summarizeCollegeAudience(
    audience.data,
    collegeIds,
    batch,
  );
  const hasSelectedColleges = collegeIds.length > 0 && Boolean(audience.data?.length);

  const save = useMutation({
    mutationFn: (payload: Parameters<typeof updateScheduledClass>[1]) =>
      updateScheduledClass(item.id, payload),
    onSuccess: updated,
    onError: (error) => {
      const { message, field } = classErrorDetails(error);
      const mappedField = field ? backendFieldMap[field] : undefined;
      if (mappedField) {
        setFieldErrors((prev) => ({ ...prev, [mappedField]: message }));
        setFormError('');
      } else {
        setFormError(message);
      }
    },
  });

  function clearFieldError(...fields: ClassFormField[]) {
    setFormError('');
    if (save.isError) save.reset();
    setFieldErrors((prev) => {
      let changed = false;
      const next = { ...prev };
      for (const field of fields) {
        if (next[field]) {
          delete next[field];
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (save.isPending) return;

    const startChanged = date !== initialDate || start !== initialStart;
    const {
      errors,
      trimmedTitle,
      startDate,
      endDate,
      thresholdNum,
    } = validateClassFormFields({
      title,
      date,
      start,
      end,
      threshold,
      requireFutureStart: startChanged,
    });

    if (audienceChanged) {
      if (!course) errors.course = 'Select a course.';
      else if (!hasSelectedColleges) errors.college = 'Select at least one eligible college.';
      else if (!audienceCount) errors.batch = 'Select a batch with enrolled students.';
    }
    if (Object.keys(errors).length > 0) {
      setFieldErrors(errors);
      setFormError('');
      return;
    }

    setFieldErrors({});
    setFormError('');
    save.mutate({
      title: trimmedTitle,
      ...(startChanged ? { scheduledStartAt: startDate!.toISOString() } : {}),
      ...(date !== initialDate || end !== initialEnd ? { plannedEndAt: endDate!.toISOString() } : {}),
      attendanceThresholdPercent: thresholdNum,
      autoRecordingEnabled,
      ...(audienceChanged && {
        subjectId: course,
        collegeIds,
        batch,
      }),
    });
  }

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !save.isPending) close();
      }}
    >
      <DialogContent className='max-h-[90dvh] overflow-y-auto sm:max-w-lg'>
        <DialogHeader>
          <DialogTitle className='text-xl font-bold text-[#1e2653]'>
            Edit class details
          </DialogTitle>
          <DialogDescription>
            Update schedule, attendance rules, or automatic recording for{' '}
            {item.subjectTitle || 'this class'}.
          </DialogDescription>
        </DialogHeader>
        <form noValidate className='space-y-4 pt-1' onSubmit={submit}>
          <fieldset disabled={save.isPending} className='grid gap-4'>
            <fieldset className='min-w-0 rounded-xl border border-slate-200 p-4'>
              <legend className='px-1.5 text-sm font-semibold text-slate-800'>Class audience</legend>
              <div className='mt-1 flex min-w-0 flex-col gap-4'>
                <div className='flex min-w-0 flex-col gap-2'>
                  <label htmlFor='edit-course' className='text-sm font-medium text-slate-700'>Course</label>
                  <select id='edit-course' value={course} aria-invalid={Boolean(fieldErrors.course)}
                    aria-describedby='edit-course-error' className={cn(selectInputClass, fieldErrors.course && 'border-rose-400 focus:ring-rose-200')}
                    onChange={(event) => {
                      setCourse(event.target.value);
                      setCollegeIds(['all']);
                      setBatch('all');
                      clearFieldError('course', 'college', 'batch');
                    }}>
                    {!courses.data?.some(({ id }) => id === course) && (
                      <option value={course}>{item.subjectTitle || 'Current course'}</option>
                    )}
                    {courses.data?.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
                  </select>
                  <FieldError id='edit-course-error' message={fieldErrors.course} />
                  {courses.isError && <QueryError error={courses.error} retry={() => void courses.refetch()} />}
                </div>
                <div className='flex min-w-0 flex-col gap-2'>
                  <label htmlFor='edit-college' className='text-sm font-medium text-slate-700'>College</label>
                  <CollegeMultiSelect
                    id='edit-college'
                    colleges={audience.data ?? []}
                    selectedIds={collegeIds}
                    disabled={!course || audience.isPending || audience.isError}
                    invalid={Boolean(fieldErrors.college)}
                    describedBy={fieldErrors.college ? 'edit-college-error' : undefined}
                    fallbackLabel={item.collegeName}
                    fallbackColleges={item.collegeOptions}
                    optionsLoaded={audience.isSuccess}
                    onChange={(nextIds) => {
                      setCollegeIds(nextIds);
                      const nextSummary = summarizeCollegeAudience(audience.data, nextIds, batch);
                      if (batch !== 'all' && !nextSummary.batches.some((option) => option.value === batch)) {
                        setBatch('all');
                      }
                      clearFieldError('college', 'batch');
                    }}
                  />
                  <FieldError id='edit-college-error' message={fieldErrors.college} />
                </div>
                <div className='flex min-w-0 flex-col gap-2'>
                  <label htmlFor='edit-batch' className='text-sm font-medium text-slate-700'>Batch</label>
                  <select id='edit-batch' value={batch} disabled={!hasSelectedColleges}
                    aria-invalid={Boolean(fieldErrors.batch)} aria-describedby='edit-batch-error'
                    className={cn(selectInputClass, fieldErrors.batch && 'border-rose-400 focus:ring-rose-200')}
                    onChange={(event) => {
                      setBatch(event.target.value);
                      clearFieldError('batch');
                    }}>
                    <option value='all'>All batches</option>
                    {batch !== 'all' && !availableBatches.some(({ value }) => value === batch) && <option value={batch} disabled>{batch}</option>}
                    {availableBatches.map(({ value }) => <option key={value} value={value}>{value}</option>)}
                  </select>
                  <FieldError id='edit-batch-error' message={fieldErrors.batch} />
                </div>
                {audience.isError && <QueryError error={audience.error} retry={() => void audience.refetch()} />}
                <p aria-live='polite' className='rounded-lg bg-slate-50 px-3 py-2 text-sm text-slate-700'>
                  {audienceChanged
                    ? audienceCount
                      ? `${audienceCount} students on the roster after saving.`
                      : 'Select an eligible audience to preview the updated roster.'
                    : `${item.rosterCount} students on the current roster.`}
                </p>
              </div>
            </fieldset>
            <div className='grid gap-1.5'>
              <label
                htmlFor='edit-title'
                className='text-sm font-medium text-slate-700'
              >
                Class title
              </label>
              <Input
                id='edit-title'
                name='title'
                value={title}
                aria-invalid={Boolean(fieldErrors.title) || undefined}
                aria-describedby={
                  fieldErrors.title ? 'edit-title-error' : undefined
                }
                onChange={(event) => {
                  setTitle(event.target.value);
                  clearFieldError('title');
                }}
                className={cn(
                  'h-10 rounded-xl',
                  fieldErrors.title && invalidInputClass,
                )}
              />
              <FieldError id='edit-title-error' message={fieldErrors.title} />
            </div>
            <ClassScheduleFields
              idPrefix='edit'
              date={date}
              start={start}
              end={end}
              onDateChange={(next) => {
                setDate(next);
                clearFieldError('date', 'start');
              }}
              onStartChange={(next) => {
                setStart(next);
                if (!endManuallyEdited) {
                  const suggested = suggestEndTime(next);
                  if (suggested) setEnd(suggested);
                }
                clearFieldError('start', 'end');
              }}
              onEndChange={(next) => {
                setEnd(next);
                setEndManuallyEdited(Boolean(next));
                clearFieldError('end');
              }}
              fieldErrors={fieldErrors}
              disabled={save.isPending}
            />
            <ClassIntegrations item={item} />
            {calendarDetailsChanged && (
              <p role='status' className='rounded-lg bg-indigo-50 px-3 py-2 text-sm text-indigo-900'>
                {item.calendarEventExists
                  ? 'Saving will update the existing Calendar invitation and notify the facilitator.'
                  : 'Saving will send a Calendar invitation once Google Meet is ready.'}
              </p>
            )}
            <ClassAttendancePolicyFields
              idPrefix='edit'
              threshold={threshold}
              onThresholdChange={(next) => {
                setThreshold(next);
                clearFieldError('threshold');
              }}
              fieldErrors={fieldErrors}
            />
            <AutoRecordingToggle
              id='edit-recording'
              checked={autoRecordingEnabled}
              disabled={save.isPending}
              onChange={(checked) => {
                setAutoRecordingEnabled(checked);
                setFormError('');
              }}
            />
          </fieldset>
          {formError && (
            <div
              role='alert'
              className='flex items-center gap-2 rounded-xl border border-rose-200 bg-rose-50 px-3.5 py-2.5 text-sm text-rose-700'
            >
              <AlertCircle className='w-4 h-4 shrink-0' />
              <span>{formError}</span>
            </div>
          )}
          <div className='flex justify-end gap-2 pt-2'>
            <Button
              type='button'
              variant='outline'
              className='rounded-xl'
              disabled={save.isPending}
              onClick={close}
            >
              Cancel
            </Button>
            <Button className={primaryButton} disabled={save.isPending}>
              {save.isPending ? 'Saving…' : 'Save changes'}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function StudentAttendanceDialog({
  classId,
  student,
  close,
}: {
  classId: string;
  student: AttendanceRow;
  close: () => void;
}) {
  const [page, setPage] = useState(1);
  const report = useQuery({
    queryKey: ['class-student-attendance', classId, student.student_id, page],
    queryFn: () => getStudentClassAttendance(classId, student.student_id, page),
  });
  const details = report.data?.ready ? report.data.data : undefined;

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) close();
      }}
    >
      <DialogContent className='max-h-[90dvh] overflow-y-auto p-4 sm:max-w-2xl sm:p-6'>
        <DialogHeader className='pr-8 text-left'>
          <DialogTitle className='break-words text-lg font-bold text-[#1e2653] sm:text-xl'>
            {student.full_name}
          </DialogTitle>
          <DialogDescription className='break-words text-left'>
            {student.email}
          </DialogDescription>
        </DialogHeader>

        {report.isPending && (
          <div
            role='status'
            className='rounded-xl border border-slate-200 bg-slate-50 p-4 text-sm text-slate-600'
          >
            Loading student attendance…
          </div>
        )}

        {report.isError && (
          <QueryError
            error={report.error}
            retry={() => void report.refetch()}
            box
          />
        )}

        {report.data && !details && (
          <div
            role='status'
            className='rounded-xl border border-amber-200 bg-amber-50 p-4 text-sm text-amber-800'
          >
            Attendance is still processing.
          </div>
        )}

        {details && (
          <div className='min-w-0 space-y-4'>
            <AttendanceSummaryCards
              items={[
                {
                  label: 'Attended time',
                  value: formatDurationMinutes(details.summary.attendedMinutes),
                },
                {
                  label: 'Attendance',
                  value: formatMetric(
                    details.summary.attendancePercentage,
                    '%',
                  ),
                },
                {
                  label: 'Status',
                  value: statusLabel(details.summary.attendanceStatus ?? '—'),
                  capitalize: true,
                },
              ]}
            />

            <AttendanceSessionsTable
              sessions={details.sessions}
              emptyText='No Google Meet sessions were matched to this student.'
              formatDuration={formatDurationMinutes}
            />

            <ClassPagination
              page={page}
              total={report.data?.pagination?.totalPages ?? 1}
              onChange={setPage}
            />
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}

function ClassAttendance({
  item,
  back,
  onEdit,
  onEnd,
  onJoin,
  joinError,
}: {
  item: UpcomingClass;
  back: () => void;
  onEdit: (item: UpcomingClass) => void;
  onEnd: (item: UpcomingClass) => void;
  onJoin: (id: string) => void;
  joinError: string;
}) {
  const [page, setPage] = useState(1);
  const [anonymousPage, setAnonymousPage] = useState(1);
  const [student, setStudent] = useState<AttendanceRow | null>(null);
  const [attendanceFilters, setAttendanceFilters] = useState<AttendanceFilters>({
    sort: 'desc',
    status: 'all',
    search: '',
  });
  const queryClient = useQueryClient();

  const details = useQuery({
    queryKey: ['class-details', item.id, page],
    queryFn: () => getClassDetails(item.id, page),
    refetchInterval: (query) => {
      const status = query.state.data?.data.status;
      if (!status || pendingStatuses.includes(status) ||
          query.state.data?.data.calendarSyncStatus === 'pending') return 4000;
      return ['scheduled', 'active'].includes(status) ? 10000 : false;
    },
  });

  const current = details.data?.data;
  const status = current?.status ?? item.status;
  const canRetryAttendance = status === 'failed' && Boolean((current ?? item).actualEndAt);
  const retryAttendance = useMutation({
    mutationFn: () => retryClassAttendance(item.id),
    onSettled: () => Promise.all([
      queryClient.invalidateQueries({ queryKey: ['class-details', item.id] }),
      queryClient.invalidateQueries({ queryKey: ['facilitator-classes'] }),
    ]),
  });

  const report = useQuery({
    queryKey: ['class-attendance', item.id, page, attendanceFilters],
    queryFn: () => getClassAttendance(item.id, page, attendanceFilters),
    enabled: status === 'ended',
    refetchInterval: (query) =>
      query.state.data?.ready === false && query.state.status !== 'error'
        ? 4000
        : false,
  });

  const anonymous = useQuery({
    queryKey: ['class-anonymous-attendance', item.id, anonymousPage],
    queryFn: () => getClassAttendance(item.id, anonymousPage),
    enabled: status === 'ended' && anonymousPage !== page,
  });

  const rows = report.data?.ready ? report.data.data.attendance : undefined;
  const attendancePagination = report.data?.pagination?.attendance;
  const unmatched = anonymousPage === page ? report : anonymous;
  const isRefreshing =
    retryAttendance.isPending ||
    details.isFetching ||
    (status === 'ended' &&
      (report.isFetching || (anonymousPage !== page && anonymous.isFetching)));

  function handleRefresh() {
    if (canRetryAttendance) {
      retryAttendance.mutate();
      return;
    }
    void details.refetch();
    if (status === 'ended') {
      void report.refetch();
      if (anonymousPage !== page) {
        void anonymous.refetch();
      }
    }
  }
  const metrics = current
    ? [
        {
          label: 'Scheduled duration',
          value: formatDurationBetween(
            current.scheduledStartAt,
            current.plannedEndAt,
          ),
          icon: Clock,
          iconWrap: 'bg-indigo-50 text-[#333d7c]',
        },
        {
          label: 'Class duration',
          value: current.actualEndAt
            ? formatDurationBetween(
                current.scheduledStartAt,
                current.actualEndAt,
              )
            : '—',
          icon: Timer,
          iconWrap: 'bg-sky-50 text-sky-600',
        },
        {
          label: 'Students on roster',
          value: current.rosterCount,
          icon: Users,
          iconWrap: 'bg-[#333d7c]/10 text-[#333d7c]',
        },
        {
          label: 'Students who attended',
          value: current.attendanceCounts?.attended ?? '—',
          icon: UserCheck,
          iconWrap: 'bg-emerald-50 text-emerald-600',
        },
        {
          label: 'Marked present',
          value: current.attendanceCounts?.present ?? '—',
          icon: CheckCircle2,
          iconWrap: 'bg-amber-50 text-amber-600',
        },
      ]
    : [];

  const activeItem = current ?? item;
  const statusMeta = getFacilitatorStatusMeta(
    activeItem,
    details.dataUpdatedAt,
  );
  const scheduleSummary = formatScheduleRange(
    activeItem.scheduledStartAt,
    activeItem.plannedEndAt,
  );

  return (
    <section className='space-y-6'>
      <div>
        <Button
          variant='outline'
          size='sm'
          className='rounded-xl bg-white border-slate-200 text-[#1e2653] hover:bg-slate-50 hover:text-[#1e2653]'
          onClick={back}
        >
          <ArrowLeft className='w-4 h-4' />
          Back to classes
        </Button>
      </div>

      {/* Hero Header */}
      <header className='relative overflow-hidden rounded-2xl sm:rounded-[1.5rem] bg-[#1e293b] p-5 sm:p-8 text-white shadow-md'>
        <div className='relative z-10 flex flex-wrap items-start justify-between gap-4'>
          <div className='space-y-2.5 min-w-0 flex-1'>
            <span
              className={cn(
                'inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-xs font-semibold capitalize',
                statusMeta.isLive
                  ? 'border-emerald-400/40 bg-emerald-500/20 text-emerald-200'
                  : 'border-white/20 bg-white/10 text-yellow-300',
              )}
            >
              {statusMeta.isLive && (
                <span className='w-1.5 h-1.5 rounded-full bg-emerald-400 animate-pulse' />
              )}
              {statusMeta.label}
            </span>
            <h1 className='text-2xl sm:text-3xl font-bold tracking-tight break-words'>
              {current?.title ?? item.title}
            </h1>
            <div className='flex flex-wrap items-center gap-x-5 gap-y-1.5 text-slate-300 text-sm sm:text-base'>
              <p className='flex items-center gap-2'>
                <BookOpen className='w-4 h-4 text-yellow-400 shrink-0' />
                <span>{current?.subjectTitle ?? item.subjectTitle}</span>
              </p>
              <p className='flex items-center gap-2 text-slate-300/90 text-sm'>
                <Calendar className='w-4 h-4 text-indigo-300 shrink-0' />
                <span>
                  {scheduleSummary.dateLabel} · {scheduleSummary.timeLabel}
                </span>
              </p>
            </div>
          </div>

          <div className='flex flex-wrap items-center gap-2.5 shrink-0'>
            <Button
              type='button'
              variant='secondary'
              disabled={isRefreshing}
              onClick={handleRefresh}
              aria-label={canRetryAttendance ? 'Retry attendance sync' : 'Refresh class details'}
              className='rounded-xl bg-white/10 hover:bg-white/20 text-white border border-white/20 h-10 px-4 font-semibold'
            >
              <RefreshCw
                className={cn('w-3.5 h-3.5', isRefreshing && 'animate-spin')}
                aria-hidden='true'
              />
              <span>
                {retryAttendance.isPending
                  ? 'Retrying…'
                  : canRetryAttendance
                    ? 'Retry attendance sync'
                    : isRefreshing ? 'Refreshing…' : 'Refresh'}
              </span>
            </Button>
            {current?.canJoin && (
              <Button
                variant='secondary'
                className='rounded-xl bg-white/10 hover:bg-white/20 text-white border border-white/20 h-10 px-4 font-semibold'
                onClick={() => onJoin(item.id)}
              >
                <span>Join Meet</span>
                <ExternalLink className='w-3.5 h-3.5' />
              </Button>
            )}
            {canEdit(current ?? item, details.dataUpdatedAt || Date.now()) && (
              <Button
                variant='secondary'
                className='rounded-xl bg-white/10 hover:bg-white/20 text-white border border-white/20 h-10 px-4 font-semibold'
                onClick={() => onEdit(current ?? item)}
              >
                <Pencil className='w-3.5 h-3.5' />
                <span>Edit details</span>
              </Button>
            )}
            {canEnd(activeItem) && (
              <Button
                className='rounded-xl bg-yellow-400 text-[#1e2653] hover:bg-yellow-300 h-10 px-4 font-semibold'
                onClick={() => onEnd(current ?? item)}
              >
                {status === 'ending' ? 'Retry ending' : 'End class'}
              </Button>
            )}
          </div>
        </div>
        <div className='pointer-events-none absolute -top-24 -right-24 h-64 w-64 rounded-full bg-indigo-500/20 blur-3xl' />
      </header>
      <ClassIntegrations item={activeItem} />

      {joinError && (
        <div
          role='alert'
          className='flex items-center gap-2.5 rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-700'
        >
          <AlertCircle className='w-4 h-4 shrink-0' />
          <span>{joinError}</span>
        </div>
      )}

      {details.isPending && (
        <div className='space-y-4' role='status' aria-label='Loading class details'>
          <div className='grid grid-cols-1 gap-3 sm:grid-cols-2 sm:gap-4 lg:grid-cols-5'>
            {[...Array(5)].map((_, i) => (
              <Skeleton key={i} className='h-[116px] rounded-2xl' />
            ))}
          </div>
          <Skeleton className='h-28 rounded-2xl' />
          <Skeleton className='h-44 rounded-2xl' />
        </div>
      )}

      {details.isFetching && !details.isPending && (
        <p role='status' className='text-xs sm:text-sm text-slate-500'>
          Refreshing class details…
        </p>
      )}

      {details.isError && (
        <QueryError
          error={details.error}
          retry={() => void details.refetch()}
          box
        />
      )}

      {current && (
        <>
          {/* KPI Cards */}
          <dl className='grid grid-cols-1 gap-3 sm:grid-cols-2 sm:gap-4 lg:grid-cols-5'>
            {metrics.map(({ label, value, icon: Icon, iconWrap }) => (
              <div
                key={label}
                className='flex h-full flex-col justify-between rounded-2xl border border-slate-200/80 bg-white p-4 sm:p-5 shadow-xs'
              >
                <div className='flex items-start justify-between gap-3'>
                  <dt className='text-[11px] font-semibold uppercase tracking-wider text-slate-500 leading-snug'>
                    {label}
                  </dt>
                  <div
                    className={cn(
                      'w-8 h-8 rounded-xl flex items-center justify-center shrink-0',
                      iconWrap,
                    )}
                  >
                    <Icon className='w-4 h-4' aria-hidden='true' />
                  </div>
                </div>
                <dd className='mt-3 text-xl sm:text-2xl font-bold tracking-tight text-[#1e2653]'>
                  {value}
                </dd>
              </div>
            ))}
          </dl>

          {/* Class Recording Section */}
          <section className='rounded-2xl border border-slate-200/80 bg-white p-5 shadow-xs'>
            <div className='flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between'>
              <div className='flex items-start gap-3.5'>
                <div className='w-10 h-10 rounded-xl bg-[#333d7c]/10 text-[#333d7c] flex items-center justify-center shrink-0'>
                  <Video className='w-5 h-5' aria-hidden='true' />
                </div>
                <div className='space-y-1.5'>
                  <div className='flex flex-wrap items-center gap-2'>
                    <h2 className='text-base font-bold text-[#1e2653]'>
                      Class recording
                    </h2>
                    <RecordingStatusBadge
                      status={
                        current.status === 'cancelled'
                          ? 'not_enabled'
                          : current.recordingStatus
                      }
                    />
                    {current.autoRecordingEnabled !== undefined && (
                      <span
                        className={cn(
                          'inline-flex items-center rounded-full border px-2.5 py-0.5 text-xs font-semibold',
                          current.autoRecordingEnabled
                            ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                            : 'bg-slate-100 text-slate-600 border-slate-200',
                        )}
                      >
                        Auto-recording:{' '}
                        {current.autoRecordingEnabled ? 'Enabled' : 'Disabled'}
                      </span>
                    )}
                  </div>
                  <p className='text-xs sm:text-sm text-slate-500'>
                    {current.autoRecordingEnabled
                      ? 'Automatic Google Meet recording is enabled for this session.'
                      : 'Automatic Google Meet recording was not enabled for this session.'}
                  </p>
                </div>
              </div>

              <div className='sm:text-right shrink-0'>
                <ClassRecordingStatus item={current} facilitator />
              </div>
            </div>
          </section>

          {/* Schedule & Rules Metadata */}
          <section className='rounded-2xl border border-slate-200/80 bg-white p-5 shadow-xs space-y-4'>
            <div className='flex items-center gap-2.5'>
              <Calendar className='w-4 h-4 text-[#333d7c]' aria-hidden='true' />
              <h2 className='text-base font-bold text-[#1e2653]'>
                Schedule & attendance rules
              </h2>
            </div>
            <dl className='grid gap-3 text-sm sm:grid-cols-2 lg:grid-cols-4'>
              {([
                ['Scheduled start', formatClassDateTime(current.scheduledStartAt)],
                ['Planned end', formatClassDateTime(current.plannedEndAt)],
                ['Actual end', formatClassDateTime(current.actualEndAt ?? null)],
                ['Google Meet', current.hasMeetSpace ? 'Created' : 'Unavailable'],
                [
                  'Attendance threshold',
                  formatMetric(current.attendanceThresholdPercent, '%'),
                ],
                [
                  'Grace period',
                  formatDurationMinutes(current.gracePeriodMinutes),
                ],
                ['Created', formatClassDateTime(current.createdAt)],
                ['Last updated', formatClassDateTime(current.updatedAt)],
              ] satisfies Array<[string, ReactNode]>).map(([label, value]) => (
                <div
                  key={label}
                  className='rounded-xl border border-slate-100 bg-slate-50/70 p-3.5 space-y-1'
                >
                  <dt className='text-xs font-medium text-slate-500'>
                    {label}
                  </dt>
                  <dd className='font-semibold text-[#1e2653]'>{value}</dd>
                </div>
              ))}
            </dl>
          </section>
        </>
      )}

      {/* Student Attendance Section */}
      <div className='rounded-2xl border border-slate-200/80 bg-white shadow-xs overflow-hidden'>
        <div className='border-b border-slate-100 px-5 py-4 flex items-center justify-between gap-3'>
          <h2 className='text-base sm:text-lg font-bold text-[#1e2653]'>
            Student attendance
          </h2>
        </div>

        <div className='space-y-4 p-5'>
          {['ending', 'sync_pending', 'processing'].includes(status) && (
            <p
              role='status'
              className='rounded-xl border border-amber-200 bg-amber-50 p-3.5 text-sm text-amber-900'
            >
              Waiting for Google Meet attendance data. Results will appear automatically.
            </p>
          )}
          {status === 'failed' && (
            <p
              role='alert'
              className='rounded-xl border border-rose-200 bg-rose-50 p-3.5 text-sm text-rose-700'
            >
              {activeItem.actualEndAt
                ? 'Attendance data is unavailable. Use Retry attendance sync to check Google Meet again.'
                : 'Google Meet setup failed. This class is unavailable.'}
            </p>
          )}
          {canRetryAttendance && retryAttendance.isError && (
            <p role='alert' className='text-sm text-rose-700'>
              {classError(retryAttendance.error)}
            </p>
          )}
          {report.isError && (
            <QueryError
              error={report.error}
              retry={() => void report.refetch()}
              box
            />
          )}
          {report.data?.ready === false && (
            <p
              role='status'
              className='rounded-xl border border-amber-200 bg-amber-50 p-3.5 text-sm text-amber-900'
            >
              Attendance is still processing.
            </p>
          )}

          {status !== 'ended' && !!current?.students.length && (
            <div className='overflow-hidden rounded-xl border border-slate-200'>
              <Table>
                <TableHeader className='bg-slate-50'>
                  <TableRow>
                    <TableHead>Student</TableHead>
                    <TableHead>Meet identity</TableHead>
                    <TableHead>Attendance</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {current.students.map((entry) => (
                    <TableRow key={entry.studentId}>
                      <TableCell>
                        <div className='font-medium text-[#1e2653]'>
                          {entry.fullName}
                        </div>
                        <div className='text-xs text-slate-500'>
                          {entry.email}
                        </div>
                      </TableCell>
                      <TableCell className='capitalize'>
                        {statusLabel(entry.meetIdentityStatus ?? 'Unlinked')}
                      </TableCell>
                      <TableCell>
                        {status === 'failed' || status === 'cancelled'
                          ? 'Unavailable'
                          : 'Pending'}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          )}

          {report.data?.ready &&
            report.data.data.hasConferenceRecord === false &&
            !!rows?.length && (
              <p
                role='status'
                className='rounded-xl border border-slate-200 bg-slate-50 p-3.5 text-sm text-slate-700'
              >
                No participants joined this Google Meet session. All enrolled
                students have been marked absent.
              </p>
            )}

          {status === 'ended' && !report.isError && (
            <StudentAttendanceTable
              rows={rows ?? []}
              filters={attendanceFilters}
              onFiltersChange={(filters) => {
                setAttendanceFilters(filters);
                setPage(1);
              }}
              loading={report.isPending || report.data?.ready === false}
              onSelectStudent={setStudent}
              formatMetric={formatMetric}
            />
          )}

          {rows && attendancePagination && (
            <p className='text-sm text-slate-500'>
              {rows.length} {rows.length === 1 ? 'student' : 'students'} on this page
              {' · '}{attendancePagination.totalCount} {attendancePagination.totalCount === 1 ? 'student' : 'students'}
              {attendanceFilters.status === 'all' && !attendanceFilters.search.trim() ? ' total' : ' matching filters'}
            </p>
          )}
          <ClassPagination
            page={page}
            total={
              (status === 'ended' ? attendancePagination?.totalPages : details.data?.pagination.totalPages) ??
              1
            }
            onChange={setPage}
          />
        </div>
      </div>

      {/* Unmatched Meet Participants */}
      {unmatched.data?.ready &&
        (unmatched.data.data.anonymousUsers.length > 0 ||
          anonymousPage > 1) && (
          <section className='rounded-2xl border border-slate-200/80 bg-white shadow-xs overflow-hidden'>
            <div className='border-b border-slate-100 px-5 py-4'>
              <h2 className='text-base sm:text-lg font-bold text-[#1e2653]'>
                Unmatched Meet participants
              </h2>
            </div>
            <div className='space-y-4 p-5'>
              <div className='overflow-hidden rounded-xl border border-slate-200'>
                <Table>
                  <TableHeader className='bg-slate-50'>
                    <TableRow>
                      <TableHead>Participant</TableHead>
                      <TableHead>Type</TableHead>
                      <TableHead>Joined</TableHead>
                      <TableHead>Left</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {unmatched.data.data.anonymousUsers.map(
                      (participant, index) => (
                        <TableRow key={index}>
                          <TableCell className='font-medium'>
                            {participant.displayName}
                          </TableCell>
                          <TableCell>{participant.participantType}</TableCell>
                          <TableCell>
                            {formatClassDateTime(participant.joinedAt, { includeSeconds: true })}
                          </TableCell>
                          <TableCell>
                            {formatClassDateTime(participant.leftAt, { includeSeconds: true })}
                          </TableCell>
                        </TableRow>
                      ),
                    )}
                  </TableBody>
                </Table>
              </div>
              <ClassPagination
                page={anonymousPage}
                total={unmatched.data.pagination?.anonymousUsers.totalPages ?? 1}
                onChange={setAnonymousPage}
              />
            </div>
          </section>
        )}

      {anonymous.isFetching && (
        <p role='status' className='text-sm text-slate-500'>
          Loading unmatched participants…
        </p>
      )}
      {anonymous.isError && (
        <QueryError
          error={anonymous.error}
          retry={() => void anonymous.refetch()}
          box
        />
      )}
      {student && (
        <StudentAttendanceDialog
          classId={item.id}
          student={student}
          close={() => setStudent(null)}
        />
      )}
    </section>
  );
}

export default function FacilitatorClasses() {
  const [filter, setFilter] = useState<ClassFilter>('all');
  const [page, setPage] = useState(1);
  const [creating, setCreating] = useState(false);
  const [editing, setEditing] = useState<UpcomingClass | null>(null);
  const [ending, setEnding] = useState<UpcomingClass | null>(null);
  const [report, setReport] = useState<UpcomingClass | null>(null);
  const [notice, setNotice] = useState('');
  const [joinError, setJoinError] = useState('');
  const client = useQueryClient();

  const classes = useQuery({
    queryKey: ['facilitator-classes', filter, page],
    queryFn: () => listClasses(filter, page),
    refetchInterval: (query) => {
      const items = query.state.data?.data ?? [];
      return items.some((item) =>
        pendingStatuses.includes(item.status) || item.calendarSyncStatus === 'pending'
      )
        ? 4000
        : false;
    },
  });

  const end = useMutation({
    mutationFn: endScheduledClass,
    onSuccess: (_, id) => {
      if (ending) setReport({ ...ending, status: 'ending' });
      setEnding(null);
      void client.invalidateQueries({ queryKey: ['facilitator-classes'] });
      void client.invalidateQueries({ queryKey: ['class-details', id] });
    },
  });

  async function joinClass(id: string) {
    setJoinError('');
    const tab = window.open('about:blank', '_blank');
    if (tab) tab.opener = null;
    try {
      const url = await getFacilitatorAccess(id);
      if (tab) tab.location.href = url;
      else window.location.assign(url);
    } catch (error) {
      tab?.close();
      setJoinError(classError(error));
    }
  }

  function openEnd(item: UpcomingClass) {
    end.reset();
    setEnding(item);
  }

  const classList = classes.data?.data ?? [];

  return (
    <>
      {report ? (
        <ClassAttendance
          key={report.id}
          item={report}
          back={() => {
            setReport(null);
            setJoinError('');
          }}
          onEdit={(target) => {
            setNotice('');
            setEditing(target);
          }}
          onEnd={openEnd}
          onJoin={(id) => void joinClass(id)}
          joinError={joinError}
        />
      ) : (
        <section className='space-y-6'>
          {/* Page Header */}
          <header className='flex flex-col sm:flex-row sm:items-end justify-between gap-4'>
            <div>
              <h1 className='text-2xl sm:text-3xl font-bold text-[#1e293b] tracking-tight'>
                Classes
              </h1>
              <p className='text-slate-500 mt-1 text-sm sm:text-base'>
                Schedule live Google Meet sessions, manage active classes, and
                review attendance
              </p>
            </div>
            <div className='flex flex-wrap items-center gap-2 self-start sm:self-auto shrink-0'>
              <Button
                type='button'
                variant='outline'
                className='rounded-xl h-10 px-4 font-semibold border-slate-200 bg-white text-[#1e2653] hover:bg-slate-50 shadow-xs'
                disabled={classes.isFetching}
                onClick={() => void classes.refetch({ cancelRefetch: false })}
              >
                <RefreshCw
                  className={cn('h-4 w-4', classes.isFetching && 'animate-spin')}
                  aria-hidden='true'
                />
                {classes.isFetching ? 'Refreshing…' : 'Refresh classes'}
              </Button>
              <Button
                className={primaryButton}
                onClick={() => {
                  setNotice('');
                  setCreating(true);
                }}
              >
                <Plus aria-hidden='true' />
                Create new class
              </Button>
            </div>
          </header>

          {/* Filter Control */}
          <div className='flex flex-wrap items-center justify-between gap-3'>
            <div
              role='group'
              aria-label='Filter classes'
              className='inline-flex items-center gap-1 rounded-xl border border-slate-200/80 bg-white p-1 shadow-2xs'
            >
              {(['all', 'upcoming', 'past'] as const).map((value) => {
                const active = value === filter;
                return (
                  <Button
                    key={value}
                    size='sm'
                    variant={active ? 'default' : 'ghost'}
                    aria-pressed={active}
                    className={cn(
                      'capitalize rounded-lg px-3.5 font-semibold',
                      active
                        ? 'bg-[#333d7c] text-white hover:bg-[#1e2653]'
                        : 'text-slate-600 hover:bg-slate-100 hover:text-[#1e2653]',
                    )}
                    onClick={() => {
                      setFilter(value);
                      setPage(1);
                    }}
                  >
                    {value}
                  </Button>
                );
              })}
            </div>
          </div>

          {notice && (
            <div
              role='status'
              className='flex items-center gap-2.5 rounded-xl border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-800'
            >
              <CheckCircle2 className='w-4 h-4 shrink-0 text-emerald-600' />
              <span>{notice}</span>
            </div>
          )}

          {joinError && (
            <div
              role='alert'
              className='flex items-center gap-2.5 rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-700'
            >
              <AlertCircle className='w-4 h-4 shrink-0' />
              <span>{joinError}</span>
            </div>
          )}

          {/* Loading State */}
          {classes.isPending && (
            <div
              role='status'
              aria-label='Loading classes'
              className='space-y-4'
            >
              {[...Array(3)].map((_, idx) => (
                <div
                  key={idx}
                  className='rounded-2xl border border-slate-200/80 bg-white p-5 sm:p-6 flex flex-col lg:flex-row lg:items-center justify-between gap-4'
                >
                  <div className='flex items-start gap-4 flex-1'>
                    <Skeleton className='w-12 h-12 rounded-2xl shrink-0' />
                    <div className='space-y-2.5 flex-1'>
                      <Skeleton className='h-5 w-28 rounded-full' />
                      <Skeleton className='h-6 w-2/3 max-w-sm' />
                      <Skeleton className='h-4 w-1/2 max-w-xs' />
                    </div>
                  </div>
                  <div className='flex items-center gap-2'>
                    <Skeleton className='h-9 w-28 rounded-xl' />
                    <Skeleton className='h-9 w-28 rounded-xl' />
                    <Skeleton className='h-9 w-9 rounded-xl' />
                  </div>
                </div>
              ))}
            </div>
          )}

          {classes.isError && (
            <QueryError
              error={classes.error}
              retry={() => void classes.refetch()}
              box
            />
          )}

          {/* Empty State */}
          {!classes.isPending && !classes.isError && classList.length === 0 && (
            <div className='rounded-2xl border border-slate-200/80 bg-white p-10 sm:p-14 text-center flex flex-col items-center justify-center gap-3 shadow-xs'>
              <div className='w-14 h-14 rounded-2xl bg-[#333d7c]/10 text-[#333d7c] flex items-center justify-center'>
                <Calendar className='w-7 h-7' />
              </div>
              <h2 className='text-lg font-bold text-[#1e2653]'>
                No classes found
              </h2>
              <p className='text-sm text-slate-500 max-w-md'>
                Schedule a new Google Meet class to automatically generate
                attendance tracking for your enrolled students.
              </p>
            </div>
          )}

          {/* Classes List */}
          {classList.length > 0 && (
            <div className='space-y-4'>
              {classList.map((item) => {
                const statusMeta = getFacilitatorStatusMeta(
                  item,
                  classes.dataUpdatedAt,
                );
                const StatusIcon = statusMeta.icon;
                const schedule = formatScheduleRange(
                  item.scheduledStartAt,
                  item.plannedEndAt,
                );
                const isJoinable =
                  item.hasMeetSpace &&
                  ['scheduled', 'active'].includes(item.status) &&
                  (item.canJoin ??
                    (classes.dataUpdatedAt >=
                      Date.parse(item.scheduledStartAt) - 5 * 60_000 &&
                      !item.actualEndAt));

                const showEditAction = canEdit(
                  item,
                  classes.dataUpdatedAt || Date.now(),
                );
                const showEndAction = canEnd(item);
                const hasMoreActions = showEditAction || showEndAction;

                return (
                  <article
                    key={item.id}
                    className='rounded-2xl border border-slate-200/80 bg-white p-5 sm:p-6 shadow-xs hover:shadow-md hover:border-indigo-200/80 transition-all'
                  >
                    <div className='flex flex-col lg:flex-row lg:items-center justify-between gap-4 lg:gap-6'>
                      {/* Left: Icon & Class Details */}
                      <div className='flex items-start gap-4 min-w-0 flex-1'>
                        <div
                          className={cn(
                            'w-12 h-12 rounded-2xl flex items-center justify-center shrink-0',
                            statusMeta.iconWrap,
                          )}
                        >
                          <StatusIcon className='w-5 h-5' />
                        </div>

                        <div className='min-w-0 flex-1 space-y-1.5'>
                          <div className='flex flex-wrap items-center gap-2'>
                            <span className='inline-flex items-center gap-1.5 rounded-full bg-slate-100 px-2.5 py-0.5 text-xs font-semibold text-slate-700'>
                              <BookOpen className='w-3 h-3 text-[#333d7c]' />
                              {item.subjectTitle || 'Course'}
                            </span>
                          </div>

                          <div className='flex flex-wrap items-center gap-2.5'>
                            <h2 className='text-base sm:text-lg font-bold text-[#1e2653] break-words leading-snug'>
                              <button
                                type='button'
                                className='text-left hover:text-[#333d7c] hover:underline'
                                onClick={() => {
                                  setJoinError('');
                                  setReport(item);
                                }}
                              >
                                {item.title}
                              </button>
                            </h2>
                            <span
                              className={cn(
                                'inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-xs font-semibold whitespace-nowrap shrink-0',
                                statusMeta.badge,
                              )}
                            >
                              {statusMeta.isLive && (
                                <span className='w-1.5 h-1.5 rounded-full bg-emerald-500 animate-pulse' />
                              )}
                              {statusMeta.label}
                            </span>
                          </div>

                          <div className='flex flex-wrap items-center gap-x-4 gap-y-1.5 text-xs sm:text-sm text-slate-500 pt-0.5'>
                            <span className='inline-flex items-center gap-1.5'>
                              <Users className='w-3.5 h-3.5 text-slate-400 shrink-0' />
                              <span>{item.rosterCount} students</span>
                            </span>
                            {item.calendarSyncStatus === 'pending' && (
                              <span>{item.calendarEventExists ? 'Updating Calendar invite' : 'Sending Calendar invite'}</span>
                            )}
                            {item.calendarSyncStatus === 'synced' && <span>Calendar invite up to date</span>}
                            {item.calendarSyncStatus === 'failed' && (
                              <span className='text-rose-700'>Calendar invitation failed</span>
                            )}
                            <span className='inline-flex items-center gap-1.5'>
                              <Calendar className='w-3.5 h-3.5 text-slate-400 shrink-0' />
                              <span>{schedule.dateLabel}</span>
                            </span>
                            <span className='inline-flex items-center gap-1.5'>
                              <Clock className='w-3.5 h-3.5 text-slate-400 shrink-0' />
                              <span>{schedule.timeLabel}</span>
                            </span>
                          </div>
                        </div>
                      </div>

                      {/* Right: Actions */}
                      <div className='flex flex-wrap sm:flex-nowrap items-center justify-end gap-2 pt-3 lg:pt-0 border-t lg:border-t-0 border-slate-100 shrink-0'>
                        <Button
                          size='sm'
                          variant={isJoinable ? 'outline' : 'default'}
                          className={
                            isJoinable
                              ? 'rounded-xl h-9 px-3.5 font-semibold border-slate-200 text-[#1e2653] hover:bg-slate-50'
                              : 'bg-[#333d7c] text-white hover:bg-[#1e2653] rounded-xl h-9 px-4 font-semibold shadow-xs'
                          }
                          onClick={() => {
                            setJoinError('');
                            setReport(item);
                          }}
                        >
                          View details
                        </Button>

                        {isJoinable && (
                          <Button
                            size='sm'
                            className='bg-[#333d7c] text-white hover:bg-[#1e2653] rounded-xl h-9 px-4 font-semibold shadow-xs'
                            onClick={() => void joinClass(item.id)}
                          >
                            <span>Join Meet</span>
                            <ExternalLink className='w-3.5 h-3.5' />
                          </Button>
                        )}

                        {hasMoreActions && (
                          <DropdownMenu>
                            <DropdownMenuTrigger asChild>
                              <Button
                                type='button'
                                size='icon-sm'
                                variant='outline'
                                aria-label={`More actions for ${item.title}`}
                                className='h-9 w-9 rounded-xl border-slate-200 text-slate-600 hover:bg-slate-50 hover:text-[#1e2653]'
                              >
                                <MoreVertical className='w-4 h-4' />
                              </Button>
                            </DropdownMenuTrigger>
                            <DropdownMenuContent
                              align='end'
                              className='w-44 rounded-xl border-slate-200 p-1.5 shadow-lg'
                            >
                              {showEditAction && (
                                <DropdownMenuItem
                                  className='cursor-pointer rounded-lg px-2.5 py-2 text-sm font-medium text-slate-700'
                                  onSelect={() => {
                                    setNotice('');
                                    setEditing(item);
                                  }}
                                >
                                  <Pencil className='w-4 h-4 text-slate-500' />
                                  <span>Edit class</span>
                                </DropdownMenuItem>
                              )}
                              {showEndAction && (
                                <DropdownMenuItem
                                  variant='destructive'
                                  className='cursor-pointer rounded-lg px-2.5 py-2 text-sm font-medium'
                                  onSelect={() => openEnd(item)}
                                >
                                  <OctagonX className='w-4 h-4' />
                                  <span>
                                    {item.status === 'ending'
                                      ? 'Retry ending'
                                      : 'End class'}
                                  </span>
                                </DropdownMenuItem>
                              )}
                            </DropdownMenuContent>
                          </DropdownMenu>
                        )}
                      </div>
                    </div>
                  </article>
                );
              })}
            </div>
          )}

          <ClassPagination
            page={page}
            total={classes.data?.pagination.totalPages ?? 1}
            onChange={setPage}
          />

          {creating && (
            <CreateClassDialog
              close={() => setCreating(false)}
              created={() => {
                setCreating(false);
                setFilter('all');
                setPage(1);
                setNotice('Class saved. Check the class details for Meet and Calendar status.');
                void client.invalidateQueries({
                  queryKey: ['facilitator-classes'],
                });
              }}
            />
          )}
        </section>
      )}

      {editing && (
        <EditClassDialog
          key={editing.id}
          item={editing}
          close={() => setEditing(null)}
          updated={(updatedItem) => {
            const editedId = editing.id;
            setEditing(null);
            setNotice(updatedItem.calendarSyncStatus === 'pending'
              ? 'Class details saved. The Calendar invitation is syncing.'
              : 'Class details saved.');
            void client.invalidateQueries({ queryKey: ['facilitator-classes'] });
            void client.invalidateQueries({ queryKey: ['class-details', editedId] });
            void client.invalidateQueries({
              queryKey: ['class-recording-status', editedId],
            });
          }}
        />
      )}

      {ending && (
        <Dialog
          open
          onOpenChange={(open) => {
            if (!open && !end.isPending) setEnding(null);
          }}
        >
          <DialogContent>
            <DialogHeader>
              <DialogTitle className='text-xl font-bold text-[#1e2653]'>
                End {ending.title}?
              </DialogTitle>
              <DialogDescription>
                This closes the Google Meet and starts attendance processing.
              </DialogDescription>
            </DialogHeader>
            {end.isError && (
              <div
                role='alert'
                className='flex items-center gap-2 rounded-xl border border-rose-200 bg-rose-50 px-3.5 py-2.5 text-sm text-rose-700'
              >
                <AlertCircle className='w-4 h-4 shrink-0' />
                <span>{classError(end.error)}</span>
              </div>
            )}
            <div className='flex justify-end gap-2 pt-2'>
              <Button
                variant='outline'
                className='rounded-xl'
                disabled={end.isPending}
                onClick={() => setEnding(null)}
              >
                Cancel
              </Button>
              <Button
                variant='destructive'
                className='rounded-xl'
                disabled={end.isPending}
                onClick={() => end.mutate(ending.id)}
              >
                {end.isPending ? 'Ending…' : 'End class'}
              </Button>
            </div>
          </DialogContent>
        </Dialog>
      )}
    </>
  );
}

import { Suspense, lazy } from 'react';
import { createBrowserRouter, Navigate, RouterProvider } from 'react-router';
import { Loader2 } from 'lucide-react';
import App from '@/App';
import PrivateRoute from './PrivateRoute';
import ErrorBoundary, { RouteErrorFallback } from '@/components/common/ErrorBoundary';

// Reload once on chunk load failure (stale CloudFront deployment)
function lazyWithRetry<Props extends object>(
  factory: () => Promise<{ default: React.ComponentType<Props> }>,
): React.LazyExoticComponent<React.ComponentType<Props>> {
  return lazy(() =>
    factory().catch(() => {
      if (!sessionStorage.getItem('chunk_reload')) {
        sessionStorage.setItem('chunk_reload', '1');
        window.location.reload();
      }
      return new Promise(() => {});
    }),
  );
}

// ---------- Lazy Imports ----------

// Public
const PublicResumeView = lazyWithRetry(() => import('@/pages/public/PublicResumeView'));
const Home = lazyWithRetry(() => import('@/pages/Home'));
const Login = lazyWithRetry(() => import('@/pages/Login'));
const Signup = lazyWithRetry(() => import('@/pages/Signup'));
const CodeEditor = lazyWithRetry(() => import('@/pages/CodeEditor'));
const NotFound = lazyWithRetry(() => import('@/pages/NotFound'));
const PendingVerification = lazyWithRetry(() => import('@/pages/PendingVerification'));
const CollegeUnderVerification = lazyWithRetry(() => import('@/pages/CollegeUnderVerification'));
const AuthCallback = lazyWithRetry(() => import('@/pages/AuthCallback'));
const SelectRole = lazyWithRetry(() => import('@/pages/SelectRole'));
const VerifyEmail = lazyWithRetry(() => import('@/pages/VerifyEmail'));
const ForgotPassword = lazyWithRetry(() => import('@/pages/ForgotPassword'));
const ForceChangePassword = lazyWithRetry(() => import('@/pages/ForceChangePassword'));

// Onboarding
const CollegeStep = lazyWithRetry(() => import('@/pages/onboarding/CollegeStep'));
const BatchStep = lazyWithRetry(() => import('@/pages/onboarding/BatchStep'));
const ProgramStep = lazyWithRetry(() => import('@/pages/onboarding/ProgramStep'));
const FacilitatorOnboarding = lazyWithRetry(
  () => import('@/pages/onboarding/FacilitatorOnboarding'),
);
const ConfirmStep = lazyWithRetry(() => import('@/pages/onboarding/ConfirmStep'));
const SuccessStep = lazyWithRetry(() => import('@/pages/onboarding/SuccessStep'));

// Student Dashboard
const StudentDashboardLayout = lazyWithRetry(
  () => import('@/layouts/StudentDashboardLayout'),
);
const StudentDashboardHome = lazyWithRetry(
  () => import('@/pages/dashboard/student/StudentDashboardHome'),
);
const MyCourses = lazyWithRetry(() => import('@/pages/dashboard/student/MyCourses'));
const LessonView = lazyWithRetry(() => import('@/pages/dashboard/student/Lesson'));
const AssignmentView = lazyWithRetry(
  () => import('@/pages/dashboard/student/AssignmentView'),
);
const CapstoneView = lazyWithRetry(
  () => import('@/pages/dashboard/student/CapstoneView'),
);
const CourseIntro = lazyWithRetry(() => import('@/pages/dashboard/student/CourseIntro'));
const CollegeAssignmentView = lazyWithRetry(
  () => import('@/pages/dashboard/student/CollegeAssignmentView'),
);
const EditorProfile = lazyWithRetry(() => import('@/pages/playground/EditorProfile'));
const Assignments = lazyWithRetry(() => import('@/pages/dashboard/student/Assignments'));
const StudentTaskWorkspace = lazyWithRetry(() => import('@/pages/dashboard/student/StudentTaskWorkspace'));
const StudentQuizPlayer = lazyWithRetry(() => import('@/pages/dashboard/student/StudentQuizPlayer'));
const BatchTasks = lazyWithRetry(() => import('@/pages/dashboard/shared/BatchTasks'));
const CreateBatchTaskPage = lazyWithRetry(() => import('@/pages/dashboard/shared/CreateBatchTaskPage'));
const BatchTaskSuccessPage = lazyWithRetry(() => import('@/pages/dashboard/shared/BatchTaskSuccessPage'));
const Assistant = lazyWithRetry(() => import('@/pages/dashboard/student/Assistant'));
const Leaderboard = lazyWithRetry(() => import('@/pages/dashboard/student/Leaderboard'));
const StudentProfile = lazyWithRetry(
  () => import('@/pages/dashboard/student/StudentProfile'),
);
const StudentSettings = lazyWithRetry(
  () => import('@/pages/dashboard/student/StudentSettings'),
);
const ResumeBuilder = lazyWithRetry(
  () => import('@/pages/dashboard/student/ResumeBuilder'),
);
const StudentAnalytics = lazyWithRetry(
  () => import('@/pages/dashboard/student/StudentAnalytics'),
);
const StudentClasses = lazyWithRetry(
  () => import('@/pages/dashboard/student/StudentClasses'),
);
const StudentAttendanceDashboard = lazyWithRetry(
  () => import('@/pages/dashboard/student/StudentAttendanceDashboard'),
);
const CourseViewLayout = lazyWithRetry(() => import('@/layouts/CourseLayout'));

// Facilitator Dashboard
const FacilitatorDashboardLayout = lazyWithRetry(
  () => import('@/layouts/FacilitatorDashboardLayout'),
);
const FacilitatorStudents = lazyWithRetry(
  () => import('@/pages/dashboard/facilitator/FacilitatorUsers'),
);
const FacilitatorEvaluations = lazyWithRetry(
  () => import('@/pages/dashboard/facilitator/FacilitatorEvaluations'),
);
const ResultsPage = lazyWithRetry(
  () => import('@/pages/dashboard/facilitator/ResultsPage'),
);
const StudentEvaluationDetails = lazyWithRetry(
  () => import('@/pages/dashboard/facilitator/StudentEvaluationDetails'),
);
const FacilitatorAnalytics = lazyWithRetry(
  () => import('@/pages/dashboard/facilitator/FacilitatorAnalytics'),
);
const FacilitatorStudentGrowth = lazyWithRetry(
  () => import('@/pages/dashboard/facilitator/FacilitatorStudentGrowth'),
);
const FacilitatorReports = lazyWithRetry(
  () => import('@/pages/dashboard/facilitator/FacilitatorReports'),
);
const FacilitatorSettings = lazyWithRetry(
  () => import('@/pages/dashboard/facilitator/FacilitatorSettings'),
);
const FacilitatorRequests = lazyWithRetry(
  () => import('@/pages/dashboard/facilitator/FacilitatorRequests'),
);
const FacilitatorCourses = lazyWithRetry(
  () => import('@/pages/dashboard/facilitator/FacilitatorCourses'),
);

// Admin Dashboard
const AdminDashboardLayout = lazyWithRetry(
  () => import('@/layouts/AdminDashboardLayout'),
);
const AdminHome = lazyWithRetry(() => import('@/pages/dashboard/admin/AdminHome'));
const AdminColleges = lazyWithRetry(
  () => import('@/pages/dashboard/admin/AdminColleges'),
);
const AdminCourses = lazyWithRetry(() => import('@/pages/dashboard/admin/AdminCourses'));
const LearningFlow = lazyWithRetry(() => import('@/pages/dashboard/admin/LearningFlow'));
const LockControl = lazyWithRetry(() => import('@/pages/dashboard/admin/LockControl'));
const Students = lazyWithRetry(() => import('@/pages/dashboard/admin/Users'));
const Analytics = lazyWithRetry(() => import('@/pages/dashboard/admin/Analytics'));
const AdminSettings = lazyWithRetry(
  () => import('@/pages/dashboard/admin/AdminSettings'),
);
const AssignmentManagement = lazyWithRetry(
  () => import('@/pages/dashboard/admin/AssignmentManagement'),
);
const CreateAssignment = lazyWithRetry(
  () => import('@/pages/dashboard/admin/CreateAssignment'),
);
const AssignmentSuccess = lazyWithRetry(
  () => import('@/pages/dashboard/admin/AssignmentSuccess'),
);
const Evaluations = lazyWithRetry(
  () => import('@/pages/dashboard/admin/Evaluations'),
);
const AdminProfile = lazyWithRetry(
  () => import('@/pages/dashboard/admin/AdminProfile'),
);
const AdminRequests = lazyWithRetry(
  () => import('@/pages/dashboard/admin/AdminRequests'),
);

// Curriculum Developer Dashboard
const CurriculumDeveloperDashboardLayout = lazyWithRetry(
  () => import('@/layouts/CurriculumDeveloperDashboardLayout'),
);

// AI Curriculum Builder (shared)
const AiCurriculumList = lazyWithRetry(
  () => import('@/pages/dashboard/shared/AiCurriculumList'),
);
const AiCurriculumBuilder = lazyWithRetry(
  () => import('@/pages/dashboard/shared/AiCurriculumBuilder'),
);
const AiCurriculumEditor = lazyWithRetry(
  () => import('@/pages/dashboard/shared/AiCurriculumEditor'),
);
const AiCurriculumReview = lazyWithRetry(
  () => import('@/pages/dashboard/shared/AiCurriculumReview'),
);
const AiCurriculumPreview = lazyWithRetry(
  () => import('@/pages/dashboard/shared/AiCurriculumPreview'),
);
const AttendanceDashboard = lazyWithRetry(
  () => import('@/pages/dashboard/shared/attendance/AttendanceDashboard'),
);
const FacilitatorClasses = lazyWithRetry(
  () => import('@/pages/dashboard/facilitator/classes/FacilitatorClasses'),
);
const ClassRecordings = lazyWithRetry(
  () => import('@/pages/dashboard/shared/attendance/ClassRecordings'),
);

// ---------- Router ----------

const router = createBrowserRouter([
  {
    path: '/',
    element: <App />,
    errorElement: <RouteErrorFallback />,
    children: [
      { index: true, element: <Home /> },
      { path: 'login', element: <Login /> },
      { path: 'signup', element: <Signup /> },
      { path: 'auth/callback', element: <AuthCallback /> },
      { path: 'auth/select-role', element: <SelectRole /> },
      { path: 'code-editor', element: <CodeEditor /> },
      { path: 'pending-verification', element: <PendingVerification /> },
      { path: 'college-under-verification', element: <CollegeUnderVerification /> },
      { path: 'verify-email', element: <VerifyEmail /> },
      { path: 'forgot-password', element: <ForgotPassword /> },
      { path: 'r/:id', element: <PublicResumeView /> },
      { path: 'resume/:id', element: <PublicResumeView /> },

      {
        element: <PrivateRoute />,
        children: [
          { path: 'force-change-password', element: <ForceChangePassword /> },
          {
            path: 'onboarding',
            children: [
              { path: 'college', element: <CollegeStep /> },
              { path: 'batch', element: <BatchStep /> },
              { path: 'program', element: <ProgramStep /> },
              { path: 'facilitator', element: <FacilitatorOnboarding /> },
              { path: 'confirm', element: <ConfirmStep /> },
              { path: 'success', element: <SuccessStep /> },
            ],
          },
        ],
      },

      {
        element: <PrivateRoute allowedRoles={['student']} />,
        children: [
          {
            path: 'dashboard/student',
            element: <StudentDashboardLayout />,
            children: [
              { index: true, element: <StudentDashboardHome /> },
              { path: 'editor-profile', element: <EditorProfile /> },
              { path: 'assignments', element: <Assignments /> },
              { path: 'assignments/:id', element: <CollegeAssignmentView /> },
              { path: 'batch-tasks/:id', element: <StudentTaskWorkspace /> },
              { path: 'quiz-session/:sessionId', element: <StudentQuizPlayer /> },
              { path: 'ai-assistant', element: <Assistant /> },
              { path: 'leaderboard', element: <Leaderboard /> },
              { path: 'profile', element: <StudentProfile /> },
              { path: 'settings', element: <StudentSettings /> },
              { path: 'analytics', element: <StudentAnalytics /> },
              { path: 'attendance', element: <StudentAttendanceDashboard /> },
              { path: 'attendance/classes', element: <StudentClasses /> },
              { path: 'attendance/recordings', element: <ClassRecordings /> },
              { path: 'resume-builder', element: <ResumeBuilder /> },
              { path: 'courses', element: <MyCourses /> },
              {
                path: 'courses/:slug',
                element: <CourseViewLayout />,
                children: [
                  { index: true, element: <CourseIntro /> },
                  {
                    path: 'lesson/:subtopicSlug',
                    element: <LessonView />,
                  },
                  {
                    path: 'exercise/:exerciseId',
                    element: <LessonView />,
                  },
                  {
                    path: 'assignment/:assignmentId',
                    element: <AssignmentView />,
                  },
                  {
                    path: 'quiz/:quizId',
                    element: <LessonView />,
                  },
                  {
                    path: 'capstone/:projectId',
                    element: <CapstoneView />,
                  },
                ],
              },
            ],
          },
        ],
      },

      {
        element: <PrivateRoute allowedRoles={['facilitator']} />,
        children: [
          {
            path: 'dashboard/facilitator',
            element: <FacilitatorDashboardLayout />,
            children: [
              { index: true, element: <AttendanceDashboard /> },
              { path: 'courses', element: <FacilitatorCourses /> },
              { path: 'students', element: <FacilitatorStudents /> },
              { path: 'attendance', element: <Navigate to='..' replace /> },
              { path: 'attendance/classes', element: <FacilitatorClasses /> },
              { path: 'attendance/recordings', element: <ClassRecordings facilitator /> },
              { path: 'assignments', element: <AssignmentManagement /> },
              { path: 'batch-tasks', element: <BatchTasks /> },
              { path: 'batch-tasks/create', element: <CreateBatchTaskPage /> },
              { path: 'batch-tasks/success/:id', element: <BatchTaskSuccessPage /> },
              { path: 'assignment-management', element: <AssignmentManagement /> },
              { path: 'create-assignment', element: <CreateAssignment /> },
              { path: 'assignment-success', element: <AssignmentSuccess /> },
              { path: 'evaluations', element: <FacilitatorEvaluations /> },
              { path: 'results/:id', element: <ResultsPage /> },
              { path: 'results/:id/student/:submissionId', element: <StudentEvaluationDetails /> },

              { path: 'analytics', element: <FacilitatorAnalytics /> },
              { path: 'student-growth', element: <FacilitatorStudentGrowth /> },
              { path: 'reports', element: <FacilitatorReports /> },
              { path: 'requests', element: <FacilitatorRequests /> },
              { path: 'settings', element: <FacilitatorSettings /> },
              { path: 'ai-curriculum', element: <AiCurriculumList /> },
              { path: 'ai-curriculum/new', element: <AiCurriculumBuilder /> },
              { path: 'ai-curriculum/:id/edit', element: <AiCurriculumEditor /> },
              { path: 'ai-curriculum/:id/preview', element: <AiCurriculumPreview /> },
              { path: 'ai-curriculum/:id/review', element: <AiCurriculumReview /> },
            ],
          },
          {
            path: 'dashboard/facilitator/courses/:slug',
            element: <CourseViewLayout />,
            children: [
              { index: true, element: <CourseIntro /> },
              {
                path: 'lesson/:subtopicSlug',
                element: <LessonView />,
              },
              {
                path: 'exercise/:exerciseId',
                element: <LessonView />,
              },
              {
                path: 'assignment/:assignmentId',
                element: <AssignmentView />,
              },
              {
                path: 'quiz/:quizId',
                element: <LessonView />,
              },
              {
                path: 'capstone/:projectId',
                element: <CapstoneView />,
              },
            ],
          },
        ],
      },

      {
        element: <PrivateRoute allowedRoles={['admin']} />,
        children: [
          {
            path: 'dashboard/admin',
            element: <AdminDashboardLayout />,
            children: [
              { index: true, element: <AdminHome /> },
              { path: 'colleges', element: <AdminColleges /> },
              { path: 'courses', element: <AdminCourses /> },
              { path: 'learning-flow', element: <LearningFlow /> },
              { path: 'lock-control', element: <LockControl /> },
              { path: 'users', element: <Students /> },
              { path: 'attendance', element: <AttendanceDashboard /> },
              { path: 'requests', element: <AdminRequests /> },
              { path: 'analytics', element: <Analytics /> },
              { path: 'settings', element: <AdminSettings /> },
              {
                path: 'assignment-management',
                element: <AssignmentManagement />,
              },
              {
                path: 'batch-tasks',
                element: <BatchTasks />,
              },
              {
                path: 'batch-tasks/create',
                element: <CreateBatchTaskPage />,
              },
              {
                path: 'batch-tasks/success/:id',
                element: <BatchTaskSuccessPage />,
              },
              {
                path: 'assignments',
                element: <AssignmentManagement />,
              },
              {
                path: 'create-assignment',
                element: <CreateAssignment />,
              },
              {
                path: 'assignment-success',
                element: <AssignmentSuccess />,
              },
              { path: 'evaluations', element: <Evaluations /> },
              { path: 'results/:id', element: <ResultsPage /> },
              { path: 'results/:id/student/:submissionId', element: <StudentEvaluationDetails /> },
              { path: 'profile', element: <AdminProfile /> },
              { path: 'ai-curriculum', element: <AiCurriculumList /> },
              { path: 'ai-curriculum/new', element: <AiCurriculumBuilder /> },
              { path: 'ai-curriculum/:id/edit', element: <AiCurriculumEditor /> },
              { path: 'ai-curriculum/:id/preview', element: <AiCurriculumPreview /> },
              { path: 'ai-curriculum/:id/review', element: <AiCurriculumReview /> },
            ],
          },
        ],
      },

      {
        element: <PrivateRoute allowedRoles={['curriculum_developer']} />,
        children: [
          {
            path: 'dashboard/curriculum-developer',
            element: <CurriculumDeveloperDashboardLayout />,
            children: [
              { index: true, element: <AiCurriculumList /> },
              { path: 'ai-curriculum', element: <AiCurriculumList /> },
              { path: 'ai-curriculum/new', element: <AiCurriculumBuilder /> },
              { path: 'ai-curriculum/:id/edit', element: <AiCurriculumEditor /> },
              { path: 'ai-curriculum/:id/preview', element: <AiCurriculumPreview /> },
              { path: 'ai-curriculum/:id/review', element: <AiCurriculumReview /> },
              { path: 'profile', element: <AdminProfile /> },
            ],
          },
        ],
      },

      { path: '*', element: <NotFound /> },
    ],
  },
]);

const PageLoader = () => (
  <div className='flex h-screen items-center justify-center'>
    <Loader2 className='h-8 w-8 animate-spin text-indigo-600' />
  </div>
);

// ---------- App Routes ----------

const AppRoutes = () => {
  return (
    <ErrorBoundary>
      <Suspense fallback={<PageLoader />}>
        <RouterProvider router={router} />
      </Suspense>
    </ErrorBoundary>
  );
};

export default AppRoutes;

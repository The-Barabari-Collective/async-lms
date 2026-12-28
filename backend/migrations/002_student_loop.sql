-- 002_student_loop.sql: Direct screenshot uploads, student completion toggle, and student re-check comments

ALTER TABLE IF EXISTS assignment_submissions
  ADD COLUMN IF NOT EXISTS screenshots JSONB NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS student_marked_completed BOOLEAN NOT NULL DEFAULT FALSE;

ALTER TABLE IF EXISTS project_submissions
  ADD COLUMN IF NOT EXISTS screenshots JSONB NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS student_marked_completed BOOLEAN NOT NULL DEFAULT FALSE;

ALTER TABLE IF EXISTS college_assignment_submissions
  ADD COLUMN IF NOT EXISTS screenshots JSONB NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS student_marked_completed BOOLEAN NOT NULL DEFAULT FALSE;

ALTER TABLE IF EXISTS batch_task_submissions
  ADD COLUMN IF NOT EXISTS student_marked_completed BOOLEAN NOT NULL DEFAULT FALSE;

ALTER TABLE IF EXISTS evaluation_results
  ADD COLUMN IF NOT EXISTS student_recheck_status TEXT,
  ADD COLUMN IF NOT EXISTS student_recheck_comment TEXT,
  ADD COLUMN IF NOT EXISTS student_recheck_at TIMESTAMPTZ;

ALTER TABLE IF EXISTS batch_task_evaluation_results
  ADD COLUMN IF NOT EXISTS student_recheck_status TEXT,
  ADD COLUMN IF NOT EXISTS student_recheck_comment TEXT,
  ADD COLUMN IF NOT EXISTS student_recheck_at TIMESTAMPTZ;

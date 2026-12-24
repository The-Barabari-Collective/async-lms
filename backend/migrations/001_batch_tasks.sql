-- 001_batch_tasks.sql
-- Dedicated Batch Tasks schema (100% isolated from Evaluation Center tables)

CREATE EXTENSION IF NOT EXISTS pgcrypto;
CREATE EXTENSION IF NOT EXISTS btree_gist;

CREATE TABLE IF NOT EXISTS schema_migrations (
  id SERIAL PRIMARY KEY,
  filename TEXT NOT NULL UNIQUE,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 1. MASTER TASK TABLE
CREATE TABLE batch_tasks (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  task_type TEXT NOT NULL CHECK (task_type IN ('assignment','project','weekly_task','hackathon','quiz')),
  participant_mode TEXT NOT NULL DEFAULT 'individual' CHECK (participant_mode IN ('individual','group')),
  evaluation_mode TEXT NOT NULL DEFAULT 'auto' CHECK (evaluation_mode IN ('auto','manual','hybrid')),
  scope_type TEXT NOT NULL DEFAULT 'subject' CHECK (scope_type IN ('subject','module')),
  subject_id UUID REFERENCES subjects(id) ON DELETE RESTRICT,
  topic_id UUID REFERENCES topics(id) ON DELETE RESTRICT,
  title TEXT NOT NULL,
  description TEXT,
  instruction_file_url TEXT,
  instruction_file_name TEXT,
  status TEXT NOT NULL DEFAULT 'draft'
    CHECK (status IN ('draft','scheduled','live','paused','closed','cancelled','archived')),
  publish_mode TEXT NOT NULL DEFAULT 'manual' CHECK (publish_mode IN ('scheduled','manual')),
  available_from TIMESTAMPTZ,
  due_at TIMESTAMPTZ,
  start_at TIMESTAMPTZ,
  end_at TIMESTAMPTZ,
  attempt_duration_minutes INT CHECK (attempt_duration_minutes IS NULL OR attempt_duration_minutes > 0),
  grace_minutes INT NOT NULL DEFAULT 0 CHECK (grace_minutes >= 0),
  evaluator_type TEXT,
  rubric JSONB,
  test_cases JSONB,
  allowed_deliverables JSONB,
  leader_only_submit BOOLEAN NOT NULL DEFAULT false,
  plagiarism_check_enabled BOOLEAN NOT NULL DEFAULT false,
  max_attempts INT NOT NULL DEFAULT 1 CHECK (max_attempts >= 1),
  quiz_config JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_by UUID REFERENCES users(id) ON DELETE SET NULL,
  is_deleted BOOLEAN NOT NULL DEFAULT false,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (scope_type <> 'module' OR topic_id IS NOT NULL),
  CHECK (end_at IS NULL OR start_at IS NULL OR end_at > start_at),
  CHECK (task_type <> 'hackathon' OR (start_at IS NOT NULL AND end_at IS NOT NULL)),
  CHECK (task_type <> 'weekly_task' OR (end_at IS NOT NULL OR attempt_duration_minutes IS NOT NULL))
);
CREATE INDEX idx_bt_type_status_created ON batch_tasks (task_type, status, created_at DESC) WHERE is_deleted = false;
CREATE INDEX idx_bt_created_by ON batch_tasks (created_by, created_at DESC) WHERE is_deleted = false;

-- 2. TARGETING (grad_year = NULL means all years; no overlapping all+specific) & PARTICIPANTS
CREATE TABLE task_college_targets (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  task_id UUID NOT NULL REFERENCES batch_tasks(id) ON DELETE CASCADE,
  college_id UUID NOT NULL REFERENCES colleges(id) ON DELETE RESTRICT,
  grad_year TEXT
);
CREATE UNIQUE INDEX uq_tct_with_grad_year
  ON task_college_targets (task_id, college_id, grad_year) WHERE grad_year IS NOT NULL;
CREATE UNIQUE INDEX uq_tct_all_grad_years
  ON task_college_targets (task_id, college_id) WHERE grad_year IS NULL;
CREATE INDEX idx_tct_lookup ON task_college_targets (college_id, grad_year, task_id);

CREATE OR REPLACE FUNCTION fn_prevent_overlapping_college_target() RETURNS TRIGGER AS $$
BEGIN
  IF NEW.grad_year IS NULL AND EXISTS (
    SELECT 1 FROM task_college_targets WHERE task_id = NEW.task_id AND college_id = NEW.college_id AND grad_year IS NOT NULL AND id <> NEW.id
  ) THEN
    RAISE EXCEPTION 'Cannot mix all-years (NULL) and specific grad_year for same college';
  END IF;
  IF NEW.grad_year IS NOT NULL AND EXISTS (
    SELECT 1 FROM task_college_targets WHERE task_id = NEW.task_id AND college_id = NEW.college_id AND grad_year IS NULL AND id <> NEW.id
  ) THEN
    RAISE EXCEPTION 'Cannot add specific grad_year when all-years (NULL) target exists';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER trg_tct_no_overlap
  BEFORE INSERT OR UPDATE ON task_college_targets FOR EACH ROW EXECUTE FUNCTION fn_prevent_overlapping_college_target();

CREATE TABLE task_participants (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  task_id UUID NOT NULL REFERENCES batch_tasks(id) ON DELETE RESTRICT,
  student_id UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  college_id UUID REFERENCES colleges(id) ON DELETE SET NULL,
  grad_year TEXT,
  eligibility_status TEXT NOT NULL DEFAULT 'eligible' CHECK (eligibility_status IN ('eligible','ineligible','withdrawn')),
  UNIQUE (student_id, task_id)
);
CREATE INDEX idx_tp_task_eligibility ON task_participants (task_id, eligibility_status);

-- 3. TIMED ATTEMPTS (Separate from Resubmission Versions)
CREATE TABLE task_attempts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  task_id UUID NOT NULL REFERENCES batch_tasks(id) ON DELETE RESTRICT,
  student_id UUID NOT NULL,
  attempt_number INT NOT NULL DEFAULT 1 CHECK (attempt_number >= 1),
  attempt_started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  attempt_ends_at TIMESTAMPTZ NOT NULL,
  status TEXT NOT NULL DEFAULT 'in_progress' CHECK (status IN ('in_progress','submitted','expired','infra_failed')),
  FOREIGN KEY (student_id, task_id) REFERENCES task_participants(student_id, task_id) ON DELETE RESTRICT,
  UNIQUE (id, task_id),
  UNIQUE (id, task_id, student_id),
  UNIQUE (task_id, student_id, attempt_number)
);
CREATE INDEX idx_ta_task_student ON task_attempts (task_id, student_id, attempt_number DESC);

-- 4. GROUPS, OVERLAP-FREE HISTORY & PROBLEM STATEMENTS
CREATE TABLE task_groups (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  task_id UUID NOT NULL REFERENCES batch_tasks(id) ON DELETE RESTRICT,
  name TEXT NOT NULL,
  leader_id UUID REFERENCES users(id) ON DELETE SET NULL,
  max_size INT NOT NULL DEFAULT 5 CHECK (max_size >= 1),
  is_frozen BOOLEAN NOT NULL DEFAULT false,
  is_archived BOOLEAN NOT NULL DEFAULT false,
  UNIQUE (id, task_id)
);
CREATE INDEX idx_tg_task ON task_groups (task_id) WHERE is_archived = false;

CREATE TABLE task_group_members (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  task_id UUID NOT NULL,
  group_id UUID NOT NULL,
  student_id UUID NOT NULL,
  role TEXT NOT NULL DEFAULT 'member',
  joined_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  left_at TIMESTAMPTZ NULL,
  CHECK (left_at IS NULL OR left_at > joined_at),
  FOREIGN KEY (group_id, task_id) REFERENCES task_groups(id, task_id) ON DELETE RESTRICT,
  FOREIGN KEY (student_id, task_id) REFERENCES task_participants(student_id, task_id) ON DELETE RESTRICT,
  EXCLUDE USING gist (
    task_id WITH =,
    student_id WITH =,
    tstzrange(joined_at, COALESCE(left_at, 'infinity'::timestamptz), '[)') WITH &&
  )
);
CREATE UNIQUE INDEX uq_active_task_group_member
  ON task_group_members (task_id, student_id) WHERE left_at IS NULL;
CREATE UNIQUE INDEX uq_active_group_student
  ON task_group_members (group_id, student_id) WHERE left_at IS NULL;
CREATE INDEX idx_tgm_group_active ON task_group_members (group_id, student_id) WHERE left_at IS NULL;

CREATE OR REPLACE FUNCTION fn_assert_group_leader_active(p_group_id UUID, p_task_id UUID) RETURNS VOID AS $$
DECLARE v_leader UUID;
BEGIN
  IF p_group_id IS NULL THEN RETURN; END IF;
  SELECT leader_id INTO v_leader FROM task_groups WHERE id = p_group_id AND task_id = p_task_id;
  IF v_leader IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM task_group_members
    WHERE group_id = p_group_id AND task_id = p_task_id AND student_id = v_leader AND left_at IS NULL
  ) THEN
    RAISE EXCEPTION 'leader_id % must be an active member of group %', v_leader, p_group_id;
  END IF;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION fn_trg_leader_on_groups() RETURNS TRIGGER AS $$
BEGIN
  PERFORM fn_assert_group_leader_active(NEW.id, NEW.task_id);
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE CONSTRAINT TRIGGER trg_validate_group_leader
  AFTER INSERT OR UPDATE OF leader_id ON task_groups
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION fn_trg_leader_on_groups();

CREATE OR REPLACE FUNCTION fn_trg_leader_on_members() RETURNS TRIGGER AS $$
BEGIN
  IF TG_OP IN ('UPDATE','DELETE') THEN
    PERFORM fn_assert_group_leader_active(OLD.group_id, OLD.task_id);
  END IF;
  IF TG_OP IN ('INSERT','UPDATE') THEN
    PERFORM fn_assert_group_leader_active(NEW.group_id, NEW.task_id);
  END IF;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;
CREATE CONSTRAINT TRIGGER trg_validate_group_leader_on_member
  AFTER INSERT OR UPDATE OR DELETE ON task_group_members
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION fn_trg_leader_on_members();

CREATE TABLE task_problem_statements (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  task_id UUID NOT NULL REFERENCES batch_tasks(id) ON DELETE RESTRICT,
  title TEXT NOT NULL,
  description TEXT,
  instruction_file_url TEXT,
  instruction_file_name TEXT,
  max_score INT NOT NULL DEFAULT 100,
  evaluator_type TEXT,
  rubric_json JSONB,
  test_cases_json JSONB,
  is_archived BOOLEAN NOT NULL DEFAULT false,
  UNIQUE (id, task_id)
);

CREATE TABLE task_group_statement_map (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  task_id UUID NOT NULL,
  group_id UUID NOT NULL,
  statement_id UUID NOT NULL,
  mapped_by UUID REFERENCES users(id) ON DELETE SET NULL,
  FOREIGN KEY (group_id, task_id) REFERENCES task_groups(id, task_id) ON DELETE RESTRICT,
  FOREIGN KEY (statement_id, task_id) REFERENCES task_problem_statements(id, task_id) ON DELETE RESTRICT,
  UNIQUE (task_id, group_id)
);

CREATE TABLE task_student_statement_map (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  task_id UUID NOT NULL,
  student_id UUID NOT NULL,
  statement_id UUID NOT NULL,
  mapped_by UUID REFERENCES users(id) ON DELETE SET NULL,
  FOREIGN KEY (student_id, task_id) REFERENCES task_participants(student_id, task_id) ON DELETE RESTRICT,
  FOREIGN KEY (statement_id, task_id) REFERENCES task_problem_statements(id, task_id) ON DELETE RESTRICT,
  UNIQUE (task_id, student_id)
);

-- 5. SUBMISSIONS + STRICTLY IMMUTABLE VERSIONS & ARTIFACTS (All ON DELETE RESTRICT)
CREATE TABLE batch_task_submissions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  task_id UUID NOT NULL REFERENCES batch_tasks(id) ON DELETE RESTRICT,
  student_id UUID NULL,
  group_id UUID NULL,
  attempt_id UUID NULL,
  statement_id UUID NULL,
  status TEXT NOT NULL DEFAULT 'not_started'
    CHECK (status IN ('not_started','draft','submitted','under_evaluation','evaluated','result_published','late_submitted','returned_for_revision','resubmitted','evaluation_failed')),
  current_version_id UUID NULL,
  final_version_id UUID NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK ((student_id IS NOT NULL AND group_id IS NULL) OR (student_id IS NULL AND group_id IS NOT NULL)),
  CHECK (group_id IS NULL OR attempt_id IS NULL),
  UNIQUE (id, task_id),
  FOREIGN KEY (student_id, task_id) REFERENCES task_participants(student_id, task_id) ON DELETE RESTRICT,
  FOREIGN KEY (group_id, task_id) REFERENCES task_groups(id, task_id) ON DELETE RESTRICT,
  FOREIGN KEY (attempt_id, task_id, student_id) REFERENCES task_attempts(id, task_id, student_id) ON DELETE RESTRICT,
  FOREIGN KEY (statement_id, task_id) REFERENCES task_problem_statements(id, task_id) ON DELETE RESTRICT
);
CREATE UNIQUE INDEX uq_individual_submission_no_attempt
  ON batch_task_submissions (task_id, student_id) WHERE group_id IS NULL AND attempt_id IS NULL;
CREATE UNIQUE INDEX uq_individual_submission_per_attempt
  ON batch_task_submissions (task_id, student_id, attempt_id) WHERE group_id IS NULL AND attempt_id IS NOT NULL;
CREATE UNIQUE INDEX uq_group_submission
  ON batch_task_submissions (task_id, group_id) WHERE group_id IS NOT NULL;
CREATE INDEX idx_bts_task_status ON batch_task_submissions (task_id, status, updated_at DESC);

CREATE TABLE submission_versions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  submission_id UUID NOT NULL,
  task_id UUID NOT NULL,
  version_number INT NOT NULL CHECK (version_number >= 1),
  submitted_by UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  submitted_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  submission_payload JSONB NOT NULL,
  content_hash TEXT NOT NULL,
  team_roster_snapshot JSONB NULL,
  is_late BOOLEAN NOT NULL DEFAULT false,
  idempotency_key TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  FOREIGN KEY (submission_id, task_id) REFERENCES batch_task_submissions(id, task_id) ON DELETE RESTRICT,
  UNIQUE (id, task_id),
  UNIQUE (id, submission_id),
  UNIQUE (id, submission_id, task_id),
  UNIQUE (submission_id, version_number)
);
CREATE UNIQUE INDEX uq_sv_idempotency
  ON submission_versions (submission_id, idempotency_key) WHERE idempotency_key IS NOT NULL;
CREATE INDEX idx_sv_sub_ver ON submission_versions (submission_id, version_number DESC);

ALTER TABLE batch_task_submissions
  ADD CONSTRAINT fk_bts_current_version FOREIGN KEY (current_version_id, id)
  REFERENCES submission_versions(id, submission_id) DEFERRABLE INITIALLY DEFERRED;
ALTER TABLE batch_task_submissions
  ADD CONSTRAINT fk_bts_final_version FOREIGN KEY (final_version_id, id)
  REFERENCES submission_versions(id, submission_id) DEFERRABLE INITIALLY DEFERRED;

CREATE TABLE submission_artifacts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  version_id UUID NOT NULL REFERENCES submission_versions(id) ON DELETE RESTRICT,
  artifact_type TEXT NOT NULL CHECK (artifact_type IN ('github','deployed_url','zip','docs','video','pitch','screenshot','url')),
  url TEXT,
  file_key TEXT,
  mime_type TEXT,
  file_size_bytes BIGINT CHECK (file_size_bytes IS NULL OR file_size_bytes <= 104857600),
  checksum_sha256 TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX idx_sa_version ON submission_artifacts (version_id);

CREATE TABLE submission_artifact_validations (
  artifact_id UUID PRIMARY KEY REFERENCES submission_artifacts(id) ON DELETE RESTRICT,
  validation_status TEXT NOT NULL DEFAULT 'pending' CHECK (validation_status IN ('pending','valid','blocked','failed')),
  details JSONB,
  checked_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE OR REPLACE FUNCTION fn_block_immutable_mutation() RETURNS TRIGGER AS $$
BEGIN
  RAISE EXCEPTION 'Submitted versions and artifacts are immutable';
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER trg_immutable_submission_versions
  BEFORE UPDATE OR DELETE ON submission_versions FOR EACH ROW EXECUTE FUNCTION fn_block_immutable_mutation();
CREATE TRIGGER trg_immutable_submission_artifacts
  BEFORE UPDATE OR DELETE ON submission_artifacts FOR EACH ROW EXECUTE FUNCTION fn_block_immutable_mutation();

-- 6. CLASSROOM QUIZ SESSIONS (Same-Task Source Question & Participant Integrity)
CREATE TABLE task_quiz_questions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  task_id UUID NOT NULL REFERENCES batch_tasks(id) ON DELETE RESTRICT,
  question_text TEXT NOT NULL,
  options_json JSONB NOT NULL,
  correct_option_id TEXT NOT NULL,
  marks NUMERIC NOT NULL DEFAULT 1 CHECK (marks > 0),
  order_index INT NOT NULL DEFAULT 0,
  UNIQUE (id, task_id)
);

CREATE TABLE task_quiz_sessions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  task_id UUID NOT NULL REFERENCES batch_tasks(id) ON DELETE RESTRICT,
  college_id UUID NOT NULL REFERENCES colleges(id) ON DELETE RESTRICT,
  grad_year TEXT,
  section_label TEXT,
  started_at TIMESTAMPTZ,
  ends_at TIMESTAMPTZ,
  status TEXT NOT NULL DEFAULT 'scheduled' CHECK (status IN ('scheduled','live','closed','cancelled')),
  UNIQUE (id, task_id)
);

CREATE TABLE task_quiz_session_questions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  session_id UUID NOT NULL,
  task_id UUID NOT NULL,
  question_id UUID NOT NULL,
  question_snapshot_json JSONB NOT NULL,
  marks NUMERIC NOT NULL CHECK (marks > 0),
  order_index INT NOT NULL,
  FOREIGN KEY (session_id, task_id) REFERENCES task_quiz_sessions(id, task_id) ON DELETE RESTRICT,
  FOREIGN KEY (question_id, task_id) REFERENCES task_quiz_questions(id, task_id) ON DELETE RESTRICT,
  UNIQUE (session_id, question_id)
);

CREATE TABLE task_quiz_session_answer_keys (
  session_id UUID PRIMARY KEY REFERENCES task_quiz_sessions(id) ON DELETE RESTRICT,
  answer_key_json JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE task_quiz_session_participants (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  session_id UUID NOT NULL,
  task_id UUID NOT NULL,
  student_id UUID NOT NULL,
  eligibility_status TEXT NOT NULL DEFAULT 'eligible',
  join_status TEXT NOT NULL DEFAULT 'not_joined',
  joined_at TIMESTAMPTZ,
  attempt_status TEXT NOT NULL DEFAULT 'not_started',
  FOREIGN KEY (session_id, task_id) REFERENCES task_quiz_sessions(id, task_id) ON DELETE RESTRICT,
  FOREIGN KEY (student_id, task_id) REFERENCES task_participants(student_id, task_id) ON DELETE RESTRICT,
  UNIQUE (session_id, student_id)
);

CREATE TABLE task_quiz_attempts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  session_id UUID NOT NULL,
  student_id UUID NOT NULL,
  question_order_json JSONB NOT NULL,
  option_orders_json JSONB NOT NULL,
  started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  ends_at TIMESTAMPTZ NOT NULL,
  submitted_at TIMESTAMPTZ,
  score NUMERIC CHECK (score IS NULL OR score >= 0),
  status TEXT NOT NULL DEFAULT 'in_progress' CHECK (status IN ('in_progress','submitted','auto_submitted')),
  FOREIGN KEY (session_id, student_id) REFERENCES task_quiz_session_participants(session_id, student_id) ON DELETE RESTRICT,
  UNIQUE (id, session_id),
  UNIQUE (session_id, student_id)
);

CREATE TABLE task_quiz_attempt_answers (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  attempt_id UUID NOT NULL,
  session_id UUID NOT NULL,
  question_id UUID NOT NULL,
  selected_option_id TEXT,
  is_correct BOOLEAN,
  marks_awarded NUMERIC,
  saved_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  FOREIGN KEY (attempt_id, session_id) REFERENCES task_quiz_attempts(id, session_id) ON DELETE RESTRICT,
  FOREIGN KEY (session_id, question_id) REFERENCES task_quiz_session_questions(session_id, question_id) ON DELETE RESTRICT,
  UNIQUE (attempt_id, question_id)
);

-- 7. 4-LAYER EVALUATIONS, SAME-TASK RUNS, JUDGE REVIEWS & CANONICAL RESULTS
CREATE TABLE batch_task_evaluations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  task_id UUID NOT NULL REFERENCES batch_tasks(id) ON DELETE RESTRICT,
  run_number INT NOT NULL DEFAULT 1,
  evaluation_mode TEXT NOT NULL,
  evaluator_type TEXT,
  evaluator_config_version TEXT,
  rubric_version INT NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'running',
  created_by UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (id, task_id)
);

CREATE TABLE batch_task_evaluation_runs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  evaluation_id UUID NOT NULL,
  task_id UUID NOT NULL,
  submission_version_id UUID NOT NULL,
  job_id TEXT NOT NULL UNIQUE,
  attempt_number INT NOT NULL DEFAULT 1,
  status TEXT NOT NULL CHECK (status IN ('pending','evaluating','completed','failed')),
  raw_score NUMERIC CHECK (raw_score IS NULL OR (raw_score >= 0 AND raw_score <= 100)),
  feedback JSONB,
  failure_reason TEXT,
  started_at TIMESTAMPTZ,
  finished_at TIMESTAMPTZ,
  FOREIGN KEY (evaluation_id, task_id) REFERENCES batch_task_evaluations(id, task_id) ON DELETE RESTRICT,
  FOREIGN KEY (submission_version_id, task_id) REFERENCES submission_versions(id, task_id) ON DELETE RESTRICT,
  UNIQUE (id, submission_version_id, task_id)
);
CREATE INDEX idx_bter_eval_ver ON batch_task_evaluation_runs (evaluation_id, submission_version_id);

CREATE TABLE task_judges (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  task_id UUID NOT NULL REFERENCES batch_tasks(id) ON DELETE RESTRICT,
  judge_id UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  UNIQUE (judge_id, task_id)
);

CREATE TABLE task_judge_evaluations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  task_id UUID NOT NULL,
  submission_version_id UUID NOT NULL,
  judge_id UUID NOT NULL,
  rubric_scores JSONB NOT NULL,
  total_score NUMERIC NOT NULL CHECK (total_score >= 0 AND total_score <= 100),
  comments TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  FOREIGN KEY (judge_id, task_id) REFERENCES task_judges(judge_id, task_id) ON DELETE RESTRICT,
  FOREIGN KEY (submission_version_id, task_id) REFERENCES submission_versions(id, task_id) ON DELETE RESTRICT,
  UNIQUE (submission_version_id, judge_id)
);

CREATE TABLE batch_task_evaluation_results (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  task_id UUID NOT NULL,
  submission_id UUID NOT NULL,
  submission_version_id UUID NOT NULL UNIQUE,
  latest_run_id UUID NULL,
  auto_score NUMERIC CHECK (auto_score IS NULL OR (auto_score >= 0 AND auto_score <= 100)),
  judge_score NUMERIC CHECK (judge_score IS NULL OR (judge_score >= 0 AND judge_score <= 100)),
  final_score NUMERIC CHECK (final_score IS NULL OR (final_score >= 0 AND final_score <= 100)),
  aggregation_weights JSONB,
  feedback JSONB,
  failure_reason TEXT,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending','queued','evaluating','needs_manual_review','completed','published','failed')),
  is_published BOOLEAN NOT NULL DEFAULT false,
  published_at TIMESTAMPTZ NULL,
  published_by UUID REFERENCES users(id) ON DELETE SET NULL,
  published_snapshot JSONB NULL,
  reviewed_by UUID REFERENCES users(id) ON DELETE SET NULL,
  reviewed_at TIMESTAMPTZ NULL,
  FOREIGN KEY (submission_id, task_id) REFERENCES batch_task_submissions(id, task_id) ON DELETE RESTRICT,
  FOREIGN KEY (submission_version_id, submission_id, task_id) REFERENCES submission_versions(id, submission_id, task_id) ON DELETE RESTRICT,
  FOREIGN KEY (latest_run_id, submission_version_id, task_id) REFERENCES batch_task_evaluation_runs(id, submission_version_id, task_id) ON DELETE RESTRICT
);
CREATE INDEX idx_bter_task_pub ON batch_task_evaluation_results (task_id, is_published, status);

-- 8. TRANSACTIONAL OUTBOX (Claim/Lease + next_retry_at) & AUDIT LOG
CREATE TABLE task_outbox_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  task_id UUID NOT NULL REFERENCES batch_tasks(id) ON DELETE RESTRICT,
  event_key TEXT NOT NULL UNIQUE,
  event_type TEXT NOT NULL,
  run_at TIMESTAMPTZ NOT NULL,
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','processing','dispatched','failed','dead_letter')),
  attempts INT NOT NULL DEFAULT 0,
  max_attempts INT NOT NULL DEFAULT 5,
  next_retry_at TIMESTAMPTZ,
  claimed_at TIMESTAMPTZ,
  lease_expires_at TIMESTAMPTZ,
  last_error TEXT,
  dispatched_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX idx_outbox_poll ON task_outbox_events (status, COALESCE(next_retry_at, run_at));

CREATE TABLE task_status_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  entity_type TEXT NOT NULL,
  entity_id UUID NOT NULL,
  from_status TEXT,
  to_status TEXT NOT NULL,
  actor_id UUID REFERENCES users(id) ON DELETE SET NULL,
  reason TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX idx_tse_entity ON task_status_events (entity_type, entity_id, created_at DESC);

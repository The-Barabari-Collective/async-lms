-- 003_facilitator_review_queue.sql: Integrity decision & lead-facilitator escalation columns

ALTER TABLE IF EXISTS evaluation_results
  ADD COLUMN IF NOT EXISTS integrity_decision TEXT,
  ADD COLUMN IF NOT EXISTS integrity_reason TEXT,
  ADD COLUMN IF NOT EXISTS escalated_to_lead BOOLEAN NOT NULL DEFAULT FALSE;

ALTER TABLE IF EXISTS batch_task_evaluation_results
  ADD COLUMN IF NOT EXISTS integrity_decision TEXT,
  ADD COLUMN IF NOT EXISTS integrity_reason TEXT,
  ADD COLUMN IF NOT EXISTS escalated_to_lead BOOLEAN NOT NULL DEFAULT FALSE;

function triggerExists(table, name) {
  return `EXISTS (
    SELECT 1 FROM pg_trigger
    WHERE tgrelid = '${table}'::regclass AND tgname = '${name}' AND NOT tgisinternal
  )`;
}

function installTrigger(table, name, definition) {
  return `
DO $install_trigger$
BEGIN
  IF NOT ${triggerExists(table, name)} THEN
    ${definition};
  END IF;
END;
$install_trigger$;
`;
}

const snapshotRecordingAudience = `
ALTER TABLE classes ADD COLUMN IF NOT EXISTS target_college_ids UUID[];
ALTER TABLE classes ADD COLUMN IF NOT EXISTS recording_college_ids UUID[];
ALTER TABLE classes ADD COLUMN IF NOT EXISTS recording_legacy_audience JSONB;
CREATE OR REPLACE FUNCTION snapshot_recording_colleges() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF (NEW.target_all_colleges, NEW.target_batch, NEW.subject_id, NEW.facilitator_id)
       IS NOT DISTINCT FROM
       (OLD.target_all_colleges, OLD.target_batch, OLD.subject_id, OLD.facilitator_id)
       OR OLD.actual_end_at IS NOT NULL THEN
      RETURN NEW;
    END IF;
  END IF;
  IF NEW.target_all_colleges THEN
    NEW.recording_college_ids := ARRAY(
      SELECT college.id FROM colleges college
       WHERE NOT college.is_deleted AND college.deleted_at IS NULL
         AND (EXISTS (
           SELECT 1 FROM facilitator_colleges fc WHERE fc.facilitator_id = NEW.facilitator_id
             AND fc.college_id = college.id AND NOT fc.is_deleted
         ) OR EXISTS (
           SELECT 1 FROM users u JOIN roles r ON r.id = u.role_id
            WHERE u.id = NEW.facilitator_id AND r.role_key = 'ADMIN'
         ))
    );
  ELSE
    NEW.recording_college_ids := NULL;
  END IF;
  RETURN NEW;
END; $$;
${installTrigger('classes', 'snapshot_recording_colleges', `
CREATE TRIGGER snapshot_recording_colleges
  BEFORE INSERT OR UPDATE OF target_all_colleges, target_batch, subject_id, facilitator_id ON classes
  FOR EACH ROW EXECUTE FUNCTION snapshot_recording_colleges()`)}
-- The original roster is the available evidence of a historical audience.
UPDATE classes c SET recording_college_ids = ARRAY(
  SELECT DISTINCT sp.college_id FROM class_students cs
    JOIN student_profiles sp ON sp.user_id = cs.student_id
   WHERE cs.class_id = c.id AND cs.roster_status = 'eligible' AND sp.college_id IS NOT NULL
) WHERE c.target_all_colleges AND c.recording_college_ids IS NULL;
UPDATE classes c SET recording_legacy_audience = COALESCE((
  SELECT jsonb_agg(DISTINCT jsonb_build_object('college', sp.college_id, 'batch',
    COALESCE(NULLIF(BTRIM(sp.expected_graduation_year::text), ''), sp.year::text)))
  FROM class_students cs JOIN student_profiles sp ON sp.user_id = cs.student_id
  WHERE cs.class_id = c.id AND cs.roster_status = 'eligible' AND sp.college_id IS NOT NULL
    AND COALESCE(NULLIF(BTRIM(sp.expected_graduation_year::text), ''), sp.year::text) IS NOT NULL
), '[]'::jsonb)
WHERE c.recording_legacy_audience IS NULL
  AND (c.target_batch IS NULL OR (NOT c.target_all_colleges AND c.target_college_id IS NULL AND COALESCE(cardinality(c.target_college_ids), 0) = 0));
`;

const queueAffectedRecordings = `
  UPDATE class_recordings r SET drive_access_check_at = NOW()
    FROM classes c
   WHERE c.id = r.class_id AND c.actual_end_at IS NOT NULL AND r.drive_access_check_at > NOW()
     AND (r.available OR EXISTS (
       SELECT 1 FROM class_recording_permissions p WHERE p.recording_id = r.id
     ))
`;

function installRecordingAccessBatch(table, column, classColumn, events) {
  const fn = `queue_recording_access_${table}`;
  const legacyTrigger = 'queue_recording_access';
  const transitionTables = {
    INSERT: 'NEW TABLE AS changed_rows',
    DELETE: 'OLD TABLE AS changed_rows',
    UPDATE: 'OLD TABLE AS old_rows NEW TABLE AS new_rows',
  };
  return `
CREATE OR REPLACE FUNCTION ${fn}() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  changed_ids UUID[];
BEGIN
  ${events.includes('UPDATE') ? `IF TG_OP = 'UPDATE' THEN
    changed_ids := ARRAY(SELECT ${column} FROM old_rows UNION SELECT ${column} FROM new_rows);
  ELSE` : ''}
  changed_ids := ARRAY(SELECT DISTINCT ${column} FROM changed_rows);
  ${events.includes('UPDATE') ? 'END IF;' : ''}

  IF cardinality(changed_ids) > 0 THEN
    ${queueAffectedRecordings}
      AND c.${classColumn} = ANY(changed_ids);
  END IF;
  RETURN NULL;
END; $$;

DO $replace_legacy_trigger$
BEGIN
  IF ${triggerExists(table, legacyTrigger)} THEN
    DROP TRIGGER ${legacyTrigger} ON ${table};
  END IF;
END;
$replace_legacy_trigger$;

${events.map((event) => {
  const name = `queue_recording_access_${event.toLowerCase()}`;
  return installTrigger(table, name, `
    CREATE TRIGGER ${name} AFTER ${event} ON ${table}
      REFERENCING ${transitionTables[event]}
      FOR EACH STATEMENT EXECUTE FUNCTION ${fn}()`);
}).join('')}
`;
}

const queueRecordingAccessChanges = `
CREATE OR REPLACE FUNCTION queue_recording_access_change() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  changed_class UUID;
  changed_user UUID;
BEGIN
  CASE TG_TABLE_NAME
    WHEN 'classes' THEN changed_class := NEW.id;
    WHEN 'student_profiles' THEN changed_user := COALESCE(NEW.user_id, OLD.user_id);
    WHEN 'student_google_identities' THEN changed_user := COALESCE(NEW.student_id, OLD.student_id);
    WHEN 'facilitator_google_identities' THEN
      changed_user := COALESCE(NEW.facilitator_id, OLD.facilitator_id);
    WHEN 'users' THEN changed_user := NEW.id;
    ELSE NULL;
  END CASE;

  ${queueAffectedRecordings}
     AND (c.id = changed_class OR
       (changed_user IS NOT NULL AND (
         c.facilitator_id = changed_user OR EXISTS (
           SELECT 1 FROM user_subjects us
            WHERE us.user_id = changed_user AND us.subject_id = c.subject_id
         ) OR EXISTS (
           SELECT 1 FROM class_students cs
            WHERE cs.class_id = c.id AND cs.student_id = changed_user
         )
       )) OR TG_TABLE_NAME = 'colleges');
  RETURN NULL;
END; $$;
${installRecordingAccessBatch('user_subjects', 'subject_id', 'subject_id', ['INSERT', 'DELETE'])}
${installRecordingAccessBatch('class_students', 'class_id', 'id', ['INSERT', 'UPDATE', 'DELETE'])}
${installTrigger('classes', 'queue_recording_access', `
CREATE TRIGGER queue_recording_access
  AFTER UPDATE OF status, subject_id, facilitator_id, target_college_id, target_batch, target_all_colleges ON classes
  FOR EACH ROW WHEN ((OLD.status = 'cancelled') IS DISTINCT FROM (NEW.status = 'cancelled')
    OR (OLD.subject_id, OLD.facilitator_id, OLD.target_college_id, OLD.target_batch, OLD.target_all_colleges)
    IS DISTINCT FROM
    (NEW.subject_id, NEW.facilitator_id, NEW.target_college_id, NEW.target_batch, NEW.target_all_colleges))
  EXECUTE FUNCTION queue_recording_access_change()`)}
${installTrigger('student_profiles', 'queue_recording_access', `
CREATE TRIGGER queue_recording_access
  AFTER INSERT OR DELETE OR UPDATE OF college_id, expected_graduation_year, year ON student_profiles
  FOR EACH ROW EXECUTE FUNCTION queue_recording_access_change()`)}
${installTrigger('student_google_identities', 'queue_recording_access', `
CREATE TRIGGER queue_recording_access AFTER INSERT OR UPDATE OR DELETE ON student_google_identities
  FOR EACH ROW EXECUTE FUNCTION queue_recording_access_change()`)}
${installTrigger('facilitator_google_identities', 'queue_recording_access', `
CREATE TRIGGER queue_recording_access AFTER INSERT OR UPDATE OR DELETE ON facilitator_google_identities
  FOR EACH ROW EXECUTE FUNCTION queue_recording_access_change()`)}
${installTrigger('users', 'queue_recording_access', `
CREATE TRIGGER queue_recording_access AFTER UPDATE OF deleted_at, role_id, email ON users
  FOR EACH ROW WHEN ((OLD.deleted_at, OLD.role_id, OLD.email)
    IS DISTINCT FROM (NEW.deleted_at, NEW.role_id, NEW.email))
  EXECUTE FUNCTION queue_recording_access_change()`)}
${installTrigger('colleges', 'queue_recording_access', `
CREATE TRIGGER queue_recording_access AFTER UPDATE OF deleted_at, is_deleted ON colleges
  FOR EACH ROW WHEN ((OLD.deleted_at, OLD.is_deleted) IS DISTINCT FROM (NEW.deleted_at, NEW.is_deleted))
  EXECUTE FUNCTION queue_recording_access_change()`)}
`;

module.exports = { snapshotRecordingAudience, queueRecordingAccessChanges };

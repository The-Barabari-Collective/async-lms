// Callers alias the class as c and may pass a bound student ID.
function recordingStudents(studentId) {
  const useCurrentAudience = `c.actual_end_at IS NOT NULL AND c.target_batch IS NOT NULL
    AND (c.target_all_colleges OR c.target_college_id IS NOT NULL OR COALESCE(cardinality(c.target_college_ids), 0) > 0)`;
  return `
      SELECT cs.student_id FROM class_students cs
       WHERE NOT (${useCurrentAudience}) AND cs.class_id = c.id AND cs.roster_status = 'eligible'
         ${studentId ? `AND cs.student_id = ${studentId}` : ''}
         AND (c.actual_end_at IS NULL OR EXISTS (
           SELECT 1 FROM user_subjects enrollment
            WHERE enrollment.user_id = cs.student_id AND enrollment.subject_id = c.subject_id
         ))
      UNION ALL
      SELECT DISTINCT enrollment.user_id AS student_id FROM user_subjects enrollment
      JOIN student_profiles profile ON profile.user_id = enrollment.user_id
      JOIN colleges college ON college.id = profile.college_id
       WHERE ${useCurrentAudience} AND enrollment.subject_id = c.subject_id
         ${studentId ? `AND enrollment.user_id = ${studentId}` : ''}
         AND college.is_deleted = false AND college.deleted_at IS NULL
         AND (c.target_batch = 'all' OR c.target_batch =
           COALESCE(NULLIF(BTRIM(profile.expected_graduation_year::text), ''), profile.year::text))
         AND (CASE WHEN c.target_all_colleges THEN college.id = ANY(c.recording_college_ids)
                   WHEN COALESCE(cardinality(c.target_college_ids), 0) > 0 THEN college.id = ANY(c.target_college_ids)
                   ELSE college.id = c.target_college_id END)
         AND NOT EXISTS (
           SELECT 1 FROM class_students cs
            WHERE cs.class_id = c.id AND cs.student_id = enrollment.user_id AND cs.roster_status = 'removed'
         )
      UNION ALL
      SELECT DISTINCT enrollment.user_id AS student_id
        FROM user_subjects enrollment
        JOIN student_profiles profile ON profile.user_id = enrollment.user_id
        JOIN colleges college ON college.id = profile.college_id
       WHERE c.actual_end_at IS NOT NULL AND NOT (${useCurrentAudience})
         AND enrollment.subject_id = c.subject_id
         ${studentId ? `AND enrollment.user_id = ${studentId}` : ''}
         AND college.is_deleted = false AND college.deleted_at IS NULL
         AND c.recording_legacy_audience @> jsonb_build_array(jsonb_build_object(
           'college', college.id,
           'batch', COALESCE(NULLIF(BTRIM(profile.expected_graduation_year::text), ''), profile.year::text)
         ))
         AND NOT EXISTS (
           SELECT 1 FROM class_students cs
            WHERE cs.class_id = c.id AND cs.student_id = enrollment.user_id
         )
  `;
}

module.exports = { recordingStudents };

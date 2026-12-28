const serverError = require('../utils/serverError');
const pool = require('../config/pg');
const { logAction } = require('../utils/auditLogger');
const { notifyCollege } = require('../services/notificationService');
const { markActionToday } = require('../services/presenceService');
const {
  S3Client,
  PutObjectCommand,
  GetObjectCommand,
} = require('@aws-sdk/client-s3');
const { getSignedUrl } = require('@aws-sdk/s3-request-presigner');
const { withS3Prefix } = require('../utils/s3');
const { probeUrlAccess } = require('../utils/urlPermissionGuard');
const path = require('path');
const fs = require('fs');
const { promisify } = require('util');
const writeFileAsync = promisify(fs.writeFile);
const mkdirAsync = promisify(fs.mkdir);

// ─── S3 singleton (reused across requests) ───────────────────────────────────
const s3 = new S3Client({
  region: process.env.AWS_REGION,
  credentials: {
    accessKeyId: process.env.AWS_ACCESS_KEY_ID,
    secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY,
  },
});

const s3Configured = () =>
  !!(
    process.env.AWS_S3_BUCKET &&
    process.env.AWS_REGION &&
    process.env.AWS_ACCESS_KEY_ID &&
    process.env.AWS_SECRET_ACCESS_KEY
  );

// Converts a raw S3 URL to a 1-hour presigned URL; returns original if not S3
async function presignS3Url(url) {
  if (!url || !url.includes('.amazonaws.com/')) return url;
  try {
    const { hostname, pathname } = new URL(url);
    const bucket = hostname.split('.')[0];
    const key = decodeURIComponent(pathname.slice(1)); // strip leading /
    const cmd = new GetObjectCommand({ Bucket: bucket, Key: key });
    return await getSignedUrl(s3, cmd, { expiresIn: 3600 });
  } catch {
    return url;
  }
}

async function presignRow(row) {
  if (!row) return row;
  const copy = { ...row };
  if (copy.instruction_file_url)
    copy.instruction_file_url = await presignS3Url(copy.instruction_file_url);
  if (copy.submission_file_url)
    copy.submission_file_url = await presignS3Url(copy.submission_file_url);
  return copy;
}

// ─── Shared file upload helper (S3 → local fallback) ─────────────────────────
// s3KeyPrefix  : e.g. 'assignment-instructions'
// localSubPath : subfolder under public/uploads, e.g. '' or 'submissions'
async function storeFile(file, { s3KeyPrefix, localSubPath }) {
  const safeName = file.originalname
    .replace(/\s+/g, '-')
    .replace(/[^a-zA-Z0-9._-]/g, '');
  const filename = `${Date.now()}-${safeName}`;

  if (s3Configured()) {
    try {
      const key = withS3Prefix(`${s3KeyPrefix}/${filename}`);
      await s3.send(
        new PutObjectCommand({
          Bucket: process.env.AWS_S3_BUCKET,
          Key: key,
          Body: file.buffer,
          ContentType: file.mimetype,
        }),
      );
      const url = `https://${process.env.AWS_S3_BUCKET}.s3.${process.env.AWS_REGION}.amazonaws.com/${key}`;
      console.log('S3 upload success:', url);
      return { url, name: file.originalname };
    } catch (s3Error) {
      console.error('S3 upload failed, using local fallback:', s3Error);
    }
  } else {
    console.log('S3 not configured, using local storage fallback');
  }

  // Local fallback
  const uploadDir = localSubPath
    ? path.join(__dirname, '..', 'public', 'uploads', localSubPath)
    : path.join(__dirname, '..', 'public', 'uploads');
  await mkdirAsync(uploadDir, { recursive: true });
  await writeFileAsync(path.join(uploadDir, filename), file.buffer);
  const base =
    process.env.BACKEND_URL || `http://localhost:${process.env.PORT || 3001}`;
  const urlPath = localSubPath
    ? `uploads/${localSubPath}/${filename}`
    : `uploads/${filename}`;
  const url = `${base}/${urlPath}`;
  console.log('Local upload success:', url);
  return { url, name: file.originalname };
}

// ─── Get Dynamic Courses for Assignment Creation ─────────────────────────────
// GET /api/v1/college-assignments/courses
exports.getCoursesForAssignment = async (req, res) => {
  try {
    const role = req.user.role;
    let query = '';
    let params = [];

    if (role === 'admin') {
      // Admin sees all subjects
      query = `
        SELECT id as value, name as label, slug
        FROM subjects
        WHERE is_published = true AND is_deleted = false
        ORDER BY name ASC
      `;
    } else {
      // Facilitator sees only their assigned subjects
      const subjectIds = req.user.subject_ids || [];
      if (subjectIds.length === 0) {
        return res.json({ success: true, data: [] });
      }
      query = `
        SELECT id as value, name as label, slug
        FROM subjects
        WHERE id = ANY($1::uuid[]) AND is_published = true AND is_deleted = false
        ORDER BY name ASC
      `;
      params = [subjectIds];
    }

    const result = await pool.query(query, params);
    res.json({ success: true, data: result.rows });
  } catch (error) {
    console.error('getCoursesForAssignment error:', error);
    serverError(res, error);
  }
};

// GET /api/v1/college-assignments/courses/:courseId/topics
exports.getTopicsForCourse = async (req, res) => {
  try {
    const { courseId } = req.params;
    const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(courseId);
    let query, params;
    if (isUuid) {
      query = `
        SELECT id as value, title as label
        FROM topics
        WHERE subject_id = $1 AND is_deleted = false
        ORDER BY order_index ASC
      `;
      params = [courseId];
    } else {
      query = `
        SELECT t.id as value, t.title as label
        FROM topics t
        JOIN subjects s ON s.id = t.subject_id
        WHERE (s.name ILIKE $1 OR s.slug ILIKE $1) AND t.is_deleted = false
        ORDER BY t.order_index ASC
      `;
      params = [courseId];
    }
    const result = await pool.query(query, params);
    res.json({ success: true, data: result.rows });
  } catch (error) {
    console.error('getTopicsForCourse error:', error);
    serverError(res, error);
  }
};

// ─── Upload Instruction Document ─────────────────────────────────────────────

// POST /api/v1/college-assignments/upload-instruction
exports.uploadInstructionDoc = async (req, res) => {
  try {
    if (!req.file) {
      return res
        .status(400)
        .json({ success: false, message: 'No file uploaded' });
    }

    const { url, name } = await storeFile(req.file, {
      s3KeyPrefix: 'assignment-instructions',
      localSubPath: '',
    });

    logAction({
      req,
      action: 'CREATE',
      entityType: 'assignment_instruction_doc',
      entityId: null,
      details: { url, name },
    });
    res.json({ success: true, url, filename: name });
  } catch (error) {
    console.error('uploadInstructionDoc error:', error);
    serverError(res, error);
  }
};

// ─── Student ─────────────────────────────────────────────────────────────────

// GET /api/v1/college-assignments
// Returns assignments for the student's own college (college_id comes from JWT).
exports.getMyCollegeAssignments = async (req, res) => {
  const college_id = req.user.college_id;

  if (!college_id) {
    return res
      .status(400)
      .json({ success: false, message: 'No college linked to your account' });
  }

  try {
    const { rows } = await pool.query(
      `SELECT ca.id, ca.title, ca.description, ca.due_date, ca.created_at,
              COALESCE(s.name, ca.course) AS course,
              ca.course AS raw_course,
              ca.instruction_file_url, ca.instruction_file_name,
              ca.test_cases, ca.rubric, ca.evaluator_type, ca.assignment_description,
              ca.allowed_submission_types,
              u.full_name AS created_by_name,
              cas.submission_type, cas.submission_link, cas.submission_file_url, cas.submission_file_name, cas.submitted_at, cas.updated_at
       FROM college_assignments ca
       LEFT JOIN subjects s ON (s.id::text = ca.course OR s.slug = ca.course OR s.name = ca.course)
       LEFT JOIN users u ON u.id = ca.created_by
       LEFT JOIN college_assignment_submissions cas ON cas.assignment_id = ca.id AND cas.student_id = $2
       WHERE ca.college_id = $1 AND ca.is_deleted = false
       ORDER BY ca.due_date ASC NULLS LAST, ca.created_at DESC`,
      [college_id, req.user.id],
    );
    const data = await Promise.all(rows.map(presignRow));
    res.json({ success: true, data });
  } catch (error) {
    console.error('getMyCollegeAssignments:', error);
    serverError(res, error);
  }
};

// ─── Admin / Facilitator ──────────────────────────────────────────────────────

// GET /api/v1/college-assignments/manage
// Admin → all assignments across all colleges.
// Facilitator → only assignments they created.
exports.manageAssignments = async (req, res) => {
  try {
    let query, values;
    const { college_id, subject_id, topic_id } = req.query;
    const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

    if (req.user.role === 'admin') {
      let filterClause = '';
      values = [];

      if (college_id && college_id !== 'all' && UUID_REGEX.test(college_id.trim())) {
        values.push(college_id.trim());
        filterClause += ` AND ca.college_id = $${values.length}::uuid`;
      }
      if (topic_id && topic_id !== 'all' && UUID_REGEX.test(topic_id.trim())) {
        values.push(topic_id.trim());
        filterClause += ` AND ca.topic_id = $${values.length}::uuid`;
      } else if (subject_id && subject_id !== 'all' && UUID_REGEX.test(subject_id.trim())) {
        values.push(subject_id.trim());
        filterClause += ` AND (ca.course = $${values.length} OR ca.course IN (SELECT slug FROM subjects WHERE id = $${values.length}::uuid) OR ca.course IN (SELECT name FROM subjects WHERE id = $${values.length}::uuid))`;
      }

      query = `
        SELECT ca.id, ca.title, ca.description, ca.due_date,
               COALESCE(s.name, ca.course) AS course,
               ca.course AS raw_course,
               ca.topic_id, ca.created_at, ca.updated_at,
               ca.instruction_file_url, ca.instruction_file_name,
               ca.test_cases, ca.rubric, ca.evaluator_type, ca.assignment_description,
               ca.allowed_submission_types,
               ca.college_id, c.name AS college_name,
               u.full_name AS created_by_name,
               (
                 SELECT COUNT(*)::int 
                 FROM college_assignment_submissions cas 
                 WHERE cas.assignment_id = ca.id
               ) as submissions_count,
               (
                 SELECT COUNT(*)::int 
                 FROM student_profiles sp 
                 WHERE sp.college_id = ca.college_id
               ) as submissions_total,
               (
                 SELECT COUNT(*)::int
                 FROM college_assignment_submissions cas
                 WHERE cas.assignment_id = ca.id
                   AND NOT EXISTS (
                     SELECT 1
                     FROM evaluation_results er
                     JOIN evaluations e ON er.evaluation_id = e.id
                     WHERE (e.college_assignment_id = ca.id OR e.assignment_id = ca.id)
                       AND er.submission_id = cas.id
                       AND er.status IN ('completed', 'failed')
                   )
               ) as pending_submissions_count,
               (
                 SELECT COUNT(*)::int
                 FROM college_assignment_submissions cas
                 WHERE cas.assignment_id = ca.id
                   AND EXISTS (
                     SELECT 1
                     FROM evaluation_results er
                     JOIN evaluations e ON er.evaluation_id = e.id
                     WHERE (e.college_assignment_id = ca.id OR e.assignment_id = ca.id)
                       AND er.submission_id = cas.id
                       AND er.status IN ('completed', 'failed')
                   )
               ) as evaluated_submissions_count,
               e.status as evaluation_status
        FROM college_assignments ca
        LEFT JOIN subjects s ON (s.id::text = ca.course OR s.slug = ca.course OR s.name = ca.course)
        LEFT JOIN colleges c ON c.id = ca.college_id
        LEFT JOIN users u ON u.id = ca.created_by
        LEFT JOIN LATERAL (
          SELECT status 
          FROM evaluations 
          WHERE college_assignment_id = ca.id 
          ORDER BY created_at DESC 
          LIMIT 1
        ) e ON true
        WHERE ca.is_deleted = false AND (ca.college_id IS NULL OR (c.is_deleted = false AND c.deleted_at IS NULL))
        ${filterClause}
        ORDER BY ca.created_at DESC, c.name ASC, ca.due_date ASC NULLS LAST`;
    } else {
      let filterClause = '';
      values = [req.user.id, req.user.college_ids || []];

      if (college_id && college_id !== 'all' && UUID_REGEX.test(college_id.trim())) {
        values.push(college_id.trim());
        filterClause += ` AND ca.college_id = $${values.length}::uuid`;
      }
      if (topic_id && topic_id !== 'all' && UUID_REGEX.test(topic_id.trim())) {
        values.push(topic_id.trim());
        filterClause += ` AND ca.topic_id = $${values.length}::uuid`;
      } else if (subject_id && subject_id !== 'all' && UUID_REGEX.test(subject_id.trim())) {
        values.push(subject_id.trim());
        filterClause += ` AND (ca.course = $${values.length} OR ca.course IN (SELECT slug FROM subjects WHERE id = $${values.length}::uuid) OR ca.course IN (SELECT name FROM subjects WHERE id = $${values.length}::uuid))`;
      }

      // Facilitator: assignments they created OR assignments for their assigned colleges
      query = `
        SELECT ca.id, ca.title, ca.description, ca.due_date,
               COALESCE(s.name, ca.course) AS course,
               ca.course AS raw_course,
               ca.topic_id, ca.created_at, ca.updated_at,
               ca.instruction_file_url, ca.instruction_file_name,
               ca.test_cases, ca.rubric, ca.evaluator_type, ca.assignment_description,
               ca.allowed_submission_types,
               ca.college_id, c.name AS college_name,
               u.full_name AS created_by_name,
               (
                 SELECT COUNT(*)::int 
                 FROM college_assignment_submissions cas 
                 WHERE cas.assignment_id = ca.id
               ) as submissions_count,
               (
                 SELECT COUNT(*)::int 
                 FROM student_profiles sp 
                 WHERE sp.college_id = ca.college_id
               ) as submissions_total,
               (
                 SELECT COUNT(*)::int
                 FROM college_assignment_submissions cas
                 WHERE cas.assignment_id = ca.id
                   AND NOT EXISTS (
                     SELECT 1
                     FROM evaluation_results er
                     JOIN evaluations e ON er.evaluation_id = e.id
                     WHERE (e.college_assignment_id = ca.id OR e.assignment_id = ca.id)
                       AND er.submission_id = cas.id
                       AND er.status IN ('completed', 'failed')
                   )
               ) as pending_submissions_count,
               (
                 SELECT COUNT(*)::int
                 FROM college_assignment_submissions cas
                 WHERE cas.assignment_id = ca.id
                   AND EXISTS (
                     SELECT 1
                     FROM evaluation_results er
                     JOIN evaluations e ON er.evaluation_id = e.id
                     WHERE (e.college_assignment_id = ca.id OR e.assignment_id = ca.id)
                       AND er.submission_id = cas.id
                       AND er.status IN ('completed', 'failed')
                   )
               ) as evaluated_submissions_count,
               e.status as evaluation_status
        FROM college_assignments ca
        LEFT JOIN subjects s ON (s.id::text = ca.course OR s.slug = ca.course OR s.name = ca.course)
        LEFT JOIN colleges c ON c.id = ca.college_id
        LEFT JOIN users u ON u.id = ca.created_by
        LEFT JOIN LATERAL (
          SELECT status 
          FROM evaluations 
          WHERE college_assignment_id = ca.id 
          ORDER BY created_at DESC 
          LIMIT 1
        ) e ON true
        WHERE (ca.created_by = $1 OR ca.college_id = ANY($2::uuid[])) 
          AND ca.is_deleted = false 
          AND (ca.college_id IS NULL OR (c.is_deleted = false AND c.deleted_at IS NULL))
          ${filterClause}
        ORDER BY ca.created_at DESC, c.name ASC, ca.due_date ASC NULLS LAST`;
    }

    const { rows } = await pool.query(query, values);
    const data = await Promise.all(rows.map(presignRow));
    res.json({ success: true, data });
  } catch (error) {
    console.error('manageAssignments:', error);
    serverError(res, error);
  }
};

function formatJsonField(val, fallback = null) {
  if (val === undefined || val === null || val === '') return fallback;
  if (typeof val === 'string') {
    try {
      JSON.parse(val);
      return val;
    } catch {
      return JSON.stringify(val);
    }
  }
  try {
    return JSON.stringify(val);
  } catch {
    return fallback;
  }
}

// POST /api/v1/college-assignments
// Body: { college_id, college_ids, title, description?, due_date? }
exports.createAssignment = async (req, res) => {
  const {
    college_id,
    college_ids,
    title,
    description,
    due_date,
    course,
    test_cases,
    rubric,
    evaluator_type,
    assignment_description,
    allowed_submission_types,
  } = req.body;

  const targetCollegeIds = Array.isArray(college_ids)
    ? college_ids
    : college_id
      ? [college_id]
      : [];

  if (targetCollegeIds.length === 0 || !title) {
    return res
      .status(400)
      .json({
        success: false,
        message: 'college_id/college_ids and title are required',
      });
  }

  if (due_date) {
    const dueTime = new Date(due_date).getTime();
    if (isNaN(dueTime)) {
      return res.status(400).json({
        success: false,
        message: 'Invalid due date format',
      });
    }
    // Allow 5 minutes buffer for network latency/client clock drift
    if (dueTime < Date.now() - 5 * 60 * 1000) {
      return res.status(400).json({
        success: false,
        message: 'Deadline cannot be in the past',
      });
    }
  }

  const upperEvalType = String(evaluator_type || '').toUpperCase();
  const hasEvaluator = Boolean(evaluator_type && String(evaluator_type).trim());

  if (hasEvaluator && (!rubric || (Array.isArray(rubric) && rubric.length === 0) || (typeof rubric === 'string' && !rubric.trim()))) {
    return res.status(400).json({
      success: false,
      message: 'rubric is required when an evaluator is selected',
    });
  }

  const isTestCasesRequired = hasEvaluator && (['JS', 'PYTHON', 'EXCEL', 'SQL'].includes(upperEvalType) || upperEvalType.includes('JAVASCRIPT') || upperEvalType.includes('PYTHON') || upperEvalType.includes('EXCEL') || upperEvalType.includes('SQL'));
  if (isTestCasesRequired && (!test_cases || (Array.isArray(test_cases) && test_cases.length === 0) || (typeof test_cases === 'string' && !test_cases.trim()))) {
    return res.status(400).json({
      success: false,
      message: 'test_cases is required for SQL, Excel, JavaScript, and Python assignments',
    });
  }

  // Facilitators may only create assignments for their own colleges and assigned subjects
  if (req.user.role === 'facilitator') {
    const allowed = req.user.college_ids || [];
    for (const cid of targetCollegeIds) {
      if (!allowed.includes(cid)) {
        return res.status(403).json({
          success: false,
          message: `You are not assigned to college: ${cid}`,
        });
      }
    }

    const allowedSubjects = req.user.subject_ids || [];
    if (allowedSubjects.length === 0) {
      return res.status(403).json({
        success: false,
        message: 'You have no assigned subjects to create assignments for',
      });
    }

    if (course && course !== 'General') {
      const validSubj = await pool.query(
        'SELECT 1 FROM subjects WHERE (id::text = $1 OR slug = $1 OR name = $1) AND id = ANY($2::uuid[])',
        [course, allowedSubjects],
      );
      if (validSubj.rows.length === 0) {
        return res.status(403).json({
          success: false,
          message: 'You are not assigned to this subject/course',
        });
      }
    }
  }

  const submissionTypesJson =
    allowed_submission_types && Array.isArray(allowed_submission_types) && allowed_submission_types.length > 0
      ? JSON.stringify(allowed_submission_types)
      : JSON.stringify(['file', 'github', 'docs', 'figma', 'excel', 'drive', 'url']);

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const createdAssignments = [];

    for (const cid of targetCollegeIds) {
      const { rows } = await client.query(
        `INSERT INTO college_assignments (college_id, created_by, title, description, due_date, course, topic_id, instruction_file_url, instruction_file_name, test_cases, rubric, evaluator_type, assignment_description, allowed_submission_types)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
         RETURNING *`,
        [
          cid,
          req.user.id,
          title,
          description || null,
          due_date || null,
          course || 'General',
          req.body.topic_id || null,
          req.body.instruction_file_url || null,
          req.body.instruction_file_name || null,
          formatJsonField(test_cases, '[]'),
          formatJsonField(rubric, null),
          evaluator_type || null,
          assignment_description || null,
          submissionTypesJson,
        ],
      );
      const assignment = rows[0];
      createdAssignments.push(assignment);
      logAction({
        req,
        action: 'CREATE',
        entityType: 'college_assignment',
        entityId: assignment.id,
        details: { title, college_id: cid },
      });

      // Notify all students in the college about the new assignment
      notifyCollege({
        collegeId: cid,
        type: 'new_assignment',
        title: `New Assignment: ${title}`,
        body: due_date
          ? `Due ${new Date(due_date).toLocaleDateString()}: ${description || title}`
          : description || title,
        link: `/dashboard/student/assignments/${assignment.id}`,
        meta: {
          assignmentId: assignment.id,
          dueDate: due_date,
          course: course || 'General',
        },
      });
    }

    await client.query('COMMIT');
    res
      .status(201)
      .json({
        success: true,
        data: createdAssignments[0],
        all_data: createdAssignments,
      });
  } catch (error) {
    await client.query('ROLLBACK');
    console.error('createAssignment ERROR:', error);
    serverError(res, error);
  } finally {
    client.release();
  }
};

// PUT /api/v1/college-assignments/:id
// Body: { title?, description?, due_date? }
exports.updateAssignment = async (req, res) => {
  const { id } = req.params;
  const {
    title,
    description,
    due_date,
    course,
    test_cases,
    rubric,
    evaluator_type,
    assignment_description,
    allowed_submission_types,
  } = req.body;

  try {
    // Fetch existing to check ownership scope for facilitators
    const existing = await pool.query(
      'SELECT * FROM college_assignments WHERE id = $1 AND is_deleted = false',
      [id],
    );
    if (!existing.rowCount) {
      return res
        .status(404)
        .json({ success: false, message: 'Assignment not found' });
    }

    if (req.user.role === 'facilitator') {
      const allowedColleges = req.user.college_ids || [];
      const allowedSubjects = req.user.subject_ids || [];
      const assignment = existing.rows[0];

      if (!allowedColleges.includes(assignment.college_id)) {
        return res.status(403).json({
          success: false,
          message: 'You are not assigned to this college',
        });
      }

      const isAuthor = assignment.created_by === req.user.id;
      let isSubjectAssigned = assignment.course === 'General';
      if (!isSubjectAssigned && assignment.course && allowedSubjects.length > 0) {
        const check = await pool.query(
          `SELECT 1 FROM subjects 
           WHERE (id::text = $1 OR slug = $1 OR name = $1) 
             AND id = ANY($2::uuid[]) AND is_deleted = false`,
          [assignment.course, allowedSubjects],
        );
        isSubjectAssigned = check.rows.length > 0;
      }

      if (!isAuthor && !isSubjectAssigned) {
        return res.status(403).json({
          success: false,
          message: 'Access denied: You are not authorized to modify this assignment',
        });
      }

      // If course is being changed, verify new course is allowed
      if (course && course !== 'General') {
        if (allowedSubjects.length === 0) {
          return res.status(403).json({
            success: false,
            message: 'Access denied: Cannot reassign to an unauthorized subject',
          });
        }
        const newCourseCheck = await pool.query(
          `SELECT 1 FROM subjects 
           WHERE (id::text = $1 OR slug = $1 OR name = $1) 
             AND id = ANY($2::uuid[]) AND is_deleted = false`,
          [course, allowedSubjects],
        );
        if (newCourseCheck.rows.length === 0) {
          return res.status(403).json({
            success: false,
            message: 'Access denied: Cannot reassign to an unauthorized subject',
          });
        }
      }
    }

    const { rows } = await pool.query(
      `UPDATE college_assignments
       SET title                 = COALESCE($1, title),
           description           = COALESCE($2, description),
           due_date              = COALESCE($3, due_date),
           course                = COALESCE($4, course),
           topic_id              = COALESCE($5, topic_id),
           instruction_file_url  = COALESCE($6, instruction_file_url),
           instruction_file_name = COALESCE($7, instruction_file_name),
           test_cases            = COALESCE($8, test_cases),
           rubric                = COALESCE($9, rubric),
           evaluator_type        = CASE WHEN $14::boolean THEN $10 ELSE evaluator_type END,
           assignment_description= COALESCE($11, assignment_description),
           allowed_submission_types = COALESCE($12, allowed_submission_types),
           updated_at  = NOW()
       WHERE id = $13
       RETURNING *`,
      [
        title || null,
        description || null,
        due_date || null,
        course || null,
        req.body.topic_id || null,
        req.body.instruction_file_url || null,
        req.body.instruction_file_name || null,
        test_cases !== undefined ? formatJsonField(test_cases, '[]') : null,
        rubric !== undefined ? formatJsonField(rubric, null) : null,
        (evaluator_type && evaluator_type !== 'none') ? evaluator_type.trim() : null,
        assignment_description || null,
        allowed_submission_types ? JSON.stringify(allowed_submission_types) : null,
        id,
        evaluator_type !== undefined,
      ],
    );
    logAction({
      req,
      action: 'UPDATE',
      entityType: 'college_assignment',
      entityId: id,
      details: { title },
    });
    res.json({ success: true, data: rows[0] });
  } catch (error) {
    console.error('updateAssignment:', error);
    serverError(res, error);
  }
};

// DELETE /api/v1/college-assignments/:id
exports.deleteAssignment = async (req, res) => {
  const { id } = req.params;

  try {
    const existing = await pool.query(
      'SELECT id, college_id, course, created_by FROM college_assignments WHERE id = $1 AND is_deleted = false',
      [id],
    );
    if (!existing.rowCount) {
      return res
        .status(404)
        .json({ success: false, message: 'Assignment not found' });
    }

    if (req.user.role === 'facilitator') {
      const allowedColleges = req.user.college_ids || [];
      const allowedSubjects = req.user.subject_ids || [];
      const assignment = existing.rows[0];

      if (!allowedColleges.includes(assignment.college_id)) {
        return res.status(403).json({
          success: false,
          message: 'You are not assigned to this college',
        });
      }

      const isAuthor = assignment.created_by === req.user.id;
      let isSubjectAssigned = assignment.course === 'General';
      if (!isSubjectAssigned && assignment.course && allowedSubjects.length > 0) {
        const check = await pool.query(
          `SELECT 1 FROM subjects 
           WHERE (id::text = $1 OR slug = $1 OR name = $1) 
             AND id = ANY($2::uuid[]) AND is_deleted = false`,
          [assignment.course, allowedSubjects],
        );
        isSubjectAssigned = check.rows.length > 0;
      }

      if (!isAuthor && !isSubjectAssigned) {
        return res.status(403).json({
          success: false,
          message: 'Access denied: You are not authorized to delete this assignment',
        });
      }
    }

    const result = await pool.query(
      'UPDATE college_assignments SET is_deleted = true WHERE id = $1 AND is_deleted = false RETURNING *',
      [id],
    );
    if (!result.rowCount) {
      return res
        .status(404)
        .json({ success: false, message: 'Assignment not found' });
    }
    logAction({
      req,
      action: 'DELETE',
      entityType: 'college_assignment',
      entityId: id,
    });
    res.json({ success: true, message: 'Assignment deleted' });
  } catch (error) {
    console.error('deleteAssignment:', error);
    serverError(res, error);
  }
};

// GET /api/v1/college-assignments/:id
// Returns a single assignment with student's specific submission, with strict college isolation
exports.getCollegeAssignmentById = async (req, res) => {
  const { id } = req.params;
  const student_id = req.user?.role === 'student' ? req.user.id : null;

  try {
    const { rows } = await pool.query(
      `SELECT ca.id, ca.college_id, c.name AS college_name, ca.title, ca.description, ca.due_date, ca.created_at,
              COALESCE(s.name, ca.course) AS course,
              ca.course AS raw_course,
              ca.topic_id, ca.instruction_file_url, ca.instruction_file_name,
              ca.test_cases, ca.rubric, ca.evaluator_type, ca.assignment_description,
              ca.allowed_submission_types, ca.created_by,
              u.full_name AS created_by_name,
              cas.id AS submission_id,
              cas.submission_type, cas.submission_link, cas.submission_file_url, cas.submission_file_name, cas.submitted_at,
              cas.updated_at,
              cas.updated_at AS submission_updated_at,
              er.id AS evaluation_result_id,
              er.status AS er_status,
              er.marks,
              er.feedback,
              COALESCE(er.evaluated_at, er.created_at) AS evaluated_at
       FROM college_assignments ca
       LEFT JOIN colleges c ON c.id = ca.college_id
       LEFT JOIN subjects s ON (s.id::text = ca.course OR s.slug = ca.course OR s.name = ca.course)
       LEFT JOIN users u ON u.id = ca.created_by
       LEFT JOIN college_assignment_submissions cas ON cas.assignment_id = ca.id AND cas.student_id = $2
       LEFT JOIN LATERAL (
         SELECT er_inner.id, er_inner.status, er_inner.marks, er_inner.feedback, er_inner.created_at, er_inner.evaluated_at
         FROM evaluation_results er_inner
         JOIN evaluations e ON er_inner.evaluation_id = e.id
         WHERE (er_inner.submission_id = cas.id OR (er_inner.student_id = $2 AND e.college_assignment_id = ca.id))
           AND ($2::uuid IS NULL OR er_inner.student_id = $2)
         ORDER BY er_inner.created_at DESC
         LIMIT 1
       ) er ON true
       WHERE ca.id = $1 AND ca.is_deleted = false`,
      [id, student_id],
    );

    if (!rows.length) {
      return res
        .status(404)
        .json({ success: false, message: 'Assignment not found' });
    }

    const assignment = rows[0];
    const userRole = req.user?.role;

    // Multi-tenant college isolation check
    if (userRole === 'student') {
      let studentCollegeId = req.user?.college_id;
      if (!studentCollegeId) {
        const profRes = await pool.query(
          'SELECT college_id FROM student_profiles WHERE user_id = $1',
          [req.user.id],
        );
        if (profRes.rowCount > 0) {
          studentCollegeId = profRes.rows[0].college_id;
        }
      }

      if (!studentCollegeId || assignment.college_id !== studentCollegeId) {
        return res.status(403).json({
          success: false,
          message: 'Access denied: This assignment belongs to another college',
        });
      }

      // Redact answer keys and raw test assertion files for students to prevent network sniffing
      if (assignment.test_cases) {
        let tcData = assignment.test_cases;
        let isJsonString = false;
        if (typeof tcData === 'string') {
          try {
            tcData = JSON.parse(tcData);
            isJsonString = true;
          } catch {
            tcData = null;
          }
        }

        if (tcData) {
          if (Array.isArray(tcData)) {
            tcData = tcData.map((tc) => {
              const { output, expected, ...rest } = tc;
              return rest;
            });
          } else if (typeof tcData === 'object') {
            if (Array.isArray(tcData.testCases)) {
              tcData.testCases = tcData.testCases.map((tc) => {
                const { output, expected, ...rest } = tc;
                return rest;
              });
            }
            if (tcData.expectedLogs) {
              tcData.expectedLogsCount = tcData.expectedLogs.length;
              delete tcData.expectedLogs;
            }
            if (tcData.specFile) {
              delete tcData.specFile;
            }
          }
          assignment.test_cases = isJsonString ? JSON.stringify(tcData) : tcData;
        }
      }
    } else if (userRole === 'facilitator') {
      const allowedCollegeIds = req.user?.college_ids || [];
      const isCreatedBy = assignment.created_by === req.user.id;
      const isAssignedCollege = allowedCollegeIds.includes(assignment.college_id);
      if (!isCreatedBy && !isAssignedCollege) {
        return res.status(403).json({
          success: false,
          message: 'Access denied: Assignment belongs to a college not assigned to you',
        });
      }
    }

    // Normalize feedback object
    const parseFeedback = (raw) => {
      if (!raw) return null;
      let data = raw;
      if (typeof raw === 'string') {
        try { data = JSON.parse(raw); } catch { return { summary: String(raw) }; }
      }
      if (typeof data.summary === 'string' && data.summary.trim().startsWith('{')) {
        try {
          const nested = JSON.parse(data.summary);
          if (nested && typeof nested === 'object') data = { ...data, ...nested };
        } catch {}
      }
      return {
        summary: data.summary || data.feedback || '',
        strengths: Array.isArray(data.strengths) ? data.strengths : [],
        issues: Array.isArray(data.issues) ? data.issues : (Array.isArray(data.improvements) ? data.improvements : []),
        breakdown: Array.isArray(data.breakdown) ? data.breakdown : (Array.isArray(data.rubric_breakdown) ? data.rubric_breakdown : []),
      };
    };

    const hasSubmitted = Boolean(assignment.submitted_at || assignment.submission_link || assignment.submission_file_url);
    const evalDate = assignment.evaluated_at ? new Date(assignment.evaluated_at).getTime() : 0;
    const subUpdateDate = assignment.submission_updated_at ? new Date(assignment.submission_updated_at).getTime() : 0;
    const isResubmitted = hasSubmitted && evalDate > 0 && subUpdateDate > evalDate + 2000;

    let evaluation_status = 'not_submitted';
    if (!hasSubmitted) {
      evaluation_status = 'not_submitted';
    } else if (isResubmitted) {
      evaluation_status = 'resubmitted_pending';
    } else if (assignment.er_status === 'completed' || assignment.er_status === 'evaluated') {
      evaluation_status = 'evaluated';
    } else if (assignment.er_status === 'failed') {
      evaluation_status = 'evaluation_failed';
    } else {
      evaluation_status = 'pending_evaluation';
    }

    assignment.evaluation = {
      status: evaluation_status,
      marks: (assignment.marks !== null && assignment.marks !== undefined) ? Number(assignment.marks) : null,
      max_score: 100,
      evaluated_at: assignment.evaluated_at,
      feedback: parseFeedback(assignment.feedback),
    };

    res.json({ success: true, data: await presignRow(assignment) });
  } catch (error) {
    console.error('getCollegeAssignmentById:', error);
    serverError(res, error);
  }
};

// ─── Submission ─────────────────────────────────────────────────────────────

// POST /api/v1/college-assignments/:id/submit
exports.submitCollegeAssignment = async (req, res) => {
  const { id } = req.params;
  const { submission_link, submission_type = 'file' } = req.body || {};
  const student_id = req.user.id;

  try {
    // 1. Verify existence and allowed submission types
    const assignmentRes = await pool.query(
      'SELECT id, college_id, due_date, allowed_submission_types FROM college_assignments WHERE id = $1 AND is_deleted = false',
      [id],
    );
    if (!assignmentRes.rowCount) {
      return res
        .status(404)
        .json({ success: false, message: 'Assignment not found' });
    }

    const assignment = assignmentRes.rows[0];
    const isLate = assignment.due_date ? new Date(assignment.due_date) < new Date() : false;

    // Authorization: Verify student belongs to this assignment's college
    if (req.user.role === 'student') {
      const studentProfile = await pool.query(
        'SELECT college_id FROM student_profiles WHERE user_id = $1',
        [student_id],
      );
      const studentCollegeId = studentProfile.rows[0]?.college_id;
      if (!studentCollegeId || String(studentCollegeId) !== String(assignment.college_id)) {
        return res.status(403).json({
          success: false,
          message: 'Access denied: Assignment does not belong to your college',
        });
      }
    }

    const allowed = Array.isArray(assignment.allowed_submission_types) && assignment.allowed_submission_types.length > 0
      ? [...assignment.allowed_submission_types]
      : ['file', 'github', 'docs', 'figma', 'excel', 'drive', 'url'];

    // Universal file uploading requirement: 'file' is always accessible for every evaluator and assignment
    if (!allowed.includes('file')) {
      allowed.push('file');
    }

    if (!allowed.includes(submission_type)) {
      return res.status(400).json({
        success: false,
        message: `Submission type '${submission_type}' is not allowed for this assignment`,
      });
    }

    let file_url = null;
    let file_name = null;

    const mainFile = req.file || req.files?.submission_file?.[0] || null;
    if (submission_type === 'file') {
      if (!mainFile) {
        return res.status(400).json({
          success: false,
          message: 'Please upload a document file',
        });
      }
      const stored = await storeFile(mainFile, {
        s3KeyPrefix: 'college-submissions',
        localSubPath: 'submissions',
      });
      file_url = stored.url;
      file_name = stored.name;
    } else {
      if (!submission_link || !submission_link.trim()) {
        return res.status(400).json({
          success: false,
          message: 'Please provide a valid submission link',
        });
      }

      // Zero Private Links Guard
      const probe = await probeUrlAccess(submission_link.trim());
      if (probe.verdict === 'DEFINITE_RESTRICTED') {
        return res.status(400).json({
          success: false,
          code: 'LINK_PERMISSION_DENIED',
          message: probe.message || 'Access Denied: Your document is private or restricted.',
          instructions: probe.instructions,
          verdict: probe.verdict,
          platform: probe.platform,
        });
      }
      if (probe.verdict === 'SSRF_BLOCKED' || probe.verdict === 'INVALID_URL') {
        return res.status(400).json({
          success: false,
          code: 'INVALID_SUBMISSION_LINK',
          message: probe.message || 'Invalid submission link.',
        });
      }
    }

    const shotFiles = Array.isArray(req.files?.screenshots) ? req.files.screenshots : [];
    const uploadedShots = shotFiles.length > 0 ? [] : null;
    if (uploadedShots) {
      for (const f of shotFiles.slice(0, 5)) {
        const stored = await storeFile(f, { s3KeyPrefix: 'college-submissions/screenshots', localSubPath: 'submissions' });
        uploadedShots.push({ url: stored.url, name: stored.name });
      }
    }

    // 2. Atomic Upsert with Mutually-Exclusive Channel Overwrites
    const { rows } = await pool.query(
      `INSERT INTO college_assignment_submissions
       (assignment_id, student_id, submission_type, submission_link, submission_file_url, submission_file_name, screenshots, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, COALESCE($7::jsonb, '[]'::jsonb), NOW())
       ON CONFLICT (assignment_id, student_id)
       DO UPDATE SET
         submission_type = EXCLUDED.submission_type,
         submission_link = CASE WHEN EXCLUDED.submission_type = 'file' THEN NULL ELSE EXCLUDED.submission_link END,
         submission_file_url = CASE WHEN EXCLUDED.submission_type = 'file' THEN EXCLUDED.submission_file_url ELSE NULL END,
         submission_file_name = CASE WHEN EXCLUDED.submission_type = 'file' THEN EXCLUDED.submission_file_name ELSE NULL END,
         screenshots = CASE WHEN $7::jsonb IS NOT NULL THEN $7::jsonb ELSE college_assignment_submissions.screenshots END,
         updated_at = NOW()
       RETURNING *`,
      [
        id,
        student_id,
        submission_type,
        submission_type === 'file' ? null : submission_link.trim(),
        file_url,
        file_name,
        uploadedShots ? JSON.stringify(uploadedShots) : null,
      ],
    );

    logAction({
      req,
      action: 'CREATE',
      entityType: 'college_assignment_submission',
      entityId: id,
      details: { submission_type, submission_link, is_late: isLate },
    });

    markActionToday(student_id);
    res.json({
      success: true,
      data: {
        ...rows[0],
        is_late: isLate,
      },
      message: isLate ? 'Assignment submitted (Late)' : 'Assignment submitted successfully',
    });
  } catch (error) {
    console.error('submitCollegeAssignment ERROR:', error);
    serverError(res, error);
  }
};

// GET /api/v1/college-assignments/submissions/:assignmentId
// Returns all student submissions for either a unit assignment or a college assignment.
// Facilitators only see submissions from students in their assigned colleges.
exports.getAssignmentSubmissions = async (req, res) => {
  try {
    const { assignmentId } = req.params;
    const isFacilitator = req.user.role === 'facilitator';
    const facilitatorCollegeIds = req.user.college_ids || [];
    const facilitatorSubjectIds = req.user.subject_ids || [];

    // Determine assignment type
    const unitCheck = await pool.query(
      `SELECT id FROM assignments WHERE id = $1`,
      [assignmentId],
    );
    const isUnitAssignment = unitCheck.rowCount > 0;

    let isProject = false;
    let rows;

    if (isUnitAssignment) {
      if (isFacilitator) {
        const subjCheck = await pool.query(
          `SELECT t.subject_id FROM assignments a
           JOIN units u ON a.unit_id = u.id
           JOIN topics t ON u.topic_id = t.id
           WHERE a.id = $1`,
          [assignmentId],
        );
        if (!subjCheck.rowCount || !facilitatorSubjectIds.includes(subjCheck.rows[0].subject_id)) {
          return res.status(403).json({ success: false, message: 'Access denied: Assignment does not belong to your assigned subjects' });
        }
      }

      const collegeFilter = isFacilitator ? 'AND sp.college_id = ANY($2::uuid[])' : '';
      const values = isFacilitator
        ? [assignmentId, facilitatorCollegeIds]
        : [assignmentId];

      const result = await pool.query(
        `SELECT
           asub.id,
           asub.submission_type,
           asub.submission_link,
           asub.submission_file_url,
           asub.submission_file_name,
           asub.submitted_at,
           u.full_name  AS student_name,
           u.email      AS student_email,
           c.name       AS college_name
         FROM assignment_submissions asub
         JOIN users u            ON u.id  = asub.user_id
         LEFT JOIN student_profiles sp ON sp.user_id = asub.user_id
         LEFT JOIN colleges c    ON c.id  = sp.college_id
         WHERE asub.assignment_id = $1
         ${collegeFilter}
         ORDER BY asub.submitted_at DESC`,
        values,
      );
      rows = result.rows;
    } else {
      // Check if it is a capstone project
      const projectCheck = await pool.query(
        `SELECT p.id, t.subject_id
         FROM projects p
         JOIN topics t ON p.topic_id = t.id
         WHERE p.id = $1`,
        [assignmentId],
      );
      isProject = projectCheck.rowCount > 0;

      if (isProject) {
        if (isFacilitator) {
          if (!facilitatorSubjectIds.includes(projectCheck.rows[0].subject_id)) {
            return res.status(403).json({ success: false, message: 'Access denied: Project does not belong to your assigned subjects' });
          }
        }

        const collegeFilter = isFacilitator ? 'AND sp.college_id = ANY($2::uuid[])' : '';
        const values = isFacilitator
          ? [assignmentId, facilitatorCollegeIds]
          : [assignmentId];

        const result = await pool.query(
          `SELECT
             ps.id,
             ps.submission_link,
             ps.submitted_at,
             u.full_name  AS student_name,
             u.email      AS student_email,
             c.name       AS college_name
           FROM project_submissions ps
           JOIN users u            ON u.id  = ps.user_id
           LEFT JOIN student_profiles sp ON sp.user_id = ps.user_id
           LEFT JOIN colleges c    ON c.id  = sp.college_id
           WHERE ps.project_id = $1
           ${collegeFilter}
           ORDER BY ps.submitted_at DESC`,
          values,
        );
        rows = result.rows;
      } else {
        // College assignment — check facilitator owns this college and subject
        if (isFacilitator) {
          const ownerCheck = await pool.query(
            `SELECT ca.college_id, ca.course, ca.created_by FROM college_assignments ca WHERE ca.id = $1 AND ca.is_deleted = false`,
            [assignmentId],
          );
          if (!ownerCheck.rowCount) {
            return res
              .status(404)
              .json({ success: false, message: 'Assignment not found' });
          }
          const ca = ownerCheck.rows[0];
          if (!facilitatorCollegeIds.includes(ca.college_id)) {
            return res
              .status(403)
              .json({ success: false, message: 'Access denied: College not assigned to you' });
          }
          if (ca.course && ca.course !== 'General') {
            const validSubj = await pool.query(
              'SELECT 1 FROM subjects WHERE (id::text = $1 OR slug = $1 OR name = $1) AND id = ANY($2::uuid[])',
              [ca.course, facilitatorSubjectIds],
            );
            if (validSubj.rows.length === 0) {
              return res.status(403).json({ success: false, message: 'Access denied: Assignment does not belong to your assigned subjects' });
            }
          }
        }

        const collegeFilter = isFacilitator ? 'AND sp.college_id = ANY($2::uuid[])' : '';
        const values = isFacilitator ? [assignmentId, facilitatorCollegeIds] : [assignmentId];

        const result = await pool.query(
          `SELECT
             cas.id,
             cas.submission_type,
             cas.submission_link,
             cas.submission_file_url,
             cas.submission_file_name,
             cas.submitted_at,
             u.full_name  AS student_name,
             u.email      AS student_email,
             c.name       AS college_name
           FROM college_assignment_submissions cas
           JOIN users u            ON u.id  = cas.student_id
           LEFT JOIN student_profiles sp ON sp.user_id = cas.student_id
           LEFT JOIN colleges c    ON c.id  = sp.college_id
           WHERE cas.assignment_id = $1
           ${collegeFilter}
           ORDER BY cas.submitted_at DESC`,
          values,
        );
        rows = result.rows;
      }
    }

    res.json({
      success: true,
      data: rows,
      type: isUnitAssignment ? 'unit' : isProject ? 'capstone' : 'college',
    });
  } catch (error) {
    console.error('getAssignmentSubmissions error:', error);
    serverError(res, error);
  }
};

// GET /api/v1/college-assignments/evaluation-filters
exports.getFilteredAssignments = async (req, res) => {
  try {
    const { collegeId, domain, search, batch, tab = 'assignments' } = req.query;
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const pageSize = Math.min(
      100,
      Math.max(1, parseInt(req.query.pageSize, 10) || 10),
    );
    const isFacilitator = req.user.role === 'facilitator';
    const facilitatorCollegeIds = req.user.college_ids || [];
    const facilitatorSubjectIds = req.user.subject_ids || [];

    if (isFacilitator && (!facilitatorCollegeIds.length || !facilitatorSubjectIds.length)) {
      return res.json({
        success: true,
        data: [],
        pagination: { page, pageSize, total: 0, totalPages: 1 },
      });
    }

    const values = [];
    const getNextIndex = (val) => {
      values.push(val);
      return values.length;
    };

    let facCollegesIdx = null;
    let facSubjectsIdx = null;
    let facUserIdx = null;
    if (isFacilitator) {
      facCollegesIdx = getNextIndex(facilitatorCollegeIds);
      facSubjectsIdx = getNextIndex(facilitatorSubjectIds);
      facUserIdx = getNextIndex(req.user.id);
    }

    let collegeParamIdx = null;
    if (collegeId) {
      collegeParamIdx = getNextIndex(collegeId);
    }

    let batchParamIdx = null;
    if (batch) {
      batchParamIdx = getNextIndex(batch);
    }

    // Handle Projects Tab (Only Capstone Projects from public.projects)
    if (tab === 'projects') {
      const pValues = [];
      const getPIndex = (val) => {
        pValues.push(val);
        return pValues.length;
      };

      let facCollegesIdx = null;
      let facSubjectsIdx = null;
      if (isFacilitator) {
        facCollegesIdx = getPIndex(facilitatorCollegeIds);
        facSubjectsIdx = getPIndex(facilitatorSubjectIds);
      }

      let collegeParamIdx = null;
      if (collegeId) {
        collegeParamIdx = getPIndex(collegeId);
      }

      let batchParamIdx = null;
      if (batch) {
        batchParamIdx = getPIndex(batch);
      }

      let submissionFilterProject = '';
      if (facCollegesIdx) {
        submissionFilterProject += ` AND sp.college_id = ANY($${facCollegesIdx}::uuid[])`;
      }
      if (collegeParamIdx) {
        submissionFilterProject += ` AND sp.college_id = $${collegeParamIdx}::uuid`;
      }
      if (batchParamIdx) {
        submissionFilterProject += ` AND sp.expected_graduation_year = $${batchParamIdx}`;
      }

      let pWhere = 'WHERE (p.is_deleted = false OR p.is_deleted IS NULL)';
      if (isFacilitator) {
        pWhere += ` AND t.subject_id = ANY($${facSubjectsIdx}::uuid[])`;
      }

      let query = `
        WITH all_projects AS (
          SELECT 
            p.id, 
            p.title, 
            s.name as course, 
            'capstone' as type,
            p.evaluator_type,
            NULL::uuid as college_id, 
            'Curriculum' as college_name,
            NULL::timestamp as created_at,
            NULL::timestamp as due_date,
            (
              SELECT COUNT(DISTINCT ps.user_id)::int 
              FROM public.project_submissions ps
              JOIN public.student_profiles sp ON ps.user_id = sp.user_id
              WHERE ps.project_id = p.id
              ${submissionFilterProject}
            ) as submissions_count,
            CASE WHEN e.status = 'completed' THEN 'evaluated' ELSE 'pending' END as status,
            e.id as evaluation_id
          FROM public.projects p
          JOIN public.topics t ON p.topic_id = t.id
          JOIN public.subjects s ON t.subject_id = s.id
          LEFT JOIN LATERAL (
            SELECT * FROM public.evaluations
            WHERE project_id = p.id
            ORDER BY created_at DESC
            LIMIT 1
          ) e ON true
          ${pWhere}
        )
        SELECT * FROM all_projects
        WHERE 1=1
      `;

      // 🎯 Domain filter
      if (domain) {
        const domainIdx = getPIndex(domain);
        query += ` AND (LOWER(course) LIKE LOWER('%' || $${domainIdx} || '%') OR LOWER($${domainIdx}) LIKE '%' || LOWER(course) || '%')`;
      }

      // 🔍 Search filter
      if (search) {
        const searchIdx = getPIndex(`%${search}%`);
        query += ` AND LOWER(title) LIKE LOWER($${searchIdx})`;
      }

      query += ` ORDER BY submissions_count DESC, title ASC`;

      const limitIdx = getPIndex(pageSize);
      const offsetIdx = getPIndex((page - 1) * pageSize);
      query = `SELECT *, COUNT(*) OVER()::int AS total_count FROM (${query}) paged LIMIT $${limitIdx} OFFSET $${offsetIdx}`;

      const { rows } = await pool.query(query, pValues);
      const total = rows[0]?.total_count ?? 0;
      const data = rows.map(({ total_count, ...rest }) => rest);
      return res.json({
        success: true,
        data,
        pagination: {
          page,
          pageSize,
          total,
          totalPages: Math.max(1, Math.ceil(total / pageSize)),
        },
      });
    }

    let submissionFilterUnit = '';
    let submissionFilterCollege = '';

    if (facCollegesIdx) {
      submissionFilterUnit += ` AND sp.college_id = ANY($${facCollegesIdx})`;
      submissionFilterCollege += ` AND sp.college_id = ANY($${facCollegesIdx})`;
    }
    if (collegeParamIdx) {
      submissionFilterUnit += ` AND sp.college_id = $${collegeParamIdx}`;
      submissionFilterCollege += ` AND sp.college_id = $${collegeParamIdx}`;
    }
    if (batchParamIdx) {
      submissionFilterUnit += ` AND sp.expected_graduation_year = $${batchParamIdx}`;
      submissionFilterCollege += ` AND sp.expected_graduation_year = $${batchParamIdx}`;
    }

    let caWhere = 'WHERE ca.is_deleted = false';
    if (isFacilitator) {
      caWhere += `
        AND ca.college_id = ANY($${facCollegesIdx})
        AND (
          EXISTS (
            SELECT 1 FROM public.subjects s_chk
            WHERE s_chk.id = ANY($${facSubjectsIdx})
              AND (s_chk.id::text = ca.course OR s_chk.slug = ca.course OR s_chk.name = ca.course)
          )
          OR (ca.course = 'General' AND ca.created_by = $${facUserIdx})
        )
      `;
    }

    let aWhere = 'WHERE a.is_deleted = false';
    if (isFacilitator) {
      aWhere += ` AND t.subject_id = ANY($${facSubjectsIdx})`;
    }

    let query = `
      WITH all_assignments AS (
        -- 1. Facilitator-Created College Assignments
        SELECT 
          ca.id, 
          ca.title, 
          COALESCE(s.name, ca.course) AS course, 
          ca.course AS raw_course,
          'college' as type,
          ca.college_id, 
          c.name AS college_name,
          ca.created_at,
          ca.due_date,
          (
            SELECT COUNT(*)::int 
            FROM public.college_assignment_submissions cas 
            JOIN public.student_profiles sp ON sp.user_id = cas.student_id
            WHERE cas.assignment_id = ca.id
            ${submissionFilterCollege}
          ) as submissions_count,
          CASE WHEN e.status = 'completed' THEN 'evaluated' ELSE 'pending' END as status,
          e.id as evaluation_id
        FROM public.college_assignments ca
        LEFT JOIN public.subjects s ON (s.id::text = ca.course OR s.slug = ca.course OR s.name = ca.course)
        JOIN public.colleges c ON c.id = ca.college_id
        LEFT JOIN LATERAL (
          SELECT * FROM public.evaluations
          WHERE college_assignment_id = ca.id
          ORDER BY created_at DESC
          LIMIT 1
        ) e ON true
        ${caWhere}

        UNION ALL

        -- 2. Curriculum-level Unit Assignments
        SELECT 
          a.id, 
          a.title, 
          s.name as course, 
          s.slug as raw_course,
          'unit' as type,
          NULL as college_id, 
          'Curriculum' as college_name,
          NULL as created_at,
          NULL as due_date,
          (
            SELECT COUNT(DISTINCT asub.user_id)::int 
            FROM public.assignment_submissions asub
            JOIN public.student_profiles sp ON asub.user_id = sp.user_id
            WHERE asub.assignment_id = a.id
            ${submissionFilterUnit}
          ) as submissions_count,
          CASE WHEN e.status = 'completed' THEN 'evaluated' ELSE 'pending' END as status,
          e.id as evaluation_id
        FROM public.assignments a
        JOIN public.units u ON a.unit_id = u.id
        JOIN public.topics t ON u.topic_id = t.id
        JOIN public.subjects s ON t.subject_id = s.id
        LEFT JOIN LATERAL (
          SELECT * FROM public.evaluations
          WHERE assignment_id = a.id
          ORDER BY created_at DESC
          LIMIT 1
        ) e ON true
        ${aWhere}
      )
      SELECT * FROM all_assignments
      -- Temporarily hide college assignments in Evaluation Center (data kept in DB)
      WHERE type <> 'college'
    `;

    // 🎯 College filter on outer query
    if (collegeParamIdx) {
      query += ` AND (college_id = $${collegeParamIdx} OR type = 'unit')`;
    }

    // 🎯 Domain filter
    if (domain) {
      const domainIdx = getNextIndex(domain);
      query += ` AND (
        LOWER(course) LIKE LOWER('%' || $${domainIdx} || '%') 
        OR LOWER($${domainIdx}) LIKE '%' || LOWER(course) || '%'
        OR LOWER(raw_course) LIKE LOWER('%' || $${domainIdx} || '%')
      )`;
    }

    // 🔍 Search filter
    if (search) {
      const searchIdx = getNextIndex(`%${search}%`);
      query += ` AND LOWER(title) LIKE LOWER($${searchIdx})`;
    }

    query += ` ORDER BY created_at DESC NULLS LAST, title ASC`;

    const limitIdx = getNextIndex(pageSize);
    const offsetIdx = getNextIndex((page - 1) * pageSize);
    query = `SELECT *, COUNT(*) OVER()::int AS total_count FROM (${query}) paged LIMIT $${limitIdx} OFFSET $${offsetIdx}`;

    const { rows } = await pool.query(query, values);
    const total = rows[0]?.total_count ?? 0;
    const data = rows.map(({ total_count, ...rest }) => rest);
    res.json({
      success: true,
      data,
      pagination: {
        page,
        pageSize,
        total,
        totalPages: Math.max(1, Math.ceil(total / pageSize)),
      },
    });
  } catch (error) {
    console.error('getFilteredAssignments Error:', error);
    serverError(res, error);
  }
};

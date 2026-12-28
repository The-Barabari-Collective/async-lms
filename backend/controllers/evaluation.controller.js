const serverError = require('../utils/serverError');
const pool = require('../config/pg');
const axios = require('axios');
const { notify } = require('../services/notificationService');
const { presignS3Url } = require('../utils/s3');
const { probeUrlAccess } = require('../utils/urlPermissionGuard');
const { applyResultLevelToCriterion, computeReviewReasons } = require('../utils/reviewQueueHelper');
const OpenAI = require('openai');

const EVALUATOR_APIS = {
  JS: 'JavaScript Evaluator',
  REACT: 'React Evaluator',
  AI: 'AI / Backend Evaluator',
  VISUAL: 'Visual / DOM Evaluator',
  PYTHON: 'Python Evaluator',
  FULLSTACK: 'Fullstack Evaluator',
  EXCEL: 'Excel Spreadsheet Evaluator',
  SQL: 'SQL Database Evaluator',
  POWERBI: 'Power BI Evaluator',
};

async function presignScreenshotsList(rawShots) {
  let list = rawShots;
  if (typeof list === 'string') {
    try { list = JSON.parse(list); } catch { list = []; }
  }
  if (!Array.isArray(list) || list.length === 0) return [];
  return Promise.all(
    list.slice(0, 10).map(async (item) => {
      const url = typeof item === 'string' ? item : item?.url;
      if (!url) return null;
      return { name: item?.name || 'screenshot.png', url: await presignS3Url(url) };
    })
  ).then((arr) => arr.filter(Boolean));
}

function formatPowerBiRubricAndManifest(assignment = {}) {
  let rubricObj = assignment.rubric;
  while (typeof rubricObj === 'string') {
    try { rubricObj = JSON.parse(rubricObj); } catch { break; }
  }
  let rawManifest = assignment.test_cases || assignment.manifest;
  while (typeof rawManifest === 'string') {
    try { rawManifest = JSON.parse(rawManifest); } catch { break; }
  }
  const manifestObj = typeof rawManifest === 'object' && rawManifest !== null && !Array.isArray(rawManifest)
    ? rawManifest
    : { testCases: Array.isArray(rawManifest) ? rawManifest : [] };
  const testCasesList = Array.isArray(manifestObj.testCases) ? manifestObj.testCases : [];

  const rawCriteria = Array.isArray(rubricObj)
    ? rubricObj
    : (rubricObj && Array.isArray(rubricObj.criteria) ? rubricObj.criteria : []);
  const criteria = rawCriteria.length > 0
    ? rawCriteria.map((c, idx) => {
        const cid = c.criterion_id || c.id || `crit_${idx + 1}`;
        const cname = String(c.name || c.title || `Criterion ${idx + 1}`).trim();
        const explicitIds = Array.isArray(c.test_case_ids) ? c.test_case_ids : (Array.isArray(c.test_ids) ? c.test_ids : []);
        const matchedIds = testCasesList
          .filter((tc) =>
            (tc.criterion_id && String(tc.criterion_id) === String(cid)) ||
            (tc.criterion && String(tc.criterion).trim().toLowerCase() === cname.toLowerCase())
          )
          .map((tc) => tc.test_id)
          .filter(Boolean);
        return {
          criterion_id: cid,
          name: cname,
          weight: Number(c.weight ?? c.max_marks ?? c.points ?? 0),
          max_marks: Number(c.max_marks ?? c.weight ?? c.points ?? 0),
          test_case_ids: Array.from(new Set([...explicitIds, ...matchedIds])),
          assessment_mode: c.assessment_mode,
          ...(c.aggregation_policy ? { aggregation_policy: c.aggregation_policy } : {}),
        };
      })
    : [{ criterion_id: 'crit_1', name: 'Power BI Assessment', weight: 100, max_marks: 100, test_case_ids: testCasesList.map((t) => t.test_id).filter(Boolean) }];

  return { formattedRubric: { criteria }, manifestObj };
}

const ACCESS_FAILURE_PHRASES = [
  'private or restricted',
  'permission denied',
  'access denied',
  'anyone with the link',
  'returned an html web page instead of',
  'returned an html preview',
  'empty submission — no sql',
  'no sql content was found',
  'not public',
  'repository not found',
  'could not read username',
  'authentication failed',
];

function isAccessFailureSummary(text) {
  const lower = String(text || '').toLowerCase();
  return ACCESS_FAILURE_PHRASES.some((phrase) => lower.includes(phrase));
}

async function reconcileEvaluationRow(row, presignFn) {
  let effectiveMarks = row.marks;
  let effectiveStatus = row.status;
  let fb = row.feedback;
  let hasScoredBreakdown = false;

  if (fb) {
    if (typeof fb === 'string') {
      try { fb = JSON.parse(fb); } catch {}
    }
    if (fb && typeof fb === 'object') {
      const bList = fb.breakdown || fb.rubric_breakdown;
      if (Array.isArray(bList) && bList.length > 0) {
        const bMax = bList.reduce((acc, it) => acc + (Number(it.max ?? it.max_marks ?? it.weight ?? 0)), 0);
        const bSum = bList.reduce((acc, it) => acc + (Number(it.awarded ?? it.score ?? it.points ?? it.marks ?? 0)), 0);
        hasScoredBreakdown = bList.some((it) => Number(it?.awarded ?? it?.score ?? it?.points ?? it?.marks ?? 0) > 0);
        if (bMax > 0) {
          effectiveMarks = Math.min(100, Math.round((bSum / bMax) * 100 * 100) / 100);
        } else if (bSum > 0) {
          effectiveMarks = Math.min(100, Math.round(bSum * 100) / 100);
        }
      }
    }
  }

  const fbSummary = String(
    (typeof fb === 'object' ? (fb?.summary || fb?.message || fb?.issues?.[0]) : fb) || ''
  ).toLowerCase();
  const isAccessFailure = isAccessFailureSummary(fbSummary);

  // Heal rows previously misclassified as 'failed' because React/rubric evaluator returned status='failed' for <50% score
  if (effectiveStatus === 'failed' && (Number(effectiveMarks) > 0 || hasScoredBreakdown) && !isAccessFailure) {
    effectiveStatus = 'completed';
    if (fb && typeof fb === 'object' && typeof fb.summary === 'string' && fb.summary.startsWith('Evaluation Failed: ')) {
      fb = { ...fb, summary: fb.summary.slice('Evaluation Failed: '.length) };
    }
    if (row.id) {
      pool.query(
        `UPDATE evaluation_results SET status = 'completed', marks = $1, feedback = $2::jsonb WHERE id = $3`,
        [effectiveMarks, JSON.stringify(fb), row.id],
      ).catch(() => {});
    }
  } else if (
    effectiveStatus !== 'failed' &&
    effectiveStatus !== 'pending' &&
    effectiveStatus !== 'evaluating' &&
    effectiveStatus !== 'running' &&
    (Number(effectiveMarks) === 0 || Number(row.marks) === 0) &&
    (isAccessFailure || fbSummary.includes('evaluation failed'))
  ) {
    effectiveStatus = 'failed';
    if (row.id) {
      pool.query(`UPDATE evaluation_results SET status = 'failed' WHERE id = $1`, [row.id]).catch(() => {});
    }
  }

  return {
    ...row,
    status: effectiveStatus,
    marks: effectiveMarks,
    feedback: fb,
    review_reasons: computeReviewReasons({ ...row, marks: effectiveMarks, feedback: fb }),
    submission_link: await presignFn(row.submission_link),
    submission_file_url: await presignFn(row.submission_file_url),
  };
}

// Robust retry for internal evaluator HTTP requests to absorb brief service restarts or wakeups.
async function postToEvaluatorWithRetry(url, payload, config, maxRetries = 4) {
  let attempt = 0;
  // Normalize localhost to 127.0.0.1 to prevent Windows IPv6 (::1) dual-stack ECONNREFUSED
  let targetUrl = url ? url.replace('//localhost:', '//127.0.0.1:') : url;

  while (attempt < maxRetries) {
    try {
      return await axios.post(targetUrl, payload, config);
    } catch (err) {
      attempt++;
      const isNetworkFailure =
        !err.response &&
        (err.request ||
          err.code === 'ECONNREFUSED' ||
          err.code === 'ECONNRESET' ||
          err.message?.includes('ECONNREFUSED') ||
          (Array.isArray(err.errors) && err.errors.some((e) => e?.code === 'ECONNREFUSED')));

      if (!isNetworkFailure || attempt >= maxRetries) throw err;

      if (targetUrl.includes('localhost')) {
        targetUrl = targetUrl.replace('localhost', '127.0.0.1');
      }

      const delay = Math.min(attempt * 1500, 5000);
      console.warn(
        `Evaluator API request failed (${err.code || err.message || 'ECONNREFUSED'}), retrying in ${delay}ms (attempt ${attempt}/${maxRetries})...`
      );
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
}

function isAllowedGitUrl(urlStr) {
  if (!urlStr || typeof urlStr !== 'string') return false;
  try {
    const trimmed = urlStr.trim();
    if (!trimmed) return false;
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.toLowerCase();
    const allowed = ['github.com', 'gitlab.com', 'bitbucket.org', 'github.io'];
    return allowed.some(h => host === h || host.endsWith('.' + h));
  } catch {
    return false;
  }
}

function isAllowedSpreadsheetUrl(urlStr) {
  if (!urlStr || typeof urlStr !== 'string') return false;
  try {
    const trimmed = urlStr.trim();
    if (!trimmed) return false;
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.toLowerCase();
    const allowed = [
      'docs.google.com',
      'drive.google.com',
      'sheets.google.com',
      'onedrive.live.com',
      '1drv.ms',
      'sharepoint.com',
      'api.onedrive.com',
      'dropbox.com',
      'box.com',
      'amazonaws.com',
      'storage.googleapis.com',
    ];
    if (allowed.some(h => host === h || host.endsWith('.' + h))) return true;
    const pathLower = parsed.pathname.toLowerCase();
    return pathLower.endsWith('.xlsx') || pathLower.endsWith('.xlsm') || parsed.search.toLowerCase().includes('format=xlsx') || pathLower.includes('/root/content');
  } catch {
    return false;
  }
}

async function getSpreadsheetDownloadUrl(sub) {
  if (sub?.submission_file_url) {
    return await presignS3Url(sub.submission_file_url);
  }
  const link = (sub?.submission_link || '').trim();
  if (!link) return null;
  if (link.includes('.amazonaws.com/')) {
    return await presignS3Url(link);
  }
  if (link.includes('docs.google.com/spreadsheets')) {
    const match = link.match(/\/d\/([a-zA-Z0-9-_]+)/);
    if (match && match[1]) {
      return `https://docs.google.com/spreadsheets/d/${match[1]}/export?format=xlsx`;
    }
  }
  if (link.includes('drive.google.com')) {
    const match = link.match(/\/file\/d\/([a-zA-Z0-9_-]+)/) ||
                  link.match(/[?&]id=([a-zA-Z0-9_-]+)/) ||
                  link.match(/\/d\/([a-zA-Z0-9_-]+)/);
    if (match && match[1]) {
      return `https://drive.google.com/uc?export=download&id=${match[1]}`;
    }
  }
  if (link.includes('1drv.ms') || link.includes('onedrive.live.com')) {
    try {
      const cleanUrl = link.replace(/[?&]download=\d+/, '');
      const b64 = Buffer.from(cleanUrl, 'utf-8')
        .toString('base64')
        .replace(/=+$/, '')
        .replace(/\//g, '_')
        .replace(/\+/g, '-');
      return `https://api.onedrive.com/v1.0/shares/u!${b64}/root/content`;
    } catch {
      const separator = link.includes('?') ? '&' : '?';
      return `${link}${separator}download=1`;
    }
  }
  if (link.includes('sharepoint.com')) {
    try {
      const u = new URL(link);
      if (!u.searchParams.has('download')) {
        u.searchParams.set('download', '1');
      }
      return u.toString();
    } catch {
      const separator = link.includes('?') ? '&' : '?';
      return `${link}${separator}download=1`;
    }
  }
  return link;
}

function isAllowedSqlUrl(urlStr) {
  if (!urlStr || typeof urlStr !== 'string') return false;
  try {
    const trimmed = urlStr.trim();
    if (!trimmed) return false;
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.toLowerCase();
    // Reject loopback / private IP immediately
    if (
      host === 'localhost' ||
      host === '127.0.0.1' ||
      host === '::1' ||
      host.startsWith('127.') ||
      host.startsWith('192.168.') ||
      host.startsWith('10.') ||
      /^172\.(1[6-9]|2[0-9]|3[0-1])\./.test(host)
    ) {
      return false;
    }
    // 1. Google Drive / Docs
    if (host.includes('drive.google.com') || host.includes('docs.google.com')) return true;
    // 2. OneDrive / SharePoint / Dropbox
    if (['onedrive.live.com', '1drv.ms', 'sharepoint.com', 'dropbox.com'].some(h => host === h || host.endsWith('.' + h))) return true;
    // 3. Git hosts (GitHub, GitLab, Bitbucket)
    if (isAllowedGitUrl(trimmed)) return true;
    // 4. Direct file extensions (.sql, .txt)
    const pathLower = parsed.pathname.toLowerCase();
    if (pathLower.endsWith('.sql') || pathLower.endsWith('.txt')) return true;
    // 5. Cloud storage / presigned URLs
    if (host.includes('amazonaws.com') || host.includes('s3') || host.includes('storage.googleapis.com') || host.includes('blob.core.windows.net')) return true;
    return true; // Accept any valid http/https URL that might host an SQL submission file
  } catch {
    return false;
  }
}

async function getSqlDownloadUrl(sub) {
  if (sub?.submission_file_url) {
    return await presignS3Url(sub.submission_file_url);
  }
  const link = (sub?.submission_link || '').trim();
  if (!link) return null;
  if (link.includes('.amazonaws.com/')) {
    return await presignS3Url(link);
  }
  // Convert Google Drive view / share links to direct raw download URL
  if (link.includes('drive.google.com') || link.includes('docs.google.com')) {
    const match = link.match(/\/file\/d\/([a-zA-Z0-9_-]+)/) ||
                  link.match(/[?&]id=([a-zA-Z0-9_-]+)/) ||
                  link.match(/\/d\/([a-zA-Z0-9_-]+)/);
    if (match && match[1]) {
      return `https://drive.google.com/uc?export=download&id=${match[1]}`;
    }
  }
  // Convert GitHub blob links directly to raw file download URL
  if (link.includes('github.com') && link.includes('/blob/')) {
    const blobMatch = link.match(/github\.com\/([^/]+)\/([^/]+)\/blob\/([^/]+)\/(.+)$/i);
    if (blobMatch) {
      const [, owner, repo, branch, filePath] = blobMatch;
      return `https://raw.githubusercontent.com/${owner}/${repo}/${branch}/${filePath}`;
    }
  }
  if (link.includes('raw.githubusercontent.com')) {
    return link;
  }
  if (link.includes('.github.io')) {
    try {
      const parsed = new URL(link);
      const host = parsed.hostname.toLowerCase();
      if (host.endsWith('.github.io')) {
        const username = host.replace('.github.io', '');
        const pathParts = parsed.pathname.split('/').filter(Boolean);
        const repo = pathParts[0] || `${username}.github.io`;
        return `https://github.com/${username}/${repo}`;
      }
    } catch {}
  }
  return link;
}

function isAllowedVisualUrl(urlStr) {
  if (!urlStr || typeof urlStr !== 'string') return false;
  try {
    const trimmed = urlStr.trim();
    if (!trimmed) return false;
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.toLowerCase();

    // 1. Immediately reject localhost, loopback, and private network IPs (e.g. Live Server on student laptop)
    if (
      host === 'localhost' ||
      host === '127.0.0.1' ||
      host === '::1' ||
      host.startsWith('127.') ||
      host.startsWith('192.168.') ||
      host.startsWith('10.') ||
      /^172\.(1[6-9]|2[0-9]|3[0-1])\./.test(host)
    ) {
      return false;
    }

    // 2. Allowed Git repositories (including github.com, gitlab.com, bitbucket.org, and *.github.io)
    if (isAllowedGitUrl(trimmed)) return true;

    // 3. Direct downloadable zip archives on trusted cloud storage
    const pathLower = parsed.pathname.toLowerCase();
    if (
      (pathLower.endsWith('.zip') || pathLower.endsWith('.tar.gz')) &&
      (host.includes('amazonaws.com') || host.includes('storage.googleapis.com') || host.includes('blob.core.windows.net'))
    ) {
      return true;
    }

    // Explicitly reject web cloud drives (OneDrive, Dropbox, etc.), local live servers, and non-git sites
    return false;
  } catch {
    return false;
  }
}

async function getVisualDownloadUrl(sub) {
  if (sub?.submission_file_url) {
    return await presignS3Url(sub.submission_file_url);
  }
  const link = (sub?.submission_link || '').trim();
  if (!link) return null;
  if (link.includes('.amazonaws.com/')) {
    return await presignS3Url(link);
  }
  if (link.includes('drive.google.com') || link.includes('docs.google.com')) {
    const match = link.match(/\/file\/d\/([a-zA-Z0-9_-]+)/) ||
                  link.match(/[?&]id=([a-zA-Z0-9_-]+)/) ||
                  link.match(/\/d\/([a-zA-Z0-9_-]+)/);
    if (match && match[1]) {
      return `https://drive.google.com/uc?export=download&id=${match[1]}`;
    }
  }
  if (link.includes('github.com') && link.includes('/blob/')) {
    const match = link.match(/^(https?:\/\/github\.com\/[^/]+\/[^/]+)(?:\/blob\/.*)?/i);
    if (match && match[1]) {
      return match[1];
    }
  }
  if (link.includes('raw.githubusercontent.com')) {
    try {
      const parsed = new URL(link);
      const parts = parsed.pathname.split('/').filter(Boolean);
      if (parts.length >= 2) {
        return `https://github.com/${parts[0]}/${parts[1]}`;
      }
    } catch {}
  }
  if (link.includes('.github.io')) {
    try {
      const parsed = new URL(link);
      const host = parsed.hostname.toLowerCase();
      if (host.endsWith('.github.io')) {
        const username = host.replace('.github.io', '');
        const pathParts = parsed.pathname.split('/').filter(Boolean);
        const repo = pathParts[0] || `${username}.github.io`;
        return `https://github.com/${username}/${repo}`;
      }
    } catch {}
  }
  return link;
}

function isAllowedPythonUrl(urlStr) {
  if (!urlStr || typeof urlStr !== 'string') return false;
  try {
    const trimmed = urlStr.trim();
    if (!trimmed) return false;
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.toLowerCase();
    // Reject loopback / private IP immediately
    if (
      host === 'localhost' ||
      host === '127.0.0.1' ||
      host === '::1' ||
      host.startsWith('127.') ||
      host.startsWith('192.168.') ||
      host.startsWith('10.') ||
      /^172\.(1[6-9]|2[0-9]|3[0-1])\./.test(host)
    ) {
      return false;
    }
    if (host.includes('drive.google.com') || host.includes('docs.google.com')) return true;
    if (['onedrive.live.com', '1drv.ms', 'sharepoint.com', 'dropbox.com'].some(h => host === h || host.endsWith('.' + h))) return true;
    if (isAllowedGitUrl(trimmed)) return true;
    const pathLower = parsed.pathname.toLowerCase();
    if (pathLower.endsWith('.py') || pathLower.endsWith('.zip') || pathLower.endsWith('.tar.gz') || pathLower.endsWith('.txt')) return true;
    if (host.includes('amazonaws.com') || host.includes('s3') || host.includes('storage.googleapis.com') || host.includes('blob.core.windows.net')) return true;
    return true;
  } catch {
    return false;
  }
}

async function getPythonDownloadUrl(sub) {
  if (sub?.submission_file_url) {
    return await presignS3Url(sub.submission_file_url);
  }
  const link = (sub?.submission_link || '').trim();
  if (!link) return null;
  if (link.includes('.amazonaws.com/')) {
    return await presignS3Url(link);
  }
  if (link.includes('drive.google.com') || link.includes('docs.google.com')) {
    const match = link.match(/\/file\/d\/([a-zA-Z0-9_-]+)/) ||
                  link.match(/[?&]id=([a-zA-Z0-9_-]+)/) ||
                  link.match(/\/d\/([a-zA-Z0-9_-]+)/);
    if (match && match[1]) {
      return `https://drive.google.com/uc?export=download&id=${match[1]}`;
    }
  }
  if (link.includes('github.com') && link.includes('/blob/')) {
    const match = link.match(/^(https?:\/\/github\.com\/[^/]+\/[^/]+)(?:\/blob\/.*)?/i);
    if (match && match[1]) {
      return match[1];
    }
  }
  if (link.includes('raw.githubusercontent.com')) {
    try {
      const parsed = new URL(link);
      const parts = parsed.pathname.split('/').filter(Boolean);
      if (parts.length >= 2) {
        return `https://github.com/${parts[0]}/${parts[1]}`;
      }
    } catch {}
  }
  if (link.includes('.github.io')) {
    try {
      const parsed = new URL(link);
      const host = parsed.hostname.toLowerCase();
      if (host.endsWith('.github.io')) {
        const username = host.replace('.github.io', '');
        const pathParts = parsed.pathname.split('/').filter(Boolean);
        const repo = pathParts[0] || `${username}.github.io`;
        return `https://github.com/${username}/${repo}`;
      }
    } catch {}
  }
  return link;
}

function resolveEvaluatorType(evaluation, assignment = null) {
  // If the assignment has an explicit evaluator_type configured (e.g. VISUAL, EXCEL, SQL, PYTHON, REACT),
  // that is the primary source of truth for what kind of assignment this is.
  const assignType = (assignment?.evaluator_type || '').toString().trim().toUpperCase();
  const evalType = (evaluation?.evaluator_type || evaluation?.assignment_evaluator_type || '').toString().trim().toUpperCase();

  let type = '';
  if (assignType && !['NONE', 'AI', 'JS', 'BACKEND'].includes(assignType)) {
    type = assignType;
  } else if (evalType && !['NONE', 'AI', 'JS', 'BACKEND'].includes(evalType)) {
    type = evalType;
  } else {
    type = assignType || evalType || '';
  }

  // If type is not explicitly set, or is generic fallback ('JS', 'NONE', 'AI', 'BACKEND'),
  // verify against rubric, test cases, feedback, and assignment title to ensure correct evaluator matching.
  if (!type || type === 'NONE' || type === 'JS' || type === 'AI' || type === 'BACKEND') {
    const testCasesStr = typeof (assignment?.test_cases || evaluation?.test_cases) === 'string'
      ? (assignment?.test_cases || evaluation?.test_cases)
      : JSON.stringify(assignment?.test_cases || evaluation?.test_cases || '');
    const rubricStr = typeof (assignment?.rubric || evaluation?.rubric) === 'string'
      ? (assignment?.rubric || evaluation?.rubric)
      : JSON.stringify(assignment?.rubric || evaluation?.rubric || '');
    const titleStr = (assignment?.title || evaluation?.assignment_name || '').toLowerCase();
    const instrStr = (assignment?.instructions || evaluation?.instructions || '').toLowerCase();
    const unitStr = (assignment?.unit_title || evaluation?.unit_title || assignment?.topic_title || '').toLowerCase();
    const subjectStr = (assignment?.subject_name || evaluation?.subject_name || '').toLowerCase();
    
    // Also inspect feedback / breakdown if evaluation contains results or feedback
    let feedbackStr = '';
    if (evaluation?.results && Array.isArray(evaluation.results)) {
      feedbackStr = JSON.stringify(evaluation.results.map(r => r.feedback || ''));
    } else if (evaluation?.feedback) {
      feedbackStr = typeof evaluation.feedback === 'string' ? evaluation.feedback : JSON.stringify(evaluation.feedback);
    }

    const combined = (testCasesStr + ' ' + rubricStr + ' ' + titleStr + ' ' + instrStr + ' ' + unitStr + ' ' + subjectStr + ' ' + feedbackStr).toLowerCase();

    if (
      combined.includes('power bi') ||
      combined.includes('powerbi') ||
      combined.includes('.pbix') ||
      combined.includes('dax') ||
      combined.includes('power query') ||
      combined.includes('datamashup')
    ) {
      type = 'POWERBI';
    } else if (
      combined.includes('formula_range_check') ||
      combined.includes('acceptedfunctions') ||
      combined.includes('openxml') ||
      combined.includes('vlookup') ||
      combined.includes('pivot_check') ||
      combined.includes('excel') ||
      combined.includes('spreadsheet') ||
      combined.includes('.xlsx') ||
      combined.includes('.csv') ||
      combined.includes('sumif')
    ) {
      type = 'EXCEL';
    } else if (
      subjectStr.includes('sql') ||
      unitStr.includes('database') ||
      unitStr.includes('sql') ||
      combined.includes('inner join') ||
      combined.includes('left join') ||
      combined.includes('right join') ||
      combined.includes('full outer') ||
      combined.includes('cross join') ||
      combined.includes('referencequery') ||
      combined.includes('astrequirements') ||
      combined.includes('setupsql') ||
      combined.includes('query_only') ||
      combined.includes('data modeling') ||
      combined.includes('data model') ||
      combined.includes('create table') ||
      combined.includes('alter table') ||
      combined.includes('create index') ||
      combined.includes('foreign key') ||
      combined.includes('primary key') ||
      combined.includes('database') ||
      combined.includes('schema') ||
      combined.includes('ddl') ||
      combined.includes('.sql') ||
      combined.includes('join ') ||
      combined.includes('sql') ||
      combined.includes('select ')
    ) {
      type = 'SQL';
    } else if (
      combined.includes('def ') ||
      combined.includes('pytest') ||
      combined.includes('python') ||
      combined.includes('.py')
    ) {
      type = 'PYTHON';
    } else if (
      combined.includes('components render correctly') ||
      combined.includes('state updates') ||
      combined.includes('props handling') ||
      combined.includes('react') ||
      combined.includes('.jsx') ||
      combined.includes('.tsx')
    ) {
      type = 'REACT';
    } else if (
      combined.includes('semantic html') ||
      combined.includes('html') ||
      combined.includes('css') ||
      combined.includes('visual') ||
      combined.includes('website') ||
      combined.includes('webpage') ||
      combined.includes('web page') ||
      combined.includes('.html') ||
      combined.includes('.css') ||
      combined.includes('flexbox') ||
      combined.includes('stylesheet') ||
      combined.includes('poster')
    ) {
      type = 'VISUAL';
    } else if (
      combined.includes('api endpoints') ||
      combined.includes('controller logic') ||
      combined.includes('database operations')
    ) {
      type = 'AI';
    }
  }

  return type || 'JS';
}

exports.runEvaluation = async (req, res) => {
  const { assignmentId, projectId, evaluatorType: reqEvaluatorType, scope = 'pending' } = req.body;
  const targetId = projectId || assignmentId;

  if (!targetId) {
    return res.status(400).json({ success: false, message: 'Assignment or Project ID is required' });
  }

  let client = await pool.connect();
  try {
    await client.query('BEGIN');

    let assignment = null;
    let isCollegeAssignment = false;
    let isProject = false;

    // 0. If projectId is explicitly provided, fetch project
    if (projectId) {
      const projRes = await client.query(
        `SELECT p.id, p.title, p.evaluator_type, p.test_cases, p.rubric, p.max_score, 'project' as type, t.subject_id
         FROM projects p
         JOIN topics t ON p.topic_id = t.id
         WHERE p.id = $1`,
        [projectId],
      );
      assignment = projRes.rows[0];
      if (assignment) isProject = true;
    }

    if (!assignment && assignmentId) {
      // 1. Try fetching from curriculum assignments first
      let assignmentRes = await client.query(
        `SELECT a.id, a.title, a.evaluator_type, a.test_cases, a.rubric, 'unit' as type, t.subject_id
         FROM assignments a
         JOIN units u ON a.unit_id = u.id
         JOIN topics t ON u.topic_id = t.id
         WHERE a.id = $1`,
        [assignmentId],
      );

      assignment = assignmentRes.rows[0];

      // 2. If not found, try facilitator-created college assignments
      if (!assignment) {
        assignmentRes = await client.query(
          `SELECT id, title, evaluator_type, test_cases, rubric, 'college' as type, college_id, created_by, course
           FROM college_assignments
           WHERE id = $1`,
          [assignmentId],
        );
        assignment = assignmentRes.rows[0];
        isCollegeAssignment = !!assignment;
      }

      // 3. Fallback: check if assignmentId was actually a projectId
      if (!assignment) {
        const projRes = await client.query(
          `SELECT p.id, p.title, p.evaluator_type, p.test_cases, p.rubric, p.max_score, 'project' as type, t.subject_id
           FROM projects p
           JOIN topics t ON p.topic_id = t.id
           WHERE p.id = $1`,
          [assignmentId],
        );
        assignment = projRes.rows[0];
        if (assignment) isProject = true;
      }
    }

    if (!assignment) {
      throw new Error('Assignment or Project not found');
    }

    // Guard facilitator access
    if (req.user.role === 'facilitator') {
      const subjectIds = req.user.subject_ids || [];
      const collegeIds = req.user.college_ids || [];
      if (isProject || !isCollegeAssignment) {
        if (!subjectIds.includes(assignment.subject_id)) {
          throw new Error('Access denied: Item does not belong to your assigned subjects');
        }
      } else {
        if (!collegeIds.includes(assignment.college_id)) {
          throw new Error('Access denied: Assignment belongs to a college not assigned to you');
        }
        const isAuthor = assignment.created_by === req.user.id;
        let isSubjectAssigned = assignment.course === 'General';
        if (!isSubjectAssigned && assignment.course && subjectIds.length > 0) {
          const check = await client.query(
            `SELECT 1 FROM subjects 
             WHERE (id::text = $1 OR slug = $1 OR name = $1) 
               AND id = ANY($2::uuid[]) AND is_deleted = false`,
            [assignment.course, subjectIds],
          );
          isSubjectAssigned = check.rows.length > 0;
        }
        if (!isAuthor && !isSubjectAssigned) {
          throw new Error('Access denied: Assignment does not belong to your assigned subjects');
        }
      }
    }

    // 3. Get submissions from the correct table.
    // scope: 'pending' (default) evaluates only submissions with no completed
    // result yet; 'all' re-evaluates every submission regardless of history.
    const scopeFilter =
      scope === 'pending'
        ? ` AND s.id NOT IN (
              SELECT r.submission_id FROM evaluation_results r
              JOIN evaluations e ON r.evaluation_id = e.id
              WHERE (e.assignment_id = $1 OR e.college_assignment_id = $1 OR e.project_id = $1) AND r.status = 'completed'
            )`
        : '';

    const subParams = [targetId];
    let facSubFilter = '';
    if (req.user.role === 'facilitator') {
      subParams.push(req.user.college_ids || []);
      facSubFilter = ` AND sp.college_id = ANY($${subParams.length}::uuid[])`;
    }

    const queryStr = isProject
      ? `SELECT
          s.id as submission_id,
          s.submission_link,
          s.user_id,
          u.full_name as student_name
         FROM project_submissions s
         JOIN users u ON s.user_id = u.id
         JOIN student_profiles sp ON sp.user_id = u.id
         WHERE s.project_id = $1${scopeFilter}${facSubFilter}`
      : isCollegeAssignment
      ? `SELECT
          s.id as submission_id,
          s.submission_type,
          s.submission_link,
          s.submission_file_url,
          s.submission_file_name,
          s.student_id as user_id,
          u.full_name as student_name
         FROM college_assignment_submissions s
         JOIN users u ON s.student_id = u.id
         JOIN student_profiles sp ON sp.user_id = u.id
         WHERE s.assignment_id = $1${scopeFilter}${facSubFilter}`
      : `SELECT
          s.id as submission_id,
          s.submission_type,
          s.submission_link,
          s.submission_file_url,
          s.submission_file_name,
          s.user_id,
          u.full_name as student_name
         FROM assignment_submissions s
         JOIN users u ON s.user_id = u.id
         JOIN student_profiles sp ON sp.user_id = u.id
         WHERE s.assignment_id = $1${scopeFilter}${facSubFilter}`;

    const submissionsRes = await client.query(queryStr, subParams);
    const submissions = submissionsRes.rows;

    if (!submissions.length) {
      throw new Error('No submissions found to evaluate');
    }

    let evaluatorType = reqEvaluatorType || assignment.evaluator_type;
    evaluatorType = resolveEvaluatorType({
      evaluator_type: evaluatorType,
      test_cases: assignment.test_cases,
      rubric: assignment.rubric,
      assignment_name: assignment.title,
    }, assignment);

    //  Create evaluation
    const evalRes = await client.query(
      isProject
        ? `INSERT INTO evaluations
           (project_id, evaluator_type, status, total_submissions)
           VALUES ($1, $2, 'running', $3)
           RETURNING *`
        : isCollegeAssignment
        ? `INSERT INTO evaluations
           (college_assignment_id, evaluator_type, status, total_submissions)
           VALUES ($1, $2, 'running', $3)
           RETURNING *`
        : `INSERT INTO evaluations
           (assignment_id, evaluator_type, status, total_submissions)
           VALUES ($1, $2, 'running', $3)
           RETURNING *`,
      [targetId, evaluatorType, submissions.length],
    );

    const evaluation = evalRes.rows[0];

    // Tier 1 Carry-Forward: If scope is 'pending', copy forward prior completed/failed results
    if (scope === 'pending') {
      const currentSubIds = submissions.map((s) => s.submission_id || s.id).filter(Boolean);
      const currentStudentIds = submissions.map((s) => s.user_id || s.student_id).filter(Boolean);
      const targetCol = isProject
        ? 'e.project_id'
        : isCollegeAssignment
        ? 'e.college_assignment_id'
        : 'e.assignment_id';
      const carryForwardRes = await client.query(
        `INSERT INTO evaluation_results (
          evaluation_id, submission_id, student_id, student_name, job_id, status, marks, feedback, status_url, created_at
        )
        SELECT 
          $1, 
          prev.submission_id, 
          prev.student_id, 
          prev.student_name, 
          prev.job_id, 
          prev.status, 
          prev.marks, 
          prev.feedback, 
          prev.status_url, 
          prev.created_at
        FROM (
          SELECT DISTINCT ON (COALESCE(r.student_id, r.submission_id)) r.*
          FROM evaluation_results r
          JOIN evaluations e ON r.evaluation_id = e.id
          WHERE ${targetCol} = $2::uuid
            AND r.status IN ('completed', 'failed')
            AND r.submission_id != ALL($3::uuid[])
            AND (r.student_id IS NULL OR r.student_id != ALL($4::uuid[]))
            AND (
              r.submission_id IS NULL OR r.submission_id IN (
                SELECT id FROM ${isCollegeAssignment ? 'college_assignment_submissions' : isProject ? 'project_submissions' : 'assignment_submissions'}
                WHERE ${isCollegeAssignment ? 'assignment_id' : isProject ? 'project_id' : 'assignment_id'} = $2::uuid
              )
            )
          ORDER BY COALESCE(r.student_id, r.submission_id), e.created_at DESC, r.created_at DESC
        ) prev
        ON CONFLICT (evaluation_id, submission_id) DO NOTHING
        RETURNING id`,
        [evaluation.id, targetId, currentSubIds, currentStudentIds]
      );
      const carriedOverCount = carryForwardRes.rowCount || 0;
      if (carriedOverCount > 0) {
        const totalCohortCount = submissions.length + carriedOverCount;
        await client.query(
          `UPDATE evaluations SET total_submissions = $1 WHERE id = $2`,
          [totalCohortCount, evaluation.id]
        );
        evaluation.total_submissions = totalCohortCount;
      }
    }

    //validation
    if (evaluatorType === 'JS' && !assignment.test_cases) {
      throw new Error('Test cases missing for JS evaluator');
    }
    if (evaluatorType === 'REACT' && !assignment.rubric) {
      throw new Error('Rubric missing for REACT evaluator');
    }

    const evaluatorUrl = `${process.env.CENTRAL_EVALUATOR_URL || 'http://127.0.0.1:4000'}/evaluate`;
    const evaluatorApiKey = process.env.CENTRAL_EVALUATOR_API_KEY;

    console.log('Evaluator service api & key: ', evaluatorUrl, evaluatorApiKey);

    let isMock = false;
    let jobIdsAndLinks = []; // { jobId, statusUrl, submissionId, studentName, studentId }

    try {
      const isExcelEvaluation = (evaluatorType === 'EXCEL' || evaluatorType === 'excel');
      const isPowerBiEvaluation = (evaluatorType === 'POWERBI' || evaluatorType === 'powerbi');
      const isSqlEvaluation = (evaluatorType === 'SQL' || evaluatorType === 'sql');
      const isVisualEvaluation = (evaluatorType === 'VISUAL' || evaluatorType === 'visual');
      const isPythonEvaluation = (evaluatorType === 'PYTHON' || evaluatorType === 'python');

      // Filter submissions based on evaluator requirements
      let validSubmissions = [];
      let nonGitSubmissions = [];
      let invalidSubmissions = [];

      if (isPowerBiEvaluation) {
        validSubmissions = submissions.filter(
          (s) => !!(s.submission_file_url || s.submission_link)
        );
        invalidSubmissions = submissions.filter(
          (s) => !s.submission_file_url && !s.submission_link
        );
      } else if (isExcelEvaluation) {
        validSubmissions = submissions.filter(
          (s) => !!(s.submission_file_url || (s.submission_link && isAllowedSpreadsheetUrl(s.submission_link)))
        );
        invalidSubmissions = submissions.filter(
          (s) => !(s.submission_file_url || (s.submission_link && isAllowedSpreadsheetUrl(s.submission_link)))
        );
      } else if (isSqlEvaluation) {
        validSubmissions = submissions.filter(
          (s) => !!(s.sql_text || s.sqlText || s.submission_file_url || (s.submission_link && isAllowedSqlUrl(s.submission_link)) || (s.ideFiles && s.ideFiles.length > 0))
        );
        invalidSubmissions = submissions.filter(
          (s) => !(s.sql_text || s.sqlText || s.submission_file_url || (s.submission_link && isAllowedSqlUrl(s.submission_link)) || (s.ideFiles && s.ideFiles.length > 0))
        );
      } else if (isVisualEvaluation) {
        validSubmissions = submissions.filter(
          (s) => !!(s.submission_file_url || (s.submission_link && isAllowedVisualUrl(s.submission_link)) || (s.ideFiles && s.ideFiles.length > 0))
        );
        invalidSubmissions = submissions.filter(
          (s) => !(s.submission_file_url || (s.submission_link && isAllowedVisualUrl(s.submission_link)) || (s.ideFiles && s.ideFiles.length > 0))
        );
      } else if (isPythonEvaluation) {
        validSubmissions = submissions.filter(
          (s) => !!(s.code || s.python_text || s.submission_file_url || (s.submission_link && isAllowedPythonUrl(s.submission_link)) || (s.ideFiles && s.ideFiles.length > 0))
        );
        invalidSubmissions = submissions.filter(
          (s) => !(s.code || s.python_text || s.submission_file_url || (s.submission_link && isAllowedPythonUrl(s.submission_link)) || (s.ideFiles && s.ideFiles.length > 0))
        );
      } else {
        validSubmissions = submissions.filter(
          (s) =>
            ((s.submission_type === 'github' || (!s.submission_type && s.submission_link)) && !!s.submission_link && isAllowedGitUrl(s.submission_link)) ||
            (s.submission_type === 'file' && !!s.submission_file_url) ||
            (!s.submission_link && !!s.submission_file_url) ||
            !!s.submission_file_url
        );
        nonGitSubmissions = submissions.filter(
          (s) =>
            s.submission_type &&
            s.submission_type !== 'github' &&
            s.submission_type !== 'file' &&
            !s.submission_file_url
        );
        invalidSubmissions = submissions.filter(
          (s) =>
            !validSubmissions.includes(s) && !nonGitSubmissions.includes(s)
        );
      }

      if (nonGitSubmissions.length > 0) {
        // Queue non-git submissions for manual facilitator review
        for (const nonGit of nonGitSubmissions) {
          const typeName = nonGit.submission_type || 'File';
          const pendingFeedback = JSON.stringify({
            summary: `${typeName.toUpperCase()} submission queued for manual facilitator review.`,
            strengths: [],
            issues: [],
            breakdown: [],
          });
          await client.query(
            `INSERT INTO evaluation_results
             (evaluation_id, submission_id, student_id, student_name, status, marks, feedback)
             VALUES ($1, $2, $3, $4, 'pending', 0, $5::jsonb)
             ON CONFLICT (evaluation_id, submission_id) DO UPDATE
             SET status = 'pending', marks = 0, feedback = EXCLUDED.feedback`,
            [
              evaluation.id,
              nonGit.submission_id || nonGit.id,
              nonGit.user_id || nonGit.student_id,
              nonGit.student_name,
              pendingFeedback,
            ],
          );
        }
      }

      if (invalidSubmissions.length > 0) {
        console.warn(
          `Skipped ${invalidSubmissions.length} submissions due to missing or non-git repoUrl.`,
        );
        // Instantly mark them as failed in the DB
        for (const invalid of invalidSubmissions) {
          let reason = isExcelEvaluation
            ? 'No spreadsheet URL or file provided by student.'
            : isSqlEvaluation
            ? 'No SQL query, file, Google Drive link, or repository provided by student.'
            : isVisualEvaluation
            ? 'No HTML/CSS/JS file, Google Drive link, or repository provided by student.'
            : isPythonEvaluation
            ? 'No Python script, file, Google Drive link, or repository provided by student.'
            : 'No repository URL provided by student.';
          if (invalid.submission_link) {
            try {
              const h = new URL(invalid.submission_link).hostname;
              reason = isExcelEvaluation
                ? `Invalid spreadsheet host (${h}). Submissions must be a Google Sheets link, OneDrive/SharePoint, or direct .xlsx file.`
                : isSqlEvaluation
                ? `Invalid SQL submission source (${h}). Submissions must be a .sql file, Google Drive share link, or git repository.`
                : isVisualEvaluation
                ? `Invalid visual submission source (${h}). Submissions must be a zip archive, Google Drive share link, or git repository.`
                : isPythonEvaluation
                ? `Invalid Python submission source (${h}). Submissions must be a .py file, Google Drive share link, or git repository.`
                : `Invalid repository host (${h}). Submissions must be a public repository on GitHub, GitLab, or Bitbucket.`;
            } catch {
              reason = isExcelEvaluation
                ? 'Invalid spreadsheet URL format.'
                : isSqlEvaluation
                ? 'Invalid SQL URL format.'
                : isVisualEvaluation
                ? 'Invalid visual submission URL format.'
                : isPythonEvaluation
                ? 'Invalid Python submission URL format.'
                : 'Invalid repository URL format. Must be a valid HTTP/HTTPS git repository URL.';
            }
          }
          const failFeedback = JSON.stringify({
            summary: reason,
            strengths: [],
            issues: [reason],
            breakdown: [],
          });
          await client.query(
            `INSERT INTO evaluation_results
             (evaluation_id, submission_id, student_id, student_name, status, marks, feedback)
             VALUES ($1, $2, $3, $4, 'failed', 0, $5::jsonb)
             ON CONFLICT (evaluation_id, submission_id) DO UPDATE
             SET status = 'failed', marks = 0, feedback = EXCLUDED.feedback`,
            [
              evaluation.id,
              invalid.submission_id || invalid.id,
              invalid.user_id || invalid.student_id,
              invalid.student_name,
              failFeedback,
            ],
          );
        }
      }

      if (validSubmissions.length === 0 && nonGitSubmissions.length > 0) {
        // All submissions were non-git and queued for manual review
        await client.query(
          `UPDATE evaluations SET status = 'completed', updated_at = NOW() WHERE id = $1`,
          [evaluation.id],
        );
        await client.query('COMMIT');
        return res.json({
          success: true,
          message: 'Submissions recorded and queued for manual facilitator review.',
          data: { evaluationId: evaluation.id },
        });
      }

      if (validSubmissions.length === 0) {
        throw new Error(
          'No valid submissions with repository links found to evaluate.',
        );
      }

      // Pre-insert validSubmissions with pending status so they are visible immediately
      for (const valid of validSubmissions) {
        await client.query(
          `INSERT INTO evaluation_results
           (evaluation_id, submission_id, student_id, student_name, status, marks, feedback)
           VALUES ($1, $2, $3, $4, 'pending', 0, '{}'::jsonb)
           ON CONFLICT (evaluation_id, submission_id) DO UPDATE
           SET status = 'pending', marks = 0`,
          [
            evaluation.id,
            valid.submission_id || valid.id,
            valid.user_id || valid.student_id,
            valid.student_name,
          ],
        );
      }

      // COMMIT database transaction and release connection BEFORE making external network calls!
      await client.query('COMMIT');
      client.release();
      client = null;

      // Create payloads based on evaluator type capabilities
      // visual, javascript, and excel accept batch arrays. backend and react accept singles.
      if (evaluatorType === 'POWERBI' || evaluatorType === 'powerbi') {
        const { formattedRubric, manifestObj } = formatPowerBiRubricAndManifest(assignment);

        const payload = {
          type: 'powerbi',
          submissions: await Promise.all(
            validSubmissions.map(async (s) => ({
              submissionId: s.submission_id || s.id,
              fileUrl: s.submission_file_url
                ? await presignS3Url(s.submission_file_url)
                : (s.submission_link ? await presignS3Url(s.submission_link) : null),
              screenshots: await presignScreenshotsList(s.screenshots),
              studentName: s.student_name,
              studentId: s.user_id || s.student_id,
            }))
          ),
          rubric: formattedRubric,
          manifest: manifestObj,
          testCases: manifestObj.testCases || [],
          assignmentId: targetId,
          assignmentTitle: assignment.title,
          skipCache: true,
          reEvaluate: true,
        };

        const response = await postToEvaluatorWithRetry(evaluatorUrl, payload, {
          headers: { 'x-api-key': evaluatorApiKey },
          timeout: 45000,
        });
        const jobs = response.data.jobs || [response.data];
        jobs.forEach((job, index) => {
          jobIdsAndLinks.push({
            jobId: job.jobId || job.id,
            statusUrl: job.statusUrl,
            submissionId: validSubmissions[index].submission_id || validSubmissions[index].id,
            studentName: validSubmissions[index].student_name,
            studentId: validSubmissions[index].user_id || validSubmissions[index].student_id,
          });
        });
      } else if (evaluatorType === 'EXCEL' || evaluatorType === 'excel') {
        let formattedRubric;
        if (assignment.rubric && Array.isArray(assignment.rubric)) {
          formattedRubric = { criteria: assignment.rubric };
        } else if (
          assignment.rubric &&
          assignment.rubric.criteria &&
          Array.isArray(assignment.rubric.criteria)
        ) {
          formattedRubric = assignment.rubric;
        } else {
          formattedRubric = {
            criteria: [{ name: 'Standard Grading', weight: 100 }],
          };
        }

        let rawTestCases = assignment.test_cases;
        while (typeof rawTestCases === 'string') {
          try {
            rawTestCases = JSON.parse(rawTestCases);
          } catch (e) {
            break;
          }
        }

        const payload = {
          type: 'excel',
          submissions: await Promise.all(
            validSubmissions.map(async (s) => ({
              submissionId: s.submission_id || s.id,
              fileUrl: await getSpreadsheetDownloadUrl(s),
              studentName: s.student_name,
              studentId: s.user_id || s.student_id,
            }))
          ),
          rubric: formattedRubric,
          testCases: Array.isArray(rawTestCases) ? rawTestCases : (rawTestCases?.testCases || []),
          assignmentId: targetId,
          assignmentTitle: assignment.title,
          skipCache: true,
          reEvaluate: true,
        };

        const response = await postToEvaluatorWithRetry(evaluatorUrl, payload, {
          headers: { 'x-api-key': evaluatorApiKey },
          timeout: 45000,
        });

        const jobs = response.data.jobs || [response.data];
        jobs.forEach((job, index) => {
          jobIdsAndLinks.push({
            jobId: job.jobId || job.id,
            statusUrl: job.statusUrl,
            submissionId:
              validSubmissions[index].submission_id ||
              validSubmissions[index].id,
            studentName: validSubmissions[index].student_name,
            studentId:
              validSubmissions[index].user_id ||
              validSubmissions[index].student_id,
          });
        });
      } else if (evaluatorType === 'SQL' || evaluatorType === 'sql') {
        let formattedRubric;
        if (assignment.rubric && Array.isArray(assignment.rubric)) {
          formattedRubric = { criteria: assignment.rubric };
        } else if (
          assignment.rubric &&
          assignment.rubric.criteria &&
          Array.isArray(assignment.rubric.criteria)
        ) {
          formattedRubric = assignment.rubric;
        } else {
          formattedRubric = {
            criteria: [{ name: 'SQL Query & Schema Verification', weight: 100 }],
          };
        }

        let rawManifest = assignment.test_cases || assignment.manifest;
        while (typeof rawManifest === 'string') {
          try {
            rawManifest = JSON.parse(rawManifest);
          } catch (e) {
            break;
          }
        }

        const manifestObj = typeof rawManifest === 'object' && rawManifest !== null ? { ...rawManifest } : {};
        const parsedTestCases = Array.isArray(rawManifest) ? rawManifest : (rawManifest?.testCases || []);
        const hasSqlManifestConfig =
          parsedTestCases.length > 0 ||
          Boolean(manifestObj.referenceQuery && String(manifestObj.referenceQuery).trim()) ||
          Boolean((manifestObj.referenceScript || manifestObj.referenceSql || manifestObj.referenceDdl || '').trim());

        if (!hasSqlManifestConfig) {
          return res.status(400).json({
            error: 'SQL evaluation test cases / manifest are missing for this assignment. Please generate or configure test cases before running evaluation.',
          });
        }

        if (!manifestObj.mode) {
          const combinedMeta = `${assignment.title || ''} ${JSON.stringify(assignment.rubric || '')} ${JSON.stringify(rawManifest || '')}`.toLowerCase();
          if (combinedMeta.includes('data model') || combinedMeta.includes('create table') || combinedMeta.includes('schema') || combinedMeta.includes('ddl') || combinedMeta.includes('foreign key')) {
            manifestObj.mode = 'script';
          }
        }

        const forceReEvaluate = Boolean(req.body?.reEvaluate);
        const payload = {
          type: 'sql',
          submissions: await Promise.all(
            validSubmissions.map(async (s) => ({
              submissionId: s.submission_id || s.id,
              sqlText: s.sql_text || s.sqlText || (s.ideFiles && s.ideFiles.find((f) => (f.name || '').endsWith('.sql'))?.content),
              ideFiles: s.ideFiles,
              fileUrl: await getSqlDownloadUrl(s),
              studentName: s.student_name,
              studentId: s.user_id || s.student_id,
            }))
          ),
          rubric: formattedRubric,
          manifest: manifestObj,
          testCases: parsedTestCases,
          assignmentId: targetId,
          assignmentTitle: assignment.title,
          assignmentInstructions: assignment.instructions || assignment.description || '',
          skipCache: forceReEvaluate,
          reEvaluate: forceReEvaluate,
        };

        const response = await postToEvaluatorWithRetry(evaluatorUrl, payload, {
          headers: { 'x-api-key': evaluatorApiKey },
          timeout: 45000,
        });

        const jobs = response.data.jobs || [response.data];
        jobs.forEach((job, index) => {
          jobIdsAndLinks.push({
            jobId: job.jobId || job.id,
            statusUrl: job.statusUrl,
            submissionId:
              validSubmissions[index].submission_id ||
              validSubmissions[index].id,
            studentName: validSubmissions[index].student_name,
            studentId:
              validSubmissions[index].user_id ||
              validSubmissions[index].student_id,
          });
        });
      } else if (evaluatorType === 'JS' || evaluatorType === 'VISUAL' || evaluatorType === 'javascript' || evaluatorType === 'visual' || evaluatorType === 'PYTHON' || evaluatorType === 'python') {
        const payloadType = (evaluatorType === 'JS') ? 'javascript' : (evaluatorType === 'VISUAL' ? 'visual' : (evaluatorType === 'PYTHON' ? 'python' : evaluatorType));
        
        let rawTestCases = assignment.test_cases;
        while (typeof rawTestCases === 'string') {
          try {
            rawTestCases = JSON.parse(rawTestCases);
          } catch (e) {
            break;
          }
        }

        let jsConfig = { testCases: rawTestCases };
        
        // If test_cases is a JSON object containing advanced JS configs, extract them
        if ((payloadType === 'javascript' || payloadType === 'python') && rawTestCases && typeof rawTestCases === 'object' && !Array.isArray(rawTestCases)) {
           jsConfig = {
             testCases: rawTestCases.testCases || [],
             evaluationMode: rawTestCases.evaluationMode || 'function',
             entryFunction: rawTestCases.entryFunction,
             entryFile: rawTestCases.entryFile,
             functions: rawTestCases.functions,
             expectedLogs: rawTestCases.expectedLogs
           };
        }

        const payload = {
          type: payloadType,
          submissions: await Promise.all(
            validSubmissions.map(async (s) => {
              let targetUrl = null;
              if (isVisualEvaluation) {
                targetUrl = await getVisualDownloadUrl(s);
              } else if (isPythonEvaluation) {
                targetUrl = await getPythonDownloadUrl(s);
              } else {
                targetUrl = s.submission_file_url ? await presignS3Url(s.submission_file_url) : (s.submission_link ? await presignS3Url(s.submission_link) : null);
              }
              return {
                submissionId: s.submission_id || s.id,
                repoUrl: targetUrl,
                fileUrl: targetUrl,
                code: s.code || s.python_text || (s.ideFiles && s.ideFiles.find((f) => (f.name || '').endsWith('.py') || (f.name || '').endsWith('.js'))?.content),
                ideFiles: s.ideFiles,
                studentName: s.student_name,
                studentId: s.user_id || s.student_id,
              };
            })
          ),
          ...jsConfig,
          rubricText: assignment.rubric
            ? JSON.stringify(assignment.rubric)
            : 'Standard evaluation',
          expectedUrl: assignment.expected_url || 'https://example.com',
          assignmentId: targetId,
          skipCache: true,
          reEvaluate: true,
        };

        const response = await postToEvaluatorWithRetry(evaluatorUrl, payload, {
          headers: { 'x-api-key': evaluatorApiKey },
          timeout: 45000, // generous: Render free-tier evaluator service can take ~15-20s to cold-start when idle
        });

        // jobs returns an array
        const jobs = response.data.jobs || [response.data]; // fallback if it returns single job
        jobs.forEach((job, index) => {
          jobIdsAndLinks.push({
            jobId: job.jobId || job.id,
            statusUrl: job.statusUrl,
            submissionId:
              validSubmissions[index].submission_id ||
              validSubmissions[index].id,
            studentName: validSubmissions[index].student_name,
            studentId:
              validSubmissions[index].user_id ||
              validSubmissions[index].student_id,
          });
        });
      } else {
        const typeMap = {
          REACT: 'react',
          PYTHON: 'python',
          FULLSTACK: 'fullstack',
          AI: 'backend',
        };
        const payloadType =
          typeMap[evaluatorType] ||
          typeMap[evaluatorType.toUpperCase()] ||
          'backend';

        let formattedRubric;
        if (assignment.rubric && Array.isArray(assignment.rubric)) {
          formattedRubric = { criteria: assignment.rubric };
        } else if (
          assignment.rubric &&
          assignment.rubric.criteria &&
          Array.isArray(assignment.rubric.criteria)
        ) {
          formattedRubric = assignment.rubric;
        } else {
          formattedRubric = {
            criteria: [{ name: 'Standard Grading', weight: 100 }],
          };
        }

        let testCasesObj = assignment.test_cases;
        if (typeof testCasesObj === 'string') {
          try {
            testCasesObj = JSON.parse(testCasesObj);
          } catch (e) {
            console.error('Failed to parse test_cases:', e);
          }
        }
        if (testCasesObj && testCasesObj.specFile) {
          formattedRubric.specFile = testCasesObj.specFile;
        }
        for (const s of validSubmissions) {
          const targetRepoUrl = s.submission_file_url
            ? await presignS3Url(s.submission_file_url)
            : (s.submission_link ? await presignS3Url(s.submission_link) : null);
          const payload = {
            type: payloadType,
            submissionId: s.submission_id || s.id,
            repoUrl: targetRepoUrl,
            rubric: formattedRubric,
          };
          
          console.log("EVALUATOR URL IS:", evaluatorUrl);
          const response = await axios.post(evaluatorUrl, payload, {
            headers: { 'x-api-key': evaluatorApiKey },
            timeout: 45000, // generous: Render free-tier evaluator service can take ~15-20s to cold-start when idle
          });

          jobIdsAndLinks.push({
            jobId: response.data.jobId || response.data.id,
            statusUrl: response.data.statusUrl,
            submissionId: s.submission_id || s.id,
            studentName: s.student_name,
            studentId: s.user_id || s.student_id,
          });
        }
      }

      console.log(`Queued ${jobIdsAndLinks.length} jobs via API`);

      // Save pending jobs in database (using pool directly — no transaction locks held!)
      for (const j of jobIdsAndLinks) {
        await pool.query(
          `INSERT INTO evaluation_results
           (evaluation_id, submission_id, student_id, student_name, job_id, status, status_url)
           VALUES ($1, $2, $3, $4, $5, 'pending', $6)
           ON CONFLICT (evaluation_id, submission_id) DO UPDATE
           SET job_id = EXCLUDED.job_id, status = 'pending', status_url = EXCLUDED.status_url`,
          [
            evaluation.id,
            j.submissionId,
            j.studentId,
            j.studentName,
            j.jobId,
            j.statusUrl,
          ],
        );
      }
    } catch (apiError) {
      if (evaluation?.id) {
        await pool.query(
          `UPDATE evaluations SET status = 'failed' WHERE id = $1`,
          [evaluation.id]
        ).catch(() => {});
      }
      if (apiError.response) {
        const errorMsg =
          apiError.response.data?.error || apiError.response.statusText;
        console.error('Evaluator API rejected request:', errorMsg);
        throw new Error(`Evaluator API rejected the request: ${errorMsg}`);
      } else if (apiError.request) {
        console.error('Evaluator API unreachable:', apiError.message);
        throw new Error(
          'Central evaluators API is currently unreachable. Please ensure the evaluator service is running.',
        );
      } else {
        console.error('Evaluator API setup failed:', apiError.message);
        throw new Error(`Evaluator API failed: ${apiError.message}`);
      }
    }

    return res.json({
      success: true,
      evaluationId: evaluation.id,
      isMock,
    });
  } catch (error) {
    if (client) {
      await client.query('ROLLBACK').catch(() => {});
    }
    console.log('Evaluation Error:', error);
    // Explicitly return the error message so the frontend doesn't mask it
    return res.status(500).json({ success: false, message: error.message });
  } finally {
    if (client) {
      client.release();
    }
  }
};

exports.syncEvaluationStatus = async (req, res) => {
  try {
    const { id } = req.params;

    // Verify evaluation exists (support lookup by evaluation ID or assignment/project ID)
    const evalRes = await pool.query(
      `SELECT id, status, total_submissions, evaluator_type 
       FROM evaluations 
       WHERE id::text = $1 OR assignment_id::text = $1 OR college_assignment_id::text = $1 OR project_id::text = $1
       ORDER BY created_at DESC LIMIT 1`,
      [id],
    );

    if (!evalRes.rows.length) {
      return res.status(404).json({ success: false, message: 'Evaluation not found' });
    }

    const evaluationId = evalRes.rows[0].id;

    // Count actual rows — don't trust the cached status field
    // (new students can be added after evaluation starts, making the cached counts stale)
    const countsRes = await pool.query(
      `SELECT
         COUNT(*) AS total,
         SUM(CASE WHEN status IN ('completed','failed') THEN 1 ELSE 0 END) AS done,
         SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END) AS pending_count
       FROM evaluation_results
       WHERE evaluation_id = $1`,
      [evaluationId],
    );

    const totalRows     = parseInt(countsRes.rows[0].total)       || 0;
    const doneRows      = parseInt(countsRes.rows[0].done)        || 0;
    const pendingRows   = parseInt(countsRes.rows[0].pending_count) || 0;

    // If the evaluation was already stopped/cancelled by the user, don't flip it back to 'completed'!
    if (evalRes.rows[0]?.status === 'cancelled') {
      return res.json({
        success: true,
        progress: { total: totalRows, completed: doneRows, isFinished: true, isCancelled: true },
      });
    }

    // If there are no pending rows at all, we're done — return immediately
    if (pendingRows === 0 && totalRows > 0) {
      await pool.query(`UPDATE evaluations SET status = 'completed' WHERE id = $1`, [evaluationId]);
      return res.json({
        success: true,
        progress: { total: totalRows, completed: doneRows, isFinished: true },
      });
    }

    // Fetch all pending jobs and try to advance them
    const pendingJobsRes = await pool.query(
      `SELECT id, job_id, status_url, submission_id, student_id, created_at
       FROM evaluation_results
       WHERE evaluation_id = $1 AND status = 'pending'`,
      [evaluationId],
    );

    let newlyCompleted = 0;
    const baseUrl = process.env.CENTRAL_EVALUATOR_URL || 'http://127.0.0.1:4000';

    // Batch Status Optimization: Query all job statuses in a single HTTP request (< 100ms)
    // rather than firing N individual sequential HTTP requests across hundreds of students.
    const activeJobIds = pendingJobsRes.rows.map((j) => {
      const urlId = (j.status_url || '').split('/').pop();
      return j.job_id || urlId;
    }).filter(Boolean);
    const batchMap = new Map();

    if (activeJobIds.length > 0) {
      try {
        let evalType = null;
        if (activeJobIds[0] && typeof activeJobIds[0] === 'string' && activeJobIds[0].includes('-')) {
          const prefix = activeJobIds[0].split('-')[0].toLowerCase();
          evalType = prefix === 'js' ? 'javascript' : prefix;
        } else if (pendingJobsRes.rows[0]?.status_url) {
          const parts = pendingJobsRes.rows[0].status_url.split('/');
          evalType = (parts[2] || '').toLowerCase();
        } else {
          evalType = (evalRes.rows[0]?.evaluator_type || '').toLowerCase();
        }
        const batchResponse = await axios.post(
          `${baseUrl}/jobs/batch-status`,
          { type: evalType || undefined, jobIds: activeJobIds },
          {
            headers: { 'x-api-key': process.env.CENTRAL_EVALUATOR_API_KEY },
            timeout: 10000,
          },
        );
        if (batchResponse.data?.success && Array.isArray(batchResponse.data.statuses)) {
          for (const s of batchResponse.data.statuses) {
            if (s && s.id) {
              batchMap.set(String(s.id), s);
            }
          }
        }
      } catch (batchErr) {
        console.warn(`[Sync] Batch status endpoint query failed (${batchErr.message}).`);
      }
    }

    for (const job of pendingJobsRes.rows) {
      try {
        if (!job.status_url && !job.job_id) {
          // Job has no status URL — it was never queued.
          // Auto-fail after 3 minutes so the UI stops polling.
          const createdAtTime = job.created_at ? new Date(job.created_at).getTime() : Date.now();
          const ageMinutes = (Date.now() - createdAtTime) / 60000;
          if (ageMinutes > 3) {
            const failFeedback = JSON.stringify({
              summary: 'This submission was not sent to the grader (submitted after evaluation started). Please use "Evaluate Selected" to re-evaluate this student.',
              strengths: [],
              issues: ['Submission not queued for evaluation'],
              breakdown: [],
            });
            await pool.query(
              `UPDATE evaluation_results SET status = 'failed', marks = 0, feedback = $1::jsonb WHERE id = $2`,
              [failFeedback, job.id],
            );
            newlyCompleted++;
          }
          continue;
        }

        const lookupId = job.job_id || (job.status_url || '').split('/').pop();
        let jobData = null;
        if (lookupId && batchMap.has(String(lookupId))) {
          jobData = batchMap.get(String(lookupId));
        } else if (batchMap.size === 0 && job.status_url) {
          // Only fall back to individual GET if batch status call failed completely
          try {
            const url = `${baseUrl}${job.status_url}`;
            const response = await axios.get(url, {
              headers: { 'x-api-key': process.env.CENTRAL_EVALUATOR_API_KEY },
              timeout: 3000,
            });
            jobData = response.data.job || response.data;
          } catch {}
        }

        const isNotFound = !jobData || jobData.state === 'not_found' || jobData.status === 'not_found';
        if (isNotFound) {
          // If the evaluator has no record of this job (it was purged by Redis or failed to register),
          // check its age. Give a generous 15-minute window for large cohorts.
          const createdAtTime = job.created_at ? new Date(job.created_at).getTime() : Date.now();
          const ageMinutes = (Date.now() - createdAtTime) / 60000;
          if (ageMinutes > 15) {
            console.warn(`[Sync] Job ${job.job_id || job.id} not found in evaluator queue after ${ageMinutes.toFixed(1)} mins. Marking failed.`);
            const failFeedback = JSON.stringify({
              summary: 'Evaluation worker timed out or job expired from queue. Please use "Evaluate Selected" to re-evaluate this student.',
              strengths: [],
              issues: ['Evaluation job not found in queue or worker timed out'],
              breakdown: [],
            });
            await pool.query(
              `UPDATE evaluation_results SET status = 'failed', marks = 0, feedback = $1::jsonb WHERE id = $2`,
              [failFeedback, job.id],
            );
            newlyCompleted++;
          }
          continue;
        }

        const jobState = jobData.status || jobData.state;

        // Queue Resilience: Distinguish between 'active' (worker executing) and 'waiting' (queued in line).
        // In a cohort of 150+ submissions, healthy jobs naturally wait in BullMQ for 10-20 minutes.
        // DO NOT prematurely fail jobs that are legitimately waiting in line!
        // Only auto-fail if:
        // 1) Job is 'active' (in execution) for > 5 minutes measured from execution start (worker hung / stalled)
        // 2) Job has been in queue for > 35 minutes (queue completely dead)
        if (jobState !== 'completed' && jobState !== 'failed') {
          // Use BullMQ queue timestamp if available (accurate to the millisecond the job entered Redis);
          // If falling back to DB created_at, cap any legacy timestamps older than 2 hours to Date.now()
          // so re-evaluating historical submissions never calculates phantom age (e.g. 34,709 minutes).
          const rawJobTimestamp = jobData.timestamp ? Number(jobData.timestamp) : null;
          const dbCreatedTime = job.created_at ? new Date(job.created_at).getTime() : Date.now();
          const effectiveStartTime = rawJobTimestamp || (Date.now() - dbCreatedTime > 7200000 ? Date.now() : dbCreatedTime);
          const ageMinutes = Math.max(0, (Date.now() - effectiveStartTime) / 60000);

          const activeDurationMinutes = jobData.processedOn ? Math.max(0, (Date.now() - Number(jobData.processedOn)) / 60000) : null;
          // Job is ONLY stalled in 'active' if activeDurationMinutes is known and > 5 mins.
          // If activeDurationMinutes is null (just transitioned), it is NOT stalled.
          const isStalledActive = (jobState === 'active' && activeDurationMinutes !== null && activeDurationMinutes > 5);
          const isQueueDead = ageMinutes > 35;

          if (isStalledActive || isQueueDead) {
            console.warn(`[Sync] Job ${job.job_id || job.id} stuck in '${jobState}' state (age: ${ageMinutes.toFixed(1)}m, active: ${activeDurationMinutes !== null ? activeDurationMinutes.toFixed(1) + 'm' : 'unknown'}). Auto-failing.`);
            const failFeedback = JSON.stringify({
              summary: `Evaluation worker timed out after ${ageMinutes.toFixed(0)} minutes in state '${jobState}'. Please use "Evaluate Selected" to retry.`,
              strengths: [],
              issues: [`Evaluation worker timed out in state: ${jobState}`],
              breakdown: [],
            });
            await pool.query(
              `UPDATE evaluation_results SET status = 'failed', marks = 0, feedback = $1::jsonb WHERE id = $2`,
              [failFeedback, job.id],
            );
            newlyCompleted++;
          }
          continue;
        }

        if (jobState === 'completed' || jobState === 'failed') {
          console.log(`Job ${job.id} state: ${jobState}`);
          let marks = 0;
          let feedback = '';
          let rowStatus = 'completed';

          if (jobState === 'completed' && jobData.result) {
            const resData =
              jobData.result.results ||
              jobData.result.evaluation ||
              jobData.result.result ||
              jobData.result;
            const finalData = Array.isArray(resData) ? resData[0] : resData;

            if (!finalData || (typeof finalData === 'object' && Object.keys(finalData).length === 0)) {
              rowStatus = 'failed';
              feedback = {
                summary: 'Evaluation completed without scoring output from grader. Please re-evaluate.',
                strengths: [],
                issues: ['Grader returned empty evaluation result'],
                breakdown: [],
              };
            } else {
              const isConfigOrNotEvaluable =
                ['EVALUATION_ERROR', 'NOT_EVALUABLE', 'LINK_NOT_ACCESSIBLE', 'MISSING_FILE', 'WRONG_FORMAT', 'INVALID_FILE', 'TOO_LARGE'].includes(
                  finalData?.evaluation_status
                );
              if (['LINK_NOT_ACCESSIBLE', 'MISSING_FILE', 'WRONG_FORMAT', 'INVALID_FILE', 'TOO_LARGE'].includes(finalData?.evaluation_status)) {
                rowStatus = 'failed';
              }
              marks = isConfigOrNotEvaluable ? null : (finalData?.score ?? finalData?.marks ?? 0);
              if (marks !== null && typeof marks === 'object' && marks.score !== undefined) {
                marks = marks.score;
              }
              feedback =
                finalData?.rubricFeedback ||
                finalData?.feedback ||
                finalData?.error ||
                'Evaluation completed.';
              if (typeof feedback === 'string') {
                try {
                  const parsedFb = JSON.parse(feedback);
                  if (parsedFb && typeof parsedFb === 'object') {
                    feedback = parsedFb;
                  } else {
                    const s = String(feedback || '').trim();
                    feedback = { summary: s && s !== '""' && s !== "''" ? s : 'Evaluation completed.', strengths: [], issues: [], breakdown: [] };
                  }
                } catch {
                  const s = String(feedback || '').trim();
                  feedback = { summary: s && s !== '""' && s !== "''" ? s : 'Evaluation completed.', strengths: [], issues: [], breakdown: [] };
                }
              }
              if (feedback && typeof feedback === 'object') {
                if (finalData?.pending_marks !== undefined) feedback.pending_marks = finalData.pending_marks;
                if (finalData?.is_provisional !== undefined) feedback.is_provisional = Boolean(finalData.is_provisional);
                if (finalData?.display_summary) feedback.display_summary = finalData.display_summary;
                if (finalData?.requires_facilitator_review !== undefined) {
                  feedback.requires_facilitator_review = Boolean(finalData.requires_facilitator_review);
                }
              }

              if (feedback && typeof feedback === 'object') {
                if (!feedback.cell_evidence && (finalData?.cell_evidence || finalData?.assertion_results)) {
                  feedback.cell_evidence = finalData.cell_evidence || finalData.assertion_results;
                }
                const bList = feedback.breakdown || feedback.rubric_breakdown;
                if (Array.isArray(bList) && bList.length > 0) {
                  const bMax = bList.reduce((acc, it) => acc + (Number(it.max ?? it.max_marks ?? it.weight ?? 0)), 0);
                  const bSum = bList.reduce((acc, it) => acc + (Number(it.awarded ?? it.score ?? it.points ?? it.marks ?? 0)), 0);
                  if (bMax > 0) {
                    const harmonized = Math.min(100, Math.round((bSum / bMax) * 100 * 100) / 100);
                    if (marks !== harmonized) {
                      console.log(`[Sync] Harmonizing marks (${marks} -> ${harmonized}) based on breakdown (${bSum}/${bMax})`);
                      marks = harmonized;
                    }
                  } else if (bSum > 0 && marks !== bSum) {
                    console.log(`[Sync] Harmonizing marks (${marks} -> ${bSum}) to match rubric breakdown sum`);
                    marks = Math.min(100, Math.round(bSum * 100) / 100);
                  }
                }
              }

              const bList = feedback && typeof feedback === 'object' ? (feedback.breakdown || feedback.rubric_breakdown) : null;
              const hasScoredBreakdown = Array.isArray(bList) && bList.some((it) => Number(it?.awarded ?? it?.score ?? it?.points ?? it?.marks ?? 0) > 0);

              // Universal access & failure detection across all evaluators (SQL, Excel, React, Backend, Python, JS, Visual).
              // Note: React/rubric evaluators set status='failed' when score < 50% pass threshold;
              // that is a graded outcome (evaluation_status='COMPLETED' or scored breakdown), NOT an evaluation crash.
              const isExplicitFailure =
                isConfigOrNotEvaluable ||
                finalData?.evaluation_status === 'FAILED' ||
                finalData?.success === false ||
                (finalData?.status === 'failed' && finalData?.evaluation_status !== 'COMPLETED' && Number(marks) === 0 && !hasScoredBreakdown);

              const fbSummary = String(
                (typeof feedback === 'object' ? (feedback?.summary || feedback?.issues?.[0]) : feedback) || ''
              ).toLowerCase();

              const isAccessOrPermissionFailure = isAccessFailureSummary(fbSummary);

              if (isExplicitFailure || (marks === 0 && isAccessOrPermissionFailure)) {
                rowStatus = 'failed';
                const summaryText = typeof feedback === 'object' ? (feedback.summary || 'Submission access or evaluation failed.') : feedback;
                if (!String(summaryText).toLowerCase().startsWith('evaluation failed')) {
                  if (typeof feedback === 'object') {
                    feedback.summary = `Evaluation Failed: ${summaryText}`;
                    if (!feedback.issues || feedback.issues.length === 0) {
                      feedback.issues = [summaryText];
                    }
                  } else {
                    feedback = { summary: `Evaluation Failed: ${summaryText}`, strengths: [], issues: [summaryText], breakdown: [] };
                  }
                }
              }
            }
          } else {
            rowStatus = 'failed';
            const failureReason =
              jobData.failedReason ||
              (jobData.stacktrace && jobData.stacktrace[0] ? jobData.stacktrace[0].split('\n')[0] : null) ||
              jobData.error ||
              'Evaluation worker was interrupted or encountered an unexpected error. Please retry evaluation.';
            feedback = { summary: `Evaluation Failed: ${failureReason}`, strengths: [], issues: [failureReason], breakdown: [] };
          }

          await pool.query(
            `UPDATE evaluation_results SET status = $1, marks = $2, feedback = $3::jsonb WHERE id = $4`,
            [rowStatus, marks, JSON.stringify(feedback), job.id],
          );
          newlyCompleted++;

          // Also sync score and feedback into project_submissions if this was a project submission
          await pool.query(
            `UPDATE project_submissions
             SET score = $1, rubric_breakdown = $2::jsonb, is_approved = CASE WHEN $1 > 0 THEN true ELSE is_approved END, updated_at = CURRENT_TIMESTAMP
             WHERE id = $3`,
            [marks, JSON.stringify(feedback), job.submission_id],
          ).catch(() => {});

          if (job.student_id && jobState === 'completed' && marks !== null && !(feedback && feedback.is_provisional)) {
            notify({
              userId: job.student_id,
              type: 'assignment_graded',
              title: 'Assignment Graded',
              body: `Your submission has been evaluated. Score: ${marks}`,
              link: '/dashboard/student/assignments',
            });
          }
        }
      } catch (err) {
        console.error(`Failed to poll status for job ${job.job_id}:`, err.message);
      }
    }

    // Re-count after processing
    const finalCountRes = await pool.query(
      `SELECT
         COUNT(*) AS total,
         SUM(CASE WHEN status IN ('completed','failed') THEN 1 ELSE 0 END) AS done,
         SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END) AS still_pending
       FROM evaluation_results WHERE evaluation_id = $1`,
      [id],
    );

    const finalTotal   = parseInt(finalCountRes.rows[0].total)        || 0;
    const finalDone    = parseInt(finalCountRes.rows[0].done)         || 0;
    const stillPending = parseInt(finalCountRes.rows[0].still_pending) || 0;
    const isFinished   = stillPending === 0 && finalTotal > 0;

    if (isFinished) {
      await pool.query(`UPDATE evaluations SET status = 'completed', total_submissions = $2 WHERE id = $1`, [id, finalTotal]);
    }

    return res.json({
      success: true,
      progress: { total: finalTotal, completed: finalDone, isFinished },
    });
  } catch (error) {
    console.error('Sync Evaluation Error:', error);
    return serverError(res, error);
  }
};

exports.getLatestEvaluationByAssignment = async (req, res) => {
  try {
    const { assignmentId } = req.params;
    const { rows } = await pool.query(
      `SELECT id FROM evaluations
       WHERE assignment_id = $1 OR college_assignment_id = $1 OR project_id = $1
       ORDER BY created_at DESC LIMIT 1`,
      [assignmentId],
    );
    if (!rows.length) {
      return res
        .status(404)
        .json({
          success: false,
          message: 'No evaluation found for this assignment or project',
        });
    }
    res.json({ success: true, evaluationId: rows[0].id });
  } catch (error) {
    serverError(res, error);
  }
};

exports.getResultsByAssignment = async (req, res) => {
  try {
    const { assignmentId } = req.params;
    const isFacilitator = req.user.role !== 'admin';
    const facilitatorCollegeIds = req.user.college_ids || [];
    const facilitatorSubjectIds = req.user.subject_ids || [];

    if (isFacilitator) {
      if (facilitatorCollegeIds.length === 0 || facilitatorSubjectIds.length === 0) {
        return res.status(403).json({ success: false, message: 'Access denied: No colleges or subjects assigned' });
      }

      // Check curriculum assignment
      const curSubj = await pool.query(
        `SELECT t.subject_id FROM assignments a
         JOIN units u ON a.unit_id = u.id
         JOIN topics t ON u.topic_id = t.id
         WHERE a.id = $1`,
        [assignmentId],
      );
      if (curSubj.rows.length > 0) {
        if (!facilitatorSubjectIds.includes(curSubj.rows[0].subject_id)) {
          return res.status(403).json({ success: false, message: 'Access denied: Assignment does not belong to your assigned subjects' });
        }
      } else {
        // Check college assignment
        const colSubj = await pool.query(
          `SELECT ca.college_id, ca.course, ca.created_by FROM college_assignments ca WHERE ca.id = $1`,
          [assignmentId],
        );
        if (colSubj.rows.length > 0) {
          const ca = colSubj.rows[0];
          if (!facilitatorCollegeIds.includes(ca.college_id)) {
            return res.status(403).json({ success: false, message: 'Access denied: College not assigned to you' });
          }
          const isAuthor = ca.created_by === req.user.id;
          let isSubjectAssigned = ca.course === 'General';
          if (!isSubjectAssigned && ca.course && facilitatorSubjectIds.length > 0) {
            const check = await pool.query(
              `SELECT 1 FROM subjects 
               WHERE (id::text = $1 OR slug = $1 OR name = $1) 
                 AND id = ANY($2::uuid[]) AND is_deleted = false`,
              [ca.course, facilitatorSubjectIds],
            );
            isSubjectAssigned = check.rows.length > 0;
          }
          if (!isAuthor && !isSubjectAssigned) {
            return res.status(403).json({ success: false, message: 'Access denied: Assignment does not belong to your assigned subjects' });
          }
        } else {
          // Check capstone project
          const projSubj = await pool.query(
            `SELECT t.subject_id FROM projects p
             JOIN topics t ON p.topic_id = t.id
             WHERE p.id = $1`,
            [assignmentId],
          );
          if (projSubj.rows.length > 0) {
            if (!facilitatorSubjectIds.includes(projSubj.rows[0].subject_id)) {
              return res.status(403).json({ success: false, message: 'Access denied: Project does not belong to your assigned subjects' });
            }
          }
        }
      }
    }

    // Check if evaluation exists
    const evalRes = await pool.query(
      `SELECT e.*,
              COALESCE(NULLIF(c.evaluator_type, ''), NULLIF(a.evaluator_type, ''), NULLIF(p.evaluator_type, ''), e.evaluator_type) as evaluator_type,
              COALESCE(NULLIF(c.evaluator_type, ''), NULLIF(a.evaluator_type, ''), NULLIF(p.evaluator_type, ''), e.evaluator_type) as assignment_evaluator_type,
              COALESCE(c.title, a.title, p.title) as assignment_name,
              COALESCE(c.rubric, a.rubric, p.rubric) as rubric,
              COALESCE(c.test_cases, a.test_cases, p.test_cases) as test_cases,
              COALESCE(c.assignment_description, c.description, a.instructions, p.instructions, '') as instructions,
              COALESCE(a.max_score, p.max_score, 100) as max_score,
              COALESCE(c.allowed_submission_types, a.allowed_submission_types, p.allowed_submission_types) as allowed_submission_types,
              COALESCE(u.title, '') as unit_title
       FROM evaluations e
       LEFT JOIN college_assignments c ON (e.college_assignment_id = c.id OR e.assignment_id = c.id)
       LEFT JOIN assignments a ON (e.assignment_id = a.id AND c.id IS NULL)
       LEFT JOIN units u ON (a.unit_id = u.id)
       LEFT JOIN projects p ON (e.project_id = p.id OR (e.assignment_id = p.id AND c.id IS NULL))
       WHERE e.id::text = $1 OR e.assignment_id::text = $1 OR e.college_assignment_id::text = $1 OR e.project_id::text = $1
       ORDER BY e.created_at DESC LIMIT 1`,
      [assignmentId],
    );

    if (evalRes.rows.length > 0) {
      // Evaluation exists, fetch results just like getEvaluationResults
      const evaluation = evalRes.rows[0];
      const resolvedType = resolveEvaluatorType(evaluation);
      evaluation.evaluator_type = resolvedType;
      if (evaluation.id && evalRes.rows[0].evaluator_type !== resolvedType) {
        pool.query(`UPDATE evaluations SET evaluator_type = $1 WHERE id = $2`, [resolvedType, evaluation.id]).catch(() => {});
      }
      const resolvedAssignmentId =
        evaluation.college_assignment_id ||
        evaluation.project_id ||
        evaluation.assignment_id ||
        assignmentId;
      const values = [resolvedAssignmentId, evaluation.id || resolvedAssignmentId];
      let collegeFilter = '';
      if (isFacilitator) {
        values.push(facilitatorCollegeIds);
        collegeFilter = ` AND col.id = ANY($${values.length}::uuid[])`;
      }

      const resultsRes = await pool.query(
        `SELECT DISTINCT ON (COALESCE(r.student_id, r.submission_id))
                r.*,
                COALESCE(s.submission_link, cs.submission_link, ps.submission_link) as submission_link,
                COALESCE(s.submission_file_url, cs.submission_file_url) as submission_file_url,
                COALESCE(s.updated_at, s.submitted_at, cs.updated_at, cs.submitted_at, ps.updated_at, ps.submitted_at) as submission_updated_at,
                (
                  COALESCE(s.updated_at, s.submitted_at, cs.updated_at, cs.submitted_at, ps.updated_at, ps.submitted_at)
                  > COALESCE(r.evaluated_at, r.created_at)
                ) as has_resubmission,
                sp.expected_graduation_year,
                col.name as college_name,
                col.id as college_id
         FROM evaluation_results r
         JOIN evaluations e ON r.evaluation_id = e.id
         LEFT JOIN assignment_submissions s ON r.submission_id = s.id
         LEFT JOIN college_assignment_submissions cs ON r.submission_id = cs.id
         LEFT JOIN project_submissions ps ON r.submission_id = ps.id
         LEFT JOIN student_profiles sp ON r.student_id = sp.user_id
         LEFT JOIN colleges col ON sp.college_id = col.id
         WHERE (r.evaluation_id = $2 OR e.assignment_id::text = $1 OR e.college_assignment_id::text = $1 OR e.project_id::text = $1 OR e.id::text = $1)
           ${collegeFilter}
         ORDER BY COALESCE(r.student_id, r.submission_id),
                  e.created_at DESC,
                  r.created_at DESC`,
        values,
      );

      const results = await Promise.all(
        resultsRes.rows.map((row) => reconcileEvaluationRow(row, presignS3Url)),
      );

      // Also fetch any NEW submissions that arrived after the evaluation was triggered
      // (they will have no evaluation_results row yet — show them as pending)
      let isCollege = !!evaluation.college_assignment_id;
      let isProj = !!evaluation.project_id;
      if (!isCollege && !isProj && resolvedAssignmentId) {
        const checkCollege = await pool.query(`SELECT 1 FROM college_assignments WHERE id::text = $1`, [resolvedAssignmentId]);
        if (checkCollege.rows.length > 0) {
          isCollege = true;
        } else {
          const checkProj = await pool.query(`SELECT 1 FROM projects WHERE id::text = $1`, [resolvedAssignmentId]);
          if (checkProj.rows.length > 0) isProj = true;
        }
      }
      const evaluatedSubmissionIds = resultsRes.rows.map((r) => r.submission_id).filter(Boolean);

      let newSubValues = [resolvedAssignmentId];
      let newSubCollegeFilter = '';
      if (isFacilitator) {
        newSubValues.push(facilitatorCollegeIds);
        newSubCollegeFilter = ' AND col.id = ANY($2::uuid[])';
      }

      let newSubQuery = '';
      if (isCollege) {
        newSubQuery = `
          SELECT s.id as submission_id,
                 s.submission_link,
                 s.submission_file_url,
                 s.student_id as student_id,
                 u.full_name as student_name,
                 sp.expected_graduation_year,
                 col.name as college_name,
                 col.id as college_id
          FROM college_assignment_submissions s
          JOIN users u ON s.student_id = u.id
          LEFT JOIN student_profiles sp ON u.id = sp.user_id
          LEFT JOIN colleges col ON sp.college_id = col.id
          WHERE s.assignment_id::text = $1${newSubCollegeFilter}
        `;
      } else if (isProj) {
        newSubQuery = `
          SELECT s.id as submission_id,
                 s.submission_link,
                 s.submission_file_url,
                 s.user_id as student_id,
                 u.full_name as student_name,
                 sp.expected_graduation_year,
                 col.name as college_name,
                 col.id as college_id
          FROM project_submissions s
          JOIN users u ON s.user_id = u.id
          LEFT JOIN student_profiles sp ON u.id = sp.user_id
          LEFT JOIN colleges col ON sp.college_id = col.id
          WHERE s.project_id::text = $1${newSubCollegeFilter}
        `;
      } else {
        newSubQuery = `
          SELECT s.id as submission_id,
                 s.submission_link,
                 s.submission_file_url,
                 s.user_id as student_id,
                 u.full_name as student_name,
                 sp.expected_graduation_year,
                 col.name as college_name,
                 col.id as college_id
          FROM assignment_submissions s
          JOIN users u ON s.user_id = u.id
          LEFT JOIN student_profiles sp ON u.id = sp.user_id
          LEFT JOIN colleges col ON sp.college_id = col.id
          WHERE s.assignment_id::text = $1${newSubCollegeFilter}
        `;
      }

      const allSubsRes = await pool.query(newSubQuery, newSubValues);

      // Deduplicate by student_id too — if a student re-submitted after evaluation,
      // their old submission_id is in evaluation_results but the new one isn't.
      // We must not show them as pending again if they were already evaluated.
      const evaluatedStudentIds = resultsRes.rows.map((r) => r.student_id).filter(Boolean);

      const pendingNewResults = await Promise.all(
        allSubsRes.rows
          .filter((s) => 
            !evaluatedSubmissionIds.includes(s.submission_id) &&
            !evaluatedStudentIds.includes(s.student_id)
          )
          .map(async (row) => ({
            ...row,
            submission_link: await presignS3Url(row.submission_link),
            submission_file_url: await presignS3Url(row.submission_file_url),
            status: 'not_evaluated',
            marks: null,
            feedback: null,
          }))
      );

      const allCombinedResults = [...results, ...pendingNewResults].sort((a, b) => {
        const nameA = (a.student_name || '').trim();
        const nameB = (b.student_name || '').trim();
        const cmp = nameA.localeCompare(nameB, undefined, { sensitivity: 'base' });
        if (cmp !== 0) return cmp;
        return String(a.submission_id || a.id || '').localeCompare(String(b.submission_id || b.id || ''));
      });

      return res.json({
        success: true,
        evaluation: evaluation,
        results: allCombinedResults,
      });
    }

    // No evaluation exists, fetch all submissions and generate pending results
    const isCollegeAssignment = await pool.query(`SELECT id FROM college_assignments WHERE id::text = $1`, [assignmentId]);
    const isCollege = isCollegeAssignment.rows.length > 0;

    const isProjectAssignment = await pool.query(`SELECT id FROM projects WHERE id::text = $1`, [assignmentId]);
    const isProject = isProjectAssignment.rows.length > 0;

    let submissionQuery = '';
    let values = [assignmentId];

    if (isCollege) {
      submissionQuery = `
        SELECT s.id as submission_id,
               s.submission_link,
               s.submission_file_url,
               s.student_id as student_id,
               u.full_name as student_name,
               sp.expected_graduation_year,
               col.name as college_name,
               col.id as college_id
        FROM college_assignment_submissions s
        JOIN users u ON s.student_id = u.id
        LEFT JOIN student_profiles sp ON u.id = sp.user_id
        LEFT JOIN colleges col ON sp.college_id = col.id
        WHERE s.assignment_id::text = $1
      `;
    } else if (isProject) {
      submissionQuery = `
        SELECT s.id as submission_id,
               s.submission_link,
               null as submission_file_url,
               s.user_id as student_id,
               u.full_name as student_name,
               sp.expected_graduation_year,
               col.name as college_name,
               col.id as college_id
        FROM project_submissions s
        JOIN users u ON s.user_id = u.id
        LEFT JOIN student_profiles sp ON u.id = sp.user_id
        LEFT JOIN colleges col ON sp.college_id = col.id
        WHERE s.project_id = $1
      `;
    } else {
      submissionQuery = `
        SELECT s.id as submission_id,
               s.submission_link,
               null as submission_file_url,
               s.user_id as student_id,
               u.full_name as student_name,
               sp.expected_graduation_year,
               col.name as college_name,
               col.id as college_id
        FROM assignment_submissions s
        JOIN users u ON s.user_id = u.id
        LEFT JOIN student_profiles sp ON u.id = sp.user_id
        LEFT JOIN colleges col ON sp.college_id = col.id
        WHERE s.assignment_id = $1
      `;
    }

    if (isFacilitator) {
      values.push(facilitatorCollegeIds);
      submissionQuery += ` AND col.id = ANY($2::uuid[])`;
    }

    const submissionsRes = await pool.query(submissionQuery, values);

    const pendingResults = await Promise.all(
      submissionsRes.rows.map(async (row) => ({
        ...row,
        submission_link: await presignS3Url(row.submission_link),
        submission_file_url: await presignS3Url(row.submission_file_url),
        status: 'not_evaluated',
        marks: null,
        feedback: null,
      }))
    );

    let assignmentInfo;
    if (isCollege) {
      assignmentInfo = await pool.query(
        `SELECT title, evaluator_type, test_cases, rubric, COALESCE(assignment_description, description, '') as instructions, 100 as max_score, allowed_submission_types FROM college_assignments WHERE id::text = $1`,
        [assignmentId]
      );
    } else if (isProject) {
      assignmentInfo = await pool.query(
        `SELECT title, evaluator_type, test_cases, rubric, instructions, max_score, allowed_submission_types FROM projects WHERE id::text = $1`,
        [assignmentId]
      );
    } else {
      assignmentInfo = await pool.query(
        `SELECT a.title, a.evaluator_type, a.test_cases, a.rubric, a.instructions, a.max_score, a.allowed_submission_types, u.title as unit_title 
         FROM assignments a 
         LEFT JOIN units u ON a.unit_id = u.id 
         WHERE a.id::text = $1`,
        [assignmentId]
      );
    }

    const resolvedFallbackType = resolveEvaluatorType(
      { evaluator_type: assignmentInfo.rows[0]?.evaluator_type },
      assignmentInfo.rows[0] || {}
    ) || 'REACT';

    pendingResults.sort((a, b) => {
      const nameA = (a.student_name || '').trim();
      const nameB = (b.student_name || '').trim();
      const cmp = nameA.localeCompare(nameB, undefined, { sensitivity: 'base' });
      if (cmp !== 0) return cmp;
      return String(a.submission_id || a.id || '').localeCompare(String(b.submission_id || b.id || ''));
    });

    return res.json({
      success: true,
      evaluation: {
        id: null,
        assignment_id: assignmentId,
        assignment_name: assignmentInfo.rows[0]?.title || 'Capstone Project',
        evaluator_type: resolvedFallbackType,
        instructions: assignmentInfo.rows[0]?.instructions || '',
        test_cases: assignmentInfo.rows[0]?.test_cases || null,
        rubric: assignmentInfo.rows[0]?.rubric || null,
        max_score: assignmentInfo.rows[0]?.max_score || 100,
        allowed_submission_types: assignmentInfo.rows[0]?.allowed_submission_types || null,
        unit_title: assignmentInfo.rows[0]?.unit_title || '',
        status: 'not_started',
        is_project: isProject,
      },
      results: pendingResults,
    });

  } catch (error) {
    serverError(res, error);
  }
};

exports.getEvaluationResults = async (req, res) => {
  try {
    const { id } = req.params;

    const evalRes = await pool.query(
      `SELECT e.*,
              COALESCE(NULLIF(c.evaluator_type, ''), NULLIF(a.evaluator_type, ''), NULLIF(p.evaluator_type, ''), e.evaluator_type) AS evaluator_type,
              COALESCE(c.evaluator_type, a.evaluator_type, p.evaluator_type) AS assignment_evaluator_type,
              COALESCE(c.test_cases, a.test_cases, p.test_cases) AS test_cases,
              COALESCE(a.title, c.title, p.title) as assignment_name,
              COALESCE(a.rubric, c.rubric, p.rubric) as rubric,
              COALESCE(c.assignment_description, c.description, a.instructions, p.instructions, '') as instructions,
              COALESCE(a.max_score, p.max_score, 100) as max_score,
              COALESCE(c.allowed_submission_types, a.allowed_submission_types, p.allowed_submission_types) as allowed_submission_types,
              COALESCE(u.title, '') as unit_title,
              COALESCE(t.subject_id, pt.subject_id) as curriculum_subject_id,
              c.college_id as college_assignment_college_id,
              c.course as college_assignment_course,
              c.created_by as college_assignment_created_by
       FROM evaluations e
       LEFT JOIN assignments a ON e.assignment_id = a.id
       LEFT JOIN units u ON a.unit_id = u.id
       LEFT JOIN topics t ON u.topic_id = t.id
       LEFT JOIN projects p ON e.project_id = p.id
       LEFT JOIN topics pt ON p.topic_id = pt.id
       LEFT JOIN college_assignments c ON e.college_assignment_id = c.id
       WHERE e.id = $1`,
      [id],
    );

    if (evalRes.rows.length === 0) {
      return res.status(404).json({ success: false, message: 'Evaluation not found' });
    }

    const evaluation = evalRes.rows[0];

    const resolvedEvalType = resolveEvaluatorType(evaluation, {
      evaluator_type: evaluation.assignment_evaluator_type,
      title: evaluation.assignment_name,
      test_cases: evaluation.test_cases,
      rubric: evaluation.rubric,
    });
    if (resolvedEvalType && resolvedEvalType !== evaluation.evaluator_type) {
      evaluation.evaluator_type = resolvedEvalType;
      pool.query(`UPDATE evaluations SET evaluator_type = $1 WHERE id = $2`, [resolvedEvalType, id]).catch(() => {});
    }
    const isFacilitator = req.user.role !== 'admin';
    const facilitatorCollegeIds = req.user.college_ids || [];
    const facilitatorSubjectIds = req.user.subject_ids || [];

    if (isFacilitator) {
      if (facilitatorCollegeIds.length === 0 || facilitatorSubjectIds.length === 0) {
        return res.status(403).json({ success: false, message: 'Access denied: No colleges or subjects assigned' });
      }
      if ((evaluation.assignment_id || evaluation.project_id) && evaluation.curriculum_subject_id) {
        if (!facilitatorSubjectIds.includes(evaluation.curriculum_subject_id)) {
          return res.status(403).json({ success: false, message: 'Access denied: Item does not belong to your assigned subjects' });
        }
      }
      if (evaluation.college_assignment_id && evaluation.college_assignment_college_id) {
        if (!facilitatorCollegeIds.includes(evaluation.college_assignment_college_id)) {
          return res.status(403).json({ success: false, message: 'Access denied: College not assigned to you' });
        }
        const isAuthor = evaluation.college_assignment_created_by === req.user.id;
        let isSubjectAssigned = evaluation.college_assignment_course === 'General';
        if (!isSubjectAssigned && evaluation.college_assignment_course && facilitatorSubjectIds.length > 0) {
          const check = await pool.query(
            `SELECT 1 FROM subjects 
             WHERE (id::text = $1 OR slug = $1 OR name = $1) 
               AND id = ANY($2::uuid[]) AND is_deleted = false`,
            [evaluation.college_assignment_course, facilitatorSubjectIds],
          );
          isSubjectAssigned = check.rows.length > 0;
        }
        if (!isAuthor && !isSubjectAssigned) {
          return res.status(403).json({ success: false, message: 'Access denied: Assignment does not belong to your assigned subjects' });
        }
      }
    }

    const values = [id];
    let collegeFilter = '';
    if (isFacilitator) {
      values.push(facilitatorCollegeIds);
      collegeFilter = ' AND col.id = ANY($2)';
    }

    const resultsRes = await pool.query(
      `SELECT r.*,
              COALESCE(s.submission_link, cs.submission_link, ps.submission_link) as submission_link,
              cs.submission_file_url as submission_file_url,
              COALESCE(s.updated_at, s.submitted_at, cs.updated_at, cs.submitted_at, ps.updated_at, ps.submitted_at) as submission_updated_at,
              (
                COALESCE(s.updated_at, s.submitted_at, cs.updated_at, cs.submitted_at, ps.updated_at, ps.submitted_at)
                > COALESCE(r.evaluated_at, r.created_at)
              ) as has_resubmission,
              sp.expected_graduation_year,
              col.name as college_name,
              col.id as college_id
       FROM evaluation_results r
       JOIN evaluations e ON r.evaluation_id = e.id
       LEFT JOIN assignment_submissions s ON r.submission_id = s.id AND e.assignment_id IS NOT NULL AND s.assignment_id = e.assignment_id
       LEFT JOIN college_assignment_submissions cs ON r.submission_id = cs.id AND e.college_assignment_id IS NOT NULL AND cs.assignment_id = e.college_assignment_id
       LEFT JOIN project_submissions ps ON r.submission_id = ps.id AND e.project_id IS NOT NULL AND ps.project_id = e.project_id
       LEFT JOIN student_profiles sp ON r.student_id = sp.user_id
       LEFT JOIN colleges col ON sp.college_id = col.id
       WHERE r.evaluation_id = $1${collegeFilter}
         AND (
           (e.assignment_id IS NOT NULL AND s.id IS NOT NULL) OR
           (e.college_assignment_id IS NOT NULL AND cs.id IS NOT NULL) OR
           (e.project_id IS NOT NULL AND ps.id IS NOT NULL) OR
           r.submission_id IS NULL
         )`,
      values,
    );

    const results = await Promise.all(
      resultsRes.rows.map((row) => reconcileEvaluationRow(row, presignS3Url)),
    );

    res.json({
      success: true,
      evaluation: evaluation,
      results: results,
    });
  } catch (error) {
    serverError(res, error);
  }
};

exports.getAvailableEvaluators = (req, res) => {
  try {
    const evaluators = Object.keys(EVALUATOR_APIS).map((key) => ({
      id: key,
      name: EVALUATOR_APIS[key],
    }));
    res.json({ success: true, data: evaluators });
  } catch (error) {
    serverError(res, error);
  }
};

const openai = new OpenAI({ 
  apiKey: process.env.OPENAI_API_KEY || process.env.CHATGPT_API_KEY,
  baseURL: process.env.OPENAI_BASE_URL || 'https://api.deepseek.com' 
});

exports.generateTestCases = async (req, res) => {
  try {
    const { title, instructions, evaluatorType, rubric, referenceDocUrl } = req.body;

    if (!evaluatorType || !String(evaluatorType).trim()) {
      return res.status(400).json({ success: false, message: "Please select an Evaluator Type before generating test cases." });
    }
    if (!instructions) {
      return res.status(400).json({ success: false, message: "Instructions are required to generate test cases." });
    }

    let powerBiAccessCheck = null;
    let extractedRefPack = null;
    if (evaluatorType?.toLowerCase() === 'powerbi') {
      const cleanRefUrl = String(referenceDocUrl || '').trim();
      if (!cleanRefUrl) {
        return res.status(400).json({ success: false, message: "Reference Document / Google Drive link is required before generating Power BI test cases." });
      }
      powerBiAccessCheck = await probeUrlAccess(cleanRefUrl);
      if (!powerBiAccessCheck?.accessible) {
        return res.status(400).json({
          success: false,
          message: `Reference document is not accessible (${powerBiAccessCheck?.verdict || 'ACCESS_DENIED'}): ${powerBiAccessCheck?.message || 'Ensure "Anyone with the link - Viewer" is enabled.'}`,
          referenceAccess: powerBiAccessCheck,
        });
      }
      // Stage A + Stage B: if the reference link is a .pbix / Drive file (not a Google Doc), extract ground-truth schema & KPIs
      const existingPack = req.body?.existingReferencePack;
      if (existingPack?.approved && existingPack?.schema && String(existingPack?.sourceUrl || '').trim() === cleanRefUrl) {
        extractedRefPack = existingPack;
      } else if (!/docs\.google\.com\/document/i.test(cleanRefUrl)) {
        try {
          const ceBase = (process.env.CENTRAL_EVALUATOR_URL || 'http://127.0.0.1:4000').replace('localhost', '127.0.0.1');
          const packRes = await axios.post(
            `${ceBase}/powerbi/extract-reference-pack`,
            { referenceUrl: cleanRefUrl },
            { headers: { 'x-api-key': process.env.CENTRAL_EVALUATOR_API_KEY || '' }, timeout: 120000 }
          );
          if (packRes.data?.referencePack?.approved) {
            extractedRefPack = packRes.data.referencePack;
          }
        } catch (packErr) {
          const packData = packErr?.response?.data;
          const errText = String(packData?.error || '');
          const isFolderWithoutKey = /GOOGLE_DRIVE_API_KEY|NO_PBIX_FOUND/i.test(errText);
          if (packData?.stage_b_status === 'FIX_THE_PACK' && !isFolderWithoutKey) {
            return res.status(400).json({
              success: false,
              stage_b_status: 'FIX_THE_PACK',
              message: `Stage B Reference Pack Check Failed: ${packData.error || 'Reference .pbix could not be verified.'}`,
              referenceAccess: powerBiAccessCheck,
            });
          }
          if (!packData) {
            return res.status(504).json({
              success: false,
              message: `Could not reach central-evaluator to extract reference .pbix schema (${packErr.message}). Please retry.`,
            });
          }
        }
      }
    }

    let normalizedRubric = rubric;
    if (typeof rubric === 'string') {
      try {
        normalizedRubric = JSON.parse(rubric);
      } catch (e) {
        // keep as string or raw
      }
    }

    let systemPrompt;
    if (evaluatorType?.toLowerCase() === 'powerbi') {
      systemPrompt = `You are a Principal Power BI Architect and Technical Curriculum Designer.
Generate ONLY a raw JSON array of Power BI test-case objects (no markdown fences, starting with [ and ending with ]) tailored to the Assignment Title, Instructions, and Evaluation Rubric.

CRITICAL RULES:
1. STRICT 1-TO-1 RUBRIC BINDING: Every test case MUST have:
   - "test_id": unique short string like "TC_1", "TC_2", ...
   - "criterion_id": EXACT copy of the rubric criterion's "criterion_id" (e.g. "crit_1") when present in the Rubric.
   - "criterion": EXACT character-for-character copy of a "name" from the provided Rubric.
   - "test_type": one of our supported engine validators below.
   Every rubric criterion MUST have at least 1 test case.
2. STRICT SCOPE RULE (DO NOT HALLUCINATE UNREQUESTED TASKS):
   - ONLY generate DAX_FORMULA / DAX_EXECUTION if the instructions explicitly ask students to write DAX measures or calculated columns.
   - ONLY generate SCREENSHOT_REVIEW / SERVICE_EVIDENCE if the instructions explicitly ask for screenshots.
   - ONLY generate EXECUTIVE_SUMMARY if the instructions explicitly ask for a PDF/DOCX executive summary.
   - NEVER generate ANSWER_FIELD (students submit .pbix + optional screenshots, not separate typed form fields).
   - When ACTUAL REFERENCE .PBIX SCHEMA is provided in the prompt, ALWAYS use ONLY the exact table_name, columns, measures, and report_pages from that extracted .pbix schema (overriding any alternative/example names in the instructions such as "Orders or Sales" or "Sales_Amount").
   - NEVER invent fake numerical expectedValues if source dataset totals are not stated in the instructions.
   - If instructions allow multiple possible table/sheet names, include "expectedColumns" so structural matching works regardless of table name.
   - For simple Data Load / File Saved criteria, use DATA_TABLE_CHECK and POWER_QUERY_M (never SCREENSHOT_REVIEW or EXECUTIVE_SUMMARY unless screenshots/summary are requested).
   - POWER BI ENGINE RULES:
     * NEVER put a .pbix filename inside "tableName" — "tableName" MUST always be the actual Data Model table name from the instructions.
     * NEVER require "Table.PromoteHeaders" when connecting to a structured Excel Table (Kind="Table"), because Excel Tables already have headers.
     * NEVER require "Table.Profile" in POWER_QUERY_M for UI profiling options (Column Quality / Distribution / entire-dataset preview) — use SCREENSHOT_REVIEW without "requiredPageName" (since Power Query Editor is not a report page).
3. SUPPORTED test_type SCHEMAS (ALWAYS derive real table/column/measure/page/role names strictly from the Assignment Instructions — NEVER copy placeholders):
   - DATA_TABLE_CHECK: { "test_id": "TC_1", "criterion_id": "<id>", "criterion": "<name>", "test_type": "DATA_TABLE_CHECK", "tableName": "<ModelTableName>", "expectedColumns": ["<Col1>", "<Col2>"] }
   - POWER_QUERY_M: { "test_id": "TC_2", "criterion_id": "<id>", "criterion": "<name>", "test_type": "POWER_QUERY_M", "requiredMTokens": ["<MFunctionOrSourceToken>"], "tableName": "<ModelTableName>", "expectedColumns": ["<Col1>", "<Col2>"] }
   - TABLE_OUTPUT: { "test_id": "TC_3", "criterion_id": "<id>", "criterion": "<name>", "test_type": "TABLE_OUTPUT", "requiredMTokens": ["<MToken>"], "tableName": "<ModelTableName>", "expectNoDuplicates": true, "noNullColumns": ["<KeyCol>"] }
   - RELATIONSHIP: { "test_id": "TC_4", "criterion_id": "<id>", "criterion": "<name>", "test_type": "RELATIONSHIP", "fromTable": "<FactTable>", "fromColumn": "<FK>", "toTable": "<DimTable>", "toColumn": "<PK>", "expectActive": true, "expectSingleDirection": true }
   - CONTINUOUS_CALENDAR: { "test_id": "TC_5", "criterion_id": "<id>", "criterion": "<name>", "test_type": "CONTINUOUS_CALENDAR", "calendarTable": "<DateTable>", "dateColumn": "<DateCol>", "factTable": "<FactTable>", "factDateColumn": "<FactDateCol>" }
   - DAX_FORMULA: { "test_id": "TC_6", "criterion_id": "<id>", "criterion": "<name>", "test_type": "DAX_FORMULA", "measureName": "<MeasureName>", "requiredFunctions": ["<DAXFunc>"] }
   - DAX_EXECUTION: { "test_id": "TC_7", "criterion_id": "<id>", "criterion": "<name>", "test_type": "DAX_EXECUTION", "measureName": "<MeasureName>", "usePythonDaxFallback": true, "expectedValue": "<number_if_given>" }
   - REPORT_VISUAL: { "test_id": "TC_8", "criterion_id": "<id>", "criterion": "<name>", "test_type": "REPORT_VISUAL", "requiredPageName": "<PageName>", "visualType": "<VisualType>", "requiredField": "<MeasureOrCol>", "checkTopQuarterPosition": false }
   - CONDITIONAL_FORMATTING: { "test_id": "TC_9", "criterion_id": "<id>", "criterion": "<name>", "test_type": "CONDITIONAL_FORMATTING", "visualType": "<VisualType>", "requiredField": "<MeasureName>" }
   - DRILL_THROUGH: { "test_id": "TC_10", "criterion_id": "<id>", "criterion": "<name>", "test_type": "DRILL_THROUGH", "requiredPageName": "<DetailPageName>", "expectHidden": true, "expectBackButton": true, "drillField": "<FieldName>" }
   - RLS_ROLE: { "test_id": "TC_11", "criterion_id": "<id>", "criterion": "<name>", "test_type": "RLS_ROLE", "roleName": "<RoleName>", "expectedFilterContains": "<LiteralValue>" }
   - CARDINALITY_CHECK: { "test_id": "TC_12", "criterion_id": "<id>", "criterion": "<name>", "test_type": "CARDINALITY_CHECK" }
   - SCREENSHOT_REVIEW / SERVICE_EVIDENCE / EXECUTIVE_SUMMARY / ANSWER_FIELD (ONLY when instructions explicitly ask for screenshots, summary PDF/DOCX, or short answers).`;
    } else if (evaluatorType?.toLowerCase() === 'excel') {
      systemPrompt = `You are the world's foremost expert technical curriculum designer and spreadsheet engineer. Your task is to generate flawless, production-grade JSON test case configurations for an automated Excel spreadsheet grading system across ANY assignment domain (finance, business analysis, sales, HR, operations, science, engineering, basic marksheets, lookups, pivots, dashboards, text processing, or capstones).
    
Based on the Assignment Title, Instructions, and Evaluation Rubric provided, output ONLY a raw JSON array of test case objects. DO NOT output any markdown code blocks or explanations, just the raw JSON starting with [ and ending with ].

=============================================================
CRITICAL ARCHITECTURAL RULES (ZERO TOLERANCE FOR DEVIATION)
=============================================================

1. STRICT 1-TO-1 RUBRIC CRITERIA BINDING:
   - When an Evaluation Rubric is provided, EVERY generated test case MUST contain a "criterion" property whose value is an EXACT, VERBATIM, CHARACTER-FOR-CHARACTER copy of one of the "name" fields from the provided Evaluation Rubric.
   - DO NOT rephrase, DO NOT shorten, DO NOT append parentheticals like "(Text Functions)", and DO NOT invent custom criteria names.
   - EVERY criterion in the provided rubric MUST have at least one corresponding test case. If a criterion evaluates multiple aspects (e.g. "Table Formatting & Professional Structure" evaluating bold headers, currency, and percentages), create multiple distinct test cases all sharing that exact criterion name.
   - If no rubric is provided, analyze the instructions to generate 3-5 clean, professional criterion names and bind all test cases to them.

2. SPREADSHEET GRID GEOMETRY & COLUMN ALIGNMENT:
   - CAREFULLY check the column specifications in the instructions:
     * If the instructions define columns starting at Column A (e.g. "Col A", "Column A", "Cell A1", "Cell A3", "| Col A |"), you MUST use Column A! (e.g. Date in Col A, Sales Rep in Col A, Amount in Col B).
     * ONLY if the instructions explicitly mention a blank margin or state that data begins in Column B, should you shift to Column B.
     * NEVER shift tables to Columns B and C when the instructions state they reside in Columns A and B!
   - Identify which specific columns hold formulas, text, currency, and percentages based on the exact column letters or order described in the instructions.

3. DYNAMIC TEST CASE SCHEMAS WITH HEADER ANCHORS:
   - VERTICAL COLUMN ANCHORS: Include an "anchor" property containing the target column header name (e.g. "Profit Margin", "Contact", "Revenue", "Department") for vertical data and formula columns. This empowers the evaluation engine to dynamically find the student's column even if they insert helper columns or shift margins.
   - HORIZONTAL HEADER EXCLUSION RULE: DO NOT add an "anchor" property on "format_check" when checking a horizontal table header row (e.g. range "A1:F1" or "B2:I2")! Anchors are column finders and will collapse horizontal multi-column ranges into a single column.
   - SUMMARY FORMULA EXCLUSION RULE: DO NOT add an "anchor" on "function_check" when evaluating a summary total cell (e.g. range "F5:F5" with acceptedFunctions: ["SUM"])! The anchor label (e.g. "Grand Total") resides in an adjacent text cell (E5); adding the anchor redirects the function check to the text cell and causes a false failure. Use "range" directly without an anchor.
   - SUMMARY VALUE CHECKS: For "value_check", DO use the summary label as an anchor with direction "right" and offset 1 (e.g. anchor: "Grand Total", direction: "right", offset: 1, expectedValue: 8000).
   - NEVER specify a multi-column rectangle (like "D4:E35") when evaluating a single formula or function! Target ONLY the single formula column (e.g. "E4:E35") and provide the "anchor".
   - ALTERNATIVE IMPLEMENTATION INDEPENDENCE (CRITICAL ANTI-CONFLICT RULE):
     * When instructions or rubrics allow alternative methods (e.g. "PivotTable OR formulas like SUMIF/SUMIFS", or "XLOOKUP or VLOOKUP"):
     * YOU MUST GENERATE ONLY ONE PRIMARY TEST CASE for that criterion!
     * NEVER generate BOTH a "pivot_check" AND a "function_check" (or "formula_range_check") for the same criterion. Automated test suites combine multiple test cases under a single criterion with AND logic. Demanding both means a student who builds a perfect PivotTable will fail the formula check, and a student who uses formulas will fail the pivot check!
     * If a PivotTable is permitted/suggested, generate a single "pivot_check". If formulas are requested, generate "function_check" with all accepted functions (e.g. ["SUMIF", "SUMIFS", "SUM"] or ["XLOOKUP", "VLOOKUP", "INDEX"]).
   - NEVER TARGET RAW TRANSACTION DATA SHEETS FOR SUMMARY CHECKS:
     * Raw data sheets (e.g. "Sales Database", "Transactions", "Raw Data") contain unaggregated transaction rows.
     * NEVER generate "function_check" or "formula_range_check" with arbitrary ranges (like "B4:B20") pointing to raw data sheets! Summary formulas and aggregations belong either on the "Dashboard" sheet or on a dedicated summary sheet.
   - RESILIENT DASHBOARD KPI CHECKS:
     * For dashboard KPI cards (e.g. "Total Sales", "Total Revenue"), DO NOT generate rigid single-cell coordinate checks (e.g. range "B2:B2" for SUM, range "B2:B2" for bold, range "B2:B2" for center). Real students place cards in different cells (C2, D2), merge cells (B2:D3), or link them from summary tabs.
     * For KPI formula checks, use sheet "Dashboard", acceptedFunctions: ["SUM", "SUMIF", "SUMIFS"], and mustBeFormula: true WITHOUT locking to an exact cell address.

A. "formula_range_check" (Dynamic Calculations & Anti-Cheat):
   Verifies that a column contains dynamic calculated formulas without static hardcoded numbers or static math cheats (e.g. =1000).
   CRITICAL ARITHMETIC RULE: In Excel, basic math operations (multiplication *, division /, addition +, subtraction -) use operators like =F2*G2, NOT named functions! For all basic arithmetic operations, ALWAYS and ONLY use "formula_range_check". NEVER use "function_check" with "PRODUCT"!
   {
     "criterion": "<Exact Rubric Criterion Name>",
     "type": "formula_range_check",
     "sheet": "<Sheet Name>",
     "range": "J4:J35",
     "anchor": "Profit Margin",
     "mustBeFormula": true,
     "forbiddenConstants": true
   }

B. "function_check" (Specific Required Named Excel Functions):
   Verifies that specific built-in named Excel functions are actively used in formulas.
   DO NOT use function_check for simple arithmetic (*, +, -, /) or "PRODUCT".
   - Text cleaning (PROPER, TRIM, UPPER, LOWER):
     {
       "criterion": "<Exact Rubric Criterion Name>",
       "type": "function_check",
       "sheet": "<Sheet Name>",
       "range": "E4:E35",
       "anchor": "Contact",
       "acceptedFunctions": ["PROPER", "TRIM"]
     }
   - Text extraction & separation (LEFT, MID, RIGHT, FIND, SEARCH, TEXTBEFORE, TEXTAFTER, TRIM):
     {
       "criterion": "<Exact Rubric Criterion Name>",
       "type": "function_check",
       "sheet": "<Sheet Name>",
       "range": "D4:D35",
       "anchor": "First Name",
       "acceptedFunctions": ["LEFT", "MID", "RIGHT", "FIND", "SEARCH", "TEXTBEFORE", "TEXTAFTER", "TRIM"]
     }
   - Lookup functions (VLOOKUP, XLOOKUP, INDEX, MATCH):
     {
       "criterion": "<Exact Rubric Criterion Name>",
       "type": "function_check",
       "sheet": "<Sheet Name>",
       "range": "E4:E35",
       "anchor": "Department",
       "acceptedFunctions": ["VLOOKUP", "XLOOKUP", "INDEX"],
       "requireAbsoluteReferences": true
     }
   - Conditional aggregations & math (SUMIF, SUMIFS, COUNTIF, COUNTIFS, AVERAGEIF):
     {
       "criterion": "<Exact Rubric Criterion Name>",
       "type": "function_check",
       "sheet": "<Sheet Name>",
       "range": "B4:B13",
       "anchor": "Sum of Amount",
       "acceptedFunctions": ["SUMIF", "SUMIFS"]
     }
   - Summary total function check (DO NOT provide anchor; target exact formula cell):
     {
       "criterion": "<Exact Rubric Criterion Name>",
       "type": "function_check",
       "sheet": "<Sheet Name>",
       "range": "F5:F5",
       "acceptedFunctions": ["SUM"],
       "mustBeFormula": true
     }
   - Logical conditions (IF, IFS, AND, OR, IFERROR):
     {
       "criterion": "<Exact Rubric Criterion Name>",
       "type": "function_check",
       "sheet": "<Sheet Name>",
       "range": "G4:G35",
       "anchor": "Status",
       "acceptedFunctions": ["IF", "AND", "OR", "IFERROR"]
     }

C. "format_check" (Styling, Headers, Currency, Percentages):
   Tests styling and number formatting. ONLY test attributes explicitly requested in instructions!
   - Bold Table Header (HORIZONTAL ROW: DO NOT include anchor):
     {
       "criterion": "<Exact Rubric Criterion Name>",
       "type": "format_check",
       "sheet": "<Sheet Name>",
       "range": "A1:F1",
       "bold": true
     }
   - Bold Summary / Total Row:
     {
       "criterion": "<Exact Rubric Criterion Name>",
       "type": "format_check",
       "sheet": "<Sheet Name>",
       "range": "A14:B14",
       "bold": true
     }
   - Currency Formatting (VERTICAL COLUMN: include anchor):
     NOTE: In multi-sheet assignments, ONLY check currency on the presentation/Dashboard sheet where explicit currency styling was requested! Do NOT demand currency on raw database sheets unless explicitly asked.
     {
       "criterion": "<Exact Rubric Criterion Name>",
       "type": "format_check",
       "sheet": "<Sheet Name>",
       "range": "G4:H35",
       "anchor": "Sum of Amount",
       "numberFormat": "currency"
     }
   - Percentage Formatting (for Profit Margin, Growth Rates, Tax Rates):
     {
       "criterion": "<Exact Rubric Criterion Name>",
       "type": "format_check",
       "sheet": "<Sheet Name>",
       "range": "J4:J35",
       "anchor": "Profit Margin",
       "numberFormat": "percent"
     }

D. "data_check" (Data Entry Completeness & Non-Empty Records):
   Verifies that data rows are fully entered and no required fields are blank.
   Always target the actual populated columns (e.g. B4:I35), never blank spacer margins!
   {
     "criterion": "<Exact Rubric Criterion Name>",
     "type": "data_check",
     "sheet": "<Sheet Name>",
     "range": "B4:I35",
     "disallowBlanks": true
   }

E. "value_check" (Specific Fixed Numerical or Text Answers):
   CRITICAL ANTI-HALLUCINATION RULE:
   ONLY use "value_check" with "expectedValue" if the assignment instructions EXPLICITLY specify the exact starting numbers so the mathematical answer is uniquely determined.
   If students entered their own data or numbers were not given, NEVER use "value_check" with invented numbers or 0. Use "formula_range_check" or "function_check" instead!
   When checking totals, prefer dynamic anchors:
   {
     "criterion": "<Exact Rubric Criterion Name>",
     "type": "value_check",
     "sheet": "<Sheet Name>",
     "anchor": "Grand Total",
     "direction": "right",
     "offset": 1,
     "expectedValue": 25000,
     "tolerance": 1.0
   }

F. "chart_check" (Charts & Graphs):
   The engine scans all sheets across the workbook. Always keep chartType simple (e.g. "column", "bar", "line", "pie") and set minCharts to 1:
   {
     "criterion": "<Exact Rubric Criterion Name>",
     "type": "chart_check",
     "sheet": "<Sheet Name>",
     "minCharts": 1,
     "chartType": "column",
     "title": "Sales Performance"
   }

G. "pivot_check" (Pivot Tables & Data Modeling):
   Verifies that the student created native Pivot Table(s) or Data Model aggregations.
   CRITICAL COMPETENCY RULE:
   - Always set "minPivotTables": 1.
   - PIVOT TABLE SHEET AGNOSTICISM: Always OMIT the "sheet" property on "pivot_check"! Excel automatically generates PivotTables on a new worksheet (e.g. "Sheet1", "Pivot Tables"). Setting "sheet" to the raw data sheet causes false failures.
   - ONLY provide "requiredField" if the assignment instructions literally and explicitly mandate that specific field name.
   - If the instructions do not explicitly mandate exact field names, DO NOT invent arbitrary field names (like "Department" or "Product_ID")! Omit "requiredField" so the engine evaluates the student's true competency in building working Pivot Tables and aggregations.
   - NEVER generate "formula_range_check" or "function_check" alongside "pivot_check" under the same criterion!
   {
     "criterion": "<Exact Rubric Criterion Name>",
     "type": "pivot_check",
     "minPivotTables": 1
   }

H. "macro_check" (VBA Macros):
   {
     "criterion": "<Exact Rubric Criterion Name>",
     "type": "macro_check",
     "requireVba": true,
     "requiredSub": "CalculateTotal"
   }

4. RESILIENT SHEET TARGETING & ANCHORS:
   - If the instructions explicitly mandate a worksheet name (e.g. "You must name the sheet 'Dashboard'"), include "sheet": "<Sheet Name>".
   - If the sheet name is not explicitly prescribed in the instructions, DO NOT invent arbitrary sheet names (like "repository" or "Customers"). Omit "sheet" or use default "Sheet1" and provide the "anchor".
   - CRITICAL: Always include "anchor" on test cases where possible. The engine uses a 6-tier fuzzy resolver with synonyms (e.g. "Dashboard" matches "Summary", "Overview", "Sheet2") and scans cell anchors to find the correct sheet even if students keep default names like "Sheet1" or "Sheet2".

5. INTRODUCTORY / DATA ENTRY ONLY:
   If the instructions only ask students to enter data and format it with NO calculations requested, DO NOT generate "formula_range_check". Use "data_check" and "format_check".

Output ONLY the raw JSON array starting with [ and ending with ].`;
    } else if (evaluatorType?.toLowerCase() === 'visual') {
      systemPrompt += `\n8. For Visual (HTML/CSS/JavaScript DOM) assignments, generate clean, professional criteria reflecting core web development milestones:
- "Semantic HTML Structure & Elements" (Weight: 25) (Proper HTML5 semantics, layout containers, forms, inputs, buttons, tables, navigation)
- "CSS Layout & Responsive Design" (Weight: 25) (Flexbox, CSS Grid, media queries, margins, padding, alignment, card layouts)
- "JavaScript DOM Manipulation & Events" (Weight: 30) (Dynamic event listeners, click handlers, DOM element creation, innerHTML/textContent updates)
- "State Persistence & Form Handling" (Weight: 20) (LocalStorage, input validation, form submission, preventDefault, dynamic list state)
Ensure the weights sum to exactly 100 with clean numbers (e.g. 25, 25, 30, 20).`;
    } else if (evaluatorType?.toLowerCase() === 'python') {
      systemPrompt += `\n8. For Python assignments, generate clean, professional criteria reflecting core programming competencies:
- "Function Correctness & Standard Inputs" (Weight: 35) (Core algorithm logic, expected return values on standard inputs)
- "Boundary & Edge Case Handling" (Weight: 25) (Zero, empty collections/strings, negative values, type boundaries)
- "Algorithm Efficiency & Data Structures" (Weight: 20) (Optimal loops, dictionary/list comprehensions, proper time complexity)
- "Code Structure & Pythonic Conventions" (Weight: 20) (Clean naming, docstrings, PEP 8 conventions, modular structure)
Ensure the weights sum to exactly 100 (35, 25, 20, 20).`;
    } else if (evaluatorType?.toLowerCase() === 'powerbi') {
      systemPrompt += `\n8. For Power BI (.pbix) assignments, generate a rubric verifiable by inspecting the submitted .pbix model, Power Query M code, DAX measures, relationships, report visuals, RLS roles, or optional screenshots/executive summary:
- NEVER generate criteria for downloading/installing Power BI Desktop or local OS mouse clicks.
- Generate 3 to 6 clear, balanced criteria tailored strictly to the assignment instructions (e.g. "Data Source Ingestion & Types", "Power Query Transformations", "Star Schema & Relationships", "Calendar & Time Intelligence", "DAX Measures & Calculations", "Report Visuals, Slicers & Formatting", "Row-Level Security & Governance", "Executive Summary & Insights").
- Every "weight" MUST be a whole number summing to exactly 100. Every criterion "name" must be concise and clear so Power BI test cases bind 1-to-1 to it.`;
    } else if (evaluatorType?.toLowerCase() === 'sql') {
      systemPrompt = `You are the world's foremost expert Database Architect and SQL instructor. Your task is to generate flawless, production-grade JSON test case configurations for an automated PostgreSQL database grading system.

The grading engine evaluates student SQL submissions by executing their submitted SQL file/script or query in an isolated PostgreSQL database sandbox against test cases, comparing the result set mathematically with a canonical reference query.

Based on the Assignment Title, Instructions, and Evaluation Rubric provided, you must output ONLY a raw JSON object conforming to the SQL Evaluator manifest contract. DO NOT output any markdown blocks or explanations, just output the raw JSON string starting with { and ending with }.

=============================================================
CRITICAL RULES FOR SQL SCHEMA & TEST DATA (ZERO TOLERANCE FOR DEVIATION)
=============================================================

1. ZERO-TABLE & SYSTEM / CALCULATION QUERIES (CRITICAL):
   - If the assignment instructions describe an environment setup, installation check, connection check, version check, date/time check, or math calculation without custom user tables:
     * STRICT GROUNDING: You MUST inspect the instructions and extract the EXACT SQL statement requested (e.g. "SELECT 100 * 5 AS calculation_result;", "SELECT 10 * 5;", "SELECT version();", "SELECT now();").
     * ZERO TOLERANCE FOR HALLUCINATIONS: NEVER default to or substitute "SELECT version();" unless the instructions LITERALLY instruct the student to execute "SELECT version();"!
     * SINGLE QUERY CONSISTENCY: In query_only mode, the student executes one statement. Therefore, EVERY test case in the testCases array MUST use the EXACT SAME referenceQuery matching the instruction query. NEVER give different, conflicting referenceQuery values across test cases!
     * You MUST set "schema": "" (empty string).
     * You MUST set "setupSql": "" (empty string).
     * Set the root "referenceQuery" to the exact query extracted from instructions.
     * Set "mode": "query_only".
     * In "astRequirements", set "requiredClauses": [] and "forbiddenClauses": [].
     * DO NOT create fake or placeholder tables like departments or employees!
     * In "testCases", every testCase's "setupSql" MUST also be "" (empty string).
     * In "testCases", every testCase's "referenceQuery" MUST match the exact query extracted from the instructions.

2. DDL & SCRIPT MODE ASSIGNMENTS:
   - If the assignment instructions ask students to write a complete SQL script that creates tables (CREATE TABLE) and inserts records (INSERT INTO):
     * Set "mode": "script".
     * Set "referenceScript": "CREATE TABLE ...; INSERT INTO ...; CREATE INDEX ...;" (The canonical solution DDL/DML/INDEX script matching the instructions — MUST include every CREATE TABLE, INSERT, and CREATE INDEX needed for all testCases referenceQuery checks to return non-empty rows).
     * Set "schema": "" (the student's script creates the tables).
     * Set "setupSql": "" (the student's script inserts data).
     * Set "referenceQuery" to a verification query. CRITICAL: Every information_schema query MUST include "table_schema = current_schema()" and every pg_indexes query MUST include "schemaname = current_schema()".

2b. DML / DATABASE STATE CHANGE ASSIGNMENTS (UPDATE, DELETE, INSERT):
   - If the assignment asks students to modify data (e.g. "Increase employee salaries by 10%", "Delete inactive users", "Update stock quantity"):
     * Set "mode": "script".
     * Set "schema": Provide the initial table DDL (CREATE TABLE IF NOT EXISTS ...).
     * Set "setupSql": Provide realistic initial seed records (before modification).
     * Set "referenceScript": Provide canonical teacher UPDATE/DELETE statement.
     * In "testCases", set "assertionType": "database_state" and "validationType": "db_state".
     * Set "referenceQuery" to an inspection query (e.g. "SELECT id, name, salary FROM employees ORDER BY id;").

3. DOMAIN-SPECIFIC SCHEMA ADAPTATION (QUERY & PRACTICE LAB MODES):
   - If the assignment asks students to write SELECT queries against tables (single query or multi-step practice lab):
     * CAREFULLY analyze the Assignment Instructions to discover the exact tables, column names, and data types specified:
       - If hospital management: patients and appointments tables.
       - If e-commerce store: products, customers, and orders tables.
       - If university: students, courses, and enrollments tables.
       - NEVER default to departments and employees unless the instructions explicitly specify departments and employees!
     * Provide complete, valid PostgreSQL DDL in "schema" using "CREATE TABLE IF NOT EXISTS ..." with SERIAL PRIMARY KEY, INT, VARCHAR(N), NUMERIC(10,2), DATE, TIMESTAMP, BOOLEAN. Using "CREATE TABLE IF NOT EXISTS" ensures student scratchpad scripts never collide.
     * Provide clean, realistic multi-row seed data in "setupSql" (at least 3-6 rows per table).
     * MULTI-STEP / MULTI-QUERY LABS:
       - If the assignment has multiple steps or asks for multiple queries (e.g., Step 1: Top-N items, Step 2: Pagination with OFFSET):
         * Set "allowMultiStatements": true at the root level of the manifest.
         * In "testCases", map each rubric criterion/step to its own specific "referenceQuery" (e.g. Test Case 1 tests the Step 1 query, Test Case 2 tests the Step 2 query).
       - DO NOT forbid "CREATE" or "INSERT" in "forbiddenClauses" in practice labs—students frequently paste their local workbench scratchpads.
     * Set the root "referenceQuery" to the primary or final canonical query solving the prompt.

4. EXACT 1-TO-1 RUBRIC BINDING & DETERMINISTIC POLICIES:
   - If an Evaluation Rubric is provided:
     * EVERY test case's "name" property MUST BE AN EXACT, VERBATIM COPY of one of the rubric criteria names.
     * Each test case's "weight" MUST match the weight of that rubric criterion.
     * Every criterion in the rubric must have a corresponding test case, and the sum of all weights MUST equal exactly 100.
     * Include explicit "validationType" on each test case: "schema_ddl" for DDL/catalog checks, "db_state" for INSERT/UPDATE/DELETE state checks, or "query_result" for student SELECT queries.
     * Set "enforceOrder": false by default; ONLY set "enforceOrder": true when the instructions or rubric explicitly require ORDER BY or LIMIT ranking.

5. PURE POSTGRESQL SYNTAX:
   - NEVER use MySQL backticks (\`column\`), MySQL AUTO_INCREMENT, or DATETIME. Always use standard PostgreSQL syntax.

=============================================================
MANIFEST SCHEMA TEMPLATE
=============================================================
{
  "contractVersion": "1.0",
  "mode": "query_only", // "query_only" or "script"
  "allowMultiStatements": true, // set to true if assignment has multiple query steps (e.g. Step 1 + Step 2) or allows practice scripts
  "dialect": "postgres",
  "schema": "CREATE TABLE IF NOT EXISTS ... (PostgreSQL DDL, or \"\" if no user tables are needed)",
  "setupSql": "INSERT INTO ... (PostgreSQL DML seed data, or \"\" if no user tables are needed)",
  "referenceQuery": "SELECT ... (Canonical optimal solution query)",
  "enforceOrder": false, // set to true ONLY if instructions explicitly require sorting via ORDER BY
  "enforceColumnNames": false, // set to true ONLY if instructions strictly mandate specific alias names
  "astRequirements": {
    "requiredClauses": [], // e.g. "JOIN", "GROUP BY", "HAVING", "ORDER BY", "WHERE", "LIMIT" (leave empty [] for system queries)
    "forbiddenClauses": []
  },
  "testCases": [
    // CRITICAL: The testCases array MUST contain one test case for EVERY criterion in the Evaluation Rubric (2, 3, 4, 5, etc.)
    {
      "name": "<Exact Rubric Criterion 1 Name>",
      "assertionType": "result_set", // "result_set" for queries, "database_state" for DML, "schema_definition" for DDL
      "kind": "visible",
      "weight": 30,
      "referenceQuery": "SELECT ...",
      "enforceOrder": false,
      "setupSql": ""
    },
    {
      "name": "<Exact Rubric Criterion 2 Name>",
      "kind": "hidden",
      "weight": 35,
      "referenceQuery": "SELECT ...",
      "enforceOrder": false,
      "setupSql": ""
    },
    {
      "name": "<Exact Rubric Criterion 3 Name>",
      "kind": "hidden",
      "weight": 35,
      "referenceQuery": "SELECT ...",
      "enforceOrder": false,
      "setupSql": ""
    }
  ]
}

Output ONLY the raw JSON object starting with { and ending with }.`;
    } else {
      systemPrompt = `You are an expert technical curriculum designer. Your task is to generate strict JSON test case configurations for an automated code grading system.
    
Based on the Assignment Title, Instructions, and Evaluation Rubric provided by the user, you must output ONLY a raw JSON object that will be used by our JavaScript automated evaluator. DO NOT output any markdown blocks like \`\`\`json, just output the raw JSON string starting with { and ending with }.

CRITICAL RULE: Your generated test cases must closely align with the provided Evaluation Rubric criteria. Ensure that the tests verify exactly what the rubric expects the student to build.

If the assignment asks students to write global variables and use console.log (e.g. basic variables assignment), use "script" mode.
CRITICAL RULES FOR SCRIPT MODE:
1. A script executes exactly ONCE from top to bottom. It cannot test multiple conflicting variable values in a single run (like Test Case 1 vs Test Case 2 for the same variable).
2. If the instructions list multiple different scenarios for the SAME variables, ONLY generate \`expectedLogs\` for the VERY FIRST scenario. Ignore the other scenarios, as the student's script can only have one hardcoded state at a time.
3. Our evaluator uses an AI Judge to evaluate script outputs, so it's okay to just provide the core expected values (e.g. ["Rohit Sharma", "20"]). The AI Judge will handle students who add conversational text like "My name is Rohit Sharma".

Example output for script mode:
{
  "evaluationMode": "script",
  "expectedLogs": ["Expected log 1", "Expected log 2"]
}

If the assignment asks students to write a specific function with inputs and expected return values, use "function" mode.
Example output for function mode:
{
  "evaluationMode": "function",
  "entryFunction": "functionName",
  "testCases": [
    { "input": [arg1, arg2], "expected": expectedResult }
  ]
}

If you are unsure or it doesn't fit neatly into function mode, fallback to script mode.
Do not include any explanation.`;
    }

    let rubricList = [];
    if (Array.isArray(normalizedRubric)) {
      rubricList = normalizedRubric;
    } else if (normalizedRubric && Array.isArray(normalizedRubric.criteria)) {
      rubricList = normalizedRubric.criteria;
    }
    rubricList = rubricList.map((r, idx) =>
      typeof r === 'string'
        ? { criterion_id: `crit_${idx + 1}`, name: r, weight: Math.round(100 / Math.max(rubricList.length, 1)) }
        : { ...r, criterion_id: String(r.criterion_id || r.id || `crit_${idx + 1}`) }
    );
    const rubricNames = rubricList.map((r) => r.name || '').filter(Boolean);
    const resolveCriterionId = (name, existingId, fallbackIdx = 0) => {
      if (existingId && rubricList.some((r) => r.criterion_id === String(existingId))) return String(existingId);
      const clean = String(name || '').toLowerCase().trim();
      const hit = rubricList.find((r) => {
        const rn = String(r.name || '').toLowerCase().trim();
        return rn && (rn === clean || clean.includes(rn) || rn.includes(clean));
      });
      if (hit) return hit.criterion_id;
      return existingId ? String(existingId) : (rubricList[fallbackIdx]?.criterion_id || rubricList[0]?.criterion_id || null);
    };

    // Fuzzy matching helper to snap any slight paraphrasing to exact rubric name
    const snapToExactRubricName = (criterionName) => {
      if (!criterionName || rubricNames.length === 0) return criterionName;
      if (rubricNames.includes(criterionName)) return criterionName;

      const cleanCrit = criterionName.toLowerCase().trim();
      // 1. Direct case-insensitive match
      for (const rName of rubricNames) {
        if (rName.toLowerCase().trim() === cleanCrit) return rName;
      }

      // 2. Substring match
      for (const rName of rubricNames) {
        const cleanR = rName.toLowerCase().trim();
        if (cleanR.includes(cleanCrit) || cleanCrit.includes(cleanR)) return rName;
      }

      // 3. Token overlap match
      const critTokens = new Set(cleanCrit.replace(/[^a-z0-9]/g, ' ').split(/\s+/).filter(Boolean));
      let bestMatch = null;
      let maxOverlap = 0;

      for (const rName of rubricNames) {
        const rTokens = new Set(rName.toLowerCase().replace(/[^a-z0-9]/g, ' ').split(/\s+/).filter(Boolean));
        const intersection = [...critTokens].filter((t) => rTokens.has(t));
        const union = new Set([...critTokens, ...rTokens]);
        const score = union.size > 0 ? intersection.length / union.size : 0;
        if (score > maxOverlap) {
          maxOverlap = score;
          bestMatch = rName;
        }
      }

      return maxOverlap >= 0.25 ? bestMatch : criterionName;
    };

    let userPrompt = `Assignment Title: ${title || 'Untitled'}

Instructions:
${instructions}

Evaluation Rubric:
${normalizedRubric ? JSON.stringify(normalizedRubric, null, 2) : 'No rubric provided'}`;

    if (evaluatorType?.toLowerCase() === 'excel' && rubricNames.length > 0) {
      userPrompt += `\n\nCRITICAL BINDING CONTRACT:
The following are the EXACT allowed criteria names. Every test case's "criterion" property MUST be one of these exact strings (copy verbatim):
${rubricNames.map((n) => `- "${n}"`).join('\n')}
Do NOT alter spelling, casing, punctuation, or add parentheticals. Every criterion above must have at least one test case.`;
    } else if (evaluatorType?.toLowerCase() === 'visual' && rubricNames.length > 0) {
      userPrompt += `\n\nCRITICAL BINDING CONTRACT FOR VISUAL EVALUATOR:
The following are the EXACT allowed criteria names from the Evaluation Rubric:
${rubricList.map((r) => `- "${typeof r === 'string' ? r : r.name}"`).join('\n')}
Every generated test case object MUST contain a "criterion" property whose value is an exact, verbatim copy of one of these criteria names.`;
    } else if (evaluatorType?.toLowerCase() === 'python' && rubricNames.length > 0) {
      userPrompt += `\n\nCRITICAL BINDING CONTRACT FOR PYTHON EVALUATOR:
The following are the EXACT allowed criteria names and weights from the Evaluation Rubric:
${rubricList.map((r) => `- "${typeof r === 'string' ? r : r.name}" (weight: ${typeof r === 'object' && Number(r.weight) > 0 ? r.weight : 25})`).join('\n')}
In your generated "testCases" array, every test case's "criterion" MUST be an exact verbatim copy of one of these criteria names, and weights must sum to 100.`;
    } else if (evaluatorType?.toLowerCase() === 'sql' && rubricNames.length > 0) {
      userPrompt += `\n\nCRITICAL BINDING CONTRACT FOR SQL EVALUATOR:
The following are the EXACT allowed criteria IDs, names, and weights from the Evaluation Rubric:
${rubricList.map((r) => `- "${r.name}" (criterion_id: "${r.criterion_id}", weight: ${Number(r.weight) > 0 ? r.weight : 50})`).join('\n')}

In your generated "testCases" array:
1. Every test case MUST include "test_id" (e.g. "tc_1", "tc_2") and "criterion_id" copied verbatim from the rubric above (e.g. "${rubricList[0]?.criterion_id || 'crit_1'}").
2. Every test case's "name" MUST be an exact, verbatim copy of one of these criteria names.
3. Every test case's "weight" MUST match the criterion's weight.
4. Every criterion above must have at least one test case so that all rubric criteria are evaluated.`;
    }

    if (evaluatorType?.toLowerCase() === 'powerbi') {
      userPrompt += `\n\nPower BI Reference Document URL (access verified): ${String(referenceDocUrl).trim()}`;
      if (extractedRefPack?.schema) {
        userPrompt += `\n\nACTUAL REFERENCE .PBIX SCHEMA (Stage A extracted from the 100/100 .pbix — MANDATORY: use ONLY these exact table_name, columns, measures, and report_pages, overriding any alternative names mentioned in the instructions; use schema.queries to see which exact table_name contains each Power Query M function, and NEVER put split/dropped source columns into expectedColumns):\n${JSON.stringify(extractedRefPack.schema)}`;
      }
      if (extractedRefPack?.kpis && Object.keys(extractedRefPack.kpis).length > 0) {
        userPrompt += `\n\nACTUAL REFERENCE .PBIX KPI VALUES (for DAX_EXECUTION expectedValue):\n${JSON.stringify(extractedRefPack.kpis)}`;
      }
    }

    const completion = await openai.chat.completions.create({
      model: process.env.OPENAI_MODEL || "deepseek-chat",
      messages: [
        { role: "system", content: systemPrompt },
        { role: "user", content: userPrompt }
      ],
      temperature: 0.1,
    });

    let rawJson = completion.choices[0].message.content.trim();
    // In case the model outputs markdown anyway, clean it
    if (rawJson.startsWith('```json')) rawJson = rawJson.substring(7);
    if (rawJson.startsWith('```')) rawJson = rawJson.substring(3);
    if (rawJson.endsWith('```')) rawJson = rawJson.substring(0, rawJson.length - 3);
    rawJson = rawJson.trim();

    // Verify it parses correctly
    const parsedJson = JSON.parse(rawJson);

    // Deterministic Post-processing Sanitizer Guard for Excel test cases
    if (evaluatorType?.toLowerCase() === 'excel' && Array.isArray(parsedJson)) {
      const lowerInstructions = (instructions || '').toLowerCase();
      const mentionsZero = lowerInstructions.includes('zero') || lowerInstructions.includes(' 0');
      const mentionsFill = lowerInstructions.includes('fill') || lowerInstructions.includes('background') || lowerInstructions.includes('shading') || lowerInstructions.includes('color');
      const sheetMatch = instructions.match(/(?:sheet|worksheet)\s+(?:named|called|titled)?\s*["']?([A-Za-z0-9_ \(\)-]+?)["']?(?:[.,;\n\r]|$)/i);
      const targetSheet = sheetMatch && sheetMatch[1] ? sheetMatch[1].trim() : null;

      for (let i = parsedJson.length - 1; i >= 0; i--) {
        const tc = parsedJson[i];
        if (!tc) continue;

        // Auto-snap criterion name to exact rubric name
        if (tc.criterion && rubricNames.length > 0) {
          tc.criterion = snapToExactRubricName(tc.criterion);
        }

        // Auto-inject sheet name if specified in instructions and not set
        if (targetSheet && !tc.sheet) {
          tc.sheet = targetSheet;
        }

        // Sanitize Column A in data_check: only rewrite to B if instructions didn't specify Column A
        if (tc.type === 'data_check' && tc.range && typeof tc.range === 'string') {
          const rangeMatch = tc.range.match(/^A([0-9]+):([A-Z]+[0-9]+)$/i);
          const hasColAData = /col\s*a|column\s*a|cell\s*a|[|]\s*[*]*col\s*a/i.test(lowerInstructions);
          if (rangeMatch && !hasColAData) {
            tc.range = `B${rangeMatch[1]}:${rangeMatch[2]}`;
          }
        }

        // Align column letter with anchor if AI shifted column to B/C unnecessarily
        if (tc.range && typeof tc.range === 'string') {
          if (tc.anchor === 'Sales Rep' && /^[BC]/i.test(tc.range)) {
            tc.range = tc.range.replace(/^[BC]/i, 'A');
          } else if (tc.anchor === 'Sum of Amount' && /^[C]/i.test(tc.range)) {
            tc.range = tc.range.replace(/^[C]/i, 'B').replace(/:[C]/i, ':B');
          } else if (tc.anchor === 'Grand Total' && /^[BC]/i.test(tc.range)) {
            tc.range = tc.range.replace(/^[BC]/i, 'A');
          }
        }

        // Sanitize value_check: Eliminate 0-trap when exact numbers were not provided
        if (tc.type === 'value_check' && (tc.expectedValue === 0 || tc.expectedValue === '0') && !mentionsZero) {
          // Convert to function_check on the cell so student is verified for using correct formula without failing
          tc.type = 'function_check';
          tc.range = tc.cell || tc.range || 'A1';
          tc.acceptedFunctions = tc.acceptedFunctions || ['SUM'];
          delete tc.cell;
          delete tc.expectedValue;
          delete tc.tolerance;
        }

        // Sanitize function_check: eliminate arithmetic PRODUCT trap and auto-expand equivalent functions
        if (tc.type === 'function_check' && Array.isArray(tc.acceptedFunctions)) {
          const isOnlyProduct = tc.acceptedFunctions.every(f => f.toUpperCase() === 'PRODUCT');
          if (isOnlyProduct) {
            tc.type = 'formula_range_check';
            tc.mustBeFormula = true;
            tc.forbiddenConstants = true;
            delete tc.acceptedFunctions;
          } else {
            // Auto-expand modern and alternative Excel function equivalents
            const upperFns = new Set(tc.acceptedFunctions.map(f => String(f).toUpperCase()));
            if (upperFns.has('VLOOKUP') || upperFns.has('XLOOKUP')) {
              upperFns.add('VLOOKUP');
              upperFns.add('XLOOKUP');
              upperFns.add('INDEX');
              upperFns.add('MATCH');
            }
            if (upperFns.has('CONCAT') || upperFns.has('CONCATENATE')) {
              upperFns.add('CONCAT');
              upperFns.add('CONCATENATE');
              upperFns.add('TEXTJOIN');
            }
            if (upperFns.has('TEXTBEFORE') || upperFns.has('TEXTAFTER')) {
              upperFns.add('MID');
              upperFns.add('LEFT');
              upperFns.add('RIGHT');
            }
            tc.acceptedFunctions = Array.from(upperFns);
          }
        }

        // Auto-inject anchor if missing based on criterion keywords
        if (!tc.anchor && tc.criterion) {
          const lowerC = tc.criterion.toLowerCase();
          if (lowerC.includes('margin') || lowerC.includes('profit margin')) {
            tc.anchor = 'Profit Margin';
          } else if (lowerC.includes('contact') || lowerC.includes('name')) {
            tc.anchor = 'Contact';
          } else if (lowerC.includes('department') || lowerC.includes('dept')) {
            tc.anchor = 'Department';
          } else if (lowerC.includes('revenue') || lowerC.includes('sales')) {
            tc.anchor = 'Revenue';
          }
        }

        // Sanitize format_check: Strip anchor if range is a multi-column horizontal row (e.g. A1:F1 or B2:I2)
        if (tc.type === 'format_check' && tc.range) {
          const headerRowMatch = tc.range.match(/^([A-Z]+)([0-9]+):([A-Z]+)([0-9]+)$/i);
          if (headerRowMatch && headerRowMatch[2] === headerRowMatch[4] && headerRowMatch[1].toUpperCase() !== headerRowMatch[3].toUpperCase()) {
            delete tc.anchor; // Horizontal row range: DO NOT anchor to a single column!
          }
        }

        // Sanitize function_check: Strip anchor if checking summary formulas (e.g. F5 or F5:F5 with SUM)
        if (tc.type === 'function_check' && tc.anchor && /total|sum|grand/i.test(tc.anchor)) {
          delete tc.anchor;
        }

        // Sanitize data_check: Strip anchor if checking a multi-column data range (e.g. A2:C3, B1:F4)
        if (tc.type === 'data_check' && tc.range && tc.anchor) {
          const multiColDataMatch = tc.range.match(/^([A-Z]+)([0-9]+):([A-Z]+)([0-9]+)$/i);
          if (multiColDataMatch && multiColDataMatch[1].toUpperCase() !== multiColDataMatch[3].toUpperCase()) {
            delete tc.anchor;
          }
        }

        // Multi-column formula narrowing: if range spans multiple columns for a single formula (e.g. D4:E35), target the rightmost formula column
        if ((tc.type === 'function_check' || tc.type === 'formula_range_check') && tc.range && typeof tc.range === 'string') {
          const multiColMatch = tc.range.match(/^([A-Z])([0-9]+):([A-Z])([0-9]+)$/i);
          if (multiColMatch && multiColMatch[1].toUpperCase() !== multiColMatch[3].toUpperCase()) {
            tc.range = `${multiColMatch[3].toUpperCase()}${multiColMatch[2]}:${multiColMatch[3].toUpperCase()}${multiColMatch[4]}`;
          }
        }

        // Sanitize format_check: Strip hasFill if instructions never asked for background fill
        if (tc.type === 'format_check' && tc.hasFill && !mentionsFill) {
          delete tc.hasFill;
        }

        // De-duplicate redundant formula_range_checks for the same sheet and anchor
        if (tc.type === 'formula_range_check') {
          const dupIndex = parsedJson.findIndex((other, idx) => 
            idx !== i && other && other.type === 'formula_range_check' && 
            other.sheet === tc.sheet && other.anchor === tc.anchor && other.criterion === tc.criterion
          );
          if (dupIndex !== -1 && dupIndex < i) {
            parsedJson.splice(i, 1);
            continue;
          }
        }
      }

      // Guarantee every single rubric criterion has at least one test case
      if (rubricNames.length > 0) {
        const coveredCriteria = new Set(parsedJson.map((t) => t.criterion));
        for (const rName of rubricNames) {
          if (!coveredCriteria.has(rName)) {
            const lowerR = rName.toLowerCase();
            let fallbackType = 'data_check';
            let fallbackProps = { range: 'A2:Z100', disallowBlanks: false, minRowCount: 2 };

            if (lowerR.includes('formula') || lowerR.includes('calc') || lowerR.includes('profit') || lowerR.includes('margin') || lowerR.includes('sum')) {
              fallbackType = 'formula_range_check';
              fallbackProps = { range: 'A2:Z100', mustBeFormula: true, forbiddenConstants: true, anchor: 'Total' };
            } else if (lowerR.includes('format') || lowerR.includes('style') || lowerR.includes('bold')) {
              fallbackType = 'format_check';
              fallbackProps = { range: 'A1:Z2', bold: true };
            } else if (lowerR.includes('text') || lowerR.includes('clean') || lowerR.includes('proper') || lowerR.includes('trim')) {
              fallbackType = 'function_check';
              fallbackProps = { range: 'A2:Z100', acceptedFunctions: ['PROPER', 'TRIM', 'CONCAT', 'CONCATENATE', 'LEFT', 'MID', 'RIGHT'] };
            } else if (lowerR.includes('lookup') || lowerR.includes('xlookup') || lowerR.includes('vlookup')) {
              fallbackType = 'function_check';
              fallbackProps = { range: 'A2:Z100', acceptedFunctions: ['VLOOKUP', 'XLOOKUP', 'INDEX', 'MATCH', 'FILTER'] };
            } else if (lowerR.includes('pivot') || lowerR.includes('summary') || lowerR.includes('model') || lowerR.includes('relation') || lowerR.includes('diagram')) {
              fallbackType = 'pivot_check';
              fallbackProps = { minPivotTables: 1 };
            } else if (lowerR.includes('chart') || lowerR.includes('graph') || lowerR.includes('visual')) {
              fallbackType = 'chart_check';
              fallbackProps = { minCharts: 1 };
            } else if (lowerR.includes('query') || lowerR.includes('etl')) {
              fallbackType = 'power_query_check';
              fallbackProps = { requireQuery: true };
            } else if (lowerR.includes('conditional')) {
              fallbackType = 'conditional_formatting_check';
              fallbackProps = { minRules: 1 };
            } else if (lowerR.includes('validation') || lowerR.includes('dropdown')) {
              fallbackType = 'data_validation_check';
              fallbackProps = { minValidations: 1 };
            }

            parsedJson.push({
              criterion: rName,
              type: fallbackType,
              ...(targetSheet ? { sheet: targetSheet } : {}),
              ...fallbackProps
            });
            coveredCriteria.add(rName);
          }
        }

        // Align test case weights to rubric weights
        const rubricWeightMap = {};
        rubricList.forEach(r => {
          const rName = typeof r === 'string' ? r : r.name;
          const rWeight = typeof r === 'object' && Number(r.weight) > 0 ? Number(r.weight) : (100 / Math.max(rubricNames.length, 1));
          if (rName) rubricWeightMap[rName] = rWeight;
        });

        const critCount = {};
        parsedJson.forEach(tc => {
          const cName = tc.criterion || rubricNames[0] || 'General';
          critCount[cName] = (critCount[cName] || 0) + 1;
        });

        parsedJson.forEach(tc => {
          const cName = tc.criterion || rubricNames[0] || 'General';
          const totalCritWeight = rubricWeightMap[cName] || (100 / Math.max(Object.keys(critCount).length, 1));
          const count = critCount[cName] || 1;
          tc.weight = Math.round((totalCritWeight / count) * 100) / 100;
        });
      }
    }

    // Deterministic Post-processing Sanitizer Guard for SQL test cases
    if (evaluatorType?.toLowerCase() === 'sql') {
      let finalSqlManifest = parsedJson;
      // If AI output an array, wrap it in a proper manifest object
      if (Array.isArray(parsedJson)) {
        finalSqlManifest = {
          contractVersion: '1.0',
          mode: 'query_only',
          dialect: 'postgres',
          schema: '',
          setupSql: '',
          referenceQuery: '',
          testCases: parsedJson
        };
      }

      // Ensure contract defaults
      finalSqlManifest.contractVersion = finalSqlManifest.contractVersion || '1.0';
      finalSqlManifest.dialect = finalSqlManifest.dialect || 'postgres';
      finalSqlManifest.mode = finalSqlManifest.mode || 'query_only';

      // Dialect cleanups (convert MySQL backticks to standard Postgres quotes or remove them)
      const sanitizeSqlDialect = (sqlStr) => {
        if (!sqlStr || typeof sqlStr !== 'string') return sqlStr;
        let out = sqlStr
          .replace(/`([a-zA-Z0-9_]+)`/g, '"$1"') // replace backticks with standard quotes
          .replace(/\bINT\s+AUTO_INCREMENT\s+PRIMARY\s+KEY\b/gi, 'SERIAL PRIMARY KEY')
          .replace(/\bAUTO_INCREMENT\b/gi, '')
          .replace(/\bDATETIME\b/gi, 'TIMESTAMP');
        // Scope catalog queries to current_schema() so generated manifests never leak across schemas
        if (/information_schema\./i.test(out) && !/\b(?:table_schema|constraint_schema|current_schema)\b/i.test(out)) {
          out = /\bWHERE\b/i.test(out)
            ? out.replace(/\bWHERE\b/i, 'WHERE table_schema = current_schema() AND')
            : out.replace(/(?=\bORDER\s+BY\b|\bGROUP\s+BY\b|\bLIMIT\b|;|$)/i, ' WHERE table_schema = current_schema() ');
        }
        if (/pg_indexes/i.test(out) && !/\b(?:schemaname|current_schema)\b/i.test(out)) {
          out = /\bWHERE\b/i.test(out)
            ? out.replace(/\bWHERE\b/i, 'WHERE schemaname = current_schema() AND')
            : out.replace(/(?=\bORDER\s+BY\b|\bGROUP\s+BY\b|\bLIMIT\b|;|$)/i, ' WHERE schemaname = current_schema() ');
        }
        return out;
      };

      finalSqlManifest.schema = sanitizeSqlDialect(finalSqlManifest.schema || '');
      finalSqlManifest.setupSql = sanitizeSqlDialect(finalSqlManifest.setupSql || '');
      finalSqlManifest.referenceQuery = sanitizeSqlDialect(finalSqlManifest.referenceQuery || '');
      finalSqlManifest.referenceScript = sanitizeSqlDialect(finalSqlManifest.referenceScript || '');

      // In script mode, if referenceScript is missing, extract all CREATE TABLE / INSERT INTO statements from instructions
      if (finalSqlManifest.mode === 'script' && !finalSqlManifest.referenceScript) {
        const ddlMatches = (instructions || '').match(/(?:CREATE\s+TABLE|INSERT\s+INTO)[\s\S]*?;/gi);
        if (ddlMatches && ddlMatches.length > 0) {
          finalSqlManifest.referenceScript = ddlMatches.join('\n\n');
        }
      }

      // Check if instructions specify a concrete query that the AI might have hallucinated as version()
      const instrQueryMatch = (instructions || '').match(/\b(SELECT\s+[\s\S]*?;)/i);
      const instructedQuery = instrQueryMatch ? instrQueryMatch[1].trim() : null;
      const instructionsMentionVersion = /select\s+version\s*\(\s*\)|version\(\)/i.test(instructions || '');

      if (instructedQuery && !instructionsMentionVersion && /version\s*\(\s*\)/i.test(finalSqlManifest.referenceQuery || '')) {
        finalSqlManifest.referenceQuery = instructedQuery;
      }

      // Zero-table query detection: if reference query is a server/system query or calculation without tables, enforce zero tables
      const refQueryClean = (finalSqlManifest.referenceQuery || '').trim().toLowerCase();
      const isSystemQuery = /^select\s+(version|now|current_database|current_user|current_date|current_timestamp|1|10|\d+)\s*(\(\s*\))?\s*;?$/i.test(refQueryClean) ||
                            (!finalSqlManifest.schema && !finalSqlManifest.setupSql && !/\bfrom\b/i.test(refQueryClean)) ||
                            instructionsMentionVersion;

      if (isSystemQuery) {
        finalSqlManifest.schema = '';
        finalSqlManifest.setupSql = '';
        if (!finalSqlManifest.referenceQuery || !finalSqlManifest.referenceQuery.trim()) {
          finalSqlManifest.referenceQuery = instructedQuery || (instructionsMentionVersion ? 'SELECT version();' : 'SELECT 1;');
        }
      }

      // Canonical reference query for query_only mode: student submits 1 query, so all test cases must evaluate the same target query
      let canonicalRefQuery = finalSqlManifest.referenceQuery;
      if (!canonicalRefQuery || (!instructionsMentionVersion && /version\s*\(\s*\)/i.test(canonicalRefQuery))) {
        if (instructedQuery) {
          canonicalRefQuery = instructedQuery;
        } else if (Array.isArray(finalSqlManifest.testCases)) {
          const nonVersion = finalSqlManifest.testCases.find((tc) => tc.referenceQuery && !/version\s*\(\s*\)/i.test(tc.referenceQuery));
          if (nonVersion) canonicalRefQuery = nonVersion.referenceQuery;
        }
      }
      finalSqlManifest.referenceQuery = canonicalRefQuery || (instructionsMentionVersion ? 'SELECT version();' : 'SELECT 1;');

      // Sanitize testCases array
      if (!Array.isArray(finalSqlManifest.testCases) || finalSqlManifest.testCases.length === 0) {
        finalSqlManifest.testCases = [
          {
            name: rubricNames[0] || 'Verification Query Execution',
            kind: 'visible',
            weight: 50,
            referenceQuery: finalSqlManifest.referenceQuery,
            enforceOrder: Boolean(finalSqlManifest.enforceOrder)
          },
          {
            name: rubricNames[1] || 'SQL Environment & Syntax Accuracy',
            kind: 'hidden',
            weight: 50,
            setupSql: '',
            referenceQuery: finalSqlManifest.referenceQuery,
            enforceOrder: Boolean(finalSqlManifest.enforceOrder)
          }
        ];
      } else {
        // Sanitize queries within each test case
        finalSqlManifest.testCases = finalSqlManifest.testCases.map((tc) => {
          let testRefQuery = sanitizeSqlDialect(tc.referenceQuery || finalSqlManifest.referenceQuery);
          // If this test case has version() but the instructions never asked for version(), replace it with canonical query
          if (!instructionsMentionVersion && /version\s*\(\s*\)/i.test(testRefQuery)) {
            testRefQuery = finalSqlManifest.referenceQuery;
          }
          return {
            ...tc,
            setupSql: isSystemQuery ? '' : sanitizeSqlDialect(tc.setupSql || ''),
            referenceQuery: testRefQuery
          };
        });
      }

      // Rubric alignment: Ensure every rubric criterion is mapped to a test case and weights match exactly
      if (rubricList.length > 0) {
        // 1. Map test case names to exact rubric criteria names
        finalSqlManifest.testCases.forEach((tc) => {
          if (tc.name) {
            tc.name = snapToExactRubricName(tc.name);
          }
        });

        // 2. Ensure every rubric criterion has at least one test case
        const coveredCriteria = new Set(finalSqlManifest.testCases.map((tc) => tc.name));
        rubricList.forEach((rObj, rIdx) => {
          const rName = typeof rObj === 'string' ? rObj : (rObj.name || '');
          const rWeight = typeof rObj === 'object' && Number(rObj.weight) > 0 ? Number(rObj.weight) : 50;
          if (rName && !coveredCriteria.has(rName)) {
            finalSqlManifest.testCases.push({
              name: rName,
              kind: rIdx === 0 ? 'visible' : 'hidden',
              weight: rWeight,
              setupSql: isSystemQuery ? '' : (finalSqlManifest.setupSql || ''),
              referenceQuery: finalSqlManifest.referenceQuery || 'SELECT version();',
              enforceOrder: Boolean(finalSqlManifest.enforceOrder)
            });
            coveredCriteria.add(rName);
          }
        });

        // 3. If test case count matches rubric criteria count, enforce exact criteria names and weights 1-to-1
        if (finalSqlManifest.testCases.length === rubricList.length) {
          finalSqlManifest.testCases.forEach((tc, idx) => {
            const rName = typeof rubricList[idx] === 'string' ? rubricList[idx] : (rubricList[idx].name || '');
            const rWeight = typeof rubricList[idx] === 'object' && Number(rubricList[idx].weight) > 0 ? Number(rubricList[idx].weight) : 50;
            if (rName) {
              tc.name = rName;
              tc.weight = rWeight;
            }
          });
        }
      }

      // Balance weights so they sum to 100
      const totalWeight = finalSqlManifest.testCases.reduce((sum, tc) => sum + (Number(tc.weight) || 0), 0);
      if (totalWeight !== 100 && finalSqlManifest.testCases.length > 0) {
        const defaultPerTest = Math.floor(100 / finalSqlManifest.testCases.length);
        let remaining = 100;
        finalSqlManifest.testCases.forEach((tc, idx) => {
          if (idx === finalSqlManifest.testCases.length - 1) {
            tc.weight = remaining;
          } else {
            tc.weight = defaultPerTest;
            remaining -= defaultPerTest;
          }
        });
      }

      // Auto-extract required AST clauses if not provided (leave empty for zero-table queries)
      if (!finalSqlManifest.astRequirements || !Array.isArray(finalSqlManifest.astRequirements.requiredClauses)) {
        if (isSystemQuery) {
          finalSqlManifest.astRequirements = {
            requiredClauses: [],
            forbiddenClauses: []
          };
        } else {
          const refUpper = (finalSqlManifest.referenceQuery || '').toUpperCase();
          const detectedClauses = [];
          if (refUpper.includes('JOIN')) detectedClauses.push('JOIN');
          if (refUpper.includes('GROUP BY')) detectedClauses.push('GROUP BY');
          if (refUpper.includes('HAVING')) detectedClauses.push('HAVING');
          if (refUpper.includes('ORDER BY')) detectedClauses.push('ORDER BY');
          if (refUpper.includes('LIMIT')) detectedClauses.push('LIMIT');
          if (refUpper.includes('UNION')) detectedClauses.push('UNION');
          if (refUpper.includes('OVER') || refUpper.includes('PARTITION BY')) detectedClauses.push('WINDOW');
          
          finalSqlManifest.astRequirements = {
            requiredClauses: detectedClauses,
            forbiddenClauses: []
          };
        }
      }

      if (Array.isArray(finalSqlManifest.testCases)) {
        finalSqlManifest.testCases = finalSqlManifest.testCases.map((tc, idx) => {
          const test_id = tc.test_id || tc.id || `tc_${idx + 1}`;
          const criterion_id = resolveCriterionId(tc.name, tc.criterion_id, idx);
          return {
            ...tc,
            test_id,
            ...(criterion_id ? { criterion_id } : {}),
          };
        });
      }

      return res.json({
        success: true,
        testCases: JSON.stringify(finalSqlManifest, null, 2)
      });
    }

    if (evaluatorType?.toLowerCase() === 'powerbi') {
      const rawArr = Array.isArray(parsedJson)
        ? parsedJson
        : (Array.isArray(parsedJson?.testCases) ? parsedJson.testCases : []);
      const tcArray = rawArr.map((tc, idx) => {
        const test_id = tc.test_id || tc.id || `TC_${idx + 1}`;
        const criterion_id = resolveCriterionId(tc.criterion || tc.name, tc.criterion_id, idx);
        return {
          ...tc,
          test_id,
          ...(criterion_id ? { criterion_id } : {}),
        };
      });
      const powerBiManifest = {
        version: 'v1',
        referencePack: {
          version: 'v1',
          approved: true,
          stage_b_status: extractedRefPack?.stage_b_status || 'DOC_VERIFIED',
          sourceUrl: String(referenceDocUrl).trim(),
          platform: powerBiAccessCheck?.platform || 'google_drive',
          accessVerified: true,
          verifiedAt: new Date().toISOString(),
          ...(extractedRefPack?.hash ? { hash: extractedRefPack.hash } : {}),
          ...(extractedRefPack?.schema ? { schema: extractedRefPack.schema } : {}),
          ...(extractedRefPack?.expectedOutputs ? { expectedOutputs: extractedRefPack.expectedOutputs } : {}),
          ...(extractedRefPack?.kpis ? { kpis: extractedRefPack.kpis } : {}),
        },
        testCases: tcArray,
      };
      return res.json({
        success: true,
        testCases: JSON.stringify(powerBiManifest, null, 2),
        referenceAccess: powerBiAccessCheck,
        referencePackStatus: extractedRefPack ? {
          stage_b_status: extractedRefPack.stage_b_status,
          tablesCount: extractedRefPack.schema?.tables?.length || 0,
          measuresCount: extractedRefPack.schema?.measures?.length || 0,
        } : null,
      });
    }

    return res.json({
      success: true,
      testCases: JSON.stringify(parsedJson, null, 2)
    });
  } catch (error) {
    console.error("AI Generation Error:", error);
    return serverError(res, error);
  }
};

exports.generateRubric = async (req, res) => {
  try {
    const { title, instructions, evaluatorType } = req.body;

    if (!evaluatorType || !String(evaluatorType).trim()) {
      return res.status(400).json({ success: false, message: "Please select an Evaluator Type before generating a rubric." });
    }
    if (!instructions) {
      return res.status(400).json({ success: false, message: "Instructions are required to generate a rubric." });
    }

    let systemPrompt = `You are the world's foremost expert technical curriculum designer and spreadsheet engineer. Your task is to generate a strict JSON evaluation rubric for an automated code and spreadsheet grading system.
    
Based on the Assignment Title and Instructions provided by the user, you must output ONLY a raw JSON array of objects. DO NOT output any markdown code blocks or explanations, just output the raw JSON string starting with [ and ending with ].

CRITICAL RULES:
1. The output MUST be a JSON array of objects.
2. Each object must have exactly three keys: "name" (string), "description" (string), and "weight" (number).
3. The sum of all "weight" values MUST equal exactly 100.
4. If the user instructions include an existing rubric with a different total (e.g. 20 marks or 50 marks), you MUST proportionally scale each criterion's weight so the total equals exactly 100.
5. Each "name" must be UNIQUE. Do not use the same name twice.
6. Do not include any explanation.
7. ASSIGNMENT COMPLEXITY ADAPTATION:
Identify the complexity of the assignment based on the title and instructions:
- Simple / Introductory Class Exercise: Generate 2-3 focused criteria.
- Standard Project / Mid-level Assignment: Generate 3-5 distinct, balanced criteria.
- Advanced / Capstone Assignment: Generate 5-7 comprehensive criteria.`;

    if (evaluatorType === 'react') {
      systemPrompt += `\n8. For React assignments, the "name" field MUST be chosen strictly from the following exact predefined list:
- "Components Render Correctly" (Use for UI rendering / layout)
- "State Updates" (Use for React state management, hooks)
- "Props Handling" (Use for props passing, data flow)
- "Routing Works" (Use for React Router or navigation)
- "API Integration" (Use for fetch/axios/data fetching)
- "Code Structure" (Use for clean code, standard practices)
You may choose 2-5 from this list based on the instructions and the complexity rules above, but YOU MUST NOT INVENT CUSTOM NAMES outside of this exact list.`;
    } else if (evaluatorType === 'backend' || evaluatorType === 'AI') {
      systemPrompt += `\n8. For Backend assignments, the "name" field MUST be chosen strictly from the following exact predefined list:
- "API Endpoints" (Use for routing, endpoints, HTTP methods)
- "Database Operations" (Use for Models, Schemas, Queries, CRUD)
- "Middleware & Auth" (Use for error handling, JWT, authentication)
- "Controller Logic" (Use for business logic, data formatting)
- "Code Structure" (Use for clean code, separation of concerns, MVC)
You may choose 2-5 from this list based on the instructions and the complexity rules above, but YOU MUST NOT INVENT CUSTOM NAMES outside of this exact list.`;
    } else if (evaluatorType?.toLowerCase() === 'fullstack') {
      systemPrompt += `\n8. For Fullstack assignments, the "name" field MUST be chosen strictly from the following exact predefined list:
- "Frontend UI & Components" (Use for React rendering, responsive design, structure)
- "Frontend State & Data Fetching" (Use for React state, hooks, fetch/axios)
- "Backend API & Routing" (Use for Express routes, HTTP methods, CORS)
- "Backend Logic & Database" (Use for business logic, validation, database models)
- "Fullstack Integration" (Use for end-to-end data flow between client and server)
- "Code Quality & Structure" (Use for clean code, file structure, package.json across both environments)
You must select 3-6 criteria from this list that cover both Frontend and Backend, based on the instructions and complexity rules above. YOU MUST NOT INVENT CUSTOM NAMES outside of this exact list.`;
    } else if (evaluatorType?.toLowerCase() === 'excel') {
      systemPrompt += `\n8. For Excel Spreadsheet assignments, generate clean, professional, and distinct rubric criteria reflecting the core skills and milestones in the instructions:
- Generate 3 to 5 clear, descriptive criteria names tailored dynamically to the assignment.
- Standard skill categories to draw from or adapt based on instructions:
  - "Table Formatting & Professional Structure" (Bold headers, proper borders, currency $, percentages %, alignment)
  - "Contact Name Cleaning with Text Functions" or "Data Cleaning & Text Manipulation" (PROPER, TRIM, CONCAT, TEXTSPLIT, casing)
  - "Client & Ticker Separation" or "Data Splitting & Extraction" (Separating columns, delimiters, LEFT/MID/RIGHT)
  - "Dynamic Profit Margin Calculation" or "Formulas & Dynamic Calculations" (SUM, AVERAGE, ratios, arithmetic, cell referencing)
  - "Department Categorization & Completeness" or "Data Entry & Completeness" (No missing records, complete rows, categories)
  - "Lookup & Reference Functions" (VLOOKUP, XLOOKUP, INDEX/MATCH, absolute $)
  - "Logical & Conditional Calculations" (IF, IFS, AND, OR, IFERROR)
  - "Pivot Tables & Data Summaries" (Native Pivot tables, data fields, aggregations)
  - "Data Visualizations & Charts" (Column/Bar charts, line graphs, KPIs)
- CRITICAL RULES FOR EXCEL RUBRICS:
  - Use concise, elegant, professional criteria names (2-5 words).
  - DO NOT include generic programming terms like "Code Quality" or "MVC Architecture" for spreadsheet assignments.
  - Weights MUST sum to exactly 100 with clean, rounded numbers (e.g., 25, 25, 20, 15, 15 or 30, 30, 20, 20).
  - Every criterion name must be clear so that automated test cases can bind to it with 100% precision.`;
    } else if (evaluatorType?.toLowerCase() === 'powerbi') {
      systemPrompt += `\n8. For Power BI (.pbix) assignments, generate a rubric verifiable by inspecting the submitted .pbix model, Power Query M code, DAX measures, relationships, report visuals, RLS roles, or optional screenshots/executive summary:
- NEVER generate criteria for downloading/installing Power BI Desktop or local OS mouse clicks.
- Generate 3 to 6 clear, balanced criteria tailored strictly to the assignment instructions (e.g. "Data Source Ingestion & Types", "Power Query Transformations", "Star Schema & Relationships", "Calendar & Time Intelligence", "DAX Measures & Calculations", "Report Visuals, Slicers & Formatting", "Row-Level Security & Governance", "Executive Summary & Insights").
- Every "weight" MUST be a whole number summing to exactly 100. Every criterion "name" must be concise and clear so Power BI test cases bind 1-to-1 to it.`;
    } else if (evaluatorType?.toLowerCase() === 'sql') {
      systemPrompt += `\n8. For SQL Database assignments, you are designing a rubric for an AUTOMATED grading engine that executes student-submitted SQL files, scripts, or queries in a sandboxed PostgreSQL database:
- AUTOMATED CODE EVALUATION PRINCIPLE (CRITICAL):
  - The evaluator CANNOT grade physical machine installation steps, OS wizard dialogs, pgAdmin GUI clicks, or setting localhost passwords.
  - NEVER generate rubric criteria for downloading installers, installing pgAdmin, setting master passwords, or launching desktop applications.
  - ALL criteria MUST be strictly verifiable by analyzing or executing the student's submitted SQL code/file.

- ASSIGNMENT SCENARIOS:
  Scenario A: Environment Setup / Connection / Basic Verification Labs:
    - CAREFULLY inspect the instructions for the EXACT statement or calculation the student is asked to run.
    - Generate exactly 2 clear, code-verifiable criteria:
      1. Tailored Query Criterion (Weight: 50): Name it based on what is ACTUALLY instructed:
         - If a calculation statement is requested: "Database Connection & Server Calculation Query" (Weight: 50): Student correctly writes and executes the requested calculation statement (e.g. SELECT 100 * 5 AS calculation_result;) returning the expected computed value.
         - If a version check is requested: "Database Connection & Version Verification Query" (Weight: 50): Student correctly writes and executes the system verification query (e.g. SELECT version();) returning the expected version string.
         - Otherwise: Name it after the exact query requested in the instructions.
      2. "PostgreSQL Environment & Syntax Accuracy" (Weight: 50): Query adheres to valid PostgreSQL syntax without syntax errors, Cartesian explosions, or unauthorized statements.

  Scenario B: DDL / Schema Design Script Assignments (e.g., CREATE TABLE, PRIMARY KEY, FOREIGN KEY, INSERT INTO):
    - Generate 3-4 focused criteria:
      1. "Schema DDL & Table Creation" (Weight: 30): Tables defined with correct names, appropriate column data types, and nullability.
      2. "Primary & Foreign Key Constraints" (Weight: 25): Correct PRIMARY KEY and FOREIGN KEY/REFERENCES constraints preserving relational integrity.
      3. "Data Insertion & DML Records" (Weight: 25): Multi-row INSERT INTO statements populating all required seed records accurately.
      4. "Script Execution & Data Consistency" (Weight: 20): Script executes sequentially from top to bottom without dependency ordering errors or constraint violations.

  Scenario C: Data Query / SELECT Assignments (e.g., Single-table queries, Joins, Aggregations, Filtering, Subqueries):
    - Generate 3-4 criteria tailored ONLY to the concepts explicitly requested in the instructions:
      - "SQL Syntax & Column Projections" (Weight: 25-30): Valid PostgreSQL SELECT query with correct column aliases and projections.
      - "Filtering & WHERE Conditions" (Weight: 25-30): Accurate WHERE predicates, handling comparison operators, date ranges, or NULLs.
      - "Table Joins & Relationships" (Weight: 20-30, ONLY IF JOINS ARE REQUIRED): Correct INNER/LEFT JOIN syntax connecting tables on matching foreign keys.
      - "Data Aggregation & Grouping" (Weight: 20-30, ONLY IF AGGREGATIONS ARE REQUIRED): Correct GROUP BY, HAVING, and aggregate functions (COUNT, SUM, AVG).
      - "Sorting & Result Pagination" (Weight: 15-20, ONLY IF ORDER BY / LIMIT IS REQUIRED): Proper ORDER BY sort order and LIMIT clause.
    - DO NOT generate "Table Joins" or "Data Aggregation" if the assignment only queries a single table without aggregations!

- CRITICAL: The weights of all criteria MUST sum to exactly 100 with clean, rounded numbers (e.g., 50, 50 or 30, 25, 25, 20 or 25, 25, 25, 25).`;
    } else if (evaluatorType?.toLowerCase() === 'visual') {
      systemPrompt += `\n8. For Visual / HTML & CSS / JavaScript DOM Web assignments, you are designing a rubric for an automated browser & source code grading engine:
- ASSIGNMENT TIER IDENTIFICATION (CRITICAL):
  Analyze the title and instructions to identify the assignment's exact technical tier:

  TIER 1: BEGINNER HTML / MULTI-PAGE HTML ONLY:
  - Trigger: The instructions focus on HTML tags, document structure, forms, tables, links, images, or multi-page sites (e.g. "HTML only", "My College Website", "build pages using HTML").
  - STRICT PROHIBITION: DO NOT generate ANY criteria for CSS, styling, colors, Flexbox, or JavaScript!
  - Generate 3 to 5 focused criteria tailored to the requested HTML features:
    * "Semantic HTML & Document Hierarchy": Proper doctype, <title>, headings (<h1>-<h6>), <header>, <nav>, <main>, <section>, <article>, <footer>, <p>, and text formatting.
    * "Multi-Page Navigation & Linking": Working anchor tags (<a href>) connecting the site's pages (e.g., home.html, departments.html, contact.html) with valid relative URLs.
    * "Forms & User Input": (if requested): <form>, labeled <input>, <textarea>, <select>, <button type="submit">.
    * "Tables & Structured Data": (if requested): <table>, <thead>, <tbody>, <tr>, <th>, <td>.
    * "Media & Image Assets": <img> tags with valid paths and meaningful alt attributes.

  TIER 2: HTML + CSS / RESPONSIVE WEB DESIGN:
  - Trigger: The instructions specifically ask for CSS styling, layouts, stylesheets, colors, or responsiveness.
  - STRICT PROHIBITION: DO NOT generate JavaScript or interactivity criteria!
  - Generate 3 to 5 balanced criteria:
    * "Semantic HTML Structure": Proper page layout and semantic tags.
    * "CSS Layout & Flexbox/Grid": Flexbox or Grid layout (display: flex/grid, justify-content, align-items, flex-direction).
    * "Styling & Visual Design": Colors, typography (font-family, font-size), spacing (margin, padding), borders, shadows.
    * "External Stylesheet Linking": Proper <link rel="stylesheet" href="*.css"> tags and clean file organization.
    * "Responsive Design & Media Queries": (if requested): Viewport meta tag, @media queries adapting layout to mobile/tablet.

  TIER 3: HTML + CSS + JAVASCRIPT DOM / INTERACTIVE WEB APPS:
  - Trigger: The instructions require dynamic interactivity, event handling, DOM manipulation, timers, calculators, clocks, or game logic (e.g. "DOM", "JavaScript", "click event", "setInterval", "calculator").
  - Generate 3 to 5 comprehensive criteria:
    * "UI Structure & Layout": Semantic HTML and CSS layout for the application interface.
    * "DOM Queries & Event Listeners": Proper querySelector/getElementById and addEventListener for user actions (click, input, submit, change).
    * "Dynamic DOM State & UI Updates": Dynamically updating textContent, innerHTML, styles, or classList in response to user events.
    * "Functional Logic & API/Timers": Correct calculation logic, form handling, setInterval/setTimeout, or Date API usage as specified.
    * "Code Quality & Script Linking": Proper <script src="*.js"> linking, no uncaught exceptions, and clean separation of concerns.

- CRITICAL: In each criterion's "description", include concrete guidance mentioning expected HTML tags, CSS properties, or JavaScript APIs so the automated evaluator can verify them with 100% precision.
- The weights of all criteria MUST sum to exactly 100 with clean, rounded numbers (e.g., 30, 25, 25, 20 or 35, 35, 30 or 25, 25, 25, 25).`;
    }

    systemPrompt += `

Example output format (adapt criteria count dynamically: 2 criteria for simple/setup labs, 3-4 for standard queries/DDL, 4-6 for complex/analytics assignments):
[
  { "name": "${evaluatorType === 'react' ? 'State Updates' : (evaluatorType === 'backend' ? 'API Endpoints' : (evaluatorType?.toLowerCase() === 'fullstack' ? 'Fullstack Integration' : (evaluatorType?.toLowerCase() === 'excel' ? 'Table Formatting & Professional Structure' : (evaluatorType?.toLowerCase() === 'sql' ? 'SQL Syntax & Column Projections' : (evaluatorType?.toLowerCase() === 'visual' ? 'Semantic HTML & Page Structure' : 'Feature A')))))}", "description": "Accurate syntax and column selections.", "weight": 30 },
  { "name": "${evaluatorType === 'react' ? 'Components Render Correctly' : (evaluatorType === 'backend' ? 'Database Operations' : (evaluatorType?.toLowerCase() === 'fullstack' ? 'Backend API & Routing' : (evaluatorType?.toLowerCase() === 'excel' ? 'Dynamic Calculations & Formulas' : (evaluatorType?.toLowerCase() === 'sql' ? 'Table Joins & Relationships' : (evaluatorType?.toLowerCase() === 'visual' ? 'CSS Styling & Layout Alignment' : 'Feature B')))))}", "description": "Correct relational join cardinality.", "weight": 35 },
  { "name": "${evaluatorType?.toLowerCase() === 'excel' ? 'Data Entry & Completeness' : (evaluatorType?.toLowerCase() === 'sql' ? 'Data Aggregation & Grouping' : (evaluatorType?.toLowerCase() === 'visual' ? 'External Linking & File Organization' : 'Code Quality & Structure'))}", "description": "Aggregations using GROUP BY and aggregate functions.", "weight": 35 }
]`;

    const userPrompt = `Assignment Title: ${title || 'Untitled'}

Instructions:
${instructions}`;

    const completion = await openai.chat.completions.create({
      model: process.env.OPENAI_MODEL || "deepseek-chat",
      messages: [
        { role: "system", content: systemPrompt },
        { role: "user", content: userPrompt }
      ],
      temperature: 0.1,
    });

    let rawJson = completion.choices[0].message.content.trim();
    if (rawJson.startsWith('```json')) rawJson = rawJson.substring(7);
    if (rawJson.startsWith('```')) rawJson = rawJson.substring(3);
    if (rawJson.endsWith('```')) rawJson = rawJson.substring(0, rawJson.length - 3);
    rawJson = rawJson.trim();

    const parsedJson = JSON.parse(rawJson);

    // Deterministic Normalization Guard: Guarantee criterion_id and sum of weights is ALWAYS 100
    if (Array.isArray(parsedJson) && parsedJson.length > 0) {
      parsedJson.forEach((item, index) => {
        if (item && typeof item === 'object' && !item.criterion_id) {
          item.criterion_id = item.id || `crit_${index + 1}`;
        }
      });
      const currentTotal = parsedJson.reduce((sum, item) => sum + (Number(item.weight) || 0), 0);
      if (currentTotal > 0 && currentTotal !== 100) {
        let runningSum = 0;
        parsedJson.forEach((item, index) => {
          if (index === parsedJson.length - 1) {
            item.weight = Math.max(1, 100 - runningSum);
          } else {
            const scaled = Math.round((Number(item.weight) / currentTotal) * 100);
            item.weight = Math.max(1, scaled);
            runningSum += item.weight;
          }
        });
      }
    }

    return res.json({
      success: true,
      rubric: JSON.stringify(parsedJson, null, 2)
    });
  } catch (error) {
    console.error("AI Generation Error:", error);
    return serverError(res, error);
  }
};

exports.reEvaluateSubmission = async (req, res) => {
  let { evaluationId, assignmentId, submissionIds, submissionId, evaluatorType } = req.body;

  // Normalize single submissionId to submissionIds array
  if (!submissionIds && submissionId) {
    submissionIds = [submissionId];
  } else if (typeof submissionIds === 'string') {
    submissionIds = [submissionIds];
  }

  if (!submissionIds || !Array.isArray(submissionIds) || submissionIds.length === 0) {
    return res.status(400).json({ success: false, message: 'an array of submissionIds is required' });
  }

  let client = await pool.connect();
  try {
    await client.query('BEGIN');

    let isCollegeAssignment = false;
    let isProject = false;

    // Auto-create evaluation if evaluationId is missing
    if (!evaluationId) {
      if (!assignmentId) throw new Error("Either evaluationId or assignmentId must be provided");

      const isCollegeAssignmentRes = await client.query(`SELECT id FROM college_assignments WHERE id::text = $1::text`, [assignmentId]);
      isCollegeAssignment = isCollegeAssignmentRes.rows.length > 0;

      const isProjectRes = await client.query(`SELECT id FROM projects WHERE id::text = $1::text`, [assignmentId]);
      isProject = isProjectRes.rows.length > 0;
      
      const newEval = await client.query(
        `INSERT INTO evaluations (assignment_id, college_assignment_id, project_id, evaluator_type, status, total_submissions)
         VALUES ($1, $2, $3, $4, 'running', $5) RETURNING id`,
        [
          (!isCollegeAssignment && !isProject) ? assignmentId : null,
          isCollegeAssignment ? assignmentId : null,
          isProject ? assignmentId : null,
          evaluatorType,
          submissionIds.length
        ]
      );
      evaluationId = newEval.rows[0].id;
      
      // Pre-create the evaluation_results rows for pending state
      const initialSubmissionsRes = await client.query(
        isCollegeAssignment
        ? `SELECT s.id as submission_id, s.student_id as user_id, u.full_name as student_name
           FROM college_assignment_submissions s
           JOIN users u ON s.student_id = u.id
           WHERE s.assignment_id::text = $2::text AND s.id::text = ANY($1::text[])`
        : isProject
        ? `SELECT s.id as submission_id, s.user_id, u.full_name as student_name
           FROM project_submissions s
           JOIN users u ON s.user_id = u.id
           WHERE s.project_id::text = $2::text AND s.id::text = ANY($1::text[])`
        : `SELECT s.id as submission_id, s.user_id, u.full_name as student_name
           FROM assignment_submissions s
           JOIN users u ON s.user_id = u.id
           WHERE s.assignment_id::text = $2::text AND s.id::text = ANY($1::text[])`,
        [submissionIds, assignmentId]
      );
      
      for (const s of initialSubmissionsRes.rows) {
        await client.query(
          `INSERT INTO evaluation_results 
           (evaluation_id, submission_id, student_id, student_name, status, marks, feedback) 
           VALUES ($1, $2, $3, $4, 'pending', 0, '{}'::jsonb)
           ON CONFLICT (evaluation_id, submission_id) DO NOTHING`,
          [evaluationId, s.submission_id, s.user_id, s.student_name]
        );
      }

      // Carry forward sibling submissions from prior evaluations of this assignment
      const targetCol = isProject
        ? 'e.project_id'
        : isCollegeAssignment
        ? 'e.college_assignment_id'
        : 'e.assignment_id';
      const currentSubIds = submissionIds;
      const currentStudentIds = initialSubmissionsRes.rows.map((s) => s.user_id).filter(Boolean);
      const siblingCarryRes = await client.query(
        `INSERT INTO evaluation_results (
          evaluation_id, submission_id, student_id, student_name, job_id, status, marks, feedback, status_url, created_at
        )
        SELECT 
          $1, 
          prev.submission_id, 
          prev.student_id, 
          prev.student_name, 
          prev.job_id, 
          prev.status, 
          prev.marks, 
          prev.feedback, 
          prev.status_url, 
          prev.created_at
        FROM (
          SELECT DISTINCT ON (COALESCE(r.student_id::text, r.submission_id::text)) r.*
          FROM evaluation_results r
          JOIN evaluations e ON r.evaluation_id = e.id
          WHERE ${targetCol}::text = $2::text
            AND r.status IN ('completed', 'failed')
            AND (r.submission_id IS NULL OR r.submission_id::text != ALL($3::text[]))
            AND (r.student_id IS NULL OR r.student_id::text != ALL($4::text[]))
            AND r.submission_id::text IN (
              SELECT id::text FROM ${isCollegeAssignment ? 'college_assignment_submissions' : isProject ? 'project_submissions' : 'assignment_submissions'}
              WHERE ${isCollegeAssignment ? 'assignment_id' : isProject ? 'project_id' : 'assignment_id'}::text = $2::text
            )
          ORDER BY COALESCE(r.student_id::text, r.submission_id::text), e.created_at DESC, r.created_at DESC
        ) prev
        ON CONFLICT (evaluation_id, submission_id) DO NOTHING
        RETURNING id`,
        [evaluationId, assignmentId, currentSubIds, currentStudentIds]
      );
      const siblingCount = siblingCarryRes.rowCount || 0;
      if (siblingCount > 0) {
        await client.query(
          `UPDATE evaluations SET total_submissions = total_submissions + $1 WHERE id = $2`,
          [siblingCount, evaluationId]
        );
      }
    } else {
      // Fetch the evaluation to get assignmentId or collegeAssignmentId or project_id
      const evalRes = await client.query(
        `SELECT id, assignment_id, college_assignment_id, project_id 
         FROM evaluations 
         WHERE id::text = $1::text OR assignment_id::text = $1::text OR college_assignment_id::text = $1::text OR project_id::text = $1::text
         ORDER BY created_at DESC LIMIT 1`,
        [evaluationId]
      );

      if (evalRes.rows.length === 0) {
        throw new Error("Evaluation not found");
      }

      const evaluation = evalRes.rows[0];
      evaluationId = evaluation.id; // Use canonical evaluation ID
      isCollegeAssignment = !!evaluation.college_assignment_id;
      isProject = !!evaluation.project_id;
      assignmentId = isCollegeAssignment
        ? evaluation.college_assignment_id
        : isProject
        ? evaluation.project_id
        : evaluation.assignment_id;
    }

    // Fetch assignment or project for rubric/test_cases
    let assignmentRes;
    if (isCollegeAssignment) {
      assignmentRes = await client.query(`SELECT id, title, evaluator_type, test_cases, rubric, 'college' as type FROM college_assignments WHERE id::text = $1::text`, [assignmentId]);
    } else if (isProject) {
      assignmentRes = await client.query(`SELECT id, title, evaluator_type, test_cases, rubric, 'project' as type FROM projects WHERE id::text = $1::text`, [assignmentId]);
    } else {
      assignmentRes = await client.query(`SELECT id, title, evaluator_type, test_cases, rubric, 'unit' as type FROM assignments WHERE id::text = $1::text`, [assignmentId]);
    }
    const assignment = assignmentRes.rows[0];
    if (!assignment) throw new Error("Assignment or Project not found");

    // Fetch the specific submissions (support either submission_id or evaluation_results.id)
    const queryStr = isCollegeAssignment
      ? `SELECT s.id as submission_id, s.submission_link, s.submission_file_url, s.submission_type, s.student_id as user_id, u.full_name as student_name
         FROM college_assignment_submissions s
         JOIN users u ON s.student_id = u.id
         WHERE s.assignment_id::text = $3::text
           AND (
             s.id::text = ANY($1::text[])
             OR s.id::text IN (SELECT submission_id::text FROM evaluation_results WHERE id::text = ANY($1::text[]) AND evaluation_id::text = $2::text)
             OR s.student_id::text IN (SELECT student_id::text FROM evaluation_results WHERE id::text = ANY($1::text[]) AND evaluation_id::text = $2::text)
           )`
      : isProject
      ? `SELECT s.id as submission_id, s.submission_link, s.submission_file_url, s.user_id, u.full_name as student_name
         FROM project_submissions s
         JOIN users u ON s.user_id = u.id
         WHERE s.project_id::text = $3::text
           AND (
             s.id::text = ANY($1::text[])
             OR s.id::text IN (SELECT submission_id::text FROM evaluation_results WHERE id::text = ANY($1::text[]) AND evaluation_id::text = $2::text)
             OR s.user_id::text IN (SELECT student_id::text FROM evaluation_results WHERE id::text = ANY($1::text[]) AND evaluation_id::text = $2::text)
           )`
      : `SELECT s.id as submission_id, s.submission_link, s.submission_file_url, s.submission_type, s.user_id, u.full_name as student_name
         FROM assignment_submissions s
         JOIN users u ON s.user_id = u.id
         WHERE s.assignment_id::text = $3::text
           AND (
             s.id::text = ANY($1::text[])
             OR s.id::text IN (SELECT submission_id::text FROM evaluation_results WHERE id::text = ANY($1::text[]) AND evaluation_id::text = $2::text)
             OR s.user_id::text IN (SELECT student_id::text FROM evaluation_results WHERE id::text = ANY($1::text[]) AND evaluation_id::text = $2::text)
           )`;
         
    const submissionsRes = await client.query(queryStr, [submissionIds, evaluationId, assignmentId]);
    const submissions = submissionsRes.rows;

    if (!submissions.length) {
      // Fallback: fetch any active submissions for this evaluation if IDs were slightly mismatched
      const fallbackQuery = isCollegeAssignment
        ? `SELECT s.id as submission_id, s.submission_link, s.submission_file_url, s.submission_type, s.student_id as user_id, u.full_name as student_name
           FROM college_assignment_submissions s
           JOIN users u ON s.student_id = u.id
           JOIN evaluation_results er ON (er.submission_id::text = s.id::text OR er.student_id::text = s.student_id::text)
           WHERE er.evaluation_id::text = $1::text AND s.assignment_id::text = $2::text`
        : isProject
        ? `SELECT s.id as submission_id, s.submission_link, s.submission_file_url, s.user_id, u.full_name as student_name
           FROM project_submissions s
           JOIN users u ON s.user_id = u.id
           JOIN evaluation_results er ON (er.submission_id::text = s.id::text OR er.student_id::text = s.user_id::text)
           WHERE er.evaluation_id::text = $1::text AND s.project_id::text = $2::text`
        : `SELECT s.id as submission_id, s.submission_link, s.submission_file_url, s.submission_type, s.user_id, u.full_name as student_name
           FROM assignment_submissions s
           JOIN users u ON s.user_id = u.id
           JOIN evaluation_results er ON (er.submission_id::text = s.id::text OR er.student_id::text = s.user_id::text)
           WHERE er.evaluation_id::text = $1::text AND s.assignment_id::text = $2::text`;
      const fallbackRes = await client.query(fallbackQuery, [evaluationId, assignmentId]);
      if (fallbackRes.rows.length > 0) {
        submissions.push(...fallbackRes.rows);
      } else {
        throw new Error('Submissions not found for re-evaluation');
      }
    }

    // Resolve effective evaluator type using assignment's configured type and content signatures
    const effectiveType = resolveEvaluatorType(
      { evaluator_type: evaluatorType },
      assignment
    ) || assignment.evaluator_type || evaluatorType || 'AI';

    const isExcelEvaluation = (effectiveType === 'EXCEL' || effectiveType === 'excel');
    const isPowerBiEvaluation = (effectiveType === 'POWERBI' || effectiveType === 'powerbi');
    const isSqlEvaluation = (effectiveType === 'SQL' || effectiveType === 'sql');
    const isVisualEvaluation = (effectiveType === 'VISUAL' || effectiveType === 'visual');
    const isPythonEvaluation = (effectiveType === 'PYTHON' || effectiveType === 'python');

    // Ensure evaluation_results rows exist for all submissions being re-evaluated
    for (const s of submissions) {
      await client.query(
        `INSERT INTO evaluation_results 
           (evaluation_id, submission_id, student_id, student_name, status, marks, feedback)
         VALUES ($1, $2, $3, $4, 'pending', 0, '{}'::jsonb)
         ON CONFLICT (evaluation_id, submission_id) DO UPDATE
         SET status = 'pending', marks = 0, feedback = '{}'::jsonb, created_at = NOW()`,
        [evaluationId, s.submission_id, s.user_id || s.student_id, s.student_name]
      );
    }

    const validSubmissions = submissions.filter((s) =>
      isPowerBiEvaluation
        ? !!(s.submission_file_url || s.submission_link)
        : isExcelEvaluation
        ? !!(s.submission_file_url || (s.submission_link && isAllowedSpreadsheetUrl(s.submission_link)))
        : isSqlEvaluation
        ? !!(s.sql_text || s.sqlText || s.submission_file_url || (s.submission_link && isAllowedSqlUrl(s.submission_link)) || (s.ideFiles && s.ideFiles.length > 0))
        : isVisualEvaluation
        ? !!(s.submission_file_url || (s.submission_link && isAllowedVisualUrl(s.submission_link)) || (s.ideFiles && s.ideFiles.length > 0))
        : isPythonEvaluation
        ? !!(s.code || s.python_text || s.submission_file_url || (s.submission_link && isAllowedPythonUrl(s.submission_link)) || (s.ideFiles && s.ideFiles.length > 0))
        : (isAllowedGitUrl(s.submission_link) || !!s.submission_file_url || (s.submission_type === 'file' && !!s.submission_file_url))
    );
    const invalidSubmissions = submissions.filter((s) =>
      isPowerBiEvaluation
        ? !(s.submission_file_url || s.submission_link)
        : isExcelEvaluation
        ? !(s.submission_file_url || (s.submission_link && isAllowedSpreadsheetUrl(s.submission_link)))
        : isSqlEvaluation
        ? !(s.sql_text || s.sqlText || s.submission_file_url || (s.submission_link && isAllowedSqlUrl(s.submission_link)) || (s.ideFiles && s.ideFiles.length > 0))
        : isVisualEvaluation
        ? !(s.submission_file_url || (s.submission_link && isAllowedVisualUrl(s.submission_link)) || (s.ideFiles && s.ideFiles.length > 0))
        : isPythonEvaluation
        ? !(s.code || s.python_text || s.submission_file_url || (s.submission_link && isAllowedPythonUrl(s.submission_link)) || (s.ideFiles && s.ideFiles.length > 0))
        : !(isAllowedGitUrl(s.submission_link) || !!s.submission_file_url || (s.submission_type === 'file' && !!s.submission_file_url))
    );

    if (invalidSubmissions.length > 0) {
      for (const invalid of invalidSubmissions) {
        let reason = isPowerBiEvaluation
          ? 'No .pbix file or Google Drive link provided by student.'
          : isExcelEvaluation
          ? 'No spreadsheet URL or file provided by student.'
          : isSqlEvaluation
          ? 'No SQL query, file, or repository provided by student.'
          : isVisualEvaluation
          ? 'No HTML/CSS repository, zip file, or Google Drive link provided by student.'
          : 'No repository URL provided by student.';
        if (invalid.submission_link) {
          try {
            const h = new URL(invalid.submission_link).hostname;
            reason = isExcelEvaluation
              ? `Invalid spreadsheet host (${h}). Submissions must be a Google Sheets link, OneDrive/SharePoint, or direct .xlsx file.`
              : isSqlEvaluation
              ? `Invalid SQL submission source (${h}). Submissions must be a .sql file or git repository.`
              : isVisualEvaluation
              ? `Invalid visual submission source (${h}). Submissions must be a public repository on GitHub, GitLab, Bitbucket, or a direct zip archive.`
              : `Invalid repository host (${h}). Submissions must be a public repository on GitHub, GitLab, or Bitbucket.`;
          } catch {
            reason = isExcelEvaluation
              ? 'Invalid spreadsheet URL format.'
              : isSqlEvaluation
              ? 'Invalid SQL URL format.'
              : 'Invalid repository URL format. Must be a valid HTTP/HTTPS git repository URL.';
          }
        }
        const failFeedback = JSON.stringify({
          summary: reason,
          strengths: [],
          issues: [reason],
          breakdown: [],
        });
        await client.query(
          `UPDATE evaluation_results 
           SET status = 'failed', marks = 0, feedback = $1::jsonb 
           WHERE evaluation_id = $2 AND submission_id = $3`,
          [failFeedback, evaluationId, invalid.submission_id || invalid.id]
        );
      }
    }

    if (validSubmissions.length === 0) {
      await client.query('COMMIT');
      client.release();
      client = null;
      return res.json({ success: true, message: "Only invalid submissions found, marked as failed." });
    }

    // Reset status to running and commit database transaction BEFORE external network calls!
    await client.query(
      `UPDATE evaluations SET status = 'running' WHERE id = $1`,
      [evaluationId]
    );
    await client.query('COMMIT');
    client.release();
    client = null;

    // Now send to central evaluator
    const evaluatorUrl = `${process.env.CENTRAL_EVALUATOR_URL || 'http://127.0.0.1:4000'}/evaluate`;
    const evaluatorApiKey = process.env.CENTRAL_EVALUATOR_API_KEY;

    let jobIdsAndLinks = [];

    if (effectiveType === 'JS' || effectiveType === 'VISUAL' || effectiveType === 'javascript' || effectiveType === 'visual' || effectiveType === 'PYTHON' || effectiveType === 'python') {
        const payloadType = (effectiveType === 'JS') ? 'javascript' : (effectiveType === 'VISUAL' ? 'visual' : (effectiveType === 'PYTHON' ? 'python' : effectiveType));
        
        let rawTestCases = assignment.test_cases;
        while (typeof rawTestCases === 'string') {
          try {
            rawTestCases = JSON.parse(rawTestCases);
          } catch (e) {
            break;
          }
        }

        let jsConfig = { testCases: rawTestCases };
        if ((payloadType === 'javascript' || payloadType === 'python') && rawTestCases && typeof rawTestCases === 'object' && !Array.isArray(rawTestCases)) {
           jsConfig = {
             testCases: rawTestCases.testCases || [],
             evaluationMode: rawTestCases.evaluationMode || 'function',
             entryFunction: rawTestCases.entryFunction,
             functions: rawTestCases.functions,
             expectedLogs: rawTestCases.expectedLogs
           };
        }

        const payload = {
          type: payloadType,
          submissions: await Promise.all(
            validSubmissions.map(async (s) => ({
              submissionId: s.submission_id || s.id,
              repoUrl: isVisualEvaluation 
                ? await getVisualDownloadUrl(s)
                : isPythonEvaluation 
                ? await getPythonDownloadUrl(s)
                : (s.submission_file_url ? await presignS3Url(s.submission_file_url) : s.submission_link),
              fileUrl: isVisualEvaluation 
                ? await getVisualDownloadUrl(s)
                : isPythonEvaluation 
                ? await getPythonDownloadUrl(s)
                : (s.submission_file_url ? await presignS3Url(s.submission_file_url) : null),
              code: s.code || s.python_text,
              studentName: s.student_name,
              studentId: s.user_id || s.student_id,
            }))
          ),
          ...jsConfig,
          rubricText: assignment.rubric ? JSON.stringify(assignment.rubric) : 'Standard evaluation',
          expectedUrl: assignment.expected_url || 'https://example.com',
          assignmentId: assignmentId,
          skipCache: true,
          reEvaluate: true,
        };

        const response = await postToEvaluatorWithRetry(evaluatorUrl, payload, {
          headers: { 'x-api-key': evaluatorApiKey },
          timeout: 45000,
        });

        const jobs = response.data.jobs || [response.data];
        jobs.forEach((job, index) => {
          jobIdsAndLinks.push({
            jobId: job.jobId || job.id,
            statusUrl: job.statusUrl,
            submissionId: validSubmissions[index].submission_id || validSubmissions[index].id,
          });
        });
    } else if (effectiveType === 'POWERBI' || effectiveType === 'powerbi') {
        const { formattedRubric, manifestObj } = formatPowerBiRubricAndManifest(assignment);

        const batchPayload = {
          type: 'powerbi',
          submissions: await Promise.all(
            validSubmissions.map(async (s) => ({
              submissionId: s.submission_id || s.id,
              fileUrl: s.submission_file_url
                ? await presignS3Url(s.submission_file_url)
                : (s.submission_link ? await presignS3Url(s.submission_link) : null),
              screenshots: await presignScreenshotsList(s.screenshots),
              studentName: s.student_name,
              studentId: s.user_id || s.student_id,
            }))
          ),
          rubric: formattedRubric,
          manifest: manifestObj,
          testCases: manifestObj.testCases || [],
          assignmentId,
          assignmentTitle: assignment.title,
          skipCache: true,
          reEvaluate: true,
        };
        const response = await postToEvaluatorWithRetry(evaluatorUrl, batchPayload, {
          headers: { 'x-api-key': evaluatorApiKey },
          timeout: 45000,
        });
        const jobs = response.data.jobs || [response.data];
        jobs.forEach((job, index) => {
          jobIdsAndLinks.push({
            jobId: job.jobId || job.id,
            statusUrl: job.statusUrl,
            submissionId: validSubmissions[index].submission_id || validSubmissions[index].id,
          });
        });
    } else if (effectiveType === 'EXCEL' || effectiveType === 'excel') {
        let rawTestCases = assignment.test_cases;
        while (typeof rawTestCases === 'string') {
          try {
            rawTestCases = JSON.parse(rawTestCases);
          } catch (e) {
            break;
          }
        }

        let rubricObj = assignment.rubric;
        if (typeof assignment.rubric === 'string') {
          try {
            rubricObj = JSON.parse(assignment.rubric);
          } catch (e) {
            console.error('Failed to parse rubric:', e);
          }
        }

        let formattedRubric;
        if (rubricObj && Array.isArray(rubricObj)) {
          formattedRubric = { criteria: rubricObj };
        } else if (rubricObj && rubricObj.criteria && Array.isArray(rubricObj.criteria)) {
          formattedRubric = rubricObj;
        } else {
          formattedRubric = { criteria: [{ name: 'Standard Grading', weight: 100 }] };
        }

        formattedRubric.criteria = (formattedRubric.criteria || []).map((c) => ({
          name: typeof c === 'string' ? c : (c.name || c.title || c.criterion || 'Standard Grading'),
          weight: typeof c === 'object' && Number(c.weight || c.marks || c.points || c.score) > 0 ? Number(c.weight || c.marks || c.points || c.score) : 10,
          description: typeof c === 'object' ? (c.description || '') : ''
        }));

        let batchSucceeded = false;
        const CHUNK_SIZE = 25;
        const submissionChunks = [];
        for (let i = 0; i < validSubmissions.length; i += CHUNK_SIZE) {
          submissionChunks.push(validSubmissions.slice(i, i + CHUNK_SIZE));
        }

        try {
          for (const chunk of submissionChunks) {
            const batchPayload = {
              type: 'excel',
              submissions: await Promise.all(
                chunk.map(async (s) => ({
                  submissionId: s.submission_id || s.id,
                  fileUrl: await getSpreadsheetDownloadUrl(s),
                  studentName: s.student_name,
                  studentId: s.user_id || s.student_id,
                }))
              ),
              rubric: formattedRubric,
              testCases: Array.isArray(rawTestCases) ? rawTestCases : (rawTestCases?.testCases || []),
              assignmentId: assignmentId,
              assignmentTitle: assignment.title,
              skipCache: true,
              reEvaluate: true,
            };

            const response = await postToEvaluatorWithRetry(evaluatorUrl, batchPayload, {
              headers: { 'x-api-key': evaluatorApiKey },
              timeout: 45000,
            });

            const jobs = response.data.jobs || [response.data];
            jobs.forEach((job, index) => {
              jobIdsAndLinks.push({
                jobId: job.jobId || job.id,
                statusUrl: job.statusUrl,
                submissionId: chunk[index].submission_id || chunk[index].id,
              });
            });

            if (submissionChunks.length > 1) {
              await new Promise((r) => setTimeout(r, 50));
            }
          }
          batchSucceeded = true;
        } catch (batchErr) {
          console.warn('Batch Excel re-evaluation dispatch failed, falling back to isolated per-submission dispatch:', batchErr.message);
        }

        if (!batchSucceeded) {
          for (const s of validSubmissions) {
            try {
              const fileUrl = await getSpreadsheetDownloadUrl(s);

              const payload = {
                type: 'excel',
                submissionId: s.submission_id || s.id,
                fileUrl: fileUrl,
                rubric: formattedRubric,
                testCases: Array.isArray(rawTestCases) ? rawTestCases : (rawTestCases?.testCases || []),
                assignmentId: assignmentId,
                assignmentTitle: assignment.title,
              };

              const response = await postToEvaluatorWithRetry(evaluatorUrl, payload, {
                headers: { 'x-api-key': evaluatorApiKey },
                timeout: 45000,
              });

              jobIdsAndLinks.push({
                jobId: response.data.jobId || response.data.id,
                statusUrl: response.data.statusUrl,
                submissionId: s.submission_id || s.id,
              });
            } catch (singleErr) {
              const errMsg = singleErr.response?.data?.error || singleErr.response?.data?.message || singleErr.message;
              console.error(`Failed to enqueue Excel submission ${s.submission_id || s.id}:`, errMsg);
              const failFeedback = JSON.stringify({
                summary: `Submission failed: ${errMsg}`,
                strengths: [],
                issues: [errMsg],
                breakdown: [],
              });
              await pool.query(
                `UPDATE evaluation_results 
                 SET status = 'failed', marks = 0, feedback = $1::jsonb 
                 WHERE evaluation_id = $2 AND submission_id = $3`,
                [failFeedback, evaluationId, s.submission_id || s.id]
              );
            }
          }
        }
    } else if (effectiveType === 'SQL' || effectiveType === 'sql') {
        let rawManifest = assignment.test_cases || assignment.manifest;
        while (typeof rawManifest === 'string') {
          try {
            rawManifest = JSON.parse(rawManifest);
          } catch (e) {
            break;
          }
        }

        let rubricObj = assignment.rubric;
        if (typeof assignment.rubric === 'string') {
          try {
            rubricObj = JSON.parse(assignment.rubric);
          } catch (e) {
            console.error('Failed to parse rubric:', e);
          }
        }

        let formattedRubric;
        if (rubricObj && Array.isArray(rubricObj)) {
          formattedRubric = { criteria: rubricObj };
        } else if (rubricObj && rubricObj.criteria && Array.isArray(rubricObj.criteria)) {
          formattedRubric = rubricObj;
        } else {
          formattedRubric = { criteria: [{ name: 'SQL Query & Schema Verification', weight: 100 }] };
        }

        formattedRubric.criteria = (formattedRubric.criteria || []).map((c, idx) => ({
          ...(typeof c === 'object' ? c : {}),
          criterion_id: (typeof c === 'object' && (c.criterion_id || c.id)) || `crit_${idx + 1}`,
          name: typeof c === 'string' ? c : (c.name || c.title || c.criterion || 'SQL Verification'),
          weight: typeof c === 'object' && Number(c.weight || c.marks || c.points || c.score) > 0 ? Number(c.weight || c.marks || c.points || c.score) : 10,
          description: typeof c === 'object' ? (c.description || '') : '',
          ...(typeof c === 'object' && Array.isArray(c.test_ids) ? { test_ids: c.test_ids } : {}),
          ...(typeof c === 'object' && c.scoring_policy ? { scoring_policy: c.scoring_policy } : {}),
        }));

        const manifestObj = typeof rawManifest === 'object' && rawManifest !== null ? { ...rawManifest } : {};
        if (!manifestObj.mode) {
          const combinedMeta = `${assignment?.title || ''} ${JSON.stringify(rubricObj || '')} ${JSON.stringify(rawManifest || '')}`.toLowerCase();
          if (combinedMeta.includes('data model') || combinedMeta.includes('create table') || combinedMeta.includes('schema') || combinedMeta.includes('ddl') || combinedMeta.includes('foreign key')) {
            manifestObj.mode = 'script';
          }
        }

        const payload = {
          type: 'sql',
          submissions: await Promise.all(
            validSubmissions.map(async (s) => ({
              submissionId: s.submission_id || s.id,
              sqlText: s.sql_text || s.sqlText || (s.ideFiles && s.ideFiles.find((f) => (f.name || '').endsWith('.sql'))?.content),
              ideFiles: s.ideFiles,
              fileUrl: await getSqlDownloadUrl(s),
              studentName: s.student_name,
              studentId: s.user_id || s.student_id,
            }))
          ),
          rubric: formattedRubric,
          manifest: manifestObj,
          testCases: Array.isArray(rawManifest) ? rawManifest : (rawManifest?.testCases || []),
          assignmentId: assignmentId,
          assignmentTitle: assignment?.title,
          assignmentInstructions: assignment?.instructions || assignment?.description || '',
          skipCache: true,
          reEvaluate: true,
        };

        const response = await postToEvaluatorWithRetry(evaluatorUrl, payload, {
          headers: { 'x-api-key': evaluatorApiKey },
          timeout: 45000,
        });

        const jobs = response.data.jobs || [response.data];
        jobs.forEach((job, index) => {
          jobIdsAndLinks.push({
            jobId: job.jobId || job.id,
            statusUrl: job.statusUrl,
            submissionId: validSubmissions[index].submission_id || validSubmissions[index].id,
            studentName: validSubmissions[index].student_name,
            studentId: validSubmissions[index].user_id || validSubmissions[index].student_id,
          });
        });
    } else {
        const typeMap = { REACT: 'react', PYTHON: 'python', FULLSTACK: 'fullstack', AI: 'backend', BACKEND: 'backend' };
        const payloadType = typeMap[effectiveType] || typeMap[effectiveType.toUpperCase()] || 'backend';

        let rubricObj = assignment.rubric;
        if (typeof assignment.rubric === 'string') {
          try {
            rubricObj = JSON.parse(assignment.rubric);
          } catch (e) {
            console.error('Failed to parse rubric:', e);
          }
        }

        let formattedRubric;
        if (rubricObj && Array.isArray(rubricObj)) {
          formattedRubric = { criteria: rubricObj };
        } else if (rubricObj && rubricObj.criteria && Array.isArray(rubricObj.criteria)) {
          formattedRubric = rubricObj;
        } else {
          formattedRubric = { criteria: [{ name: 'Standard Grading', weight: 100 }] };
        }

        // Normalize criteria fields (central-evaluator requires string 'name' and positive numeric 'weight')
        formattedRubric.criteria = (formattedRubric.criteria || []).map((c) => ({
          name: typeof c === 'string' ? c : (c.name || c.title || c.criterion || 'Standard Grading'),
          weight: typeof c === 'object' && Number(c.weight || c.marks || c.points || c.score) > 0 ? Number(c.weight || c.marks || c.points || c.score) : 10,
          description: typeof c === 'object' ? (c.description || '') : ''
        }));
        if (!formattedRubric.criteria.length) {
          formattedRubric.criteria = [{ name: 'Standard Grading', weight: 100 }];
        }

        let testCasesObj = assignment.test_cases;
        if (typeof testCasesObj === 'string') {
          try {
            testCasesObj = JSON.parse(testCasesObj);
          } catch (e) {
            console.error('Failed to parse test_cases:', e);
          }
        }
        if (testCasesObj && testCasesObj.specFile) {
          formattedRubric.specFile = testCasesObj.specFile;
        }

        for (const s of validSubmissions) {
          try {
            const targetRepoUrl = s.submission_file_url
              ? await presignS3Url(s.submission_file_url)
              : (s.submission_link ? await presignS3Url(s.submission_link) : null);
            const payload = {
              type: payloadType,
              submissionId: s.submission_id || s.id,
              repoUrl: targetRepoUrl,
              rubric: formattedRubric,
              skipCache: true,
              reEvaluate: true,
            };
            
            const response = await postToEvaluatorWithRetry(evaluatorUrl, payload, {
              headers: { 'x-api-key': evaluatorApiKey },
              timeout: 45000,
            });

            jobIdsAndLinks.push({
              jobId: response.data.jobId || response.data.id,
              statusUrl: response.data.statusUrl,
              submissionId: s.submission_id || s.id,
            });
          } catch (singleErr) {
            const errMsg = singleErr.response?.data?.error || singleErr.response?.data?.message || singleErr.message;
            console.error(`Failed to enqueue submission ${s.submission_id || s.id}:`, errMsg);
            const failFeedback = JSON.stringify({
              summary: `Submission failed: ${errMsg}`,
              strengths: [],
              issues: [errMsg],
              breakdown: [],
            });
            await pool.query(
              `UPDATE evaluation_results 
               SET status = 'failed', marks = 0, feedback = $1::jsonb 
               WHERE evaluation_id = $2 AND submission_id = $3`,
              [failFeedback, evaluationId, s.submission_id || s.id]
            );
          }
        }
    }

    // Update the rows with job info (using pool directly — no transaction locks held!)
    for (const j of jobIdsAndLinks) {
      await pool.query(
        `UPDATE evaluation_results
         SET job_id = $1, status = 'pending', status_url = $2, created_at = NOW(), is_published = false
         WHERE evaluation_id = $3 AND submission_id = $4`,
        [j.jobId, j.statusUrl, evaluationId, j.submissionId],
      );
    }

    // Recalculate total_submissions to account for newly added students,
    // update evaluator_type to match the evaluator used,
    // then reset status to 'running' so the sync doesn't prematurely finish
    await pool.query(
      `UPDATE evaluations
       SET status = 'running',
           evaluator_type = $2,
           total_submissions = (SELECT COUNT(*) FROM evaluation_results WHERE evaluation_id = $1)
       WHERE id = $1`,
      [evaluationId, (effectiveType || 'backend').toLowerCase()]
    );

    return res.json({ success: true, message: "Re-evaluation started" });
  } catch (error) {
    if (client) {
      await client.query('ROLLBACK').catch(() => {});
    }
    const evaluatorData = error.response?.data;
    const evaluatorMsg = (evaluatorData && typeof evaluatorData === 'object')
      ? (evaluatorData.error || evaluatorData.message)
      : (typeof evaluatorData === 'string' && evaluatorData.trim() ? evaluatorData : null);
    const errString = error?.toString && error.toString() !== '[object Object]' ? error.toString() : null;
    const finalMsg = evaluatorMsg || error.message || error.code || error.detail || errString || 'Evaluator request failed';
    console.error('Re-evaluate Full Error Dump:', {
      finalMsg,
      message: error.message,
      code: error.code,
      status: error.response?.status,
      responseData: error.response?.data,
      stack: error.stack
    });
    return res.status(500).json({ 
      success: false, 
      message: finalMsg,
      errorDetail: error.message || error.code || error.response?.status || 'Unknown'
    });
  } finally {
    if (client) client.release();
  }
};

// 🛑 Stop / Cancel in-progress evaluation
exports.stopEvaluation = async (req, res) => {
  const { evaluationId, assignmentId } = req.body;
  const id = req.params.id || evaluationId;

  let client = await pool.connect();
  try {
    await client.query('BEGIN');

    let targetEvalId = id;
    let evalRecord = null;

    if (targetEvalId) {
      const evalRes = await client.query(
        `SELECT id, assignment_id, college_assignment_id, project_id, evaluator_type 
         FROM evaluations WHERE id = $1`,
        [targetEvalId]
      );
      if (evalRes.rows.length > 0) {
        evalRecord = evalRes.rows[0];
      }
    } else if (assignmentId) {
      const evalRes = await client.query(
        `SELECT id, assignment_id, college_assignment_id, project_id, evaluator_type 
         FROM evaluations 
         WHERE assignment_id = $1 OR college_assignment_id = $1 OR project_id = $1 
         ORDER BY created_at DESC LIMIT 1`,
        [assignmentId]
      );
      if (evalRes.rows.length > 0) {
        targetEvalId = evalRes.rows[0].id;
        evalRecord = evalRes.rows[0];
      }
    }

    if (!targetEvalId) {
      await client.query('ROLLBACK');
      return res.status(400).json({ success: false, message: 'Evaluation ID or Assignment ID is required.' });
    }

    const cancelFeedback = JSON.stringify({
      summary: 'Evaluation was stopped by facilitator.',
      strengths: [],
      issues: ['Evaluation stopped by facilitator before completion.'],
      breakdown: []
    });

    // 1. Fetch pending and running job IDs so central-evaluator can remove them from Redis queues
    const pendingJobsRes = await client.query(
      `SELECT job_id, status_url FROM evaluation_results 
       WHERE evaluation_id = $1 AND status IN ('pending', 'evaluating', 'running', 'in_progress')`,
      [targetEvalId]
    );

    const jobIdsToCancel = pendingJobsRes.rows
      .map(r => r.job_id || (r.status_url || '').split('/').pop())
      .filter(Boolean);

    // 2. Mark pending / in-progress submissions as stopped/cancelled
    const updateResultsRes = await client.query(
      `UPDATE evaluation_results 
       SET status = 'cancelled', marks = 0, feedback = $1::jsonb 
       WHERE evaluation_id = $2 AND status IN ('pending', 'evaluating', 'running', 'in_progress')
       RETURNING id`,
      [cancelFeedback, targetEvalId]
    );

    // 3. Update evaluation status to cancelled
    await client.query(
      `UPDATE evaluations 
       SET status = 'cancelled' 
       WHERE id = $1`,
      [targetEvalId]
    );

    await client.query('COMMIT');

    // 4. Proactively tell central-evaluator to cancel the jobs in BullMQ queues
    try {
      const baseUrl = process.env.CENTRAL_EVALUATOR_URL || 'http://127.0.0.1:4000';
      const resolvedAssignmentId = assignmentId || evalRecord?.assignment_id || evalRecord?.college_assignment_id || evalRecord?.project_id;
      const evalType = (evalRecord?.evaluator_type || '').toLowerCase();
      await axios.post(
        `${baseUrl}/jobs/cancel`,
        {
          type: evalType || undefined,
          assignmentId: resolvedAssignmentId,
          evaluationId: targetEvalId,
          jobIds: jobIdsToCancel
        },
        {
          headers: { 'x-api-key': process.env.CENTRAL_EVALUATOR_API_KEY },
          timeout: 5000
        }
      );
    } catch (cancelErr) {
      console.warn('Central evaluator job cancellation notice:', cancelErr.message);
    }

    return res.json({
      success: true,
      message: `Evaluation stopped successfully. ${updateResultsRes.rowCount} pending submission(s) cancelled.`,
      cancelledCount: updateResultsRes.rowCount
    });
  } catch (error) {
    if (client) await client.query('ROLLBACK').catch(() => {});
    console.error('Stop evaluation error:', error);
    return res.status(500).json({ success: false, message: error.message });
  } finally {
    if (client) client.release();
  }
};

exports.reviewEvaluationResult = async (req, res) => {
  try {
    const { resultId } = req.params;
    const { breakdown, marks, feedback, facilitator_comment, publish, integrity_action, integrity_reason } = req.body || {};

    const existingRes = await pool.query(
      `SELECT * FROM evaluation_results WHERE id = $1`,
      [resultId]
    );
    if (existingRes.rows.length === 0) {
      return res.status(404).json({ success: false, message: 'Evaluation result not found' });
    }
    const existing = existingRes.rows[0];

    let parsedFeedback = {};
    try {
      parsedFeedback = typeof existing.feedback === 'string'
        ? JSON.parse(existing.feedback)
        : (existing.feedback || {});
    } catch {
      parsedFeedback = {};
    }

    if (feedback && typeof feedback === 'object') {
      if (feedback.summary !== undefined) parsedFeedback.summary = String(feedback.summary);
      if (Array.isArray(feedback.issues)) parsedFeedback.issues = feedback.issues.map(String);
      if (Array.isArray(feedback.strengths)) parsedFeedback.strengths = feedback.strengths.map(String);
    }

    let nextBreakdown = Array.isArray(breakdown)
      ? breakdown
      : (Array.isArray(parsedFeedback.breakdown) ? parsedFeedback.breakdown : []);

    let finalMarks;
    if (Array.isArray(nextBreakdown) && nextBreakdown.length > 0) {
      nextBreakdown = nextBreakdown.map((c) => {
        const leveled = c?.result_level ? applyResultLevelToCriterion(c, c.result_level, c.reason) : c;
        const maxVal = Number(leveled.max ?? leveled.max_points ?? 100);
        const rawAwarded = Number(leveled.awarded ?? 0);
        const clamped = Math.round(Math.min(Math.max(0, Number.isFinite(rawAwarded) ? rawAwarded : 0), maxVal) * 100) / 100;
        return { ...leveled, max: maxVal, awarded: clamped };
      });
      finalMarks = Math.round(nextBreakdown.reduce((sum, c) => sum + Number(c.awarded || 0), 0) * 100) / 100;
      parsedFeedback.breakdown = nextBreakdown;
      const remainingPending = nextBreakdown
        .filter((c) => c?.manual_review_required === true && c?.confirmed_by_facilitator !== true)
        .reduce((sum, c) => sum + Number(c.max ?? c.max_points ?? 0), 0);
      parsedFeedback.pending_marks = Math.round(remainingPending * 100) / 100;
      parsedFeedback.is_provisional = remainingPending > 0;
    } else {
      const rawMarks = Number(marks ?? existing.marks ?? 0);
      finalMarks = Math.round(Math.min(100, Math.max(0, Number.isFinite(rawMarks) ? rawMarks : 0)) * 100) / 100;
    }

    let nextIntegrityDecision = existing.integrity_decision || null;
    let nextIntegrityReason = existing.integrity_reason || null;
    let nextEscalated = Boolean(existing.escalated_to_lead);
    let shouldPublish = publish === true;

    if (integrity_action === 'confirm_zero') {
      const cleanReason = String(integrity_reason || '').trim();
      if (!cleanReason) {
        return res.status(400).json({ success: false, message: 'A reason is required to confirm 0 marks for an integrity violation.' });
      }
      finalMarks = 0;
      nextIntegrityDecision = 'confirmed_zero';
      nextIntegrityReason = cleanReason;
      nextEscalated = false;
    } else if (integrity_action === 'escalate') {
      nextIntegrityDecision = 'escalated';
      nextIntegrityReason = String(integrity_reason || '').trim() || existing.integrity_reason || 'Escalated to lead facilitator';
      nextEscalated = true;
      shouldPublish = false;
    } else if (integrity_action === 'dismiss') {
      nextIntegrityDecision = 'dismissed';
      nextIntegrityReason = String(integrity_reason || '').trim() || existing.integrity_reason || null;
      nextEscalated = false;
    }

    parsedFeedback.final_score = finalMarks;
    const nextFeedbackStr = JSON.stringify(parsedFeedback);
    const nextComment = facilitator_comment !== undefined
      ? (facilitator_comment || null)
      : (integrity_action === 'confirm_zero' && nextIntegrityReason
          ? `Integrity Violation Confirmed: ${nextIntegrityReason}`
          : existing.facilitator_comment);

    const updateRes = await pool.query(
      `UPDATE evaluation_results
       SET marks = $1::double precision,
           feedback = $2::jsonb,
           rubric_breakdown = $3::jsonb,
           facilitator_comment = $4,
           reviewed_by = $5,
           reviewed_at = NOW(),
           integrity_decision = $8,
           integrity_reason = $9,
           escalated_to_lead = $10::boolean,
           is_published = CASE WHEN $10::boolean THEN false WHEN $6::boolean THEN true ELSE is_published END,
           published_at = CASE WHEN $10::boolean THEN NULL WHEN $6::boolean THEN NOW() ELSE published_at END,
           published_by = CASE WHEN $10::boolean THEN NULL WHEN $6::boolean THEN $5 ELSE published_by END,
           published_snapshot = CASE
             WHEN $10::boolean THEN NULL
             WHEN $6::boolean THEN jsonb_build_object(
               'marks', $1::double precision,
               'feedback', $2::jsonb,
               'rubric_breakdown', $3::jsonb,
               'facilitator_comment', $4::text,
               'published_at', NOW()
             )
             ELSE published_snapshot
           END
       WHERE id = $7
       RETURNING *`,
      [
        finalMarks,
        nextFeedbackStr,
        JSON.stringify(nextBreakdown),
        nextComment,
        req.user?.id || null,
        shouldPublish,
        resultId,
        nextIntegrityDecision,
        nextIntegrityReason,
        nextEscalated,
      ]
    );

    const updatedRow = updateRes.rows[0];
    return res.json({
      success: true,
      result: {
        ...updatedRow,
        review_reasons: computeReviewReasons(updatedRow),
      },
    });
  } catch (error) {
    console.error('Review evaluation result error:', error);
    return res.status(500).json({ success: false, message: error.message });
  }
};

exports.publishEvaluationResults = async (req, res) => {
  try {
    const { resultIds, publish = true, allowProvisionalRelease = false } = req.body || {};
    if (!Array.isArray(resultIds) || resultIds.length === 0) {
      return res.status(400).json({ success: false, message: 'resultIds array is required' });
    }

    const shouldPublish = Boolean(publish);
    let updateRes;
    if (shouldPublish) {
      const escalatedCheck = await pool.query(
        `SELECT id FROM evaluation_results WHERE id = ANY($1::uuid[]) AND escalated_to_lead = true`,
        [resultIds]
      );
      if (escalatedCheck.rowCount > 0) {
        return res.status(409).json({
          success: false,
          code: 'ESCALATED_TO_LEAD_BLOCKED',
          escalatedIds: escalatedCheck.rows.map((r) => r.id),
          message: `${escalatedCheck.rowCount} result(s) are escalated to lead facilitator and cannot be published until resolved.`,
        });
      }
      if (!allowProvisionalRelease) {
        const provisionalCheck = await pool.query(
          `SELECT id FROM evaluation_results
           WHERE id = ANY($1::uuid[])
             AND (
               COALESCE((feedback->>'is_provisional')::boolean, false) = true
               OR COALESCE((feedback->>'pending_marks')::numeric, 0) > 0
             )`,
          [resultIds]
        );
        if (provisionalCheck.rowCount > 0) {
          return res.status(409).json({
            success: false,
            code: 'PROVISIONAL_RESULTS_REQUIRE_REVIEW',
            provisionalIds: provisionalCheck.rows.map((r) => r.id),
            message: `${provisionalCheck.rowCount} evaluation(s) still have pending marks and require facilitator review before FINAL publish (or explicit allowProvisionalRelease).`,
          });
        }
      }
      const pubType = allowProvisionalRelease ? 'PROVISIONAL' : 'FINAL';
      updateRes = await pool.query(
        `UPDATE evaluation_results
         SET is_published = true,
             published_at = NOW(),
             published_by = $2,
             student_recheck_status = CASE WHEN student_recheck_status = 'requested' THEN 'resolved' ELSE student_recheck_status END,
             published_snapshot = jsonb_build_object(
               'status', status,
               'marks', marks,
               'feedback', feedback,
               'rubric_breakdown', rubric_breakdown,
               'facilitator_comment', facilitator_comment,
               'publication_type', $3::text,
               'published_at', NOW()
             )
         WHERE id = ANY($1::uuid[]) AND status IN ('completed', 'failed')
         RETURNING id, is_published, published_at`,
        [resultIds, req.user?.id || null, pubType]
      );
    } else {
      updateRes = await pool.query(
        `UPDATE evaluation_results
         SET is_published = false,
             published_snapshot = NULL
         WHERE id = ANY($1::uuid[])
         RETURNING id, is_published, published_at`,
        [resultIds]
      );
    }

    return res.json({
      success: true,
      published: shouldPublish,
      updatedCount: updateRes.rowCount,
      results: updateRes.rows,
    });
  } catch (error) {
    console.error('Publish evaluation results error:', error);
    return res.status(500).json({ success: false, message: error.message });
  }
};

exports.requestStudentRecheck = async (req, res) => {
  try {
    const { resultId } = req.params;
    const cleanComment = String(req.body?.comment || '').trim();
    if (!cleanComment) {
      return res.status(400).json({ success: false, message: 'Please enter a comment explaining what should be re-checked.' });
    }
    const { rows } = await pool.query(
      `UPDATE evaluation_results
          SET student_recheck_status = 'requested',
              student_recheck_comment = $3,
              student_recheck_at = NOW()
        WHERE id = $1 AND student_id = $2 AND is_published = true
        RETURNING id, student_recheck_status, student_recheck_comment, student_recheck_at`,
      [resultId, req.user.id, cleanComment]
    );
    if (rows.length === 0) {
      return res.status(404).json({ success: false, message: 'Published result not found for this student.' });
    }
    return res.json({ success: true, data: rows[0] });
  } catch (error) {
    console.error('requestStudentRecheck error:', error);
    return res.status(500).json({ success: false, message: error.message });
  }
};

exports.reconcileEvaluationRow = reconcileEvaluationRow;

exports.extractPowerBiRefPack = async (req, res) => {
  try {
    const referenceUrl = String(req.body?.referenceUrl || '').trim();
    if (!referenceUrl) {
      return res.status(400).json({ success: false, message: 'referenceUrl is required' });
    }
    const ceBase = (process.env.CENTRAL_EVALUATOR_URL || 'http://127.0.0.1:4000').replace('localhost', '127.0.0.1');
    const resp = await axios.post(
      `${ceBase}/powerbi/extract-reference-pack`,
      { referenceUrl, testCases: req.body?.testCases || [] },
      { headers: { 'x-api-key': process.env.CENTRAL_EVALUATOR_API_KEY || '' }, timeout: 120000 }
    );
    return res.json(resp.data);
  } catch (err) {
    const status = err?.response?.status || 400;
    return res.status(status).json(err?.response?.data || { success: false, stage_b_status: 'FIX_THE_PACK', error: err.message });
  }
};

exports.dryRunPowerBi = async (req, res) => {
  try {
    const ceBase = (process.env.CENTRAL_EVALUATOR_URL || 'http://127.0.0.1:4000').replace('localhost', '127.0.0.1');
    const resp = await axios.post(
      `${ceBase}/powerbi/dry-run`,
      req.body || {},
      { headers: { 'x-api-key': process.env.CENTRAL_EVALUATOR_API_KEY || '' }, timeout: 120000 }
    );
    return res.json(resp.data);
  } catch (err) {
    const status = err?.response?.status || 400;
    return res.status(status).json(err?.response?.data || { success: false, error: err.message });
  }
};


// Phase 2 tests for server-side HTML/CSS resume templates & ATS PDF output.
'use strict';

const test = require('node:test');
const assert = require('node:assert');
const pdfParse = require('pdf-parse');

const { renderResumeHtml, normalizeResumeDocument, sanitizeUrl } = require('../templates/resume/renderResumeHtml');
const { formatEducationScore, sanitizeGradingSystem } = require('../templates/resume/resumeHtmlHelpers');
const { TEMPLATE_CONFIGS } = require('../templates/resume/templateConfigs');
const { createResumePdfService } = require('../services/resumePdfService');

const BASE_RESUME = {
  schemaVersion: 1,
  category: 'tech',
  targetRole: 'Full Stack Developer',
  templateId: 'modern-mercury',
  personalInfo: {
    fullName: 'DHARA SRI BHAVYA',
    headline: 'Junior Data Analyst',
    email: 'bhavya@example.com',
    phone: '+91 98765 43210',
    location: 'Hyderabad, India',
    avatarUrl: '',
    links: [
      { label: 'LinkedIn', url: 'https://linkedin.com/in/bhavya' },
      { label: 'GitHub', url: 'https://github.com/bhavya' },
      { label: 'Portfolio', url: 'bhavya.dev' },
    ],
  },
  summary: 'Analytical developer building SQL pipelines, automated dashboards, and Node.js services.',
  skills: {
    languages: ['Python', 'TypeScript', 'SQL'],
    frameworks: ['Agile/Scrum', 'Technical Writing'],
    databases: ['PostgreSQL'], // legacy slice check: should merge into tools, never show Databases:
    tools: ['Docker', 'Power BI'],
  },
  projects: [
    {
      id: 'p1',
      title: 'Telemetry Analytics Platform',
      techStack: ['React', 'Node.js', 'PostgreSQL'],
      repositoryUrl: 'https://github.com/bhavya/telemetry',
      liveDemoUrl: 'https://telemetry.example.com',
      bullets: ['Processed 250,000 events/day with sub-100ms query latency.'],
    },
  ],
  experience: [
    {
      id: 'e1',
      role: 'Data Analyst Intern',
      organization: 'Barabari Collective',
      location: 'Hyderabad',
      startDate: 'Jan 2026',
      endDate: 'Present',
      bullets: ['Automated weekly KPI reporting using SQL and Python.'],
    },
  ],
  education: [
    {
      id: 'ed1',
      degree: 'B.Tech Computer Science',
      institution: 'Osmania University',
      startYear: '2022',
      endYear: '2026',
      score: '8.7',
      gradingSystem: 'CGPA_10',
    },
  ],
  events: [
    {
      id: 'ev1',
      title: 'National Data Hackathon',
      organizer: 'CodeGuru',
      date: '2025',
      learnings: 'Built end-to-end ETL anomaly detector in 24 hours.',
    },
  ],
  certifications: [
    {
      id: 'c1',
      title: 'AWS Cloud Practitioner',
      issuer: 'Amazon Web Services',
      issueDate: '2025',
      credentialUrl: 'https://aws.amazon.com/verify/123',
    },
  ],
};

test('HTML escaping, URL sanitization, and legacy flat-schema normalization', () => {
  assert.strictEqual(sanitizeUrl('javascript:alert(1)', 'web'), '');
  assert.strictEqual(sanitizeUrl('data:text/html,<script>1</script>', 'web'), '');
  assert.strictEqual(sanitizeUrl('github.com/user', 'web'), 'https://github.com/user');
  assert.strictEqual(sanitizeUrl('user@example.com', 'email'), 'mailto:user@example.com');

  const xssDoc = {
    ...BASE_RESUME,
    personalInfo: {
      ...BASE_RESUME.personalInfo,
      fullName: '<script>alert("xss")</script>Rohith',
      avatarUrl: 'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=',
      links: [{ label: 'Bad', url: 'javascript:alert(1)' }],
    },
  };
  const html = renderResumeHtml(xssDoc);
  assert.ok(!html.includes('<script>alert'), 'Raw <script> tags must be escaped');
  assert.ok(html.includes('&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;Rohith'));
  assert.ok(!html.includes('javascript:alert'), 'javascript: URLs must be stripped');
  assert.ok(!html.includes('data:image/svg+xml'), 'SVG data URIs must be rejected');

  const legacyNormalized = normalizeResumeDocument({
    fullName: 'Legacy User',
    email: 'legacy@example.com',
    template: 'modern-mercury',
    links: [{ label: 'GitHub', url: 'github.com/legacy' }],
  });
  assert.strictEqual(legacyNormalized.personalInfo.fullName, 'Legacy User');
  assert.strictEqual(legacyNormalized.templateId, 'modern-mercury');
  assert.strictEqual(legacyNormalized.personalInfo.links.length, 1);
});

test('Skill rendering folds legacy databases into tools and hides empty Communication & Collaboration', () => {
  const htmlWithComm = renderResumeHtml(BASE_RESUME);
  assert.ok(!htmlWithComm.includes('Databases:'), 'Separate Databases row must not appear');
  assert.ok(htmlWithComm.includes('Communication &amp; Collaboration:'));
  assert.ok(htmlWithComm.includes('PostgreSQL, Docker, Power BI'));

  const htmlEmptyComm = renderResumeHtml({
    ...BASE_RESUME,
    skills: { ...BASE_RESUME.skills, frameworks: [] },
  });
  assert.ok(!htmlEmptyComm.includes('Communication &amp; Collaboration'));
});

test('All 10 resume templates produce genuine ATS-parseable vector text PDFs with preserved links', async () => {
  const svc = createResumePdfService({ idleTimeoutMs: 60000 });
  try {
    const templateIds = Object.keys(TEMPLATE_CONFIGS);
    assert.strictEqual(templateIds.length, 10);

    for (const templateId of templateIds) {
      const html = renderResumeHtml({ ...BASE_RESUME, templateId });
      const pdfBuf = await svc.renderHtmlToPdf(html);
      assert.strictEqual(pdfBuf.subarray(0, 5).toString('utf8'), '%PDF-');

      const parsed = await pdfParse(pdfBuf);
      assert.ok(parsed.text.includes('DHARA SRI BHAVYA'), `[${templateId}] missing candidate name`);
      assert.ok(parsed.text.includes('Telemetry Analytics Platform'), `[${templateId}] missing project`);
      assert.ok(parsed.text.includes('Osmania University'), `[${templateId}] missing education`);
      assert.ok(parsed.text.includes('Data Analyst Intern'), `[${templateId}] missing experience`);
      assert.ok(parsed.text.includes('AWS Cloud Practitioner'), `[${templateId}] missing certification`);
      assert.ok(parsed.text.includes('National Data Hackathon'), `[${templateId}] missing event`);
      assert.ok(!parsed.text.includes('Databases:'), `[${templateId}] unexpected Databases label`);
      assert.ok(!html.includes('<div class="org-badge'), `[${templateId}] org badge HTML must be hidden`);
      assert.ok(!parsed.text.includes('BARABARI') && !parsed.text.includes('Verified Fresher'), `[${templateId}] Barabari badge text must be hidden`);

      const latin = pdfBuf.toString('latin1');
      assert.ok(latin.includes('https://github.com/bhavya'), `[${templateId}] missing GitHub hyperlink`);
      assert.ok(latin.includes('mailto:bhavya@example.com'), `[${templateId}] missing mailto hyperlink`);
    }
  } finally {
    await svc.closeBrowser();
  }
});

test('Multi-page resume splits cleanly across multiple A4 pages without losing text', async () => {
  const svc = createResumePdfService({ idleTimeoutMs: 60000 });
  try {
    const manyProjects = Array.from({ length: 12 }, (_, idx) => ({
      id: `mp-${idx + 1}`,
      title: `Distributed System Module ${idx + 1}`,
      techStack: ['Node.js', 'Redis', 'PostgreSQL'],
      bullets: [
        `Engineered fault-tolerant worker pipeline #${idx + 1} processing 50k jobs per hour.`,
        `Reduced p99 tail latency by 38% across cluster nodes in benchmark #${idx + 1}.`,
      ],
    }));

    const html = renderResumeHtml({
      ...BASE_RESUME,
      templateId: 'ivy-standard',
      projects: manyProjects,
    });
    const pdfBuf = await svc.renderHtmlToPdf(html);
    const parsed = await pdfParse(pdfBuf);

    assert.ok(parsed.numpages >= 2, `Expected multi-page PDF (>=2 pages), got ${parsed.numpages}`);
    assert.ok(parsed.text.includes('Distributed System Module 1'));
    assert.ok(parsed.text.includes('Distributed System Module 12'));
    assert.ok(parsed.text.includes('Osmania University'));
  } finally {
    await svc.closeBrowser();
  }
});

test('Bounded A4 auto-fit expands sparse 1-page resume without overflow and tightens slight overflow onto 1 page', async () => {
  const svc = createResumePdfService({ idleTimeoutMs: 60000 });
  try {
    const sparseHtml = renderResumeHtml({ ...BASE_RESUME, templateId: 'ivy-standard' });
    const sparsePdf = await svc.renderHtmlToPdf(sparseHtml);
    const sparseParsed = await pdfParse(sparsePdf);
    assert.equal(sparseParsed.numpages, 1, 'Expected sparse resume to stay on exactly 1 A4 page after expansion');

    const slightlyLongProjects = Array.from({ length: 4 }, (_, idx) => ({
      id: `sl-${idx + 1}`,
      title: `Full Stack Project ${idx + 1}`,
      techStack: ['React', 'Node.js', 'PostgreSQL'],
      bullets: [
        `Built modular service layer #${idx + 1} with clean API contracts and automated tests.`,
        `Improved rendering throughput by 30% in production benchmark #${idx + 1}.`,
      ],
    }));
    const tightHtml = renderResumeHtml({
      ...BASE_RESUME,
      templateId: 'ivy-standard',
      projects: slightlyLongProjects,
    });
    const tightPdf = await svc.renderHtmlToPdf(tightHtml);
    const tightParsed = await pdfParse(tightPdf);
    assert.equal(tightParsed.numpages, 1, 'Expected slightly overflowing resume (~1.15p) to tighten onto 1 A4 page');
    assert.ok(tightParsed.text.includes('Full Stack Project 4'));
  } finally {
    await svc.closeBrowser();
  }
});

test('Education score formatting, GRADE persistence, and WhatsApp URL rules', () => {
  assert.equal(sanitizeUrl('9876543210', 'whatsapp'), 'https://wa.me/919876543210');
  assert.equal(sanitizeUrl('+91 98765 43210', 'whatsapp'), 'https://wa.me/919876543210');
  assert.equal(sanitizeUrl('+91 98765 43210 ext 12', 'whatsapp'), '');
  assert.equal(sanitizeUrl('1234567', 'whatsapp'), '');
  assert.equal(sanitizeGradingSystem('GRADE'), 'GRADE');
  assert.equal(sanitizeGradingSystem(undefined), undefined);

  const scoreCases = [
    { score: 'A+', gradingSystem: 'GRADE', expected: 'Grade: A+' },
    { score: '95%', gradingSystem: 'CGPA_10', expected: 'Percentage: 95%' },
    { score: '93.6', gradingSystem: undefined, expected: 'Percentage: 93.6%' },
    { score: '475/500', gradingSystem: 'PERCENTAGE', expected: 'Percentage: 475/500' },
    { score: '950 / 1000', gradingSystem: undefined, expected: 'Score: 950 / 1000' },
    { score: '950 / 1000', gradingSystem: 'CGPA_10', expected: 'Score: 950 / 1000' },
    { score: 'First Class', gradingSystem: undefined, expected: 'Score: First Class' },
  ];
  for (const c of scoreCases) {
    assert.equal(formatEducationScore(c.score, c.gradingSystem), c.expected);
  }
});

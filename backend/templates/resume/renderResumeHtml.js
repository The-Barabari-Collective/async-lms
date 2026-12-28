// renderResumeHtml.js — Self-contained HTML/CSS renderer for all 10 resume templates.
// Produces vector-text A4 HTML for headless Chromium (page.pdf) with full XSS escaping.
'use strict';

const {
  ICONS,
  escapeHtml,
  sanitizeUrl,
  getDisplayToolSkills,
  getResolvedSectionOrder,
  normalizeResumeDocument,
  getOrgBadgeHtml,
  getAvatarHtml,
  getContactLinksHtml,
} = require('./resumeHtmlHelpers');
const { getTemplateConfig } = require('./templateConfigs');

function buildStyles(cfg) {
  const isSidebar = cfg.layout === 'sidebar';
  const pageRule = isSidebar
    ? `@page { size: A4; margin: 0; }`
    : `@page { size: A4; margin: 10mm 12mm; }`;

  return `
    ${pageRule}
    :root {
      --resume-font-size: ${cfg.fontSize};
      --resume-line-height: ${cfg.lineHeight};
      --resume-sec-gap: 13px;
      --resume-item-gap: 8px;
    }
    * { box-sizing: border-box; }
    html, body {
      margin: 0;
      padding: 0;
      background: #ffffff;
      color: ${cfg.textColor};
      font-family: ${cfg.fontFamily};
      font-size: var(--resume-font-size);
      line-height: var(--resume-line-height);
      font-variant-numeric: lining-nums;
      -webkit-print-color-adjust: exact;
      print-color-adjust: exact;
    }
    a, a span { color: inherit; text-decoration: underline; text-underline-offset: 2px; }
    a:hover { text-decoration: underline; }
    h1, h2, h3, p, ul { margin: 0; }
    ul { padding: 0; }

    .resume-sheet {
      width: 100%;
      background: #ffffff;
      ${cfg.topBarColor ? `border-top: 4px solid ${cfg.topBarColor}; padding-top: 10px;` : ''}
    }

    .section { margin-bottom: var(--resume-sec-gap); }
    .avoid-break { break-inside: avoid; page-break-inside: avoid; }
    .sec-head { break-after: avoid; page-break-after: avoid; margin-bottom: 6px; }
    .sec-title {
      font-size: ${cfg.id === 'ivy-standard' ? '12px' : '11.5px'};
      font-weight: 800;
      letter-spacing: 0.06em;
      text-transform: ${cfg.headingTransform};
      color: ${cfg.headingColor};
    }
    .sec-rule {
      width: 100%;
      height: 0;
      border-top: ${cfg.headingLineCss};
      margin-top: 4px;
    }

    /* Organization Badges */
    .org-badge { display: inline-flex; align-items: center; gap: 8px; }
    .org-logo-28 { width: 28px; height: 28px; object-fit: contain; }
    .org-logo-24 { width: 24px; height: 24px; object-fit: contain; }
    .org-logo-20 { width: 20px; height: 20px; object-fit: contain; }
    .org-logo-16 { width: 16px; height: 16px; object-fit: contain; }
    .org-sidebar-dark { display: flex; padding-bottom: 12px; border-bottom: 1px solid rgba(255,255,255,0.12); }
    .org-title-white { font-size: 10px; font-weight: 900; letter-spacing: 0.1em; color: #fff; font-family: monospace; }
    .org-sub-sky { font-size: 8.5px; font-weight: 600; color: #7dd3fc; }
    .org-mercury { padding: 5px 10px; border-radius: 8px; background: #f8fafc; border: 1px solid #e2e8f0; }
    .org-title-dark { font-size: 10px; font-weight: 900; letter-spacing: 0.06em; color: #0f172a; font-family: monospace; }
    .org-sub-indigo { font-size: 8.5px; font-weight: 700; color: #333d7c; }
    .org-corporate-center { justify-content: center; margin-bottom: 6px; }
    .org-mono-slate { font-size: 10px; font-weight: 900; letter-spacing: 0.18em; color: #334155; font-family: monospace; }
    .org-executive-seal { justify-content: center; gap: 10px; margin-bottom: 8px; width: 100%; }
    .org-rule { width: 40px; height: 1px; background: #d6d3d1; display: inline-block; }
    .org-seal-inner { display: inline-flex; align-items: center; gap: 6px; }
    .org-seal-text { font-size: 9.5px; letter-spacing: 0.2em; color: #57534e; font-weight: 600; }
    .org-compact { padding: 2px 8px; border-radius: 4px; background: #f1f5f9; border: 1px solid #cbd5e1; }
    .org-compact-text { font-size: 9.5px; font-weight: 900; color: #1e293b; font-family: monospace; }
    .org-minimal { margin-bottom: 10px; }
    .org-minimal-text { font-size: 9.5px; font-weight: 500; letter-spacing: 0.2em; color: #94a3b8; font-family: monospace; }
    .org-modern-card { padding: 5px 10px; border-radius: 8px; background: #f0fdfa; border: 1px solid #99f6e4; }
    .org-title-teal { font-size: 9.5px; font-weight: 900; letter-spacing: 0.08em; color: #042f2e; font-family: monospace; }
    .org-sub-teal { font-size: 8px; font-weight: 700; color: #0f766e; }
    .org-editorial { margin-bottom: 6px; }
    .org-editorial-text { font-size: 10px; font-weight: 700; letter-spacing: 0.08em; color: #78350f; font-family: monospace; }
    .org-fresher-chip { padding: 3px 10px; border-radius: 9999px; background: #ecfdf5; border: 1px solid #a7f3d0; color: #065f46; font-size: 10px; font-weight: 700; margin-bottom: 6px; }

    /* Avatars */
    .avatar-circle {
      border-radius: 9999px;
      overflow: hidden;
      border: 2px solid #333d7c;
      background: #f1f5f9;
      flex-shrink: 0;
    }
    .avatar-circle img { width: 100%; height: 100%; object-fit: cover; display: block; }
    .avatar-initials {
      display: flex; align-items: center; justify-content: center;
      background: #e2e8f0; color: #475569; font-weight: 700; font-size: 20px;
    }

    /* Headers */
    .hdr-ivy { text-align: center; margin-bottom: 14px; }
    .hdr-ivy h1 { font-size: 27px; font-weight: 700; color: #020617; letter-spacing: 0.02em; text-transform: uppercase; line-height: 1.15; }
    .hdr-ivy .headline { font-size: 12px; font-weight: 600; color: #334155; letter-spacing: 0.05em; text-transform: uppercase; margin-top: 3px; }
    .hdr-ivy .location { font-size: 11px; color: #475569; margin-top: 2px; }
    .hdr-ivy .ivy-contacts { margin-top: 4px; font-size: 11px; color: #0f172a; }
    .hdr-ivy .ivy-sep { color: #94a3b8; margin: 0 7px; }

    .hdr-split { display: flex; justify-content: space-between; align-items: flex-start; gap: 16px; }
    .hdr-mercury { padding-bottom: 10px; border-bottom: 1px solid #e2e8f0; margin-bottom: 12px; }
    .hdr-mercury h1, .hdr-fresher h1, .hdr-photo h1, .hdr-editorial h1, .hdr-corp h1 {
      font-size: 26px; font-weight: 900; color: #020617; text-transform: uppercase; letter-spacing: -0.02em; line-height: 1.15;
    }
    .hdr-sub { font-size: 13.5px; font-weight: 600; color: ${cfg.accentColor}; margin-top: 2px; }
    .hdr-right { display: flex; align-items: center; gap: 10px; flex-shrink: 0; }
    .hdr-corp { text-align: center; padding-bottom: 10px; border-bottom: 2px solid #0f172a; margin-bottom: 12px; }
    .hdr-exec { text-align: center; padding-bottom: 12px; border-bottom: 1px solid #d6d3d1; margin-bottom: 14px; }
    .hdr-exec h1 { font-size: 26px; font-weight: 700; color: #0c0a09; letter-spacing: 0.04em; text-transform: uppercase; }
    .hdr-exec .headline { font-size: 13px; font-style: italic; color: #44403c; margin-top: 2px; }
    .hdr-compact { display: flex; justify-content: space-between; align-items: flex-start; gap: 14px; padding-bottom: 10px; border-bottom: 1px solid #1e293b; margin-bottom: 12px; }
    .hdr-compact > div:first-child { flex: 0 0 auto; max-width: 46%; }
    .hdr-compact h1 { font-size: 21px; font-weight: 900; color: #020617; text-transform: uppercase; line-height: 1.15; }
    .hdr-minimal { padding-bottom: 16px; border-bottom: 1px solid #f1f5f9; margin-bottom: 16px; }
    .hdr-minimal h1 { font-size: 27px; font-weight: 300; color: #0f172a; letter-spacing: 0.03em; }
    .hdr-minimal .headline { font-size: 12px; font-weight: 500; color: #64748b; text-transform: uppercase; letter-spacing: 0.06em; margin-top: 3px; }
    .hdr-photo { display: flex; align-items: center; gap: 16px; padding-bottom: 14px; border-bottom: 1px solid #99f6e4; margin-bottom: 16px; }
    .hdr-editorial { display: flex; justify-content: space-between; align-items: flex-end; gap: 12px; padding-bottom: 12px; border-bottom: 2px solid #0f172a; margin-bottom: 14px; }
    .hdr-fresher { padding-bottom: 12px; border-bottom: 2px solid #059669; margin-bottom: 14px; }
    .hdr-fresher-contacts { margin-top: 10px; padding-top: 8px; border-top: 1px solid #f1f5f9; }

    /* Contact links row */
    .contact-links-row { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 14px; font-size: 11.5px; font-weight: 500; margin-top: 8px; }
    .contact-centered { justify-content: center; }
    .contact-right { justify-content: flex-end; margin-top: 2px; font-size: 10.5px; gap: 4px 10px; }
    .contact-item { display: inline-flex; align-items: center; gap: 4px; color: #475569; }
    .contact-muted { color: #64748b; }
    .contact-linkedin { color: #0077b5; font-weight: 600; }
    .contact-github { color: #1e293b; font-weight: 600; }

    /* Content primitives */
    .summary-text { text-align: justify; }
    .summary-boxed { border-left: 4px solid #1e293b; background: #f8fafc; padding: 10px 12px; border-radius: 0 6px 6px 0; }
    .row-between { display: flex; justify-content: space-between; align-items: baseline; gap: 12px; min-width: 0; }
    .row-between > :first-child { min-width: 0; flex: 1 1 auto; overflow-wrap: break-word; }
    .item-block { margin-bottom: var(--resume-item-gap); }
    .item-block:last-child { margin-bottom: 0; }
    .item-title { font-weight: 700; font-size: 1.09em; color: ${cfg.id === 'ivy-standard' ? '#000' : '#0f172a'}; }
    .item-sub { font-size: 1.04em; color: ${cfg.id === 'ivy-standard' ? '#000' : '#475569'}; }
    .item-sub-accent { font-size: 1.04em; font-weight: 600; color: ${cfg.accentColor}; }
    .item-date { font-size: 1.0em; color: ${cfg.id === 'ivy-standard' ? '#000' : '#64748b'}; white-space: normal; text-align: right; flex-shrink: 0; max-width: 45%; overflow-wrap: break-word; }
    .italic.item-date { padding-right: 3px; }
    .italic { font-style: italic; }

    .bullets-disc { list-style: disc; margin: 3px 0 0 16px; }
    .bullets-disc li { margin-bottom: 2px; padding-left: 2px; }
    .bullets-dot { list-style: none; margin: 4px 0 0 0; }
    .bullets-dot li { display: flex; align-items: flex-start; gap: 7px; margin-bottom: 2px; }
    .dot-mark { width: 5px; height: 5px; border-radius: 9999px; background: #94a3b8; margin-top: 6px; flex-shrink: 0; }

    .inline-links { display: inline-flex; align-items: center; gap: 10px; font-size: 11px; font-weight: 500; }
    .inline-link-btn { display: inline-flex; align-items: center; gap: 3px; color: #333d7c; }
    .inline-link-demo { color: #047857; }
    .ivy-link { text-decoration: underline; text-underline-offset: 2px; font-weight: 500; color: #334155; margin-left: 8px; font-size: 11px; }

    /* Skills variations */
    .skills-stack > div { margin-bottom: 3px; }
    .skill-row-tabular { display: flex; align-items: baseline; margin-bottom: 3px; }
    .skill-label-col { font-weight: 700; color: #0f172a; width: 208px; padding-right: 8px; flex-shrink: 0; }
    .skills-grid-2 { display: grid; grid-template-columns: 1fr 1fr; gap: 6px 16px; }
    .skills-card { background: #f8fafc; padding: 10px 12px; border-radius: 6px; border: 1px solid #e2e8f0; }
    .skills-teal-card { background: #f0fdfa; padding: 10px 12px; border-radius: 8px; border: 1px solid #99f6e4; }
    .skill-card-label { display: block; font-size: 10.5px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.04em; color: ${cfg.id === 'photo-modern' ? '#134e4a' : '#475569'}; margin-bottom: 2px; }

    .badge-chip { font-size: 9.5px; font-weight: 700; padding: 1px 6px; border-radius: 4px; background: #f1f5f9; border: 1px solid #e2e8f0; color: #1e293b; }

    /* Atlantic 2-column sidebar layout */
    .atlantic-wrap {
      display: flex;
      min-height: 297mm;
      background: linear-gradient(to right, #1e2653 0%, #1e2653 33.3333%, #ffffff 33.3333%, #ffffff 100%);
    }
    .atlantic-sidebar {
      width: 33.3333%;
      color: #ffffff;
      padding: 22px 18px;
      display: flex;
      flex-direction: column;
      gap: 18px;
    }
    .atlantic-main {
      width: 66.6667%;
      padding: 24px 24px;
    }
    .atlantic-name { font-size: 20px; font-weight: 900; color: #fff; text-transform: uppercase; text-align: center; margin-top: 10px; line-height: 1.15; }
    .atlantic-role { font-size: 11.5px; font-weight: 600; color: #7dd3fc; text-align: center; margin-top: 4px; }
    .side-block { border-top: 1px solid rgba(255,255,255,0.12); padding-top: 12px; }
    .side-title { font-size: 10px; font-weight: 900; letter-spacing: 0.1em; color: #38bdf8; font-family: monospace; margin-bottom: 8px; text-transform: uppercase; }
    .side-contact { display: flex; align-items: center; gap: 7px; font-size: 10.5px; color: #e2e8f0; margin-bottom: 5px; word-break: break-word; }
    .side-contact svg { color: #38bdf8; flex-shrink: 0; }
    .side-skill-group { margin-bottom: 8px; }
    .side-skill-label { display: block; font-size: 10px; font-weight: 700; color: #cbd5e1; margin-bottom: 4px; }
    .side-pills { display: flex; flex-wrap: wrap; gap: 4px; }
    .side-pill { padding: 2px 6px; border-radius: 4px; font-size: 9.5px; background: rgba(255,255,255,0.12); color: #fff; font-weight: 500; }
    .side-pill-sky { background: rgba(12,74,110,0.75); color: #bae6fd; }
  `;
}

function renderHeading(title) {
  return `<div class="sec-head"><h2 class="sec-title">${escapeHtml(title)}</h2><div class="sec-rule"></div></div>`;
}

function renderBullets(bullets, style) {
  if (!Array.isArray(bullets) || bullets.length === 0) return '';
  const clean = bullets.filter((b) => typeof b === 'string' && b.trim().length > 0);
  if (!clean.length) return '';

  if (style === 'dot') {
    return `<ul class="bullets-dot">${clean
      .map((b) => `<li><span class="dot-mark"></span><span>${escapeHtml(b)}</span></li>`)
      .join('')}</ul>`;
  }
  return `<ul class="bullets-disc">${clean.map((b) => `<li>${escapeHtml(b)}</li>`).join('')}</ul>`;
}

function renderSingleColumnHeader(doc, cfg) {
  const pi = doc.personalInfo;
  const headline = pi.headline || doc.targetRole || doc.defaultRole;

  if (cfg.headerStyle === 'ivy-centered') {
    const items = [];
    const phoneHref = sanitizeUrl(pi.phone, 'whatsapp');
    if (pi.phone) {
      items.push(
        phoneHref
          ? `<a href="${escapeHtml(phoneHref)}">${escapeHtml(pi.phone)}</a>`
          : `<span>${escapeHtml(pi.phone)}</span>`
      );
    }
    const mailHref = sanitizeUrl(pi.email, 'email');
    if (pi.email && mailHref) items.push(`<a href="${escapeHtml(mailHref)}">${escapeHtml(pi.email)}</a>`);
    for (const l of pi.links) {
      const href = sanitizeUrl(l.url, 'web');
      if (href) items.push(`<a href="${escapeHtml(href)}">${escapeHtml(l.label || 'Link')}</a>`);
    }
    return `
      <header class="hdr-ivy">
        <h1>${escapeHtml(pi.fullName)}</h1>
        ${headline ? `<p class="headline">${escapeHtml(headline)}</p>` : ''}
        ${pi.location ? `<p class="location">${escapeHtml(pi.location)}</p>` : ''}
        ${items.length ? `<div class="ivy-contacts">${items.join('<span class="ivy-sep">•</span>')}</div>` : ''}
      </header>`;
  }

  if (cfg.headerStyle === 'corporate-center') {
    return `
      <header class="hdr-corp">
        ${getOrgBadgeHtml(cfg.orgBadge)}
        <h1>${escapeHtml(pi.fullName)}</h1>
        ${headline ? `<p class="hdr-sub" style="font-size:12px;text-transform:uppercase;letter-spacing:0.06em;">${escapeHtml(headline)}</p>` : ''}
        ${getContactLinksHtml(pi, 'centered')}
      </header>`;
  }

  if (cfg.headerStyle === 'executive-center') {
    return `
      <header class="hdr-exec">
        ${getOrgBadgeHtml(cfg.orgBadge)}
        <h1>${escapeHtml(pi.fullName)}</h1>
        ${headline ? `<p class="headline">${escapeHtml(headline)}</p>` : ''}
        ${getContactLinksHtml(pi, 'centered')}
      </header>`;
  }

  if (cfg.headerStyle === 'compact-split') {
    return `
      <header class="hdr-compact">
        <div>
          <h1>${escapeHtml(pi.fullName)}</h1>
          ${headline ? `<p class="hdr-sub" style="font-size:12px;">${escapeHtml(headline)}</p>` : ''}
        </div>
        <div style="display:flex;flex-direction:column;align-items:flex-end;gap:4px;">
          ${getOrgBadgeHtml(cfg.orgBadge)}
          ${getContactLinksHtml(pi, 'compact')}
        </div>
      </header>`;
  }

  if (cfg.headerStyle === 'minimal-left') {
    return `
      <header class="hdr-minimal">
        ${getOrgBadgeHtml(cfg.orgBadge)}
        <div class="hdr-split">
          <div>
            <h1>${escapeHtml(pi.fullName)}</h1>
            ${headline ? `<p class="headline">${escapeHtml(headline)}</p>` : ''}
          </div>
          ${pi.avatarUrl ? getAvatarHtml(pi.avatarUrl, pi.fullName, 'md', cfg.avatarBorder) : ''}
        </div>
        ${getContactLinksHtml(pi, 'light')}
      </header>`;
  }

  if (cfg.headerStyle === 'photo-modern') {
    return `
      <header class="hdr-photo">
        ${getAvatarHtml(pi.avatarUrl, pi.fullName, 'lg', cfg.avatarBorder)}
        <div style="flex:1;">
          <h1>${escapeHtml(pi.fullName)}</h1>
          ${headline ? `<p class="hdr-sub" style="color:#0f766e;">${escapeHtml(headline)}</p>` : ''}
          ${getContactLinksHtml(pi, 'light')}
        </div>
        ${getOrgBadgeHtml(cfg.orgBadge)}
      </header>`;
  }

  if (cfg.headerStyle === 'editorial-split') {
    return `
      <header class="hdr-editorial">
        <div>
          ${getOrgBadgeHtml(cfg.orgBadge)}
          <h1>${escapeHtml(pi.fullName)}</h1>
          ${headline ? `<p class="hdr-sub" style="font-size:12px;color:#334155;">${escapeHtml(headline)}</p>` : ''}
        </div>
        <div style="text-align:right;max-width:52%;">${getContactLinksHtml(pi, 'light')}</div>
      </header>`;
  }

  if (cfg.headerStyle === 'fresher-split') {
    return `
      <header class="hdr-fresher">
        <div class="hdr-split">
          <div>
            ${getOrgBadgeHtml(cfg.orgBadge)}
            <h1>${escapeHtml(pi.fullName)}</h1>
            ${headline ? `<p class="hdr-sub" style="font-size:12px;color:#065f46;">${escapeHtml(headline)}</p>` : ''}
          </div>
          ${pi.avatarUrl ? getAvatarHtml(pi.avatarUrl, pi.fullName, 'md', cfg.avatarBorder) : ''}
        </div>
        <div class="hdr-fresher-contacts">${getContactLinksHtml(pi, 'light')}</div>
      </header>`;
  }

  // default: mercury-split
  return `
    <header class="hdr-mercury">
      <div class="hdr-split">
        <div>
          <h1>${escapeHtml(pi.fullName)}</h1>
          ${headline ? `<p class="hdr-sub">${escapeHtml(headline)}</p>` : ''}
        </div>
        <div class="hdr-right">
          ${getOrgBadgeHtml(cfg.orgBadge)}
          ${pi.avatarUrl ? getAvatarHtml(pi.avatarUrl, pi.fullName, 'md', cfg.avatarBorder) : ''}
        </div>
      </div>
      ${getContactLinksHtml(pi, 'light')}
    </header>`;
}

function renderSkillsSection(doc, cfg) {
  const toolSkills = getDisplayToolSkills(doc.skills);
  const langs = doc.skills.languages;
  const comm = doc.skills.frameworks;
  if (!langs.length && !comm.length && !toolSkills.length) return '';

  const langLabel = cfg.skillLabels.languages || doc.coreSkillLabel;
  const rows = [];
  if (langs.length) rows.push([langLabel, langs.join(', ')]);
  if (comm.length) rows.push([cfg.skillLabels.frameworks, comm.join(', ')]);
  if (toolSkills.length) rows.push([cfg.skillLabels.tools, toolSkills.join(', ')]);

  let bodyHtml = '';
  if (cfg.skillLayout === 'tabular') {
    bodyHtml = rows
      .map(
        ([lbl, val]) =>
          `<div class="skill-row-tabular"><span class="skill-label-col">${escapeHtml(lbl)}:</span><span>${escapeHtml(val)}</span></div>`
      )
      .join('');
  } else if (cfg.skillLayout === 'two-col' || cfg.skillLayout === 'card-grid' || cfg.skillLayout === 'teal-grid') {
    const cls =
      cfg.skillLayout === 'card-grid'
        ? 'skills-grid-2 skills-card'
        : cfg.skillLayout === 'teal-grid'
        ? 'skills-grid-2 skills-teal-card'
        : 'skills-grid-2';
    bodyHtml = `<div class="${cls}">${rows
      .map(
        ([lbl, val]) =>
          `<div><span class="skill-card-label">${escapeHtml(lbl)}:</span><span>${escapeHtml(val)}</span></div>`
      )
      .join('')}</div>`;
  } else {
    bodyHtml = `<div class="skills-stack">${rows
      .map(
        ([lbl, val]) =>
          `<div><strong>${escapeHtml(lbl)}: </strong><span>${escapeHtml(val)}</span></div>`
      )
      .join('')}</div>`;
  }

  return `<section class="section avoid-break">${renderHeading(cfg.sectionTitles.skills)}${bodyHtml}</section>`;
}

function renderSectionByKey(key, doc, cfg) {
  if (key === 'summary') {
    if (!doc.summary) return '';
    if (cfg.summaryBoxed) {
      return `<section class="section avoid-break"><div class="summary-boxed">${escapeHtml(doc.summary)}</div></section>`;
    }
    return `<section class="section avoid-break">${renderHeading(cfg.sectionTitles.summary)}<p class="summary-text">${escapeHtml(doc.summary)}</p></section>`;
  }

  if (key === 'skills') {
    return renderSkillsSection(doc, cfg);
  }

  if (key === 'education') {
    if (!doc.education.length) return '';
    const items = doc.education
      .map((edu) => {
        const dates = [edu.startYear, edu.endYear || (edu.startYear ? 'Present' : '')].filter(Boolean).join(' – ');
        if (cfg.educationStyle === 'ivy') {
          const degreeLine = [edu.degree, edu.fieldOfStudy].filter(Boolean).join(', ');
          const rawScore = String(edu.score ?? '').trim();
          const lowerScore = rawScore.toLowerCase();
          let scoreTxt = '';
          if (rawScore) {
            if (lowerScore.includes('cgpa') || lowerScore.includes('gpa') || lowerScore.includes('score') || lowerScore.includes('percentage') || lowerScore.includes('grade')) {
              scoreTxt = rawScore;
            } else {
              const numScore = Number(rawScore);
              const sys = edu.gradingSystem || (rawScore.includes('%') || (!Number.isNaN(numScore) && numScore > 10 && numScore <= 100) ? 'PERCENTAGE' : 'CGPA_10');
              if (sys === 'PERCENTAGE') scoreTxt = `Percentage: ${rawScore.endsWith('%') ? rawScore : `${rawScore}%`}`;
              else if (sys === 'GRADE') scoreTxt = `Grade: ${rawScore}`;
              else if (sys === 'GPA_4') scoreTxt = `GPA: ${rawScore}`;
              else scoreTxt = `CGPA: ${rawScore}`;
            }
          }
          return `
            <div class="item-block avoid-break">
              <div class="row-between"><h3 class="item-title">${escapeHtml(edu.institution)}</h3> ${dates ? `<span class="item-date">${escapeHtml(dates)}</span>` : ''}</div>
              <div class="row-between item-sub"><span class="italic">${escapeHtml(degreeLine)}</span> ${scoreTxt ? `<span class="italic item-date">${escapeHtml(scoreTxt)}</span>` : ''}</div>
            </div>`;
        }
        const instLine = [edu.institution, edu.fieldOfStudy].filter(Boolean).join(' • ');
        const gradeSys = edu.gradingSystem ? ` (${String(edu.gradingSystem).replace('_', ' ')})` : '';
        return `
          <div class="item-block avoid-break">
            <div class="row-between">
              <div>
                <h3 class="item-title">${escapeHtml(edu.degree)}</h3>
                ${instLine ? `<p class="item-sub">${escapeHtml(instLine)}</p>` : ''}
                ${edu.score ? `<p class="item-sub" style="font-weight:600;">Score: ${escapeHtml(edu.score)}${escapeHtml(gradeSys)}</p>` : ''}
              </div>
              ${dates ? `<span class="item-date">${escapeHtml(dates)}</span>` : ''}
            </div>
          </div>`;
      })
      .join('');
    return `<section class="section">${renderHeading(cfg.sectionTitles.education)}${items}</section>`;
  }

  if (key === 'projects') {
    if (!doc.projects.length) return '';
    const items = doc.projects
      .map((proj) => {
        const repoHref = sanitizeUrl(proj.repositoryUrl, 'web');
        const demoHref = sanitizeUrl(proj.liveDemoUrl, 'web');
        const tech = Array.isArray(proj.techStack) ? proj.techStack.filter(Boolean) : [];
        if (cfg.projectLinkStyle === 'ivy') {
          return `
            <div class="item-block avoid-break">
              <div>
                <span class="item-title">${escapeHtml(proj.title)}</span>
                ${tech.length ? ` <span class="italic">| ${escapeHtml(tech.join(', '))}</span>` : ''}
                ${repoHref ? ` <a class="ivy-link" href="${escapeHtml(repoHref)}">GitHub Link</a>` : ''}
                ${demoHref ? ` <a class="ivy-link" href="${escapeHtml(demoHref)}">Live Demo</a>` : ''}
              </div>
              ${renderBullets(proj.bullets, cfg.bulletStyle)}
            </div>`;
        }
        return `
          <div class="item-block avoid-break">
            <div class="row-between">
              <span class="item-title">${escapeHtml(proj.title)}</span>
              <span class="inline-links">
                ${repoHref ? `<a class="inline-link-btn" href="${escapeHtml(repoHref)}">${ICONS.github}<span>Code</span></a>` : ''}
                ${demoHref ? `<a class="inline-link-btn inline-link-demo" href="${escapeHtml(demoHref)}">${ICONS.externalLink}<span>Live Demo</span></a>` : ''}
              </span>
            </div>
            ${tech.length ? `<p class="item-sub">Tech Stack: ${escapeHtml(tech.join(', '))}</p>` : ''}
            ${renderBullets(proj.bullets, cfg.bulletStyle)}
          </div>`;
      })
      .join('');
    return `<section class="section">${renderHeading(cfg.sectionTitles.projects)}${items}</section>`;
  }

  if (key === 'experience') {
    if (!doc.experience.length) return '';
    const items = doc.experience
      .map((exp) => {
        const dates = [exp.startDate, exp.endDate || 'Present'].filter(Boolean).join(' – ');
        const org = exp.company || exp.organization || '';
        const orgLoc = [org, exp.location].filter(Boolean).join(' • ');
        const empType = exp.employmentType ? ` (${exp.employmentType})` : '';
        return `
          <div class="item-block avoid-break">
            <div class="row-between"><h3 class="item-title">${escapeHtml(exp.role)}</h3> <span class="item-date">${escapeHtml(dates)}</span></div>
            ${orgLoc ? `<p class="${cfg.id === 'ivy-standard' ? 'item-sub italic' : 'item-sub-accent'}">${escapeHtml(orgLoc)}${escapeHtml(empType)}</p>` : ''}
            ${renderBullets(exp.bullets, cfg.bulletStyle)}
          </div>`;
      })
      .join('');
    return `<section class="section">${renderHeading(cfg.sectionTitles.experience)}${items}</section>`;
  }

  if (key === 'events') {
    if (!doc.events.length) return '';
    const items = doc.events
      .map((evt) => {
        const orgLoc = [evt.organizer, evt.location].filter(Boolean).join(' • ');
        const proofHref = sanitizeUrl(evt.credentialUrl, 'web');
        return `
          <div class="item-block avoid-break">
            <div class="row-between">
              <div>
                <span class="item-title">${escapeHtml(evt.title)}</span>
                ${evt.eventType ? ` <span class="badge-chip">${escapeHtml(evt.eventType)}</span>` : ''}
                ${orgLoc ? `<p class="item-sub">${escapeHtml(orgLoc)}</p>` : ''}
              </div>
              <span>
                ${evt.date ? `<span class="item-date">${escapeHtml(evt.date)}</span>` : ''}
                ${proofHref ? `<a class="ivy-link" href="${escapeHtml(proofHref)}">${cfg.id === 'ivy-standard' ? '[Link]' : 'Proof'}</a>` : ''}
              </span>
            </div>
            ${evt.learnings ? `<p style="margin-top:3px;"><strong>Key Learnings: </strong>${escapeHtml(evt.learnings)}</p>` : ''}
          </div>`;
      })
      .join('');
    return `<section class="section">${renderHeading(cfg.sectionTitles.events)}${items}</section>`;
  }

  if (key === 'certifications') {
    if (!doc.certifications.length) return '';
    const items = doc.certifications
      .map((cert) => {
        const title = cert.title || cert.name || '';
        const credHref = sanitizeUrl(cert.credentialUrl, 'web');
        return `
          <div class="item-block avoid-break row-between">
            <div>
              <strong>${escapeHtml(title)}</strong>${cert.issuer ? `<span class="item-sub"> — ${escapeHtml(cert.issuer)}${cert.issueDate ? `, ${escapeHtml(cert.issueDate)}` : ''}</span>` : cert.issueDate ? `<span class="item-sub">, ${escapeHtml(cert.issueDate)}</span>` : ''}
            </div>
            ${credHref ? `<a class="ivy-link" href="${escapeHtml(credHref)}">${cfg.id === 'ivy-standard' ? '[Credential]' : 'View Credential'}</a>` : ''}
          </div>`;
      })
      .join('');
    return `<section class="section">${renderHeading(cfg.sectionTitles.certifications)}${items}</section>`;
  }

  return '';
}

function renderAtlanticSidebarBody(doc, cfg) {
  const pi = doc.personalInfo;
  const headline = pi.headline || doc.targetRole || doc.defaultRole;
  const order = getResolvedSectionOrder(doc.sectionOrder, cfg.defaultOrder);
  const toolSkills = getDisplayToolSkills(doc.skills);

  const githubLink = pi.links.find((l) => l.label.toLowerCase().includes('github') || l.url.toLowerCase().includes('github'));
  const linkedinLink = pi.links.find((l) => l.label.toLowerCase().includes('linkedin') || l.url.toLowerCase().includes('linkedin'));
  const customLinks = pi.links.filter((l) => l !== githubLink && l !== linkedinLink && l.url.trim().length > 0);

  const contacts = [];
  const mailHref = sanitizeUrl(pi.email, 'email');
  if (pi.email && mailHref) contacts.push(`<div class="side-contact">${ICONS.mail}<a href="${escapeHtml(mailHref)}">${escapeHtml(pi.email)}</a></div>`);
  const phoneHref = sanitizeUrl(pi.phone, 'whatsapp');
  if (pi.phone) contacts.push(`<div class="side-contact">${ICONS.phone}${phoneHref ? `<a href="${escapeHtml(phoneHref)}">${escapeHtml(pi.phone)}</a>` : `<span>${escapeHtml(pi.phone)}</span>`}</div>`);
  if (pi.location) contacts.push(`<div class="side-contact">${ICONS.mapPin}<span>${escapeHtml(pi.location)}</span></div>`);
  if (linkedinLink && sanitizeUrl(linkedinLink.url, 'web')) contacts.push(`<div class="side-contact">${ICONS.linkedin}<a href="${escapeHtml(sanitizeUrl(linkedinLink.url, 'web'))}">LinkedIn Profile</a></div>`);
  if (githubLink && sanitizeUrl(githubLink.url, 'web')) contacts.push(`<div class="side-contact">${ICONS.github}<a href="${escapeHtml(sanitizeUrl(githubLink.url, 'web'))}">GitHub Profile</a></div>`);
  for (const cl of customLinks) {
    const href = sanitizeUrl(cl.url, 'web');
    if (href) contacts.push(`<div class="side-contact">${ICONS.globe}<a href="${escapeHtml(href)}">${escapeHtml(cl.label || 'Portfolio')}</a></div>`);
  }

  const skillPillGroup = (label, arr, extraCls = '') =>
    arr.length
      ? `<div class="side-skill-group"><span class="side-skill-label">${escapeHtml(label)}</span><div class="side-pills">${arr
          .map((s) => `<span class="side-pill ${extraCls}">${escapeHtml(s)}</span>`)
          .join('')}</div></div>`
      : '';

  const hasSkills = doc.skills.languages.length || doc.skills.frameworks.length || toolSkills.length;
  const sidebarSkillsHtml = hasSkills
    ? `<div class="side-block"><h3 class="side-title">SKILLS &amp; EXPERTISE</h3>${skillPillGroup(
        'Languages',
        doc.skills.languages
      )}${skillPillGroup('Communication & Collaboration', doc.skills.frameworks, 'side-pill-sky')}${skillPillGroup(
        'Tools & Platforms',
        toolSkills
      )}</div>`
    : '';

  const sidebarCertsHtml = doc.certifications.length
    ? `<div class="side-block"><h3 class="side-title">CERTIFICATIONS</h3>${doc.certifications
        .map((c) => {
          const href = sanitizeUrl(c.credentialUrl, 'web');
          return `<div style="margin-bottom:7px;font-size:10.5px;"><strong style="color:#fff;display:block;">${escapeHtml(
            c.title || c.name
          )}</strong><span style="color:#cbd5e1;font-size:9.5px;">${escapeHtml(c.issuer)}</span>${
            href ? `<a href="${escapeHtml(href)}" style="display:block;color:#7dd3fc;font-size:9.5px;">View Credential ↗</a>` : ''
          }</div>`;
        })
        .join('')}</div>`
    : '';

  const mainSections = order
    .filter((k) => k !== 'skills' && k !== 'certifications')
    .map((k) => renderSectionByKey(k, doc, cfg))
    .join('');

  return `
    <div class="atlantic-wrap">
      <aside class="atlantic-sidebar">
        ${getOrgBadgeHtml(cfg.orgBadge)}
        <div style="display:flex;flex-direction:column;align-items:center;">
          ${getAvatarHtml(pi.avatarUrl, pi.fullName, 'lg', cfg.avatarBorder)}
          <h1 class="atlantic-name">${escapeHtml(pi.fullName)}</h1>
          ${headline ? `<p class="atlantic-role">${escapeHtml(headline)}</p>` : ''}
        </div>
        <div class="side-block"><h3 class="side-title">CONTACT</h3>${contacts.join('')}</div>
        ${sidebarSkillsHtml}
        ${sidebarCertsHtml}
      </aside>
      <main class="atlantic-main">${mainSections}</main>
    </div>`;
}

function renderResumeHtml(rawDoc, options = {}) {
  const doc = normalizeResumeDocument(rawDoc, options.fallbackName || '');
  const cfg = getTemplateConfig(doc.templateId);

  const bodyHtml =
    cfg.layout === 'sidebar'
      ? renderAtlanticSidebarBody(doc, cfg)
      : `<div class="resume-sheet">${renderSingleColumnHeader(doc, cfg)}${getResolvedSectionOrder(
          doc.sectionOrder,
          cfg.defaultOrder
        )
          .map((key) => renderSectionByKey(key, doc, cfg))
          .join('')}</div>`;

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <title>${escapeHtml(doc.personalInfo.fullName)} - Resume</title>
  <link rel="preconnect" href="https://fonts.googleapis.com" />
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin />
  <link href="https://fonts.googleapis.com/css2?family=Inter:wght@300;400;500;600;700;800;900&display=swap" rel="stylesheet" />
  <style>${buildStyles(cfg)}</style>
</head>
<body>
  ${bodyHtml}
</body>
</html>`;
}

module.exports = {
  renderResumeHtml,
  normalizeResumeDocument,
  escapeHtml,
  sanitizeUrl,
};

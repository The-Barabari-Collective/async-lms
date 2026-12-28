// resumeHtmlHelpers.js — Escaping, URL sanitization, schema normalization,
// and shared HTML components matching frontend ResumeCommon.tsx & resumeUtils.ts.
'use strict';

const fs = require('fs');
const path = require('path');

let cachedLogoDataUri = null;

function getLogoDataUri() {
  if (cachedLogoDataUri !== null) return cachedLogoDataUri;
  const candidates = [
    path.join(__dirname, 'logo.png'),
    path.resolve(__dirname, '../../../frontend/src/assets/logo.png'),
  ];
  for (const filePath of candidates) {
    try {
      if (fs.existsSync(filePath)) {
        const b64 = fs.readFileSync(filePath).toString('base64');
        cachedLogoDataUri = `data:image/png;base64,${b64}`;
        return cachedLogoDataUri;
      }
    } catch {}
  }
  cachedLogoDataUri = '';
  return cachedLogoDataUri;
}

function escapeHtml(value) {
  if (value === null || value === undefined) return '';
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function sanitizeUrl(rawUrl, type = 'web') {
  if (!rawUrl || typeof rawUrl !== 'string') return '';
  const trimmed = rawUrl.trim();
  if (!trimmed) return '';

  const lower = trimmed.toLowerCase();
  if (
    lower.startsWith('javascript:') ||
    lower.startsWith('vbscript:') ||
    lower.startsWith('data:') ||
    lower.startsWith('file:') ||
    lower.startsWith('blob:')
  ) {
    return '';
  }

  if (type === 'email') {
    const cleanEmail = trimmed.replace(/^mailto:/i, '').trim();
    if (!cleanEmail || /[\s<>]/.test(cleanEmail) || !cleanEmail.includes('@')) return '';
    return `mailto:${cleanEmail}`;
  }

  if (type === 'whatsapp') {
    if (/[^\d\s()+-]/.test(trimmed)) return '';
    const digits = trimmed.replace(/\D/g, '');
    if (trimmed.startsWith('+') && digits.length >= 7 && digits.length <= 15) {
      return `https://wa.me/${digits}`;
    }
    if (!trimmed.startsWith('+') && digits.length === 10) {
      return `https://wa.me/91${digits}`;
    }
    return '';
  }

  let candidate = trimmed;
  if (!/^https?:\/\//i.test(candidate)) {
    if (/^[a-z0-9+.-]+:/i.test(candidate)) {
      return '';
    }
    candidate = `https://${candidate}`;
  }

  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return '';
    }
    return parsed.href;
  } catch {
    return '';
  }
}

function sanitizeImageUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return '';
  const trimmed = rawUrl.trim();
  if (!trimmed) return '';
  if (/^data:image\/(png|jpe?g|webp|gif);base64,[a-z0-9+/=]+$/i.test(trimmed)) {
    return trimmed;
  }
  return '';
}

function asStringArray(val) {
  if (!Array.isArray(val)) return [];
  return val
    .map((item) => (typeof item === 'string' ? item.trim() : ''))
    .filter(Boolean);
}

/** Merge legacy `databases` into `tools` without rendering a separate Databases line. */
function getDisplayToolSkills(skills) {
  const combined = [...asStringArray(skills?.databases), ...asStringArray(skills?.tools)];
  return Array.from(new Set(combined));
}

function getResolvedSectionOrder(docSectionOrder, defaultOrder) {
  const baseDefault =
    Array.isArray(defaultOrder) && defaultOrder.length > 0
      ? defaultOrder
      : ['summary', 'skills', 'projects', 'education', 'experience', 'events', 'certifications'];

  const resolved =
    Array.isArray(docSectionOrder) && docSectionOrder.length > 0
      ? docSectionOrder.filter((k) => typeof k === 'string')
      : [...baseDefault];

  if (!resolved.includes('events')) {
    const expIdx = resolved.indexOf('experience');
    if (expIdx !== -1) {
      resolved.splice(expIdx + 1, 0, 'events');
    } else {
      resolved.push('events');
    }
  }
  return resolved;
}

const DEFAULT_ROLE_BY_CATEGORY = {
  general: 'Operations Associate | Graduate Trainee',
  tech: 'Software Engineer | Full-Stack Developer',
  data: 'Data Analyst | Business Intelligence',
  design: 'UI/UX & Product Designer',
  sales_marketing: 'Business Development & Growth Associate',
  product_operations: 'Product & Operations Analyst',
  business_finance: 'Financial & Business Analyst',
};

const CORE_LABELS_BY_CATEGORY = {
  general: 'Core Strengths & Abilities',
  tech: 'Programming Languages',
  data: 'Query & Scripting Languages',
  design: 'Design & Prototyping Tools',
  sales_marketing: 'Sales & Revenue Strategy',
  product_operations: 'Product & Process Strategy',
  business_finance: 'Financial & Business Modeling',
};

/**
 * Normalizes modern (`personalInfo`, `templateId`) and legacy flat resume JSONB
 * payloads into one predictable server structure.
 */
function normalizeResumeDocument(rawDoc, fallbackName = '') {
  const doc = rawDoc && typeof rawDoc === 'object' ? rawDoc : {};
  const rawPi = doc.personalInfo && typeof doc.personalInfo === 'object' ? doc.personalInfo : {};

  const rawLinks = Array.isArray(rawPi.links)
    ? rawPi.links
    : Array.isArray(doc.links)
    ? doc.links
    : [];

  const links = rawLinks
    .filter((l) => l && typeof l === 'object')
    .map((l) => ({
      label: String(l.label || 'Link').trim(),
      url: String(l.url || '').trim(),
    }))
    .filter((l) => l.url.length > 0);

  const rawSkills = doc.skills && typeof doc.skills === 'object' ? doc.skills : {};
  const category = String(doc.category || 'general');

  return {
    category,
    targetRole: String(doc.targetRole || '').trim(),
    templateId: String(doc.templateId || doc.template || 'ivy-standard').trim() || 'ivy-standard',
    sectionOrder: Array.isArray(doc.sectionOrder) ? doc.sectionOrder : undefined,
    personalInfo: {
      fullName: String(rawPi.fullName || doc.fullName || fallbackName || 'YOUR NAME').trim(),
      headline: String(rawPi.headline || doc.headline || '').trim(),
      email: String(rawPi.email || doc.email || '').trim(),
      phone: String(rawPi.phone || doc.phone || '').trim(),
      location: String(rawPi.location || doc.location || '').trim(),
      avatarUrl: String(rawPi.avatarUrl || doc.avatarUrl || '').trim(),
      links,
    },
    summary: String(doc.summary || '').trim(),
    skills: {
      languages: asStringArray(rawSkills.languages),
      frameworks: asStringArray(rawSkills.frameworks),
      databases: asStringArray(rawSkills.databases),
      tools: asStringArray(rawSkills.tools),
    },
    projects: Array.isArray(doc.projects) ? doc.projects.filter((p) => p && typeof p === 'object') : [],
    experience: Array.isArray(doc.experience) ? doc.experience.filter((e) => e && typeof e === 'object') : [],
    education: Array.isArray(doc.education) ? doc.education.filter((e) => e && typeof e === 'object') : [],
    events: Array.isArray(doc.events) ? doc.events.filter((e) => e && typeof e === 'object') : [],
    certifications: Array.isArray(doc.certifications)
      ? doc.certifications.filter((c) => c && typeof c === 'object')
      : [],
    defaultRole: DEFAULT_ROLE_BY_CATEGORY[category] || DEFAULT_ROLE_BY_CATEGORY.general,
    coreSkillLabel: CORE_LABELS_BY_CATEGORY[category] || CORE_LABELS_BY_CATEGORY.general,
  };
}

const ICONS = {
  mail: `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect width="20" height="16" x="2" y="4" rx="2"/><path d="m22 7-8.97 5.7a1.94 1.94 0 0 1-2.06 0L2 7"/></svg>`,
  phone: `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72 12.84 12.84 0 0 0 .7 2.81 2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45 12.84 12.84 0 0 0 2.81.7A2 2 0 0 1 22 16.92z"/></svg>`,
  mapPin: `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 10c0 4.993-5.539 10.193-7.399 11.799a1 1 0 0 1-1.202 0C9.539 20.193 4 14.993 4 10a8 8 0 0 1 16 0"/><circle cx="12" cy="10" r="3"/></svg>`,
  linkedin: `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M16 8a6 6 0 0 1 6 6v7h-4v-7a2 2 0 0 0-2-2 2 2 0 0 0-2 2v7h-4v-7a6 6 0 0 1 6-6z"/><rect width="4" height="12" x="2" y="9"/><circle cx="4" cy="4" r="2"/></svg>`,
  github: `<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 22v-4a4.8 4.8 0 0 0-1-3.5c3 0 6-2 6-5.5.08-1.25-.27-2.48-1-3.5.28-1.15.28-2.35 0-3.5 0 0-1 0-3 1.5-2.64-.5-5.36-.5-8 0C6 2 5 2 5 2c-.3 1.15-.3 2.35 0 3.5A5.403 5.403 0 0 0 4 9c0 3.5 3 5.5 6 5.5-.39.49-.68 1.05-.85 1.65-.17.6-.22 1.23-.15 1.85v4"/><path d="M9 18c-4.51 2-5-2-7-2"/></svg>`,
  globe: `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10"/><path d="M12 2a14.5 14.5 0 0 0 0 20 14.5 14.5 0 0 0 0-20"/><path d="M2 12h20"/></svg>`,
  externalLink: `<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 3h6v6"/><path d="M10 14 21 3"/><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/></svg>`,
};

function getOrgBadgeHtml(_variant = 'mercury') {
  // Hidden per request: return empty badge for all templates until re-enabled.
  return '';
  /*
  const logoSrc = getLogoDataUri();
  const imgTag = (cls) =>
    logoSrc ? `<img src="${logoSrc}" alt="Barabari" class="${cls}" />` : '';

  switch (_variant) {
    case 'sidebar-dark':
      return `<div class="org-badge org-sidebar-dark">${imgTag('org-logo-28')}<div><div class="org-title-white">BARABARI</div><div class="org-sub-sky">PLACEMENT VERIFIED</div></div></div>`;
    case 'corporate-center':
      return `<div class="org-badge org-corporate-center">${imgTag('org-logo-20')}<span class="org-mono-slate">BARABARI VERIFIED CANDIDATE</span></div>`;
    case 'executive-seal':
      return `<div class="org-badge org-executive-seal"><span class="org-rule"></span><span class="org-seal-inner">${imgTag('org-logo-20')}<span class="org-seal-text">BARABARI ACCREDITED</span></span><span class="org-rule"></span></div>`;
    case 'compact':
      return `<div class="org-badge org-compact">${imgTag('org-logo-16')}<span class="org-compact-text">BARABARI</span></div>`;
    case 'minimal':
      return `<div class="org-badge org-minimal">${imgTag('org-logo-20')}<span class="org-minimal-text">BARABARI VERIFIED</span></div>`;
    case 'modern-card':
      return `<div class="org-badge org-modern-card">${imgTag('org-logo-24')}<div><div class="org-title-teal">BARABARI</div><div class="org-sub-teal">PLACEMENT TRACK</div></div></div>`;
    case 'editorial':
      return `<div class="org-badge org-editorial">${imgTag('org-logo-20')}<span class="org-editorial-text">BARABARI PORTFOLIO DOSSIER • VERIFIED CANDIDATE</span></div>`;
    case 'fresher-chip':
      return `<div class="org-badge org-fresher-chip">${imgTag('org-logo-16')}<span>Barabari Campus Placement • Verified Fresher</span></div>`;
    case 'mercury':
    default:
      return `<div class="org-badge org-mercury">${imgTag('org-logo-24')}<div><div class="org-title-dark">BARABARI</div><div class="org-sub-indigo">VERIFIED GRADUATE</div></div></div>`;
  }
  */
}

function getAvatarHtml(avatarUrl, fullName, size = 'md', borderColor = '#333d7c') {
  const safeImg = sanitizeImageUrl(avatarUrl);
  const sizePx = size === 'lg' ? 96 : size === 'sm' ? 48 : 80;
  const initials = (fullName || 'CG')
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((p) => p[0].toUpperCase())
    .join('');

  if (safeImg) {
    return `<div class="avatar-circle" style="width:${sizePx}px;height:${sizePx}px;border-color:${escapeHtml(borderColor)};"><img src="${safeImg}" alt="${escapeHtml(fullName || 'Profile')}" /></div>`;
  }

  return `<div class="avatar-circle avatar-initials" style="width:${sizePx}px;height:${sizePx}px;border-color:${escapeHtml(borderColor)};">${escapeHtml(initials || 'CG')}</div>`;
}

function getContactLinksHtml(pi, variant = 'light') {
  const githubLink = pi.links.find(
    (l) => l.label.toLowerCase().includes('github') || l.url.toLowerCase().includes('github')
  );
  const linkedinLink = pi.links.find(
    (l) => l.label.toLowerCase().includes('linkedin') || l.url.toLowerCase().includes('linkedin')
  );
  const customLinks = pi.links.filter(
    (l) => l !== githubLink && l !== linkedinLink && l.url.trim().length > 0
  );

  const items = [];
  const emailHref = sanitizeUrl(pi.email, 'email');
  if (pi.email && emailHref) {
    items.push(
      `<a class="contact-item" href="${escapeHtml(emailHref)}">${ICONS.mail}<span>${escapeHtml(pi.email)}</span></a>`
    );
  }
  const phoneHref = sanitizeUrl(pi.phone, 'whatsapp');
  if (pi.phone) {
    if (phoneHref) {
      items.push(
        `<a class="contact-item" href="${escapeHtml(phoneHref)}">${ICONS.phone}<span>${escapeHtml(pi.phone)}</span></a>`
      );
    } else {
      items.push(`<span class="contact-item">${ICONS.phone}<span>${escapeHtml(pi.phone)}</span></span>`);
    }
  }
  if (pi.location) {
    items.push(
      `<span class="contact-item contact-muted">${ICONS.mapPin}<span>${escapeHtml(pi.location)}</span></span>`
    );
  }
  const liHref = linkedinLink ? sanitizeUrl(linkedinLink.url, 'web') : '';
  if (liHref) {
    items.push(
      `<a class="contact-item contact-linkedin" href="${escapeHtml(liHref)}">${ICONS.linkedin}<span>LinkedIn</span></a>`
    );
  }
  const ghHref = githubLink ? sanitizeUrl(githubLink.url, 'web') : '';
  if (ghHref) {
    items.push(
      `<a class="contact-item contact-github" href="${escapeHtml(ghHref)}">${ICONS.github}<span>GitHub</span></a>`
    );
  }
  for (const link of customLinks) {
    const href = sanitizeUrl(link.url, 'web');
    if (href) {
      items.push(
        `<a class="contact-item" href="${escapeHtml(href)}">${ICONS.globe}<span>${escapeHtml(link.label || 'Portfolio')}</span></a>`
      );
    }
  }

  const centeredClass =
    variant === 'centered'
      ? ' contact-centered'
      : variant === 'compact'
      ? ' contact-right'
      : '';
  return `<div class="contact-links-row${centeredClass}">${items.join('')}</div>`;
}

const ALLOWED_GRADING_SYSTEMS = ['CGPA_10', 'GPA_4', 'PERCENTAGE', 'GRADE'];

function sanitizeGradingSystem(rawSystem) {
  return ALLOWED_GRADING_SYSTEMS.includes(rawSystem) ? rawSystem : undefined;
}

function formatEducationScore(score, gradingSystem) {
  const rawScore = String(score ?? '').trim();
  if (!rawScore) return '';
  const lower = rawScore.toLowerCase();
  if (lower.includes('cgpa') || lower.includes('gpa') || lower.includes('score') || lower.includes('percentage') || lower.includes('grade')) {
    return rawScore;
  }

  const isPlainNumber = /^\d+(?:\.\d+)?$/.test(rawScore);
  const numScore = isPlainNumber ? Number(rawScore) : NaN;
  const isCgpaLike = (isPlainNumber && numScore <= 10) || /^\d+(?:\.\d+)?\s*\/\s*10$/i.test(rawScore);

  let effectiveSystem;
  if (rawScore.includes('%')) {
    effectiveSystem = 'PERCENTAGE';
  } else if (ALLOWED_GRADING_SYSTEMS.includes(gradingSystem)) {
    effectiveSystem = gradingSystem;
  } else if (isPlainNumber && numScore > 10 && numScore <= 100) {
    effectiveSystem = 'PERCENTAGE';
  } else if (isCgpaLike) {
    effectiveSystem = 'CGPA_10';
  }

  if (effectiveSystem === 'PERCENTAGE') {
    return isPlainNumber ? `Percentage: ${rawScore}%` : `Percentage: ${rawScore}`;
  }
  if (effectiveSystem === 'GRADE') return `Grade: ${rawScore}`;
  if (effectiveSystem === 'GPA_4') return `GPA: ${rawScore}`;
  if (effectiveSystem === 'CGPA_10' && isCgpaLike) return `CGPA: ${rawScore}`;
  return `Score: ${rawScore}`;
}

module.exports = {
  ICONS,
  escapeHtml,
  sanitizeUrl,
  sanitizeImageUrl,
  sanitizeGradingSystem,
  formatEducationScore,
  getDisplayToolSkills,
  getResolvedSectionOrder,
  normalizeResumeDocument,
  getOrgBadgeHtml,
  getAvatarHtml,
  getContactLinksHtml,
};

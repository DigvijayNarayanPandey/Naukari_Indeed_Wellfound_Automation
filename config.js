/**
 * Loads all personal data + credentials from .env so nothing sensitive lives in code.
 * Tiny hand-rolled parser — no dependency needed for a flat KEY=value file.
 */
const fs = require('fs');
const path = require('path');

function loadEnv(file) {
  const out = {};
  if (!fs.existsSync(file)) return out;
  for (const line of fs.readFileSync(file, 'utf8').replace(/^﻿/, '').split(/\r?\n/)) {
    if (!line.trim() || line.trim().startsWith('#')) continue;
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (!m) continue;
    let v = m[2];
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    out[m[1]] = v;
  }
  return out;
}

const E = loadEnv(path.join(__dirname, '.env'));
const g = (k, d = '') => (E[k] != null && E[k] !== '' ? E[k] : (process.env[k] || d));

if (!g('NAME') || !g('EMAIL')) {
  console.warn('[config] .env missing or empty — copy .env.example to .env and fill it in.');
}

const resumeContextPath = path.resolve(__dirname, g('RESUME_CONTEXT_FILE', 'resume-context.txt'));
const profileContext = fs.existsSync(resumeContextPath)
  ? fs.readFileSync(resumeContextPath, 'utf8').replace(/^\uFEFF/, '').trim()
  : '';

/** "6 months internship" is 0.5 years, not 6. */
function yearsFrom(t) {
  const y = t.match(/(\d+(?:\.\d+)?)\s*\+?\s*(?:years?|yrs?)/i);
  const m = t.match(/(\d+)\s*(?:months?|weeks?)/i);
  if (!y && !m) return /^\s*\d+(\.\d+)?\s*$/.test(t) ? t.trim() : '';
  const months = m ? Number(m[1]) / (/week/i.test(m[0]) ? 52 / 12 : 1) : 0;
  return String(Math.round(((y ? Number(y[1]) : 0) + months / 12) * 10) / 10);
}

const CV = {
  name: g('NAME'),
  email: g('EMAIL'),
  phone: g('PHONE'),
  location: g('LOCATION'),
  currentRole: g('CURRENT_ROLE'),
  company: g('COMPANY') || (g('CURRENT_ROLE').split(' at ')[1] || '').split(' (')[0],
  education: g('EDUCATION'),
  branch: g('BRANCH'),
  cgpa: g('CGPA'),
  yearsOfExperience: g('YEARS_EXPERIENCE'),
  yearsNumber: yearsFrom(g('YEARS_EXPERIENCE')),
  skills: g('SKILLS'),
  highlights: g('HIGHLIGHTS').split('||').map((s) => s.trim()).filter(Boolean),
  profileContext,
  // application answers
  noticePeriod: g('NOTICE_PERIOD'),
  currentCTC: g('CURRENT_CTC'),                 // bare number for chatbots, e.g. "10"
  expectedCTC: g('EXPECTED_CTC'),               // e.g. "18-25"
  currentSalary: g('CURRENT_CTC') + ' LPA',     // formatted for free-text fields
  expectedSalary: g('EXPECTED_CTC') + ' LPA',
  dob: g('DOB'),
  gender: g('GENDER'),
  workAuth: g('WORK_AUTH', 'Authorized to work in my country of residence.'),
  // links
  github: g('GITHUB_URL'),
  linkedin: g('LINKEDIN_URL'),
  portfolio: g('PORTFOLIO_URL'),
  links: `GitHub: ${g('GITHUB_URL')} | LinkedIn: ${g('LINKEDIN_URL')} | Portfolio: ${g('PORTFOLIO_URL')}`,
  // derived sentences
  remoteOk: 'Yes, I am fully set up for remote work and also open to hybrid/onsite.',
  relocate: `Yes, I am open to relocation. I am currently based in ${g('LOCATION')}.`,
  startDate: /^(?:0\s*days?|immediate(?:ly)?)$/i.test(g('NOTICE_PERIOD'))
    ? 'I can start immediately.'
    : `I can start within ${g('NOTICE_PERIOD')}.`,
};

const CREDS = { email: g('GOOGLE_EMAIL') || g('EMAIL'), password: g('GOOGLE_PASSWORD') };
const geminiKey = g('GEMINI_KEY');
const geminiModel = g('GEMINI_MODEL', 'gemini-3.8-flash');
const groqKey = g('GROQ_KEY');
const groqModel = g('GROQ_MODEL', 'openai/gpt-oss-120b');
const groqFastModel = g('GROQ_FAST_MODEL', 'openai/gpt-oss-20b');
const nvidiaKey = g('NVIDIA_KEY');
const nvidiaModel = g('NVIDIA_MODEL', 'z-ai/glm-5.3-flash');
const minFitScore = Number(g('MIN_FIT_SCORE', '5')) || 5;
const alertWebhookUrl = g('ALERT_WEBHOOK_URL');
const naukriProfileUrl = g('NAUKRI_PROFILE_URL', 'https://www.naukri.com/mnjuser/profile');
// The PDF uploaded to the Naukri profile and attached to external application forms.
// Relative names resolve against the repo folder; an absolute path is used as-is.
const resumePath = path.resolve(__dirname, g('RESUME_FILE', 'resume.pdf'));
const resumeAltPath = g('RESUME_ALT_FILE') ? path.resolve(__dirname, g('RESUME_ALT_FILE')) : '';

module.exports = { CV, CREDS, geminiKey, geminiModel, groqKey, groqModel, groqFastModel, nvidiaKey, nvidiaModel, minFitScore, alertWebhookUrl, naukriProfileUrl, resumePath, resumeAltPath, env: g };

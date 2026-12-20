/**
 * Shared LLM evaluation, smart option-picking, and alert helpers for auto-apply-runner.js.
 * Pure parsing/deterministic helpers are exported so unit tests can verify them offline.
 */
const { execFile } = require('child_process');

/**
 * Parse a JSON object out of an LLM response (tolerates ```json fences or surrounding text).
 * Unknown or malformed results fail closed so live runs do not apply on model errors.
 */
function parseFitScoreJson(rawText, minScore = 5) {
  const s = String(rawText || '').trim();
  const m = s.match(/\{[\s\S]*\}/);
  if (!m) return { apply: false, score: 0, reason: 'invalid-fit-response', dealbreaker: '', review: true };
  try {
    const obj = JSON.parse(m[0]);
    const score = Math.max(1, Math.min(10, Number(obj.score) || minScore));
    const dealbreaker = String(obj.dealbreaker || '').trim();
    const reason = String(obj.reason || '').trim().slice(0, 140);
    const apply = typeof obj.apply === 'boolean'
      ? (obj.apply && !dealbreaker && score >= minScore)
      : (!dealbreaker && score >= minScore);
    return { apply, score, reason: reason || (apply ? 'fit-ok' : 'low-fit'), dealbreaker };
  } catch {
    return { apply: false, score: 0, reason: 'invalid-json-fallback', dealbreaker: '', review: true };
  }
}

/**
 * Deterministic check for obvious dealbreakers in a JD before even calling the LLM.
 * Keeps LLM token budget for nuanced JDs.
 */
function quickDealbreakerCheck(title, jdText) {
  const jd = String(jdText || '').replace(/\s+/g, ' ');
  if (/\b(?:employment|service)\s+bond\b|\bsecurity\s+deposit\b|\bcheque\s+(?:submission|deposit)\b/i.test(jd)) {
    return 'employment bond or deposit required';
  }
  if (/\bph\.?d\.?\s+(?:required|mandatory)\b/i.test(jd)) {
    return 'PhD required';
  }
  const exp = jd.match(/\b(?:minimum|min\.?|at least)\s+(\d+)\s*\+?\s*(?:years?|yrs?)\s+(?:of\s+)?(?:experience|exp)\b/i);
  if (exp && Number(exp[1]) >= 3) {
    return `requires ${exp[1]}+ years experience`;
  }
  return '';
}

/**
 * Score a job description (1-10) for fit against the candidate's real resume context.
 */
async function scoreJobFit({ title = '', company = '', jdText = '', site = '' }, { CV, minFitScore = 5, askLLM }) {
  const deal = quickDealbreakerCheck(title, jdText);
  if (deal) {
    return { apply: false, score: 2, reason: deal, dealbreaker: deal };
  }
  const cleanJd = String(jdText || '').replace(/\s+/g, ' ').trim().slice(0, 2200);
  if (!cleanJd || cleanJd.length < 40 || typeof askLLM !== 'function') {
    return { apply: false, score: 0, reason: 'NEEDS_REVIEW: missing JD or LLM unavailable', dealbreaker: '', review: true };
  }

  const profileSummary = CV.profileContext || `${CV.education}${CV.branch ? ' (' + CV.branch + ')' : ''}; ${CV.yearsOfExperience}; Skills: ${CV.skills}`;
  const prompt = `Evaluate if this candidate should apply to this job on ${site || 'a job board'}.
Reply ONLY with valid JSON: {"apply":true|false,"score":1-10,"reason":"max 15 words","dealbreaker":""}.

Candidate Profile:
${profileSummary}

Job: ${title} at ${company || 'Unknown'}
Job Description:
${cleanJd}

Rules:
- Candidate is a 2026 B.Tech CSE graduate with 6 months full-stack software development internship experience (fresher / 0-2 years target).
- Candidate is open to relocating anywhere in India for in-office or hybrid roles; NEVER reject or penalize a job for being in a different Indian city (e.g., Pune, Delhi, Hyderabad, Mumbai).
- Set apply=false (score <= 4) if: strictly requires 3+ years full-time experience, requires an unrelated primary stack with zero overlap (e.g., .NET/C#, PHP/Laravel, Ruby, Salesforce, SAP, iOS Swift, Embedded C), has an unpaid/bond/deposit requirement, or is a non-software role (sales, support, marketing).
- Set apply=true (score >= ${minFitScore}) for fresher/0-2y/intern/trainee Software, Full Stack, Frontend, Backend, Java, Python, or AI developer roles matching the candidate's stack.`;

  const raw = await askLLM(prompt);
  return parseFitScoreJson(raw, minFitScore);
}

/**
 * Pick the best matching option index (0-based) for a radio/select/chip question,
 * or return -2 if the question is a dealbreaker (e.g., mandatory bond).
 */
async function pickOptionSmart({ question = '', options = [] }, { CV, askLLM }) {
  if (!Array.isArray(options) || !options.length) return -1;
  const q = String(question || '').toLowerCase();
  const norm = (s) => String(s || '').toLowerCase().replace(/&/g, ' and ').replace(/[^a-z0-9+#.\s]/g, ' ').replace(/\s+/g, ' ').trim();
  const normOpts = options.map(norm);
  const findIdx = (re) => options.findIndex((o, i) => re.test(o) || re.test(normOpts[i]));

  // Dealbreaker check: bond / security deposit
  if (/\bbond\b|security deposit|pay.*training|cheque/i.test(q)) {
    const noIdx = findIdx(/^\s*no\b/i);
    if (noIdx >= 0) return noIdx;
    return -2;
  }

  // Branch / Specialization
  if (/branch|stream|speciali[sz]ation|department|discipline|major|field of study|subject/i.test(q) ||
      options.some((t) => /computer science|mechanical|civil|electrical|electronics/i.test(t))) {
    const branchNorm = norm(CV.branch || 'Computer Science and Engineering');
    let idx = normOpts.findIndex((o) => branchNorm && (o === branchNorm || o.includes(branchNorm)));
    if (idx >= 0) return idx;
    idx = findIdx(/\bcomputer\s+science(?:\s+and\s+engineering|\s*&\s*engineering)?\b|\bcse\b/i);
    if (idx >= 0) return idx;
  }

  // Degree
  if (/degree|qualification|education|course|graduation/i.test(q) && /\bb\.?\s*tech\b|\bbtech\b/i.test(CV.education || '')) {
    const idx = findIdx(/\bb\.?\s*tech\b|\bb\.?\s*e\b|bachelor\s+of\s+(?:technology|engineering)/i);
    if (idx >= 0) return idx;
  }

  // Notice period
  if (/notice|join|start|available|how soon/i.test(q)) {
    const days = (String(CV.noticePeriod || '').match(/\d+/) || [])[0];
    if (days === '0' || /immediate/i.test(CV.noticePeriod || '')) {
      const idx = findIdx(/\bimmediate\b|\b0\s*days?\b|less than 15|\b0\s*-\s*15\b|15 days or less|serving notice/i);
      if (idx >= 0) return idx;
    } else if (days) {
      const idx = findIdx(new RegExp(`\\b${days}\\b`, 'i'));
      if (idx >= 0) return idx;
    }
  }

  // Gender
  if (/gender|\bsex\b/i.test(q) && CV.gender) {
    const g = CV.gender.trim().toLowerCase();
    if (g === 'female') {
      const idx = findIdx(/\bfemale\b/i);
      if (idx >= 0) return idx;
    } else if (g === 'male') {
      const idx = options.findIndex((o) => /\bmale\b/i.test(o) && !/female/i.test(o));
      if (idx >= 0) return idx;
    }
  }

  // LLM tie-breaker for nuanced questions (e.g. years in a specific tool, proficiency, yes/no skills)
  if (typeof askLLM === 'function') {
    const prompt = `Pick the single best option (by 1-based number) for this job application question based ONLY on the candidate's real profile. If the question asks for a dealbreaker/skill the candidate lacks, pick the honest option (e.g., "No" or "0-1"). Reply ONLY with the number (1-${options.length}), nothing else.

Candidate:
${CV.profileContext || `${CV.education}; ${CV.yearsOfExperience}; Skills: ${CV.skills}`}

Question: ${question}
Options:
${options.map((t, i) => `${i + 1}. ${t}`).join('\n')}`;
    const raw = await askLLM(prompt);
    const numMatch = String(raw || '').match(/\b(\d+)\b/);
    if (numMatch) {
      const idx = Number(numMatch[1]) - 1;
      if (idx >= 0 && idx < options.length) return idx;
    }
  }

  // Never blindly guess "Yes" on unknown/sensitive questions — return -1 so caller skips or requests review.
  return -1;
}

/**
 * Send a non-blocking alert to an optional webhook (Discord/Slack) or Windows notification.
 */
async function notifyAlert(title, message, { webhookUrl = '', desktop = false } = {}) {
  const full = `${title}: ${message}`;
  if (webhookUrl) {
    try {
      await fetch(webhookUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: `**${title}**\n${message}`, text: full }),
      });
    } catch { /* never fail a run on alert error */ }
  }
  if (desktop && process.platform === 'win32') {
    const esc = (s) => "'" + String(s || '').replace(/'/g, "''") + "'";
    const ps = `Add-Type -AssemblyName System.Windows.Forms; $n=New-Object System.Windows.Forms.NotifyIcon; $n.Icon=[System.Drawing.SystemIcons]::Information; $n.Visible=$true; $n.ShowBalloonTip(5000,${esc(title)},${esc(message)},[System.Windows.Forms.ToolTipIcon]::Info); Start-Sleep -Milliseconds 1500; $n.Dispose()`;
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { windowsHide: true, timeout: 8000 }, () => {});
  }
}

module.exports = {
  parseFitScoreJson,
  quickDealbreakerCheck,
  scoreJobFit,
  pickOptionSmart,
  notifyAlert,
};

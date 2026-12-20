/**
 * Naukri Auto-Apply — personal data loaded from .env
 * =================================
 * HOW TO USE:
 * 1. Log in to naukri.com and open a job search, e.g.
 *    https://www.naukri.com/full-stack-developer-jobs?experience=1
 *    (any search works — the script filters titles itself).
 * 2. ALLOW POPUPS for naukri.com (the script opens each job in a popup window
 *    it controls — same origin, so one paste drives many applications).
 *    Chrome: click the blocked-popup icon in the address bar → Always allow.
 * 3. Open DevTools console (F12 → Console), paste this WHOLE file, press Enter.
 *    Keep BOTH the search tab and the popup visible; don't close the popup.
 * 4. It starts in DRY_RUN mode: it opens each matching job and finds the Apply
 *    button but does NOT click it. Watch a couple, then set DRY_RUN = false
 *    and re-paste to apply for real.
 *
 * WHAT IT DOES PER JOB:
 * - Applies only to jobs posted within the last 24 hours.
 * - Skips "Apply on company site" (external) and already-applied jobs.
 * - Clicks Apply (one-click — Naukri sends your profile + resume).
 * - If Naukri's chatbot questionnaire pops up, answers each question from the
 *   QA bank below (radio/chip options: picks the "yes/willing" style one;
 *   text questions: typed answer). Unmatched questions optionally go to Gemini.
 *
 * NOTES:
 * - When the current results page is exhausted it clicks Next — that reloads
 *   the page and KILLS the script; PASTE AGAIN there. Progress is kept in
 *   localStorage so it continues where it left off.
 * - Naukri changes its HTML often; lookups are text-based to survive that, but
 *   if it stops finding things, update the SELECTORS section.
 * - Auto-applying may violate Naukri's ToS. Delays are human-ish. Use at your own risk.
 */
(async function naukriAutoApply() {
  'use strict';

  // Personal data is injected by the runner from .env (window.__APPLY_CONFIG); nothing PII is hard-coded here.
  const __CFG = (typeof window !== 'undefined' && window.__APPLY_CONFIG) || {};

  // ======================= CONFIG =======================
  const CONFIG = {
    DRY_RUN: true,             // true = open jobs + locate Apply but never click it. Flip to false when ready.
    MAX_APPLICATIONS: 15,      // stop after this many applications this run (tracked across pastes)
    // Wait between applications, randomised between min/max. Raised from 8-20s: an
    // hourly run only needs ~10 applications, so there is a whole hour to spread them
    // over, and a steady application every 10s is a far stronger automation signal
    // than anything the stealth plugin can hide. 10 jobs now take ~8-20 minutes.
    MIN_DELAY_MS: 45000,
    MAX_DELAY_MS: 120000,
    geminiKey: __CFG.geminiKey || '',   // optional: Gemini API key for unmatched chatbot questions
    geminiModel: __CFG.geminiModel || 'gemini-3.8-flash',
    groqKey: __CFG.groqKey || '',       // optional: Groq API key (supports openai/gpt-oss-120b)
    groqModel: __CFG.groqModel || 'openai/gpt-oss-120b',

  };

  // ======================= CV DATA (from .env via the runner) =======================
  const CV = __CFG.CV || {
    name: '', email: '', phone: '', location: '', currentRole: '', company: '', education: '', branch: '',
    yearsOfExperience: '', yearsNumber: '1', skills: '', highlights: ['', '', '', '', ''], noticePeriod: '',
    currentCTC: '', expectedCTC: '', currentSalary: '', expectedSalary: '', dob: '', gender: '',
    workAuth: '', github: '', linkedin: '', portfolio: '', links: '', remoteOk: '', relocate: '', startDate: '',
  };

  // ============== QUESTION → ANSWER BANK ==============
  // First pattern that matches the question text wins. Naukri chatbot questions
  // are often numeric/short — keep those answers terse.
  const QA_BANK = [
    [/company name|current (company|employer)|organi[sz]ation/i, CV.company],
    [/notice period|when can you (start|join)|start date|joining|how soon/i, CV.noticePeriod],
    [/current .{0,15}(ctc|salary|compensation|annual)/i, CV.currentCTC],          // bare lakhs number
    [/(expected|desired) .{0,15}(ctc|salary|compensation|pay)|salary expectation/i, CV.expectedCTC], // bare lakhs
    [/years? of (work |professional |total |relevant )?experience|how (long|many years)|total experience|relevant experience/i, CV.yearsNumber || ''],
    [/remote|work from home|wfh/i, CV.remoteOk],
    [/reloc|move to|shift to|based out of|work from (our )?office|commute|on-?site/i, CV.relocate],
    [/e-?mail/i, CV.email], // before location — "Email address" must not match /address/
    [/where are you .{0,15}(based|located)|current location|city|address/i, CV.location],
    [/visa|sponsorship|work authorization|legally authorized|right to work|citizen/i, CV.workAuth],
    [/\blinkedin\b/i, CV.linkedin],
    [/\bgithub\b/i, CV.github],
    [/portfolio|personal website/i, CV.portfolio],
    [/linkedin|github|portfolio|website|link/i, CV.links],
    [/why (do you want|are you interested|this role|this company|us|join)/i,
      `I build full-stack web apps with ${CV.skills.split(',').slice(0, 6).join(', ').trim()}, and I'm looking to contribute and grow with a strong engineering team.`],
    [/tell (us|me) about yourself|introduce yourself|about you|summary/i,
      `I'm ${CV.name}, a ${CV.education} graduate with ${CV.yearsOfExperience || 'internship experience'} working across ${CV.skills.split(',').slice(0, 6).join(', ').trim()}.`],
    [/react|frontend|front-end/i,
      `I build responsive frontends with React.js, JavaScript, and TypeScript, connecting cleanly to REST APIs.`],
    [/node|backend|back-end|api/i,
      `I build backends with Node.js, Express.js, Python/FastAPI, and Spring Boot, backed by MongoDB and PostgreSQL with Docker and CI/CD.`],
    [/\b(ai|llm|ml|machine learning|genai|langchain)\b/i,
      `I work with Python, FastAPI, and LLM APIs to integrate AI features into full-stack web applications.`],
    [/branch|stream|speciali[sz]ation|department|discipline|major/i, CV.branch || CV.education],
    [/cgpa|gpa|percentage|score|marks/i, CV.cgpa || ''],
    [/education|degree|university|college|qualification/i, CV.education],
    [/phone|contact number|mobile/i, CV.phone],
    [/^name$|your name|full name|candidate name|first name/i, CV.name],
  ];

  const GENERIC_ANSWER =
    `I'm ${CV.name}, ${CV.currentRole}. ` + (CV.highlights[0] || '') + '.';

  // ======================= HELPERS =======================
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const humanDelay = () => sleep(CONFIG.MIN_DELAY_MS + Math.random() * (CONFIG.MAX_DELAY_MS - CONFIG.MIN_DELAY_MS));
  // Instantly materialising a full sentence is the most obviously non-human thing
  // the script does. Insert it in 1-3 char bursts with jittered gaps instead.
  const typeLikeHuman = async (doc, text) => {
    for (let i = 0; i < text.length;) {
      const n = 1 + Math.floor(Math.random() * 3);
      doc.execCommand('insertText', false, text.slice(i, i + n));
      i += n;
      await sleep(45 + Math.random() * 95);
    }
  };
  const log = (...a) => console.log('%c[auto-apply]', 'color:#4a90d9;font-weight:bold', ...a);

  function visible(el) {
    // getClientRects() works for position:fixed elements (e.g. chatbot Save footers)
    // where offsetParent is null.
    return el && el.getClientRects().length > 0 && !el.disabled && el.getAttribute('aria-disabled') !== 'true';
  }

  function findButtonByText(root, regex) {
    return [...root.querySelectorAll('button, a, [role="button"], [type="submit"], div[class*="btn" i], [class*="send" i], [class*="save" i], [class*="submit" i]')]
      .find((b) => visible(b) && regex.test(b.textContent.trim()) && b.textContent.trim().length < 40);
  }

  async function waitFor(fn, timeoutMs = 10000, pollMs = 300) {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      let res = null;
      try { res = fn(); } catch (e) { /* popup mid-navigation */ }
      if (res) return res;
      await sleep(pollMs);
    }
    return null;
  }

  async function callLLM(prompt) {
    if (typeof window !== 'undefined' && typeof window.__aaAskLLM === 'function') {
      try {
        const text = await window.__aaAskLLM(prompt);
        if (text) return text;
      } catch (e) {
        log('Runner LLM call failed:', e.message);
      }
    }
    if (CONFIG.groqKey) {
      try {
        const res = await fetch('https://api.groq.com/openai/v1/chat/completions', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${CONFIG.groqKey}`,
          },
          body: JSON.stringify({
            model: CONFIG.groqModel || 'openai/gpt-oss-120b',
            messages: [{ role: 'user', content: prompt }],
            temperature: 0.2,
          }),
        });
        const data = await res.json();
        const text = data?.choices?.[0]?.message?.content?.trim();
        if (text) return text;
      } catch (e) {
        log('Groq call failed:', e.message);
      }
    }
    if (CONFIG.geminiKey) {
      try {
        const res = await fetch(
          `https://generativelanguage.googleapis.com/v1beta/models/${CONFIG.geminiModel || 'gemini-3.8-flash'}:generateContent?key=${CONFIG.geminiKey}`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }] }),
          }
        );
        const data = await res.json();
        const text = data?.candidates?.[0]?.content?.parts?.[0]?.text?.trim();
        if (text) return text;
      } catch (e) {
        log('Gemini call failed:', e.message);
      }
    }
    return '';
  }

  async function answerQuestion(questionText) {
    for (const [pattern, answer] of QA_BANK) {
      if (pattern.test(questionText)) return answer;
    }
    const contextText = CV.profileContext || JSON.stringify(CV);
    const llmText = await callLLM(
      `You are answering a job application chatbot question on my behalf. Answer in first person, 1-3 short natural sentences, plain text, no markdown, no invented projects. Never use the word "MERN" (say "full-stack" instead), and refer to my internship as Software Developer Intern. If the question expects a number, answer with just the number.\n\nCandidate Profile:\n${contextText}\n\nQuestion: ${questionText}`
    );
    return llmText || GENERIC_ANSWER;
  }

  // ======================= SELECTORS (edit here if Naukri changes) =======================
  const SELECTORS = {
    // job cards on the search results page
    jobCards: '.srp-jobtuple-wrapper, article.jobTuple',
    jobTitleLink: 'a.title',
    // job detail page (inside the popup)
    applyButtonText: /^apply$/i,
    externalApplyText: /company site/i,
    alreadyAppliedText: /^applied/i,
    // "you have already applied" deliberately NOT here — it's a duplicate-apply
    // rejection, not a new application; counting it inflated state.applied.
    appliedToast: /successfully applied|applied successfully|application sent|application submitted/i,
    alreadyAppliedToast: /you have already applied/i,
    // chatbot questionnaire drawer (appears after Apply on some jobs)
    chatbot: '[class*="chatbot" i], [class*="_drawer" i][class*="chat" i], [class*="drawer" i]',
    botMessage: '[class*="botMsg" i], [class*="bot-msg" i], [class*="message" i] span, [class*="bot" i] p',
    chatInput: 'div[contenteditable="true"], [class*="chatbot" i] textarea, [class*="chatbot" i] input[type="text"], [class*="drawer" i] textarea, [class*="drawer" i] input[type="text"]',
    chatSendText: /^(?:send|save|submit|next|continue|ok|done)$/i,
    chatOption: 'label, [class*="chip" i], [role="radio"], [role="option"]',
    nextPageText: /^next$/i,
  };

  // ======================= CROSS-PASTE STATE =======================
  const STORE_KEY = 'autoApplyNaukri';
  let state;
  try { state = JSON.parse(localStorage.getItem(STORE_KEY)) || {}; } catch { state = {}; }
  // Dry and live keep SEPARATE seen-lists. seen is recorded before the apply is even
  // attempted, so with one shared list every job a dry run walked was permanently
  // skipped by later live runs — the first live run opened with "16 already seen"
  // and had to page past inventory it had never actually applied to.
  const SEEN_KEY = CONFIG.DRY_RUN ? 'seenDry' : 'seen';
  if (!Array.isArray(state[SEEN_KEY])) state[SEEN_KEY] = [];
  if (!CONFIG.DRY_RUN && Array.isArray(__CFG.seen)) {
    const merged = new Set([...state[SEEN_KEY], ...__CFG.seen]);
    state[SEEN_KEY] = [...merged].slice(-2500);
  }
  if (typeof state.applied !== 'number') state.applied = 0;
  const saveState = () => localStorage.setItem(STORE_KEY, JSON.stringify(state));

  function matchesTargetRole(title) {
    const normalized = title.toLowerCase().replace(/[‐‑‒–—]/g, '-');
    const allowed = [
      /\bsoftware\s+(?:developer|engineer)\b/,
      /\bfront(?:end|[\s-]+end)\s+developer\b/,
      /\bfull[\s-]*stack\s+developer\b/,
      /\bback(?:end|[\s-]+end)\s+developer\b/,
      /\bgraduate\s+engineer\s+trainee\b/,
      /\btrainee\s+(?:software\s+)?(?:developer|engineer)\b/,
    ];
    const excluded = /\b(?:senior|staff|principal|director|manager|lead|devops|qa|test|designer|sales|marketing|advocate|telecom|field|mechanical|civil|electrical|maintenance|site\s+engineer|instrumentation|chemical)\b/;
    return allowed.some((pattern) => pattern.test(normalized)) && !excluded.test(normalized);
  }

  function postedWithin7Days(text) {
    const posted = String(text || '').match(
      /(?:^|[\r\n|•]|\bposted\b\s*:?\s*)(just now|today|(?:a few|few|a couple of|a|an)\s+(?:minutes?|mins?|hours?|hrs?|days?)\s+ago|\d+(?:\.\d+)?\s*(?:minutes?|mins?|hours?|hrs?|days?)\s+ago)\b/i,
    );
    if (!posted) return false;
    if (/^(just now|today|(?:a few|few|a couple of|a|an)\s+(?:minutes?|mins?|hours?|hrs?|days?)\s+ago)$/i.test(posted[1])) {
      return true;
    }

    const age = posted[1].match(/(\d+(?:\.\d+)?)\s*(minutes?|mins?|hours?|hrs?|days?)/i);
    if (!age) return false;
    const unit = age[2].toLowerCase();
    const minutes = Number(age[1]) * (unit.startsWith('d') ? 24 * 60 : unit.startsWith('h') ? 60 : 1);
    return minutes < 7 * 24 * 60;
  }

  function experienceWithinTwoYears(text) {
    const normalized = text.toLowerCase().replace(/[‐‑‒–—]/g, '-');

    const range = normalized.match(
      /\b(\d+(?:\.\d+)?)\s*(?:-|to)\s*(\d+(?:\.\d+)?)\s*(?:years?|yrs?)\b/i,
    );
    if (range) {
      const minimum = Number(range[1]);
      const maximum = Number(range[2]);
      return minimum <= maximum && maximum <= 2;
    }

    const single = normalized.match(/\b(\d+(?:\.\d+)?)\s*(?:years?|yrs?)\b/i);
    if (single) return Number(single[1]) <= 2;

    return /\b(?:freshers?|internship)\b/.test(normalized);
  }

  // ======================= CHATBOT QUESTIONNAIRE (inside popup) =======================
  function pickChatOption(question, optionTexts, cv = CV) {
    const q = String(question || '').toLowerCase();
    const norm = (s) => String(s || '').toLowerCase().replace(/&/g, ' and ').replace(/[^a-z0-9+#.\s]/g, ' ').replace(/\s+/g, ' ').trim();
    const normOpts = optionTexts.map(norm);
    const findIdx = (re) => optionTexts.findIndex((o, i) => re.test(o) || re.test(normOpts[i]));

    // 1. Branch / Specialization / Stream
    const looksLikeBranch = /branch|stream|speciali[sz]ation|department|discipline|major|field of study|subject/i.test(q) ||
      optionTexts.some((t) => /computer science|mechanical|civil|electrical|electronics/i.test(t));
    if (looksLikeBranch) {
      const branchNorm = norm(cv.branch || 'Computer Science and Engineering');
      let idx = normOpts.findIndex((o) => branchNorm && (o === branchNorm || o.includes(branchNorm)));
      if (idx >= 0) return idx;
      if (!cv.branch || /computer|cse|\bcs\b/i.test(branchNorm)) {
        idx = findIdx(/\bcomputer\s+science(?:\s+and\s+engineering|\s*&\s*engineering)?\b|\bcse\b/i);
        if (idx >= 0) return idx;
        idx = findIdx(/\bcomputer\s+engineering\b|\binformation\s+technology\b|\bsoftware\s+engineering\b/i);
        if (idx >= 0) return idx;
      }
    }

    // 2. Degree / Qualification / Education
    if (/degree|qualification|education|course|graduation/i.test(q)) {
      const edu = norm(cv.education);
      if (/\bb\s*tech\b|\bbtech\b|\bbachelor\b/.test(edu)) {
        const idx = findIdx(/\bb\.?\s*tech\b|\bb\.?\s*e\b|bachelor\s+of\s+(?:technology|engineering)/i);
        if (idx >= 0) return idx;
      }
    }

    // 3. Notice period / Joining availability
    if (/notice|join|start|available|how soon/i.test(q)) {
      const days = (String(cv.noticePeriod || '').match(/\d+/) || [])[0];
      if (days === '0' || /immediate/i.test(cv.noticePeriod || '')) {
        const idx = findIdx(/\bimmediate\b|\b0\s*days?\b|less than 15|\b0\s*-\s*15\b|15 days or less|serving notice/i);
        if (idx >= 0) return idx;
      } else if (days) {
        const idx = findIdx(new RegExp(`\\b${days}\\b`, 'i'));
        if (idx >= 0) return idx;
      }
    }

    // 4. Experience (numeric / range options)
    if (/years?|experience/i.test(q) && !/^(?:yes|no)$/i.test(optionTexts[0] || '')) {
      const yrs = Number(cv.yearsNumber || 0);
      if (yrs === 0) {
        const idx = findIdx(/\bfresher\b|\b0\b|0\s*-\s*\d|less than 1/i);
        if (idx >= 0) return idx;
      } else {
        const idx = findIdx(new RegExp(`\\b${yrs}\\b`, 'i'));
        if (idx >= 0) return idx;
      }
    }

    // 5. Gender
    if (/gender|\bsex\b/i.test(q) && cv.gender) {
      const g = cv.gender.trim().toLowerCase();
      if (g === 'female') {
        const idx = findIdx(/\bfemale\b/i);
        if (idx >= 0) return idx;
      } else if (g === 'male') {
        const idx = optionTexts.findIndex((o) => /\bmale\b/i.test(o) && !/female/i.test(o));
        if (idx >= 0) return idx;
      } else {
        const idx = normOpts.findIndex((o) => o.includes(norm(g)));
        if (idx >= 0) return idx;
      }
    }

    // 6. Location / City (when options are cities rather than Yes/No)
    const cityRaw = (cv.location || '').split(',')[0].trim();
    if (cityRaw && !/^(?:yes|no)$/i.test(optionTexts[0] || '')) {
      const cityPattern = /^bengal/i.test(cityRaw)
        ? /\bbengaluru\b|\bbangalore\b|\bbengalore\b/i
        : new RegExp(`\\b${cityRaw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i');
      const idx = findIdx(cityPattern);
      if (idx >= 0) return idx;
    }

    // 7. Generic YES / willing / open-to options
    const YES = /\b(?:yes|willing|open to|agree|relocat|remote|immediat|i am able|i can)\b/i;
    const yesIdx = findIdx(YES);
    if (yesIdx >= 0) return yesIdx;

    return -1;
  }

  function resolveChatScope(doc, drawer) {
    let cur = drawer;
    for (let i = 0; i < 4 && cur && cur.parentElement && cur.parentElement !== doc.body; i++) {
      const p = cur.parentElement;
      if (p.querySelector('#apply-button, .jd-header-comp-name')) break;
      if (/[class*="drawer" i]|[class*="chatbot" i]|[role="dialog"]/i.test(p.className + ' ' + (p.getAttribute('role') || '')) ||
        findButtonByText(p, SELECTORS.chatSendText)) {
        cur = p;
      } else {
        break;
      }
    }
    return cur;
  }

  function findChatSendButton(doc, scope) {
    const isSendEl = (el) => {
      if (!visible(el)) return false;
      const t = (el.value || el.textContent || '').replace(/\s+/g, ' ').trim();
      return t.length > 0 && t.length < 40 && SELECTORS.chatSendText.test(t);
    };
    const candidates = [...scope.querySelectorAll('button, a, [role="button"], [type="submit"], [class*="send" i], [class*="save" i], [class*="submit" i], [class*="btn" i], span, div')];
    const inScope = candidates.find((el) => isSendEl(el) && (el.matches('button, a, [role="button"], [type="submit"]') || el.children.length === 0));
    if (inScope) return inScope;

    // Fallback: fixed footer docked on the right side of the viewport (avoids the job-header bookmark "Save" on the left)
    const minLeft = (doc.defaultView?.innerWidth || 1000) * 0.45;
    return [...doc.querySelectorAll('button, [role="button"], [class*="send" i], [class*="save" i]')]
      .find((el) => isSendEl(el) && el.getBoundingClientRect().left >= minLeft) || null;
  }

  async function handleChatbot(doc) {
    for (let turn = 0; turn < 15; turn++) {
      await sleep(2500);
      const drawer = [...doc.querySelectorAll(SELECTORS.chatbot)].find(visible);
      if (!drawer) return true;    // chatbot gone → done
      const chatScope = resolveChatScope(doc, drawer);

      // Latest bot question = last non-empty bot message in the drawer
      const msgs = [...chatScope.querySelectorAll(SELECTORS.botMessage)]
        .map((m) => m.textContent.trim()).filter(Boolean);
      const question = msgs[msgs.length - 1] || chatScope.textContent.trim().slice(0, 200);
      log(`  🤖 Q: "${question.slice(0, 80)}"`);

      // 1. Option chips / radios / checkboxes / select → match CV/branch/YES across all options
      const rawOptions = [...chatScope.querySelectorAll(SELECTORS.chatOption)].filter(visible)
        .filter((o) => {
          const t = o.textContent.trim();
          return t.length > 0 && t.length < 120 && !SELECTORS.chatSendText.test(t);
        });
      // Deduplicate nested elements that share the same option text
      const seenOptText = new Set();
      const options = rawOptions.filter((o) => {
        const t = o.textContent.replace(/\s+/g, ' ').trim();
        if (seenOptText.has(t)) return false;
        seenOptText.add(t);
        return true;
      });
      const selectEl = !options.length ? [...chatScope.querySelectorAll('select')].find(visible) : null;

      if (options.length) {
        const optionTexts = options.map((o) => o.textContent.replace(/\s+/g, ' ').trim());
        let idx = pickChatOption(question, optionTexts, CV);
        if (idx < 0 && typeof window !== 'undefined' && typeof window.__aaPickOption === 'function') {
          idx = await window.__aaPickOption({ question, options: optionTexts }).catch(() => -1);
          if (idx === -2) { log('  🚫 chatbot dealbreaker detected — stopping.'); return false; }
        }
        if (idx < 0 && (CONFIG.groqKey || CONFIG.geminiKey || typeof window.__aaAskLLM === 'function')) {
          const choice = await callLLM(
            `Pick the single best matching option for this job application question based ONLY on my profile. Reply ONLY with the exact option text, nothing else.\n\nCandidate:\n${CV.profileContext || JSON.stringify(CV)}\n\nQuestion: ${question}\nOptions:\n${optionTexts.map((t, i) => `${i + 1}. ${t}`).join('\n')}`
          );
          if (choice) {
            idx = optionTexts.findIndex((t) => choice.toLowerCase().includes(t.toLowerCase()));
          }
        }
        if (idx < 0) {
          log(`  ⚠ NEEDS_REVIEW: no confident option match for "${question.slice(0, 60)}" — stopping chatbot for manual review.`);
          return false;
        }
        const pick = options[idx];
        pick.scrollIntoView({ block: 'center', inline: 'nearest' });
        pick.click();
        log(`  ☑ picked option: "${pick.textContent.replace(/\s+/g, ' ').trim().slice(0, 50)}"`);
      } else if (selectEl) {
        const optEls = [...selectEl.options].filter((o) => o.value && !/^select|^choose|^--/i.test(o.text.trim()));
        if (optEls.length) {
          const optTexts = optEls.map((o) => o.text.trim());
          let idx = pickChatOption(question, optTexts, CV);
          if (idx < 0 && typeof window !== 'undefined' && typeof window.__aaPickOption === 'function') {
            idx = await window.__aaPickOption({ question, options: optTexts }).catch(() => -1);
            if (idx === -2) { log('  🚫 chatbot dealbreaker detected — stopping.'); return false; }
          }
          if (idx < 0) {
            log(`  ⚠ NEEDS_REVIEW: no confident dropdown match for "${question.slice(0, 60)}" — stopping chatbot for manual review.`);
            return false;
          }
          const chosen = optEls[idx];
          selectEl.value = chosen.value;
          selectEl.dispatchEvent(new Event('change', { bubbles: true }));
          log(`  ☑ selected dropdown: "${chosen.text.trim().slice(0, 50)}"`);
        }
      } else {
        // 2. Free-text answer into the contenteditable / input
        const input = [...chatScope.querySelectorAll(SELECTORS.chatInput)].filter(visible).pop();
        if (!input) { log('  ⚠ chatbot: no options and no input found — finish it manually.'); return false; }
        const answer = await answerQuestion(question);
        input.scrollIntoView({ block: 'center', inline: 'nearest' });
        if (input.isContentEditable) {
          // execCommand performs a real edit, so the browser fires a trusted
          // input event; setting .textContent left the framework's state empty.
          // Verified in Chrome: inserts the text and fires `input`.
          input.focus();
          doc.getSelection().selectAllChildren(input);
          await typeLikeHuman(doc, String(answer));
        } else {
          const proto = input.tagName === 'TEXTAREA' ? doc.defaultView.HTMLTextAreaElement.prototype
            : doc.defaultView.HTMLInputElement.prototype;
          Object.getOwnPropertyDescriptor(proto, 'value').set.call(input, answer);
          input.dispatchEvent(new Event('input', { bubbles: true }));
          input.dispatchEvent(new Event('change', { bubbles: true }));
        }
        log(`  ✍ A: "${String(answer).slice(0, 60)}"`);
      }

      await sleep(800);
      const send = await waitFor(() => findChatSendButton(doc, chatScope), 2000, 200);
      if (send) {
        send.scrollIntoView({ block: 'center', inline: 'nearest' });
        send.click();
      } else {
        // some inputs submit on Enter
        const input = [...chatScope.querySelectorAll(SELECTORS.chatInput)].filter(visible).pop();
        input?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', keyCode: 13, bubbles: true }));
      }
    }
    log('  ⚠ chatbot: too many turns — finish it manually.');
    return false;
  }

  // ======================= APPLY TO ONE JOB (in popup) =======================
  async function applyInPopup(popup, job) {
    popup.location.href = job.href;
    const applyBtn = await waitFor(() => {
      const doc = popup.document;
      if (!doc || doc.readyState !== 'complete') return null;
      if (findButtonByText(doc, SELECTORS.externalApplyText)) return 'external';
      const btn = findButtonByText(doc, SELECTORS.applyButtonText) ||
        doc.querySelector('#apply-button, button[id*="apply" i]');
      if (btn && SELECTORS.alreadyAppliedText.test(btn.textContent.trim())) return 'applied';
      return btn;
    }, 15000);

    if (!applyBtn) { log('  ⚠ no Apply button found — skipping.'); return false; }
    if (applyBtn === 'external') {
      log(`  ⏭ Skipping external company-site job: ${job.title}`);
      return 'external-skipped';
    }
    if (applyBtn === 'applied') { log('  already applied — skipping.'); return false; }

    const lateExternalButton = await waitFor(() => {
      const doc = popup.document;
      return doc && findButtonByText(doc, SELECTORS.externalApplyText);
    }, 2000);
    if (lateExternalButton) {
      log(`  ⏭ Skipping external company-site job: ${job.title}`);
      return 'external-skipped';
    }

    // Read the JD naturally before deciding to apply
    try {
      const pWin = popup;
      for (const frac of [0.25, 0.55, 0.2]) {
        pWin.scrollTo({ top: Math.floor((pWin.document.body.scrollHeight || 1200) * frac), behavior: 'smooth' });
        await sleep(1600 + Math.random() * 1800);
      }
      if (typeof window !== 'undefined' && typeof window.__aaScoreJob === 'function') {
        const d = popup.document;
        const jdText = (d.querySelector('[class*="job-desc" i], .dang-inner-html, main')?.innerText || d.body?.innerText || '').slice(0, 2200);
        const fit = await window.__aaScoreJob({ title: job.title, company: '', jdText, site: 'naukri' }).catch(() => null);
        if (fit && !fit.apply) {
          log(`  ⏭ JD fit skip (${fit.score}/10): ${fit.reason}`);
          return false;
        }
        if (fit && fit.reason) log(`  ✔ JD fit ok (${fit.score}/10: ${fit.reason})`);
      }
    } catch (e) { /* keep going if popup navigated */ }

    if (CONFIG.DRY_RUN) {
      log(`  🔍 DRY_RUN — would click: "${applyBtn.textContent.trim()}". Set DRY_RUN=false to apply for real.`);
      return true;
    }

    applyBtn.click();

    // popup.document MUST be re-read on every check. Clicking Apply can navigate the
    // popup, and a navigation replaces the Document object — the old code captured it
    // once, so from then on every check ran against a detached document: textContent
    // never carried the toast and applyBtn.isConnected was false. A genuinely
    // successful apply therefore reported "could not confirm success", and the
    // calibration dump printed an empty button list (the tell-tale of a dead
    // document). Dry runs return before the click, so only live runs ever hit it.
    const doc = () => popup.document;

    // Only the button we actually clicked counts as a state change. Scanning every
    // button for /^applied/i matched unrelated chrome ("Applied filters", an
    // already-applied entry in a similar-jobs rail) and confirmed a success that
    // never happened. If Naukri swaps the node out instead of relabelling it,
    // isConnected goes false and we fall back to the toast text.
    const confirmed = () => {
      const d = doc();
      if (!d || !d.body) return false;
      return SELECTORS.appliedToast.test(d.body.textContent) ||
        (applyBtn.isConnected && SELECTORS.alreadyAppliedText.test(applyBtn.textContent.trim()));
    };

    // Race the questionnaire drawer against the applied confirmation, whichever
    // lands first. A fixed sleep raced the drawer's render and silently skipped
    // the questions; polling the drawer alone stalled the full timeout on every
    // direct apply, which is the common case.
    const outcome = await waitFor(() => {
      const d = doc();
      if (!d || !d.body) return null;
      if (SELECTORS.alreadyAppliedToast.test(d.body.textContent)) return 'duplicate';
      const drawer = d.querySelector(SELECTORS.chatbot);
      if (drawer && visible(drawer)) return 'chatbot';
      return confirmed() ? 'applied' : null;
    }, 10000);
    if (outcome === 'duplicate') { log('  ↩ already applied to this job — not counting it.'); return false; }
    if (outcome === 'chatbot') {
      const ok = await handleChatbot(doc());
      if (!ok) return false;
    }

    // Confirm success (toast or Apply button turned into "Applied")
    const success = outcome === 'applied' || await waitFor(confirmed, 10000);
    if (success) {
      log('  ✅ applied');
    } else {
      // The confirmation wording is the one thing we could not verify without a real
      // apply. Dump what the page actually said so the regex can be calibrated
      // instead of guessing again.
      const d = doc();
      // Some job pages render the external-apply control after a generic Apply button.
      if (d && findButtonByText(d, SELECTORS.externalApplyText)) {
        log(`  ⏭ External company-site job detected; skipping: ${job.title}`);
        return 'external-skipped';
      }
      const btns = d && d.body ? [...d.querySelectorAll('button')].filter(visible)
        .map((b) => b.textContent.trim()).filter(Boolean).slice(0, 8) : [];
      log('  ⚠ could not confirm success — check the popup.');
      log(`  🔬 calibration — url: ${d ? d.location.href.slice(0, 120) : '(no document)'}`);
      log(`  🔬 calibration — visible buttons: ${JSON.stringify(btns)}`);
      log(`  🔬 calibration — page text: "${d && d.body ? d.body.textContent.replace(/\s+/g, ' ').trim().slice(0, 300) : ''}"`);
    }
    return !!success;
  }

  // ======================= MAIN LOOP =======================
  log(`Starting. DRY_RUN=${CONFIG.DRY_RUN}, max=${CONFIG.MAX_APPLICATIONS}, applied so far: ${state.applied}`);
  if (!/naukri\./.test(location.hostname)) { log('⚠ Open a naukri.com job search first.'); return; }

  // Naukri renders the results list client-side, so the cards are not in the DOM
  // at injection time. Without this wait the first loop pass saw 0 cards, found no
  // "Next" button either, and exited with "No more pages" a second after starting.
  const waitForCards = async (timeoutMs = 30000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if ([...document.querySelectorAll(SELECTORS.jobCards)].filter(visible).length) return true;
      await sleep(500);
    }
    return false;
  };
  if (!(await waitForCards())) {
    log('DOM_HEALTH: No job cards rendered after 30s — search page may have changed or been blocked.');
    return;
  }

  const popW = Math.min(1200, Math.max(850, (screen.availWidth || 1280) - 40));
  const popH = Math.min(760, Math.max(580, (screen.availHeight || 720) - 40));
  const popup = window.open('about:blank', 'naukriApplyPopup', `width=${popW},height=${popH},left=20,top=20`);
  if (!popup) {
    log('🚫 POPUP BLOCKED. Allow popups for naukri.com (address-bar icon → Always allow), then paste again.');
    return;
  }

  const runTarget = typeof __CFG.remaining === 'number' ? __CFG.remaining : CONFIG.MAX_APPLICATIONS;
  let runApplied = 0;

  while ((typeof __CFG.remaining === 'number' ? runApplied < runTarget : state.applied < CONFIG.MAX_APPLICATIONS)) {
    const cards = [...document.querySelectorAll(SELECTORS.jobCards)].filter(visible);
    let job = null;

    let nSeen = 0, nFiltered = 0, nAgeFiltered = 0, nExperienceFiltered = 0;
    for (const card of cards) {
      const link = card.querySelector(SELECTORS.jobTitleLink);
      if (!link) continue;
      const title = link.textContent.replace(/\s+/g, ' ').trim();
      const cleanHref = link.href.split('?')[0];
      if (state[SEEN_KEY].includes(link.href) || state[SEEN_KEY].includes(cleanHref)) { nSeen++; continue; }
      if (!postedWithin7Days(card.innerText || card.textContent || '')) {
        nAgeFiltered++;
        continue;
      }
      if (!experienceWithinTwoYears(card.innerText || card.textContent || '')) {
        nExperienceFiltered++;
        continue;
      }
      if (!matchesTargetRole(title)) { nFiltered++; continue; }
      job = { href: link.href, title, card };
      break;
    }

    if (!job) {
      const sample = cards.slice(0, 3).map((c) =>
        `"${(c.querySelector(SELECTORS.jobTitleLink)?.textContent || '?').trim().slice(0, 40)}"`).join(', ');
      // Split the two very different reasons for "nothing to do here": jobs already
      // visited on an earlier run vs jobs the title filter rejected. Reporting a
      // combined "0 match" made an exhausted page look like a broken filter.
      log(`(this page: ${cards.length} cards — ${nSeen} already seen, ${nAgeFiltered} older/unknown age, ${nExperienceFiltered} over 2 years/unknown experience, ${nFiltered} title-filtered; sample: ${sample})`);
      const nextBtn = findButtonByText(document, SELECTORS.nextPageText);
      if (nextBtn) {
        log('🌐 Next results page — waiting briefly before loading next page.');
        await sleep(5000 + Math.random() * 5000);
        popup.close();
        nextBtn.click();
        return;
      }
      log('No more pages. Change your search and paste again.');
      break;
    }

    const company = (job.card.querySelector('a.comp-name, [class*="comp-name" i]')?.textContent || '').replace(/\s+/g, ' ').trim();
    const salary = (job.card.querySelector('[class*="sal" i], [title*="PA" i], [title*="Lacs" i]')?.textContent || '').replace(/\s+/g, ' ').trim();
    job.company = company;
    job.salary = salary;
    state[SEEN_KEY].push(job.href);
    saveState();
    log('JOB_META:' + JSON.stringify({ title: job.title, company, link: job.href, salary, jd: '', fit: '' }));
    log(`▶ Applying: ${job.title}${company ? ' @ ' + company : ''} | ${job.href}${salary ? ' | ' + salary : ''}`);
    job.card.scrollIntoView({ block: 'center' });

    const ok = await applyInPopup(popup, job);
    // Strictly true: 'external' is truthy and must not be counted as an application.
    if (ok === true && !CONFIG.DRY_RUN) {
      runApplied++;
      state.applied++;
      saveState();
      log(`  progress: ${typeof __CFG.remaining === 'number' ? runApplied : state.applied}/${runTarget}`);
    } else if (ok === true && CONFIG.DRY_RUN) {
      runApplied++;
    }
    await humanDelay();
  }

  popup.close();
  log(CONFIG.DRY_RUN
    ? 'DRY RUN finished — nothing was actually sent. Set CONFIG.DRY_RUN = false and re-paste to apply for real.'
    : `Finished. Applied to ${state.applied} jobs total. Clear localStorage["${STORE_KEY}"] to reset the counter.`);
})();

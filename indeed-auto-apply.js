/**
 * Indeed Auto-Apply — personal data loaded from .env
 * =================================
 * HOW TO USE:
 * 1. Log in to indeed.com and open a job search, e.g.
 *    https://in.indeed.com/jobs?q=full+stack+developer&l=Remote
 *    (any search works — the script filters titles itself and only touches
 *    "Easily apply" jobs; external-site jobs are skipped).
 * 2. Open DevTools console (F12 → Console), paste this WHOLE file, press Enter.
 * 3. IMPORTANT — clicking Apply opens smartapply.indeed.com in a NEW TAB, and a
 *    pasted script cannot follow you into another tab. So the flow is:
 *      • On the SEARCH page the script finds the next matching "Easily apply"
 *        job and clicks Apply → the application form opens in a NEW TAB.
 *      • SWITCH TO THAT NEW TAB, open its console (F12), and PASTE THIS SAME
 *        FILE AGAIN — it detects the form, fills every step (contact info,
 *        resume, questions), and submits.
 *      • Close the form tab, go back to the search tab, paste again for the
 *        next job. Repeat. (Pasting again in the SEARCH tab does NOT fill the
 *        form — it just moves on to the next job.)
 *    Progress (jobs already tried, submit count) is kept in localStorage, so
 *    re-pasting always continues where it left off.
 * 4. It starts in DRY_RUN mode: on the form it fills everything but stops
 *    before the final "Submit your application". Watch one run, then set
 *    DRY_RUN = false and re-paste.
 *
 * NOTES:
 * - Indeed uses Cloudflare bot detection aggressively. The delays are
 *   deliberately human-ish; don't lower them. Auto-applying may violate
 *   Indeed's ToS and can get your account flagged. Use at your own risk.
 * - Selectors are text-based where possible to survive Indeed's HTML churn;
 *   if something stops being found, update the SELECTORS section.
 * - Questions are answered by answer-engine.js (needs the runner).
 */
(async function indeedAutoApply() {
  'use strict';

  // Personal data is injected by the runner from .env (window.__APPLY_CONFIG); nothing PII is hard-coded here.
  const __CFG = (typeof window !== 'undefined' && window.__APPLY_CONFIG) || {};

  // ======================= CONFIG =======================
  const CONFIG = {
    DRY_RUN: true,             // true = fill forms but never click final Submit. Flip to false when ready.
    MAX_APPLICATIONS: 15,      // stop after this many submitted applications (tracked across pastes)
    MIN_DELAY_MS: 8000,        // wait between actions (randomized between min/max)
    MAX_DELAY_MS: 20000,
    geminiKey: __CFG.geminiKey || '',   // optional: Gemini API key for unmatched questions
    geminiModel: __CFG.geminiModel || 'gemini-3.8-flash',
    groqKey: __CFG.groqKey || '',
    groqModel: __CFG.groqModel || 'openai/gpt-oss-120b',

    // Job titles to apply to (case-insensitive substring match on the job title)
    TITLE_KEYWORDS: [
      'full stack', 'fullstack', 'full-stack', 'mern', 'backend', 'back end',
      'frontend', 'front end', 'software engineer', 'software developer',
      'web developer', 'ai engineer', 'ai developer', 'ai specialist',
      'ml engineer', 'artificial intelligence', 'machine learning',
      'generative ai', 'gen ai', 'genai', 'llm', 'agentic',
      'react', 'node', 'javascript', 'js developer', 'js engineer',
      'typescript', 'python', 'mobile',
      'react native', 'sde', 'member of technical staff',
      'graduate engineer trainee', 'trainee software', 'trainee developer', 'trainee engineer',
    ],
    // Skip jobs whose title contains any of these
    TITLE_BLOCKLIST: [
      // 'ai trainer' gig postings (DataAnnotation etc.): their apply wizard hangs at a
      // never-resolving spinner, so they burn time without ever submitting
      'trainer', 'annotation',
      'senior', 'sr.', 'sr ', 'staff', 'principal', 'director', 'manager', 'lead', 'architect', 'head of', 'vp', 'chief',
      'sde-2', 'sde 2', 'sde-3', 'sde 3', 'mid-level', 'mid level', 'devops',
      'data engineer', 'qa', 'test', 'designer', 'sales', 'marketing',
      'telecom', 'field', 'mechanical', 'civil', 'electrical', 'maintenance', 'site engineer', 'instrumentation', 'chemical',
      '.net', 'c#', 'php', 'ruby', 'golang', 'ios', 'android native', 'flutter',
    ],
  };

  // ======================= CV DATA (from .env via the runner) =======================
  const CV = __CFG.CV || {
    name: '', email: '', phone: '', location: '', currentRole: '', company: '', education: '',
    yearsOfExperience: '', skills: '', highlights: ['', '', '', '', ''], noticePeriod: '',
    currentCTC: '', expectedCTC: '', currentSalary: '', expectedSalary: '', dob: '', gender: '',
    workAuth: '', github: '', linkedin: '', portfolio: '', links: '', remoteOk: '', relocate: '', startDate: '',
  };

  // ============== ANSWERS ==============
  // All answers come from answer-engine.js through the runner. null = not known: never guess.
  const ask = async (q) => (typeof window.__aaAnswer === 'function' ? window.__aaAnswer(q).catch(() => null) : null);
  // Read by the runner to decide whether this job is finished or must be retried.
  const report = (status, reason) => log('JOB_OUTCOME:' + JSON.stringify({ status, reason }));
  const isRequired = (el, label) => el.required || el.getAttribute('aria-required') === 'true' || /\*/.test(label);
  // Consent boxes may be ticked. A box that commits you (bond) or claims experience is a question.
  const needsFact = (t) => /\bbond\b|security deposit|service agreement|\d+\s*\+?\s*(years?|yrs?)\b[^.]*experience/i.test(t)
    || (/\bi (have|am|hold)\b|experience/i.test(t)
      && !/terms|privacy|polic(y|ies)|consent|accurate|truth|true and|correct|i have (read|reviewed|understood)/i.test(t));

  // ============== COVER LETTER (Indeed sometimes has an optional cover-letter step) ==============
  function coverLetter(company, title) {
    const isFresher = !CV.currentRole || /^fresher$/i.test(CV.currentRole.trim());
    const role = isFresher
      ? `a ${CV.education || 'Computer Science'} graduate with ${CV.yearsOfExperience || 'internship experience'}`
      : (CV.currentRole.split(' at ')[0] || 'a developer');
    const topSkills = CV.skills.split(',').slice(0, 6).map((s) => s.trim()).filter(Boolean).join(', ');
    return `Hi ${company ? company + ' team' : 'there'},

I'm ${CV.name}, ${role}, and the ${title || 'open engineering'} role is right in line with the stack I work in (${topSkills}).

I enjoy owning features end to end, learning fast, and shipping clean code. Happy to chat anytime.

Best,
${CV.name}
${CV.email} | ${CV.phone}`;
  }

  // ======================= HELPERS =======================
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const humanDelay = () => sleep(CONFIG.MIN_DELAY_MS + Math.random() * (CONFIG.MAX_DELAY_MS - CONFIG.MIN_DELAY_MS));
  const log = (...a) => console.log('%c[auto-apply]', 'color:#2557a7;font-weight:bold', ...a);

  // React-controlled inputs ignore plain .value writes — use the native setter + input event.
  function setValue(el, value) {
    const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype
                : el.tagName === 'SELECT' ? HTMLSelectElement.prototype
                : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }

  async function typeHuman(el, value) {
    const str = String(value || '');
    if (el.tagName === 'SELECT' || str.length <= 20) {
      setValue(el, str);
      await sleep(250 + Math.random() * 350);
      return;
    }
    el.focus();
    let i = 0;
    while (i < str.length) {
      const step = 6 + Math.floor(Math.random() * 10);
      i = Math.min(str.length, i + step);
      setValue(el, str.slice(0, i));
      await sleep(25 + Math.random() * 55);
    }
  }

  function labelTextOf(el) {
    return (
      el.closest('label')?.textContent ||
      el.getAttribute('aria-label') ||
      el.getAttribute('placeholder') ||
      (el.id && document.querySelector(`label[for="${el.id}"]`)?.textContent) ||
      el.closest('fieldset')?.querySelector('legend')?.textContent ||
      el.closest('div')?.previousElementSibling?.textContent ||
      el.parentElement?.textContent || ''
    ).trim();
  }

  function visible(el) {
    return el && el.getClientRects().length > 0 && !el.disabled;
  }

  function findButtonByText(root, regex) {
    return [...root.querySelectorAll('button, a[role="button"], [type="submit"]')]
      .find((b) => visible(b) && regex.test(b.textContent.trim()));
  }

  async function waitFor(fn, timeoutMs = 8000, pollMs = 300) {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      const res = fn();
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
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${CONFIG.groqKey}` },
          body: JSON.stringify({ model: CONFIG.groqModel || 'openai/gpt-oss-120b', messages: [{ role: 'user', content: prompt }], temperature: 0.3 }),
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
            body: JSON.stringify({
              contents: [{ parts: [{ text: prompt }] }],
            }),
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

  async function answerCoverLetter(company, title) {
    const hasLLM = CONFIG.groqKey || CONFIG.geminiKey || (typeof window !== 'undefined' && typeof window.__aaAskLLM === 'function');
    if (hasLLM) {
      const prompt = `Write a short, natural, human-sounding note (3-4 sentences, under 85 words) for an application to "${title || 'Software Developer'}"${company ? ' at ' + company : ''}.

Rules:
- Plain conversational text only, no markdown, no em-dashes, no AI clichés ("thrilled", "aligns seamlessly", "testament").
- NEVER use the word "MERN" (say "full-stack" instead). Use job titles exactly as written in the profile.
- Mention only facts, skills, internship experience, and projects actually listed in the candidate profile below; NEVER invent details.

Candidate profile:
${CV.profileContext || JSON.stringify(CV)}`;
      const reply = await callLLM(prompt);
      if (reply) return reply;
    }
    return coverLetter(company, title);
  }

  // ======================= SELECTORS (edit here if Indeed changes) =======================
  const SELECTORS = {
    // job cards on the search results page
    jobCards: '#mosaic-provider-jobcards li .job_seen_beacon, .job_seen_beacon',
    jobTitleLink: 'h2 a, h3 a, a.jcs-JobTitle, [data-testid="jobTitle"] a',
    easilyApplyBadge: /easily apply/i,
    // right-hand detail pane. Indeed dropped #indeedApplyButton — the button now
    // has a random hash id, so match by aria-label with text as final fallback.
    applyButton: '#indeedApplyButton, button[id*="indeedApply" i], button[aria-label*="apply with indeed" i], button[aria-label*="apply now" i]',
    applyButtonText: /apply now|easily apply|apply with indeed/i,
    alreadyApplied: /\bapplied\b/i,   // "Applied" chip; note "Easily apply" does NOT contain "applied"
    nextPage: 'a[data-testid="pagination-page-next"]',
    // smartapply form flow
    continueText: /^continue$|^next$|review your application|^review$/i,
    submitText: /submit( your)? application|^submit$/i,
    returnText: /return to (job )?search|find more jobs/i,
  };

  // ======================= CROSS-PASTE STATE (localStorage, per-origin) =======================
  // ponytail: indeed.com and smartapply.indeed.com have separate localStorage —
  // seen-jobs live on indeed.com, submit-count on smartapply. Good enough; a
  // Tampermonkey userscript with GM_setValue would unify them if this ever matters.
  const STORE_KEY = 'autoApply';
  const state = JSON.parse(localStorage.getItem(STORE_KEY) || '{"seen":[],"submitted":0}');
  // Under the runner, its list is the only truth: a failed job must be allowed back next run.
  if (__CFG.runner) state.seen = [...(__CFG.seen || [])];
  const saveState = () => localStorage.setItem(STORE_KEY, JSON.stringify(state));

  const titleOk = (t) => {
    const lower = t.toLowerCase();
    return CONFIG.TITLE_KEYWORDS.some((k) => lower.includes(k)) &&
           !CONFIG.TITLE_BLOCKLIST.some((k) => lower.includes(k)) &&
           !/\b(?:ii|iii|iv)\b/.test(lower);
  };

  // ======================= MODE 1: SEARCH RESULTS PAGE =======================
  // Finds the next matching "Easily apply" job, opens its detail pane, clicks
  // Apply. That navigates to smartapply.indeed.com and this script dies —
  // paste the same file again there to fill the form.
  async function runSearchPage() {
    log(`SEARCH mode. Seen so far: ${state.seen.length} jobs. After Apply is clicked the form opens in a NEW TAB — paste this file again in that tab's console.`);

    while (true) {
      if (/additional verification required|just a moment\.\.\.|verify you are human/i.test((document.body.innerText || '').slice(0, 2000) + ' ' + (document.title || ''))) {
        log('DOM_HEALTH: CLOUDFLARE_CHALLENGE detected — stopping run cleanly.');
        return;
      }
      const cards = [...document.querySelectorAll(SELECTORS.jobCards)].filter(visible);
      let next = null;

      for (const card of cards) {
        const link = card.querySelector(SELECTORS.jobTitleLink);
        if (!link) continue;
        const title = link.textContent.replace(/\s+/g, ' ').trim();
        const jk = link.getAttribute('data-jk') || (link.href.match(/jk=([a-f0-9]+)/i) || [])[1] || link.href;
        if (state.seen.includes(jk) || state.seen.includes('jk:' + jk)) continue;
        if (!titleOk(title)) continue;
        const exp = card.textContent.match(/\b(\d+)\s*\+?\s*(?:[-–—]|to\s*)?\s*\d*\s*(?:years?|yrs?)\b/i);
        if (exp && Number(exp[1]) > 2) continue;
        if (!SELECTORS.easilyApplyBadge.test(card.textContent)) continue;   // external-site jobs: skip
        if (SELECTORS.alreadyApplied.test(card.textContent.trim())) continue;
        next = { card, link, title, jk };
        break;
      }

      if (!next) {
        const sample = cards.slice(0, 3).map((c) =>
          `"${(c.querySelector(SELECTORS.jobTitleLink)?.textContent || '?').trim().slice(0, 40)}"`).join(', ');
        log((!cards.length ? 'DOM_HEALTH: ' : '') + `(this page: ${cards.length} cards, 0 match — sample: ${sample})`);
        const nextBtn = document.querySelector(SELECTORS.nextPage);
        if (nextBtn && visible(nextBtn)) {
          log('🌐 Next results page — pausing 6-12s to avoid rate limits…');
          await sleep(6000 + Math.random() * 6000);
          nextBtn.click();
          return;
        }
        log('No more pages. Change your search query/filters and paste again.');
        return;
      }

      state.seen.push(next.jk);
      saveState();
      log(`▶ Opening: ${next.title} | ${next.link.href}`);
      next.link.scrollIntoView({ block: 'center' });
      await sleep(800);
      next.link.click();                              // opens right-hand detail pane (same page)
      await sleep(3000);

      // Wait for the JD pane to finish rendering (handles Indeed's current pane wrappers and fallback selectors)
      const jdSelectors = [
        '#jobDescriptionText',
        '[data-testid="jobsearch-ViewJobBody"]',
        '.jobsearch-JobComponent-description',
        '#jobsearch-ViewjobPaneWrapper',
        '.jobsearch-RightPane',
        '[class*="jobDescription" i]',
      ];
      const findJdPane = () => {
        for (const sel of jdSelectors) {
          const el = document.querySelector(sel);
          if (el && (el.innerText || '').trim().length >= 40) return el;
        }
        // Check same-origin iframes (Indeed sometimes renders the right pane inside an iframe)
        for (const fr of document.querySelectorAll('iframe')) {
          try {
            const fd = fr.contentDocument;
            if (!fd) continue;
            for (const sel of jdSelectors) {
              const el = fd.querySelector(sel);
              if (el && (el.innerText || '').trim().length >= 40) return el;
            }
          } catch (e) { /* cross-origin iframe */ }
        }
        return null;
      };
      const jdPane = await waitFor(findJdPane, 8000, 300);
      if (jdPane) {
        jdPane.scrollIntoView({ block: 'center', behavior: 'smooth' });
        await sleep(2500 + Math.random() * 2500);
        if (typeof window !== 'undefined' && typeof window.__aaScoreJob === 'function') {
          const fit = await window.__aaScoreJob({ title: next.title, company: '', jdText: jdPane.innerText.slice(0, 2200), site: 'indeed' }).catch(() => null);
          if (fit && !fit.apply) {
            log(`  ⏭ JD fit skip (${fit.score}/10): ${fit.reason}`);
            report(fit.review ? 'retry' : 'skipped', fit.reason);
            continue;
          }
          if (fit && fit.reason) log(`  ✔ JD fit ok (${fit.score}/10: ${fit.reason})`);
        }
      } else if (typeof window !== 'undefined' && typeof window.__aaScoreJob === 'function') {
        log('  ⚠ JD pane did not load — will retry instead of applying blindly.');
        report('retry', 'JD did not load');
        continue;
      }

      const applyBtn = await waitFor(() =>
        document.querySelector(SELECTORS.applyButton) ||
        findButtonByText(document, SELECTORS.applyButtonText));

      if (!applyBtn) { log('  ⚠ no Apply button in pane (external job?) — next.'); report('retry', 'no Apply button'); continue; }
      if (SELECTORS.alreadyApplied.test(applyBtn.textContent.trim())) { log('  already applied — next.'); report('skipped', 'already applied'); continue; }

      const cardCompany = (next.card.querySelector('[data-testid="company-name"], .companyName')?.textContent || '').trim();
      const cardSalary = (next.card.querySelector('[class*="salary" i], [data-testid*="salary" i]')?.textContent || '').trim();
      log('JOB_META:' + JSON.stringify({
        title: next.title,
        company: cardCompany,
        link: next.link.href,
        salary: cardSalary,
        jd: (jdPane?.innerText || '').slice(0, 1200),
        fit: '',
      }));
      log(`  🖱 clicking Apply — the form opens in a NEW TAB. Switch to that tab and PASTE THIS FILE AGAIN in ITS console.`);
      await sleep(1500);
      applyBtn.click();
      return;                                          // form opens in a new tab — this instance is done
    }
  }

  // ======================= MODE 2: SMARTAPPLY FORM PAGE =======================
  // Multi-step wizard: contact info → resume → employer questions → review → submit.
  // Steps vary per job, so we loop generically: fill everything visible, click
  // Continue, repeat until the Submit button appears.
  async function fillCurrentStep() {
    const scope = document.querySelector('main') || document.body;
    const pageText = scope.textContent;

    // Resume step: pick the already-uploaded Indeed resume card if present
    const resumeCard = [...scope.querySelectorAll('[data-testid*="Resume" i], [class*="resume" i]')]
      .find((el) => visible(el) && /\.pdf|\.docx?|indeed resume/i.test(el.textContent));
    if (resumeCard && /choose|select|which resume/i.test(pageText)) {
      resumeCard.click();
      log('  📄 resume selected');
      await sleep(800);
    }

    let refused = false; // a required box that is not true for you
    let blocked = false; // a required question we cannot answer; keep going so all of them get recorded

    // Textareas: cover letter box gets the tailored letter, question boxes get QA answers
    for (const ta of [...scope.querySelectorAll('textarea')].filter(visible)) {
      if (ta.value.trim()) continue;
      const label = labelTextOf(ta);
      let answer;
      if (/cover letter|message to|why.*hire|anything else/i.test(label)) {
        answer = await answerCoverLetter('', document.title.split(' - ')[0]);
      } else {
        answer = (await ask({ question: label }))?.value;
      }
      if (!answer) { if (isRequired(ta, label)) blocked = true; continue; }
      await sleep(500 + Math.random() * 900);
      await typeHuman(ta, answer);
      log(`  ✍ textarea: "${label.slice(0, 60)}"`);
    }

    // Text/number/tel/email inputs
    for (const input of [...scope.querySelectorAll(
      'input[type="text"], input[type="number"], input[type="tel"], input[type="email"], input:not([type])'
    )].filter(visible)) {
      if (input.value.trim()) continue;                // contact info is usually prefilled — leave it
      const label = labelTextOf(input);
      // never guess government IDs — wrong data is worse than a skipped job
      if (/pan\b|aadhaar|passport/i.test(label)) continue;
      const answer = (await ask({ question: label, inputType: input.type === 'number' ? 'number' : 'text' }))?.value;
      if (!answer) { if (isRequired(input, label)) blocked = true; continue; }
      await sleep(400 + Math.random() * 800);
      await typeHuman(input, answer);
      log(`  ✍ input: "${label.slice(0, 60)}" → "${String(answer).slice(0, 40)}"`);
    }

    const NO_PLACEHOLDER = /^select|^choose|^--|^pick/i;

    for (const sel of [...scope.querySelectorAll('select')].filter(visible)) {
      if (sel.value && !NO_PLACEHOLDER.test(sel.selectedOptions[0]?.text || '')) continue;
      const opts = [...sel.options].filter((o) => o.value && !NO_PLACEHOLDER.test(o.text.trim()));
      if (!opts.length) continue;
      const selLabel = labelTextOf(sel);
      const res = await ask({ question: selLabel, options: opts.map((o) => o.text.trim()) });
      if (!res) { if (isRequired(sel, selLabel)) blocked = true; continue; }
      setValue(sel, opts[res.index].value);
      log(`  ☑ select "${opts[res.index].text.trim()}" for "${selLabel.slice(0, 50)}"`);
    }

    const radioGroups = {};
    for (const r of [...scope.querySelectorAll('input[type="radio"]')].filter(visible)) {
      (radioGroups[r.name || labelTextOf(r)] ||= []).push(r);
    }
    for (const group of Object.values(radioGroups)) {
      if (group.some((r) => r.checked)) continue;
      const options = group.map((r) => labelTextOf(r).trim());
      const groupCtx = (group[0].closest('fieldset')?.querySelector('legend')?.textContent
        || group[0].closest('fieldset')?.textContent || options.join(' ')).trim().slice(0, 200);
      const res = await ask({ question: groupCtx, options });
      if (!res) { blocked = true; continue; }
      group[res.index].click();
      log(`  ☑ radio "${options[res.index].slice(0, 50)}"`);
    }

    for (const cb of [...scope.querySelectorAll('input[type="checkbox"]')].filter(visible)) {
      if (cb.checked) continue;
      const own = labelTextOf(cb);
      if (needsFact(own)) {
        const res = await ask({ question: own, options: ['Yes', 'No'] });
        if (res?.index === 0) cb.click();
        else if (isRequired(cb, own)) { if (res) refused = true; else blocked = true; }
      } else if (/agree|confirm|certify|declare|privacy|authoriz|terms|acknowledge|consent|relocat|remote/i.test(own)) {
        cb.click();
        log(`  ☑ checked "${own.slice(0, 50)}"`);
      }
    }
    if (refused) return 'dealbreaker';
    return blocked ? 'needs-answer' : 'ok';
  }

  async function runSmartApply() {
    log(`FORM mode. Submitted so far (this browser): ${state.submitted}.`);
    if (CONFIG.DRY_RUN) log('⚠️ DRY_RUN is ON — the form will be FILLED but NOT submitted. Set DRY_RUN: false at the top of this file to actually apply.');
    const noRunnerRemaining = typeof __CFG.remaining === 'number' ? __CFG.remaining <= 0 : state.submitted >= CONFIG.MAX_APPLICATIONS;
    if (noRunnerRemaining) {
      log(`MAX_APPLICATIONS (${CONFIG.MAX_APPLICATIONS}) reached — not submitting. Clear localStorage["${STORE_KEY}"] to reset.`);
      return;
    }

    let misses = 0; // consecutive rounds with no button — the wizard shows a spinner between steps
    for (let step = 0; step < 20; step++) {           // wizard has at most a handful of steps
      await sleep(2000);
      const stepRes = await fillCurrentStep();
      if (stepRes === 'dealbreaker') {
        log('  🚫 this job requires a statement or commitment you declined — skipping.');
        report('skipped', 'requires a commitment you declined');
        return;
      }
      if (stepRes === 'needs-answer') {
        log('  ⚠ NEEDS_ANSWER: leaving this form until you answer the saved questions.');
        report('needs-answer', 'screening question');
        return;
      }
      await sleep(1000);

      const submitBtn = findButtonByText(document, SELECTORS.submitText);
      if (submitBtn) {
        if (CONFIG.DRY_RUN) {
          log(`🔍 DRY_RUN — would click: "${submitBtn.textContent.trim()}". Set DRY_RUN=false and re-paste to submit for real.`);
          return;
        }
        submitBtn.click();
        state.submitted++;
        saveState();
        log(`✅ application submitted (${state.submitted}/${CONFIG.MAX_APPLICATIONS})`);
        await sleep(4000);
        const back = findButtonByText(document, SELECTORS.returnText) ||
                     [...document.querySelectorAll('a')].find((a) => visible(a) && SELECTORS.returnText.test(a.textContent));
        if (back) { log('↩ returning to search — PASTE THE SCRIPT AGAIN THERE for the next job.'); await humanDelay(); back.click(); }
        return;
      }

      const contBtn = findButtonByText(document, SELECTORS.continueText);
      if (!contBtn) {
        misses++;
        if (misses >= 4) {
          log('  ⚠ no Continue/Submit button after several waits — a required field may be blocking.');
          report('retry', 'form stuck');
          return;
        }
        log('  ⏳ no button yet (spinner/loading) — waiting…');
        await sleep(5000);
        continue;
      }
      misses = 0;
      log(`  ➡ step ${step + 1}: "${contBtn.textContent.trim()}"`);
      contBtn.click();
    }
    log('⚠ too many wizard steps — stopping.');
    report('retry', 'too many form steps');
  }

  // ======================= ENTRY: detect which page we're on =======================
  log(`Starting. DRY_RUN=${CONFIG.DRY_RUN}, max=${CONFIG.MAX_APPLICATIONS}, host=${location.hostname}`);
  if (/smartapply/.test(location.hostname) || /indeedapply|\/apply/.test(location.pathname)) {
    await runSmartApply();
  } else if (/indeed\./.test(location.hostname)) {
    await runSearchPage();
  } else {
    log('⚠ This does not look like an Indeed page. Open an indeed.com job search first.');
  }
})();

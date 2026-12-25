/**
 * Auto-Apply Runner — drives the existing console auto-apply scripts with Playwright,
 * so no more F12 + paste: it injects indeed-auto-apply.js / wellfound-auto-apply.js
 * into the page automatically on every load (that IS the "paste again" step).
 *
 * Usage:
 *   node auto-apply-runner.js indeed login      one-time: visible Chrome opens — log in manually, then close the window
 *   node auto-apply-runner.js indeed            dry run: fills everything, never submits
 *   node auto-apply-runner.js indeed --live     applies for real
 *   node auto-apply-runner.js wellfound [login|--live]
 *
 * Each run picks a random target of 10–25 applications (2 sites ≈ 20–50/day),
 * runs off-screen, and stops after the target or 100 minutes.
 */
const path = require('path');
const fs = require('fs');
const { CV, geminiKey, geminiModel, groqKey, groqModel, groqFastModel, nvidiaKey, nvidiaModel, minFitScore, alertWebhookUrl, resumePath: RESUME_PATH, env } = require('./config'); // personal data from .env
const { minimizeBrowserWindows, hideBrowserWindows, SHOW_FLAG } = require('./window-utils');
const { applyExternal } = require('./external-apply'); // "Apply on company site" jobs, driven from Node
const { scoreJobFit, notifyAlert, createLLMRouter } = require('./llm-helpers');
const { createAnswerEngine } = require('./answer-engine');
const { createLedger } = require('./job-ledger');
// stealth patches the fingerprint leaks reCAPTCHA uses to flag automation; falls back to plain playwright
let chromium;
try {
  const { addExtra } = require('playwright-extra');
  chromium = addExtra(require('playwright-core').chromium);
  chromium.use(require('puppeteer-extra-plugin-stealth')());
} catch (e) {
  ({ chromium } = require('playwright-core'));
}

// Page reloads (naukri clicking "Next") race the stealth plugin's CDP session and throw
// async rejections outside any await — only swallow those known benign navigation races.
const BENIGN_CDP_RE = /cdpSession\.send|Target page, context or browser has been closed|Target closed/i;
process.on('unhandledRejection', (e) => {
  const msg = String(e && e.message || e).split('\n')[0];
  if (BENIGN_CDP_RE.test(msg)) {
    console.log(`[${new Date().toLocaleString()}] unhandledRejection (ignored benign CDP race): ${msg}`);
    return;
  }
  console.error(`[${new Date().toLocaleString()}] unhandledRejection (fatal): ${msg}`);
  process.exit(1);
});
process.on('uncaughtException', (e) => {
  const msg = String(e && e.message || e).split('\n')[0];
  console.error(`[${new Date().toLocaleString()}] FATAL uncaughtException: ${msg}`);
  process.exit(1);
});

const SITE_ARG = process.argv[2];
const LOGIN_MODE = process.argv.includes('login');
const LIVE = process.argv.includes('--live');
// --scheduled marks a run started by Task Scheduler rather than by hand. Such runs
// wait a random 0-14 minutes before starting and refuse to run outside daytime hours,
// because a burst of applications at exactly HH:00:00, around the clock, is the most
// obviously non-human thing an hourly job can do.
const SCHEDULED = process.argv.includes('--scheduled');
const ACTIVE_FROM = 9;   // 09:00
const ACTIVE_UNTIL = 23; // 23:00 (exclusive)
// Window handling: hidden by default (off screen and out of the taskbar, so a run is
// invisible), --minimize to keep it in the taskbar, --show to leave it on screen.
// `node show-windows.js` brings a hidden window back.
const SHOW_WINDOW = process.argv.includes('--show');
const MINIMIZE_ONLY = process.argv.includes('--minimize');

const SITES = {
  indeed: {
    script: 'indeed-auto-apply.js',
    profile: '.indeed-chrome-profile',
    // sort=date → newest first; fromage=14 → only jobs posted in the last 14 days; no location filter
    searches: [
      'https://in.indeed.com/jobs?q=full+stack+developer&sort=date&fromage=14',
      'https://in.indeed.com/jobs?q=software+developer&sort=date&fromage=14',
      'https://in.indeed.com/jobs?q=backend+developer&sort=date&fromage=14',
      'https://in.indeed.com/jobs?q=ai+engineer&sort=date&fromage=14',
      'https://in.indeed.com/jobs?q=gen+ai+developer&sort=date&fromage=14',
      'https://in.indeed.com/jobs?q=react+developer&sort=date&fromage=14',
      'https://in.indeed.com/jobs?q=node+js+developer&sort=date&fromage=14',
    ],
    loginUrl: 'https://in.indeed.com/account/login',
    injectOn: (url) => /indeed\./.test(url),
    // count both real submits and dry-run "would submit" so pacing works in both modes
    submittedRe: /application submitted|would click: "Submit/i,
    storeKey: 'autoApply', // localStorage key the console script uses (seen jobs + submit count)
    perRun: 10,
  },
  wellfound: {
    script: 'wellfound-auto-apply.js',
    profile: '.wellfound-chrome-profile',
    // /jobs alone dead-ends at 19 listings; the role pages carry the real inventory
    // (measured 2026-08-12). Same list the console script walks internally.
    searches: [
      'https://wellfound.com/jobs',
      'https://wellfound.com/role/l/software-engineer/india',
      'https://wellfound.com/role/r/software-engineer',
      'https://wellfound.com/role/r/backend-engineer',
      'https://wellfound.com/role/r/ai-engineer',
      'https://wellfound.com/role/r/backend-developer',
      'https://wellfound.com/role/r/full-stack-engineer',
      'https://wellfound.com/role/r/full-stack-developer',
      'https://wellfound.com/role/r/frontend-developer',
      'https://wellfound.com/role/r/node-developer',
      'https://wellfound.com/role/r/react-developer',
    ],
    loginUrl: 'https://wellfound.com/login',
    // Wellfound's own record of what was submitted. Checked after every live apply:
    // the in-page "Applied" stamp only reflects the DOM the apply flow just touched,
    // so it cannot tell a real submission from one that looked fine and never
    // registered. /jobs/applied redirects here.
    appliedListUrl: 'https://wellfound.com/jobs/applications',
    injectOn: (url) => /wellfound\.com/.test(url),
    submittedRe: /application sent|DRY_RUN — would click/i,
    // The wellfound script manages its own per-day seen-list under its own key
    // (wfAutoApplySeen), so the runner has no key to reset here.
    storeKey: null,
    dailyCap: 50,
    perRun: 10, // 10 per hourly run; the 50/day cap still decides when the day ends
  },
  naukri: {
    script: 'naukri-auto-apply.js',
    // ponytail: own profile (copy of the refresh's login) so the long apply run never
    // collides with the hourly refresh on .naukri-chrome-profile. Re-copy if it logs out.
    profile: '.naukri-apply-profile',
    searches: [
      'https://www.naukri.com/full-stack-developer-jobs?experience=1&jobAge=7',
      'https://www.naukri.com/web-developer-jobs?experience=0&jobAge=7',
      'https://www.naukri.com/node-js-developer-jobs?experience=0&jobAge=7',
      'https://www.naukri.com/react-js-developer-jobs?experience=0&jobAge=7',
      'https://www.naukri.com/mern-stack-developer-jobs?experience=0&jobAge=7',
      'https://www.naukri.com/software-developer-jobs?experience=1&jobAge=7',
      'https://www.naukri.com/software-engineer-jobs?experience=1&jobAge=7',
      'https://www.naukri.com/frontend-developer-jobs?experience=1&jobAge=7',
      'https://www.naukri.com/backend-developer-jobs?experience=1&jobAge=7',
      'https://www.naukri.com/graduate-engineer-trainee-jobs?experience=0&jobAge=7',
      'https://www.naukri.com/trainee-software-developer-jobs?experience=0&jobAge=7',
      'https://www.naukri.com/software-developer-intern-jobs?experience=0&jobAge=7',
    ],
    loginUrl: 'https://www.naukri.com/nlogin/login',
    // inject only on search pages (…-jobs…), never into the job popup the script drives itself
    injectOn: (url) => /naukri\.com\/[^?]*-jobs/.test(url),
    submittedRe: /✅ applied|DRY_RUN — would click/,
    storeKey: 'autoApplyNaukri',
    dailyCap: 20,
    perRun: 10, // 10 per hourly run; the 20/day cap still decides when the day ends
    // External company-site applications are intentionally skipped.
    externalApply: false,
  },
};

const site = SITES[SITE_ARG];
if (!site) {
  console.log('Usage: node auto-apply-runner.js <indeed|wellfound|naukri> [login|--live] [--show|--minimize] [--scheduled]');
  process.exit(1);
}

// Hard daily cap per site, tracked across runs in a state file — multiple logons in
// one day resume the count instead of restarting it, and stop dead at the cap.
// Override with e.g. NAUKRI_DAILY_CAP=30 in .env. Higher caps mean higher ban risk.
const DAILY_CAP = Number(env(`${SITE_ARG.toUpperCase()}_DAILY_CAP`)) || site.dailyCap || 50;
const STATE_FILE = path.join(__dirname, `apply-state-${SITE_ARG}.json`);
const todayKey = new Date().toDateString();
let dayState = { date: todayKey, count: 0 };
try { const s = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8').replace(/^﻿/, '')); if (s.date === todayKey) dayState = s; } catch (e) { }
const bumpDayCount = () => { dayState.count++; try { fs.writeFileSync(STATE_FILE, JSON.stringify(dayState)); } catch (e) { } };
// per-run target (site.perRun) capped by whatever is left of the daily allowance;
// scheduled runs vary the batch size slightly (5..perRun) so hourly totals look natural.
const remainingDaily = Math.max(0, DAILY_CAP - dayState.count);
const basePerRun = site.perRun || DAILY_CAP;
const variedPerRun = SCHEDULED && site.perRun
  ? Math.min(basePerRun, Math.max(5, Math.floor(basePerRun * (0.5 + Math.random() * 0.5))))
  : basePerRun;
const TARGET = Math.min(variedPerRun, remainingDaily);
const MAX_RUNTIME_MS = 100 * 60 * 1000;
const MAX_RESTARTS = 8; // browser gets closed and reopened this many times before giving up
const IDLE_ROTATE_MS = 4 * 60 * 1000;

const log = (msg) => console.log(`[${new Date().toLocaleString()}] [${SITE_ARG}] ${msg}`);

const ledger = createLedger({
  file: path.join(__dirname, `job-ledger-${SITE_ARG}.json`),
  queueFile: path.join(__dirname, 'manual-queue.csv'),
  site: SITE_ARG,
});

// ======== CSV log of every submitted application (created once, appended forever) ========
const CSV_FILE = path.join(__dirname, 'applications.csv');
const SKILLS = ['JavaScript', 'TypeScript', 'Python', 'Java', 'React', 'Next.js', 'Mocroservices', 'Node.js', 'springboot',
  'Express', 'FastAPI', 'MongoDB', 'PostgreSQL', 'Redis', 'GraphQL', 'WebSockets', 'Docker', 'Kubernetes', 'RESTAPIs', 'RestfulAPI', 'C/C++', 'Data Structues and Algorithms', 'DSA', 'Software Development Life Cycle', 'SDLC', 'Database Management System', 'Git', 'GitHub', 'Verson Control',
  'GCP', 'AWS', 'CI/CD', 'LangChain', 'LangGraph', 'RAG', 'LLM', 'GenAI', 'Machine Learning', 'MCP', 'Pinecone', 'FAISS'];
const matchSkills = (t) => { const l = t.toLowerCase(); return SKILLS.filter((s) => l.includes(s.toLowerCase())).join('; '); };
const csvRow = (vals) => vals.map((v) => {
  const s = String(v || '').replace(/\s+/g, ' ').trim().replace(/^[=+\-@]/, "'$&");
  return '"' + s.replace(/"/g, '""') + '"';
}).join(',') + '\n';
function logApplication(job) {
  // one-time migration: archive a CSV written before the Job Link column existed
  // Also re-archive when the Verified column was added, so older rows (which carry
  // no verification status) are not silently read as unverified.
  if (fs.existsSync(CSV_FILE)) {
    const header = fs.readFileSync(CSV_FILE, 'utf8').split('\n')[0];
    if (!header.includes('Job Link') || !header.includes('Verified')) {
      fs.renameSync(CSV_FILE, path.join(__dirname, 'applications-old.csv'));
    }
  }
  if (!fs.existsSync(CSV_FILE)) {
    // ﻿ BOM so Excel renders ₹/– correctly
    fs.writeFileSync(CSV_FILE, '﻿' + csvRow(['Date', 'Site', 'Role', 'Company', 'CTC/Salary', 'Skills', 'Job Link', 'Verified', 'Job Description']));
  }
  fs.appendFileSync(CSV_FILE, csvRow([new Date().toLocaleString(), SITE_ARG, job.title, job.company, job.salary, job.skills, job.link, job.verified || 'n/a', job.jd]));
}

// Patch the console script: our DRY_RUN flag, our per-run target, and a busy-guard
// so a second injection while one is still running becomes a no-op.
// The job set lives HERE, in Node, not in the page: wellfound's role/job pages do not
// share localStorage with the /jobs feed across navigations (measured 2026-08-12 — the
// stored list kept resetting to 1), so the script re-opened the same job every cycle.
const seenJobs = new Set(); // /jobs/<id>, jk, or job URL of every job already opened/evaluated
const SEEN_FILE = path.join(__dirname, `seen-${SITE_ARG}.json`);
const SEEN_TTL_MS = 14 * 24 * 60 * 60 * 1000;
let seenStore = {};
try {
  const rawSeen = JSON.parse(fs.readFileSync(SEEN_FILE, 'utf8').replace(/^﻿/, ''));
  const cutoff = Date.now() - SEEN_TTL_MS;
  for (const [k, ts] of Object.entries(rawSeen || {})) {
    if (typeof ts === 'number' && ts >= cutoff) {
      seenStore[k] = ts;
      seenJobs.add(k);
    }
  }
} catch (e) { }
const persistSeen = (key) => {
  if (!key) return;
  seenJobs.add(key);
  if (!LIVE) return; // dry runs keep their own in-memory list and don't pollute live seen-<site>.json
  seenStore[key] = Date.now();
  const entries = Object.entries(seenStore).slice(-2500);
  seenStore = Object.fromEntries(entries);
  try { fs.writeFileSync(SEEN_FILE, JSON.stringify(seenStore)); } catch (e) { }
};

(async () => {
  if (SCHEDULED && !LOGIN_MODE) {
    const hour = new Date().getHours();
    if (hour < ACTIVE_FROM || hour >= ACTIVE_UNTIL) {
      log(`Outside active hours (${ACTIVE_FROM}:00-${ACTIVE_UNTIL}:00) — skipping this run.`);
      return;
    }
    const jitterMs = Math.floor(Math.random() * 14 * 60 * 1000);
    log(`Scheduled run: waiting ${Math.round(jitterMs / 60000)} min before starting.`);
    await new Promise((r) => setTimeout(r, jitterMs));
  }
  if (!LOGIN_MODE && LIVE) {
    const required = ['name', 'email', 'phone', 'location', 'education', 'yearsOfExperience', 'skills', 'noticePeriod'];
    const missing = required.filter((k) => !String(CV[k] || '').trim());
    if (missing.length) {
      log(`ABORT: missing required .env profile fields for --live: ${missing.join(', ')}`);
      process.exit(1);
    }
  }
  if (!LOGIN_MODE && TARGET <= 0) {
    log(`Daily cap of ${DAILY_CAP} applications already reached (${dayState.count} today) — exiting.`);
    return;
  }
  const launch = () => chromium.launchPersistentContext(path.join(__dirname, site.profile), {
    channel: 'chrome',
    headless: false, // bot checks block headless; headed + minimised instead (same trick as naukri refresh)
    viewport: null,
    args: [
      '--disable-blink-features=AutomationControlled',
      '--disable-backgrounding-occluded-windows', // keep timers full-speed while minimised
      '--disable-renderer-backgrounding',
      '--disable-popup-blocking', // naukri script opens each job in a popup it controls
      '--window-size=1200,720',
      // A hidden run launches off-screen, because hiding can only happen once the
      // window exists — measured as a 1-3s flash of "about:blank - Google Chrome"
      // before the hide landed. --show and --minimize need a real on-screen origin
      // (Chrome otherwise reuses the old -32000 bounds saved in the profile).
      // show-windows.js moves a hidden window back into view before showing it.
      SHOW_WINDOW || MINIMIZE_ONLY || LOGIN_MODE
        ? '--window-position=0,0'
        : '--window-position=-32000,-32000',
    ],
  });

  // The window used to be parked at -32000,-32000. That hid it, but its taskbar
  // button then "restored" it to coordinates no monitor covers, so the run could
  // never be watched. Minimise instead: same out-of-the-way behaviour, but one
  // click on the taskbar brings it up. Pass --show to leave it on screen.
  // Hiding once at launch was not enough: the naukri script opens a job popup per job,
  // external applies open their own tabs, and each new window appears on screen. Sweep
  // continuously instead, so a run genuinely stays out of sight.
  //
  // The sweep is paused while show-windows.js has set its flag, so bringing the browser
  // up to watch it does not turn into a fight with a timer.
  let sweepTimer = null;
  const tuckAway = async (ctx) => {
    if (LOGIN_MODE || SHOW_WINDOW) return;
    const stow = MINIMIZE_ONLY ? minimizeBrowserWindows : hideBrowserWindows;
    const dir = path.join(__dirname, site.profile);
    const sweep = async () => {
      if (fs.existsSync(SHOW_FLAG)) return; // user asked to see it
      await stow(dir).catch(() => { });
    };
    await new Promise((r) => setTimeout(r, 1200)); // let the window actually exist
    await sweep();
    if (sweepTimer) clearInterval(sweepTimer);
    sweepTimer = setInterval(() => { sweep(); }, 4000);
    sweepTimer.unref?.();
    ctx.once('close', () => { if (sweepTimer) clearInterval(sweepTimer); });
  };

  if (LOGIN_MODE) {
    const ctx = await launch();
    const mainPage = ctx.pages()[0] || (await ctx.newPage());
    await mainPage.goto(site.loginUrl, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => { });
    log('Chrome is open — log in to the site, then CLOSE the browser window. The session is saved automatically.');
    await new Promise((res) => ctx.on('close', res));
    log('Login window closed. Session saved. Now test with: node auto-apply-runner.js ' + SITE_ARG);
    return;
  }

  log(`Starting. mode=${LIVE ? 'LIVE' : 'DRY RUN'} target=${TARGET} applications, max ${MAX_RUNTIME_MS / 60000} min`);
  const deadline = Date.now() + MAX_RUNTIME_MS;
  let submitted = 0;
  let skippedFit = 0;
  let lastActivity = Date.now();
  let lastSubmitAt = Date.now();
  let searchIdx = 0;
  let currentJob = null; // {key,title,company,link} of the job the page script is on
  // Only a final outcome is written to seen-<site>.json. Everything else comes back next run.
  const settle = (status, reason, job = currentJob) => {
    if (!LIVE || !job) return;
    if (ledger.record(job.key, status, { title: job.title, company: job.company, link: job.link, reason }).final) persistSeen(job.key);
  };
  let answers;
  let pendingJob = null; // details of the job currently being applied to, for the CSV
  let lastFitNote = '';
  const externalQueue = [];              // "Apply on company site" jobs, handled in Node
  // Tabs opened purely to read the site's applied-list. They are on the same origin as
  // the feed, so without this the supervisor would inject the apply script into them.
  const VERIFY_PAGES = new Set();
  const externalSeen = new Set();
  const extStats = { applied: 0, skipped: 0, failed: 0 };

  const isBusy = (p) => p.evaluate('!!window.__aaBusy').catch(() => false);

  let domHealthWarnings = 0;
  let challengeBlocked = false;

  const llmRouter = createLLMRouter({
    groqKey,
    groqModel,
    groqFastModel,
    nvidiaKey,
    nvidiaModel,
    geminiKey,
    geminiModel,
    log,
  });
  const askLLM = (prompt, opts) => llmRouter.askLLM(prompt, opts);
  answers = createAnswerEngine({
    CV,
    answersPath: path.join(__dirname, 'answers.json'),
    pendingPath: path.join(__dirname, 'pending-questions.json'),
    askLLM: llmRouter.hasProvider ? askLLM : null,
    log,
  });

  function buildInjection() {
    const remaining = Math.max(0, TARGET - submitted);
    const raw = fs
      .readFileSync(path.join(__dirname, site.script), 'utf8')
      .replace(/DRY_RUN: true/, `DRY_RUN: ${!LIVE}`)
      .replace(/MAX_APPLICATIONS: \d+/, `MAX_APPLICATIONS: ${remaining}`);
    // the console script reads its personal data from window.__APPLY_CONFIG (from .env),
    // so no PII lives in the injected script itself
    return `(async () => {
      if (window.__aaBusy) return; window.__aaBusy = true;
      window.__APPLY_CONFIG = ${JSON.stringify({ CV, runner: true, seen: [...seenJobs], remaining })};
      try { await ${raw}
      } finally { window.__aaBusy = false; }
    })()`;
  }

  /**
   * Look the job up in the site's own applied-list after submitting it.
   * Returns 'verified' | 'missing' | 'unknown' ('unknown' when the check itself could
   * not run, which must never be reported as a failed application).
   * Opens its own tab, registered in VERIFY_PAGES so the apply script is not injected
   * into it, and always closes it.
   */
  /**
   * Every /jobs/<id>-slug currently listed on the site's applied page.
   * Best-effort: an empty list simply means no seeding, never a failed run.
   */
  async function collectAppliedSlugs(context) {
    if (!site.appliedListUrl || !context) return [];
    let page;
    try {
      page = await context.newPage();
      VERIFY_PAGES.add(page);
      await page.goto(site.appliedListUrl, { waitUntil: 'domcontentloaded', timeout: 45000 });
      // Wait for actual application rows (not just the static "Ongoing"/"Archived" tab headers).
      await page.waitForFunction(
        () => document.querySelectorAll('a[href*="/jobs/applications/"]').length > 2 ||
          /No applications yet|You haven.t applied/i.test(document.body.innerText),
        { timeout: 30000 }
      ).catch(() => { });
      await page.waitForTimeout(2000);
      return await page.evaluate(() =>
        [...new Set([...document.querySelectorAll('a[href*="/jobs/applications/"]')]
          .map((a) => (a.getAttribute('href') || '').match(/\/jobs\/applications\/\d+-(\d+)/))
          .filter(Boolean).map((m) => '/jobs/' + m[1]))]
      );
    } catch (e) {
      log(`  (could not read applied list: ${String(e.message || e).split(String.fromCharCode(10))[0].slice(0, 80)})`);
      return [];
    } finally {
      if (page) { VERIFY_PAGES.delete(page); await page.close().catch(() => { }); }
    }
  }

  async function verifyInAppliedList(job, context) {
    if (!site.appliedListUrl || !job || !context) return 'unknown';
    let page;
    try {
      page = await context.newPage();
      VERIFY_PAGES.add(page);
      const id = ((job.link || '').match(/\/jobs\/(\d+)/) || [])[1] || '';
      const company = (job.company || '').trim();
      const checkOnce = async (waitMs) => {
        await page.goto(site.appliedListUrl, { waitUntil: 'domcontentloaded', timeout: 45000 });
        await page.waitForFunction(
          () => [...document.querySelectorAll('a[href*="/jobs/applications/"]')].some((a) => /\/jobs\/applications\/\d+-\d+/.test(a.getAttribute('href') || '')) ||
            /No applications yet|You haven.t applied/i.test(document.body.innerText),
          { timeout: 30000 }
        ).catch(() => { });
        await page.waitForTimeout(waitMs);
        return page.evaluate(([id, company]) => {
          const links = [...document.querySelectorAll('a[href*="/jobs/applications/"]')]
            .map((a) => a.getAttribute('href') || '')
            .filter((h) => /\/jobs\/applications\/\d+-\d+/.test(h));
          const text = document.body.innerText;
          if (!links.length && !/No applications yet|You haven.t applied/i.test(text)) return 'unknown';
          if (id && links.some((h) => h.endsWith('-' + id) || h.includes('-' + id + '?'))) return 'verified';
          if (company.length > 2 && text.toLowerCase().includes(company.toLowerCase())) return 'verified';
          if (!id && !company) return 'unknown';
          return 'missing';
        }, [id, company]);
      };
      let status = await checkOnce(3000);
      if (status === 'missing') {
        // Give Wellfound's backend a moment to index the newly submitted application, then retry once.
        await page.waitForTimeout(8000);
        status = await checkOnce(3000);
      }
      return status;
    } catch (e) {
      log(`  (verification error: ${String(e.message || e).split('\n')[0].slice(0, 90)})`);
      return 'unknown';
    } finally {
      if (page) { VERIFY_PAGES.delete(page); await page.close().catch(() => { }); }
    }
  }

  // Every full navigation wipes window.__aaBusy, so a page that keeps navigating
  // (role/* search pages navigate on every job click) used to get a fresh script
  // injected each time — four instances raced, and the human-pace delay vanished.
  // One injection per 20s per run is plenty; the script itself loops internally.
  const lastInjectByPage = new WeakMap();
  const inject = async (page) => {
    const prev = lastInjectByPage.get(page) || 0;
    if (Date.now() - prev < 10000) return;
    lastInjectByPage.set(page, Date.now());
    await page.evaluate(buildInjection()).catch(() => { }); // navigation mid-run is normal
  };

  function wire(page) {
    page.on('framenavigated', (frame) => {
      if (frame === page.mainFrame()) lastInjectByPage.delete(page);
    });
    page.on('console', (msg) => {
      const text = msg.text();
      if (!/auto-apply/.test(text)) return;
      lastActivity = Date.now();
      const clean = text.replace(/%c\[auto-apply\]\s*\S*/, '').trim();
      log('  ' + clean.slice(0, 160));

      if (/CLOUDFLARE_CHALLENGE/.test(clean)) {
        challengeBlocked = true;
        page.screenshot({ path: path.join(__dirname, `dom-health-${SITE_ARG}.png`) }).catch(() => { });
        notifyAlert(`Auto-Apply [${SITE_ARG}] verification required`, 'Challenge detected — stopping run cleanly so the account is not rate-limited.', { webhookUrl: alertWebhookUrl, desktop: true });
      }
      if (/DOM_HEALTH:/.test(clean)) {
        domHealthWarnings++;
        page.screenshot({ path: path.join(__dirname, `dom-health-${SITE_ARG}.png`) }).catch(() => { });
        if (domHealthWarnings === 2) {
          notifyAlert(`Auto-Apply [${SITE_ARG}] DOM warning`, clean, { webhookUrl: alertWebhookUrl, desktop: SCHEDULED });
        }
      }

      // Structured metadata emitted synchronously by site scripts right before submitting (eliminates setTimeout races).
      if (clean.startsWith('JOB_META:')) {
        try {
          const meta = JSON.parse(clean.slice('JOB_META:'.length).trim());
          const jdBody = String(meta.jd || '');
          const fitPrefix = meta.fit ? `[Fit ${meta.fit}] ` : lastFitNote;
          pendingJob = {
            title: String(meta.title || pendingJob?.title || '').trim(),
            company: String(meta.company || pendingJob?.company || '').trim(),
            link: String(meta.link || pendingJob?.link || '').trim(),
            salary: String(meta.salary || pendingJob?.salary || '').trim(),
            skills: matchSkills(`${meta.title || ''} ${jdBody}`),
            jd: (jdBody.startsWith('[Fit ') ? '' : fitPrefix) + jdBody,
          };
          lastFitNote = '';
        } catch (e) { }
        return;
      }

      if (clean.startsWith('JOB_OUTCOME:')) {
        try {
          const o = JSON.parse(clean.slice('JOB_OUTCOME:'.length));
          settle(o.status, o.reason);
        } catch (e) { }
        return;
      }

      if (/JD fit skip/.test(clean)) skippedFit++;
      const fitMatch = clean.match(/JD fit ok \((\d+\/10[^)]*)\)/);
      if (fitMatch) {
        lastFitNote = `[Fit ${fitMatch[1]}] `;
        if (pendingJob && !String(pendingJob.jd || '').startsWith('[Fit ')) {
          pendingJob.jd = lastFitNote + (pendingJob.jd || '');
        }
      }

      // snapshot the wizard whenever it can't proceed, so the blocking field is visible
      if (/no Continue\/Submit button found|no Send button found/.test(clean)) {
        page.screenshot({ path: path.join(__dirname, `blocked-step-${SITE_ARG}.png`) }).catch(() => { });
      }

      // "▶ Applying: <title> @ <company>" (wellfound) / "▶ Opening: <title>" (indeed)
      const m = clean.match(/▶ (?:Applying|Opening)[^:]*: (.+)/);
      if (m) {
        const [main, link, cardSalary] = m[1].split(' | ');
        const atParts = main.split(' @ ');
        const company = atParts.length > 1 ? atParts.pop() : ''; // company is after the LAST ' @ ' — titles may contain '@'
        const title = atParts.join(' @ ');
        // Key on the numeric job id alone. Keying on the full slug meant an id seeded
        // from the applied list (/jobs/4662968) never matched a feed link
        // (/jobs/4662968-software-engineer), so seeding had no effect.
        const idm = (link || main).match(/\/jobs\/(\d+)/);
        const jkm = (link || '').match(/[?&]jk=([a-f0-9]+)/i);
        const slug = idm ? '/jobs/' + idm[1] : (jkm ? 'jk:' + jkm[1] : ((link || '').split('?')[0] || undefined));
        if (slug) seenJobs.add(slug); // this run only; settle() decides whether it is permanent
        currentJob = slug ? { key: slug, title: title.trim(), company: company.trim(), link: (link || '').trim() } : null;
        pendingJob = { title: title.trim(), company: (company || '').replace(/^\?$/, '').trim(), link: (link || '').trim(), salary: (cardSalary || '').trim(), skills: '', jd: lastFitNote };
        lastFitNote = '';
        // scrape details once the job pane/description has rendered
        setTimeout(() => {
          page.evaluate(() => {
            const q = (s) => document.querySelector(s)?.textContent?.trim() || '';
            return {
              company: (document.body.innerText.match(/Apply to (.{2,60})/) || [])[1]?.trim() ||
                q('[data-testid="inlineHeader-companyName"]') || q('[data-company-name]') ||
                q('.jd-header-comp-name a') || q('[class*="comp-name" i] a') || q('a[href^="/company/"]'),
              salary: q('#salaryInfoAndJobType') || q('[data-testid*="salary" i]') ||
                (document.body.innerText.match(/(?:₹|\$)\s?[\d,.]+(?:\s?-\s?(?:₹|\$)?[\d,.]+)?[^\n]{0,30}/) || [''])[0],
              jd: (q('#jobDescriptionText') || q('[class*="jobDescription" i]') || q('[class*="description" i]')).slice(0, 1200),
            };
          }).then((d) => {
            if (!d || !pendingJob) return;
            pendingJob.company = pendingJob.company || d.company;
            pendingJob.salary = pendingJob.salary || d.salary;
            const prefix = pendingJob.jd && pendingJob.jd.startsWith('[Fit ') ? pendingJob.jd : '';
            pendingJob.jd = prefix + d.jd;
            pendingJob.skills = matchSkills(pendingJob.title + ' ' + d.jd);
          }).catch(() => { });
        }, SITE_ARG === 'indeed' ? 6000 : 2000); // indeed pane loads slower; wellfound modal closes fast
      }

      // "🔗 EXTERNAL | <title> | <href>" — the console script can't cross origins,
      // so queue it and let applyExternal() drive the company site from Node.
      const ext = clean.match(/🔗 EXTERNAL \| (.+) \| (\S+)/);
      if (ext && !externalSeen.has(ext[2])) {
        externalSeen.add(ext[2]);
        externalQueue.push({ title: ext[1].trim(), href: ext[2].trim() });
      }

      if (site.submittedRe.test(text)) {
        submitted++;
        lastSubmitAt = Date.now();
        log(`==> ${submitted}/${TARGET} this run (${dayState.count + (LIVE ? 1 : 0)}/${DAILY_CAP} today)`);
        if (LIVE) { // dry runs don't pollute the CSV or the daily count
          bumpDayCount();
          settle('applied');
          const applied = currentJob;
          const job = pendingJob || { title: 'unknown' };
          if (!site.appliedListUrl) {
            job.verified = 'n/a';
            try { logApplication(job); } catch (e) { log('CSV write failed: ' + e.message); }
          } else {
            // Verify against the site's own applied-list before writing the CSV row, so
            // the CSV records what actually registered rather than what we hoped did.
            verifyInAppliedList(job, page.context()).then((v) => {
              job.verified = v;
              if (v === 'verified') log(`  ✔ verified — job is in ${SITE_ARG}'s applied list`);
              else if (v === 'missing') {
                log(`  ❌ NOT in ${SITE_ARG}'s applied list — the submission did not register`);
                settle('manual', 'submitted but not in applied list', applied);
              }
              else log('  ? verification unavailable — CSV row marked unverified');
              try { logApplication(job); } catch (e) { log('CSV write failed: ' + e.message); }
            });
          }
        }
        pendingJob = null;
      }
    });
    page.on('load', async () => {
      if (VERIFY_PAGES.has(page)) return; // verification tab: same origin, must stay untouched
      if (!site.injectOn(page.url())) return;
      lastActivity = Date.now();
      // daily reset of the console script's submit counter (persists in localStorage)
      if (site.storeKey) {
        await page.evaluate(([key, today]) => {
          try {
            const s = JSON.parse(localStorage.getItem(key) || '{}');
            if (s.day !== today) {
              s.day = today; s.submitted = 0; s.applied = 0;
              s.seen = (s.seen || []).slice(-2000);
              s.seenDry = (s.seenDry || []).slice(-2000); // dry runs keep their own list
              localStorage.setItem(key, JSON.stringify(s));
            }
          } catch (e) { }
        }, [site.storeKey, new Date().toDateString()]).catch(() => { });
      }
      await inject(page);
    });
  }

  // One browser session. Returns as soon as it stops making progress (searches
  // exhausted, page wedged, crash) — the caller then closes and reopens the browser.
  async function session() {
    const ctx = await launch();
    // Run LLM calls in Node so browser CSP/CORS never blocks requests and NVIDIA_KEY stays server-side.
    const llmFast = llmRouter.hasProvider ? (p) => askLLM(p, { fast: true }) : null;
    const llmSmart = llmRouter.hasProvider ? (p) => askLLM(p, { fast: false }) : null;
    if (llmSmart) {
      await ctx.exposeFunction('__aaAskLLM', llmSmart).catch(() => { });
    }
    await ctx.exposeFunction('__aaScoreJob', (job) =>
      scoreJobFit(job || {}, { CV, minFitScore, askLLM: llmFast })
    ).catch(() => { });
    await ctx.exposeFunction('__aaAnswer', (q) =>
      answers.answer({ ...(q || {}), site: SITE_ARG, job: currentJob?.link })
    ).catch(() => { });
    await tuckAway(ctx);

    // Seed the seen-list from the site's own applied list. The in-page list lives in
    // localStorage that wellfound's role/job pages do not share across navigations, and
    // Node's copy resets whenever the browser is reopened — so a restarted run walked
    // straight back into jobs it had already applied to (observed re-opening the Edmo
    // job it applied to 20 minutes earlier). Those cost a full cycle each and produce
    // no application, which then trips the "3 fruitless cycles" restart, which resets
    // the list again. Seeding from the authoritative list breaks that loop.
    if (site.appliedListUrl && !LOGIN_MODE) {
      const before = seenJobs.size;
      const found = await collectAppliedSlugs(ctx);
      for (const slug of found) seenJobs.add(slug);
      if (seenJobs.size > before) log(`Seeded ${seenJobs.size - before} already-applied jobs from ${site.appliedListUrl}`);
    }
    const mainPage = ctx.pages()[0] || (await ctx.newPage());
    lastActivity = Date.now();
    lastSubmitAt = Date.now();
    let fruitless = 0;            // consecutive script cycles that applied to nothing
    let submittedAtCycle = submitted;
    try {
      ctx.pages().forEach(wire);
      ctx.on('page', wire);

      await mainPage.goto(site.searches[searchIdx] || site.searches[0], { waitUntil: 'domcontentloaded', timeout: 60000 });
      // not logged in? every flow needs a session — bail with a clear message
      await mainPage.waitForTimeout(8000);
      const authState = await mainPage.evaluate(() => {
        const text = (document.body.innerText || '').slice(0, 3000);
        const title = document.title || '';
        const isChallenge = /additional verification required|just a moment\.\.\.|verify you are human|checking your browser/i.test(text + ' ' + title);
        const hasAccountIcon = !!document.querySelector(
          'a[href*="/myjobs" i], a[href*="messages" i], [data-gnav-element-name="Profile"], [aria-label*="profile" i], [aria-label*="account" i], img[alt*="avatar" i], [data-test*="Avatar" i]'
        );
        const hasSignInCta = [...document.querySelectorAll('a, button')].some((el) => /^(?:sign in|log in)$/i.test((el.textContent || '').trim()));
        return { isChallenge, hasAccountIcon, hasSignInCta, looksLoggedOut: !hasAccountIcon && hasSignInCta };
      }).catch(() => ({ isChallenge: false, looksLoggedOut: false }));
      if (authState.isChallenge) {
        challengeBlocked = true;
        const warnMsg = 'Verification/Cloudflare challenge detected — stopping cleanly. Complete verification manually via: node auto-apply-runner.js ' + SITE_ARG + ' login';
        log(warnMsg);
        await mainPage.screenshot({ path: path.join(__dirname, `dom-health-${SITE_ARG}.png`) }).catch(() => { });
        await notifyAlert(`Auto-Apply [${SITE_ARG}] verification required`, warnMsg, { webhookUrl: alertWebhookUrl, desktop: true });
        return;
      }
      if (authState.looksLoggedOut) {
        const warnMsg = 'WARNING: page looks logged-out. If runs keep finding 0 jobs, run: node auto-apply-runner.js ' + SITE_ARG + ' login';
        log(warnMsg);
        await notifyAlert(`Auto-Apply [${SITE_ARG}] needs attention`, warnMsg, { webhookUrl: alertWebhookUrl, desktop: SCHEDULED });
      }
      await inject(mainPage);

      // Supervisor: re-inject the search tab when idle, close finished form tabs,
      // rotate searches on inactivity, stop on target/time or verification challenge.
      const idleSince = new WeakMap();
      while (submitted < TARGET && Date.now() < deadline && !challengeBlocked) {
        await new Promise((r) => setTimeout(r, 12000));

        const pages = ctx.pages();
        let anyBusy = false;
        for (const p of pages) {
          // A verification tab is same-origin with the feed, so both close-rules below
          // match it. Closing it mid-check made verifyInAppliedList() throw and report
          // "verification unavailable" for an application that had in fact registered.
          if (VERIFY_PAGES.has(p)) continue;
          if (await isBusy(p)) anyBusy = true;
          // finished smartapply/form tabs: close them so tabs don't pile up
          if (p !== mainPage && /smartapply|\/apply/.test(p.url())) {
            if (await isBusy(p)) idleSince.delete(p);
            else if (!idleSince.has(p)) idleSince.set(p, Date.now());
            else if (Date.now() - idleSince.get(p) > 30000) await p.close().catch(() => { });
          }
          // live mode: after submit the form tab returns to search — close that duplicate search tab
          if (p !== mainPage && site.injectOn(p.url()) && !/smartapply|\/apply/.test(p.url()) && !(await isBusy(p))) {
            await p.close().catch(() => { });
          }
        }

        // Work the external queue whenever the in-page script is idle, so the two
        // never drive the browser at the same time.
        while (site.externalApply && !anyBusy && externalQueue.length && submitted < TARGET && Date.now() < deadline) {
          const job = externalQueue.shift();
          log(`🔗 external: ${job.title}`);
          const res = await applyExternal(ctx, job, { CV, live: LIVE, resumePath: RESUME_PATH, log });
          lastActivity = Date.now();
          log(`   ${res.status}: ${res.detail}`);
          if (res.status === 'applied' || res.status === 'would-apply') {
            extStats.applied++;
            submitted++;
            log(`==> ${submitted}/${TARGET} this run (${dayState.count + (LIVE ? 1 : 0)}/${DAILY_CAP} today)`);
            if (LIVE) {
              bumpDayCount();
              try { logApplication({ title: job.title, company: '', salary: '', skills: matchSkills(job.title), link: job.href, jd: 'external (company site)' }); }
              catch (e) { log('CSV write failed: ' + e.message); }
            }
          } else extStats[res.status === 'skipped' ? 'skipped' : 'failed']++;
          await new Promise((r) => setTimeout(r, 20000 + Math.random() * 25000)); // human-ish gap
        }

        if (!anyBusy) {
          if (Date.now() - lastActivity > IDLE_ROTATE_MS || Date.now() - lastSubmitAt > IDLE_ROTATE_MS) {
            searchIdx++;
            if (searchIdx >= site.searches.length) { log('All searches exhausted for today.'); searchIdx = 0; break; }
            fruitless = 0;
            lastActivity = Date.now();
            lastSubmitAt = Date.now();
            log(`Rotating to next search: ${site.searches[searchIdx]}`);
            await mainPage.goto(site.searches[searchIdx], { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => { });
            await inject(mainPage);
          } else {
            // Re-injecting forever in a wedged browser looks like progress but isn't:
            // a bot-check, a dead SPA or a stale session produce the same "script ran,
            // applied nothing" cycle every time. Rotate searches first; only restart the
            // browser after all searches have been tried.
            if (submitted === submittedAtCycle) {
              if (++fruitless >= 3) {
                searchIdx++;
                if (searchIdx < site.searches.length) {
                  fruitless = 0;
                  lastActivity = Date.now();
                  lastSubmitAt = Date.now();
                  log(`No applications in 3 cycles — rotating to next search: ${site.searches[searchIdx]}`);
                  await mainPage.goto(site.searches[searchIdx], { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => { });
                  await inject(mainPage);
                  continue;
                }
                searchIdx = 0;
                log('No applications across searches — closing the browser and reopening.');
                return;
              }
            } else { fruitless = 0; submittedAtCycle = submitted; }
            await inject(mainPage); // continue with next job on this page
          }
        }
      }
    } finally {
      await ctx.close().catch(() => { });
    }
  }

  // Close-and-reopen loop: a session that ends early (feed exhausted, tab wedged,
  // browser crash) costs a fresh browser, not the run. `submitted` and `deadline`
  // live outside, so restarts resume toward the same 30 rather than starting over.
  for (let attempt = 1; submitted < TARGET && Date.now() < deadline; attempt++) {
    if (attempt > 1) log(`↻ Reopening browser (attempt ${attempt}/${MAX_RESTARTS}) — ${submitted}/${TARGET} done so far`);
    try {
      await session();
    } catch (e) {
      const msg = String(e && e.message || e).split('\n')[0];
      log('session ended with an error: ' + msg);
      // A previous Chrome still holding the profile is a wait-it-out problem, not a
      // dead run — don't spend one of the 8 restarts (and 8 of them burned in 2 min).
      if (/already in use|Opening in existing browser/i.test(msg)) {
        attempt--;
        log('profile still locked by another Chrome — waiting 30s');
        await new Promise((r) => setTimeout(r, 30000));
        continue;
      }
    }
    if (challengeBlocked) { log('Stopping restarts — manual verification is required.'); break; }
    if (submitted >= TARGET || Date.now() >= deadline) break;
    if (attempt >= MAX_RESTARTS) { log(`Stopping after ${MAX_RESTARTS} browser restarts — no more jobs to apply to.`); break; }
    await new Promise((r) => setTimeout(r, 15000)); // let the profile lock clear before relaunching
  }

  const summary = `Finished: ${submitted}/${TARGET} applications ${LIVE ? 'submitted' : 'simulated (dry run)'}, ${skippedFit} skipped by JD fit gate.`;
  log(summary);
  const waiting = answers.unanswered();
  if (waiting) {
    const msg = `${waiting} screening question(s) need your answer in pending-questions.json`;
    log(msg);
    await notifyAlert(`Auto-Apply [${SITE_ARG}] needs answers`, msg, { webhookUrl: alertWebhookUrl, desktop: SCHEDULED });
  }
  if (site.externalApply) {
    log(`External (company site): ${extStats.applied} applied, ${extStats.skipped} skipped (account required / not a form), ` +
      `${extStats.failed} failed, ${externalQueue.length} left in queue.`);
  }
  await notifyAlert(`Auto-Apply [${SITE_ARG}] finished`, summary, { webhookUrl: alertWebhookUrl, desktop: SCHEDULED && LIVE });
})().catch((e) => { log('FATAL: ' + e.message.split('\n')[0]); process.exit(1); });

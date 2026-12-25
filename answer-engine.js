/**
 * One answer engine for every site.
 *
 * The rule: answers come ONLY from facts you wrote down (.env + answers.json).
 * A question it cannot answer is never guessed. It is saved to pending-questions.json,
 * you fill in "answer" once, and the job is retried on the next run.
 * The LLM is used only for open-ended writing ("why us?"), never for facts.
 */
const fs = require('fs');

const norm = (s) => String(s || '').toLowerCase()
  .replace(/&/g, ' and ').replace(/[*?!:"'’()\[\],]/g, ' ').replace(/\s+/g, ' ').trim();

/** Radio/fieldset text often arrives as "Willing to relocate?YesNo": strip the options back off. */
function cleanQuestion(question, options = []) {
  let q = String(question || '').replace(/\s+/g, ' ').trim();
  let changed = true;
  while (changed) {
    changed = false;
    for (const o of options) {
      const t = String(o).trim();
      if (t && q.length > t.length && q.toLowerCase().endsWith(t.toLowerCase())) {
        q = q.slice(0, -t.length).trim();
        changed = true;
      }
    }
  }
  return q.replace(/\s*\*+$/, '').trim();
}

const writeJsonAtomic = (file, value) => {
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2));
  fs.renameSync(tmp, file);
};

const readJson = (file) => {
  if (!file || !fs.existsSync(file)) return {};
  const raw = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '').trim();
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch (e) {
    // Never continue with a broken file: we would overwrite the answers you typed.
    throw new Error(`${file} is not valid JSON (${e.message}). Fix it and run again.`);
  }
};

const bool = (v) => (v === true || v === false ? { kind: 'bool', value: v } : null);
const num = (v) => (v === null || v === undefined || v === '' || !Number.isFinite(Number(v)) ? null : { kind: 'number', value: Number(v) });
const text = (v) => (v === null || v === undefined || String(v).trim() === '' ? null : { kind: 'text', value: String(v).trim() });

/** Turn whatever you typed into an answer: "yes" -> boolean, "3" -> number, anything else -> text. */
function typed(v) {
  if (typeof v === 'boolean') return bool(v);
  if (typeof v === 'number') return num(v);
  const s = String(v).trim();
  if (/^(yes|y|true)$/i.test(s)) return bool(true);
  if (/^(no|n|false)$/i.test(s)) return bool(false);
  if (/^\d+(\.\d+)?$/.test(s)) return num(s);
  return text(s);
}

const SKILL_ALIASES = {
  javascript: /javascript|(?<!(?:node|react|next|vue|express|angular)[\s.\-]?)\bjs\b/,
  react: /\breact(?!\s*native)(?:[\s.]?js)?\b/,
  'react native': /react\s*native/,
  node: /\bnode(?:[\s.]?js)?\b/,
  express: /\bexpress(?:[\s.]?js)?\b/,
  mongodb: /\bmongo(?:\s?db)?\b/,
  html: /\bhtml5?\b/,
  css: /\bcss3?\b/,
  typescript: /typescript/,
  java: /\bjava\b/,
  python: /\bpython\b/,
  sql: /\b(?:my)?sql\b|postgres/,
  angular: /\bangular/,
  'spring boot': /spring\s*boot/,
  aws: /\baws\b|amazon web services/,
  docker: /\bdocker\b/,
  php: /\bphp\b/,
  '.net': /\.net\b|\bc#/,
};

function mentionedSkills(q, skillYears) {
  const found = Object.keys(SKILL_ALIASES).filter((k) => SKILL_ALIASES[k].test(q));
  for (const k of Object.keys(skillYears)) {
    const esc = k.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (!found.includes(k) && !SKILL_ALIASES[k] && new RegExp(`(^|[^a-z0-9])${esc}($|[^a-z0-9])`).test(q)) found.push(k);
  }
  return found;
}

const noticeDays = (s) => {
  const v = String(s || '').toLowerCase();
  if (/immediate/.test(v)) return 0;
  const m = v.match(/(\d+)\s*(day|week|month)?/);
  if (!m) return null;
  return Number(m[1]) * (m[2] === 'month' ? 30 : m[2] === 'week' ? 7 : 1);
};

/** "1-3 years" -> [1,3]; "Less than 1" -> [0,0.999]; "2+" -> [2,inf]; "2 months" (days mode) -> [60,60]. */
function optionRange(option, asDays) {
  const o = String(option).toLowerCase().replace(/[–—]/g, '-');
  if (/fresher|immediate|no experience/.test(o)) return [0, 0];
  const unit = asDays ? (/month/.test(o) ? 30 : /week/.test(o) ? 7 : 1) : 1;
  const nums = (o.match(/\d+(\.\d+)?/g) || []).map((n) => Number(n) * unit);
  if (!nums.length) return null;
  if (nums.length >= 2) return [nums[0], nums[1]];
  const n = nums[0];
  if (/less than|under|below|<(?!=)/.test(o)) return [0, n - 0.001];
  if (/or less|or fewer|up ?to|within|<=/.test(o)) return [0, n];
  if (/more than|above|over|>(?!=)/.test(o)) return [n + 0.001, Infinity];
  if (/\+|or more|and above|>=/.test(o)) return [n, Infinity];
  return [n, n];
}

const NEGATIVE = /\b(no|not|never|unwilling|disagree|don'?t|cannot|can'?t)\b/i;
const POSITIVE = /\b(yes|willing|agree|open|ready|comfortable|i am|i can|i have)\b/i;
const only = (list) => (list.length === 1 ? list[0] : -1);

/** Index of the option that says the same thing as the answer, or -1. Ambiguity is -1. */
function matchOption(options, ans, { asDays = false } = {}) {
  const opts = options.map((o) => String(o).trim());
  const idx = opts.map((_, i) => i);
  if (ans.kind === 'bool') {
    const direct = idx.find((i) => (ans.value ? /^yes\b/i : /^no\b/i).test(opts[i]));
    if (direct !== undefined) return direct;
    return only(idx.filter((i) => (ans.value ? POSITIVE.test(opts[i]) && !NEGATIVE.test(opts[i]) : NEGATIVE.test(opts[i]))));
  }
  if (ans.kind === 'number') {
    let best = -1;
    let width = Infinity;
    idx.forEach((i) => {
      const r = optionRange(opts[i], asDays);
      if (r && ans.value >= r[0] && ans.value <= r[1] && (best < 0 || r[1] - r[0] < width)) {
        best = i;
        width = r[1] - r[0];
      }
    });
    return best;
  }
  let want = norm(ans.value);
  if (/^b\.?\s?tech|bachelor of (technology|engineering)/.test(want)) {
    const i = idx.find((k) => /\bb\.?\s?tech\b|\bb\.?e\b|bachelor of (technology|engineering)/i.test(opts[k]));
    if (i !== undefined) return i;
  }
  if (/^bengal|^bangalore/.test(want)) {
    const i = idx.find((k) => /bengaluru|bangalore/i.test(opts[k]));
    if (i !== undefined) return i;
  }
  const exact = idx.find((i) => norm(opts[i]) === want);
  if (exact !== undefined) return exact;
  // whole-word containment both ways, so "male" never matches "female"
  const has = (a, b) => b.length > 1 && ` ${a} `.includes(` ${b} `);
  return only(idx.filter((i) => has(norm(opts[i]), want) || has(want, norm(opts[i]))));
}

/**
 * The fact rules. Returns {kind, value} or null (= "I don't know").
 * Order matters: the first rule that claims a question decides it, even if the answer is null.
 */
function fromFacts(q, { CV, data, site, options }) {
  const f = data.facts || {};
  const skills = data.skillYears || {};
  const city = String(CV.location || '').split(',')[0].trim().toLowerCase();
  const yesNo = options.some((o) => /^(yes|no)\b/i.test(o));

  if (/password|\botp\b|aadhaar|aadhar|\bpan (card|number|no)\b|passport|bank account/.test(q)) return null;
  if (/\bbond\b|service agreement|security deposit|pay (for )?(the )?training|cheque/.test(q)) return bool(f.willingToSignBond ?? false);

  // "Any problem with relocating?" flips the meaning of Yes: let a human read it.
  if (/\b(any (problem|issue|concern|objection|difficulty)|unable|unwilling|not willing|restriction)/.test(q)) return null;

  // Willingness questions can be compound ("relocate and work night shifts?"): every part must hold.
  if (!/experience|currently|current location/.test(q) || /willing|relocat/.test(q)) {
    const asked = [
      [/relocat|move to|shift to/, f.openToRelocate],
      [/night shift|rotational shift|us shift/, f.willingNightShift],
      [/6 days|six days|saturday/, f.willingSixDays],
      [/work from (the |our )?office|on.?site|in.?office|hybrid|commut|\bwfo\b|in.?person/, f.openToOnsite],
      [/remote|work from home|\bwfh\b/, f.openToRemote],
    ].filter(([re]) => re.test(q)).map(([, value]) => value);
    if (asked.length) {
      if (/assistance|allowance|package|support|reimburse|preferred|which/.test(q)) return null;
      if (asked.includes(false)) return bool(false);
      return asked.every((v) => v === true) ? bool(true) : null;
    }
  }

  // Not just "authori": "do you authorize a background check?" is consent, not work authorisation.
  if (/authori[sz](ed|ation) to work|work authori[sz]|legally authori[sz]|visa|sponsorship|right to work|work permit|citizen/.test(q)) {
    const countries = [
      ['united states', /united states|\busa\b|\bu\.s\b|\bin (the )?us\b/], ['united kingdom', /united kingdom|\buk\b/],
      ['canada', /canada/], ['australia', /australia/], ['germany', /germany/], ['europe', /europe|\beu\b/],
      ['singapore', /singapore/], ['uae', /\buae\b|dubai|emirates/], ['india', /\bindian?\b/],
    ];
    const country = (countries.find(([, re]) => re.test(q)) || [])[0] || (site === 'naukri' || site === 'indeed' ? 'india' : '');
    if (!country) return null;
    const allowed = (f.authorizedCountries || []).map((c) => c.toLowerCase()).includes(country);
    return bool(/sponsor/.test(q) ? !allowed : allowed);
  }

  if (/\bpf\b|provident fund|\buan\b/.test(q)) return /number|\bno\.|balance/.test(q) ? null : bool(f.hasPfAccount);
  if (/backlog|arrear/.test(q)) return bool(f.hasActiveBacklogs);
  if (/\brate\b|rating|scale (of|from)|out of (5|10)\b|on a scale/.test(q)) {
    const subject = Object.keys(data.ratings || {}).find((k) => q.includes(k.toLowerCase()))
      || mentionedSkills(q, data.ratings || {}).find((k) => (data.ratings || {})[k] != null);
    const outOf10 = subject ? Number(data.ratings[subject]) : NaN;
    if (!Number.isFinite(outOf10)) return null;
    const stated = q.match(/(?:scale of|out of|to|-)\s*(?:1\s*(?:to|-)\s*)?(10|5)\b/);
    const optionMax = Math.max(0, ...options.map(Number).filter(Number.isFinite));
    const scale = stated ? Number(stated[1]) : optionMax === 5 || optionMax === 10 ? optionMax : 0;
    return scale ? num(Math.round((outOf10 * scale) / 10)) : null;
  }

  if (/notice period|how soon|when (can|could) you (start|join)|days.*to join|(join|start) (within|immediately|in)|immediate(ly)? join|joining|available to (join|start)|start date/.test(q)) {
    const days = noticeDays(CV.noticePeriod);
    if (days === null) return null;
    const within = q.match(/(?:within|in)\s+(\d+)\s*(day|week|month)/);
    if (within) return bool(days <= Number(within[1]) * (within[2] === 'month' ? 30 : within[2] === 'week' ? 7 : 1));
    if (/immediate(ly)? (joiner|join|start)|(join|start) immediately/.test(q)) return bool(days === 0);
    return { kind: 'number', value: days, asDays: true, freeText: CV.noticePeriod };
  }

  if (/(ctc|salary|compensation|stipend)/.test(q) && /current|expected|desired|expectation|present|last drawn/.test(q)) {
    // .env values are in LPA. A monthly or rupee question would be off by orders of magnitude.
    if (/month|rupees|\binr\b|₹|stipend|\busd\b|\$/.test(q)) return null;
    const expected = /expected|desired|expectation/.test(q);
    const raw = String((expected ? CV.expectedCTC : CV.currentCTC) || '').split('-')[0];
    return expected && !(Number(raw) > 0) ? null : num(raw);
  }

  if (/experience|how (many|long).*year|\byears?\b.*\b(in|with|of)\b|(familiar|proficient|hands.?on) (with|in)|do you know/.test(q)) {
    const found = mentionedSkills(q, skills);
    const threshold = q.match(/(\d+(?:\.\d+)?)\s*\+?\s*(?:or more\s*)?(?:years?|yrs?)/);
    let years;
    if (found.length) {
      const values = found.map((k) => skills[k]);
      if (values.some((v) => v === null || v === undefined)) return null;
      years = Math.min(...values.map(Number));
    } else {
      // Only a generic "total experience" question may use your total. "Years in Salesforce" may not.
      // Every "in/with X" or "years of X" must be generic, wherever it sits in the sentence.
      const subjects = [...q.matchAll(/(?=\b(?:in|with|on|as|years? of)\s+([a-z.#+]+))/g)].map((m) => m[1]);
      const generic = subjects.every((w) => /^(work|total|professional|relevant|overall|full.?time|industry|software|it|experience|years)$/.test(w));
      if (!generic) return null;
      years = data.totalExperienceYears;
    }
    if (years === null || years === undefined) return null;
    const range = q.match(/(\d+(?:\.\d+)?)\s*(?:-|to)\s*(\d+(?:\.\d+)?)\s*(?:years?|yrs?)/);
    if (range && yesNo) return bool(Number(years) >= Number(range[1]) && Number(years) <= Number(range[2]));
    if (threshold && !range) return bool(Number(years) >= Number(threshold[1]));
    return yesNo ? bool(Number(years) > 0) : num(years);
  }

  if (/currently (located|residing|living|based|staying)|are you (based|located|residing|living|staying)|where are you|current (location|city)/.test(q)) {
    if (yesNo) return city ? bool(q.includes(city)) : null;
    return text(CV.location);
  }
  if (/bachelor/.test(q) && yesNo) return /b\.?\s?tech|b\.?e\b|bachelor|\bbca\b|b\.?sc/i.test(CV.education || '') ? bool(true) : null;

  if (/\b(10th|x th|class (x|10)|ssc|matric)\b/.test(q)) return num(f.tenthPercentage);
  if (/\b(12th|xii|class 12|hsc|intermediate)\b/.test(q)) return num(f.twelfthPercentage);
  if (/\bc?gpa\b/.test(q)) return num(CV.cgpa);
  if (/percentage|marks|score/.test(q)) return null;
  if (/passing year|year of (passing|graduation)|graduation year|pass.?out|graduating year/.test(q)) return num(f.graduationYear);
  if (/branch|stream|speciali[sz]ation|discipline|field of study/.test(q)) return text(CV.branch);
  if (/highest (qualification|degree|education)|your (degree|qualification)|^(degree|qualification|education)$/.test(q)) return text(CV.education);
  if (/college|university|institute/.test(q)) return text(f.college);

  if (/disability|disabled|veteran|ethnic|\brace\b|religion|caste/.test(q)) {
    const decline = options.find((o) => /prefer not|decline|not to (say|answer|disclose)/i.test(o));
    return decline ? text(decline) : null;
  }
  if (/\bgender\b|^sex$/.test(q)) return text(CV.gender);
  if (/date of birth|\bdob\b/.test(q)) return text(CV.dob);
  if (/e.?mail/.test(q)) return text(CV.email);
  if (/(phone|mobile|contact) ?(number|no\b)?$|^(phone|mobile)|phone number|mobile number/.test(q)) return text(CV.phone);
  if (/linkedin/.test(q)) return text(CV.linkedin);
  if (/github/.test(q)) return text(CV.github);
  if (/portfolio|personal website/.test(q)) return text(CV.portfolio);
  if (/^(your |full |candidate )?name$|your (full )?name|full name/.test(q)) return text(CV.name);
  if (/first name/.test(q)) return text(String(CV.name || '').split(' ')[0]);
  if (/last name|surname/.test(q)) return text(String(CV.name || '').split(' ').slice(1).join(' '));
  if (/current (company|employer)|present (company|employer)|^company name$/.test(q)) return text(CV.company);
  if (/current (job ?title|role|designation|position)|^designation$/.test(q)) return text(String(CV.currentRole || '').split(' at ')[0]);
  return null;
}

const OPEN_ENDED = /\bwhy\b|tell (us|me)|describe|about yourself|interests you|cover letter|message to|introduce|summary|project|achievement|strength|weakness/;

function createAnswerEngine({ CV, answersPath, pendingPath, askLLM = null, log = () => {} }) {
  const load = () => ({ data: readJson(answersPath), pending: readJson(pendingPath) });
  load(); // fail at startup, not halfway through a run, if a file is broken

  function remember(key, question, options, site, job) {
    if (!pendingPath || !key) return;
    const pending = readJson(pendingPath); // re-read: you may be editing it right now
    const entry = pending[key] || { question, options, site, jobs: [], answer: null };
    if (job && !entry.jobs.includes(job)) entry.jobs = [...entry.jobs, job].slice(-20);
    pending[key] = entry;
    writeJsonAtomic(pendingPath, pending);
    log(`  ❓ saved for you to answer: "${question.slice(0, 80)}"`);
  }

  /** Returns {index} for option questions, {value} for text fields, or null. */
  async function answer({ question, options = [], inputType = 'text', site = '', job = '' } = {}) {
    const clean = cleanQuestion(question, options);
    const q = norm(clean);
    if (!q) return null;
    const { data, pending } = load();

    const shape = (ans) => {
      if (!ans) return null;
      if (options.length) {
        const index = matchOption(options, ans, { asDays: ans.asDays });
        return index >= 0 ? { index } : null;
      }
      if (inputType === 'number') return ans.kind === 'number' ? { value: String(ans.value) } : null;
      if (ans.kind === 'bool') return { value: ans.value ? 'Yes' : 'No' };
      return { value: String(ans.freeText ?? ans.value) };
    };

    // 1. What you told it explicitly always wins.
    let explicit = pending[q] && pending[q].answer !== null && pending[q].answer !== '' ? typed(pending[q].answer) : null;
    if (!explicit) {
      const rule = (data.custom || []).find((c) => c.match && new RegExp(c.match, 'i').test(q));
      if (rule && rule.answer !== null) explicit = typed(rule.answer);
    }
    // 2. Then the fact rules.
    let result = shape(explicit || fromFacts(q, { CV, data, site, options: options.map(String) }));

    // 3. Open-ended writing only.
    if (!result && !explicit && !options.length && inputType !== 'number' && OPEN_ENDED.test(q) && askLLM) {
      const reply = await askLLM(
        'Answer this job application question in first person, 2-3 short sentences, plain text. '
        + 'Use ONLY facts in the profile. Never invent skills, projects, employers or numbers. '
        + 'If the profile does not contain what is needed, reply exactly UNKNOWN.\n\n'
        + `Profile:\n${CV.profileContext || `${CV.name}; ${CV.education}; ${CV.yearsOfExperience}; Skills: ${CV.skills}; ${(CV.highlights || []).join('; ')}`}\n\nQuestion: ${clean}`
      ).catch(() => '');
      if (reply && !/^\W*unknown\W*$/i.test(reply.trim())) result = { value: reply.trim() };
    }

    if (!result) remember(q, clean, options, site, job);
    return result;
  }

  const unanswered = () => Object.values(readJson(pendingPath)).filter((e) => e.answer === null || e.answer === '').length;
  return { answer, unanswered };
}

module.exports = { createAnswerEngine, matchOption, cleanQuestion };

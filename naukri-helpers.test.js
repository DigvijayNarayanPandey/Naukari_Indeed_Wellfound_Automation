/** node naukri-helpers.test.js — throws on the first failure, silent + exit 0 when green. */
const assert = require('assert');
const { nextHeadline, uploadedToday } = require('./naukri-helpers');

// dot cycle: "" → "." → ".." → "" and never a no-op (a no-op = Naukri sees no edit)
assert.strictEqual(nextHeadline('Full stack dev'), 'Full stack dev.');
assert.strictEqual(nextHeadline('Full stack dev.'), 'Full stack dev..');
assert.strictEqual(nextHeadline('Full stack dev..'), 'Full stack dev');
assert.strictEqual(nextHeadline('Full stack dev  '), 'Full stack dev.'); // trailing space
for (const h of ['', 'x', 'x.', 'x..', 'x...', 'Ends with a sentence.']) {
  assert.notStrictEqual(nextHeadline(h), h.trimEnd(), `no-op cycle for ${JSON.stringify(h)}`);
}

// uploaded-on parsing — the bug: today's date elsewhere on the page must NOT count
const now = new Date('2026-08-12T10:00:00');
assert.strictEqual(uploadedToday('Uploaded on Aug 12, 2026', now), true);
assert.strictEqual(uploadedToday('Uploaded on Aug 09, 2026', now), false);
assert.strictEqual(uploadedToday('Uploaded on Aug 9, 2026', now), false);
assert.strictEqual(uploadedToday('Uploaded on: August 12, 2026', now), true);
assert.strictEqual(
  uploadedToday('Profile last updated Aug 12, 2026\nResume\nUploaded on Aug 09, 2026', now),
  false,
  'a today date elsewhere on the page must not mask a stale resume'
);
assert.strictEqual(uploadedToday('Uploaded on', now), false); // unparseable → re-upload
assert.strictEqual(uploadedToday('', now), false);

// ---- the job titles that MUST be applied to ----
// matchesTargetRole lives inside the browser-injected IIFE; load it via vm rather than
// duplicating its logic here (a copy would rot silently).
const fs = require('fs');
const vm = require('vm');
const src = fs.readFileSync(require('path').join(__dirname, 'naukri-auto-apply.js'), 'utf8');
const start = src.indexOf('function matchesTargetRole(');
let depth = 0, end = -1;
for (let i = src.indexOf('{', start); i < src.length; i++) {
  if (src[i] === '{') depth++;
  else if (src[i] === '}' && --depth === 0) { end = i + 1; break; }
}
const titleOk = vm.runInNewContext(`(${src.slice(start, end)})`);

for (const title of [
  'Full stack developer', 'AI Full stack developer', 'Full-stack developer',
  'software developer', 'software engineer', 'Associate Software Engineer',
  'Backend developer', 'Back-end developer', 'frontend Developer', 'Front-end developer',
  'Intern Software Developer', 'Intern Software Engineer', 'Intern Full Stack developer',
  'Graduate Engineer Trainee', 'Trainee Software Developer',
]) {
  assert.ok(titleOk(title), `must apply to: ${title}`);
}

// and must still skip the ones deliberately blocked
for (const title of ['QA Engineer', 'DevOps Engineer', 'Engineering Manager', '.NET Developer', 'Marketing Intern', 'Sales Trainee']) {
  assert.ok(!titleOk(title), `must skip: ${title}`);
}

// Titles that MATCH a target role and must still be blocked — without these the
// exclusion regex is untested, since the cases above never get past the role check.
for (const title of ['Full Stack Developer Lead', 'Backend QA Developer', 'Software Test Engineer',
                     'Software QA Intern', 'Senior Software Engineer']) {
  assert.ok(!titleOk(title), `role matched but exclusion must win: ${title}`);
}

console.log('naukri-helpers: all checks passed');

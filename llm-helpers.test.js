/**
 * node llm-helpers.test.js
 * Verifies JD fit JSON parsing, dealbreaker rules, and smart option picking offline.
 */
const assert = require('assert');
const { parseFitScoreJson, quickDealbreakerCheck, pickOptionSmart } = require('./llm-helpers');

// ---- JSON parsing & fail-open behavior ----
assert.deepStrictEqual(
  parseFitScoreJson('```json\n{"apply":true,"score":8,"reason":"Strong MERN match"}\n```', 5),
  { apply: true, score: 8, reason: 'Strong MERN match', dealbreaker: '' }
);
assert.strictEqual(parseFitScoreJson('{"apply":true,"score":3,"reason":"Needs 5 yrs"}', 5).apply, false);
assert.strictEqual(parseFitScoreJson('{"apply":true,"score":8,"reason":"Bond","dealbreaker":"2-year bond"}', 5).apply, false);
assert.strictEqual(parseFitScoreJson('not json at all', 5).apply, false);
assert.strictEqual(parseFitScoreJson('{bad json', 5).apply, false);

// ---- deterministic dealbreakers ----
assert.ok(quickDealbreakerCheck('Software Developer', 'Must sign a 2 year employment bond before joining.'));
assert.ok(quickDealbreakerCheck('Software Engineer', 'Minimum 4+ years of experience required.'));
assert.strictEqual(quickDealbreakerCheck('Full Stack Developer', '0-2 years MERN stack with React, Node.js, MongoDB.'), '');

// ---- smart option picker ----
(async () => {
  const CV = {
    branch: 'Computer Science and Engineering',
    education: 'B.Tech, SMIT (2022-2026)',
    noticePeriod: '0 days',
    gender: 'Male',
    skills: 'Java, React.js, Node.js, MongoDB',
  };

  assert.strictEqual(
    await pickOptionSmart({
      question: 'Select your engineering branch',
      options: ['Mechanical', 'Computer Science & Engineering', 'Civil'],
    }, { CV }),
    1
  );

  assert.strictEqual(
    await pickOptionSmart({
      question: 'Are you willing to sign a 2 year bond?',
      options: ['Yes', 'No'],
    }, { CV }),
    1,
    'bond question should pick No'
  );

  assert.strictEqual(
    await pickOptionSmart({
      question: 'Are you willing to sign a 2 year bond?',
      options: ['Yes, I agree'],
    }, { CV }),
    -2,
    'mandatory bond with no No option should abort (-2)'
  );

  assert.strictEqual(
    await pickOptionSmart({
      question: 'What is your notice period?',
      options: ['30 days', 'Immediate', '60 days'],
    }, { CV }),
    1
  );

  console.log('llm-helpers: all checks passed');
})();

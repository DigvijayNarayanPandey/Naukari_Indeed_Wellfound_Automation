const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createAnswerEngine } = require('./answer-engine');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ae-'));
const answersPath = path.join(dir, 'answers.json');
const pendingPath = path.join(dir, 'pending.json');
const data = JSON.parse(fs.readFileSync(path.join(__dirname, 'answers.example.json'), 'utf8'));
data.skillYears.react = 1;
data.skillYears.java = 0;
fs.writeFileSync(answersPath, JSON.stringify(data));

const CV = {
  name: 'Test User', email: 't@x.com', phone: '9000000000', location: 'Hazaribagh, India',
  noticePeriod: '0 days', currentCTC: '0', expectedCTC: '6', cgpa: '8.23',
  education: 'B.Tech CSE', branch: 'Computer Science and Engineering', gender: 'Male',
};
const engine = createAnswerEngine({ CV, answersPath, pendingPath });
const YN = ['Yes', 'No'];

(async () => {
  const pick = async (question, options = YN, site = 'naukri') => {
    const r = await engine.answer({ question, options, site });
    return r ? options[r.index] : null;
  };
  const fill = async (question, inputType = 'text', site = 'naukri') => {
    const r = await engine.answer({ question, inputType, site });
    return r ? r.value : null;
  };

  // the cases the old code got wrong
  assert.strictEqual(await pick('Do you have a PF account?'), 'No');
  assert.strictEqual(await pick('Do you have any active backlogs?'), null, 'unset fact is never guessed');
  assert.strictEqual(await pick('Do you have 3+ years of experience in Java?'), 'No');
  assert.strictEqual(await pick('Are you willing to sign a 2 year service bond?'), 'No');
  assert.strictEqual(await pick('Are you authorized to work in the US?', YN, 'wellfound'), 'No');
  assert.strictEqual(await pick('Will you require visa sponsorship to work in the United States?', YN, 'wellfound'), 'Yes');
  assert.strictEqual(await pick('Are you legally authorized to work in India?'), 'Yes');
  assert.strictEqual(await fill('How many years of experience do you have?', 'number'), '0');
  assert.strictEqual(await fill('Years of experience in Salesforce', 'number'), null);
  assert.strictEqual(await fill('How many years of experience in Node.js?', 'number'), null, 'node is unset');
  assert.strictEqual(await fill('How many years of experience in React.js?', 'number'), '1');

  // your examples
  assert.strictEqual(await pick('Are you open to relocate?YesNo'), 'Yes');
  assert.strictEqual(await pick('Rate your communication skills on a scale of 5', ['1', '2', '3', '4', '5']), '5');
  assert.strictEqual(await fill('On a scale of 1 to 10, rate your communication', 'number'), '10');
  assert.strictEqual(await pick('Rate your leadership skills out of 5', ['1', '2', '3', '4', '5']), null);

  assert.strictEqual(await pick('What is your notice period?', ['30 days', '15 Days or less', '2 Months']), '15 Days or less');
  assert.strictEqual(await pick('Can you join within 15 days?'), 'Yes');
  assert.strictEqual(await pick('Total experience', ['Fresher', '1-3 years', '3+ years']), 'Fresher');
  assert.strictEqual(await pick('Select your gender', ['Female', 'Male']), 'Male');
  assert.strictEqual(await pick('Are you currently residing in Bangalore?'), 'No');
  assert.strictEqual(await fill('Expected CTC (in LPA)', 'number'), '6');
  assert.strictEqual(await fill('Expected salary per month in INR', 'number'), null, 'no unit guessing');
  assert.strictEqual(await fill('What percentage did you score?', 'number'), null);
  assert.strictEqual(await fill('Why do you want to join our organization?'), null, 'no LLM: ask, do not paste company name');

  assert.strictEqual(await fill('How many years of experience do you have in machine learning?', 'number'), null);
  assert.strictEqual(await fill('Total years of experience in IT industry', 'number'), '0');
  assert.strictEqual(await pick('Do you have 0-1 years of experience?'), 'Yes');
  assert.strictEqual(await pick('Are you comfortable commuting to this job location?'), 'Yes');
  assert.strictEqual(await pick('Are you willing to move to night shift?'), null, 'night shift is unset');
  assert.strictEqual(await pick('Do you have any problem with relocating?'), null);
  assert.strictEqual(await pick('Do you authorize us to run a background check?'), null);

  // answer once, reused afterwards
  const pending = JSON.parse(fs.readFileSync(pendingPath, 'utf8'));
  const key = Object.keys(pending).find((k) => k.includes('backlogs'));
  pending[key].answer = 'No';
  fs.writeFileSync(pendingPath, JSON.stringify(pending));
  assert.strictEqual(await pick('Do you have any active backlogs?'), 'No');

  // a typo in your file must stop the run, not wipe your answers
  fs.writeFileSync(pendingPath, '{ broken');
  await assert.rejects(() => engine.answer({ question: 'x?' }), /not valid JSON/);
  console.log('answer-engine: all checks passed');
})().catch((e) => { console.error(e); process.exit(1); });

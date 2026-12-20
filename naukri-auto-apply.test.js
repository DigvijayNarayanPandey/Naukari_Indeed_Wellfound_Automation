const assert = require('assert');
const fs = require('fs');
const vm = require('vm');

const source = fs.readFileSync(require.resolve('./naukri-auto-apply.js'), 'utf8');

function loadFunction(name) {
  const start = source.indexOf(`function ${name}(`);
  assert.notStrictEqual(start, -1, `${name} should exist`);

  let depth = 0;
  let end = -1;
  for (let i = source.indexOf('{', start); i < source.length; i++) {
    if (source[i] === '{') depth++;
    else if (source[i] === '}' && --depth === 0) {
      end = i + 1;
      break;
    }
  }
  assert.notStrictEqual(end, -1, `${name} should be a complete function`);
  return vm.runInNewContext(`(${source.slice(start, end)})`, { CV: {} });
}

const postedWithin7Days = loadFunction('postedWithin7Days');
for (const [label, expected] of [
  ['Posted: Just now', true],
  ['Posted: Today', true],
  ['Posted: a few hours ago', true],
  ['Posted: few hours ago', true],
  ['Posted: a couple of hours ago', true],
  ['Posted: 23 hours ago', true],
  ['Posted: 23.9 hours ago', true],
  ['Posted: 60 minutes ago', true],
  ['Full Stack Developer Intern\nKorvage\n0-1 Yrs\nRemote\nJust now\nSave', true],
  ['Software Engineer\nAcme\n0-2 Yrs\nBengaluru\nToday\nSave', true],
  ['Software Developer\nAcme\n0-1 Yrs\n5 hours ago\nSave', true],
  ['Software Developer\nAcme\n0-1 Yrs\na few hours ago\nSave', true],
  ['Posted: 24 hours ago', true],
  ['24 hours ago\nSave', true],
  ['Posted: 1 day ago', true],
  ['1 day ago\nSave', true],
  ['Posted: 6 days ago', true],
  ['6 days ago\nSave', true],
  ['a few days ago\nSave', true],
  ['Posted: 7 days ago', false],
  ['7 days ago\nSave', false],
  ['Posted: 8 days ago', false],
  ['Posted: 1 week ago', false],
  ['Posted: 2 days ago', true],
  ['Updated 2 hours ago', false],
  ['No posting age shown', false],
]) {
  assert.strictEqual(postedWithin7Days(label), expected, label);
}

const matchesTargetRole = loadFunction('matchesTargetRole');
for (const [title, expected] of [
  ['Software Developer', true],
  ['Associate Software Developer', true],
  ['Software Engineer', true],
  ['Associate Software Engineer', true],
  ['Frontend Developer', true],
  ['Front-end Developer', true],
  ['Front End Developer', true],
  ['Full Stack Developer', true],
  ['Full-Stack Developer', true],
  ['Backend Developer', true],
  ['Back-end Developer', true],
  ['Intern Software Developer', true],
  ['Intern Software Engineer', true],
  ['Software Developer Intern', true],
  ['Software Engineer Intern', true],
  ['Intern Full Stack developer', true],
  ['Full Stack Developer Intern', true],
  ['Graduate Engineer Trainee', true],
  ['Trainee Software Developer', true],
  ['Trainee Software Engineer', true],
  ['React Developer', false],
  ['AI Engineer', false],
  ['Mobile Developer', false],
  ['Senior Software Engineer', false],
  ['Graduate Engineer Trainee - Telecom (Field Role)', false],
  ['Marketing Intern', false],
  ['QA Intern', false],
  ['Sales Trainee', false],
]) {
  assert.strictEqual(matchesTargetRole(title), expected, title);
}

const experienceWithinTwoYears = loadFunction('experienceWithinTwoYears');
for (const [label, expected] of [
  ['Fresher', true],
  ['Internship', true],
  ['6 months duration\nGurugram\nInternship', true],
  ['0 years', true],
  ['0-2 years', true],
  ['0 – 2 Yrs', true],
  ['1 to 2 years', true],
  ['2 years', true],
  ['0-4 years', false],
  ['1-3 years', false],
  ['3 years', false],
  ['3-5 years Internship', false],
  ['2+ years', false],
  ['Experience not disclosed', false],
]) {
  assert.strictEqual(experienceWithinTwoYears(label), expected, label);
}

const pickChatOption = loadFunction('pickChatOption');
const sampleCv = {
  branch: 'Computer Science and Engineering',
  education: 'B.Tech, SMIT (2022-2026)',
  noticePeriod: '0 days',
  yearsNumber: '0',
  gender: 'Male',
  location: 'Bengalore, India',
};
assert.strictEqual(
  pickChatOption('Please select your branch', ['Aeronautical Engineering', 'Civil Engineering', 'Computer Science and Engineering', 'Mechanical Engineering'], sampleCv),
  2,
  'branch should match Computer Science and Engineering'
);
assert.strictEqual(
  pickChatOption('Select specialization', ['Electrical', 'Computer Science & Engineering', 'IT'], sampleCv),
  1,
  'branch should match Computer Science & Engineering'
);
assert.strictEqual(
  pickChatOption('Are you willing to travel to Palam, New Delhi?', ['Yes', 'No'], sampleCv),
  0,
  'yes/no travel question should pick Yes'
);
assert.strictEqual(
  pickChatOption('Are you willing to relocate?', ['No', 'Yes'], sampleCv),
  1,
  'yes/no question should pick Yes even when second'
);
assert.strictEqual(
  pickChatOption('What is your notice period?', ['30 days', '15 days', 'Immediate'], sampleCv),
  2,
  '0 days notice should pick Immediate'
);
assert.strictEqual(
  pickChatOption('Select your gender', ['Female', 'Male'], sampleCv),
  1,
  'Male must not match Female'
);
assert.strictEqual(
  pickChatOption('Current city?', ['Mumbai', 'Delhi', 'Bengaluru'], sampleCv),
  2,
  'Bengalore should match Bengaluru'
);

console.log('Naukri title, posting-age, fresher, and chatbot option filters passed.');

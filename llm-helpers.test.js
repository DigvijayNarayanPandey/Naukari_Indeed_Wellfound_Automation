/**
 * node llm-helpers.test.js
 * Verifies JD fit JSON parsing, dealbreaker rules, and smart option picking offline.
 */
const assert = require('assert');
const { parseFitScoreJson, quickDealbreakerCheck, scoreJobFit, pickOptionSmart, createLLMRouter } = require('./llm-helpers');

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

  // Unknown question with no LLM must return -1 (never blindly guess Yes)
  assert.strictEqual(
    await pickOptionSmart({
      question: 'Are you authorized to work in Mars?',
      options: ['Yes', 'No'],
    }, { CV }),
    -1,
    'unknown question with no LLM must not blindly pick Yes'
  );

  // Missing JD or unavailable LLM must fail closed (NEEDS_REVIEW)
  const noJd = await scoreJobFit({ title: 'Software Engineer', jdText: 'short' }, { CV, minFitScore: 5 });
  assert.strictEqual(noJd.apply, false);
  assert.strictEqual(noJd.review, true);

  // ---- multi-provider LLM router ----
  const calls = [];
  let clock = 1000;
  const makeResp = (status, body, headers = {}) => ({
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (k) => headers[String(k).toLowerCase()] || null },
    json: async () => body,
  });

  const router = createLLMRouter({
    groqKey: 'g-test',
    groqModel: 'openai/gpt-oss-120b',
    groqFastModel: 'openai/gpt-oss-20b',
    nvidiaKey: 'n-test',
    nvidiaModel: 'z-ai/glm-5.3-flash',
    geminiKey: 'm-test',
    geminiModel: 'gemini-3.8-flash',
    now: () => clock,
    fetchImpl: async (url, init) => {
      const body = JSON.parse(init.body || '{}');
      calls.push({ url, model: body.model || 'gemini', headers: init.headers });
      if (url.includes('groq.com') && body.model === 'openai/gpt-oss-20b') {
        return makeResp(429, {}, { 'retry-after': '10' });
      }
      if (url.includes('nvidia.com')) {
        return makeResp(200, { choices: [{ message: { content: 'from-nvidia' } }] });
      }
      if (url.includes('generativelanguage.googleapis.com')) {
        return makeResp(200, { candidates: [{ content: { parts: [{ text: 'from-gemini' }] } }] });
      }
      return makeResp(200, { choices: [{ message: { content: 'from-groq-120b' } }] });
    },
  });

  assert.deepStrictEqual(router.getChain(true), [
    'groq:openai/gpt-oss-20b',
    'nvidia:z-ai/glm-5.3-flash',
    'gemini:gemini-3.8-flash',
    'groq:openai/gpt-oss-120b',
  ]);
  assert.deepStrictEqual(router.getChain(false), [
    'groq:openai/gpt-oss-120b',
    'gemini:gemini-3.8-flash',
    'nvidia:z-ai/glm-5.3-flash',
    'groq:openai/gpt-oss-20b',
  ]);

  // fast call: Groq 20b returns 429 -> falls back to NVIDIA GLM Flash
  assert.strictEqual(await router.askLLM('score this', { fast: true }), 'from-nvidia');
  assert.strictEqual(calls.length, 2);

  // next fast call within cooldown skips Groq 20b directly and hits NVIDIA
  assert.strictEqual(await router.askLLM('score again', { fast: true }), 'from-nvidia');
  assert.strictEqual(calls.length, 3);
  assert.ok(calls[2].url.includes('nvidia.com'));

  // smart call uses Groq 120b first
  assert.strictEqual(await router.askLLM('write letter', { fast: false }), 'from-groq-120b');

  // Gemini fallback sends key in x-goog-api-key header, never in URL query string
  const gemCalls = [];
  const gemRouter = createLLMRouter({
    groqKey: 'bad-key',
    geminiKey: 'm-test',
    geminiModel: 'gemini-3.8-flash',
    fetchImpl: async (url, init) => {
      gemCalls.push({ url, headers: init.headers });
      if (url.includes('groq.com')) return makeResp(401, {});
      return makeResp(200, { candidates: [{ content: { parts: [{ text: 'ok-gem' }] } }] });
    },
  });
  assert.strictEqual(await gemRouter.askLLM('hi', { fast: true }), 'ok-gem');
  assert.strictEqual(gemCalls.length, 2); // 401 pauses entire groq provider (skips 120b)
  assert.ok(!gemCalls[1].url.includes('key='));
  assert.strictEqual(gemCalls[1].headers['x-goog-api-key'], 'm-test');

  console.log('llm-helpers: all checks passed');
})();

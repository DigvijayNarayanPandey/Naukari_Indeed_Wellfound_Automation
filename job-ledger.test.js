const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createLedger } = require('./job-ledger');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jl-'));
const opts = { file: path.join(dir, 'l.json'), queueFile: path.join(dir, 'q.csv'), site: 'naukri' };
let ledger = createLedger(opts);

assert.strictEqual(ledger.record('a', 'needs-answer').final, false);
for (let i = 0; i < 10; i++) assert.strictEqual(ledger.record('a', 'needs-answer').final, false, 'waiting for you is not a failure');
assert.strictEqual(ledger.record('b', 'retry', { title: '=HYPERLINK("x")' }).final, false);
assert.strictEqual(ledger.record('b', 'retry').final, false);
ledger = createLedger(opts); // attempts survive a restart
assert.deepStrictEqual(ledger.record('b', 'retry'), { final: true, status: 'manual' });
const queue = fs.readFileSync(opts.queueFile, 'utf8');
assert.strictEqual(queue.trim().split('\n').length, 2, 'header + one row');
assert.ok(queue.includes(`"'=HYPERLINK`), 'spreadsheet formulas from job titles are neutralised');
assert.strictEqual(ledger.record('c', 'applied').final, true);
assert.strictEqual(ledger.record('c', 'retry').status, 'applied');
console.log('job-ledger: all checks passed');

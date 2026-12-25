/**
 * What happened to every job. Only a FINAL outcome stops a job from being tried again.
 *   applied / skipped / manual -> final
 *   retry         -> try again next run; after MAX_ATTEMPTS it moves to manual-queue.csv
 *   needs-answer  -> try again every run until you answer the question (never counts as a failure)
 */
const fs = require('fs');

const MAX_ATTEMPTS = 3;
const FINAL = new Set(['applied', 'skipped', 'manual']);
const csv = (vals) => vals.map((v) => {
  const s = String(v || '').replace(/\s+/g, ' ').trim().replace(/^[=+\-@]/, "'$&");
  return `"${s.replace(/"/g, '""')}"`;
}).join(',') + '\n';

const writeJsonAtomic = (file, value) => {
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 1));
  fs.renameSync(tmp, file);
};

function createLedger({ file, queueFile, site }) {
  let jobs = {};
  if (fs.existsSync(file)) {
    try { jobs = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { fs.renameSync(file, `${file}.broken`); }
  }

  function record(key, status, info = {}) {
    if (!key) return { final: false, status };
    const entry = jobs[key] || { attempts: 0 };
    if (entry.status === 'applied' && status !== 'manual') return { final: true, status: 'applied' };
    if (status === 'retry' && ++entry.attempts >= MAX_ATTEMPTS) status = 'manual';
    const newlyManual = status === 'manual' && entry.status !== 'manual';
    Object.assign(entry, info, { status, at: new Date().toISOString() });
    jobs[key] = entry;
    writeJsonAtomic(file, jobs);
    if (newlyManual && queueFile) {
      if (!fs.existsSync(queueFile)) fs.writeFileSync(queueFile, '\uFEFF' + csv(['Date', 'Site', 'Title', 'Company', 'Link', 'Reason']));
      fs.appendFileSync(queueFile, csv([new Date().toLocaleString(), site, entry.title, entry.company, entry.link || key, entry.reason]));
    }
    return { final: FINAL.has(status), status };
  }

  return { record, get: (key) => jobs[key] };
}

module.exports = { createLedger, MAX_ATTEMPTS };

import { Command } from 'commander';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { readDomains, crawlDomains } from './crawler.js';

const program = new Command();
program
  .name('tranco-polyfill-detector')
  .description('Crawl Tranco-ranked homepages and analyze JavaScript polyfill evidence')
  .option('-i, --input <file>', 'Tranco CSV/list file', 'top-1m.csv')
  .option('-n, --limit <number>', 'number of domains to scan', '1000')
  .option('-c, --concurrency <number>', 'parallel browser contexts', '10')
  .option('-t, --timeout <ms>', 'navigation timeout', '20000')
  .option('-w, --wait <ms>', 'wait after DOM content loaded', '3000')
  .option('-o, --output <dir>', 'output directory', 'results')
  .option('--max-script-mb <number>', 'skip individual scripts larger than this size', '8')
  .parse();
const opts = program.opts();
const config = {
  concurrency: Math.max(1, Number(opts.concurrency)), timeout: Number(opts.timeout),
  waitMs: Number(opts.wait), maxScriptBytes: Number(opts.maxScriptMb) * 1024 * 1024
};
if (!Number.isFinite(config.concurrency) || !Number.isFinite(config.timeout) || !Number.isFinite(config.waitMs) || !Number.isFinite(config.maxScriptBytes)) throw new Error('Invalid numeric option');
await fs.mkdir(opts.output, { recursive: true });
const csv = await fs.readFile(opts.input, 'utf8');
const domains = readDomains(csv, Number(opts.limit));
if (!domains.length) throw new Error(`No domains found in ${opts.input}`);
console.log(`Scanning ${domains.length} domains (concurrency=${config.concurrency})`);
async function writeResults(results, scanned, total, complete = false) {
  const available = results.filter(Boolean);
  if (!available.length) return;
  const flat = available.map(r => ({
    domain: r.domain, final_url: r.final_url, http_status: r.http_status, loaded: r.loaded,
    analysis_status: r.analysis_status, error: r.error, script_count: r.summary.script_count,
    scripts_analyzed: r.summary.scripts_analyzed, runtime_modification_count: r.summary.runtime_modification_count,
    has_polyfill_evidence: r.summary.has_polyfill_evidence,
    has_custom_implementation_evidence: r.summary.has_custom_implementation_evidence,
    classification: r.summary.classification,
    known_libraries: r.summary.known_libraries.join(';'), modified_builtins: r.summary.modified_builtins.join(';'),
    modified_properties: r.summary.modified_properties.join(';'), modification_count: r.summary.modification_count
  }));
  const headers = Object.keys(flat[0]);
  const csvEscape = v => `"${String(v ?? '').replaceAll('"', '""')}"`;
  await fs.writeFile(path.join(opts.output, 'sites.csv'), [headers.join(','), ...flat.map(r => headers.map(h => csvEscape(r[h])).join(','))].join('\n'));
  await fs.writeFile(path.join(opts.output, 'details.json'), JSON.stringify(available, null, 2));
  const classificationNames = [
    'recognized-library-polyfill','likely-custom-polyfill','prototype-modification-only',
    'no-polyfill-evidence','feature-detection-only','no-scripts-collected',
    'partially-analyzed','website-unreachable','analysis-failed'
  ];
  const classifications = Object.fromEntries(classificationNames.map(k => [k, available.filter(r => r.summary.classification === k).length]));
  const inputHash = createHash('sha256').update(csv).digest('hex');
  const summary = {
    tool_version: '4.0.0', input_file: path.basename(opts.input), input_sha256: inputHash,
    scanned, total, complete,
    loaded: available.filter(r => r.loaded).length,
    failed: available.filter(r => !r.loaded).length,
    with_polyfill_evidence: available.filter(r => r.summary.has_polyfill_evidence).length,
    with_custom_implementation_evidence: available.filter(r => r.summary.has_custom_implementation_evidence).length,
    classifications,
    script_classifications: available.flatMap(r => r.scripts).reduce((a, s) => { a[s.classification] = (a[s.classification] ?? 0) + 1; return a; }, {}),
    known_libraries: [...new Set(available.flatMap(r => r.summary.known_libraries))],
    runtime_modifications: available.reduce((n, r) => n + r.summary.runtime_modification_count, 0),
    caveat: 'Static patterns and runtime descriptor changes are evidence, not proof of intent. Validate candidate findings manually.'
  };
  await fs.writeFile(path.join(opts.output, 'summary.json'), JSON.stringify(summary, null, 2));
  await fs.writeFile(path.join(opts.output, 'progress.json'), JSON.stringify({ scanned, total, complete, updated_at: new Date().toISOString() }, null, 2));
}


const results = new Array(domains.length);

await crawlDomains(domains, config, async (r, done, total, index) => {
  results[index] = r;

  console.log(`[${done}/${total}] ${r.domain}: ${r.summary.classification} (${r.summary.script_count} scripts; ${r.summary.runtime_modification_count} runtime changes)`);

  if (done % 10 === 0) {
    await writeResults(results, done, total, false);
    console.log(`\nCheckpoint saved: ${opts.output}/ (after ${done} websites)\n`);
  }
});

await writeResults(results, results.length, domains.length, true);
console.log(`\nFinal results written to ${opts.output}/`);


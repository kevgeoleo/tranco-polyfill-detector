import { chromium } from 'playwright';
import { analyzeScript, RUNTIME_AUDIT_INIT } from './analyzer.js';

const sleep = ms => new Promise(r => setTimeout(r, ms));
function normalizeDomain(value) {
  let s = String(value ?? '').trim().replace(/^\uFEFF/, '');
  if (!s || s.startsWith('#')) return null;
  if (/^\d+,/.test(s)) s = s.split(',')[1]?.trim() ?? '';
  s = s.split(',')[0].trim().replace(/^https?:\/\//i, '').replace(/\/$/, '');
  if (!s || /\s/.test(s)) return null;
  return s;
}
export function readDomains(csvText, limit = 1000) {
  const lines = csvText.split(/\r?\n/).filter(Boolean);
  const out = [];
  for (const line of lines) {
    const domain = normalizeDomain(line);
    if (domain && !out.includes(domain)) out.push(domain);
    if (out.length >= limit) break;
  }
  return out;
}

function siteClassification(result) {
  if (!result.loaded) return result.final_url ? 'analysis-failed' : 'website-unreachable';
  if (result.scripts.length === 0) return 'no-scripts-collected';
  const classes = result.scripts.map(s => s.classification);
  if (classes.includes('recognized-library-polyfill')) return 'recognized-library-polyfill';
  if (classes.includes('likely-custom-polyfill')) return 'likely-custom-polyfill';
  if (result.runtime_modifications.length || classes.some(c => ['custom_implementation','custom-extension','unclassified-built-in-modification'].includes(c))) return 'prototype-modification-only';
  if (result.scripts.some(s => s.parse_error || s.recoverable_parse_errors?.length) || result.script_inventory.some(s => s.status !== 'collected')) return 'partially-analyzed';
  if (classes.includes('feature-detection-only')) return 'feature-detection-only';
  return 'no-polyfill-evidence';
}

async function scanOne(browser, domain, opts) {
  const result = {
    domain, final_url: null, http_status: null, loaded: false, error: null,
    scripts: [], script_inventory: [], runtime_modifications: [],
    analysis_status: 'pending', page_polyfill_markers: []
  };
  const context = await browser.newContext({ ignoreHTTPSErrors: true, serviceWorkers: 'block' });
  const page = await context.newPage();
  page.setDefaultNavigationTimeout(opts.timeout);
  const scriptBodies = new Map();
  const pendingResponses = new Set();
  const failedRequests = [];
  page.on('requestfailed', request => {
    if (request.resourceType() === 'script') failedRequests.push({ url: request.url(), error: request.failure()?.errorText ?? 'request-failed' });
  });
  page.on('response', response => {
    const task = (async () => {
      try {
        const req = response.request();
        const contentType = response.headers()['content-type'] ?? '';
        if (req.resourceType() !== 'script' && !/javascript|ecmascript/i.test(contentType)) return;
        if (response.status() >= 400) {
          result.script_inventory.push({ url: response.url(), status: 'http-error', http_status: response.status() });
          return;
        }
        const length = Number(response.headers()['content-length'] ?? 0);
        if (length > opts.maxScriptBytes) {
          result.script_inventory.push({ url: response.url(), status: 'skipped-too-large', bytes: length });
          return;
        }
        const body = await response.text();
        if (body && Buffer.byteLength(body) <= opts.maxScriptBytes) {
          scriptBodies.set(response.url(), body);
          result.script_inventory.push({ url: response.url(), status: 'collected', bytes: Buffer.byteLength(body) });
        } else if (body) result.script_inventory.push({ url: response.url(), status: 'skipped-too-large', bytes: Buffer.byteLength(body) });
      } catch (e) {
        result.script_inventory.push({ url: response.url(), status: 'body-unavailable', error: e.message });
      }
    })();
    pendingResponses.add(task);
    task.finally(() => pendingResponses.delete(task));
  });

  try {
    await page.addInitScript({ content: RUNTIME_AUDIT_INIT });
    let response;
    try { response = await page.goto(`https://${domain}`, { waitUntil: 'domcontentloaded', timeout: opts.timeout }); }
    catch (e) {
      if (!page.url() || page.url() === 'about:blank') throw e;
      result.error = `navigation: ${e.message}`;
    }
    result.final_url = page.url();
    result.http_status = response?.status() ?? null;
    await sleep(opts.waitMs);

    const scriptTags = await page.locator('script').evaluateAll(nodes => nodes.map((n, i) => ({
      index: i + 1, src: n.src || null, type: n.type || 'classic',
      inline: !n.src, source: !n.src ? (n.textContent || '') : ''
    })).filter(x => !x.type || /^(?:text|application)\/(?:java|ecma)script$|^module$/i.test(x.type) || x.type === 'classic'))
      .catch(() => []);
    for (const tag of scriptTags) {
      if (tag.inline && tag.source.trim()) scriptBodies.set(`inline:${tag.index}`, tag.source);
      else if (tag.src && !scriptBodies.has(tag.src) && !result.script_inventory.some(x => x.url === tag.src)) {
        result.script_inventory.push({ url: tag.src, status: 'tag-seen-body-not-captured' });
      }
    }
    await Promise.allSettled([...pendingResponses]);

    const markerText = await page.locator('html').evaluate(el => el.innerHTML.slice(0, 2_000_000)).catch(() => '');
    for (const [name, re] of [['core-js',/core-js/i],['polyfill.io',/polyfill\.io/i],['polyfill',/polyfill/i]]) if (re.test(markerText)) result.page_polyfill_markers.push(name);
    result.scripts = [...scriptBodies.entries()].map(([url, source]) => analyzeScript({ url, source, pageUrl: result.final_url }));
    result.runtime_modifications = await page.evaluate(() => globalThis.__trancoPolyfillAudit?.diff?.() ?? []).catch(() => []);
    result.loaded = true;
  } catch (e) { result.error = result.error ?? e.message; }
  result.script_inventory.push(...failedRequests.map(x => ({ ...x, status: 'request-failed' })));
  await context.close().catch(() => {});

  const allMods = result.scripts.flatMap(s => s.modifications);
  const libs = [...new Set(result.scripts.flatMap(s => s.known_libraries))];
  const scriptClasses = result.scripts.reduce((acc, s) => { acc[s.classification] = (acc[s.classification] ?? 0) + 1; return acc; }, {});
  const runtimePolyfillCandidates = result.runtime_modifications.filter(m => m.operation === 'runtime-added' && /\.prototype$/.test(m.target) && m.function_value);
  const confirmedPolyfillEvidence = result.scripts.some(s => ['recognized-library-polyfill','likely-custom-polyfill'].includes(s.classification));
  const customImplementationEvidence = result.scripts.some(s =>
    s.modifications.some(m => m.classification === 'custom_implementation')
  );
  result.summary = {
    script_count: result.scripts.length,
    scripts_collected: result.scripts.length,
    scripts_analyzed: result.scripts.filter(s => !s.parse_error).length,
    script_inventory_count: result.script_inventory.length,
    known_libraries: libs,
    script_classifications: scriptClasses,
    modified_builtins: [...new Set(allMods.map(m => `${m.target}${m.target_scope === 'prototype' ? '.prototype' : ''}`))],
    modified_properties: [...new Set(allMods.map(m => m.api))],
    modification_count: allMods.length,
    runtime_modification_count: result.runtime_modifications.length,
    runtime_polyfill_candidates: runtimePolyfillCandidates.length,
    has_polyfill_evidence: confirmedPolyfillEvidence,
    has_custom_implementation_evidence: customImplementationEvidence,
    classification: null
  };
  result.analysis_status = !result.loaded ? 'failed' : result.scripts.length === 0 ? 'no-scripts-collected' : (result.scripts.some(s => s.parse_error || s.recoverable_parse_errors?.length) || result.script_inventory.some(s => s.status !== 'collected')) ? 'partial' : 'complete';
  result.summary.classification = siteClassification(result);
  return result;
}

export async function crawlDomains(domains, opts, onResult = () => {}) {
  const browser = await chromium.launch({ headless: true });
  const results = new Array(domains.length);
  let next = 0;
  let completed = 0;
  async function worker() {
    while (true) {
      const i = next++;
      if (i >= domains.length) return;
      results[i] = await scanOne(browser, domains[i], opts);
      completed += 1;
      await onResult(results[i], completed, domains.length, i);
    }
  }
  try { await Promise.all(Array.from({ length: Math.min(opts.concurrency, domains.length) }, worker)); }
  finally { await browser.close(); }
  return results;
}

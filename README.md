# Tranco Polyfill Detector v4.0

A research-oriented crawler for Tranco-ranked homepages. Version 3 combines static JavaScript AST analysis with a browser-runtime audit that snapshots built-in constructors/prototypes before page scripts run and compares their property descriptors after the page settles.

## What changed in v4

- **Correct target scope:** distinguishes `Array` from `Array.prototype`, and reports fully qualified APIs such as `Element.prototype.setAttribute`.
- **`Object.defineProperties` expansion:** extracts individual descriptor keys instead of reporting `property: "*"` when an object literal is available.
- **Assignment-specific feature guards:** recognizes `api || install(...)`, `api == null && install(...)`, `!api`, and `typeof api !== "function"` / `typeof api === "undefined"` patterns. The guard must be an ancestor condition for that exact write and reference the same API; an unrelated check elsewhere in the script cannot qualify the write as a polyfill. This applies to both assignments and `Object.defineProperty` calls.
- **Custom implementations vs custom extensions:** modifications to known existing APIs such as `Element.prototype.setAttribute` are classified as `custom_implementation`; non-standard additions such as `Date.prototype.getTimeAlias` are classified as `custom-extension`.
- **Runtime verification evidence:** captures added, changed, and deleted own properties on selected built-in objects/prototypes between document initialization and the end of the observation window.
- **Better observability:** records script inventory failures, script parse errors, source excerpts, feature-guard expressions, runtime changes, and analysis status. A website with no collected scripts is `no-scripts-collected`, not `no-polyfill-evidence`.
- **Website-level custom implementation metric:** `summary.json` includes `with_custom_implementation_evidence`, counting each website once if any analyzed script modifies an existing standard API. `sites.csv` and `details.json` also expose this evidence.
- **Periodic checkpoints:** after every 100 completed websites, the tool updates `results/sites.csv`, `results/details.json`, `results/summary.json`, and `results/progress.json`. The same files are written once more at completion. `progress.json` records the completed count, requested total, and whether the scan is complete.
- **Reproducibility:** summary includes tool version and SHA-256 of the input Tranco file.

## Requirements

- Node.js 20+
- npm
- Chromium installed by Playwright

## Setup (Windows PowerShell)

```powershell
npm install
npx playwright install chromium
```

## Run

```powershell
npm run scan -- --input top-1m.csv --limit 1000 --concurrency 10 --timeout 20000 --wait 3000 --output results
```

For a quick test:

```powershell
npm run scan -- --input top-1m.csv --limit 10 --concurrency 2 --output results-test
```

Run the unit tests:

```powershell
npm test
```

## Outputs

- `results/sites.csv`: one row per domain, suitable for spreadsheet analysis.
- `results/details.json`: per-script AST evidence, script inventory, runtime descriptor changes, source excerpts, and classifications.
- `results/summary.json`: aggregate site- and script-level classifications, polyfill and custom-implementation website counts, known libraries, input hash, and runtime modification count.

## Classification semantics

### Script-level

- `recognized-library-polyfill`: a known library signature was found. This is a library-identification result, not proof that every module in the file is a polyfill.
- `likely-custom-polyfill`: an allow-listed standard API is assigned a function implementation under a matching feature guard.
- `custom_implementation`: an existing standard API is overwritten, or a standard API candidate is replaced without enough evidence to call it a polyfill. Individual modifications retain this classification even when the containing script has another overall classification.
- `custom-extension`: a non-standard property is added to a built-in object/prototype.
- `unclassified-built-in-modification`: a built-in modification was found but could not be categorized more precisely.
- `feature-detection-only`: feature detection was found without a corresponding detected built-in write.
- `no-polyfill-evidence`: no relevant evidence was found in the analyzed source.
- `analysis-failed`: source parsing failed.

### Website-level

- `recognized-library-polyfill`
- `likely-custom-polyfill`
- `prototype-modification-only`: modifications/custom implementations/extensions were observed, but no likely polyfill was established.
- `no-polyfill-evidence`
- `feature-detection-only`
- `no-scripts-collected`
- `partially-analyzed`
- `website-unreachable`
- `analysis-failed`

`has_polyfill_evidence` is intentionally conservative: it is true only for recognized-library or likely-custom-polyfill classifications. Custom implementations and custom extensions do not count as polyfills.

`with_custom_implementation_evidence` counts websites, not scripts or individual modifications. A website contributes 1 if at least one analyzed script contains a modification classified as `custom_implementation`. The count is independent of `with_polyfill_evidence`; a website can contribute to both metrics.

## How v4 treats representative cases

- `Element.prototype.setAttribute = ...` → `custom_implementation` (the API already exists; the write is not evidence of a polyfill).
- `Date.prototype.getTimeAlias = ...` → `custom-extension` (non-standard property name; not a standard API polyfill).
- `Array.prototype.includes || Object.defineProperty(Array.prototype, "includes", ...)` → `likely-custom-polyfill` (the logical-OR guard protects the `defineProperty` call).
- `Array.prototype.at == null && (Array.prototype.at = function (...) { ... })` → `likely-custom-polyfill` (null-check guard).
- `String.prototype.replaceAll || (String.prototype.replaceAll = function (...) { ... })` → `likely-custom-polyfill`.
- `Array.prototype.with = function (...) { ... }` → `custom_implementation` (unconditional standard API assignment).
- `Object.entries = function (...) { ... }` → `custom_implementation`, while a guarded `Object.fromEntries` implementation in the same script is classified independently as `likely-custom-polyfill`.
- `Function.prototype.call = replacement` → `custom_implementation` because it overwrites an existing standard API, even though the assigned value is an identifier rather than an inline function expression.
- `Object.defineProperties(Array.prototype, { ... })` → each descriptor key is emitted separately and classified independently.

## Important limitations

This is a measurement aid, not a proof engine. The standard-API allow-list is intentionally finite and should be expanded/validated against the language and browser compatibility scope of the study. Runtime changes can be caused by framework instrumentation, custom implementations, or application code. The runtime snapshot covers selected built-ins and observes changes only during the initial page load plus the configured wait; it does not cover every browser API, iframe, worker, service worker, later route, or user interaction. A script may be dynamically generated or inaccessible. A recognized library signature may be bundled or tree-shaken and should be manually validated.

For publication-quality prevalence estimates, manually validate a stratified sample of positives and negatives, preserve the Tranco list date and hash, repeat crawls, and report the browser/version, crawl window, script capture rate, and inconclusive fraction.

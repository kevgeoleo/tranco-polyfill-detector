import test from 'node:test';
import assert from 'node:assert/strict';
import { analyzeScript } from '../src/analyzer.js';

test('guarded standard API implementation is a likely custom polyfill', () => {
  const result = analyzeScript({ url: 'https://example.test/app.js', source: `if (!Array.prototype.flat) { Array.prototype.flat = function () { return [].concat(...this); }; }` });
  assert.equal(result.classification, 'likely-custom-polyfill');
  assert.equal(result.modifications[0].target_scope, 'prototype');
  assert.equal(result.modifications[0].property, 'flat');
  assert.equal(result.modifications[0].feature_guard, true);
});

test('existing Element API override is classified as a custom implementation', () => {
  const result = analyzeScript({ url: 'https://example.test/consent.js', source: `Element.prototype.setAttribute = function (name, value) { return Reflect.apply(original, this, [name, value]); };` });
  assert.equal(result.classification, 'custom_implementation');
  assert.equal(result.modifications[0].api, 'Element.prototype.setAttribute');
  assert.equal(result.modifications[0].classification, 'custom_implementation');
});


test('modification-level custom implementation evidence is retained in mixed scripts', () => {
  const result = analyzeScript({
    url: 'https://example.test/mixed.js',
    source: `if (!Array.prototype.flat) { Array.prototype.flat = function () { return []; }; } Element.prototype.setAttribute = function (name, value) { return original.call(this, name, value); };`
  });
  assert.equal(result.classification, 'likely-custom-polyfill');
  assert.ok(result.modifications.some(m => m.classification === 'likely-custom-polyfill'));
  assert.ok(result.modifications.some(m => m.classification === 'custom_implementation'));
});

test('non-standard Date prototype addition is a custom extension', () => {
  const result = analyzeScript({ url: 'https://example.test/munchkin.js', source: `Date.prototype.getTimeAlias = function () { return this.getTime(); };` });
  assert.equal(result.classification, 'custom-extension');
  assert.equal(result.modifications[0].api, 'Date.prototype.getTimeAlias');
});

test('Object.defineProperties extracts individual keys and scopes', () => {
  const result = analyzeScript({ url: 'https://example.test/bundle.js', source: `Object.defineProperties(Array.prototype, { flat: { value: function () { return []; } }, customHelper: { value: function () {} } });` });
  assert.deepEqual(result.modifications.map(x => x.property).sort(), ['customHelper','flat']);
  assert.ok(result.modifications.every(x => x.target_scope === 'prototype'));
  assert.ok(result.modifications.every(x => x.property !== '*'));
});

test('recognized library is reported separately from AST modifications', () => {
  const result = analyzeScript({ url: 'https://cdn.example.test/core-js/modules/es.array.flat.js', source: '/* bundled module */' });
  assert.equal(result.classification, 'recognized-library-polyfill');
  assert.ok(result.known_libraries.includes('core-js'));
});


test('logical OR guard around Object.defineProperty is a polyfill', () => {
  const result = analyzeScript({ url: 'https://example.test/polyfills.js', source: `Array.prototype.includes || Object.defineProperty(Array.prototype, "includes", { value: function (x) { return false; } });` });
  const mod = result.modifications.find(m => m.api === 'Array.prototype.includes');
  assert.equal(mod.feature_guard, true);
  assert.equal(mod.classification, 'likely-custom-polyfill');
});

test('null guard on Array.prototype.at is a polyfill', () => {
  const result = analyzeScript({ url: 'https://example.test/polyfills.js', source: `Array.prototype.at == null && (Array.prototype.at = function (i) { return this[i]; });` });
  const mod = result.modifications.find(m => m.api === 'Array.prototype.at');
  assert.equal(mod.feature_guard, true);
  assert.equal(mod.classification, 'likely-custom-polyfill');
});

test('unguarded standard API assignment remains a custom implementation', () => {
  const result = analyzeScript({ url: 'https://example.test/app.js', source: `Array.prototype.with = function (i, v) { return []; };` });
  assert.equal(result.modifications[0].feature_guard, false);
  assert.equal(result.modifications[0].classification, 'custom_implementation');
});

test('Object.entries and Object.fromEntries in same script are classified independently', () => {
  const result = analyzeScript({ url: 'https://example.test/app.js', source: `Object.entries = function (o) { return []; }; typeof Object.fromEntries != "function" && (Object.fromEntries = function (x) { return {}; });` });
  const entries = result.modifications.find(m => m.api === 'Object.entries');
  const fromEntries = result.modifications.find(m => m.api === 'Object.fromEntries');
  assert.equal(entries.classification, 'custom_implementation');
  assert.equal(entries.feature_guard, false);
  assert.equal(fromEntries.classification, 'likely-custom-polyfill');
  assert.equal(fromEntries.feature_guard, true);
});

test('logical OR guard recognizes String.prototype.replaceAll', () => {
  const result = analyzeScript({ url: 'https://example.test/app.js', source: `String.prototype.replaceAll || (String.prototype.replaceAll = function (a, b) { return ""; });` });
  assert.equal(result.modifications[0].classification, 'likely-custom-polyfill');
  assert.equal(result.modifications[0].feature_guard, true);
});

test('Function.prototype.call replacement is custom implementation even when assigned by identifier', () => {
  const result = analyzeScript({ url: 'https://example.test/app.js', source: `Function.prototype.call = replacement;` });
  assert.equal(result.modifications[0].implementation_is_function, false);
  assert.equal(result.modifications[0].classification, 'custom_implementation');
});

test('unrelated feature guard elsewhere does not guard an unconditional assignment', () => {
  const result = analyzeScript({ url: 'https://example.test/app.js', source: `if (!Array.prototype.flat) { installFlat(); } Array.prototype.with = function () { return []; };` });
  const mod = result.modifications.find(m => m.api === 'Array.prototype.with');
  assert.equal(mod.feature_guard, false);
  assert.equal(mod.classification, 'custom_implementation');
});


test('missing-feature guard in else branch does not guard the assignment', () => {
  const result = analyzeScript({ url: 'https://example.test/app.js', source: `if (typeof Array.prototype.flat !== "function") { install(); } else { Array.prototype.flat = function () { return []; }; }` });
  const mod = result.modifications.find(m => m.api === 'Array.prototype.flat');
  assert.equal(mod.feature_guard, false);
  assert.equal(mod.classification, 'custom_implementation');
});

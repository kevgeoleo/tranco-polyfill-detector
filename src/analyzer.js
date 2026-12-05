import { parse } from '@babel/parser';
import traverseModule from '@babel/traverse';
const traverse = traverseModule.default;

const BUILT_INS = new Set([
  'Array','String','Object','Number','Boolean','Date','RegExp','Function','Promise',
  'Map','Set','WeakMap','WeakSet','Symbol','BigInt','Error','JSON','Math','Reflect',
  'Intl','URL','URLSearchParams','NodeList','HTMLCollection','Element','Document',
  'Event','CustomEvent','Node','Request','Response','Headers','AbortController',
  'AbortSignal','FormData','Blob','File','TextEncoder','TextDecoder','DOMTokenList',
  'MutationObserver','IntersectionObserver','ResizeObserver'
]);

// A deliberately explicit allow-list. A write to one of these APIs is only
// considered a likely polyfill when it also looks like a replacement function
// and is protected by a feature-presence/absence guard.
const POLYFILLABLE_APIS = new Set([
  'Array.prototype.at','Array.prototype.flat','Array.prototype.flatMap',
  'Array.prototype.findLast','Array.prototype.findLastIndex','Array.prototype.toReversed',
  'Array.prototype.toSorted','Array.prototype.toSpliced','Array.prototype.with',
  'Array.prototype.includes','Array.prototype.find','Array.prototype.findIndex',
  'Array.prototype.fill','Array.from','Array.of',
  'String.prototype.at','String.prototype.includes','String.prototype.startsWith',
  'String.prototype.endsWith','String.prototype.padStart','String.prototype.padEnd',
  'String.prototype.trimStart','String.prototype.trimEnd','String.prototype.replaceAll',
  'String.prototype.matchAll','String.prototype.repeat',
  'Object.assign','Object.create','Object.entries','Object.values','Object.fromEntries',
  'Object.hasOwn','Object.getOwnPropertyDescriptors','Object.is','Object.setPrototypeOf',
  'Number.isFinite','Number.isNaN','Number.isInteger','Number.isSafeInteger',
  'Number.parseInt','Number.parseFloat','Promise.prototype.finally','Promise.allSettled',
  'Promise.any','Promise.withResolvers','Map.prototype.forEach','Set.prototype.forEach',
  'URL.canParse','URL.prototype.toJSON',
  'Element.prototype.matches','Element.prototype.closest','Element.prototype.remove',
  'Element.prototype.append','Element.prototype.prepend','Element.prototype.toggleAttribute',
  'Node.prototype.contains','Node.prototype.isConnected','DOMTokenList.prototype.replace',
  'AbortController','AbortSignal.timeout','AbortSignal.any'
]);

const EXISTING_STANDARD_APIS = new Set([
  'Array.prototype.map','Array.prototype.filter','Array.prototype.reduce','Array.prototype.forEach',
  'Array.prototype.slice','Array.prototype.splice','Array.prototype.sort','Array.prototype.join',
  'String.prototype.slice','String.prototype.substring','String.prototype.indexOf',
  'String.prototype.toLowerCase','String.prototype.toUpperCase','Date.prototype.getTime',
  'Date.prototype.toISOString','Element.prototype.setAttribute','Element.prototype.getAttribute',
  'Element.prototype.removeAttribute','Object.prototype.hasOwnProperty','Object.prototype.toString',
  'Function.prototype.call','Function.prototype.apply','Function.prototype.bind',
  'Promise.prototype.then','Promise.prototype.catch','Promise.prototype.finally'
]);

const KNOWN_LIBRARY_PATTERNS = [
  ['core-js', /(?:core-js(?:\/|@|[-.]|$)|corejs\s*\/\s*modules)/i],
  ['core-js-pure', /core-js-pure/i],
  ['polyfill.io', /(?:polyfill\.io|cdn\.polyfill\.io)/i],
  ['es-shims', /(?:es-shims|es-abstract|es\d+\.shim)/i],
  ['babel-polyfill', /babel-polyfill/i],
  ['regenerator-runtime', /regenerator-runtime/i],
  ['whatwg-fetch', /whatwg-fetch/i],
  ['webcomponents-polyfill', /(?:@webcomponents\/|webcomponents(?:-polyfills|js|-polyfill))/i]
];

function memberName(node) {
  if (!node) return null;
  if (node.type === 'Identifier') return node.name;
  if (['StringLiteral','NumericLiteral'].includes(node.type)) return String(node.value);
  if (node.type === 'MemberExpression') return node.computed ? memberName(node.property) : node.property?.name ?? null;
  return null;
}
function builtInObject(node) {
  if (node?.type === 'Identifier' && BUILT_INS.has(node.name)) return { target: node.name, scope: 'constructor' };
  if (node?.type === 'MemberExpression' && memberName(node.property) === 'prototype' && node.object?.type === 'Identifier' && BUILT_INS.has(node.object.name)) {
    return { target: node.object.name, scope: 'prototype' };
  }
  return null;
}
function isFunctionLike(node) {
  return Boolean(node && ['FunctionExpression','ArrowFunctionExpression','ObjectMethod','ClassExpression'].includes(node.type));
}
function propertyKey(node) {
  if (!node) return null;
  if (node.type === 'ObjectProperty' || node.type === 'ObjectMethod') {
    if (!node.computed && node.key.type === 'Identifier') return node.key.name;
    if (['StringLiteral','NumericLiteral'].includes(node.key.type)) return String(node.key.value);
  }
  return null;
}
function descriptorValueIsFunction(descriptor) {
  if (!descriptor || descriptor.type !== 'ObjectExpression') return false;
  const value = descriptor.properties.find(p => propertyKey(p) === 'value');
  return isFunctionLike(value?.value) || isFunctionLike(value);
}
function extractDefineProperties(target, descriptors) {
  if (descriptors?.type !== 'ObjectExpression') return [{ property: null, implementation_is_function: false }];
  const out = [];
  for (const prop of descriptors.properties) {
    const name = propertyKey(prop);
    if (name) out.push({ property: name, implementation_is_function: descriptorValueIsFunction(prop.value ?? prop) });
  }
  return out.length ? out : [{ property: null, implementation_is_function: false }];
}
function escapeRegExp(value) { return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }
function guardEvidence(path, source, target, property, scope) {
  if (!property || property === '*') return { detected: false, expression: null };
  const api = `${target}${scope === 'prototype' ? '.prototype' : ''}.${property}`;
  const apiPattern = new RegExp(`\\b${api.split('.').map(escapeRegExp).join('\\s*\\.\\s*')}\\b`);
  let p = path;
  while (p && !p.isProgram()) {
    let test = null;
    let kind = null;
    if (p.isIfStatement() && p.node.consequent && path.node.start >= p.node.consequent.start && path.node.end <= p.node.consequent.end) { test = p.node.test; kind = 'condition'; }
    else if (p.isConditionalExpression() && p.node.consequent && path.node.start >= p.node.consequent.start && path.node.end <= p.node.consequent.end) { test = p.node.test; kind = 'condition'; }
    else if (p.isLogicalExpression() && p.node.right && path.node.start >= p.node.right.start && path.node.end <= p.node.right.end) { test = p.node.left; kind = p.node.operator; }
    if (test) {
      const text = source.slice(test.start ?? 0, test.end ?? 0);
      if (apiPattern.test(text)) {
        const normalized = text.replace(/\s+/g, ' ');
        const explicitMissing = /(?:===?|!==?)\s*(?:null|undefined|void\s+0)|typeof\s+[^=!]+(?:===?|!==?)\s*["'](?:undefined|function)["']|!\s*(?:\([^)]*\)|[\w$.]+)/i.test(text)
          || /(?:["'][^"']+["']\s+in\s+|\bin\s+)/i.test(text);
        // `api || install(api)` installs only when the API is falsy. For &&,
        // require an explicit absence test such as `api == null` or `!api`.
        const guarded = (kind === '||' && apiPattern.test(text)) || ((kind === '&&' || kind === 'condition') && explicitMissing);
        if (guarded) return { detected: true, expression: normalized.slice(0, 300) };
      }
    }
    p = p.parentPath;
  }
  return { detected: false, expression: null };
}
function apiName(target, scope, property) {
  return `${target}.${scope === 'prototype' ? 'prototype.' : ''}${property ?? '*'}`;
}

export function analyzeScript({ url = '', source = '', pageUrl = '' }) {
  const libraries = new Set();
  for (const [name, pattern] of KNOWN_LIBRARY_PATTERNS) if (pattern.test(url) || pattern.test(source.slice(0, 500000))) libraries.add(name);
  const modifications = [];
  let parseError = null;
  let recoverableParseErrors = [];
  let featureDetectionCount = 0;

  try {
    const ast = parse(source, {
      sourceType: 'unambiguous', allowReturnOutsideFunction: true,
      errorRecovery: true,
      plugins: ['jsx','typescript','decorators-legacy','classProperties','dynamicImport','optionalChaining','topLevelAwait']
    });
    recoverableParseErrors = (ast.errors ?? []).map(e => e.message).slice(0, 10);

    const add = (path, targetInfo, property, operation, implementationIsFunction = false) => {
      if (!targetInfo || !property && property !== null) return;
      const api = apiName(targetInfo.target, targetInfo.scope, property);
      const guard = guardEvidence(path, source, targetInfo.target, property, targetInfo.scope);
      modifications.push({
        target: targetInfo.target,
        target_scope: targetInfo.scope,
        property: property ?? '*',
        api,
        operation,
        feature_guard: guard.detected,
        feature_guard_expression: guard.expression,
        implementation_is_function: Boolean(implementationIsFunction),
        standard_api_candidate: POLYFILLABLE_APIS.has(api),
        existing_standard_api: EXISTING_STANDARD_APIS.has(api),
        line: path.node.loc?.start.line ?? null,
        column: path.node.loc?.start.column ?? null,
        source_excerpt: source.slice(Math.max(0, (path.node.start ?? 0) - 100), Math.min(source.length, (path.node.end ?? 0) + 180)).replace(/\s+/g, ' ').slice(0, 350)
      });
    };

    traverse(ast, {
      IfStatement(path) {
        const test = source.slice(path.node.test.start ?? 0, path.node.test.end ?? 0);
        if (/\b(?:Array|String|Object|Number|Promise|Element|Node|URL)\b/.test(test) && /undefined|\bin\b|!|typeof|hasOwnProperty/i.test(test)) featureDetectionCount++;
      },
      AssignmentExpression(path) {
        const left = path.node.left;
        if (left.type !== 'MemberExpression') return;
        const base = builtInObject(left.object);
        if (base) add(path, base, memberName(left.property), 'assignment', isFunctionLike(path.node.right));
        else {
          const replaced = builtInObject(left);
          if (replaced) add(path, replaced, '*', 'prototype-replacement', isFunctionLike(path.node.right));
        }
      },
      CallExpression(path) {
        const n = path.node;
        const callee = n.callee;
        if (callee.type === 'MemberExpression' && callee.object.type === 'Identifier' && callee.object.name === 'Object' && ['defineProperty','defineProperties'].includes(memberName(callee.property))) {
          const targetInfo = builtInObject(n.arguments[0]);
          if (!targetInfo) return;
          if (memberName(callee.property) === 'defineProperty') {
            const prop = ['StringLiteral','NumericLiteral'].includes(n.arguments[1]?.type) ? String(n.arguments[1].value) : null;
            add(path, targetInfo, prop, 'Object.defineProperty', descriptorValueIsFunction(n.arguments[2]));
          } else {
            for (const item of extractDefineProperties(targetInfo, n.arguments[1])) add(path, targetInfo, item.property, 'Object.defineProperties', item.implementation_is_function);
          }
        }
        if (callee.type === 'MemberExpression' && callee.object.type === 'Identifier' && callee.object.name === 'Reflect' && memberName(callee.property) === 'set') {
          const targetInfo = builtInObject(n.arguments[0]);
          if (targetInfo) add(path, targetInfo, ['StringLiteral','NumericLiteral'].includes(n.arguments[1]?.type) ? String(n.arguments[1].value) : null, 'Reflect.set', isFunctionLike(n.arguments[2]));
        }
      },
      UnaryExpression(path) {
        const arg = path.node.argument;
        if (path.node.operator === 'delete' && arg.type === 'MemberExpression') {
          const targetInfo = builtInObject(arg.object);
          if (targetInfo) add(path, targetInfo, memberName(arg.property), 'delete');
        }
      }
    });
  } catch (e) { parseError = e.message; }

  const unique = [...new Map(modifications.map(m => [`${m.api}:${m.operation}:${m.line}:${m.column}`, m])).values()];
  const recognized = libraries.size > 0;
  const classifications = unique.map(m => {
    if (m.standard_api_candidate && m.implementation_is_function && m.feature_guard) return 'likely-custom-polyfill';
    if (m.existing_standard_api || (m.standard_api_candidate && m.implementation_is_function)) return 'custom_implementation';
    if (!m.standard_api_candidate && m.property !== '*' && !m.existing_standard_api) return 'custom-extension';
    return 'unclassified-built-in-modification';
  });
  // Preserve evidence at the individual modification level. A script can
  // contain more than one kind of modification, so its overall classification
  // alone is not sufficient for website-level evidence counts.
  unique.forEach((modification, index) => {
    modification.classification = classifications[index];
  });
  let classification = 'no-polyfill-evidence';
  if (parseError) classification = 'analysis-failed';
  else if (recognized) classification = 'recognized-library-polyfill';
  else if (classifications.includes('likely-custom-polyfill')) classification = 'likely-custom-polyfill';
  else if (classifications.includes('custom_implementation')) classification = 'custom_implementation';
  else if (classifications.includes('custom-extension')) classification = 'custom-extension';
  else if (unique.length) classification = 'unclassified-built-in-modification';
  else if (featureDetectionCount) classification = 'feature-detection-only';

  return {
    page_url: pageUrl, script_url: url, bytes: Buffer.byteLength(source),
    known_libraries: [...libraries], classification,
    modification_count: unique.length, modifications: unique,
    feature_detection_count: featureDetectionCount,
    parse_error: parseError, recoverable_parse_errors: recoverableParseErrors
  };
}

export const RUNTIME_AUDIT_INIT = `(() => {
  const names = ${JSON.stringify([...BUILT_INS])};
  const baseline = new Map();
  const describe = (obj) => {
    const entries = new Map();
    for (const key of Reflect.ownKeys(obj)) {
      const d = Object.getOwnPropertyDescriptor(obj, key);
      if (d) entries.set(String(key), { value: d.value, get: d.get, set: d.set, enumerable: d.enumerable, configurable: d.configurable, writable: d.writable });
    }
    return entries;
  };
  for (const name of names) {
    if (name === 'globalThis') continue;
    try {
      const value = globalThis[name];
      if (value && (typeof value === 'function' || typeof value === 'object')) {
        baseline.set(name, describe(value));
        if (value.prototype && (typeof value.prototype === 'object' || typeof value.prototype === 'function')) baseline.set(name + '.prototype', describe(value.prototype));
      }
    } catch {}
  }
  Object.defineProperty(globalThis, '__trancoPolyfillAudit', {
    configurable: true, enumerable: false, value: {
      diff() {
        const changes = [];
        for (const [target, before] of baseline) {
          const parts = target.split('.');
          let obj = globalThis[parts[0]];
          if (parts[1] === 'prototype') obj = obj && obj.prototype;
          if (!obj) continue;
          const after = describe(obj);
          for (const [key, d] of after) {
            const old = before.get(key);
            if (!old) changes.push({ target, property: key, operation: 'runtime-added', descriptor: { enumerable: d.enumerable, configurable: d.configurable, writable: d.writable }, function_value: typeof d.value === 'function' });
            else if (old.value !== d.value || old.get !== d.get || old.set !== d.set) changes.push({ target, property: key, operation: 'runtime-changed', descriptor: { enumerable: d.enumerable, configurable: d.configurable, writable: d.writable }, function_value: typeof d.value === 'function' });
          }
          for (const key of before.keys()) if (!after.has(key)) changes.push({ target, property: key, operation: 'runtime-deleted', function_value: false });
        }
        return changes;
      }
    }
  });
})();`;

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import vm from 'node:vm';
import http from 'node:http';

// ---------------------------------------------------------------------------
// Correctif du bug « AbortController.timeout is not a function » dans
// public/app.js : la fonction timeoutSignal(ms) a été ajoutée avec un
// fallback (setTimeout + abort manuel) quand AbortController.timeout
// n'existe pas, et resolvePlace() l'utilise à la place d'un appel direct.
//
// public/app.js est un module navigateur (window/document/maplibregl) : on
// ne peut pas l'importer sous Node. À la place on lit le fichier, on extrait
// le VRAI code de timeoutSignal par accolades, et on l'évalue dans un
// contexte node:vm dont l'AbortController est contrôlé (avec ou sans .timeout).
// ---------------------------------------------------------------------------

const HERE = dirname(fileURLToPath(import.meta.url));
const APP_JS = join(HERE, '..', 'public', 'app.js');
const SRC = readFileSync(APP_JS, 'utf8');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Extrait le texte source de la fonction `name` (accolades équilibrées). */
function extractFunction(src, name) {
  const re = new RegExp(`function\\s+${name}\\s*\\(`);
  const m = re.exec(src);
  assert.ok(m, `la fonction ${name} doit exister dans public/app.js`);
  const start = m.index;
  const braceStart = src.indexOf('{', m.index);
  assert.ok(braceStart !== -1, `${name} doit avoir un corps`);
  let depth = 0;
  for (let i = braceStart; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}') {
      depth--;
      if (depth === 0) return { text: src.slice(start, i + 1), start, end: i + 1 };
    }
  }
  assert.fail(`${name} : accolades non équilibrées`);
}

/**
 * Évalue le vrai code de timeoutSignal extrait de public/app.js dans un
 * contexte vm où `AbortController` est remplacé par `abortControllerClass`.
 */
function loadTimeoutSignal(abortControllerClass) {
  const { text } = extractFunction(SRC, 'timeoutSignal');
  const context = vm.createContext({
    AbortController: abortControllerClass,
    setTimeout,
    clearTimeout,
    console
  });
  const fn = vm.runInContext(`(${text})`, context, { filename: 'public/app.js#timeoutSignal' });
  assert.equal(typeof fn, 'function', 'timeoutSignal doit être une fonction');
  return fn;
}

// --- AbortController « moderne » : .timeout existe, on l'espionne -----------
// Dans les vrais navigateurs modernes, AbortController.timeout(ms) renvoie un
// AbortSignal ; on reproduit ça fidèlement via AbortSignal.timeout(ms).
const NativeAC = AbortController;
function makeModernAC(calls) {
  return class ModernAC extends NativeAC {
    static timeout(ms) {
      calls.push(ms);
      return AbortSignal.timeout(ms);
    }
  };
}

// --- AbortController « vieux navigateur » : pas de méthode statique .timeout -
function makeLegacyAC() {
  return class LegacyAC {
    constructor() {
      this._controller = new NativeAC();
      this.signal = this._controller.signal;
    }
    abort(reason) {
      this._controller.abort(reason);
    }
  };
}

// ===========================================================================
// 1. Cas moderne : AbortController.timeout existe
// ===========================================================================

test('timeoutSignal utilise AbortController.timeout quand il existe', async () => {
  const calls = [];
  const timeoutSignal = loadTimeoutSignal(makeModernAC(calls));

  const signal = timeoutSignal(50);
  assert.ok(signal, 'timeoutSignal(50) doit retourner un signal');
  assert.deepEqual(calls, [50], 'AbortController.timeout doit être appelé avec le délai');
  assert.equal(signal.aborted, false, 'le signal ne doit pas être aborted immédiatement');

  await sleep(120);
  assert.equal(signal.aborted, true, 'le signal doit être aborted après le délai');
});

test('fetch avec un signal produit par timeoutSignal (cas moderne) fonctionne', async (t) => {
  const calls = [];
  const timeoutSignal = loadTimeoutSignal(makeModernAC(calls));

  const server = http.createServer((req, res) => {
    setTimeout(() => res.end('ok'), 20);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.closeAllConnections?.() ?? server.close());
  const url = `http://127.0.0.1:${server.address().port}/`;

  const res = await fetch(url, { signal: timeoutSignal(2000) });
  assert.equal(res.ok, true);
  assert.equal(await res.text(), 'ok');
  assert.deepEqual(calls, [2000]);
});

// ===========================================================================
// 2. Cas vieux navigateur (le bug) : AbortController.timeout ABSENT
// ===========================================================================

test('timeoutSignal ne throw PAS quand AbortController.timeout est absent (bug original)', async () => {
  const LegacyAC = makeLegacyAC();
  assert.equal(typeof LegacyAC.timeout, 'undefined', 'le mock legacy ne doit pas avoir .timeout');
  const timeoutSignal = loadTimeoutSignal(LegacyAC);

  let signal;
  assert.doesNotThrow(() => {
    signal = timeoutSignal(30);
  }, '« AbortController.timeout is not a function » ne doit plus se produire');
  assert.ok(signal, 'un signal doit être retourné même sans AbortController.timeout');
  assert.equal(signal.aborted, false, 'pas aborted immédiatement');

  await sleep(80);
  assert.equal(signal.aborted, true, 'le signal doit devenir aborted après ~30 ms (vérifié à 80 ms)');
});

test('fetch avec le signal de fallback est aborté après le délai (vieux navigateur)', async (t) => {
  const timeoutSignal = loadTimeoutSignal(makeLegacyAC());

  // Serveur qui ne répond jamais : le fetch ne doit se terminer que par abort.
  const server = http.createServer(() => { /* réponse jamais envoyée */ });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.closeAllConnections?.();
    server.close();
  });
  const url = `http://127.0.0.1:${server.address().port}/`;

  await assert.rejects(
    fetch(url, { signal: timeoutSignal(30) }),
    (err) => err.name === 'AbortError' || err.name === 'TimeoutError'
  );
});

// ===========================================================================
// 3. Le signal retourné est bien un AbortSignal
// ===========================================================================

test('le signal retourné est un AbortSignal (instanceof + propriété aborted)', () => {
  for (const AC of [makeModernAC([]), makeLegacyAC()]) {
    const timeoutSignal = loadTimeoutSignal(AC);
    const signal = timeoutSignal(1000);
    assert.ok(signal instanceof AbortSignal, 'instanceof AbortSignal');
    assert.equal(typeof signal.aborted, 'boolean', 'propriété aborted présente');
    assert.equal(typeof signal.addEventListener, 'function', 'méthodes d\'AbortSignal présentes');
  }
});

// ===========================================================================
// 4. Régression : plus d'appel direct à AbortController.timeout( hors de
//    la fonction timeoutSignal (et hors commentaires) dans public/app.js
// ===========================================================================

/** Supprime les commentaires ligne et bloc en respectant strings et regex. */
function stripComments(src) {
  let out = '';
  let i = 0;
  let state = 'code'; // code | line | block | ' | " | ` | regex
  let prevSig = '';
  const exprBefore = new Set(['', '(', '[', '{', ',', ';', ':', '!', '&', '|', '?', '+', '-', '*', '%', '^', '~', '<', '>', '=', '\n', '\t', ' ']);
  while (i < src.length) {
    const c = src[i];
    const next = src[i + 1];
    if (state === 'code') {
      if (c === '/' && next === '/') { state = 'line'; out += '  '; i += 2; continue; }
      if (c === '/' && next === '*') { state = 'block'; out += '  '; i += 2; continue; }
      if (c === "'" || c === '"' || c === '`') { state = c; out += c; i++; continue; }
      if (c === '/' && exprBefore.has(prevSig)) { state = 'regex'; out += c; i++; continue; }
      out += c;
      if (!/\s/.test(c)) prevSig = c;
      i++;
    } else if (state === 'line') {
      if (c === '\n') { state = 'code'; out += '\n'; } else out += ' ';
      i++;
    } else if (state === 'block') {
      if (c === '*' && next === '/') { state = 'code'; out += '  '; i += 2; continue; }
      out += c === '\n' ? '\n' : ' ';
      i++;
    } else { // string / template / regex
      out += c;
      if (c === '\\') { out += next ?? ''; i += 2; continue; }
      i++;
      if (c === state) { state = 'code'; prevSig = c; }
    }
  }
  return out;
}

test('aucun appel direct à AbortController.timeout( hors commentaires et hors timeoutSignal', () => {
  const code = stripComments(SRC);

  // Le seul endroit autorisé à appeler AbortController.timeout( est le corps
  // de la fonction timeoutSignal elle-même.
  const helper = extractFunction(code, 'timeoutSignal');
  const outside = code.slice(0, helper.start) + code.slice(helper.end);

  const lines = outside.split('\n');
  const offenders = lines
    .map((line, idx) => ({ line, idx: idx + 1 }))
    .filter(({ line }) => line.includes('AbortController.timeout('));
  assert.deepEqual(
    offenders.map((o) => o.line.trim()),
    [],
    `appel direct à AbortController.timeout( hors de timeoutSignal : ${offenders.map((o) => `ligne ${o.idx}: ${o.line.trim()}`).join('; ')}`
  );

  // Et resolvePlace() doit passer par timeoutSignal, pas par un appel direct.
  const resolvePlace = extractFunction(code, 'resolvePlace');
  assert.ok(
    resolvePlace.text.includes('timeoutSignal('),
    'resolvePlace() doit utiliser timeoutSignal(...)'
  );
  assert.ok(
    !resolvePlace.text.includes('AbortController.timeout('),
    'resolvePlace() ne doit plus appeler AbortController.timeout( directement'
  );

  // Le commentaire seul ne compte pas : on vérifie qu'il reste au moins un
  // appel (gardé) dans le helper, donc le test ci-dessus n'est pas vide.
  assert.ok(
    helper.text.includes('AbortController.timeout('),
    'le helper timeoutSignal doit contenir l\'appel gardé à AbortController.timeout('
  );
});

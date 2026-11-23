// Tests HTTP de bout en bout de server.mjs (routes /api/pois, /api/pois/:id,
// statiques, sécurité) en démarrant le VRAI serveur dans un process enfant,
// depuis une COPIE du projet dans un dossier temporaire (le vrai data/ du
// projet n'est jamais touché).
//
// Isolation réseau : le process enfant démarre avec `--import setup.mjs` qui
// (1) gèle l'horloge (Date mockée sur 2026-11-23T10:00:00Z, jour Paris
// 2026-11-23) et (2) remplace globalThis.fetch par un rejet systématique :
// AUCUN appel réseau réel ne peut sortir, même en cas de bug. Un snapshot
// « marches.json » daté du jour gelé est pré-écrit dans le data/ temporaire :
// le fetcher le sert SANS appel API (vérifié via source: 'snapshot-disque').
// Les requêtes de test elles-mêmes ne visent que 127.0.0.1 (loopback).
// Commentaires en français.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, cpSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import { mapperMarche } from '../src/marches.js';
import { dateJourEuropeParis } from '../src/timezone.js';

const __dirname = dirname(fileURLToPath(import.meta.url));

// Horloge gelée dans le process enfant : 2026-11-23T10:00:00Z = 11:00 à Paris.
const JOUR_FIXE = '2026-11-23T10:00:00Z';
const DATE_JOUR = dateJourEuropeParis(new Date(JOUR_FIXE)); // '2026-11-23'

function recordMarche(overrides = {}) {
  return {
    id_marche: 1,
    nom_court: 'Test',
    nom_long: 'Marché test',
    produit: 'Alimentaire',
    ardt: 17,
    localisation: 'rue de Test, Paris',
    jours_tenue: '',
    lundi: 0, mardi: 0, mercredi: 0, jeudi: 0, vendredi: 0, samedi: 0, dimanche: 0,
    secteur: 'Test',
    gestionnaire: 'Ville de Paris',
    lineaire: 100,
    h_deb_sem_1: '08h00', h_fin_sem_1: '13h30',
    geo_point_2d: { lon: 2.3, lat: 48.85 },
    geo_shape: null,
    ...overrides,
  };
}

// A=mercredi+samedi (17e, alimentaire), B=lundi (11e, bio), C=dimanche (11e, fleurs).
function troisPois() {
  return [
    mapperMarche(recordMarche({ id_marche: 16, nom_long: 'Marché des Batignolles', ardt: 17, produit: 'Alimentaire', mercredi: 1, samedi: 1, jours_tenue: 'mercredi, samedi' })),
    mapperMarche(recordMarche({ id_marche: 42, nom_long: 'Marché biologique', ardt: 11, produit: 'Alimentaire bio', lundi: 1, jours_tenue: 'lundi' })),
    mapperMarche(recordMarche({ id_marche: 7, nom_long: 'Marché aux fleurs', ardt: 11, produit: 'Fleurs', dimanche: 1, jours_tenue: 'dimanche' })),
  ];
}

let racineTmp = null;
let child = null;
let base = null;
let childStdout = ''; // logs du process enfant (preuve du snapshot du jour réutilisé)

before(async () => {
  racineTmp = mkdtempSync(join(tmpdir(), 'detours-server-'));
  // Copie du projet (server.mjs, src/, api/, public/, data/cities) dans le temporaire.
  cpSync(join(__dirname, '..', 'server.mjs'), join(racineTmp, 'server.mjs'));
  cpSync(join(__dirname, '..', 'src'), join(racineTmp, 'src'), { recursive: true });
  cpSync(join(__dirname, '..', 'api'), join(racineTmp, 'api'), { recursive: true });
  cpSync(join(__dirname, '..', 'public'), join(racineTmp, 'public'), { recursive: true });
  cpSync(join(__dirname, '..', 'data', 'cities'), join(racineTmp, 'data', 'cities'), { recursive: true });
  // Snapshot du jour gelé : servi sans appel API.
  writeFileSync(
    join(racineTmp, 'data', 'marches.json'),
    JSON.stringify({ type: 'marche', city: 'paris', date: DATE_JOUR, source: 'test', misAJourLe: 'test', total: 3, pois: troisPois() }),
  );
  // Setup injecté dans l'enfant : horloge gelée + fetch verrouillé (jamais de réseau réel).
  const setupPath = join(racineTmp, 'setup.mjs');
  writeFileSync(
    setupPath,
    [
      "import { mock } from 'node:test';",
      `mock.timers.enable({ apis: ['Date'], now: new Date(${JSON.stringify(JOUR_FIXE)}) });`,
      "globalThis.fetch = () => Promise.reject(new Error('réseau réel interdit dans les tests'));",
      '',
    ].join('\n'),
  );
  const port = 18200 + Math.floor(Math.random() * 700);
  base = `http://127.0.0.1:${port}`;
  child = spawn(process.execPath, ['--import', setupPath, 'server.mjs'], {
    cwd: racineTmp,
    env: { ...process.env, PORT: String(port) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stdout.on('data', (d) => { childStdout += d; });
  child.stderr.on('data', (d) => { stderr += d; });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`démarrage serveur timeout. stdout=${childStdout} stderr=${stderr}`)), 15000);
    child.stdout.on('data', () => { if (childStdout.includes('Détours local')) { clearTimeout(timer); resolve(); } });
    child.on('exit', (code) => { clearTimeout(timer); reject(new Error(`server exited code=${code}. stderr=${stderr}`)); });
  });
});

after(() => {
  if (child) child.kill('SIGTERM');
  if (racineTmp) rmSync(racineTmp, { recursive: true, force: true });
});

test('GET /api/pois?type=marche : 200 JSON, no-store + nosniff, données du jour servies SANS appel API', async () => {
  const res = await fetch(`${base}/api/pois?type=marche`);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  assert.match(res.headers.get('content-type'), /application\/json/);
  const body = await res.json();
  assert.equal(body.total, 3);
  // server.mjs sert le cache mémoire alimenté au démarrage par le snapshot
  // disque du jour : 0 appel API (le fetch de l'enfant est verrouillé en rejet,
  // donc tout appel réseau aurait produit une liste vide + une erreur loguée).
  assert.equal(body.source, 'cache-memoire');
  assert.equal(body.date, DATE_JOUR);
  assert.ok(body.pois.every((p) => p.category === 'marche' && p.city === 'paris'));
  assert.match(
    childStdout,
    /Snapshot du jour r[ée]utilis[ée] depuis le disque/,
    'le log du serveur prouve que le snapshot du jour a été réutilisé sans appel API',
  );
});

test('GET /api/pois?jour=… : 0=lundi…6=dimanche, nom FR, invalide', async () => {
  const ids = async (q) => (await (await fetch(`${base}/api/pois?${q}`)).json()).pois.map((p) => p.id);
  assert.deepEqual(await ids('jour=0'), ['marche-42'], 'convention 0=lundi');
  assert.deepEqual(await ids('jour=2'), ['marche-16']);
  assert.deepEqual(await ids('jour=mercredi'), ['marche-16']);
  assert.deepEqual(await ids('jour=6'), ['marche-7']);
  assert.deepEqual(await ids('jour=1'), []); // mardi : aucun
  assert.deepEqual(await ids('jour=bidon'), []);
});

test('GET /api/pois : filtres combinés jour + arrondissement + produit', async () => {
  const body = await (await fetch(`${base}/api/pois?jour=0&arrondissement=11&produit=bio`)).json();
  assert.deepEqual(body.pois.map((p) => p.id), ['marche-42']);
  const vide = await (await fetch(`${base}/api/pois?jour=6&produit=bio`)).json();
  assert.equal(vide.total, 0);
  const r = await (await fetch(`${base}/api/pois?arrondissement=11e&jour=dimanche`)).json();
  assert.deepEqual(r.pois.map((p) => p.id), ['marche-7']);
});

test('GET /api/pois?type=inconnu : 404', async () => {
  const res = await fetch(`${base}/api/pois?type=fontaine`);
  assert.equal(res.status, 404);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  assert.match((await res.json()).error, /inconnu/i);
});

test('GET /api/pois/:id : 200 POI complet, puis 404 POI inconnu', async () => {
  const ok = await fetch(`${base}/api/pois/marche-16?type=marche`);
  assert.equal(ok.status, 200);
  const body = await ok.json();
  assert.equal(body.poi.id, 'marche-16');
  assert.deepEqual(body.poi.jours, [2, 5]);

  const ko = await fetch(`${base}/api/pois/marche-999?type=marche`);
  assert.equal(ko.status, 404);
  assert.match((await ko.json()).error, /introuvable/i);
});

test('statiques : / -> 200 text/html, /style.css -> 200 text/css, HEAD sans corps', async () => {
  const index = await fetch(`${base}/`);
  assert.equal(index.status, 200);
  assert.match(index.headers.get('content-type'), /text\/html/);
  assert.match(await index.text(), /<html/i);

  const css = await fetch(`${base}/style.css`);
  assert.equal(css.status, 200);
  assert.match(css.headers.get('content-type'), /text\/css/);

  const head = await fetch(`${base}/`, { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(await head.text(), '', 'HEAD : aucun corps');
});

test('sécurité : path traversal bloqué (403), URI invalide -> 400, méthode non GET -> 405', async () => {
  const traversal = await fetch(`${base}/%2e%2e%2fserver.mjs`);
  assert.equal(traversal.status, 403, 'path traversal /%2e%2e%2f… doit être bloqué');

  const traversalData = await fetch(`${base}/data/%2e%2e%2f%2e%2e%2fserver.mjs`);
  assert.equal(traversalData.status, 403, 'traversal via le préfixe /data/ aussi bloqué');

  const invalide = await fetch(`${base}/%`);
  assert.equal(invalide.status, 400, 'decodeURIComponent invalide -> 400 (pas de crash)');

  const post = await fetch(`${base}/api/pois`, { method: 'POST' });
  assert.equal(post.status, 405);
});

test('GET /api/cities : 200 JSON (bonus, data/cities cloné)', async () => {
  const res = await fetch(`${base}/api/cities`);
  assert.equal(res.status, 200);
  const cities = await res.json();
  assert.ok(Array.isArray(cities) && cities.some((c) => c.id === 'paris'));
});

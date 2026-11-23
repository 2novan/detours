// Tests du handler serverless /api/pois (api/pois.js) : liste, filtres
// (jour/arrondissement/produit, combinés), 404 type inconnu, /api/pois/:id,
// 404 POI inconnu, en-têtes Cache-Control: no-store + X-Content-Type-Options.
//
// Isolation : le handler est importé depuis une COPIE placée dans un dossier
// temporaire (jamais depuis /workspace) avec process.chdir() dans ce dossier,
// pour ne JAMAIS lire/écrire le vrai data/ du projet. Un snapshot « du jour »
// y est pré-écrit. L'horloge est gelée via mock.timers (Date) et globalThis.fetch
// est remplacé par un garde-fou qui lève : AUCUN appel réseau réel possible.
// Commentaires en français.
import { test, before, after, mock } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, cpSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { mapperMarche } from '../src/marches.js';
import { dateJourEuropeParis } from '../src/timezone.js';

const __dirname = dirname(fileURLToPath(import.meta.url));

// Horloge gelée : 2026-11-23T10:00:00Z = 11:00 à Paris (hiver) => jour 2026-11-23.
const JOUR_FIXE = '2026-11-23T10:00:00Z';
const DATE_JOUR = dateJourEuropeParis(new Date(JOUR_FIXE)); // '2026-11-23'

// Record API minimal (geo_point_2d présent, geo_shape null => geometry Point).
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

// Trois marchés : A=mercredi+samedi (17e, alimentaire), B=lundi (11e, bio), C=dimanche (11e, fleurs).
function poisSnapshot() {
  return [
    mapperMarche(recordMarche({ id_marche: 16, nom_long: 'Marché des Batignolles', ardt: 17, produit: 'Alimentaire', mercredi: 1, samedi: 1, jours_tenue: 'mercredi, samedi' })),
    mapperMarche(recordMarche({ id_marche: 42, nom_long: 'Marché biologique', ardt: 11, produit: 'Alimentaire bio', lundi: 1, jours_tenue: 'lundi' })),
    mapperMarche(recordMarche({ id_marche: 7, nom_long: 'Marché aux fleurs', ardt: 11, produit: 'Fleurs', dimanche: 1, jours_tenue: 'dimanche' })),
  ];
}

// Mock de res chaînable (comme test/api-cities.test.js).
function mockRes() {
  const headers = {};
  const res = {
    headers,
    statusCode: null,
    body: null,
    setHeader(name, value) { headers[name.toLowerCase()] = value; return res; },
    status(code) { res.statusCode = code; return res; },
    end(body) { res.body = body; return res; },
  };
  return res;
}

let handler = null;
let racineTmp = null;
let ancienCwd = null;
let vraiFetch = null;

before(async () => {
  racineTmp = mkdtempSync(join(tmpdir(), 'detours-api-pois-'));
  // Copie de api/pois.js + src/ dans le dossier temporaire.
  mkdirSync(join(racineTmp, 'api'), { recursive: true });
  cpSync(join(__dirname, '..', 'api', 'pois.js'), join(racineTmp, 'api', 'pois.js'));
  cpSync(join(__dirname, '..', 'src'), join(racineTmp, 'src'), { recursive: true });
  // Snapshot daté du jour (horloge gelée) : servi SANS aucun appel API.
  const dossierData = join(racineTmp, 'data');
  mkdirSync(dossierData, { recursive: true });
  writeFileSync(
    join(dossierData, 'marches.json'),
    JSON.stringify({ type: 'marche', city: 'paris', date: DATE_JOUR, source: 'test', misAJourLe: 'test', total: 3, pois: poisSnapshot() }),
  );
  // Verrouillages AVANT l'import du module (qui résout data/ au niveau module) :
  mock.timers.enable({ apis: ['Date'], now: new Date(JOUR_FIXE) }); // horloge gelée
  vraiFetch = globalThis.fetch;
  globalThis.fetch = () => { throw new Error('Appel réseau réel interdit dans les tests'); };
  ancienCwd = process.cwd();
  process.chdir(racineTmp); // resolveDataDir() trouvera <racineTmp>/data
  handler = (await import(pathToFileURL(join(racineTmp, 'api', 'pois.js')).href)).default;
});

after(() => {
  process.chdir(ancienCwd);
  globalThis.fetch = vraiFetch;
  mock.timers.reset();
  rmSync(racineTmp, { recursive: true, force: true });
});

// Appelle le handler avec un mock de req et renvoie { status, headers, body }.
async function appel(url) {
  const res = mockRes();
  await handler({ url, method: 'GET', headers: {} }, res);
  return { status: res.statusCode, headers: res.headers, body: res.body ? JSON.parse(res.body) : null };
}

test('GET /api/pois?type=marche : 200, liste servie depuis le snapshot du jour (0 appel API), no-store + nosniff', async () => {
  const r = await appel('/api/pois?type=marche');
  assert.equal(r.status, 200);
  assert.equal(r.headers['cache-control'], 'no-store');
  assert.equal(r.headers['x-content-type-options'], 'nosniff');
  assert.match(r.headers['content-type'], /application\/json/);
  assert.equal(r.body.total, 3);
  assert.equal(r.body.pois.length, 3);
  assert.equal(r.body.source, 'snapshot-disque', 'le snapshot du jour est servi sans appel API');
  assert.equal(r.body.date, DATE_JOUR);
  assert.equal(r.body.type, 'marche');
  assert.equal(r.body.city, 'paris');
  assert.ok(r.body.pois.every((p) => p.category === 'marche'));
});

test('GET /api/pois?jour=… : 0=lundi…6=dimanche + noms FR', async () => {
  assert.deepEqual((await appel('/api/pois?jour=2')).body.pois.map((p) => p.id), ['marche-16']); // mercredi
  assert.deepEqual((await appel('/api/pois?jour=mercredi')).body.pois.map((p) => p.id), ['marche-16']);
  assert.deepEqual((await appel('/api/pois?jour=0')).body.pois.map((p) => p.id), ['marche-42'], 'convention 0=lundi');
  assert.deepEqual((await appel('/api/pois?jour=6')).body.pois.map((p) => p.id), ['marche-7']); // dimanche
  assert.equal((await appel('/api/pois?jour=1')).body.total, 0); // mardi : aucun
  assert.equal((await appel('/api/pois?jour=invalide')).body.total, 0);
});

test('GET /api/pois?arrondissement=… : "11", "11e", inconnu', async () => {
  assert.equal((await appel('/api/pois?arrondissement=11')).body.total, 2);
  assert.equal((await appel('/api/pois?arrondissement=11e')).body.total, 2);
  assert.equal((await appel('/api/pois?arrondissement=17')).body.total, 1);
  assert.equal((await appel('/api/pois?arrondissement=99')).body.total, 0);
});

test('GET /api/pois?produit=… : partiel, insensible à la casse', async () => {
  assert.deepEqual((await appel('/api/pois?produit=bio')).body.pois.map((p) => p.id), ['marche-42']);
  assert.equal((await appel('/api/pois?produit=ALIMENTAIRE')).body.total, 2);
  assert.equal((await appel('/api/pois?produit=fleurs')).body.total, 1);
});

test('GET /api/pois : filtres combinés (jour + arrondissement + produit)', async () => {
  const r = await appel('/api/pois?jour=0&arrondissement=11&produit=bio');
  assert.deepEqual(r.body.pois.map((p) => p.id), ['marche-42']);
  assert.equal((await appel('/api/pois?jour=6&produit=bio')).body.total, 0, 'dimanche + bio : aucune intersection');
  assert.equal((await appel('/api/pois?jour=2&arrondissement=17&produit=alimentaire')).body.total, 1);
});

test('GET /api/pois?type=inconnu : 404 avec message d erreur', async () => {
  const r = await appel('/api/pois?type=fontaine');
  assert.equal(r.status, 404);
  assert.equal(r.headers['cache-control'], 'no-store');
  assert.match(r.body.error, /inconnu/i);
});

test('GET /api/pois?city=lyon : 200, liste vide (seule paris est servie)', async () => {
  const r = await appel('/api/pois?city=lyon');
  assert.equal(r.status, 200);
  assert.equal(r.body.total, 0);
  assert.deepEqual(r.body.pois, []);
});

test('GET /api/pois/marche-16 : 200, POI complet', async () => {
  const r = await appel('/api/pois/marche-16?type=marche');
  assert.equal(r.status, 200);
  assert.equal(r.headers['cache-control'], 'no-store');
  assert.equal(r.body.poi.id, 'marche-16');
  assert.equal(r.body.poi.name, 'Marché des Batignolles');
  assert.deepEqual(r.body.poi.jours, [2, 5]);
});

test('GET /api/pois/marche-999 : 404 POI introuvable', async () => {
  const r = await appel('/api/pois/marche-999?type=marche');
  assert.equal(r.status, 404);
  assert.match(r.body.error, /introuvable/i);
});

test('GET /api/pois/marche-16?type=inconnu : 404 type inconnu (même avec un id valide)', async () => {
  const r = await appel('/api/pois/marche-16?type=fontaine');
  assert.equal(r.status, 404);
  assert.match(r.body.error, /inconnu/i);
});

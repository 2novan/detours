// Tests du contrat « 1 appel API/jour » côté scheduler + garde-fous du fetcher :
//  - logique du setInterval de server.mjs (estPerime() -> rafraichir()) simulée
//    avec une horloge injectée : changement de jour => nouvel appel API autorisé ;
//  - anti-rafale dureeCacheMs (60 s par défaut) bloque un rafraichir({forcer:true})
//    immédiat, puis l'autorise après le délai ;
//  - garde-fou pagination : page vide (total_count grand, results vide) => arrêt
//    immédiat, pas de boucle infinie ;
//  - aucun fichier d'historique : après remplacement du snapshot, le dossier
//    data temporaire ne contient QUE marches.json ;
//  - fuseau Europe/Paris près de minuit : 23:30 UTC = lendemain à Paris, le
//    snapshot daté de la veille (côté Paris) est alors ignoré.
// Toutes les dépendances (fetch, horloge, disque) sont injectées ; aucun appel
// réseau réel. Commentaires en français.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { readFileSync as readFileSrc } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { creerFetcherMarches, FICHIER_SNAPSHOT_MARCHES } from '../src/marches.js';
import { dateJourEuropeParis } from '../src/timezone.js';

const __dirname = dirname(fileURLToPath(import.meta.url));

function recordMarche(overrides = {}) {
  return {
    id_marche: 1,
    nom_court: 'Test',
    nom_long: 'Marché test',
    produit: 'Alimentaire',
    ardt: 17,
    localisation: 'rue de Test, Paris',
    jours_tenue: 'lundi',
    lundi: 1, mardi: 0, mercredi: 0, jeudi: 0, vendredi: 0, samedi: 0, dimanche: 0,
    secteur: 'Test',
    gestionnaire: 'Ville de Paris',
    lineaire: 100,
    h_deb_sem_1: '08h00', h_fin_sem_1: '13h30',
    geo_point_2d: { lon: 2.3, lat: 48.85 },
    geo_shape: null,
    ...overrides,
  };
}

function reponseApi(records, totalCount = records.length) {
  return { ok: true, status: 200, json: async () => ({ total_count: totalCount, results: records }) };
}

function dossierTemp() {
  return mkdtempSync(join(tmpdir(), 'detours-sched-'));
}

test('server.mjs : le scheduler interne détecte le changement de jour (setInterval + estPerime + rafraichir)', () => {
  // Vérification statique : server.mjs câble bien un setInterval qui appelle
  // rafraichir() quand estPerime() est vrai (test comportemental ci-dessous).
  const src = readFileSrc(join(__dirname, '..', 'server.mjs'), 'utf8');
  assert.match(src, /setInterval\(/, 'server.mjs doit avoir un setInterval');
  assert.match(src, /estPerime\(\)/, 'le scheduler doit tester estPerime()');
  assert.match(src, /rafraichir\(\)/, 'le scheduler doit appeler rafraichir()');
  assert.match(src, /60_?000/, 'cadence 60 s');
});

test('scheduler (logique du callback de server.mjs) : changement de jour => rafraîchissement + nouvel appel API', async () => {
  const dossier = dossierTemp();
  try {
    let t = new Date('2026-11-23T10:00:00Z').getTime();
    const maintenant = () => new Date(t);
    let nbAppels = 0;
    const fetchImpl = async () => {
      nbAppels += 1;
      return reponseApi([recordMarche({ id_marche: nbAppels })], 1);
    };
    const fetcher = creerFetcherMarches({ dossierData: dossier, maintenant, fetchImpl, logger: () => {}, dureeCacheMs: 0 });

    // Reproduit exactement le callback de server.mjs :
    //   setInterval(() => { if (fetcher.estPerime()) fetcher.rafraichir(); }, 60_000)
    const tick = () => (fetcher.estPerime() ? fetcher.rafraichir() : null);

    const r1 = await tick(); // démarrage : cache vide => périmé => appel API
    assert.equal(r1.source, 'api');
    assert.equal(nbAppels, 1);

    assert.equal(await tick(), null, 'même jour : pas périmé, aucun rafraîchissement');
    assert.equal(await tick(), null);
    assert.equal(nbAppels, 1, 'toujours 1 seul appel API le même jour');

    t = new Date('2026-11-24T10:00:00Z').getTime(); // lendemain (horloge injectée)
    assert.equal(fetcher.estPerime(), true, 'changement de jour détecté');
    const r2 = await tick();
    assert.equal(nbAppels, 2, 'jour suivant : nouvel appel API autorisé');
    assert.equal(r2.source, 'api');
    assert.equal(r2.date, '2026-11-24');
    assert.equal(r2.pois[0].id, 'marche-2');
  } finally {
    rmSync(dossier, { recursive: true, force: true });
  }
});

test('fetcher : 3 rafraichir() le même jour => 1 seul appel fetch (compteur injecté)', async () => {
  const dossier = dossierTemp();
  try {
    let nbAppels = 0;
    const fetchImpl = async () => { nbAppels += 1; return reponseApi([recordMarche()], 1); };
    const maintenant = () => new Date('2026-11-23T10:00:00Z');
    const fetcher = creerFetcherMarches({ dossierData: dossier, maintenant, fetchImpl, logger: () => {}, dureeCacheMs: 0 });
    await fetcher.rafraichir();
    await fetcher.rafraichir();
    await fetcher.rafraichir();
    assert.equal(nbAppels, 1, '3 rafraîchissements le même jour => 1 seul appel API');
  } finally {
    rmSync(dossier, { recursive: true, force: true });
  }
});

test('fetcher : marqueur 1 appel/jour — forcer() le même jour ne rappelle JAMAIS l API (même après 60 s)', async () => {
  const dossier = dossierTemp();
  try {
    let t = new Date('2026-11-23T10:00:00Z').getTime();
    const maintenant = () => new Date(t);
    let nbAppels = 0;
    const fetchImpl = async () => { nbAppels += 1; return reponseApi([recordMarche()], 1); };
    // dureeCacheMs laissé à sa valeur par défaut (60 000 ms) : le marqueur de
    // jour (dateDernierAppelApi) prime sur le garde-fou anti-rafale.
    const fetcher = creerFetcherMarches({ dossierData: dossier, maintenant, fetchImpl, logger: () => {} });

    const r1 = await fetcher.rafraichir();
    assert.equal(r1.source, 'api');
    assert.equal(nbAppels, 1);

    const r2 = await fetcher.rafraichir({ forcer: true }); // forcé dans la même seconde
    assert.equal(nbAppels, 1, 'forcer() le même jour : toujours 1 seul appel API (marqueur 1×/jour)');
    assert.equal(r2.source, 'vide', 'rien de neuf à servir sans appel réseau autorisé');

    t += 61_000; // 61 s plus tard (horloge injectée, toujours le même jour à Paris)
    const r3 = await fetcher.rafraichir({ forcer: true });
    assert.equal(nbAppels, 1, 'même après 60 s, le contrat 1 appel/jour tient');
    assert.equal(r3.source, 'vide');

    t = new Date('2026-11-24T10:00:00Z').getTime(); // lendemain
    const r4 = await fetcher.rafraichir({ forcer: true });
    assert.equal(nbAppels, 2, 'jour suivant : forcer() rappelle bien l API');
    assert.equal(r4.source, 'api');
    assert.equal(r4.date, '2026-11-24');
  } finally {
    rmSync(dossier, { recursive: true, force: true });
  }
});

test('fetcher : garde-fou page vide (total_count=250, results=[]) => arrêt après 1 page, pas de boucle infinie', async () => {
  const dossier = dossierTemp();
  try {
    let nbAppels = 0;
    const fetchImpl = async () => {
      nbAppels += 1;
      return reponseApi([], 250); // annonce 250 records mais renvoie une page vide
    };
    const maintenant = () => new Date('2026-11-23T10:00:00Z');
    const fetcher = creerFetcherMarches({ dossierData: dossier, maintenant, fetchImpl, logger: () => {}, dureeCacheMs: 0 });
    const r = await fetcher.rafraichir();
    assert.equal(nbAppels, 1, 'page vide => boucle arrêtée immédiatement (1 seule requête)');
    assert.equal(r.source, 'api');
    assert.equal(r.pois.length, 0);
  } finally {
    rmSync(dossier, { recursive: true, force: true });
  }
});

test('fetcher : aucun fichier d historique créé (le dossier data ne contient QUE marches.json)', async () => {
  const dossier = dossierTemp();
  try {
    // Snapshot d'un jour précédent pré-écrit.
    writeFileSync(
      join(dossier, FICHIER_SNAPSHOT_MARCHES),
      JSON.stringify({ type: 'marche', date: '2026-11-22', total: 1, pois: [recordMarche()] }),
    );
    const fetchImpl = async () => reponseApi([recordMarche({ id_marche: 42 })], 1);
    const maintenant = () => new Date('2026-11-23T10:00:00Z');
    const fetcher = creerFetcherMarches({ dossierData: dossier, maintenant, fetchImpl, logger: () => {}, dureeCacheMs: 0 });
    const r = await fetcher.rafraichir();
    assert.equal(r.source, 'api', 'snapshot jour précédent ignoré => appel API');
    // Snapshot remplacé, AUCUN autre fichier (pas d'archive, pas de .tmp restant).
    assert.deepEqual(readdirSync(dossier).sort(), [FICHIER_SNAPSHOT_MARCHES]);
    const snapshot = JSON.parse(readFileSync(join(dossier, FICHIER_SNAPSHOT_MARCHES), 'utf8'));
    assert.equal(snapshot.date, '2026-11-23', 'snapshot remplacé par celui du jour');
  } finally {
    rmSync(dossier, { recursive: true, force: true });
  }
});

test('fetcher : fuseau Europe/Paris près de minuit (23:30 UTC = lendemain à Paris)', async () => {
  const dossier = dossierTemp();
  try {
    // Snapshot daté du 2026-11-23 (côté Paris).
    writeFileSync(
      join(dossier, FICHIER_SNAPSHOT_MARCHES),
      JSON.stringify({ type: 'marche', date: '2026-11-23', total: 1, pois: [recordMarche()] }),
    );
    let nbAppels = 0;
    const fetchImpl = async () => { nbAppels += 1; return reponseApi([recordMarche({ id_marche: 42 })], 1); };

    // 2026-11-23T22:30:00Z = 23:30 à Paris le 23 => jour 2026-11-23 : snapshot servi.
    let fetcher = creerFetcherMarches({
      dossierData: dossier,
      maintenant: () => new Date('2026-11-23T22:30:00Z'),
      fetchImpl,
      logger: () => {},
      dureeCacheMs: 0,
    });
    let r = await fetcher.rafraichir();
    assert.equal(r.source, 'snapshot-disque');
    assert.equal(nbAppels, 0);

    // 2026-11-23T23:30:00Z = 00:30 à Paris le 24 => jour 2026-11-24 : snapshot ignoré.
    fetcher = creerFetcherMarches({
      dossierData: dossier,
      maintenant: () => new Date('2026-11-23T23:30:00Z'),
      fetchImpl,
      logger: () => {},
      dureeCacheMs: 0,
    });
    r = await fetcher.rafraichir();
    assert.equal(dateJourEuropeParis(new Date('2026-11-23T23:30:00Z')), '2026-11-24');
    assert.equal(r.source, 'api', 'à 00:30 à Paris, le snapshot de la veille est périmé');
    assert.equal(nbAppels, 1);
    assert.equal(r.date, '2026-11-24');
  } finally {
    rmSync(dossier, { recursive: true, force: true });
  }
});

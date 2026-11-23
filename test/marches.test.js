// Tests du type de POI dynamique « marchés découverts de Paris » (src/marches.js).
// Style : node:test + assert/strict, commentaires en français.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  mapperMarche,
  mapperReponseMarches,
  filtresMarche,
  interetMarche,
  descriptionMarche,
  creerFetcherMarches,
  URL_API_MARCHES,
  FICHIER_SNAPSHOT_MARCHES,
  CATEGORIE_MARCHE,
} from '../src/marches.js';
import { dateJourEuropeParis } from '../src/timezone.js';
import { JOURS_SEMAINE, normaliserJour, formaterJours } from '../src/jours.js';
import { extrairePolygone, centroideAnneau, bboxAnneau, simplifierAnneau } from '../src/geo.js';

// Record API inspiré d'un vrai record du dataset « marches-decouverts ».
function recordMarcheBase(overrides = {}) {
  return {
    id_marche: 16,
    nom_court: 'Batignolles',
    nom_long: 'Marché des Batignolles',
    produit: 'Alimentaire',
    ardt: 17,
    localisation: 'Boulevard des Batignolles, 75017 Paris',
    jours_tenue: 'mercredi, samedi',
    lundi: 0, mardi: 0, mercredi: 1, jeudi: 0, vendredi: 0, samedi: 1, dimanche: 0,
    secteur: 'Batignolles',
    gestionnaire: 'Ville de Paris',
    lineaire: 245.5,
    h_deb_sem_1: '08h00', h_fin_sem_1: '13h30',
    h_deb_sam: '08h00', h_fin_sam: '14h30',
    h_deb_dim: null, h_fin_dim: null,
    geo_point_2d: { lon: 2.3125, lat: 48.8815 },
    geo_shape: {
      type: 'Feature',
      geometry: {
        type: 'Polygon',
        coordinates: [[[2.31, 48.88], [2.32, 48.88], [2.32, 48.89], [2.31, 48.89], [2.31, 48.88]]],
      },
    },
    ...overrides,
  };
}

// --- Mapping (fonctions pures) -------------------------------------------------

test('mapperMarche : record API réel -> POI moteur (schéma engine)', () => {
  const poi = mapperMarche(recordMarcheBase());
  assert.equal(poi.id, 'marche-16');
  assert.equal(poi.city, 'paris');
  assert.equal(poi.category, 'marche');
  assert.equal(poi.name, 'Marché des Batignolles');
  assert.equal(poi.lat, 48.8815);
  assert.equal(poi.lon, 2.3125);
  assert.equal(poi.detourPenalty, 0.01);
  assert.ok(poi.interest > 0 && poi.interest <= 1);
  assert.match(poi.description, /mercredi, samedi/);
  assert.match(poi.description, /08h00–13h30/);
  // Champs extra conservés pour la fiche UI.
  assert.deepEqual(poi.jours, [2, 5]); // mercredi=2, samedi=5 (0=lundi)
  assert.equal(poi.arrondissement, 17);
  assert.equal(poi.produit, 'Alimentaire');
  assert.equal(poi.lineaire, 245.5);
  assert.deepEqual(poi.horaires[0], { jours: 'semaine', debut: '08h00', fin: '13h30' });
  assert.deepEqual(poi.geometry, { type: 'Point', coordinates: [2.3125, 48.8815] });
  assert.ok(Array.isArray(poi.polygone) && poi.polygone.length >= 4);
  assert.ok(Array.isArray(poi.bbox));
});

test('mapperMarche : centroïde du polygone si geo_point_2d absent', () => {
  const poi = mapperMarche(recordMarcheBase({ geo_point_2d: undefined }));
  assert.ok(Number.isFinite(poi.lat) && Number.isFinite(poi.lon));
  // centroïde du carré fermé (5 points) : moyenne des sommets
  assert.ok(Math.abs(poi.lon - (2.31 + 2.32 + 2.32 + 2.31 + 2.31) / 5) < 1e-9);
  assert.ok(Math.abs(poi.lat - (48.88 + 48.88 + 48.89 + 48.89 + 48.88) / 5) < 1e-9);
});

test('mapperMarche : ardt null -> null (pas 0), ardt "abc" -> null, "11" -> 11', () => {
  assert.strictEqual(mapperMarche(recordMarcheBase({ ardt: null })).arrondissement, null);
  assert.strictEqual(mapperMarche(recordMarcheBase({ ardt: '' })).arrondissement, null);
  assert.strictEqual(mapperMarche(recordMarcheBase({ ardt: 'abc' })).arrondissement, null);
  assert.strictEqual(mapperMarche(recordMarcheBase({ ardt: '11' })).arrondissement, 11);
});

test('mapperMarche : record invalide -> TypeError', () => {
  assert.throws(() => mapperMarche(null), TypeError);
  assert.throws(() => mapperMarche('x'), TypeError);
});

test('mapperReponseMarches : écarte les records sans coordonnées', () => {
  const pois = mapperReponseMarches({
    total_count: 2,
    results: [recordMarcheBase(), recordMarcheBase({ id_marche: 99, geo_point_2d: undefined, geo_shape: null })],
  });
  assert.equal(pois.length, 1);
  assert.equal(pois[0].id, 'marche-16');
});

test('interetMarche : base 0.6, bonus bio, borné à 1', () => {
  assert.equal(interetMarche(recordMarcheBase()), 0.7); // 245.5 m -> 2 tranches de 100 m -> +0.10
  assert.equal(interetMarche(recordMarcheBase({ produit: 'Alimentaire bio', lineaire: 500 })), 0.85); // +0.1 bio +0.15 linéaire
  assert.ok(interetMarche(recordMarcheBase({ produit: 'Alimentaire bio', lineaire: 10000 })) <= 1);
});

test('descriptionMarche : assemble jours, horaires, produit, gestionnaire, lieu', () => {
  const d = descriptionMarche(recordMarcheBase());
  assert.match(d, /Jours : mercredi, samedi/);
  assert.match(d, /samedi 08h00–14h30/);
  assert.match(d, /Type : Alimentaire/);
  assert.match(d, /Gestionnaire : Ville de Paris/);
  assert.match(d, /Boulevard des Batignolles/);
});

// --- Filtres -------------------------------------------------------------------

test('filtresMarche.jour : 0=lundi…6=dimanche + noms FR + invalide', () => {
  const poi = mapperMarche(recordMarcheBase()); // ouvert mercredi(2) et samedi(5)
  assert.equal(filtresMarche.jour(poi, '2'), true);
  assert.equal(filtresMarche.jour(poi, 'mercredi'), true);
  assert.equal(filtresMarche.jour(poi, 'MERCREDI'), true);
  assert.equal(filtresMarche.jour(poi, '5'), true);
  assert.equal(filtresMarche.jour(poi, 'lundi'), false);
  assert.equal(filtresMarche.jour(poi, '0'), false);
  assert.equal(filtresMarche.jour(poi, 'tous'), true);
  assert.equal(filtresMarche.jour(poi, '99'), false);
});

test('filtresMarche.arrondissement : "11", "11e", invalide', () => {
  const poi = mapperMarche(recordMarcheBase());
  assert.equal(filtresMarche.arrondissement(poi, '17'), true);
  assert.equal(filtresMarche.arrondissement(poi, '17e'), true);
  assert.equal(filtresMarche.arrondissement(poi, '16'), false);
  assert.equal(filtresMarche.arrondissement(poi, 'abc'), false);
});

test('filtresMarche.produit : insensible à la casse, partiel', () => {
  const poi = mapperMarche(recordMarcheBase({ produit: 'Alimentaire bio' }));
  assert.equal(filtresMarche.produit(poi, 'bio'), true);
  assert.equal(filtresMarche.produit(poi, 'ALIMENTAIRE'), true);
  assert.equal(filtresMarche.produit(poi, 'puces'), false);
});

// --- Jours / timezone (outils purs) -------------------------------------------

test('normaliserJour : convention 0=lundi…6=dimanche + noms FR', () => {
  assert.equal(normaliserJour(0), 0);
  assert.equal(normaliserJour('6'), 6);
  assert.equal(normaliserJour('lundi'), 0);
  assert.equal(normaliserJour('Dimanche'), 6);
  assert.equal(normaliserJour('tous'), null);
  assert.equal(normaliserJour('7'), null);
  assert.equal(normaliserJour(null), null);
});

test('JOURS_SEMAINE + formaterJours', () => {
  assert.equal(JOURS_SEMAINE.length, 7);
  assert.equal(JOURS_SEMAINE[0], 'lundi');
  assert.equal(formaterJours([2, 5]), 'mercredi, samedi');
});

test('dateJourEuropeParis : format ISO YYYY-MM-DD', () => {
  // 2026-11-23 12:00 UTC = 13:00 à Paris (hiver) => même jour.
  assert.equal(dateJourEuropeParis(new Date('2026-11-23T12:00:00Z')), '2026-11-23');
  // 2026-11-23 23:30 UTC = 00:30 le 24 à Paris (lendemain).
  assert.equal(dateJourEuropeParis(new Date('2026-11-23T23:30:00Z')), '2026-11-24');
});

// --- Géométrie GeoJSON (ajouts dans src/geo.js) --------------------------------

test('centroideAnneau : coordonnées non numériques ignorées, null si aucun valide', () => {
  assert.deepEqual(centroideAnneau([[0, 0], [2, 2]]), [1, 1]);
  assert.strictEqual(centroideAnneau([['a', 'b']]), null);
  assert.deepEqual(centroideAnneau([[0, 0], 'x', [2, 2]]), [1, 1]);
  assert.strictEqual(centroideAnneau([]), null);
});

test('simplifierAnneau : conserve la fermeture GeoJSON (premier === dernier)', () => {
  const ferme = [];
  for (let i = 0; i < 20; i += 1) ferme.push([i * 0.001, 0]);
  ferme.push([0, 0]); // fermé, 21 points
  const out = simplifierAnneau(ferme, 10);
  assert.ok(out.length <= 12);
  assert.deepEqual(out[0], out[out.length - 1], 'anneau fermé en sortie');
  const nonFerme = [];
  for (let i = 0; i < 100; i += 1) nonFerme.push([i * 0.001, (i % 2) * 0.001]);
  nonFerme.push([0.099, 0.5]);
  const out2 = simplifierAnneau(nonFerme, 10);
  assert.deepEqual(out2[0], out2[out2.length - 1], 'anneau non fermé refermé');
});

test('extrairePolygone / bboxAnneau : Feature Polygon + MultiPolygon', () => {
  const f = recordMarcheBase().geo_shape;
  assert.equal(extrairePolygone(f).length, 5);
  assert.deepEqual(bboxAnneau(extrairePolygone(f)), [2.31, 48.88, 2.32, 48.89]);
  assert.strictEqual(extrairePolygone(null), null);
});

// --- Fetcher : contrat 1 appel API/jour, snapshot du jour, pas d'historique ----

function fabriqueFetcher({ dossier, maintenant, fetchImpl, logs = [] }) {
  return creerFetcherMarches({
    dossierData: dossier,
    maintenant,
    fetchImpl,
    logger: (niveau, message) => logs.push(`${niveau}:${message}`),
    dureeCacheMs: 0,
  });
}

function reponseApi(records, totalCount = records.length) {
  return { ok: true, status: 200, json: async () => ({ total_count: totalCount, results: records }) };
}

test('fetcher : 1er appel -> API paginée (offset) + snapshot du jour écrit', async () => {
  const dossier = mkdtempSync(join(tmpdir(), 'detours-marches-'));
  try {
    const appels = [];
    const fetchImpl = async (url) => {
      appels.push(url);
      const offset = Number(new URL(url).searchParams.get('offset') ?? 0);
      // 150 records au total => 2 pages de 100.
      const records = Array.from({ length: Math.min(100, 150 - offset) }, (_, i) =>
        recordMarcheBase({ id_marche: offset + i + 1 }),
      );
      return reponseApi(records, 150);
    };
    const maintenant = () => new Date('2026-11-23T10:00:00Z');
    const fetcher = fabriqueFetcher({ dossier, maintenant, fetchImpl });

    const r = await fetcher.rafraichir();
    assert.equal(r.source, 'api');
    assert.equal(r.pois.length, 150, 'pagination : tous les records récupérés');
    assert.equal(appels.length, 2, '2 pages demandées (offset 0 puis 100)');
    assert.match(appels[1], /offset=100/);

    // Snapshot du jour écrit sur disque.
    const snapshot = JSON.parse(readFileSync(join(dossier, FICHIER_SNAPSHOT_MARCHES), 'utf8'));
    assert.equal(snapshot.date, '2026-11-23');
    assert.equal(snapshot.total, 150);
  } finally {
    rmSync(dossier, { recursive: true, force: true });
  }
});

test('fetcher : 2e rafraîchissement le même jour -> cache mémoire, AUCUN nouvel appel API', async () => {
  const dossier = mkdtempSync(join(tmpdir(), 'detours-marches-'));
  try {
    let nbAppels = 0;
    const fetchImpl = async () => { nbAppels += 1; return reponseApi([recordMarcheBase()], 1); };
    const maintenant = () => new Date('2026-11-23T10:00:00Z');
    const fetcher = fabriqueFetcher({ dossier, maintenant, fetchImpl });

    await fetcher.rafraichir();
    const r2 = await fetcher.rafraichir();
    const r3 = await fetcher.rafraichir();
    assert.equal(nbAppels, 1, 'un seul appel API le même jour');
    assert.equal(r2.source, 'cache-memoire');
    assert.equal(r3.source, 'cache-memoire');
  } finally {
    rmSync(dossier, { recursive: true, force: true });
  }
});

test('fetcher : redémarrage (nouvelle instance) -> snapshot du jour réutilisé SANS appel API', async () => {
  const dossier = mkdtempSync(join(tmpdir(), 'detours-marches-'));
  try {
    const maintenant = () => new Date('2026-11-23T10:00:00Z');
    let nbAppels = 0;
    const fetchImpl = async () => { nbAppels += 1; return reponseApi([recordMarcheBase()], 1); };
    const f1 = fabriqueFetcher({ dossier, maintenant, fetchImpl });
    await f1.rafraichir();
    assert.equal(nbAppels, 1);

    // "Redémarrage" : nouvelle instance, même dossier, même jour.
    let nbAppels2 = 0;
    const fetchImpl2 = async () => { nbAppels2 += 1; return reponseApi([], 0); };
    const f2 = fabriqueFetcher({ dossier, maintenant, fetchImpl: fetchImpl2 });
    const r = await f2.rafraichir();
    assert.equal(r.source, 'snapshot-disque');
    assert.equal(r.pois.length, 1);
    assert.equal(nbAppels2, 0, 'aucun appel API après redémarrage le même jour');
  } finally {
    rmSync(dossier, { recursive: true, force: true });
  }
});

test('fetcher : snapshot d un jour précédent IGNORÉ (jamais restauré) -> appel API', async () => {
  const dossier = mkdtempSync(join(tmpdir(), 'detours-marches-'));
  try {
    // Snapshot daté d'hier.
    writeFileSync(
      join(dossier, FICHIER_SNAPSHOT_MARCHES),
      JSON.stringify({ type: 'marche', date: '2026-11-22', total: 1, pois: [mapperMarche(recordMarcheBase())] }),
    );
    let nbAppels = 0;
    const fetchImpl = async () => { nbAppels += 1; return reponseApi([recordMarcheBase({ id_marche: 42 })], 1); };
    const maintenant = () => new Date('2026-11-23T10:00:00Z');
    const fetcher = fabriqueFetcher({ dossier, maintenant, fetchImpl });
    const r = await fetcher.rafraichir();
    assert.equal(r.source, 'api');
    assert.equal(nbAppels, 1);
    assert.equal(r.pois[0].id, 'marche-42', 'le snapshot d hier n est pas servi');
    // Le snapshot est remplacé par celui du jour (pas d'historique).
    const snapshot = JSON.parse(readFileSync(join(dossier, FICHIER_SNAPSHOT_MARCHES), 'utf8'));
    assert.equal(snapshot.date, '2026-11-23');
  } finally {
    rmSync(dossier, { recursive: true, force: true });
  }
});

test('fetcher : échec réseau + aucun snapshot du jour -> liste vide + log', async () => {
  const dossier = mkdtempSync(join(tmpdir(), 'detours-marches-'));
  try {
    const logs = [];
    const fetchImpl = async () => { throw new Error('réseau coupé'); };
    const maintenant = () => new Date('2026-11-23T10:00:00Z');
    const fetcher = fabriqueFetcher({ dossier, maintenant, fetchImpl, logs });
    const r = await fetcher.rafraichir();
    assert.equal(r.source, 'vide');
    assert.deepEqual(r.pois, []);
    assert.ok(logs.some((l) => l.startsWith('error:')), 'échec loggé');
    assert.ok(!existsSync(join(dossier, FICHIER_SNAPSHOT_MARCHES)), 'pas de snapshot écrit en échec');
  } finally {
    rmSync(dossier, { recursive: true, force: true });
  }
});

test('fetcher : échec réseau + snapshot du jour existant -> snapshot servi', async () => {
  const dossier = mkdtempSync(join(tmpdir(), 'detours-marches-'));
  try {
    const maintenant = () => new Date('2026-11-23T10:00:00Z');
    // Snapshot du jour pré-écrit.
    writeFileSync(
      join(dossier, FICHIER_SNAPSHOT_MARCHES),
      JSON.stringify({ type: 'marche', date: '2026-11-23', total: 1, pois: [mapperMarche(recordMarcheBase())] }),
    );
    const fetchImpl = async () => { throw new Error('réseau coupé'); };
    const fetcher = fabriqueFetcher({ dossier, maintenant, fetchImpl });
    const r = await fetcher.rafraichir();
    assert.equal(r.source, 'snapshot-disque', 'snapshot du jour servi malgré l échec réseau');
    assert.equal(r.pois.length, 1);
  } finally {
    rmSync(dossier, { recursive: true, force: true });
  }
});

test('fetcher : estPerime au changement de jour (scheduler)', async () => {
  const dossier = mkdtempSync(join(tmpdir(), 'detours-marches-'));
  try {
    let t = new Date('2026-11-23T10:00:00Z').getTime();
    const maintenant = () => new Date(t);
    const fetchImpl = async () => reponseApi([recordMarcheBase()], 1);
    const fetcher = fabriqueFetcher({ dossier, maintenant, fetchImpl });
    await fetcher.rafraichir();
    assert.equal(fetcher.estPerime(), false);
    t = new Date('2026-11-24T10:00:00Z').getTime(); // lendemain
    assert.equal(fetcher.estPerime(), true, 'jour changé => périmé');
  } finally {
    rmSync(dossier, { recursive: true, force: true });
  }
});

test('constantes : URL API, catégorie, fichier snapshot', () => {
  assert.match(URL_API_MARCHES, /opendata\.paris\.fr.*marches-decouverts/);
  assert.match(URL_API_MARCHES, /limit=100/);
  assert.equal(CATEGORIE_MARCHE, 'marche');
  assert.equal(FICHIER_SNAPSHOT_MARCHES, 'marches.json');
});

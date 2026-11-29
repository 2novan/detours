/**
 * POI dynamiques « marchés découverts de Paris ».
 *
 * Ce module est la logique métier du type de POI « marche », ADAPTÉE au moteur
 * Détours existant (schéma POI : id, city, name, category, lat, lon, interest,
 * detourPenalty, description…) :
 *
 *  - `mapperMarche`       : fonction PURE record API Opendata -> POI moteur ;
 *  - `mapperReponseMarches` : réponse API paginée -> liste de POI moteur ;
 *  - `filtresMarche`      : filtres exposés via GET /api/pois?…&jour=…&… ;
 *  - `creerFetcherMarches`: fetcher « UNE FOIS PAR JOUR » (cache mémoire +
 *                           snapshot disque daté du jour Europe/Paris).
 *
 * Source des données :
 *   https://opendata.paris.fr/api/explore/v2.1/catalog/datasets/marches-decouverts/records?limit=100
 *
 * Contrat « 1 appel API max par jour » (même après redémarrage) :
 *   1. cache mémoire du jour courant -> servi tel quel ;
 *   2. snapshot disque data/marches.json daté du JOUR COURANT (Europe/Paris)
 *      -> réutilisé SANS appeler l'API ; un snapshot d'un jour précédent est
 *      IGNORÉ (jamais restauré, jamais archivé : pas d'historique) ;
 *   3. sinon appel API paginé (offset/limit) + écriture atomique du snapshot ;
 *   4. échec réseau -> snapshot du jour s'il existe (étape 2), sinon liste
 *      vide + log.
 *
 * Toutes les dépendances externes (fetch, disque, horloge) sont injectables
 * pour rendre le module testable sous Node pur.
 */

import { writeFile, readFile, rename, mkdir } from 'node:fs/promises';
import path from 'node:path';

import { JOURS_SEMAINE, normaliserJour, formaterJours } from './jours.js';
import { dateJourEuropeParis, horodatageEuropeParis } from './timezone.js';
import { extrairePolygone, centroideAnneau, bboxAnneau, simplifierAnneau } from './geo.js';

/** URL de l'API Opendata Paris (dataset « marches-decouverts »), page de 100. */
export const URL_API_MARCHES =
  'https://opendata.paris.fr/api/explore/v2.1/catalog/datasets/marches-decouverts/records?limit=100';

/** Taille de page pour la pagination offset/limit de l'API Opendata. */
export const TAILLE_PAGE_API = 100;

/** Nom du fichier snapshot quotidien dans data/ (NON versionné, voir .gitignore). */
export const FICHIER_SNAPSHOT_MARCHES = 'marches.json';

/** Catégorie POI du moteur pour les marchés (voir CATEGORIES dans engine.js). */
export const CATEGORIE_MARCHE = 'marche';

/** Ville à laquelle sont rattachés les marchés. */
export const VILLE_MARCHES = 'paris';

/** Nombre max de sommets conservés par polygone dans le snapshot. */
const MAX_SOMMETS_POLYGONE = 48;

/** Clés de record reconnues comme jour ouvert (drapeaux 0/1 lundi..dimanche). */
const CLES_JOURS = JOURS_SEMAINE;

/** Délai d'expiration d'un appel API (20 s). */
const TIMEOUT_API_MS = 20_000;

// ---------------------------------------------------------------------------
// Mapping (fonctions pures)
// ---------------------------------------------------------------------------

/**
 * Heuristique d'« interest » (0..1) pour le moteur de routage :
 * base 0.6, bonus pour un marché bio (+0.1) et pour un grand linéaire
 * (+0.05 par tranche de 100 m, max +0.15), borné à 1.
 *
 * @param {object} record record brut API
 * @returns {number}
 */
export function interetMarche(record) {
  let score = 0.6;
  if (String(record?.produit ?? '').toLowerCase().includes('bio')) score += 0.1;
  const lineaire = Number(record?.lineaire);
  if (Number.isFinite(lineaire) && lineaire > 0) {
    score += Math.min(0.15, Math.floor(lineaire / 100) * 0.05);
  }
  return Math.min(1, Math.round(score * 100) / 100);
}

/**
 * Construit la description textuelle de la fiche POI à partir des champs API.
 *
 * @param {object} record record brut API
 * @returns {string}
 */
export function descriptionMarche(record) {
  const morceaux = [];
  if (record?.jours_tenue) morceaux.push(`Jours : ${record.jours_tenue}.`);
  const horaires = [];
  if (record?.h_deb_sem_1 && record?.h_fin_sem_1) {
    horaires.push(`en semaine ${record.h_deb_sem_1}–${record.h_fin_sem_1}`);
  }
  if (record?.h_deb_sam && record?.h_fin_sam) {
    horaires.push(`samedi ${record.h_deb_sam}–${record.h_fin_sam}`);
  }
  if (record?.h_deb_dim && record?.h_fin_dim) {
    horaires.push(`dimanche ${record.h_deb_dim}–${record.h_fin_dim}`);
  }
  if (horaires.length) morceaux.push(`Horaires : ${horaires.join(', ')}.`);
  if (record?.produit) morceaux.push(`Type : ${record.produit}.`);
  if (record?.gestionnaire) morceaux.push(`Gestionnaire : ${record.gestionnaire}.`);
  if (record?.localisation) morceaux.push(record.localisation);
  return morceaux.join(' ') || 'Marché découvert de Paris.';
}

/**
 * Transforme UN record brut de l'API Opendata en POI du moteur Détours
 * (schéma : id, city, name, category, lat, lon, interest, detourPenalty,
 * description + champs extra conservés pour la fiche UI).
 *
 * Fonction pure : aucun accès réseau, disque ou horloge.
 *
 * @param {object} record record tel que renvoyé par l'API (id_marche, nom_court,
 *                        nom_long, produit, ardt, localisation, jours_tenue,
 *                        lundi..dimanche, secteur, gestionnaire, lineaire, h_*,
 *                        geo_shape, geo_point_2d…)
 * @returns {object} POI moteur
 */
export function mapperMarche(record) {
  if (!record || typeof record !== 'object') {
    throw new TypeError('Record marché invalide (objet attendu).');
  }

  // --- Jours d'ouverture : dérivés des drapeaux lundi..dimanche (0/1) -------
  const jours = CLES_JOURS.filter((jour) => Number(record[jour]) === 1).map(
    (jour) => JOURS_SEMAINE.indexOf(jour),
  );

  // --- Horaires par groupe de jours -----------------------------------------
  const horaires = [];
  if (record.h_deb_sem_1 && record.h_fin_sem_1) {
    horaires.push({ jours: 'semaine', debut: record.h_deb_sem_1, fin: record.h_fin_sem_1 });
  }
  if (record.h_deb_sam && record.h_fin_sam) {
    horaires.push({ jours: 'samedi', debut: record.h_deb_sam, fin: record.h_fin_sam });
  }
  if (record.h_deb_dim && record.h_fin_dim) {
    horaires.push({ jours: 'dimanche', debut: record.h_deb_dim, fin: record.h_fin_dim });
  }

  // --- Géométrie : geo_point_2d prioritaire, sinon centroïde du polygone ----
  let centre = null;
  if (
    record.geo_point_2d &&
    Number.isFinite(Number(record.geo_point_2d.lon)) &&
    Number.isFinite(Number(record.geo_point_2d.lat))
  ) {
    centre = [Number(record.geo_point_2d.lon), Number(record.geo_point_2d.lat)];
  }
  const anneau = extrairePolygone(record.geo_shape);
  let polygone = null;
  let bbox = null;
  if (anneau && anneau.length >= 3) {
    polygone = simplifierAnneau(anneau, MAX_SOMMETS_POLYGONE);
    bbox = bboxAnneau(polygone);
    if (!centre) centre = centroideAnneau(polygone);
  }

  const id =
    record.id_marche !== undefined && record.id_marche !== null
      ? `marche-${record.id_marche}`
      : `marche-${String(record.nom_court ?? record.nom_long ?? 'inconnu').toLowerCase().replace(/[^a-z0-9]+/g, '-')}`;

  // Arrondissement : nombres finis uniquement. Number(null) === 0 et
  // Number('') === 0, donc null/undefined/chaîne vide sont exclus AVANT la
  // conversion pour ne pas produire un arrondissement 0 fantaisiste.
  const brut = record.ardt;
  const ardtBrut =
    brut === null || brut === undefined || (typeof brut === 'string' && brut.trim() === '')
      ? NaN
      : Number(brut);
  const arrondissement = Number.isFinite(ardtBrut) ? ardtBrut : null;

  const lineaireBrut = Number(record.lineaire);
  const lineaire = Number.isFinite(lineaireBrut) ? lineaireBrut : null;

  const name = record.nom_long ?? record.nom_court ?? 'Marché sans nom';

  return {
    // --- Schéma POI du moteur (consommé par engine/router/wander) ----------
    id,
    city: VILLE_MARCHES,
    name,
    category: CATEGORIE_MARCHE,
    lat: centre ? centre[1] : null,
    lon: centre ? centre[0] : null,
    interest: interetMarche(record),
    detourPenalty: 0.01, // un marché se visite « sur le chemin », pénalité faible
    description: descriptionMarche(record),
    image: null,
    wikipedia: null,
    // --- Champs extra conservés pour la fiche POI UI ------------------------
    produit: record.produit ?? 'Alimentaire',
    arrondissement,
    adresse: record.localisation ?? null,
    jours, // index 0 = lundi … 6 = dimanche
    joursTexte: formaterJours(jours) || record.jours_tenue || null,
    horaires,
    gestionnaire: record.gestionnaire ?? null,
    secteur: record.secteur ?? null,
    lineaire, // mètres de linéaire
    geometry: centre ? { type: 'Point', coordinates: centre } : null,
    polygone, // anneau simplifié [[lon, lat], …] ou null
    bbox, // [minLon, minLat, maxLon, maxLat] ou null
  };
}

/**
 * Transforme une réponse complète de l'API (objet { results: [...] }) en liste
 * de POI moteur. Fonction pure. Les records sans coordonnées exploitables
 * (lat/lon null) sont écartés : le moteur ne peut pas router vers eux.
 *
 * @param {object} reponseApi { total_count, results }
 * @returns {object[]} POI moteur
 */
export function mapperReponseMarches(reponseApi) {
  const results = Array.isArray(reponseApi?.results) ? reponseApi.results : [];
  return results.map(mapperMarche).filter((p) => p.lat !== null && p.lon !== null);
}

// ---------------------------------------------------------------------------
// Filtres exposés via GET /api/pois?type=marche&<filtre>=<valeur>
// Chaque filtre reçoit (poi, valeurQuery) et renvoie un booléen.
// ---------------------------------------------------------------------------

export const filtresMarche = {
  /** ?arrondissement=11 ou ?arrondissement=11e */
  arrondissement(poi, valeur) {
    if (valeur === undefined || valeur === null || String(valeur).trim() === '') return true;
    const brut = String(valeur).trim().toLowerCase().replace(/e$/, '');
    if (!/^\d{1,2}$/.test(brut)) return false;
    return poi.arrondissement === Number(brut);
  },

  /** ?jour=mercredi (ou 2, convention 0=lundi…6=dimanche) — marché ouvert ce jour. */
  jour(poi, valeur) {
    const index = normaliserJour(valeur);
    if (index === null) {
      // absent / "tous" => pas de filtrage ; valeur invalide => rien
      return String(valeur ?? '').trim() === '' ||
        ['tous', 'tout', 'all', '*'].includes(String(valeur).trim().toLowerCase());
    }
    return Array.isArray(poi.jours) && poi.jours.includes(index);
  },

  /** ?produit=alimentaire (insensible à la casse, recherche partielle). */
  produit(poi, valeur) {
    if (valeur === undefined || valeur === null || String(valeur).trim() === '') return true;
    const cible = String(valeur).trim().toLowerCase();
    return String(poi.produit ?? '').toLowerCase().includes(cible);
  },
};

// ---------------------------------------------------------------------------
// Fetcher « une fois par jour » (dépendances injectables)
// ---------------------------------------------------------------------------

/**
 * Crée un fetcher de marchés « une fois par jour maximum ».
 *
 * @param {object} [options]
 * @param {string}   [options.urlApi]       URL de l'API (défaut URL_API_MARCHES)
 * @param {string}   [options.dossierData]  dossier du snapshot (défaut <cwd>/data)
 * @param {function} [options.fetchImpl]    fetch injectable (défaut fetch natif)
 * @param {function} [options.maintenant]   () => Date injectable (tests)
 * @param {function} [options.logger]       (niveau, message) => void
 * @param {number}   [options.dureeCacheMs] garde-fou anti-rafale (défaut 60 s)
 */
export function creerFetcherMarches(options = {}) {
  const {
    urlApi = URL_API_MARCHES,
    dossierData = path.resolve(process.cwd(), 'data'),
    fetchImpl = (...args) => fetch(...args),
    maintenant = () => new Date(),
    logger = (niveau, message) => console[niveau === 'error' ? 'error' : 'log'](message),
    dureeCacheMs = 60_000,
  } = options;

  const fichierSnapshot = path.join(dossierData, FICHIER_SNAPSHOT_MARCHES);

  // --- État interne ----------------------------------------------------------
  /** @type {{ date: string, pois: object[], misAJourLe: string } | null} */
  let cache = null;
  let dernierAppelReseau = 0; // horodatage du dernier appel réseau (anti-rafale)
  let dateDernierAppelApi = null; // jour du dernier appel API tenté (marqueur 1×/jour)

  /** Date du jour courant (Europe/Paris) pour l'instant injecté. */
  function dateJour() {
    return dateJourEuropeParis(maintenant());
  }

  /**
   * Lit le snapshot disque ; renvoie son contenu UNIQUEMENT s'il date du jour
   * courant (Europe/Paris), sinon null (jour précédent => ignoré, jamais
   * restauré ni archivé).
   */
  async function lireSnapshotDuJour() {
    try {
      const brut = await readFile(fichierSnapshot, 'utf8');
      const snapshot = JSON.parse(brut);
      if (snapshot && snapshot.date === dateJour() && Array.isArray(snapshot.pois)) {
        return snapshot;
      }
      return null;
    } catch {
      return null; // fichier absent ou illisible
    }
  }

  /**
   * Écrit (REMPLACE) le snapshot du jour sur disque, de façon ATOMIQUE :
   * fichier temporaire puis `rename`. Pas d'historique des jours précédents.
   */
  async function ecrireSnapshot(pois) {
    const snapshot = {
      type: CATEGORIE_MARCHE,
      city: VILLE_MARCHES,
      date: dateJour(),
      source: urlApi,
      misAJourLe: horodatageEuropeParis(maintenant()),
      total: pois.length,
      pois,
    };
    const fichierTemp = `${fichierSnapshot}.tmp`;
    try {
      await mkdir(dossierData, { recursive: true });
      await writeFile(fichierTemp, JSON.stringify(snapshot, null, 2), 'utf8');
      await rename(fichierTemp, fichierSnapshot); // atomique, même système de fichiers
    } catch (err) {
      logger('error', `[marches] Écriture du snapshot impossible : ${err.message}`);
    }
    return snapshot;
  }

  /** Appelle UNE page de l'API Opendata (offset donné). */
  async function appelerApiPage(offset) {
    const url = `${urlApi}&offset=${offset}`;
    const reponse = await fetchImpl(url, {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(TIMEOUT_API_MS),
    });
    if (!reponse.ok) {
      throw new Error(`API Opendata Paris : HTTP ${reponse.status}`);
    }
    return reponse.json();
  }

  /**
   * Appelle l'API EN PAGINANT (offset/limit, pages de TAILLE_PAGE_API) jusqu'à
   * `total_count`, puis mappe les records en POI moteur. Lève une erreur en
   * cas de problème réseau ou de réponse invalide.
   *
   * @returns {Promise<object[]>} POI moteur (tous les enregistrements)
   */
  async function appelerApi() {
    dernierAppelReseau = maintenant().getTime();
    dateDernierAppelApi = dateJour();
    const tousLesRecords = [];
    let offset = 0;
    let totalCount = Infinity;
    // Garde-fou : 100 pages max (10 000 enregistrements).
    while (offset < totalCount && offset < TAILLE_PAGE_API * 100) {
      const corps = await appelerApiPage(offset);
      const results = Array.isArray(corps?.results) ? corps.results : [];
      tousLesRecords.push(...results);
      totalCount = Number.isFinite(Number(corps?.total_count))
        ? Number(corps.total_count)
        : results.length;
      if (results.length === 0) break; // page vide : évite une boucle infinie
      offset += results.length;
    }
    return mapperReponseMarches({ results: tousLesRecords });
  }

  /**
   * Rafraîchit si nécessaire et renvoie les POI du jour.
   *
   * Ordre garanti (AU PLUS UN appel API par jour, même après redémarrage) :
   *  1. cache mémoire du jour courant ;
   *  2. snapshot disque du jour courant (réutilisé SANS appel API) ;
   *  3. appel API paginé (marqueur de date 1×/jour) + snapshot atomique ;
   *  4. échec réseau -> liste vide + log (pas de snapshot du jour à l'étape 2).
   *
   * @param {object} [opts]
   * @param {boolean} [opts.forcer=false] ignore cache mémoire + snapshot disque
   * @returns {Promise<{ pois: object[], source: string, date: string }>}
   */
  async function rafraichir(opts = {}) {
    const { forcer = false } = opts;
    const aujourdhui = dateJour();

    // 1. Cache mémoire du jour courant.
    if (!forcer && cache && cache.date === aujourdhui) {
      return { pois: cache.pois, source: 'cache-memoire', date: cache.date };
    }

    // 2. Snapshot disque du jour courant : réutilisé SANS appel API.
    if (!forcer) {
      const snapshot = await lireSnapshotDuJour();
      if (snapshot) {
        cache = { date: snapshot.date, pois: snapshot.pois, misAJourLe: snapshot.misAJourLe };
        logger('log', `[marches] Snapshot du jour réutilisé depuis le disque (${snapshot.pois.length} marchés, ${snapshot.date}).`);
        return { pois: snapshot.pois, source: 'snapshot-disque', date: snapshot.date };
      }
    }

    // 3. Appel API si pas déjà fait aujourd'hui (marqueur de date).
    const dejaFrappeAujourdhui = dateDernierAppelApi === aujourdhui;
    const gardeFouOk = maintenant().getTime() - dernierAppelReseau >= dureeCacheMs;
    if (!dejaFrappeAujourdhui && (!forcer || gardeFouOk)) {
      try {
        const pois = await appelerApi();
        cache = { date: aujourdhui, pois, misAJourLe: horodatageEuropeParis(maintenant()) };
        await ecrireSnapshot(pois);
        logger('log', `[marches] ${pois.length} marchés récupérés depuis l'API (${aujourdhui}).`);
        return { pois, source: 'api', date: aujourdhui };
      } catch (err) {
        logger('error', `[marches] Appel API échoué (${err.message}).`);
        // 4. Échec réseau, aucun snapshot du jour : liste vide + log.
        cache = { date: aujourdhui, pois: [], misAJourLe: horodatageEuropeParis(maintenant()) };
        logger('error', '[marches] Aucun snapshot du jour disponible : liste vide retournée.');
        return { pois: [], source: 'vide', date: aujourdhui };
      }
    }

    // API déjà frappée aujourd'hui sans succès et pas de snapshot du jour.
    cache = { date: aujourdhui, pois: [], misAJourLe: horodatageEuropeParis(maintenant()) };
    return { pois: [], source: 'vide', date: aujourdhui };
  }

  /**
   * Renvoie les POI actuellement en cache (sans appel réseau). Un cache daté
   * d'un jour précédent est invalidé (jamais servi ni archivé).
   */
  function obtenirCache() {
    if (cache && cache.date !== dateJour()) {
      cache = null; // jour changé : on oublie l'ancien cache
    }
    if (!cache) return { pois: [], date: null, source: 'vide' };
    return { pois: cache.pois, date: cache.date, source: 'cache-memoire' };
  }

  /**
   * Indique si un rafraîchissement est dû (changement de jour détecté).
   * Utilisé par le scheduler interne du serveur.
   */
  function estPerime() {
    return !cache || cache.date !== dateJour();
  }

  return { rafraichir, obtenirCache, estPerime, fichierSnapshot };
}

export const EARTH_RADIUS_M = 6371000;

const toRad = (d) => (d * Math.PI) / 180;

export function haversine(a, b) {
  const dLat = toRad(b.lat - a.lat);
  const dLon = toRad(b.lon - a.lon);
  const lat1 = toRad(a.lat);
  const lat2 = toRad(b.lat);
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.sqrt(h));
}

export function totalDistance(points) {
  let d = 0;
  for (let i = 1; i < points.length; i++) d += haversine(points[i - 1], points[i]);
  return d;
}

export function interpolate(a, b, t) {
  return { lat: a.lat + (b.lat - a.lat) * t, lon: a.lon + (b.lon - a.lon) * t };
}

// ---------------------------------------------------------------------------
// Petites fonctions pures de géométrie GeoJSON (pour les POI dynamiques type
// « marché » dont la source fournit un polygone). Conventions GeoJSON :
// coordonnées en [longitude, latitude], WGS84. Aucun accès réseau/disque.
// ---------------------------------------------------------------------------

/**
 * Extrait l'anneau extérieur le plus grand d'une géométrie GeoJSON
 * (Polygon ou MultiPolygon, éventuellement enveloppé dans une Feature).
 *
 * @param {object|null|undefined} geoShape ex. record.geo_shape de l'API
 * @returns {number[][]|null} anneau [[lon, lat], ...] ou null
 */
export function extrairePolygone(geoShape) {
  const geom = geoShape?.type === 'Feature' ? geoShape.geometry : geoShape;
  if (!geom || !geom.coordinates) return null;
  if (geom.type === 'Polygon') {
    return Array.isArray(geom.coordinates[0]) ? geom.coordinates[0] : null;
  }
  if (geom.type === 'MultiPolygon') {
    let meilleur = null;
    for (const poly of geom.coordinates) {
      const anneau = Array.isArray(poly?.[0]) ? poly[0] : null;
      if (anneau && (!meilleur || anneau.length > meilleur.length)) meilleur = anneau;
    }
    return meilleur;
  }
  return null;
}

/**
 * Centroïde approximatif (moyenne des sommets) d'un anneau : suffisant pour
 * positionner un marqueur. Les points dont les coordonnées ne sont pas finies
 * sont ignorés (pas de NaN propagé) ; renvoie null si aucun point valide.
 *
 * @param {number[][]} anneau
 * @returns {[number, number]|null} [lon, lat]
 */
export function centroideAnneau(anneau) {
  if (!Array.isArray(anneau) || anneau.length === 0) return null;
  let sommeLon = 0;
  let sommeLat = 0;
  let n = 0;
  for (const point of anneau) {
    if (!Array.isArray(point) || point.length < 2) continue;
    const lon = Number(point[0]);
    const lat = Number(point[1]);
    if (!Number.isFinite(lon) || !Number.isFinite(lat)) continue;
    sommeLon += lon;
    sommeLat += lat;
    n += 1;
  }
  if (n === 0) return null;
  return [sommeLon / n, sommeLat / n];
}

/**
 * Boîte englobante d'un anneau : [minLon, minLat, maxLon, maxLat].
 * Coordonnées non numériques ignorées ; null si aucun point valide.
 *
 * @param {number[][]} anneau
 * @returns {number[]|null}
 */
export function bboxAnneau(anneau) {
  if (!Array.isArray(anneau) || anneau.length === 0) return null;
  let minLon = Infinity;
  let minLat = Infinity;
  let maxLon = -Infinity;
  let maxLat = -Infinity;
  for (const point of anneau) {
    if (!Array.isArray(point) || point.length < 2) continue;
    const lon = Number(point[0]);
    const lat = Number(point[1]);
    if (!Number.isFinite(lon) || !Number.isFinite(lat)) continue;
    if (lon < minLon) minLon = lon;
    if (lat < minLat) minLat = lat;
    if (lon > maxLon) maxLon = lon;
    if (lat > maxLat) maxLat = lat;
  }
  if (minLon === Infinity) return null;
  return [minLon, minLat, maxLon, maxLat];
}

/**
 * Simplifie un anneau par décimation régulière (1 point sur N).
 * L'anneau de sortie RESTE fermé (premier point === dernier point), conforme
 * à GeoJSON, que l'anneau d'entrée soit fermé ou non.
 *
 * @param {number[][]} anneau
 * @param {number} [maxPoints=48] nombre maximum de points conservés
 * @returns {number[][]}
 */
export function simplifierAnneau(anneau, maxPoints = 48) {
  if (!Array.isArray(anneau) || anneau.length === 0) return [];
  if (anneau.length <= maxPoints + 1) return anneau.map((p) => [...p]);
  const pas = Math.ceil((anneau.length - 1) / (maxPoints - 1));
  const resultat = [];
  for (let i = 0; i < anneau.length; i += pas) resultat.push([...anneau[i]]);
  // La décimation peut « rater » le dernier point de l'anneau : on le remet.
  const dernier = anneau[anneau.length - 1];
  const avantDernier = resultat[resultat.length - 1];
  if (avantDernier[0] !== dernier[0] || avantDernier[1] !== dernier[1]) {
    resultat.push([...dernier]);
  }
  // Referme toujours l'anneau de sortie (premier === dernier, GeoJSON).
  const premier = resultat[0];
  const fin = resultat[resultat.length - 1];
  if (premier[0] !== fin[0] || premier[1] !== fin[1]) {
    resultat.push([...premier]);
  }
  return resultat;
}

// Formate une distance en mètres pour l'affichage, en format français :
// - meters < 1000 : mètres arrondis à l'entier le plus proche, ex. 950 -> '950 m', 950.4 -> '950 m'
// - meters >= 1000 : kilomètres avec au plus 1 chiffre après la virgule et sans zéro inutile,
//   ex. 1500 -> '1,5 km', 1000 -> '1 km', 1234 -> '1,2 km', 12345 -> '12,3 km'
//   (séparateur décimal forcé à ',' manuellement, sans toLocaleString, pour un rendu identique partout)
// Cas limites documentés :
// - 0 -> '0 m' ; une entrée non numérique ou non finie (null, undefined, NaN, Infinity)
//   est traitée comme 0 -> '0 m' (évite d'afficher 'NaN m' dans l'UI)
// - une valeur négative garde son signe, ex. -1500 -> '-1,5 km' (distance signée conservée)
// - la branche m/km est choisie sur la valeur d'entrée, pas sur l'arrondi : 999.5 -> '1000 m'
export function formatDistance(meters) {
  if (typeof meters !== 'number' || !Number.isFinite(meters)) return '0 m';
  const sign = meters < 0 ? '-' : '';
  const abs = Math.abs(meters);
  if (abs < 1000) return `${sign}${Math.round(abs)} m`;
  // On travaille en dixièmes de km pour éviter tout artefact de virgule flottante :
  // ex. 12.345 km -> 123 dixièmes -> '12,3 km' (pas de toFixed/toLocaleString)
  const tenths = Math.round((abs / 1000) * 10);
  const whole = Math.floor(tenths / 10);
  const decimal = tenths % 10;
  return decimal === 0 ? `${sign}${whole} km` : `${sign}${whole},${decimal} km`;
}

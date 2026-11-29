/**
 * Constantes et aides autour des jours de la semaine.
 *
 * Convention UNIQUE du projet : index 0 = lundi … index 6 = dimanche.
 * (Utilisée par les marchés : l'API Opendata fournit des drapeaux
 * lundi..dimanche que l'on convertit en index 0..6.)
 */

export const JOURS_SEMAINE = [
  'lundi',
  'mardi',
  'mercredi',
  'jeudi',
  'vendredi',
  'samedi',
  'dimanche',
];

/** Valeurs considérées comme « aucun filtre » côté API / UI. */
const VALEURS_TOUS = new Set(['', 'tous', 'tout', 'all', '*']);

/**
 * Normalise une saisie de jour en index de semaine.
 *
 * Accepte :
 *  - le nom du jour en français ("lundi", "Mardi", "DIMANCHE") ;
 *  - un numéro de jour 0..6 (0 = lundi, 6 = dimanche).
 *
 * @param {string|number|null|undefined} valeur
 * @returns {number|null} index 0..6, ou null si la valeur est absente/invalide
 */
export function normaliserJour(valeur) {
  if (valeur === null || valeur === undefined) return null;
  const brut = String(valeur).trim().toLowerCase();
  if (VALEURS_TOUS.has(brut)) return null;
  const indexNom = JOURS_SEMAINE.indexOf(brut);
  if (indexNom !== -1) return indexNom;
  if (/^[0-6]$/.test(brut)) return Number(brut);
  return null;
}

/**
 * Indique si une valeur de filtre signifie « tous les jours ».
 *
 * @param {string|number|null|undefined} valeur
 * @returns {boolean}
 */
export function estFiltreTous(valeur) {
  if (valeur === null || valeur === undefined) return true;
  return VALEURS_TOUS.has(String(valeur).trim().toLowerCase());
}

/**
 * Formate une liste d'index de jours en texte français lisible.
 *
 * @param {number[]} indexJours ex. [2, 5]
 * @returns {string} ex. "mercredi, samedi"
 */
export function formaterJours(indexJours) {
  if (!Array.isArray(indexJours)) return '';
  return indexJours.map((i) => JOURS_SEMAINE[i] ?? String(i)).join(', ');
}

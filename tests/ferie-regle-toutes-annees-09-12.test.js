/**
 * Revue du 09/12/2026, demande 28 : un férié national déclaré « travaillé » doit l'être pour toutes les années (la date de la Pentecôte change chaque année), pas seulement à la date
 * où le réglage a été saisi. Une règle propre à une date l'emporte sur la règle de toutes les années ; une exception par catégorie est conservée.
 */
const assert = require('assert');
const { loadAppJs } = require('./load-app-js');

try {
  const api = loadAppJs();
  const sb = api.sandbox;
  sb.window.SupabaseSync = new Proxy({}, { get: () => async () => ({ success: true }) });
  api.DB.init();
  const emp = api.DB.getEmployees().find(e => e.role === 'salarie');
  const base = JSON.parse(JSON.stringify(api.DB.getSettings()));
  const jours = (s, d) => sb.computeWorkingDays(d, d, null, emp, s);

  assert.strictEqual(jours(base, '2026-05-25'), 0, 'sans réglage : le lundi de Pentecôte est férié');
  const regle = { ...base, feriesReglesToutesAnnees: { 'Lundi de Pentecôte': { travaillable: true, exceptionsCategories: [] } } };
  assert.strictEqual(jours(regle, '2026-05-25'), 1, 'règle toutes années : 25/05/2026 devient un jour ouvré (un RTT peut y être posé)');
  assert.strictEqual(jours(regle, '2027-05-17'), 1, 'règle toutes années : 17/05/2027, autre date, même règle');
  assert.strictEqual(jours(regle, '2027-05-24'), 1, 'le lundi 24/05/2027 est un lundi ordinaire (pas un férié)');
  assert.strictEqual(jours(regle, '2026-12-25'), 0, 'les autres fériés ne changent pas');
  const dateSeule = { ...regle, feriesOverrides: { '2027-05-17': { travaillable: false, exceptionsCategories: [] } } };
  assert.strictEqual(jours(dateSeule, '2027-05-17'), 0, 'un réglage propre à une date l\'emporte sur la règle de toutes les années');
  assert.strictEqual(jours(dateSeule, '2026-05-25'), 1);
  assert.deepStrictEqual(JSON.parse(JSON.stringify(base.feriesReglesToutesAnnees)), {}, 'valeur par défaut : aucune règle');
  console.log('OK — ferie-regle-toutes-annees-09-12.test.js (Pentecôte travaillée : règle valable pour toutes les années, réglage par date prioritaire)');
} catch (err) {
  console.error('ÉCHEC — ferie-regle-toutes-annees-09-12.test.js');
  console.error(err.stack || err.message);
  process.exit(1);
}

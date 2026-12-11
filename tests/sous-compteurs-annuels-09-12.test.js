/**
 * Revue du 09/12/2026, demandes 16 et 24 : un seul type (RTT) avec un sous-compteur par année (acquis, pris, restant), les jours pris consommant d'abord
 * l'année la plus ancienne encore utilisable. Un type sans la case reste calculé exactement comme avant.
 */
const assert = require('assert');
const { loadAppJs } = require('./load-app-js');

try {
  const api = loadAppJs();
  const sb = api.sandbox;
  sb.window.SupabaseSync = new Proxy({}, { get: () => async () => ({ success: true }) });
  api.DB.init();
  const base = sb.makeEmptyLeaveType();
  const rtt = Object.assign({}, base, { id: 'rtt-test', nom: 'RTT', acquisition: 'Annuelle', nombreAnnuel: 10, sousCompteursAnnuels: true, utilisableJusquauMMJJ: '01-08' });
  const salarie = Object.assign({}, api.DB.getEmployees().find(e => e.role === 'salarie'), { dateEmbauche: '2020-01-01', pourcentageActivite: 100, categorieSalarieId: null });
  const demande = (id, debut, fin, nb, statut = 'Validé') => ({ id, employeeId: salarie.id, typeId: rtt.id, dateDebut: debut, dateFin: fin, nbJours: nb, statut });
  const demandes = [demande('a', '2026-06-01', '2026-06-01', 1), demande('b', '2027-01-04', '2027-01-05', 2), demande('c', '2025-03-03', '2025-03-03', 1)];
  const bilan = (ref, reqs = demandes, type = rtt) => sb.getLeaveBalance(salarie, type, reqs, [type], ref, []);

  // Le 05/01/2027 : l'année 2026 est encore utilisable jusqu'au 08/01/2027, celle de 2025 est échue.
  const b = bilan('2027-01-05');
  const annee = (n) => Array.from(b.parAnnee).find(p => p.annee === n);
  assert.strictEqual(annee(2026).acquis, 10);
  assert.strictEqual(annee(2026).pris, 3, 'le 01/06/2026 (1 j) et le 04/01/2027 (2 j, encore dans la fenêtre 2026) consomment l\'année 2026');
  assert.strictEqual(annee(2026).restant, 7);
  assert.strictEqual(annee(2025).ouvert, false, '2025 est échue depuis le 08/01/2026');
  assert.strictEqual(annee(2025).pris, 1, 'le jour pris le 03/03/2025 a consommé 2025');
  assert.strictEqual(annee(2027).pris, 0, 'l\'année 2027 n\'est pas entamée tant que 2026 couvre les jours pris');
  assert.ok(annee(2027).acquis > 0 && annee(2027).acquis < 1, 'acquisition 2027 proratisée (5 jours écoulés)');
  assert.strictEqual(b.pris, 3, 'seules les années ouvertes comptent dans le total');
  assert.strictEqual(b.disponible, Math.round((10 + annee(2027).acquis - 3) * 100) / 100);
  assert.deepStrictEqual({ date: b.expiration.date, jours: b.expiration.jours }, { date: '2027-01-08', jours: 7 }, 'le restant 2026 est à prendre avant le 08/01/2027');

  // Le 20/01/2027 : 2026 est échue, son restant est perdu, seul 2027 reste.
  const apres = bilan('2027-01-20');
  assert.strictEqual(Array.from(apres.parAnnee).find(p => p.annee === 2026).ouvert, false);
  assert.strictEqual(apres.pris, 0);
  assert.strictEqual(apres.expiration, null);

  // Un type sans la case garde le calcul d'avant (une seule année civile), sans détail par année.
  const ancien = Object.assign({}, rtt, { sousCompteursAnnuels: false });
  const bAncien = bilan('2027-01-05', demandes, ancien);
  assert.strictEqual(bAncien.parAnnee, undefined);
  assert.strictEqual(bAncien.pris, 2, 'ancien calcul : seules les demandes de 2027 comptent en 2027');

  // Un solde en attente compte à part ; un ajustement manuel s'ajoute au total.
  const avecAttente = bilan('2027-01-05', demandes.concat(demande('d', '2026-09-01', '2026-09-02', 2, 'En attente')));
  assert.strictEqual(avecAttente.enAttente, 2);
  assert.strictEqual(Array.from(avecAttente.parAnnee).find(p => p.annee === 2026).restant, 5);
  // Un seul RTT : le nombre de jours par an dépend de la catégorie (paliers « 0 an » par catégorie), sans second type.
  const cadre = api.DB.addCategorieSalarie({ nom: 'Cadre essai' });
  const nonCadre = api.DB.addCategorieSalarie({ nom: 'Non cadre essai' });
  const nombreTypesAvant = api.DB.getLeaveTypes().length;
  const refus = sb.configurerRttUnique({ baseId: '', categorieCadreId: cadre.id, categorieNonCadreId: cadre.id, joursCadre: 12, joursNonCadre: 8 });
  assert.strictEqual(refus.success, false, 'deux statuts sur la même catégorie : refusé');
  const unique = sb.configurerRttUnique({ baseId: '', categorieCadreId: cadre.id, categorieNonCadreId: nonCadre.id, joursCadre: 12, joursNonCadre: 8, sousCompteurs: true, utilisableMMJJ: '01-08' });
  assert.ok(unique.success);
  assert.strictEqual(api.DB.getLeaveTypes().length, nombreTypesAvant + 1, 'un seul type créé, pas deux');
  const typeRtt = api.DB.getLeaveTypeById ? api.DB.getLeaveTypeById(unique.type.id) : unique.type;
  assert.strictEqual(typeRtt.sousCompteursAnnuels, true);
  assert.strictEqual(typeRtt.utilisableJusquauMMJJ, '01-08');
  const categories = api.DB.getSettings().categoriesSalarie;
  const pour = (categorieId) => Object.assign({}, salarie, { categorieSalarieId: categorieId });
  const jours = (e) => sb.getLeaveBalance(e, typeRtt, [], [typeRtt], '2026-12-31', categories).acquis;
  assert.strictEqual(jours(pour(cadre.id)), 12, 'un cadre acquiert 12 jours');
  assert.strictEqual(jours(pour(nonCadre.id)), 8, 'un non-cadre acquiert 8 jours');
  assert.strictEqual(jours(pour(null)), 0, 'sans catégorie : aucun jour');

  console.log('OK — sous-compteurs-annuels-09-12.test.js (sous-compteurs par année, premier entré premier sorti, échéance)');
} catch (err) {
  console.error('ÉCHEC — sous-compteurs-annuels-09-12.test.js');
  console.error(err.stack || err.message);
  process.exit(1);
}

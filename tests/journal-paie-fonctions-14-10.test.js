/**
 * Seven RH — pont Nexus Gestion, phase 2 (décision du 14/10/2026 : livrer les deux voies). Fonctions pures du journal de
 * paie mensuel : lecture des montants à la française, devinette des colonnes d'un CSV de journal de paie, agrégation,
 * contrôle de la saisie. Nexus RH ne calcule pas la paie : ces montants viennent du logiciel de paie externe.
 */
const assert = require('assert');
const { loadAppJs } = require('./load-app-js');

const S = () => loadAppJs().sandbox;

function runLesMontantsALaFrancaisSontLus() {
  const { parseMontantFR } = S();
  const cas = [['1 234,56', 1234.56], ['1 234,56 €', 1234.56], ['1.234,56', 1234.56], ['1234.56', 1234.56], ['1.234', 1234], ['0,5', 0.5], [12, 12], ['  42 ', 42], ['-15,30', -15.3]];
  cas.forEach(([entree, attendu]) => assert.strictEqual(parseMontantFR(entree), attendu, `« ${entree} » -> ${attendu}`));
  ['', null, undefined, 'abc', '12,3,4', '--'].forEach(v => assert.strictEqual(parseMontantFR(v), null, `« ${v} » n'est pas un montant`));
  console.log('OK — journal-paie-fonctions-14-10.test.js (montants : espaces, virgule, point, euro, négatifs, valeurs invalides)');
}

function runLesColonnesSontDevinees() {
  const { devinerColonnesJournalPaie } = S();
  const m = devinerColonnesJournalPaie(['Matricule', 'Salaire brut', 'Cotisations salariales', 'Cotisations patronales', 'Net à payer', 'Organisme', 'Montant organisme']);
  assert.strictEqual(m.brut, 1);
  assert.strictEqual(m.charges_salariales, 2);
  assert.strictEqual(m.charges_patronales, 3);
  assert.strictEqual(m.net_a_payer, 4);
  assert.strictEqual(m.organisme, 5);
  assert.strictEqual(m.montant_organisme, 6);
  const m2 = devinerColonnesJournalPaie(['Nom', 'BRUT', 'Charges employé', 'Charges employeur', 'Net à verser']);
  assert.deepStrictEqual([m2.brut, m2.charges_salariales, m2.charges_patronales, m2.net_a_payer], [1, 2, 3, 4], 'variantes de vocabulaire (charges employé / employeur, net à verser)');
  const m3 = devinerColonnesJournalPaie(['Colonne A', 'Colonne B']);
  assert.strictEqual(m3.brut, undefined, 'rien deviné : aucune colonne attribuée au hasard');
  console.log('OK — journal-paie-fonctions-14-10.test.js (colonnes devinées par leur en-tête, jamais au hasard)');
}

function runLAgregationSommeLesLignesEtIgnoreLesTotaux() {
  const { agregerJournalPaie } = S();
  const lignes = [
    ['M1', '3 000,00', '650,50', '1 300,25', '2 349,50', 'URSSAF', '1 200,00'],
    ['M2', '2 500,00', '540,00', '1 100,00', '1 960,00', 'URSSAF', '800,00'],
    ['M3', '1 000,00', '210,00', '420,00', '790,00', 'Retraite complémentaire', '300,10'],
    ['Total', '6 500,00', '1 400,50', '2 820,25', '5 099,50', '', '']
  ];
  const r = agregerJournalPaie(lignes, { brut: 1, charges_salariales: 2, charges_patronales: 3, net_a_payer: 4, organisme: 5, montant_organisme: 6 });
  assert.strictEqual(r.brut, 6500);
  assert.strictEqual(r.charges_salariales, 1400.5);
  assert.strictEqual(r.charges_patronales, 2820.25);
  assert.strictEqual(r.net_a_payer, 5099.5);
  assert.strictEqual(r.lignesLues, 3, 'la ligne « Total » du fichier n\'est pas comptée une seconde fois');
  assert.deepStrictEqual(Array.from(r.detail_par_organisme, o => [o.organisme, o.montant]), [['URSSAF', 2000], ['Retraite complémentaire', 300.1]], 'détail regroupé par organisme');
  const partiel = agregerJournalPaie([['A', '100', 'x']], { brut: 1 });
  assert.strictEqual(partiel.brut, 100);
  assert.strictEqual(partiel.net_a_payer, 0, 'colonne absente : 0, à compléter à la main');
  console.log('OK — journal-paie-fonctions-14-10.test.js (agrégation : sommes, regroupement par organisme, ligne Total ignorée)');
}

function runLaSaisieEstControlee() {
  const { validerJournalPaie } = S();
  const bon = validerJournalPaie({ brut: '6 500,00', charges_salariales: '1400,5', charges_patronales: 2820.25, net_a_payer: '5099,50', date_paiement: '2026-10-31', detail_par_organisme: [{ organisme: ' URSSAF ', montant: '4 220,75' }, { organisme: '', montant: '' }] });
  assert.strictEqual(bon.ok, true, bon.error);
  assert.strictEqual(bon.journal.brut, 6500);
  assert.strictEqual(bon.journal.charges_salariales, 1400.5);
  assert.strictEqual(bon.journal.date_paiement, '2026-10-31');
  assert.deepStrictEqual(Array.from(bon.journal.detail_par_organisme, o => [o.organisme, o.montant]), [['URSSAF', 4220.75]], 'ligne vide ignorée, nom nettoyé');
  assert.deepStrictEqual(Object.keys(bon.journal), ['brut', 'charges_salariales', 'charges_patronales', 'net_a_payer', 'date_paiement', 'detail_par_organisme', 'prelevement_source', 'autres_elements'], 'clés dans l\'ordre du contrat');

  const refus = (extra, motif) => assert.strictEqual(validerJournalPaie({ brut: 100, charges_salariales: 10, charges_patronales: 20, net_a_payer: 90, date_paiement: '2026-10-31', detail_par_organisme: [], ...extra }).ok, false, motif);
  refus({ brut: '' }, 'brut obligatoire');
  refus({ net_a_payer: 'abc' }, 'net non numérique');
  refus({ charges_patronales: -5 }, 'montant négatif');
  refus({ date_paiement: '' }, 'date obligatoire');
  refus({ date_paiement: '2026-02-30' }, 'date impossible');
  refus({ detail_par_organisme: [{ organisme: 'URSSAF', montant: '-3' }] }, 'montant d\'organisme négatif');
  refus({ detail_par_organisme: [{ organisme: '', montant: '50' }] }, 'montant sans nom d\'organisme');
  console.log('OK — journal-paie-fonctions-14-10.test.js (saisie contrôlée : obligatoires, nombres, dates réelles, organismes)');
}

/** Audit du 02/12/2026 : les égalités du journal sont contrôlées au centime à l'enregistrement. */
function runLesEgalitesDuJournalSontControlees() {
  const { validerJournalPaie, controlerCoherenceJournalPaie, estOrganismePrelevementSource, devinerColonnesJournalPaie, agregerJournalPaie } = S();
  const base = { brut: '3000', charges_salariales: '650,50', charges_patronales: '1300,25', prelevement_source: '180,40', net_a_payer: '2169,10', date_paiement: '2026-10-31', autres_elements: [], detail_par_organisme: [] };
  // 3000 − 650,50 − 180,40 = 2169,10
  assert.strictEqual(validerJournalPaie(base).ok, true, 'net = brut − salariales − PAS');
  const avecAutres = validerJournalPaie({ ...base, net_a_payer: '2199,10', autres_elements: [{ libelle: 'Prime nette', montant: '50' }, { libelle: 'Acompte', montant: '-20' }] });
  assert.strictEqual(avecAutres.ok, true, avecAutres.error);
  assert.deepStrictEqual(JSON.parse(JSON.stringify(avecAutres.journal.autres_elements)), [{ libelle: 'Prime nette', montant: 50 }, { libelle: 'Acompte', montant: -20 }]);

  // Un centime d'écart suffit pour refuser, avec un message qui détaille le calcul
  const centime = validerJournalPaie({ ...base, net_a_payer: '2169,11' });
  assert.strictEqual(centime.ok, false, 'un centime d\'écart est refusé');
  assert.ok(/2\s169,11/.test(centime.error) && /2\s169,10/.test(centime.error) && /prélèvement à la source/.test(centime.error), centime.error);
  // L'oubli du prélèvement à la source (net = brut − salariales) est refusé
  assert.strictEqual(validerJournalPaie({ ...base, net_a_payer: '2349,50' }).ok, false, 'PAS oublié dans le net');
  assert.strictEqual(validerJournalPaie({ ...base, prelevement_source: '' , net_a_payer: '2349,50' }).ok, true, 'PAS vide = 0 : net = brut − salariales');
  assert.strictEqual(validerJournalPaie({ ...base, prelevement_source: '-5' }).ok, false, 'PAS négatif refusé');
  assert.strictEqual(validerJournalPaie({ ...base, autres_elements: [{ libelle: '', montant: '10' }] }).ok, false, 'autre élément sans libellé');
  assert.strictEqual(validerJournalPaie({ ...base, autres_elements: [{ libelle: 'Prime', montant: '' }] }).ok, false, 'autre élément sans montant');

  // Organismes : somme = cotisations (hors PAS) ; organisme PAS = PAS
  const organismes = [{ organisme: 'URSSAF', montant: '1500,75' }, { organisme: 'Retraite complémentaire', montant: '450' }, { organisme: 'Prévoyance', montant: '0' }, { organisme: 'Mutuelle', montant: '0' }];
  assert.strictEqual(validerJournalPaie({ ...base, detail_par_organisme: organismes }).ok, false, 'cotisations couvertes mais PAS absent des organismes');
  const complets = [{ organisme: 'URSSAF', montant: '1500,75' }, { organisme: 'Retraite complémentaire', montant: '450' }, { organisme: 'DGFiP prélèvement à la source', montant: '180,40' }];
  const ok = validerJournalPaie({ ...base, detail_par_organisme: complets });
  assert.strictEqual(ok.ok, true, ok.error);
  assert.strictEqual(ok.journal.detail_par_organisme[2].prelevement_source, true, 'organisme du PAS reconnu par son nom');
  assert.strictEqual(ok.journal.detail_par_organisme[0].prelevement_source, false);
  const ecartCotisations = validerJournalPaie({ ...base, detail_par_organisme: [{ organisme: 'URSSAF', montant: '1500,74' }, { organisme: 'Retraite', montant: '450' }, { organisme: 'DGFiP', montant: '180,40', prelevement_source: true }] });
  assert.strictEqual(ecartCotisations.ok, false);
  assert.ok(/organismes/.test(ecartCotisations.error), ecartCotisations.error);
  const ecartPas = validerJournalPaie({ ...base, detail_par_organisme: [{ organisme: 'URSSAF', montant: '1950,75' }, { organisme: 'Autre', montant: '180,40' }] });
  assert.strictEqual(ecartPas.ok, false, 'PAS dû à un organisme non coché comme prélèvement à la source');
  assert.ok(ecartPas.erreurs.some(e => /prélèvement à la source/.test(e)), ecartPas.erreurs.join(' | '));
  // Choix explicite de la personne : une ligne nommée « PAS » décochée n'est plus un prélèvement à la source
  assert.strictEqual(estOrganismePrelevementSource({ organisme: 'DGFiP', prelevement_source: false }), false);
  assert.strictEqual(estOrganismePrelevementSource({ organisme: 'URSSAF' }), false);

  // Contrôles indéterminés tant que les montants ne sont pas lus : jamais « faux » à tort
  const vide = controlerCoherenceJournalPaie({ brut: '', charges_salariales: '', net_a_payer: '' });
  assert.ok(vide.ok && vide.controles.every(c => c.ok === null), 'saisie vide : aucun écart annoncé');
  // Le calcul se fait en centimes entiers : 0,1 + 0,2 ne fausse pas l'égalité
  assert.strictEqual(validerJournalPaie({ ...base, brut: '0,30', charges_salariales: '0,10', charges_patronales: '0', prelevement_source: '', net_a_payer: '0,20' }).ok, true, 'arrondi flottant sans effet');

  // Import : la colonne « Prélèvement à la source » est reconnue et additionnée
  const cols = devinerColonnesJournalPaie(['Matricule', 'Brut', 'Cotisations salariales', 'Cotisations patronales', 'Prélèvement à la source', 'Net à payer']);
  assert.strictEqual(cols.prelevement_source, 4);
  const agrege = agregerJournalPaie([['A', '3 000', '650,50', '1 300,25', '180,40', '2 169,10'], ['B', '1 000', '210', '420', '50', '740']], cols);
  assert.strictEqual(agrege.prelevement_source, 230.4);
  console.log('OK — journal-paie-fonctions-14-10.test.js (égalités du journal contrôlées au centime : net, PAS, autres éléments, organismes)');
}

try {
  runLesEgalitesDuJournalSontControlees();
  runLesMontantsALaFrancaisSontLus();
  runLesColonnesSontDevinees();
  runLAgregationSommeLesLignesEtIgnoreLesTotaux();
  runLaSaisieEstControlee();
} catch (err) {
  console.error('ÉCHEC — journal-paie-fonctions-14-10.test.js');
  console.error(err.stack || err.message);
  process.exitCode = 1;
}

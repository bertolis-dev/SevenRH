/**
 * 03/12/2026 — retours : ordre de Mon espace, détail du calcul des tickets sous chaque mois (plus de bascule équipe), Ma retraite avec les employeurs,
 * Registre du personnel en écran Entreprise, attestations employeur en lot, barres d'absence lisibles dans le calendrier, RTT bleu ciel, plus de rapprochement bancaire.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { loadAppJs } = require('./load-app-js');

const api = loadAppJs();
api.sandbox.window.SupabaseSync = new Proxy({}, { get: () => async () => ({ success: true }) });
api.DB.init();
const { DB, state } = api;
const sb = api.sandbox;
const app = fs.readFileSync(path.join(__dirname, '..', 'app.js'), 'utf8');
const rh = DB.getEmployees().find(e => e.role === 'rh');
DB._currentEmployeeId = rh.id;

// Ordre de Mon espace : tickets juste après congés, Ma fiche et Documents tout en bas
state.view = 'dashboard'; state.accueilVue = 'personnel'; sb.renderSidebar();
const libelles = [...(sb.document.getElementById('sidebar-nav').innerHTML.matchAll(/aria-label="([^"]*)"/g))].map(m => m[1].replace(/&amp;/g, '&').replace(/&#39;/g, "'"));
assert.ok(libelles.indexOf('Mes tickets restaurant') === libelles.indexOf('Congés & absences') + 1, 'tickets juste après congés');
assert.deepStrictEqual(libelles.slice(-2), ['Ma fiche', 'Documents'], 'Ma fiche et Documents en bas');
assert.ok(!libelles.includes('Plus') && !libelles.includes('Moins'));

// Tickets : détail du calcul visible sous chaque mois, aucune bascule équipe
state.ticketsRestaurantVue = 'personnel';
const tickets = sb.renderTicketsHub();
assert.ok(!tickets.includes('data-moi-equipe') && !tickets.includes('Tickets restaurant équipe'), 'plus de bascule équipe dans Mes tickets restaurant');
assert.ok(tickets.includes('Détail du calcul de'), 'détail du calcul du mois');
assert.strictEqual((tickets.match(/class="tickets-mois"/g) || []).length, 6, 'six mois d\'historique');
assert.ok((tickets.match(/Calcul du nombre de tickets/g) || []).length >= 7, 'le détail du calcul est sous le mois affiché et sous chaque mois de l\'historique');
assert.ok(!tickets.includes('<details'), 'plus de détail replié');
const detail = sb.renderTicketsCalculDetail({ joursOuvres: 21, joursFeriesFermetures: 1, joursAbsences: 2, regularisationTotal: 1, ajustement: -1, nbTickets: 18, montantTotal: 162, partEmployeur: 97.2, partSalarie: 64.8 }, { ticketsValeurFaciale: 9 });
assert.ok(detail.includes('rattrapage') && detail.includes('ajustement du RH') && detail.includes('calc-total'));
const pourquoi = sb.renderTicketsPourquoiModifie({ regularisationsValidees: [{ source: '2026-10', delta: 2 }, { source: '2026-09', delta: -1 }], ajustement: -1 }, 'erreur de saisie');
assert.ok(pourquoi.includes('Il vous manquait 2 tickets en octobre : ils sont ajoutés à ce mois-ci.') && pourquoi.includes('Vous avez reçu 1 ticket de trop en septembre : il est retiré de ce mois-ci.') && pourquoi.includes('Le RH a retiré 1 ticket à la main sur ce mois-ci (motif : erreur de saisie).'), 'phrases simples');
assert.strictEqual(sb.renderTicketsPourquoiModifie({ regularisationsValidees: [], ajustement: 0 }, null), '', 'rien à expliquer : pas de carte');

// Ma retraite : les employeurs
state.view = 'retraite';
const retraite = sb.renderRetraite();
assert.ok(retraite.includes('Tous mes employeurs') && retraite.includes('Employeur :'), 'les employeurs apparaissent');

// Registre : écran de l'espace Entreprise, plus un onglet des Paramètres
assert.ok(sb.renderRegistreEcran().includes('Registre unique du personnel'));
assert.ok(!api.PARAMETRES_TABS.some(t => t.key === 'registre-personnel'));

// Attestations employeur : onglet des Paramètres, liste, export, lot
const tab = api.PARAMETRES_TABS.find(t => t.key === 'attestations');
assert.ok(tab && tab.isVisible(), 'onglet Attestations employeur');
const att = sb.renderParametresAttestations();
assert.ok(att.includes('btn-attestations-excel') && att.includes('btn-attestations-toutes') && att.includes('data-attestation-employe='));
assert.ok(typeof sb.exportAttestationsEmployeurExcel === 'function' && typeof sb.openAttestationsEmployeurLotModal === 'function');

// Calendrier : barres lisibles, RTT bleu ciel
const barre = sb.calendarAbsenceBar('Congés payés', '#2563eb', { enAttente: true, demi: 'matin' });
assert.ok(barre.includes('Congés payés') && barre.includes('calendar-absence-pending') && barre.includes('matin'));
assert.ok(app.includes("'RTT': ['#7c3aed', '#0ea5e9']"), 'RTT en bleu ciel');
assert.ok(!app.includes('renderRapprochementBancaireCard() : \'\''), 'plus de rapprochement bancaire dans Notes de frais');
console.log('OK — retours-03-12.test.js');

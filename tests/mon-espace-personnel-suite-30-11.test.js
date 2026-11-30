/**
 * 30/11/2026 — audit, section 5 (suite) : Pointeuse, Formation, Documents, Aide et support, Congés & absences et Calendrier de Mon espace sont strictement personnels ;
 * la version collective de chacun a sa propre entrée (Équipe ou Entreprise).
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
const manager = DB.getEmployees().find(e => e.role === 'manager');
const salarie = DB.getEmployees().find(e => e.role === 'salarie');

// ---- Pointeuse ----
DB._currentEmployeeId = manager.id;
state.pointeuseVue = 'personnel';
let html = sb.renderPointeuse();
assert.ok(html.includes('btn-open-scan-pointage') && !html.includes('data-pointage-qr-etablissement') && !html.includes('Qui a pointé'), 'Pointeuse personnelle : ni QR ni équipe');
state.pointeuseVue = 'equipe';
html = sb.renderPointeuse();
assert.ok(html.includes("Pointages de l'équipe") && !html.includes('btn-open-scan-pointage'), 'vue équipe : pas de pointage personnel');
DB._currentEmployeeId = salarie.id;
assert.ok(sb.renderPointeuse().includes('btn-open-scan-pointage'), 'un salarié ne passe jamais en vue équipe');

// ---- Formation ----

api.formationRepository.creer(salarie.id, { intitule: 'Excel avancé', organisme: '', financement: 'entreprise', pendantTempsTravail: true, dateDebut: '', dateFin: '' }, salarie.id);
DB._currentEmployeeId = rh.id;
state.formationVue = 'personnel';
assert.ok(!sb.renderFormation().includes("Demandes de l'équipe") && !sb.renderFormation().includes('Excel avancé'), 'Formation personnelle : pas les demandes des autres');
state.formationVue = 'equipe';
assert.ok(sb.renderFormation().includes('Excel avancé'), 'vue équipe : les demandes des autres');

// ---- Documents ----
DB._currentEmployeeId = rh.id;
state.documentsVue = 'personnel';
assert.ok(!sb.renderMesDocuments().includes('btn-diffuser-document'), 'Documents personnels : pas de diffusion');
state.documentsVue = 'entreprise';
assert.ok(sb.renderMesDocuments().includes('btn-diffuser-document'), 'Entreprise : diffusion');

// ---- Aide ----
DB.addSupportTicket({ employeeId: salarie.id, titre: 'Ticket du salarié', description: 'x', categorie: 'Question' });
DB._currentEmployeeId = rh.id;
state.ticketsAideVue = 'personnel';
assert.ok(!sb.renderMesTickets().includes('Ticket du salarié'), 'Aide personnelle : seulement mes tickets');
state.ticketsAideVue = 'entreprise';
assert.ok(sb.renderMesTickets().includes('Ticket du salarié'), 'Entreprise : tous les tickets');

// ---- Congés & absences ----
const type = DB.getLeaveTypes().find(t => t.categorie === 'conge');
const demain = new Date(Date.now() + 86400000 * 10).toISOString().slice(0, 10);
DB.saveLeaveRequests([...DB.getLeaveRequests(), { id: 'lr-sal', employeeId: salarie.id, typeId: type.id, dateDebut: demain, dateFin: demain, nbJours: 1, statut: 'En attente', workflow: [], etapeIndex: -1, historique: [], dateCreation: new Date().toISOString(), dateModification: new Date().toISOString() }]);
DB._currentEmployeeId = rh.id;
state.congesFilters = { employeeId: '', typeId: '', statut: '', periode: '' };
state.absencesVue = 'personnel';
assert.ok(!sb.getFilteredLeaveRequests('conge').some(r => r.id === 'lr-sal'), 'Mon espace : pas les congés des autres');
assert.ok(!sb.renderAbsencesHub().includes('à valider'), 'Mon espace : pas de bouton « à valider »');
state.absencesVue = 'equipe';
assert.ok(sb.getFilteredLeaveRequests('conge').some(r => r.id === 'lr-sal'), 'Équipe : les congés des autres');
assert.ok(sb.renderAbsencesHub().includes('à valider'));

// ---- Menus et calendrier ----
['key: \'pointeuse\', label: "Pointages de l\'équipe"', 'key: \'formation\', label: "Formations de l\'équipe"', 'key: \'mes-documents\', label: \'Diffusion de documents\'', 'key: \'mes-tickets\', label: "Tickets de l\'entreprise"'].forEach(x => assert.ok(app.includes(x), x));
assert.ok(!app.includes("renderMoiEquipeToggle('calendrierVue'"), 'plus de bascule du calendrier : une entrée de menu par vue');
assert.ok(app.includes("hasWiderView && state.calendrierVue !== 'personnel' ? renderCalendrierValidationsCard(user)"), 'la carte « Vos validations » est côté équipe');
console.log('OK — mon-espace-personnel-suite-30-11.test.js');

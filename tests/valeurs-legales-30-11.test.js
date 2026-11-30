/**
 * 30/11/2026 — audit, lot B : registre des valeurs légales (source, date d'effet, vérification, statut) et alerte quand la vérification a plus de 12 mois.
 */
const assert = require('assert');
const { loadAppJs } = require('./load-app-js');

const api = loadAppJs();
api.sandbox.window.SupabaseSync = new Proxy({}, { get: () => async () => ({ success: true }) });
api.DB.init();
api.DB._currentEmployeeId = api.DB.getEmployees().find(e => e.role === 'rh').id;
const sb = api.sandbox;
const reglages = api.DB.getSettings();

// Chaque valeur porte sa source ; aucune n'est validée par défaut
const valeurs = sb.getValeursLegalesStatus(reglages, new Date(2026, 10, 30));
assert.ok(valeurs.length >= 7);
valeurs.forEach(v => { assert.ok(v.source && v.libelle, v.id + ' : source et libellé'); assert.strictEqual(v.statut, 'non_validee', v.id + ' : non validée par défaut'); });

// Vérifiée récemment : pas d'alerte ; jamais vérifiée ou ancienne : à vérifier
const par = (id) => valeurs.find(v => v.id === id);
assert.strictEqual(par('ij-plafond').aVerifier, false, 'vérifiée le 26/11/2026');
assert.strictEqual(par('ij-carence').aVerifier, true, 'jamais vérifiée : à vérifier');
const dansUnAnEtUnJour = sb.getValeursLegalesStatus(reglages, new Date(2027, 11, 1));
assert.strictEqual(dansUnAnEtUnJour.find(v => v.id === 'ij-plafond').aVerifier, true, 'plus de 12 mois : à vérifier');
const delaiCourt = sb.getValeursLegalesStatus(Object.assign({}, reglages, { valeursLegalesAlerteMois: 3 }), new Date(2027, 2, 1));
assert.strictEqual(delaiCourt.find(v => v.id === 'ij-plafond').aVerifier, true, 'délai réglable');

// Validation et nouvelle vérification par l'entreprise
const suivi = { 'ij-carence': { validePar: 'Expert', valideLe: '2026-11-30', verifieLe: '2026-11-30' } };
const apres = sb.getValeursLegalesStatus(Object.assign({}, reglages, { valeursLegalesSuivi: suivi }), new Date(2026, 10, 30));
assert.strictEqual(apres.find(v => v.id === 'ij-carence').statut, 'validee');
assert.strictEqual(apres.find(v => v.id === 'ij-carence').aVerifier, false, 'une vérification récente lève l\'alerte');

// Écran : carte dans Paramètres, alerte sur le tableau de bord
const html = sb.renderParametresTypesAbsences();
assert.ok(html.includes('<h2>Valeurs légales</h2>') && html.includes('data-valeur-legale-verifiee="smic"'));
assert.ok(html.includes('valeur par défaut non validée'));
console.log('OK — valeurs-legales-30-11.test.js');

/**
 * 03/12/2026 — les couleurs d'entreprise réduites à bleu foncé / bleu marine / doré : les choix enregistrés qui n'existent plus sont signalés (onglet Couleurs, Centre d'action), jamais remplacés sans le dire.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { loadAppJs } = require('./load-app-js');

const api = loadAppJs();
api.sandbox.window.SupabaseSync = new Proxy({}, { get: () => async () => ({ success: true }) });
api.DB.init();
const { DB } = api;
const sb = api.sandbox;
const app = fs.readFileSync(path.join(__dirname, '..', 'app.js'), 'utf8');
DB._currentEmployeeId = DB.getEmployees().find(e => e.role === 'rh').id;

// Rien d'enregistré hors marque : aucun avertissement
assert.deepStrictEqual(JSON.parse(JSON.stringify(sb.palettesIgnorees(DB.getSettings()))), []);
assert.ok(!sb.renderParametresCouleurs().includes('ont été remplacées'));

// Un client avait choisi du vert pour l'équipe et du violet pour les Paramètres
const reglages = DB.getSettings();
reglages.couleurs = Object.assign({}, reglages.couleurs, { palettes: { personnel: 'marine', equipe: 'vert', administration: 'marine', parametres: 'violet' } });
DB.saveSettings(reglages);
const ignorees = JSON.parse(JSON.stringify(sb.palettesIgnorees(DB.getSettings())));
assert.strictEqual(ignorees.length, 2);
assert.deepStrictEqual(ignorees.map(i => [i.libelleEspace, i.ancienne, i.remplacePar]), [['Mon équipe', 'Vert', 'Doré'], ['Paramètres', 'Violet', 'Bleu marine']], 'quel espace, quelle ancienne couleur, par quoi elle est remplacée');
const html = sb.renderParametresCouleurs();
assert.ok(html.includes('Certaines couleurs enregistrées ont été remplacées') && html.includes('Vert remplacé par Doré') && html.includes('btn-couleurs-avertissement-compris'));

// Compris : l'avertissement disparaît
const r2 = DB.getSettings(); r2.couleursAvertissementVu = true; DB.saveSettings(r2);
assert.ok(!sb.renderParametresCouleurs().includes('ont été remplacées'));

// Première sauvegarde : les anciennes valeurs ne sont plus conservées
sb.enregistrerCouleursEntreprise({ principale: '#17284d' });
assert.deepStrictEqual(JSON.parse(JSON.stringify(sb.palettesIgnorees(DB.getSettings()))), [], 'plus rien d\'ancien après une sauvegarde');
assert.strictEqual(DB.getSettings().couleurs.palettes.equipe, 'dore');

// Centre d'action : l'élément existe dans le code
assert.ok(app.includes("Les couleurs de ${nbIgnorees} espace${nbIgnorees > 1 ? 's' : ''} ont été remplacées par celles de la marque"));
console.log('OK — avertissement-couleurs-03-12.test.js');

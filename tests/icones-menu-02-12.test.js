/**
 * 02/12/2026 — tour des bugs : aucune icône utilisée mais non définie (une entrée de menu affichait « undefined » à la place de son icône), toute entrée de menu a une icône.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { loadAppJs } = require('./load-app-js');

const source = fs.readFileSync(path.join(__dirname, '..', 'app.js'), 'utf8');
const definies = new Set([...source.matchAll(/^  ([a-zA-Z0-9_]+): '<svg/gm)].map(m => m[1]));
const utilisees = new Set([...source.matchAll(/ICONS\.([a-zA-Z0-9_]+)/g)].map(m => m[1]));
// « xxx » n'apparaît que dans des commentaires qui décrivent la convention (ICONS.xxx)
const manquantes = [...utilisees].filter(u => !definies.has(u) && u !== 'xxx');
assert.deepStrictEqual(manquantes, [], 'icônes utilisées mais non définies : ' + manquantes.join(', '));

const api = loadAppJs();
api.sandbox.window.SupabaseSync = new Proxy({}, { get: () => async () => ({ success: true }) });
api.DB.init();
api.NAV_ITEMS.forEach(i => assert.ok(typeof i.icon === 'string' && i.icon.startsWith('<svg'), 'entrée de menu sans icône : ' + i.key + ' / ' + i.label));
console.log('OK — icones-menu-02-12.test.js');

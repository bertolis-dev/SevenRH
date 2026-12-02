/**
 * 02/12/2026 — après une mise en ligne, la page déjà ouverte propose de recharger au lieu de rester sur l'ancienne version sans le dire.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { loadAppJs } = require('./load-app-js');

const api = loadAppJs();
const sb = api.sandbox;
const indexHtml = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
const app = fs.readFileSync(path.join(__dirname, '..', 'app.js'), 'utf8');

const version = /const APP_VERSION = '([0-9.]+)'/.exec(app)[1];
assert.strictEqual(sb.extraireVersionPubliee(indexHtml), version, 'la version lue dans index.html est celle de app.js');
assert.strictEqual(sb.extraireVersionPubliee('<script src="app.js?v=2027.01.05.3"></script>'), '2027.01.05.3');
assert.strictEqual(sb.extraireVersionPubliee('page sans script'), null);
assert.strictEqual(sb.extraireVersionPubliee(null), null);
assert.ok(app.includes("try { demarrerVeilleVersion(); }"), 'la veille démarre avec les événements globaux, sans jamais bloquer');
assert.ok(app.includes("cache: 'no-store'"), 'la vérification ignore le cache du navigateur');
console.log('OK — veille-version-02-12.test.js');

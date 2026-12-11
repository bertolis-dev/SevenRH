/** Revue du 09/12/2026, demande 13 : hauteur de ligne du calendrier adaptée à la place disponible. */
const assert = require('assert');
const { loadAppJs } = require('./load-app-js');
try {
  const sb = loadAppJs().sandbox;
  assert.strictEqual(sb.hauteurLigneCalendrier(600, 10), 30, 'petite équipe : hauteur maximale');
  assert.strictEqual(sb.hauteurLigneCalendrier(300, 12), 21, 'place juste : lignes réduites');
  assert.strictEqual(sb.hauteurLigneCalendrier(200, 40), 18, 'grande équipe : plancher');
  assert.strictEqual(sb.hauteurLigneCalendrier(0, 10), 30, 'place inconnue : valeur par défaut');
  console.log('OK — calendrier-hauteur-11-12.test.js');
} catch (err) { console.error('ÉCHEC — calendrier-hauteur-11-12.test.js'); console.error(err.stack || err.message); process.exit(1); }

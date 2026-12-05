'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { images } = require('./vision-fixtures');
const { visualFrame } = require('./visual-fixtures');
const { detectNativeDragonHistory } = require('../vision/dragons');
const { recognizeVision } = require('../vision/recognize');
const { ObjectiveTracker, maximumDragonKillsAt } = require('../live/objectives');

test('historial nativo: Infernal azul; Infernal/Ocean; Infernal/Chemtech rojos', () => {
  const controls = [
    ['4', { blue: 1, red: 0 }, ['Infernal'], []],
    ['6', { blue: 1, red: 1 }, ['Infernal'], ['Ocean']],
    ['9', { blue: 0, red: 2 }, [], ['Infernal', 'Chemtech']]
  ];
  for (const [number, counts, blue, red] of controls) {
    const result = detectNativeDragonHistory(visualFrame(number), counts);
    assert.deepEqual(result.blue.map(entry => entry.type), blue, `azul ${number}`);
    assert.deepEqual(result.red.map(entry => entry.type), red, `rojo ${number}`);
    assert.ok([...result.blue, ...result.red].every(entry => entry.distance <= 0.205 && entry.margin >= 0.025));
  }
});

test('una casilla visual dudosa conserva su posición pero publica tipo desconocido', () => {
  const blank = { width: 1919, height: 1079, data: Buffer.alloc(1919 * 1079 * 3) };
  const result = detectNativeDragonHistory(blank, { blue: 1, red: 0 });
  assert.equal(result.blue.length, 1);
  assert.equal(result.blue[0].type, null);
  assert.ok(result.blue[0].candidateType);
});

test('un contador inválido se diagnostica y no fabrica casillas', () => {
  const result = detectNativeDragonHistory(visualFrame('4'), { blue: 99, red: -1 });
  assert.deepEqual(result.blue, []);
  assert.deepEqual(result.red, []);
  assert.equal(result.invalidCounts.length, 2);
});

test('recognizeVision ya no emite apariciones ni anuncios a partir de retratos', () => {
  const vision = recognizeVision(images.get('4'));
  assert.equal(vision.dragonSpawn, null);
  assert.deepEqual(vision.announcements, []);
  assert.ok(Array.isArray(vision.dragonHistory.blue));
  assert.ok(Array.isArray(vision.dragonHistory.red));
});

test('el historial completa el tipo del contador sin añadir otra muerte', () => {
  const tracker = new ObjectiveTracker();
  tracker.reconcileCounter('dragon', 1, 0, 290);
  tracker.reconcileCounter('dragon', 1, 1, 305);
  assert.deepEqual(tracker.snapshot(305).scores[1].dragonTypes, [null]);
  assert.equal(tracker.reconcileDragonHistory(1, [{ type: 'Infernal' }], 306), true);
  const state = tracker.snapshot(306);
  assert.equal(state.scores[1].dragon, 1);
  assert.deepEqual(state.scores[1].dragonTypes, ['Infernal']);
  assert.equal(tracker.reconcileDragonHistory(1, [{ type: 'Infernal' }], 307), false);
});

test('el historial no convierte Ocean en Elder ni acepta un calendario imposible', () => {
  const tracker = new ObjectiveTracker();
  for (const at of [300, 600, 900, 1200]) tracker.reconcileCounter('dragon', 1, tracker.scores[1].dragon + 1, at);
  tracker.reconcileDragonHistory(1, ['Infernal', 'Ocean', 'Mountain', 'Cloud'].map(type => ({ type })), 1201);
  tracker.reconcileCounter('dragon', 1, 5, 1800);
  assert.equal(tracker.reconcileDragonHistory(1, [
    { type: 'Infernal' }, { type: 'Elder' }, { type: 'Mountain' }, { type: 'Cloud' }, { type: 'Elder' }
  ], 1801), false);
  assert.equal(tracker.snapshot(1801).scores[1].dragonTypes[1], 'Ocean');
  assert.ok(tracker.warnings.some(warning => warning.code === 'dragon-history-elder-outside-calendar-rejected'));
  assert.equal(tracker.reconcileDragonHistory(1, [
    { type: 'Infernal' }, { type: 'Mountain' }, { type: 'Mountain' }, { type: 'Cloud' }, { type: 'Elder' }
  ], 1802), false);
  assert.ok(tracker.warnings.some(warning => warning.code === 'dragon-history-type-conflict'));
  assert.equal(maximumDragonKillsAt(299), 0);
  assert.equal(maximumDragonKillsAt(300), 1);
  assert.equal(maximumDragonKillsAt(1799), 4);
  assert.equal(maximumDragonKillsAt(1800), 5);
});

test('una aparición confirmada nunca queda VIVO permanentemente por calendario', () => {
  const tracker = new ObjectiveTracker();
  tracker.reconcileCounter('dragon', 1, 0, 295);
  tracker.observeDragonSpawn('Ocean', 300);
  assert.equal(tracker.snapshot(300).active.dragon, true);
  assert.equal(tracker.snapshot(309).active.dragon, null);
  assert.equal(tracker.observeDragonSpawn('Elder', 301), false);
});

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { visualFrame } = require('./visual-fixtures');
const { detectAliveDragon } = require('../vision/dragons');
const { recognizeVision } = require('../vision/recognize');
const { WindowsVisionService } = require('../vision/windows');
const { LiveStateBuilder } = require('../live/state');
const { allGameData } = require('./helpers');

test('la captura Infernal viva se distingue de los controles y del próximo Ocean', () => {
  const infernal = detectAliveDragon(visualFrame('8', ['next-dragon']));
  assert.equal(infernal.type, 'Infernal');
  assert.equal(infernal.accepted, true);
  assert.equal(infernal.source, 'native-minimap-alive');
  for (const number of ['4', '6', '9']) {
    assert.equal(detectAliveDragon(visualFrame(number, ['next-dragon']))?.type ?? null, null, `control ${number}`);
  }
});

test('recognizeVision entrega el Infernal vivo por la vía dragonSpawn existente', () => {
  const vision = recognizeVision(visualFrame('8', ['next-dragon']));
  assert.equal(vision.dragonSpawn?.type, 'Infernal');
  assert.equal(vision.dragonSpawn?.source, 'native-minimap-alive');
  assert.equal(vision.dragonNext, null);
  const next = recognizeVision(visualFrame('9', ['next-dragon']));
  assert.equal(next.dragonSpawn, null);
  assert.equal(next.dragonNext?.type, 'Ocean');
});

test('el dragón vivo necesita dos fotogramas y una ausencia reinicia la confirmación', () => {
  const service = new WindowsVisionService({ dataDir: path.join(__dirname, 'unused'), platform: 'linux' });
  const vision = type => ({ topbar: { blue: {}, red: {} }, dragonSpawn: type ? { type } : null });
  assert.equal(service.stabilize(vision('Infernal')).dragonSpawn, null);
  assert.equal(service.stabilize(vision('Infernal')).dragonSpawn?.type, 'Infernal');
  assert.equal(service.stabilize(vision('Hextech')).dragonSpawn, null);
  assert.equal(service.stabilize(vision(null)).dragonSpawn, null);
  assert.equal(service.stabilize(vision('Infernal')).dragonSpawn, null);
});

test('el Infernal confirmado prevalece sobre un terreno Hextech en el estado', () => {
  const data = allGameData(400);
  data.gameData.mapTerrain = 'Hextech';
  const state = new LiveStateBuilder().build({
    allGameData: data,
    vision: { topbar: { blue: {}, red: {} }, dragonSpawn: { type: 'Infernal', source: 'native-minimap-alive' } }
  });
  assert.equal(state.objectives.active.dragon, true);
  assert.equal(state.objectives.dragonType, 'Infernal');
  assert.equal(state.objectives.upcomingDragonType, 'Infernal');
});

test('el render no sustituye un vivo desconocido por el próximo tipo o el terreno', async () => {
  const file = path.join(__dirname, '../overlay/src/render.js');
  const source = fs.readFileSync(file, 'utf8').replace(
    "import { recursoDe, nombreDeRecurso, SIN_RECURSO } from './recursos.js';",
    'const recursoDe = value => value; const nombreDeRecurso = value => value; const SIN_RECURSO = null;'
  );
  global.document = { getElementById: () => null };
  global.Image = class { set src(value) { this.value = value; } };
  const module = await import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`);
  assert.equal(module.dragonObjectiveType({ active: { dragon: true }, unknown: { dragon: false }, dragonType: null, upcomingDragonType: 'Hextech' }), null);
  assert.equal(module.dragonObjectiveType({ active: { dragon: true }, dragonType: 'Infernal', upcomingDragonType: 'Hextech' }), 'Infernal');
  assert.equal(module.dragonObjectiveType({ active: { dragon: false }, upcomingDragonType: 'Hextech' }), 'Hextech');
  assert.equal(module.dragonObjectiveType({
    active: { dragon: false }, upcomingDragonType: null, lastKilledDragonType: 'Infernal'
  }), null, 'el último dragón muerto no predice el siguiente');
});

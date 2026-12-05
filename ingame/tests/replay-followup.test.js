'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { ObjectiveTracker } = require('../live/objectives');
const { LiveStateBuilder } = require('../live/state');
const { recognizeVision } = require('../vision/recognize');
const { visualFrame } = require('./visual-fixtures');
const { allGameData } = require('./helpers');

test('las diferencias de oro no llevan ≈ y conservan signo, cifra y procedencia estimada', () => {
  const render = fs.readFileSync(path.join(__dirname, '../overlay/src/render.js'), 'utf8');
  assert.doesNotMatch(render, /matchup\.estimated\s*\?\s*'≈'/);
  assert.match(render, /setText\(differenceElement, `\$\{sign\}\$\{formatGold\(Math\.abs\(difference\)\)\}`\)/);
  assert.match(render, /classList\.toggle\('estimated', matchup\.estimated\)/);
});

test('el icono nativo del próximo dragón sustituye al terreno y este no lo revierte', () => {
  const tracker = new ObjectiveTracker();
  tracker.recordDragonKill({ team: 1, at: 300, dragonType: 'Ocean', id: 'd1' });
  tracker.recordDragonKill({ team: 2, at: 600, dragonType: 'Mountain', id: 'd2' });
  assert.equal(tracker.observeDragonTerrain('Hextech', 601), true);
  assert.equal(tracker.snapshot(601).upcomingDragonType, 'Hextech');
  assert.equal(tracker.observeNextDragon('Infernal', 601), true);
  let snapshot = tracker.snapshot(601);
  assert.equal(snapshot.upcomingDragonType, 'Infernal');
  assert.equal(snapshot.upcomingDragonTypeSource, 'native-minimap-respawn');
  assert.equal(tracker.observeDragonTerrain('Hextech', 602), false);
  snapshot = tracker.snapshot(602);
  assert.equal(snapshot.upcomingDragonType, 'Infernal');
  assert.equal(snapshot.upcomingDragonTypeSource, 'native-minimap-respawn');
  assert.ok(tracker.warnings.some(warning => warning.code === 'next-dragon-native-supersedes-previous-source'));
});

test('el Ocean reconocido en el BMP real tampoco se sustituye por un terreno Hextech', () => {
  const vision = recognizeVision(visualFrame('9', ['next-dragon']));
  assert.equal(vision.dragonNext?.type, 'Ocean');
  const tracker = new ObjectiveTracker();
  tracker.recordDragonKill({ team: 1, at: 300, dragonType: 'Infernal', id: 'real-1' });
  tracker.recordDragonKill({ team: 2, at: 600, dragonType: 'Mountain', id: 'real-2' });
  tracker.observeDragonTerrain('Hextech', 601);
  assert.equal(tracker.observeNextDragon(vision.dragonNext.type, 601), true);
  tracker.observeDragonTerrain('Hextech', 602);
  const snapshot = tracker.snapshot(602);
  assert.equal(snapshot.upcomingDragonType, 'Ocean');
  assert.equal(snapshot.upcomingDragonTypeSource, 'native-minimap-respawn');
});

test('el terreno no inventa el primer o segundo dragón ni sustituye al Ancestral', () => {
  const tracker = new ObjectiveTracker();
  tracker.recordDragonKill({ team: 1, at: 300, dragonType: 'Infernal', id: 'd1' });
  assert.equal(tracker.observeDragonTerrain('Hextech', 301), false);
  assert.equal(tracker.snapshot(301).upcomingDragonType, null);
  assert.equal(tracker.observeNextDragon('Ocean', 301), true);
  assert.equal(tracker.snapshot(301).upcomingDragonType, 'Ocean');

  const elder = new ObjectiveTracker();
  for (const [index, at] of [300, 600, 900, 1200].entries()) {
    elder.recordDragonKill({ team: 1, at, dragonType: 'Infernal', id: `elder-${index}` });
  }
  assert.equal(elder.snapshot(1201).upcomingDragonType, 'Elder');
  assert.equal(elder.observeDragonTerrain('Hextech', 1201), false);
  assert.equal(elder.observeNextDragon('Infernal', 1801), false);
  assert.equal(elder.snapshot(1801).upcomingDragonType, 'Elder');
});

test('el estado completo conserva el Infernal nativo aunque mapTerrain siga diciendo Hextech', () => {
  const builder = new LiveStateBuilder();
  const base = allGameData(600);
  base.gameData.mapTerrain = 'Hextech';
  const killer = base.allPlayers[0];
  const eventData = { Events: [{
    EventID: 1, EventName: 'DragonKill', EventTime: 600,
    KillerName: killer.riotId, DragonType: 'Mountain'
  }] };
  // Primera muerte histórica ya conocida; la segunda abre la transformación.
  builder.objectives.recordDragonKill({ team: 1, at: 300, dragonType: 'Ocean', id: 'first' });
  let state = builder.build({ allGameData: base, eventData });
  assert.equal(state.teams[0].objectives.dragon + state.teams[1].objectives.dragon, 2);
  state = builder.build({
    allGameData: { ...base, gameData: { ...base.gameData, gameTime: 601 } },
    vision: { topbar: { blue: {}, red: {} }, dragonNext: { type: 'Infernal', source: 'native-minimap-respawn' } }
  });
  assert.equal(state.objectives.upcomingDragonType, 'Infernal');
  assert.equal(state.objectives.upcomingDragonTypeSource, 'native-minimap-respawn');
  state = builder.build({
    allGameData: { ...base, gameData: { ...base.gameData, gameTime: 602 } },
    vision: { topbar: { blue: {}, red: {} } }
  });
  assert.equal(state.objectives.upcomingDragonType, 'Infernal');
  assert.equal(state.objectives.upcomingDragonTypeSource, 'native-minimap-respawn');
});

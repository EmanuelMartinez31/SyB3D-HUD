'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { WindowsVisionService } = require('../vision/windows');
const { LiveStateBuilder } = require('../live/state');
const { nativeHudProperties } = require('../live/hud');
const { allGameData } = require('./helpers');

const root = path.resolve(__dirname, '..');

function vision(rows = 0, cs = 0) {
  return { topbar: {}, scoreboard: { mode: cs >= 8 ? 'items' : null, rows: [] }, capture: { goldRows: rows, csRows: cs } };
}

test('los diagnósticos distinguen marcador en objetos de marcador no reconocido', () => {
  const service = new WindowsVisionService({ dataDir: path.join(__dirname, 'unused'), platform: 'linux' });
  const accept = input => {
    const stable = service.stabilize(input);
    service.lastCapture = { ...stable.capture, scoreboardMode: stable.scoreboard?.mode || null };
    return stable;
  };
  accept(vision(0, 10));
  assert.match(service.status().scoreboardHint, /Cambio automático/);
  assert.doesNotMatch(service.status().scoreboardHint, /Pulsa X/);
  accept(vision());
  assert.match(service.status().scoreboardHint, /No se reconoce/);
});

test('el historial necesita dos fotogramas; los anuncios de retratos siempre se descartan', () => {
  const service = new WindowsVisionService({ dataDir: path.join(__dirname, 'unused'), platform: 'linux' });
  const spells = { blue: Array.from({ length: 5 }, () => ({})), red: Array.from({ length: 5 }, () => ({})) };
  spells.blue[1].d = { name: 'SummonerFlash', onCooldown: true, source: 'native-side-panel' };
  const base = {
    ...vision(), spells,
    topbar: { blue: { dragon: 1 }, red: { dragon: 0 } },
    dragonHistory: { blue: [{ type: 'Ocean' }], red: [] },
    capture: { goldRows: 0, csRows: 0 }
  };
  const first = service.stabilize({ ...base, announcements: [{ kind: 'dragon', team: 1, dragonType: 'Ocean' }] });
  assert.deepEqual(first.announcements, []);
  assert.equal(first.dragonHistory.blue, null);
  assert.equal(first.spells.blue[1].d.onCooldown, null);
  const second = service.stabilize({ ...base, announcements: [{ kind: 'dragon', team: 1, dragonType: 'Ocean' }] });
  assert.deepEqual(second.announcements, []);
  assert.equal(second.dragonHistory.blue[0].type, 'Ocean');
  assert.equal(second.spells.blue[1].d.onCooldown, true);
});

test('el HUD Live oculta también timeline y Replay y restaura los demás paneles', () => {
  const profile = nativeHudProperties('live-ocr');
  assert.equal(profile.interfaceTimeline, false);
  assert.equal(profile.interfaceReplay, false);
  assert.equal(profile.interfaceMinimap, true);
  assert.equal(profile.interfaceFrames, true);
});

test('el oro individual y superior se pierden al reiniciar y al perder un fotograma', () => {
  const builder = new LiveStateBuilder();
  const data = allGameData(300);
  const rows = data.allPlayers.map((player, index) => ({ riotId: player.riotId, gold: { current: 300 + index * 100, total: 500 + index * 100 } }));
  const visionData = {
    topbar: { '1': { kills: 1, gold: 3500 }, '2': { kills: 2, gold: 4500 } },
    scoreboard: { mode: 'gold', blue: rows.slice(0, 5), red: rows.slice(5) },
    capture: { goldRows: 10, csRows: 10 }
  };
  let state = builder.build({ allGameData: data, vision: visionData });
  const top = value => value.players.find(player => player.team === 1 && player.role === 'top');
  assert.equal(top(state).gold.total, 500);
  assert.equal(state.teams[0].displayGold, 3500);
  state = builder.build({ allGameData: { ...data, gameData: { gameTime: 301 } } });
  assert.equal(top(state).gold.total, null);
  assert.equal(state.teams[0].displayGold, null);
  builder.reset('nueva observacion');
  state = builder.build({ allGameData: { ...data, gameData: { gameTime: 302 } } });
  assert.equal(top(state).gold.total, null);
  assert.equal(state.teams[0].displayGold, null);
});

test('la tabla ocupa 906 px, no hay máscara FPS/MS y render distingue gastado de listo', () => {
  const css = fs.readFileSync(path.join(root, 'overlay/src/styles.css'), 'utf8');
  const render = fs.readFileSync(path.join(root, 'overlay/src/render.js'), 'utf8');
  const html = fs.readFileSync(path.join(root, 'overlay/index.html'), 'utf8');
  assert.match(css, /left:390px;top:0;width:1140px;height:94px/);
  assert.match(css, /\.scoreboard\{\s*position:absolute;z-index:18;left:507px;bottom:0;width:906px;height:262px/);
  assert.match(css, /\.player-row\{[^}]+0\.19 0\.020 285 \/ 1\)/);
  assert.match(css, /\.spell-icon\.on-cooldown>img\{filter:grayscale\(1\) brightness\(\.48\)\}/);
  assert.doesNotMatch(css, /\.native-performance-mask\{/);
  assert.doesNotMatch(html, /native-performance-mask/);
  assert.doesNotMatch(render, /`≈\$\{formatGold/);
  assert.doesNotMatch(render, /team\.displayGold\) \? `≈/);
  assert.match(render, /spell\?\.onCooldown === true/);
  assert.match(render, /cooldownElement\.hidden = !onCooldown/);
  assert.doesNotMatch(render, /remaining \? remaining : 0/);
});

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  LiveStateBuilder,
  livePlayer,
  summonerSpellDetails,
  projectedPoint
} = require('../live/state');
const { allGameData, goldVision } = require('./helpers');

function rawSpell(id, displayName = 'interno') {
  return {
    displayName,
    rawDisplayName: `GeneratedTip_SummonerSpell_${id}_DisplayName`,
    rawDescription: `GeneratedTip_SummonerSpell_${id}_Description`
  };
}

test('rawDisplayName conserva Flash/Dot sin duplicar Summoner y mantiene variantes reales', () => {
  for (const id of [
    'SummonerFlash',
    'SummonerDot',
    'SummonerSmiteAvatarOffensive',
    'SummonerFlashPerksHextechFlashtraptionV2',
    'SummonerTeleport_New'
  ]) {
    const spell = summonerSpellDetails(rawSpell(id));
    assert.equal(spell.name, id);
    assert.equal(spell.rawName, id);
    assert.ok(!spell.name.startsWith('SummonerSummoner'));
  }
});

test('position es rol; solo screenPosition aporta coordenadas y el centinela se descarta', () => {
  const sentinel = '340282346638528859811704183484516925440.0000000,340282346638528859811704183484516925440.0000000';
  const hidden = livePlayer({ position: 'TOP', screenPositionBottom: sentinel, screenPositionCenter: sentinel }, 0);
  assert.equal(hidden.role, 'top');
  assert.equal(hidden.position, null);
  assert.equal(hidden.screenPosition, null);
  assert.equal(projectedPoint(sentinel), null);
  assert.equal(projectedPoint('-10,400'), null);

  const visible = livePlayer({
    position: 'JUNGLE',
    screenPositionBottom: '611.9674072,704.2078247',
    screenPositionCenter: '618.8223267,657.6502075'
  }, 1);
  assert.equal(visible.role, 'jungle');
  assert.equal(visible.position, null);
  assert.deepEqual(visible.screenPosition.bottom, { x: 611.9674072, y: 704.2078247 });
  assert.deepEqual(visible.screenPosition.center, { x: 618.8223267, y: 657.6502075 });
});

test('el viewport OCR se publica para escalar proyecciones; sin captura se marca como supuesto', () => {
  const builder = new LiveStateBuilder();
  let state = builder.build({ allGameData: allGameData(100) });
  assert.deepEqual(state.meta.screen, { width: 1920, height: 1080, assumed: true });
  state = builder.build({
    allGameData: allGameData(101),
    vision: { viewport: { width: 1919, height: 1079 }, scoreboard: { visible: false } }
  });
  assert.deepEqual(state.meta.screen, { width: 1919, height: 1079, assumed: false });
});

test('al llegar una aparición programada el estado es desconocido, no VIVO', () => {
  const builder = new LiveStateBuilder();
  let state = builder.build({ allGameData: allGameData(479) });
  assert.equal(state.objectives.active.grubs, false);
  assert.equal(state.objectives.unknown.grubs, false);
  state = builder.build({ allGameData: allGameData(480) });
  assert.equal(state.objectives.active.grubs, null);
  assert.equal(state.objectives.unknown.grubs, true);
});

test('una observación sin píxeles borra el oro individual y no reutiliza diferencias antiguas', () => {
  const builder = new LiveStateBuilder();
  const data = allGameData(250);
  const rows = data.allPlayers.map((player, index) => ({
    riotId: player.riotId,
    gold: { current: 900 + index * 125, total: 1200 + index * 125 }
  }));
  let state = builder.build({ allGameData: data, vision: {
    topbar: { '1': { kills: 1, gold: 7250 }, '2': { kills: 2, gold: 10375 } },
    scoreboard: { mode: 'gold', blue: rows.slice(0, 5), red: rows.slice(5) }, capture: { goldRows: 10, csRows: 10 }
  } });
  const blueTop = value => value.players.find(player => player.team === 1 && player.role === 'top');
  const redTop = value => value.players.find(player => player.team === 2 && player.role === 'top');
  const before = blueTop(state);
  assert.equal(before.gold.total, 1200);
  assert.equal(redTop(state).gold.total, 1825);
  state = builder.build({ allGameData: allGameData(251) });
  assert.equal(blueTop(state).gold.total, null);
  assert.equal(redTop(state).gold.total, null);
  assert.equal(state.players.find(player => player.team === 1 && player.role === 'bot').gold.total, null);
  builder.reset('nueva observacion');
  state = builder.build({ allGameData: allGameData(252) });
  assert.equal(blueTop(state).gold.total, null);
});

test('al minimizar se borran el oro superior y el total; tampoco atraviesan un reinicio', () => {
  const builder = new LiveStateBuilder();
  let state = builder.build({ allGameData: allGameData(471), vision: goldVision() });
  assert.equal(state.teams[0].displayGold, 14300);
  state = builder.build({ allGameData: allGameData(480) });
  assert.equal(state.teams[0].displayGold, null);
  assert.equal(state.teams[0].totalGold, null);
  assert.equal(state.teams[0].goldStale, undefined);
  state = builder.build({ allGameData: allGameData(500), vision: goldVision() });
  assert.equal(state.teams[0].totalGold, 14315);
  builder.reset('nueva observacion');
  state = builder.build({ allGameData: allGameData(501) });
  assert.equal(state.teams[0].displayGold, null);
  assert.equal(state.teams[0].totalGold, null);
});

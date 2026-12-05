'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { LiveStateBuilder, livePlayer } = require('../live/state');
const { allGameData, goldVision } = require('./helpers');

test('Live Client no fabrica GameId, oro, posiciones ni activePlayer de espectador', () => {
  const builder = new LiveStateBuilder();
  const state = builder.build({ allGameData: allGameData(), sequence: 1 });
  assert.equal(state.meta.gameId, null);
  assert.equal(state.meta.source, 'live-client');
  assert.equal(state.players.length, 10);
  assert.equal(state.players[0].role, 'top');
  assert.equal(state.players[0].champion, 'Gwen');
  assert.equal(state.players[0].position, null);
  assert.equal(state.players[0].gold.total, null);
  assert.deepEqual(state.players[0].runes, [8008, 8000, 8400]);
  assert.equal(state.players[0].spells.d.name, 'SummonerFlash');
  assert.equal(state.players[0].spells.f.name, 'SummonerSmite');
  assert.equal(state.players[0].cs.exact, false);
  assert.equal(state.teams[0].totalGold, null);
  assert.equal(state.teams[0].kills, 0);
});

test('rawDisplayName resuelve Teleport aunque el texto visible esté localizado', () => {
  const player = livePlayer({
    summonerSpells: {
      summonerSpellOne: {
        displayName: 'Teletransporte',
        rawDisplayName: 'GeneratedTip_SummonerSpell_SummonerTeleport_New_DisplayName'
      },
      summonerSpellTwo: { displayName: 'Destello' }
    }
  }, 0);
  assert.equal(player.spells.d.name, 'SummonerTeleport_New');
  assert.equal(player.spells.d.rawName, 'SummonerTeleport_New');
  assert.equal(player.spells.f.name, 'SummonerFlash');
});

test('las diez lecturas reales de oro suman 14315/13728 y CS queda por fila', () => {
  const builder = new LiveStateBuilder();
  const state = builder.build({ allGameData: allGameData(), vision: goldVision(), sequence: 1 });
  assert.equal(state.teams[0].totalGold, 14315);
  assert.equal(state.teams[1].totalGold, 13728);
  assert.equal(state.teams[0].currentGold, 2435);
  assert.equal(state.teams[1].currentGold, 1303);
  assert.equal(state.players[0].gold.total, 2002);
  assert.equal(state.players[9].gold.current, 272);
  assert.equal(state.players[0].cs.exact, true);
  assert.deepEqual(state.players.slice(0, 5).map(player => player.cs.total), [30, 54, 65, 43, 7]);
  assert.deepEqual(state.players.slice(5).map(player => player.cs.total), [58, 40, 46, 53, 17]);
});

test('las filas se asignan por rol aunque allPlayers llegue desordenado', () => {
  const builder = new LiveStateBuilder();
  const all = allGameData(471);
  all.allPlayers = [all.allPlayers[4], all.allPlayers[0], all.allPlayers[3], all.allPlayers[2], all.allPlayers[1], ...all.allPlayers.slice(5)];
  const state = builder.build({ allGameData: all, vision: goldVision() });
  const top = state.players.find(player => player.team === 1 && player.role === 'top');
  const support = state.players.find(player => player.team === 1 && player.role === 'support');
  assert.equal(top.cs.total, 30);
  assert.equal(top.gold.total, 2002);
  assert.equal(support.cs.total, 7);
  assert.equal(support.gold.total, 2540);
});

test('sin cinco roles únicos no se asignan CS ni oro por posición de array', () => {
  const builder = new LiveStateBuilder();
  const all = allGameData(471);
  all.allPlayers[0].position = 'NONE';
  const state = builder.build({ allGameData: all, vision: goldVision() });
  assert.ok(state.players.filter(player => player.team === 1).every(player => player.gold?.total == null && player.gold?.current == null));
  assert.ok(state.players.filter(player => player.team === 1).every(player => player.cs.exact === false));
  assert.equal(state.teams[1].totalGold, 13728, 'el otro equipo sí conserva su lectura completa');
});

test('una fila de oro ausente impide actualizar el total del equipo', () => {
  const builder = new LiveStateBuilder();
  const vision = goldVision();
  vision.scoreboard.blue.splice(2, 1);
  const state = builder.build({ allGameData: allGameData(), vision });
  assert.equal(state.teams[0].totalGold, null);
  assert.equal(state.teams[1].totalGold, 13728);
});

test('diez filas válidas no se congelan por discrepancia con el total superior redondeado', () => {
  const builder = new LiveStateBuilder();
  const vision = goldVision();
  vision.scoreboard.blue[0].gold = '352(9002)';
  const state = builder.build({ allGameData: allGameData(), vision });
  assert.equal(state.teams[0].totalGold, 21315);
  assert.ok(state.provenance.visionWarnings.some(warning => warning.code === 'gold-team-display-differs'));
});

test('DragonKill y su anuncio no incrementan dos veces el marcador', () => {
  const all = allGameData(547);
  const events = { Events: [{ EventID: 7, EventName: 'DragonKill', EventTime: 546.25, KillerName: 'Jugador 01', DragonType: 'Fire' }] };
  const vision = { announcements: ['¡El equipo azul mató al Dragón Infernal!'] };
  const builder = new LiveStateBuilder();
  const state = builder.build({ allGameData: all, eventData: events, vision });
  assert.equal(state.teams[0].objectives.dragon, 1);
  assert.equal(state.teams[1].objectives.dragon, 0);
  assert.equal(state.objectives.camps.find(camp => camp.kind === 'dragon').spawnAt, 846.25);
});

test('HordeKill cuenta cada Vacularva y DragonKill queda trazado sin duplicarse', () => {
  const events = { Events: [
    { EventID: 0, EventName: 'GameStart', EventTime: 0 },
    { EventID: 1, EventName: 'HordeKill', EventTime: 500, KillerName: 'Jugador 01' },
    { EventID: 2, EventName: 'HordeKill', EventTime: 502, KillerName: 'Jugador 02' },
    { EventID: 3, EventName: 'HordeKill', EventTime: 504, KillerName: 'Jugador 06' },
    { EventID: 4, EventName: 'DragonKill', EventTime: 546, KillerName: 'Jugador 06', DragonType: 'Fire' }
  ] };
  const builder = new LiveStateBuilder();
  let state = builder.build({ allGameData: allGameData(1000), eventData: events });
  assert.equal(state.teams[0].objectives.grubs, 2);
  assert.equal(state.teams[1].objectives.grubs, 1);
  assert.equal(state.objectives.grubState.defeated, 3);
  assert.equal(state.objectives.grubState.objectiveSecuredBy, 1);
  assert.equal(state.notices.grubs.team, 1);
  assert.equal(state.notices.grubs.announcedBy, null);
  assert.equal(state.teams[1].objectives.dragon, 1);
  assert.equal(state.provenance.lastObjective.name, 'DragonKill');
  assert.equal(state.provenance.lastObjective.team, 2);
  assert.equal(state.provenance.lastObjective.accepted, true);
  state = builder.build({ allGameData: allGameData(1001), eventData: events });
  assert.equal(state.teams[0].objectives.grubs, 2);
  assert.equal(state.teams[1].objectives.grubs, 1);
  assert.equal(state.teams[1].objectives.dragon, 1);
});

test('kill feed y torretas usan EventID y nombres del roster', () => {
  const all = allGameData(600);
  const events = { Events: [
    { EventID: 0, EventName: 'GameStart', EventTime: 0 },
    { EventID: 1, EventName: 'ChampionKill', EventTime: 100, KillerName: 'Jugador 01', VictimName: 'Jugador 06' },
    { EventID: 2, EventName: 'TurretKilled', EventTime: 110, KillerName: 'Jugador 01', TurretKilled: 'Turret_TChaos_L1_P1_123_0' }
  ] };
  const builder = new LiveStateBuilder();
  let state = builder.build({ allGameData: all, eventData: events });
  assert.equal(state.killFeed.asesinatos.length, 1);
  assert.equal(state.killFeed.asesinatos[0].killer.player, 'Jugador 01');
  assert.equal(state.teams[1].towersLost, 1);
  state = builder.build({ allGameData: all, eventData: events });
  assert.equal(state.killFeed.asesinatos.length, 1);
  assert.equal(state.teams[1].towersLost, 1);
});

test('el contador pit compartido no convierte el Heraldo anterior en un Barón', () => {
  const builder = new LiveStateBuilder();
  const vision = value => ({ topbar: { blue: { pit: value }, red: { pit: 0 } } });
  builder.build({ allGameData: allGameData(900), vision: vision(0) });
  const heraldEvent = { Events: [{ EventID: 1, EventName: 'HeraldKill', EventTime: 990, KillerName: 'Jugador 01' }] };
  let state = builder.build({ allGameData: allGameData(991), eventData: heraldEvent, vision: vision(1) });
  assert.equal(state.teams[0].objectives.riftHerald, 1);
  assert.equal(state.teams[0].objectives.baron, 0);

  state = builder.build({ allGameData: allGameData(1200), eventData: heraldEvent, vision: vision(1) });
  assert.equal(state.teams[0].objectives.riftHerald, 1);
  assert.equal(state.teams[0].objectives.baron, 0);
  assert.equal(state.objectives.active.baron, null);
  assert.equal(state.objectives.unknown.baron, true);

  const bothEvents = { Events: [...heraldEvent.Events, { EventID: 2, EventName: 'BaronKill', EventTime: 1210, KillerName: 'Jugador 01' }] };
  state = builder.build({ allGameData: allGameData(1211), eventData: bothEvents, vision: vision(2) });
  assert.equal(state.teams[0].objectives.riftHerald, 1);
  assert.equal(state.teams[0].objectives.baron, 1);
  assert.equal(state.objectives.camps.find(camp => camp.kind === 'baron').spawnAt, 1570);
});

test('pit adopta el número histórico sin inventar minuto, aviso ni reaparición', () => {
  const builder = new LiveStateBuilder();
  const vision = value => ({ topbar: { blue: { pit: value }, red: { pit: 0 } } });
  let state = builder.build({ allGameData: allGameData(1000), vision: vision(1) });
  assert.equal(state.teams[0].objectives.riftHerald, 1);
  assert.equal(state.objectives.heraldState.endedReason, 'killed-history');
  assert.equal(state.notices.herald, null, 'la primera lectura no afirma que acaba de morir');
  state = builder.build({ allGameData: allGameData(1200), vision: vision(1) });
  assert.equal(state.teams[0].objectives.baron, 0);
  state = builder.build({ allGameData: allGameData(1210), vision: vision(2) });
  assert.equal(state.teams[0].objectives.baron, 1);
  assert.equal(state.objectives.camps.find(camp => camp.kind === 'baron').spawnAt, 1570);
});

test('un dragón histórico sin tipo no duplica al identificado por Live Client', () => {
  const builder = new LiveStateBuilder();
  const vision = { topbar: { blue: { dragon: 1 }, red: { dragon: 0 } } };
  let state = builder.build({ allGameData: allGameData(900), vision });
  assert.equal(state.teams[0].objectives.dragon, 1);
  assert.equal(state.objectives.camps.some(camp => camp.kind === 'dragon'), false, 'el minuto de muerte sigue desconocido');
  assert.equal(state.notices.dragon, null);
  const eventData = { Events: [{ EventID: 1, EventName: 'DragonKill', EventTime: 899, KillerName: 'Jugador 01', DragonType: 'Infernal' }] };
  state = builder.build({ allGameData: allGameData(900), eventData, vision });
  assert.equal(state.teams[0].objectives.dragon, 1);
  assert.deepEqual(state.teams[0].objectives.dragonTypes, ['Infernal']);
});

test('rebobinar reinicia historial visual y contadores', () => {
  const builder = new LiveStateBuilder();
  let state = builder.build({ allGameData: allGameData(471), vision: goldVision() });
  assert.equal(state.teams[0].totalGold, 14315);
  const previousObservation = state.meta.observationId;
  state = builder.build({ allGameData: allGameData(20), sequence: 2 });
  assert.notEqual(state.meta.observationId, previousObservation);
  assert.equal(state.meta.gameId, null);
  assert.equal(state.teams[0].totalGold, null);
  assert.equal(state.teams[0].objectives.dragon, 0);
});

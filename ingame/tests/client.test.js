'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { LiveClientService } = require('../live/client');
const { allGameData, event, eventData } = require('./helpers');

test('sondea, publica y deduplica eventos repetidos', async () => {
  const all = allGameData(60);
  all.events = null;
  const events = eventData(event({ EventID: 0, EventName: 'ChampionKill', EventTime: 10, KillerName: 'Jugador 01', VictimName: 'Jugador 06' }));
  const calls = [];
  const states = [];
  const service = new LiveClientService({
    getJson: async endpoint => {
      calls.push(endpoint);
      return endpoint.endsWith('allgamedata') ? all : events;
    },
    onState: state => states.push(state),
    onRaw: () => {},
    log: () => {}
  });
  service.running = true;
  await service.tick();
  await service.tick();
  assert.equal(states.length, 2);
  assert.equal(states[1].players.length, 10);
  assert.equal(states[1].meta.gameTime, 60);
  assert.equal(states[1].killFeed.asesinatos.length, 1, 'un evento repetido no repite el kill feed');
  assert.equal(service.status().consecutiveFailures, 0);
  assert.ok(calls.some(call => call.endsWith('eventdata')));
  assert.equal(all.allPlayers[0].riotId, 'Jugador 01#TEST');
});

test('no superpone consultas y procesa el cambio que ocurrio durante una vision pendiente', async () => {
  const all = allGameData(60);
  const service = new LiveClientService({
    getJson: async () => all,
    log: () => {}
  });
  service.running = true;
  const calls = [];
  const originalGet = service.getJson;
  service.getJson = async (...args) => {
    calls.push(args[0]);
    await new Promise(resolve => setTimeout(resolve, 30));
    return originalGet(...args);
  };
  const first = service.tick();
  const second = service.tick();
  await Promise.all([first, second]);
  assert.equal(calls.filter(endpoint => endpoint.endsWith('allgamedata')).length, 1);
  const vision = { scoreboard: { visible: false } };
  const firstVision = service.setVision(vision);
  const secondVision = service.setVision(vision);
  await Promise.all([firstVision, secondVision]);
  assert.equal(service.lastVision, vision);
  assert.equal(service.lastState.meta.gameTime, 60);
});

test('acepta rendicion, Ace y Fin del juego oficiales', async () => {
  const service = new LiveClientService({ getJson: async () => allGameData(), log: () => {} });
  service.running = true;
  await service.ingest({
    allGameData: allGameData(1900),
    eventData: eventData(
      event({ EventID: 0, EventName: 'Surrender', EventTime: 100, Other: 'ORDER' }),
      event({ EventID: 1, EventName: 'Ace', EventTime: 1800, Acer: 'B0', AcingTeam: 'CHAOS' }),
      event({ EventID: 2, EventName: 'GameEnd', EventTime: 1894.447, Result: 'Win' })
    )
  });
  const state = service.lastState;
  assert.equal(state.meta.ended, true);
  assert.equal(state.meta.endEvent.name, 'GameEnd');
  assert.equal(state.notices.surrender.team, 1);
  assert.equal(state.notices.aces[0].team, 2);
  assert.equal(state.killFeed.asesinatos.length, 0);
});

test('usa eventos incluidos en allgamedata sin segunda consulta', async () => {
  const all = allGameData(50);
  all.events = eventData(event({ EventID: 0, EventName: 'ChampionKill', EventTime: 40, KillerName: 'Jugador 01', VictimName: 'Jugador 06' }));
  let calls = 0;
  const service = new LiveClientService({
    getJson: async () => { calls++; return all; },
    log: () => {}
  });
  service.running = true;
  await service.tick();
  assert.equal(calls, 1);
  assert.equal(service.lastState.killFeed.asesinatos.length, 1);
});

test('consulta eventdata aunque allgamedata incluya una lista de eventos vacia', async () => {
  const all = allGameData(550);
  all.events = { Events: [] };
  const separate = eventData(event({ EventID: 4, EventName: 'DragonKill', EventTime: 546, KillerName: 'Jugador 06', DragonType: 'Fire' }));
  const service = new LiveClientService({
    getJson: async endpoint => endpoint.endsWith('eventdata') ? separate : all,
    log: () => {}
  });
  service.running = true;
  await service.tick();
  assert.equal(service.lastState.teams[1].objectives.dragon, 1);
  assert.equal(service.lastState.provenance.lastObjective.name, 'DragonKill');
});

test('marca error, no inventa estado y se recupera', async () => {
  let fail = true;
  const service = new LiveClientService({
    getJson: async () => {
      if (fail) throw new Error('conexion rechazada');
      return allGameData(30);
    },
    log: () => {}
  });
  service.running = true;
  await service.tick();
  assert.equal(service.lastState, null);
  assert.equal(service.status().consecutiveFailures, 1);
  fail = false;
  await service.tick();
  assert.equal(service.status().consecutiveFailures, 0);
  assert.equal(service.lastState.meta.gameTime, 30);
});

test('una visión antigua deja de alimentar marcador y disponibilidad', async () => {
  const service = new LiveClientService({ getJson: async () => allGameData(60), log: () => {} });
  service.running = true;
  await service.tick();
  await service.setVision({ topbar: { blue: { gold: '2.5k' } }, scoreboard: { visible: true, mode: 'cs' } });
  assert.equal(service.status().visionAvailable, true);
  service.lastVisionReceivedMs = Date.now() - 5000;
  const stale = service.visionForBuild();
  assert.equal(stale.scoreboard.visible, false);
  assert.deepEqual(stale.topbar, {});
  assert.equal(stale.capture.stale, true);
  assert.equal(service.status().visionAvailable, false);
  assert.equal(service.lastVision.scoreboard.visible, true, 'la lectura original no se destruye');
});

test('el oro se reconcilia con totales de equipo desde OCR', async () => {
  const all = allGameData(180);
  const service = new LiveClientService({ getJson: async () => all, log: () => {} });
  service.running = true;
  await service.tick();
  const rows = team => all.allPlayers.slice(team === 1 ? 0 : 5, team === 1 ? 5 : 10).map((player, index) => {
    const total = player.scores.creepScore * 10 + 500;
    const current = team === 1 && index === 0 ? 100 : Math.min(100, total);
    return { gold: `${current}(${total})`, cs: player.scores.creepScore };
  });
  const sum = team => rows(team).reduce((total, row) => total + Number(/\((\d+)\)/.exec(row.gold)[1]), 0);
  const vision = {
    topbar: {
      blue: { gold: { displayed: sum(1), tolerance: 0 } },
      red: { gold: { displayed: sum(2), tolerance: 0 } }
    },
    scoreboard: { visible: true, mode: 'gold', blue: rows(1), red: rows(2) }
  };
  await service.setVision(vision);
  const blue = service.lastState.players.filter(p => p.team === 1);
  assert.equal(blue[0].gold.current, 100);
  assert.equal(blue[0].gold.total, 600);
  assert.equal(service.lastState.teams[0].displayGold, sum(1));
  assert.equal(service.lastState.teams[0].totalGold, sum(1));
  assert.equal(blue[0].provenance.cs.source, 'ocr');
});

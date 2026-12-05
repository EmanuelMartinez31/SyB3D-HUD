'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const { EventEmitter } = require('node:events');
const { normalizeEog } = require('../lib/normalize');
const setupPostgame = require('../server');

const roles = ['TOP', 'JUNGLE', 'MIDDLE', 'BOTTOM', 'UTILITY'];
function eog({ gameId = 'LA1-123456', blueWin = true, redWin = false, playerWins = false } = {}) {
  const team = (teamId, win, offset) => ({
    teamId,
    isWinningTeam: win,
    players: roles.map((teamPosition, index) => ({
      championName: `Campeon${offset + index}`,
      championId: offset + index,
      teamPosition,
      kills: index,
      deaths: 1,
      assists: 2,
      goldEarned: 1000 + index,
      totalMinionsKilled: 50 + index,
      // Un Result: Win aislado de un jugador espectador no atribuye el equipo.
      ...(playerWins ? { win: index === 0 ? 'Win' : 'Loss' } : {})
    }))
  });
  return { gameId, gameDuration: 1800, teams: [team(100, blueWin, 1), team(200, redWin, 11)] };
}

test('EOG atribuye el ganador al equipo y exige un GameId real', () => {
  const summary = normalizeEog(eog(), { source: 'lcu-end-of-game' });
  assert.equal(summary.gameId, 'LA1-123456');
  assert.equal(summary.winner, 'blue');
  assert.equal(summary.teams.blue.result, 'VICTORIA');
  assert.equal(summary.teams.red.result, 'DERROTA');
  assert.equal(normalizeEog(eog({ gameId: null }), {}), null);
});

test('dos victorias o el resultado aislado del jugador local no eligen un ganador', () => {
  assert.equal(normalizeEog(eog({ blueWin: true, redWin: true }), {}).winner, null);
  const localOnly = eog({ blueWin: null, redWin: null, playerWins: true });
  assert.equal(normalizeEog(localOnly, {}).winner, null);
});

test('Live solicita EOG sin fingir gameId; guarda una vez y emite el ganador confirmado', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'syb-postgame-live-'));
  const control = new EventEmitter();
  const ready = [];
  control.on('postgame-summary-ready', event => ready.push(event));
  const calls = [];
  let currentGameId = 'LA1-123456';
  const postgame = setupPostgame({
    app: express(), control, port: 3000, dataDir,
    injectedReadLockfile: () => ({ port: 1234, password: 'solo-en-memoria' }),
    injectedChampionMap: new Map(),
    injectedLocalJson: async url => {
      if (url.endsWith('/series-state')) return { info: null, score: null, sideTeams: null };
      if (url.endsWith('/ingame')) return { meta: { gameId: null } };
      throw new Error(`URL local inesperada ${url}`);
    },
    injectedLcuGet: async (lock, apiPath) => {
      calls.push(apiPath);
      if (apiPath === '/lol-gameflow/v1/session') return { gameData: { gameId: currentGameId, gameTime: 1800 } };
      if (apiPath === '/lol-end-of-game/v1/eog-stats-block') return eog({ gameId: currentGameId, blueWin: false, redWin: true });
      throw new Error(`LCU inesperado ${apiPath}`);
    }
  });
  try {
    const end = { gameId: null, observationId: 'observacion-live-7', endKey: 'observacion-live-7:12', gameTime: 1800 };
    control.emit('ingame-game-ended', end);
    control.emit('ingame-game-ended', end);
    assert.equal(postgame.publicState().status.captureCycle, 1, 'el mismo fin no abre dos ciclos');
    const summary = await postgame.captureSummary();
    assert.equal(summary.gameId, 'LA1-123456');
    assert.equal(summary.observationId, 'observacion-live-7');
    assert.equal(summary.winner, 'red');
    assert.equal(ready.length, 1);
    assert.equal(ready[0].winner, 'red');
    assert.equal(fs.readdirSync(path.join(dataDir, 'history')).length, 1);

    control.emit('ingame-game-ended', { ...end, endKey: 'otro-evento-del-mismo-final' });
    assert.equal(postgame.publicState().status.captureCycle, 1, 'otra señal de la misma observación se deduplica');
    control.emit('ingame-game-ended', { ...end, observationId: 'observacion-live-8', endKey: 'observacion-live-8:1' });
    assert.equal(postgame.publicState().status.captureCycle, 2);
    const duplicate = await postgame.captureSummary();
    assert.equal(duplicate.gameId, 'LA1-123456');
    assert.equal(ready.length, 1, 'un EOG antiguo con el mismo gameId no se publica otra vez');
    assert.equal(fs.readdirSync(path.join(dataDir, 'history')).length, 1);
    assert.ok(calls.filter(call => call.includes('eog-stats-block')).length >= 2);
    await postgame.wss.close();
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

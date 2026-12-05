'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { EventEmitter } = require('node:events');
const WebSocket = require('ws');

process.env.SYB_AUTO_HIDE = '0';
process.env.SYB_LIVE_POLL_MS = '5000';
process.env.SYB_DRAFT_URL = 'http://127.0.0.1:1';
const testDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'syb-live-ingame-'));
process.env.SYB_DATA_DIR = testDataDir;

const setupIngame = require('../server');
const { allGameData, goldVision, event, eventData } = require('./helpers');

async function waitFor(check, timeout = 4000) {
  const deadline = Date.now() + timeout;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const value = await check();
      if (value) return value;
    } catch (error) { lastError = error; }
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  throw lastError || new Error('Tiempo de espera agotado');
}

test('servidor: fixture Live Client publica latestState por HTTP y WebSocket y acepta vision', { timeout: 10000 }, async () => {
  const all = allGameData(180);
  all.events = null;
  const events = eventData(event({
    EventID: 0,
    EventName: 'ChampionKill',
    EventTime: 40,
    KillerName: 'Jugador 01',
    VictimName: 'Jugador 06'
  }));
  const calls = [];
  const liveGetJson = async endpoint => {
    calls.push(endpoint);
    if (endpoint.endsWith('/allgamedata')) return all;
    if (endpoint.endsWith('/eventdata')) return events;
    if (endpoint.endsWith('/playerlist')) return all.allPlayers;
    if (endpoint.endsWith('/activeplayer')) return { activePlayer: all.activePlayer, allPlayers: all.allPlayers };
    throw new Error(`Endpoint no simulado: ${endpoint}`);
  };

  const app = express();
  const server = http.createServer(app);
  const control = new EventEmitter();
  const ingame = setupIngame({ app, port: 3000, control, liveGetJson });
  server.on('upgrade', (request, socket, head) => {
    if (new URL(request.url, 'http://localhost').pathname !== '/ws/ingame') {
      socket.destroy();
      return;
    }
    ingame.wss.handleUpgrade(request, socket, head, ws => ingame.wss.emit('connection', ws, request));
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = server.address();
  const origin = `http://127.0.0.1:${port}`;
  let ws;
  try {
    ingame.start();
    await waitFor(async () => {
      const response = await fetch(`${origin}/live/status`);
      const status = await response.json();
      return status.players === 10 && status.connected;
    });

    const initialResponse = await fetch(`${origin}/ingame`);
    assert.equal(initialResponse.status, 200);
    const initial = await initialResponse.json();
    assert.equal(initial.meta.source, 'live-client');
    assert.equal(initial.meta.gameId, null);
    assert.equal(initial.players.length, 10);
    assert.equal(initial.killFeed.asesinatos.length, 1);
    assert.equal(initial.players[0].gold.total, null);
    const cinematic = await (await fetch(`${origin}/cinematica`)).json();
    assert.equal(cinematic.partida, initial.meta.observationId);
    const cinematicDiagnostic = await (await fetch(`${origin}/cinematica/diagnostico`)).json();
    assert.equal(cinematicDiagnostic.heroesAhora, 10);

    ws = new WebSocket(`ws://127.0.0.1:${port}/ws/ingame`);
    const messages = [];
    const waiters = [];
    ws.on('message', buffer => {
      const message = JSON.parse(buffer.toString());
      messages.push(message);
      for (const waiter of [...waiters]) {
        if (waiter.predicate(message)) {
          clearTimeout(waiter.timer);
          waiters.splice(waiters.indexOf(waiter), 1);
          waiter.resolve(message);
        }
      }
    });
    await new Promise((resolve, reject) => {
      ws.once('open', resolve);
      ws.once('error', reject);
    });
    await waitFor(() => messages.some(message => message.type === 'ingame-init' && message.data.meta.source === 'live-client'));

    const visionResponse = await fetch(`${origin}/live/vision`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(goldVision())
    });
    assert.equal(visionResponse.status, 200);
    const withGold = await new Promise((resolve, reject) => {
      const predicate = message => message.type === 'ingame-state' && message.data.players?.[0]?.gold?.total === 2002;
      const waiter = { predicate, resolve, reject, timer: null };
      waiter.timer = setTimeout(() => reject(new Error('No llego por WebSocket el estado con oro OCR')), 4000);
      waiters.push(waiter);
      for (const message of messages) if (predicate(message)) {
        clearTimeout(waiter.timer);
        waiters.splice(waiters.indexOf(waiter), 1);
        resolve(message);
        break;
      }
    });
    assert.equal(withGold.data.players[0].cs.total, 30);
    assert.equal(withGold.data.teams[0].totalGold, 14315);
    assert.equal(withGold.data.teams[1].totalGold, 13728);
    assert.equal(withGold.data.teams[0].displayGold, 14300);

    const status = await (await fetch(`${origin}/status`)).json();
    assert.equal(status.activeSource, 'live-client');
    assert.equal(status.live.visionAvailable, true);
    assert.ok(calls.some(endpoint => endpoint.endsWith('/allgamedata')));

    // GameInfo mínimo sintético: la prueba no depende de muestras reales ni de
    // ingame/data, carpeta de ejecución que no forma parte del paquete.
    const legacy = {
      GameId: 'LA1-SENSOR-FIXTURE', GameTime: 12.5,
      Heroes: [], Turrets: [], BarracksDampeners: [], Hqs: [], TeamStats: [], GameEvents: {}
    };
    const legacyResponse = await fetch(`${origin}/sensor`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(legacy)
    });
    assert.equal(legacyResponse.status, 204);
    const legacyStatus = await (await fetch(`${origin}/status`)).json();
    assert.equal(legacyStatus.activeSource, 'sensor');
    const legacyState = await (await fetch(`${origin}/ingame`)).json();
    assert.equal(legacyState.meta.gameId, legacy.GameId);
    await new Promise(resolve => setTimeout(resolve, 75));
    const priorityStatus = await (await fetch(`${origin}/status`)).json();
    assert.equal(priorityStatus.activeSource, 'sensor', 'Live Client no pisa un GameInfo reciente');
  } finally {
    if (ws) await new Promise(resolve => { ws.once('close', resolve); ws.close(); });
    await new Promise(resolve => server.close(resolve));
    // El escritor histórico tiene un intervalo de 1 s; dejamos que termine
    // antes de retirar su directorio temporal para no generar un ENOENT tardío.
    await new Promise(resolve => setTimeout(resolve, 1100));
    fs.rmSync(testDataDir, { recursive: true, force: true });
  }
});

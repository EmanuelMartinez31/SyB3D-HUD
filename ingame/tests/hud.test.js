'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const { EventEmitter } = require('node:events');
const { INTERFACE_PROPERTIES, nativeHudProperties } = require('../live/hud');
const setupIngame = require('../server');

test('el chat permanece oculto en todos los perfiles y transiciones', () => {
  for (const profile of ['cinematic', 'post-cinematic', 'live-ocr', 'legacy', 'visible', 'hidden']) {
    assert.equal(nativeHudProperties(profile).interfaceChat, false, profile);
  }
});

test('los contadores neutrales permanecen ocultos en todos los perfiles', () => {
  for (const profile of ['cinematic', 'post-cinematic', 'live-ocr', 'legacy', 'visible', 'hidden']) {
    assert.equal(nativeHudProperties(profile).interfaceNeutralTimers, false, profile);
  }
});

test('los avisos auxiliares se ocultan sin retirar OCR ni el panel del jugador seleccionado', () => {
  for (const profile of ['cinematic', 'post-cinematic', 'live-ocr', 'legacy', 'visible', 'hidden']) {
    const properties = nativeHudProperties(profile);
    for (const key of ['interfaceKillCallouts', 'interfaceAnnounce', 'interfaceQuests']) {
      assert.equal(properties[key], false, `${profile}:${key}`);
    }
    assert.equal(properties.interfaceTarget, !['cinematic', 'hidden'].includes(profile), `${profile}:interfaceTarget`);
  }
  for (const key of ['interfaceScore', 'interfaceScoreboard', 'interfaceFrames']) {
    assert.equal(nativeHudProperties('live-ocr')[key], true, key);
    assert.equal(nativeHudProperties('post-cinematic')[key], true, key);
  }
});

test('los perfiles ordinarios no cambian; interfaceAll es exclusivo del apagado FPS/MS', () => {
  for (const profile of ['cinematic', 'post-cinematic', 'live-ocr', 'teamfight', 'legacy', 'visible', 'hidden']) {
    assert.equal(Object.hasOwn(nativeHudProperties(profile), 'interfaceAll'), false, profile);
  }
});

test('cinemática deja solo minimapa y al terminar restaura todo salvo timeline', () => {
  const during = nativeHudProperties('cinematic');
  assert.equal(Object.keys(during).length, INTERFACE_PROPERTIES.length);
  assert.deepEqual(Object.keys(during).filter(key => during[key]), ['interfaceMinimap']);

  const after = nativeHudProperties('post-cinematic');
  assert.equal(after.interfaceTimeline, false);
  assert.equal(after.interfaceReplay, false);
  assert.deepEqual(Object.keys(after).filter(key => !after[key]), ['interfaceKillCallouts', 'interfaceAnnounce', 'interfaceNeutralTimers', 'interfaceTimeline', 'interfaceChat', 'interfaceQuests', 'interfaceReplay']);
  assert.equal(after.interfaceScoreboard, true);
  assert.equal(after.interfaceFrames, true);
  assert.equal(after.interfaceNeutralTimers, false);
});

test('FPS/MS usan interfaceAll, restauran las capas Live OCR y releen Render', async () => {
  const render = { interfaceAll: true, interfaceMinimap: true, interfaceScore: true };
  const calls = [];
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'syb-performance-hud-'));
  const previous = process.env.SYB_DATA_DIR;
  process.env.SYB_DATA_DIR = dataDir;
  try {
    const ingame = setupIngame({
      app: express(), port: 3000, control: new EventEmitter(),
      replayRequest: async (method, properties) => {
        calls.push({ method, properties });
        if (method !== 'GET') Object.assign(render, properties);
        return { statusCode: 200, body: method === 'GET' ? { ...render } : {} };
      }
    });
    await ingame.cinematicHud(false, 'observacion-rendimiento');
    calls.length = 0;
    render.interfaceAll = true;
    const result = await ingame.hideReplayPerformance();
    assert.equal(result.attempted, true);
    assert.equal(result.confirmed, true);
    assert.equal(render.interfaceAll, false);
    assert.equal(render.interfaceMinimap, true);
    assert.equal(render.interfaceScore, true);
    assert.deepEqual(calls.map(call => call.method), ['GET', 'POST', 'POST', 'GET']);
    assert.deepEqual(calls[1].properties, { interfaceAll: false });
    assert.equal(calls[2].properties.interfaceAll, undefined);
    assert.equal(calls[2].properties.interfaceMinimap, true);
    assert.equal(calls[2].properties.interfaceFps, undefined, 'no se inventan campos ausentes del esquema');
    assert.equal(calls[2].properties.interfacePing, undefined);
    assert.equal(result.renderBefore.interfaceAll, true);
    assert.equal(result.renderAfter.interfaceAll, false);

    await ingame.cinematicHud(true, 'observacion-rendimiento');
    calls.length = 0;
    const cinematic = await ingame.hideReplayPerformance();
    assert.equal(cinematic.mode, 'cinematic');
    assert.equal(cinematic.renderAfter.interfaceAll, false);
    assert.equal(cinematic.renderAfter.interfaceMinimap, true);
    assert.equal(cinematic.renderAfter.interfaceScore, false, 'no reabre paneles durante la cinemática');
    assert.equal(calls[2].properties.interfaceScoreboard, false);
  } finally {
    if (previous === undefined) delete process.env.SYB_DATA_DIR; else process.env.SYB_DATA_DIR = previous;
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('el servidor escribe los dos perfiles y reintenta un rechazo temporal', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'syb-hud-test-'));
  const previous = {
    auto: process.env.SYB_AUTO_HIDE,
    data: process.env.SYB_DATA_DIR,
    draft: process.env.SYB_DRAFT_URL
  };
  process.env.SYB_AUTO_HIDE = '1';
  process.env.SYB_DATA_DIR = dataDir;
  process.env.SYB_DRAFT_URL = 'http://127.0.0.1:1';
  const calls = [];
  let rejectNext = false;
  try {
    const ingame = setupIngame({
      app: express(),
      port: 3000,
      control: new EventEmitter(),
      replayRequest: async (method, properties) => {
        calls.push({ method, properties });
        if (rejectNext) {
          rejectNext = false;
          return { statusCode: 500, body: 'fallo temporal' };
        }
        return { statusCode: 200, body: {} };
      }
    });

    await ingame.cinematicHud(true, 'observacion-prueba');
    const during = calls.at(-1).properties;
    assert.equal(during.interfaceMinimap, true);
    assert.ok(Object.entries(during).every(([key, value]) => key === 'interfaceMinimap' ? value : !value));

    await ingame.cinematicHud(false, 'observacion-prueba');
    const after = calls.at(-1).properties;
    assert.equal(after.interfaceTimeline, false);
    assert.ok(Object.entries(after).every(([key, value]) => ['interfaceKillCallouts', 'interfaceAnnounce', 'interfaceNeutralTimers', 'interfaceTimeline', 'interfaceChat', 'interfaceQuests', 'interfaceReplay'].includes(key) ? !value : value));

    rejectNext = true;
    const beforeRetry = calls.length;
    await ingame.cinematicHud(true, 'observacion-reintento');
    assert.equal(calls.length, beforeRetry + 2, 'el 500 se reintenta y el segundo intento termina');
    assert.equal(calls.at(-1).properties.interfaceMinimap, true);
  } finally {
    if (previous.auto === undefined) delete process.env.SYB_AUTO_HIDE; else process.env.SYB_AUTO_HIDE = previous.auto;
    if (previous.data === undefined) delete process.env.SYB_DATA_DIR; else process.env.SYB_DATA_DIR = previous.data;
    if (previous.draft === undefined) delete process.env.SYB_DRAFT_URL; else process.env.SYB_DRAFT_URL = previous.draft;
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

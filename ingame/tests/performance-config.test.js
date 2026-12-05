'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  updateGameCfg,
  updatePersistedSettings,
  configDirFromProcessPath,
  configFilePath,
  queryLeagueProcesses,
  candidateConfigDirs,
  discoverConfigDir,
  applyPerformanceConfiguration
} = require('../live/performance-config');

const root = path.resolve(__dirname, '..');

function persisted(value = '1') {
  return JSON.stringify({
    files: [{
      name: 'game.cfg',
      sections: [
        { name: 'General', settings: [{ name: 'KeepMe', value: 'original' }] },
        { name: 'HUD', settings: [{ name: 'ShowFPSAndLatency', value }] }
      ]
    }]
  }, null, 2);
}

test('game.cfg cambia únicamente la clave activa dentro de HUD y conserva CRLF', () => {
  const source = '[General]\r\nShowFPSAndLatency=1\r\nKeep=original\r\n[HUD]\r\nShowFPSAndLatency = 1\r\n[Other]\r\nShowFPSAndLatency=1\r\n';
  const result = updateGameCfg(source);
  assert.equal(result.changed, true);
  assert.match(result.text, /\[HUD\]\r\nShowFPSAndLatency = 0\r\n/);
  assert.match(result.text, /\[General\]\r\nShowFPSAndLatency=1/);
  assert.match(result.text, /\[Other\]\r\nShowFPSAndLatency=1/);
  assert.match(result.text, /Keep=original/);
  assert.equal(updateGameCfg(result.text).changed, false, 'la segunda pasada no reescribe nada');
});

test('game.cfg inserta la clave bajo HUD o crea HUD si no existe', () => {
  const withHud = updateGameCfg('[General]\r\nA=1\r\n[HUD]\r\n;ShowFPSAndLatency=1\r\n[Other]\r\nB=2\r\n');
  assert.match(withHud.text, /\[HUD\]\r\nShowFPSAndLatency=0\r\n;ShowFPSAndLatency=1/);
  assert.match(withHud.text, /\[Other\]\r\nB=2/);
  const withoutHud = updateGameCfg('[General]\nA=1\n');
  assert.match(withoutHud.text, /\[HUD\]\nShowFPSAndLatency=0\n$/);
  const empty = updateGameCfg('');
  assert.equal(empty.text, '[HUD]\nShowFPSAndLatency=0');
});

test('PersistedSettings actualiza el valor y conserva todos los demás ajustes', () => {
  const result = updatePersistedSettings(persisted('1'));
  const document = JSON.parse(result.text);
  assert.equal(result.changed, true);
  assert.equal(document.files[0].sections[0].settings[0].value, 'original');
  assert.equal(document.files[0].sections[1].settings[0].value, '0');
  assert.equal(updatePersistedSettings(result.text).changed, false);
});

test('PersistedSettings inserta la clave solo cuando reconoce la sección HUD', () => {
  const document = JSON.parse(persisted('1'));
  document.files[0].sections[1].settings = [];
  const result = updatePersistedSettings(JSON.stringify(document));
  assert.equal(result.added, true);
  assert.deepEqual(JSON.parse(result.text).files[0].sections[1].settings[0], {
    name: 'ShowFPSAndLatency', value: '0'
  });
  const unknown = updatePersistedSettings('{"unrelated":{"value":"1"}}');
  assert.equal(unknown.found, false);
  assert.equal(unknown.changed, false);
  assert.equal(unknown.text, '{"unrelated":{"value":"1"}}');
});

test('la aplicación real escribe, respalda, relee y es idempotente', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'syb-performance-config-'));
  try {
    const game = path.join(dir, 'game.cfg');
    const persistedPath = path.join(dir, 'PersistedSettings.json');
    const gameSource = '[General]\r\nKeep=yes\r\n[HUD]\r\nShowFPSAndLatency=1\r\n';
    fs.writeFileSync(game, gameSource);
    fs.writeFileSync(persistedPath, persisted('1'));

    const first = applyPerformanceConfiguration({ configDir: dir, platform: 'win32', gameRunning: false });
    assert.equal(first.configured, true, JSON.stringify(first));
    assert.equal(first.changed, true);
    assert.equal(first.restartRequired, true);
    assert.match(fs.readFileSync(game, 'utf8'), /ShowFPSAndLatency=0/);
    assert.match(fs.readFileSync(game, 'utf8'), /Keep=yes/);
    assert.equal(JSON.parse(fs.readFileSync(persistedPath, 'utf8')).files[0].sections[1].settings[0].value, '0');
    assert.equal(fs.readFileSync(`${game}.syb3d-backup`, 'utf8'), gameSource);
    assert.equal(fs.readFileSync(`${persistedPath}.syb3d-backup`, 'utf8'), persisted('1'));

    const second = applyPerformanceConfiguration({ configDir: dir, platform: 'win32', gameRunning: false });
    assert.equal(second.configured, true);
    assert.equal(second.changed, false);
    assert.equal(second.restartRequired, false);
    assert.deepEqual(second.files.map(file => file.status), ['already', 'already']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('con League abierto no toca game.cfg porque el juego podría sobrescribirlo', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'syb-performance-running-'));
  try {
    const game = path.join(dir, 'game.cfg');
    const source = '[HUD]\nShowFPSAndLatency=1\n';
    fs.writeFileSync(game, source);
    const result = applyPerformanceConfiguration({ configDir: dir, platform: 'win32', gameRunning: true });
    assert.equal(result.reason, 'game-running');
    assert.equal(result.configured, false);
    assert.equal(result.changed, false);
    assert.equal(fs.readFileSync(game, 'utf8'), source);
    assert.equal(fs.existsSync(`${game}.syb3d-backup`), false);

    const disabled = '[HUD]\nShowFPSAndLatency=0\n';
    fs.writeFileSync(game, disabled);
    fs.writeFileSync(path.join(dir, 'PersistedSettings.json'), persisted('0'));
    const verified = applyPerformanceConfiguration({ configDir: dir, platform: 'win32', gameRunning: true });
    assert.equal(verified.configured, true);
    assert.equal(verified.reason, 'game-running-restart-required');
    assert.equal(verified.restartRequired, true, 'el valor en disco no prueba que el proceso abierto lo haya cargado');
    assert.equal(fs.readFileSync(game, 'utf8'), disabled, 'con el juego abierto solo se lee el ajuste ya correcto');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('el descubrimiento incluye las rutas que ya usaba el proyecto y permite override', () => {
  const candidates = candidateConfigDirs({});
  assert.ok(candidates.includes('F:\\Riot\\Riot Games\\League of Legends\\Config'));
  assert.ok(candidates.includes('C:\\Riot Games\\League of Legends\\Config'));
  assert.ok(candidates.includes('D:\\Riot Games\\League of Legends\\Config'));
  assert.deepEqual(candidateConfigDirs({ SYB_LEAGUE_CONFIG_DIR: 'X:\\Custom\\Config' }), ['X:\\Custom\\Config']);
});

test('la ruta del ejecutable localiza Config en cualquier unidad y tiene prioridad', () => {
  const executable = 'G:\\Juegos\\Riot\\League of Legends\\Game\\League of Legends.exe';
  const expected = 'G:\\Juegos\\Riot\\League of Legends\\Config';
  assert.equal(configDirFromProcessPath(executable), expected);
  assert.equal(configFilePath(expected, 'game.cfg'), `${expected}\\game.cfg`);
  assert.equal(candidateConfigDirs({}, [executable])[0], expected);
  const fakeFs = {
    statSync: dir => { if (dir !== expected) throw new Error('no existe'); return { isDirectory: () => true }; },
    existsSync: file => file === `${expected}\\game.cfg`
  };
  assert.equal(discoverConfigDir({}, { processPaths: [executable], fs: fakeFs }), expected);
});

test('la consulta del proceso devuelve sus rutas y un fallo impide escribir a ciegas', () => {
  const query = queryLeagueProcesses({
    platform: 'win32',
    execFileSync: () => 'D:\\LoL\\Game\\League of Legends.exe\r\nD:\\LoL\\Game\\League of Legends.exe\r\n'
  });
  assert.equal(query.running, true);
  assert.deepEqual(query.paths, ['D:\\LoL\\Game\\League of Legends.exe']);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'syb-performance-process-error-'));
  try {
    const game = path.join(dir, 'game.cfg');
    fs.writeFileSync(game, '[HUD]\nShowFPSAndLatency=1\n');
    const result = applyPerformanceConfiguration({
      configDir: dir, platform: 'win32',
      execFileSync: () => { throw new Error('PowerShell no disponible'); }
    });
    assert.equal(result.reason, 'process-detection-failed');
    assert.equal(result.attempted, false);
    assert.equal(fs.readFileSync(game, 'utf8'), '[HUD]\nShowFPSAndLatency=1\n');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('los mecanismos fallidos de FPS/MS fueron retirados del código de ejecución', () => {
  const files = ['server.js', 'live/hud.js', 'live/state.js', 'vision/windows.js', 'vision/recognize.js', 'vision/SyBVision.cs'];
  for (const file of files) {
    const source = fs.readFileSync(path.join(root, file), 'utf8');
    assert.doesNotMatch(source, /hideReplayPerformance|replayPerformance|performanceAutomation|detectPerformanceOverlay|ensurePerformanceHidden|interfaceFps|interfacePing|--hide-performance|VK_CONTROL|VK_F/, file);
  }
  assert.equal(fs.existsSync(path.join(root, 'vision/performance.js')), false);
  assert.match(fs.readFileSync(path.join(root, '../server.js'), 'utf8'), /applyAndLogPerformanceConfiguration\(\)/);
  assert.match(fs.readFileSync(path.join(root, 'start.js'), 'utf8'), /applyAndLogPerformanceConfiguration\(\)/);
});

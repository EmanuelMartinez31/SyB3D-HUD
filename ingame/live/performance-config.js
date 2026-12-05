'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const SETTING = 'ShowFPSAndLatency';
const BACKUP_SUFFIX = '.syb3d-backup';

function linesAndEnding(source) {
  const text = String(source ?? '');
  return {
    bom: text.startsWith('\uFEFF') ? '\uFEFF' : '',
    text: text.replace(/^\uFEFF/, ''),
    eol: text.includes('\r\n') ? '\r\n' : '\n',
    finalEol: /(?:\r\n|\n|\r)$/.test(text)
  };
}

function updateGameCfg(source) {
  const { bom, text, eol, finalEol } = linesAndEnding(source);
  const lines = text ? text.split(/\r\n|\n|\r/) : [];
  if (finalEol && lines.at(-1) === '') lines.pop();
  let hudIndex = -1;
  let inHud = false;
  let found = false;
  let changed = false;

  for (let index = 0; index < lines.length; index += 1) {
    const section = lines[index].match(/^\s*\[([^\]]+)]\s*(?:[;#].*)?$/);
    if (section) {
      inHud = section[1].trim().toLowerCase() === 'hud';
      if (inHud && hudIndex < 0) hudIndex = index;
      continue;
    }
    if (!inHud) continue;
    const setting = lines[index].match(/^(\s*ShowFPSAndLatency\s*=\s*)(.*?)\s*$/i);
    if (!setting) continue;
    found = true;
    const replacement = `${setting[1]}0`;
    if (lines[index] !== replacement) {
      lines[index] = replacement;
      changed = true;
    }
  }

  let added = false;
  if (!found && hudIndex >= 0) {
    lines.splice(hudIndex + 1, 0, `${SETTING}=0`);
    found = true;
    added = true;
    changed = true;
  } else if (!found) {
    if (lines.length && lines.at(-1) !== '') lines.push('');
    lines.push('[HUD]', `${SETTING}=0`);
    found = true;
    added = true;
    changed = true;
  }

  const output = `${bom}${lines.join(eol)}${finalEol ? eol : ''}`;
  return { text: output, found, added, changed: changed || output !== source };
}

function updatePersistedSettings(source) {
  const { bom, text, eol, finalEol } = linesAndEnding(source);
  const document = JSON.parse(text || 'null');
  if (!document || typeof document !== 'object' || Array.isArray(document)) {
    return { text: String(source ?? ''), found: false, added: false, changed: false };
  }
  let found = false;
  let changed = false;
  let added = false;

  function visit(node) {
    if (Array.isArray(node)) {
      for (const item of node) visit(item);
      return;
    }
    if (!node || typeof node !== 'object') return;
    if (String(node.name).toLowerCase() === SETTING.toLowerCase() && Object.hasOwn(node, 'value')) {
      found = true;
      if (node.value !== '0') {
        node.value = '0';
        changed = true;
      }
    }
    for (const [key, value] of Object.entries(node)) {
      if (key.toLowerCase() !== SETTING.toLowerCase()) {
        visit(value);
        continue;
      }
      found = true;
      if (value && typeof value === 'object' && !Array.isArray(value) && Object.hasOwn(value, 'value')) {
        if (value.value !== '0') {
          value.value = '0';
          changed = true;
        }
      } else if (value !== '0') {
        node[key] = '0';
        changed = true;
      }
    }
  }
  visit(document);

  if (!found) {
    let hud = null;
    let gameFile = null;
    function findStructure(node) {
      if (Array.isArray(node)) {
        for (const item of node) findStructure(item);
        return;
      }
      if (!node || typeof node !== 'object') return;
      if (!hud && String(node.name).toLowerCase() === 'hud'
        && (Array.isArray(node.settings) || (node.settings && typeof node.settings === 'object'))) hud = node;
      if (!gameFile && String(node.name).toLowerCase() === 'game.cfg' && Array.isArray(node.sections)) gameFile = node;
      for (const value of Object.values(node)) findStructure(value);
    }
    findStructure(document);
    if (hud) {
      if (Array.isArray(hud.settings)) hud.settings.push({ name: SETTING, value: '0' });
      else hud.settings[SETTING] = '0';
      found = true;
      added = true;
      changed = true;
    } else if (gameFile) {
      gameFile.sections.push({ name: 'HUD', settings: [{ name: SETTING, value: '0' }] });
      found = true;
      added = true;
      changed = true;
    }
  }

  if (!changed) return { text: String(source ?? ''), found, added, changed };
  return {
    text: `${bom}${JSON.stringify(document, null, 2).replace(/\n/g, eol)}${finalEol ? eol : ''}`,
    found,
    added,
    changed
  };
}

function updateConfigFile(file, updater, { create = false } = {}) {
  const existed = fs.existsSync(file);
  if (!existed && !create) return { path: file, existed, status: 'missing', configured: false, changed: false };
  let source;
  let result;
  try {
    source = existed ? fs.readFileSync(file, 'utf8') : '';
    result = updater(source);
  } catch (error) {
    return { path: file, existed, status: 'error', configured: false, changed: false, error: error.message };
  }
  if (!result.found) return { path: file, existed, status: 'key-not-found', configured: false, changed: false };
  if (!result.changed) return { path: file, existed, status: 'already', configured: true, changed: false };

  const backup = `${file}${BACKUP_SUFFIX}`;
  const temporary = `${file}.syb3d-${process.pid}.tmp`;
  try {
    if (existed && !fs.existsSync(backup)) fs.copyFileSync(file, backup, fs.constants.COPYFILE_EXCL);
    const mode = existed ? fs.statSync(file).mode : undefined;
    fs.writeFileSync(temporary, result.text, { encoding: 'utf8', mode });
    fs.renameSync(temporary, file);
    const verification = updater(fs.readFileSync(file, 'utf8'));
    const configured = verification.found && !verification.changed;
    if (!configured) throw new Error('La lectura posterior no confirma ShowFPSAndLatency=0');
    return {
      path: file, existed, status: 'updated', configured: true, changed: true,
      added: result.added, backup: existed ? backup : null
    };
  } catch (error) {
    try { fs.rmSync(temporary, { force: true }); } catch { /* conserva el error original */ }
    return { path: file, existed, status: 'error', configured: false, changed: false, backup: existed ? backup : null, error: error.message };
  }
}

function verifyConfigFile(file, updater) {
  if (!fs.existsSync(file)) return { path: file, existed: false, status: 'missing', configured: false, changed: false };
  try {
    const result = updater(fs.readFileSync(file, 'utf8'));
    const configured = result.found && !result.changed;
    return {
      path: file, existed: true, status: configured ? 'already' : 'needs-write',
      configured, changed: false
    };
  } catch (error) {
    return { path: file, existed: true, status: 'error', configured: false, changed: false, error: error.message };
  }
}

function configDirFromProcessPath(executable) {
  const value = String(executable || '').trim();
  if (!value) return null;
  // ...\League of Legends\Game\League of Legends.exe -> ...\League of Legends\Config
  const gameDir = path.win32.dirname(value);
  const rootDir = path.win32.dirname(gameDir);
  if (!gameDir || gameDir === value || !rootDir || rootDir === gameDir) return null;
  return path.win32.join(rootDir, 'Config');
}

function queryLeagueProcesses(options = {}) {
  const platform = options.platform || process.platform;
  if (platform !== 'win32') return { running: false, paths: [], error: null };
  if (Array.isArray(options.processPaths)) {
    return { running: options.processPaths.length > 0, paths: options.processPaths, error: null };
  }
  const execute = options.execFileSync || execFileSync;
  try {
    const output = execute('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-Command',
      "Get-CimInstance -ClassName Win32_Process -Filter \"Name='League of Legends.exe'\" -ErrorAction SilentlyContinue | ForEach-Object { $_.Path }"
    ], { encoding: 'utf8', timeout: 5000, windowsHide: true });
    const paths = [...new Set(String(output || '').split(/\r?\n/).map(line => line.trim()).filter(Boolean))];
    return { running: paths.length > 0, paths, error: null };
  } catch (error) {
    return { running: null, paths: [], error: error.message };
  }
}

function candidateConfigDirs(env = process.env, processPaths = []) {
  if (env.SYB_LEAGUE_CONFIG_DIR) return [env.SYB_LEAGUE_CONFIG_DIR];
  const dirs = [
    ...processPaths.map(configDirFromProcessPath),
    env.SYB_LEAGUE_ROOT ? path.join(env.SYB_LEAGUE_ROOT, 'Config') : null,
    'F:\\Riot\\Riot Games\\League of Legends\\Config',
    'C:\\Riot Games\\League of Legends\\Config',
    'D:\\Riot Games\\League of Legends\\Config',
    env.ProgramFiles ? path.join(env.ProgramFiles, 'Riot Games', 'League of Legends', 'Config') : null,
    env['ProgramFiles(x86)'] ? path.join(env['ProgramFiles(x86)'], 'Riot Games', 'League of Legends', 'Config') : null,
    'C:\\Program Files\\Riot Games\\League of Legends\\Config'
  ].filter(Boolean);
  return [...new Set(dirs)];
}

function configFilePath(configDir, name) {
  return /^[a-z]:[\\/]/i.test(configDir) ? path.win32.join(configDir, name) : path.join(configDir, name);
}

function discoverConfigDir(env = process.env, options = {}) {
  const fileSystem = options.fs || fs;
  for (const dir of candidateConfigDirs(env, options.processPaths || [])) {
    try {
      if (!fileSystem.statSync(dir).isDirectory()) continue;
      if (fileSystem.existsSync(configFilePath(dir, 'game.cfg')) || fileSystem.existsSync(configFilePath(dir, 'PersistedSettings.json'))
        || env.SYB_LEAGUE_CONFIG_DIR || env.SYB_LEAGUE_ROOT || (options.processPaths || []).some(executable => configDirFromProcessPath(executable) === dir)) return dir;
    } catch { /* prueba la siguiente ruta conocida por el proyecto */ }
  }
  return null;
}

function isLeagueGameRunning() {
  if (process.platform !== 'win32') return false;
  try {
    // El proyecto ya usa este mismo nombre de proceso en cine/tecla.ps1.
    const output = execFileSync('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-Command',
      "if (Get-Process -Name 'League of Legends*' -ErrorAction SilentlyContinue) { 'running' }"
    ], { encoding: 'utf8', timeout: 5000, windowsHide: true });
    return output.trim() === 'running';
  } catch {
    return false;
  }
}

function applyPerformanceConfiguration(options = {}) {
  const platform = options.platform || process.platform;
  if (platform !== 'win32' && !options.configDir) {
    return { attempted: false, configured: false, reason: 'not-windows', files: [] };
  }
  const env = options.env || process.env;
  const processes = queryLeagueProcesses({ ...options, platform });
  if (platform === 'win32' && processes.running === null && typeof options.gameRunning !== 'boolean') {
    return {
      attempted: false, configured: false, reason: 'process-detection-failed', files: [],
      processError: processes.error
    };
  }
  const configDir = options.configDir || discoverConfigDir(env, { processPaths: processes.paths, fs: options.fs });
  if (!configDir) {
    return {
      attempted: true, configured: false, reason: 'config-not-found', files: [],
      candidates: candidateConfigDirs(env, processes.paths), processPaths: processes.paths
    };
  }
  const gameRunning = typeof options.gameRunning === 'boolean' ? options.gameRunning : processes.running;
  const gamePath = configFilePath(configDir, 'game.cfg');
  const persistedPath = configFilePath(configDir, 'PersistedSettings.json');
  const persistedRequired = fs.existsSync(persistedPath);
  if (gameRunning) {
    const files = [verifyConfigFile(gamePath, updateGameCfg), verifyConfigFile(persistedPath, updatePersistedSettings)];
    const configured = files[0].configured && (!persistedRequired || files[1].configured);
    return {
      attempted: true, configured, reason: configured ? 'game-running-restart-required' : 'game-running', configDir,
      changed: false, restartRequired: true, gameRunning, files
    };
  }
  const files = [
    updateConfigFile(gamePath, updateGameCfg, { create: true }),
    updateConfigFile(persistedPath, updatePersistedSettings)
  ];
  const configured = files[0].configured && (!persistedRequired || files[1].configured);
  return {
    attempted: true,
    configured,
    reason: configured ? null : 'write-incomplete',
    configDir,
    changed: files.some(file => file.changed),
    restartRequired: files.some(file => file.changed),
    files
  };
}

function applyAndLogPerformanceConfiguration(log = console.log) {
  const result = applyPerformanceConfiguration();
  if (result.gameRunning) {
    log(`[FPS/MS] PENDIENTE: League sigue abierto. Los archivos de ${result.configDir} no se han cargado de nuevo.`);
    log('[FPS/MS] Cierra por completo el juego/Replay y vuelve a ejecutar la configuración antes de abrir otro Replay.');
  } else if (result.configured) {
    log(`[FPS/MS] ShowFPSAndLatency=0 verificado en disco: ${result.configDir}`);
    log('[FPS/MS] Debe comprobarse en un Replay abierto después de esta escritura; la verificación de disco no confirma el resultado visual.');
  } else if (result.reason === 'config-not-found') {
    log('[FPS/MS] No se encontró Config de League. Se comprobaron también las rutas de los procesos activos.');
  } else if (result.reason === 'process-detection-failed') {
    log('[FPS/MS] No se pudo comprobar si League está abierto. No se modificó configuración para evitar que el juego la sobrescriba.');
  } else if (result.reason === 'game-running') {
    log('[FPS/MS] League está abierto. No se tocó game.cfg: cierra el juego y vuelve a iniciar SyB3D.');
  } else if (result.reason !== 'not-windows') {
    log(`[FPS/MS] No se pudo confirmar la configuración: ${JSON.stringify(result)}`);
  }
  return result;
}

if (require.main === module) {
  const result = applyAndLogPerformanceConfiguration();
  console.log(JSON.stringify(result, null, 2));
  if (!result.configured || result.gameRunning) process.exitCode = 1;
}

module.exports = {
  SETTING,
  BACKUP_SUFFIX,
  updateGameCfg,
  updatePersistedSettings,
  updateConfigFile,
  verifyConfigFile,
  configDirFromProcessPath,
  configFilePath,
  queryLeagueProcesses,
  candidateConfigDirs,
  discoverConfigDir,
  isLeagueGameRunning,
  applyPerformanceConfiguration,
  applyAndLogPerformanceConfiguration
};

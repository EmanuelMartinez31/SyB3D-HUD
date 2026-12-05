'use strict';

const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { recognizeVision } = require('./recognize');

const SOURCE_PATH = path.join(__dirname, 'SyBVision.cs');

function runFile(file, args, options = {}) {
  return new Promise((resolve, reject) => {
    execFile(file, args, {
      windowsHide: true,
      timeout: options.timeout || 15000,
      maxBuffer: 1024 * 1024
    }, (error, stdout, stderr) => {
      if (error) {
        error.stdout = stdout;
        error.stderr = stderr;
        reject(error);
      } else resolve({ stdout, stderr });
    });
  });
}

function compilerCandidates(windir = process.env.WINDIR || 'C:\\Windows') {
  return [
    path.join(windir, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe'),
    path.join(windir, 'Microsoft.NET', 'Framework', 'v4.0.30319', 'csc.exe')
  ];
}

function findCompiler() {
  return compilerCandidates().find(candidate => fs.existsSync(candidate)) || null;
}

class WindowsVisionService {
  constructor({ dataDir, onVision, spellRoster = null, getMode = () => null, intervalMs = 1000, log = () => {}, platform = process.platform }) {
    this.dataDir = dataDir;
    this.onVision = onVision || (() => {});
    this.spellRoster = typeof spellRoster === 'function' ? spellRoster : null;
    this.getMode = getMode;
    this.intervalMs = Math.max(500, intervalMs);
    this.log = log;
    this.platform = platform;
    this.exePath = path.join(dataDir, 'SyBVision.exe');
    this.framePath = path.join(dataDir, 'capture.bmp');
    this.running = false;
    this.inFlight = false;
    this.compiled = false;
    this.timer = null;
    this.captures = 0;
    this.failures = 0;
    this.consecutiveFailures = 0;
    this.lastError = null;
    this.lastLoggedError = '';
    this.lastSuccessAt = null;
    this.lastVisionAt = null;
    this.lastScoreboardMode = null;
    this.lastCapture = null;
    this.counterCandidates = new Map();
    this.dragonCandidates = new Map();
    this.spellCandidates = new Map();
    this.goldToggleAttempts = 0;
    this.lastGoldToggleAt = 0;
    this.lastGoldToggleError = null;
    this.goldAutomation = 'pending';
    this.goldConfirmedAt = null;
  }

  status() {
    let scoreboardHint = null;
    if (this.lastCapture && this.lastCapture.goldRows < 8) {
      scoreboardHint = this.lastCapture.csRows >= 8
        ? 'Modo CS: no se envía X. Las diferencias usan ≈valor de objetos solo si todos los precios están disponibles.'
        : 'No se reconoce el marcador inferior completo; las diferencias dependen de los objetos y precios conocidos.';
    }
    return {
      running: this.running,
      inFlight: this.inFlight,
      platform: this.platform,
      available: this.platform === 'win32',
      compiled: this.compiled,
      captures: this.captures,
      failures: this.failures,
      consecutiveFailures: this.consecutiveFailures,
      lastError: this.lastError,
      lastSuccessAt: this.lastSuccessAt,
      lastVisionAt: this.lastVisionAt,
      scoreboardMode: this.lastScoreboardMode,
      lastCapture: this.lastCapture,
      scoreboardHint,
      goldAutomation: this.goldAutomation,
      goldToggleAttempts: this.goldToggleAttempts,
      lastGoldToggleAt: this.lastGoldToggleAt ? new Date(this.lastGoldToggleAt).toISOString() : null,
      lastGoldToggleError: this.lastGoldToggleError,
      goldConfirmedAt: this.goldConfirmedAt,
      captureMethod: 'PrintWindow',
      intervalMs: this.intervalMs,
      helper: 'SyBVision.exe',
      automaticCompiler: findCompiler() !== null
    };
  }

  async ensureCompiled() {
    if (this.compiled && fs.existsSync(this.exePath)) return;
    fs.mkdirSync(this.dataDir, { recursive: true });
    try {
      if (fs.existsSync(this.exePath) && fs.statSync(this.exePath).mtimeMs >= fs.statSync(SOURCE_PATH).mtimeMs) {
        this.compiled = true;
        return;
      }
    } catch { /* se compila de nuevo */ }
    const compiler = findCompiler();
    if (!compiler) throw new Error('Windows no tiene csc.exe de .NET Framework 4; no se pudo compilar SyBVision');
    const temporary = `${this.exePath}.new.exe`;
    await runFile(compiler, [
      '/nologo', '/optimize+', '/target:winexe', `/out:${temporary}`,
      '/reference:System.Drawing.dll', '/reference:System.Windows.Forms.dll', SOURCE_PATH
    ], { timeout: 30000 });
    if (!fs.existsSync(temporary)) throw new Error('csc.exe terminó sin generar SyBVision.exe');
    try { fs.rmSync(this.exePath, { force: true }); } catch { /* se reintenta abajo */ }
    fs.renameSync(temporary, this.exePath);
    this.compiled = true;
    this.log('[visión] SyBVision.exe compilado automáticamente; no hay dependencias que instalar');
  }

  stabilize(vision) {
    const result = { ...vision, topbar: { blue: { ...vision.topbar?.blue }, red: { ...vision.topbar?.red } } };
    for (const team of ['blue', 'red']) {
      for (const kind of ['dragon', 'pit', 'grubs', 'towers']) {
        const key = `${team}:${kind}`;
        const value = vision.topbar?.[team]?.[kind];
        if (!Number.isInteger(value)) {
          this.counterCandidates.delete(key);
          delete result.topbar[team][kind];
          continue;
        }
        const previous = this.counterCandidates.get(key);
        const candidate = previous && previous.value === value
          ? { value, confirmations: previous.confirmations + 1 }
          : { value, confirmations: 1 };
        this.counterCandidates.set(key, candidate);
        if (candidate.confirmations < 2) delete result.topbar[team][kind];
      }
    }
    const confirmDragon = (key, value, signature) => {
      const previous = this.dragonCandidates.get(key);
      const candidate = previous && previous.signature === signature
        ? { ...previous, confirmations: previous.confirmations + 1 }
        : { value, signature, confirmations: 1 };
      this.dragonCandidates.set(key, candidate);
      return candidate.confirmations >= 2 ? value : null;
    };
    result.dragonSpawn = null;
    result.dragonNext = null;
    const aliveDragon = vision.dragonSpawn?.type;
    if (aliveDragon) {
      const confirmed = confirmDragon('alive', { type: aliveDragon, source: 'native-minimap-alive' }, aliveDragon);
      if (confirmed) result.dragonSpawn = confirmed;
    } else {
      this.dragonCandidates.delete('alive');
    }
    const nextDragon = vision.dragonNext?.type;
    if (nextDragon) {
      const confirmed = confirmDragon('next', { type: nextDragon, source: 'native-minimap-respawn' }, nextDragon);
      if (confirmed) result.dragonNext = confirmed;
    } else {
      this.dragonCandidates.delete('next');
    }
    result.announcements = (vision.announcements || []).filter(item => item?.kind !== 'dragon');
    result.dragonHistory = { blue: null, red: null, invalidCounts: vision.dragonHistory?.invalidCounts || [] };
    for (const side of ['blue', 'red']) {
      const count = vision.topbar?.[side]?.dragon;
      const entries = vision.dragonHistory?.[side];
      if (!Number.isInteger(count) || !Array.isArray(entries)) {
        this.dragonCandidates.delete(`history:${side}`);
        continue;
      }
      const signature = `${count}:${entries.map(entry => entry?.type || '?').join(',')}`;
      const confirmed = confirmDragon(`history:${side}`, { entries }, signature);
      if (confirmed) result.dragonHistory[side] = confirmed.entries;
    }

    result.spells = { blue: [], red: [] };
    for (const side of ['blue', 'red']) {
      for (let row = 0; row < 5; row += 1) {
        const output = {};
        for (const slot of ['d', 'f']) {
          const cell = vision.spells?.[side]?.[row]?.[slot];
          const key = `${side}:${row}:${slot}`;
          if (!cell || typeof cell.onCooldown !== 'boolean' || !cell.name) {
            this.spellCandidates.delete(key);
            output[slot] = cell ? { ...cell, onCooldown: null } : null;
            continue;
          }
          const signature = `${cell.name}:${cell.onCooldown}`;
          const previous = this.spellCandidates.get(key);
          const candidate = previous?.signature === signature
            ? { confirmations: previous.confirmations + 1, signature }
            : { confirmations: 1, signature };
          this.spellCandidates.set(key, candidate);
          output[slot] = { ...cell, onCooldown: candidate.confirmations >= 2 ? cell.onCooldown : null };
        }
        result.spells[side][row] = output;
      }
    }
    return result;
  }

  reset() {
    this.counterCandidates.clear();
    this.dragonCandidates.clear();
    this.spellCandidates.clear();
    this.lastScoreboardMode = null;
    this.lastCapture = null;
    this.goldToggleAttempts = 0;
    this.lastGoldToggleAt = 0;
    this.lastGoldToggleError = null;
    this.goldAutomation = 'pending';
    this.goldConfirmedAt = null;
  }

  async requestGoldMode() {
    if (this.goldToggleAttempts >= 3 || Date.now() - this.lastGoldToggleAt < 4000) return false;
    this.goldToggleAttempts += 1;
    this.lastGoldToggleAt = Date.now();
    this.goldAutomation = 'switching';
    return this.requestChord('--ensure-gold', 'cambio automático al modo oro', 'lastGoldToggleError');
  }

  async requestChord(flag, label, errorProperty) {
    try {
      await runFile(this.exePath, [this.framePath, flag], { timeout: 12000 });
      this[errorProperty] = null;
      this.log(`[visión] ${label} solicitada; se comprobará en el siguiente fotograma`);
      return true;
    } catch (error) {
      let detail = error?.message || String(error);
      try {
        const diagnostic = await fs.promises.readFile(`${this.framePath}.error.txt`, 'utf8');
        if (diagnostic.trim()) detail = diagnostic.trim();
      } catch { /* se conserva el error del proceso */ }
      this[errorProperty] = detail;
      this.log(`[visión] ${detail}`);
      return false;
    }
  }

  updateGoldAutomation(recognized) {
    if (recognized.scoreboard?.mode === 'gold') {
      this.goldAutomation = 'confirmed';
      this.goldConfirmedAt = new Date().toISOString();
      this.goldToggleAttempts = 0;
      this.lastGoldToggleError = null;
    } else if (recognized.scoreboard?.mode === 'cs') {
      // No se roba el foco ni se pulsa X. El overlay calcula por separado el
      // valor aproximado de los objetos cuando no existe oro individual exacto.
      this.goldAutomation = 'item-value-no-x';
    } else this.goldAutomation = 'unrecognized-scoreboard';
  }

  async capture() {
    await this.ensureCompiled();
    await runFile(this.exePath, [this.framePath], { timeout: 12000 });
    const bitmap = await fs.promises.readFile(this.framePath);
    const recognized = recognizeVision(bitmap, {
      spellRoster: this.spellRoster ? this.spellRoster() : null,
      mode: this.getMode()
    });
    this.updateGoldAutomation(recognized);
    const vision = this.stabilize(recognized);
    vision.capture.captureMethod = 'PrintWindow';
    vision.capture.goldAutomation = this.goldAutomation;
    this.lastCapture = { ...vision.capture, scoreboardMode: vision.scoreboard?.mode || null };
    await this.onVision(vision);
    this.lastScoreboardMode = vision.scoreboard?.mode || null;
    this.lastVisionAt = vision.capture?.at || new Date().toISOString();
    return vision;
  }

  async tick() {
    if (!this.running || this.inFlight) return;
    this.inFlight = true;
    try {
      await this.capture();
      this.captures += 1;
      this.consecutiveFailures = 0;
      this.lastSuccessAt = new Date().toISOString();
      this.lastError = null;
    } catch (error) {
      this.failures += 1;
      this.consecutiveFailures += 1;
      let detail = error?.message || String(error);
      try {
        const diagnostic = await fs.promises.readFile(`${this.framePath}.error.txt`, 'utf8');
        if (diagnostic.trim()) detail = diagnostic.trim();
      } catch { /* el código de salida ya basta */ }
      this.lastError = detail;
      if (detail !== this.lastLoggedError) {
        this.lastLoggedError = detail;
        this.log(`[visión] ${detail}`);
      }
    } finally {
      this.inFlight = false;
      if (this.running) {
        this.timer = setTimeout(() => { void this.tick(); }, this.intervalMs);
        this.timer.unref();
      }
    }
  }

  start() {
    if (this.running) return;
    this.running = true;
    if (this.platform !== 'win32') {
      this.lastError = 'La captura nativa solo se ejecuta en Windows';
      this.running = false;
      return;
    }
    fs.mkdirSync(this.dataDir, { recursive: true });
    void this.tick();
  }

  stop() {
    this.running = false;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }
}

module.exports = { SOURCE_PATH, WindowsVisionService, compilerCandidates, findCompiler, runFile };

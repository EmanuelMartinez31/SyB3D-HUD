'use strict';

const { LiveStateBuilder } = require('./state');

class LiveClientService {
  constructor({ getJson, onState, onRaw, onStatus, intervalMs = 500, getMode = () => null, log = () => {} }) {
    if (typeof getJson !== 'function') throw new TypeError('getJson es obligatorio');
    this.getJson = getJson;
    this.getMode = getMode;
    this.onState = onState || (() => {});
    this.onRaw = onRaw || (() => {});
    this.onStatus = onStatus || (() => {});
    this.intervalMs = intervalMs;
    this.log = log;
    this.builder = new LiveStateBuilder();
    this.sequence = 0;
    this.timer = null;
    this.inFlight = false;
    this.running = false;
    this.lastAll = null;
    this.lastEvents = null;
    this.lastVision = null;
    this.lastVisionAt = null;
    this.lastVisionReceivedMs = 0;
    this.lastError = null;
    this.lastSuccessAt = null;
    this.lastStateAt = null;
    this.lastState = null;
    this.failures = 0;
    this.lastLoggedError = '';
  }

  status() {
    return {
      running: this.running,
      inFlight: this.inFlight,
      sequence: this.sequence,
      lastError: this.lastError,
      lastSuccessAt: this.lastSuccessAt,
      lastStateAt: this.lastStateAt,
      failures: this.failures,
      consecutiveFailures: this.failures,
      connected: this.lastSuccessAt !== null && Date.now() - Date.parse(this.lastSuccessAt) < 2500,
      players: this.lastAll?.allPlayers?.length || 0,
      gameTime: this.lastAll?.gameData?.gameTime ?? null,
      visionAvailable: this.lastVision !== null && this.lastVisionReceivedMs > 0
        && Date.now() - this.lastVisionReceivedMs < 2000,
      visionLastAt: this.lastVisionAt,
      visionScoreboardMode: this.lastVision?.scoreboard?.mode ?? null,
      visionGoldRows: this.lastVision?.capture?.goldRows ?? null,
      visionCsRows: this.lastVision?.capture?.csRows ?? null,
      visionSpellCells: this.lastVision?.capture?.spellCells ?? null,
      visionSpellUnknown: this.lastVision?.capture?.spellUnknown ?? null
    };
  }

  spellRoster() {
    if (!Array.isArray(this.lastState?.players)) return null;
    const roleOrder = ['top', 'jungle', 'mid', 'bot', 'support'];
    const roster = {};
    for (const [team, side] of [[1, 'blue'], [2, 'red']]) {
      const members = this.lastState.players.filter(player => player.team === team);
      const byRole = new Map(members.map(player => [player.role, player]));
      const hasRoles = members.length === 5 && roleOrder.every(role => byRole.has(role));
      const duoReplay = this.getMode() === '2v2' && members.length === 5;
      if (!hasRoles && !duoReplay) return null;
      const ordered = hasRoles ? roleOrder.map(role => byRole.get(role)) : members;
      roster[side] = ordered.map(player => {
        const spells = player.spells || {};
        return {
          d: spells.d?.baseName || spells.d?.name || null,
          f: spells.f?.baseName || spells.f?.name || null
        };
      });
    }
    return roster;
  }

  emitStatus() {
    this.onStatus(this.status());
  }

  start() {
    if (this.running) return;
    this.running = true;
    this.timer = setInterval(() => { void this.tick(); }, this.intervalMs);
    this.timer.unref();
    void this.tick();
    this.emitStatus();
  }

  stop() {
    this.running = false;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.emitStatus();
  }

  reset() {
    this.builder.reset();
    this.sequence = 0;
    this.lastAll = null;
    this.lastEvents = null;
    this.lastVision = null;
    this.lastVisionAt = null;
    this.lastVisionReceivedMs = 0;
    this.lastState = null;
    this.lastError = null;
    this.lastSuccessAt = null;
    this.lastStateAt = null;
    this.failures = 0;
    this.emitStatus();
  }

  visionForBuild() {
    if (!this.lastVision) return null;
    // La captura se programa cada segundo. Pasados 1,8 s sin otro fotograma,
    // el oro y los objetivos dejan de alimentar el estado en vez de parecer
    // actualizados durante varios segundos más.
    if (Date.now() - this.lastVisionReceivedMs < 1800) return this.lastVision;
    // El último fotograma ya no acredita que el marcador siga abierto ni que
    // sus cifras sean actuales. Se conserva el viewport para las proyecciones,
    // pero se retiran las lecturas visuales de esta actualización.
    return {
      topbar: {},
      scoreboard: { visible: false, mode: null, blue: [], red: [] },
      viewport: this.lastVision.viewport || null,
      capture: { ...(this.lastVision.capture || {}), stale: true }
    };
  }

  async tick() {
    if (this.inFlight || !this.running) return;
    this.inFlight = true;
    this.emitStatus();
    try {
      const all = await this.getJson('/liveclientdata/allgamedata', 4 * 1024 * 1024);
      if (!all || !Array.isArray(all.allPlayers)) throw new Error('allgamedata no contiene allPlayers');
      let events = all?.events || null;
      if (!events || !Array.isArray(events.Events) || events.Events.length === 0) {
        const separate = await this.getJson('/liveclientdata/eventdata', 2 * 1024 * 1024).catch(() => null);
        // Algunas respuestas incluyen events.Events=[] en allgamedata aunque
        // /eventdata ya tenga sucesos. La lista separada manda si contiene algo.
        if (Array.isArray(separate?.Events) && (separate.Events.length > 0 || !Array.isArray(events?.Events))) {
          events = separate;
        }
      }
      await this.ingest({ allGameData: all, eventData: events, vision: this.visionForBuild(), storeVision: false });
      this.lastError = null;
      this.failures = 0;
      this.lastSuccessAt = new Date().toISOString();
    } catch (error) {
      this.failures += 1;
      this.lastError = error?.message || String(error);
      if (this.lastError !== this.lastLoggedError) {
        this.lastLoggedError = this.lastError;
        this.log(`[live] ${this.lastError}`);
      }
    } finally {
      this.inFlight = false;
      this.emitStatus();
    }
  }

  async ingest({ allGameData, eventData = null, vision = this.lastVision, receivedAt = new Date().toISOString(), storeVision = true }) {
    this.lastAll = allGameData;
    this.lastEvents = eventData;
    if (storeVision && vision !== undefined) {
      this.lastVision = vision;
      this.lastVisionAt = receivedAt;
      this.lastVisionReceivedMs = Date.now();
    }
    const rawBytes = Buffer.byteLength(JSON.stringify(allGameData || {}));
    const state = this.builder.build({
      allGameData,
      eventData,
      mode: this.getMode(),
      vision: this.lastVision,
      sequence: this.sequence + 1,
      receivedAt,
      rawBytes
    });
    this.sequence += 1;
    this.lastState = state;
    this.lastStateAt = receivedAt;
    this.lastSuccessAt = receivedAt;
    this.onRaw({ allGameData, eventData, vision: this.lastVision, receivedAt });
    this.onState(state);
    this.emitStatus();
    return state;
  }

  async setVision(vision) {
    this.lastVision = vision || null;
    this.lastVisionAt = this.lastVision ? new Date().toISOString() : null;
    this.lastVisionReceivedMs = this.lastVision ? Date.now() : 0;
    if (!this.lastAll) {
      this.emitStatus();
      return null;
    }
    // Si un sondeo estaba pendiente, esperamos a que termine para no mezclar
    // un fotograma nuevo con datos antiguos ni publicar fuera de orden.
    if (this.inFlight) {
      const deadline = Date.now() + 5000;
      while (this.inFlight && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 10));
      }
    }
    if (!this.lastAll || this.lastVision !== (vision || null)) return null;
    return this.ingest({ allGameData: this.lastAll, eventData: this.lastEvents, vision: this.lastVision });
  }
}

module.exports = { LiveClientService };

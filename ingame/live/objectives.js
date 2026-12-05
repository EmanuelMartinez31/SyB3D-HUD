'use strict';

const { finite, normalizeDragonType, clone } = require('./normalize');

// Reglas de la Grieta estándar en 2026. Se guardan como datos, no como
// temporizadores de Windows: todas las cuentas salen del reloj de la partida.
const SR_RULES = Object.freeze({
  dragon: { initialSpawnAt: 300, respawn: 300, elderRespawn: 360 },
  grubs: { initialSpawnAt: 480, despawnAt: 885, combatDespawnAt: 895 },
  riftHerald: { initialSpawnAt: 900, despawnAt: 1185, combatDespawnAt: 1195 },
  baron: { initialSpawnAt: 1200, respawn: 360 },
  buffSeconds: { baron: 180, elder: 150 }
});

function emptyScores() {
  return {
    1: { dragon: 0, grubs: 0, riftHerald: 0, baron: 0, atakhan: 0, dragonType: null, dragonTypes: [] },
    2: { dragon: 0, grubs: 0, riftHerald: 0, baron: 0, atakhan: 0, dragonType: null, dragonTypes: [] }
  };
}

function validTeam(team) {
  return team === 1 || team === 2;
}

function validTime(value, fallback) {
  return finite(value) !== null ? value : fallback;
}

// Cota superior de muertes posibles en la Grieta estándar. Los cuatro primeros
// dragones pueden salir a 05/10/15/20; el primer Elder no puede morir antes de
// 30:00 (20:00 + 6 min). Es una cota, no una afirmación de que esas muertes
// hayan ocurrido.
function maximumDragonKillsAt(gameTime) {
  if (finite(gameTime) === null) return null;
  if (gameTime < 300) return 0;
  if (gameTime < 1800) return Math.min(4, 1 + Math.floor((gameTime - 300) / 300));
  return 5 + Math.floor((gameTime - 1800) / 360);
}

class ObjectiveTracker {
  constructor(rules = SR_RULES) {
    this.rules = rules;
    this.reset();
  }

  reset() {
    this.previousGameTime = null;
    this.paused = false;
    this.scores = emptyScores();
    this.dragon = {
      nextSpawnAt: this.rules.dragon.initialSpawnAt,
      waiting: false,
      lastKilledAt: null,
      lastKilledType: null,
      activeType: null,
      presentConfirmed: false,
      nextType: null,
      nextTypeSource: null,
      confirmedAt: null
    };
    this.grubs = {
      ended: false,
      endedAt: null,
      endedReason: null,
      expired: 0,
      announcedBy: null,
      objectiveSecuredBy: null,
      expiryAt: this.rules.grubs.combatDespawnAt,
      combatKnown: false,
      presentConfirmed: false
    };
    this.herald = {
      ended: false,
      endedAt: null,
      endedReason: null,
      expiryAt: this.rules.riftHerald.combatDespawnAt,
      combatKnown: false
    };
    this.baron = {
      nextSpawnAt: this.rules.baron.initialSpawnAt,
      waiting: false,
      lastKilledAt: null
    };
    this.notices = { grubs: null, dragon: null, baron: null, herald: null };
    this.buffWindows = { 1: null, 2: null };
    this.seen = new Set();
    this.recentKills = [];
    this.counterBaselines = new Map();
    this.historicalDragonKills = { 1: [], 2: [] };
    this.warnings = [];
  }

  warn(code, details = null) {
    const previous = this.warnings[this.warnings.length - 1];
    if (previous && previous.code === code && JSON.stringify(previous.details) === JSON.stringify(details)) return;
    this.warnings.push({ code, details, at: new Date().toISOString() });
    if (this.warnings.length > 30) this.warnings.shift();
  }

  updateTime(gameTime, combat = {}) {
    if (finite(gameTime) === null) return;
    if (this.previousGameTime !== null && gameTime + 5 < this.previousGameTime) this.reset();
    if (combat.paused === true) {
      this.paused = true;
      if (this.previousGameTime === null) this.previousGameTime = gameTime;
      return;
    }
    // snapshot() vuelve a consultar el reloj sin metadatos de combate; esa
    // lectura no debe reanudar una pausa explícita ni ejecutar un despawn.
    if (this.paused && combat.paused !== false) return;
    if (combat.paused === false) this.paused = false;
    this.previousGameTime = gameTime;

    if (combat.grubs === true || combat.grubs === false) this.setCombat('grubs', combat.grubs, gameTime);
    if (combat.riftHerald === true || combat.riftHerald === false) this.setCombat('riftHerald', combat.riftHerald, gameTime);

    // Sin una fuente de combate se espera al límite garantizado. Es mejor
    // reconocer esa incertidumbre que adelantar una desaparición 10 segundos.
    if (!this.grubs.ended && gameTime >= this.grubs.expiryAt) {
      this.expireGrubs(this.grubs.expiryAt);
    }
    if (!this.herald.ended && gameTime >= this.herald.expiryAt) {
      this.expireHerald(this.herald.expiryAt);
    }
    if (this.dragon.waiting && gameTime >= this.dragon.nextSpawnAt) {
      this.dragon.waiting = false;
      // El vencimiento del temporizador no prueba una aparición. El tipo del
      // próximo puede mostrarse, pero activeType exige un evento de spawn.
      this.dragon.activeType = null;
    }
    if (this.baron.waiting && gameTime >= this.baron.nextSpawnAt) this.baron.waiting = false;
  }

  setCombat(kind, inCombat, gameTime) {
    const target = kind === 'grubs' ? this.grubs : kind === 'riftHerald' ? this.herald : null;
    if (!target || target.ended) return;
    const rule = this.rules[kind];
    target.combatKnown = true;
    if (inCombat === true) target.presentConfirmed = true;
    target.expiryAt = inCombat ? rule.combatDespawnAt : rule.despawnAt;
    if (finite(gameTime) !== null && gameTime >= target.expiryAt) {
      if (kind === 'grubs') this.expireGrubs(target.expiryAt);
      else this.expireHerald(target.expiryAt);
    }
  }

  expireGrubs(at) {
    if (this.grubs.ended) return;
    this.grubs.ended = true;
    this.grubs.endedAt = at;
    this.grubs.endedReason = 'expired';
    this.grubs.presentConfirmed = false;
    this.grubs.expired = Math.max(0, 3 - this.scores[1].grubs - this.scores[2].grubs);
    // No hay anuncio ni muerte atribuida al expirar. objectiveSecuredBy se
    // conserva: un 2-0 sí tenía ganador desde la segunda unidad.
  }

  expireHerald(at) {
    if (this.herald.ended) return;
    this.herald.ended = true;
    this.herald.endedAt = at;
    this.herald.endedReason = 'expired';
  }

  eventKey(source, id) {
    return `${source || 'event'}:${String(id ?? 'sin-id')}`;
  }

  alreadySeen(key) {
    if (this.seen.has(key)) return true;
    this.seen.add(key);
    return false;
  }

  duplicateKill(kind, team, at, source) {
    for (let index = this.recentKills.length - 1; index >= 0; index -= 1) {
      const previous = this.recentKills[index];
      if (previous.kind !== kind || previous.team !== team) continue;
      if (Math.abs(previous.at - at) > 15) continue;
      // Un contador puede adelantarse un instante al evento detallado. Si el
      // Live Client llega después, conserva una sola muerte y afina spawnAt.
      if (source === 'live-client' && previous.source !== 'live-client') {
        const delta = at - previous.at;
        if (kind === 'dragon') {
          this.dragon.lastKilledAt = at;
          this.dragon.nextSpawnAt += delta;
          if (this.notices.dragon) this.notices.dragon.gameTime = at;
        } else if (kind === 'baron') {
          this.baron.lastKilledAt = at;
          this.baron.nextSpawnAt += delta;
          if (this.notices.baron) this.notices.baron.gameTime = at;
        } else if (kind === 'riftHerald') {
          this.herald.endedAt = at;
          if (this.notices.herald) this.notices.herald.gameTime = at;
        }
        const buff = this.buffWindows[team];
        if (buff && Math.abs(buff.startAt - previous.at) < 0.001) {
          buff.startAt = at;
          buff.endsAt += delta;
        }
        previous.at = at;
        previous.source = source;
      }
      return previous;
    }
    return null;
  }

  rememberKill(kind, team, at, source) {
    this.recentKills.push({ kind, team, at, source });
    if (this.recentKills.length > 40) this.recentKills.shift();
  }

  refineHistoricalDragonKill(team, at, dragonType, source) {
    const history = this.historicalDragonKills[team];
    let index = -1;
    for (let cursor = history.length - 1; cursor >= 0; cursor -= 1) {
      if (history[cursor].observedAt === null) { index = cursor; break; }
    }
    if (index < 0) return false;
    const slot = history[index];
    const type = normalizeDragonType(dragonType);
    const score = this.scores[team];
    if (type && (source === 'live-client' || !slot.type)) {
      slot.type = type;
      score.dragonTypes[index] = type;
      score.dragonType = type;
    }
    if (source === 'live-client' && Number.isFinite(at)) {
      slot.observedAt = at;
      this.dragon.lastKilledAt = at;
      this.dragon.lastKilledType = slot.type || null;
      this.dragon.waiting = true;
      this.dragon.activeType = null;
      this.dragon.presentConfirmed = false;
      this.dragon.confirmedAt = null;
      // El contador pudo llegar antes sin hora ni aviso. El DragonKill real sí
      // acredita el evento y debe activar el 3D una vez, no quedar absorbido
      // por la refinación del historial.
      if (!this.notices.dragon) {
        this.notices.dragon = {
          id: `dragon:${source}:${team}:${at}:${index}`,
          kind: 'dragon', dragonType: slot.type || null, gameId: null,
          gameTime: at, team, source
        };
      }
      if (this.notices.dragon?.team === team && Math.abs(this.notices.dragon.gameTime - at) <= 15) {
        this.notices.dragon.dragonType = slot.type || null;
      }
      const elder = slot.type === 'Elder' || this.scores[1].dragon >= 4 || this.scores[2].dragon >= 4;
      this.dragon.nextSpawnAt = at + (elder ? this.rules.dragon.elderRespawn : this.rules.dragon.respawn);
      this.dragon.nextType = elder ? 'Elder' : null;
      this.dragon.nextTypeSource = 'calendar';
    }
    // Completar tipo u hora no es otra muerte; solo se crea el aviso que el
    // contador histórico no pudo generar por falta de evento detallado.
    return true;
  }

  observeDragonTerrain(dragonType, gameTime) {
    const type = normalizeDragonType(dragonType);
    if (!type || type === 'Elder' || finite(gameTime) === null || gameTime + 1 < this.rules.dragon.initialSpawnAt) return false;
    const total = this.scores[1].dragon + this.scores[2].dragon;
    // El mapa solo revela el elemento de la transformación: tercer dragón y
    // posterior pelea por el alma. No predice el primero/segundo ni al Elder.
    if (total < 2 || total >= 4) return false;
    // Una lectura del icono nativo o del propio monstruo es evidencia directa
    // de ESTA partida. El terreno no la pisa en el siguiente fotograma.
    if (['native-minimap-respawn', 'spawn-event'].includes(this.dragon.nextTypeSource)) return false;
    this.dragon.nextType = type;
    this.dragon.nextTypeSource = 'map-terrain';
    return true;
  }

  observeNextDragon(dragonType, gameTime) {
    const type = normalizeDragonType(dragonType);
    if (!type || finite(gameTime) === null) return false;
    // El minimapa también anuncia el PRIMER dragón. Antes se exigía una muerte
    // previa (waiting=true), así que justo el primer icono quedaba en el básico.
    // Solo se rechaza cuando el pozo actual ya está abierto: este dato identifica
    // al próximo durante una espera, nunca confirma presencia ni cambia el timer.
    const initialWait = gameTime + 0.05 < this.rules.dragon.initialSpawnAt;
    if (!this.dragon.waiting && !initialWait) return false;
    const total = this.scores[1].dragon + this.scores[2].dragon;
    if (type === 'Elder' && (gameTime < 1800 || total < 4)) return false;
    if (total >= 4 && type !== 'Elder') {
      this.warn('elemental-next-dragon-after-soul-rejected', { received: type, total, gameTime });
      return false;
    }
    if (this.dragon.nextType && this.dragon.nextType !== type) {
      // No existe una equivalencia Hextech=Infernal ni de ningún otro par.
      // Si el terreno discrepa, el icono nativo de ESTA partida lo sustituye.
      this.warn('next-dragon-native-supersedes-previous-source', {
        previous: this.dragon.nextType, previousSource: this.dragon.nextTypeSource,
        received: type, receivedSource: 'native-minimap-respawn', gameTime
      });
    }
    // Solo identidad del próximo durante una reaparición pendiente. No cambia
    // activeType, la hora de spawn, contadores ni avisos.
    this.dragon.nextType = type;
    this.dragon.nextTypeSource = 'native-minimap-respawn';
    return true;
  }

  observeGrubSpawn(gameTime) {
    if (finite(gameTime) === null || gameTime + 1 < this.rules.grubs.initialSpawnAt || this.grubs.ended) return false;
    this.grubs.presentConfirmed = true;
    return true;
  }

  observeDragonSpawn(dragonType, gameTime) {
    const type = normalizeDragonType(dragonType);
    if (finite(gameTime) === null || gameTime + 1 < this.rules.dragon.initialSpawnAt) return false;
    const total = this.scores[1].dragon + this.scores[2].dragon;
    if (type === 'Elder' && (gameTime < 1800 || total < 4)) {
      this.warn('elder-spawn-before-soul-or-calendar-rejected', { gameTime, total });
      return false;
    }
    if (this.dragon.lastKilledAt !== null && gameTime <= this.dragon.lastKilledAt + 1) return false;
    // Un spawn sin DragonType sí prueba presencia; el elemento puede quedar
    // desconocido sin impedir el rótulo VIVO ni inventar un icono elemental.
    this.dragon.presentConfirmed = true;
    if (type) {
      this.dragon.activeType = type;
      this.dragon.nextType = type;
      this.dragon.nextTypeSource = 'spawn-event';
    }
    this.dragon.waiting = false;
    this.dragon.confirmedAt = gameTime;
    return true;
  }

  refineLatestDragonType(team, dragonType) {
    const type = normalizeDragonType(dragonType);
    if (!validTeam(team) || !type) return false;
    const score = this.scores[team];
    // Solo se llama al reconciliar dos fuentes de la misma muerte reciente.
    // Corregir la última casilla, no una muerte anterior cuyo tipo falta.
    const index = score.dragonTypes.length - 1;
    if (index < 0) return false;
    score.dragonTypes[index] = type;
    const historical = this.historicalDragonKills[team][index];
    if (historical) historical.type = type;
    score.dragonType = type;
    if (this.dragon.waiting) this.dragon.lastKilledType = type;
    if (this.notices.dragon?.team === team) this.notices.dragon.dragonType = type;
    return true;
  }

  dragonCountAllowed(team, value, gameTime) {
    const maximum = maximumDragonKillsAt(gameTime);
    if (maximum === null) return true;
    const other = team === 1 ? 2 : 1;
    return value >= 0 && value + this.scores[other].dragon <= maximum;
  }

  recordDragonKill({ team, at, dragonType = null, id, source = 'event' }) {
    if (!validTeam(team)) return false;
    const when = validTime(at, this.previousGameTime ?? 0);
    const type = normalizeDragonType(dragonType) || this.dragon.activeType;
    // Reconciliar la misma muerte antes de validar una hipotética muerte nueva:
    // si no, la cota temporal rechaza el detalle y deja el icono equivocado.
    const duplicate = this.duplicateKill('dragon', team, when, source);
    if (duplicate) {
      this.refineLatestDragonType(team, dragonType);
      return false;
    }
    const total = this.scores[1].dragon + this.scores[2].dragon;
    const refiningHistory = source !== 'counter'
      && this.historicalDragonKills[team].some(entry => entry.observedAt === null);
    if (!refiningHistory && !this.dragonCountAllowed(team, this.scores[team].dragon + 1, when)) {
      this.warn('dragon-kill-outside-calendar-rejected', { team, at: when, dragonType: type });
      return false;
    }
    if (type === 'Elder' && (when < 1800 || total < 4)) {
      this.warn('elder-before-soul-or-calendar-rejected', { team, at: when, total });
      return false;
    }
    const key = this.eventKey(source, id ?? `${team}:${at}:${this.scores[team].dragon + 1}`);
    if (this.alreadySeen(key)) return false;
    if (source !== 'counter' && this.refineHistoricalDragonKill(team, when, dragonType, source)) {
      this.seen.add(key);
      return true;
    }
    const score = this.scores[team];
    const historicalType = score.dragonTypes[score.dragon];
    if (!type && historicalType) return false;
    this.rememberKill('dragon', team, when, source);
    score.dragon += 1;
    score.dragonTypes.push(type);
    score.dragonType = type || score.dragonType;
    this.dragon.lastKilledAt = when;
    this.dragon.lastKilledType = type;
    this.dragon.waiting = true;
    this.dragon.activeType = null;
    this.dragon.presentConfirmed = false;
    this.dragon.confirmedAt = null;

    const soulClaimed = this.scores[1].dragon >= 4 || this.scores[2].dragon >= 4;
    const elder = type === 'Elder' || soulClaimed;
    this.dragon.nextSpawnAt = when + (elder ? this.rules.dragon.elderRespawn : this.rules.dragon.respawn);
    this.dragon.nextType = elder ? 'Elder' : null;
    this.dragon.nextTypeSource = 'calendar';
    this.notices.dragon = {
      id: `dragon:${key}`,
      kind: 'dragon',
      dragonType: type,
      gameId: null,
      gameTime: when,
      team,
      source
    };
    if (type === 'Elder') this.openBuff(team, 'elder', when);
    return true;
  }

  reconcileDragonHistory(team, entries, gameTime) {
    if (!validTeam(team) || !Array.isArray(entries)) return false;
    const score = this.scores[team];
    if (entries.length !== score.dragon) {
      this.warn('dragon-history-count-mismatch', { team, counter: score.dragon, icons: entries.length });
      return false;
    }
    const total = this.scores[1].dragon + this.scores[2].dragon;
    const types = entries.map(entry => normalizeDragonType(entry?.type));
    // Un Elder ocupa una muerte posterior al alma. No se admite como sustituto
    // de Ocean ni de cualquier otro elemental en las cuatro primeras casillas.
    if (types.some((type, index) => type === 'Elder' && (index < 4 || finite(gameTime) !== null && gameTime < 1800 || total < 5))) {
      this.warn('dragon-history-elder-outside-calendar-rejected', { team, gameTime, total });
      return false;
    }
    for (let index = 0; index < types.length; index += 1) {
      const previous = score.dragonTypes[index];
      if (previous && types[index] && previous !== types[index]) {
        this.warn('dragon-history-type-conflict', { team, index, previous, received: types[index] });
        return false;
      }
    }
    let changed = false;
    for (let index = 0; index < types.length; index += 1) {
      const type = types[index];
      if (!type || score.dragonTypes[index]) continue;
      score.dragonTypes[index] = type;
      const historical = this.historicalDragonKills[team][index];
      if (historical && !historical.type) historical.type = type;
      changed = true;
    }
    const latest = score.dragonTypes[score.dragonTypes.length - 1] || null;
    if (latest) score.dragonType = latest;
    if (changed && latest && this.notices.dragon?.team === team
      && this.notices.dragon.gameTime === this.dragon.lastKilledAt) {
      this.notices.dragon.dragonType = latest;
      this.dragon.lastKilledType = latest;
    }
    return changed;
  }

  openBuff(team, kind, at) {
    const duration = this.rules.buffSeconds[kind];
    if (!validTeam(team) || !duration) return;
    this.buffWindows[team] = { kind, startAt: at, endsAt: at + duration, duration, source: 'objective-event' };
  }

  recordBaronKill({ team, at, id, source = 'event' }) {
    if (!validTeam(team)) return false;
    const key = this.eventKey(source, id ?? `${team}:${at}:${this.scores[team].baron + 1}`);
    if (this.alreadySeen(key)) return false;
    const when = validTime(at, this.previousGameTime ?? 0);
    if (this.duplicateKill('baron', team, when, source)) return false;
    this.rememberKill('baron', team, when, source);
    this.scores[team].baron += 1;
    this.baron.lastKilledAt = when;
    this.baron.nextSpawnAt = when + this.rules.baron.respawn;
    this.baron.waiting = true;
    this.notices.baron = {
      id: `baron:${key}`,
      kind: 'baron',
      gameId: null,
      gameTime: when,
      team,
      source
    };
    this.openBuff(team, 'baron', when);
    return true;
  }

  recordHeraldKill({ team, at, id, source = 'event' }) {
    if (!validTeam(team)) return false;
    const key = this.eventKey(source, id ?? `${team}:${at}:${this.scores[team].riftHerald + 1}`);
    if (this.alreadySeen(key)) return false;
    const when = validTime(at, this.previousGameTime ?? 0);
    if (this.duplicateKill('riftHerald', team, when, source)) return false;
    this.rememberKill('riftHerald', team, when, source);
    this.scores[team].riftHerald += 1;
    this.herald.ended = true;
    this.herald.endedAt = when;
    this.herald.endedReason = 'killed';
    this.notices.herald = {
      id: `herald:${key}`,
      kind: 'riftHerald',
      gameId: null,
      gameTime: when,
      team,
      source
    };
    return true;
  }

  recordGrubUnit({ team, at, id, source = 'counter' }) {
    if (!validTeam(team) || this.grubs.ended || this.scores[1].grubs + this.scores[2].grubs >= 3) return false;
    const key = this.eventKey(source, id ?? `${team}:${this.scores[team].grubs + 1}`);
    if (this.alreadySeen(key)) return false;
    const when = validTime(at, this.previousGameTime ?? 0);
    this.scores[team].grubs += 1;
    if (this.scores[team].grubs >= 2 && this.grubs.objectiveSecuredBy === null) {
      this.grubs.objectiveSecuredBy = team;
    }
    const defeated = this.scores[1].grubs + this.scores[2].grubs;
    if (defeated === 3) this.finishGrubsByKills(when, source);
    return true;
  }

  finishGrubsByKills(at, source) {
    if (this.grubs.ended) return;
    this.grubs.ended = true;
    this.grubs.endedAt = at;
    this.grubs.endedReason = 'killed';
    this.grubs.presentConfirmed = false;
    this.grubs.expired = 0;
    const winner = this.grubs.objectiveSecuredBy;
    this.notices.grubs = {
      id: `grubs:${source}:${String(at)}:${this.scores[1].grubs}-${this.scores[2].grubs}`,
      kind: 'grubs',
      gameId: null,
      gameTime: at,
      team: winner,
      announcedBy: this.grubs.announcedBy,
      defeated: 3,
      source
    };
  }

  recordGrubAnnouncement({ team, at, id, source = 'announcement' }) {
    if (!validTeam(team) || this.grubs.announcedBy !== null) return false;
    const key = this.eventKey(source, id ?? `grubs:${team}:${at}`);
    if (this.alreadySeen(key)) return false;
    this.grubs.announcedBy = team;
    const defeated = this.scores[1].grubs + this.scores[2].grubs;
    const when = validTime(at, this.previousGameTime ?? 0);

    // El mensaje solo prueba la TERCERA muerte. Si ya conocemos las dos
    // anteriores, atribuye una sola unidad al ejecutor anunciado; nunca +3.
    if (defeated === 2 && this.scores[team].grubs < 3 && !this.grubs.ended) {
      this.recordGrubUnit({ team, at: when, id: `${key}:tercera`, source: 'announcement-unit' });
    } else if (defeated === 3) {
      this.finishGrubsByKills(when, source);
    } else {
      // Faltan muertes anteriores por conocer: no se rellenan retroactivamente.
      this.warn('grubs-announcement-with-incomplete-history', { team, defeated, at: when });
      this.grubs.ended = true;
      this.grubs.endedAt = when;
      this.grubs.endedReason = 'killed-incomplete-history';
    }
    if (this.notices.grubs) this.notices.grubs.announcedBy = team;
    return true;
  }

  adoptCounterHistory(kind, team, value, gameTime) {
    const score = this.scores[team];
    const current = score[kind];
    const missing = value - current;
    if (missing <= 0) return false;
    const initialSpawn = kind === 'dragon' ? this.rules.dragon.initialSpawnAt
      : kind === 'grubs' ? this.rules.grubs.initialSpawnAt
        : kind === 'riftHerald' ? this.rules.riftHerald.initialSpawnAt
          : kind === 'baron' ? this.rules.baron.initialSpawnAt : 0;
    if (finite(gameTime) !== null && gameTime + 0.05 < initialSpawn) {
      this.warn('counter-before-initial-spawn-ignored', { kind, team, value, gameTime });
      return false;
    }

    // El contador prueba cuántos murieron, no cuándo. Se adopta el marcador
    // histórico sin crear aviso, buff ni reaparición con la hora de lectura.
    if (kind === 'dragon') {
      score.dragon = value;
      for (let index = 0; index < missing; index += 1) {
        score.dragonTypes.push(null);
        this.historicalDragonKills[team].push({ type: null, observedAt: null });
      }
      this.dragon.waiting = false;
      this.dragon.nextSpawnAt = this.rules.dragon.initialSpawnAt;
      this.dragon.activeType = null;
      this.dragon.presentConfirmed = false;
      this.dragon.confirmedAt = null;
      this.dragon.nextType = this.scores[1].dragon >= 4 || this.scores[2].dragon >= 4 ? 'Elder' : null;
      this.dragon.nextTypeSource = 'calendar';
    } else if (kind === 'baron') {
      score.baron = value;
      this.baron.waiting = false;
      this.baron.nextSpawnAt = this.rules.baron.initialSpawnAt;
    } else if (kind === 'riftHerald') {
      score.riftHerald = value;
      this.herald.ended = value > 0 || this.herald.ended;
      if (value > 0) {
        this.herald.endedAt = null;
        this.herald.endedReason = 'killed-history';
      }
    } else if (kind === 'grubs') {
      score.grubs = value;
      if (value >= 2 && this.grubs.objectiveSecuredBy === null) this.grubs.objectiveSecuredBy = team;
      const defeated = this.scores[1].grubs + this.scores[2].grubs;
      if (defeated >= 3) {
        this.grubs.ended = true;
        this.grubs.endedAt = null;
        this.grubs.endedReason = 'killed-history';
        this.grubs.presentConfirmed = false;
        this.grubs.expired = 0;
      }
    }
    this.warn('counter-history-adopted-without-times', { kind, team, previous: current, value });
    return true;
  }

  reconcileGrubCounterPair(blueValue, redValue, gameTime) {
    if (![blueValue, redValue].every(value => Number.isInteger(value) && value >= 0 && value <= 3)) return false;
    if (blueValue + redValue > 3) return false;
    if (finite(gameTime) !== null && gameTime + 0.05 < this.rules.grubs.initialSpawnAt
      && blueValue + redValue > 0) return false;
    const observedPairBefore = this.counterBaselines.has('grubs:1') && this.counterBaselines.has('grubs:2');
    this.counterBaselines.set('grubs:1', blueValue);
    this.counterBaselines.set('grubs:2', redValue);
    const previous = { blue: this.scores[1].grubs, red: this.scores[2].grubs };
    const previousNoticeTeam = this.notices.grubs?.team ?? null;
    if (previous.blue === blueValue && previous.red === redValue) return false;

    // El servicio nativo ya exigió dos fotogramas. Las dos cifras juntas son
    // una fotografía del marcador y pueden corregir la atribución de eventos;
    // una cifra aislada nunca puede trasladar una unidad al otro equipo.
    this.scores[1].grubs = blueValue;
    this.scores[2].grubs = redValue;
    const defeated = blueValue + redValue;
    const previousDefeated = previous.blue + previous.red;
    this.grubs.objectiveSecuredBy = blueValue >= 2 ? 1 : redValue >= 2 ? 2 : null;
    if (defeated >= 3) {
      if (!this.grubs.ended && observedPairBefore && defeated > previousDefeated && finite(gameTime) !== null) {
        // Un aumento entre dos pares ya observados conserva el aviso actual;
        // la primera lectura tardía sigue siendo historial sin hora inventada.
        this.finishGrubsByKills(gameTime, 'native-counter-pair');
      } else {
        if (!this.grubs.ended) {
          this.grubs.endedAt = null;
          this.grubs.endedReason = 'killed-history';
        }
        this.grubs.ended = true;
        this.grubs.presentConfirmed = false;
        this.grubs.expired = 0;
      }
    } else if (this.grubs.endedReason !== 'expired') {
      this.grubs.ended = false;
      this.grubs.endedAt = null;
      this.grubs.endedReason = null;
      this.notices.grubs = null;
    }
    if (this.notices.grubs) {
      this.notices.grubs.team = this.grubs.objectiveSecuredBy;
      if (previousNoticeTeam !== null && previousNoticeTeam !== this.grubs.objectiveSecuredBy) {
        // El aviso previo tenía el equipo equivocado: un id nuevo permite
        // mostrar una sola corrección en vez de dejar visible el distintivo mal.
        this.notices.grubs.id = `${this.notices.grubs.id}:native-pair-${blueValue}-${redValue}`;
      }
    }
    this.warn('grub-counter-pair-corrected', {
      previous, received: { blue: blueValue, red: redValue }, gameTime,
      source: 'native-counter-pair'
    });
    return true;
  }

  reconcileCounter(kind, team, rawValue, gameTime, { initialHistory = true } = {}) {
    if (!validTeam(team) || !Number.isInteger(rawValue)) return false;
    const value = rawValue;
    const current = this.scores[team]?.[kind];
    const maximum = kind === 'grubs' ? 3 : kind === 'riftHerald' ? 1 : 99;
    if (!Number.isInteger(current) || value < 0 || value > maximum) return false;
    if (kind === 'dragon' && !this.dragonCountAllowed(team, value, gameTime)) {
      this.warn('dragon-counter-outside-calendar-rejected', {
        team, value, gameTime, blue: this.scores[1].dragon, red: this.scores[2].dragon
      });
      return false;
    }
    const baselineKey = `${kind}:${team}`;
    const firstRead = initialHistory && !this.counterBaselines.has(baselineKey);
    this.counterBaselines.set(baselineKey, value);
    if (firstRead) {
      if (kind === 'grubs' && this.eventsAttached && value > current) {
        // Aunque la primera lectura del HUD llegue tarde, un aumento observado
        // mientras Live Client está activo sí acredita una transición actual.
        this.warn('grubs-live-counter-recovered-with-current-notice', { team, current, value, gameTime });
      } else {
        return this.adoptCounterHistory(kind, team, value, gameTime);
      }
    }
    if (value < current) {
      this.warn('counter-decrease-ignored', { kind, team, current, value });
      return false;
    }
    let changed = false;
    while (this.scores[team][kind] < value) {
      const before = this.scores[team][kind];
      const next = before + 1;
      const input = { team, at: gameTime, id: `${kind}:${team}:${next}`, source: 'counter' };
      let accepted = false;
      if (kind === 'grubs') accepted = this.recordGrubUnit(input);
      else if (kind === 'dragon') accepted = this.recordDragonKill(input);
      else if (kind === 'baron') accepted = this.recordBaronKill(input);
      else if (kind === 'riftHerald') accepted = this.recordHeraldKill(input);
      changed = accepted || changed;
      if (this.scores[team][kind] === before) {
        this.warn('counter-reconciliation-stopped', { kind, team, before, value });
        break;
      }
    }
    return changed;
  }

  applyAnnouncement(announcement, gameTime) {
    if (!announcement || !validTeam(announcement.team)) return false;
    const at = finite(announcement.gameTime) !== null ? announcement.gameTime : gameTime;
    // El mismo texto puede anunciar otra muerte más adelante. La ventana
    // estabiliza fotogramas repetidos sin prohibir para siempre ese anuncio.
    const bucket = finite(at) !== null ? Math.floor(at / 15) : 'sin-tiempo';
    const input = {
      team: announcement.team,
      at,
      id: announcement.id ?? `${announcement.kind}:${announcement.team}:${announcement.rawText || ''}:${bucket}`,
      source: 'announcement',
      dragonType: announcement.dragonType || null
    };
    if (announcement.kind === 'dragon') return this.recordDragonKill(input);
    if (announcement.kind === 'baron') return this.recordBaronKill(input);
    if (announcement.kind === 'riftHerald') return this.recordHeraldKill(input);
    if (announcement.kind === 'grubs') return this.recordGrubAnnouncement(input);
    return false;
  }

  remaining(spawnAt, gameTime) {
    return finite(spawnAt) !== null && finite(gameTime) !== null ? Math.max(0, spawnAt - gameTime) : null;
  }

  snapshot(gameTime) {
    this.updateTime(gameTime);
    const now = this.paused ? this.previousGameTime : finite(gameTime);
    const camps = [];
    const addCamp = (kind, spawnAt, extra = {}) => {
      if (now === null || finite(spawnAt) === null || spawnAt > now + 0.05) {
        camps.push({
          id: `schedule-${kind}`,
          name: kind,
          kind,
          position: null,
          spawnAt,
          remaining: this.remaining(spawnAt, now),
          timerVisible: true,
          scheduled: true,
          ...extra
        });
      }
    };

    if (this.dragon.waiting || (now !== null && now < this.rules.dragon.initialSpawnAt)) {
      addCamp('dragon', this.dragon.nextSpawnAt, { tracked: this.dragon.lastKilledAt !== null });
    }
    if (now !== null && now < this.rules.grubs.initialSpawnAt && !this.grubs.ended) {
      addCamp('grubs', this.rules.grubs.initialSpawnAt);
    }
    if (now !== null && now < this.rules.riftHerald.initialSpawnAt) {
      addCamp('riftHerald', this.rules.riftHerald.initialSpawnAt);
    }
    if (this.baron.waiting || (now !== null && now < this.rules.baron.initialSpawnAt)) {
      addCamp('baron', this.baron.nextSpawnAt, { tracked: this.baron.lastKilledAt !== null });
    }

    // El calendario solo conoce apariciones posibles. En espectador Live Client
    // puede omitir por completo los eventos neutrales: llegar al minuto de
    // aparición NO demuestra que el monstruo siga vivo. null = desconocido;
    // false = todavía no aparece o ya terminó por evidencia/calendario válido.
    const scheduled = {
      dragon: now !== null && now >= this.dragon.nextSpawnAt && !this.dragon.waiting,
      grubs: now !== null && now >= this.rules.grubs.initialSpawnAt && now < this.rules.riftHerald.initialSpawnAt && !this.grubs.ended,
      riftHerald: now !== null && now >= this.rules.riftHerald.initialSpawnAt && now < this.rules.baron.initialSpawnAt && !this.herald.ended,
      baron: now !== null && now >= this.baron.nextSpawnAt && !this.baron.waiting,
      atakhan: false
    };
    const active = Object.fromEntries(Object.entries(scheduled)
      .map(([kind, value]) => [kind, value ? null : false]));
    // Una aparición con tipo confirmado sigue viva hasta que una muerte o un
    // contador válido la cierre; no caduca artificialmente a los ocho segundos.
    if (scheduled.dragon && this.dragon.presentConfirmed && !this.dragon.waiting) active.dragon = true;
    if (this.grubs.presentConfirmed && !this.grubs.ended) active.grubs = true;
    const unknown = Object.fromEntries(Object.entries(active)
      .map(([kind, value]) => [kind, value === null]));

    const buffs = { 1: null, 2: null };
    for (const team of [1, 2]) {
      const buff = this.buffWindows[team];
      if (!buff || now === null) continue;
      const remaining = buff.endsAt - now;
      if (remaining > 0) buffs[team] = { ...buff, remaining };
    }

    return {
      upcomingDragonType: this.dragon.nextType,
      upcomingDragonTypeSource: this.dragon.nextTypeSource,
      lastKilledDragonType: this.dragon.lastKilledType,
      dragonType: active.dragon === null || active.dragon === true ? this.dragon.activeType : null,
      active,
      unknown,
      camps,
      buffs,
      scores: clone(this.scores),
      notices: clone(this.notices),
      grubState: {
        blue: this.scores[1].grubs,
        red: this.scores[2].grubs,
        defeated: this.scores[1].grubs + this.scores[2].grubs,
        expired: this.grubs.expired,
        campEnded: this.grubs.ended,
        endedReason: this.grubs.endedReason,
        endedAt: this.grubs.endedAt,
        announcedBy: this.grubs.announcedBy,
        objectiveSecuredBy: this.grubs.objectiveSecuredBy,
        combatKnown: this.grubs.combatKnown
      },
      heraldState: clone(this.herald),
      warnings: clone(this.warnings)
    };
  }
}

module.exports = { ObjectiveTracker, SR_RULES, emptyScores, maximumDragonKillsAt };

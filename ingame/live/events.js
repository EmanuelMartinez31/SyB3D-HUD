'use strict';

const { finite, text, teamNumber, normalizeName } = require('./normalize');

function eventName(value) {
  return text(value).normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-zA-Z0-9]/g, '').toLowerCase();
}

function firstText(object, keys) {
  for (const key of keys) if (text(object?.[key])) return text(object[key]);
  return '';
}

function eventTime(event, fallback) {
  for (const key of ['EventTime', 'GameTime', 'eventTime', 'gameTime', 'Timestamp']) {
    if (finite(event?.[key]) !== null) return event[key];
  }
  return fallback;
}

function structureTeam(value) {
  const raw = text(value);
  const explicit = teamNumber(raw);
  if (explicit) return explicit;
  if (/Turret_TOrder|Barracks_TOrder|_T1_/i.test(raw)) return 1;
  if (/Turret_TChaos|Barracks_TChaos|_T2_/i.test(raw)) return 2;
  return null;
}

class LiveEventTracker {
  constructor() {
    this.reset();
  }

  reset() {
    this.previousGameTime = null;
    this.seen = new Set();
    this.killFeed = { asesinatos: [], cadena: null };
    this.towersLost = { 1: 0, 2: 0 };
    this.inhibitorsLost = { 1: 0, 2: 0 };
    this.hasStructureHistory = false;
    this.counts = {};
    this.ended = false;
    this.endEvent = null;
    this.aces = [];
    this.surrender = null;
    this.lastObjective = null;
    this.sequence = 0;
    this.warnings = [];
  }

  resolver(players) {
    const exact = new Map();
    for (const player of players || []) {
      for (const candidate of [
        player.riotId, player.summonerName, player.player, player.riotIdGameName,
        player.championName, player.champion, player.championForm, player.championFormId
      ]) {
        const key = normalizeName(candidate);
        if (key && !exact.has(key)) exact.set(key, player);
      }
    }
    return name => exact.get(normalizeName(name)) || null;
  }

  keyFor(event, index) {
    const id = Number.isInteger(event?.EventID) ? event.EventID : Number.isInteger(event?.eventId) ? event.eventId : null;
    const name = firstText(event, ['EventName', 'eventName', 'name']) || `indice-${index}`;
    // Hay ejemplos oficiales con EventID=0 incluso en eventos del mismo tipo.
    // El contenido distingue esos ejemplos; una repetición del mismo evento
    // en la siguiente consulta conserva exactamente la misma clave.
    const discriminator = [
      name,
      event?.EventTime ?? event?.GameTime ?? '',
      firstText(event, ['KillerName', 'Killer']),
      firstText(event, ['VictimName', 'Victim']),
      firstText(event, ['DragonType', 'TurretKilled', 'InhibKilled'])
    ].join(':');
    return id === null ? `sin-id:${discriminator}:${JSON.stringify(event)}` : `${id}:${discriminator}`;
  }

  warn(code, event) {
    this.warnings.push({ code, event });
    if (this.warnings.length > 30) this.warnings.shift();
  }

  noteObjective(name, team, at, accepted) {
    this.lastObjective = { name, team, gameTime: at, accepted: Boolean(accepted), source: 'live-client' };
  }

  process(events, { players, gameTime, objectives }) {
    if (finite(gameTime) !== null && this.previousGameTime !== null && gameTime + 5 < this.previousGameTime) this.reset();
    if (finite(gameTime) !== null) this.previousGameTime = gameTime;
    const resolve = this.resolver(players);
    const list = Array.isArray(events) ? events : [];
    const ordered = list.map((event, index) => ({ event, index })).sort((a, b) => {
      const ida = Number.isInteger(a.event?.EventID) ? a.event.EventID : a.index;
      const idb = Number.isInteger(b.event?.EventID) ? b.event.EventID : b.index;
      return ida - idb || eventTime(a.event, 0) - eventTime(b.event, 0);
    });

    for (const { event, index } of ordered) {
      if (!event || typeof event !== 'object') continue;
      const key = this.keyFor(event, index);
      if (this.seen.has(key)) continue;
      this.seen.add(key);
      const name = eventName(firstText(event, ['EventName', 'eventName', 'Event', 'Type']));
      const at = eventTime(event, gameTime ?? 0);
      this.counts[name || 'desconocido'] = (this.counts[name || 'desconocido'] || 0) + 1;

      if (name === 'ace' || name === 'exterminio') {
        const aceTeam = teamNumber(firstText(event, ['AcingTeam', 'Team', 'Equipo']));
        const acer = resolve(firstText(event, ['Acer', 'KillerName', 'Killer']));
        this.aces.push({ id: key, gameTime: at, team: aceTeam, acer: acer ? this.summary(acer) : null });
        if (this.aces.length > 4) this.aces.shift();
        if (!aceTeam) this.warn('ace-without-team', event);
        continue;
      }
      if (name === 'surrender' || name === 'rendicion' || name === 'rendicionaceptada') {
        const surrenderTeam = teamNumber(firstText(event, ['Other', 'Team', 'SurrenderTeam', 'Equipo']));
        this.surrender = { id: key, gameTime: at, team: surrenderTeam };
        if (!surrenderTeam) this.warn('surrender-without-team', event);
        continue;
      }

      if (name === 'gamestart' || name === 'iniciodeljuego' || name === 'minionsspawning') {
        this.hasStructureHistory = true;
        continue;
      }
      if (name === 'gameend' || name === 'findeljuego' || name === 'endofgame') {
        this.ended = true;
        this.endEvent = { id: key, gameTime: at, raw: event };
        continue;
      }
      if (name === 'turretkilled' || name === 'torretedestruida') {
        const team = structureTeam(firstText(event, ['TurretKilled', 'Turret', 'StructureName', 'VictimName']));
        if (team) {
          this.towersLost[team] += 1;
          this.hasStructureHistory = true;
        } else this.warn('turret-without-team', event);
        continue;
      }
      if (name === 'inhibkilled' || name === 'inhibitorkilled' || name === 'inhibidordestruido') {
        const team = structureTeam(firstText(event, ['InhibKilled', 'Inhibitor', 'StructureName', 'VictimName']));
        if (team) {
          this.inhibitorsLost[team] += 1;
          this.hasStructureHistory = true;
        } else this.warn('inhibitor-without-team', event);
        continue;
      }

      const killerName = firstText(event, ['KillerName', 'Killer', 'AssassinName', 'SourceName', 'Acer', 'Matador']);
      const killer = resolve(killerName);
      const team = killer?.team ?? teamNumber(firstText(event, ['KillerTeam', 'Team', 'AcingTeam', 'Equipo']));

      if (['dragonspawn', 'dragonspawned', 'dragonaparecido'].includes(name)) {
        const type = firstText(event, ['DragonType', 'Dragon', 'TipoDragon']);
        const accepted = objectives.observeDragonSpawn(type, at);
        this.noteObjective('DragonSpawn', team, at, accepted);
        continue;
      }
      if (['hordespawn', 'hordespawned', 'voidgrubspawn', 'voidgrubspawned', 'grubspawn', 'vacuolarvasaparecieron'].includes(name)) {
        const accepted = objectives.observeGrubSpawn(at);
        this.noteObjective('HordeSpawn', team, at, accepted);
        continue;
      }
      if (['dragonspawnannouncement', 'dragonspawnannounced', 'nextdragon', 'anunciodragon'].includes(name)) {
        const type = firstText(event, ['DragonType', 'Dragon', 'TipoDragon']);
        const accepted = objectives.observeDragonTerrain(type, at);
        this.noteObjective('DragonSpawnAnnouncement', team, at, accepted);
        continue;
      }
      if (name === 'dragonkill' || name === 'dragonkilled' || name === 'dragonasesinado') {
        const accepted = objectives.recordDragonKill({
          team,
          at,
          dragonType: firstText(event, ['DragonType', 'Dragon', 'TipoDragon']),
          id: `live:${key}`,
          source: 'live-client'
        });
        this.noteObjective('DragonKill', team, at, accepted);
        if (!team) this.warn('dragon-without-team', event);
        continue;
      }
      if (name === 'baronkill' || name === 'baronkilled' || name === 'baronasesinado') {
        const accepted = objectives.recordBaronKill({ team, at, id: `live:${key}`, source: 'live-client' });
        this.noteObjective('BaronKill', team, at, accepted);
        if (!team) this.warn('baron-without-team', event);
        continue;
      }
      if (name === 'heraldkill' || name === 'heraldkilled' || name === 'heraldoasesinado') {
        const accepted = objectives.recordHeraldKill({ team, at, id: `live:${key}`, source: 'live-client' });
        this.noteObjective('HeraldKill', team, at, accepted);
        if (!team) this.warn('herald-without-team', event);
        continue;
      }
      if (['voidgrubkill', 'voidgrubkilled', 'grubkill', 'grubkilled', 'hordekill', 'hordekilled', 'voidgrubskill', 'voidgrubskilled', 'vacuolarvaskill'].includes(name)) {
        // HordeKill aparece una vez por cada Vacularva en el feed real. No es
        // el anuncio del campamento completo: tres eventos pueden repartirse
        // 2-1 y el objetivo se adjudica al llegar a dos, no al cerrar el tercero.
        const accepted = objectives.recordGrubUnit({ team, at, id: `live:${key}`, source: 'live-client-unit' });
        this.noteObjective('HordeKill', team, at, accepted);
        if (!team) this.warn('grub-without-team', event);
        continue;
      }

      if (name === 'championkill' || name === 'championkilled' || name === 'asesinato' || name === 'asesinatodecampeon') {
        const victimName = firstText(event, ['VictimName', 'Victim', 'VictimChampionName', 'TargetName', 'DeadPlayerName', 'Victima']);
        const victim = resolve(victimName);
        if (killer && victim && killer !== victim) this.addChampionKill(killer, victim, at, key);
        else this.warn('champion-kill-unresolved', event);
        continue;
      }
      if (name === 'multikill' || name === 'multiplekill' || name === 'multiasesinato') {
        const level = Number(event?.KillStreak ?? event?.killStreak ?? event?.MultiKill);
        if (killer && Number.isInteger(level) && level >= 2) this.setMultikill(killer, level, at, key);
      }
    }
    return this;
  }

  summary(player) {
    return {
      id: player.id,
      team: player.team,
      champion: player.champion ?? null,
      player: player.player ?? null
    };
  }

  addChampionKill(killer, victim, at, key) {
    this.sequence += 1;
    const id = `live-kill:${key}`;
    this.killFeed.asesinatos.push({
      id,
      gameTime: at,
      killer: this.summary(killer),
      victim: { tipo: 'campeon', ...this.summary(victim) }
    });
    if (this.killFeed.asesinatos.length > 8) this.killFeed.asesinatos.shift();

    let level = 1;
    const chain = this.killFeed.cadena;
    if (chain && chain.killerId === killer.id && at >= chain.lastTime) {
      const margin = chain.nivel >= 4 ? 30 : 10;
      if (chain.nivel < 5 && at - chain.lastTime <= margin) level = chain.nivel + 1;
    }
    this.killFeed.cadena = {
      id: `${id}:${level}`,
      killerId: killer.id,
      nivel: level,
      gameTime: at,
      lastTime: at,
      killer: this.summary(killer)
    };
  }

  setMultikill(killer, level, at, key) {
    this.killFeed.cadena = {
      id: `live-multikill:${key}:${level}`,
      killerId: killer.id,
      nivel: level,
      gameTime: at,
      lastTime: at,
      killer: this.summary(killer)
    };
  }

  snapshot() {
    return {
      killFeed: this.killFeed,
      towersLost: { ...this.towersLost },
      inhibitorsLost: { ...this.inhibitorsLost },
      hasStructureHistory: this.hasStructureHistory,
      eventCounts: { ...this.counts },
      ended: this.ended,
      endEvent: { ...this.endEvent, name: this.endEvent ? firstText(this.endEvent.raw, ['EventName', 'eventName', 'name']) : null },
      aces: this.aces.slice(),
      surrender: this.surrender,
      lastObjective: this.lastObjective,
      warnings: this.warnings.slice()
    };
  }
}

module.exports = { LiveEventTracker, eventName, eventTime, structureTeam };

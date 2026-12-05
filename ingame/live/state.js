'use strict';

const { ObjectiveTracker } = require('./objectives');
const { LiveEventTracker } = require('./events');
const {
  finite,
  text,
  teamNumber,
  sideForTeam,
  championIdentifier,
  normalizeRole,
  normalizeName,
  sumKnown,
  clone
} = require('./normalize');
const {
  parseGoldCell,
  parseCs,
  parseCounter,
  parseKda,
  parseTeamGold,
  parseAnnouncement
} = require('../vision/parsers');

function stripTag(value) {
  return text(value).replace(/#.*$/, '').trim() || null;
}

const SUMMONER_SPELL_ALIASES = new Map(Object.entries({
  destello: 'SummonerFlash', flash: 'SummonerFlash',
  hexdestello: 'SummonerFlash', hexflash: 'SummonerFlash',
  ignicion: 'SummonerDot', ignite: 'SummonerDot',
  castigo: 'SummonerSmite', smite: 'SummonerSmite',
  castigoprimitivo: 'SummonerSmite', primalsmite: 'SummonerSmite',
  teletransporte: 'SummonerTeleport', teletransportacion: 'SummonerTeleport', teleport: 'SummonerTeleport',
  summonerteleportnew: 'SummonerTeleport', summonerunleashedteleport: 'SummonerTeleport',
  curar: 'SummonerHeal', curacion: 'SummonerHeal', heal: 'SummonerHeal',
  barrera: 'SummonerBarrier', barrier: 'SummonerBarrier',
  extenuar: 'SummonerExhaust', extenuacion: 'SummonerExhaust', exhaust: 'SummonerExhaust',
  purificar: 'SummonerBoost', limpiar: 'SummonerBoost', cleanse: 'SummonerBoost',
  fantasmal: 'SummonerHaste', ghost: 'SummonerHaste',
  claridad: 'SummonerMana', clarity: 'SummonerMana',
  marca: 'SummonerSnowball', snowball: 'SummonerSnowball'
}));

function summonerSpellDetails(value) {
  const displayName = text(value?.displayName);
  const raw = `${text(value?.rawDisplayName)} ${text(value?.rawDescription)}`;
  // El grupo ya incluye «Summoner»: rawDisplayName publica, por ejemplo,
  // SummonerSpell_SummonerFlash_DisplayName. Anteponer otro «Summoner»
  // producía SummonerSummonerFlash y los veinte huecos vacíos de la prueba.
  // Los guiones bajos de Teleport_New y las variantes también forman parte
  // del identificador; no se recortan ni se inventa que existan en Data Dragon.
  const match = /SummonerSpell_([A-Za-z0-9_]+?)_(?:DisplayName|Description)\b/i.exec(raw);
  if (match) {
    const rawName = /^Summoner/i.test(match[1]) ? match[1] : `Summoner${match[1]}`;
    return { name: rawName, rawName };
  }
  const key = normalizeName(displayName);
  const name = SUMMONER_SPELL_ALIASES.get(key) || displayName || null;
  return name ? { name, rawName: null } : { name: null, rawName: null };
}

function projectedPoint(value) {
  if (typeof value !== 'string' && !Array.isArray(value) && (!value || typeof value !== 'object')) return null;
  const parts = typeof value === 'string'
    ? value.split(',')
    : Array.isArray(value) ? value : [value.x, value.y];
  if (parts.length !== 2) return null;
  const x = Number(parts[0]);
  const y = Number(parts[1]);
  // El centinela de fuera de pantalla es ~3.4e38. Tampoco se aceptan
  // negativos ni coordenadas fuera de un margen de pantalla razonable.
  if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || y < 0 || x > 32768 || y > 32768) return null;
  return { x, y };
}

function projectedPosition(entry) {
  const bottom = projectedPoint(entry?.screenPositionBottom);
  const center = projectedPoint(entry?.screenPositionCenter);
  if (!bottom && !center) return null;
  return { bottom, center, source: 'live-client', coordinateSpace: 'client-pixels' };
}

function playerIdentityKey(entry, index) {
  const explicit = text(entry?.riotId) || text(entry?.summonerName);
  const riotId = explicit || [text(entry?.riotIdGameName), text(entry?.riotIdTagLine)]
    .filter(Boolean).join('#');
  if (riotId) return `riot:${riotId.toLowerCase()}`;
  const team = teamNumber(entry?.team) || 0;
  const position = normalizeRole(entry?.position);
  return position ? `slot:${team}:${position}` : `slot:${team}:indice:${index}`;
}

function skinChampionIdentifier(entry) {
  const raw = text(entry?.rawSkinName);
  const match = /^game_character_(?:skin_)?displayname_([A-Za-z0-9]+?)(?:_\d+)?$/i.exec(raw);
  return match?.[1] || null;
}

function livePlayer(entry, index) {
  const team = teamNumber(entry?.team);
  const riotId = text(entry?.riotId) || text(entry?.summonerName) || null;
  const identityKey = playerIdentityKey(entry, index);
  const champion = championIdentifier(entry);
  const scores = entry?.scores || {};
  const dead = typeof entry?.isDead === 'boolean' ? entry.isDead : null;
  const spell = value => {
    const details = summonerSpellDetails(value);
    return details.name ? {
      name: details.name,
      baseName: details.name,
      rawName: details.rawName,
      displayName: text(value?.displayName) || null,
      icon: null,
      level: null,
      readyAt: null,
      remaining: null,
      maxCooldown: null,
      cooldownKnown: false,
      onCooldown: false,
      nativeIcon: null
    } : null;
  };
  const runes = [
    entry?.runes?.keystone?.id,
    entry?.runes?.primaryRuneTree?.id,
    entry?.runes?.secondaryRuneTree?.id
  ].filter(value => Number.isInteger(value));

  return {
    id: riotId || identityKey,
    identityKey,
    riotId,
    summonerName: text(entry?.summonerName) || null,
    riotIdGameName: text(entry?.riotIdGameName) || stripTag(riotId),
    championName: text(entry?.championName) || null,
    championForm: null,
    championFormId: null,
    team,
    side: sideForTeam(team),
    index,
    role: normalizeRole(entry?.position),
    quest: null,
    champion,
    player: stripTag(riotId) || text(entry?.championName) || champion,
    nameFrom: riotId ? 'cliente' : 'ninguno',
    skin: finite(entry?.skinID),
    // position es la línea (TOP/JUNGLE...), nunca una coordenada del mundo.
    position: null,
    // Estas sí son coordenadas proyectadas por el juego. Solo se utilizan en
    // la vista cenital y cuando caben en la imagen; no sustituyen position.x/z.
    screenPosition: projectedPosition(entry),
    level: finite(entry?.level),
    experience: null,
    kda: {
      kills: finite(scores.kills),
      deaths: finite(scores.deaths),
      assists: finite(scores.assists)
    },
    // En espectador Live Client puede redondear CS a decenas. Se conserva el
    // dato como aproximado, nunca como el valor exacto que mostraria TAB.
    cs: {
      total: finite(scores.creepScore),
      lane: null,
      neutral: null,
      exact: finite(scores.creepScore) === null ? null : false,
      source: 'live-client'
    },
    gold: { current: null, total: null, givenOnDeath: null },
    stats: {},
    health: { current: null, max: null },
    resource: { current: null, max: null, type: null },
    alive: dead === null ? null : !dead,
    respawnIn: dead === true ? finite(entry?.respawnTimer) : null,
    zombie: null,
    recalling: null,
    targetable: null,
    respawnTime: finite(entry?.respawnTimer),
    visionScore: finite(scores.wardScore),
    buffs: [],
    items: (Array.isArray(entry?.items) ? entry.items : []).map(item => ({
      id: finite(item?.itemID),
      slot: finite(item?.slot),
      count: finite(item?.count),
      stacks: null,
      charges: null,
      combineCost: null
    })),
    runes,
    spells: {
      q: null,
      w: null,
      e: null,
      r: null,
      d: spell(entry?.summonerSpells?.summonerSpellOne),
      f: spell(entry?.summonerSpells?.summonerSpellTwo)
    },
    provenance: {
      roster: 'live-client',
      cs: 'live-client',
      gold: null
    }
  };
}

function counterValue(value) {
  if (Number.isInteger(value)) return value;
  if (typeof value === 'string') return parseCounter(value);
  if (value && Number.isInteger(value.value)) return value.value;
  return null;
}

class LiveStateBuilder {
  constructor() {
    this.objectives = new ObjectiveTracker();
    this.events = new LiveEventTracker();
    this.previousGameTime = null;
    this.sessionCounter = 1;
    this.observationId = 'observacion-live-1';
    this.rosterSignature = '';
    this.goldHistory = new Map();
    this.duoCsHistory = new Map();
    this.championIdentities = new Map();
    this.spellVisionHistory = new Map();
    this.objectiveBuffCarriers = new Map();
    this.visionTowersDestroyed = { 1: null, 2: null };
    this.visionPitCounters = { 1: null, 2: null };
    this.teamGoldDisplay = { 1: null, 2: null };
    this.teamGoldReference = { 1: null, 2: null };
    this.visionWarnings = [];
    this.lastVision = null;
  }

  reset() {
    this.objectives.reset();
    this.events.reset();
    this.sessionCounter = (this.sessionCounter || 0) + 1;
    this.observationId = `observacion-live-${this.sessionCounter}`;
    this.previousGameTime = null;
    this.goldHistory.clear();
    this.duoCsHistory.clear();
    this.championIdentities.clear();
    this.spellVisionHistory.clear();
    this.objectiveBuffCarriers.clear();
    this.visionTowersDestroyed = { 1: null, 2: null };
    this.visionPitCounters = { 1: null, 2: null };
    this.teamGoldDisplay = { 1: null, 2: null };
    this.teamGoldReference = { 1: null, 2: null };
    this.visionWarnings = [];
    this.lastVision = null;
  }

  resolvePlayerIdentities(players, entries) {
    for (let index = 0; index < players.length; index += 1) {
      const player = players[index];
      const entry = entries[index] || {};
      const key = player.identityKey || playerIdentityKey(entry, index);
      const reported = player.champion;
      const fromSkin = skinChampionIdentifier(entry);
      const previous = this.championIdentities.get(key);
      // La base no cambia dentro de una partida. rawSkinName puede recuperarla
      // en la primera observación; después manda la memoria del mismo jugador.
      const base = previous?.champion || fromSkin || reported;
      if (!base) continue;
      const form = reported && reported !== base ? reported : null;
      player.champion = base;
      player.championName = base;
      player.championForm = form ? text(entry?.championName) || form : null;
      player.championFormId = form;
      this.championIdentities.set(key, { champion: base });
    }
  }

  warn(code, details = null) {
    this.visionWarnings.push({ code, details });
    if (this.visionWarnings.length > 30) this.visionWarnings.shift();
  }

  restoreSpellVision(players) {
    for (const player of players) {
      const previous = this.spellVisionHistory.get(player.id);
      if (!previous) continue;
      for (const slot of ['d', 'f']) {
        const spell = player.spells?.[slot];
        const saved = previous[slot];
        const baseName = spell?.baseName || spell?.name;
        if (!spell || !saved || baseName !== saved.baseName) continue;
        if (saved.identityKnown) {
          spell.name = saved.name;
          spell.displayName = saved.displayName || spell.displayName;
          spell.icon = saved.icon || spell.icon;
          spell.visualVariant = saved.visualVariant || null;
          spell.visualIdentityKnown = true;
        }
        spell.onCooldown = saved.onCooldown;
        spell.nativeIcon = saved.onCooldown ? saved.nativeIcon || null : null;
        spell.remaining = null;
        spell.readyAt = null;
        spell.maxCooldown = null;
        spell.cooldownKnown = false;
        spell.source = 'native-side-panel';
        spell.visualGameTime = saved.gameTime;
        spell.visualStale = true;
      }
    }
  }

  applySpellVision(players, vision, gameTime, mode = null) {
    const roleOrder = ['top', 'jungle', 'mid', 'bot', 'support'];
    for (const team of [1, 2]) {
      const side = team === 1 ? 'blue' : 'red';
      const members = players.filter(player => player.team === team);
      const byRole = new Map(members.map(player => [player.role, player]));
      const hasRoles = members.length === 5 && roleOrder.every(role => byRole.has(role));
      const duoReplay = mode === '2v2' && members.length === 5;
      if (!hasRoles && !duoReplay) continue;
      const ordered = hasRoles ? roleOrder.map(role => byRole.get(role)) : members;
      ordered.forEach((player, row) => {
        if (mode === '2v2' && row >= 2) return;
        for (const slot of ['d', 'f']) {
          const cell = vision?.spells?.[side]?.[row]?.[slot];
          const spell = player.spells?.[slot];
          const expectedBase = spell?.baseName || spell?.name;
          const cellBase = cell?.baseName || cell?.name;
          if (!spell || !cell || cellBase !== expectedBase || typeof cell.onCooldown !== 'boolean') continue;
          if (cell.identityKnown === true) {
            spell.name = cell.name;
            spell.displayName = cell.displayName || spell.displayName;
            spell.icon = cell.icon || spell.icon;
            spell.visualVariant = cell.visualVariant || null;
            spell.visualIdentityKnown = true;
          }
          spell.onCooldown = cell.onCooldown;
          spell.nativeIcon = cell.onCooldown && typeof cell.nativeIcon === 'string'
            && cell.nativeIcon.startsWith('data:image/bmp;base64,') ? cell.nativeIcon : null;
          spell.remaining = null;
          spell.readyAt = null;
          spell.maxCooldown = null;
          spell.cooldownKnown = false;
          spell.source = 'native-side-panel';
          spell.visualGameTime = gameTime;
          spell.visualStale = false;
          if (!this.spellVisionHistory.has(player.id)) this.spellVisionHistory.set(player.id, {});
          this.spellVisionHistory.get(player.id)[slot] = {
            baseName: expectedBase,
            name: spell.name,
            displayName: spell.displayName,
            icon: spell.icon || null,
            visualVariant: spell.visualVariant || null,
            identityKnown: spell.visualIdentityKnown === true,
            onCooldown: cell.onCooldown,
            nativeIcon: spell.nativeIcon,
            gameTime
          };
        }
      });
    }
  }

  applyScoreboard(players, vision, gameTime, mode = null) {
    if (mode === '2v2') {
      const board = vision?.scoreboard;
      for (const [team, side] of [[1, 'blue'], [2, 'red']]) {
        const members = players.filter(p => p.team === team);
        // Esta ruta calibra la prueba 2v2 sobre marcador nativo de diez jugadores.
        // No presume que la distribución nativa de cuatro sea idéntica.
        if (members.length !== 5) continue;
        const order = ['top','jungle','mid','bot','support'];
        const byRole = new Map(members.map(p => [p.role,p]));
        const ordered = byRole.size === 5 && order.every(role => byRole.has(role))
          ? order.map(role => byRole.get(role)) : members;
        const signature = ordered.map(p => p.id).join('|');
        ordered.slice(0,2).forEach((player,index) => {
          const cell = board?.visible !== false ? (board?.[side] || board?.[team])?.[index] : null;
          const received = parseCs(cell?.cs);
          let saved = this.duoCsHistory.get(player.id);
          if (saved?.signature !== signature) saved = null;
          const accepted = received !== null && (!saved || received >= saved.value || gameTime < saved.gameTime);
          if (accepted) {
            saved = { value:received, gameTime, signature };
            this.duoCsHistory.set(player.id,saved);
          }
          if (saved) {
            player.cs.total = saved.value;
            player.cs.exact = true;
            player.cs.source = 'ocr-2v2-native-five-rows';
            player.provenance.cs = { source:'ocr',gameTime:saved.gameTime,stale:!accepted };
          } else {
            player.cs.total = null;
            player.cs.exact = null;
            player.cs.source = 'awaiting-ocr-2v2';
          }
        });
      }
      return;
    }

    const board = vision?.scoreboard;
    if (!board || board.visible === false) return;
    for (const team of [1, 2]) {
      const side = team === 1 ? 'blue' : 'red';
      const rows = board[side] || board[team];
      if (!Array.isArray(rows)) continue;
      const roleOrder = ['top', 'jungle', 'mid', 'bot', 'support'];
      const teamMembers = players.filter(player => player.team === team);
      const byRole = new Map(teamMembers.map(player => [player.role, player]));
      // El marcador nativo está ordenado por rol; allPlayers no garantiza ese
      // mismo orden. Sin cinco roles únicos no es seguro asignar las celdas.
      if (teamMembers.length !== 5 || byRole.size !== 5 || roleOrder.some(role => !byRole.has(role))) {
        this.warn('scoreboard-role-mapping-unavailable', { team });
        continue;
      }
      const members = roleOrder.map(role => byRole.get(role));
      const candidates = [];
      let allGoldValid = members.length > 0;

      members.forEach((player, index) => {
        const row = rows[index];
        if (!row) {
          allGoldValid = false;
          return;
        }
        const cs = Number.isInteger(row.cs) ? row.cs : parseCs(row.cs);
        if (cs !== null) {
          player.cs.total = cs;
          player.cs.exact = true;
          player.cs.source = 'ocr';
          player.provenance.cs = { source: 'ocr', gameTime, stale: false };
        }
        const kda = row.kda && typeof row.kda === 'object' ? row.kda : parseKda(row.kda);
        if (kda) player.visionKda = kda;

        const gold = row.gold && typeof row.gold === 'object' ? row.gold : parseGoldCell(row.gold ?? row.goldText);
        if (!gold || !Number.isInteger(gold.current) || !Number.isInteger(gold.total) || gold.total < gold.current) {
          allGoldValid = false;
          return;
        }
        const previous = this.goldHistory.get(player.id);
        if (previous && gold.total < previous.total && (finite(gameTime) === null || gameTime + 5 >= previous.gameTime)) {
          this.warn('gold-total-decrease-rejected', { player: player.id, previous: previous.total, received: gold.total });
          allGoldValid = false;
          return;
        }
        candidates.push({ player, gold });
      });
      if (candidates.length !== members.length) allGoldValid = false;
      if (!allGoldValid || board.mode !== 'gold') continue;

      const sum = candidates.reduce((total, candidate) => total + candidate.gold.total, 0);
      const display = this.teamGoldDisplay[team];
      if (display && Math.abs(sum - display.displayed) > Math.max(150, display.tolerance || 0)) {
        // El total superior redondeado puede ir un fotograma por delante o por
        // detrás. La discrepancia se diagnostica, pero ya no congela diez filas
        // individuales que sí fueron reconocidas por completo.
        this.warn('gold-team-display-differs', { team, sum, display: display.displayed });
      }
      for (const { player, gold } of candidates) {
        player.gold = { current: gold.current, total: gold.total, givenOnDeath: null };
        player.provenance.gold = { source: 'ocr', gameTime, stale: false };
        this.goldHistory.set(player.id, { ...gold, gameTime });
      }
    }
  }

  applySharedPitCounter(team, value, gameTime) {
    if (value === null || finite(gameTime) === null) return;
    const kind = gameTime >= 1200 ? 'baron' : 'riftHerald';
    const previous = this.visionPitCounters[team];
    const initialHistory = !previous;
    if (previous && value < previous.value) {
      this.visionPitCounters[team] = { kind, value };
      return;
    }
    this.visionPitCounters[team] = { kind, value };
    // El contador del pozo es acumulado. Tras las 14:00, el Heraldo conocido
    // sigue incluido: no se vuelve a contar como Barón al cambiar de fase.
    const heralds = this.objectives.scores[team].riftHerald;
    const target = kind === 'baron' ? Math.max(0, value - heralds) : value;
    this.objectives.reconcileCounter(kind, team, target, gameTime, { initialHistory });
  }

  applyVision(players, vision, gameTime, mode = null) {
    if (!vision || typeof vision !== 'object') return;
    this.lastVision = clone(vision);
    const announcements = Array.isArray(vision.announcements) ? vision.announcements : vision.announcement ? [vision.announcement] : [];
    for (const candidate of announcements) {
      const parsed = typeof candidate === 'string' ? parseAnnouncement(candidate) : candidate;
      if (parsed) this.objectives.applyAnnouncement(parsed, gameTime);
    }

    const nativeGrubs = { 1: undefined, 2: undefined };
    for (const team of [1, 2]) {
      const side = team === 1 ? 'blue' : 'red';
      const top = vision.topbar?.[side] || vision.topbar?.[team];
      nativeGrubs[team] = counterValue(top?.grubs);
    }
    const hasNativeGrubPair = Number.isInteger(nativeGrubs[1]) && Number.isInteger(nativeGrubs[2]);
    // El par estabilizado manda antes que cualquier transición individual:
    // evita cerrar provisionalmente un 1-3 cuando la fotografía real es 0-3.
    if (hasNativeGrubPair) {
      this.objectives.reconcileGrubCounterPair(nativeGrubs[1], nativeGrubs[2], gameTime);
    }
    for (const team of [1, 2]) {
      const side = team === 1 ? 'blue' : 'red';
      const top = vision.topbar?.[side] || vision.topbar?.[team];
      if (!top) continue;
      const goldDisplay = top.gold !== null && typeof top.gold === 'object' && Number.isFinite(top.gold.displayed)
        ? top.gold
        : parseTeamGold(top.gold);
      if (goldDisplay) {
        const previous = this.teamGoldReference[team];
        const movingForward = finite(gameTime) !== null && finite(previous?.gameTime) !== null
          && gameTime >= previous.gameTime;
        const impossibleDrop = movingForward && previous.displayed - goldDisplay.displayed > 150;
        if (impossibleDrop) {
          // El total ganado no puede caer durante el avance normal. Se rechaza
          // el fotograma dudoso sin renovar la antigüedad de la cifra anterior.
          this.warn('gold-display-impossible-drop', {
            team, previous: previous.displayed, received: goldDisplay.displayed,
            previousGameTime: previous.gameTime, gameTime
          });
        } else {
          const current = { ...goldDisplay, gameTime };
          this.teamGoldDisplay[team] = current;
          this.teamGoldReference[team] = current;
        }
      }

      for (const kind of ['dragon', 'grubs']) {
        if (kind === 'grubs' && hasNativeGrubPair) continue;
        const value = counterValue(top[kind]);
        if (value !== null) this.objectives.reconcileCounter(kind, team, value, gameTime);
      }
      const herald = counterValue(top.herald);
      if (herald !== null) this.objectives.reconcileCounter('riftHerald', team, herald, gameTime);
      const baron = counterValue(top.baron);
      if (baron !== null) this.objectives.reconcileCounter('baron', team, baron, gameTime);
      const pit = counterValue(top.pit ?? top.heraldBaron);
      if (pit !== null && herald === null && baron === null) {
        this.applySharedPitCounter(team, pit, gameTime);
      }
      const towers = counterValue(top.towers);
      if (towers !== null) {
        const previous = this.visionTowersDestroyed[team];
        this.visionTowersDestroyed[team] = previous === null ? towers : Math.max(previous, towers);
      }
    }
    for (const [team, side] of [[1, 'blue'], [2, 'red']]) {
      const history = vision.dragonHistory?.[side] || vision.dragonHistory?.[team];
      if (Array.isArray(history)) this.objectives.reconcileDragonHistory(team, history, gameTime);
    }
    // Primero se adoptan muertes/historial; una aparición observada en este
    // mismo fotograma es evidencia actual y se aplica al final, no al revés.
    if (vision.dragonSpawn) this.objectives.observeDragonSpawn(vision.dragonSpawn.type, gameTime);
    if (vision.grubSpawn === true) this.objectives.observeGrubSpawn(gameTime);
    if (vision.dragonNext?.type) this.objectives.observeNextDragon(vision.dragonNext.type, gameTime);
    this.applyScoreboard(players, vision, gameTime, mode);
    this.applySpellVision(players, vision, gameTime, mode);
  }

  // Conecta el evento existente con los marcos ya diseñados. La elegibilidad
  // se congela una vez por ventana: morir lo pierde, revivir no lo devuelve.
  applyObjectiveBuffCarriers(players, buffs, gameTime) {
    for (const player of players) player.objectiveBuff = null;
    for (const team of [1, 2]) {
      const buff = buffs?.[team];
      if (!buff || !(buff.remaining > 0)) {
        this.objectiveBuffCarriers.delete(team);
        continue;
      }
      const signature = `${buff.kind}:${buff.startAt}`;
      let carriers = this.objectiveBuffCarriers.get(team);
      if (!carriers || carriers.signature !== signature) {
        // Un evento histórico consultado mucho después no permite reconstruir
        // quién vivía al morir Barón. No se atribuye el buff en ese caso.
        const timely = Number.isFinite(gameTime) && gameTime >= buff.startAt && gameTime - buff.startAt <= 5;
        carriers = { signature, eligible: new Set(timely ? players.filter(p => p.team === team && p.alive === true).map(p => p.id) : []), lost: new Set() };
        this.objectiveBuffCarriers.set(team, carriers);
      }
      for (const player of players.filter(p => p.team === team)) {
        if (player.alive === false) carriers.lost.add(player.id);
        if (player.alive === true && carriers.eligible.has(player.id) && !carriers.lost.has(player.id)) player.objectiveBuff = buff.kind;
      }
    }
  }

  build({ allGameData, eventData = null, vision = null, mode = null, sequence = 0, receivedAt = new Date().toISOString(), rawBytes = 0 }) {
    const all = allGameData || {};
    const gameTime = finite(all?.gameData?.gameTime);
    const entries = Array.isArray(all.allPlayers) ? all.allPlayers : [];
    const players = entries.map(livePlayer);
    // El campeón visual no forma parte de la plantilla: una transformación no
    // es un cambio de partida ni debe borrar objetivos, oro o hechizos.
    const rosterSignature = players.map(player => `${player.team}:${player.identityKey}`).join('|');

    const timeReset = gameTime !== null && this.previousGameTime !== null && gameTime + 5 < this.previousGameTime;
    const rosterReset = this.rosterSignature && rosterSignature !== this.rosterSignature && (gameTime === null || gameTime < 15);
    if (timeReset || rosterReset) this.reset();
    this.resolvePlayerIdentities(players, entries);
    this.rosterSignature = rosterSignature;
    this.previousGameTime = gameTime ?? this.previousGameTime;

    this.restoreSpellVision(players);
    const events = eventData?.Events || eventData?.events || all?.events?.Events || all?.events?.events || [];
    // Primero se aplican los acontecimientos a su EventTime. Si el reloj ya va
    // por 16:00, un HordeKill de 08:20 debe registrarse antes de evaluar el
    // despawn de 14:55; de otro modo el campamento terminaba en 0-0.
    this.events.process(events, { players, gameTime, objectives: this.objectives });
    this.objectives.observeDragonTerrain(all?.gameData?.mapTerrain, gameTime);
    // Tolera fallos OCR breves sin borrar la otra mitad de la barra.
    // Nunca renueva la fecha de una lectura retenida; caduca tras 5 s de juego.
    for (const team of [1, 2]) {
      const previous = this.teamGoldDisplay[team];
      const age = previous && gameTime !== null ? gameTime - previous.gameTime : null;
      if (age === null || age < 0 || age > 5) this.teamGoldDisplay[team] = null;
    }
    this.applyVision(players, vision, gameTime, mode);
    if (mode === '2v2' && !vision) this.applyScoreboard(players, null, gameTime, mode);
    this.objectives.updateTime(gameTime, vision?.combat || {});

    const objectiveSnapshot = this.objectives.snapshot(gameTime);
    this.applyObjectiveBuffCarriers(players, objectiveSnapshot.buffs, gameTime);
    const eventSnapshot = this.events.snapshot();
    const viewportWidth = finite(vision?.viewport?.width);
    const viewportHeight = finite(vision?.viewport?.height);
    const viewport = viewportWidth > 0 && viewportHeight > 0
      ? { width: Math.round(viewportWidth), height: Math.round(viewportHeight), assumed: false }
      : { width: 1920, height: 1080, assumed: true };
    const teams = [1, 2].map(team => {
      const members = players.filter(player => player.team === team);
      const eventLosses = eventSnapshot.hasStructureHistory ? eventSnapshot.towersLost[team] : null;
      const visionDestroyed = this.visionTowersDestroyed[team === 1 ? 2 : 1];
      const towersLost = visionDestroyed !== null
        ? Math.max(eventLosses || 0, visionDestroyed)
        : eventLosses;
      const display = this.teamGoldDisplay[team];
      return {
        team,
        side: sideForTeam(team),
        kills: sumKnown(members, player => player.kda.kills),
        deaths: sumKnown(members, player => player.kda.deaths),
        assists: sumKnown(members, player => player.kda.assists),
        totalGold: sumKnown(members, player => player.gold.total),
        currentGold: sumKnown(members, player => player.gold.current),
        displayGold: display?.displayed ?? null,
        displayGoldGameTime: display?.gameTime ?? null,
        displayGoldStale: Boolean(display && display.gameTime !== gameTime),
        totalCs: sumKnown(members, player => player.cs.total),
        towersLost,
        towersRemaining: towersLost === null ? null : Math.max(0, 11 - towersLost),
        outerTurretPlatesRemaining: null,
        objectives: objectiveSnapshot.scores[team]
      };
    });

    return {
      schemaVersion: 1,
      meta: {
        sequence,
        receivedAt,
        rawBytes,
        gameId: null,
        observationId: this.observationId,
        gameTime: this.objectives.paused ? this.objectives.previousGameTime : gameTime,
        paused: this.objectives.paused,
        playbackSpeed: null,
        utcTime: null,
        source: 'live-client',
        gameMode: text(all?.gameData?.gameMode) || null,
        mapNumber: finite(all?.gameData?.mapNumber),
        screen: viewport,
        ended: eventSnapshot.ended,
        endEvent: eventSnapshot.endEvent
      },
      teams,
      players,
      objectives: {
        upcomingDragonType: objectiveSnapshot.upcomingDragonType,
        upcomingDragonTypeSource: objectiveSnapshot.upcomingDragonTypeSource,
        lastKilledDragonType: objectiveSnapshot.lastKilledDragonType,
        dragonType: objectiveSnapshot.dragonType,
        active: objectiveSnapshot.active,
        unknown: objectiveSnapshot.unknown,
        camps: objectiveSnapshot.camps,
        buffs: objectiveSnapshot.buffs,
        grubState: objectiveSnapshot.grubState,
        heraldState: objectiveSnapshot.heraldState,
        warnings: objectiveSnapshot.warnings
      },
      notices: {
        ...objectiveSnapshot.notices,
        aces: eventSnapshot.aces,
        surrender: eventSnapshot.surrender
      },
      structures: { turrets: [], inhibitors: [], nexus: [] },
      wards: [],
      killFeed: eventSnapshot.killFeed,
      eventCounts: eventSnapshot.eventCounts,
      provenance: {
        visionWarnings: this.visionWarnings.slice(),
        eventWarnings: eventSnapshot.warnings,
        lastObjective: eventSnapshot.lastObjective,
        goldDisplay: clone(this.teamGoldDisplay),
        nativePerformance: {
          visible: typeof vision?.performance?.visible === 'boolean' ? vision.performance.visible : null,
          automation: text(vision?.capture?.performanceAutomation) || null,
          capturedAt: text(vision?.capture?.at) || null
        }
      }
    };
  }
}

module.exports = {
  LiveStateBuilder,
  livePlayer,
  stripTag,
  counterValue,
  summonerSpellDetails,
  projectedPoint,
  projectedPosition
};

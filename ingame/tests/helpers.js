'use strict';

const champions = ['Gwen', 'Shyvana', 'Vex', 'Vayne', 'Leona', 'Illaoi', 'Sylas', 'Morgana', 'Jinx', 'LeeSin'];
const roles = ['TOP', 'JUNGLE', 'MIDDLE', 'BOTTOM', 'UTILITY'];

function makePlayers() {
  return champions.map((champion, index) => {
    const team = index < 5 ? 'ORDER' : 'CHAOS';
    const number = index + 1;
    return {
      championName: champion,
      rawChampionName: `game_character_displayname_${champion}`,
      rawSkinName: `game_character_displayname_${champion}`,
      skinID: 0,
      isDead: false,
      respawnTimer: 0,
      level: 7,
      position: roles[index % 5],
      riotId: `Jugador ${String(number).padStart(2, '0')}#TEST`,
      riotIdGameName: `Jugador ${String(number).padStart(2, '0')}`,
      summonerName: `Jugador ${String(number).padStart(2, '0')}#TEST`,
      team,
      scores: { kills: 0, deaths: 0, assists: 0, creepScore: 10 + index, wardScore: 0 },
      items: [],
      runes: {
        keystone: { id: 8008 },
        primaryRuneTree: { id: 8000 },
        secondaryRuneTree: { id: 8400 }
      },
      summonerSpells: {
        summonerSpellOne: { displayName: 'Destello' },
        summonerSpellTwo: { displayName: 'Castigo' }
      }
    };
  });
}

function allGameData(gameTime = 471) {
  return {
    activePlayer: { error: "Spectator mode doesn't currently support this feature" },
    allPlayers: makePlayers(),
    events: { Events: [] },
    gameData: { gameMode: 'CLASSIC', gameTime, mapName: 'Map11', mapNumber: 11, mapTerrain: 'Default' }
  };
}

const BLUE_GOLD = ['352(2002)', '875(3180)', '630(2530)', '488(4063)', '90(2540)'];
const RED_GOLD = ['22(3322)', '636(3011)', '201(2651)', '172(2472)', '272(2272)'];
const BLUE_CS = [30, 54, 65, 43, 7];
const RED_CS = [58, 40, 46, 53, 17];

function goldVision() {
  const rows = (gold, cs) => gold.map((value, index) => ({ gold: value, cs: cs[index] }));
  return {
    topbar: {
      blue: { dragon: 0, pit: 0, grubs: 0, towers: 1, gold: '14.3k' },
      red: { dragon: 0, pit: 0, grubs: 0, towers: 0, gold: '13.7k' }
    },
    scoreboard: { visible: true, mode: 'gold', blue: rows(BLUE_GOLD, BLUE_CS), red: rows(RED_GOLD, RED_CS) }
  };
}

function event(fields = {}) {
  return { EventID: 0, EventName: 'GameStart', EventTime: 0, ...fields };
}

function eventData(...events) {
  return { Events: events.flat() };
}

module.exports = { makePlayers, allGameData, goldVision, event, eventData, BLUE_GOLD, RED_GOLD, BLUE_CS, RED_CS };

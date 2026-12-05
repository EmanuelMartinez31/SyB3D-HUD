'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {LiveStateBuilder}=require('../live/state');
const {allGameData}=require('./helpers');
test('BaronKill activa contador, aviso 3D, barra de duración y marcos elegibles una sola vez',()=>{
 const b=new LiveStateBuilder();
 const events={Events:[{EventID:1,EventName:'BaronKill',EventTime:1250,KillerName:'Jugador 01#TEST'}]};
 const build=(time,dead=[])=>{const all=allGameData(time);for(const i of dead)all.allPlayers[i].isDead=true;return b.build({allGameData:all,eventData:events});};
 let s=build(1250,[1]);
 assert.equal(s.teams[0].objectives.baron,1);
 assert.equal(s.notices.baron.team,1);
 assert.equal(s.notices.baron.gameTime,1250);
 assert.equal(s.objectives.buffs[1].remaining,180);
 assert.equal(s.players[0].objectiveBuff,'baron');
 assert.equal(s.players[1].objectiveBuff,null);
 assert.equal(s.players[5].objectiveBuff,null);
 const id=s.notices.baron.id;
 s=build(1251,[0]);assert.equal(s.players[0].objectiveBuff,null);
 s=build(1252);assert.equal(s.players[0].objectiveBuff,null);assert.equal(s.players[1].objectiveBuff,null);assert.equal(s.players[2].objectiveBuff,'baron');
 assert.equal(s.notices.baron.id,id);assert.equal(s.teams[0].objectives.baron,1);assert.equal(s.objectives.buffs[1].remaining,178);
 s=build(1431);assert.equal(s.objectives.buffs[1],null);assert.ok(s.players.every(p=>p.objectiveBuff===null));
});
test('contador nativo observado en transición activa la cadena existente',()=>{
 const b=new LiveStateBuilder();
 const build=(t,pit)=>b.build({allGameData:allGameData(t),vision:{topbar:{blue:{pit},red:{pit:0}}}});
 build(1240,0);const s=build(1250,1);
 assert.equal(s.teams[0].objectives.baron,1);
 assert.equal(s.notices.baron.team,1);
 assert.equal(s.objectives.buffs[1].remaining,180);
 assert.equal(s.players[0].objectiveBuff,'baron');
});
test('una lectura histórica no inventa marcos ni un aviso nuevo',()=>{
 const b=new LiveStateBuilder();const s=b.build({allGameData:allGameData(1500),vision:{topbar:{blue:{baron:1}}}});
 assert.equal(s.teams[0].objectives.baron,1);assert.equal(s.notices.baron,null);assert.ok(s.players.every(p=>p.objectiveBuff===null));
});

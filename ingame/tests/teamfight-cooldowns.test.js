'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const vm=require('node:vm');
const fs=require('node:fs');
const s=fs.readFileSync(require.resolve('../overlay/src/render.js'),'utf8');
let delegated;
const update=vm.runInNewContext(s.slice(s.indexOf('function updateFightSpell('),s.indexOf('function roleOrden('))+';updateFightSpell',{
 finite:Number.isFinite,setText:(e,t)=>e.text=t,updateSpell:(...args)=>delegated=args
});
function ref(key){const classes=new Set();return {key,cooldown:{},wrap:{classList:{toggle:(k,v)=>v?classes.add(k):classes.delete(k),remove:k=>classes.delete(k)}},classes};}
test('D/F usan la misma actualización que la tabla y la misma misión',()=>{
 for(const key of ['d','f']){const r=ref(key),spell={remaining:45},quest={role:'jungle'};update(r,{spells:{[key]:spell},quest});assert.equal(delegated[0],r);assert.equal(delegated[1],r.cooldown);assert.equal(delegated[2],spell);assert.equal(delegated[4],quest);}
});
test('R: contador, disponible, desconocido y sin aprender',()=>{
 const r=ref('r');
 update(r,{spells:{r:{level:1,remaining:34.2}}});assert.equal(r.cooldown.text,35);assert.ok(r.classes.has('is-cool'));assert.equal(r.cooldown.hidden,false);
 update(r,{spells:{r:{level:1,remaining:0}}});assert.equal(r.cooldown.hidden,true);assert.ok(!r.classes.has('is-cool'));
 update(r,{spells:{}});assert.equal(r.cooldown.text,'?');assert.equal(r.cooldown.hidden,false);
 update(r,{spells:{r:{level:0,remaining:0}}});assert.equal(r.cooldown.text,'—');assert.ok(r.classes.has('is-unlearned'));
});

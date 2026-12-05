'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const source = fs.readFileSync(require.resolve('../overlay/src/render.js'), 'utf8');
const a=source.indexOf('function objectiveCamp(');
const b=source.indexOf('// El dragón usa como icono',a);
const render=vm.runInNewContext(`${source.slice(a,b)};renderObjective`,{
  numberOr:(n,d)=>Number.isFinite(n)?n:d,
  finite:Number.isFinite,
  setText:(el,text)=>el.text=text,
  formatTime:n=>`contador:${n}`
});
for(const kind of ['dragon','grubs','riftHerald','baron']){
 test(`${kind}: nunca muestra línea; conserva contador y visibilidad`,()=>{
  const timer={};const element={querySelector:()=>timer};
  const draw=objectives=>render(kind,element,{objectives});
  draw({unknown:{[kind]:true}});
  assert.equal(timer.text,kind==='grubs'?'VIVOS':'VIVO');
  assert.equal(element.hidden,false);
  draw({camps:[{kind,remaining:42}]});
  assert.equal(timer.text,'contador:42');
  draw({camps:[{kind,remaining:0}]});
  assert.equal(timer.text,kind==='grubs'?'VIVOS':'VIVO');
  draw({active:{[kind]:true},camps:[{kind,remaining:42}]});
  assert.equal(timer.text,kind==='grubs'?'VIVOS':'VIVO');
  draw({});assert.equal(element.hidden,true);
 });
}

'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {revisar}=require('../seguimiento-diario');
const ahora='2026-12-20T15:00:00Z', masTarde='2026-12-22T15:00:00Z';
function post(id,dia,extra={},metricas={}) {
  const fechaPublicacion='2026-12-'+String(dia).padStart(2,'0')+'T14:00:00Z';
  return {id,fechaPublicacion,formato:'carrusel',pauta:false,mediciones:[24,48,72].map(h=>({
    fecha:new Date(Date.parse(fechaPublicacion)+h*3600000).toISOString(),alcance:100,
    guardados:2,compartidos:2,...metricas,
  })),...extra};
}
const base=[post('a',1),post('b',2),post('c',3)];
const ver=(p,fecha=ahora,avisos=[])=>revisar([...base,p],fecha,avisos).find(x=>x.id===p.id);
test('detecta señal fuerte entre orgánicos comparables',()=>assert.equal(ver(post('x',19,{}, {guardados:8})).estado,'repetir'));
test('no mezcla reels y carruseles, ni pauta con orgánico',()=>{
  assert.equal(ver(post('x',19,{formato:'reel'})).estado,'sin_base');
  assert.equal(ver(post('x',19,{pauta:true})),undefined);
});
test('espera 72h antes de recomendar un ajuste a un resultado bajo',()=>{
  const p=post('x',19,{},{guardados:0,compartidos:0});
  assert.equal(ver(p).estado,'observar');
  assert.equal(ver(p,masTarde).estado,'ajustar');
});
test('no toma métricas faltantes ni lecturas tardías como cero',()=>{
  assert.equal(ver(post('x',19,{},{guardados:null})).estado,'sin_datos');
  const p=post('x',19);p.mediciones.shift();
  assert.equal(ver(p).estado,'sin_datos');
});
test('una consulta no rastreada no se convierte en ventas',()=>assert.equal(ver(post('x',19)).consultas,null));
test('dos cotizaciones vinculadas cuentan como señal sin base estadística',()=>assert.equal(revisar([post('x',19,{}, {consultasVerificadas:2})],ahora)[0].estado,'repetir'));
test('no vuelve a avisar por la misma señal en la misma pieza',()=>assert.equal(ver(post('x',19,{}, {guardados:8}),masTarde,['x:repetir']).avisar,false));

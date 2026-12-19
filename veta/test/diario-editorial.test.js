'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {crearLector,crearDiario}=require('../diario-editorial');
const ahora=new Date('2026-12-19T15:00:00Z');
const medidas={lastUpdated:'2026-12-19T11:00:00Z',reach:73,saves:0,shares:2};
function post(id='a',ajuste={}){
  return {status:'published',mediaType:'carousel',publishedAt:'2026-12-18T11:00:00Z',
    platformAnalytics:[{accountId:'cuenta',platform:'instagram',platformPostId:id,status:'published',syncStatus:'synced',
      platformPostUrl:'https://www.instagram.com/p/'+id+'/',analytics:medidas,...ajuste}]};
}
const datos=(posts,pages=1)=>({status:200,json:async()=>({posts,pagination:{pages}})});
const lector=(f,organicos=['a'])=>crearLector({cuenta:'cuenta',clave:'solo-simulado',fetchImpl:f,organicos});
test('sólo lee Instagram y la cuenta elegida; no usa métricas agregadas', async()=>{
  const leer=lector(async(u,o)=>{
    assert.equal(o.method,'GET');assert.equal(u.searchParams.get('platform'),'instagram');
    assert.equal(u.searchParams.get('accountId'),'cuenta');assert.equal(o.redirect,'error');
    return datos([post(),post('otra',{accountId:'otra'}),post('fb',{platform:'facebook'})]);
  });
  const [a,b]=await leer(ahora);assert.equal(b,undefined);assert.equal(a.pauta,false);assert.equal(a.medicion.guardados,0);
});
test('pauta desconocida no se asume orgánica y la publicidad marcada se excluye',async()=>{
  const leer=lector(async()=>datos([post('sin'),{...post('anuncio'),mediaProductType:'AD'}]));
  const a=await leer(ahora);assert.equal(a.length,1);assert.equal(a[0].pauta,null);
});
test('omite sincronización pendiente, fecha futura y métricas faltantes',async()=>{
  const leer=lector(async()=>datos([post('b',{syncStatus:'pending'}),post('c',{analytics:{...medidas,lastUpdated:'2027-01-01T00:00:00Z'}}),
    post('d',{analytics:{...medidas,saves:null}})]));
  assert.deepEqual(await leer(ahora),[]);
});
test('preserva la hora real de la métrica, no la hora de la revisión',async()=>{
  const [a]=await lector(async()=>datos([post()]))(ahora);assert.equal(a.medicion.fecha,medidas.lastUpdated);
});
test('sigue paginación aunque la primera página llegue vacía',async()=>{
  const paginas=[];
  const r=await lector(async u=>{const pagina=u.searchParams.get('page');paginas.push(pagina);return datos(pagina==='1'?[]:[post()],2);})(ahora);
  assert.deepEqual(paginas,['1','2']);assert.equal(r[0].id,'a');
});
test('si falla la lectura no se interpreta como cero',async()=>{
  await assert.rejects(lector(async()=>({status:403}))(ahora),/no disponibles \(403\)/);
  await assert.rejects(lector(async()=>({status:200,json:async()=>({posts:[],hasAnalyticsAccess:false})}))(ahora),/no tiene acceso/);
});
test('informe diario único en hora Colombia, reutilizable sin otra petición ni envío',async()=>{
  let guardado=null, leidas=0, liberados=0, avisos=0;
  const cliente={release:()=>liberados++,query:async(s,args)=>{
    if(s.startsWith('SELECT informe')){assert.equal(args[0],'2026-12-19');return guardado?{rowCount:1,rows:[{informe:guardado}]}:{rowCount:0,rows:[]};}
    if(s.startsWith('INSERT INTO veta_editorial_dias')) guardado=args[1];
    return {rows:[]};
  }};
  const d=crearDiario({pool:{connect:async()=>cliente},leer:async()=>{leidas++;return lector(async()=>datos([post()]))(ahora);},enviar:async()=>++avisos});
  const uno=await d.ejecutar(new Date('2026-12-20T03:00:00Z'));
  const dos=await d.ejecutar(new Date('2026-12-20T04:00:00Z'));
  assert.match(uno,/73 alcance/);assert.match(uno,/Sin una señal/);assert.equal(uno,dos);assert.equal(leidas,1);assert.equal(avisos,0);assert.equal(liberados,2);
});
test('fallo del proveedor no marca el día como revisado',async()=>{
  const q=[];
  const d=crearDiario({pool:{connect:async()=>({query:async s=>{q.push(s);return {rows:[]};},release(){}})},leer:async()=>{throw Error('sin datos');}});
  await assert.rejects(d.ejecutar(ahora),/sin datos/);
  assert.ok(q.includes('ROLLBACK'));assert.ok(!q.some(s=>s.startsWith('INSERT')));
});

test('usa el campo platforms observado en Zernio, sin usar el agregado',async()=>{
  const {platformAnalytics,...n}=post();
  const lectura=await lector(async()=>datos([{...n,isExternal:true,isAd:false,platforms:platformAnalytics,analytics:{reach:8000}}]))(ahora);
  assert.equal(lectura.length,1);assert.equal(lectura[0].medicion.alcance,73);
});
test('una publicación marcada como anuncio nunca entra en la base orgánica',async()=>{
  const [a]=await lector(async()=>datos([{...post(),isAd:true}]))(ahora);
  assert.equal(a.pauta,true);
});

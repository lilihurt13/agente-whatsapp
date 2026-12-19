'use strict';
// Evaluación aislada, no escribe en Instagram ni envía avisos.
const H=3600000, edades=[24,48,72];
const ts=s=>typeof s==='string' && /(?:Z|[+-]\d\d:\d\d)$/.test(s) ? Date.parse(s) : NaN;
const esCuenta=n=>Number.isSafeInteger(n)&&n>=0;
function muestra(p,h,ahora){
  const objetivo=ts(p.fechaPublicacion)+h*H;
  if(p.pauta!==false || !(objetivo<=ahora)) return null;
  const ventana=(h===72?12:6)*H;
  const xs=(p.mediciones??[]).filter(m=>ts(m.fecha)<=ahora && Math.abs(ts(m.fecha)-objetivo)<=ventana &&
    esCuenta(m.alcance)&&m.alcance>=50&&esCuenta(m.guardados)&&esCuenta(m.compartidos));
  xs.sort((a,b)=>Math.abs(ts(a.fecha)-objetivo)-Math.abs(ts(b.fecha)-objetivo));
  if(!xs.length) return null;
  const x=xs[0];
  return {...x, tasa:(x.guardados+x.compartidos)/x.alcance};
}
function revisar(publicaciones, ahora, avisos=[]){
  const hoy=ts(ahora);
  if(!Number.isFinite(hoy)) throw Error('Falta fecha con zona horaria');
  const vistos=new Set(avisos);
  const posts=[...new Map(publicaciones.filter(p=>p.id&&['carrusel','reel','foto'].includes(p.formato)).map(p=>[p.id,p])).values()];
  return posts.flatMap(p=>{
    const edad=(hoy-ts(p.fechaPublicacion))/H;
    if(!(edad>=24&&edad<=96)||p.pauta!==false) return [];
    const h=edades.filter(x=>x<=edad).at(-1);
    const val=muestra(p,h,hoy);
    const resumen={id:p.id,horas:h,avisar:false};
    if(!val) return [{...resumen,estado:'sin_datos'}];
    const base=posts.filter(q=>q.formato===p.formato&&ts(q.fechaPublicacion)<ts(p.fechaPublicacion)&&ts(q.fechaPublicacion)>=ts(p.fechaPublicacion)-2160*H)
      .map(q=>muestra(q,h,hoy)?.tasa).filter(x=>x!==undefined).sort((a,b)=>a-b);
    const consultas=esCuenta(val.consultasVerificadas)?val.consultasVerificadas:null;
    if(base.length<3 && !(consultas>=2)) return [{...resumen,estado:'sin_base',consultas}];
    const i=Math.floor(base.length/2);
    const normal=base.length<3?null:base.length%2?base[i]:(base[i]+base[i-1])/2;
    const cambio=normal===null?null:val.tasa-normal;
    const estado=consultas>=2 || (cambio>=.01 && val.tasa>=normal*1.5)?'repetir':
      h===72 && cambio<=-.01 && val.tasa<=normal*.67?'ajustar':'observar';
    const clave=p.id+':'+estado;
    const avisar=estado!=='observar'&&!vistos.has(clave);
    if(avisar) vistos.add(clave);
    return [{...resumen,estado,clave,avisar,consultas,comparables:base.length,tasa:val.tasa,normal,medido:val.fecha}];
  });
}
module.exports={revisar};

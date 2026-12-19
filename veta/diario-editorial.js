'use strict';
const { revisar } = require('./seguimiento-diario');
const tabla = 'veta_editorial_mediciones';
const esFecha = s => typeof s === 'string' && /(?:Z|[+-]\d\d:\d\d)$/.test(s) && Number.isFinite(Date.parse(s));
const esMetrica = n => Number.isSafeInteger(n) && n >= 0;
const diaLocal = d => new Intl.DateTimeFormat('en-CA',{timeZone:'America/Bogota',year:'numeric',month:'2-digit',day:'2-digit'}).format(d);
function crearLector({ cuenta, fetchImpl=fetch, clave, organicos=[] }) {
  if (!cuenta || !clave) throw Error('Falta configuración del seguimiento de Instagram');
  const confirmados = new Set(organicos);
  return async function leer(ahora) {
    const resultados=[];
    for(let page=1; page<=8; page++){
      const u=new URL('https://zernio.com/api/v1/analytics');
      u.search=new URLSearchParams({platform:'instagram',accountId:cuenta,page:String(page),limit:'50',
        fromDate:new Date(+ahora-7*86400000).toISOString().slice(0,10),toDate:ahora.toISOString().slice(0,10)});
      const r=await fetchImpl(u,{method:'GET',redirect:'error',headers:{Authorization:'Bearer '+clave},signal:AbortSignal.timeout(15000)});
      if(r.status!==200) throw Error('Métricas no disponibles ('+r.status+')');
      const data=await r.json();
      if(data.hasAnalyticsAccess===false) throw Error('La cuenta no tiene acceso a métricas');
      if(!Array.isArray(data.posts)) throw Error('Respuesta de métricas inesperada');
      for(const p of data.posts){
        if(['AD','STORY'].includes(p?.mediaProductType)||!['published','partial'].includes(p?.status)||!esFecha(p.publishedAt)) continue;
        const plataformas=Array.isArray(p.platformAnalytics)?p.platformAnalytics:
          Array.isArray(p.platforms)?p.platforms:[];
        const a=plataformas.find(x=>x?.platform==='instagram'&&x.accountId===cuenta&&x.status==='published'&&x.syncStatus==='synced');
        const m=a?.analytics, id=a?.platformPostId;
        let url; try{url=new URL(a?.platformPostUrl)}catch{}
        if(typeof id!=='string'||!id||url?.protocol!=='https:'||!['www.instagram.com','instagram.com'].includes(url.hostname)) continue;
        const formato=p.mediaType==='carousel'?'carrusel':p.mediaType==='image'?'foto':
          p.mediaType==='video'&&(p.mediaProductType==='REELS'||url.pathname.startsWith('/reel/'))?'reel':null;
        if(!formato||!m||!esFecha(m.lastUpdated)||Date.parse(m.lastUpdated)<Date.parse(p.publishedAt)||
           Date.parse(m.lastUpdated)>+ahora||![m.reach,m.saves,m.shares].every(esMetrica)) continue;
        resultados.push({id,formato,pauta:p.isAd===true?true:confirmados.has(id)?false:null,enlace:url.origin+url.pathname,fechaPublicacion:p.publishedAt,
          medicion:{fecha:m.lastUpdated,alcance:m.reach,guardados:m.saves,compartidos:m.shares}});
      }
      if(!Number.isSafeInteger(data.pagination?.pages)||data.pagination.pages<0) throw Error('Paginación de métricas inesperada');
      if(page>=data.pagination.pages) return resultados;
    }
    throw Error('Demasiadas páginas para una revisión completa');
  };
}
function preparar(inventario,nuevas){
  const posts=new Map();
  for(const {id,formato,pauta,enlace,fechaPublicacion,medicion} of [...inventario,...nuevas]){
    const p=posts.get(id)??{id,mediciones:[]};
    Object.assign(p,{formato,pauta,enlace,fechaPublicacion});
    p.mediciones.push(medicion);
    posts.set(id,p);
  }
  return [...posts.values()];
}
function resumen(posts,señales,nuevas,fecha){
  const rec=[...nuevas].sort((a,b)=>Date.parse(b.fechaPublicacion)-Date.parse(a.fechaPublicacion)).slice(0,3);
  const accion=señales.find(s=>s.avisar);
  return ['📊 Contenido · Instagram · '+fecha,
    ...(rec.length?rec.map(p=>p.formato+': '+p.medicion.alcance+' alcance, '+p.medicion.guardados+' guardados, '+p.medicion.compartidos+' compartidos'+(p.pauta===true?' (pauta)':p.pauta===null?' (pauta no verificada)':'')):
      ['Zernio no entregó métricas recientes verificables.']),
    accion ? (accion.estado==='repetir'?'Vale la pena repetir el enfoque. ':'Vale la pena cambiar el enfoque. ')+posts.find(p=>p.id===accion.id).enlace :
      'Sin una señal comparable suficiente para recomendar un cambio hoy.'
  ].join('\n');
}
function crearDiario({ pool, leer, organicos=[], enviar, log=console.error }){
  const confirmados=new Set(organicos);
  async function prepararTablas(){
    await pool.query(`CREATE TABLE IF NOT EXISTS ${tabla} (publicacion TEXT NOT NULL, medida TIMESTAMPTZ NOT NULL, payload JSONB NOT NULL, PRIMARY KEY(publicacion, medida));
      CREATE TABLE IF NOT EXISTS veta_editorial_dias (dia DATE PRIMARY KEY, informe TEXT NOT NULL, aviso TEXT UNIQUE);`);
  }
  async function ejecutar(ahora=new Date()){
    const dia=diaLocal(ahora), cliente=await pool.connect();
    let informe, mandar=false, lectura;
    try {
      // Una sola captura por día incluso si corren dos instancias.
      await cliente.query('BEGIN');
      await cliente.query("SELECT pg_advisory_xact_lock(hashtext('veta_editorial_diario'))");
      const previo=await cliente.query('SELECT informe FROM veta_editorial_dias WHERE dia=$1',[dia]);
      if(previo.rowCount){await cliente.query('COMMIT');return previo.rows[0].informe;}
      lectura=await leer(ahora);
      for(const p of lectura) await cliente.query(`INSERT INTO ${tabla} VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`,[p.id,p.medicion.fecha,p]);
      await cliente.query(`DELETE FROM ${tabla} WHERE medida < $1::timestamptz - interval '100 days'`,[ahora.toISOString()]);
      const historico=await cliente.query(`SELECT payload FROM ${tabla} ORDER BY medida ASC`);
      const anteriores=await cliente.query('SELECT aviso FROM veta_editorial_dias WHERE aviso IS NOT NULL');
      const posts=preparar(historico.rows.map(r=>r.payload),lectura);
      for(const p of posts) p.pauta=p.pauta===true?true:confirmados.has(p.id)?false:null;
      const señales=revisar(posts,ahora.toISOString(),anteriores.rows.map(r=>r.aviso));
      informe=resumen(posts,señales,lectura,dia);
      const aviso=señales.find(s=>s.avisar)?.clave??null;
      mandar=Boolean(aviso && enviar);
      await cliente.query('INSERT INTO veta_editorial_dias(dia,informe,aviso) VALUES($1,$2,$3)',[dia,informe,mandar?aviso:null]);
      await cliente.query('COMMIT');
    }catch(e){await cliente.query('ROLLBACK').catch(()=>{});throw e;}
    finally{cliente.release();}
    // No reenvío automático tras una entrega incierta. El informe sigue accesible con /contenido.
    if(mandar){
      try{if(!await enviar(informe)) log('[veta editorial] Aviso no confirmado; informe disponible.');}
      catch{log('[veta editorial] Aviso no confirmado; informe disponible.');}
    }
    return informe;
  }
  async function ultimo(){
    const r=await pool.query('SELECT informe FROM veta_editorial_dias ORDER BY dia DESC LIMIT 1');
    return r.rows[0]?.informe || '📊 Contenido · Primera revisión diaria pendiente.';
  }
  return {prepararTablas,ejecutar,ultimo};
}
module.exports={crearLector,crearDiario};

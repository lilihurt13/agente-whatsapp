'use strict';
const {crearPiloto}=require('./cotizador-piloto');
const HOLD='Voy a confirmar esa cotización antes de darte un valor.';
function clasificar(texto) {
  const t=String(texto||'').trim();
  // Only shelf requests; preserve unrelated Veta work. A recognized shelf request
  // that lacks required data must never go back to an old static price.
  if(!/\brepisas?\b/i.test(t)||!(/precio|vale|cuesta|cotiz|quiero|necesito|busco|tienen|hacen|\d\s*[x×]\s*\d/i.test(t))) return null;
  if(/entamborada|maciz|descuento|recog|[\d]+[.,][\d]+\s*cm|\d+\s*[x×]\s*\d+\s*[x×]/i.test(t))return {estado:'revision'};
  const m=t.match(/^(?:precio de |cotiza(?:r)? |quiero |necesito |cu[aá]nto (?:cuesta|vale) )?(una|[1-9]\d?)\s+repisas?\s+(?:de\s+)?(\d{2,3})\s*[x×]\s*(\d{2,3})\s*cm\s+(?:en|para)\s+([\p{L}][\p{L} .'-]{0,60})[?!.]?$/iu);
  if(!m)return {estado:'datos_pendientes'};
  const ciudad=m[4].trim().replace(/\.$/,'');
  const local=ciudad.normalize('NFD').replace(/[\u0300-\u036f]/g,'').toLowerCase()==='medellin';
  return {largo:Number(m[2]),profundidad:Number(m[3]),cantidad:m[1].toLowerCase()==='una'?1:Number(m[1]),ciudad,modalidad:local?'instalado_medellin':'envio_nacional'};
}
function crearCotizadorVeta({env=process.env,fetchImpl=globalThis.fetch,cliente=crearPiloto('veta',{env,fetchImpl})}={}){
  return async function({conversacion, texto}){
    if(!cliente.activo(conversacion) && !(env.COTIZADOR_COMPARTIDO_ENABLED==='true' && env.COTIZADOR_VETA_LIVE_ENABLED==='true')) return null;
    const entrada=clasificar(texto);
    if(!entrada)return null;
    if(entrada.estado==='datos_pendientes')return {estado:entrada.estado,borrador:'¿Me confirmas cantidad, largo, fondo en centímetros y ciudad para cotizarte?',motivo:'Faltan datos para cotizar'};
    const usado=cliente.activo(conversacion)?cliente:crearPiloto('veta',{env:{...env,
      COTIZADOR_COMPARTIDO_ENABLED:'true', COTIZADOR_TEST_VETA_CHAT_ID:conversacion},fetchImpl});
    const r=entrada.estado?entrada:await usado.consultar(conversacion,entrada).catch(()=>({estado:'revision'}));
    if(r.estado==='catalogo')return {...r,motivo:'Cotizador: precio vigente'};
    if(r.estado==='por_aprobar')return {...r,motivo:'Revisión #'+r.seguimiento.revisionId+' · sugerencia interna $'+new Intl.NumberFormat('es-CO').format(r.alertaPrivada.precioSugerido)+' COP. Aprueba en el cotizador; no se envía a Instagram.'};
    if(r.estado==='flete_pendiente')return {...r,motivo:'Flete pendiente. Subtotal de producto $'+new Intl.NumberFormat('es-CO').format(r.alertaPrivada.subtotalProducto)+' COP; no prometer total.'};
    return {estado:'revision',borrador:HOLD,motivo:'Cotizador no confirmó el precio'};
  };
}
module.exports={clasificar,crearCotizadorVeta};

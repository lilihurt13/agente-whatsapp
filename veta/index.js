'use strict';
// Veta: servicio que atiende Instagram de Hecho por Lili las 24 horas.
// Recibe mensajes y comentarios por webhook de Zernio, decide con Claude y
// avisa a Lili por Telegram. Variables: ver README.md.
const express = require('express');
const { Pool } = require('pg');
const nucleo = require('./nucleo');
const { crearVeta, firmaValida } = nucleo;
const { crearIA } = require('./ia');
const { crearLector, crearDiario } = require('./diario-editorial');
const { crearCotizadorVeta } = require('./cotizador-veta');

const E = process.env;
const ZERNIO = 'https://api.zernio.com/v2';

function falta(nombres) { return nombres.filter(function(n) { return !E[n]; }); }

const pool = new Pool({ connectionString: E.DATABASE_URL, ssl: E.DATABASE_URL && /sslmode=require/.test(E.DATABASE_URL) ? { rejectUnauthorized: false } : false });

async function zernioFetch(metodo, ruta, cuerpo, clave) {
  const h = { Authorization: 'Bearer ' + E.ZERNIO_API_KEY, 'Content-Type': 'application/json' };
  // Zernio exige Idempotency-Key en todo envío (POST); uno nuevo por envío.
  if (metodo !== 'GET') h['Idempotency-Key'] = clave || require('node:crypto').randomUUID();
  const r = await fetch(ZERNIO + ruta, { method: metodo, headers: h, body: cuerpo ? JSON.stringify(cuerpo) : undefined });
  const texto = await r.text();
  if (!r.ok) throw new Error('Zernio ' + r.status + ': ' + texto.slice(0, 300));
  return texto ? JSON.parse(texto) : {};
}

const zernio = {
  enviarDM: function(conversacion, texto) { return zernioFetch('POST', '/messages', { conversationId: conversacion, message: texto }); },
  conversacion: function(id) { return zernioFetch('GET', '/conversations/' + encodeURIComponent(id)); },
  responderComentario: function(idComentario, texto) { return zernioFetch('POST', '/comments/' + encodeURIComponent(idComentario) + '/replies', { text: texto }); }
};

const TG = 'https://api.telegram.org/bot' + E.VETA_TELEGRAM_TOKEN;
const telegram = {
  // opciones: { botones: [[{text, callback_data}]] } o { forzarRespuesta: true }
  enviar: async function(texto, opciones) {
    if (!E.VETA_TELEGRAM_TOKEN || !E.TELEGRAM_CHAT_ID) { console.log('[veta] (sin Telegram) ' + texto); return null; }
    const cuerpo = { chat_id: E.TELEGRAM_CHAT_ID, text: texto.slice(0, 4000), disable_web_page_preview: true };
    if (opciones && opciones.botones) cuerpo.reply_markup = { inline_keyboard: opciones.botones };
    if (opciones && opciones.forzarRespuesta) cuerpo.reply_markup = { force_reply: true, input_field_placeholder: 'Tu respuesta para el cliente' };
    try {
      const r = await fetch(TG + '/sendMessage', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(cuerpo) });
      const j = await r.json();
      if (!j.ok) { console.error('[veta] Telegram rechazó el mensaje: ' + j.error_code + ' ' + j.description); return null; }
      return j.result.message_id;
    } catch (e) { console.error('[veta] Telegram no respondió:', e.message); return null; }
  },
  llamar: async function(metodo, cuerpo) {
    try {
      const r = await fetch(TG + '/' + metodo, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(cuerpo) });
      const j = await r.json();
      if (!j.ok) console.error('[veta] Telegram ' + metodo + ': ' + j.description);
      return j;
    } catch (e) { console.error('[veta] Telegram ' + metodo + ':', e.message); return null; }
  }
};

const veta = crearVeta({
  db: pool, zernio: zernio, telegram: telegram,
  cotizadorVeta: crearCotizadorVeta(),
  ia: crearIA({ modelo: E.VETA_MODELO }),
  config: {
    pausaHoras: parseFloat(E.VETA_PAUSA_HORAS || '12'),
    modoInicial: E.VETA_MODO || 'borrador',
    cuentasPruebaIniciales: E.VETA_CUENTAS_PRUEBA || '',
    recordarHoras: parseFloat(E.VETA_RECORDAR_HORAS || '2')
  }
});

// Monitoreo editorial aislado: desactivado hasta validar una lectura real.
let diario = null;
async function arrancarDiario() {
  if (E.VETA_EDITORIAL_DIARIO !== '1') return;
  const organicos = (E.VETA_EDITORIAL_ORGANICOS || '').split(',').map(x => x.trim()).filter(Boolean);
  const candidato = crearDiario({
    pool, organicos,
    leer: crearLector({ cuenta:E.VETA_EDITORIAL_IG_ID, clave:E.ZERNIO_API_KEY, organicos }),
    enviar: E.VETA_EDITORIAL_AVISOS === '1' ? texto => telegram.enviar(texto) : undefined
  });
  await candidato.prepararTablas();
  diario = candidato;
  const zona = new Intl.DateTimeFormat('en-CA', {
    timeZone:'America/Bogota', year:'numeric', month:'2-digit', day:'2-digit',
    hour:'2-digit', minute:'2-digit', hourCycle:'h23'
  });
  let enCurso=false, ultimoDia='', reintento=0;
  async function revisarHora() {
    const ahora = new Date();
    const partes=Object.fromEntries(zona.formatToParts(ahora).map(({type,value})=>[type,value]));
    const dia=partes.year+'-'+partes.month+'-'+partes.day;
    if (enCurso || dia===ultimoDia || +ahora<reintento || Number(partes.hour)*60+Number(partes.minute)<570) return;
    enCurso=true;
    try { await diario.ejecutar(ahora); ultimoDia=dia; }
    catch { reintento=+ahora+7200000; console.error('[veta editorial] La revisión diaria no terminó.'); }
    finally { enCurso=false; }
  }
  setInterval(revisarHora, 15*60*1000);
  void revisarHora();
}

const app = express();
let ultimoEvento = null;

app.get('/salud', async function(req, res) {
  try {
    await pool.query('SELECT 1');
    res.json({ ok: true, modo: await veta.modo(), faltan: falta(['ZERNIO_API_KEY', 'ZERNIO_WEBHOOK_SECRET', 'ANTHROPIC_API_KEY', 'VETA_TELEGRAM_TOKEN', 'TELEGRAM_CHAT_ID']), ultimoEvento: ultimoEvento });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

app.post('/webhooks/zernio', express.raw({ type: '*/*', limit: '2mb' }), async function(req, res) {
  const cuerpo = req.body ? req.body.toString('utf8') : '';
  const id = req.get('webhook-id');
  if (!firmaValida(E.ZERNIO_WEBHOOK_SECRET, id, req.get('webhook-timestamp'), cuerpo, req.get('webhook-signature'))) {
    return res.status(401).send('firma inválida');
  }
  let evt;
  try { evt = JSON.parse(cuerpo); } catch (e) { return res.status(400).send('json inválido'); }
  res.status(200).send('ok');
  ultimoEvento = new Date().toISOString();
  try {
    const nuevo = await pool.query('INSERT INTO veta_eventos (id, tipo, payload) VALUES ($1, $2, $3) ON CONFLICT (id) DO NOTHING', [id, evt.type || evt.event || '', evt]);
    if (!nuevo.rowCount) return; // reintento ya procesado
    const r = await veta.procesarEvento(evt);
    await pool.query('UPDATE veta_eventos SET resultado = $2 WHERE id = $1', [id, r.accion]);
    console.log('[veta] ' + (evt.type || evt.event) + ' → ' + r.accion + (r.motivo ? ' (' + r.motivo + ')' : ''));
    if (r.accion === 'ignorado' && /^(message|comment)/.test(evt.type || evt.event || '')) {
      console.log('[veta] estructura del evento ignorado: ' + JSON.stringify(nucleo.forma(evt)));
    }
  } catch (e) {
    console.error('[veta] error procesando evento ' + id + ':', e.message);
    telegram.enviar('⚠️ Veta tuvo un error con un ' + (evt.type || 'evento') + ': ' + e.message.slice(0, 200));
  }
});

// Telegram: Veta lee las respuestas y comandos de Lili (consulta larga).
let desplazamiento = 0;
async function atenderBoton(cq) {
  const chat = cq.message && cq.message.chat && cq.message.chat.id;
  if (String(chat) !== String(E.TELEGRAM_CHAT_ID)) { await telegram.llamar('answerCallbackQuery', { callback_query_id: cq.id }); return; }
  let r;
  try { r = await veta.accionBoton(cq.data); }
  catch (e) { r = { texto: '⚠️ No pude hacerlo: ' + e.message.slice(0, 200), final: false }; }
  await telegram.llamar('answerCallbackQuery', { callback_query_id: cq.id, text: r.texto ? r.texto.slice(0, 180) : '' });
  if (r.final) await telegram.llamar('editMessageReplyMarkup', { chat_id: chat, message_id: cq.message.message_id, reply_markup: { inline_keyboard: [] } });
  if (r.texto) await telegram.enviar(r.texto);
}

async function escucharTelegram() {
  if (!E.VETA_TELEGRAM_TOKEN) return;
  try {
    const r = await fetch(TG + '/getUpdates?timeout=25&allowed_updates=' + encodeURIComponent('["message","callback_query"]') + '&offset=' + desplazamiento);
    const j = await r.json();
    if (!j.ok) { console.error('[veta] Telegram getUpdates: ' + j.description); await new Promise(function(ok) { setTimeout(ok, 30000); }); }
    for (const u of (j.result || [])) {
      desplazamiento = u.update_id + 1;
      if (u.callback_query) { await atenderBoton(u.callback_query); continue; }
      const m = u.message;
      if (!m || !m.text || String(m.chat.id) !== String(E.TELEGRAM_CHAT_ID)) continue;
      let resp;
      try {
        if (diario && /^\/contenido(?:@[a-z0-9_]+)?\s*$/i.test(m.text)) resp = await diario.ultimo();
        else if (diario && !m.reply_to_message && /^(ok|no|pausa)$/i.test(m.text.trim())) {
          resp = 'Usa los botones de la tarjeta o responde al mensaje de la conversación correcta.';
        }
        else if (m.reply_to_message) resp = await veta.respuestaDeLili(m.reply_to_message.message_id, m.text);
        else if (m.text.charAt(0) === '/') resp = await veta.comando(m.text);
        else resp = await veta.mensajeSuelto(m.text);
      } catch (e) { resp = '⚠️ No pude hacerlo: ' + e.message.slice(0, 200); }
      if (resp) await telegram.enviar(resp);
    }
  } catch (e) {
    console.error('[veta] Telegram:', e.message);
    await new Promise(function(ok) { setTimeout(ok, 10000); });
  }
  setImmediate(escucharTelegram);
}

// Al arrancar, vuelve a procesar los mensajes y comentarios de las últimas 6 horas
// que quedaron sin atender (p. ej. por un error ya corregido). Solo una vez por evento.
async function reprocesarRecientes() {
  const r = await pool.query("SELECT id, payload FROM veta_eventos WHERE (resultado IS NULL OR resultado = 'ignorado') " +
    "AND (tipo LIKE 'message.received%' OR tipo LIKE 'comment.received%') AND recibido_en > NOW() - INTERVAL '6 hours' ORDER BY recibido_en");
  for (const fila of r.rows) {
    try {
      const res = await veta.procesarEvento(fila.payload);
      await pool.query('UPDATE veta_eventos SET resultado = $2 WHERE id = $1', [fila.id, res.accion === 'ignorado' ? 'ignorado_final' : res.accion]);
      console.log('[veta] reprocesado ' + fila.id + ' → ' + res.accion + (res.motivo ? ' (' + res.motivo + ')' : ''));
      if (res.accion === 'ignorado') console.log('[veta] estructura: ' + JSON.stringify(nucleo.forma(fila.payload)));
    } catch (e) { console.error('[veta] no pude reprocesar ' + fila.id + ': ' + e.message); }
  }
}

async function arrancar() {
  const f = falta(['DATABASE_URL', 'ZERNIO_API_KEY', 'ZERNIO_WEBHOOK_SECRET', 'ANTHROPIC_API_KEY', 'VETA_TELEGRAM_TOKEN', 'TELEGRAM_CHAT_ID']);
  if (f.length) console.warn('[veta] faltan variables: ' + f.join(', '));
  await veta.asegurarTablas();
  await pool.query("DELETE FROM veta_eventos WHERE recibido_en < NOW() - INTERVAL '30 days'");
  await reprocesarRecientes();
  app.listen(E.PORT || 3000, function() { console.log('[veta] escuchando en el puerto ' + (E.PORT || 3000) + ' · modo ' + (E.VETA_MODO || 'borrador')); });
  escucharTelegram();
  void arrancarDiario().catch(() => console.error('[veta editorial] No se habilitó la revisión diaria.'));
  setInterval(function() { veta.recordarPendientes().catch(function(e) { console.error('[veta] recordatorio:', e.message); }); }, 15 * 60 * 1000);
  telegram.enviar('🟣 Veta se encendió. Escríbeme /estado o /ayuda.');
}

if (require.main === module) arrancar().catch(function(e) { console.error('[veta] no pudo arrancar:', e); process.exit(1); });

module.exports = { app };

'use strict';
// Lógica de Veta, independiente de la red: recibe eventos de Zernio ya
// verificados, decide con la IA y responde o escala a Lili por Telegram.
// Las dependencias (db, zernio, telegram, ia) se inyectan para poder probarla.

const crypto = require('node:crypto');

const ESQUEMA = [
  `CREATE TABLE IF NOT EXISTS veta_eventos (id TEXT PRIMARY KEY, tipo TEXT, recibido_en TIMESTAMPTZ DEFAULT NOW(), payload JSONB)`,
  `CREATE TABLE IF NOT EXISTS veta_mensajes (id SERIAL PRIMARY KEY, canal TEXT, conversacion TEXT, usuario TEXT,
     autor TEXT, texto TEXT, ref TEXT, creado_en TIMESTAMPTZ DEFAULT NOW())`,
  `CREATE INDEX IF NOT EXISTS veta_mensajes_conv ON veta_mensajes (conversacion, creado_en)`,
  `CREATE TABLE IF NOT EXISTS veta_conversaciones (conversacion TEXT PRIMARY KEY, canal TEXT, usuario TEXT,
     pausada_hasta TIMESTAMPTZ, recordado_en TIMESTAMPTZ, actualizado_en TIMESTAMPTZ DEFAULT NOW())`,
  `CREATE TABLE IF NOT EXISTS veta_pendientes (id SERIAL PRIMARY KEY, canal TEXT, conversacion TEXT, ref TEXT,
     usuario TEXT, texto_cliente TEXT, borrador TEXT, motivo TEXT, oportunidad TEXT, estado TEXT DEFAULT 'abierto',
     telegram_msg_id BIGINT, creado_en TIMESTAMPTZ DEFAULT NOW())`,
  `CREATE TABLE IF NOT EXISTS veta_conocimiento (id SERIAL PRIMARY KEY, pregunta TEXT, respuesta TEXT,
     activo BOOLEAN DEFAULT TRUE, creado_en TIMESTAMPTZ DEFAULT NOW())`,
  `CREATE TABLE IF NOT EXISTS veta_config (clave TEXT PRIMARY KEY, valor TEXT)`,
  `ALTER TABLE veta_eventos ADD COLUMN IF NOT EXISTS resultado TEXT`
];

// Un borrador con notas internas para Lili ([Lili: …], [precio …]) nunca puede salir a un cliente.
function tieneHuecos(texto) { return /\[[^\]]*\]|\{\{|\bLili:/.test(String(texto || '')); }

function primero() {
  for (let i = 0; i < arguments.length; i++) {
    const v = arguments[i];
    if (v !== undefined && v !== null && v !== '') return v;
  }
  return null;
}

// Convierte un evento de Zernio (v2, con tolerancia a v1) en algo simple.
function normalizarEvento(evt) {
  const tipo = String(primero(evt && evt.type, evt && evt.event) || '');
  const obj = (evt && evt.data && (evt.data.object || evt.data)) || evt || {};
  if (tipo.indexOf('comment') === 0) {
    const c = (obj.comment && typeof obj.comment === 'object') ? obj.comment : obj;
    const autor = c.author || c.from || c.user || {};
    const cuenta = primero(obj.accountId, obj.account && obj.account.id, c.accountId, evt.account && evt.account.id);
    const postPlat = primero(c.platformPostId, obj.platformPostId, c.post && c.post.platformPostId, c.postId);
    const idPlat = primero(c.platformCommentId, c.id);
    let idRespuesta = primero(c.id);
    if (idRespuesta && String(idRespuesta).indexOf(':') < 0 && cuenta && postPlat) {
      idRespuesta = [cuenta, postPlat, idPlat].map(function(p) { return encodeURIComponent(String(p)); }).join(':');
    }
    return {
      tipo: 'comentario', idComentario: idRespuesta, plataforma: primero(c.platform, obj.platform, 'instagram'),
      texto: primero(c.text, c.content, c.message, c.body) || '',
      usuario: primero(autor.username, autor.name, c.username, c.authorUsername) || 'desconocido',
      postId: postPlat, enlace: primero(c.permalink, c.postUrl, obj.post && obj.post.permalink)
    };
  }
  if (tipo.indexOf('message') === 0) {
    // En v2, data.object ES el mensaje y su texto viene en `message` (cadena).
    const m = (obj.message && typeof obj.message === 'object') ? obj.message : obj;
    const remitente = (typeof m.sender === 'object' && m.sender) || (typeof m.from === 'object' && m.from) ||
      (typeof obj.sender === 'object' && obj.sender) || {};
    const conv = primero(m.conversationId, obj.conversationId, obj.conversation && obj.conversation.id,
      m.conversation && m.conversation.id);
    let direccion = primero(m.direction, obj.direction);
    if (!direccion) direccion = tipo === 'message.sent' ? 'outgoing' : 'incoming';
    return {
      tipo: direccion === 'outgoing' ? 'salida' : 'entrada', evento: tipo, conversacion: conv,
      plataforma: primero(m.platform, obj.platform, obj.account && obj.account.platform) || 'instagram',
      texto: primero(m.text, m.content, typeof m.message === 'string' ? m.message : null, m.body) || '',
      usuario: primero(remitente.username, m.senderUsername, obj.participant && obj.participant.username,
        obj.participantUsername, remitente.name, m.senderName) || 'desconocido',
      // true solo si es el @usuario real (no el nombre visible, que puede repetirse entre personas)
      usuarioSeguro: !!primero(remitente.username, m.senderUsername, obj.participant && obj.participant.username, obj.participantUsername),
      idMensaje: primero(m.id, m.messageId, m.platformMessageId, obj.zernioMessageId),
      adjunto: !!(m.attachments && m.attachments.length),
      standby: !!(m.metadata && m.metadata.standby)
    };
  }
  return { tipo: 'otro', evento: tipo };
}

function crearVeta(dep) {
  const db = dep.db, zernio = dep.zernio, telegram = dep.telegram, ia = dep.ia;
  const log = dep.log || console;
  const cfg = Object.assign({ pausaHoras: 12, cuentaPropia: 'hechoporlili', recordarHoras: 2 }, dep.config || {});
  const ahora = dep.ahora || function() { return new Date(); };
  const enviadosRecientes = []; // {conversacion, texto, en}

  async function asegurarTablas() { for (const q of ESQUEMA) await db.query(q); }

  async function config(clave, porDefecto) {
    const r = await db.query('SELECT valor FROM veta_config WHERE clave = $1', [clave]);
    return r.rows.length ? r.rows[0].valor : porDefecto;
  }
  async function fijarConfig(clave, valor) {
    await db.query('INSERT INTO veta_config (clave, valor) VALUES ($1, $2) ON CONFLICT (clave) DO UPDATE SET valor = $2', [clave, valor]);
  }
  async function modo() { return config('modo', cfg.modoInicial || 'borrador'); }
  async function cuentasPrueba() {
    const v = await config('cuentas_prueba', cfg.cuentasPruebaIniciales || '');
    return v.split(',').map(function(s) { return s.trim().replace(/^@/, '').toLowerCase(); }).filter(Boolean);
  }

  async function guardarMensaje(m) {
    await db.query('INSERT INTO veta_mensajes (canal, conversacion, usuario, autor, texto, ref) VALUES ($1,$2,$3,$4,$5,$6)',
      [m.canal, m.conversacion, m.usuario, m.autor, m.texto, m.ref || null]);
    await db.query(
      'INSERT INTO veta_conversaciones (conversacion, canal, usuario) VALUES ($1,$2,$3) ' +
      'ON CONFLICT (conversacion) DO UPDATE SET actualizado_en = NOW(), usuario = COALESCE(EXCLUDED.usuario, veta_conversaciones.usuario)',
      [m.conversacion, m.canal, m.usuario]);
  }

  async function estaPausada(conversacion) {
    const r = await db.query('SELECT pausada_hasta FROM veta_conversaciones WHERE conversacion = $1', [conversacion]);
    const h = r.rows.length && r.rows[0].pausada_hasta;
    return !!(h && new Date(h) > ahora());
  }
  async function pausar(conversacion, horas) {
    const hasta = new Date(ahora().getTime() + horas * 3600 * 1000);
    await db.query('UPDATE veta_conversaciones SET pausada_hasta = $2 WHERE conversacion = $1', [conversacion, hasta]);
    return hasta;
  }

  async function historial(conversacion) {
    const r = await db.query('SELECT autor, texto FROM veta_mensajes WHERE conversacion = $1 ORDER BY creado_en DESC, id DESC LIMIT 12', [conversacion]);
    return r.rows.reverse();
  }
  async function aprendido() {
    const r = await db.query('SELECT id, pregunta, respuesta FROM veta_conocimiento WHERE activo ORDER BY id DESC LIMIT 60');
    return r.rows;
  }

  function fueEnviadoPorVeta(conversacion, texto) {
    const limite = ahora().getTime() - 5 * 60 * 1000;
    return enviadosRecientes.some(function(e) { return e.conversacion === conversacion && e.texto.trim() === String(texto).trim() && e.en > limite; });
  }

  async function enviar(canal, destino, texto, usuario) {
    if (tieneHuecos(texto)) throw new Error('el texto tiene datos por completar entre corchetes; no lo envío');
    if (canal === 'dm') {
      enviadosRecientes.push({ conversacion: destino, texto: texto, en: ahora().getTime() });
      if (enviadosRecientes.length > 200) enviadosRecientes.shift();
      await zernio.enviarDM(destino, texto);
    } else {
      await zernio.responderComentario(destino, texto);
    }
    await guardarMensaje({ canal: canal, conversacion: destino, usuario: usuario, autor: 'veta', texto: texto });
  }

  function etiquetaCanal(canal) { return canal === 'dm' ? 'mensaje directo' : 'comentario'; }

  async function alertarLili(p) {
    const lineas = [
      (p.oportunidad === 'alta' ? '🔥 ' : '🟣 ') + 'Veta · ' + etiquetaCanal(p.canal) + ' de @' + p.usuario,
      'Cliente: «' + p.texto_cliente.slice(0, 600) + '»',
      'Por qué te aviso: ' + (p.motivo || 'necesito tu confirmación'),
      p.oportunidad && p.oportunidad !== 'ninguna' ? 'Oportunidad de venta: ' + p.oportunidad : null,
      p.borrador ? 'Borrador: «' + p.borrador + '»' : null,
      '',
      tieneHuecos(p.borrador)
        ? '✍️ El borrador tiene datos por completar [ ], así que «ok» no lo envía. Responde a ESTE mensaje con el texto final (lo envío y lo aprendo) · no = lo descarto · pausa = la atiendes tú.'
        : 'Responde a ESTE mensaje: ok = envío el borrador · no = lo descarto · pausa = la atiendes tú · o escribe tu respuesta y la envío y la aprendo.'
    ].filter(function(l) { return l !== null; });
    const msgId = await telegram.enviar(lineas.join('\n'));
    if (msgId) await db.query('UPDATE veta_pendientes SET telegram_msg_id = $2 WHERE id = $1', [p.id, msgId]);
  }

  async function crearPendiente(datos) {
    const r = await db.query(
      'INSERT INTO veta_pendientes (canal, conversacion, ref, usuario, texto_cliente, borrador, motivo, oportunidad) ' +
      'VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id',
      [datos.canal, datos.conversacion, datos.ref || null, datos.usuario, datos.texto_cliente, datos.borrador || '', datos.motivo || '', datos.oportunidad || '']);
    const p = Object.assign({ id: r.rows[0].id }, datos);
    await alertarLili(p);
    return p;
  }

  // Núcleo: un mensaje o comentario de un cliente.
  async function atender(canal, conversacion, destinoRespuesta, usuario, texto, extra) {
    await guardarMensaje({ canal: canal, conversacion: conversacion, usuario: usuario, autor: 'cliente', texto: texto, ref: extra && extra.ref });
    if (await estaPausada(conversacion)) { log.log('[veta] conversación en pausa (la atiende Lili): ' + conversacion); return { accion: 'pausada' }; }

    const esPrueba = (await cuentasPrueba()).indexOf(String(usuario).toLowerCase()) >= 0;
    const modoActual = await modo();
    const puedeEnviarSola = modoActual === 'auto' || esPrueba;

    let decision;
    try {
      decision = await ia.decidir({ canal: canal, usuario: usuario, texto: texto, historial: await historial(conversacion), aprendido: await aprendido(), extra: extra || {} });
    } catch (e) {
      log.error('[veta] la IA falló:', e.message);
      decision = { accion: 'escalar', respuesta: '', motivo: 'no pude analizar el mensaje (' + e.message.slice(0, 80) + ')', oportunidad: 'desconocida', mensaje_espera: '' };
    }

    if (decision.accion === 'ignorar') return { accion: 'ignorar' };

    if (decision.accion === 'responder' && tieneHuecos(decision.respuesta)) {
      decision = Object.assign({}, decision, { accion: 'escalar', motivo: 'el borrador tiene datos por completar' });
    }
    if (decision.accion === 'responder' && decision.respuesta && puedeEnviarSola) {
      await enviar(canal, destinoRespuesta, decision.respuesta, usuario);
      if (decision.oportunidad === 'alta' || esPrueba) {
        await telegram.enviar((esPrueba ? '🧪 Veta · prueba · ' : '🔥 Veta · oportunidad en ') + etiquetaCanal(canal) + ' de @' + usuario +
          ': «' + texto.slice(0, 300) + '»\nRespondí' + (canal === 'comentario' ? ' en público' : '') + ': «' + decision.respuesta + '»');
      }
      return { accion: 'respondida', decision: decision };
    }

    if (decision.accion === 'escalar' && decision.mensaje_espera && !tieneHuecos(decision.mensaje_espera) && puedeEnviarSola && canal === 'dm') {
      await enviar(canal, destinoRespuesta, decision.mensaje_espera, usuario);
    }
    await crearPendiente({
      canal: canal, conversacion: conversacion, ref: destinoRespuesta, usuario: usuario, texto_cliente: texto,
      borrador: decision.respuesta, motivo: decision.accion === 'responder' ? 'modo borrador: revisa antes de enviar' : decision.motivo,
      oportunidad: decision.oportunidad
    });
    return { accion: 'escalada', decision: decision };
  }

  async function procesarEvento(evt) {
    const e = normalizarEvento(evt);
    if (e.tipo === 'entrada') {
      if (e.plataforma !== 'instagram') return { accion: 'ignorado', motivo: 'plataforma ' + e.plataforma };
      if (!e.conversacion) return { accion: 'ignorado', motivo: 'sin conversación' };
      if (e.standby) return { accion: 'ignorado', motivo: 'standby (otra app controla el hilo)' };
      const texto = e.texto || (e.adjunto ? '[el cliente envió una imagen o archivo]' : '');
      if (!texto) return { accion: 'ignorado', motivo: 'sin texto' };
      let usuario = e.usuario;
      if (!e.usuarioSeguro && zernio.conversacion) {
        // v2 trae el nombre visible; el @usuario se lee de la conversación en Zernio.
        try {
          const c = await zernio.conversacion(e.conversacion);
          const o = (c && c.data) || c || {};
          if (o.participantUsername) usuario = o.participantUsername;
        } catch (err) { log.error('[veta] no pude leer el @usuario de ' + e.conversacion + ': ' + err.message); }
      }
      return atender('dm', e.conversacion, e.conversacion, usuario, texto, {});
    }
    if (e.tipo === 'salida') {
      if (!e.conversacion || fueEnviadoPorVeta(e.conversacion, e.texto)) return { accion: 'propio' };
      // Lili escribió desde Instagram: Veta se aparta de esa conversación.
      await guardarMensaje({ canal: 'dm', conversacion: e.conversacion, usuario: null, autor: 'lili', texto: e.texto });
      const hasta = await pausar(e.conversacion, cfg.pausaHoras);
      await db.query("UPDATE veta_pendientes SET estado = 'atendido_por_lili' WHERE conversacion = $1 AND estado = 'abierto'", [e.conversacion]);
      log.log('[veta] Lili tomó la conversación ' + e.conversacion + ' hasta ' + hasta.toISOString());
      return { accion: 'pausada_por_lili' };
    }
    if (e.tipo === 'comentario') {
      if (e.plataforma !== 'instagram' || !e.idComentario || !e.texto) return { accion: 'ignorado' };
      if (String(e.usuario).toLowerCase() === cfg.cuentaPropia) return { accion: 'propio' };
      return atender('comentario', 'comentario:' + e.idComentario, e.idComentario, e.usuario, e.texto, { ref: e.postId, enlace: e.enlace });
    }
    return { accion: 'ignorado' };
  }

  // "ok", "no" o "pausa" escritos sin responder a la alerta: se aplican solo si hay
  // exactamente una alerta abierta; si hay varias, se pide responder a la alerta.
  async function mensajeSuelto(texto) {
    const t = texto.trim();
    const ayuda = 'Para responder a un cliente, responde a su alerta (mantén pulsado el mensaje → Responder). /ayuda para ver comandos.';
    if (!/^(ok|no|pausa)$/i.test(t)) return ayuda;
    const r = await db.query("SELECT telegram_msg_id FROM veta_pendientes WHERE estado = 'abierto' AND telegram_msg_id IS NOT NULL");
    if (r.rows.length === 1) return respuestaDeLili(r.rows[0].telegram_msg_id, t);
    if (!r.rows.length) return 'No hay alertas esperando tu decisión.';
    return 'Hay ' + r.rows.length + ' alertas abiertas: responde directamente a la que corresponde (mantén pulsado → Responder).';
  }

  // Respuesta de Lili en Telegram a una alerta.
  async function respuestaDeLili(telegramMsgId, texto) {
    const r = await db.query("SELECT * FROM veta_pendientes WHERE telegram_msg_id = $1", [telegramMsgId]);
    if (!r.rows.length) return 'No encontré a qué conversación corresponde. Responde directamente a la alerta.';
    const p = r.rows[0];
    if (p.estado !== 'abierto') return 'Esa conversación ya estaba cerrada (' + p.estado + ').';
    const t = texto.trim();
    const cerrar = function(estado) { return db.query('UPDATE veta_pendientes SET estado = $2 WHERE id = $1', [p.id, estado]); };
    if (/^ok$/i.test(t)) {
      if (!p.borrador) return 'No hay borrador para enviar. Escribe tu respuesta.';
      if (tieneHuecos(p.borrador)) return '✍️ No lo envío: el borrador tiene datos por completar entre [ ]. Responde a la alerta con el texto final y lo envío.';
      await enviar(p.canal, p.ref, p.borrador, p.usuario); await cerrar('enviado');
      return '✅ Enviado a @' + p.usuario + '.';
    }
    if (/^no$/i.test(t)) { await cerrar('descartado'); return 'Descartado. No respondo nada.'; }
    if (/^pausa$/i.test(t)) {
      await pausar(p.conversacion, cfg.pausaHoras); await cerrar('atendido_por_lili');
      return 'Listo, no intervengo en la conversación con @' + p.usuario + ' durante ' + cfg.pausaHoras + ' h.';
    }
    await enviar(p.canal, p.ref, t, p.usuario); await cerrar('enviado');
    const k = await db.query('INSERT INTO veta_conocimiento (pregunta, respuesta) VALUES ($1, $2) RETURNING id', [p.texto_cliente, t]);
    return '✅ Enviado a @' + p.usuario + ' y aprendido (n.º ' + k.rows[0].id + '; /olvidar ' + k.rows[0].id + ' para borrarlo).';
  }

  async function conversacionesPendientes() {
    const r = await db.query(
      "SELECT DISTINCT ON (m.conversacion) m.conversacion, m.canal, m.usuario, m.autor, m.texto, m.creado_en, c.pausada_hasta " +
      "FROM veta_mensajes m JOIN veta_conversaciones c ON c.conversacion = m.conversacion " +
      "ORDER BY m.conversacion, m.creado_en DESC, m.id DESC");
    return r.rows.filter(function(x) { return x.autor === 'cliente'; });
  }

  async function comando(texto) {
    const partes = texto.trim().split(/\s+/);
    const cmd = partes[0].toLowerCase().replace(/@.*$/, '');
    const arg = partes.slice(1).join(' ').trim();
    if (cmd === '/modo') {
      if (arg !== 'auto' && arg !== 'borrador') return 'Modo actual: ' + (await modo()) + '. Usa /modo auto o /modo borrador.';
      await fijarConfig('modo', arg);
      return arg === 'auto' ? 'Modo automático: respondo sola lo que sé y te aviso lo demás.' : 'Modo borrador: te muestro cada respuesta antes de enviarla.';
    }
    if (cmd === '/prueba' || cmd === '/quitarprueba') {
      const u = arg.replace(/^@/, '').toLowerCase();
      if (!u) return 'Cuentas de prueba: ' + ((await cuentasPrueba()).join(', ') || 'ninguna');
      let lista = await cuentasPrueba();
      lista = cmd === '/prueba' ? Array.from(new Set(lista.concat([u]))) : lista.filter(function(x) { return x !== u; });
      await fijarConfig('cuentas_prueba', lista.join(','));
      return 'Cuentas de prueba (respondo sola aunque esté en modo borrador): ' + (lista.join(', ') || 'ninguna');
    }
    if (cmd === '/pendientes') {
      const ps = await conversacionesPendientes();
      const ab = await db.query("SELECT id, usuario, canal, texto_cliente FROM veta_pendientes WHERE estado = 'abierto' ORDER BY id DESC LIMIT 15");
      const l = ['Conversaciones cuyo último mensaje es del cliente: ' + ps.length];
      ps.slice(0, 15).forEach(function(x) { l.push('· @' + x.usuario + ' (' + etiquetaCanal(x.canal) + '): «' + String(x.texto).slice(0, 80) + '»'); });
      l.push('Esperando tu decisión: ' + ab.rows.length);
      ab.rows.forEach(function(x) { l.push('· #' + x.id + ' @' + x.usuario + ': «' + String(x.texto_cliente).slice(0, 80) + '»'); });
      return l.join('\n');
    }
    if (cmd === '/reanudar') {
      const u = arg.replace(/^@/, '');
      const r = await db.query('UPDATE veta_conversaciones SET pausada_hasta = NULL WHERE lower(usuario) = lower($1) RETURNING conversacion', [u]);
      return r.rowCount ? 'Vuelvo a atender a @' + u + '.' : 'No encontré conversaciones de @' + u + '.';
    }
    if (cmd === '/aprendido') {
      const k = await aprendido();
      if (!k.length) return 'Aún no tengo respuestas aprendidas.';
      return k.slice(0, 10).map(function(x) { return '#' + x.id + ' «' + x.pregunta.slice(0, 60) + '» → «' + x.respuesta.slice(0, 100) + '»'; }).join('\n');
    }
    if (cmd === '/olvidar') {
      const r = await db.query('UPDATE veta_conocimiento SET activo = FALSE WHERE id = $1', [parseInt(arg, 10) || 0]);
      return r.rowCount ? 'Olvidado.' : 'No encontré ese número.';
    }
    if (cmd === '/estado') {
      const n = await db.query("SELECT count(*)::int AS n FROM veta_mensajes WHERE autor = 'cliente' AND creado_en > NOW() - INTERVAL '24 hours'");
      const e = await db.query("SELECT count(*)::int AS n FROM veta_pendientes WHERE estado = 'abierto'");
      return 'Veta activa. Modo: ' + (await modo()) + '. Cuentas de prueba: ' + ((await cuentasPrueba()).join(', ') || 'ninguna') +
        '. Mensajes de clientes en 24 h: ' + n.rows[0].n + '. Esperando tu decisión: ' + e.rows[0].n + '.';
    }
    return 'Comandos: /estado · /pendientes · /modo auto|borrador · /prueba usuario · /quitarprueba usuario · /reanudar usuario · /aprendido · /olvidar n\nPara responder a un cliente, responde a su alerta.';
  }

  // Recordatorio: conversaciones sin respuesta hace más de N horas (una vez).
  async function recordarPendientes() {
    const ps = await conversacionesPendientes();
    const limite = new Date(ahora().getTime() - cfg.recordarHoras * 3600 * 1000);
    const viejas = [];
    for (const x of ps) {
      if (new Date(x.creado_en) > limite) continue;
      const c = await db.query('SELECT recordado_en FROM veta_conversaciones WHERE conversacion = $1', [x.conversacion]);
      const rec = c.rows.length && c.rows[0].recordado_en;
      if (rec && new Date(rec) >= new Date(x.creado_en)) continue;
      viejas.push(x);
      await db.query('UPDATE veta_conversaciones SET recordado_en = NOW() WHERE conversacion = $1', [x.conversacion]);
    }
    if (viejas.length) {
      await telegram.enviar('⏰ Veta · ' + viejas.length + ' conversación(es) sin respuesta hace más de ' + cfg.recordarHoras + ' h:\n' +
        viejas.slice(0, 10).map(function(x) { return '· @' + x.usuario + ': «' + String(x.texto).slice(0, 80) + '»'; }).join('\n'));
    }
    return viejas.length;
  }

  return { asegurarTablas, procesarEvento, respuestaDeLili, mensajeSuelto, comando, recordarPendientes, conversacionesPendientes, modo, cuentasPrueba, _fueEnviadoPorVeta: fueEnviadoPorVeta };
}

// Verificación de firma Standard Webhooks (v2 de Zernio).
function firmaValida(secreto, id, timestamp, cuerpo, cabeceraFirma, ahoraSeg) {
  if (!secreto || !id || !timestamp || !cabeceraFirma) return false;
  const t = parseInt(timestamp, 10);
  const now = ahoraSeg || Math.floor(Date.now() / 1000);
  if (!t || Math.abs(now - t) > 300) return false;
  const clave = secreto.indexOf('whsec_') === 0 ? Buffer.from(secreto.slice(6), 'base64') : Buffer.from(secreto, 'utf8');
  const esperada = crypto.createHmac('sha256', clave).update(id + '.' + timestamp + '.' + cuerpo).digest('base64');
  return String(cabeceraFirma).split(' ').some(function(f) {
    const v = f.indexOf(',') >= 0 ? f.split(',')[1] : f;
    const a = Buffer.from(v || ''), b = Buffer.from(esperada);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  });
}

// Estructura de un evento sin valores (para diagnosticar sin exponer datos de clientes).
function forma(v, prof) {
  prof = prof || 0;
  if (v === null || typeof v !== 'object') return typeof v;
  if (prof > 3) return Array.isArray(v) ? '[…]' : '{…}';
  if (Array.isArray(v)) return v.length ? [forma(v[0], prof + 1)] : [];
  const o = {};
  Object.keys(v).forEach(function(k) { o[k] = forma(v[k], prof + 1); });
  return o;
}

module.exports = { crearVeta, tieneHuecos, normalizarEvento, firmaValida, forma, ESQUEMA };

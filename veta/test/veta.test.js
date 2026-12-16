'use strict';
// Pruebas de Veta contra un Postgres real (TEST_DATABASE_URL) con Zernio,
// Telegram y la IA simulados. Sin TEST_DATABASE_URL se omiten las de BD.
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const { Pool } = require('pg');
const { crearVeta, normalizarEvento, firmaValida } = require('../nucleo');

const URL = process.env.TEST_DATABASE_URL;

function dobles(decisiones) {
  const enviados = [], alertas = [], botones = [];
  let n = 100;
  return {
    enviados, alertas, botones,
    zernio: {
      enviarDM: async function(c, t) { enviados.push({ tipo: 'dm', destino: c, texto: t }); return { messageId: 'm' + (n++) }; },
      responderComentario: async function(c, t) { enviados.push({ tipo: 'comentario', destino: c, texto: t }); return {}; },
      conversacion: async function(id) { return { id: id, participantName: 'Liliana Hurtado', participantUsername: 'lilihurt' }; }
    },
    telegram: { enviar: async function(t, o) { alertas.push(t); botones.push(o && o.botones ? o.botones : (o && o.forzarRespuesta ? 'forzar' : null)); return n++; } },
    ia: { decidir: async function(ctx) { const d = decisiones.shift(); if (typeof d === 'function') return d(ctx); return d; } }
  };
}

function dm(conv, usuario, texto, extra) {
  return Object.assign({ type: 'message.received', data: { object: { conversationId: conv, platform: 'instagram', direction: 'incoming', text: texto, sender: { username: usuario } } } }, extra || {});
}

test('normaliza mensajes, salidas y comentarios (v2 y v1)', function() {
  const a = normalizarEvento(dm('c1', 'ana', 'hola'));
  assert.deepStrictEqual([a.tipo, a.conversacion, a.usuario, a.texto], ['entrada', 'c1', 'ana', 'hola']);
  const v1 = normalizarEvento({ event: 'message.received', message: { conversationId: 'c2', platform: 'instagram', direction: 'incoming', text: 'precio?', sender: { username: 'beto' } } });
  assert.strictEqual(v1.conversacion, 'c2');
  const s = normalizarEvento({ type: 'message.sent', data: { object: { conversationId: 'c1', text: 'yo' } } });
  assert.strictEqual(s.tipo, 'salida');
  const c = normalizarEvento({ type: 'comment.received', data: { object: { accountId: 'acc', platformPostId: 'p1', id: '99', text: '¿precio?', author: { username: 'cami' } } } });
  assert.deepStrictEqual([c.tipo, c.idComentario, c.usuario], ['comentario', 'acc:p1:99', 'cami']);
  // v2 real: el texto viene en `message` (cadena) y el remitente en senderName/senderUsername.
  const r = normalizarEvento({ type: 'message.received', data: { object: { id: 'm1', type: 'message', conversationId: 'c9',
    accountId: 'acc', message: 'Hola, ¿cuánto vale una repisa de 100 cm?', senderId: '1', senderName: 'lili', direction: 'incoming', attachments: [] } } });
  assert.deepStrictEqual([r.tipo, r.conversacion, r.usuario, r.texto], ['entrada', 'c9', 'lili', 'Hola, ¿cuánto vale una repisa de 100 cm?']);
});

test('firma Standard Webhooks', function() {
  const secreto = 'whsec_' + Buffer.from('clave-de-prueba-solo-local-32byt').toString('base64');
  const id = 'evt_1', ts = String(Math.floor(Date.now() / 1000)), body = '{"a":1}';
  const sig = crypto.createHmac('sha256', Buffer.from(secreto.slice(6), 'base64')).update(id + '.' + ts + '.' + body).digest('base64');
  assert.ok(firmaValida(secreto, id, ts, body, 'v1,' + sig));
  assert.ok(!firmaValida(secreto, id, ts, body + ' ', 'v1,' + sig));
  assert.ok(!firmaValida(secreto, id, String(parseInt(ts, 10) - 1000), body, 'v1,' + sig));
});

test('flujo completo con base de datos', { skip: !URL && 'sin TEST_DATABASE_URL' }, async function(t) {
  const pool = new Pool({ connectionString: URL });
  t.after(function() { return pool.end(); });
  await pool.query('DROP TABLE IF EXISTS veta_eventos, veta_mensajes, veta_conversaciones, veta_pendientes, veta_conocimiento, veta_config, veta_tg');

  const respuesta = { accion: 'responder', respuesta: 'La de 60 cm queda en $220.000 😊', mensaje_espera: '', motivo: 'precio de tabla', oportunidad: 'media' };
  const escala = { accion: 'escalar', respuesta: 'Borrador [precio lo confirma Lili]', mensaje_espera: 'Déjame confirmarlo con Lili 😊', motivo: 'medida personalizada', oportunidad: 'alta' };
  const decisiones = [];
  const d = dobles(decisiones);
  const veta = crearVeta({ db: pool, zernio: d.zernio, telegram: d.telegram, ia: d.ia, config: { pausaHoras: 12 }, log: { log: function() {}, error: function() {} } });
  await veta.asegurarTablas();

  await t.test('modo borrador: no envía a clientes, alerta a Lili', async function() {
    decisiones.push(respuesta);
    const r = await veta.procesarEvento(dm('c1', 'cliente1', '¿precio repisa 60?'));
    assert.strictEqual(r.accion, 'escalada');
    assert.strictEqual(d.enviados.length, 0);
    assert.match(d.alertas.pop(), /cliente1[\s\S]*Borrador: «La de 60 cm/);
  });

  await t.test('Lili responde "ok" y se envía el borrador', async function() {
    const p = (await pool.query("SELECT telegram_msg_id FROM veta_pendientes WHERE usuario = 'cliente1'")).rows[0];
    const r = await veta.respuestaDeLili(p.telegram_msg_id, 'ok');
    assert.match(r, /Enviado/);
    assert.deepStrictEqual(d.enviados.pop(), { tipo: 'dm', destino: 'c1', texto: respuesta.respuesta });
  });

  await t.test('cuenta de prueba: responde sola en modo borrador', async function() {
    assert.match(await veta.comando('/prueba @MiPrueba'), /miprueba/);
    decisiones.push(respuesta);
    const r = await veta.procesarEvento(dm('c2', 'MiPrueba', '¿precio repisa 60?'));
    assert.strictEqual(r.accion, 'respondida');
    assert.strictEqual(d.enviados.pop().texto, respuesta.respuesta);
  });

  await t.test('escala lo que no sabe, con mensaje de espera, y aprende la respuesta de Lili', async function() {
    decisiones.push(escala);
    const r = await veta.procesarEvento(dm('c2', 'MiPrueba', '¿y una de 137 cm?'));
    assert.strictEqual(r.accion, 'escalada');
    assert.strictEqual(d.enviados.pop().texto, escala.mensaje_espera);
    assert.match(d.alertas.pop(), /🔥[\s\S]*137 cm/);
    const p = (await pool.query("SELECT telegram_msg_id FROM veta_pendientes WHERE estado = 'abierto'")).rows[0];
    const resp = await veta.respuestaDeLili(p.telegram_msg_id, 'La de 137 cm queda en $380.000');
    assert.match(resp, /aprendido/);
    assert.strictEqual(d.enviados.pop().texto, 'La de 137 cm queda en $380.000');
    let ctxVisto;
    decisiones.push(function(ctx) { ctxVisto = ctx; return respuesta; });
    await veta.procesarEvento(dm('c3', 'MiPrueba', 'otra pregunta'));
    d.enviados.pop();
    assert.ok(ctxVisto.aprendido.some(function(k) { return /137/.test(k.respuesta); }));
  });

  await t.test('si Lili escribe desde Instagram, Veta se aparta de esa conversación', async function() {
    await veta.procesarEvento({ type: 'message.sent', data: { object: { conversationId: 'c2', direction: 'outgoing', text: 'Hola, soy Lili' } } });
    const r = await veta.procesarEvento(dm('c2', 'MiPrueba', 'gracias'));
    assert.strictEqual(r.accion, 'pausada');
    assert.match(await veta.comando('/reanudar MiPrueba'), /Vuelvo/);
  });

  await t.test('sus propios mensajes enviados no pausan la conversación', async function() {
    decisiones.push(respuesta);
    await veta.procesarEvento(dm('c4', 'MiPrueba', '¿precio?'));
    const enviado = d.enviados.pop();
    const r = await veta.procesarEvento({ type: 'message.sent', data: { object: { conversationId: 'c4', direction: 'outgoing', text: enviado.texto } } });
    assert.strictEqual(r.accion, 'propio');
  });

  await t.test('comentarios: responde en el hilo e ignora los de la propia cuenta', async function() {
    decisiones.push({ accion: 'responder', respuesta: '¡Gracias! Te escribo por mensaje 😊', mensaje_espera: '', motivo: '', oportunidad: 'baja' });
    await veta.comando('/modo auto');
    const evt = { type: 'comment.received', data: { object: { accountId: 'acc', platformPostId: 'p1', id: '7', text: '¿Cuánto vale?', author: { username: 'cami' } } } };
    assert.strictEqual((await veta.procesarEvento(evt)).accion, 'respondida');
    assert.deepStrictEqual(d.enviados.pop(), { tipo: 'comentario', destino: 'acc:p1:7', texto: '¡Gracias! Te escribo por mensaje 😊' });
    const propio = { type: 'comment.received', data: { object: { accountId: 'acc', platformPostId: 'p1', id: '8', text: 'gracias', author: { username: 'hechoporlili' } } } };
    assert.strictEqual((await veta.procesarEvento(propio)).accion, 'propio');
    await veta.comando('/modo borrador');
  });

  await t.test('si la IA falla, escala sin responder al cliente', async function() {
    decisiones.push(function() { throw new Error('sin conexión'); });
    const r = await veta.procesarEvento(dm('c5', 'otra', 'hola'));
    assert.strictEqual(r.accion, 'escalada');
    assert.match(d.alertas.pop(), /no pude analizar/);
  });

  await t.test('pendientes y recordatorio', async function() {
    assert.strictEqual(await veta.comando('/pendientes'), null);
    assert.ok(d.alertas.some(function(a) { return /@otra/.test(a); }));
    await pool.query("UPDATE veta_mensajes SET creado_en = NOW() - INTERVAL '3 hours' WHERE conversacion = 'c5'");
    assert.strictEqual(await veta.recordarPendientes(), 1);
    assert.strictEqual(await veta.recordarPendientes(), 0);
  });
  await t.test('v2 con nombre visible: lee el @usuario en Zernio y reconoce la cuenta de prueba', async function() {
    await veta.comando('/prueba lilihurt');
    decisiones.push(respuesta);
    const antes = d.enviados.length;
    const r = await veta.procesarEvento({ type: 'message.received', data: { object: { id: 'mx', conversationId: 'c7', accountId: 'acc',
      message: '¿cuánto vale una repisa de 100 cm?', senderName: 'Liliana Hurtado', direction: 'incoming', attachments: [] } } });
    assert.strictEqual(r.accion, 'respondida');
    assert.strictEqual(d.enviados.length, antes + 1);
    assert.strictEqual(d.enviados[d.enviados.length - 1].destino, 'c7');
  });

  await t.test('"ok" sin responder a la alerta: solo si hay una sola abierta', async function() {
    assert.match(await veta.mensajeSuelto('hola'), /responde a su alerta/);
    await pool.query("UPDATE veta_pendientes SET estado = 'descartado' WHERE estado = 'abierto'");
    assert.match(await veta.mensajeSuelto('ok'), /No hay alertas/);
    decisiones.push(respuesta);
    await veta.procesarEvento(dm('c8', 'cliente8', '¿precio repisa 60?'));
    const antes = d.enviados.length;
    assert.match(await veta.mensajeSuelto('Ok'), /Enviado a @cliente8/);
    assert.strictEqual(d.enviados.length, antes + 1);
  });
  await t.test('un borrador con [ ] nunca se envía: ni con ok ni solo', async function() {
    await pool.query("UPDATE veta_pendientes SET estado = 'descartado' WHERE estado = 'abierto'");
    decisiones.push({ accion: 'escalar', respuesta: 'Claro: [Lili: confirmar precio]', mensaje_espera: 'Déjame confirmarlo con Lili 😊', motivo: 'medida', oportunidad: 'alta' });
    const antes = d.enviados.length;
    await veta.procesarEvento(dm('c10', 'lilihurt', '¿de 25 cm de fondo?'));
    assert.strictEqual(d.enviados.length, antes + 1); // solo el mensaje de espera
    assert.match(d.alertas.pop(), /datos por completar/);
    assert.match(await veta.mensajeSuelto('ok'), /No lo envío/);
    assert.strictEqual(d.enviados.length, antes + 1);
    decisiones.push({ accion: 'responder', respuesta: 'Vale [precio]', mensaje_espera: '', motivo: '', oportunidad: 'media' });
    const r = await veta.procesarEvento(dm('c11', 'lilihurt', 'hola'));
    assert.strictEqual(r.accion, 'escalada');
    assert.strictEqual(d.enviados.length, antes + 1);
    // Lili escribe el texto final: se envía y se aprende
    const p = (await pool.query("SELECT telegram_msg_id FROM veta_pendientes WHERE conversacion = 'c10'")).rows[0];
    assert.match(await veta.respuestaDeLili(p.telegram_msg_id, 'Sí, de 25 cm queda en $390.000'), /aprendido/);
    assert.strictEqual(d.enviados.length, antes + 2);
  });
  await t.test('respuesta automática a cuenta de prueba avisa a Lili', async function() {
    decisiones.push(respuesta);
    await veta.procesarEvento({ type: 'comment.received', data: { object: { accountId: 'acc', platformPostId: 'p9', id: '77', text: 'Precio', author: { username: 'lilihurt' } } } });
    assert.match(d.alertas.pop(), /🧪[\s\S]*en público/);
  });

  // ---- sincronización de respuestas y botones ----
  function cbDe(conv, accion) {
    return pool.query('SELECT n FROM veta_conversaciones WHERE conversacion = $1', [conv]).then(function(r) { return 'v:' + accion + ':' + r.rows[0].n; });
  }
  function comentario(id, texto, usuario, padre) {
    const o = { accountId: 'acc', platformPostId: 'p5', id: 'acc:p5:' + id, message: texto, from: { username: usuario } };
    if (padre) o.parentId = 'acc:p5:' + padre;
    return { type: 'comment.received', data: { object: o } };
  }

  await t.test('comentario respondido por Veta deja de estar pendiente (y su eco no cuenta)', async function() {
    decisiones.push(respuesta);
    const r = await veta.procesarEvento(comentario('500', 'Precio', 'lilihurt'));
    assert.strictEqual(r.accion, 'respondida');
    const pend = (await veta.conversacionesPendientes()).map(function(x) { return x.conversacion; });
    assert.ok(pend.indexOf('comentario:acc:p5:500') < 0);
    const eco = await veta.procesarEvento(comentario('501', respuesta.respuesta, 'hechoporlili', '500'));
    assert.strictEqual(eco.accion, 'propio');
  });

  await t.test('corrige datos viejos con la clave sin prefijo, sin enviar nada', async function() {
    await pool.query("INSERT INTO veta_mensajes (canal, conversacion, usuario, autor, texto) VALUES ('comentario', 'comentario:acc:p5:600', 'lilihurt', 'cliente', 'Precio')");
    await pool.query("INSERT INTO veta_conversaciones (conversacion, canal, usuario) VALUES ('comentario:acc:p5:600', 'comentario', 'lilihurt')");
    await pool.query("INSERT INTO veta_mensajes (canal, conversacion, usuario, autor, texto) VALUES ('comentario', 'acc:p5:600', 'lilihurt', 'veta', 'hola')");
    await pool.query("INSERT INTO veta_conversaciones (conversacion, canal, usuario) VALUES ('acc:p5:600', 'comentario', 'lilihurt')");
    const antes = d.enviados.length;
    await veta.asegurarTablas();
    const pend = (await veta.conversacionesPendientes()).map(function(x) { return x.conversacion; });
    assert.ok(pend.indexOf('comentario:acc:p5:600') < 0);
    assert.strictEqual(d.enviados.length, antes);
  });

  await t.test('Lili responde un comentario desde Instagram: se cierra solo', async function() {
    decisiones.push(escala);
    await veta.procesarEvento(comentario('700', '¿Hacen envíos a Cali?', 'cliente7'));
    assert.ok((await veta.conversacionesPendientes()).some(function(x) { return x.conversacion === 'comentario:acc:p5:700'; }));
    const r = await veta.procesarEvento(comentario('701', 'Sí, enviamos a Cali 😊', 'hechoporlili', '700'));
    assert.strictEqual(r.accion, 'respondido_por_lili');
    assert.ok(!(await veta.conversacionesPendientes()).some(function(x) { return x.conversacion === 'comentario:acc:p5:700'; }));
    const ab = await pool.query("SELECT 1 FROM veta_pendientes WHERE conversacion = 'comentario:acc:p5:700' AND estado = 'abierto'");
    assert.strictEqual(ab.rowCount, 0);
  });

  await t.test('Lili responde un DM desde Instagram: se cierra solo', async function() {
    decisiones.push(escala);
    await veta.procesarEvento(dm('c20', 'cliente20', '¿tienen color nogal?'));
    await veta.procesarEvento({ type: 'message.sent', data: { object: { conversationId: 'c20', message: 'Sí, también en nogal', direction: 'outgoing' } } });
    assert.ok(!(await veta.conversacionesPendientes()).some(function(x) { return x.conversacion === 'c20'; }));
  });

  await t.test('alerta con botones; ✅ envía una sola vez', async function() {
    decisiones.push(respuesta);
    await veta.procesarEvento(dm('c21', 'cliente21', '¿precio repisa 60?'));
    const b = d.botones[d.botones.length - 1];
    const textos = [].concat.apply([], b).map(function(x) { return x.text; });
    ['✅ Aprobar y enviar', '✏️ Editar respuesta', '☑️ Ya respondido', '👤 Lo atiendo yo', '❌ Descartar', '🔕 Ignorar'].forEach(function(x) { assert.ok(textos.indexOf(x) >= 0, x); });
    const cb = await cbDe('c21', 'env');
    const antes = d.enviados.length;
    assert.match((await veta.accionBoton(cb)).texto, /Enviado/);
    const otra = await veta.accionBoton(cb);
    assert.strictEqual(d.enviados.length, antes + 1);
    assert.doesNotMatch(otra.texto, /Enviado a/);
  });

  await t.test('borrador con [ ] no muestra ✅', async function() {
    decisiones.push({ accion: 'escalar', respuesta: 'Sí: [Lili: precio]', mensaje_espera: '', motivo: 'medida', oportunidad: 'alta' });
    await veta.procesarEvento(dm('c22', 'cliente22', '¿de 30 cm?'));
    const textos = [].concat.apply([], d.botones[d.botones.length - 1]).map(function(x) { return x.text; });
    assert.ok(textos.indexOf('✅ Aprobar y enviar') < 0);
  });

  await t.test('☑️ Ya respondido cierra y cancela recordatorios sin enviar', async function() {
    const antes = d.enviados.length;
    const r = await veta.accionBoton(await cbDe('c22', 'res'));
    assert.ok(r.final);
    assert.strictEqual(d.enviados.length, antes);
    assert.ok(!(await veta.conversacionesPendientes()).some(function(x) { return x.conversacion === 'c22'; }));
    await pool.query("UPDATE veta_mensajes SET creado_en = NOW() - INTERVAL '3 hours' WHERE conversacion = 'c22'");
    await pool.query("UPDATE veta_conversaciones SET atendida_en = NOW() WHERE conversacion = 'c22'");
    assert.ok(!(await veta.conversacionesPendientes()).some(function(x) { return x.conversacion === 'c22'; }));
  });

  await t.test('✏️ Editar: Lili escribe, se envía y se aprende', async function() {
    decisiones.push(escala);
    await veta.procesarEvento(dm('c23', 'cliente23', '¿de 137 cm?'));
    await veta.accionBoton(await cbDe('c23', 'edi'));
    assert.strictEqual(d.botones[d.botones.length - 1], 'forzar');
    const idPregunta = (await pool.query("SELECT msg_id FROM veta_tg WHERE conversacion = 'c23' ORDER BY creado_en DESC, msg_id DESC LIMIT 1")).rows[0].msg_id;
    const antes = d.enviados.length;
    assert.match(await veta.respuestaDeLili(idPregunta, 'La de 137 cm queda en $380.000'), /aprendido/);
    assert.strictEqual(d.enviados.length, antes + 1);
    assert.ok(!(await veta.conversacionesPendientes()).some(function(x) { return x.conversacion === 'c23'; }));
  });

  await t.test('👤 Lo atiendo yo, ❌ Descartar y 🔕 Ignorar', async function() {
    decisiones.push(escala, escala, escala);
    await veta.procesarEvento(dm('c24', 'cliente24', 'hola'));
    await veta.procesarEvento(dm('c25', 'cliente25', 'hola'));
    await veta.procesarEvento(dm('c26', 'amiga', 'jaja'));
    const antes = d.enviados.length;
    assert.match((await veta.accionBoton(await cbDe('c24', 'yo'))).texto, /La atiendes tú/);
    assert.match((await veta.accionBoton(await cbDe('c25', 'des'))).texto, /Descartado/);
    assert.match((await veta.accionBoton(await cbDe('c26', 'ign'))).texto, /Ignoro/);
    assert.strictEqual(d.enviados.length, antes);
    const r = await veta.procesarEvento(dm('c26', 'amiga', 'otra vez'));
    assert.strictEqual(r.accion, 'ignorada');
    const pend = (await veta.conversacionesPendientes()).map(function(x) { return x.conversacion; });
    ['c24', 'c25', 'c26'].forEach(function(c) { assert.ok(pend.indexOf(c) < 0, c); });
  });

  await t.test('/pendientes y recordatorios traen botones', async function() {
    decisiones.push(escala);
    await veta.procesarEvento(dm('c27', 'cliente27', '¿precio?'));
    const n0 = d.botones.length;
    assert.strictEqual(await veta.comando('/pendientes'), null);
    assert.ok(d.botones.slice(n0).some(function(b) { return Array.isArray(b); }));
    await pool.query("UPDATE veta_mensajes SET creado_en = NOW() - INTERVAL '3 hours' WHERE conversacion = 'c27'");
    const n1 = d.botones.length;
    assert.ok((await veta.recordarPendientes()) >= 1);
    assert.ok(d.botones.slice(n1).some(function(b) { return Array.isArray(b); }));
  });
});

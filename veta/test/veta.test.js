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
  const enviados = [], alertas = [];
  let n = 100;
  return {
    enviados, alertas,
    zernio: {
      enviarDM: async function(c, t) { enviados.push({ tipo: 'dm', destino: c, texto: t }); return { messageId: 'm' + (n++) }; },
      responderComentario: async function(c, t) { enviados.push({ tipo: 'comentario', destino: c, texto: t }); return {}; },
      conversacion: async function(id) { return { id: id, participantName: 'Liliana Hurtado', participantUsername: 'lilihurt' }; }
    },
    telegram: { enviar: async function(t) { alertas.push(t); return n++; } },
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
  await pool.query('DROP TABLE IF EXISTS veta_eventos, veta_mensajes, veta_conversaciones, veta_pendientes, veta_conocimiento, veta_config');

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
    assert.match(await veta.comando('/pendientes'), /otra/);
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
});

// ═══════════════════════════════════════════════════════════════════════════
// FASE 0 (15 dic 2026) — clientes con nombre de usuario de WhatsApp (BSUID)
// y ecos de la app WhatsApp Business.
//
// Caso real (8–14 dic 2026): dos clientas/es con nombre de usuario
// escribieron (comprobante de anticipo, dirección de envío, "¿cuánto me
// falta?") y Olivia descartó TODOS sus mensajes como "NO MANEJADO" porque
// Meta ya no mandaba `from`/`wa_id`, solo `from_user_id`/`user_id`.
// Los identificadores de estas pruebas son ficticios: el repositorio es
// público y no debe contener datos de clientes reales.
// ═══════════════════════════════════════════════════════════════════════════

const test = require('node:test');
const assert = require('node:assert/strict');
const { crearPoolSimulado, esperarMicrotareas } = require('./helpers/fakePool');
const app = require('../whatsapp_agent.js');

const BSUID = 'CO.10000000000000001';
const BSUID_PADRE = 'US.ENT.11815799212886844830';

// Forma real del payload (anonimizada) tomada de los registros de Railway.
function payloadUsuarioSinNumero(tipo) {
  const msg = { from_user_id: BSUID, id: 'wamid.FICTICIO1', timestamp: '1797264756', type: tipo };
  if (tipo === 'text') msg.text = { body: 'Hola, ¿cómo va mi pedido?' };
  if (tipo === 'audio') msg.audio = { id: '111', mime_type: 'audio/ogg; codecs=opus', voice: true };
  if (tipo === 'image') msg.image = { id: '222', mime_type: 'image/jpeg' };
  return {
    contacts: [{ profile: { name: 'Cliente Prueba', username: 'clienteprueba' }, user_id: BSUID }],
    messages: [msg]
  };
}

test('esBsuid reconoce BSUID normales y de padre, y rechaza números y basura', function() {
  assert.equal(app.esBsuid(BSUID), true);
  assert.equal(app.esBsuid(BSUID_PADRE), true);
  assert.equal(app.esBsuid('573001112233'), false);
  assert.equal(app.esBsuid('CO.'), false);
  assert.equal(app.esBsuid(''), false);
  assert.equal(app.esBsuid(null), false);
  assert.equal(app.esBsuid("CO.123'; DROP TABLE leads;--"), false);
  assert.equal(app.esBsuid('co.12345678901'), false);
});

test('resolverNumeroRemitente — solo from_user_id (caso real) devuelve el BSUID en vez de null', function() {
  const p = payloadUsuarioSinNumero('text');
  assert.equal(app.resolverNumeroRemitente(p.messages[0], p.contacts), BSUID);
});

test('resolverNumeroRemitente — solo contacts[0].user_id también sirve', function() {
  assert.equal(app.resolverNumeroRemitente({ type: 'text' }, [{ user_id: BSUID }]), BSUID);
});

test('resolverNumeroRemitente — si hay número, el número gana sobre el BSUID', function() {
  assert.equal(app.resolverNumeroRemitente({ from: '573001112233', from_user_id: BSUID }, [{ wa_id: '573001112233', user_id: BSUID }]), '573001112233');
  assert.equal(app.resolverNumeroRemitente({ from_user_id: BSUID }, [{ wa_id: '573001112233', user_id: BSUID }]), '573001112233');
});

test('resolverNumeroRemitente — sin número ni BSUID válido sigue devolviendo null (se alerta, no se inventa)', function() {
  assert.equal(app.resolverNumeroRemitente({ from_user_id: 'basura' }, [{ user_id: '' }]), null);
});

test('tipoDeMensajeEsManejado — texto, audio e imagen de un usuario sin número ahora SÍ se manejan', function() {
  ['text', 'audio', 'image'].forEach(function(tipo) {
    const p = payloadUsuarioSinNumero(tipo);
    const id = app.resolverNumeroRemitente(p.messages[0], p.contacts);
    assert.equal(app.tipoDeMensajeEsManejado(p.messages[0], false, id), true, tipo);
  });
});

test('cuerpoMensajeWhatsapp — BSUID usa `recipient` y nunca `to`; número usa `to`', function() {
  const b = app.cuerpoMensajeWhatsapp(BSUID, { type: 'text', text: { body: 'hola' } });
  assert.equal(b.recipient, BSUID);
  assert.equal('to' in b, false);
  assert.equal(b.messaging_product, 'whatsapp');
  assert.deepEqual(b.text, { body: 'hola' });
  const n = app.cuerpoMensajeWhatsapp('573001112233', { type: 'text', text: { body: 'hola' } });
  assert.equal(n.to, '573001112233');
  assert.equal('recipient' in n, false);
});

test('identidadWhatsapp — guarda BSUID y nombre de usuario para trazabilidad, sin fusionar nada', function() {
  const p = payloadUsuarioSinNumero('text');
  assert.deepEqual(app.identidadWhatsapp(p.messages[0], p.contacts), { wa_user_id: BSUID, wa_username: 'clienteprueba' });
  assert.deepEqual(app.identidadWhatsapp({ from: '573001112233' }, [{ wa_id: '573001112233' }]), {});
});

test('capturarMensajeCRM — un usuario sin número queda como lead con su BSUID (antes se perdía)', async function() {
  const pool = crearPoolSimulado();
  app.__setPoolParaPruebas(pool);
  const r = await app.capturarMensajeCRM(BSUID, {
    whatsappMessageId: 'wamid.FICTICIO2', direction: 'INBOUND', senderType: 'CUSTOMER',
    messageType: 'text', textContent: 'Te comparto el comprobante', rawPayload: {}, occurredAt: new Date(),
    metadataExtra: { wa_user_id: BSUID, wa_username: 'clienteprueba' }
  });
  await esperarMicrotareas();
  assert.equal(r.duplicado, false);
  assert.equal(pool._estado.leads.length, 1);
  assert.equal(pool._estado.leads[0].whatsapp_phone, BSUID);
  assert.equal(pool._estado.messages.length, 1);
});

test('etiquetaCliente — en alertas, un BSUID se explica (no hay número para wa.me)', function() {
  assert.match(app.etiquetaCliente(BSUID), /SIN número visible/);
  assert.equal(app.etiquetaCliente('573001112233'), 'Numero: 573001112233');
});

test('esIdentificadorWhatsapp — el panel acepta números y BSUID, no otra cosa', function() {
  assert.equal(app.esIdentificadorWhatsapp('573001112233'), true);
  assert.equal(app.esIdentificadorWhatsapp(BSUID), true);
  assert.equal(app.esIdentificadorWhatsapp('../etc/passwd'), false);
});

// ── Ecos de la app WhatsApp Business (coexistencia) ─────────────────────────

test('registrarMensajeDeLili — un eco de la app pausa la conversación y queda como mensaje de LILI', async function() {
  const pool = crearPoolSimulado();
  app.__setPoolParaPruebas(pool);
  const numero = '573009990001';
  delete app.pausados[numero];
  app.registrarMensajeDeLili(numero, { id: 'wamid.ECO1', type: 'text', text: { body: 'Hola, te escribo desde la app' }, timestamp: '1797264756' }, 'whatsapp_business_app_echo');
  await esperarMicrotareas();
  await esperarMicrotareas();
  assert.equal(app.pausados[numero], true, 'Olivia debe quedar en pausa para ese contacto');
  assert.equal(pool._estado.messages.length, 1);
  assert.equal(pool._estado.messages[0].direction, 'OUTBOUND');
  assert.equal(pool._estado.messages[0].sender_type, 'LILI');
});

test('registrarMensajeDeLili — eco de imagen (sin texto) no revienta y también pausa', async function() {
  const pool = crearPoolSimulado();
  app.__setPoolParaPruebas(pool);
  const numero = '573009990002';
  delete app.pausados[numero];
  app.registrarMensajeDeLili(numero, { id: 'wamid.ECO2', type: 'image', image: { id: '1' } }, 'whatsapp_business_app_echo');
  await esperarMicrotareas();
  await esperarMicrotareas();
  assert.equal(app.pausados[numero], true);
});

// ── Telegram ───────────────────────────────────────────────────────────────

test('diagnosticarErrorTelegram — 404 (caso real) se explica como token inválido', function() {
  const d = app.diagnosticarErrorTelegram({ response: { data: { ok: false, error_code: 404, description: 'Not Found' } } });
  // Si en el entorno de pruebas no hay TELEGRAM_TOKEN, el diagnóstico es "faltan variables": ambos son válidos.
  assert.match(d, /Token del bot inválido|Faltan TELEGRAM_TOKEN/);
});

test('enviarTelegram — sin configuración no lanza excepción y deja el estado en error', async function() {
  const ok = await app.enviarTelegram('prueba');
  if (!ok) {
    assert.equal(app.estadoAlertas.telegram.ok, false);
    assert.ok(app.estadoAlertas.telegram.ultimoError);
    assert.doesNotMatch(app.estadoAlertas.telegram.ultimoError, /bot\d+:/, 'nunca debe incluir el token');
  }
});

test('nombrePerfilWhatsapp — nombre y usuario para mostrar en alertas', function() {
  assert.equal(app.nombrePerfilWhatsapp([{ profile: { name: 'Cliente Prueba', username: 'clienteprueba' } }]), 'Cliente Prueba (@clienteprueba)');
  assert.equal(app.nombrePerfilWhatsapp([{ profile: { name: 'Ana' } }]), 'Ana');
  assert.equal(app.nombrePerfilWhatsapp([]), null);
});

test('problemaFormatoTokenTelegram detecta tokens mal pegados sin revelarlos', function() {
  const ficticio = '123456789:' + 'A'.repeat(35);
  assert.equal(app.problemaFormatoTokenTelegram(ficticio), null);
  assert.match(app.problemaFormatoTokenTelegram(' ' + ficticio), /espacios/);
  assert.match(app.problemaFormatoTokenTelegram(ficticio + '\n'), /espacios/);
  assert.match(app.problemaFormatoTokenTelegram('"' + ficticio + '"'), /comillas/);
  assert.match(app.problemaFormatoTokenTelegram('bot' + ficticio), /bot/);
  assert.match(app.problemaFormatoTokenTelegram('abc'), /forma/);
  assert.equal(app.problemaFormatoTokenTelegram('bot' + ficticio).indexOf(ficticio), -1, 'nunca incluye el valor');
});

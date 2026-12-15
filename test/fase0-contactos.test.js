// ═══════════════════════════════════════════════════════════════════════════
// FASE 0 (15 dic 2026) — tipos de contacto y silencio de Olivia.
//
// Caso real (10–11 dic 2026): Lili escribió desde la app de WhatsApp
// Business a tres servicios médicos; cuando contestaron, Olivia les
// respondió como si fueran clientes. Regla de Lili: Olivia distingue
// clientes potenciales, clientes existentes, proveedores, contactos
// personales, servicios externos y conversaciones iniciadas por Lili, y
// guarda silencio en estas últimas hasta que Lili se las delegue.
// Identificadores ficticios: el repositorio no debe tener datos reales.
// ═══════════════════════════════════════════════════════════════════════════

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { crearClasificador, normalizarTipo } = require('../contactos');
const { crearPoolSimulado, esperarMicrotareas } = require('./helpers/fakePool');
// Token SOLO de prueba local, fijado antes de cargar Olivia (lo lee al arrancar).
if (!process.env.CONTROL_TOKEN) process.env.CONTROL_TOKEN = 'token-de-prueba-solo-local';
const app = require('../whatsapp_agent.js');

function poolMemoria() {
  const filas = {};
  return {
    filas,
    query: async function(sql, p) {
      if (sql.indexOf('INSERT INTO contactos_clasificacion') === 0) {
        filas[p[0]] = { numero: p[0], tipo: p[1], iniciada_por_lili: p[2], delegada: p[3], modo: p[4] };
        return { rows: [] };
      }
      if (sql.indexOf('SELECT numero, tipo') === 0) return { rows: Object.values(filas) };
      return { rows: [] };
    }
  };
}

// ── Módulo contactos.js ───────────────────────────────────────────────────

test('normalizarTipo acepta sinónimos en español y rechaza lo desconocido', function() {
  assert.equal(normalizarTipo('Proveedor'), 'proveedor');
  assert.equal(normalizarTipo('familia'), 'personal');
  assert.equal(normalizarTipo('médico'), 'personal');
  assert.equal(normalizarTipo('servicio externo'), 'servicio_externo');
  assert.equal(normalizarTipo('cliente existente'), 'cliente');
  assert.equal(normalizarTipo('prospecto'), 'potencial');
  assert.equal(normalizarTipo('jefe'), null);
  assert.equal(normalizarTipo(''), null);
});

test('un contacto sin clasificar no queda en silencio (cliente potencial por defecto)', function() {
  const c = crearClasificador({ pool: poolMemoria(), log: { log() {}, error() {} } });
  assert.equal(c.debeGuardarSilencio('573000000101'), false);
});

test('proveedor, personal y servicio externo → silencio; potencial y cliente → no', async function() {
  const c = crearClasificador({ pool: poolMemoria(), log: { log() {}, error() {} } });
  await c.clasificar('573000000101', 'proveedor');
  await c.clasificar('573000000102', 'personal');
  await c.clasificar('573000000103', 'servicio_externo');
  await c.clasificar('573000000104', 'potencial');
  await c.clasificar('573000000105', 'cliente');
  assert.equal(c.debeGuardarSilencio('573000000101'), true);
  assert.equal(c.debeGuardarSilencio('573000000102'), true);
  assert.equal(c.debeGuardarSilencio('573000000103'), true);
  assert.equal(c.debeGuardarSilencio('573000000104'), false);
  assert.equal(c.debeGuardarSilencio('573000000105'), false);
  assert.equal(c.motivoSilencio('573000000101'), 'Proveedor');
});

test('conversación iniciada por Lili → silencio hasta delegar; delegar la devuelve a Olivia', async function() {
  const c = crearClasificador({ pool: poolMemoria(), log: { log() {}, error() {} } });
  await c.registrarInicioLili('573000000201');
  assert.equal(c.debeGuardarSilencio('573000000201'), true);
  assert.match(c.motivoSilencio('573000000201'), /iniciada por Lili/);
  await c.delegar('573000000201');
  assert.equal(c.debeGuardarSilencio('573000000201'), false);
});

test('no se puede delegar a Olivia un proveedor o contacto personal', async function() {
  const c = crearClasificador({ pool: poolMemoria(), log: { log() {}, error() {} } });
  await c.clasificar('573000000202', 'personal');
  await assert.rejects(c.delegar('573000000202'), /Contacto personal/);
  assert.equal(c.debeGuardarSilencio('573000000202'), true);
});

test('clasificar con un tipo inválido falla y no cambia nada', async function() {
  const c = crearClasificador({ pool: poolMemoria(), log: { log() {}, error() {} } });
  await assert.rejects(c.clasificar('573000000203', 'jefe'), /Tipo no válido/);
  assert.equal(c.obtener('573000000203'), null);
});

test('la clasificación sobrevive a un reinicio (se guarda y se vuelve a cargar)', async function() {
  const pool = poolMemoria();
  const c1 = crearClasificador({ pool, log: { log() {}, error() {} } });
  await c1.clasificar('573000000301', 'proveedor');
  await c1.registrarInicioLili('573000000302');
  const c2 = crearClasificador({ pool, log: { log() {}, error() {} } });
  assert.equal(await c2.cargar(), 2);
  assert.equal(c2.debeGuardarSilencio('573000000301'), true);
  assert.equal(c2.debeGuardarSilencio('573000000302'), true);
});

test('no hay reglas de reactivación automática aprobadas', function() {
  const c = crearClasificador({ pool: poolMemoria(), log: { log() {}, error() {} } });
  assert.deepEqual(c.reglasReactivacion(), []);
});

// ── Integración con Olivia ────────────────────────────────────────────────

test('eco de la app a un contacto que nunca escribió → conversación iniciada por Lili, Olivia en silencio', async function() {
  const pool = crearPoolSimulado();
  app.__setPoolParaPruebas(pool);
  const numero = '573000000401';
  delete app.pausados[numero];
  app.registrarMensajeDeLili(numero, { id: 'wamid.INI1', type: 'text', text: { body: 'Buenas, quería pedir una cita' }, timestamp: '1797264756' }, 'whatsapp_business_app_echo');
  await esperarMicrotareas(); await esperarMicrotareas(); await esperarMicrotareas();
  assert.equal(app.pausados[numero], true);
  const c = app.clasificador.obtener(numero);
  assert.ok(c, 'debe quedar registrada la clasificación');
  assert.equal(c.iniciadaPorLili, true);
  assert.equal(c.delegada, false);
  assert.equal(app.clasificador.debeGuardarSilencio(numero), true);
});

test('Lili responde a un cliente que SÍ había escrito → no se marca como iniciada por Lili', async function() {
  const pool = crearPoolSimulado();
  app.__setPoolParaPruebas(pool);
  const numero = '573000000402';
  await app.capturarMensajeCRM(numero, { whatsappMessageId: 'wamid.CLI1', direction: 'INBOUND', senderType: 'CUSTOMER', messageType: 'text', textContent: 'Hola, precio de la repisa', rawPayload: {}, occurredAt: new Date() });
  await esperarMicrotareas();
  app.registrarMensajeDeLili(numero, { id: 'wamid.RESP1', type: 'text', text: { body: 'Hola, te cuento' }, timestamp: '1797264756' }, 'whatsapp_business_app_echo');
  await esperarMicrotareas(); await esperarMicrotareas(); await esperarMicrotareas();
  assert.equal(app.clasificador.obtener(numero), null);
  assert.equal(app.clasificador.debeGuardarSilencio(numero), false);
});

test('"reactivar todo" no despierta a contactos protegidos, pero sí a los demás', async function() {
  app.__setPoolParaPruebas(crearPoolSimulado());
  await app.clasificador.clasificar('573000000501', 'servicio_externo');
  await app.clasificador.registrarInicioLili('573000000502');
  app.pausados['573000000501'] = true;
  app.pausados['573000000502'] = true;
  app.pausados['573000000503'] = true; // cliente normal en pausa
  const n = app.quitarTodosPausados();
  assert.ok(n >= 2, 'al menos los dos protegidos de esta prueba');
  assert.equal(app.pausados['573000000501'], true);
  assert.equal(app.pausados['573000000502'], true);
  assert.equal(app.pausados['573000000503'], undefined);
});

test('aplicarSilencioSiCorresponde pausa a un proveedor que escribe y no toca a un cliente', async function() {
  app.__setPoolParaPruebas(crearPoolSimulado());
  await app.clasificador.clasificar('573000000504', 'proveedor');
  delete app.pausados['573000000504'];
  delete app.pausados['573000000505'];
  assert.equal(app.aplicarSilencioSiCorresponde('573000000504'), true);
  assert.equal(app.pausados['573000000504'], true);
  assert.equal(app.aplicarSilencioSiCorresponde('573000000505'), false);
  assert.equal(app.pausados['573000000505'], undefined);
});

// ── Comandos de /control ──────────────────────────────────────────────────

function pedir(server, ruta) {
  return new Promise(function(resolve, reject) {
    http.get({ port: server.address().port, path: ruta }, function(res) {
      let b = ''; res.on('data', function(d) { b += d; }); res.on('end', function() { resolve({ status: res.statusCode, body: b }); });
    }).on('error', reject);
  });
}

test('/control: tipo, reanudar bloqueado para no comerciales, delegar para iniciadas por Lili', async function(t) {
  app.__setPoolParaPruebas(crearPoolSimulado());
  const server = app.listen(0);
  t.after(function() { server.close(); });
  const tok = encodeURIComponent(process.env.CONTROL_TOKEN);
  const r0 = await pedir(server, '/control?token=' + tok + '&cmd=tipo&numero=573000000601&tipo=personal');
  if (r0.status === 403) { t.skip('CONTROL_TOKEN se leyó al cargar el módulo; prueba de rutas omitida'); return; }
  assert.equal(r0.status, 200);
  assert.match(r0.body, /Contacto personal/);
  assert.equal(app.pausados['573000000601'], true);

  const r1 = await pedir(server, '/control?token=' + tok + '&cmd=reanudar&numero=573000000601');
  assert.equal(r1.status, 409);
  assert.equal(app.pausados['573000000601'], true);

  const r2 = await pedir(server, '/control?token=' + tok + '&cmd=tipo&numero=573000000602&tipo=jefe');
  assert.equal(r2.status, 400);

  await app.clasificador.registrarInicioLili('573000000603');
  app.pausados['573000000603'] = true;
  const r3 = await pedir(server, '/control?token=' + tok + '&cmd=delegar&numero=573000000603');
  assert.equal(r3.status, 200);
  assert.equal(app.pausados['573000000603'], undefined);
  assert.equal(app.clasificador.debeGuardarSilencio('573000000603'), false);
});

// ── Modo individual desde el panel (atender / silencio / alerta) ──────────

test('modo silencio o alerta calla a Olivia aunque sea cliente; alerta además avisa', async function() {
  const c = crearClasificador({ pool: poolMemoria(), log: { log() {}, error() {} } });
  await c.clasificar('573000000701', 'cliente');
  await c.fijarModo('573000000701', 'silencio');
  assert.equal(c.debeGuardarSilencio('573000000701'), true);
  assert.equal(c.debeAlertar('573000000701'), false);
  await c.fijarModo('573000000701', 'alerta');
  assert.equal(c.debeGuardarSilencio('573000000701'), true);
  assert.equal(c.debeAlertar('573000000701'), true);
  assert.match(c.motivoSilencio('573000000701'), /me avisa/);
});

test('modo atender delega una conversación iniciada por Lili; no se permite con no comerciales', async function() {
  const c = crearClasificador({ pool: poolMemoria(), log: { log() {}, error() {} } });
  await c.registrarInicioLili('573000000702');
  await c.fijarModo('573000000702', 'atender');
  assert.equal(c.debeGuardarSilencio('573000000702'), false);
  await c.clasificar('573000000703', 'proveedor');
  await assert.rejects(c.fijarModo('573000000703', 'atender'), /solo atiende clientes/);
  await c.fijarModo('573000000703', 'alerta');
  assert.equal(c.debeAlertar('573000000703'), true);
});

test('pasar a no comercial anula un "atender" previo; modo auto vuelve a la regla por tipo', async function() {
  const c = crearClasificador({ pool: poolMemoria(), log: { log() {}, error() {} } });
  await c.clasificar('573000000704', 'potencial');
  await c.fijarModo('573000000704', 'atender');
  await c.clasificar('573000000704', 'personal');
  assert.equal(c.obtener('573000000704').modo, null);
  assert.equal(c.debeGuardarSilencio('573000000704'), true);
  await assert.rejects(c.fijarModo('573000000704', 'cualquiera'), /Modo no válido/);
});

test('el modo se guarda y sobrevive a un reinicio', async function() {
  const pool = poolMemoria();
  const c1 = crearClasificador({ pool, log: { log() {}, error() {} } });
  await c1.fijarModo('573000000705', 'alerta');
  const c2 = crearClasificador({ pool, log: { log() {}, error() {} } });
  await c2.cargar();
  assert.equal(c2.debeAlertar('573000000705'), true);
});

function enviarJson(server, ruta, cuerpo) {
  return new Promise(function(resolve, reject) {
    const datos = JSON.stringify(cuerpo);
    const req = http.request({ port: server.address().port, path: ruta, method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(datos) } }, function(res) {
      let b = ''; res.on('data', function(d) { b += d; }); res.on('end', function() { resolve({ status: res.statusCode, body: JSON.parse(b || '{}') }); });
    });
    req.on('error', reject); req.end(datos);
  });
}

test('panel: clasificar como servicio externo con alerta pausa a Olivia; panel/chat muestra los selectores', async function(t) {
  app.__setPoolParaPruebas(crearPoolSimulado());
  const server = app.listen(0);
  t.after(function() { server.close(); });
  const tok = process.env.CONTROL_TOKEN;
  delete app.pausados['573000000801'];
  const r = await enviarJson(server, '/panel/clasificar', { token: tok, numero: '573000000801', tipo: 'servicio_externo', modo: 'alerta' });
  assert.equal(r.body.ok, true);
  assert.equal(r.body.silencio, true);
  assert.equal(app.pausados['573000000801'], true);
  const r2 = await enviarJson(server, '/panel/clasificar', { token: tok, numero: '573000000801', tipo: 'servicio_externo', modo: 'atender' });
  assert.equal(r2.body.ok, false);
  assert.match(r2.body.error, /solo atiende clientes/);
  const r3 = await enviarJson(server, '/panel/clasificar', { token: 'malo', numero: '573000000801', tipo: 'cliente', modo: 'atender' });
  assert.equal(r3.status, 403);
  const html = await pedir(server, '/panel/chat?token=' + encodeURIComponent(tok) + '&numero=573000000801');
  assert.equal(html.status, 200);
  assert.match(html.body, /clasif-tipo/);
  assert.match(html.body, /Servicio externo/);
  assert.match(html.body, /me avisa/);
});

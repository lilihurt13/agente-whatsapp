// ═══════════════════════════════════════════════════════════════════════════
// FASE 0 (15 dic 2026) — supervisión. Pool y HTTP simulados: no hay red,
// no se envía nada a clientes ni a Telegram real.
// ═══════════════════════════════════════════════════════════════════════════

const test = require('node:test');
const assert = require('node:assert/strict');
const { crearSupervisor } = require('../supervision.js');

const AHORA = new Date('2026-12-15T15:00:00Z').getTime();
const MIN = 60000;
const DIA = 24 * 60 * MIN;

function poolSup(datos) {
  datos = Object.assign({ leadsSinRespuesta: [], eventos: [], credenciales: [], cotErrores: { n: 0, ultimo: null }, falla: null }, datos);
  const alertas = {};
  const llamadas = [];
  return {
    alertas, llamadas,
    query: async function(sql, params) {
      sql = sql.replace(/\s+/g, ' ');
      llamadas.push(sql);
      if (datos.falla && sql.includes(datos.falla)) throw new Error('falla simulada');
      if (sql.startsWith('CREATE TABLE')) return { rows: [] };
      if (sql === 'SELECT 1') return { rows: [{}] };
      if (sql.startsWith('SELECT ultimo_aviso, resuelta_en FROM supervision_alertas')) {
        const a = alertas[params[0]]; return { rows: a ? [a] : [] };
      }
      if (sql.startsWith('INSERT INTO supervision_alertas')) {
        const clave = params.length === 3 ? params[0] : 'conexion:telegram';
        const prev = alertas[clave];
        alertas[clave] = { clave, ultimo_aviso: new Date(AHORA).toISOString(), resuelta_en: null, avisos: prev ? prev.avisos + 1 : 1 };
        return { rows: [] };
      }
      if (sql.startsWith('UPDATE supervision_alertas SET resuelta_en')) {
        const exacta = sql.includes('clave = $1');
        const out = [];
        Object.values(alertas).forEach(function(a) {
          const coincide = exacta ? a.clave === params[0] : a.clave.startsWith(params[0].replace(/%$/, ''));
          if (coincide && !a.resuelta_en) { a.resuelta_en = new Date(AHORA).toISOString(); out.push({ clave: a.clave }); }
        });
        return { rows: out };
      }
      if (sql.startsWith('SELECT clave FROM supervision_alertas WHERE clave LIKE')) {
        const pref = params[0].replace(/%$/, '');
        return { rows: Object.values(alertas).filter(function(a) { return a.clave.startsWith(pref) && !a.resuelta_en; }) };
      }
      if (sql.includes('FROM leads l LEFT JOIN contactos_clasificacion')) return { rows: datos.leadsSinRespuesta };
      if (sql.includes("event_type = 'MESSAGE_UNRESOLVABLE'")) return { rows: datos.eventos };
      if (sql.startsWith('SELECT nombre, vence_en FROM credenciales_vencimiento')) return { rows: datos.credenciales };
      if (sql.includes('FROM cot_errores')) return { rows: [datos.cotErrores] };
      return { rows: [] };
    }
  };
}

function httpSim(respuestas) {
  const llamadas = [];
  function resolver(url) {
    for (const [patron, r] of respuestas || []) {
      if (url.includes(patron)) { if (r instanceof Error) return Promise.reject(r); return Promise.resolve({ data: r }); }
    }
    return Promise.resolve({ data: {} });
  }
  return {
    llamadas,
    get: function(url, opts) { llamadas.push({ m: 'GET', url, opts }); return resolver(url); },
    post: function(url, body, opts) { llamadas.push({ m: 'POST', url, body }); return resolver(url); }
  };
}

function crear(opts) {
  const enviados = [];
  const sup = crearSupervisor(Object.assign({
    pool: opts.pool,
    http: opts.http || httpSim(),
    env: opts.env || {},
    ahora: function() { return AHORA; },
    enviarTelegram: function(t) { enviados.push(t); return Promise.resolve(opts.telegramOk !== false); },
    verificarTelegram: function() { return Promise.resolve(opts.telegramOk !== false); },
    estadoAlertas: { telegram: { ultimoError: 'Token del bot inválido o revocado (404)' } },
    log: { error: function() {}, log: function() {} }
  }, opts.extra || {}));
  return { sup, enviados };
}

test('sin respuesta > 15 min → alerta con nombre y minutos, sin contenido del mensaje', async function() {
  const pool = poolSup({ leadsSinRespuesta: [{ id: 7, whatsapp_phone: 'CO.10000000000000001', display_name: 'Cliente Prueba', olivia_enabled: true, last_customer_message_at: new Date(AHORA - 40 * MIN) }] });
  const { sup, enviados } = crear({ pool });
  const r = await sup._checks.checkSinRespuesta();
  assert.equal(r.estado, 'alerta');
  assert.equal(enviados.length, 1);
  assert.match(enviados[0], /CLIENTE SIN RESPUESTA hace 40 min/);
  assert.match(enviados[0], /Cliente Prueba/);
});

test('la consulta usa el umbral de 15 min, excluye a Lili y solo mira 7 días', async function() {
  const pool = poolSup();
  const { sup } = crear({ pool, env: { LILI_NUMERO: '573000000000' } });
  await sup._checks.checkSinRespuesta();
  const q = pool.llamadas.find(function(s) { return s.includes('FROM leads l LEFT JOIN contactos_clasificacion'); });
  assert.ok(q.includes("INTERVAL '7 days'"));
  assert.ok(q.includes('last_business_message_at < last_customer_message_at'));
  assert.ok(q.includes('whatsapp_phone <> $2'));
  // 🆕 proveedores, personales y servicios externos no generan alerta
  assert.ok(q.includes("COALESCE(c.tipo, 'potencial') IN ('potencial', 'cliente')"));
});

test('la misma alerta no se repite en cada revisión (deduplicación) y se recuerda después', async function() {
  const lead = { id: 7, whatsapp_phone: '573001112233', display_name: null, olivia_enabled: false, last_customer_message_at: new Date(AHORA - 20 * MIN) };
  const pool = poolSup({ leadsSinRespuesta: [lead] });
  const { sup, enviados } = crear({ pool });
  await sup._checks.checkSinRespuesta();
  await sup._checks.checkSinRespuesta();
  assert.equal(enviados.length, 1, 'segunda revisión no debe repetir');
  // Simular que pasaron 3 h desde el último aviso.
  Object.values(pool.alertas)[0].ultimo_aviso = new Date(AHORA - 180 * MIN).toISOString();
  await sup._checks.checkSinRespuesta();
  assert.equal(enviados.length, 2);
  assert.match(enviados[1], /RECORDATORIO/);
});

test('cuando el cliente ya fue atendido, la alerta se cierra sola', async function() {
  const lead = { id: 7, whatsapp_phone: '573001112233', olivia_enabled: true, last_customer_message_at: new Date(AHORA - 20 * MIN) };
  const datos = { leadsSinRespuesta: [lead] };
  const pool = poolSup(datos);
  const { sup } = crear({ pool });
  await sup._checks.checkSinRespuesta();
  pool.query = (function(orig) { return function(sql, p) { if (sql.includes('FROM leads l LEFT JOIN contactos_clasificacion')) return Promise.resolve({ rows: [] }); return orig(sql, p); }; })(pool.query);
  await sup._checks.checkSinRespuesta();
  assert.ok(Object.values(pool.alertas).every(function(a) { return a.resuelta_en; }));
});

test('vencimientos: avisa a los 15, 7 y 1 días, una vez por umbral', async function() {
  const { sup } = crear({ pool: poolSup() });
  assert.equal(sup.umbralVencimiento(AHORA + 20 * DIA), null);
  assert.equal(sup.umbralVencimiento(AHORA + 14 * DIA), 15);
  assert.equal(sup.umbralVencimiento(AHORA + 6 * DIA), 7);
  assert.equal(sup.umbralVencimiento(AHORA + 0.5 * DIA), 1);
  assert.equal(sup.umbralVencimiento(AHORA - DIA), 0);
});

test('vencimientos: registro manual (p. ej. Zernio) a 6 días genera una sola alerta', async function() {
  const pool = poolSup({ credenciales: [{ nombre: 'Zernio API', vence_en: new Date(AHORA + 6 * DIA) }] });
  const { sup, enviados } = crear({ pool });
  const r1 = await sup._checks.checkVencimientos();
  await sup._checks.checkVencimientos();
  assert.equal(r1.estado, 'alerta');
  assert.equal(enviados.length, 1);
  assert.match(enviados[0], /Zernio API vence en 6 día/);
});

test('vencimientos: token de Meta inválido según debug_token → alerta', async function() {
  const http = httpSim([['debug_token', { data: { is_valid: false } }]]);
  const pool = poolSup();
  const { sup, enviados } = crear({ pool, http, env: { META_APP_ID: '1', META_APP_SECRET: 's', PAGE_ACCESS_TOKEN: 'x' } });
  const r = await sup._checks.checkVencimientos();
  assert.equal(r.estado, 'error');
  assert.match(enviados[0], /PAGE_ACCESS_TOKEN.*ya NO es válido/);
});

test('conexión con WhatsApp caída → alerta; la API de Meta nunca recibe el token en la URL', async function() {
  const err = new Error('401'); err.response = { status: 401, data: { error: { code: 190, message: 'Invalid OAuth access token' } } };
  const http = httpSim([['graph.facebook.com/v25.0/123', err]]);
  const { sup, enviados } = crear({ pool: poolSup(), http, env: { META_API_TOKEN: 'TOKENSECRETO', PHONE_NUMBER_ID: '123' } });
  const r = await sup._checks.checkWhatsapp();
  assert.equal(r.estado, 'error');
  assert.match(enviados[0], /CONEXIÓN CON WHATSAPP CAÍDA/);
  assert.doesNotMatch(enviados[0], /TOKENSECRETO/);
  assert.doesNotMatch(http.llamadas[0].url, /TOKENSECRETO/);
});

test('Telegram caído → se avisa por el canal externo (Healthchecks /fail), no por Telegram', async function() {
  const http = httpSim();
  const pool = poolSup();
  const { sup, enviados } = crear({ pool, http, telegramOk: false, env: { HEALTHCHECKS_ALERTAS_URL: 'https://hc-ping.com/abc' } });
  const r = await sup._checks.checkTelegram();
  assert.equal(r.estado, 'error');
  assert.equal(enviados.length, 0);
  const externo = http.llamadas.find(function(l) { return l.url === 'https://hc-ping.com/abc/fail'; });
  assert.ok(externo, 'debe avisar por el canal externo');
  assert.match(externo.body, /Telegram NO funcionan/);
});

test('si Telegram falla al enviar una alerta, se reenvía por el canal externo', async function() {
  const http = httpSim();
  const pool = poolSup({ leadsSinRespuesta: [{ id: 9, whatsapp_phone: '573001112233', olivia_enabled: true, last_customer_message_at: new Date(AHORA - 30 * MIN) }] });
  const { sup } = crear({ pool, http, telegramOk: false, env: { HEALTHCHECKS_ALERTAS_URL: 'https://hc-ping.com/abc' } });
  await sup._checks.checkSinRespuesta();
  const externo = http.llamadas.find(function(l) { return l.url.endsWith('/fail'); });
  assert.ok(externo);
  assert.match(externo.body, /\[Telegram no funcionó\].*CLIENTE SIN RESPUESTA/s);
});

test('cotizador: errores recientes en cot_errores y salud caída generan alertas', async function() {
  const http = httpSim([['cotizador', { status: 'error', motivo: 'Base de datos no disponible' }]]);
  const pool = poolSup({ cotErrores: { n: 3, ultimo: new Date(AHORA - 2 * MIN) } });
  const { sup, enviados } = crear({ pool, http, env: { COTIZADOR_HEALTH_URL: 'https://cotizador.example/api/health' } });
  const r = await sup._checks.checkCotizador();
  assert.equal(r.estado, 'error');
  assert.equal(enviados.length, 2);
});

test('cotizador: si la tabla cot_errores aún no existe, no rompe la supervisión', async function() {
  const pool = poolSup({ falla: 'cot_errores' });
  const orig = pool.query;
  pool.query = async function(sql, p) { if (sql.includes('cot_errores')) throw new Error('relation "cot_errores" does not exist'); return orig(sql, p); };
  const { sup } = crear({ pool });
  const r = await sup._checks.checkCotizador();
  assert.equal(r.estado, 'ok');
  assert.equal(r.tablaErrores, false);
});

test('n8n: ejecuciones fallidas de las últimas 24 h generan una alerta cada una', async function() {
  const http = httpSim([['/api/v1/executions', { data: [
    { id: '101', workflowId: 'w1', stoppedAt: new Date(AHORA - 60 * MIN).toISOString() },
    { id: '99', workflowId: 'w1', stoppedAt: new Date(AHORA - 3 * DIA).toISOString() }
  ] }]]);
  const { sup, enviados } = crear({ pool: poolSup(), http, env: { N8N_URL: 'https://n8n.example', N8N_API_KEY: 'k' } });
  const r = await sup._checks.checkN8n();
  assert.equal(r.fallidas24h, 1);
  assert.equal(enviados.length, 1);
  assert.match(enviados[0], /FALLÓ UN FLUJO DE n8n/);
});

test('backups: copia de hace 40 h → alerta; copia reciente → ok; sin configurar → no_configurado', async function() {
  let fecha = new Date(AHORA - 40 * 60 * MIN);
  const pool = poolSup();
  const { sup, enviados } = crear({ pool, extra: { ultimaCopiaDeSeguridad: function() { return Promise.resolve(fecha); } } });
  assert.equal((await sup._checks.checkBackups()).estado, 'error');
  assert.match(enviados[0], /copia de seguridad tiene 40 h/);
  fecha = new Date(AHORA - 2 * 60 * MIN);
  assert.equal((await sup._checks.checkBackups()).estado, 'ok');
  const sinConf = crear({ pool: poolSup() });
  assert.equal((await sinConf.sup._checks.checkBackups()).estado, 'no_configurado');
});

test('revisar(): latido externo solo "ok" si base y WhatsApp funcionan; /fail si no', async function() {
  const http = httpSim();
  const { sup } = crear({ pool: poolSup(), http, env: { HEALTHCHECKS_PING_URL: 'https://hc-ping.com/latido' } });
  await sup.revisar();
  assert.ok(http.llamadas.some(function(l) { return l.url === 'https://hc-ping.com/latido'; }));
  const resumen = sup.resumen();
  assert.ok(['ok', 'alerta', 'error'].includes(resumen.status));
  assert.equal(JSON.stringify(resumen).includes('573'), false, '/salud no expone datos de clientes');
});

test('revisar(): si la base no responde, avisa y manda /fail al latido externo', async function() {
  const http = httpSim();
  const pool = poolSup({ falla: 'SELECT 1' });
  const { sup, enviados } = crear({ pool, http, env: { HEALTHCHECKS_PING_URL: 'https://hc-ping.com/latido' } });
  await sup.revisar();
  assert.match(enviados[0], /BASE DE DATOS NO RESPONDE/);
  assert.ok(http.llamadas.some(function(l) { return l.url === 'https://hc-ping.com/latido/fail'; }));
});

test('un check que explota no detiene a los demás', async function() {
  const pool = poolSup();
  const orig = pool.query;
  pool.query = async function(sql, p) { if (sql.includes('MESSAGE_UNRESOLVABLE')) throw new Error('boom'); return orig(sql, p); };
  const { sup } = crear({ pool });
  const r = await sup.revisar();
  assert.equal(r.checks.no_procesados.estado, 'error');
  assert.ok(r.checks.vencimientos, 'los demás checks siguen corriendo');
});

test('resumen(): si la supervisión dejó de correr (> 15 min), /salud reporta error', async function() {
  let t = AHORA;
  const sup = crearSupervisor({ pool: poolSup(), http: httpSim(), env: {}, ahora: function() { return t; }, enviarTelegram: async function() { return true; }, log: { error() {} } });
  await sup.revisar();
  t = AHORA + 20 * MIN;
  const r = sup.resumen();
  assert.equal(r.status, 'error');
  assert.equal(r.supervisionAtrasada, true);
});

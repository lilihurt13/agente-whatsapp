// ═══════════════════════════════════════════════════════════════════════════
// SUPERVISIÓN (Fase 0, 15 dic 2026)
//
// Detecta cuando Olivia (y, más adelante, Veta) dejan de atender y avisa a
// Lili. Responde a los casos reales del 8–14 dic 2026: clientes sin respuesta
// durante días y alertas de Telegram fallando sin que nadie se enterara.
//
// Dos capas, para que una caída del propio sistema también se detecte:
//
// 1. Revisión interna (este módulo, cada 5 min dentro de Olivia):
//    - mensajes de clientes sin respuesta > 15 min;
//    - mensajes que no se pudieron procesar (MESSAGE_UNRESOLVABLE);
//    - conexión con WhatsApp (Graph API) y con Telegram;
//    - credenciales que vencen en 15, 7 y 1 días (Meta debug_token y un
//      registro manual para las demás, p. ej. Zernio);
//    - errores y salud del cotizador (tabla cot_errores y /api/health);
//    - ejecuciones fallidas de n8n (API pública de n8n);
//    - antigüedad de la última copia de seguridad (Railway).
//
// 2. Vigilancia externa (fuera de Railway, gratis):
//    - Olivia hace "ping" a Healthchecks.io cada 5 min. Si Olivia se cae, se
//      congela o Railway falla, los pings se detienen y Healthchecks avisa
//      a Lili por correo/Telegram sin depender de Olivia.
//    - Si Telegram no funciona, cada alerta se manda también como "fallo" a
//      Healthchecks, que la reenvía por correo.
//    - /salud responde 200/503 para un monitor de disponibilidad externo.
//
// Reglas: solo lee la base (más su propia tabla supervision_alertas); nunca
// escribe a clientes; nunca registra tokens ni contenido de mensajes en
// las alertas (solo nombre/ID del cliente y hace cuánto escribió).
// ═══════════════════════════════════════════════════════════════════════════

var MIN = 60 * 1000;
var DIA = 24 * 60 * MIN;
var UMBRAL_SIN_RESPUESTA_MIN = 15;
var DIAS_AVISO_VENCIMIENTO = [15, 7, 1];

var SQL_TABLAS = [
  'CREATE TABLE IF NOT EXISTS supervision_alertas (' +
    'clave TEXT PRIMARY KEY, ' +
    'tipo TEXT NOT NULL, ' +
    'detalle TEXT, ' +
    'primera_vez TIMESTAMPTZ NOT NULL DEFAULT NOW(), ' +
    'ultimo_aviso TIMESTAMPTZ NOT NULL DEFAULT NOW(), ' +
    'avisos INT NOT NULL DEFAULT 1, ' +
    'resuelta_en TIMESTAMPTZ' +
  ')',
  // Registro manual de vencimientos para credenciales que no se pueden
  // consultar por API (Zernio, Cloudinary, dominios…). Lo llena Lili o el
  // equipo técnico; NUNCA guarda el valor de la credencial, solo su nombre.
  'CREATE TABLE IF NOT EXISTS credenciales_vencimiento (' +
    'nombre TEXT PRIMARY KEY, ' +
    'vence_en TIMESTAMPTZ NOT NULL, ' +
    'nota TEXT' +
  ')',
  // Misma definición que contactos.js (la crea quien arranque primero).
  'CREATE TABLE IF NOT EXISTS contactos_clasificacion (' +
    'numero TEXT PRIMARY KEY, ' +
    "tipo TEXT NOT NULL DEFAULT 'potencial', " +
    'iniciada_por_lili BOOLEAN NOT NULL DEFAULT false, ' +
    'delegada BOOLEAN NOT NULL DEFAULT false, ' +
    'actualizado_en TIMESTAMPTZ NOT NULL DEFAULT NOW()' +
  ')',
  'ALTER TABLE contactos_clasificacion ADD COLUMN IF NOT EXISTS modo TEXT'
];

function crearSupervisor(deps) {
  var pool = deps.pool;
  var http = deps.http; // axios o equivalente con get/post
  var env = deps.env || {};
  var ahora = deps.ahora || function() { return Date.now(); };
  var enviarTelegram = deps.enviarTelegram;
  var estadoAlertas = deps.estadoAlertas || { telegram: {} };
  var log = deps.log || console;
  var recordarCadaMin = Number(env.SUPERVISION_RECORDAR_MIN || 120);

  var ultimoResultado = { revisadoEn: null, checks: {} };
  var ultimoPingExterno = null;

  function asegurarTablas() {
    return SQL_TABLAS.reduce(function(p, sql) {
      return p.then(function() { return pool.query(sql); });
    }, Promise.resolve());
  }

  // ── Canal de alertas con respaldo ──────────────────────────────────────
  function avisarExterno(texto) {
    if (!env.HEALTHCHECKS_ALERTAS_URL) return Promise.resolve(false);
    // /fail marca la verificación "Alertas Olivia" como fallida y
    // Healthchecks reenvía el cuerpo por correo.
    return http.post(String(env.HEALTHCHECKS_ALERTAS_URL).replace(/\/$/, '') + '/fail', texto, {
      headers: { 'Content-Type': 'text/plain' }, timeout: 10000
    }).then(function() { return true; }).catch(function(e) {
      log.error('Supervisión: no se pudo avisar por el canal externo: ' + e.message);
      return false;
    });
  }

  function emitir(texto) {
    return Promise.resolve(enviarTelegram ? enviarTelegram(texto) : false).then(function(ok) {
      if (ok) return 'telegram';
      return avisarExterno('[Telegram no funcionó] ' + texto).then(function(okExt) {
        if (!okExt) log.error('🚨 ALERTA SIN CANAL DISPONIBLE: ' + texto);
        return okExt ? 'externo' : 'ninguno';
      });
    });
  }

  // Deduplicación: una alerta por clave; recordatorio cada `recordarCadaMin`
  // mientras siga activa. Devuelve true si se emitió.
  function alertar(clave, tipo, texto) {
    return pool.query('SELECT ultimo_aviso, resuelta_en FROM supervision_alertas WHERE clave = $1', [clave]).then(function(r) {
      var fila = r.rows[0];
      var esRecordatorio = false;
      if (fila && !fila.resuelta_en) {
        var desde = ahora() - new Date(fila.ultimo_aviso).getTime();
        if (desde < recordarCadaMin * MIN) return false;
        esRecordatorio = true;
      }
      return emitir((esRecordatorio ? '⏰ RECORDATORIO — ' : '') + texto).then(function() {
        return pool.query(
          'INSERT INTO supervision_alertas (clave, tipo, detalle) VALUES ($1, $2, $3) ' +
          'ON CONFLICT (clave) DO UPDATE SET ultimo_aviso = NOW(), avisos = supervision_alertas.avisos + 1, ' +
          'detalle = EXCLUDED.detalle, resuelta_en = NULL',
          [clave, tipo, texto.slice(0, 1000)]
        ).then(function() { return true; });
      });
    });
  }

  function resolver(prefijoOClave, exacta) {
    var sql = exacta
      ? 'UPDATE supervision_alertas SET resuelta_en = NOW() WHERE clave = $1 AND resuelta_en IS NULL RETURNING clave'
      : 'UPDATE supervision_alertas SET resuelta_en = NOW() WHERE clave LIKE $1 AND resuelta_en IS NULL RETURNING clave';
    return pool.query(sql, [exacta ? prefijoOClave : prefijoOClave + '%']).then(function(r) { return r.rows.map(function(x) { return x.clave; }); });
  }

  // Cierra las alertas de un tipo cuyo problema ya no aparece.
  function resolverAusentes(prefijo, clavesActivas) {
    return pool.query('SELECT clave FROM supervision_alertas WHERE clave LIKE $1 AND resuelta_en IS NULL', [prefijo + '%']).then(function(r) {
      var porCerrar = r.rows.map(function(x) { return x.clave; }).filter(function(c) { return clavesActivas.indexOf(c) === -1; });
      return Promise.all(porCerrar.map(function(c) { return resolver(c, true); }));
    });
  }

  // ── Checks ─────────────────────────────────────────────────────────────

  function minutosDesde(fecha) { return Math.round((ahora() - new Date(fecha).getTime()) / MIN); }

  // Clientes cuyo último mensaje lleva > 15 min sin ninguna respuesta del
  // negocio (Olivia, Lili por el panel o Lili por la app). Incluye
  // conversaciones en pausa: si Lili tomó el control pero no ha
  // respondido, también es un cliente desatendido. Solo últimos 7 días.
  function checkSinRespuesta() {
    var umbral = Number(env.SUPERVISION_UMBRAL_MIN || UMBRAL_SIN_RESPUESTA_MIN);
    return pool.query(
      // 🆕 Proveedores, contactos personales y servicios externos no son
      // clientes: no generan alerta de "cliente sin respuesta".
      'SELECT l.id, l.whatsapp_phone, l.display_name, l.owner, l.olivia_enabled, l.last_customer_message_at, ' +
      'c.iniciada_por_lili, c.delegada ' +
      'FROM leads l LEFT JOIN contactos_clasificacion c ON c.numero = l.whatsapp_phone ' +
      "WHERE COALESCE(c.tipo, 'potencial') IN ('potencial', 'cliente') " +
      'AND last_customer_message_at IS NOT NULL ' +
      "AND last_customer_message_at < NOW() - ($1 || ' minutes')::interval " +
      "AND last_customer_message_at > NOW() - INTERVAL '7 days' " +
      'AND (last_business_message_at IS NULL OR last_business_message_at < last_customer_message_at) ' +
      'AND ($2::text IS NULL OR whatsapp_phone <> $2) ' +
      'ORDER BY last_customer_message_at ASC LIMIT 50',
      [String(umbral), env.LILI_NUMERO || null]
    ).then(function(r) {
      var claves = [];
      var envios = r.rows.map(function(l) {
        var clave = 'sin_respuesta:' + l.id + ':' + new Date(l.last_customer_message_at).toISOString();
        claves.push(clave);
        var quien = (l.display_name ? l.display_name + ' — ' : '') + l.whatsapp_phone;
        var modo = (l.iniciada_por_lili && !l.delegada) ? 'conversación iniciada por ti (Olivia en silencio)'
          : (l.olivia_enabled ? 'Olivia activa (no respondió)' : 'en pausa / a cargo de Lili');
        return alertar(clave, 'sin_respuesta',
          '🕒 CLIENTE SIN RESPUESTA hace ' + minutosDesde(l.last_customer_message_at) + ' min\n' +
          'Cliente: ' + quien + '\nEstado: ' + modo + '\nRevísalo en el panel. Si no es cliente, clasifícalo (proveedor, personal o servicio_externo) y no volverá a avisar.');
      });
      return Promise.all(envios).then(function() {
        return resolverAusentes('sin_respuesta:', claves).then(function() {
          return { estado: r.rows.length ? 'alerta' : 'ok', pendientes: r.rows.length };
        });
      });
    });
  }

  // Mensajes que Olivia no pudo asociar a ningún cliente.
  function checkNoProcesados() {
    return pool.query(
      "SELECT id, whatsapp_message_id, created_at FROM lead_events WHERE event_type = 'MESSAGE_UNRESOLVABLE' " +
      "AND created_at > NOW() - INTERVAL '2 days' ORDER BY created_at DESC LIMIT 20"
    ).then(function(r) {
      return Promise.all(r.rows.map(function(e) {
        return alertar('no_procesado:' + e.id, 'no_procesado',
          '❌ Llegó un mensaje de WhatsApp que Olivia NO pudo procesar (message_id ' + (e.whatsapp_message_id || '?') + '). Revisa WhatsApp Business directamente.');
      })).then(function() { return { estado: r.rows.length ? 'alerta' : 'ok', recientes: r.rows.length }; });
    });
  }

  function checkWhatsapp() {
    if (!env.META_API_TOKEN || !env.PHONE_NUMBER_ID) return Promise.resolve({ estado: 'no_configurado' });
    return http.get('https://graph.facebook.com/v25.0/' + env.PHONE_NUMBER_ID, {
      params: { fields: 'id,quality_rating,status' },
      headers: { Authorization: 'Bearer ' + env.META_API_TOKEN },
      timeout: 15000
    }).then(function(resp) {
      return resolver('conexion:whatsapp', true).then(function() {
        return { estado: 'ok', calidad: resp.data && resp.data.quality_rating, status: resp.data && resp.data.status };
      });
    }).catch(function(e) {
      var err = e.response && e.response.data && e.response.data.error;
      var detalle = err ? (err.code + ' ' + (err.message || '')).slice(0, 200) : e.message;
      return alertar('conexion:whatsapp', 'conexion',
        '🔌 CONEXIÓN CON WHATSAPP CAÍDA: Olivia no puede hablar con la API de Meta (' + detalle + '). Los clientes no reciben respuesta.')
        .then(function() { return { estado: 'error', detalle: detalle }; });
    });
  }

  function checkTelegram() {
    if (!deps.verificarTelegram) return Promise.resolve({ estado: 'no_configurado' });
    return deps.verificarTelegram().then(function(ok) {
      if (ok) return resolver('conexion:telegram', true).then(function() { return { estado: 'ok' }; });
      // Telegram no puede avisar de sí mismo: va directo al canal externo.
      var t = estadoAlertas.telegram || {};
      return pool.query('SELECT ultimo_aviso, resuelta_en FROM supervision_alertas WHERE clave = $1', ['conexion:telegram']).then(function(r) {
        var fila = r.rows[0];
        if (fila && !fila.resuelta_en && (ahora() - new Date(fila.ultimo_aviso).getTime()) < recordarCadaMin * MIN) return;
        return avisarExterno('🔌 Las alertas de Telegram NO funcionan: ' + (t.ultimoError || 'error desconocido')).then(function() {
          return pool.query(
            "INSERT INTO supervision_alertas (clave, tipo, detalle) VALUES ('conexion:telegram', 'conexion', $1) " +
            'ON CONFLICT (clave) DO UPDATE SET ultimo_aviso = NOW(), avisos = supervision_alertas.avisos + 1, detalle = EXCLUDED.detalle, resuelta_en = NULL',
            [t.ultimoError || null]
          );
        });
      }).then(function() { return { estado: 'error', detalle: t.ultimoError || null }; });
    });
  }

  // Días que faltan → umbral de aviso alcanzado (15, 7 o 1), o null.
  function umbralVencimiento(venceEnMs) {
    var dias = (venceEnMs - ahora()) / DIA;
    if (dias <= 0) return 0;
    var alcanzados = DIAS_AVISO_VENCIMIENTO.filter(function(d) { return dias <= d; });
    return alcanzados.length ? Math.min.apply(null, alcanzados) : null;
  }

  function alertarVencimiento(nombre, venceEnMs) {
    var umbral = umbralVencimiento(venceEnMs);
    if (umbral === null) return Promise.resolve({ nombre: nombre, vence: new Date(venceEnMs).toISOString(), estado: 'ok' });
    var dias = Math.max(0, Math.ceil((venceEnMs - ahora()) / DIA));
    var texto = umbral === 0
      ? '🔑 CREDENCIAL VENCIDA: ' + nombre + ' venció el ' + new Date(venceEnMs).toISOString().slice(0, 10) + '. Renuévala ya.'
      : '🔑 La credencial ' + nombre + ' vence en ' + dias + ' día(s) (' + new Date(venceEnMs).toISOString().slice(0, 10) + '). Renuévala antes.';
    // Una alerta por umbral: 15, 7, 1 y vencida.
    return alertar('vence:' + nombre + ':' + umbral, 'vencimiento', texto).then(function() {
      return { nombre: nombre, vence: new Date(venceEnMs).toISOString(), estado: umbral === 0 ? 'error' : 'alerta', dias: dias };
    });
  }

  // Tokens de Meta: se consulta su vencimiento real con debug_token.
  function vencimientoMeta(nombre, token) {
    if (!token || !env.META_APP_ID || !env.META_APP_SECRET) return Promise.resolve(null);
    return http.get('https://graph.facebook.com/v25.0/debug_token', {
      params: { input_token: token, access_token: env.META_APP_ID + '|' + env.META_APP_SECRET },
      timeout: 15000
    }).then(function(resp) {
      var d = resp.data && resp.data.data;
      if (!d) return { nombre: nombre, estado: 'desconocido' };
      if (d.is_valid === false) {
        return alertar('vence:' + nombre + ':invalido', 'vencimiento', '🔑 El token ' + nombre + ' ya NO es válido. Hay que generar uno nuevo.')
          .then(function() { return { nombre: nombre, estado: 'error', detalle: 'inválido' }; });
      }
      if (!d.expires_at) return { nombre: nombre, estado: 'ok', vence: 'nunca' };
      return alertarVencimiento(nombre, d.expires_at * 1000);
    }).catch(function(e) { return { nombre: nombre, estado: 'desconocido', detalle: e.message }; });
  }

  function checkVencimientos() {
    var tareas = [
      vencimientoMeta('META_API_TOKEN (WhatsApp)', env.META_API_TOKEN),
      vencimientoMeta('PAGE_ACCESS_TOKEN (página Facebook)', env.PAGE_ACCESS_TOKEN),
      pool.query('SELECT nombre, vence_en FROM credenciales_vencimiento').then(function(r) {
        return Promise.all(r.rows.map(function(c) { return alertarVencimiento(c.nombre, new Date(c.vence_en).getTime()); }));
      })
    ];
    return Promise.all(tareas).then(function(res) {
      var lista = [].concat(res[0] ? [res[0]] : [], res[1] ? [res[1]] : [], res[2] || []);
      var peor = lista.some(function(x) { return x.estado === 'error'; }) ? 'error' : lista.some(function(x) { return x.estado === 'alerta'; }) ? 'alerta' : 'ok';
      return { estado: peor, credenciales: lista };
    });
  }

  function checkCotizador() {
    var errores = pool.query(
      "SELECT COUNT(*)::int AS n, MAX(creado_en) AS ultimo FROM cot_errores WHERE creado_en > NOW() - INTERVAL '15 minutes'"
    ).then(function(r) { return r.rows[0]; }).catch(function(e) {
      // La tabla aún no existe si el cotizador nuevo no se ha desplegado.
      if (/cot_errores/.test(e.message)) return { n: 0, sinTabla: true };
      throw e;
    });
    var salud = env.COTIZADOR_HEALTH_URL
      ? http.get(env.COTIZADOR_HEALTH_URL, { timeout: 15000 }).then(function(resp) { return resp.data || { status: 'ok' }; })
        .catch(function(e) { return { status: 'error', motivo: e.response ? ('HTTP ' + e.response.status) : e.message }; })
      : Promise.resolve(null);
    return Promise.all([errores, salud]).then(function(res) {
      var err = res[0];
      var s = res[1];
      var tareas = [];
      if (err.n > 0) {
        tareas.push(alertar('cotizador:errores:' + new Date(err.ultimo).toISOString().slice(0, 16), 'cotizador',
          '🧮 El cotizador tuvo ' + err.n + ' error(es) en los últimos 15 min. Las cotizaciones pueden estar fallando.'));
      }
      if (s && s.status !== 'ok') {
        tareas.push(alertar('cotizador:salud', 'cotizador', '🧮 COTIZADOR CON PROBLEMAS: ' + (s.motivo || s.status)));
      } else if (s) {
        tareas.push(resolver('cotizador:salud', true));
      }
      return Promise.all(tareas).then(function() {
        var estado = (s && s.status === 'error') ? 'error' : (err.n > 0 || (s && s.status !== 'ok')) ? 'alerta' : 'ok';
        return { estado: estado, errores15min: err.n, salud: s ? s.status : 'no_configurado', tablaErrores: !err.sinTabla };
      });
    });
  }

  // Ejecuciones fallidas de n8n (API pública: GET /api/v1/executions).
  function checkN8n() {
    if (!env.N8N_URL || !env.N8N_API_KEY) return Promise.resolve({ estado: 'no_configurado' });
    return http.get(String(env.N8N_URL).replace(/\/$/, '') + '/api/v1/executions', {
      params: { status: 'error', limit: 20 },
      headers: { 'X-N8N-API-KEY': env.N8N_API_KEY },
      timeout: 15000
    }).then(function(resp) {
      var lista = (resp.data && resp.data.data) || [];
      var recientes = lista.filter(function(x) {
        var t = new Date(x.stoppedAt || x.startedAt || 0).getTime();
        return ahora() - t < DIA;
      });
      return Promise.all(recientes.map(function(x) {
        return alertar('n8n:' + x.id, 'flujo', '⚙️ FALLÓ UN FLUJO DE n8n (flujo ' + (x.workflowId || '?') + ', ejecución ' + x.id + '). Revisa n8n.');
      })).then(function() { return resolver('n8n:caido', true); }).then(function() {
        return { estado: recientes.length ? 'alerta' : 'ok', fallidas24h: recientes.length };
      });
    }).catch(function(e) {
      return alertar('n8n:caido', 'conexion', '⚙️ No se pudo consultar n8n (' + (e.response ? 'HTTP ' + e.response.status : e.message) + '). Puede estar caído.')
        .then(function() { return { estado: 'error', detalle: e.message }; });
    });
  }

  // Copias de seguridad: la fecha de la última copia la entrega una función
  // inyectada (Railway GraphQL con un token de proyecto). Alerta si no hay
  // copia en las últimas SUPERVISION_BACKUP_MAX_HORAS (por defecto 30 h,
  // para una copia diaria).
  function checkBackups() {
    if (!deps.ultimaCopiaDeSeguridad) return Promise.resolve({ estado: 'no_configurado' });
    var maxHoras = Number(env.SUPERVISION_BACKUP_MAX_HORAS || 30);
    return deps.ultimaCopiaDeSeguridad().then(function(fecha) {
      if (!fecha) {
        return alertar('backup:ninguna', 'backup', '💾 No se encontró ninguna copia de seguridad de la base de datos.')
          .then(function() { return { estado: 'error', ultima: null }; });
      }
      var horas = (ahora() - new Date(fecha).getTime()) / (60 * MIN);
      if (horas > maxHoras) {
        return alertar('backup:vieja', 'backup', '💾 La última copia de seguridad tiene ' + Math.round(horas) + ' h. Las copias automáticas están fallando.')
          .then(function() { return { estado: 'error', ultima: new Date(fecha).toISOString() }; });
      }
      return Promise.all([resolver('backup:ninguna', true), resolver('backup:vieja', true)]).then(function() {
        return { estado: 'ok', ultima: new Date(fecha).toISOString() };
      });
    }).catch(function(e) {
      return alertar('backup:consulta', 'backup', '💾 No se pudo verificar las copias de seguridad: ' + e.message)
        .then(function() { return { estado: 'error', detalle: e.message }; });
    });
  }

  // Latido externo: solo si lo esencial funciona (base + WhatsApp).
  function latidoExterno(checks) {
    if (!env.HEALTHCHECKS_PING_URL) return Promise.resolve(false);
    var sano = checks.base_de_datos && checks.base_de_datos.estado === 'ok' &&
      (!checks.whatsapp || checks.whatsapp.estado !== 'error');
    var url = String(env.HEALTHCHECKS_PING_URL).replace(/\/$/, '') + (sano ? '' : '/fail');
    return http.get(url, { timeout: 10000 }).then(function() { ultimoPingExterno = new Date(ahora()).toISOString(); return true; })
      .catch(function(e) { log.error('Supervisión: ping externo falló: ' + e.message); return false; });
  }

  function protegido(nombre, fn) {
    return Promise.resolve().then(fn).catch(function(e) {
      log.error('Supervisión: el check ' + nombre + ' falló: ' + e.message);
      return { estado: 'error', detalle: 'el check falló: ' + e.message };
    });
  }

  function revisar() {
    var checks = {};
    return protegido('base_de_datos', function() { return pool.query('SELECT 1').then(function() { return { estado: 'ok' }; }); })
      .then(function(db) {
        checks.base_de_datos = db;
        if (db.estado !== 'ok') return emitir('🗄️ BASE DE DATOS NO RESPONDE: Olivia no puede guardar ni leer clientes.');
        var lista = [
          ['sin_respuesta', checkSinRespuesta], ['no_procesados', checkNoProcesados], ['whatsapp', checkWhatsapp],
          ['telegram', checkTelegram], ['vencimientos', checkVencimientos], ['cotizador', checkCotizador],
          ['n8n', checkN8n], ['backups', checkBackups]
        ];
        return lista.reduce(function(p, par) {
          return p.then(function() { return protegido(par[0], par[1]).then(function(r) { checks[par[0]] = r; }); });
        }, Promise.resolve());
      })
      .then(function() { return latidoExterno(checks); })
      .then(function() {
        ultimoResultado = { revisadoEn: new Date(ahora()).toISOString(), checks: checks, ultimoPingExterno: ultimoPingExterno };
        return ultimoResultado;
      });
  }

  // Resumen sin datos de clientes, para /salud.
  function resumen() {
    var estados = Object.keys(ultimoResultado.checks).map(function(k) { return ultimoResultado.checks[k].estado; });
    var global = estados.indexOf('error') !== -1 ? 'error' : estados.indexOf('alerta') !== -1 ? 'alerta' : (ultimoResultado.revisadoEn ? 'ok' : 'iniciando');
    var vencida = ultimoResultado.revisadoEn && (ahora() - new Date(ultimoResultado.revisadoEn).getTime()) > 15 * MIN;
    return {
      status: vencida ? 'error' : global,
      revisadoEn: ultimoResultado.revisadoEn,
      supervisionAtrasada: !!vencida,
      componentes: Object.keys(ultimoResultado.checks).reduce(function(acc, k) { acc[k] = ultimoResultado.checks[k].estado; return acc; }, {})
    };
  }

  function iniciar(intervaloMin) {
    var cada = (intervaloMin || Number(env.SUPERVISION_INTERVALO_MIN || 5)) * MIN;
    return asegurarTablas().then(function() {
      setTimeout(function() { revisar().catch(function(e) { log.error('Supervisión: ' + e.message); }); }, 30 * 1000);
      return setInterval(function() { revisar().catch(function(e) { log.error('Supervisión: ' + e.message); }); }, cada);
    });
  }

  return {
    asegurarTablas: asegurarTablas, revisar: revisar, resumen: resumen, iniciar: iniciar,
    alertar: alertar, resolver: resolver, emitir: emitir, umbralVencimiento: umbralVencimiento,
    detalle: function() { return ultimoResultado; },
    _checks: { checkSinRespuesta: checkSinRespuesta, checkNoProcesados: checkNoProcesados, checkWhatsapp: checkWhatsapp,
      checkTelegram: checkTelegram, checkVencimientos: checkVencimientos, checkCotizador: checkCotizador,
      checkN8n: checkN8n, checkBackups: checkBackups }
  };
}

module.exports = { crearSupervisor: crearSupervisor, SQL_TABLAS: SQL_TABLAS, UMBRAL_SIN_RESPUESTA_MIN: UMBRAL_SIN_RESPUESTA_MIN };

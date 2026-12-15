// ═══════════════════════════════════════════════════════════════════════════
// 🆕 FASE 0 (15 dic 2026) — TIPOS DE CONTACTO Y SILENCIO DE OLIVIA
//
// Regla de Lili: Olivia solo atiende a clientes potenciales y clientes
// existentes. Nunca responde a proveedores, contactos personales (familia,
// médicos, amigos) ni servicios externos como si fueran clientes de Hecho
// por Lili. Y cuando Lili inicia una conversación desde la app de WhatsApp
// Business, Olivia guarda silencio hasta que Lili se la delegue
// explícitamente (/control?cmd=delegar) o hasta que se cumpla una regla de
// reactivación aprobada por Lili. Hoy NO hay ninguna regla de reactivación
// aprobada: la única forma de que Olivia retome es la delegación manual.
//
// El silencio se aplica con el mecanismo que ya usa todo Olivia: `pausados`.
// Este módulo decide QUIÉN debe quedar en silencio y evita que un
// "reactivar todo" o un "reanudar" despierte por error a esos contactos.
// ═══════════════════════════════════════════════════════════════════════════

var TIPOS = {
  potencial: 'Cliente potencial',
  cliente: 'Cliente existente',
  proveedor: 'Proveedor',
  personal: 'Contacto personal',
  servicio_externo: 'Servicio externo'
};
var TIPOS_COMERCIALES = ['potencial', 'cliente'];

// Modo individual que Lili elige desde el panel (null = automático según tipo):
//   atender  → Olivia responde (solo clientes potenciales o existentes)
//   silencio → Olivia no responde
//   alerta   → Olivia no responde y le avisa a Lili por Telegram
var MODOS = {
  atender: 'Olivia atiende',
  silencio: 'Olivia en silencio',
  alerta: 'Olivia en silencio y me avisa'
};

// Reglas de reactivación aprobadas por Lili. Vacío a propósito: mientras no
// apruebe una, una conversación iniciada por ella solo vuelve a Olivia por
// delegación manual. (Si algún día se aprueba una, se agrega aquí con su
// prueba y su fecha de aprobación en el documento maestro.)
var REGLAS_REACTIVACION_APROBADAS = [];

function normalizarTipo(t) {
  if (!t) return null;
  var v = String(t).trim().toLowerCase().replace(/[\s-]+/g, '_');
  var alias = {
    potencial: 'potencial', prospecto: 'potencial', lead: 'potencial',
    cliente: 'cliente', existente: 'cliente', cliente_existente: 'cliente',
    proveedor: 'proveedor',
    personal: 'personal', familia: 'personal', familiar: 'personal', amigo: 'personal', medico: 'personal', 'médico': 'personal',
    servicio: 'servicio_externo', servicio_externo: 'servicio_externo', externo: 'servicio_externo'
  };
  return alias[v] || null;
}

function crearClasificador(deps) {
  var pool = deps.pool;
  var log = deps.log || console;
  var mapa = {}; // numero -> { tipo, iniciadaPorLili, delegada, modo }

  function guardar(numero) {
    var c = mapa[numero];
    return pool.query(
      'INSERT INTO contactos_clasificacion (numero, tipo, iniciada_por_lili, delegada, modo, actualizado_en) ' +
      'VALUES ($1, $2, $3, $4, $5, NOW()) ON CONFLICT (numero) DO UPDATE SET ' +
      'tipo = $2, iniciada_por_lili = $3, delegada = $4, modo = $5, actualizado_en = NOW()',
      [numero, c.tipo, !!c.iniciadaPorLili, !!c.delegada, c.modo || null]
    ).catch(function(e) { log.error('Error guardando clasificación de ' + numero + ': ' + e.message); });
  }

  return {
    TIPOS: TIPOS,
    normalizarTipo: normalizarTipo,

    MODOS: MODOS,

    asegurarTabla: function() {
      return pool.query(
        'CREATE TABLE IF NOT EXISTS contactos_clasificacion (' +
        'numero TEXT PRIMARY KEY, ' +
        "tipo TEXT NOT NULL DEFAULT 'potencial', " +
        'iniciada_por_lili BOOLEAN NOT NULL DEFAULT false, ' +
        'delegada BOOLEAN NOT NULL DEFAULT false, ' +
        'actualizado_en TIMESTAMPTZ NOT NULL DEFAULT NOW())'
      ).then(function() {
        return pool.query('ALTER TABLE contactos_clasificacion ADD COLUMN IF NOT EXISTS modo TEXT');
      });
    },

    cargar: function() {
      return pool.query('SELECT numero, tipo, iniciada_por_lili, delegada, modo FROM contactos_clasificacion').then(function(r) {
        mapa = {};
        r.rows.forEach(function(row) {
          mapa[row.numero] = { tipo: row.tipo, iniciadaPorLili: row.iniciada_por_lili, delegada: row.delegada, modo: row.modo || null };
        });
        return r.rows.length;
      });
    },

    obtener: function(numero) {
      var c = mapa[numero];
      return c ? { tipo: c.tipo, iniciadaPorLili: !!c.iniciadaPorLili, delegada: !!c.delegada, modo: c.modo || null } : null;
    },

    // ¿Olivia debe guardar silencio con este contacto?
    debeGuardarSilencio: function(numero) {
      var c = mapa[numero];
      if (!c) return false;
      if (c.modo === 'silencio' || c.modo === 'alerta') return true;
      if (TIPOS_COMERCIALES.indexOf(c.tipo) === -1) return true;
      if (c.modo === 'atender') return false;
      if (c.iniciadaPorLili && !c.delegada) return true;
      return false;
    },

    // ¿Avisar a Lili por Telegram cuando este contacto escriba?
    debeAlertar: function(numero) {
      var c = mapa[numero];
      return !!(c && c.modo === 'alerta');
    },

    motivoSilencio: function(numero) {
      var c = mapa[numero];
      if (!c) return null;
      if (c.modo === 'silencio' || c.modo === 'alerta') return MODOS[c.modo] + ' (elegido por Lili)';
      if (TIPOS_COMERCIALES.indexOf(c.tipo) === -1) return TIPOS[c.tipo] || c.tipo;
      if (c.iniciadaPorLili && !c.delegada) return 'Conversación iniciada por Lili (sin delegar)';
      return null;
    },

    // Lili escribió primero a un contacto que nunca le había escrito.
    registrarInicioLili: function(numero) {
      var c = mapa[numero];
      if (c && c.iniciadaPorLili) return Promise.resolve(false);
      mapa[numero] = { tipo: c ? c.tipo : 'potencial', iniciadaPorLili: true, delegada: false, modo: c ? c.modo : null };
      log.log('🤫 Conversación iniciada por Lili con ' + numero + ' — Olivia en silencio hasta que Lili la delegue');
      return guardar(numero).then(function() { return true; });
    },

    clasificar: function(numero, tipo) {
      var t = normalizarTipo(tipo);
      if (!t) return Promise.reject(new Error('Tipo no válido: usa potencial, cliente, proveedor, personal o servicio_externo'));
      var c = mapa[numero] || { iniciadaPorLili: false, delegada: false, modo: null };
      // Si pasa a no comercial, un "atender" previo deja de valer.
      var modo = (c.modo === 'atender' && TIPOS_COMERCIALES.indexOf(t) === -1) ? null : c.modo;
      mapa[numero] = { tipo: t, iniciadaPorLili: c.iniciadaPorLili, delegada: c.delegada, modo: modo };
      return guardar(numero).then(function() { return t; });
    },

    // Lili le entrega la conversación a Olivia. Solo para contactos comerciales.
    delegar: function(numero) {
      var c = mapa[numero] || { tipo: 'potencial', iniciadaPorLili: false };
      if (TIPOS_COMERCIALES.indexOf(c.tipo) === -1) {
        return Promise.reject(new Error('Es ' + (TIPOS[c.tipo] || c.tipo) + ': primero cámbialo a potencial o cliente'));
      }
      mapa[numero] = { tipo: c.tipo, iniciadaPorLili: !!c.iniciadaPorLili, delegada: true, modo: (c.modo === 'silencio' || c.modo === 'alerta') ? null : c.modo };
      return guardar(numero).then(function() { return true; });
    },

    // Lili decide individualmente desde el panel. 'auto' vuelve a la regla por tipo.
    fijarModo: function(numero, modo) {
      var m = modo === 'auto' ? null : modo;
      if (m !== null && !MODOS[m]) return Promise.reject(new Error('Modo no válido: usa atender, silencio, alerta o auto'));
      var c = mapa[numero] || { tipo: 'potencial', iniciadaPorLili: false, delegada: false, modo: null };
      if (m === 'atender' && TIPOS_COMERCIALES.indexOf(c.tipo) === -1) {
        return Promise.reject(new Error('Es ' + (TIPOS[c.tipo] || c.tipo) + ': Olivia solo atiende clientes. Cambia primero el tipo.'));
      }
      mapa[numero] = { tipo: c.tipo, iniciadaPorLili: !!c.iniciadaPorLili, delegada: m === 'atender' ? true : !!c.delegada, modo: m };
      return guardar(numero).then(function() { return m || 'auto'; });
    },

    reglasReactivacion: function() { return REGLAS_REACTIVACION_APROBADAS.slice(); },

    _mapa: function() { return mapa; }
  };
}

module.exports = { crearClasificador: crearClasificador, normalizarTipo: normalizarTipo, TIPOS: TIPOS, TIPOS_COMERCIALES: TIPOS_COMERCIALES, MODOS: MODOS };

// ═══════════════════════════════════════════════════════════════════════════
// FASE 0 (15 dic 2026) — Conversaciones pendientes y oportunidades
// recuperables de los últimos N días (por defecto 30). SOLO LECTURA.
//
// - Abre una transacción READ ONLY: Postgres rechaza cualquier escritura.
// - No envía mensajes a nadie.
// - Escribe el informe en backups/ (carpeta ignorada por git), porque
//   contiene datos de clientes y el repositorio es público.
//
// Uso (desde un computador con la URL pública de la base, sin pegarla en
// ningún archivo):
//   DATABASE_URL="postgresql://..." node scripts/recuperacion_30_dias.js [dias]
//
// Fuentes que cruza:
//   1. lead_events MESSAGE_UNRESOLVABLE: mensajes que Olivia descartó (p. ej.
//      clientes con nombre de usuario, sin número). Agrupados por el ID que
//      Meta entregó; NUNCA se unen con otros registros por nombre o foto.
//   2. conversaciones: si el último turno guardado es del cliente, nadie le
//      respondió desde Olivia.
//   3. leads en pausa (Lili a cargo) cuyo último mensaje del cliente es
//      posterior al último mensaje de Lili.
// Clasificación de oportunidad por palabras clave (heurística, para revisar
// a mano, no para decidir sola).
// ═══════════════════════════════════════════════════════════════════════════

const fs = require('fs');
const path = require('path');

const REGLAS = [
  { tipo: 'PAGO POR VERIFICAR', prioridad: 1, patron: /(comprobante|soporte|transferen|consign|anticipo|abono|pagu[eé]|ya pag|nequi|daviplata|bancolombia)/i },
  { tipo: 'PEDIDO EN CURSO (entrega/saldo)', prioridad: 2, patron: /(mi pedido|estado de mi|direcci[oó]n|barrio|apto|calle|carrera|env[ií]o|entrega|cu[aá]nto (es que )?(me )?(resto|falta|debo)|saldo)/i },
  { tipo: 'INSTALACIÓN / POSVENTA', prioridad: 2, patron: /(instala|chazo|tornillo|colgar|montar|ya (me )?lleg)/i },
  { tipo: 'INTENCIÓN DE COMPRA / COTIZACIÓN', prioridad: 3, patron: /(precio|cu[aá]nto (vale|cuesta)|cotiza|medida|cm\b|repisa|escritorio|mesa|quiero|me interesa)/i }
];

function clasificar(textos) {
  const t = textos.filter(Boolean).join(' \n ');
  for (const r of REGLAS) if (r.patron.test(t)) return { tipo: r.tipo, prioridad: r.prioridad };
  return { tipo: 'SIN CLASIFICAR (revisar)', prioridad: 4 };
}

function fecha(d) { return d ? new Date(d).toISOString().replace('T', ' ').slice(0, 16) + ' UTC' : '—'; }

async function main() {
  const dias = Number(process.argv[2] || 30);
  if (!process.env.DATABASE_URL) {
    console.error('❌ Falta DATABASE_URL (solo como variable de entorno, nunca en un archivo).');
    process.exit(1);
  }
  const { Client } = require('pg');
  const client = new Client({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false } });
  await client.connect();
  await client.query('BEGIN TRANSACTION READ ONLY');
  try {
    // 1. Mensajes descartados.
    const descartados = (await client.query(
      "SELECT created_at, whatsapp_message_id, metadata FROM lead_events " +
      "WHERE event_type = 'MESSAGE_UNRESOLVABLE' AND created_at > NOW() - ($1 || ' days')::interval ORDER BY created_at",
      [String(dias)]
    )).rows;
    const porRemitente = new Map();
    for (const e of descartados) {
      const p = (e.metadata && e.metadata.payload) || {};
      const c = (p.contacts && p.contacts[0]) || {};
      const m = (p.messages && p.messages[0]) || {};
      const id = m.from_user_id || c.user_id || m.from || c.wa_id || 'SIN_ID';
      if (!porRemitente.has(id)) porRemitente.set(id, { id, nombre: c.profile && c.profile.name, usuario: c.profile && c.profile.username, mensajes: [] });
      porRemitente.get(id).mensajes.push({ en: e.created_at, tipo: m.type || (e.metadata && e.metadata.message_type), texto: m.text && m.text.body });
    }

    // 2 y 3. Leads con mensajes recientes.
    const leads = (await client.query(
      'SELECT l.id, l.whatsapp_phone, l.display_name, l.product, l.lifecycle_stage, l.lead_temperature, l.owner, l.olivia_enabled, ' +
      'l.last_customer_message_at, c.mensajes AS conversacion, ' +
      "(SELECT MAX(COALESCE(occurred_at, created_at)) FROM messages m WHERE m.lead_id = l.id AND m.direction = 'OUTBOUND') AS ultimo_saliente, " +
      "(SELECT array_agg(text_content ORDER BY id DESC) FROM (SELECT id, text_content FROM messages m WHERE m.lead_id = l.id AND m.direction = 'INBOUND' ORDER BY id DESC LIMIT 5) t) AS ultimos_textos " +
      'FROM leads l LEFT JOIN conversaciones c ON c.numero = l.whatsapp_phone ' +
      "WHERE l.last_customer_message_at > NOW() - ($1 || ' days')::interval ORDER BY l.last_customer_message_at DESC",
      [String(dias)]
    )).rows;

    const pendientes = [];
    for (const l of leads) {
      const conv = Array.isArray(l.conversacion) ? l.conversacion : [];
      const ultimo = conv[conv.length - 1];
      const sinRespuestaOlivia = ultimo && ultimo.role === 'user';
      const sinRespuestaLili = !l.olivia_enabled && (!l.ultimo_saliente || new Date(l.ultimo_saliente) < new Date(l.last_customer_message_at));
      if (!sinRespuestaOlivia && !sinRespuestaLili) continue;
      pendientes.push({ l, motivo: sinRespuestaLili ? 'En pausa (a cargo de Lili) sin respuesta posterior' : 'Último turno del cliente sin respuesta de Olivia' });
    }

    // Informe.
    const filas = [];
    filas.push('# Conversaciones pendientes y oportunidades — últimos ' + dias + ' días');
    filas.push('Generado: ' + fecha(new Date()) + ' · Fuente: base de producción en modo SOLO LECTURA · No se envió nada a nadie.\n');
    filas.push('## 1. Mensajes que Olivia descartó (' + porRemitente.size + ' remitentes, ' + descartados.length + ' mensajes)\n');
    const lista1 = [...porRemitente.values()].map(function(r) { return Object.assign(r, clasificar(r.mensajes.map(function(m) { return m.texto; }))); })
      .sort(function(a, b) { return a.prioridad - b.prioridad; });
    for (const r of lista1) {
      filas.push('### ' + r.tipo + ' — ' + (r.nombre || 'sin nombre') + (r.usuario ? ' (@' + r.usuario + ')' : '') + ' · ID ' + r.id);
      filas.push('Mensajes: ' + r.mensajes.length + ' · primero ' + fecha(r.mensajes[0].en) + ' · último ' + fecha(r.mensajes[r.mensajes.length - 1].en));
      for (const m of r.mensajes) filas.push('- ' + fecha(m.en) + ' [' + (m.tipo || '?') + '] ' + (m.texto ? m.texto.slice(0, 200) : '(adjunto/audio: revisar en WhatsApp)'));
      filas.push('');
    }
    filas.push('## 2. Clientes con respuesta pendiente (' + pendientes.length + ')\n');
    pendientes.map(function(p) {
      const textos = (p.l.ultimos_textos || []).concat((p.l.conversacion || []).filter(function(x) { return x.role === 'user'; }).slice(-3).map(function(x) { return typeof x.content === 'string' ? x.content : ''; }));
      return Object.assign(p, clasificar(textos), { textos });
    }).sort(function(a, b) { return a.prioridad - b.prioridad; }).forEach(function(p) {
      filas.push('### ' + p.tipo + ' — ' + (p.l.display_name || 'sin nombre') + ' · ' + p.l.whatsapp_phone + ' (lead ' + p.l.id + ')');
      filas.push('Motivo: ' + p.motivo + ' · Producto: ' + (p.l.product || '—') + ' · Etapa: ' + p.l.lifecycle_stage + ' · Último mensaje del cliente: ' + fecha(p.l.last_customer_message_at));
      p.textos.filter(Boolean).slice(0, 3).forEach(function(t) { filas.push('- «' + String(t).slice(0, 200) + '»'); });
      filas.push('');
    });
    filas.push('---\nClasificación automática por palabras clave: verifícala antes de actuar. Ningún pago se da por confirmado sin revisar el banco.');

    const carpeta = path.join(__dirname, '..', 'backups');
    fs.mkdirSync(carpeta, { recursive: true });
    const archivo = path.join(carpeta, 'recuperacion_' + new Date().toISOString().slice(0, 10) + '.md');
    fs.writeFileSync(archivo, filas.join('\n'));
    console.log('✅ Informe: ' + archivo + ' — ' + porRemitente.size + ' remitentes descartados, ' + pendientes.length + ' clientes pendientes.');
  } finally {
    await client.query('ROLLBACK');
    await client.end();
  }
}

if (require.main === module) {
  main().catch(function(e) { console.error('❌ ' + e.message); process.exit(1); });
}

module.exports = { clasificar };

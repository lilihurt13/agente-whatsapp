'use strict';

// Portable, no transport to clients. Only use with synthetic, explicit chat selectors.
const revision = () => ({ estado: 'revision' });
const idValido = id => typeof id === 'string' && /^[1-9]\d{0,14}$/.test(id);
const valorValido = n => Number.isSafeInteger(n) && n > 0;
const medio = { olivia: 'instalado_medellin', veta: 'instalado_medellin', envio: 'envio_nacional' };
const esMedellin = ciudad => ciudad.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase() === 'medellin';
const formatear = precio => new Intl.NumberFormat('es-CO').format(precio);
const canales = new Set(['olivia', 'veta']);

function crearPiloto(canal, { env = process.env, fetchImpl = globalThis.fetch } = {}) {
  if (!canales.has(canal)) throw Error('Canal de piloto desconocido');
  const selector = canal === 'olivia' ? 'COTIZADOR_TEST_OLIVIA_CHAT_ID' : 'COTIZADOR_TEST_VETA_CHAT_ID';
  const activo = chatId => env.COTIZADOR_COMPARTIDO_ENABLED === 'true'
    && typeof chatId === 'string' && chatId !== '' && (chatId === env[selector] ||
      (canal === 'olivia' && env.COTIZADOR_COMPARTIDO_OLIVIA_LIVE === 'true'));

  async function llamar(ruta, cuerpo) {
    const token = env.COTIZADOR_COMPARTIDO_TOKEN;
    if (typeof token !== 'string' || !/^\S{32,480}$/.test(token)) return null;
    const timer = new AbortController();
    const id = setTimeout(() => timer.abort(), 3000);
    try {
      const base = new URL(env.COTIZADOR_COMPARTIDO_ORIGIN);
      if (base.protocol !== 'https:' || base.username || base.password ||
          base.pathname !== '/' || base.search || base.hash) return null;
      const r = await fetchImpl(new URL(ruta, base), {
        method: cuerpo ? 'POST' : 'GET',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
        body: cuerpo ? JSON.stringify(cuerpo) : undefined,
        signal: timer.signal, redirect: 'error', cache: 'no-store',
      });
      return r.ok ? await r.json() : null;
    } catch { return null; }
    finally { clearTimeout(id); }
  }

  async function consultar(chatId, datos) {
    if (!activo(chatId)) return { estado: 'fuera_del_piloto' };
    if (!datos || typeof datos !== 'object') return revision();
    const { largo, profundidad, cantidad, modalidad, espesor = 3.6, tipo = 'Ensanduchada' } = datos;
    const ciudad = typeof datos.ciudad === 'string' ? datos.ciudad.trim() : '';
    const local = esMedellin(ciudad);
    if (!Number.isFinite(largo) || !Number.isFinite(profundidad) || largo <= 0 || profundidad <= 0 ||
        !valorValido(cantidad) || cantidad > 20 || !ciudad || ciudad.length > 80 ||
        espesor !== 3.6 || tipo !== 'Ensanduchada' ||
        modalidad !== (local ? medio[canal] : medio.envio)) return revision();
    const solicitud = { largo, profundidad, cantidad, ciudad, modalidad, espesor, tipo };
    // No enviar chatId, alias, dirección ni ningún dato fuera de la cotización.
    const salida = await llamar('/api/agentes/repisa', { largo, profundidad, cantidad, ciudad, espesor, tipo });
    if (salida?.estado === 'por_aprobar' && idValido(salida.revisionId) && valorValido(salida.precioSugerido)) {
      return {
        estado: 'por_aprobar',
        borrador: 'Voy a confirmar el precio de esa medida antes de darte el valor.',
        seguimiento: { revisionId: salida.revisionId, solicitud },
        alertaPrivada: { revisionId: salida.revisionId, precioSugerido: salida.precioSugerido,
          nueva: salida.avisoNuevo === true },
      };
    }
    if (!valorValido(salida?.precioProductos)) return revision();
    if (salida.estado === 'catalogo' && local) {
      return { estado: 'catalogo', precioProductos: salida.precioProductos,
        borrador: 'El total para ' + cantidad + (cantidad === 1 ? ' repisa' : ' repisas') +
          ' de ' + largo + ' × ' + profundidad + ' cm es de $' + formatear(salida.precioProductos) +
          ' COP, con instalación estándar en Medellín.' };
    }
    if (salida.estado === 'flete_pendiente' && !local) {
      return { estado: 'flete_pendiente',
        alertaPrivada: { subtotalProducto: salida.precioProductos },
        borrador: 'Voy a confirmar el costo del envío antes de darte el total.' };
    }
    return revision();
  }

  // El canal recupera el registro de SU conversación. Se vuelve a verificar el precio
  // actual después de la aprobación. Nunca envía mensajes ni marca un envío consumido.
  async function revisar(chatId, seguimiento, { elegible = () => false } = {}) {
    if (!activo(chatId)) return { estado: 'fuera_del_piloto' };
    if (!idValido(seguimiento?.revisionId) || !seguimiento?.solicitud) return revision();
    if (await elegible(chatId, seguimiento) !== true) return { estado: 'retener' };
    const estadoActual = await llamar('/api/agentes/revisiones/' + seguimiento.revisionId);
    if (estadoActual?.estado === 'pendiente' || estadoActual?.estado === 'rechazado') return { estado: estadoActual.estado };
    if (estadoActual?.estado !== 'aprobado') return revision();
    const resultado = await consultar(chatId, seguimiento.solicitud);
    if (await elegible(chatId, seguimiento) !== true) return { estado: 'retener' };
    return ['catalogo', 'flete_pendiente'].includes(resultado.estado) ? resultado : revision();
  }

  return { activo, consultar, revisar };
}

module.exports = { crearPiloto };

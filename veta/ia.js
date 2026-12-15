'use strict';
// Decisión de Veta con Claude: responder, escalar a Lili o ignorar.
const Anthropic = require('@anthropic-ai/sdk');
const { z } = require('zod');
const { zodOutputFormat } = require('@anthropic-ai/sdk/helpers/zod');
const { CATALOGO, REGLAS } = require('./conocimiento');

const Decision = z.object({
  accion: z.enum(['responder', 'escalar', 'ignorar']),
  respuesta: z.string(),
  mensaje_espera: z.string(),
  motivo: z.string(),
  oportunidad: z.enum(['alta', 'media', 'baja', 'ninguna'])
});

const INSTRUCCIONES_SALIDA = `
FORMATO DE TU DECISIÓN:
- accion: "responder" si puedes contestar completo y con información confirmada; "escalar" si Lili debe intervenir (ver LÍMITES); "ignorar" solo para spam, emojis sueltos en comentarios o mensajes sin intención (por ejemplo "🔥", "❤️" en un comentario).
- respuesta: el texto exacto para el cliente. Si escalas, escribe igual tu mejor borrador para que Lili lo revise (nunca inventes datos en el borrador; deja indicado entre corchetes lo que Lili debe completar).
- mensaje_espera: solo si escalas un mensaje directo, una frase breve y cálida para el cliente mientras Lili confirma (por ejemplo: "Déjame confirmarlo con Lili y te escribo en un momento 😊"). Vacío en los demás casos.
- motivo: en pocas palabras, por qué escalas o qué resolviste.
- oportunidad: probabilidad de venta que ves en esta conversación.
`;

function crearIA(opciones) {
  const client = opciones.client || new Anthropic();
  const modelo = opciones.modelo || 'claude-opus-5-5';
  const sistema = [REGLAS, 'CONOCIMIENTO CONFIRMADO:', CATALOGO, INSTRUCCIONES_SALIDA].join('\n');

  async function decidir(ctx) {
    const aprendido = (ctx.aprendido || []).map(function(k) { return '- Cliente: «' + k.pregunta + '» → Lili respondió: «' + k.respuesta + '»'; }).join('\n');
    const hist = (ctx.historial || []).map(function(m) {
      const quien = m.autor === 'cliente' ? 'Cliente' : (m.autor === 'lili' ? 'Lili' : 'Veta');
      return quien + ': ' + m.texto;
    }).join('\n');
    const contenido = [
      aprendido ? 'RESPUESTAS APROBADAS POR LILI (úsalas como referencia confirmada):\n' + aprendido : '',
      'CANAL: ' + (ctx.canal === 'dm' ? 'mensaje directo de Instagram' : 'comentario público en una publicación de Instagram') +
        (ctx.extra && ctx.extra.enlace ? ' (' + ctx.extra.enlace + ')' : ''),
      'USUARIO: @' + ctx.usuario,
      hist ? 'CONVERSACIÓN RECIENTE (la última línea es el mensaje nuevo):\n' + hist : 'MENSAJE NUEVO:\n' + ctx.texto
    ].filter(Boolean).join('\n\n');

    const r = await client.messages.parse({
      model: modelo,
      max_tokens: 4000,
      output_config: { effort: 'medium', format: zodOutputFormat(Decision) },
      system: sistema,
      messages: [{ role: 'user', content: contenido }]
    });
    if (r.stop_reason === 'refusal' || !r.parsed_output) {
      return { accion: 'escalar', respuesta: '', mensaje_espera: '', motivo: 'no pude generar una respuesta segura', oportunidad: 'ninguna' };
    }
    return r.parsed_output;
  }

  return { decidir };
}

module.exports = { crearIA, Decision };

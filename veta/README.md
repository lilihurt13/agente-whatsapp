# Veta (Instagram)

Servicio que atiende los mensajes directos y comentarios de Instagram de Hecho por Lili las 24 horas.

- **Entrada:** webhooks de Zernio (`message.received`, `message.sent`, `comment.received`) en `POST /webhooks/zernio`, firmados con Standard Webhooks.
- **Decisión:** Claude, con el conocimiento confirmado de `conocimiento.js` y las respuestas aprobadas por Lili.
- **Salida:** respuesta por Zernio, o alerta a Lili por Telegram con un borrador.

## Modos

- `borrador` (por defecto): Veta no envía nada a clientes; cada respuesta llega a Telegram para que Lili la apruebe.
- `auto`: responde sola lo que sabe y escala lo demás.
- Cuentas de prueba (`/prueba usuario`): reciben respuestas automáticas incluso en modo borrador.

## Telegram

Responder a una alerta con:

- `ok`: envía el borrador;
- `no`: lo descarta;
- `pausa`: Veta no interviene en esa conversación;
- cualquier otro texto: Veta lo envía tal cual y lo aprende.

Comandos: `/estado`, `/pendientes`, `/modo auto|borrador`, `/prueba usuario`, `/quitarprueba usuario`, `/reanudar usuario`, `/aprendido`, `/olvidar n`.

Si Lili escribe desde la app de Instagram en una conversación, Veta se aparta de ella durante `VETA_PAUSA_HORAS` horas.

## Variables

| Variable | Descripción |
|---|---|
| `DATABASE_URL` | Postgres (tablas `veta_*`). |
| `ZERNIO_API_KEY` | Clave de API de Zernio. |
| `ZERNIO_WEBHOOK_SECRET` | Secreto de firma del webhook. |
| `ANTHROPIC_API_KEY` | Clave de Anthropic. |
| `VETA_TELEGRAM_TOKEN` | Token del bot de Telegram de Veta (bot propio, distinto del de Olivia). |
| `TELEGRAM_CHAT_ID` | Chat de Lili. |
| `VETA_MODO` | Modo inicial: `borrador` o `auto`. |
| `VETA_PAUSA_HORAS` | Horas de pausa (12 por defecto). |
| `VETA_RECORDAR_HORAS` | Horas antes del recordatorio (2 por defecto). |

## Pruebas

```bash
TEST_DATABASE_URL=postgres://... npm test
```

# Fase 0 — Recuperación de Olivia y sistema de supervisión (15 dic 2026)

Rama: `fase0/recuperacion-y-supervision` (sin desplegar). Cotizador: rama
`fase0/seguridad-y-salud` en `Cotizador-hpl`.

Este documento no contiene datos de clientes: el repositorio es público.
El listado de conversaciones pendientes se genera aparte con
`scripts/recuperacion_30_dias.js` y se guarda en `backups/` (ignorado por git).

## 1. Diagnóstico

| # | Problema | Evidencia | Causa raíz |
|---|---|---|---|
| 1 | Mensajes de clientes descartados como "NO MANEJADO" | 24 mensajes de 2 clientes (8–14 dic) en los registros de Railway, con comprobante de anticipo, dirección de envío y preguntas por saldo | Desde abril de 2026 Meta identifica a usuarios con **nombre de usuario de WhatsApp** por BSUID (`messages[].from_user_id`, `contacts[].user_id`) y omite `from`/`wa_id` si no hubo contacto por teléfono en 30 días. `resolverNumeroRemitente()` solo aceptaba números |
| 2 | Ninguna alerta llegó a Lili | `Error notificando Telegram: 404 Not Found` en cada alerta | Telegram responde 404 cuando el **token del bot es inválido o fue revocado**. Un token antiguo de bot está en el historial público del repo (jun 2026). El único canal de aviso era el mismo Telegram roto |
| 3 | Olivia respondió a conversaciones que inició Lili desde la app | 10 dic: 3 servicios externos recibieron respuestas automáticas; uno escribió "Está el bot" | Los ecos de la app WhatsApp Business (`smb_message_echoes` → `value.message_echoes`) no se procesaban; la detección de salientes comparaba `from` con `PHONE_NUMBER_ID`, que nunca coincide |
| 4 | Imposible saber si un cliente esperaba respuesta | — | Las respuestas de Olivia no actualizaban `leads.last_business_message_at` (solo las de Lili) |
| 5 | Mensajes `unsupported` y `reaction` de clientes con número | 3 casos | Tipos que la API no entrega (encuestas, mensajes de una sola vista, ediciones); se alertaba por Telegram (roto) |
| 6 | Clientes en pausa sin seguimiento | 1 caso (pregunta de instalación, 9 dic) | La pausa funciona, pero sin alertas nadie se enteró |
| 7 | Sin copias de seguridad programadas | Railway: 1 copia manual (12 dic), 0 programaciones | Nunca se configuró |
| 8 | `PAGE_ACCESS_TOKEN` vencido, `META_APP_ID` ausente en Railway | Variables del servicio | Sin `META_APP_ID` no se puede renovar ni verificar el token de página |

## 2. Correcciones (rama, con pruebas)

- **BSUID:** `esBsuid()`, `esIdentificadorWhatsapp()`; `resolverNumeroRemitente()` prefiere número y, si no hay, usa el BSUID verificado por Meta. Envío con `recipient` en vez de `to` (`cuerpoMensajeWhatsapp()`). Panel, `/control` y estados `failed` (`recipient_user_id`) aceptan BSUID. Se guarda `wa_user_id` y `wa_username` en `lead_events` (trazabilidad, **sin fusionar** registros).
- **Ecos de la app:** `registrarMensajeDeLili()` (extraída del flujo existente) procesa `message_echoes`: guarda el mensaje como LILI y pausa a Olivia para ese contacto. El log de webhook ahora incluye `field=`.
- **Telegram:** `enviarTelegram()` clasifica el error (404/401 = token, 400 = chat_id, 403, 429), nunca registra el token; `verificarTelegram()` (getMe) al arrancar y en cada revisión.
- **Respuestas registradas:** `marcarRespuestaNegocio()` tras cada envío aceptado por Meta.
- **Nombre de perfil:** `leads.display_name` se llena con el nombre de WhatsApp si está vacío (nunca sobrescribe).
- **Supervisión** (`supervision.js`), cada 5 min:
  - cliente sin respuesta > 15 min (incluye conversaciones en pausa), últimos 7 días, deduplicado y con recordatorio cada 2 h;
  - mensajes no procesables (`MESSAGE_UNRESOLVABLE`);
  - conexión WhatsApp (Graph API) y Telegram;
  - vencimientos a 15, 7 y 1 días: tokens de Meta vía `debug_token` + tabla `credenciales_vencimiento` para el resto (Zernio, etc.);
  - cotizador: tabla `cot_errores` + `/api/health`;
  - n8n: ejecuciones con `status=error` (API pública);
  - copias de seguridad: API de Railway (`volumeInstanceBackupList`);
  - errores no controlados del proceso.
- **Detección de caída propia:** latido a Healthchecks.io (servicio externo). Si Olivia o Railway caen, los latidos se detienen y Healthchecks avisa por correo/Telegram. Si Telegram falla, cada alerta se reenvía por Healthchecks (`/fail`).
- **Rutas:** `GET /salud` (público, sin datos de clientes, 200/503), `GET /supervision?token=` (detalle), `GET /supervision/resolver?token=&clave=`.
- **Recuperación:** `scripts/recuperacion_30_dias.js` (transacción READ ONLY, informe a `backups/`).

## 3. Pruebas

`npm test`: **282/282** (248 previas + 34 nuevas en `test/fase0-bsuid-ecos.test.js` y `test/fase0-supervision.test.js`). Prueba de humo local de `/salud`, `/supervision` (403 sin token) y del panel con BSUID.

Límites: pool y HTTP simulados (igual que el resto de la suite). No se probó contra Meta, Telegram, Railway ni n8n reales; eso se valida en el despliegue con el plan de abajo.

## 4. Variables nuevas (opcionales: sin ellas el check queda "no_configurado")

| Variable | Para qué |
|---|---|
| `META_APP_ID` | Verificar vencimiento de tokens con `debug_token` |
| `HEALTHCHECKS_PING_URL` | Latido externo (detecta caída de Olivia) |
| `HEALTHCHECKS_ALERTAS_URL` | Canal de respaldo cuando Telegram falla |
| `COTIZADOR_HEALTH_URL` | `https://<cotizador>/api/health` |
| `N8N_URL`, `N8N_API_KEY` | Fallos de flujos de n8n |
| `EXPORTAR_EXCLUIR` | Números que `/exportar-leads` debe omitir (separados por comas). Reemplaza la lista que estaba escrita en el código |
| `SUPERVISION_UMBRAL_MIN` (15), `SUPERVISION_INTERVALO_MIN` (5), `SUPERVISION_RECORDAR_MIN` (120), `SUPERVISION_BACKUP_MAX_HORAS` (30) | Ajustes |

## 5. Tablas nuevas (solo `CREATE TABLE IF NOT EXISTS`, nada se modifica ni borra)

`supervision_alertas`, `credenciales_vencimiento`, `contactos_clasificacion` (Olivia), `copias_registro` (la crea el servicio de copias) y `cot_errores` (cotizador).

## 6. Plan de despliegue (cada paso con autorización de Lili)

0. Copia de seguridad manual de Postgres en Railway y respaldo lógico (`scripts/backup_produccion.js`).
1. Nuevo token del bot de Telegram (BotFather) → `TELEGRAM_TOKEN`. Revocar el anterior.
2. Agregar `META_APP_ID` y las variables de la sección 4 que se quieran activar.
3. Fusionar la rama del cotizador → despliegue del cotizador → verificar `/api/health`.
4. Fusionar esta rama → despliegue de Olivia → verificar `/salud`, el log `Telegram` al arrancar y una alerta de prueba.
5. Prueba controlada: Lili escribe desde un número propio con nombre de usuario; se confirma que el mensaje entra al CRM. Olivia responde solo si Lili lo autoriza para ese contacto (los clientes reales afectados siguen en pausa).
6. Ejecutar `scripts/recuperacion_30_dias.js` y revisar el informe con Lili.

## 7. Reversión

- Código: en Railway, "Redeploy" del despliegue anterior (inmediato) o `git revert` del commit de fusión.
- Datos: los cambios de esquema son aditivos; la versión anterior ignora las tablas nuevas. No hay migraciones destructivas.
- Variables nuevas: la versión anterior las ignora.
- Si un BSUID causara errores al enviar (código 131062), el mensaje del cliente ya queda guardado y la supervisión avisa a Lili: no se pierde.

## 8. Garantías de no pérdida

- Ningún cambio borra ni sobrescribe filas existentes (`display_name` solo si está vacío).
- Todo mensaje entrante queda en el CRM antes de cualquier respuesta; si no se puede asociar, queda en `lead_events` y se alerta.
- Sin fusiones automáticas de clientes: el BSUID es un identificador de Meta, no una inferencia por nombre o foto.
- Las pruebas no enviaron mensajes a ningún cliente.


## 9. Tipos de contacto y silencio de Olivia (agregado el 15 dic)

Regla de Lili: Olivia distingue **cliente potencial, cliente existente,
proveedor, contacto personal, servicio externo** y **conversación
iniciada por Lili**. Solo atiende a los dos primeros.

- Si Lili escribe primero (desde la app de WhatsApp Business) a alguien que
  nunca le había escrito al negocio, la conversación queda marcada como
  *iniciada por Lili* y Olivia guarda silencio **hasta que Lili la delegue**.
  Hoy no existe ninguna regla de reactivación automática aprobada.
- Proveedores, contactos personales y servicios externos: silencio siempre.
  No generan alertas de "cliente sin respuesta" y no salen en la exportación.
- "Reactivar todo" ya no despierta a esos contactos; "reanudar" un contacto
  no comercial se rechaza; "reanudar" una conversación iniciada por Lili
  equivale a delegarla.
- Comandos nuevos en `/control` (con el token de control):
  - `cmd=tipo&numero=…&tipo=potencial|cliente|proveedor|personal|servicio_externo`
  - `cmd=delegar&numero=…`
  - `cmd=estado` ahora muestra la clasificación.
- **Panel** (`/panel/chat` → ⚙️ Acciones → "¿Quién es este contacto?"): Lili
  elige el tipo y el modo individual: *Automático según el tipo*, *Olivia
  atiende* (solo clientes), *Olivia en silencio* u *Olivia en silencio y me
  avisa* (aviso por Telegram cuando el contacto escribe, máximo uno cada 5 min).
- Código: `contactos.js`; pruebas: `test/fase0-contactos.test.js` (18).

Límite conocido: la detección de "iniciada por Lili" depende de que Meta
envíe los ecos de la app (`smb_message_echoes`). Si ese campo no está
suscrito en la app de Meta, Olivia no se entera y hay que clasificar a mano.
Verificarlo es parte de la validación en producción.

## 10. Copias de seguridad (activadas el 15 dic con autorización de Lili)

El plan Hobby de Railway no permite copias programadas del volumen (solo
Pro, USD 20/mes). En su lugar:

- Servicio cron `copia-diaria-bd` (imagen oficial `postgres:18-alpine`):
  todos los días a las 08:00 UTC (3:00 a. m. Colombia) hace `pg_dump`
  completo de la base, verifica que el archivo se pueda leer, lo sube al
  almacenamiento privado `copias-bd` (carpeta `diaria/`), conserva las 7
  más recientes y anota cada copia en la tabla `copias_registro`.
- Olivia revisa esa tabla: si la última copia tiene más de 30 h, alerta.
- Política (autorizada 15 dic): 7 diarias, 4 semanales (domingos) y 6
  mensuales (día 1), en hora de Colombia (cron `0 8 * * *` UTC = 3:00 a. m.
  COT; Colombia no cambia de horario).
- Simulacro automático: servicio `prueba-restauracion`, día 2 de cada mes:
  restaura la copia más reciente en una base temporal dentro de su propio
  contenedor, compara filas por tabla con producción (solo lectura, con
  credenciales de solo lectura del almacenamiento) y destruye la base.
  Primer simulacro 15 dic: 16 tablas, 3.832 filas, todo coincide.
- Recuperación: descargar el archivo `.dump` del almacenamiento y ejecutar
  `pg_restore --clean --if-exists --no-owner -d <DATABASE_URL> archivo.dump`
  (o restaurar primero en una base nueva para revisar antes de reemplazar).

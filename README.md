# Switchear · API

Backend de **Switchear**, una aplicación de mensajería que conecta WhatsApp con una app web y Android propias, más un panel de administración.

- App de clientes: https://swintchear-front.vercel.app/
- Panel admin: https://swintchear-admin.vercel.app/
- Repos relacionados: [swintchear-front](https://github.com/Devkaren0830/swintchear-front) · [swintchear-Admin](https://github.com/Devkaren0830/swintchear-Admin)

> La API corre en el plan gratuito de Render y se duerme tras 15 minutos sin uso. La primera petición puede tardar unos 30 segundos en responder.

## Qué hace

- **Mensajería en tiempo real** con Socket.IO, con sockets autenticados.
- **Integración con WhatsApp** mediante Baileys o un proveedor externo (Twilio o un gateway propio), con cola de salida y confirmaciones de entrega.
- **Cuentas y seguridad:** JWT, verificación por código OTP, contraseñas con bcrypt y límite de peticiones por IP.
- **Notificaciones push** en Android con Firebase Cloud Messaging.
- **Archivos multimedia** en Cloudinary y **transcripción de audios** de los mensajes de voz.
- **Códigos OTP** por correo (SMTP) o por Telegram (Bot API).
- **Panel de administración** con su propio acceso.

## Stack

| Capa | Tecnología |
|---|---|
| Servidor | Node.js 22, Express 5, Socket.IO |
| Datos | MySQL (`mysql2`) |
| WhatsApp | `@whiskeysockets/baileys`, Twilio |
| Correo | Nodemailer (SMTP) |
| Medios y audio | Cloudinary, ffmpeg, `@xenova/transformers` |
| Registros | pino |
| Pruebas | Vitest |
| Despliegue | Docker en Render |

## Estructura

```
index.js            arranque del servidor y middlewares
services/
  controller/       lógica de cada endpoint
  router/           rutas de /api
  socket/           eventos en tiempo real
  libs/ utils/      WhatsApp, correo, push, helpers
tests/              pruebas de JWT, OTP, límites de peticiones, sockets, WhatsApp y push
```

## Cómo correrlo

Requisitos: Node 22 y una base de datos MySQL.

```bash
npm install
cp .env.example .env     # completa los valores
npm run dev
```

El servidor queda en `http://localhost:4000`. Comprueba que responde en `/api/health`.

Las variables de entorno van en `.env`, que **no se versiona**. `.env.example` lista todas las que existen: base de datos, JWT, SMTP, Cloudinary, WhatsApp, Telegram y Firebase.

### Pruebas

```bash
npm test
```

## Seguridad

- Ninguna credencial está en el repositorio; todas se leen del entorno.
- El inicio de sesión y el envío de códigos tienen límite de intentos.
- Los sockets exigen un token válido antes de unirse a una conversación.

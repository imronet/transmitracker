# Política de Privacidad — TransMiTracker

[English](PRIVACY.en.md) | **Español**

Última actualización: abril de 2026

TransMiTracker es una herramienta cívica, determinista y de código abierto (licencia MIT) diseñada para ayudar a las personas que se mueven en TransMilenio y SITP en Bogotá a saber **cuándo salir para no llegar tarde** y **a qué hora llegarán si salen ahora**.

Esta política explica con claridad qué datos guarda una instancia de TransMiTracker, cómo se protegen y cómo puedes eliminarlos en cualquier momento.

---

## 1. Garantías fundamentales

- **CERO rastreo GPS o ubicación en segundo plano:** TransMiTracker nunca solicita permisos de geolocalización del navegador ni del teléfono, no rastrea tu ubicación en tiempo real y no almacena coordenadas de tus desplazamientos.
- **CERO publicidad ni venta de datos:** No existen anuncios, rastreadores de terceros, perfilamiento comercial ni intermediación de datos.
- **Aislamiento estricto con PostgreSQL RLS:** El acceso a los datos de usuario está protegido mediante políticas de Row-Level Security (RLS) en Supabase Postgres 17 bajo un modelo de propietario único autorizado. El frontend web nunca utiliza claves privilegiadas (`SUPABASE_SERVICE_ROLE_KEY`).

---

## 2. Qué datos se almacenan y para qué

| Dato | Propósito | Obligatorio |
| --- | --- | --- |
| **Correo electrónico e ID de usuario (Google OAuth vía Supabase Auth)** | Verificar tu identidad y restringir el acceso únicamente al propietario autorizado de la instancia. | Sí |
| **Trayectos configurados, tramos, horarios objetivo y días activos** | Calcular ventanas de salida (Backward Scheduling) y hora estimada de llegada (Forward ETA). | Sí |
| **Excepciones manuales de festivos y Ciclovía** | Ajustar el calendario operativo de Bogotá cuando necesites sobrescribir un día específico. | Opcional |
| **`chat_id` de Telegram** | Enviar alertas de salida y responder comandos interactivos (`/hoy`, `/rutas`, `/hora`, `/notif`, `/llegada`) solo al chat vinculado mediante un código único `/pair`. | Opcional |
| **Marcas de tiempo de abordaje y llegada (check-ins manuales de 1 toque)** | Calibrar tus tiempos reales de caminata y espera mediante estadística robusta (EWMA/MAD). Solo se registran cuando presionas explícitamente un botón en Telegram. | Opcional |
| **Preferencias de interfaz (`tm_locale`, `tm_theme`)** | Cookies técnicas funcionales para recordar tu idioma (`ES`/`EN`) y tema (`Dark`/`Light`). | Funcional |

---

## 3. Infraestructura y servicios de terceros

Dependiendo de cómo despliegues tu instancia autoalojada, TransMiTracker interactúa únicamente con los servicios necesarios para operar:

- **Google OAuth:** Proveedor de autenticación para iniciar sesión de forma segura (flujo PKCE).
- **Supabase (PostgreSQL 17 + Auth):** Almacenamiento de tu configuración, calibraciones y control de sesiones con RLS.
- **Vercel:** Alojamiento de la aplicación web PWA (`apps/web`).
- **Telegram Bot API:** Envío de alertas y recepción de comandos únicamente para el `chat_id` emparejado.
- **Datos Abiertos de Bogotá (GTFS / GTFS-RT):** Descarga periódica de horarios y rutas públicas de transporte masivo. No se envía ningún dato personal hacia estas fuentes.

---

## 4. Retención, revocación y eliminación de datos

- **Retención:** Los datos permanecen en tu base de datos de Supabase únicamente mientras mantengas activa tu instancia y tus trayectos.
- **Revocar acceso de Google OAuth:** Puedes revocar el acceso en cualquier momento desde la configuración de seguridad de tu cuenta de Google (*Seguridad > Conexiones con apps de terceros*).
- **Desvincular Telegram:** Puedes detener o eliminar el bot en Telegram y limpiar el registro del canal vinculado en tu base de datos.
- **Eliminación total:** Al ser un proyecto autoalojado, tienes control completo sobre tu proyecto de Supabase. Eliminar tu usuario en Supabase Auth y los registros asociados borra de forma permanente toda tu información. Si utilizas una instancia administrada por un tercero, solicita la eliminación directamente al administrador de dicha instancia.

---

## 5. Aviso de no afiliación y atribución de datos abiertos

TransMiTracker es un proyecto independiente de código abierto publicado bajo licencia MIT (`https://github.com/imronet/transmitracker`). **No tiene afiliación, patrocinio, relación comercial ni respaldo oficial de TransMilenio S.A., SITP, TuLlave ni de la Alcaldía Mayor de Bogotá.**

La información de rutas, paraderos y frecuencias públicas se consume a partir de los conjuntos de datos abiertos oficiales GTFS / GTFS-RT publicados por el Distrito de Bogotá.

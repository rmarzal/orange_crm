# CRM de Orange

ID de proyecto: 0a7f409e-576d-450a-8550-a2823dd7d433

Negocio: orange (equipo ORA)

Instrucciones del negocio: ~/sistema_agentico/set_up_agentico/orange/AGENTS.md

## Cómo se prueba y dónde corre

- Pruebas: `cd tests && npm ci && npm test` (Chromium de Playwright + `node --test`). Datos siempre sintéticos.
- Producción: proyecto Vercel `orange-crm` (cuenta `rmarzal`), autodeploy desde `main`; previews por rama. Detalle en el README, «Versión web en Vercel».
- El acceso lo controla `middleware.js` con `CRM_PASSWORD` y `CRM_SESSION_SECRET` en Vercel; la contraseña se custodia en 1Password, en la bóveda de Orange. Nunca en código, logs, Linear ni chat.

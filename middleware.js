// Control de acceso del despliegue web (Vercel Routing Middleware).
//
// Se ejecuta en el servidor antes de servir cualquier ruta del despliegue
// (producción y previews): sin una sesión válida no se entrega ni el HTML de la
// app ni ningún otro archivo. La contraseña y el secreto de firma viven solo en
// variables de entorno de Vercel (CRM_PASSWORD, CRM_SESSION_SECRET); nunca en
// el código. Si faltan, el despliegue queda cerrado (503), no abierto.

export const config = { matcher: "/:path*" };

const COOKIE = "crm_sesion";
const DURACION_S = 12 * 60 * 60; // 12 horas
const enc = new TextEncoder();

const seguir = () => new Response(null, { headers: { "x-middleware-next": "1" } });

const CABECERAS = {
  "cache-control": "no-store",
  "x-frame-options": "DENY",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "x-robots-tag": "noindex, nofollow",
};

export function ajustes() {
  const password = process.env.CRM_PASSWORD || "";
  const secreto = process.env.CRM_SESSION_SECRET || "";
  if (password.length < 12 || secreto.length < 32) return null;
  // El retraso ante fallo solo se puede ajustar fuera de producción (pruebas).
  const ajustado = Number(process.env.CRM_LOGIN_DELAY_MS ?? 800);
  const retraso = process.env.VERCEL_ENV === "production" || !Number.isFinite(ajustado) ? 800 : ajustado;
  return { password, secreto, retraso };
}

function b64url(buf) {
  let s = "";
  for (const b of new Uint8Array(buf)) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function hmac(secreto, texto) {
  const clave = await crypto.subtle.importKey("raw", enc.encode(secreto), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", clave, enc.encode(texto)));
}

function iguales(a, b) {
  if (a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a[i] ^ b[i];
  return r === 0;
}

// La firma incluye la contraseña vigente: al cambiarla caducan todas las sesiones.
async function firmar(aj, caduca) {
  return b64url(await hmac(aj.secreto, `v1.${caduca}.${aj.password}`));
}

export async function sesionValida(request, aj) {
  const cookies = request.headers.get("cookie") || "";
  const m = cookies.match(new RegExp(`(?:^|;\\s*)${COOKIE}=([^;]+)`));
  if (!m) return false;
  const [v, caducaTxt, firma] = m[1].split(".");
  const caduca = Number(caducaTxt);
  if (v !== "v1" || !Number.isInteger(caduca) || !firma) return false;
  if (caduca * 1000 < Date.now()) return false;
  return iguales(enc.encode(firma), enc.encode(await firmar(aj, caduca)));
}

function paginaLogin({ error = "", aviso = "", estado = 200 } = {}) {
  const html = `<!doctype html><html lang="es"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow">
<title>Acceso · Pipeline Comercial</title>
<style>
:root{color-scheme:light dark;--bg:#f6f7f9;--card:#fff;--ink:#1d2330;--ink2:#5b6475;--bd:#d9dde5;--ac:#ff7900;--bad:#c62828}
@media (prefers-color-scheme:dark){:root{--bg:#14171c;--card:#1d2128;--ink:#e8eaee;--ink2:#a2a9b6;--bd:#333944;--bad:#ef6b6b}}
*{box-sizing:border-box}body{margin:0;min-height:100vh;display:grid;place-items:center;background:var(--bg);color:var(--ink);font:15px/1.45 system-ui,-apple-system,"Segoe UI",sans-serif;padding:16px}
main{width:100%;max-width:360px;background:var(--card);border:1px solid var(--bd);border-radius:12px;padding:28px 24px}
h1{font-size:18px;margin:0 0 4px}p{margin:0 0 18px;color:var(--ink2);font-size:13px}
label{display:block;font-size:13px;font-weight:600;margin-bottom:6px}
input{width:100%;padding:10px 12px;border:1px solid var(--bd);border-radius:8px;background:transparent;color:inherit;font:inherit}
button{margin-top:14px;width:100%;padding:10px;border:0;border-radius:8px;background:var(--ac);color:#fff;font-weight:700;font:inherit;cursor:pointer}
.err{color:var(--bad);font-weight:600}.ok{color:var(--ink2)}
</style></head><body><main>
<h1>Pipeline Comercial</h1><p>Acceso restringido. Introduce la contraseña del equipo.</p>
${error ? `<p class="err" role="alert">${error}</p>` : ""}${aviso ? `<p class="ok" role="status">${aviso}</p>` : ""}
<form method="post" action="/login"><label for="password">Contraseña</label>
<input id="password" name="password" type="password" autocomplete="current-password" required autofocus>
<button type="submit">Entrar</button></form></main></body></html>`;
  return new Response(html, {
    status: estado,
    headers: {
      ...CABECERAS,
      "content-type": "text/html; charset=utf-8",
      "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
    },
  });
}

const redirigir = (url, estado, extra = {}) => new Response(null, { status: estado, headers: { ...CABECERAS, location: url, ...extra } });
const borrarCookie = `${COOKIE}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax`;

export default async function middleware(request) {
  const url = new URL(request.url);
  const ruta = url.pathname;
  const aj = ajustes();

  if (ruta === "/logout") return redirigir("/login?salida=1", 303, { "set-cookie": borrarCookie });

  if (!aj) {
    return new Response("Acceso no configurado: el despliegue permanece cerrado.", {
      status: 503,
      headers: { ...CABECERAS, "content-type": "text/plain; charset=utf-8" },
    });
  }

  if (ruta === "/login") {
    if (request.method === "POST") {
      let intento = "";
      try { intento = String((await request.formData()).get("password") || ""); } catch { intento = ""; }
      const ok = iguales(await hmac(aj.secreto, `p.${intento}`), await hmac(aj.secreto, `p.${aj.password}`));
      if (!ok) {
        if (aj.retraso > 0) await new Promise((r) => setTimeout(r, aj.retraso));
        return paginaLogin({ error: "Contraseña incorrecta.", estado: 401 });
      }
      const caduca = Math.floor(Date.now() / 1000) + DURACION_S;
      const valor = `v1.${caduca}.${await firmar(aj, caduca)}`;
      return redirigir("/", 303, { "set-cookie": `${COOKIE}=${valor}; Path=/; Max-Age=${DURACION_S}; HttpOnly; Secure; SameSite=Lax` });
    }
    if (await sesionValida(request, aj)) return redirigir("/", 302);
    return paginaLogin({ aviso: url.searchParams.has("salida") ? "Has cerrado la sesión." : "" });
  }

  if (await sesionValida(request, aj)) return seguir();

  const quiereHtml = request.method === "GET" && (request.headers.get("accept") || "").includes("text/html");
  if (quiereHtml) return redirigir("/login", 302);
  return new Response("No autorizado", { status: 401, headers: { ...CABECERAS, "content-type": "text/plain; charset=utf-8" } });
}

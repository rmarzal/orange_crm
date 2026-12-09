// Datos del CRM guardados en el servidor, detrás de la misma contraseña.
//
// La app ya sabía sincronizarse con una carpeta compartida (pipeline.json, un
// archivo de turno de edición y una copia de seguridad). Esta API ofrece esos
// mismos tres «archivos» sobre Upstash Redis, con estas garantías:
//   - sin sesión válida no responde (además del middleware: doble barrera);
//   - solo admite los tres nombres de la lista blanca;
//   - el servidor rechaza cualquier pipeline cuya versión no sea más nueva que
//     la guardada, así nadie pisa con una copia antigua;
//   - cada guardado conserva la versión anterior en un historial acotado;
//   - el sondeo es barato: si la versión del cliente coincide, no manda datos:
//     sin cuerpo y marcado x-crm-unchanged (una sola consulta pequeña), con el
//     turno de edición.
import { ajustes, sesionValida } from "../middleware.js";

export const HISTORIAL_MAX = 20;
export const TURNO_TTL_S = 120;
const MAX_BYTES = 4 * 1024 * 1024;

const ARCHIVOS = {
  "pipeline.json": "pipeline",
  "pipeline.lock.json": "lock",
  "pipeline.backup.json": "backup",
};

const CABECERAS = {
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
  "x-crm-store": "1",
};

function responder(estado, cuerpo, extra = {}) {
  const sinCuerpo = estado === 304 || cuerpo === null;
  return new Response(sinCuerpo ? null : typeof cuerpo === "string" ? cuerpo : JSON.stringify(cuerpo), {
    status: estado,
    headers: { ...CABECERAS, ...(sinCuerpo ? {} : { "content-type": "application/json; charset=utf-8" }), ...extra },
  });
}

const esEntero = (v) => Number.isInteger(v) && v >= 0;

export function crearManejador(almacen) {
  return async function manejar(request) {
    const aj = ajustes();
    if (!aj || !(await sesionValida(request, aj))) return responder(401, { error: "no_autorizado" });

    const url = new URL(request.url);
    const clave = ARCHIVOS[url.searchParams.get("f") || ""];
    if (!clave) return responder(400, { error: "archivo_no_permitido" });

    const metodo = request.method;
    if (metodo === "HEAD") return responder(200, null);   // detección del servidor desde la app
    if (metodo !== "GET" && request.headers.get("x-crm") !== "1") return responder(403, { error: "falta_cabecera" });

    try {
      if (metodo === "GET") return await leer(almacen, clave, request);
      if (metodo === "PUT") return await escribir(almacen, clave, request);
      if (metodo === "DELETE") {
        if (clave !== "lock") return responder(405, { error: "metodo_no_permitido" });
        await almacen.borrar("lock");
        return responder(200, { ok: true });
      }
      return responder(405, { error: "metodo_no_permitido" });
    } catch (e) {
      console.error("almacen:", e && e.message);
      return responder(502, { error: "almacen_no_disponible" });
    }
  };
}

async function leer(almacen, clave, request) {
  if (clave === "pipeline") {
    const [version, turno] = await almacen.leerVarios(["pipeline:v", "lock"]);
    const extra = turno ? { "x-crm-lock": turno } : {};
    if (version === null) return responder(404, { error: "no_existe" }, extra);
    // Sin cambios: 200 vacío y marcado (Vercel quita las cabeceras propias de los 304).
    if (request.headers.get("x-crm-version") === String(version)) return responder(200, null, { ...extra, "x-crm-version": String(version), "x-crm-unchanged": "1" });
    const texto = await almacen.leer("pipeline");
    if (texto === null) return responder(404, { error: "no_existe" }, extra);
    return responder(200, texto, { ...extra, "x-crm-version": String(version) });
  }
  if (clave === "backup") return responder(404, { error: "no_existe" });
  const texto = await almacen.leer(clave);
  return texto === null ? responder(404, { error: "no_existe" }) : responder(200, texto);
}

async function escribir(almacen, clave, request) {
  const declarado = Number(request.headers.get("content-length") || 0);
  if (declarado > MAX_BYTES) return responder(413, { error: "demasiado_grande" });
  const texto = await request.text();
  if (new TextEncoder().encode(texto).length > MAX_BYTES) return responder(413, { error: "demasiado_grande" });
  let doc;
  try { doc = JSON.parse(texto); } catch { return responder(400, { error: "json_no_valido" }); }
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) return responder(400, { error: "json_no_valido" });

  if (clave === "lock") {
    if (typeof doc.user !== "string" || !doc.user.trim() || !esEntero(doc.ts)) return responder(400, { error: "turno_no_valido" });
    await almacen.guardar("lock", JSON.stringify({ user: doc.user.slice(0, 80), ts: doc.ts }), TURNO_TTL_S);
    return responder(200, { ok: true });
  }

  if (!Array.isArray(doc.data) || !esEntero(doc.version)) return responder(400, { error: "pipeline_no_valido" });
  // La copia de seguridad del cliente sobra: el servidor ya guarda historial.
  if (clave === "backup") return responder(200, { ok: true });

  const r = await almacen.guardarPipeline(texto, doc.version, HISTORIAL_MAX);
  if (!r.ok) return responder(409, { error: "version_antigua", actual: r.actual });
  return responder(200, { ok: true, version: doc.version });
}

// ---------- Adaptador de Upstash Redis (API REST; sin dependencias) ----------
// Producción y previews comparten base: cada entorno usa sus propias claves,
// para que una prueba en una preview nunca toque los datos reales.
export const prefijoClaves = (entorno = process.env.VERCEL_ENV) =>
  entorno === "production" ? "crm:" : `crm-${entorno || "dev"}:`;
const GUARDAR_LUA = `
local actual = tonumber(redis.call('GET', KEYS[2]) or '-1')
local nueva = tonumber(ARGV[1])
if actual >= nueva then return {0, actual} end
local previo = redis.call('GET', KEYS[1])
if previo then
  redis.call('LPUSH', KEYS[3], previo)
  redis.call('LTRIM', KEYS[3], 0, tonumber(ARGV[3]) - 1)
end
redis.call('SET', KEYS[1], ARGV[2])
redis.call('SET', KEYS[2], ARGV[1])
return {1, nueva}`;

export function almacenUpstash({
  prefijo = prefijoClaves(),
  url = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL,
  token = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN,
} = {}) {
  async function cmd(...partes) {
    if (!url || !token) throw new Error("Upstash sin configurar");
    const res = await fetch(url, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(partes.map(String)),
      cache: "no-store",
    });
    const cuerpo = await res.json().catch(() => ({}));
    if (!res.ok || cuerpo.error) throw new Error(`Upstash ${res.status}: ${cuerpo.error || "error"}`);
    return cuerpo.result;
  }
  const k = (c) => prefijo + c;
  return {
    leer: (c) => cmd("GET", k(c)),
    leerVarios: (cs) => cmd("MGET", ...cs.map(k)),
    guardar: (c, v, ttl) => (ttl ? cmd("SET", k(c), v, "EX", ttl) : cmd("SET", k(c), v)),
    borrar: (c) => cmd("DEL", k(c)),
    async guardarPipeline(texto, version, max) {
      const [ok, actual] = await cmd("EVAL", GUARDAR_LUA, 3, k("pipeline"), k("pipeline:v"), k("historial"), version, texto, max);
      return { ok: Number(ok) === 1, actual: Number(actual) };
    },
  };
}

// ---------- Almacén en memoria (pruebas) ----------
export function almacenMemoria() {
  const datos = new Map();
  const caduca = new Map();
  let historial = [];
  const vivo = (c) => {
    if (caduca.has(c) && caduca.get(c) < Date.now()) { datos.delete(c); caduca.delete(c); }
    return datos.has(c) ? datos.get(c) : null;
  };
  return {
    async leer(c) { return vivo(c); },
    async leerVarios(cs) { return cs.map(vivo); },
    async guardar(c, v, ttl) { datos.set(c, v); if (ttl) caduca.set(c, Date.now() + ttl * 1000); else caduca.delete(c); },
    async borrar(c) { datos.delete(c); caduca.delete(c); },
    async guardarPipeline(texto, version, max) {
      const actual = datos.has("pipeline:v") ? Number(datos.get("pipeline:v")) : -1;
      if (actual >= version) return { ok: false, actual };
      if (datos.has("pipeline")) historial = [datos.get("pipeline"), ...historial].slice(0, max);
      datos.set("pipeline", texto);
      datos.set("pipeline:v", String(version));
      return { ok: true, actual: version };
    },
    volcado: () => Object.fromEntries(datos),
    caducidad: (c) => (caduca.has(c) ? caduca.get(c) - Date.now() : 0),
    historial: () => historial,
  };
}

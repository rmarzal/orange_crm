// Pruebas de la API de datos del servidor (/api/store) con un almacén en
// memoria que imita la semántica del adaptador de Upstash. Datos sintéticos;
// la contraseña y el secreto se generan en cada ejecución.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import middleware from "../middleware.js";
import { crearManejador, almacenMemoria, HISTORIAL_MAX, prefijoClaves } from "../lib/almacen.js";

const BASE = "https://crm.example.test";
let mem, api, cookie;

beforeEach(async () => {
  process.env.CRM_PASSWORD = randomBytes(18).toString("base64url");
  process.env.CRM_SESSION_SECRET = randomBytes(32).toString("base64url");
  process.env.CRM_LOGIN_DELAY_MS = "0";
  mem = almacenMemoria();
  api = crearManejador(mem);
  const res = await middleware(new Request(BASE + "/login", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ password: process.env.CRM_PASSWORD }).toString(),
  }));
  cookie = (res.headers.get("set-cookie") || "").split(";")[0];
});

const pedir = (metodo, f, { cuerpo, cabeceras = {}, sinSesion = false, sinMarca = false } = {}) =>
  api(new Request(`${BASE}/api/store?f=${encodeURIComponent(f)}`, {
    method: metodo,
    headers: {
      ...(sinSesion ? {} : { cookie }),
      ...(sinMarca || metodo === "GET" ? {} : { "x-crm": "1" }),
      ...(cuerpo !== undefined ? { "content-type": "application/json" } : {}),
      ...cabeceras,
    },
    body: cuerpo === undefined ? undefined : typeof cuerpo === "string" ? cuerpo : JSON.stringify(cuerpo),
  }));

const doc = (version, n = 2) => ({
  version, updatedAt: "2026-12-01T10:00:00.000Z", updatedBy: "Prueba",
  data: Array.from({ length: n }, (_, i) => ({ id: i + 1, cliente: `Cliente Sintético ${i + 1}`, estado: "En proceso" })),
  trash: [],
});

test("sin sesión válida no se lee ni se escribe nada (aunque falle el middleware)", async () => {
  assert.equal((await pedir("GET", "pipeline.json", { sinSesion: true })).status, 401);
  assert.equal((await pedir("PUT", "pipeline.json", { sinSesion: true, cuerpo: doc(1) })).status, 401);
  assert.equal(mem.volcado().pipeline, undefined);
});

test("solo admite los archivos de la lista blanca", async () => {
  for (const f of ["otra.json", "../pipeline.json", "pipeline.json/x", ""]) {
    assert.equal((await pedir("GET", f)).status, 400, f);
  }
});

test("pipeline inexistente: 404 marcado como almacén del CRM", async () => {
  const res = await pedir("GET", "pipeline.json");
  assert.equal(res.status, 404);
  assert.equal(res.headers.get("x-crm-store"), "1");
  assert.equal(res.headers.get("cache-control"), "no-store");
});

test("guarda y devuelve el pipeline tal cual", async () => {
  const d = doc(5);
  assert.equal((await pedir("PUT", "pipeline.json", { cuerpo: d })).status, 200);
  const res = await pedir("GET", "pipeline.json");
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("x-crm-version"), "5");
  assert.deepEqual(await res.json(), d);
});

test("rechaza una versión que no sea más nueva que la guardada", async () => {
  await pedir("PUT", "pipeline.json", { cuerpo: doc(10) });
  for (const v of [10, 9, 1]) {
    const res = await pedir("PUT", "pipeline.json", { cuerpo: doc(v, 1) });
    assert.equal(res.status, 409, `versión ${v}`);
    assert.equal((await res.json()).actual, 10);
  }
  assert.equal(JSON.parse(mem.volcado().pipeline).data.length, 2, "se pisó el pipeline bueno");
  assert.equal((await pedir("PUT", "pipeline.json", { cuerpo: doc(11) })).status, 200);
});

test("si la versión del cliente coincide, responde sin cuerpo, marcado como sin cambios y con el turno (Vercel quita las cabeceras de los 304)", async () => {
  await pedir("PUT", "pipeline.json", { cuerpo: doc(7) });
  await pedir("PUT", "pipeline.lock.json", { cuerpo: { user: "Ana", ts: 123 } });
  const res = await pedir("GET", "pipeline.json", { cabeceras: { "x-crm-version": "7" } });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("x-crm-unchanged"), "1");
  assert.equal(await res.text(), "");
  assert.deepEqual(JSON.parse(res.headers.get("x-crm-lock")), { user: "Ana", ts: 123 });
  const nuevo = await pedir("GET", "pipeline.json", { cabeceras: { "x-crm-version": "6" } });
  assert.equal(nuevo.status, 200);
  assert.equal(nuevo.headers.get("x-crm-unchanged"), null);
});

test("valida el contenido: JSON, data como lista y versión entera", async () => {
  assert.equal((await pedir("PUT", "pipeline.json", { cuerpo: "{no es json" })).status, 400);
  assert.equal((await pedir("PUT", "pipeline.json", { cuerpo: { version: 1, data: "x" } })).status, 400);
  assert.equal((await pedir("PUT", "pipeline.json", { cuerpo: { version: "1", data: [] } })).status, 400);
  assert.equal((await pedir("PUT", "pipeline.lock.json", { cuerpo: { ts: 1 } })).status, 400);
});

test("rechaza cuerpos de más de 4 MB", async () => {
  const grande = JSON.stringify({ version: 1, data: [{ desc: "x".repeat(4 * 1024 * 1024) }], trash: [] });
  assert.equal((await pedir("PUT", "pipeline.json", { cuerpo: grande })).status, 413);
});

test("las escrituras exigen la cabecera propia de la app (protección CSRF)", async () => {
  assert.equal((await pedir("PUT", "pipeline.json", { cuerpo: doc(1), sinMarca: true })).status, 403);
  assert.equal((await pedir("DELETE", "pipeline.lock.json", { sinMarca: true })).status, 403);
});

test("el turno de edición se guarda con caducidad y se puede liberar", async () => {
  await pedir("PUT", "pipeline.lock.json", { cuerpo: { user: "Ana", ts: 1 } });
  assert.ok(mem.caducidad("lock") > 0, "el turno no caduca solo");
  assert.deepEqual(await (await pedir("GET", "pipeline.lock.json")).json(), { user: "Ana", ts: 1 });
  assert.equal((await pedir("DELETE", "pipeline.lock.json")).status, 200);
  assert.equal((await pedir("GET", "pipeline.lock.json")).status, 404);
});

test("solo el turno de edición se puede borrar", async () => {
  await pedir("PUT", "pipeline.json", { cuerpo: doc(1) });
  assert.equal((await pedir("DELETE", "pipeline.json")).status, 405);
  assert.ok(mem.volcado().pipeline);
});

test("la copia de seguridad del cliente se acepta sin coste: el servidor ya guarda historial", async () => {
  assert.equal((await pedir("PUT", "pipeline.backup.json", { cuerpo: doc(3) })).status, 200);
  assert.equal(mem.volcado().backup, undefined);
});

test("cada guardado conserva la versión anterior en un historial acotado", async () => {
  for (let v = 1; v <= HISTORIAL_MAX + 5; v++) await pedir("PUT", "pipeline.json", { cuerpo: doc(v, 1) });
  const hist = mem.historial();
  assert.equal(hist.length, HISTORIAL_MAX);
  assert.equal(JSON.parse(hist[0]).version, HISTORIAL_MAX + 4, "el más reciente va primero");
});

test("HEAD (detección del servidor) responde 200 sin cuerpo y marcado, sin exigir la cabecera de escritura", async () => {
  const res = await pedir("HEAD", "pipeline.json", { sinMarca: true });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("x-crm-store"), "1");
  assert.equal(await res.text(), "");
});

test("otros métodos: 405", async () => {
  assert.equal((await pedir("POST", "pipeline.json", { cuerpo: doc(1) })).status, 405);
});

test("producción y previews usan claves distintas en el almacén", () => {
  assert.equal(prefijoClaves("production"), "crm:");
  assert.equal(prefijoClaves("preview"), "crm-preview:");
  assert.equal(prefijoClaves(undefined), "crm-dev:");
});

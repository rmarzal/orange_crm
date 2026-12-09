// Pruebas del control de acceso del lado servidor (middleware de Vercel).
// La contraseña y el secreto de estas pruebas son valores de usar y tirar,
// generados en cada ejecución: no son credenciales reales.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import middleware, { config } from "../middleware.js";

const BASE = "https://crm.example.test";
let PASS;
beforeEach(() => {
  PASS = randomBytes(18).toString("base64url");
  process.env.CRM_PASSWORD = PASS;
  process.env.CRM_SESSION_SECRET = randomBytes(32).toString("base64url");
  process.env.CRM_LOGIN_DELAY_MS = "0";
});

const get = (path, headers = {}) => new Request(BASE + path, { headers: { accept: "text/html", ...headers } });
const login = (password) => new Request(BASE + "/login", {
  method: "POST",
  headers: { "content-type": "application/x-www-form-urlencoded" },
  body: new URLSearchParams({ password }).toString(),
});
const sigue = (res) => res.headers.get("x-middleware-next") === "1";
const cookieDe = (res) => (res.headers.get("set-cookie") || "").split(";")[0];

test("el matcher cubre todas las rutas (raíz incluida)", () => {
  assert.equal(config.matcher, "/:path*");
});

test("sin sesión, una ruta profunda pedida desde el navegador lleva al login", async () => {
  const res = await middleware(get("/cualquier/ruta"));
  assert.equal(res.status, 302);
  assert.equal(new URL(res.headers.get("location"), BASE).pathname, "/login");
});

test("en producción no se puede anular el retraso ante contraseña incorrecta", async () => {
  process.env.VERCEL_ENV = "production";
  process.env.CRM_LOGIN_DELAY_MS = "0";
  const t0 = Date.now();
  await middleware(login("no-es-la-buena"));
  delete process.env.VERCEL_ENV;
  assert.ok(Date.now() - t0 >= 700, "el retraso se anuló en producción");
});

test("sin sesión, la app redirige al login y no la sirve", async () => {
  const res = await middleware(get("/"));
  assert.equal(sigue(res), false);
  assert.equal(res.status, 302);
  assert.equal(new URL(res.headers.get("location"), BASE).pathname, "/login");
});

test("sin sesión, cualquier otra ruta o descarga devuelve 401", async () => {
  for (const p of ["/index.html", "/api/datos", "/pipeline_comercial.csv", "/README.md"]) {
    const res = await middleware(new Request(BASE + p, { headers: { accept: "*/*" } }));
    assert.equal(sigue(res), false, p);
    assert.equal(res.status, 401, p);
  }
});

test("la página de login se sirve sin datos y sin caché", async () => {
  const res = await middleware(get("/login"));
  assert.equal(res.status, 200);
  assert.match(res.headers.get("cache-control") || "", /no-store/);
  const html = await res.text();
  assert.match(html, /<form[^>]+method="post"/i);
  assert.doesNotMatch(html, /pptx-template|RAW\s*=/);
});

test("contraseña incorrecta: 401 y sin cookie", async () => {
  const res = await middleware(login("no-es-la-buena"));
  assert.equal(res.status, 401);
  assert.equal(res.headers.get("set-cookie"), null);
});

test("contraseña correcta: cookie HttpOnly/Secure y acceso a la app", async () => {
  const res = await middleware(login(PASS));
  assert.equal(res.status, 303);
  const sc = res.headers.get("set-cookie");
  assert.match(sc, /HttpOnly/i);
  assert.match(sc, /Secure/i);
  assert.match(sc, /SameSite=Lax/i);
  const ok = await middleware(get("/", { cookie: cookieDe(res) }));
  assert.equal(sigue(ok), true);
});

test("una cookie manipulada o caducada no da acceso", async () => {
  const res = await middleware(login(PASS));
  const c = cookieDe(res);
  const [nombre, valor] = c.split("=");
  const partes = valor.split(".");
  const manipulada = `${nombre}=${partes[0]}.${Number(partes[1]) + 99999}.${partes[2]}`;
  assert.equal(sigue(await middleware(get("/", { cookie: manipulada }))), false);
  const caducada = `${nombre}=${partes[0]}.1.${partes[2]}`;
  assert.equal(sigue(await middleware(get("/", { cookie: caducada }))), false);
});

test("cambiar la contraseña invalida las sesiones abiertas", async () => {
  const c = cookieDe(await middleware(login(PASS)));
  process.env.CRM_PASSWORD = randomBytes(18).toString("base64url");
  assert.equal(sigue(await middleware(get("/", { cookie: c }))), false);
});

test("logout borra la cookie y vuelve al login", async () => {
  const res = await middleware(get("/logout"));
  assert.equal(res.status, 303);
  assert.equal(new URL(res.headers.get("location"), BASE).pathname, "/login");
  assert.match(res.headers.get("set-cookie") || "", /Max-Age=0/);
});

test("sin contraseña configurada, cierra el paso (falla cerrado)", async () => {
  delete process.env.CRM_PASSWORD;
  const res = await middleware(get("/"));
  assert.equal(sigue(res), false);
  assert.equal(res.status, 503);
  const res2 = await middleware(login(""));
  assert.notEqual(res2.status, 303);
});

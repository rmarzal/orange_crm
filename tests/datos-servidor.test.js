// Pruebas funcionales de los datos en el servidor: el index.html real en
// Chromium, servido junto a la API /api/store sobre un almacén en memoria.
// Datos sintéticos; contraseña y secreto de usar y tirar.
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { randomBytes } from "node:crypto";
import path from "node:path";
import http from "node:http";
import { chromium } from "playwright";
import middleware from "../middleware.js";
import { crearManejador, almacenMemoria } from "../lib/almacen.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const LS_KEY = "pipeline_proto_v13";

const fila = (id, cliente, extra = {}) => ({
  id, opp: "", cliente, region: "Centro", bdm: "BDM Prueba", kam: "KAM Prueba", sector: "Sin sector",
  tipologia: "Agentes IA", estado: "En proceso", aov: 1000 * id, rec: 0, apertura: "2026-11-0" + id,
  cierre: "", partner: "", desc: "", motivo_ko: "", revisar: "", history: [], ...extra,
});
const docServidor = (version, filas) => ({ version, updatedAt: "2026-12-01T10:00:00.000Z", updatedBy: "Prueba", data: filas, trash: [] });

let browser, server, base, mem, cookieValor, peticiones;
before(async () => {
  process.env.CRM_PASSWORD = randomBytes(18).toString("base64url");
  process.env.CRM_SESSION_SECRET = randomBytes(32).toString("base64url");
  process.env.CRM_LOGIN_DELAY_MS = "0";
  const login = await middleware(new Request("https://x.test/login", {
    method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ password: process.env.CRM_PASSWORD }).toString(),
  }));
  cookieValor = (login.headers.get("set-cookie") || "").split(";")[0].split("=").slice(1).join("=");
  browser = await chromium.launch();
  const html = await readFile(path.join(ROOT, "index.html"));
  server = http.createServer(async (req, res) => {
    if (req.url.startsWith("/api/store")) {
      peticiones.push(`${req.method} ${req.url}`);
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const r = await crearManejador(mem)(new Request(base + req.url.slice(1), {
        method: req.method, headers: req.headers, body: ["GET", "HEAD"].includes(req.method) ? undefined : Buffer.concat(chunks),
      }));
      res.writeHead(r.status, Object.fromEntries(r.headers));
      res.end(Buffer.from(await r.arrayBuffer()));
      return;
    }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(html);
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${server.address().port}/`;
});
after(async () => { await browser?.close(); server?.close(); });
beforeEach(() => { mem = almacenMemoria(); peticiones = []; });

async function abrir({ local = [], sinCarpetas = false, nombre = "Ana" } = {}) {
  const context = await browser.newContext();
  await context.addCookies([{ name: "crm_sesion", value: cookieValor, domain: "127.0.0.1", path: "/" }]);
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  const errores = [];
  page.on("pageerror", (e) => errores.push(String(e)));
  page.on("dialog", (d) => d.type() === "prompt" ? d.accept(nombre) : d.accept());
  await page.addInitScript(([k, d, sinCarpetas]) => {
    if (sinCarpetas) delete window.showDirectoryPicker;
    if (!sessionStorage.getItem("__sembrado")) { localStorage.setItem(k, d); sessionStorage.setItem("__sembrado", "1"); }
  }, [LS_KEY, JSON.stringify(local), sinCarpetas]);
  await page.goto(base);
  await page.waitForFunction(() => window.cloud && window.cloud.connected === true);
  return { context, page, errores };
}
const tarjeta = (page, id) => page.locator(`.kcard[data-id="${id}"]`);
const pestaña = (page, t) => page.click(`nav.tabs button[data-tab="${t}"]`);

test("al abrir la web, los datos vienen del servidor (no del navegador)", async () => {
  await mem.guardarPipeline(JSON.stringify(docServidor(902, [fila(1, "Cliente Servidor Uno"), fila(2, "Cliente Servidor Dos")])), 902, 20);
  const { context, page, errores } = await abrir({ local: [fila(9, "Dato Viejo Del Navegador")] });
  await pestaña(page, "board");
  await tarjeta(page, 1).waitFor();
  assert.equal(await tarjeta(page, 2).count(), 1);
  assert.equal(await tarjeta(page, 9).count(), 0, "se quedó el dato local");
  assert.equal(await page.evaluate(() => cloud.version), 902);
  assert.deepEqual(errores, []);
  await context.close();
});

test("con el servidor vacío no publica los datos locales del navegador", async () => {
  const { context, page } = await abrir({ local: [fila(9, "Dato Viejo Del Navegador")] });
  await page.waitForTimeout(300);
  assert.equal(mem.volcado().pipeline, undefined);
  await context.close();
});

test("lo que guarda una persona lo ve otra sin recargar", async () => {
  await mem.guardarPipeline(JSON.stringify(docServidor(10, [fila(1, "Cliente Compartido")])), 10, 20);
  const a = await abrir({ nombre: "Ana" });
  const b = await abrir({ nombre: "Beto" });
  await a.page.click("#cb-edit");
  await a.page.waitForFunction(() => cloud.editing === true);
  await a.page.evaluate(() => { DATA[0].opp = "OPP-7777777"; save(); });
  await a.page.waitForFunction(() => cloud.version === 11);
  assert.equal(JSON.parse(mem.volcado().pipeline).data[0].opp, "OPP-7777777");
  await b.page.evaluate(() => pullData(false));
  await b.page.waitForFunction(() => DATA[0].opp === "OPP-7777777");
  assert.match(await b.page.locator("#cloudbar").innerText(), /Ana/, "B no ve que Ana tiene el turno");
  await a.page.click("#cb-end");
  await a.page.waitForFunction(() => cloud.editing === false);
  assert.equal(mem.volcado().lock, undefined, "no se liberó el turno");
  assert.deepEqual([...a.errores, ...b.errores], []);
  await a.context.close(); await b.context.close();
});

test("el sondeo sin cambios no descarga el pipeline", async () => {
  await mem.guardarPipeline(JSON.stringify(docServidor(3, [fila(1, "Cliente Uno")])), 3, 20);
  const { context, page } = await abrir();
  const antes = peticiones.length;
  const r = await page.evaluate(async () => { const x = await fetch("/api/store?f=pipeline.json", { headers: { "x-crm-version": String(cloud.version) } }); return [x.headers.get("x-crm-unchanged"), (await x.text()).length]; });
  assert.deepEqual(r, ["1", 0]);
  await page.evaluate(() => pullData(false));
  assert.ok(peticiones.length - antes <= 2, "el sondeo hizo demasiadas peticiones");
  await context.close();
});

test("si otro guardó antes, avisa y recarga en vez de pisar", async () => {
  await mem.guardarPipeline(JSON.stringify(docServidor(20, [fila(1, "Cliente Uno")])), 20, 20);
  const { context, page, errores } = await abrir();
  await page.click("#cb-edit");
  await page.waitForFunction(() => cloud.editing === true);
  await mem.guardarPipeline(JSON.stringify(docServidor(21, [fila(1, "Cambiado Por Otro")])), 21, 20);
  await page.evaluate(() => { DATA[0].desc = "mi cambio"; pushNow(); });
  await page.waitForFunction(() => DATA[0].cliente === "Cambiado Por Otro");
  assert.equal(JSON.parse(mem.volcado().pipeline).data[0].cliente, "Cambiado Por Otro");
  assert.deepEqual(errores, []);
  await context.close();
});

test("en el móvil (sin acceso a carpetas) también se ve la barra del equipo y se puede editar", async () => {
  await mem.guardarPipeline(JSON.stringify(docServidor(1, [fila(1, "Cliente Uno")])), 1, 20);
  const { context, page, errores } = await abrir({ sinCarpetas: true });
  assert.equal(await page.locator("#cloudbar").isVisible(), true);
  await page.click("#cb-edit");
  await page.waitForFunction(() => cloud.editing === true);
  assert.deepEqual(errores, []);
  await context.close();
});

test("abierta desde el archivo local (sin servidor) sigue funcionando como antes", async () => {
  const context = await browser.newContext();
  const page = await context.newPage();
  const errores = [];
  page.on("pageerror", (e) => errores.push(String(e)));
  await page.goto("file://" + path.join(ROOT, "index.html"));
  await page.waitForSelector("#kanban", { state: "attached" });
  await page.waitForTimeout(200);
  assert.equal(await page.evaluate(() => !!(window.cloud && cloud.server)), false);
  assert.deepEqual(errores, []);
  await context.close();
});

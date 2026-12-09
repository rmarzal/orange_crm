// Pruebas funcionales del campo «Código de oportunidad» (campo `opp`) sobre el
// index.html real, en Chromium sin cabeza. Datos sintéticos: nunca datos reales.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";
import http from "node:http";
import { chromium } from "playwright";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const INDEX = path.join(ROOT, "index.html");
const LS_KEY = "pipeline_proto_v13";

const DATOS = [
  { id: 1, opp: "OPP-1234567", cliente: "Cliente Sintético Uno", region: "Centro", bdm: "BDM Prueba", kam: "KAM Prueba",
    sector: "Sin sector", tipologia: "Agentes IA", estado: "En proceso", aov: 50000, rec: 0,
    apertura: "2026-10-01", cierre: "", partner: "", desc: "", motivo_ko: "", revisar: "", history: [] },
  { id: 2, opp: "", cliente: "Cliente Sintético Dos", region: "Centro", bdm: "BDM Prueba", kam: "KAM Prueba",
    sector: "Sin sector", tipologia: "Agentes IA", estado: "En proceso", aov: 20000, rec: 0,
    apertura: "2026-10-02", cierre: "", partner: "", desc: "", motivo_ko: "", revisar: "", history: [] },
];

let browser, server, httpUrl;
before(async () => {
  browser = await chromium.launch();
  const html = await readFile(INDEX);
  server = http.createServer((req, res) => { res.writeHead(200, { "content-type": "text/html; charset=utf-8" }); res.end(html); });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  httpUrl = `http://127.0.0.1:${server.address().port}/`;
});
after(async () => { await browser?.close(); server?.close(); });

async function abrir({ url = pathToFileURL(INDEX).href, datos = DATOS } = {}) {
  const context = await browser.newContext({ acceptDownloads: true });
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  const errores = [];
  page.on("pageerror", (e) => errores.push(String(e)));
  await page.addInitScript(([k, d]) => {
    if (!sessionStorage.getItem("__sembrado")) { localStorage.setItem(k, d); sessionStorage.setItem("__sembrado", "1"); }
  }, [LS_KEY, JSON.stringify(datos)]);
  await page.goto(url);
  await page.waitForSelector("#kanban", { state: "attached" });
  return { context, page, errores };
}
const pestaña = (page, t) => page.click(`nav.tabs button[data-tab="${t}"]`);

test("el Kanban muestra el código de oportunidad en su propia etiqueta", async () => {
  const { context, page, errores } = await abrir();
  await pestaña(page, "board");
  const card = page.locator('.kcard[data-id="1"]');
  await card.waitFor();
  const etiqueta = card.locator(".kc-opp");
  assert.equal(await etiqueta.count(), 1, "falta la etiqueta .kc-opp en la tarjeta");
  assert.match(await etiqueta.innerText(), /OPP-1234567/);
  assert.equal(await page.locator('.kcard[data-id="2"] .kc-opp').count(), 0, "sin código no se pinta etiqueta");
  assert.deepEqual(errores, []);
  await context.close();
});

test("Registros tiene columna Código con el valor", async () => {
  const { context, page } = await abrir();
  await pestaña(page, "table");
  const th = page.locator('#table thead th[data-sort="opp"]');
  assert.equal(await th.count(), 1, "falta la columna Código");
  assert.match(await page.locator('#tbody tr[data-id="1"]').innerText(), /OPP-1234567/);
  await context.close();
});

test("Exportar CSV incluye la columna codigo_oportunidad con el valor", async () => {
  const { context, page } = await abrir();
  await pestaña(page, "table");
  const [dl] = await Promise.all([page.waitForEvent("download"), page.click("#export")]);
  const csv = (await readFile(await dl.path(), "utf8")).replace(/^﻿/, "");
  const [cab, ...filas] = csv.split("\n");
  const cols = cab.split(";");
  const i = cols.indexOf("codigo_oportunidad");
  assert.ok(i >= 0, "falta codigo_oportunidad en la cabecera: " + cab);
  const fila = filas.find((f) => f.includes("Cliente Sintético Uno"));
  assert.equal(fila.split(";")[i], "OPP-1234567");
  await context.close();
});

test("el buscador encuentra por código de oportunidad", async () => {
  const { context, page } = await abrir();
  await pestaña(page, "table");
  const buscador = page.locator("#table input[data-search]").first();
  await buscador.fill("OPP-1234567");
  await page.waitForFunction(() => document.querySelectorAll("#tbody tr").length === 1);
  assert.match(await page.locator("#tbody tr").first().innerText(), /Cliente Sintético Uno/);
  await context.close();
});

test("editar el código en la ficha persiste tras recargar y queda en el histórico", async () => {
  const { context, page } = await abrir();
  await pestaña(page, "board");
  await page.locator('.kcard[data-id="2"] .kc-cli').click();
  await page.fill("#m-opp", "OPP-7654321");
  await page.click("#m-save");
  await page.reload();
  await page.waitForSelector("#kanban", { state: "attached" });
  await pestaña(page, "board");
  assert.match(await page.locator('.kcard[data-id="2"] .kc-opp').innerText(), /OPP-7654321/);
  const guardado = JSON.parse(await page.evaluate((k) => localStorage.getItem(k), LS_KEY));
  const d2 = guardado.find((d) => d.id === 2);
  assert.equal(d2.opp, "OPP-7654321");
  assert.ok(d2.history.some((h) => /Código de oportunidad/.test(h.t)), "falta la entrada en el histórico");
  await context.close();
});

test("datos antiguos sin campo opp se cargan sin perder nada", async () => {
  const antiguos = DATOS.map(({ opp, ...resto }) => resto);
  const { context, page, errores } = await abrir({ datos: antiguos });
  await pestaña(page, "board");
  assert.equal(await page.locator(".kcard").count(), 2);
  assert.equal(await page.locator(".kc-opp").count(), 0);
  assert.deepEqual(errores, []);
  await context.close();
});

test("«Cerrar sesión» solo aparece servido por http(s), no al abrir el archivo en local", async () => {
  const local = await abrir();
  assert.equal(await local.page.locator("#logout").isVisible(), false);
  await local.context.close();
  const web = await abrir({ url: httpUrl });
  assert.equal(await web.page.locator("#logout").isVisible(), true);
  assert.equal(await web.page.locator("#logout").getAttribute("href"), "/logout");
  await web.context.close();
});

async function descargarCsv(page, selector) {
  const [dl] = await Promise.all([page.waitForEvent("download"), page.click(selector)]);
  const csv = (await readFile(await dl.path(), "utf8")).replace(/^\uFEFF/, "");
  const [cab, ...filas] = csv.split("\n");
  return { cols: cab.split(";"), filas };
}

test("CSV: el código va al final (no descoloca columnas existentes) y se protege frente a fórmulas", async () => {
  const datos = [{ ...DATOS[0], opp: "=1+1" }];
  const { context, page } = await abrir({ datos });
  await pestaña(page, "table");
  const { cols, filas } = await descargarCsv(page, "#export");
  assert.equal(cols[0], "cliente");
  assert.equal(cols.at(-1), "codigo_oportunidad");
  assert.equal(filas[0].split(";").at(-1), "'=1+1");
  await context.close();
});

test("CSV de la papelera incluye el código de oportunidad", async () => {
  const context = await browser.newContext({ acceptDownloads: true });
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  await page.addInitScript(([k, d, t]) => { localStorage.setItem(k, d); localStorage.setItem(k + "_trash", t); },
    [LS_KEY, JSON.stringify(DATOS), JSON.stringify([{ ...DATOS[0], id: 9, opp: "OPP-9990001", deletedAt: "2026-12-01" }])]);
  await page.goto(pathToFileURL(INDEX).href);
  await pestaña(page, "dups");
  const { cols, filas } = await descargarCsv(page, "#trash-export");
  assert.equal(filas[0].split(";")[cols.indexOf("codigo_oportunidad")], "OPP-9990001");
  await context.close();
});

test("guardar la ficha sin tocar un código con espacios no inventa cambios en el histórico", async () => {
  const { context, page } = await abrir({ datos: [{ ...DATOS[0], opp: " OPP-1234567 " }] });
  await pestaña(page, "board");
  await page.locator('.kcard[data-id="1"] .kc-cli').click();
  await page.click("#m-save");
  const d = JSON.parse(await page.evaluate((k) => localStorage.getItem(k), LS_KEY))[0];
  assert.ok(!d.history.some((h) => /Código de oportunidad/.test(h.t)), "anotó un cambio inexistente");
  await context.close();
});

test("Exportar JSON descarga una copia completa con el formato de pipeline.json", async () => {
  const { context, page, errores } = await abrir();
  await pestaña(page, "table");
  const [dl] = await Promise.all([page.waitForEvent("download"), page.click("#export-json")]);
  assert.match(dl.suggestedFilename(), /^pipeline_\d{4}-\d{2}-\d{2}_v\d+\.json$/);
  const doc = JSON.parse(await readFile(await dl.path(), "utf8"));
  assert.ok(Number.isInteger(doc.version));
  assert.ok(!Number.isNaN(Date.parse(doc.updatedAt)));
  assert.equal(typeof doc.updatedBy, "string");
  assert.ok(Array.isArray(doc.trash));
  assert.deepEqual(doc.data.map((d) => d.id).sort(), [1, 2]);
  assert.equal(doc.data.find((d) => d.id === 1).opp, "OPP-1234567");
  assert.deepEqual(errores, []);
  await context.close();
});

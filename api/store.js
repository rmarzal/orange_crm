// Función de Vercel: /api/store?f=<archivo>. Toda la lógica está en lib/almacen.js.
import { crearManejador, almacenUpstash } from "../lib/almacen.js";

const manejar = crearManejador(almacenUpstash());

export const GET = manejar;
export const PUT = manejar;
export const DELETE = manejar;
export const POST = manejar;
export const HEAD = manejar;

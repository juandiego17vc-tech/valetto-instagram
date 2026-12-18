// Publica automáticamente un reloj del catálogo de Valetto en Instagram.
// Corre en GitHub Actions (gratis). No necesita instalar nada: usa Node 20.
//
// Variables (se cargan como "Secrets" en GitHub):
//   IG_TOKEN    -> token de acceso de Instagram (app "Valetto Publicador")
//   IG_USER_ID  -> opcional; si no está, usa la cuenta dueña del token
// Opcionales:
//   DRY_RUN=1   -> modo prueba: muestra qué publicaría, pero NO publica
//   OVERLAY=0   -> publica la foto sola, sin la franja con nombre y precio

import { readFileSync, writeFileSync, existsSync, appendFileSync, readdirSync, mkdirSync } from "node:fs";
import { spawnSync } from "node:child_process";

const CATALOGO = "https://valetto.com.ar/catalogo";
const GRAPH = `https://graph.instagram.com/${process.env.GRAPH_VERSION || "v23.0"}`;
const DRY_RUN = process.env.DRY_RUN === "1";
const OVERLAY = process.env.OVERLAY !== "0";
const HISTORIAL = "posted.json";

// ---------- 1. Leer el catálogo ----------

const decode = (s) =>
  s.replace(/&quot;/g, '"').replace(/&amp;/g, "&").replace(/&#x27;|&#39;/g, "'")
   .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/\s+/g, " ").trim();

async function leerCatalogo() {
  const res = await fetch(CATALOGO, { headers: { "User-Agent": "Mozilla/5.0 valetto-bot" } });
  if (!res.ok) throw new Error(`No pude abrir el catálogo (HTTP ${res.status})`);
  const html = await res.text();

  return parsearCatalogo(html);
}

// Ficha técnica de cada reloj: viene en los datos internos de la página (Next.js)
function fichas(html) {
  const plano = html.replace(/\\\\"/g, "'").replace(/\\"/g, '"');
  const res = {};
  for (const m of plano.matchAll(/\{"id":(\d+),"marca_id"[\s\S]*?"inventario_video"/g)) {
    const o = m[0];
    const campo = (k) => {
      const v = o.match(new RegExp(`"${k}":(?:"([^"]*)"|(true|false|null|-?[\\d.]+))`));
      return v ? (v[1] !== undefined ? v[1] : v[2]) : null;
    };
    const foto = (o.match(/upload\/[^"]*?\/([a-z0-9]+)\.(?:jpg|jpeg|png|webp)/i) || [])[1];
    const fotos = [...o.matchAll(/"url":"(https:\/\/res\.cloudinary\.com[^"]+)"/g)].map((x) => x[1]);
    const f = {
      fotos,
      id: m[1],
      ref: campo("ref"),
      movimiento: campo("movimiento"),
      diametro: campo("diametro"),
      agua: campo("agua"),
      correa: campo("correa"),
      cristal: campo("cristal"),
      caja: campo("caja"),
      condicion: campo("condicion"),
      stock: Number(campo("stock") || 0),
      reservado: campo("reservado") === "true",
      activo: campo("activo_catalogo") !== "false",
    };
    if (foto) res[foto] = f;
  }
  return res;
}

const limpio = (v) => (v && !/^(null|s\/n|-|n\/a)$/i.test(v.trim()) ? v.trim() : null);

function parsearCatalogo(html) {
  const datos = fichas(html);
  // Cada tarjeta tiene una foto con alt="Reloj <marca modelo ref>, original con garantía"
  const marcas = [...html.matchAll(/alt="Reloj ([^"]+?)"/g)];
  const relojes = [];

  marcas.forEach((m, i) => {
    const inicio = m.index;
    const fin = i + 1 < marcas.length ? marcas[i + 1].index : inicio + 4000;
    const tramo = html.slice(inicio, fin);
    const previo = html.slice(Math.max(0, inicio - 800), inicio);

    // La etiqueta <img> completa (el src puede estar antes o después del alt)
    const tagIni = html.lastIndexOf("<img", inicio);
    const tagFin = html.indexOf(">", inicio);
    const tag = html.slice(tagIni, tagFin + 1);
    const src = (tag.match(/src="([^"]+)"/) || [])[1];
    if (!src || !src.includes("res.cloudinary.com")) return;

    const texto = decode(tramo.replace(/<!--.*?-->/g, "").replace(/<[^>]+>/g, " "));
    if (/\b(Vendido|Reservado|Agotado)\b/.test(texto.slice(0, 400))) return;

    const precios = [...texto.matchAll(/\$\s?([\d.]+)/g)].map((p) => p[1]);
    if (precios.length < 2 || !/transferencia/i.test(texto)) return;

    const fotoId = (src.match(/\/([a-z0-9]+)\.(?:jpg|jpeg|png|webp)/i) || [])[1];
    const ficha = datos[fotoId] || {};
    if (ficha.reservado || ficha.activo === false || ficha.stock === 0) return;
    const id = ficha.id || null;

    const alt = decode(m[1]);
    const usado = /,\s*usado$/i.test(alt) || /usado/i.test(ficha.condicion || "");
    const titulo = alt.replace(/,\s*(original con garant[ií]a|usado)$/i, "").trim();

    relojes.push({
      clave: id || titulo,
      id,
      titulo,
      marca: titulo.split(" ")[0],
      usado,
      precioTarjeta: precios[0],
      precioTransferencia: precios[1],
      foto: src,
      fotos: ficha.fotos || [],
      ref: limpio(ficha.ref),
      movimiento: limpio(ficha.movimiento),
      diametro: limpio(ficha.diametro),
      agua: limpio(ficha.agua),
      correa: limpio(ficha.correa),
      cristal: limpio(ficha.cristal),
      caja: limpio(ficha.caja),
    });
  });

  // Sacar duplicados
  const vistos = new Set();
  return relojes.filter((r) => (vistos.has(r.clave) ? false : vistos.add(r.clave)));
}

// ---------- 2. Elegir un reloj que no se haya publicado ----------

function elegir(relojes) {
  const historial = existsSync(HISTORIAL) ? JSON.parse(readFileSync(HISTORIAL, "utf8")) : [];
  let pendientes = relojes.filter((r) => !historial.includes(r.clave));
  let nuevoHistorial = historial;
  if (pendientes.length === 0) {
    console.log("Ya se publicaron todos: arranco la vuelta de nuevo.");
    pendientes = relojes;
    nuevoHistorial = [];
    writeFileSync(HISTORIAL, "[]\n");
  }
  const reloj = pendientes[Math.floor(Math.random() * pendientes.length)];
  return { reloj, nuevoHistorial: [...nuevoHistorial, reloj.clave] };
}

// ---------- 3. Armar la imagen (Cloudinary la genera sola) ----------

const textoCloudinary = (t) =>
  encodeURIComponent(t).replace(/%2C/g, "%252C").replace(/%2F/g, "%252F");

// Fondos generados con IA (Cloudinary reemplaza solo el fondo; el reloj queda intacto)
const FONDOS_IA = [
  "watch resting on dark navy marble surface with luxury studio lighting and soft reflections",
  "watch lying on a dark walnut wood desk next to a leather notebook with warm cinematic window light and soft shadows",
  "watch displayed on black leather with dramatic spotlight and deep shadows like a luxury magazine ad",
];

function armarImagen(reloj, conTexto, fuente = "Montserrat", fondoIA = null) {
  // Formato 4:5 (1080x1350), JPG (Instagram solo acepta JPG).
  // Con texto: foto arriba + franja navy (#0B1929, color de la web) con nombre y precio.
  if (!conTexto) {
    const tx = "c_fill,g_center,w_1080,h_1350/f_jpg,q_90";
    return reloj.foto.replace(/\/upload\/(?:[^/]+\/)*?(v\d+\/)/, `/upload/${tx}/$1`);
  }
  const nombre = reloj.titulo.length > 34 ? reloj.titulo.slice(0, 32) + "…" : reloj.titulo;
  const f = (size, extra) => `${fuente}_${size}_${extra}`;
  const tx = [
    ...(fondoIA ? [`e_gen_background_replace:prompt_${encodeURIComponent(fondoIA)}`] : []),
    "c_fill,g_center,w_1080,h_1110",
    "c_pad,w_1080,h_1350,g_north,b_rgb:0b1929",
    `l_text:${f(42, "bold_italic")}:${textoCloudinary(nombre.toUpperCase())},co_white/fl_layer_apply,g_south,y_150`,
    `l_text:${f(76, "bold_italic")}:${textoCloudinary("$" + reloj.precioTarjeta)},co_white/fl_layer_apply,g_south,y_52`,
    `l_text:${f(26, "bold_letter_spacing_10")}:${textoCloudinary("VALETTO")},co_rgb:7a94a8/fl_layer_apply,g_south_east,x_40,y_20`,
    "f_jpg,q_90",
  ].join("/");
  return reloj.foto.replace(/\/upload\/(?:[^/]+\/)*?(v\d+\/)/, `/upload/${tx}/$1`);
}

async function imagenFunciona(url) {
  // Las transformaciones con IA tardan: Cloudinary responde 423 mientras procesa
  for (let i = 0; i < 15; i++) {
    try {
      const r = await fetch(url);
      if (r.status === 423) { await new Promise((ok) => setTimeout(ok, 8000)); continue; }
      if (!r.ok) console.log("Cloudinary:", r.status, r.headers.get("x-cld-error") || "");
      return r.ok && (r.headers.get("content-type") || "").includes("image");
    } catch {
      return false;
    }
  }
  return false;
}

// ---------- 4. Texto del posteo ----------
// Reglas: el precio de tarjeta es en 1 pago; transferencia/efectivo 8% menos;
// las cuotas tienen interés a cargo del cliente. Nunca mencionar el origen de compra.

function armarCaption(r) {
  const link = r.id ? `valetto.com.ar/catalogo/${r.id}` : "valetto.com.ar/catalogo";
  const tagMarca = r.marca.toLowerCase().replace(/[^a-z0-9]/g, "");
  const may = (s) => s && s.charAt(0).toUpperCase() + s.slice(1);
  const agua = r.agua ? r.agua.replace(/^(\d+)\s*m\b/i, "$1 m") : null;
  const diam = r.diametro ? r.diametro.replace(/^([\d.,]+)\s*mm/i, "$1 mm") : null;
  const ficha = [
    r.movimiento && `⚙️ Movimiento: ${may(r.movimiento)}`,
    diam && `📏 Diámetro: ${diam}`,
    agua && `💧 Resistencia al agua: ${agua}`,
    r.cristal && `🔷 Cristal: ${may(r.cristal)}`,
    r.correa && `🔗 Malla: ${may(r.correa)}`,
    r.caja && /^con caja/i.test(r.caja) && "📦 Viene con su caja",
  ].filter(Boolean);
  return [
    `⌚ ${r.titulo}`,
    r.usado ? "Usado en excelente estado · original" : "Original con garantía oficial",
    "",
    ...(ficha.length ? [...ficha, ""] : []),
    `💳 $${r.precioTarjeta} en 1 pago con tarjeta`,
    `💵 $${r.precioTransferencia} por transferencia o efectivo (8% off)`,
    "📆 ¿En cuotas? Simulalas en la web (el interés lo cubre el comprador)",
    "",
    "✅ 1 año de garantía Valetto",
    "🚚 Envío gratis desde $200.000 · en CABA siempre gratis",
    "📍 Oficina en Av. Callao 468, CABA (con cita previa)",
    "",
    "👉 Consultas por WhatsApp: 11 6931-2299",
    `🔗 ${link} (link en la bio)`,
    "",
    `#relojes #relojesoriginales #${tagMarca} #relojeshombre #buenosaires #valetto`,
  ].join("\n");
}

// ---------- 5. Publicar en Instagram ----------

async function graph(path, params, method = "POST") {
  const url = new URL(`${GRAPH}/${path}`);
  const body = new URLSearchParams({ ...params, access_token: process.env.IG_TOKEN });
  const res =
    method === "GET"
      ? await fetch(`${url}?${body}`)
      : await fetch(url, { method, body });
  const data = await res.json();
  if (data.error) throw new Error(`Instagram respondió: ${data.error.message}`);
  return data;
}

async function publicar(imagen, caption) {
  const ig = process.env.IG_USER_ID || "me";
  const { id: creacion } = await graph(`${ig}/media`, { image_url: imagen, caption });

  for (let i = 0; i < 12; i++) {
    const { status_code } = await graph(creacion, { fields: "status_code" }, "GET");
    if (status_code === "FINISHED") break;
    if (status_code === "ERROR") throw new Error("Instagram no pudo procesar la imagen");
    await new Promise((r) => setTimeout(r, 5000));
  }

  const { id } = await graph(`${ig}/media_publish`, { creation_id: creacion });
  return id;
}

async function publicarCarrusel(imagenes, caption) {
  const ig = process.env.IG_USER_ID || "me";
  const hijos = [];
  for (const image_url of imagenes) {
    const { id } = await graph(`${ig}/media`, { image_url, is_carousel_item: "true" });
    hijos.push(id);
  }
  const { id: creacion } = await graph(`${ig}/media`, {
    media_type: "CAROUSEL",
    children: hijos.join(","),
    caption,
  });
  for (let i = 0; i < 12; i++) {
    const { status_code } = await graph(creacion, { fields: "status_code" }, "GET");
    if (status_code === "FINISHED") break;
    if (status_code === "ERROR") throw new Error("Instagram no pudo procesar el carrusel");
    await new Promise((r) => setTimeout(r, 5000));
  }
  const { id } = await graph(`${ig}/media_publish`, { creation_id: creacion });
  return id;
}

// ---------- Contenido educativo (carrusel del día) ----------

const HIST_EDU = "posted-edu.json";
const leerJSON = (f, def) => (existsSync(f) ? JSON.parse(readFileSync(f, "utf8")) : def);
const guardarJSON = (f, v) => writeFileSync(f, JSON.stringify(v, null, 2) + "\n");

function planEducativo() {
  // Lee todos los lotes: educativo.json, educativo-2.json, educativo-3.json, ...
  const posts = readdirSync("contenido")
    .filter((f) => /^educativo.*\.json$/.test(f))
    .flatMap((f) => leerJSON(`contenido/${f}`, []))
    .sort((a, b) => a.n - b.n);
  const hechos = leerJSON(HIST_EDU, []);
  const post = posts.find((p) => !hechos.includes(p.n));
  if (!post) return null;
  const repo = process.env.GITHUB_REPOSITORY;
  const nn = String(post.n).padStart(2, "0");
  const total = post.slides.length + 2; // portada + slides + cierre
  // Placas nuevas (foto profesional) si existen; si no, las viejas
  const carpeta = existsSync(`contenido/generadas/${nn}-1.jpg`) ? "generadas" : "imagenes";
  if (carpeta === "imagenes" && !existsSync(`contenido/imagenes/${nn}-1.jpg`)) {
    throw new Error(`Faltan las placas del educativo #${post.n}`);
  }
  const imagenes = Array.from({ length: total }, (_, k) =>
    `https://raw.githubusercontent.com/${repo}/main/contenido/${carpeta}/${nn}-${k + 1}.jpg`);
  const caption = [
    post.caption,
    "",
    "Guardalo para tenerlo a mano y compartilo con quien lo necesite.",
    "⌚ Relojes originales con garantía · valetto.com.ar (link en la bio)",
    "👉 WhatsApp: 11 6931-2299",
    "",
    "#relojes #relojesoriginales #relojeria #watchtips #buenosaires #valetto",
  ].join("\n");
  return { tipo: "educativo", clave: post.n, titulo: `Educativo #${post.n}: ${post.gancho}`, imagenes, caption };
}


// Carrusel de 3 placas (foto con fondo IA, ficha técnica, cómo comprarlo) armado con Python
const sh = (cmd, args) => {
  const r = spawnSync(cmd, args, { encoding: "utf8" });
  if (r.status !== 0) throw new Error(`${cmd} ${args.join(" ")}: ${(r.stderr || r.stdout || "").slice(-400)}`);
  return (r.stdout || "").trim();
};
const sinTransformar = (u) => u.replace(/\/upload\/(?:[^/]+\/)*?(v\d+\/)/, "/upload/$1");

async function carruselReloj(reloj, fondo, carpeta) {
  const repo = process.env.GITHUB_REPOSITORY;
  if (!repo) return null;
  const base = sinTransformar(reloj.foto);
  let fotoIA = base.replace("/upload/", `/upload/e_gen_background_replace:prompt_${encodeURIComponent(fondo)}/c_fill,g_center,w_1080,h_1350/f_jpg,q_90/`);
  if (!(await imagenFunciona(fotoIA))) fotoIA = base.replace("/upload/", "/upload/c_fill,g_center,w_1080,h_1350/f_jpg,q_90/");
  const fotos = [...new Set([base, ...(reloj.fotos || []).map(sinTransformar)])]
    .map((u) => u.replace("/upload/", "/upload/c_limit,w_1600/f_jpg,q_90/"));
  mkdirSync(carpeta, { recursive: true });
  // Borro placas viejas de otros relojes para no llenar el repo
  for (const f of readdirSync(carpeta)) if (!f.startsWith(`reloj-${reloj.id}-`)) sh("git", ["rm", "-q", "-f", `${carpeta}/${f}`]);
  writeFileSync("/tmp/reloj.json", JSON.stringify({ ...reloj, foto_ia: fotoIA, fotos }));
  sh("python3", ["generar_reloj.py", "/tmp/reloj.json", carpeta]);
  sh("git", ["config", "user.name", "valetto-bot"]);
  sh("git", ["config", "user.email", "valetto-bot@users.noreply.github.com"]);
  sh("git", ["add", carpeta]);
  const cambios = spawnSync("git", ["diff", "--cached", "--quiet"]).status !== 0;
  if (cambios) {
    sh("git", ["commit", "-q", "-m", `Placas reloj ${reloj.id}`]);
    sh("git", ["pull", "-q", "--rebase"]);
    sh("git", ["push", "-q"]);
  }
  const sha = sh("git", ["rev-parse", "HEAD"]);
  return [1, 2, 3].map((k) => `https://raw.githubusercontent.com/${repo}/${sha}/${carpeta}/reloj-${reloj.id}-${k}.jpg`);
}

async function planReloj() {
  const relojes = await leerCatalogo();
  console.log(`Relojes disponibles encontrados: ${relojes.length}`);
  if (relojes.length === 0) throw new Error("No encontré relojes disponibles en el catálogo");
  const { reloj } = elegir(relojes);
  const fondo = FONDOS_IA[Number(String(reloj.id || reloj.clave).replace(/\D/g, "") || 0) % FONDOS_IA.length];
  let imagen = armarImagen(reloj, OVERLAY, "Montserrat", OVERLAY ? fondo : null);
  if (OVERLAY && !(await imagenFunciona(imagen))) { console.log("Fondo IA no disponible, uso la foto original."); imagen = armarImagen(reloj, OVERLAY); }
  if (OVERLAY && !(await imagenFunciona(imagen))) imagen = armarImagen(reloj, true, "Arial");
  if (OVERLAY && !(await imagenFunciona(imagen))) imagen = armarImagen(reloj, false);
  let imagenes = [imagen];
  try {
    imagenes = (await carruselReloj(reloj, fondo, process.env.CARPETA_RELOJ || "contenido/relojes")) || imagenes;
  } catch (e) {
    console.log("Carrusel del reloj falló, uso la imagen simple:", e.message);
  }
  return { tipo: "reloj", clave: reloj.clave, titulo: `Reloj del día: ${reloj.titulo}`, imagenes, caption: armarCaption(reloj) };
}

function marcarHecho(plan) {
  if (plan.tipo === "educativo") {
    guardarJSON(HIST_EDU, [...leerJSON(HIST_EDU, []), plan.clave]);
  } else {
    let h = leerJSON(HISTORIAL, []);
    guardarJSON(HISTORIAL, [...h, plan.clave]);
  }
}

// ---------- Telegram (vista previa antes de publicar) ----------

const TG_TOKEN = process.env.TELEGRAM_TOKEN;
const TG_CHAT = process.env.TELEGRAM_CHAT_ID;
const hayTelegram = Boolean(TG_TOKEN && TG_CHAT);

async function tg(metodo, datos) {
  const r = await fetch(`https://api.telegram.org/bot${TG_TOKEN}/${metodo}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(datos),
  });
  const d = await r.json();
  if (!d.ok) throw new Error(`Telegram: ${d.description}`);
  return d.result;
}

const detalle = (e) => [e.message, e.cause?.code, e.cause?.hostname || e.cause?.host, (e.stack || "").split("\n")[1]?.trim()].filter(Boolean).join(" | ");
const recortar = (t, n) => (t.length > n ? t.slice(0, n - 1) + "…" : t);

async function enviarVistaPrevia(plan, hora) {
  if (plan.imagenes.length === 1) {
    await tg("sendPhoto", { chat_id: TG_CHAT, photo: plan.imagenes[0], caption: recortar(plan.caption, 1024) });
  } else {
    await tg("sendMediaGroup", {
      chat_id: TG_CHAT,
      media: plan.imagenes.map((url, i) => ({ type: "photo", media: url, ...(i === 0 ? { caption: recortar(plan.caption, 1024) } : {}) })),
    });
  }
  const aviso = await tg("sendMessage", {
    chat_id: TG_CHAT,
    text: `👀 VISTA PREVIA — ${plan.titulo}\n\nSale a las ${hora}.\nSi NO querés que se publique, respondé NO a este mensaje.\nSi está bien, no hagas nada.`,
  });
  return aviso.message_id;
}

async function fueCancelado(pendiente) {
  if (!hayTelegram || !pendiente.mensaje) return false;
  let updates = [];
  try {
    updates = await tg("getUpdates", { allowed_updates: ["message"] });
  } catch (e) {
    console.log("No pude leer Telegram para ver si cancelaste:", detalle(e));
    return false;
  }
  return updates.some((u) => {
    const m = u.message;
    if (!m || String(m.chat.id) !== String(TG_CHAT)) return false;
    if (m.date < pendiente.creado) return false;
    const dice_no = /^\s*no\b/i.test(m.text || "");
    const respondeA = m.reply_to_message?.message_id;
    return dice_no && (!respondeA || respondeA === pendiente.mensaje);
  });
}

async function avisar(texto) {
  try { appendFileSync("registro.txt", `${new Date().toISOString()} ${texto.replace(/\n/g, " | ")}\n`); } catch {}
  if (!hayTelegram) return;
  try { await tg("sendMessage", { chat_id: TG_CHAT, text: texto }); } catch (e) { console.log(e.message); }
}

async function publicarPlan(plan) {
  return plan.imagenes.length === 1
    ? publicar(plan.imagenes[0], plan.caption)
    : publicarCarrusel(plan.imagenes, plan.caption);
}

async function enlace(id) {
  try { return (await graph(id, { fields: "permalink" }, "GET")).permalink || ""; } catch { return ""; }
}

// ---------- Mantener vivo el token (dura 60 días; cada uso lo renueva) ----------

async function renovarToken() {
  try {
    const r = await fetch(`https://graph.instagram.com/refresh_access_token?grant_type=ig_refresh_token&access_token=${process.env.IG_TOKEN}`);
    const d = await r.json();
    if (d.expires_in) console.log(`Token renovado: vence en ${Math.round(d.expires_in / 86400)} días.`);
    else console.log("No se pudo renovar el token:", JSON.stringify(d.error || d));
  } catch (e) {
    console.log("No se pudo renovar el token:", e.message);
  }
}


// ---------- Buffer (plan B si Meta bloquea la API directa) ----------

const BUFFER_TOKEN = process.env.BUFFER_TOKEN;
const hayBuffer = Boolean(BUFFER_TOKEN);

async function buffer(query, variables = {}) {
  const r = await fetch("https://api.buffer.com", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${BUFFER_TOKEN}` },
    body: JSON.stringify({ query, variables }),
  });
  const d = await r.json().catch(() => ({}));
  if (d.errors?.length) throw new Error("Buffer: " + d.errors.map((e) => e.message).join("; "));
  if (!r.ok) throw new Error(`Buffer HTTP ${r.status}`);
  return d.data;
}

async function canalInstagramBuffer() {
  if (process.env.BUFFER_CHANNEL_ID) return process.env.BUFFER_CHANNEL_ID;
  const { account } = await buffer(`query { account { organizations { id name } } }`);
  const vistos = [];
  for (const org of account.organizations) {
    const { channels } = await buffer(
      `query($org: OrganizationId!) { channels(input: { organizationId: $org }) { id name service } }`,
      { org: org.id });
    console.log(`Buffer org "${org.name}": canales ${JSON.stringify(channels.map((c) => [c.name, c.service]))}`);
    vistos.push(...channels.map((c) => `${c.name} (${c.service})`));
    const ig = channels.find((c) => /instagram/i.test(c.service));
    if (ig) { console.log(`Buffer: canal Instagram "${ig.name}" (${ig.id})`); return ig.id; }
  }
  throw new Error(`Buffer: no encontré un canal de Instagram conectado (organizaciones: ${account.organizations.length}; canales: ${vistos.join(", ") || "ninguno"})`);
}

async function publicarPorBuffer(plan) {
  const channelId = await canalInstagramBuffer();
  const assets = plan.imagenes.map((url) => ({ image: { url } }));
  const intentos = [
    { mode: "shareNow", metadata: { instagram: { type: "post", shouldShareToFeed: true } } },
    { mode: "shareNow" },
    { mode: "customScheduled", dueAt: new Date(Date.now() + 2 * 60000).toISOString() },
  ];
  let ultimo;
  for (const extra of intentos) {
    const input = { text: plan.caption, channelId, schedulingType: "automatic", assets, ...extra };
    try {
      const d = await buffer(
        `mutation($input: CreatePostInput!) { createPost(input: $input) {
           ... on PostActionSuccess { post { id dueAt } }
           ... on MutationError { message } } }`,
        { input });
      const res = d.createPost;
      if (res?.post) { console.log("Buffer OK:", JSON.stringify(res.post), "modo", extra.mode); return res.post.id; }
      ultimo = new Error("Buffer: " + (res?.message || "respuesta inesperada"));
      console.log("Respuesta Buffer:", JSON.stringify(d));
    } catch (e) { ultimo = e; }
    console.log("Intento Buffer falló:", ultimo.message);
  }
  throw ultimo;
}

// ---------- Programa principal ----------
// ACCION:
//   "auto"         -> (lo que corre cada 15 min) decide solo si toca vista previa o publicar
//   "prueba"       -> muestra qué publicaría, sin publicar
//   "vista_previa" -> manda la vista previa a Telegram ahora
//   "publicar"     -> publica ahora

const HORARIOS = {
  educativo: { previa: "10:52", publica: "11:52" },
  reloj: { previa: "17:52", publica: "18:52" },
};
const ESPERA_MIN = 30;   // minutos mínimos entre la vista previa y la publicación
const ULTIMA_HORA = "23:00"; // después de esta hora no publica (lo deja para mañana)
const ESTADO = "estado.json";

const ACCION = DRY_RUN ? "prueba" : process.env.ACCION || "auto";
console.log(`Acción: ${ACCION} · Telegram: ${hayTelegram ? "sí" : "no"}`);

// Fecha y hora de Buenos Aires
const ahoraBA = () => {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Argentina/Buenos_Aires", year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  }).formatToParts(new Date()).map((x) => [x.type, x.value]));
  return { fecha: `${p.year}-${p.month}-${p.day}`, hora: `${p.hour}:${p.minute}` };
};

const mostrar = (plan) => {
  console.log(`\n===== ${plan.titulo} =====`);
  console.log(plan.imagenes.join("\n"));
  console.log("\n" + plan.caption + "\n");
};

async function chequearToken() {
  if (!process.env.IG_TOKEN) throw new Error("Falta el secret IG_TOKEN");
  try {
    const yo = await graph("me", { fields: "user_id,username" }, "GET");
    console.log(`Token OK: conectado como @${yo.username}`);
  } catch (e) {
    await avisar(`⚠️ No pude publicar en Instagram: el token no funciona (${e.message}). Hay que generar uno nuevo.`);
    throw e;
  }
}

async function tokenAnda() {
  if (!process.env.IG_TOKEN) return false;
  try { await graph("me", { fields: "user_id" }, "GET"); return true; }
  catch (e) { console.log("Token/API no disponible:", e.message); return false; }
}

// Cuando Instagram no deja publicar por API: manda todo listo para subir a mano
async function enviarParaPublicarAMano(plan) {
  if (!hayTelegram) return;
  await tg("sendMessage", {
    chat_id: TG_CHAT,
    text: `📤 PUBLICALO VOS — ${plan.titulo}\n\nInstagram no me deja publicar automático (Meta tiene bloqueada la cuenta de desarrollador). Abajo van las imágenes en orden y el texto para copiar y pegar.`,
  });
  if (plan.imagenes.length === 1) {
    await tg("sendPhoto", { chat_id: TG_CHAT, photo: plan.imagenes[0] });
  } else {
    await tg("sendMediaGroup", { chat_id: TG_CHAT, media: plan.imagenes.map((url) => ({ type: "photo", media: url })) });
  }
  await tg("sendMessage", { chat_id: TG_CHAT, text: plan.caption });
}

const armarPlan = async (tipo) => (tipo === "educativo" ? planEducativo() : await planReloj());

async function hacerVistaPrevia(tipo) {
  const plan = await armarPlan(tipo);
  if (!plan) {
    await avisar("📚 Se terminaron los educativos programados. Pedile a Claude que arme más.");
    return null;
  }
  mostrar(plan);
  if (process.env.IG_TOKEN && !hayBuffer && !(await tokenAnda())) {
    await enviarParaPublicarAMano(plan);
    marcarHecho(plan);
    return "manual";
  }
  const creado = Math.floor(Date.now() / 1000);
  let mensaje = null;
  if (hayTelegram) {
    mensaje = await enviarVistaPrevia(plan, HORARIOS[tipo].publica);
    console.log("📲 Vista previa enviada a Telegram.");
  }
  guardarJSON(`pendiente-${tipo}.json`, { ...plan, creado, mensaje });
  return creado;
}

// Devuelve "publicado" | "cancelado" | "nada"
async function hacerPublicacion(tipo) {
  const archivo = `pendiente-${tipo}.json`;
  let pendiente = leerJSON(archivo, null);
  if (pendiente && Date.now() / 1000 - pendiente.creado > 20 * 3600) pendiente = null;
  const plan = pendiente || (await armarPlan(tipo));
  if (!plan) return "nada";
  mostrar(plan);
  if (pendiente && (await fueCancelado(pendiente))) {
    marcarHecho(plan);
    guardarJSON(archivo, null);
    await avisar(`❌ Listo, NO publiqué: ${plan.titulo}. Mañana sale el siguiente.`);
    return "cancelado";
  }
  if (!(await tokenAnda())) {
    if (hayBuffer) {
      try {
        await publicarPorBuffer(plan);
        marcarHecho(plan);
        guardarJSON(archivo, null);
        await avisar(`✅ Publicado (vía Buffer): ${plan.titulo}`);
        return "publicado-buffer";
      } catch (e) {
        console.log("Buffer falló:", e.message);
        await avisar(`⚠️ Buffer no pudo publicar (${e.message}). Te lo mando para que lo subas vos.`);
      }
    }
    await enviarParaPublicarAMano(plan);
    marcarHecho(plan);
    guardarJSON(archivo, null);
    return "manual";
  }
  await renovarToken();
  let postId;
  try {
    postId = await publicarPlan(plan);
  } catch (e) {
    console.log("Falló la publicación:", e.message);
    await enviarParaPublicarAMano(plan);
    marcarHecho(plan);
    guardarJSON(archivo, null);
    return "manual";
  }
  marcarHecho(plan);
  guardarJSON(archivo, null);
  const link = await enlace(postId);
  console.log(`✅ Publicado en Instagram (id ${postId}) ${link}`);
  await avisar(`✅ Publicado: ${plan.titulo}\n${link}`);
  return "publicado";
}

if (ACCION === "auto") {
  const { fecha, hora } = ahoraBA();
  let estado = leerJSON(ESTADO, {});
  if (estado.fecha !== fecha) estado = { fecha };
  console.log(`Buenos Aires: ${fecha} ${hora}`);

  for (const tipo of ["educativo", "reloj"]) {
    const e = estado[tipo] || {};
    const h = HORARIOS[tipo];
    try {
      if (e.listo || hora >= ULTIMA_HORA) continue;
      if (!e.previa && hora >= h.previa) {
        const r = await hacerVistaPrevia(tipo);
        if (r === "manual") { e.previa = Math.floor(Date.now() / 1000); e.resultado = "manual"; e.listo = true; }
        else { e.previa = r; if (!r) e.listo = true; } // sin contenido -> listo
      } else if (e.previa && hora >= h.publica && Date.now() / 1000 - e.previa >= ESPERA_MIN * 60) {
        e.resultado = await hacerPublicacion(tipo);
        e.listo = true;
      } else {
        console.log(`${tipo}: todavía no toca (previa ${h.previa}, publica ${h.publica}).`);
      }
    } catch (err) {
      console.log(`⚠️ ${tipo}: ${detalle(err)}`);
      appendFileSync("ultimo-error.txt", `${new Date().toISOString()} auto ${tipo}: ${detalle(err)}\n`);
      e.errores = (e.errores || 0) + 1;
      if (e.errores >= 3) {
        e.listo = true;
        await avisar(`⚠️ No pude publicar el ${tipo} de hoy después de 3 intentos: ${err.message}`);
      }
    }
    estado[tipo] = e;
    guardarJSON(ESTADO, estado);
  }
} else {
  try {
    const tipo = process.env.TIPO === "educativo" ? "educativo" : "reloj";
    if (ACCION === "muestra_reloj") {
      process.env.CARPETA_RELOJ = "contenido/muestras-reloj";
      const plan = await planReloj();
      mostrar(plan);
      await avisar(`🧪 Muestra de reloj generada: ${plan.titulo}`);
    } else if (ACCION === "probar_buffer") {
      await canalInstagramBuffer();
      await avisar("🔌 Buffer conectado OK con Instagram.");
    } else if (ACCION === "prueba") {
      const plan = await armarPlan(tipo);
      if (plan) mostrar(plan);
      console.log("MODO PRUEBA: no se publicó nada.");
    } else if (ACCION === "vista_previa") {
      await hacerVistaPrevia(tipo);
    } else {
      await hacerPublicacion(tipo);
    }

  } catch (err) {
    console.log("ERROR:", detalle(err));
    appendFileSync("ultimo-error.txt", `${new Date().toISOString()} ${ACCION}: ${detalle(err)}\n`);
    await avisar(`⚠️ Falló "${ACCION}": ${err.message}`);
  }
}

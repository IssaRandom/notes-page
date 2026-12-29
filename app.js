// The phone's side of the letterbox. It holds no orders: they arrive scrambled and are unscrambled here.
// Words from suppliers are only ever shown as text, never as page code.
"use strict";
const API = "https://api.github.com", STATE = "from-pc/state.bin", BARCODES = "from-pc/barcodes.bin";
const main = document.getElementById("main"), line = document.getElementById("line");
const bytes = t => Uint8Array.from(atob(t.replace(/-/g, "+").replace(/_/g, "/")), c => c.charCodeAt(0));
const text64 = b => { let s = ""; for (const x of b) s += String.fromCharCode(x); return btoa(s); };
const load = (k, other) => { try { return JSON.parse(localStorage.getItem(k)) ?? other; } catch { return other; } };
const keep = (k, v) => localStorage.setItem(k, JSON.stringify(v));

let cfg = load("cfg", null), outbox = load("outbox", []), state = null, keys = {}, trouble = "", talking = false;
let drafts = {}, choices = {}, answers = {}, last = 0, drawn = "", timer = 0, askPrint = null;
let barcodes = null, fetching = false, look = { q: "", stall: "" }, fresh = null, copies = {}, pressed = {};  // the barcode list is kept in memory only

// ---- Scrambling ----
async function makeKeys() {
  const raw = await crypto.subtle.importKey("raw", bytes(cfg.k), "HKDF", false, ["deriveKey"]);
  for (const way of ["from-pc", "to-pc"])
    keys[way] = await crypto.subtle.deriveKey({ name: "HKDF", hash: "SHA-256", salt: new TextEncoder().encode("labels-letterbox-1"), info: new TextEncoder().encode(way) },
      raw, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
}
const lock = path => ({ name: "AES-GCM", additionalData: new TextEncoder().encode(path) });
async function seal(path, value) {
  let t = new TextEncoder().encode(JSON.stringify(value));
  const full = new Uint8Array(Math.ceil(t.length / 1024) * 1024).fill(32);  // hides the exact length
  full.set(t);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = new Uint8Array(await crypto.subtle.encrypt({ ...lock(path), iv }, keys["to-pc"], full));
  const out = new Uint8Array(12 + data.length);
  out.set(iv); out.set(data, 12);
  return out;
}
async function unseal(path, b) {
  return JSON.parse(new TextDecoder().decode(await crypto.subtle.decrypt({ ...lock(path), iv: b.slice(0, 12) }, keys["from-pc"], b.slice(12))));
}

// ---- GitHub ----
class Trouble extends Error {}
async function ask(how, path, body, accept) {
  let r;
  try {
    r = await fetch(`${API}/repos/${cfg.r}/contents/${path}`, { method: how, cache: how === "GET" ? "no-cache" : "no-store", credentials: "omit", signal: AbortSignal.timeout(20000),
      headers: { Authorization: `Bearer ${cfg.t}`, Accept: accept || "application/vnd.github+json" }, body: body && JSON.stringify(body) });
  } catch { throw new Trouble("No internet just now. This will carry on by itself when the signal is back."); }
  if (r.status === 401) throw new Trouble("This phone’s key has stopped working. It needs a new code from the label computer.");
  if (r.status === 403 || r.status === 429) throw new Trouble("Too busy just now. It will try again by itself.");
  return r;
}

async function post(m) {
  for (let n = 0; n < 5; n++) {
    const r = await ask("PUT", `to-pc/${m.id}.bin`, { message: "x", content: m.body });
    if (r.ok) { m.sha = (await r.json()).content.sha; m.sent = true; m.at = Date.now(); return; }
    if (r.status === 422) { m.sent = true; return; }  // it did arrive the first time
    if (r.status !== 409) break;
    await new Promise(f => setTimeout(f, 700 * (n + 1)));  // the label computer wrote at the same moment
  }
  throw new Trouble("That did not go through yet. It will try again by itself.");
}

// The portal's past barcodes: fetched when she opens the search, and again only when the label computer has a newer list.
async function fetchBarcodes() {
  const want = state?.barcodes?.stamp;
  if (!want || fetching || barcodes?.stamp === want) return;
  fetching = true;
  try {
    const r = await ask("GET", BARCODES, null, "application/vnd.github.raw+json");
    if (r.ok) barcodes = await unseal(BARCODES, new Uint8Array(await r.arrayBuffer()));
  } catch (e) { if (!(e instanceof Trouble)) console.error(e); }  // talk() shows signal trouble, and drawing tries again
  fetching = false;
  if (barcodes) draw(true);
}
// Every barcode she can search: [code, stall, name, pence], the app's newest first.
const allBarcodes = () => [...(state.barcodes?.made || []), ...(barcodes?.rows || [])];

async function talk() {
  if (talking || !cfg) return;
  talking = true;
  clearTimeout(timer);
  try {
    for (const m of [...outbox]) if (!m.sent) { await post(m); keep("outbox", outbox); draw(); }
    const r = await ask("GET", STATE, null, "application/vnd.github.raw+json");
    if (r.status === 404) throw new Trouble("The label computer has not sent anything yet. Check it is on.");
    if (!r.ok) throw new Trouble("Could not fetch the orders. It will try again by itself.");
    const data = new Uint8Array(await r.arrayBuffer());
    let s;
    try { s = await unseal(STATE, data); } catch { throw new Trouble("This phone’s code is out of date. It needs a new code from the label computer."); }
    if (s.seq >= load("seq", 0)) {  // never go back to an older picture
      keep("seq", s.seq);
      state = s;
      for (const m of outbox) {
        const a = s.replies[m.id];
        if (a && m.about) answers[m.about] = a;
      }
      outbox = outbox.filter(m => !(m.id in s.replies) && !(m.kind === "hello" && (m.id === s.hello || s.seq > m.at)));  // any later picture means it is on
      keep("outbox", outbox);
    }
    trouble = "";
  } catch (e) {
    trouble = e instanceof Trouble ? e.message : "Something went wrong. It will try again by itself.";
    if (!(e instanceof Trouble)) console.error(e);
  }
  talking = false;
  last = Date.now();
  draw();
  if (!document.hidden) timer = setTimeout(talk, trouble ? 10000 : outbox.length || state?.busy ? 3000 : 15000);
}

async function send(kind, about, more) {
  const id = [...crypto.getRandomValues(new Uint8Array(16))].map(b => b.toString(16).padStart(2, "0")).join("");
  const at = Date.now();
  delete answers[about];
  pressed[about] = id;
  const body = text64(await seal(`to-pc/${id}.bin`, { id, kind, at, ...more }));
  outbox.push({ id, kind, about, at, body, sent: false, words: more?.labels ? `${plural(+more.labels, "label")}${more.rrp ? ` at £${more.rrp.replace("£", "").trim()}` : ""}` : "" });
  keep("outbox", outbox);  // kept even if the page closes; a repeat of the same press is only done once
  draw();
  talk();
}

const hello = () => { if (!outbox.some(m => m.kind === "hello")) send("hello", ""); else talk(); };

async function cancel(m) {
  if (m.sent) {
    try {
      const sha = m.sha || (await (await ask("GET", `to-pc/${m.id}.bin`)).json()).sha;
      const r = await ask("DELETE", `to-pc/${m.id}.bin`, { message: "x", sha });
      if (!r.ok) { answers[m.about] = { ok: false, text: "Too late to cancel. The label computer already has it." }; return talk(); }
    } catch (e) { trouble = e.message; return draw(); }
  }
  outbox = outbox.filter(x => x.id !== m.id);
  keep("outbox", outbox);
  answers[m.about] = { ok: true, text: "Cancelled." };
  draw();
}

// ---- Drawing ----
function el(tag, props, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v === null || v === undefined || v === false) continue;
    if (k.startsWith("on")) e.addEventListener(k.slice(2), v);
    else e.setAttribute(k, v === true ? "" : v);
  }
  e.append(...kids.flat().filter(k => k !== null && k !== undefined && k !== false));
  return e;
}
const money = p => (p / 100).toFixed(2);
const plural = (n, w) => `${n} ${w}${n === 1 ? "" : "s"}`;
const waitingFor = about => outbox.find(m => m.about === about);
const slow = m => m.sent && Date.now() - m.at > 45000;
const go = where => { location.hash = where; };

function waiting(m) {
  return el("div", { class: "notice" }, el("p", { role: "status" }, !m.sent ? "Sending…" : slow(m)
    ? "The label computer has not answered. It may be off. Your request is waiting for it, so there is no need to press again." : "Sent. Waiting for the label computer…"), m.words && el("p", {}, `You asked for ${m.words}.`),
    slow(m) && el("button", { class: "small", onclick: () => cancel(m) }, "Cancel this request"));
}
const answer = about => answers[about]?.text && el("p", { class: answers[about].ok ? "notice" : "ask bad", role: "status" }, answers[about].text);

function status() {
  const h = outbox.find(m => m.kind === "hello");
  const words = trouble || (h && slow(h) ? "The label computer is not answering. It may be off. These orders may be out of date." : !state ? "Fetching your orders…"
    : state.printer ? state.printer : "");
  line.textContent = words;
  line.hidden = !words;
}

function orders() {
  const card = o => el("li", { class: "card" },
    el("a", { class: "cardlink", href: `#order/${o.id}` }, el("h3", {}, o.supplier),
      o.delivered ? el("p", { class: "when" }, `Delivered ${o.deliveredOn}`) : o.due ? el("p", { class: "when" + (o.late ? " late" : "") }, `${o.late ? "Was due" : "Due"} ${o.due}`) : el("p", { class: "when late" }, "Delivery date not known"),
      !o.delivered && (o.sent || o.invoiced) && el("p", { class: "quiet" }, o.sent ? `Sent ${o.sent}` : `Invoiced ${o.invoiced}`),
      o.was && !o.delivered && el("p", { class: "moved" }, `Date changed. It was ${o.was}.`),
      el("p", { class: "quiet" }, plural(o.items.filter(i => !i.skip).length, "product") + (o.no ? ` · Order ${o.no}` : ""))));
  const m = waitingFor("check"), mail = state.mail, open = state.orders.filter(o => !o.delivered), done = state.orders.filter(o => o.delivered);
  return [el("h1", {}, "Orders"),
    state.barcodes && el("div", { class: "again" }, el("button", { onclick: () => go("#find") }, "Find a barcode"), el("button", { onclick: () => { fresh = null; go("#new"); } }, "New label")),
    m ? waiting(m) : [answer("check"), el("button", { class: "main", onclick: () => send("check", "check") }, "Check for new orders")],
    mail.on && el("p", { class: "quiet" }, `Email is checked every 30 minutes.${mail.checked ? ` Last checked ${mail.checked}.` : ""}`),
    mail.problem && el("p", { class: "ask" }, mail.problem),
    state.checks > 0 && el("p", { class: "ask" }, `${plural(state.checks, "thing")} to check. Some can only be answered on the label computer.`),
    !state.orders.length && !state.past?.length && el("p", { class: "empty" }, "No orders yet."),
    open.length > 0 && [el("h2", {}, "On the way"), el("ul", { class: "cards" }, open.map(card))],
    done.length > 0 && [el("h2", {}, "Delivered"), el("ul", { class: "cards" }, done.map(card))],
    state.past?.length > 0 && el("details", { open: pastOpen, ontoggle: e => { pastOpen = e.target.open; } }, el("summary", {}, `Past orders (${state.past.length})`),
      el("ul", { class: "rows" }, state.past.map(o => el("li", {}, el("a", { href: `#past/${o.id}` }, el("span", { class: "grow" }, el("strong", {}, o.supplier),
        el("span", { class: "quiet" }, [o.ordered, plural(o.items.length, "product"), o.no && `Order ${o.no}`, o.deliveredOn && `Delivered ${o.deliveredOn}`].filter(Boolean).join(" · ")))))))),
    state.version !== undefined && updates()];
}

// How the version number reads to her: 20261229191436 is when it was sent.
const sentAt = v => { const d = new Date(String(v).replace(/^(\d{4})(\d\d)(\d\d)(\d\d)(\d\d)(\d\d)$/, "$1-$2-$3T$4:$5:$6Z")); return String(v).length !== 14 || isNaN(d) ? "" : ` App version from ${d.toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" })}.`; };
function updates() {
  const m = waitingFor("update");
  return [el("h2", {}, "App updates"), el("p", { class: "quiet" }, `Updates arrive by themselves.${sentAt(state.version)}`),
    m ? waiting(m) : [answer("update"), el("button", { class: "second", onclick: () => send("update", "update") }, "Check for updates now")]];
}

let pastOpen = false;
function past(o) {
  const about = `order${o.id}`, m = waitingFor(about);
  return [el("a", { class: "back", href: "#" }, "‹ All orders"), el("h1", {}, o.supplier),
    el("p", { class: "when" }, o.deliveredOn ? `Delivered ${o.deliveredOn}` : "Older order. Delivery date not known."),
    el("p", { class: "quiet" }, [o.no && `Order ${o.no}`, o.ordered && `Ordered ${o.ordered}`].filter(Boolean).join(" · ")),
    el("h2", {}, "Products"),
    el("ul", { class: "plain" }, o.items.map(([name, qty, cost]) => el("li", {}, name, " ", el("span", { class: "quiet" }, [qty ? `${qty} ordered` : "Quantity not clear", cost && `cost £${cost}`].filter(Boolean).join(" · "))))),
    m ? waiting(m) : [answer(about), el("p", {}, el("button", { class: "second", onclick: () => send("delivered", about, { order: o.id, yes: false }) }, "This has not been delivered"))]];
}

const stallMenu = (id, now, pick) => el("select", { id, onchange: e => pick(e.target.value) }, !now && el("option", { value: "" }, "Choose a stall"),
  Object.entries(state.stalls).map(([k, v]) => el("option", { value: k, selected: k === now }, `${k} ${v}`)));

function stallBox(o, about) {
  const here = [...new Set(o.items.filter(i => !i.skip).map(i => i.stall))].sort(), one = here.length === 1 ? here[0] : "";
  const c = choices[o.id] ??= { stall: "", always: false }, now = c.stall || one;
  return [el("h2", {}, "Stall"), el("p", {}, one ? `This order is for stall ${one} ${state.stalls[one]}.` : `This order is for more than one stall: ${here.join(", ")}.`),
    el("details", { open: c.open, ontoggle: e => { c.open = e.target.open; } }, el("summary", {}, "Change the stall for the whole order"), el("div", { class: "stack" },
      el("label", {}, "Which stall is this order for?", stallMenu("orderstall", now, v => { c.stall = v; draw(true); })),
      o.supplier !== "Supplier not known" && el("label", { class: "pick" }, el("input", { type: "checkbox", checked: c.always, onchange: e => { c.always = e.target.checked; } }), `Use it for everything from ${o.supplier} from now on`),
      el("button", { class: "second", disabled: !now, onclick: () => { delete choices[o.id]; send("stall", about, { order: o.id, stall: now, always: c.always }); } }, "Use for every product here")),
      el("p", { class: "hint" }, "To change one product, open it below."))];
}

// ---- Labels without an order: find an old barcode, or make a new label ----
const OWN = { id: "own", own: true, supplier: "New label" };
const everyItem = () => [...state.orders.flatMap(o => o.items.map(i => [i, o])), ...(state.own || []).map(i => [i, OWN])];

function progress(about) {  // what became of the last press here
  const hit = pressed[about] && everyItem().find(([i]) => i.job?.by === pressed[about]), i = hit?.[0];
  return [answer(about), i && !answers[about]?.text && el("div", { class: i.job.stopped ? "ask" : "notice" }, el("p", { role: "status" }, i.job.text),
    !i.job.busy && el("p", {}, el("a", { href: `#item/${i.id}` }, i.job.stopped ? "Open it to try again" : "Open this label")))];
}
const plain = t => t.toLowerCase().replace(/[’']/g, "").replace(/[^a-z0-9]+/g, " ").trim();
const price = p => `£${money(p)}`;

function find() {
  fetchBarcodes();
  const b = state.barcodes || {}, all = allBarcodes(), q = plain(look.q), digits = look.q.replace(/[\s-]/g, ""), m = waitingFor("read");
  const hits = !q ? [] : all.filter(([code, stall, name]) => (!look.stall || stall === look.stall) && (/^\d{4,}$/.test(digits) && code.includes(digits) || q.split(" ").every(w => plain(name).includes(w))));
  const wait = b.stamp && barcodes?.stamp !== b.stamp;
  return [el("a", { class: "back", href: "#" }, "‹ All orders"), el("h1", {}, "Find a barcode"),
    el("div", { class: "stack" }, el("label", {}, "Name or barcode number", el("input", { id: "q", type: "search", autocomplete: "off", value: look.q, oninput: e => { look.q = e.target.value; draw(true); } })),
      el("label", {}, "Stall", el("select", { id: "qstall", onchange: e => { look.stall = e.target.value; draw(true); } }, el("option", { value: "" }, "All stalls"),
        Object.entries(state.stalls).map(([k, v]) => el("option", { value: k, selected: k === look.stall }, `${k} ${v}`))))),
    wait && el("p", { class: "quiet", role: "status" }, "Fetching the list of barcodes…"),
    q && !(wait && !hits.length) && el("p", { class: "quiet", role: "status" }, !hits.length ? "Nothing found. Try fewer words, or part of a word." : hits.length > 50 ? `${hits.length.toLocaleString("en-GB")} found. Showing the first 50. Add a word to narrow it down.` : `${hits.length} found.`),
    hits.length > 0 && el("ul", { class: "rows" }, hits.slice(0, 50).map(([code, stall, name, p]) => el("li", {}, el("a", { href: `#code/${code}` }, el("span", { class: "grow" }, el("strong", {}, name),
      el("span", { class: "quiet" }, `Stall ${stall} · ${code}`)), el("span", { class: "tag" }, price(p)))))),
    q && !hits.length && !wait && el("p", {}, el("button", { class: "second", onclick: () => { fresh = { name: look.q.trim().slice(0, 75), rrp: "", stall: look.stall || state.stall, labels: "", bad: "" }; go("#new"); } }, "Make a new label instead")),
    el("p", { class: "hint" }, all.length ? `${all.length.toLocaleString("en-GB")} barcodes from the shop’s portal${b.read ? `, read ${b.read}` : ""}.` : wait ? "" : "The label computer has not read the portal’s barcodes yet."),
    b.problem && el("p", { class: "ask" }, b.problem),
    m ? waiting(m) : b.reading ? el("p", { class: "notice", role: "status" }, "Reading the portal now. This takes a minute or two.") : [answer("read"), el("button", { class: "second", onclick: () => send("read", "read") }, "Read the portal again now")]];
}

function oneCode(code) {
  fetchBarcodes();
  const hit = allBarcodes().find(r => r[0] === code), back = el("a", { class: "back", href: "#find" }, "‹ Back to search");
  if (!hit) return [back, el("h1", {}, "Barcode"), el("p", { class: "quiet", role: "status" }, state.barcodes?.stamp && barcodes?.stamp !== state.barcodes.stamp ? "Fetching the list of barcodes…" : "This barcode is not in the list any more.")];
  const [, stall, name, p] = hit, about = `code${code}`, m = waitingFor(about), n = () => /^[1-9]\d{0,2}$/.test((copies[code] || "").trim()) ? +copies[code] : 0;
  const busy = everyItem().some(([i]) => i.job?.busy && i.barcode === code);
  return [back, el("h1", {}, name), el("dl", { class: "facts" }, el("div", {}, el("dt", {}, "Price"), el("dd", {}, price(p))), el("div", {}, el("dt", {}, "Stall"), el("dd", {}, stall, el("small", {}, state.stalls[stall] || "")))),
    el("p", { class: "quiet" }, `Barcode ${code}`), m ? waiting(m) : progress(about),
    el("div", { class: "stack" }, el("label", {}, "Number of labels", el("input", { id: "n", inputmode: "numeric", autocomplete: "off", value: copies[code] || "", oninput: e => { copies[code] = e.target.value; } })),
      copies.bad === code && el("p", { class: "ask bad", role: "alert" }, "Type the number of labels, like 6"),
      el("button", { class: "main", disabled: !!m || busy, onclick: () => {
        copies.bad = n() ? "" : code;
        if (!n()) return draw(true);
        if (n() <= 50 || confirm(`Print ${n()} labels?`)) send("reprint", about, { code, labels: String(n()) });
      } }, "Print labels"),
      el("p", { class: "hint" }, "Prints with this same barcode. No new one is made."),
      el("button", { class: "second", onclick: () => { fresh = { name: name.slice(0, 75), rrp: money(p), stall, labels: "", bad: "" }; go("#new"); } }, "Change the price, name or stall"))];
}

function newLabel() {
  fetchBarcodes();
  const d = fresh ??= { name: "", rrp: "", stall: state.stall, labels: "", bad: "" }, m = waitingFor("new");
  const box = (k, label, mode, more) => el("label", {}, label, el("input", { id: `new${k}`, inputmode: mode, value: d[k], autocomplete: "off", oninput: e => { d[k] = e.target.value; }, ...more }));
  const make = () => {
    const rrp = d.rrp.replace("£", "").trim(), n = /^[1-9]\d{0,2}$/.test(d.labels.trim()) ? +d.labels : 0;
    d.bad = !d.name.trim() ? "Type a name for the label" : !/^\d{1,5}(\.\d{1,2})?$/.test(rrp) || !parseFloat(rrp) ? "Type the price like 4.99" : !n ? "Type the number of labels, like 6" : "";
    if (d.bad) return draw(true);
    if (n > 50 && !confirm(`Print ${n} labels?`)) return;
    const { name, stall } = d;
    fresh = { name: "", rrp: "", stall, labels: "", bad: "" };  // ready for the next one
    send("new", "new", { name: name.trim(), rrp, stall, labels: String(n) });
  };
  return [el("a", { class: "back", href: "#" }, "‹ All orders"), el("h1", {}, "New label"), m ? waiting(m) : progress("new"),
    el("div", { class: "stack" }, box("name", "Name on the label", "text", { maxlength: 75 }), el("p", { class: "hint" }, "Short and clear. This is what the till shows. Your stall number is added for you."),
      box("rrp", "Selling price (£)", "decimal"), el("label", {}, "Which stall is it for?", stallMenu("newstall", d.stall, v => { d.stall = v; })), box("labels", "Number of labels", "numeric"),
      d.bad && el("p", { class: "ask bad", role: "alert" }, d.bad),
      !state.auto && el("p", { class: "ask" }, "Making barcodes is not switched on yet."),
      el("button", { class: "main", disabled: !!m || !state.auto, onclick: make }, "Get barcode and print labels"),
      el("p", { class: "hint" }, "If the portal already has this name, price and stall, that barcode is used again.")),
    state.own?.length > 0 && [el("h2", {}, "Made before"), el("ul", { class: "rows" }, state.own.map(i => { const [c, t] = tag(i); return el("li", {}, el("a", { href: `#item/${i.id}` }, el("span", { class: "grow" }, el("strong", {}, i.label),
      el("span", { class: "quiet" }, `${i.rrp !== null ? `${price(i.rrp)} · ` : ""}Stall ${i.stall}`)), el("span", { class: `tag ${c}` }, t))); }))]];
}

const tag = i => i.notes.length ? ["warn", "Check"] : i.job?.busy ? ["", "Working"] : i.job?.stopped ? ["warn", "Stopped"] : i.printed ? ["ok", "Printed"] : i.rrp === null ? ["", "Needs price"] : i.barcode ? ["ok", "Ready"] : ["", "Needs barcode"];

function order(o) {
  const about = `order${o.id}`, m = waitingFor(about);
  return [el("a", { class: "back", href: "#" }, "‹ All orders"), el("h1", {}, o.supplier),
    el("p", { class: "when" }, o.due ? `Expected ${o.due}` : "Delivery date not known"), o.no && el("p", { class: "quiet" }, `Order ${o.no}`),
    m ? waiting(m) : [answer(about), el("div", { class: "switch", role: "group", "aria-label": "Has this order been delivered?" },
      [[false, "Not delivered"], [true, "Delivered"]].map(([yes, t]) => el("button", { "aria-pressed": String(o.delivered === yes), onclick: () => o.delivered !== yes && send("delivered", about, { order: o.id, yes }) }, t))),
      o.askVat && el("div", { class: "ask" }, el("p", {}, "Do the costs in this order include VAT?"), el("div", { class: "again" },
        el("button", { onclick: () => send("vat", about, { order: o.id, vat: "inc" }) }, "Yes, included"), el("button", { onclick: () => send("vat", about, { order: o.id, vat: "ex" }) }, "No, VAT is extra")))],
    o.notes.map(n => el("p", { class: "ask" }, n)),
    state.stalls && o.items.some(i => !i.skip) && !m && stallBox(o, about),
    el("h2", {}, "Products"),
    el("ul", { class: "rows" }, o.items.filter(i => !i.skip).map(i => { const [c, t] = tag(i); return el("li", {}, el("a", { href: `#item/${i.id}` }, el("span", { class: "grow" }, el("strong", {}, i.name),
      el("span", { class: "quiet" }, (i.qty ? `${i.qty} ordered` : "Quantity not clear") + (i.rrp !== null ? ` · £${money(i.rrp)}` : "") + (i.why?.[1] ? " · Check the stall" : i.stall ? ` · Stall ${i.stall}` : ""))), el("span", { class: `tag ${c}` }, t))); })),
    o.items.some(i => i.skip) && [el("h2", {}, "Not for the stall"), el("ul", { class: "rows" }, o.items.filter(i => i.skip).map(i => el("li", {}, el("a", { href: `#item/${i.id}` }, el("span", { class: "grow quiet" }, i.name)))))]];
}

function item(i, o) {
  const about = `item${i.id}`, m = waitingFor(about), busy = m || i.job?.busy;
  if (i.skip) return [el("a", { class: "back", href: `#order/${o.id}` }, `‹ ${o.supplier}`), el("h1", {}, i.name), m ? waiting(m) : [answer(about),
    el("p", {}, "This is marked as not for the stall."), el("button", { class: "second", onclick: () => send("skip", about, { item: i.id, yes: false }) }, "Put it back")]];
  const d = drafts[i.id]?.v === i.v ? drafts[i.id] : drafts[i.id] = { v: i.v, rrp: i.rrp !== null ? money(i.rrp) : "", name: i.label, labels: String(i.labels ?? ""), stall: i.stall, bad: "" };
  const box = (k, label, mode, more) => el("label", {}, label, el("input", { id: k, inputmode: mode, value: d[k], autocomplete: "off", oninput: e => { d[k] = e.target.value; }, ...more }));
  const count = () => /^[1-9]\d{0,2}$/.test(d.labels.trim()) ? +d.labels : 0;
  const check = () => {
    d.bad = !/^£?\s*\d{1,5}(\.\d{1,2})?$/.test(d.rrp.trim()) || !parseFloat(d.rrp.replace("£", "")) ? "Type the price like 4.99" : !count() ? "Type the number of labels, like 6" : !d.name.trim() ? "Type a name for the label" : "";
    if (d.bad) draw(true);
    return !d.bad;
  };
  const labels = () => { if (check() && (count() <= 50 || confirm(`Print ${count()} labels?`))) send("labels", about, { item: i.id, v: i.v, rrp: d.rrp.trim(), name: d.name.trim(), stall: d.stall, labels: d.labels.trim() }); };
  const same = i.rrp !== null && i.barcode && i.printed;
  return [el("a", { class: "back", href: o.own ? "#new" : `#order/${o.id}` }, `‹ ${o.supplier}`), el("h1", {}, i.name),
    i.notes.map(n => el("p", { class: "ask" }, n)),
    !o.own && el("dl", { class: "facts" }, el("div", {}, el("dt", {}, "Ordered"), el("dd", {}, String(i.qty ?? "Not clear"))),
      el("div", {}, el("dt", {}, "Cost each"), el("dd", {}, i.cost ? `£${i.cost}` : "Not clear", el("small", {}, { ex: "VAT not included", inc: "VAT included", unknown: "VAT not known" }[i.vat])))),
    m ? waiting(m) : i.job?.busy ? el("p", { class: "notice", role: "status" }, i.job.text) : [answer(about),
      i.job && !answers[about]?.text && i.job.text && el("div", { class: i.job.stopped ? "ask" : "notice" }, el("p", { role: "status" }, i.job.text),
        i.job.again && el("button", { onclick: () => send("again", about, { item: i.id, v: i.v, job: i.job.id }) }, "Try again"))],
    el("div", { class: "stack" },
      el("div", {}, box("rrp", "Selling price (£)", "decimal"),
        i.suggested ? el("p", { class: "hint" }, "Suggested ", el("button", { class: "small", onclick: () => { d.rrp = money(i.suggested); draw(true); } }, `Use £${money(i.suggested)}`)) : null),
      box("name", "Name on the label", "text", { maxlength: 80 }), el("p", { class: "hint" }, `Short and clear. This is what the till shows. Stall number ${d.stall || state.stall} is added for you.`),
      state.stalls && i.why?.[0] && el("p", { class: i.why[1] ? "ask" : "hint" }, i.why[0]),
      state.stalls && el("div", {}, el("label", {}, "Which stall is it for?", stallMenu("stall", d.stall, v => { d.stall = v; draw(true); })),
        el("p", { class: "hint" }, i.barcode ? `Another stall needs a new barcode. Labels already on products stay with stall ${i.stall}.` : "Remembered for the next time you order this.")),
      box("labels", "Number of labels", "numeric"),
      d.bad && el("p", { class: "ask bad", role: "alert" }, d.bad),
      !state.auto && el("p", { class: "ask" }, "Making barcodes is not switched on yet."),
      el("button", { id: "go", class: same ? "second" : "main", disabled: busy || !state.auto, onclick: labels }, same ? "Change and print new labels" : "Get barcode and print labels"),
      i.barcode && el("p", { class: "quiet" }, `Barcode ${i.barcode}`),
      same && el("p", { class: "quiet" }, `Last printed ${i.printed.at}, ${plural(i.printed.copies, "label")}.`),
      same && (askPrint === i.id ? el("div", {}, el("p", {}, `Print ${plural(count(), "more label")} with the same price and barcode?`), el("div", { class: "again" },
        el("button", { disabled: busy || !count(), onclick: () => { askPrint = null; send("print", about, { item: i.id, v: i.v, labels: d.labels.trim() }); } }, "Yes, print"), el("button", { onclick: () => { askPrint = null; draw(true); } }, "No")))
        : el("button", { class: "second", disabled: busy, onclick: () => { askPrint = i.id; draw(true); } }, "Print more of the same"))),
    !o.own && i.skip === false && [el("h2", {}, "Not something to sell?"), el("button", { class: "second", disabled: busy, onclick: () => send("skip", about, { item: i.id, yes: true }) }, "Not for the stall")]];
}

function draw(now) {
  if (!cfg) return setup();
  status();
  if (!state) return main.replaceChildren();
  const [kind, id] = location.hash.slice(1).split("/");
  const hit = kind === "item" && everyItem().find(([i]) => i.id === +id), o = kind === "order" && state.orders.find(o => o.id === +id), old = kind === "past" && state.past?.find(o => o.id === +id);
  const what = JSON.stringify([kind, id, state, answers, barcodes?.stamp, outbox.map(m => [m.id, m.sent, slow(m)])]);
  if (!now && what === drawn) return;
  const f = document.activeElement, at = f?.tagName === "INPUT" ? [f.id, f.selectionStart, f.selectionEnd] : null;
  drawn = what;
  main.replaceChildren(...[hit ? item(...hit) : o ? order(o) : old ? past(old) : !state.barcodes ? orders() : kind === "find" ? find() : kind === "code" ? oneCode(id) : kind === "new" ? newLabel() : orders()].flat(9).filter(Boolean));
  if (at && document.getElementById(at[0])) { const b = document.getElementById(at[0]); b.focus(); try { b.setSelectionRange(at[1], at[2]); } catch {} }  // keep typing where she was
}

// ---- Setting up ----
function readCode(t) {
  try {
    const c = JSON.parse(new TextDecoder().decode(bytes(t.trim().split("#").pop())));
    return /^[\w.-]+\/[\w.-]+$/.test(c.r) && c.t && bytes(c.k).length === 32 ? c : null;
  } catch { return null; }
}
async function use(c) {
  cfg = c; state = barcodes = null; outbox = []; answers = {}; drawn = "";
  keep("cfg", c); keep("outbox", []); keep("seq", 0);
  navigator.storage?.persist?.();
  await start();
}
const standalone = navigator.standalone === true || matchMedia("(display-mode: standalone)").matches;
const iphone = /iPhone|iPad/.test(navigator.userAgent) || (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1);
let found = null, setupWords = "";

function setup() {
  line.hidden = true;
  if (found && iphone && !standalone) {  // the icon has its own memory, so the code is carried over by copy and paste
    const copied = el("p", { role: "status" });
    main.replaceChildren(el("h1", {}, "Three steps"),
      el("h2", {}, "1. Copy the code"), el("button", { class: "main", onclick: async () => { try { await navigator.clipboard.writeText(found.code); copied.textContent = "Copied."; } catch { copied.textContent = "That did not copy. Try once more."; } } }, "Copy the code"), copied,
      el("h2", {}, "2. Add the icon"), el("p", {}, "Press Safari’s Share button, then “Add to Home Screen”. If there is a choice called “Open as Web App”, leave it on."),
      el("h2", {}, "3. Open the new Labels icon"), el("p", {}, "Press “Paste the code” there. After that, always use the icon."));
    return;
  }
  const box = el("input", { id: "code", autocomplete: "off", "aria-label": "Code", type: "password" });
  const tryIt = t => { const c = readCode(t); if (c) use(c); else { setupWords = "That is not the code from the label computer. Please copy it again."; setup(); } };
  main.replaceChildren(el("h1", {}, "Connect this phone"), el("p", {}, "You need the code shown on the label computer: Settings, Phone, Show the phone code. Point the camera at it first."),
    el("button", { class: "main", onclick: async () => { let t; try { t = await navigator.clipboard.readText(); } catch { box.focus(); return; } tryIt(t); } }, "Paste the code"),
    el("p", { class: "ask", role: "alert", ...(setupWords ? {} : { hidden: true }) }, setupWords),
    el("details", {}, el("summary", {}, "Or paste it in this box"), box, el("button", { class: "second", onclick: () => tryIt(box.value) }, "Connect")));
}

async function start() {
  await makeKeys();
  draw();
  hello();
}

const code = location.hash.length > 60 ? location.hash.slice(1) : "";
if (code) {
  history.replaceState(null, "", location.pathname);  // the code does not stay in the address or history
  const c = readCode(code);
  if (c) found = { ...c, code };
}
addEventListener("hashchange", () => { if (location.hash.length > 60) return location.reload(); askPrint = null; draw(true); scrollTo(0, 0); });
document.addEventListener("visibilitychange", () => { if (!document.hidden && cfg) Date.now() - last > 120000 ? hello() : talk(); else clearTimeout(timer); });
addEventListener("online", talk);
setInterval(() => { if (cfg && !document.hidden) draw(); }, 5000);
if (found && !(iphone && !standalone)) use({ r: found.r, t: found.t, k: found.k });
else if (cfg && !found) start();
else { if (found) cfg = null; setup(); }

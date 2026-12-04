// spec-space inline editor — injected into every doc (not the shell).
// A small "Editar" toggle (fixed, top-right) opens a floating toolbar (top
// center) with five tools:
//   - Texto        → WYSIWYG via contenteditable (edits the doc's own text)
//   - Texto livre  → a text box laid over the content (<span data-ss-note>):
//                    any font (system or Google Fonts), any size, colour, bold
//   - Marca-texto  → wraps the selection in <mark data-ss-hl style=…>
//   - Caneta       → freehand strokes: <path class="ss-stroke"> inside an
//                    <svg class="ss-ink" data-ss-ink> pinned to a block
//   - Borracha     → removes whole strokes / text boxes (and, where none is
//                    hit, whole highlights)
// Annotations are plain HTML with inline styles, so the saved file renders
// them anywhere (static export, a browser without spec-space).
//
// SAVING. Ctrl+S writes the page back through POST /__save__. It does NOT
// dump the live DOM: a doc's own scripts mutate the page at runtime (a slide
// deck marks the current slide .active, fills a progress bar, wraps titles in
// animation spans…) and dumping the DOM would bake that state into the file.
// Instead, at edit start we fetch the file as it is on disk (parsed, scripts
// not run) and on save we copy into that pristine copy ONLY what the user
// touched: blocks edited by typing (seen through a MutationObserver drained in
// the `input` event — mutations a script makes are ignored) and the parents
// of annotations. Elements that already existed keep their attributes from
// disk, so runtime classes/styles never leak in. If that mapping fails, the
// user is asked before falling back to dumping the live page.
(function () {
  // The shell (sidebar + iframe) is not an editable doc.
  if (document.getElementById("docList")) return;
  var lib = window.docsLib;
  var me = lib.me();
  if (!/\.html?$/i.test(me)) return; // only edit real docs

  var NS = "http://www.w3.org/2000/svg";
  var HL = ["#fff2a8", "#c9f2c7", "#ffd3e6", "#cfe3ff"];
  var PEN = ["#1f2328", "#d1242f", "#1f6feb", "#1a7f37", "#e36209"];
  var WIDTHS = [2, 4, 8];
  var TOOLS = ["text", "note", "hl", "pen", "erase"];
  var KEYS = { t: "text", x: "note", h: "hl", p: "pen", e: "erase" };
  // blocks a stroke / text box can be pinned to
  var ANCH = "h1,h2,h3,h4,h5,h6,p,li,pre,blockquote,td,th,dt,dd,figcaption";
  // never touch our own UI, nor the change-highlight UI of changes.js
  var OURS = "[data-injected],.dih-ui";
  var ANNOT = "mark[data-ss-hl],svg.ss-ink,[data-ss-note]";

  // ── fonts for text boxes: system stacks + a Google Fonts selection; any
  //    other name can be typed (installed locally → used as is; otherwise we
  //    try Google Fonts). A box's font travels with the file as a <link
  //    data-ss-font> in <head> (only fonts some box uses).
  var SYSTEM = {
    "Sans do sistema": '-apple-system,"Segoe UI",Roboto,"Noto Sans",sans-serif',
    "Serif do sistema": 'Georgia,"Times New Roman","Liberation Serif",serif',
    "Mono do sistema": 'ui-monospace,SFMono-Regular,Menlo,"Liberation Mono",monospace'
  };
  var GROUPS = [
    ["Do sistema", Object.keys(SYSTEM), ""],
    ["Sem serifa", ["Inter", "Roboto", "Open Sans", "Lato", "Montserrat", "Poppins", "Nunito", "Raleway", "Work Sans", "Rubik", "Source Sans 3"], "sans-serif"],
    ["Com serifa", ["Merriweather", "Lora", "Playfair Display", "Libre Baskerville", "EB Garamond", "Crimson Text", "PT Serif"], "serif"],
    ["Monoespaçada", ["JetBrains Mono", "Fira Code", "Source Code Pro", "IBM Plex Mono", "Space Mono"], "monospace"],
    ["Manuscrita", ["Caveat", "Kalam", "Patrick Hand", "Indie Flower", "Shadows Into Light", "Gloria Hallelujah", "Dancing Script", "Permanent Marker", "Satisfy"], "cursive"],
    ["Destaque", ["Bebas Neue", "Oswald", "Anton", "Lobster", "Pacifico", "Righteous", "Abril Fatface"], "sans-serif"]
  ];
  var FALLBACK = {}, GOOGLE = {};
  GROUPS.forEach(function (g) { g[1].forEach(function (f) { if (!SYSTEM[f]) { FALLBACK[f] = g[2]; GOOGLE[f] = true; } }); });
  function fontStack(name) { return SYSTEM[name] || '"' + name.replace(/"/g, "") + '", ' + (FALLBACK[name] || "sans-serif"); }
  function gfUrl(names) {
    return "https://fonts.googleapis.com/css2?" + names.map(function (n) {
      return "family=" + encodeURIComponent(n).replace(/%20/g, "+") + ":wght@400;700";
    }).join("&") + "&display=swap";
  }
  function installed(name) { // compare text widths with/without the font
    var c = installed.c || (installed.c = document.createElement("canvas").getContext("2d"));
    var t = "mmmmmmmmmmlli1WQ@#", w = function (f) { c.font = "40px " + f; return c.measureText(t).width; };
    return ["monospace", "serif", "sans-serif"].some(function (g) { return w('"' + name + '",' + g) !== w(g); });
  }
  function needsLink(name) { return !SYSTEM[name] && (GOOGLE[name] || !installed(name)); }
  function ensureFont(name) { // live page: load it now (the saved file gets its own link at save time)
    if (!needsLink(name)) return;
    var safe = name.replace(/"/g, "");
    if (document.querySelector('link[data-ss-font="' + safe + '"]')) return;
    var l = document.createElement("link");
    l.rel = "stylesheet"; l.href = gfUrl([name]); l.setAttribute("data-ss-font", safe);
    (document.head || document.documentElement).appendChild(l);
  }

  var S = { editing: false, tool: "text", hl: HL[0], pen: PEN[1], w: 4, dirty: false,
            nf: "Sans do sistema", ns: 18, nc: PEN[1], nb: false };
  var justSaved = false;
  var undoStack = [], redoStack = [];

  // ── UI (everything we create carries data-injected so saving can strip it) ──
  var style = document.createElement("style");
  style.setAttribute("data-injected", "");
  style.textContent =
    ".dl-edit-toggle{position:fixed;top:12px;right:14px;z-index:1000;font:700 .8rem -apple-system,'Segoe UI',Roboto,sans-serif;" +
    "padding:6px 14px;border-radius:999px;border:1px solid #d9dee6;background:#fff;color:#5b6472;cursor:pointer;box-shadow:0 1px 3px rgba(0,0,0,.12)}" +
    ".dl-edit-toggle:hover{background:#f6f7f9}" +
    ".dl-edit-toggle[hidden]{display:none}" +
    // floating toolbar
    ".ss-bar{position:fixed;top:12px;left:50%;transform:translateX(-50%);z-index:2147483100;display:flex;align-items:center;gap:4px;" +
    "flex-wrap:wrap;justify-content:center;width:max-content;max-width:calc(100vw - 24px);" +
    "padding:6px 8px;background:#fff;border:1px solid #d9dee6;border-radius:14px;white-space:nowrap;" +
    "box-shadow:0 8px 28px rgba(15,23,42,.13),0 1px 3px rgba(15,23,42,.08);" +
    "font:600 13px/1 -apple-system,'Segoe UI',Roboto,sans-serif;color:#3d4450;user-select:none;-webkit-user-select:none;text-align:left}" +
    ".ss-bar[hidden],.ss-bar [hidden],.ss-fontpop[hidden]{display:none!important}" +
    ".ss-group{display:flex;align-items:center;gap:4px}" +
    ".ss-btn{width:34px;height:34px;display:grid;place-items:center;border:0;background:transparent;border-radius:9px;color:#3d4450;cursor:pointer;padding:0;margin:0}" +
    ".ss-btn:hover{background:#f0f2f5}" +
    ".ss-btn.on{background:#e3ecff;color:#1f6feb}" +
    ".ss-btn:disabled{opacity:.35;cursor:default;background:transparent}" +
    ".ss-btn svg{width:18px;height:18px;fill:none;stroke:currentColor;stroke-width:2;stroke-linecap:round;stroke-linejoin:round}" +
    ".ss-bold{font:800 15px Georgia,serif;color:#3d4450}" +
    ".ss-sep{width:1px;height:22px;background:#e3e7ee;margin:0 4px}" +
    ".ss-sw{width:22px;height:22px;border-radius:50%;border:2px solid #fff;box-shadow:0 0 0 1px #c9ced8;cursor:pointer;padding:0;margin:0 2px}" +
    ".ss-sw.on{box-shadow:0 0 0 2px #1f6feb}" +
    ".ss-w{width:30px;height:30px;display:grid;place-items:center;border:0;background:transparent;border-radius:8px;cursor:pointer;padding:0;margin:0}" +
    ".ss-w:hover{background:#f0f2f5}.ss-w.on{background:#e3ecff}" +
    ".ss-w i{display:block;border-radius:50%}" +
    ".ss-hint{color:#7a8392;font-weight:500;padding:0 8px}" +
    ".ss-save{height:34px;padding:0 14px;border-radius:9px;border:0;background:#1f6feb;color:#fff;font:inherit;cursor:pointer;position:relative;margin:0}" +
    ".ss-save:hover{background:#1a5fd0}" +
    ".ss-save.dirty::after{content:'';position:absolute;top:-3px;right:-3px;width:10px;height:10px;border-radius:50%;background:#cf222e;border:2px solid #fff}" +
    // text-box options: font button + free size field + font popup
    ".ss-fontbtn{height:30px;min-width:150px;max-width:190px;display:flex;align-items:center;justify-content:space-between;gap:6px;border:1px solid #d9dee6;border-radius:8px;padding:0 8px;margin:0;background:#fff;color:#1f2328;cursor:pointer;font-size:15px}" +
    ".ss-fontbtn span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}" +
    ".ss-fontbtn::after{content:'▾';font:12px sans-serif;color:#7a8392}" +
    ".ss-size{display:flex;align-items:center;height:30px;border:1px solid #d9dee6;border-radius:8px;background:#fff;padding:0 6px 0 2px;margin:0}" +
    ".ss-size input{width:52px;border:0;outline:none;font:600 13px -apple-system,'Segoe UI',Roboto,sans-serif;color:#1f2328;background:transparent;text-align:right;padding:0;margin:0}" +
    ".ss-size span{font:500 12px -apple-system,'Segoe UI',sans-serif;color:#7a8392}" +
    ".ss-size:focus-within{border-color:#1f6feb;box-shadow:0 0 0 2px #e3ecff}" +
    ".ss-fontpop{position:fixed;z-index:2147483101;width:300px;max-height:min(440px,70vh);display:flex;flex-direction:column;background:#fff;border:1px solid #d9dee6;border-radius:12px;box-shadow:0 12px 32px rgba(15,23,42,.16);overflow:hidden;text-align:left}" +
    ".ss-fontpop input{margin:8px;padding:8px 10px;border:1px solid #d9dee6;border-radius:8px;font:500 13px -apple-system,'Segoe UI',Roboto,sans-serif;outline:none;color:#1f2328;background:#fff}" +
    ".ss-fontpop input:focus{border-color:#1f6feb;box-shadow:0 0 0 2px #e3ecff}" +
    ".ss-fontlist{overflow-y:auto;padding:0 6px 8px}" +
    ".ss-fontlist h6{margin:10px 8px 4px;font:700 10.5px -apple-system,'Segoe UI',sans-serif;text-transform:uppercase;letter-spacing:.07em;color:#7a8392}" +
    ".ss-fontlist button{display:block;width:100%;text-align:left;border:0;background:transparent;padding:6px 10px;margin:0;border-radius:7px;font-size:18px;line-height:1.25;color:#1f2328;cursor:pointer;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}" +
    ".ss-fontlist button:hover,.ss-fontlist button.kb{background:#f0f2f5}" +
    ".ss-fontlist button.on{background:#e3ecff;color:#1f6feb}" +
    ".ss-fontlist .ss-custom{font:500 13px -apple-system,'Segoe UI',sans-serif;color:#1f6feb}" +
    ".ss-toast{position:fixed;left:50%;bottom:22px;transform:translateX(-50%) translateY(20px);opacity:0;transition:.2s;z-index:2147483100;" +
    "background:#1f2328;color:#fff;padding:10px 16px;border-radius:10px;font:500 14px -apple-system,'Segoe UI',Roboto,sans-serif;pointer-events:none}" +
    ".ss-toast.show{opacity:1;transform:translateX(-50%)}" +
    // text mode (the original editor's hover outlines)
    "body[contenteditable] :is(h1,h2,h3,h4,p,li,td,th,caption,figcaption,blockquote){outline:1px dashed transparent;outline-offset:3px;transition:outline-color .1s}" +
    "body[contenteditable] :is(h1,h2,h3,h4,p,li,td,th,caption,figcaption,blockquote):hover{outline-color:#93b4f5}" +
    "body[contenteditable] pre{outline:1px dashed #93b4f5;outline-offset:3px}" +
    // drawing modes: no text selection, no touch scrolling, tool cursor
    "body.ss-t-pen,body.ss-t-erase{user-select:none;-webkit-user-select:none;touch-action:none;cursor:var(--ss-cursor)}" +
    "body.ss-t-pen *:not(.ss-bar):not(.ss-bar *),body.ss-t-erase *:not(.ss-bar):not(.ss-bar *){cursor:var(--ss-cursor)!important}" +
    "body.ss-t-erase svg.ss-ink path{pointer-events:visibleStroke}" +
    "body.ss-t-hl ::selection{background:var(--ss-sel)}" +
    // text boxes
    "body.ss-t-note{user-select:none;-webkit-user-select:none;cursor:crosshair}" +
    "body.ss-t-note [data-ss-note]{cursor:move}" +
    "body.ss-t-note [data-ss-note]:hover{outline:1px dashed #93b4f5;outline-offset:2px}" +
    "[data-ss-note].ss-picked{outline:2px solid #1f6feb!important;outline-offset:2px}" +
    "[data-ss-note][contenteditable=true]{cursor:text!important;user-select:text;-webkit-user-select:text;outline:2px dashed #1f6feb!important;outline-offset:2px;background:rgba(255,255,255,.75)}" +
    "[data-ss-note]:empty::before{content:'Digite aqui…';color:#9aa4b2;font-style:italic}" +
    // the change-highlight pill sits at the same spot — hide it while editing
    "body.ss-editing .dih-bar{display:none}";

  // cursor + selection colour live in their own injected <style>, so they
  // never end up as a style="" attribute on <body>
  var vars = document.createElement("style");
  vars.setAttribute("data-injected", "");

  var I = {
    text: '<path d="M17 22h-1a4 4 0 0 1-4-4V6a4 4 0 0 1 4-4h1"/><path d="M7 22h1a4 4 0 0 0 4-4v-1"/><path d="M7 2h1a4 4 0 0 1 4 4v1"/>',
    note: '<rect x="3" y="3" width="18" height="18" rx="2"/><path d="M8 8h8"/><path d="M12 8v9"/>',
    hl: '<path d="m9 11-6 6v3h9l3-3"/><path d="m22 12-4.6 4.6a2 2 0 0 1-2.8 0l-5.2-5.2a2 2 0 0 1 0-2.8L14 4"/>',
    pen: '<path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z"/>',
    erase: '<path d="m7 21-4.3-4.3c-1-1-1-2.5 0-3.4l9.6-9.6c1-1 2.5-1 3.4 0l5.6 5.6c1 1 1 2.5 0 3.4L13 21"/><path d="M22 21H7"/><path d="m5 11 9 9"/>',
    undo: '<path d="M3 7v6h6"/><path d="M21 17a9 9 0 0 0-9-9 9 9 0 0 0-6 2.3L3 13"/>',
    redo: '<path d="M21 7v6h-6"/><path d="M3 17a9 9 0 0 1 9-9 9 9 0 0 1 6 2.3l3 2.7"/>',
    x: '<path d="M18 6 6 18"/><path d="m6 6 12 12"/>'
  };
  function ico(n) { return '<svg viewBox="0 0 24 24">' + I[n] + "</svg>"; }
  function el(html) { var t = document.createElement("template"); t.innerHTML = html.trim(); return t.content.firstChild; }
  function esc(s) { return String(s).replace(/[&<>"]/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]; }); }

  var btn = el('<button type="button" class="dl-edit-toggle" data-injected contenteditable="false" ' +
    'title="Editar e anotar este documento (Ctrl+E)">✏ Editar</button>');
  var bar = el(
    '<div class="ss-bar" data-injected contenteditable="false" hidden>' +
      '<div class="ss-group">' +
        '<button type="button" class="ss-btn" data-tool="text" title="Editar o texto do documento (T)">' + ico("text") + "</button>" +
        '<button type="button" class="ss-btn" data-tool="note" title="Texto livre por cima do conteúdo (X)">' + ico("note") + "</button>" +
        '<button type="button" class="ss-btn" data-tool="hl" title="Marca-texto (H)">' + ico("hl") + "</button>" +
        '<button type="button" class="ss-btn" data-tool="pen" title="Caneta (P)">' + ico("pen") + "</button>" +
        '<button type="button" class="ss-btn" data-tool="erase" title="Borracha (E)">' + ico("erase") + "</button>" +
      "</div>" +
      '<span class="ss-sep"></span>' +
      '<div class="ss-group" data-for="text"><span class="ss-hint">Clique no texto para editar</span></div>' +
      '<div class="ss-group" data-for="note">' +
        '<button type="button" class="ss-fontbtn" data-nf title="Fonte"><span></span></button>' +
        '<label class="ss-size" title="Tamanho da fonte (qualquer número; ↑ ↓ ajustam)"><input type="number" min="6" max="400" step="1" data-ns><span>px</span></label>' +
        '<button type="button" class="ss-btn ss-bold" data-nb title="Negrito">B</button>' +
        PEN.map(function (c) { return '<button type="button" class="ss-sw" data-nc="' + c + '" style="background:' + c + '" title="Cor do texto"></button>'; }).join("") +
      "</div>" +
      '<div class="ss-group" data-for="hl">' + HL.map(function (c) {
        return '<button type="button" class="ss-sw" data-hl="' + c + '" style="background:' + c + '" title="Cor do destaque"></button>';
      }).join("") + '<span class="ss-hint">selecione um trecho</span></div>' +
      '<div class="ss-group" data-for="pen">' + PEN.map(function (c) {
        return '<button type="button" class="ss-sw" data-pen="' + c + '" style="background:' + c + '" title="Cor da caneta"></button>';
      }).join("") + "</div>" +
      '<span class="ss-sep" data-for="pen"></span>' +
      '<div class="ss-group" data-for="pen">' + WIDTHS.map(function (w) {
        return '<button type="button" class="ss-w" data-w="' + w + '" title="Espessura ' + w + 'px"><i></i></button>';
      }).join("") + "</div>" +
      '<div class="ss-group" data-for="erase"><span class="ss-hint">Passe sobre riscos, textos ou destaques</span></div>' +
      '<span class="ss-sep"></span>' +
      '<button type="button" class="ss-btn" data-act="undo" title="Desfazer anotação (Ctrl+Z)">' + ico("undo") + "</button>" +
      '<button type="button" class="ss-btn" data-act="redo" title="Refazer anotação (Ctrl+Shift+Z)">' + ico("redo") + "</button>" +
      '<span class="ss-sep"></span>' +
      '<button type="button" class="ss-save" data-act="save" title="Salvar (Ctrl+S)">Salvar</button>' +
      '<button type="button" class="ss-btn" data-act="close" title="Sair do modo edição (Ctrl+E)">' + ico("x") + "</button>" +
    "</div>");
  var pop = el('<div class="ss-fontpop" data-injected contenteditable="false" hidden>' +
    '<input type="text" placeholder="Buscar ou digitar o nome de uma fonte…"><div class="ss-fontlist"></div></div>');
  var toast = el('<div class="ss-toast" data-injected contenteditable="false"></div>');

  function mount() {
    if (!document.body) return document.addEventListener("DOMContentLoaded", mount), false;
    document.head && document.head.appendChild(style);
    document.head && document.head.appendChild(vars);
    document.body.appendChild(btn);
    document.body.appendChild(bar);
    document.body.appendChild(pop);
    document.body.appendChild(toast);
    return true;
  }

  var toastT;
  function say(msg) {
    toast.textContent = msg; toast.classList.add("show");
    clearTimeout(toastT); toastT = setTimeout(function () { toast.classList.remove("show"); }, 2600);
  }

  // ── toolbar state ────────────────────────────────────────────────────────
  function render() {
    bar.querySelectorAll("[data-tool]").forEach(function (b) { b.classList.toggle("on", b.dataset.tool === S.tool); });
    bar.querySelectorAll("[data-for]").forEach(function (g) { g.hidden = g.dataset.for !== S.tool; });
    bar.querySelectorAll("[data-hl]").forEach(function (b) { b.classList.toggle("on", b.dataset.hl === S.hl); });
    bar.querySelectorAll("[data-pen]").forEach(function (b) { b.classList.toggle("on", b.dataset.pen === S.pen); });
    bar.querySelectorAll("[data-w]").forEach(function (b) {
      var w = +b.dataset.w, i = b.firstChild;
      b.classList.toggle("on", w === S.w);
      i.style.width = i.style.height = (w + 3) + "px";
      i.style.background = S.pen;
    });
    var fb = bar.querySelector("[data-nf] span"); fb.textContent = S.nf; fb.style.fontFamily = fontStack(S.nf);
    var ns = bar.querySelector("[data-ns]"); if (document.activeElement !== ns) ns.value = String(S.ns);
    bar.querySelector("[data-nb]").classList.toggle("on", S.nb);
    bar.querySelectorAll("[data-nc]").forEach(function (b) { b.classList.toggle("on", b.dataset.nc === S.nc); });
    bar.querySelector('[data-act="undo"]').disabled = !undoStack.length;
    bar.querySelector('[data-act="redo"]').disabled = !redoStack.length;
    bar.querySelector(".ss-save").classList.toggle("dirty", S.dirty);
    var cur = S.tool === "pen" ? penCursor() : S.tool === "erase" ? eraseCursor() : "auto";
    vars.textContent = "body{--ss-cursor:" + cur + ";--ss-sel:" + S.hl + "}";
  }
  function svgCursor(svg, hot, fallback) {
    return 'url("data:image/svg+xml,' + encodeURIComponent(svg) + '") ' + hot + " " + hot + ", " + fallback;
  }
  function penCursor() {
    var s = Math.max(S.w, 3) + 6, c = s / 2;
    return svgCursor("<svg xmlns='http://www.w3.org/2000/svg' width='" + s + "' height='" + s + "'><circle cx='" + c + "' cy='" + c +
      "' r='" + (S.w / 2 + 1) + "' fill='" + S.pen + "' stroke='white' stroke-width='1.2'/></svg>", c, "crosshair");
  }
  function eraseCursor() {
    return svgCursor("<svg xmlns='http://www.w3.org/2000/svg' width='22' height='22'><circle cx='11' cy='11' r='9' " +
      "fill='rgba(255,255,255,.6)' stroke='#1f2328' stroke-width='1.5'/></svg>", 11, "cell");
  }

  function setTextEditable(on) {
    if (on) {
      document.body.setAttribute("contenteditable", "true");
      // code blocks: edit as plain text so Enter/space don't inject tags
      document.querySelectorAll("pre").forEach(function (p) { p.setAttribute("contenteditable", "plaintext-only"); });
    } else {
      document.body.removeAttribute("contenteditable");
      document.querySelectorAll("pre[contenteditable]").forEach(function (p) { p.removeAttribute("contenteditable"); });
    }
  }
  function setTool(t) {
    if (t !== "note") { finishTyping(); pick(null); closeFonts(); }
    S.tool = t;
    TOOLS.forEach(function (x) { document.body.classList.toggle("ss-t-" + x, x === t); });
    setTextEditable(t === "text");
    if (t !== "text" && t !== "hl") getSelection().removeAllRanges();
    render();
  }

  // ── what the user touched (see SAVING at the top) ────────────────────────
  var touched = new Set();
  function touch(node) {
    var e = node && (node.nodeType === 1 ? node : node.parentElement);
    if (e && document.body.contains(e) && !e.closest(OURS)) touched.add(e);
  }
  // annotations: the PARENT is what changes (children added/removed/restyled)
  function touchAnnot(n) { if (n && n.parentElement) touch(n.parentElement); }
  var mo = window.MutationObserver ? new MutationObserver(function () { /* script mutations: ignored */ }) : null;
  function drainUserMutations() {
    if (!mo) return;
    mo.takeRecords().forEach(function (r) { touch(r.target); });
  }

  // the file as it is on disk, parsed with scripts NOT run
  var pristine = null;
  function loadPristine() {
    pristine = fetch(location.pathname + location.search, { cache: "no-store" })
      .then(function (r) { if (!r.ok) throw new Error(r.status); return r.text(); })
      .then(function (html) { return new DOMParser().parseFromString(html, "text/html"); })
      .catch(function () { return null; });
  }

  // ── edit mode ────────────────────────────────────────────────────────────
  function startEdit() {
    // changes.js may be showing "what changed since your last visit": edited
    // blocks have their innerHTML swapped for a word diff, plus chips and a
    // pill. Dismiss it first — it restores the real HTML.
    var done = document.querySelector(".dih-bar .dih-done");
    if (done) done.click();
    S.editing = true;
    S.dirty = false;
    undoStack.length = redoStack.length = 0;
    touched = new Set();
    loadPristine();
    if (mo) { mo.disconnect(); mo.observe(document.body, { childList: true, characterData: true, subtree: true }); }
    btn.hidden = true;
    bar.hidden = false;
    document.body.classList.add("ss-editing");
    setTool(S.tool);
  }

  function stopEdit(reload) {
    finishTyping(); pick(null); closeFonts();
    S.editing = false;
    S.dirty = false;
    if (mo) mo.disconnect();
    if (reload) { justSaved = true; location.reload(); return; }
    setTextEditable(false);
    document.body.classList.remove("ss-editing");
    TOOLS.forEach(function (x) { document.body.classList.remove("ss-t-" + x); });
    vars.textContent = "";
    bar.hidden = true;
    btn.hidden = false;
  }

  function requestClose() {
    if (S.dirty) {
      if (!confirm("Há alterações não salvas. Descartar e sair do modo edição?")) return;
      stopEdit(true); // reload → back to what's on disk (discards the changes)
      return;
    }
    stopEdit(false);
  }

  // ── undo / redo (annotations only — typed text keeps the browser's Ctrl+Z) ──
  function push(op) { undoStack.push(op); redoStack.length = 0; markDirty(); }
  function undo() { var op = undoStack.pop(); if (!op) return; op.undo(); redoStack.push(op); markDirty(); }
  function redo() { var op = redoStack.pop(); if (!op) return; op.redo(); undoStack.push(op); markDirty(); }
  function markDirty() { S.dirty = true; render(); }

  // ── where an annotation lives ────────────────────────────────────────────
  function visible(b) {
    if (b.checkVisibility) return b.checkVisibility({ opacityProperty: true, visibilityProperty: true });
    var r = b.getBoundingClientRect(); return r.width > 0 || r.height > 0;
  }
  function isLeaf(b) { return !b.querySelector(ANCH); }
  function anchorFor(x, y) {
    var hit = document.elementFromPoint(x, y);
    if (!hit || hit.closest(OURS)) return null;
    // diagrams (Mermaid, inline SVG) pan/zoom — a stroke wouldn't follow
    if (hit.closest("svg:not(.ss-ink),.mermaid,canvas")) return "diagram";
    var a = hit.closest(ANCH);
    if (a && isLeaf(a) && !a.closest(OURS)) return a;
    // in a margin / between blocks: the nearest VISIBLE leaf block (a deck
    // keeps its other slides in the DOM, hidden — never pin to those)
    var best = null, bd = Infinity;
    document.body.querySelectorAll(ANCH).forEach(function (b) {
      if (!isLeaf(b) || b.closest(OURS) || b.closest(ANNOT) || !visible(b)) return;
      var r = b.getBoundingClientRect();
      var dy = y < r.top ? r.top - y : y > r.bottom ? y - r.bottom : 0;
      var dx = x < r.left ? r.left - x : x > r.right ? x - r.right : 0;
      var d = dy * 3 + dx;
      if (d < bd) { bd = d; best = b; }
    });
    return best;
  }
  // A box that would clip or cover an annotation placed inside it: scrolling
  // or hidden overflow (pre, table wrappers, cards) or its own stacking
  // context (a later sibling would paint over the stroke).
  function boxes(cs) {
    return cs.overflowX !== "visible" || cs.overflowY !== "visible" ||
      cs.filter !== "none" || cs.clipPath !== "none" ||
      /paint|strict|content/.test(cs.contain || "") || cs.isolation === "isolate" ||
      +cs.opacity < 1 || (cs.position !== "static" && cs.zIndex !== "auto");
  }
  // A frame the annotation must stay INSIDE: a transform (a deck's scaled
  // 1920×1080 stage) or an absolutely positioned layer (a slide). Pinned
  // inside, it scales with the stage and shows only on its own slide.
  function frame(cs) { return cs.transform !== "none" || cs.position === "absolute" || cs.position === "fixed"; }
  // Annotations go inside the leaf block, unless the block or an ancestor
  // (below the nearest frame) boxes it in — then right BEFORE the outermost
  // such box, so it is drawn on top of it, uncut, and still moves with it.
  function hostFor(leaf) {
    var box = null;
    for (var a = leaf; a && a !== document.body && a !== document.documentElement; a = a.parentElement) {
      var cs = getComputedStyle(a);
      if (frame(cs)) break;
      if (boxes(cs)) box = a;
    }
    return box ? { parent: box.parentNode, before: box, outside: true } : { parent: leaf, before: leaf.firstChild, outside: false };
  }
  function inkFor(leaf) {
    var h = hostFor(leaf), svg;
    if (h.outside) {
      svg = h.before.previousElementSibling;
      if (svg && svg.matches("svg.ss-ink")) return svg;
    } else {
      for (var i = 0; i < leaf.children.length; i++) {
        if (leaf.children[i].matches("svg.ss-ink")) return leaf.children[i];
      }
    }
    svg = document.createElementNS(NS, "svg");
    svg.setAttribute("class", "ss-ink");
    svg.setAttribute("data-ss-ink", "");
    svg.setAttribute("contenteditable", "false");
    svg.setAttribute("aria-hidden", "true");
    // absolute WITHOUT top/left → it sits at its static position (the block's
    // top-left), so the block's own CSS is never touched. All inline: the
    // saved file renders the same outside spec-space.
    svg.setAttribute("style", "position:absolute;display:block;width:1px;height:1px;margin:0;overflow:visible;pointer-events:none;z-index:10");
    h.parent.insertBefore(svg, h.before);
    touch(h.parent);
    return svg;
  }

  // ── highlighter ──────────────────────────────────────────────────────────
  function unwrap(m) {
    var kids = Array.prototype.slice.call(m.childNodes);
    touchAnnot(m);
    kids.forEach(function (k) { m.parentNode.insertBefore(k, m); });
    m.remove();
    return kids;
  }
  function rewrap(m, kids) {
    if (!kids.length || !kids[0].parentNode) return;
    kids[0].parentNode.insertBefore(m, kids[0]);
    kids.forEach(function (k) { m.appendChild(k); });
    touchAnnot(m);
  }

  // wraps every text node the selection touches (split at the edges) in its
  // own <mark> — a selection across paragraphs or bold words just works
  function applyHighlight() {
    var sel = getSelection();
    if (!sel.rangeCount || sel.isCollapsed) return false;
    var range = sel.getRangeAt(0);
    var root = range.commonAncestorContainer;
    if (root.nodeType === 3) root = root.parentNode;
    if (!root.closest || root.closest(OURS) || !document.body.contains(root)) return false;
    var nodes = [], tw = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, null), n;
    while ((n = tw.nextNode())) {
      if (!range.intersectsNode(n) || !n.nodeValue.trim()) continue;
      if (n.parentNode.closest("svg,script,style,[data-ss-note]," + OURS)) continue;
      nodes.push(n);
    }
    var made = [];
    nodes.forEach(function (node) {
      var s = node === range.startContainer ? range.startOffset : 0;
      var e = node === range.endContainer ? range.endOffset : node.nodeValue.length;
      if (s >= e) return;
      if (e < node.nodeValue.length) node.splitText(e);
      if (s > 0) node = node.splitText(s);
      if (!node.nodeValue.trim()) return;
      var m = document.createElement("mark");
      m.setAttribute("data-ss-hl", "");
      m.setAttribute("style", "background:" + S.hl + ";color:inherit;border-radius:2px;padding:0 1px");
      node.parentNode.insertBefore(m, node);
      m.appendChild(node);
      touchAnnot(m);
      made.push({ m: m, kids: [node] });
    });
    sel.removeAllRanges();
    if (!made.length) return false;
    push({
      undo: function () { made.forEach(function (x) { x.kids = unwrap(x.m); }); },
      redo: function () { made.forEach(function (x) { rewrap(x.m, x.kids); }); }
    });
    return true;
  }

  // ── pen ──────────────────────────────────────────────────────────────────
  var drawing = null;
  function startStroke(e) {
    var anchor = anchorFor(e.clientX, e.clientY);
    if (anchor === "diagram") { say("Não dá para desenhar sobre diagramas"); return; }
    if (!anchor) return;
    e.preventDefault();
    var svg = inkFor(anchor);
    var path = document.createElementNS(NS, "path");
    path.setAttribute("class", "ss-stroke");
    path.setAttribute("fill", "none");
    path.setAttribute("stroke", S.pen);
    path.setAttribute("stroke-width", S.w);
    path.setAttribute("stroke-linecap", "round");
    path.setAttribute("stroke-linejoin", "round");
    svg.appendChild(path);
    touchAnnot(svg);
    drawing = { svg: svg, path: path, pts: [] };
    addPoint(e.clientX, e.clientY);
    path.setAttribute("d", rawD(drawing.pts));
  }
  // screen → the layer's own coordinates through its CTM: exact under CSS
  // zoom, scale transforms and scrolling (re-read on every point)
  function addPoint(x, y) {
    var m = drawing.svg.getScreenCTM(), p;
    if (m) {
      p = new DOMPoint(x, y).matrixTransform(m.inverse());
      drawing.pts.push([p.x, p.y]);
    } else {
      var o = drawing.svg.getBoundingClientRect();
      drawing.pts.push([x - o.left, y - o.top]);
    }
  }
  function r1(v) { return Math.round(v * 10) / 10; }
  function rawD(p) {
    if (p.length === 1) return "M" + r1(p[0][0]) + " " + r1(p[0][1]) + "l0.01 0"; // a dot
    return "M" + p.map(function (q) { return r1(q[0]) + " " + r1(q[1]); }).join("L");
  }
  function smoothD(p) { // quadratic curves through the midpoints
    if (p.length < 3) return rawD(p);
    var d = "M" + r1(p[0][0]) + " " + r1(p[0][1]);
    for (var i = 1; i < p.length - 1; i++) {
      var mx = (p[i][0] + p[i + 1][0]) / 2, my = (p[i][1] + p[i + 1][1]) / 2;
      d += "Q" + r1(p[i][0]) + " " + r1(p[i][1]) + " " + r1(mx) + " " + r1(my);
    }
    var l = p[p.length - 1];
    return d + "L" + r1(l[0]) + " " + r1(l[1]);
  }
  function simplify(pts, eps) { // Ramer–Douglas–Peucker: fewer points, smaller file
    if (pts.length < 3) return pts;
    var a = pts[0], b = pts[pts.length - 1], idx = 0, max = 0;
    var dx = b[0] - a[0], dy = b[1] - a[1], len = Math.hypot(dx, dy) || 1;
    for (var i = 1; i < pts.length - 1; i++) {
      var d = Math.abs(dy * pts[i][0] - dx * pts[i][1] + b[0] * a[1] - b[1] * a[0]) / len;
      if (d > max) { max = d; idx = i; }
    }
    if (max <= eps) return [a, b];
    return simplify(pts.slice(0, idx + 1), eps).slice(0, -1).concat(simplify(pts.slice(idx), eps));
  }
  function endStroke() {
    var d = drawing; drawing = null;
    d.path.setAttribute("d", smoothD(simplify(d.pts, 0.7)));
    push({
      undo: function () { touchAnnot(d.svg); d.path.remove(); },
      redo: function () { d.svg.appendChild(d.path); touchAnnot(d.svg); }
    });
  }

  // ── text boxes: <span data-ss-note> laid over the content ────────────────
  // Same placement as the pen (hostFor), position:absolute without top/left;
  // the offset from the block's corner is margin-left/margin-top. A <span>
  // (not a <div>) so it may live inside a <p> without breaking the HTML.
  var NOTE = "[data-ss-note]";
  var picked = null, typingNote = null;
  function scaleOf(n) { return n.offsetWidth ? n.getBoundingClientRect().width / n.offsetWidth : 1; }
  function noteCss(n) {
    ensureFont(S.nf);
    n.style.fontFamily = fontStack(S.nf);
    n.style.fontSize = S.ns + "px";
    n.style.color = S.nc;
    n.style.fontWeight = S.nb ? "700" : "400";
    n.setAttribute("data-f", S.nf);
    n.setAttribute("data-c", S.nc);
  }
  function readNote(n) { // a box's style → the toolbar
    S.nf = n.getAttribute("data-f") || S.nf;
    S.ns = parseFloat(n.style.fontSize) || S.ns;
    S.nc = n.getAttribute("data-c") || S.nc;
    S.nb = n.style.fontWeight === "700" || n.style.fontWeight === "bold";
  }
  function createNote(x, y) {
    var leaf = anchorFor(x, y);
    if (leaf === "diagram") { say("Não dá para escrever sobre diagramas"); return; }
    if (!leaf) return;
    var n = document.createElement("span");
    n.setAttribute("data-ss-note", "");
    n.setAttribute("style", "position:absolute;display:block;z-index:11;margin:0;padding:2px 4px;" +
      "white-space:pre-wrap;width:max-content;max-width:520px;line-height:1.3;text-align:left;font-style:normal;text-transform:none;letter-spacing:normal");
    noteCss(n);
    var h = hostFor(leaf);
    h.parent.insertBefore(n, h.before);
    var r = n.getBoundingClientRect(), k = scaleOf(n);
    n.style.marginLeft = r1((x - r.left) / k - 4) + "px";
    n.style.marginTop = r1((y - r.top) / k - S.ns * 0.65) + "px";
    touchAnnot(n);
    var parent = n.parentNode, next = n.nextSibling;
    n._createOp = {
      undo: function () { if (n === picked) pick(null); touchAnnot(n); n.remove(); },
      redo: function () { parent.insertBefore(n, next && next.parentNode === parent ? next : null); touchAnnot(n); }
    };
    push(n._createOp);
    startTyping(n);
  }
  function pick(n) {
    if (picked) { picked.classList.remove("ss-picked"); if (!picked.className) picked.removeAttribute("class"); }
    picked = n;
    if (n) { n.classList.add("ss-picked"); readNote(n); render(); }
  }
  function startTyping(n) {
    pick(n);
    typingNote = n;
    n.setAttribute("contenteditable", "true");
    n.focus();
    var r = document.createRange(); r.selectNodeContents(n); r.collapse(false);
    var s = getSelection(); s.removeAllRanges(); s.addRange(r);
  }
  function finishTyping() {
    var n = typingNote; if (!n) return;
    typingNote = null;
    n.setAttribute("contenteditable", "false");
    if (!n.textContent.trim()) { // empty → gone (and not left in the undo stack)
      if (n === picked) pick(null);
      touchAnnot(n);
      n.remove();
      if (undoStack[undoStack.length - 1] === n._createOp) { undoStack.pop(); render(); }
    }
    getSelection().removeAllRanges();
  }
  function deleteNote(n) {
    var parent = n.parentNode, next = n.nextSibling;
    if (n === picked) pick(null);
    touchAnnot(n);
    n.remove();
    push({
      undo: function () { parent.insertBefore(n, next && next.parentNode === parent ? next : null); touchAnnot(n); },
      redo: function () { if (n === picked) pick(null); touchAnnot(n); n.remove(); }
    });
  }
  function restyle(n) { // font / size / colour / bold changed while a box is picked
    var before = [n.getAttribute("style"), n.getAttribute("data-f"), n.getAttribute("data-c")];
    noteCss(n);
    var after = [n.getAttribute("style"), n.getAttribute("data-f"), n.getAttribute("data-c")];
    if (after.join("|") === before.join("|")) return;
    touchAnnot(n);
    function set(v) { n.setAttribute("style", v[0]); n.setAttribute("data-f", v[1]); n.setAttribute("data-c", v[2]); touchAnnot(n); }
    push({ undo: function () { set(before); }, redo: function () { set(after); } });
  }
  // one click picks, drag moves, double-click (or Enter) edits the text
  var dragN = null;
  function notePointerDown(e) {
    var n = e.target.closest(NOTE);
    if (n && n === typingNote) return; // click inside the text being edited: normal caret
    e.preventDefault();
    if (typingNote) { finishTyping(); if (!n) return; }
    if (!n) { if (picked) { pick(null); return; } createNote(e.clientX, e.clientY); return; }
    pick(n);
    dragN = { n: n, x: e.clientX, y: e.clientY, k: scaleOf(n),
      ml: parseFloat(n.style.marginLeft) || 0, mt: parseFloat(n.style.marginTop) || 0, moved: false };
  }
  function notePointerMove(e) {
    if (!dragN) return;
    var dx = e.clientX - dragN.x, dy = e.clientY - dragN.y;
    if (!dragN.moved && Math.hypot(dx, dy) < 3) return;
    dragN.moved = true;
    dragN.n.style.marginLeft = r1(dragN.ml + dx / dragN.k) + "px";
    dragN.n.style.marginTop = r1(dragN.mt + dy / dragN.k) + "px";
  }
  function notePointerUp() {
    var d = dragN; dragN = null;
    if (!d || !d.moved) return;
    touchAnnot(d.n);
    var a = [d.n.style.marginLeft, d.n.style.marginTop], b = [d.ml + "px", d.mt + "px"];
    push({
      undo: function () { d.n.style.marginLeft = b[0]; d.n.style.marginTop = b[1]; touchAnnot(d.n); },
      redo: function () { d.n.style.marginLeft = a[0]; d.n.style.marginTop = a[1]; touchAnnot(d.n); }
    });
  }

  // ── font popup ───────────────────────────────────────────────────────────
  var popIn = pop.querySelector("input"), popList = pop.querySelector(".ss-fontlist"), previewLoaded = false;
  function openFonts() {
    if (!previewLoaded) { // preview of every listed font (UI only — never saved)
      previewLoaded = true;
      var l = document.createElement("link");
      l.rel = "stylesheet"; l.setAttribute("data-injected", "");
      l.href = gfUrl(Object.keys(GOOGLE));
      (document.head || document.documentElement).appendChild(l);
    }
    var r = bar.querySelector("[data-nf]").getBoundingClientRect();
    pop.style.left = Math.max(8, Math.min(r.left, window.innerWidth - 310)) + "px";
    pop.style.top = (r.bottom + 6) + "px";
    pop.hidden = false; popIn.value = ""; fillFonts(); popIn.focus();
  }
  function closeFonts() {
    if (pop.hidden) return;
    pop.hidden = true;
    if (typingNote) typingNote.focus();
  }
  function fillFonts() {
    var q = popIn.value.trim(), ql = q.toLowerCase(), html = "", exact = false, any = false;
    GROUPS.forEach(function (g) {
      var items = g[1].filter(function (f) { if (f.toLowerCase() === ql) exact = true; return !ql || f.toLowerCase().indexOf(ql) >= 0; });
      if (!items.length) return;
      any = true;
      html += "<h6>" + g[0] + "</h6>" + items.map(function (f) {
        return '<button type="button" data-font="' + esc(f) + '" class="' + (f === S.nf ? "on" : "") + '" style="font-family:' + esc(fontStack(f)) + '">' + esc(f) + "</button>";
      }).join("");
    });
    if (q && !exact) {
      var custom = '<button type="button" class="ss-custom" data-font="' + esc(q) + '">Usar a fonte “' + esc(q) + "”" +
        (installed(q) ? " (instalada)" : " (do Google Fonts, se existir)") + "</button>";
      // similar fonts found → they come first (Enter takes the 1st); else the typed name
      html = any ? html + "<h6>Outra</h6>" + custom : custom;
    }
    popList.innerHTML = html;
    var first = popList.querySelector("button"); if (first && q) first.classList.add("kb");
  }
  function chooseFont(name) {
    S.nf = name;
    if (picked) restyle(picked); else ensureFont(name);
    render(); closeFonts();
  }

  // ── eraser: whole strokes and text boxes; a highlight only where none was hit ──
  var erasing = null;
  function eraseAt(x, y) {
    var r = 8, offs = [[0, 0], [r, 0], [-r, 0], [0, r], [0, -r],
      [r * .7, r * .7], [-r * .7, r * .7], [r * .7, -r * .7], [-r * .7, -r * .7]];
    var hits = [], marks = [];
    offs.forEach(function (o) {
      document.elementsFromPoint(x + o[0], y + o[1]).forEach(function (n) {
        var note = n.closest && n.closest(NOTE);
        if (note && hits.indexOf(note) < 0) hits.push(note);
        else if (n.matches("path.ss-stroke") && hits.indexOf(n) < 0) hits.push(n);
        else if (n.matches("mark[data-ss-hl]") && marks.indexOf(n) < 0) marks.push(n);
      });
    });
    // strokes / boxes win: erasing one over a highlight must not take the
    // highlight with it — a second pass over the same spot removes that
    if (hits.length) hits.forEach(function (n) {
      if (n === picked) pick(null);
      erasing.push({ kind: "node", n: n, parent: n.parentNode, next: n.nextSibling });
      touchAnnot(n.closest(ANNOT) || n);
      n.remove();
    });
    else if (!erasing.some(function (it) { return it.kind === "node"; })) marks.forEach(function (n) {
      erasing.push({ kind: "mark", n: n, kids: unwrap(n) });
    });
  }
  function endErase() {
    var items = erasing; erasing = null;
    if (!items.length) return;
    push({
      undo: function () {
        items.slice().reverse().forEach(function (it) {
          if (it.kind === "node") { it.parent.insertBefore(it.n, it.next && it.next.parentNode === it.parent ? it.next : null); touchAnnot(it.n.closest(ANNOT) || it.n); }
          else rewrap(it.n, it.kids);
        });
      },
      redo: function () {
        items.forEach(function (it) { if (it.kind === "node") { touchAnnot(it.n.closest(ANNOT) || it.n); it.n.remove(); } else it.kids = unwrap(it.n); });
      }
    });
  }

  // ── save ─────────────────────────────────────────────────────────────────
  // strip what is ours from a cloned subtree / a whole document
  function clean(root) {
    root.querySelectorAll("[data-injected],.dih-ui,.dih-chip").forEach(function (e) { e.remove(); });
    // legacy: DOCS_BASE used to be injected without data-injected, so saves
    // baked copies of it into files — drop them
    root.querySelectorAll("script:not([src])").forEach(function (s) {
      if (/^\s*window\.DOCS_(BASE|EXPORT)\s*=/.test(s.textContent) && s.textContent.length < 200) s.remove();
    });
    var all = [root].concat(Array.prototype.slice.call(root.querySelectorAll("*")));
    all.forEach(function (e) {
      if (!e.getAttribute) return;
      if (e.classList) {
        e.classList.remove("dih-new", "dih-edit", "ss-picked", "ss-editing");
        TOOLS.forEach(function (t) { e.classList.remove("ss-t-" + t); });
        if (e.hasAttribute("class") && !e.getAttribute("class").trim()) e.removeAttribute("class");
      }
      var ce = e.getAttribute("contenteditable");
      if (ce === "true" || ce === "plaintext-only" || ce === "") e.removeAttribute("contenteditable");
    });
    root.querySelectorAll("svg.ss-ink").forEach(function (s) { if (!s.querySelector("path")) s.remove(); });
    root.querySelectorAll(NOTE).forEach(function (n) { if (!n.textContent.trim()) n.remove(); });
  }
  function cleanClone(n) {
    var c = n.cloneNode(true);
    if (c.nodeType !== 1) return c;
    var wrap = document.createElement("div"); wrap.appendChild(c); clean(wrap);
    return wrap.firstChild || document.createTextNode("");
  }
  function ours(e) { return e.matches(OURS) || e.matches(".dih-chip"); }
  function isAnnot(e) { return e.matches(ANNOT); }
  // pair live element children with pristine ones (annotations are excluded
  // on both sides — the live page is the truth for them)
  function align(live, pri) {
    var L = Array.prototype.filter.call(live.children, function (e) { return !ours(e) && !isAnnot(e); });
    var P = Array.prototype.filter.call(pri.children, function (e) { return !isAnnot(e); });
    var map = new Map(), j = 0;
    for (var i = 0; i < L.length; i++) {
      for (var k = j; k < Math.min(P.length, j + 5); k++) {
        if (P[k].tagName === L[i].tagName) { map.set(L[i], P[k]); j = k + 1; break; }
      }
    }
    return map;
  }
  // copy the user's changes from a live element into its pristine twin
  function merge(live, pri, hot, fail) {
    var pairs = align(live, pri);
    if (!touched.has(live)) {
      // untouched: keep the pristine children; descend only where needed
      Array.prototype.forEach.call(live.children, function (c) {
        if (!hot.has(c) || ours(c)) return;
        var p = pairs.get(c);
        if (p) merge(c, p, hot, fail); else fail.lost = true;
      });
      return;
    }
    // touched: rebuild the children from the live page — but an element
    // child the user did not touch keeps its pristine copy (no runtime state)
    var out = [];
    Array.prototype.forEach.call(live.childNodes, function (c) {
      if (c.nodeType === 3 || c.nodeType === 8) { out.push(c.cloneNode(true)); return; }
      if (c.nodeType !== 1 || ours(c)) return;
      if (isAnnot(c)) { out.push(cleanClone(c)); return; }
      var p = pairs.get(c);
      if (!p) { out.push(cleanClone(c)); return; }
      if (hot.has(c)) merge(c, p, hot, fail);
      out.push(p);
    });
    while (pri.firstChild) pri.removeChild(pri.firstChild);
    out.forEach(function (n) { pri.appendChild(adopt(pri.ownerDocument, n)); });
  }
  function adopt(doc, n) { return n.ownerDocument === doc ? n : doc.importNode(n, true); }
  function doctypeOf(d) {
    var t = d.doctype;
    return t ? "<!DOCTYPE " + t.name + (t.publicId ? ' PUBLIC "' + t.publicId + '"' : "") + (t.systemId ? ' "' + t.systemId + '"' : "") + ">\n"
      : "<!DOCTYPE html>\n";
  }
  // font links in <head>: exactly the fonts some text box uses
  function syncFonts(d) {
    var used = {};
    d.querySelectorAll(NOTE).forEach(function (n) { var f = n.getAttribute("data-f"); if (f && needsLink(f)) used[f.replace(/"/g, "")] = true; });
    d.querySelectorAll("link[data-ss-font]").forEach(function (l) {
      var f = l.getAttribute("data-ss-font");
      if (!used[f] || l.parentNode !== d.head) l.remove(); else delete used[f];
    });
    Object.keys(used).forEach(function (f) {
      var l = d.createElement("link");
      l.setAttribute("rel", "stylesheet"); l.setAttribute("href", gfUrl([f])); l.setAttribute("data-ss-font", f);
      d.head.appendChild(l);
    });
  }
  function serializeLive() { // the old way: the page as it is on screen
    var clone = document.documentElement.cloneNode(true);
    clean(clone);
    var d = document.implementation.createHTMLDocument("");
    d.replaceChild(d.importNode(clone, true), d.documentElement);
    syncFonts(d);
    return doctypeOf(document) + d.documentElement.outerHTML;
  }
  function serializeMerged(pd) {
    clean(pd.documentElement);
    // a change INSIDE an annotation (typing in a text box, in a highlight)
    // is copied by rebuilding the annotation's parent
    var norm = new Set();
    touched.forEach(function (t) {
      var an = t.isConnected && t.closest(ANNOT);
      if (an) t = an.parentElement;
      if (t) norm.add(t);
    });
    touched = norm;
    var hot = new Set();
    touched.forEach(function (t) {
      if (!t.isConnected) return;
      for (var a = t; a && a !== document.documentElement; a = a.parentElement) hot.add(a);
    });
    var fail = { lost: false };
    if (hot.has(document.body)) merge(document.body, pd.body, hot, fail);
    if (fail.lost) return null;
    syncFonts(pd);
    return doctypeOf(pd) + pd.documentElement.outerHTML;
  }

  function save() {
    if (!S.editing) return;
    finishTyping();
    drainUserMutations();
    (pristine || Promise.resolve(null)).then(function (pd) {
      var html = pd ? serializeMerged(pd) : null;
      if (!html) {
        if (!confirm("Não consegui aplicar só as suas alterações ao arquivo original.\n\n" +
          "Salvar a página exatamente como está na tela? (Em docs com scripts — slides, animações — isso pode gravar o estado atual deles no arquivo.)")) return null;
        html = serializeLive();
      }
      return lib.api("/__save__", { path: me, html: html }).then(function (r) {
        if (!r.ok) throw new Error("save failed: " + r.status);
        return r.json();
      }).then(function () {
        // the file watcher will also fire a reload — harmless once we reload first
        stopEdit(true);
      });
    }).catch(function (e) {
      alert("Não foi possível salvar: " + e.message);
    });
  }

  // ── events ───────────────────────────────────────────────────────────────
  btn.addEventListener("click", startEdit);

  // keep the text selection / caret alive when a toolbar button is pressed
  bar.addEventListener("mousedown", function (e) { if (!e.target.closest("input,select")) e.preventDefault(); });
  // keys typed into our own fields never reach the page (a deck would turn
  // "f" into fullscreen, space into "next slide"…)
  [bar, pop].forEach(function (u) { u.addEventListener("keydown", function (e) { e.stopPropagation(); }); });
  bar.addEventListener("click", function (e) {
    var b = e.target.closest("button"); if (!b) return;
    if (b.dataset.tool) {
      var hadSel = !getSelection().isCollapsed;
      setTool(b.dataset.tool);
      if (b.dataset.tool === "hl" && hadSel) applyHighlight();
    }
    if (b.dataset.hl) { S.hl = b.dataset.hl; render(); applyHighlight(); }
    if (b.dataset.pen) { S.pen = b.dataset.pen; render(); }
    if (b.dataset.w) { S.w = +b.dataset.w; render(); }
    if (b.hasAttribute("data-nf")) { if (pop.hidden) openFonts(); else closeFonts(); }
    if (b.hasAttribute("data-nb")) { S.nb = !S.nb; if (picked) restyle(picked); render(); }
    if (b.dataset.nc) { S.nc = b.dataset.nc; if (picked) restyle(picked); render(); }
    var a = b.dataset.act;
    if (a === "undo") undo();
    if (a === "redo") redo();
    if (a === "save") save();
    if (a === "close") requestClose();
  });

  // size: any number. Typing shows it live; undo records it on Enter / blur.
  var sizeIn = bar.querySelector("[data-ns]"), sizeBefore = null;
  function sizeVal() { var v = Math.round(+sizeIn.value); return v >= 6 && v <= 400 ? v : null; }
  sizeIn.addEventListener("focus", function () { sizeBefore = picked ? picked.getAttribute("style") : null; });
  sizeIn.addEventListener("input", function () {
    var v = sizeVal(); if (!v) return;
    S.ns = v;
    if (picked) picked.style.fontSize = v + "px";
  });
  sizeIn.addEventListener("change", function () {
    var v = sizeVal();
    if (!v) { sizeIn.value = S.ns; return; }
    S.ns = v;
    if (picked) {
      var n = picked, before = sizeBefore || n.getAttribute("style");
      n.style.fontSize = v + "px";
      var after = n.getAttribute("style");
      if (after !== before) {
        touchAnnot(n);
        push({ undo: function () { n.setAttribute("style", before); touchAnnot(n); }, redo: function () { n.setAttribute("style", after); touchAnnot(n); } });
      }
      sizeBefore = after;
    }
    render();
  });
  sizeIn.addEventListener("keydown", function (e) {
    if (e.key === "Enter" || e.key === "Escape") { e.preventDefault(); sizeIn.blur(); if (typingNote) typingNote.focus(); }
  });

  popIn.addEventListener("input", fillFonts);
  popIn.addEventListener("keydown", function (e) {
    var btns = Array.prototype.slice.call(popList.querySelectorAll("button"));
    var i = btns.findIndex(function (b) { return b.classList.contains("kb"); });
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      if (i >= 0) btns[i].classList.remove("kb");
      i = e.key === "ArrowDown" ? Math.min(btns.length - 1, i + 1) : Math.max(0, i - 1);
      if (btns[i]) { btns[i].classList.add("kb"); btns[i].scrollIntoView({ block: "nearest" }); }
    }
    if (e.key === "Enter") {
      e.preventDefault();
      var b = btns[i >= 0 ? i : 0];
      if (b) chooseFont(b.dataset.font); else if (popIn.value.trim()) chooseFont(popIn.value.trim());
    }
    if (e.key === "Escape") { e.preventDefault(); closeFonts(); }
  });
  pop.addEventListener("mousedown", function (e) { if (e.target !== popIn) e.preventDefault(); });
  pop.addEventListener("click", function (e) { var b = e.target.closest("button[data-font]"); if (b) chooseFont(b.dataset.font); });
  document.addEventListener("mousedown", function (e) {
    if (!pop.hidden && !pop.contains(e.target) && !(e.target.closest && e.target.closest("[data-nf]"))) closeFonts();
  }, true);

  // While annotating, the page's own pointer behaviour must not fire: a
  // click on a link would navigate, a deck's swipe would change slides.
  function annotating() { return S.editing && S.tool !== "text"; }
  window.addEventListener("click", function (e) {
    if (!annotating() || (e.target.closest && e.target.closest(OURS))) return;
    if (S.tool === "note" && typingNote && typingNote.contains(e.target)) return;
    e.preventDefault(); e.stopPropagation();
  }, true);
  ["touchstart", "touchmove", "touchend"].forEach(function (t) {
    window.addEventListener(t, function (e) {
      if (S.editing && /pen|erase|note/.test(S.tool) && !(e.target.closest && e.target.closest(OURS))) e.stopPropagation();
    }, { capture: true, passive: true });
  });

  document.addEventListener("pointerdown", function (e) {
    if (!S.editing || e.button > 0 || !e.target.closest || e.target.closest(OURS)) return;
    if (S.tool === "pen") startStroke(e);
    else if (S.tool === "erase") { e.preventDefault(); erasing = []; eraseAt(e.clientX, e.clientY); }
    else if (S.tool === "note") notePointerDown(e);
  });
  document.addEventListener("pointermove", function (e) {
    if (dragN) { notePointerMove(e); return; }
    if (!drawing && !erasing) return;
    var evs = e.getCoalescedEvents ? e.getCoalescedEvents() : [];
    if (!evs.length) evs = [e];
    if (drawing) {
      evs.forEach(function (ev) { addPoint(ev.clientX, ev.clientY); });
      drawing.path.setAttribute("d", rawD(drawing.pts));
    } else {
      evs.forEach(function (ev) { eraseAt(ev.clientX, ev.clientY); });
    }
  });
  function pointerUp() { if (drawing) endStroke(); if (erasing) endErase(); notePointerUp(); }
  document.addEventListener("pointerup", pointerUp);
  document.addEventListener("pointercancel", pointerUp);

  document.addEventListener("dblclick", function (e) {
    var n = S.editing && S.tool === "note" && e.target.closest && e.target.closest(NOTE);
    if (n && n !== typingNote) startTyping(n);
  });
  document.addEventListener("mouseup", function (e) {
    if (S.editing && S.tool === "hl" && !(e.target.closest && e.target.closest(OURS))) setTimeout(applyHighlight, 0);
  });
  document.addEventListener("paste", function (e) { // text boxes take plain text only
    if (!typingNote || !typingNote.contains(e.target)) return;
    e.preventDefault();
    document.execCommand("insertText", false, (e.clipboardData || window.clipboardData).getData("text/plain"));
  });

  // typing: the mutations the browser made for this input are the user's
  document.addEventListener("input", function (e) {
    if (!S.editing || (e.target.closest && e.target.closest(OURS))) return;
    drainUserMutations();
    if (typingNote && typingNote.contains(e.target)) touchAnnot(typingNote);
    if (!S.dirty) markDirty();
  });

  // Keyboard, phase 1 (window, capture — before any listener of the page):
  // while the user types in the doc or in a text box, keys belong to the
  // text. A deck listening on window/document would otherwise turn space,
  // Enter, Backspace or "f" into slide changes / fullscreen. Stopping the
  // propagation keeps the browser's default (the typing) intact.
  window.addEventListener("keydown", function (e) {
    if (!S.editing || !e.target.closest || e.target.closest(OURS)) return;
    var mod = e.ctrlKey || e.metaKey;
    if (typingNote && typingNote.contains(e.target)) {
      if (e.key === "Enter" && !mod) { e.preventDefault(); document.execCommand("insertLineBreak"); } // no <div> inside the <span>
      if (e.key === "Escape") { e.preventDefault(); var n = typingNote; finishTyping(); if (n.isConnected) pick(n); }
      if (!mod) e.stopPropagation();
      return;
    }
    if (S.tool === "text" && e.target.isContentEditable && !mod && e.key !== "Escape") e.stopPropagation();
  }, true);

  // Keyboard, phase 2: our shortcuts
  document.addEventListener("keydown", function (e) {
    var mod = e.ctrlKey || e.metaKey, k = (e.key || "").toLowerCase();
    if (mod && k === "e") {
      e.preventDefault();
      if (S.editing) requestClose(); else startEdit();
      return;
    }
    if (!S.editing) return;
    if (mod && k === "s") { e.preventDefault(); save(); return; }
    if (S.tool === "text") {
      if (k === "escape" && !S.dirty) stopEdit(false);
      return;
    }
    if (typingNote) return;
    if (S.tool === "note" && picked && (k === "delete" || k === "backspace")) { e.preventDefault(); e.stopPropagation(); deleteNote(picked); return; }
    if (S.tool === "note" && picked && k === "enter") { e.preventDefault(); e.stopPropagation(); startTyping(picked); return; }
    if (mod && k === "z" && !e.shiftKey) { e.preventDefault(); undo(); return; }
    if (mod && (k === "y" || (k === "z" && e.shiftKey))) { e.preventDefault(); redo(); return; }
    if (!mod && !e.altKey && KEYS[k]) { e.preventDefault(); e.stopPropagation(); setTool(KEYS[k]); return; }
    if (k === "escape") { if (picked) pick(null); else setTool("text"); }
  });

  window.addEventListener("beforeunload", function (e) {
    if (S.editing && S.dirty && !justSaved) { e.preventDefault(); e.returnValue = ""; }
  });

  if (mount()) render(); else document.addEventListener("DOMContentLoaded", render);
})();

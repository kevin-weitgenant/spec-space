// spec-space restore — after a RELOAD (save in the editor, file watcher, F5)
// put the doc back where it was: window scroll, inner scroll areas, and the
// current slide of a JS slide deck (which keeps its position only in a JS
// variable and restarts at slide 1 on every load).
//
// How: on pagehide we save the position in sessionStorage (per doc); on load,
// only if the navigation type is "reload", we restore it. A deck is detected
// by its shape — sibling elements .slide / [data-slide] / .page / .step of
// which exactly ONE is .active / .current / .present / [aria-current] — and
// driven forward the way a person would: → key presses (then PageDown, then a
// "next" button), checking after each step that the active slide moved.
// Anything we can't recognise is left alone.
(function () {
  "use strict";
  if (window.DOCS_EXPORT) return;
  if (document.getElementById("docList")) return; // the shell
  var lib = window.docsLib;
  if (!lib) return;
  var KEY = "spec-space:pos:" + lib.BASE_N + ":" + lib.me();
  var SLIDE = ".slide,[data-slide],.page,.step";
  var ACTIVE = ".active,.current,.present,.is-active,[aria-current]:not([aria-current=false])";
  var NEXT = '#nextBtn,#next,.next,[data-next],[aria-label*="next" i],[aria-label*="próx" i],[title*="next" i],[title*="próx" i]';
  var PREV = '#prevBtn,#prev,.prev,[data-prev],[aria-label*="prev" i],[aria-label*="anterior" i],[title*="prev" i],[title*="anterior" i]';

  function ours(e) { return e.closest && e.closest("[data-injected],.dih-ui"); }
  function pathOf(e) {
    var p = [];
    while (e && e !== document.body) {
      var par = e.parentElement;
      if (!par) return null;
      p.unshift(Array.prototype.indexOf.call(par.children, e));
      e = par;
    }
    return e ? p : null;
  }
  function byPath(p) {
    var e = document.body;
    for (var i = 0; p && i < p.length && e; i++) e = e.children[p[i]];
    return e;
  }
  // the biggest group of sibling slides with exactly one active
  function deck() {
    var groups = new Map(), best = null;
    document.querySelectorAll(SLIDE).forEach(function (s) {
      if (ours(s) || !s.parentElement) return;
      var g = groups.get(s.parentElement) || [];
      g.push(s);
      groups.set(s.parentElement, g);
    });
    groups.forEach(function (list) {
      if (list.length < 2) return;
      var act = list.filter(function (s) { return s.matches(ACTIVE); });
      if (act.length !== 1) return;
      if (!best || list.length > best.n) best = { parent: list[0].parentElement, i: list.indexOf(act[0]), n: list.length };
    });
    return best;
  }

  function capture() {
    try {
      var st = { t: Date.now(), x: window.scrollX, y: window.scrollY, sc: [] };
      var all = document.body.querySelectorAll("*");
      for (var i = 0; i < all.length && st.sc.length < 30; i++) {
        var e = all[i];
        if ((e.scrollTop || e.scrollLeft) && !ours(e)) {
          var p = pathOf(e);
          if (p) st.sc.push({ p: p, t: e.scrollTop, l: e.scrollLeft });
        }
      }
      var d = deck();
      if (d) st.deck = { p: pathOf(d.parent), i: d.i, n: d.n };
      sessionStorage.setItem(KEY, JSON.stringify(st));
    } catch (e) { /* storage full / blocked: nothing to restore, fine */ }
  }
  window.addEventListener("pagehide", capture);
  window.docsRestore = { capture: capture };

  var nav = performance.getEntriesByType && performance.getEntriesByType("navigation")[0];
  if (!nav || nav.type !== "reload") return;
  var st;
  try { st = JSON.parse(sessionStorage.getItem(KEY) || "null"); } catch (e) { st = null; }
  if (!st || Date.now() - st.t > 30 * 60 * 1000) return;

  function scrolls() {
    if (st.x || st.y) window.scrollTo(st.x, st.y);
    (st.sc || []).forEach(function (s) {
      var e = byPath(s.p);
      if (e) { e.scrollTop = s.t; e.scrollLeft = s.l; }
    });
  }
  function press(k) {
    var t = document.activeElement && document.activeElement !== document.documentElement ? document.activeElement : document.body;
    ["keydown", "keyup"].forEach(function (type) {
      t.dispatchEvent(new KeyboardEvent(type, { key: k, code: k, bubbles: true, cancelable: true }));
    });
  }
  function click(sel) { var b = document.querySelector(sel); if (b && !ours(b)) b.click(); }
  function goDeck() {
    if (!st.deck || !st.deck.i) return;
    var d = deck();
    if (!d || d.n !== st.deck.n) return; // not the same deck any more
    var ways = [
      function (fwd) { press(fwd ? "ArrowRight" : "ArrowLeft"); },
      function (fwd) { press(fwd ? "PageDown" : "PageUp"); },
      function (fwd) { click(fwd ? NEXT : PREV); }
    ];
    var w = 0;
    for (var guard = 0; guard < 500; guard++) {
      var cur = deck();
      if (!cur || cur.i === st.deck.i) return;
      var before = cur.i;
      ways[w](cur.i < st.deck.i);
      var after = deck();
      if (!after || after.i === before) { if (++w >= ways.length) return; } // this way doesn't move it
    }
  }
  function run() {
    goDeck();
    scrolls();
    setTimeout(scrolls, 300);   // images / fonts can still shift the layout
    setTimeout(scrolls, 1200);
  }
  if (document.readyState === "complete") setTimeout(run, 0);
  else window.addEventListener("load", function () { setTimeout(run, 0); });
})();

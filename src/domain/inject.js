// Shared script-injection logic — used by BOTH the dev server (injects into
// each HTTP response) and the export command (writes the tags into the files
// on disk). One heuristic, two destinations: a fix here applies to both.

// Splice dev scripts into HTML:
//  - reload client (dev only — nothing to reload in a static export)
//  - nav client (only the shell — a page with #docList)
//  - edit client (dev only; every doc EXCEPT the shell — inline WYSIWYG,
//    needs POST /__save__ so it's meaningless in a static export)
//  - mermaid-zoom (docs with Mermaid blocks OR standalone diagram SVGs:
//    <figure>, or .panzoom/.diagram/.zoomable — that don't already have pan/zoom)
// Detection is tag-context only: a page that merely *mentions* "id=\"docList\""
// or "mermaid-zoom" in prose (e.g. docs about this very package) must not
// be mistaken for a shell or for a page that ships its own pan/zoom.
// Every injected tag carries data-injected: the editor strips them before
// saving the page back to disk via /__save__.
//
// opts.staticMode: true for the export — defines window.DOCS_EXPORT (read by
// nav.js to pick /manifest.json and enter read-only mode) and drops the
// reload/edit clients. Static docs ALSO get a small bootstrap (in <head>,
// before anything renders): on a static host a deep link serves the raw doc
// — outside the shell's iframe, hence no sidebar. If we're the top window,
// bounce to the shell as /?p=<doc path>; the shell picks it up and opens it
// inside the iframe (see nav.js).
function deepLinkBootstrap() {
  return (
    '<script data-injected>try{if(window.top===window.self&&!window.frameElement&&location.pathname!=="/"&&/\\.html?$/i.test(location.pathname))' +
    'location.replace("/?p="+encodeURIComponent(decodeURIComponent(location.pathname.replace(/^\\/+/,""))+location.hash))}catch(e){}</scr' + "ipt>"
  );
}
function injectScripts(html, opts = {}) {
  const { staticMode = false, base = "" } = opts; // base: "" (single root) or "/<slug>" (manager)
  const isShell = /<[^>]+\bid\s*=\s*["']docList["']/i.test(html);
  if (staticMode && !isShell) {
    html = /<head[^>]*>/i.test(html)
      ? html.replace(/<head[^>]*>/i, (m) => m + deepLinkBootstrap())
      : deepLinkBootstrap() + html;
  }
  const tags = [];
  // dev clients read window.DOCS_BASE to prefix their /__... API calls.
  // MUST come before lib.js: lib.js snapshots window.DOCS_BASE into
  // BASE/BASE_N at load time (reload.js filters SSE events by BASE_N).
  // data-injected like every other tag: the editor strips them on save. (It
  // used to lack it, so each save baked one more copy into the file.)
  if (!staticMode && base) tags.push(`<script data-injected>window.DOCS_BASE=${JSON.stringify(base + "/")}</script>`);
  // the identity lib comes first — every other client consumes window.docsLib
  // (data-injected, so the editor strips it on save like all the rest)
  tags.push(`<script src="${base}/__docs__/lib.js" data-injected></script>`);
  if (staticMode) tags.push(`<script data-injected>window.DOCS_EXPORT=true</script>`);
  else tags.push(`<script src="${base}/__docs__/reload.js" data-injected></script>`);
  // desktop-shell bridge: Ctrl/middle-click → new tab in the Tauri host.
  // No-op in a normal browser (nobody listens for the messages).
  if (!staticMode) tags.push(`<script src="${base}/__docs__/tabs.js" data-injected defer></script>`);
  if (isShell) {
    // sidebar styles first, then the nav modules (they attach functions to
    // window.docsNav and define nothing on their own), then the boot file
    // that wires everything up. Export copies client/ → __docs__/ wholesale,
    // so nav/ + nav.css come along for free.
    tags.push(`<link rel="stylesheet" href="${base}/__docs__/nav.css" data-injected>`);
    for (const f of ["nav/util.js", "nav/icons.js", "nav/menu.js", "nav/rename.js", "nav/dnd.js", "nav/badges.js", "nav/tree.js"]) {
      tags.push(`<script src="${base}/__docs__/${f}" data-injected></script>`);
    }
    tags.push(`<script src="${base}/__docs__/nav.js" data-injected></script>`);
  }
  else if (!staticMode) {
    tags.push(`<script src="${base}/__docs__/edit.js" data-injected defer></script>`);
    // back to the same scroll position / slide after a reload (save, file
    // watcher, F5) — see client/restore.js
    tags.push(`<script src="${base}/__docs__/restore.js" data-injected defer></script>`);
    // pure diff core first — changes.js consumes window.DIFF; same defer flag,
    // diff.js immediately before changes.js so the order of execution holds
    tags.push(`<script src="${base}/__docs__/diff.js" data-injected defer></script>`);
    // change highlights: marks what's new/edited since the last visit (diff
    // vs the localStorage snapshot) — see client/changes.js
    tags.push(`<script src="${base}/__docs__/changes.js" data-injected defer></script>`);
  }
  const wantsZoom =
    /\bclass\s*=\s*["'][^"']*\bmermaid\b/.test(html) ||
    /<figure[\s>]/i.test(html) ||
    /class\s*=\s*["'][^"']*\b(panzoom|diagram|zoomable)\b/i.test(html);
  const hasOwnZoom = /<script[^>]+src\s*=\s*["'][^"']*(?:mermaid-zoom|svg-pan-zoom)/i.test(html);
  if (wantsZoom && !hasOwnZoom) {
    tags.push(`<script src="${base}/__docs__/mermaid-zoom.js" data-injected defer></script>`);
  }
  const block = tags.join("");
  return /<\/body>/i.test(html) ? html.replace(/<\/body>/i, block + "$&") : html + block;
}

module.exports = { injectScripts };

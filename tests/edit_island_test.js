// Edit-in-preview raw-HTML island regression test (system jsc, no deps).
// From the repo root:
//
//   JSC=/System/Library/Frameworks/JavaScriptCore.framework/Versions/Current/Helpers/jsc
//   $JSC test/edit_island_test.js
//
// nmp-edit.js registers a marked renderer override: a BLOCK-level html token
// renders inside <div class="nmp-raw-html"> — but only while
// window._nmpEditable is set for the render; buildView() then consumes the
// wrapper as a non-editable island instead of disabling editing for the
// whole document. This test verifies the override's contract without a DOM
// (nmp-edit.js itself needs one, so the override is registered here exactly
// as nmp-edit.js does — keep the two in sync):
//   1. editable OFF  -> output byte-identical to the plain pipeline,
//   2. editable ON   -> differs ONLY by wrapper tags, one per block html token,
//   3. inline html is never wrapped in either mode.
var RESOURCES = (typeof RESOURCES_DIR !== "undefined" ? RESOURCES_DIR : "resources") + "/";

globalThis.window = globalThis;
globalThis.console = { error: function () {}, warn: function () {} };
globalThis.katex = { renderToString: function (t) { return t; } };

load(RESOURCES + "marked-katex.min.js");
load(RESOURCES + "marked-footnote.min.js");
load(RESOURCES + "marked.min.js");
load(RESOURCES + "nmp-perf.js");
var __mk = markedKatex({ throwOnError: false });
window.__nmpFixKatexStart(__mk);
marked.use(__mk);
marked.use(markedFootnote());
marked.use({ hooks: { processAllTokens: function (t) { globalThis.__nmpLastTokens = t; return t; } } });
// — the exact override nmp-edit.js registers —
marked.use({
  renderer: {
    html(token) {
      if (token.block && window._nmpEditable) {
        return '<div class="nmp-raw-html">' + token.text + '</div>';
      }
      return false; // marked's default renderer
    },
  },
});

var WRAP_OPEN = '<div class="nmp-raw-html">';
var fails = 0;
function check(label, ok) { print((ok ? "PASS " : "FAIL ") + label); if (!ok) fails++; }

var doc = [
  "# Title", "",
  '<div style="text-align: center">',
  ' <custom-button href="https://x.y/">Download</custom-button>',
  "</div>", "",
  "A paragraph after the island with *emphasis*.", "",
  "> quoted text", "",
  '<p class="second">another raw block</p>', "",
  "Inline html stays <b>inline</b> and <em>unwrapped</em>.", "",
  "Final paragraph."
].join("\n");

window._nmpEditable = 0;
var off = marked.parse(doc, { gfm: true, breaks: false });
window._nmpEditable = 0;
var off2 = marked.parse(doc, { gfm: true, breaks: false });
window._nmpEditable = 1;
var on = marked.parse(doc, { gfm: true, breaks: false });

var blockHtml = 0;
(function count(toks) {
  toks.forEach(function (t) {
    if (t.type === "html" && t.block) blockHtml++;
    if (t.tokens) count(t.tokens);
    if (t.items) count(t.items);
  });
})(globalThis.__nmpLastTokens);

check("off-mode output is stable", off === off2);
check("off-mode has no wrappers", off.indexOf(WRAP_OPEN) < 0);
var wrappers = on.split(WRAP_OPEN).length - 1;
check("one wrapper per block html token (" + wrappers + "/" + blockHtml + ")",
      wrappers === blockHtml && blockHtml === 2);
check("on/off differ only by wrapper tags (exact length delta)",
      on.length === off.length + wrappers * (WRAP_OPEN.length + "</div>".length));
check("wrapper content is the token text verbatim",
      on.indexOf(WRAP_OPEN + '<div style="text-align: center">') >= 0 &&
      on.indexOf(WRAP_OPEN + '<p class="second">another raw block</p>') >= 0);
check("inline html never wrapped", on.indexOf("stays <b>inline</b>") >= 0);

// nmp-edit.js must still carry the same override and the island class.
var editSrc = read(RESOURCES + "nmp-edit.js");
check("nmp-edit.js registers the wrapper renderer",
      editSrc.indexOf("nmp-raw-html") >= 0 && editSrc.indexOf("token.block && window._nmpEditable") >= 0);
check("nmp-edit.js treats the wrapper as an island",
      editSrc.indexOf("c.contains('nmp-raw-html')") >= 0);

print(fails === 0 ? "ALL CHECKS PASS" : fails + " CHECK(S) FAILED");
if (fails) quit(1);

// Render-pipeline regression test: equivalence + parse-time linearity.
// Runs on the stock system jsc, zero dependencies. From the repo root:
//
//   JSC=/System/Library/Frameworks/JavaScriptCore.framework/Versions/Current/Helpers/jsc
//   $JSC -e 'var MODE="shipped"' test/render_perf_test.js
//   $JSC -e 'var MODE="fixed"'   test/render_perf_test.js
//
// "shipped" = the pipeline without resources/nmp-perf.js, "fixed" = with it,
// both in the exact registration order NppMarkdownPanel.mm's template uses.
// The sample hash and token count MUST be identical in both modes (the fix
// may only change speed, never output), and in "fixed" mode the timing rows
// must grow roughly linearly (~2x per size doubling). Guards the nmp-perf.js
// sticky-rule wrappers against future marked/marked-katex upgrades: if an
// upgrade recomposes rule.source at runtime or changes the inlineKatex
// extension shape, this test is what fails first.
var RESOURCES = (typeof RESOURCES_DIR !== "undefined" ? RESOURCES_DIR : "resources") + "/";

globalThis.window = globalThis;
globalThis.console = { error: function () { print("[console.error] " + Array.prototype.join.call(arguments, " ")); } };
// katex stub: real KaTeX's per-formula render cost is constant and not under test.
globalThis.katex = { renderToString: function (t, o) { return "<k d=" + (o && o.displayMode ? 1 : 0) + ">" + t + "</k>"; } };

load(RESOURCES + "marked-katex.min.js");
load(RESOURCES + "marked-footnote.min.js");
load(RESOURCES + "marked.min.js");
if (MODE === "fixed") load(RESOURCES + "nmp-perf.js");

var __mk = markedKatex({ throwOnError: false });
if (MODE === "fixed") {
  if (!window.__nmpFixKatexStart) { print("FAIL: __nmpFixKatexStart missing"); quit(1); }
  window.__nmpFixKatexStart(__mk);
}
marked.use(__mk);
marked.use(markedFootnote());
marked.use({ hooks: { processAllTokens: function (t) { globalThis.__nmpLastTokens = t; return t; } } });

var fails = 0;
function check(label, ok) { print((ok ? "PASS " : "FAIL ") + label); if (!ok) fails++; }

// --- correctness sample exercising every rule nmp-perf.js wraps ---
var sample = [
  "# Title", "",
  "Setext heading", "===", "",
  "Second setext", "---", "",
  "---", "", "***", "", "___", "",
  "> quote line 1", "> quote **bold**", ">> nested", "",
  "| a | b |", "|---|:--:|", "| 1 | $2 |", "| x | y |", "",
  "<div class=\"raw\">", "<p>html block</p>", "</div>", "",
  "<script>var x=1;</script>", "",
  "- item one", "- item two", "  continuation", "- [ ] task", "- [x] done", "",
  "1. ordered", "2. second", "",
  "Inline math $a_1 + b^2$ and display $$\\sum_{i=0}^n i$$ end.",
  "Prices: it costs $5 and then $7, plus $1,200 total.",
  "Code span with dollars: `$PATH and $HOME` stays literal.",
  "",
  "```sh", "echo $VAR", "```", "",
  "Escaped \\$5 dollar. Mid$word dollars. $x+y$ valid math.",
  "",
  "A footnote ref[^one] and another[^two].",
  "",
  "[^one]: First note with $e=mc^2$ math.",
  "[^two]: Second note", "    with continuation.",
  "",
  "Final paragraph.",
  "",
  "Autolinks back to back: www.example.com and www.example.org/x?a=1 end."
].join("\n");

// Reference fingerprint of the sample as rendered by marked 15.0.12 with the
// katex stub above. Both modes must produce exactly this; re-baseline it
// deliberately (run shipped mode, read the hash) after any vendored-lib bump.
var REF_HASH = -1058425528, REF_TOKENS = 34;

var html = marked.parse(sample, { gfm: true, breaks: false });
var h = 0;
for (var i = 0; i < html.length; i++) { h = (h * 31 + html.charCodeAt(i)) | 0; }
check("sample hash " + h + " == " + REF_HASH + " (MODE=" + MODE + ")", h === REF_HASH);
check("token count " + globalThis.__nmpLastTokens.length + " == " + REF_TOKENS,
      globalThis.__nmpLastTokens.length === REF_TOKENS);

// --- parse-time growth (fixed mode must stay ~linear) ---
function genProse(lines) {
  var out = [];
  for (var i = 0; i < lines; i++) {
    if (i % 5 === 4) { out.push(""); continue; }
    out.push("The quarterly report shows revenue of $" + (i % 97 + 3) +
      " per unit while *operating costs* ran about $" + (i % 53 + 1) +
      ",200 for segment " + i + " — see `ledger-" + i + "` and the prior note.");
  }
  return out.join("\n");
}
function timeParse(src) {
  var t0 = performance.now();
  marked.parse(src, { gfm: true, breaks: false });
  return performance.now() - t0;
}
var t2 = timeParse(genProse(2000));
var t8 = timeParse(genProse(8000));
print("prose-$ parse: 2000 lines " + t2.toFixed(1) + " ms, 8000 lines " + t8.toFixed(1) + " ms");
if (MODE === "fixed") {
  // 4x the size: linear ≈ 4x time; the quadratic pipeline measures ~15x.
  // 8x is a generous CI-noise bound that still fails hard on quadratic.
  check("fixed-mode growth factor " + (t8 / t2).toFixed(1) + "x <= 8x", t8 <= t2 * 8);
  check("fixed-mode 8000-line parse " + t8.toFixed(0) + " ms < 2000 ms", t8 < 2000);
}

print(fails === 0 ? "ALL CHECKS PASS (" + MODE + ")" : fails + " CHECK(S) FAILED");
if (fails) quit(1);

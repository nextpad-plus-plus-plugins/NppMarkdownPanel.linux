// nmp-perf.js — JavaScriptCore performance fixes for the preview page.
//
// FIX 1: marked v15's blockquote/hr/html/lheading/table block rules and the
// GFM inline `url` rule are '^'-anchored, so a FAILING match should be O(1).
// It is in V8 — but under JSC/YARR these patterns contain counted repetitions
// of groups ((?:-[\t ]*){3,}) or a backreference (<\/\1>) that fall off the
// fast path, losing the "anchored pattern cannot match later" bailout: the
// engine slides the start position over every remaining character, so a fail
// costs O(remaining source). marked tries the block rules once per block (and
// `url` once per inline token), making the whole parse O(blocks x length):
// measured 75 ms at 500 lines -> 17 s at 8000. A sticky ('y') clone attempted
// only at lastIndex=0 restores the O(1) fail (8000 lines ≈ 0.2 s) with
// identical matching. The wrapper object resets lastIndex before every use;
// marked's only call sites on these rules are .exec(s) and one .test(s).
(function () {
  try {
    function fastRule(re) {
      var sticky = new RegExp(re.source,
          re.flags.indexOf('y') >= 0 ? re.flags : re.flags + 'y');
      return {
        exec: function (s) { sticky.lastIndex = 0; return sticky.exec(s); },
        test: function (s) { sticky.lastIndex = 0; return sticky.test(s); },
        source: re.source,
        flags: re.flags
      };
    }
    var names = ['blockquote', 'hr', 'html', 'lheading', 'table'];
    [marked.Lexer.rules.block.normal, marked.Lexer.rules.block.gfm]
      .forEach(function (set) {
        if (!set) return;
        names.forEach(function (n) {
          if (set[n] instanceof RegExp) set[n] = fastRule(set[n]);
        });
      });
    // The GFM autolink `url` rule has the same O(n)-on-fail pathology and is
    // tried once per inline token on the remaining paragraph text — the
    // dominant cost on huge single paragraphs.
    [marked.Lexer.rules.inline.gfm, marked.Lexer.rules.inline.breaks]
      .forEach(function (set) {
        if (set && set.url instanceof RegExp) set.url = fastRule(set.url);
      });
  } catch (e) { console.error('[nmp-perf] rules', e); }
})();

// FIX 2b: marked-katex's inlineKatex.start() hook runs once per inline-text
// attempt and scans every '$' of the remaining paragraph with a substring
// copy + anchored regex each — O(tokens x $-count x span) on $-dense
// paragraphs. start() is only a hint telling marked where to cut the text
// token: the anchored tokenizer remains the decider, and a false positive
// merely splits a text token that marked re-merges (output verified
// byte-identical). Replace it with the cheapest scan — the earliest '$' at
// start-of-text or after a space, skipping '$$' runs. Installed by the
// template right after markedKatex() is constructed, before marked.use().
window.__nmpFixKatexStart = function (mk) {
  try {
    var ext = mk && mk.extensions &&
        mk.extensions.filter(function (e) { return e.name === 'inlineKatex'; })[0];
    if (!ext) return;
    ext.start = function (src) {
      var index = -1;
      for (;;) {
        index = src.indexOf('$', index + 1);
        if (index === -1) return;
        if (index === 0 || src.charCodeAt(index - 1) === 32) return index;
        while (src.charCodeAt(index + 1) === 36 /* '$' */) index++;
      }
    };
  } catch (e) { console.error('[nmp-perf] katex', e); }
};

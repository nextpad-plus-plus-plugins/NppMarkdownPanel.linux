/* NppMarkdownPanel edit-in-preview engine.
 *
 * Adapted from MD Notepad's preview editing engine (web/preview.js,
 * https://github.com/aideakit/mdnotepad — MIT, © 2026 aideakit, Mastrex,
 * Dmitri Koles). The idea is unchanged: the page never lets the browser
 * mutate the rendered HTML. Every keystroke in the preview is mapped through
 * a per-character source map onto the Markdown source, the page re-renders
 * the new source through the normal renderMarkdown() pipeline, and the whole
 * new text is posted to native code, which replaces only the changed bytes in
 * the editor as one undo step.
 *
 * Differences from the original (this page renders with a richer pipeline —
 * KaTeX, footnotes, alerts, task write-back, mermaid/squared diagrams):
 *  - No per-block marker elements: top-level lexer tokens are matched against
 *    #content's top-level children by order + tag shape. If the document
 *    contains anything we cannot match confidently (unexpected tags),
 *    editing is disabled for that render instead of risking a
 *    wrong-position edit.
 *  - KaTeX formulas, footnote refs/section, alert title rows, diagrams,
 *    the frontmatter block and raw-HTML blocks (wrapped in .nmp-raw-html by
 *    a renderer override while editing is on) are non-editable islands: they
 *    contribute no mapped characters and their DOM subtrees are excluded
 *    from the map.
 *  - Whitespace alignment rule: a shown space/newline/tab only matches the
 *    map's *current* character (never via lookahead) — renderer-inserted
 *    spaces (e.g. after task checkboxes) would otherwise shift the map.
 *  - Edits re-render the full document through renderMarkdown() (the page's
 *    one render path) instead of patching single blocks.
 */
(() => {
  'use strict';
  if (window.nmpEdit) return;

  const PHANTOM = '​'; // zero-width space: caret slot in empty heading/item
  const BLOCK_SELECTOR = 'p,h1,h2,h3,h4,h5,h6,li,td,th,pre,blockquote,dt,dd';
  const STRUCTURAL = new Set(['#document-fragment', 'ARTICLE', 'UL', 'OL', 'LI', 'BLOCKQUOTE', 'TABLE',
    'THEAD', 'TBODY', 'TFOOT', 'TR', 'DIV', 'DL', 'DETAILS', 'SECTION']);
  // Token types that contribute no editable characters. Beyond the original
  // set: KaTeX tokens (rendered as span forests), footnote machinery.
  const NO_TEXT_TOKENS = new Set(['space', 'hr', 'def', 'html', 'image', 'br', 'checkbox',
    'inlineKatex', 'blockKatex', 'footnoteRef', 'footnote', 'footnotes']);
  const ENTITY = /&(?:#\d{1,7}|#x[\da-f]{1,6}|[a-z][a-z\d]{1,31});/iy;
  const SEARCH_WINDOW = 64;
  const MATCH_LOOKAHEAD = 16;
  const HEADING_MARK = /^ {0,3}#{1,6}[ \t]*/;
  const ITEM_MARK = /^[ \t]*(?:[-*+]|\d{1,9}[.)])(?:[ \t]+\[[ xX]\])?[ \t]*/;

  const output = document.getElementById('content');

  const app = {
    enabled: false,      // window._nmpEditable from the last render
    mapOk: false,        // the current DOM↔source map is trustworthy
    mapReason: '',       // why not, when mapOk is false
    source: '',          // the document exactly as the editor has it
    pending: null,       // source offset of the empty paragraph made by Enter
    pendingCaret: null,  // caret for the in-flight local render
    capturedCaret: null, // caret captured before a native re-render
    localRender: false,  // renderMarkdown() was called by applyEdit
    composing: false,
    deferredDoc: null,
    caret: null,         // {src, node, offset}: where the last edit left the caret
  };

  const emptyView = () => ({
    norm: '', toRaw: null, blocks: [], index: [], length: 0, pendingNode: null,
  });
  let view = emptyView();

  const bridge = () => (window.webkit && window.webkit.messageHandlers)
    ? window.webkit.messageHandlers.nppmd : null;
  const tell = (msg) => { const b = bridge(); if (b) b.postMessage(msg); };

  // Top-level raw-HTML blocks used to disable editing for the whole document
  // (no way to match their sanitized DOM back to the token). Instead, render
  // each block-level html token inside an identifiable wrapper so buildView()
  // can consume it as an opaque non-editable island and keep the REST of the
  // document editable. Only when the feature is on (window._nmpEditable is
  // set per render, before renderMarkdown runs) — with it off, rendering
  // stays byte-identical to the plain pipeline, including the exporters.
  // Inline html tokens (token.block falsy) always fall through to marked's
  // default renderer. Registered last, so it wins the renderer chain.
  if (window.marked && marked.use) {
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
  }

  // ---------------------------------------------------------------- helpers

  // "\r\n" and "\r" become "\n" (as marked does); toRaw[i] is the offset in
  // the original text of normalized offset i.
  const normalize = (raw) => {
    if (raw.indexOf('\r') < 0) return { norm: raw, toRaw: null };
    const toRaw = new Int32Array(raw.length + 1);
    let n = 0;
    for (let i = 0; i < raw.length; i++) {
      toRaw[n++] = i;
      if (raw[i] === '\r' && raw[i + 1] === '\n') i++;
    }
    toRaw[n] = raw.length;
    return { norm: raw.replace(/\r\n?/g, '\n'), toRaw };
  };

  const decoder = document.createElement('textarea');
  const decodeEntity = (entity) => { decoder.innerHTML = entity; return decoder.value; };

  const diagramsActive = () => !!window.__squaredIntended || typeof mermaid !== 'undefined';
  const isMermaidLang = (lang) => (lang || '').trim().split(/\s+/)[0].toLowerCase() === 'mermaid';

  // Non-editable island roots (subtrees excluded from the text map).
  const isNoEditElement = (el) => {
    const c = el.classList;
    return c.contains('katex') || c.contains('katex-display') || c.contains('katex-mathml') ||
      c.contains('frontmatter') || c.contains('footnotes') || c.contains('md-alert-title') ||
      c.contains('nmp-raw-html') ||
      c.contains('mermaid') || c.contains('squared-diagram') || c.contains('squared-pending') ||
      el.tagName === 'INPUT' ||
      (el.tagName === 'SUP' && el.querySelector('a[data-footnote-ref]'));
  };

  // ------------------------------------------------------------- source map

  // The visible characters of one top-level token, each with its source
  // offset: [{ch, src, len}]. Direct port; the walk skips our extra
  // NO_TEXT_TOKENS and mermaid code fences (rendered as diagrams).
  const sourceChars = (token, start, norm) => {
    const out = [];
    const end = start + token.raw.length;
    let cursor = start;

    const find = (piece, from, limit) => {
      const at = norm.substring(from, Math.min(limit, from + SEARCH_WINDOW)).indexOf(piece);
      return at < 0 ? -1 : from + at;
    };
    const locate = (raw) => {
      if (!raw) return -1;
      const at = norm.indexOf(raw, cursor);
      return at >= 0 && at + raw.length <= end ? at : -1;
    };
    const pushText = (text, limit, decode) => {
      for (let k = 0; k < text.length;) {
        ENTITY.lastIndex = k;
        const entity = decode ? ENTITY.exec(text) : null;
        const piece = entity ? entity[0] : text[k];
        const shown = entity ? decodeEntity(piece) : piece;
        let at = find(piece, cursor, limit);
        let width = piece.length;
        if (at < 0 && entity) {
          at = find(shown, cursor, limit); // the source has the character itself
          width = shown.length;
        }
        for (let u = 0; u < shown.length; u++) {
          out.push({ ch: shown[u], src: at < 0 ? cursor : at, len: at < 0 || u > 0 ? 0 : width });
        }
        if (at >= 0) cursor = at + width;
        k += piece.length;
      }
    };
    const phantomAt = (src) => {
      let at = src;
      while (at < norm.length && (norm[at] === ' ' || norm[at] === '\t')) at++;
      out.push({ ch: PHANTOM, src: at, len: 0 });
    };

    const walk = (tok) => {
      const at = locate(tok.raw);
      const rawEnd = at >= 0 ? at + tok.raw.length : end;
      if (NO_TEXT_TOKENS.has(tok.type) ||
          (tok.type === 'code' && isMermaidLang(tok.lang) && diagramsActive())) {
        if (at >= 0) cursor = rawEnd;
        return;
      }
      if (at >= 0) cursor = at;
      if (tok.type === 'escape') {
        out.push({ ch: tok.text, src: at >= 0 ? at : cursor, len: at >= 0 ? tok.raw.length : 0 });
      } else if (tok.type === 'heading' && !tok.text.trim()) {
        phantomAt(cursor + (HEADING_MARK.exec(tok.raw) || [''])[0].length);
      } else if (tok.type === 'list_item' && !tok.text.trim()) {
        phantomAt(cursor + (ITEM_MARK.exec(tok.raw) || [''])[0].length);
      } else if (tok.type === 'table') {
        for (const cell of [...tok.header, ...tok.rows.flat()]) cell.tokens.forEach(walk);
      } else if (tok.type === 'list') {
        tok.items.forEach(walk);
      } else if (tok.tokens) {
        tok.tokens.forEach(walk);
      } else if (typeof tok.text === 'string') {
        const literal = tok.type === 'code' || tok.type === 'codespan';
        pushText(tok.text, rawEnd, !literal);
      }
      if (at >= 0 && rawEnd > cursor) cursor = rawEnd;
    };

    if (token.type === 'pending') phantomAt(start);
    else walk(token);
    return out;
  };

  // Document text nodes of one top-level element, excluding island subtrees
  // and the whitespace between block elements.
  const collectNodes = (rootEl) => {
    const nodes = [];
    const walker = document.createTreeWalker(rootEl, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        if (node.nodeType === Node.ELEMENT_NODE) {
          if (isNoEditElement(node) || node.getAttribute('contenteditable') === 'false' ||
              node.namespaceURI !== output.namespaceURI) {
            return NodeFilter.FILTER_REJECT;
          }
          return NodeFilter.FILTER_SKIP;
        }
        if (!node.data.length || (!node.data.trim() && STRUCTURAL.has(node.parentNode.nodeName))) {
          return NodeFilter.FILTER_REJECT;
        }
        return NodeFilter.FILTER_ACCEPT;
      },
    });
    for (let node = walker.nextNode(); node; node = walker.nextNode()) nodes.push(node);
    return nodes;
  };

  // Matches the shown text of one block with its source characters; unmatched
  // shown characters get len 0. Whitespace only matches the current map
  // character — renderer-inserted spaces must not consume a later real space.
  const align = (text, chars, base, src, len) => {
    let j = 0;
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      const look = /\s/.test(ch) ? 1 : MATCH_LOOKAHEAD;
      let k = -1;
      for (let t = j; t < Math.min(chars.length, j + look); t++) {
        if (chars[t].ch === ch) { k = t; break; }
      }
      if (k >= 0) {
        src[i] = chars[k].src - base;
        len[i] = chars[k].len;
        j = k + 1;
      } else {
        const next = chars[j] || chars[chars.length - 1];
        src[i] = (chars[j] ? next.src : next ? next.src + next.len : base) - base;
        len[i] = 0;
      }
    }
  };

  const makeBlock = (token, start, norm, el) => {
    const nodes = el ? collectNodes(el) : [];
    const text = nodes.map((node) => node.data).join('');
    const block = {
      type: token.type, raw: token.raw, token, start, el: el || null, nodes, text,
      src: new Int32Array(text.length), len: new Int32Array(text.length), index: 0, offset: 0, ix: -1,
    };
    align(text, sourceChars(token, start, norm), start, block.src, block.len);
    let at = 0;
    for (const node of nodes) {
      node.__md = { block, start: at, len: node.data.length };
      at += node.data.length;
    }
    return block;
  };

  // Expected top-level tag(s) per token type; null = produces no element.
  const expectedTag = (type) => {
    switch (type) {
      case 'heading': return /^H[1-6]$/;
      case 'paragraph': case 'text': return /^P$/;
      case 'code': return /^(PRE|DIV)$/;        // DIV once squared replaced it
      case 'list': return /^(UL|OL)$/;
      case 'table': return /^TABLE$/;
      case 'blockquote': return /^BLOCKQUOTE$/;
      case 'hr': return /^HR$/;
      case 'blockKatex': return /^.*$/;         // opaque island, any single element
      default: return null;
    }
  };
  const producesElement = (type) => expectedTag(type) !== null;

  // -------------------------------------------------------- building the view

  // Build the source map for the freshly rendered DOM. tokens come from the
  // single marked.lexer() call the page makes per render (the footnote
  // extension tolerates exactly one lex after each parse).
  const buildView = (md, tokens, content) => {
    view = emptyView();
    app.mapOk = false;
    if (!tokens) { app.mapReason = 'lexer unavailable'; return; }

    const { norm, toRaw } = normalize(md);
    view.norm = norm;
    view.toRaw = toRaw;
    const fmOffset = norm.length - content.replace(/\r\n?/g, '\n').length;

    // Phantom caret slots in empty headings / list items — added BEFORE the
    // blocks are built so collectNodes() picks them up (an empty <li>'s
    // phantom belongs to its list's block).
    for (const el of output.querySelectorAll('h1,h2,h3,h4,h5,h6,li')) {
      if (!el.textContent.trim() && !el.querySelector('img,svg,pre,ul,ol,input')) {
        el.append(document.createTextNode(PHANTOM));
      }
    }

    // Top-level DOM children that correspond to tokens (islands filtered out).
    const elements = [...output.children].filter((el) =>
      !(el.classList.contains('frontmatter') ||
        (el.tagName === 'SECTION' && el.classList.contains('footnotes')) ||
        el.classList.contains('md-pending')));

    // Token starts, their lexAll: raw located by indexOf from a moving cursor.
    // The footnote extension's aggregate token carries fake raw — no advance.
    let cursor = fmOffset;
    const entries = [];   // {token, start}
    for (const token of tokens) {
      if (token.type === 'footnotes') { entries.push({ token, start: -1 }); continue; }
      const at = norm.indexOf(token.raw, cursor);
      entries.push({ token, start: at >= 0 ? at : cursor });
      if (at >= 0) cursor = at + token.raw.length;
    }

    // Match element-producing tokens to DOM children in order. Consecutive
    // top-level 'text' tokens merge into a single <p>.
    let e = 0;
    const blocks = [];
    for (let i = 0; i < entries.length; i++) {
      const { token, start } = entries[i];
      if (token.type === 'html') {
        // Rendered inside a .nmp-raw-html wrapper (renderer override above):
        // consume that element as an opaque non-editable island. The token
        // contributes no editable characters (NO_TEXT_TOKENS), so the rest
        // of the document keeps a valid map. A content-bearing html token
        // with no wrapper would desync the element walk — disable, as before.
        const islandEl = elements[e];
        if (islandEl && islandEl.classList.contains('nmp-raw-html')) {
          e++;
          islandEl.setAttribute('contenteditable', 'false');
        } else if (token.text && token.text.trim()) {
          app.mapReason = 'raw HTML block (unwrapped)';
          return;
        }
        blocks.push(makeBlock(token, start, norm, null));
        continue;
      }
      if (!producesElement(token.type)) {
        blocks.push(makeBlock(token, start, norm, null));
        continue;
      }
      const group = [entries[i]];
      while (token.type === 'text' && i + 1 < entries.length && entries[i + 1].token.type === 'text') {
        group.push(entries[++i]);
      }
      const el = elements[e++];
      const want = expectedTag(token.type);
      if (!el || !want.test(el.tagName)) {
        app.mapReason = 'DOM/token mismatch at #' + (e - 1) + ' (' + token.type + ' vs ' +
          (el ? el.tagName : 'none') + ')';
        return;
      }
      if (group.length === 1) {
        blocks.push(makeBlock(token, start, norm, el));
      } else {
        // Merged text tokens: one block, chars concatenated.
        const merged = {
          type: 'text',
          raw: group.map((g) => g.token.raw).join(''),
          token: null, start: group[0].start,
        };
        const chars = [].concat(...group.map((g) => sourceChars(g.token, g.start, norm)));
        const nodes = collectNodes(el);
        const text = nodes.map((n) => n.data).join('');
        const block = {
          type: 'text', raw: merged.raw, token: group[0].token, start: merged.start, el, nodes, text,
          src: new Int32Array(text.length), len: new Int32Array(text.length), index: 0, offset: 0, ix: -1,
        };
        align(text, chars, merged.start, block.src, block.len);
        let at = 0;
        for (const node of nodes) {
          node.__md = { block, start: at, len: node.data.length };
          at += node.data.length;
        }
        blocks.push(block);
      }
    }
    if (e !== elements.length) { app.mapReason = 'unmatched DOM children (' + e + '/' + elements.length + ')'; return; }

    // Pending empty paragraph (made by Enter): synthesize its element + block.
    if (app.pending !== null) {
      const p = app.pending;
      let at = blocks.length;
      for (let i = 0; i < blocks.length; i++) {
        if (blocks[i].start > p) { at = i; break; }
      }
      const pendingEl = document.createElement('p');
      pendingEl.className = 'md-pending';
      pendingEl.textContent = PHANTOM;
      let refEl = null;
      for (let i = at; i < blocks.length && !refEl; i++) refEl = blocks[i].el;
      if (!refEl) refEl = output.querySelector('section.footnotes');
      output.insertBefore(pendingEl, refEl);
      blocks.splice(at, 0, makeBlock({ type: 'pending', raw: '' }, p, norm, pendingEl));
    }

    const index = [];
    let offset = 0;
    blocks.forEach((block, i) => {
      block.index = i;
      block.offset = offset;
      block.ix = block.text.length ? index.push(block) - 1 : -1;
      offset += block.text.length;
    });
    view.blocks = blocks;
    view.index = index;
    view.length = offset;
    const pendingBlock = blocks.find((b) => b.type === 'pending');
    view.pendingNode = pendingBlock && pendingBlock.nodes.length ? pendingBlock.nodes[0] : null;
    app.mapOk = true;
    app.mapReason = '';
  };

  // ---- positions in the shown text (direct ports)

  const locate = (pos) => {
    const index = view.index;
    let lo = 0, hi = index.length - 1, found = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (index[mid].offset <= pos) { found = mid; lo = mid + 1; } else { hi = mid - 1; }
    }
    if (found < 0) return null;
    const block = index[found];
    const i = pos - block.offset;
    return i < block.text.length ? { block, i } : null;
  };
  const chAt = (pos) => { const at = locate(pos); return at ? at.block.text[at.i] : ''; };
  const srcAt = (pos) => { const at = locate(pos); return at ? at.block.start + at.block.src[at.i] : view.norm.length; };
  const lenAt = (pos) => { const at = locate(pos); return at ? at.block.len[at.i] : 0; };
  const srcEnd = (pos) => srcAt(pos) + lenAt(pos);
  const tokenAt = (pos) => { const at = locate(pos); return at ? at.block.index : -1; };
  const nodeIn = (block, i) => block.nodes.find((node) => i >= node.__md.start && i < node.__md.start + node.__md.len);
  const nodeAt = (pos) => { const at = locate(pos); return at ? nodeIn(at.block, at.i) : null; };
  const closestBlock = (node) => {
    const element = node.nodeType === Node.ELEMENT_NODE ? node : node.parentElement;
    return (element && element.closest(BLOCK_SELECTOR)) || output;
  };
  const blockElAt = (pos) => { const node = nodeAt(pos); return node ? closestBlock(node) : null; };
  const posOf = (node) => node.__md.block.offset + node.__md.start;

  // ---------------------------------------------------- caret and selection

  const recordedText = {
    acceptNode: (node) => (node.__md && node.__md.block.nodes.includes(node)
      ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP),
  };

  const pointToText = (container, offset) => {
    if (container.nodeType === Node.TEXT_NODE && container.__md) {
      return { pos: posOf(container) + Math.min(offset, container.__md.len), after: offset > 0 };
    }
    const walker = document.createTreeWalker(output, NodeFilter.SHOW_TEXT, recordedText);
    const anchor = container.childNodes[offset] || null;
    let previous, next;
    if (anchor) {
      walker.currentNode = anchor;
      next = anchor.__md ? anchor : walker.nextNode();
      walker.currentNode = anchor;
      previous = walker.previousNode();
    } else {
      let last = container;
      while (last.lastChild) last = last.lastChild;
      walker.currentNode = last;
      previous = last.__md ? last : walker.previousNode();
      walker.currentNode = last;
      next = walker.nextNode();
    }
    const block = closestBlock(container);
    if (previous && (!next || block.contains(previous))) {
      return { pos: posOf(previous) + previous.__md.len, after: true };
    }
    return next ? { pos: posOf(next), after: false } : { pos: view.length, after: true };
  };

  const readSelection = () => {
    const selection = window.getSelection();
    if (!selection.rangeCount) return null;
    const range = selection.getRangeAt(0);
    if (!output.contains(range.startContainer) || !output.contains(range.endContainer)) return null;
    const a = pointToText(range.startContainer, range.startOffset);
    const b = range.collapsed ? a : pointToText(range.endContainer, range.endOffset);
    const block = closestBlock(range.startContainer);
    return {
      a, b,
      collapsed: b.pos <= a.pos,
      block,
      inPending: range.collapsed && block.classList.contains('md-pending'),
      node: range.startContainer,
      offset: range.startOffset,
    };
  };

  const insertionPoint = ({ pos, after }) => {
    const n = view.length;
    if (!n) return view.norm.length;
    if ((after && pos > 0) || pos >= n) return srcEnd(Math.min(pos, n) - 1);
    return srcAt(pos);
  };

  const sourceRange = (a, b) => {
    let s = Infinity, e = -Infinity;
    const at = locate(a);
    if (!at) return null;
    let { block, i } = at;
    for (let pos = a; pos < b; pos++, i++) {
      while (block && i >= block.text.length) {
        block = view.index[block.ix + 1];
        i = 0;
      }
      if (!block) break;
      const src = block.start + block.src[i];
      s = Math.min(s, src);
      e = Math.max(e, src + block.len[i]);
    }
    return s <= e ? { s, e } : null;
  };

  const currentSourceCaret = () => {
    const selection = readSelection();
    return selection ? insertionPoint(selection.b) : null;
  };

  const placeCaret = (pos) => {
    if (view.pendingNode) { setCaret(view.pendingNode, 1); return; }
    const index = view.index;
    if (!index.length) return;
    let lo = 0, hi = index.length - 1, k = 0;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (index[mid].start <= pos) { k = mid; lo = mid + 1; } else { hi = mid - 1; }
    }
    const chars = [];
    for (const block of index.slice(Math.max(0, k - 1), k + 2)) {
      for (let i = 0; i < block.text.length; i++) {
        chars.push({ block, i, src: block.start + block.src[i], len: block.len[i], ch: block.text[i] });
      }
    }
    const findLast = (test) => {
      for (let c = chars.length - 1; c >= 0; c--) if (test(chars[c])) return chars[c];
      return null;
    };
    let after = true;
    let found = findLast((c) => c.len > 0 && c.src + c.len === pos) ||
      chars.find((c) => c.ch === PHANTOM && c.src === pos);
    if (!found) {
      found = chars.find((c) => c.len > 0 && c.src === pos);
      after = !found;
    }
    if (!found) found = findLast((c) => c.len > 0 && c.src + c.len < pos);
    if (!found) { found = chars[0]; after = false; }
    if (!found) return;
    const node = nodeIn(found.block, found.i);
    if (node) setCaret(node, found.i - node.__md.start + (after ? 1 : 0));
  };

  const setCaret = (node, offset) => {
    const selection = window.getSelection();
    const range = document.createRange();
    range.setStart(node, Math.min(offset, node.length));
    range.collapse(true);
    selection.removeAllRanges();
    selection.addRange(range);
  };

  // ------------------------------------------------------------------ edits

  const caretSource = (selection) => {
    const c = app.caret;
    if (c && selection.collapsed && selection.node === c.node && selection.offset === c.offset) {
      return c.src;
    }
    return insertionPoint(selection.a);
  };

  const EOLS = ['\r\n', '\r', '\n'];
  const docEol = () => EOLS[window._nmpEolMode] ?? '\n';

  const applyEdit = (s, e, text, { caret = s + text.length, pending = null } = {}) => {
    const raw = (p) => (view.toRaw ? view.toRaw[Math.min(p, view.toRaw.length - 1)] : p);
    const next = app.source.slice(0, raw(s)) + text.replace(/\n/g, docEol()) + app.source.slice(raw(e));
    app.pending = pending;
    app.pendingCaret = caret;
    app.localRender = true;
    try { renderMarkdown(next); } finally { app.localRender = false; app.pendingCaret = null; }
    tell({ type: 'edit', text: next });
  };

  const clean = (text) => text.replace(/\r\n?/g, '\n').split(PHANTOM).join('');

  const insertText = (data, selection) => {
    const text = clean(data);
    if (selection.inPending) {
      const p = app.pending;
      const norm = view.norm;
      const head = norm.slice(Math.max(0, p - 200), p);
      const rest = norm.slice(p, p + 200);
      const before = p === 0 || /\n[ \t]*\n[ \t]*$/.test(head) ? '' : /\n[ \t]*$/.test(head) ? '\n' : '\n\n';
      const after = /^[ \t]*(\n[ \t]*\n|$)/.test(rest) ? '' : /^[ \t]*\n/.test(rest) ? '\n' : '\n\n';
      applyEdit(p, p, before + text + after, { caret: p + before.length + text.length });
      return;
    }
    if (!selection.collapsed) {
      const range = sourceRange(selection.a.pos, selection.b.pos);
      if (range) applyEdit(range.s, range.e, text);
      return;
    }
    const p = caretSource(selection);
    const nextToPhantom = chAt(selection.a.pos - 1) === PHANTOM || chAt(selection.a.pos) === PHANTOM;
    const space = nextToPhantom && p > 0 && !/[ \t]/.test(view.norm[p - 1]) ? ' ' : '';
    applyEdit(p, p, space + text);
  };

  // Tokens strictly between two top-level tokens must hold no real source for
  // their blocks to be joined — keeps one keypress from deleting a diagram,
  // rule, footnote definition or raw HTML standing between two paragraphs.
  const onlyBlankBetween = (t1, t2) => {
    for (let t = Math.min(t1, t2) + 1; t < Math.max(t1, t2); t++) {
      const block = view.blocks[t];
      if (block && block.type !== 'space' && block.type !== 'pending' && block.type !== 'footnotes') {
        return false;
      }
    }
    return true;
  };

  const isCell = (element) => element && (element.nodeName === 'TD' || element.nodeName === 'TH');

  const joinBlocks = (first, second) => {
    if (first < 0 || second >= view.length || isCell(blockElAt(first)) || isCell(blockElAt(second))) return;
    if (!onlyBlankBetween(tokenAt(first), tokenAt(second))) return;
    let a = first;
    while (a > 0 && lenAt(a) === 0 && chAt(a) !== PHANTOM) a--;
    const s = srcEnd(a);
    const e = srcAt(second);
    if (e > s) applyEdit(s, e, '', { caret: s });
  };

  const removeEmptyBlock = (phantom) => {
    if (view.pendingNode && nodeAt(phantom) === view.pendingNode) {
      app.pending = null;
      const at = srcAt(phantom);
      app.pendingCaret = at;
      app.localRender = true;
      try { renderMarkdown(app.source); } finally { app.localRender = false; app.pendingCaret = null; }
      return;
    }
    const s = phantom > 0 ? srcEnd(phantom - 1) : 0;
    const e = srcAt(phantom);
    if (e > s && (phantom === 0 || onlyBlankBetween(tokenAt(phantom - 1), tokenAt(phantom)))) {
      applyEdit(s, e, '', { caret: s });
    }
  };

  const charWidth = (pos, forward) => {
    const code = chAt(forward ? pos : pos - 1).charCodeAt(0);
    if (forward) return code >= 0xd800 && code <= 0xdbff ? 2 : 1;
    return code >= 0xdc00 && code <= 0xdfff ? 2 : 1;
  };

  const deleteText = (forward, event, selection) => {
    if (!selection.collapsed) {
      const range = sourceRange(selection.a.pos, selection.b.pos);
      if (range) applyEdit(range.s, range.e, '', { caret: range.s });
      return;
    }
    const type = event.inputType;
    if (type !== 'deleteContentBackward' && type !== 'deleteContentForward') {
      const target = event.getTargetRanges()[0];
      if (target) {
        const a = pointToText(target.startContainer, target.startOffset).pos;
        const b = pointToText(target.endContainer, target.endOffset).pos;
        const range = b > a ? sourceRange(a, b) : null;
        if (range) { applyEdit(range.s, range.e, '', { caret: range.s }); return; }
      }
    }
    const a = selection.a.pos;
    if (!forward) {
      if (a === 0) return;
      if (chAt(a - 1) === PHANTOM) removeEmptyBlock(a - 1);
      else if (a < view.length && chAt(a) === PHANTOM && blockElAt(a) === selection.block) removeEmptyBlock(a);
      else if (blockElAt(a - 1) !== selection.block) joinBlocks(a - 1, a);
      else {
        const range = sourceRange(a - charWidth(a, false), a);
        if (range) applyEdit(range.s, range.e, '', { caret: range.s });
      }
      return;
    }
    if (a >= view.length) return;
    if (chAt(a) === PHANTOM) removeEmptyBlock(a);
    else if (a > 0 && blockElAt(a) !== selection.block) joinBlocks(a - 1, a);
    else {
      const range = sourceRange(a, a + charWidth(a, true));
      if (range) applyEdit(range.s, range.e, '', { caret: range.s });
    }
  };

  const listMarkerAt = (pos) => {
    const norm = view.norm;
    let lineStart = norm.lastIndexOf('\n', pos - 1) + 1;
    for (let tries = 0; tries < 50 && lineStart >= 0; tries++) {
      const nl = norm.indexOf('\n', lineStart);
      const line = norm.slice(lineStart, nl < 0 ? norm.length : nl);
      const m = /^((?:[ \t]*>[ \t]?)*)([ \t]*)([-*+]|(\d{1,9})([.)]))([ \t]+|$)(\[[ xX]\][ \t]*)?/.exec(line);
      if (m) {
        const marker = m[4] !== undefined ? `${Number(m[4]) + 1}${m[5]}` : m[3];
        return { lineStart, quote: m[1], indent: m[2], marker, gap: m[6] || ' ', task: !!m[7], line };
      }
      if (lineStart === 0) break;
      lineStart = norm.lastIndexOf('\n', lineStart - 2) + 1;
    }
    return null;
  };

  const newLine = (hard, selection) => {
    const block = selection.block;
    if (isCell(block)) return;
    const norm = view.norm;
    let s, e;
    if (selection.collapsed) {
      s = e = caretSource(selection);
    } else {
      const range = sourceRange(selection.a.pos, selection.b.pos);
      if (!range) return;
      ({ s, e } = range);
    }
    const lineStart = norm.lastIndexOf('\n', s - 1) + 1;
    const quote = (/^(?:[ \t]*>[ \t]?)+/.exec(norm.slice(lineStart, s)) || [''])[0];

    if (block.closest('pre')) { applyEdit(s, e, `\n${quote}`); return; }
    if (hard) { applyEdit(s, e, `  \n${quote}`); return; }
    if (selection.inPending) return;

    const a = selection.a.pos;
    const atStart = selection.collapsed && (a === 0 || blockElAt(a - 1) !== block);
    const atEnd = selection.collapsed && (a >= view.length || blockElAt(a) !== block ||
      (chAt(a) === PHANTOM && a + 1 >= view.length));
    const item = block.closest('li') ? listMarkerAt(s) : null;

    if (item) {
      const empty = !block.textContent.split(PHANTOM).join('').trim();
      if (empty) {
        const nl = norm.indexOf('\n', item.lineStart);
        const lineEnd = nl < 0 ? norm.length : nl;
        applyEdit(item.lineStart, lineEnd, '', { pending: item.lineStart, caret: item.lineStart });
        return;
      }
      applyEdit(s, e, `\n${item.quote}${item.indent}${item.marker}${item.gap}${item.task ? '[ ] ' : ''}`);
      return;
    }
    if (atEnd && !quote) {
      app.pending = s;
      app.pendingCaret = s;
      app.localRender = true;
      try { renderMarkdown(app.source); } finally { app.localRender = false; app.pendingCaret = null; }
      tellPendingNoop();
      return;
    }
    if (atStart && !quote && chAt(a) !== PHANTOM) {
      app.pending = lineStart;
      app.pendingCaret = lineStart;
      app.localRender = true;
      try { renderMarkdown(app.source); } finally { app.localRender = false; app.pendingCaret = null; }
      tellPendingNoop();
      return;
    }
    applyEdit(s, e, quote ? `\n${quote.trimEnd()}\n${quote}` : '\n\n');
  };
  // A pending paragraph changes no source — nothing to send to native.
  const tellPendingNoop = () => {};

  const wrapSelection = (mark, selection) => {
    if (selection.collapsed) return;
    const range = sourceRange(selection.a.pos, selection.b.pos);
    if (range) {
      const [, lead, inner, trail] = /^(\s*)([\s\S]*?)(\s*)$/.exec(view.norm.slice(range.s, range.e));
      if (!inner) return;
      const text = lead + mark + inner + mark + trail;
      applyEdit(range.s, range.e, text, { caret: range.s + text.length - trail.length });
    }
  };

  // Applies whatever the browser changed itself (IME composition) by
  // comparing the shown text with the last render.
  const syncFromDom = () => {
    const now = view.blocks.map((b) => (b.el ? collectNodes(b.el).map((n) => n.data).join('') : '')).join('');
    const old = view.blocks.map((b) => b.text).join('');
    if (now === old) return;
    let p = 0;
    while (p < now.length && p < old.length && now[p] === old[p]) p++;
    let q = 0;
    while (q < now.length - p && q < old.length - p && now[now.length - 1 - q] === old[old.length - 1 - q]) q++;
    const text = clean(now.slice(p, now.length - q));
    const range = old.length - q > p ? sourceRange(p, old.length - q) : null;
    if (range) applyEdit(range.s, range.e, text);
    else {
      const at = insertionPoint({ pos: p, after: p > 0 });
      applyEdit(at, at, text);
    }
  };

  // ------------------------------------------------------------- UI events

  const isActive = () => app.enabled && app.mapOk;
  const isEditing = () => isActive() && document.hasFocus() && document.activeElement === output;

  // A bug in the edit path must never silently eat keystrokes: report it,
  // mark the map invalid (read-only) and let the next render rebuild it.
  const reportFailure = (where, error) => {
    app.mapOk = false;
    app.mapReason = where + ': ' + (error && error.message ? error.message : String(error));
    tell({ type: 'editState', enabled: !!app.enabled, mapOk: false, reason: app.mapReason });
  };

  output.addEventListener('beforeinput', (event) => {
    if (!isActive()) {
      if (app.enabled) event.preventDefault();   // enabled but map invalid: read-only
      return;
    }
    const type = event.inputType;
    if (type === 'insertCompositionText') return; // cannot be cancelled; applied on compositionend
    event.preventDefault();
    try {
      handleInput(event, type);
    } catch (error) {
      reportFailure('beforeinput ' + type, error);
    }
  });

  const handleInput = (event, type) => {
    const selection = readSelection();
    if (!selection) return;
    if (type === 'insertText' || type === 'insertReplacementText' || type === 'insertFromPaste' ||
        type === 'insertFromYank') {
      const data = event.data ?? (event.dataTransfer && event.dataTransfer.getData('text/plain'));
      if (data) insertText(data, selection);
    } else if (type === 'insertParagraph') {
      newLine(false, selection);
    } else if (type === 'insertLineBreak') {
      newLine(true, selection);
    } else if (type.startsWith('delete') && type !== 'deleteByDrag') {
      deleteText(type.endsWith('Forward'), event, selection);
    } else if (type === 'formatBold') {
      wrapSelection('**', selection);
    } else if (type === 'formatItalic') {
      wrapSelection('*', selection);
    } else if (type === 'formatStrikeThrough') {
      wrapSelection('~~', selection);
    } else if (type === 'historyUndo') {
      tell({ type: 'undo' });
    } else if (type === 'historyRedo') {
      tell({ type: 'redo' });
    }
  };

  output.addEventListener('compositionstart', () => { app.composing = true; });
  output.addEventListener('compositionend', () => {
    app.composing = false;
    if (isActive()) syncFromDom();
    if (app.deferredDoc !== null) {
      const doc = app.deferredDoc;
      app.deferredDoc = null;
      renderMarkdown(doc);
    }
  });

  // Phantoms are invisible characters; they must not reach the clipboard.
  const copySelection = (event) => {
    if (!isActive()) return;   // normal copy path when not editing
    const text = window.getSelection().toString().split(PHANTOM).join('');
    event.clipboardData.setData('text/plain', text);
    event.preventDefault();
  };
  output.addEventListener('copy', copySelection);
  output.addEventListener('cut', (event) => {
    if (!isActive()) { event.preventDefault(); return; }
    copySelection(event);
    const selection = readSelection();
    if (selection && !selection.collapsed) {
      deleteText(false, { inputType: 'deleteByCut', getTargetRanges: () => [] }, selection);
    }
  });

  // Cmd+B/I wrap, Cmd+Z/Shift+Cmd+Z/Cmd+Y forward undo/redo to the editor.
  // event.code is the physical key (layout-independent).
  document.addEventListener('keydown', (event) => {
    if (!event.metaKey || event.altKey || event.ctrlKey) return;
    if (!isEditing()) return;
    const key = event.code;
    if (key === 'KeyZ' || key === 'KeyY') {
      event.preventDefault();
      tell({ type: key === 'KeyY' || event.shiftKey ? 'redo' : 'undo' });
    } else if ((key === 'KeyB' || key === 'KeyI') && !event.shiftKey) {
      event.preventDefault();
      const selection = readSelection();
      if (selection) wrapSelection(key === 'KeyB' ? '**' : '*', selection);
    }
  });

  // While editable, a plain click places the caret; Cmd+click follows the
  // link through the native navigation policy (browser / editor / blocked).
  document.addEventListener('click', (event) => {
    if (!isActive()) return;
    const link = event.target.closest && event.target.closest('#content a[href]');
    if (!link) return;
    event.preventDefault();
    if (!event.metaKey) return;
    try { window.location.href = new URL(link.getAttribute('href'), document.baseURI).href; }
    catch (e) { /* unresolvable href — ignore */ }
  }, true);

  // ------------------------------------------------- render pipeline hooks

  let lastState = '';
  const reportState = () => {
    const state = (app.enabled ? 'on' : 'off') + '|' + (app.mapOk ? 'ok' : app.mapReason);
    if (state !== lastState) {
      lastState = state;
      tell({ type: 'editState', enabled: !!app.enabled, mapOk: !!app.mapOk, reason: app.mapReason });
    }
  };

  window.nmpEdit = {
    isActive,
    isEditing,

    // Called at the top of renderMarkdown(). Returns true when the render
    // must be deferred (IME composition in progress — replacing the DOM now
    // would destroy the composition). Captures the caret so a native-driven
    // re-render keeps the editing position.
    beforeRender(md) {
      if (!app.localRender && app.composing) {
        app.deferredDoc = md;
        return true;
      }
      app.capturedCaret = (!app.localRender && isEditing()) ? currentSourceCaret() : null;
      if (!app.localRender) app.pending = null;
      app.mapOk = false;
      return false;
    },

    // Called at the end of renderMarkdown(). Rebuilds the source map from
    // the fresh DOM and restores the caret.
    afterRender(md, tokens, content) {
      app.enabled = !!window._nmpEditable;
      app.source = md;
      app.caret = null;
      if (!app.enabled) {
        view = emptyView();
        app.mapOk = false;
        if (output.getAttribute('contenteditable') === 'true') {
          output.setAttribute('contenteditable', 'false');
        }
        reportState();
        return;
      }
      buildView(md, tokens, content);
      output.setAttribute('contenteditable', 'true');
      output.setAttribute('spellcheck', 'false');
      const caret = app.pendingCaret !== null ? app.pendingCaret : app.capturedCaret;
      app.capturedCaret = null;
      if (app.mapOk && caret !== null && caret !== undefined) {
        placeCaret(caret);
        const selection = window.getSelection();
        if (selection.rangeCount) {
          app.caret = { src: caret, node: selection.focusNode, offset: selection.focusOffset };
        }
      }
      reportState();
    },

    // Search-highlight runs split text nodes; the stored node references go
    // stale. Rebuild the per-block node lists + alignment from the DOM.
    refreshNodes() {
      if (!app.enabled || !app.mapOk) return;
      for (const block of view.blocks) {
        if (!block.el) continue;
        const nodes = collectNodes(block.el);
        const text = nodes.map((n) => n.data).join('');
        if (text !== block.text) { app.mapOk = false; app.mapReason = 'DOM changed outside edits'; reportState(); return; }
        block.nodes = nodes;
        let at = 0;
        for (const node of nodes) {
          node.__md = { block, start: at, len: node.data.length };
          at += node.data.length;
        }
      }
    },
  };
})();

/* NppMarkdownPanel formatted-copy snapshot.
 * Adapted from Markdown_with_Mermaid's selection.js copy flow (MIT, Artyom
 * Nikiforov/rhyots). Clones the rendered #content, freezes a fixed list of
 * computed styles inline (so rich-paste targets like Word/Mail keep table
 * borders, code backgrounds and colors without our stylesheet), embeds local
 * images as data URIs (in-page fetch(file:) — the CSP allows connect-src
 * file:), rasterizes diagram SVGs to PNG, and returns { html, text } for the
 * native pasteboard writer. Injected at copy time, never into the preview.
 */
(() => {
  'use strict';
  const PROPS = ['color','background-color','font-family','font-size','font-weight','font-style',
    'text-decoration','line-height','text-align','vertical-align','white-space',
    'border-top','border-right','border-bottom','border-left','border-collapse',
    'padding-top','padding-right','padding-bottom','padding-left',
    'margin-top','margin-bottom','list-style-type'];
  const SVG_NS = 'http://www.w3.org/2000/svg';

  const readBlobAsDataUri = blob => new Promise((resolve, reject) => {
    const fr = new FileReader();
    fr.onloadend = () => typeof fr.result === 'string' ? resolve(fr.result) : reject(new Error('read failed'));
    fr.onerror = () => reject(new Error('read failed'));
    fr.readAsDataURL(blob);
  });

  // WebKit serves file: fetches without a media type (application/octet-stream),
  // which paste targets refuse to sniff — rewrite the data URI's MIME from the
  // source URL's extension.
  const EXT_MIME = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif',
    webp: 'image/webp', svg: 'image/svg+xml', bmp: 'image/bmp', tiff: 'image/tiff', heic: 'image/heic' };
  function fixDataUriMime(dataUri, url) {
    const m = dataUri.match(/^data:([^;,]*)/);
    if (m && /^image\//i.test(m[1])) return dataUri;
    const ext = (url.split(/[?#]/)[0].split('.').pop() || '').toLowerCase();
    return dataUri.replace(/^data:[^;,]*/, 'data:' + (EXT_MIME[ext] || 'image/png'));
  }

  // Serialize the live SVG (mermaid/squared diagrams carry their own embedded
  // <style>), decode it as an Image and draw to canvas → PNG <img>. The data:
  // source keeps the canvas untainted.
  async function rasterizeSvg(svg) {
    const clone = svg.cloneNode(true), box = clone.viewBox.baseVal;
    clone.setAttribute('xmlns', SVG_NS);
    const rect = svg.getBoundingClientRect();
    const w = Math.ceil(box.width || rect.width || 680), h = Math.ceil(box.height || rect.height || 400);
    clone.setAttribute('width', String(w)); clone.setAttribute('height', String(h));
    const source = 'data:image/svg+xml;base64,' +
      btoa([...new TextEncoder().encode(new XMLSerializer().serializeToString(clone))].map(c => String.fromCharCode(c)).join(''));
    const image = new Image();
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('timeout')), 15000);
      image.onload = () => { clearTimeout(timer); resolve(); };
      image.onerror = () => { clearTimeout(timer); reject(new Error('decode failed')); };
      image.src = source;
    });
    const factor = Math.min(1, 1200 / image.naturalWidth, 1600 / image.naturalHeight);
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(image.naturalWidth * factor));
    canvas.height = Math.max(1, Math.round(image.naturalHeight * factor));
    canvas.getContext('2d').drawImage(image, 0, 0, canvas.width, canvas.height);
    const result = document.createElement('img');
    result.src = canvas.toDataURL('image/png'); result.alt = 'Diagram';
    const display = Math.min(1, 680 / canvas.width);
    result.width = Math.max(1, Math.round(canvas.width * display));
    result.height = Math.max(1, Math.round(canvas.height * display));
    result.style.maxWidth = '100%';
    return result;
  }

  window.nmpFormattedCopy = async function() {
    // Snapshot at 100% zoom so frozen px sizes are stable regardless of the
    // preview zoom baked into the shared template.
    document.body.style.zoom = '100%';
    const content = document.getElementById('content');

    // 1) Clone + freeze computed styles (parallel walk: identical DOM order).
    const origs = [content, ...content.querySelectorAll('*')];
    const clone = content.cloneNode(true);
    const copies = [clone, ...clone.querySelectorAll('*')];
    for (let i = 0; i < origs.length; i++) {
      const o = origs[i], c = copies[i];
      if (o.namespaceURI === SVG_NS) continue;          // diagrams become PNG below
      if (o.tagName === 'INPUT' && o.type === 'checkbox') c.toggleAttribute('checked', o.checked);
      const css = getComputedStyle(o);
      for (const p of PROPS) c.style.setProperty(p, css.getPropertyValue(p));
    }

    // 2) Math: KaTeX's span forest needs its stylesheet — paste targets don't
    // have it, so replace each formula with its TeX source in italics (same
    // degrade as the DOCX export). Filter keeps only outermost math roots.
    const MATH = '.katex-display, .katex';
    const mathRoots = els => [...els.querySelectorAll(MATH)]
      .filter(e => !(e.parentElement && e.parentElement.closest(MATH)));
    const origMath = mathRoots(content), cloneMath = mathRoots(clone);
    for (let i = 0; i < origMath.length; i++) {
      const a = origMath[i].querySelector('annotation[encoding="application/x-tex"]');
      const tex = ((a ? a.textContent : origMath[i].textContent) || '').replace(/\s+/g, ' ');
      const span = document.createElement('span');
      span.style.fontStyle = 'italic';
      span.textContent = tex;
      if (origMath[i].classList.contains('katex-display')) {
        // A block-level span (a <p> here could nest inside the enclosing <p>).
        const block = document.createElement('span');
        block.style.cssText = 'display:block;text-align:center;';
        block.appendChild(span);
        cloneMath[i].replaceWith(block);
      } else {
        cloneMath[i].replaceWith(span);
      }
    }

    // 3) Images: fix display size, embed file: sources as data URIs.
    const origImgs = [...content.querySelectorAll('img')];
    const cloneImgs = [...clone.querySelectorAll('img')];
    for (let i = 0; i < origImgs.length; i++) {
      const o = origImgs[i], c = cloneImgs[i];
      const css = getComputedStyle(o);
      c.setAttribute('width',  String(Math.max(1, Math.round(parseFloat(css.width)  || o.naturalWidth  || 1))));
      c.setAttribute('height', String(Math.max(1, Math.round(parseFloat(css.height) || o.naturalHeight || 1))));
      const src = o.currentSrc || o.src || '';
      if (!src || src.startsWith('data:')) continue;
      if (/^https?:/i.test(src)) { c.src = src; continue; }   // remote: keep the URL
      try {
        const resp = await fetch(src);
        c.src = fixDataUriMime(await readBlobAsDataUri(await resp.blob()), src);
      } catch (_) {
        c.replaceWith(document.createTextNode('[Image unavailable: ' + (o.alt || 'Image') + ']'));
      }
    }

    // 4) Diagrams: rasterize the live SVGs, replace the clone's holders.
    const DIAGRAMS = 'pre.mermaid, .squared-diagram';
    const origDiagrams = [...content.querySelectorAll(DIAGRAMS)];
    const cloneDiagrams = [...clone.querySelectorAll(DIAGRAMS)];
    for (let i = 0; i < origDiagrams.length; i++) {
      const svg = origDiagrams[i].querySelector('svg');
      if (!svg) continue;
      try {
        const p = document.createElement('p');
        p.appendChild(await rasterizeSvg(svg));
        cloneDiagrams[i].replaceWith(p);
      } catch (_) {
        cloneDiagrams[i].replaceWith(document.createTextNode('[Diagram]'));
      }
    }

    // 5) Checkboxes → text glyphs (paste targets rarely keep <input>).
    clone.querySelectorAll('input[type="checkbox"]').forEach(box => {
      box.replaceWith(document.createTextNode(box.hasAttribute('checked') ? '☑ ' : '☐ '));
    });

    // 6) Root presentation + plain-text fallback (innerText needs layout).
    clone.removeAttribute('id');
    const bodyCss = getComputedStyle(document.body);
    clone.style.fontFamily = "-apple-system, 'Segoe UI', Helvetica, Arial, sans-serif";
    clone.style.color = getComputedStyle(content).color;
    clone.style.backgroundColor = bodyCss.backgroundColor;
    const holder = document.createElement('div');
    holder.style.cssText = 'position:absolute;left:-100000px;top:0;';
    holder.appendChild(clone);
    document.body.appendChild(holder);
    const text = clone.innerText;
    holder.remove();
    const html = clone.outerHTML;
    if (html.length > 64 * 1024 * 1024) throw new Error('The content including images exceeds 64 MiB.');
    return { html, text };
  };
})();

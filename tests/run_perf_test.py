#!/usr/bin/env python3
# Callback-free jsc stand-in on the real libjavascriptcoregtk-6.0.
# Pre-loads the resource files the perf test would load(), stubs load(),
# buffers print() into a JS array read back at the end.
import gi, sys, time, re
gi.require_version('JavaScriptCore', '6.0')
from gi.repository import JavaScriptCore as JSC

mode, testfile = sys.argv[1], sys.argv[2]
ctx = JSC.Context.new()

def ev(src, what):
    ctx.evaluate(src, len(src.encode()))
    ex = ctx.get_exception()
    if ex:
        print("[exception in %s] %s" % (what, ex.to_string())); ctx.clear_exception()
        sys.exit(1)

ev('var MODE=%r; var __out=[];'
   'function print(s){__out.push(String(s));}'
   'function load(p){} var performance={now:function(){return Date.now();}}; var window=globalThis; function quit(c){if(c)throw new Error("quit "+c);}' % mode, 'boot')

test_src = open(testfile, encoding='utf-8').read()
# replicate the test's own load order: find load(RESOURCES + "xxx") lines
order = re.findall(r'load\(RESOURCES \+ "([^"]+)"\)', test_src)
for fn in order:
    if fn == 'nmp-perf.js' and mode != 'fixed':
        continue
    src = open('resources/' + fn, encoding='utf-8').read()
    ev(src, fn)

# the test defines window/console/katex stubs BEFORE its load() lines —
# replicate that order: preamble, then resources, then the rest.
cut = test_src.index('load(RESOURCES')
pre, post = test_src[:cut], test_src[cut:]
t0 = time.time()
ev(pre, 'test preamble')
for fn in order:
    if fn == 'nmp-perf.js' and mode != 'fixed':
        continue
    rs = open('resources/' + fn, encoding='utf-8').read()
    ev(rs, fn)
ev(post, 'test body')
out = ctx.evaluate('__out.join("\\n")', -1)
print(out.to_string())
print("[wall %.1fs]" % (time.time()-t0))

# Gera index.html a partir de index.tpl.html: injeta os icones Lucide usados e os logos (sem TikTok).
import re, json, base64, os, sys
aqui = os.path.dirname(os.path.abspath(__file__))
lucide = sys.argv[1] if len(sys.argv) > 1 else '/tmp/pkgtest/node_modules/lucide-static/icons'
t = open(os.path.join(aqui, 'index.tpl.html'), encoding='utf-8').read()
nomes = set(re.findall(r'''data-i="([a-z0-9-]+)"''', t)) | set(re.findall(r'''ic\(\s*'([a-z0-9-]+)'\s*''', t))
nomes |= set(re.findall(r'''['"]([a-z0-9]+(?:-[a-z0-9]+)*)['"]''', t))
icones = {}
for n in sorted(nomes):
    f = os.path.join(lucide, n + '.svg')
    if not os.path.exists(f): continue
    s = open(f, encoding='utf-8').read()
    icones[n] = ' '.join(re.search(r'<svg[^>]*>(.*)</svg>', s, re.S).group(1).split())
logos = {}
for n in ['claude-icon', 'openai-icon', 'google-gemini-icon']:
    logos[n] = 'data:image/svg+xml;base64,' + base64.b64encode(open(os.path.join(aqui, 'logos', n + '.svg'), 'rb').read()).decode()
t = t.replace('/*ICONS*/{}', json.dumps(icones)).replace('/*LOGOS*/{}', json.dumps(logos))
open(os.path.join(aqui, 'index.html'), 'w', encoding='utf-8').write(t)
print(len(icones), 'icones:', ' '.join(sorted(icones)))

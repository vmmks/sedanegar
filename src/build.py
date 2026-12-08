import json, pathlib
d = pathlib.Path(__file__).parent
root = d.parent
html = (d / 'app.html').read_text()
server = (d / 'server.js').read_text()
icon = ('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512">'
        '<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#22b8bc"/><stop offset="1" stop-color="#0b7f83"/></linearGradient></defs>'
        '<rect width="512" height="512" rx="112" fill="url(#g)"/>'
        '<g stroke="#032220" stroke-width="34" stroke-linecap="round">'
        '<path d="M136 226v60M196 176v160M256 120v272M316 186v140M376 236v40"/></g></svg>')
out = server + '\n// ---------------- page ----------------\nconst HTML = ' + json.dumps(html, ensure_ascii=False) + ';\nconst ICON = ' + json.dumps(icon) + ';\n'
(root / 'worker.js').write_text(out)
print('worker.js', len(out.encode()), 'bytes')

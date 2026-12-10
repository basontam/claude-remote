"""Build the remote payloads from the same source files as the HarmonyOS app."""
from pathlib import Path
import base64
import sys
import zlib

root = Path(__file__).resolve().parents[2]
remote = root / 'resources/remote'
target = Path(sys.argv[1])
target.mkdir(parents=True, exist_ok=True)
for name, sources in {
    'catalog': [root / 'engine/ServerSync.Core/Terminal/session-list.py'],
    'conversation': [remote / 'conversation.py'],
    'controls': [remote / 'session-controls.py', root / 'harmonyos/tools/remote/mobile_prompt.py'],
}.items():
    source = b'\n'.join(path.read_bytes() for path in sources)
    (target / f'{name}.txt').write_bytes(base64.b64encode(zlib.compress(source)))
for name in ('workspace-read.py', 'workspace-upload.py'):
    (target / name).write_bytes((remote / name).read_bytes())
for name in ('libssh-license.txt', 'openssl-license.txt'):
    (target / name).write_bytes((root / 'harmonyos/entry/src/main/resources/rawfile' / name).read_bytes())

# Load diagrams in an isolated local folder. Content cannot request external resources.
assets = root / 'harmonyos/entry/src/main/resources/rawfile'
diagrams = target / 'Diagrams'
diagrams.mkdir(exist_ok=True)
(diagrams / 'mermaid.min.js').write_bytes((assets / 'mermaid.min.js').read_bytes())
viewer = (assets / 'mermaid_viewer.html').read_text()
policy = "default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:"
(diagrams / 'mermaid_viewer.html').write_text(viewer.replace('<head>', '<head><meta http-equiv="Content-Security-Policy" content="' + policy + '">', 1))

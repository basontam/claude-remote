#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."
base=${DEVECO_HOME:-/Applications/DevEco-Studio.app/Contents}
export DEVECO_SDK_HOME="$base/sdk"
export JAVA_HOME="$base/jbr/Contents/Home"
export PATH="$base/tools/node/bin:$base/tools/ohpm/bin:$JAVA_HOME/bin:$PATH"
test -f .native-deps/lib/libssh.so || tools/build-ssh.sh
mkdir -p entry/libs/arm64-v8a entry/src/main/resources/rawfile
cp -L .native-deps/lib/libssh.so entry/libs/arm64-v8a/libssh.so
cp ../engine/ServerSync.Core/Terminal/session-list.py entry/src/main/resources/rawfile/catalog.py
cp ../resources/remote/{session-controls,conversation,workspace-read,workspace-upload}.py entry/src/main/resources/rawfile/
test -d tools/node_modules/@resvg/resvg-js && test -d tools/node_modules/esbuild || npm ci --prefix tools --no-audit --no-fund
node tools/file-icons.cjs
node tools/build-interactions.cjs
node tools/build-references.mjs
python3 - <<'PACK'
import zlib,base64,pathlib
raw = pathlib.Path('entry/src/main/resources/rawfile')
for name in ('catalog','conversation'):
    (raw/(name+'.txt')).write_bytes(base64.b64encode(zlib.compress((raw/(name+'.py')).read_bytes())))
(raw/'controls.txt').write_bytes(base64.b64encode(zlib.compress((raw/'session-controls.py').read_bytes()+b'\n'+pathlib.Path('tools/remote/mobile_prompt.py').read_bytes())))
PACK
# Hvigor validates the canonical path and rejects Chinese directory names.
stage=${CLAUDE_REMOTE_BUILD_DIR:-"$HOME/Developer/claude-remote-harmony"}
mkdir -p "$stage"
rsync -a --exclude 'design/' --exclude 'node_modules/' --exclude '.idea/' --exclude '.hvigor/' --exclude 'oh_modules/' --exclude '.cxx/' --exclude '.native-cache/' --exclude 'local.properties' --exclude 'build/' --exclude 'release/' --exclude 'build-profile.json5.local' --exclude '/build-profile.json5' --exclude 'Push-Kit-*.md' --exclude 'local-push.json' --exclude 'entry/src/main/resources/rawfile/agconnect-services.json' ./ "$stage/"
if ! test -f "$stage/build-profile.json5" || ! grep -q '"storeFile"' "$stage/build-profile.json5"; then
  cp build-profile.json5 "$stage/build-profile.json5"
fi
dest="$PWD/release"
cd "$stage"
python3 - <<'PUSH_CFG'
import json, os, pathlib, shutil
cfg_path = pathlib.Path(os.environ.get('CLAUDE_REMOTE_PUSH_CONFIG') or (pathlib.Path.home() / '.config/claude-remote-push/local-push.json'))
if cfg_path.is_file():
    cfg = json.loads(cfg_path.read_text())
    client_id = str(cfg.get('clientId') or '').strip()
    if client_id:
        mod_path = pathlib.Path('entry/src/main/module.json5')
        mod = json.loads(mod_path.read_text())
        meta = mod.setdefault('module', {}).setdefault('metadata', [])
        meta = [item for item in meta if item.get('name') != 'client_id']
        meta.append({'name': 'client_id', 'value': client_id})
        mod['module']['metadata'] = meta
        mod_path.write_text(json.dumps(mod, ensure_ascii=False) + '\n')
    agc_src = str(cfg.get('agconnectServicesPath') or '').strip()
    if agc_src and pathlib.Path(agc_src).is_file():
        dst = pathlib.Path('entry/src/main/resources/rawfile/agconnect-services.json')
        dst.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(agc_src, dst)
PUSH_CFG
python3 - <<'SIGN'
import json,pathlib
p=pathlib.Path('build-profile.json5')
# DevEco auto-signing can create the material without assigning it to a product.
project=json.loads(p.read_text())
if any(c['name']=='default' for c in project['app']['signingConfigs']):
    for prod in project['app']['products']:
        if prod['name']=='default' and not prod.get('signingConfig'):
            prod['signingConfig']='default'
            p.write_text(json.dumps(project,ensure_ascii=False,indent=2)+'\n')
SIGN
ohpm install
"$base/tools/hvigor/bin/hvigorw" --mode module -p product=default -p module=entry@default assembleHap --no-daemon

mkdir -p "$dest"
cp entry/build/default/outputs/default/*.hap "$dest/"

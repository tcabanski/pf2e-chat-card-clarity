#!/usr/bin/env python3
"""Test, validate and package only the module's runtime files."""
import argparse
import json
from pathlib import Path
import re
import subprocess
import zipfile

ROOT = Path(__file__).resolve().parents[1]
FILES = (
    'module.json',
    'scripts/main.js',
    'scripts/runtime.js',
    'scripts/sharing.js',
    'scripts/content.js',
    'scripts/summary.js',
    'scripts/storage.js',
    'scripts/provider.js',
    'scripts/jobs.js',
    'scripts/menu.js',
    'scripts/config.js',
    'styles/highlighter.css',
    'templates/cache-menu.hbs',
    'templates/ai-config.hbs',
)
REPO = 'tcabanski/pf2e-chat-card-clarity'


def require(condition, message):
    if not condition:
        raise SystemExit(message)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--version', help='Require this exact version before packaging')
    args = parser.parse_args()
    manifest_bytes = (ROOT / 'module.json').read_bytes()
    manifest = json.loads(manifest_bytes)
    version = manifest['version']
    require(isinstance(version, str) and re.fullmatch(r'(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)', version), 'Use a numeric X.Y.Z version.')
    require(not args.version or version == args.version, 'Version does not match requested version.')
    require(json.loads((ROOT / 'package.json').read_bytes())['version'] == version, 'Package and module versions differ.')
    require(manifest['id'] == 'pf2e-chat-card-clarity', 'Wrong module ID.')
    require(manifest['manifest'] == f'https://raw.githubusercontent.com/{REPO}/main/module.json', 'Wrong manifest URL.')
    require(manifest['url'] == f'https://github.com/{REPO}/releases/tag/v{version}', 'Wrong versioned release URL.')
    require(manifest['download'] == f'https://github.com/{REPO}/releases/download/v{version}/module.zip', 'Wrong versioned download URL.')
    require(all(path in FILES for key in ('esmodules', 'styles') for path in manifest[key]), 'Manifest runtime file missing from allowlist.')
    for name in FILES:
        path = ROOT / name
        require(path.is_file() and not path.is_symlink() and ROOT in path.resolve().parents, f'Missing or unsafe runtime file: {name}')
        if name.endswith('.js'):
            subprocess.run(['node', '--check', str(path)], check=True)
    tests = sorted(str(p) for p in (ROOT / 'tests').glob('*.test.js'))
    require(tests, 'No tests found.')
    subprocess.run(['node', '--test', *tests], cwd=ROOT, check=True)

    dist = ROOT / 'dist'
    dist.mkdir(exist_ok=True)
    # Fixed metadata and sorted paths make repeat builds byte-identical.
    # Stored ZIP is tiny for this module and avoids compressor version differences.
    temp = dist / 'module.zip.tmp'
    with zipfile.ZipFile(temp, 'w', compression=zipfile.ZIP_STORED) as archive:
        for name in sorted(FILES):
            entry = zipfile.ZipInfo(name, (1980, 1, 1, 0, 0, 0))
            entry.create_system = 3
            entry.external_attr = 0o100644 << 16
            archive.writestr(entry, (ROOT / name).read_bytes())
    with zipfile.ZipFile(temp) as archive:
        require(archive.testzip() is None and archive.namelist() == sorted(FILES) and archive.read('module.json') == manifest_bytes, 'Invalid ZIP content.')
    temp.replace(dist / 'module.zip')
    (dist / 'module.json').write_bytes(manifest_bytes)
    print(f'Built v{version}: dist/module.zip and dist/module.json')


if __name__ == '__main__':
    main()

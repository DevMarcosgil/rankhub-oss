#!/usr/bin/env python3
"""Validate the single exported iOS archive before either TestFlight upload."""
import hashlib
import json
import os
from pathlib import Path
import plistlib
import re
import shutil
import stat
import subprocess
import sys
import tempfile
import unicodedata
import zipfile

BUNDLE_ID = 'pro.centraltree.rankhub'
HOST = 'verticalagent.app'
MAX_EXPANDED = 2 * 1024**3


class CheckError(Exception):
    """Only fixed messages from this script may appear in release logs."""


def require(condition, message):
    if not condition:
        raise CheckError(message)


def regular(path):
    meta = path.lstat()
    require(stat.S_ISREG(meta.st_mode) and meta.st_nlink == 1, 'Expected a regular file without links.')


def select_ipa(directory):
    require(not directory.is_symlink() and directory.is_dir(), 'Missing IPA output directory.')
    files = [p for p in directory.iterdir() if p.suffix.lower() == '.ipa']
    require(len(files) == 1, 'Expected exactly one exported IPA.')
    regular(files[0])
    return files[0]


def extract_app(archive, destination):
    """Extract into a new private directory only. Never restore ownership or special modes."""
    destination.mkdir(mode=0o700)
    seen, applications = set(), set()
    with zipfile.ZipFile(archive) as z:
        entries = z.infolist()
        require(len(entries) <= 20000 and sum(e.file_size for e in entries) <= MAX_EXPANDED,
                'Archive exceeds the release extraction limit.')
        for entry in entries:
            name = entry.filename
            parts = (name[:-1] if entry.is_dir() else name).split('/')
            require(entry.orig_filename == name and not re.search(r'[\\:\x00-\x1f\x7f]', name)
                    and all(p not in ('', '.', '..') for p in parts), 'Invalid archive path.')
            mode = entry.external_attr >> 16
            require(stat.S_IFMT(mode) in (0, stat.S_IFDIR if entry.is_dir() else stat.S_IFREG)
                    and not entry.flag_bits & 1, 'Unsupported archive entry or link.')
            key = unicodedata.normalize('NFC', '/'.join(parts)).casefold()
            require(key not in seen, 'Duplicate archive entry.')
            seen.add(key)
            if parts[0] == 'Payload' and len(parts) > 1:
                require(parts[1].endswith('.app') and not any(p.endswith('.app') for p in parts[2:]),
                        'Unexpected application in the archive.')
                applications.add(parts[1])
            else:
                require(parts[0].casefold() != 'payload' or (entry.is_dir() and len(parts) == 1),
                        'Unexpected payload path.')
                continue
            out = destination.joinpath(*parts)
            if entry.is_dir():
                out.mkdir(parents=True, exist_ok=True)
                continue
            out.parent.mkdir(parents=True, exist_ok=True)
            with z.open(entry) as src, out.open('xb') as dst:
                shutil.copyfileobj(src, dst, length=1024 * 1024)
                require(dst.tell() == entry.file_size, 'Incomplete archive entry.')
            out.chmod(0o700 if mode & 0o111 else 0o600)
    require(len(applications) == 1, 'Expected exactly one app in Payload.')
    app = destination / 'Payload' / applications.pop()
    require(app.is_dir() and (app / 'Info.plist').is_file(), 'Incomplete application bundle.')
    return app


def sha256(path):
    regular(path)
    digest = hashlib.sha256()
    with path.open('rb') as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b''):
            digest.update(chunk)
    return digest.hexdigest()


def shell_manifest(directory):
    require(directory.is_dir() and not directory.is_symlink(), 'Missing bundled shell directory.')
    files = {}
    for path in directory.iterdir():
        regular(path)
        if path.name == '.gitkeep' and path.stat().st_size == 0:
            continue  # The preflight allows an empty source placeholder that Xcode may omit.
        files[path.name] = sha256(path)
    require({'index.html', 'boot.js'} <= files.keys(), 'Incomplete shell assets.')
    return files


def check_bundle(app, source, version, build):
    info = plistlib.loads((app / 'Info.plist').read_bytes())
    require(info.get('CFBundleIdentifier') == BUNDLE_ID and info.get('CFBundlePackageType') == 'APPL',
            'Incorrect application identifier or package type.')
    require(info.get('CFBundleShortVersionString') == version and info.get('CFBundleVersion') == build,
            'The exported version or build number differs from the approved release.')
    require(info.get('WKAppBoundDomains') == [HOST] and
            not info.get('NSAppTransportSecurity', {}).get('NSAllowsArbitraryLoads'),
            'Unexpected web domain or transport settings.')
    privacy = plistlib.loads((app / 'PrivacyInfo.xcprivacy').read_bytes())
    require(privacy.get('NSPrivacyAccessedAPITypes') and
            privacy == plistlib.loads((source / 'PrivacyInfo.xcprivacy').read_bytes()),
            'The packaged privacy declarations differ from the checked source.')
    config = json.loads((app / 'capacitor.config.json').read_bytes())
    server = config.get('server', {})
    require(config == json.loads((source / 'capacitor.config.json').read_bytes())
            and config.get('appId') == BUNDLE_ID and config.get('webDir') == 'www'
            and server.get('allowNavigation') == [HOST] and 'url' not in server
            and config.get('ios', {}).get('limitsNavigationsToAppBoundDomains') is True
            and config['ios'].get('appendUserAgent') == 'RankHubApp/' + version,
            'Unexpected embedded Capacitor configuration.')
    files = shell_manifest(app / 'public')
    require(files == shell_manifest(source / 'public'), 'Shell file names or hashes differ from the synced app.')
    manifest = json.dumps(files, sort_keys=True, separators=(',', ':')).encode()
    return {'assetCount': len(files), 'shellSha256': hashlib.sha256(manifest).hexdigest()}


def check_entitlements(values, team):
    require(re.fullmatch(r'[A-Z0-9]{10}', team)
            and values.get('com.apple.developer.team-identifier') == team
            and values.get('application-identifier') == team + '.' + BUNDLE_ID,
            'Signed team or application identifier mismatch.')
    require(values.get('com.apple.developer.associated-domains') == ['applinks:' + HOST],
            'Incorrect signed associated domain.')
    require(values.get('aps-environment') == 'production' and values.get('get-task-allow', False) is False,
            'Production push entitlement and distribution signing are required.')


def verify_signature(app):
    require(sys.platform == 'darwin', 'Signed archive validation requires a macOS build worker.')

    def codesign(*args):
        result = subprocess.run(['/usr/bin/codesign', *args, str(app)], capture_output=True,
                                stdin=subprocess.DEVNULL, timeout=120)
        require(result.returncode == 0, 'Apple code signature verification failed.')
        return result

    # Nested frameworks have their own identifiers. Check the requirement
    # against the outer app separately from recursive integrity verification.
    codesign('--verify', '--deep', '--strict', '--all-architectures')
    codesign('--verify', '--all-architectures', '-R=anchor apple generic and identifier "' + BUNDLE_ID + '"')
    details = codesign('--display', '--verbose=4').stderr.decode('utf-8', 'replace')
    require(re.search(r'^Authority=(?:Apple Distribution|iPhone Distribution): ', details, re.M),
            'An Apple distribution signing identity is required.')
    team = re.search(r'^TeamIdentifier=([A-Z0-9]{10})$', details, re.M)
    require(team, 'Missing signing team identifier.')
    signed = codesign('--display', '--entitlements', '-').stdout
    check_entitlements(plistlib.loads(signed), team.group(1))


def main(args):
    ios = Path('build/ios')
    require(not ios.parent.is_symlink() and not ios.is_symlink(), 'Unexpected release directory link.')
    report = ios / 'release-check.json'
    report.unlink(missing_ok=True)
    require(len(args) == 2 and args[0] == '--build' and re.fullmatch(r'[1-9][0-9]*', args[1]),
            'Expected --build followed by a positive integer.')
    build = args[1]
    version = json.loads(Path('mobile/package.json').read_bytes())['version']
    require(re.fullmatch(r'[0-9]+\.[0-9]+\.[0-9]+', version), 'Invalid marketing version.')
    archive = select_ipa(ios / 'ipa')
    digest = sha256(archive)
    with tempfile.TemporaryDirectory() as temp:
        app = extract_app(archive, Path(temp) / 'unpacked')
        verify_signature(app)
        assets = check_bundle(app, Path('mobile/ios/App/App'), version, build)
    require(archive == select_ipa(ios / 'ipa') and sha256(archive) == digest,
            'The IPA changed during verification.')
    evidence = {'bundleId': BUNDLE_ID, 'version': version, 'build': build, 'ipaSha256': digest,
                'signatureVerified': True, **assets}
    with tempfile.NamedTemporaryFile(mode='w', dir=ios, delete=False) as tmp:
        json.dump(evidence, tmp, sort_keys=True)
        tmp.write('\n')
    os.replace(tmp.name, report)
    print('Verified the signed IPA and synced shell. Saved release-check.json.')


if __name__ == '__main__':
    try:
        main(sys.argv[1:])
    except CheckError as error:
        sys.exit(str(error))
    except Exception as error:
        # Name only the failure class: it carries no paths or archive data, and
        # without it an unexpected failure is undiagnosable from the build log.
        sys.exit('Could not verify the signed release (' + type(error).__name__ +
                 '). Check the IPA, synced resources and signing tools.')

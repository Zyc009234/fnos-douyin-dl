#!/usr/bin/env python3
"""Build the distributable shortcut on a developer Mac, not on the NAS.

Apple validates the generic workflow when signing. No user's NAS address,
login state or cookies are included. Runtime on fnOS still needs only Node.js.
"""
import hashlib
import argparse
import copy
import json
import plistlib
import re
import struct
import subprocess
import sys
import tempfile
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SOURCE = ROOT / 'tools/shortcuts/save-to-nas.json'
DEST = ROOT / 'app/www/shortcuts'


def comparable_workflow(workflow):
    """Ignore only native serializer metadata, never actions or import setup.

    Observed on macOS: sign drops Name/ClientRelease, updates ClientVersion,
    and adds an empty QuickActionSurfaces. The download filename supplies the
    name. Nonempty surfaces and every other field still must match exactly.
    """
    result = copy.deepcopy(workflow)
    version = result.get('WFWorkflowClientVersion')
    if version is not None and (not isinstance(version, str) or not re.fullmatch(r'\d+(?:\.\d+)*', version)):
        raise ValueError('Unexpected native workflow client version')
    for key in ['WFWorkflowName', 'WFWorkflowClientRelease', 'WFWorkflowClientVersion']:
        result.pop(key, None)
    result.setdefault('WFQuickActionSurfaces', [])
    return result


def sign_workflow(unsigned, signed):
    """Retry only the observed native networking failure, with a hard limit.

    Keep errors local and distinguish a failed signing request from a failed
    signature/payload verification. No alternate signing service is used.
    """
    command = ['shortcuts', 'sign', '--mode', 'anyone',
               '--input', str(unsigned), '--output', str(signed)]
    log = signed.parent / 'signing.log'
    with log.open('w') as handle:
        for attempt in range(1, 4):
            try:
                result = subprocess.run(command, capture_output=True, text=True, timeout=120)
            except subprocess.TimeoutExpired as error:
                handle.write('Signing command timed out.\n')
                raise RuntimeError('Apple 签名命令超时，未进入验签步骤。日志：' + str(log)) from error
            error = (result.stderr or '').strip()
            handle.write('Attempt %d, exit %d\n%s\n%s\n' %
                         (attempt, result.returncode, result.stdout or '', error))
            handle.flush()
            if result.returncode == 0:
                return
            # Do not interpret arbitrary NSError codes as HTTP status codes.
            # One bounded retry sequence is safe for this generic template;
            # format, authentication and verification errors are never retried.
            retryable = re.search(r'NSURLErrorDomain\s+(?:error\s+500\b|Code\s*=\s*500\b)', error)
            if not retryable or attempt == 3:
                raise RuntimeError('Apple 签名命令失败，未进入验签步骤：%s\n日志：%s' %
                                   (error or 'exit ' + str(result.returncode), log))
            wait = (3, 8)[attempt - 1]
            print('Apple 签名返回 NSURLErrorDomain 500（第 %d/3 次），%d 秒后重试。' %
                  (attempt, wait), file=sys.stderr)
            time.sleep(wait)


def decode_signed(data, work):
    """Verify the AEA signature against its leaf key, then unpack Apple Archive.

    AEA is not a raw plist. The sign-only envelope contains a public certificate
    chain; aea requires the leaf's P-256 key in X9.63 format, not an X.509 PEM.
    Apple trust / account validation remains the responsibility of Shortcuts.
    """
    if len(data) < 12 or data[:4] != b'AEA1':
        raise ValueError('Not a signed AEA shortcut')
    profile, size = struct.unpack('<II', data[4:12])
    if profile != 0 or not 0 < size <= min(len(data) - 12, 16 * 1024 * 1024):
        raise ValueError('Invalid sign-only AEA header')
    auth = plistlib.loads(data[12:12 + size])
    chain = auth.get('SigningCertificateChain')
    if not isinstance(chain, list) or not chain or not isinstance(chain[0], bytes):
        raise ValueError('Anyone-signed shortcut is missing its certificate chain')
    work.mkdir(parents=True, exist_ok=True)
    leaf = work / 'leaf.der'
    leaf.write_bytes(chain[0])
    pem = subprocess.run(['openssl', 'x509', '-inform', 'DER', '-in', str(leaf),
                          '-pubkey', '-noout'], check=True, capture_output=True).stdout
    der = subprocess.run(['openssl', 'pkey', '-pubin', '-outform', 'DER'],
                         input=pem, check=True, capture_output=True).stdout
    # DER SubjectPublicKeyInfo for id-ecPublicKey / prime256v1 + uncompressed point.
    prefix = bytes.fromhex('3059301306072a8648ce3d020106082a8648ce3d030107034200')
    if not der.startswith(prefix) or len(der) != len(prefix) + 65 or der[len(prefix)] != 4:
        raise ValueError('Unsupported signing key: expected uncompressed P-256')
    key = work / 'leaf.pub.hex'
    key.write_text('hex:' + der[len(prefix):].hex())  # public key only
    signed = work / 'input.shortcut'
    signed.write_bytes(data)
    archive = work / 'payload.aa'
    subprocess.run(['aea', 'decrypt', '-i', str(signed), '-o', str(archive),
                    '-sign-pub', str(key)], check=True)
    extracted = work / 'extracted'
    extracted.mkdir()
    subprocess.run(['aa', 'extract', '-i', str(archive), '-d', str(extracted)], check=True)
    workflows = list(extracted.rglob('*.wflow'))
    if len(workflows) != 1 or workflows[0].is_symlink():
        raise ValueError('Expected exactly one workflow in the signed archive')
    return plistlib.loads(workflows[0].read_bytes())


def build(existing=None):
    raw = SOURCE.read_bytes()
    workflow = json.loads(raw)
    DEST.mkdir(parents=True, exist_ok=True)
    # Keep the signed candidate if verification fails, so a successful native
    # signing operation never has to be repeated merely to diagnose this script.
    staging = ROOT / '.shortcut-build'
    staging.mkdir(mode=0o700, exist_ok=True)
    signed = staging / 'signed.shortcut'
    if existing:
        signed.write_bytes(Path(existing).read_bytes())
    else:
        unsigned = staging / '存到NAS.shortcut'
        unsigned.write_bytes(plistlib.dumps(workflow, fmt=plistlib.FMT_BINARY))
        sign_workflow(unsigned, signed)
    data = signed.read_bytes()
    with tempfile.TemporaryDirectory(prefix='douyindl-shortcut-') as temp:
        if comparable_workflow(decode_signed(data, Path(temp))) != comparable_workflow(workflow):
            raise RuntimeError('Signed shortcut payload differs from reviewed source')
        # Replace the checked-in artifact only after successful signing.
        (DEST / 'save-to-nas.shortcut').write_bytes(data)
        metadata = {'source_sha256': hashlib.sha256(raw).hexdigest(),
                    'signed_sha256': hashlib.sha256(data).hexdigest(),
                    'mode': 'anyone', 'payload_verified': True, 'size': len(data)}
        (DEST / 'save-to-nas.meta.json').write_text(json.dumps(metadata, indent=2) + '\n')
        print(json.dumps(metadata, indent=2))


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--verify-signed', type=Path,
                        help='Verify an existing signed file without signing again')
    args = parser.parse_args()
    try:
        build(args.verify_signed)
    except (RuntimeError, ValueError, OSError, subprocess.CalledProcessError) as error:
        print('未生成经过核验的成品：' + str(error), file=sys.stderr)
        print('输入及已有签名候选保留在 ' + str(ROOT / '.shortcut-build'), file=sys.stderr)
        sys.exit(1)

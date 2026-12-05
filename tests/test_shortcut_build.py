"""Developer-tool regressions; standard-library-only, no signing or account access."""
import hashlib
import importlib.util
import json
import plistlib
import struct
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

spec = importlib.util.spec_from_file_location('builder', Path(__file__).resolve().parents[1] / 'tools/build-shortcut.py')
builder = importlib.util.module_from_spec(spec)
spec.loader.exec_module(builder)
PREFIX = bytes.fromhex('3059301306072a8648ce3d020106082a8648ce3d030107034200')
POINT = b'\x04' + bytes(range(64))
WORKFLOW = {'WFWorkflowActions': [], 'WFWorkflowTypes': ['ActionExtension']}


def envelope(auth=None):
    data = plistlib.dumps(auth if auth is not None else {'SigningCertificateChain': [b'public-cert']}, fmt=plistlib.FMT_BINARY)
    return b'AEA1' + struct.pack('<II', 0, len(data)) + data + b'archive'


class DecoderTests(unittest.TestCase):
    def test_rejects_unsigned_or_invalid_envelope_before_running_commands(self):
        with tempfile.TemporaryDirectory() as temp, patch.object(builder.subprocess, 'run') as run:
            for data in [b'bplist00', b'AEA1' + b'\0' * 8, envelope({}), b'AEA1' + struct.pack('<II', 1, 1) + b'x']:
                with self.assertRaises(ValueError): builder.decode_signed(data, Path(temp))
            run.assert_not_called()

    def fake_run(self, args, **kwargs):
        if args[0] == 'openssl' and args[1] == 'x509':
            return subprocess.CompletedProcess(args, 0, stdout=b'public-pem')
        if args[0] == 'openssl' and args[1] == 'pkey':
            return subprocess.CompletedProcess(args, 0, stdout=PREFIX + POINT)
        if args[0] == 'aea':
            # These assertions reproduce the user's failure and also guard the
            # public-key encoding that aea requires (raw 65-byte files fail).
            self.assertIn('-sign-pub', args)
            key = Path(args[args.index('-sign-pub') + 1])
            self.assertEqual(key.read_text(), 'hex:' + POINT.hex())
            Path(args[args.index('-o') + 1]).write_bytes(b'AA01-not-a-plist')
        elif args[0] == 'aa':
            self.assertEqual(args[1], 'extract')
            self.assertEqual(Path(args[args.index('-i') + 1]).read_bytes(), b'AA01-not-a-plist')
            out = Path(args[args.index('-d') + 1])
            (out / 'Shortcut.wflow').write_bytes(plistlib.dumps(WORKFLOW))
        return subprocess.CompletedProcess(args, 0)

    def test_supplies_leaf_public_key_and_extracts_aa_before_reading_plist(self):
        with tempfile.TemporaryDirectory() as temp, patch.object(builder.subprocess, 'run', side_effect=self.fake_run):
            self.assertEqual(builder.decode_signed(envelope(), Path(temp)), WORKFLOW)

    def test_rejects_wrong_key_type_before_decrypting(self):
        def run(args, **kwargs):
            return subprocess.CompletedProcess(args, 0, stdout=b'not-a-p256-key')
        with tempfile.TemporaryDirectory() as temp, patch.object(builder.subprocess, 'run', side_effect=run) as mock:
            with self.assertRaisesRegex(ValueError, 'P-256'): builder.decode_signed(envelope(), Path(temp))
            self.assertEqual(mock.call_count, 2)

    def test_signature_verification_failure_is_not_bypassed(self):
        def run(args, **kwargs):
            if args[0] == 'aea': raise subprocess.CalledProcessError(1, args)
            return self.fake_run(args, **kwargs)
        with tempfile.TemporaryDirectory() as temp, patch.object(builder.subprocess, 'run', side_effect=run) as mock:
            with self.assertRaises(subprocess.CalledProcessError): builder.decode_signed(envelope(), Path(temp))
            self.assertFalse(any(c.args[0][0] == 'aa' for c in mock.call_args_list))


class PayloadComparisonTests(unittest.TestCase):
    def test_accepts_only_observed_native_metadata_normalization(self):
        source = dict(WORKFLOW, WFWorkflowName='存到NAS', WFWorkflowClientRelease='15.0', WFWorkflowClientVersion='900')
        signed = dict(WORKFLOW, WFWorkflowClientVersion='5037.0.17', WFQuickActionSurfaces=[])
        self.assertEqual(builder.comparable_workflow(source), builder.comparable_workflow(signed))
        self.assertIn('WFWorkflowName', source)  # comparison does not mutate source

    def test_actions_questions_and_clipboard_behavior_cannot_be_ignored(self):
        source = dict(WORKFLOW, WFWorkflowImportQuestions=[{'ActionIndex': 0}], WFWorkflowNoInputBehavior={'Name': 'GetClipboard'})
        for changed in [dict(source, WFWorkflowActions=[{'unexpected': 'action'}]),
                        dict(source, WFWorkflowImportQuestions=[]),
                        dict(source, WFWorkflowNoInputBehavior={'Name': 'Stop'})]:
            self.assertNotEqual(builder.comparable_workflow(source), builder.comparable_workflow(changed))

    def test_nonempty_surfaces_unknown_fields_and_malformed_versions_are_rejected(self):
        self.assertNotEqual(builder.comparable_workflow(WORKFLOW), builder.comparable_workflow(dict(WORKFLOW, WFQuickActionSurfaces=['MenuBar'])))
        self.assertNotEqual(builder.comparable_workflow(WORKFLOW), builder.comparable_workflow(dict(WORKFLOW, UnexpectedField=True)))
        with self.assertRaises(ValueError): builder.comparable_workflow(dict(WORKFLOW, WFWorkflowClientVersion={'unexpected': True}))


class SigningTests(unittest.TestCase):
    def run_signing(self, temp, results):
        signed = Path(temp) / 'signed.shortcut'
        return builder.sign_workflow(Path(temp) / 'input.shortcut', signed)

    def test_native_500_retries_then_stops_after_success(self):
        bad = subprocess.CompletedProcess([], 1, stderr='Error: NSURLErrorDomain error 500.', stdout='')
        ok = subprocess.CompletedProcess([], 0, stderr='', stdout='')
        with tempfile.TemporaryDirectory() as temp, patch.object(builder.subprocess, 'run', side_effect=[bad, ok]) as run, patch.object(builder.time, 'sleep') as sleep:
            self.run_signing(temp, None)
            self.assertEqual(run.call_count, 2)
            sleep.assert_called_once_with(3)
            self.assertIn('Attempt 2, exit 0', (Path(temp) / 'signing.log').read_text())

    def test_persistent_500_is_bounded_and_reports_failure(self):
        bad = subprocess.CompletedProcess([], 1, stderr='NSURLErrorDomain Code=500', stdout='')
        with tempfile.TemporaryDirectory() as temp, patch.object(builder.subprocess, 'run', return_value=bad) as run, patch.object(builder.time, 'sleep') as sleep:
            with self.assertRaisesRegex(RuntimeError, '未进入验签步骤'): self.run_signing(temp, None)
            self.assertEqual(run.call_count, 3)
            self.assertEqual([c.args[0] for c in sleep.call_args_list], [3, 8])

    def test_other_errors_are_not_retried_or_called_success(self):
        bad = subprocess.CompletedProcess([], 1, stderr='The file is not in the correct format', stdout='')
        with tempfile.TemporaryDirectory() as temp, patch.object(builder.subprocess, 'run', return_value=bad) as run, patch.object(builder.time, 'sleep') as sleep:
            with self.assertRaisesRegex(RuntimeError, 'correct format'): self.run_signing(temp, None)
            self.assertEqual(run.call_count, 1); sleep.assert_not_called()

    def test_native_timeout_is_bounded_and_keeps_diagnostics(self):
        with tempfile.TemporaryDirectory() as temp, patch.object(builder.subprocess, 'run', side_effect=subprocess.TimeoutExpired('shortcuts', 120)) as run, patch.object(builder.time, 'sleep') as sleep:
            with self.assertRaisesRegex(RuntimeError, '超时'): self.run_signing(temp, None)
            self.assertEqual(run.call_count, 1); sleep.assert_not_called()
            self.assertIn('timed out', (Path(temp) / 'signing.log').read_text())


class PublicationTests(unittest.TestCase):
    def prepare(self, temp):
        root = Path(temp); source = root / 'workflow.json'; source.write_text(json.dumps(WORKFLOW))
        dest = root / 'published'; dest.mkdir(); candidate = root / 'candidate.shortcut'; candidate.write_bytes(envelope())
        return root, source, dest, candidate

    def test_failed_payload_comparison_preserves_candidate_and_existing_artifact(self):
        with tempfile.TemporaryDirectory() as temp:
            root, source, dest, candidate = self.prepare(temp)
            final = dest / 'save-to-nas.shortcut'; final.write_bytes(b'previous-artifact')
            with patch.multiple(builder, ROOT=root, SOURCE=source, DEST=dest), patch.object(builder, 'decode_signed', return_value={'different': True}):
                with self.assertRaisesRegex(RuntimeError, 'differs'): builder.build(candidate)
            self.assertEqual(final.read_bytes(), b'previous-artifact')
            self.assertEqual((root / '.shortcut-build/signed.shortcut').read_bytes(), candidate.read_bytes())
            self.assertFalse((dest / 'save-to-nas.meta.json').exists())

    def test_verified_existing_candidate_publishes_matching_hashes_without_resigning(self):
        with tempfile.TemporaryDirectory() as temp:
            root, source, dest, candidate = self.prepare(temp)
            with patch.multiple(builder, ROOT=root, SOURCE=source, DEST=dest), patch.object(builder, 'decode_signed', return_value=WORKFLOW), patch.object(builder.subprocess, 'run') as run:
                builder.build(candidate); run.assert_not_called()
            meta = json.loads((dest / 'save-to-nas.meta.json').read_text())
            self.assertEqual(meta['signed_sha256'], hashlib.sha256(candidate.read_bytes()).hexdigest())
            self.assertEqual(meta['source_sha256'], hashlib.sha256(source.read_bytes()).hexdigest())
            self.assertTrue(meta['payload_verified'])
            self.assertEqual((dest / 'save-to-nas.shortcut').read_bytes(), candidate.read_bytes())


if __name__ == '__main__': unittest.main()

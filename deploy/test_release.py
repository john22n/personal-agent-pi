import hashlib
import io
import json
from pathlib import Path
import tarfile
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch
import zipfile

import release


class ReleaseTest(unittest.TestCase):
    def test_load_accepts_only_the_published_id_or_its_verified_manifest(self):
        config = 'sha256:' + 'a' * 64
        data = json.dumps({'config': {'digest': config}}).encode()
        digest = hashlib.sha256(data).hexdigest()
        manifest = 'sha256:' + digest
        with tempfile.TemporaryDirectory() as path:
            archive = Path(path) / 'runner.tar.gz'
            with tarfile.open(archive, 'w:gz') as tar:
                member = tarfile.TarInfo('blobs/sha256/' + digest)
                member.size = len(data)
                tar.addfile(member, io.BytesIO(data))
            for loaded in (config, manifest):
                host = SimpleNamespace(docker=lambda *args, **kw: 'Loaded image ID: ' + loaded)
                self.assertEqual(release.load_image(host, archive, config), loaded)
            with self.assertRaises(RuntimeError):
                release.load_image(host, archive, 'sha256:' + 'b' * 64)
            with tarfile.open(archive, 'w:gz') as tar:
                tar.addfile(member, io.BytesIO(data.replace(b'aaa', b'bbb')))
            with self.assertRaises(RuntimeError):
                release.load_image(host, archive, config)

    def test_retire_preserves_recovery_chain_and_unmanaged_or_shared_resources(self):
        keep = {'active', 'rollback', 'predecessor'}
        containers = keep | {'legacy', 'obsolete', 'shared', 'tagged'}
        images = {'shared', 'tagged', 'obsolete', 'interrupted'}

        def docker(*args):
            match args:
                case ('ps', '-aq', '--no-trunc'):
                    return '\n'.join(containers)
                case ('ps', '-aq', '--filter', ancestor):
                    return 'legacy' if ancestor == 'ancestor=shared' else ''
                case ('rm', cid):
                    containers.remove(cid)
                case ('image', 'ls', '-aq', '--no-trunc'):
                    return '\n'.join(images)
                case ('image', 'inspect', image):
                    return json.dumps([{'RepoTags': ['custom:latest'] if image == 'tagged' else []}])
                case ('image', 'rm', '--no-prune', image):
                    images.remove(image)
                case _:
                    self.fail(args)

        host = SimpleNamespace(docker=docker, inspect=lambda cid: {'Image': cid, 'State': {'Status': 'exited'}})
        managed = {cid: cid for cid in (containers - {'legacy'}) | {'interrupted', 'already-removed'}}
        release.retire(host, managed, keep)
        self.assertEqual(containers, keep | {'legacy'})
        self.assertEqual(images, {'shared', 'tagged'})

    @patch('release.github')
    def test_release_requires_strict_main_rules_and_github_actions(self, github):
        rules = json.loads(Path(__file__).with_name('main-ruleset.json').read_text())['rules']
        github.return_value = rules
        release.require_protection()
        for rule in rules:
            github.return_value = [other for other in rules if other != rule]
            with self.assertRaises(RuntimeError):
                release.require_protection()
        github.return_value = rules
        params = next(rule['parameters'] for rule in rules if rule['type'] == 'required_status_checks')
        params['strict_required_status_checks_policy'] = False
        with self.assertRaises(RuntimeError):
            release.require_protection()
        params['strict_required_status_checks_policy'] = True
        params['required_status_checks'][0]['integration_id'] = 42
        with self.assertRaises(RuntimeError):
            release.require_protection()

    def test_boot_refuses_an_active_predecessor_after_each_release(self):
        source = b"""IMAGES={'initial'}
PROJECT='initial'
def inspect_pair(cid,profile=None):
    require(cid == PROJECT, 'Wrong project')
"""
        states = {}
        guard = dict(require=release.require, DOCKER=[], run=lambda *args: states[args[-1]])
        exec(source, guard)
        for previous, new in [('initial', 'first'), ('first', 'second')]:
            current = {'Image': previous, 'Id': previous + '-id'}
            source = release.next_guard(source, guard, current, new, new, new + '-scores')
            exec(source, guard)
            self.assertEqual(guard['SCORE_ID'], new + '-scores')
            states[current['Id']] = 'running:no'
            with self.assertRaisesRegex(RuntimeError, 'not safely stopped'):
                guard['inspect_pair'](new)
            states[current['Id']] = 'exited:no'
            guard['inspect_pair'](new)
            with self.assertRaisesRegex(RuntimeError, 'Wrong project'):
                guard['inspect_pair'](previous)

    @patch('release.github')
    def test_main_accepts_only_full_git_object_ids(self, github):
        for sha in ('a1' * 20, 'b2' * 32):
            github.return_value = {'object': {'sha': sha}}
            self.assertEqual(release.head(), sha)
        for sha in ('a' * 39, 'a' * 41, 'a' * 63, 'a' * 65, 'g' * 64):
            github.return_value = {'object': {'sha': sha}}
            with self.assertRaisesRegex(RuntimeError, 'Invalid main revision'):
                release.head()

    @patch('release.github')
    def test_only_current_successful_main_push_can_supply_an_image(self, github):
        sha = 'a' * 40
        run = dict(id=7, head_branch='main', head_sha=sha, event='push', run_attempt=2,
                   path='.github/workflows/production.yml', status='completed', conclusion='success',
                   repository={'id': 1}, head_repository={'id': 1})
        artifact = dict(name=f'runner-{sha}-2', expired=False, workflow_run={'id': 7}, size_in_bytes=512)
        github.side_effect = [{'workflow_runs': [run]}, {'artifacts': [artifact]}]
        self.assertEqual(release.candidate(sha), artifact)
        for change in [dict(head_branch='feature'), dict(event='pull_request'), dict(head_sha='b'*40),
                       dict(head_repository={'id': 2}), dict(path='.github/workflows/other.yml')]:
            github.side_effect = [{'workflow_runs': [run | change]}]
            with self.assertRaises(RuntimeError):
                release.candidate(sha)
        github.side_effect = [{'workflow_runs': [run | dict(conclusion='failure')]}]
        self.assertIsNone(release.candidate(sha))

    @patch('release.github')
    def test_download_requires_verified_archive_before_extraction(self, github):
        with tempfile.TemporaryDirectory() as path:
            folder = Path(path)
            image = 'sha256:' + 'c' * 64
            with zipfile.ZipFile(folder / 'release.zip', 'w') as z:
                z.writestr('image.id', image + '\n')
                z.writestr('runner.tar.gz', b'fixture')
            with self.assertRaises(RuntimeError):
                release.download({'id': 1, 'digest': 'invalid'}, folder)
            self.assertFalse((folder / 'runner.tar.gz').exists())
            digest = hashlib.sha256((folder / 'release.zip').read_bytes()).hexdigest()
            with self.assertRaisesRegex(RuntimeError, 'Unexpected release contents'):
                release.download({'id': 1, 'digest': 'sha256:' + digest}, folder)
            scores = 'sha256:' + 'd' * 64
            with zipfile.ZipFile(folder / 'release.zip', 'a') as z:
                z.writestr('scores.id', scores + '\n')
                z.writestr('scores.tar.gz', b'scores')
            digest = hashlib.sha256((folder / 'release.zip').read_bytes()).hexdigest()
            self.assertEqual(release.download({'id': 1, 'digest': 'sha256:' + digest}, folder),
                             {'runner': image, 'scores': scores})
            self.assertEqual((folder / 'scores.tar.gz').read_bytes(), b'scores')
            self.assertEqual((folder / 'runner.tar.gz').read_bytes(), b'fixture')

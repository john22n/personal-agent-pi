"""Pull a successful main build. Run the installed copy only, never code from the artifact."""
import fcntl
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tarfile
import tempfile
import zipfile


ROOT = Path('/etc/pi-release')
STATE = Path('/var/lib/pi-release')
WORKFLOW = 'production.yml'
MAX_BYTES = 300 * 1024 * 1024
IMAGE_IDS = {'runner': 'image.id', 'scores': 'scores.id'}


def require(condition, message):
    if not condition:
        raise RuntimeError(message)


def github(path, output=None):
    repo = (ROOT / 'repository').read_text().strip()
    require(re.fullmatch(r'[\w.-]+/[\w.-]+', repo), 'Invalid repository')
    token = (ROOT / 'token').read_text().strip()
    require(re.fullmatch(r'[A-Za-z0-9_]+', token), 'Invalid token file')
    # curl drops Authorization on cross-host redirects. Never put the token in argv.
    cmd = ['/usr/bin/curl', '-q', '-fsSL', '--proto', '=https', '--max-time', '300',
           '--max-filesize', str(MAX_BYTES if output else 2**20), '-H', '@-',
           f'https://api.github.com/repos/{repo}/{path}']
    if output:
        cmd.extend(['-o', str(output)])
    data = subprocess.run(cmd, input=f'Authorization: Bearer {token}\n'.encode(),
                          capture_output=True, check=True).stdout
    if not output:
        return json.loads(data)


def head():
    sha = github('git/ref/heads/main')['object']['sha']
    require(re.fullmatch('[a-f0-9]{40}|[a-f0-9]{64}', sha), 'Invalid main revision')
    return sha


def require_protection():
    rules = github('rules/branches/main')
    types = {rule['type'] for rule in rules}
    require({'pull_request', 'deletion', 'non_fast_forward'} <= types, 'Missing main protections')
    require(any(rule['type'] == 'required_status_checks'
                and rule['parameters']['strict_required_status_checks_policy']
                and any(check['context'] == 'verify' and check.get('integration_id') == 15368
                        for check in rule['parameters']['required_status_checks'])
                for rule in rules), 'Missing required GitHub Actions check')


def candidate(sha):
    runs = github(f'actions/workflows/{WORKFLOW}/runs?branch=main&event=push&head_sha={sha}&per_page=1')['workflow_runs']
    if not runs or runs[0]['conclusion'] != 'success' or runs[0]['status'] != 'completed':
        return None
    run = runs[0]
    require(run['head_sha'] == sha and run['event'] == 'push' and run['head_branch'] == 'main'
            and run['path'] == '.github/workflows/' + WORKFLOW
            and run['head_repository']['id'] == run['repository']['id'], 'Unexpected workflow origin')
    name = f"runner-{sha}-{run['run_attempt']}"
    items = github(f"actions/runs/{run['id']}/artifacts?name={name}")['artifacts']
    artifact, = [a for a in items if a['name'] == name and not a['expired']]
    require(artifact['workflow_run']['id'] == run['id'] and artifact['size_in_bytes'] <= MAX_BYTES,
            'Invalid artifact')
    return artifact


def download(artifact, folder):
    archive = folder / 'release.zip'
    github(f"actions/artifacts/{artifact['id']}/zip", archive)
    with archive.open('rb') as f:
        require('sha256:' + hashlib.file_digest(f, 'sha256').hexdigest() == artifact['digest'],
                'Artifact checksum mismatch')
    images = {}
    with zipfile.ZipFile(archive) as z:
        expected = [name for role, id_file in IMAGE_IDS.items() for name in (id_file, role + '.tar.gz')]
        require(sorted(z.namelist()) == sorted(expected) and sum(f.file_size for f in z.infolist()) <= MAX_BYTES,
                'Unexpected release contents')
        for role, id_file in IMAGE_IDS.items():
            require(z.getinfo(id_file).file_size < 100, 'Oversized image ID')
            image = z.read(id_file).decode().strip()
            require(re.fullmatch('sha256:[a-f0-9]{64}', image), 'Invalid image ID')
            images[role] = image
            name = role + '.tar.gz'
            with z.open(name) as src, (folder / name).open('wb') as dest:
                shutil.copyfileobj(src, dest)
    return images


def load_image(host, archive, published):
    output = host.docker('load', '-i', str(archive), timeout=600)
    match = re.fullmatch(r'Loaded image ID: (sha256:[a-f0-9]{64})', output)
    require(match, 'Expected one untagged Docker image')
    loaded = match[1]
    if loaded == published:
        return loaded
    # The classic store identifies images by config; containerd can return the OCI manifest.
    with tarfile.open(archive, 'r|gz') as tar:
        for member in tar:
            if member.name != 'blobs/' + loaded.replace(':', '/'):
                continue
            require(member.isfile() and 0 < member.size <= 2**20, 'Invalid image manifest')
            data = tar.extractfile(member).read()
            require('sha256:' + hashlib.sha256(data).hexdigest() == loaded
                    and json.loads(data)['config']['digest'] == published, 'Image identity mismatch')
            return loaded
    raise RuntimeError('Loaded manifest missing from release')


def switch(host, sha, images):
    # The installed host module owns credentials, origin probes and boot policy.
    original = host.read(host.GUARD)
    pin = host.read(host.PIN, mode=0o600)
    old = pin.decode().strip()
    guard = host.guard(original)
    host.healthy(guard, old, True)
    paired_guard = host.score_guard(original, host.SOCKET_DIR)
    current = host.inspect(old)
    project = 'pi-release-' + sha + '-' + old[:12]
    require(not guard['project_id'](project), 'Candidate already exists')
    require_protection()
    require(head() == sha, 'Superseded release')
    inventory = STATE / 'containers.json'
    managed = json.loads(host.read(inventory, mode=0o600)) if inventory.exists() else {}
    require(isinstance(managed, dict) and all(re.fullmatch('[a-f0-9]{64}', item)
            and re.fullmatch('sha256:[a-f0-9]{64}', digest)
            for item, digest in managed.items()), 'Invalid release inventory')
    previous_scores = guard.get('SCORE_ID')
    if previous_scores:
        require(previous_scores in managed and previous_scores != old, 'Unknown previous scores container')
        previous = host.inspect(previous_scores)
        require(previous['Image'] == managed[previous_scores] and
                previous['Name'] == '/' + guard['PROJECT'] + '-scores-1', 'Previous scores container changed')
    settings = host.pair_settings(project, current, ROOT / 'statpad')
    host.write(STATE / 'attempt', sha.encode())
    cid, scores = host.create_pair(project, images, settings)
    candidates = {cid: images['runner'], scores: images['scores']}
    updated = next_guard(paired_guard, guard, current, images['runner'], project, scores)
    new_guard = host.guard(updated)
    require(guard['project_id'](project) == cid, 'Ambiguous candidate')
    require(guard['inspect_pair'](old) == 'running' and host.read(host.PIN) == pin, 'Runner changed')
    current_main = False
    try:
        require_protection()
        current_main = head() == sha
    finally:
        # Neither candidate has ever started. Keep the deployed pair and its recovery records intact.
        if not current_main:
            retire(host, candidates, set())
            (STATE / 'attempt').unlink()
    if not current_main:
        print('Skipped superseded release', sha, flush=True)
        return
    managed.update(candidates)
    host.write(inventory, json.dumps(managed).encode())
    host.write(STATE / 'previous.guard', original)
    host.write(STATE / 'previous.id', pin)
    try:
        host.docker('start', scores)
        require(host.inspect(scores)['State']['Running'], 'Scores failed to start')
        host.write(host.PIN, host.BLOCK)
        host.stop(guard, old)
        host.docker('start', cid)
        host.healthy(new_guard, cid, True)
        host.docker('exec', cid, 'node', '-e', '''
            require('node:http').get({socketPath: process.env.SCORES_SOCKET, path: '/ready',
              signal: AbortSignal.timeout(3000)}, r => process.exit(r.statusCode === 204 ? 0 : 1));
        ''')
        for route in ('schedules', 'scores'):
            require(host.status(13100, '/api/' + route) == 401, 'Proxy route missing')
        # Process crashes may retry, but only the boot guard can start a pair after reboot.
        host.docker('update', '--restart=on-failure:5', scores)
        host.write(host.GUARD, updated, 0o644)
        host.write(host.PIN, (cid + '\n').encode())
        host.write(STATE / 'deployed', sha.encode())
    except BaseException as error:
        if isinstance(error, subprocess.TimeoutExpired) and list(error.cmd[:len(host.DOCKER)+1]) in (
                host.DOCKER+['start'], host.DOCKER+['stop']):
            raise RuntimeError('Uncertain Docker transition; inspect both runners') from None
        try:
            rollback(host, guard, cid, old, original, pin)
        finally:
            try:
                host.docker('stop', scores)
            except (OSError, subprocess.SubprocessError):
                print('Inspect rejected scores container; stop not confirmed.', file=sys.stderr)
        raise
    if previous_scores:
        host.docker('stop', previous_scores)
    (STATE / 'attempt').unlink()
    print('Deployed', sha, flush=True)
    # The rollback guard depends on its own predecessor. Never prune legacy containers.
    keep = set(managed) & {cid, old, guard.get('PREDECESSOR'), scores, previous_scores}
    retire(host, managed, keep)
    host.write(inventory, json.dumps({item: managed[item] for item in keep}).encode())


def retire(host, managed, keep):
    present = set(host.docker('ps', '-aq', '--no-trunc').splitlines())
    require(keep <= present, 'Missing recovery container')
    retired = set(managed) - keep
    volumes = set()
    for item in retired & present:
        container = host.inspect(item)
        require(container['Image'] == managed[item] and container['State']['Status'] in ('exited', 'created'),
                'Retired container changed or not stopped: ' + item)
        for mount in container.get('Mounts', []):
            require(mount['Type'] == 'volume' and mount['Destination'] == host.SOCKET_DIR and
                    re.fullmatch(r'pi-release-(?:[a-f0-9]{40}|[a-f0-9]{64})-[a-f0-9]{12}', mount['Name']),
                    'Unknown release volume')
            volumes.add(mount['Name'])
        host.docker('rm', item)
    for volume in volumes:
        if not host.docker('ps', '-aq', '--filter', 'volume=' + volume):
            host.docker('volume', 'rm', volume)
    # A previous cleanup may have stopped after removing a container or its image.
    available = set(host.docker('image', 'ls', '-aq', '--no-trunc').splitlines())
    for image in {managed[item] for item in retired} & available:
        if host.docker('ps', '-aq', '--filter', 'ancestor=' + image):
            continue
        info, = json.loads(host.docker('image', 'inspect', image))
        if not info.get('RepoTags') and not info.get('RepoDigests'):
            host.docker('image', 'rm', '--no-prune', image)


def next_guard(original, guard, current, image, project, scores):
    # Preserve the host's fixed legacy checks and rotate just the immediate predecessor.
    before = f"IMAGES={{{current['Image']!r}}}\nPROJECT={guard['PROJECT']!r}\n".encode()
    after = f'IMAGES={{{image!r}}}\nPROJECT={project!r}\n'.encode()
    after += f"PREDECESSOR={current['Id']!r}\n".encode()
    after += f'SCORE_ID={scores!r}\n'.encode()
    marker = b'def inspect_pair(cid,profile=None):\n'
    check = b'''    require(run(*DOCKER,'container','inspect','--format','{{.State.Status}}:{{.HostConfig.RestartPolicy.Name}}',PREDECESSOR)
            in ('exited:no','exited:'),'Previous runner not safely stopped')
'''
    if 'PREDECESSOR' in guard:
        before += f"PREDECESSOR={guard['PREDECESSOR']!r}\n".encode()
    else:
        original = original.replace(marker, marker + check)
    if 'SCORE_ID' in guard:
        before += f"SCORE_ID={guard['SCORE_ID']!r}\n".encode()
    require(original.count(before) == 1 and original.count(marker + check) == 1, 'Unknown boot guard format')
    return original.replace(before, after)


def rollback(host, guard, cid, old, original, pin):
    host.write(host.PIN, host.BLOCK)
    if host.inspect(cid)['State']['Status'] == 'running':
        host.stop(guard, cid)
    require(host.inspect(cid)['State']['Status'] in ('created', 'exited'), 'Candidate not stopped')
    host.write(host.GUARD, original, 0o644)
    if guard['inspect_pair'](old) == 'exited':
        host.docker('start', old)
    host.healthy(guard, old, True)
    host.write(host.PIN, pin)
    print('Rolled back. Further releases blocked until inspected.', flush=True)


def main():
    require(os.geteuid() == 0 and sys.flags.isolated, 'Use root and isolated Python')
    os.umask(0o077)
    # Load the preinstalled, root-owned cutover library, not a file from the checkout.
    spec = importlib.util.spec_from_file_location('host', ROOT / 'host.py')
    host = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(host)
    lock = os.open(host.LIB, os.O_DIRECTORY)
    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    require(not (STATE / 'attempt').exists(), 'Previous release requires inspection')
    sha = head()
    if (STATE / 'deployed').exists() and (STATE / 'deployed').read_text() == sha:
        return
    artifact = candidate(sha)
    if not artifact:
        return
    require_protection()
    require(shutil.disk_usage(STATE).free > 2 * 1024**3, 'Insufficient staging space')
    with tempfile.TemporaryDirectory(dir=STATE) as tmp:
        folder = Path(tmp)
        images = {}
        for role, published in download(artifact, folder).items():
            image = load_image(host, folder / (role + '.tar.gz'), published)
            info, = json.loads(host.docker('image', 'inspect', image))
            cfg = info['Config']
            require(info['Id'] == image and cfg['Labels']['org.opencontainers.image.revision'] == sha
                    and cfg['Labels']['org.opencontainers.image.role'] == role
                    and cfg['User'] == host.ROLES[role].user and not cfg.get('Volumes'), 'Image mismatch')
            images[role] = image
        switch(host, sha, images)


if __name__ == '__main__':
    try:
        main()
    except BaseException as error:
        # Docker inspection output and signed download URLs must not reach journald.
        sys.exit('Release stopped: ' + (str(error) if type(error) is RuntimeError else type(error).__name__))

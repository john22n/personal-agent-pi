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
from typing import NamedTuple
import zipfile


ROOT = Path('/etc/pi-release')
STATE = Path('/var/lib/pi-release')
WORKFLOW = 'production.yml'
MAX_BYTES = 300 * 1024 * 1024
SOCKET_DIR = '/run/pi-scores'
SOCKET = SOCKET_DIR + '/api.sock'


class ContainerSpec(NamedTuple):
    id_file: str
    user: str
    memory: int
    cpu: float
    readonly_socket: bool


ROLES = {'runner': ContainerSpec('image.id', 'node', 256, 0.75, True),
         'scores': ContainerSpec('scores.id', '1000:1000', 64, 0.25, False)}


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
        expected = [name for role, spec in ROLES.items() for name in (spec.id_file, role + '.tar.gz')]
        require(sorted(z.namelist()) == sorted(expected) and sum(f.file_size for f in z.infolist()) <= MAX_BYTES,
                'Unexpected release contents')
        for role, spec in ROLES.items():
            id_file = spec.id_file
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


def create_container(host, project, role, image, env):
    spec = ROLES[role]
    runner = role == 'runner'
    mount = f'type=volume,src={project},dst={SOCKET_DIR},volume-nocopy'
    if spec.readonly_socket:
        mount += ',readonly'
    memory, cpu = spec.memory, spec.cpu
    options = ['--label', 'com.docker.compose.project=' + project, '--publish=127.0.0.1:3100:3000'] if runner else []
    name = project + '-' + role + '-1'
    data = ''.join(k + '=' + v + '\n' for k, v in env.items()).encode()
    cid = host.docker('create', '--pull=never', '--name', name, '--label', 'com.docker.compose.service=' + role,
                      '--restart=no', '--read-only', '--cap-drop=ALL', '--security-opt=no-new-privileges:true',
                      f'--memory={memory}m', f'--memory-swap={memory}m', f'--cpus={cpu}', '--mount', mount,
                      *options, '--env-file=/dev/stdin', image, data=data)
    require(re.fullmatch('[0-9a-f]{64}', cid), 'Invalid container ID')
    item = host.inspect(cid)
    host_config = item['HostConfig']
    actual = host.profile(item)
    volume, = item['Mounts']
    require(item['State']['Status'] == 'created' and item['Image'] == image and item['Name'] == '/' + name
            and item['Config']['User'] == spec.user and not host_config['Privileged'] and host_config['ReadonlyRootfs']
            and not host_config['CapAdd'] and host_config['CapDrop'] in (['CAP_ALL'], ['ALL'])
            and not host_config['PublishAllPorts'] and host_config['RestartPolicy']['Name'] in ('', 'no')
            and host_config['SecurityOpt'] in (['no-new-privileges'], ['no-new-privileges:true'])
            and host_config['Memory'] == host_config['MemorySwap'] == memory * 2**20
            and host_config['NanoCpus'] == cpu * 10**9 and volume['Type'] == 'volume' and volume['Name'] == project
            and volume['Destination'] == SOCKET_DIR and volume['RW'] != spec.readonly_socket
            and all(actual.get(k) == v for k, v in env.items()), 'Candidate isolation mismatch')
    if runner:
        require(host_config['PortBindings'] == {'3000/tcp': [{'HostIp': '127.0.0.1', 'HostPort': '3100'}]}
                and 'STATPAD_API_KEY' not in actual, 'Invalid runner configuration')
    else:
        require(not host_config['PortBindings'] and not (set(actual) & {*host.FIELDS, 'OPENAI_API_KEY'}),
                'Invalid scores configuration')
    return cid


def switch(host, sha, images):
    # The installed host module owns credentials, origin probes and boot policy.
    original = host.read(host.GUARD)
    pin = host.read(host.PIN, mode=0o600)
    old = pin.decode().strip()
    guard = host.guard(original)
    host.healthy(guard, old, True)
    paired_guard = host.score_guard(original, SOCKET_DIR)
    current = host.inspect(old)
    settings = host.profile(current)
    env = {k: settings[k] for k in [*host.FIELDS, 'HOST', 'PORT', 'CHAT_ENABLED', 'OPENAI_API_KEY']}
    env['SCORES_SOCKET'] = SOCKET
    key = host.read(ROOT / 'statpad', mode=0o600).decode().strip()
    require(re.fullmatch(r'[!-~]+', key), 'Invalid Statpad credential')
    scores_env = {'STATPAD_API_KEY': key, 'SCORES_SOCKET': SOCKET, 'SCORES_TIMEZONE': 'America/New_York'}
    require(env['CHAT_ENABLED'] == '1' and all(v and '\n' not in v and '\r' not in v for v in env.values()),
            'Invalid runner settings')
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
    require(project not in host.docker('volume', 'ls', '-q').splitlines(), 'Socket volume exists')
    host.write(STATE / 'attempt', sha.encode())
    host.docker('volume', 'create', '--driver=local', '--opt=type=tmpfs', '--opt=device=tmpfs',
                '--opt=o=size=1m,uid=1000,gid=1000,mode=0700,nosuid,nodev,noexec', project)
    scores = create_container(host, project, 'scores', images['scores'], scores_env)
    cid = create_container(host, project, 'runner', images['runner'], env)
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
            require(mount['Type'] == 'volume' and mount['Destination'] == SOCKET_DIR and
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
                    and cfg['User'] == ROLES[role].user and not cfg.get('Volumes'), 'Image mismatch')
            images[role] = image
        switch(host, sha, images)


if __name__ == '__main__':
    try:
        main()
    except BaseException as error:
        # Docker inspection output and signed download URLs must not reach journald.
        sys.exit('Release stopped: ' + (str(error) if type(error) is RuntimeError else type(error).__name__))

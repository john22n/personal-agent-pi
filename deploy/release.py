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
    with zipfile.ZipFile(archive) as z:
        require(sorted(z.namelist()) == ['image.id', 'runner.tar.gz'] and
                z.getinfo('image.id').file_size < 100 and z.getinfo('runner.tar.gz').file_size <= MAX_BYTES,
                'Unexpected release contents')
        image = z.read('image.id').decode().strip()
        require(re.fullmatch('sha256:[a-f0-9]{64}', image), 'Invalid image ID')
        with z.open('runner.tar.gz') as src, (folder / 'runner.tar.gz').open('wb') as dest:
            shutil.copyfileobj(src, dest)
    return image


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


def switch(host, sha, image):
    # The installed host module owns credentials, Docker isolation, origin probes and boot policy.
    original = host.read(host.GUARD)
    pin = host.read(host.PIN, mode=0o600)
    old = pin.decode().strip()
    guard = host.guard(original)
    host.healthy(guard, old, True)
    current = host.inspect(old)
    settings = host.profile(current)
    env = {k: settings[k] for k in [*host.FIELDS, 'HOST', 'PORT', 'CHAT_ENABLED', 'OPENAI_API_KEY']}
    require(all(v and '\n' not in v and '\r' not in v for v in env.values()), 'Invalid runner settings')
    project = 'pi-release-' + sha + '-' + old[:12]
    host.PROJECT, host.NAME = project, project + '-runner-1'
    require(not guard['project_id'](project), 'Candidate already exists')
    updated = next_guard(original, guard, current, image, project)
    new_guard = host.guard(updated)
    require_protection()
    require(head() == sha, 'Superseded release')
    inventory = STATE / 'containers.json'
    managed = json.loads(host.read(inventory, mode=0o600)) if inventory.exists() else {}
    require(isinstance(managed, dict) and all(re.fullmatch('[a-f0-9]{64}', item)
            and re.fullmatch('sha256:[a-f0-9]{64}', digest)
            for item, digest in managed.items()), 'Invalid release inventory')
    host.write(STATE / 'attempt', sha.encode())
    cid = host.create(image, env)
    require(host.check_candidate(cid, image, env) == 'created', 'Invalid candidate')
    managed[cid] = image
    host.write(inventory, json.dumps(managed).encode())
    require(guard['inspect_pair'](old) == 'running' and host.read(host.PIN) == pin, 'Runner changed')
    host.write(STATE / 'previous.guard', original)
    host.write(STATE / 'previous.id', pin)
    host.write(host.PIN, host.BLOCK)
    try:
        host.stop(guard, old)
        host.docker('start', cid)
        host.healthy(new_guard, cid, True)
        for route in ('schedules', 'scores'):
            require(host.status(13100, '/api/' + route) == 401, 'Proxy route missing')
        host.write(host.GUARD, updated, 0o644)
        host.write(host.PIN, (cid + '\n').encode())
        host.write(STATE / 'deployed', sha.encode())
    except BaseException as error:
        if isinstance(error, subprocess.TimeoutExpired) and list(error.cmd[:len(host.DOCKER)+1]) in (
                host.DOCKER+['start'], host.DOCKER+['stop']):
            raise RuntimeError('Uncertain Docker transition; inspect both runners') from None
        rollback(host, guard, cid, old, original, pin)
        raise
    (STATE / 'attempt').unlink()
    print('Deployed', sha, flush=True)
    # The rollback guard depends on its own predecessor. Never prune legacy containers.
    keep = set(managed) & {cid, old, guard.get('PREDECESSOR')}
    retire(host, managed, keep)
    host.write(inventory, json.dumps({item: managed[item] for item in keep}).encode())


def retire(host, managed, keep):
    present = set(host.docker('ps', '-aq', '--no-trunc').splitlines())
    require(keep <= present, 'Missing recovery container')
    retired = set(managed) - keep
    for item in retired & present:
        container = host.inspect(item)
        require(container['Image'] == managed[item] and container['State']['Status'] in ('exited', 'created'),
                'Retired runner changed or not stopped')
        host.docker('rm', item)
    # A previous cleanup may have stopped after removing a container or its image.
    available = set(host.docker('image', 'ls', '-aq', '--no-trunc').splitlines())
    for image in {managed[item] for item in retired} & available:
        if host.docker('ps', '-aq', '--filter', 'ancestor=' + image):
            continue
        info, = json.loads(host.docker('image', 'inspect', image))
        if not info.get('RepoTags') and not info.get('RepoDigests'):
            host.docker('image', 'rm', '--no-prune', image)


def next_guard(original, guard, current, image, project):
    # Preserve the host's fixed legacy checks and rotate just the immediate predecessor.
    before = f"IMAGES={{{current['Image']!r}}}\nPROJECT={guard['PROJECT']!r}\n".encode()
    after = f'IMAGES={{{image!r}}}\nPROJECT={project!r}\n'.encode()
    after += f"PREDECESSOR={current['Id']!r}\n".encode()
    marker = b'def inspect_pair(cid,profile=None):\n'
    check = b'''    require(run(*DOCKER,'container','inspect','--format','{{.State.Status}}:{{.HostConfig.RestartPolicy.Name}}',PREDECESSOR)
            in ('exited:no','exited:'),'Previous runner not safely stopped')
'''
    if 'PREDECESSOR' in guard:
        before += f"PREDECESSOR={guard['PREDECESSOR']!r}\n".encode()
    else:
        original = original.replace(marker, marker + check)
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
        published = download(artifact, folder)
        image = load_image(host, folder / 'runner.tar.gz', published)
        info, = json.loads(host.docker('image', 'inspect', image))
        require(info['Id'] == image and info['Config']['Labels']['org.opencontainers.image.revision'] == sha
                and info['Config']['User'] == 'node' and not info['Config'].get('Volumes'), 'Image mismatch')
        switch(host, sha, image)


if __name__ == '__main__':
    try:
        main()
    except BaseException as error:
        # Docker inspection output and signed download URLs must not reach journald.
        sys.exit('Release stopped: ' + (str(error) if type(error) is RuntimeError else type(error).__name__))

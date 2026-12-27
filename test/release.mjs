import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import test from 'node:test';
import metadata from '../package.json' with { type: 'json' };

const assets = resolve('dist/release');
const read = path => readFileSync(path, 'utf8');
const hash = path => createHash('sha256').update(readFileSync(path)).digest('hex');
const manifest = JSON.parse(read(join(assets, 'manifest.json')));
const { version, repository, tag, artifacts, source, preview } = manifest;
const privateFile = resolve('dist/bootstrap.json');
const guide = JSON.parse(read(privateFile));
const { commands } = guide;
const binary = 'lohihana-linux-x64';
const legal = ['LICENSE', 'NOTICE', 'THIRD_PARTY_LICENSES.md'];

test('GitHub release and bootstraps agree with the checked-out revision', () => {
  assert.equal(source, execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim());
  assert.equal(repository, 'lohihana/listen');
  assert.equal(preview, 'unsigned beta');
  assert.equal(version, '0.1.0-beta.1');
  assert.equal(version, metadata.version);
  assert.equal(tag, 'v' + version);
  assert.ok(read(join(assets, 'install.ps1')).includes(read('release/profile.ps1').trim()));
  execFileSync('node_modules/.bin/tsc', ['-p', 'tsconfig.json']);
  execFileSync('sh', ['compile-linux.sh']);
  assert.equal(hash('dist/lohihana'), artifacts[binary].sha256);
  assert.equal(execFileSync(process.execPath, ['lohihana.mjs', '--version'], { encoding: 'utf8' }), version + '\n');
  assert.deepEqual(Object.keys(artifacts).sort(), [
    'install.sh', 'install.ps1', binary, 'lohihana-linux-arm64', 'lohihana-darwin-x64', 'lohihana-darwin-arm64',
    'lohihana-windows-x64.exe', ...legal,
  ].sort());
  assert.equal('commands' in manifest, false);
  assert.equal(guide.source, source);
  assert.equal(guide.tag, tag);
  assert.equal(statSync(privateFile).mode & 0o777, 0o600);
  assert.deepEqual(readdirSync(assets).sort(), [...Object.keys(artifacts), 'manifest.json'].sort());
  for (const [name, record] of Object.entries(artifacts)) {
    const path = join(assets, name);
    assert.equal(hash(path), record.sha256);
    assert.equal(statSync(path).size, record.size);
    if (name.startsWith('lohihana-')) {
      const installer = read(join(assets, name.endsWith('.exe') ? 'install.ps1' : 'install.sh'));
      assert.ok(installer.includes(record.sha256));
      assert.ok(installer.includes('https://github.com/' + repository + '/releases/download/' + tag));
      assert.doesNotMatch(installer, /@[A-Z]+@/);
    }
  }
  const licenses = execFileSync(join(assets, binary), ['--licenses'], {
    cwd: 'dist', env: {}, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024,
  });
  assert.equal(licenses, legal.map(read).join('\n'));
  assert.equal(execFileSync(process.execPath, ['lohihana.mjs', '--licenses'], { encoding: 'utf8' }), licenses);
  for (const name of legal) {
    assert.ok(read(name).trim(), name);
    assert.equal(hash(name), artifacts[name].sha256);
    assert.ok(licenses.includes(read(name)), name);
    for (const script of ['install.sh', 'install.ps1']) {
      const installer = read(join(assets, script));
      assert.ok(installer.includes(name) && installer.includes(artifacts[name].sha256), name);
    }
  }
  for (const [command, script] of [[commands.unix, 'install.sh'], [commands.windows, 'install.ps1']]) {
    assert.ok(command.includes('https://github.com/' + repository + '/releases/download/' + tag + '/' + script));
    assert.ok(command.includes(artifacts[script].sha256));
    assert.doesNotMatch(command, /\n|--location|\biex\b|Invoke-Expression|(?:Set|\s)-ExecutionPolicy|Bypass/i);
  }
  const before = hash(join(assets, 'manifest.json'));
  const existing = spawnSync(process.execPath, ['release/build.mjs', repository]);
  assert.match(existing.stderr.toString(), /Occupied release destination/);
  assert.equal(hash(join(assets, 'manifest.json')), before);
  const result = spawnSync(process.execPath, ['release/build.mjs', 'owner/repo;exit']);
  assert.match(result.stderr.toString(), /Specify the GitHub/);
});

// Replace curl and any simulated platform tools only inside the mount namespace.
// No live network, user PATH or service manager.
function fixture(t, mounts = []) {
  const home = mkdtempSync(resolve('dist/release user-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const file = (...args) => join(home, ...args);
  const bin = file('.lohihana-bin', tag, 'lohihana');
  writeFileSync(file('curl'), `#!/bin/sh
set -eu
[ "$1" = -q ]
case " $* " in *" --proto =https --tlsv1.2 "*) ;; *) exit 1 ;; esac
case " $* " in
  */install.sh*) ;;
  *" --connect-timeout 30 --speed-time 30 --speed-limit 1024 --max-time 1800 "*) ;;
  *) exit 1 ;;
esac
while [ "$1" != -o ]; do shift; done
out=$2
shift 2
mode=$(cat "$HOME/mode")
if [ "$out" = /dev/null ]; then
  [ "$1" = -w ] && [ "$2" = '%{redirect_url}' ] || exit 1
  case "$3" in https://github.com/${repository}/releases/download/${tag}/*) ;; *) exit 1 ;; esac
  case "$mode" in
    redirect) echo 'https://release-assets.githubusercontent.com.attacker.invalid/evil' ;;
    *) echo "https://release-assets.githubusercontent.com/\${3##*/}" ;;
  esac
  exit
fi
asset=\${1##*/}
case "$mode:$asset" in
  bootstrap:install.sh|binary:${binary})
    printf '#!/bin/sh\\ntouch "%s/executed"\\n' "$HOME" >"$out"
    chmod 700 "$out" ;;
  acl-*:lohihana-darwin-arm64) printf 'invalid' >"$out" ;;
  interrupted:${binary}) echo partial >"$out"; exit 18 ;;
  signal:NOTICE|signal-bootstrap:install.sh) echo partial >"$out"; kill -TERM "$PPID"; exit 0 ;;
  corrupt:LICENSE|corrupt:NOTICE|corrupt:THIRD_PARTY_LICENSES.md) echo partial >"$out" ;;
  race:${binary})
    mkdir "$HOME/.lohihana-bin/${tag}"
    cp "dist/release/$asset" "$out" ;;
  *) cp "dist/release/$asset" "$out" ;;
esac
`, { mode: 0o700 });
  function run(mode, ...args) {
    writeFileSync(file('mode'), mode);
    const result = spawnSync('/usr/bin/bwrap', [
      '--die-with-parent', '--unshare-net', '--ro-bind', '/', '/', '--dev', '/dev', '--tmpfs', '/tmp',
      // Keep the built bytes visible even for a checkout under /tmp.
      '--ro-bind', assets, assets, '--chdir', process.cwd(),
      '--bind', home, home, '--ro-bind', file('curl'), '/usr/bin/curl', ...mounts, '--', ...args,
    ], { env: { HOME: home, PATH: '/usr/bin:/bin', BUN_BE_BUN: '1' }, encoding: 'utf8', timeout: 30000 });
    assert.ifError(result.error);
    assert.equal(result.signal, null);
    assert.equal(existsSync(file('executed')), false);
    return result;
  }
  return { file, home, bin, run, install: mode => run(mode, '/bin/sh', '-c', commands.unix) };
}

test('only the pinned bootstrap can install the pinned payload, with no in-place replacement', t => {
  const { bin, file, install, run } = fixture(t);
  const directory = file('.lohihana-bin', tag);
  const verify = () => run('clean', '/bin/sh', join(assets, 'install.sh'), '--verify');
  mkdirSync(file('.lohihana-bin', 'vPrevious'), { mode: 0o700, recursive: true });
  const previous = file('.lohihana-bin', 'vPrevious', 'lohihana');
  writeFileSync(previous, 'prior');
  for (const mode of ['redirect', 'bootstrap', 'signal-bootstrap', 'interrupted', 'signal', 'corrupt', 'binary']) {
    const result = install(mode);
    assert.notEqual(result.status, 0);
    if (['bootstrap', 'binary', 'corrupt'].includes(mode)) assert.match(result.stderr, /SHA-256 mismatch/);
    assert.deepEqual(readdirSync(file('.lohihana-bin')), ['vPrevious']);
    assert.equal(read(previous), 'prior');
  }
  assert.notEqual(install('race').status, 0);
  assert.deepEqual(readdirSync(directory), []);
  assert.notEqual(install('clean').status, 0);
  assert.deepEqual(readdirSync(directory), []);
  rmSync(directory, { recursive: true });
  const result = install('clean');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, 'lohihana ' + version + '  ' + bin + '\n');
  assert.equal(statSync(bin).mode & 0o777, 0o700);
  assert.equal(hash(bin), artifacts[binary].sha256);
  assert.equal(install('clean').status, 0);
  assert.equal(verify().status, 0);
  for (const name of legal) {
    const path = join(directory, name);
    assert.equal(statSync(path).mode & 0o777, 0o600);
    assert.equal(hash(path), artifacts[name].sha256);
    writeFileSync(path, 'altered');
    assert.match(verify().stderr, /SHA-256 mismatch/);
    assert.notEqual(install('clean').status, 0);
    assert.equal(read(path), 'altered');
    copyFileSync(join(assets, name), path);
    chmodSync(path, 0o600);
  }
  writeFileSync(bin, 'occupied');
  assert.notEqual(install('clean').status, 0);
  assert.equal(read(bin), 'occupied');
  assert.equal(read(previous), 'prior');
});

test('unsafe destinations fail closed', t => {
  const { file, home, install, run } = fixture(t);
  for (const args of [['--unknown'], ['--verify', '--unknown'], ['']]) {
    const result = run('clean', '/bin/sh', join(assets, 'install.sh'), ...args);
    assert.match(result.stderr, /Usage/);
  }
  chmodSync(home, 0o777);
  assert.match(install('clean').stderr, /ownership and permissions/);
  chmodSync(home, 0o700);
  symlinkSync(home, file('.lohihana-bin'));
  assert.match(install('clean').stderr, /private listener directory/);
  assert.equal(existsSync(file(tag)), false);
  const odd = file('untrusted=path');
  mkdirSync(odd, { mode: 0o700 });
  const invalid = spawnSync('/bin/sh', [join(assets, 'install.sh'), '--verify'],
    { env: { HOME: odd }, encoding: 'utf8' });
  assert.match(invalid.stderr, /Unsafe home path/);
});

test('Darwin rejects added ACL grants before trusting bootstrap, ancestors, stage or installed file', t => {
  const mounts = ['--ro-bind', '/usr/bin/stat', '/tmp/host-stat'];
  const { file, bin, install, run } = fixture(t, mounts);
  function tool(name, script) {
    writeFileSync(file(name), '#!/bin/sh\nset -eu\n' + script, { mode: 0o700 });
    mounts.push('--ro-bind', file(name), '/usr/bin/' + name);
  }
  tool('uname', '[ "$1" = -s ] && echo Darwin || echo arm64');
  tool('stat', `exec /tmp/host-stat -c '%u:%a' "$3"`);
  tool('ls', `[ "$1" = -Lled ]
echo 'drwx------ user staff'
case "$(cat "$HOME/mode"):$2" in
  acl-bootstrap:/tmp/lohihana.*/install.sh|acl-parent:"$HOME"|acl-stage:*/.fetch.*|acl-bin:*/lohihana)
    echo ' 0: group:staff allow write,delete_child' ;;
  *) echo ' 0: group:everyone deny delete' ;;
esac`);
  for (const mode of ['acl-bootstrap', 'acl-parent', 'acl-stage']) {
    assert.match(install(mode).stderr, /Unsafe macOS ACL/);
    assert.equal(existsSync(bin), false);
  }
  assert.match(install('acl-normal').stderr, /SHA-256 mismatch/);
  mkdirSync(file('.lohihana-bin', tag), { mode: 0o700 });
  for (const name of legal) {
    copyFileSync(join(assets, name), file('.lohihana-bin', tag, name));
    chmodSync(file('.lohihana-bin', tag, name), 0o600);
  }
  copyFileSync(join(assets, 'lohihana-darwin-arm64'), bin);
  chmodSync(bin, 0o700);
  const verify = mode => run(mode, '/bin/sh', join(assets, 'install.sh'), '--verify');
  assert.match(verify('acl-bin').stderr, /Unsafe macOS ACL/);
  assert.equal(verify('acl-normal').status, 0);
});

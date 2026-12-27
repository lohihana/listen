import { signIntel, verifyMachO } from './macho.mjs';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import metadata from '../package.json' with { type: 'json' };
import compiler from '../compiler/package.json' with { type: 'json' };
import cross from '../compiler/targets/package.json' with { type: 'json' };

const run = (cmd, args, cwd = '.') => execFileSync(cmd, args, { cwd, encoding: 'utf8' }).trim();
const destination = resolve('dist/release');
const bootstrap = resolve('dist/bootstrap.json');
const { version } = metadata;
const repository = process.argv[2];
if (process.argv.length !== 3 || repository !== 'lohihana/listen') {
  throw new Error('Specify the GitHub repository lohihana/listen.');
}
if (!/^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)-beta\.[1-9]\d*$/.test(version)) {
  throw new Error('Expected a release version of the form X.Y.Z-beta.N.');
}
if (run('git', ['rev-parse', '--show-prefix'])) {
  throw new Error('Build at the root of the standalone listener repository.');
}
if (run('git', ['status', '--porcelain', '--untracked-files=all', '--', '.'])) {
  throw new Error('Build from a clean listener source tree.');
}
const source = run('git', ['rev-parse', 'HEAD']);
if (lstatSync(destination, { throwIfNoEntry: false })) throw new Error('Occupied release destination.');
if (lstatSync(bootstrap, { throwIfNoEntry: false })) throw new Error('Occupied bootstrap destination.');
const legal = ['LICENSE', 'NOTICE', 'THIRD_PARTY_LICENSES.md'];
run('git', ['ls-files', '--error-unmatch', '--', ...legal]);
for (const file of legal) {
  if (!lstatSync(file).isFile() || !readFileSync(file, 'utf8').trim()) throw new Error('Missing legal text in ' + file);
}
const bun = run('compiler/node_modules/@oven/bun-linux-x64/bin/bun', ['--version']);
if (![...Object.values(compiler.devDependencies), ...Object.values(cross.devDependencies)].every(v => v === bun)) {
  throw new Error('Use the same pinned Bun version for compiler and targets.');
}
const tag = 'v' + version;
const base = 'https://github.com/' + repository + '/releases/download/' + tag;
mkdirSync('dist', { recursive: true });
if (!lstatSync('dist').isDirectory()) throw new Error('Expected a regular dist directory.');
const work = mkdtempSync(resolve('dist/.build-'));
const out = resolve(work, 'release');
try {
  for (const file of ['package.json', 'lohihana.mjs', ...legal]) copyFileSync(file, resolve(work, file));
  run('node_modules/.bin/tsc', ['-p', 'tsconfig.json', '--outDir', resolve(work, 'dist')]);
  build();
  // Same filesystem. GNU mv -n can skip an occupied directory and still return success.
  run('mv', ['-nT', out, destination]);
  if (lstatSync(out, { throwIfNoEntry: false })) throw new Error('Occupied release destination.');
} finally {
  rmSync(work, { recursive: true, force: true });
}
console.log('Unsigned beta preview in dist/release for ' + source);

function build() {
  const artifacts = {};
  function describe(name) {
    const path = resolve(out, name);
    const sha256 = createHash('sha256').update(readFileSync(path)).digest('hex');
    return artifacts[name] = { size: statSync(path).size, sha256 };
  }
  const formats = {
    'linux-x64': /^ELF 64-bit .*x86-64/,
    'linux-arm64': /^ELF 64-bit .*ARM aarch64/,
    'darwin-x64': /^Mach-O 64-bit x86_64 executable/,
    'darwin-arm64': /^Mach-O 64-bit arm64 executable/,
    'windows-x64': /^PE32\+ executable .*\(console\).*x86-64/,
  };
  mkdirSync(out);
  const pins = [];
  const documents = [];
  for (const file of legal) {
    copyFileSync(resolve(work, file), resolve(out, file));
    const { size, sha256 } = describe(file);
    pins.push('  ' + file + ') size=' + size + '; sha=' + sha256 + ' ;;');
    documents.push(`  @{ Name = '${file}'; Asset = '${file}'; Size = ${size}; Sha = '${sha256}' }`);
  }
  for (const [target, format] of Object.entries(formats)) {
    const windows = target === 'windows-x64';
    const name = 'lohihana-' + target + (windows ? '.exe' : '');
    const path = resolve(out, name);
    // Bun embeds the output basename. Use the same name as the tested executable.
    const staged = resolve(out, windows ? 'lohihana.exe' : 'lohihana');
    run('sh', ['compile-linux.sh', target, staged, work]);
    renameSync(staged, path);
    if (!format.test(run('file', ['-b', path]))) throw new Error('Unexpected executable format for ' + target);
    if (target === 'darwin-x64') writeFileSync(path, signIntel(readFileSync(path)));
    if (target.startsWith('darwin-')) {
      const pages = verifyMachO(readFileSync(path), target);
      console.log(target + ' ad-hoc signature verified over ' + pages + ' pages');
    }
    const { size, sha256 } = describe(name);
    if (!windows) pins.push('  ' + target + ') size=' + size + '; sha=' + sha256 + ' ;;');
  }
  const win = artifacts['lohihana-windows-x64.exe'];
  // Bootstrap and installer enforce the same path policy before executing downloads.
  // A stock macOS home can carry an everyone deny-delete entry.
  const acl = [
    'safe_acl() { if [ "$os" = Darwin ]; then',
    'a=$(LC_ALL=C ls -Lled "$1") || exit 1;',
    'printf "%s\\n" "$a" | awk "NR>1 && !/^[[:space:]]*0: (group:)?everyone (inherited )?deny delete$/ {exit 1} END{if (!NR) exit 1}"',
    '|| { echo "Unsafe macOS ACL." >&2; exit 1; }; fi; }',
  ].join(' ');
  const profile = readFileSync('release/profile.ps1', 'utf8').trim();
  const installers = {};
  for (const name of ['install.sh', 'install.ps1']) {
    const template = readFileSync('release/' + name, 'utf8');
    const body = template.replace('@VERSION@', version).replace('@BASE@', base)
      .replace('@ACL@', () => acl).replace('@PROFILE@', () => profile)
      .replace('@DOCUMENTS@', documents.join('\n'))
      .replace('@PINS@', pins.join('\n')).replace('@SHA@', win.sha256).replace('@SIZE@', String(win.size));
    writeFileSync(resolve(out, name), body);
    installers[name] = describe(name).sha256;
  }
  // Only distribute these commands through a trusted guide after independent
  // verification. A replaced manifest must never supply the initial trust pin.
  const unix = [
    '/usr/bin/env -i HOME="$HOME" PATH=/usr/bin:/bin /bin/sh -ec \x27umask 077',
    'os=$(uname -s)', acl, 'safe_acl /', 'safe_acl /tmp',
    'd=$(mktemp -d /tmp/lohihana.XXXXXXXX)',
    'trap "rm -f $d/install.sh; rmdir $d" EXIT',
    'trap "exit 1" HUP INT TERM',
    'safe_acl "$d"',
    'get() { curl -q -gfsS --proto =https --tlsv1.2 --max-time 30 --max-filesize ' + artifacts['install.sh'].size + ' "$@"; }',
    'url=$(get -o /dev/null -w "%{redirect_url}" ' + base + '/install.sh)',
    'case "$url" in https://release-assets.githubusercontent.com/*) ;; *) exit 1 ;; esac',
    'get -o "$d/install.sh" "$url"',
    'safe_acl "$d/install.sh"',
    'sum=$(openssl dgst -sha256 < "$d/install.sh")',
    '[ "${sum##* }" = ' + installers['install.sh'] + ' ] || { echo "Installer SHA-256 mismatch." >&2; exit 1; }',
    '/bin/sh "$d/install.sh"\x27',
  ].join('; ');
  const windows = [
    "& { $ErrorActionPreference='Stop'",
    profile.split(/\r?\n/).map(line => line.trim()).join('; '),
    "$d=Join-Path $local ([guid]::NewGuid().ToString())",
    "$p=Join-Path $d 'install.ps1'",
    'New-PrivateDirectory $d',
    'try { Assert-Private $d $true',
    "Get-Asset '" + base + "/install.ps1' $p " + artifacts['install.ps1'].size,
    'Assert-Private $p $false',
    '$lock=[IO.File]::OpenRead($p)',
    "try { if ((Get-FileHash -InputStream $lock -Algorithm SHA256).Hash -ne '" + installers['install.ps1'] + "') { throw 'Installer SHA-256 mismatch.' }",
    '& $p } finally { $lock.Dispose() } } finally { [IO.File]::Delete($p); [IO.Directory]::Delete($d) } }',
  ].join('; ');
  const tools = { node: process.version, npm: run('npm', ['-v']), typescript: run('node_modules/.bin/tsc', ['-v']), bun };
  const privateGuide = { source, tag, commands: { unix, windows } };
  writeFileSync(bootstrap, JSON.stringify(privateGuide, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  const manifest = { version, tag, repository, source, preview: 'unsigned beta', tools, artifacts };
  writeFileSync(resolve(out, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
}

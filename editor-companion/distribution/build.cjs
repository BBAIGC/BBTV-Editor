'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { build, Platform, Arch } = require('electron-builder');
const { path7za } = require('7zip-bin');
const locked = require('./host-lock.json');
const project = path.resolve(__dirname, '../..');
const component = path.join(project, 'editor-companion');
const { version } = require('../package.json');

function sha256(file) {
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function run(executable, args) {
  return execFileSync(executable, args, { encoding: 'utf8', windowsHide: true, maxBuffer: 16 * 1024 * 1024 });
}

async function main() {
  const [outDir, hostExe, hostSource, nativeDir, mode] = process.argv.slice(2);
  if (![outDir, hostExe, hostSource, nativeDir].every(value => value && path.isAbsolute(value)) || !['signed', 'preview'].includes(mode)) throw Error('Expected absolute output, published host installer, published host source, native package directory, and signed or preview.');
  fs.mkdirSync(outDir, { recursive: true });
  assert.equal(sha256(hostExe), locked.installer.sha256);
  assert.equal(sha256(hostSource), locked.source.sha256);
  const git = (...args) => run('git', ['-C', project, ...args]).trim();
  assert.equal(git('status', '--porcelain', '--untracked-files=no'), '');
  assert.equal(git('remote', 'get-url', 'origin').replace(/\.git$/, ''), 'https://github.com/BBAIGC/BBTV-Editor');
  const commit = git('rev-parse', 'HEAD'), source = path.join(outDir, 'BBTV-Editor-' + version + '-source.zip');
  run('git', ['-C', project, '-c', 'core.autocrlf=false', '-c', 'core.eol=lf', 'archive', '--format=zip', '--output=' + source, commit]);
  const stage = fs.mkdtempSync(path.join(outDir, 'public-host-'));
  const directories = ['comfy-api-input-repair', 'desktop', 'h3-continuum', 'h3-image-support', 'h3-motion-source-repair', 'licenses', 'media-tools', 'next', 'seedvr2-source-repair'];
  run(path7za, ['x', '-y', '-bb0', '-o' + stage, hostExe, ...directories.map(name => 'resources/' + name + '/*'), 'resources/provenance.json']);
  const resources = path.join(stage, 'resources');
  assert.equal(fs.readFileSync(path.join(resources, 'next/.next/BUILD_ID'), 'utf8').trim(), locked.buildId);
  const nativeReport = JSON.parse(fs.readFileSync(path.join(nativeDir, '../build-result.json'), 'utf8'));
  assert.equal(nativeReport.success, true);
  assert.equal(nativeReport.sha256, sha256(path.join(nativeDir, 'BBTV-Editor.exe')));
  const binaryFiles = ['LICENSE', 'THIRD_PARTY_NOTICES.md', 'BBTV-Editor.exe'];
  for (const name of fs.readdirSync(nativeDir)) assert.ok(binaryFiles.includes(name) || name.toLowerCase().endsWith('.dll'), 'Unexpected native payload ' + name);
  const extraResources = directories.map(name => ({ from: path.join(resources, name), to: name, filter: name === 'desktop' ? ['**/*', '!app-updates.cjs', '!editor-companion.cjs'] : ['**/*'] }));
  for (const [from, to] of [
    [path.join(resources, 'provenance.json'), 'provenance.json'],
    [nativeDir, 'editor-native'],
    [path.join(project, 'desktop/editor-fullscreen.cjs'), 'editor-fullscreen.cjs'],
    [path.join(project, 'desktop/editor-companion.cjs'), 'desktop/editor-companion.cjs'],
    [path.join(__dirname, 'editor-downloads.cjs'), 'desktop/app-updates.cjs'],
    [path.join(__dirname, 'release-version.cjs'), 'desktop/release-version.cjs'],
    [source, 'source/BBTV-Editor-source.zip'],
    [path.join(__dirname, 'host-lock.json'), 'source/host-lock.json'],
  ]) extraResources.push({ from, to });
  const icon = path.join(component, 'assets/icon.ico');
  const application = path.join(stage, 'app');
  fs.mkdirSync(application);
  const applicationFiles = ['main.cjs', 'native-editor.cjs', 'native-captions.cjs', 'native-tools.cjs', 'preload.cjs', 'focus-canvas.cjs', 'standalone-host.cjs', 'standalone-inference.cjs', 'updates.cjs', 'window-state.cjs', 'status.js', 'status.html', 'package.json', 'NOTICE.txt', 'LICENSE.txt', 'assets/icon.ico', 'assets/icon.svg'];
  for (const name of applicationFiles) {
    fs.mkdirSync(path.join(application, path.dirname(name)), { recursive: true });
    fs.copyFileSync(path.join(component, name), path.join(application, name));
  }
  const artifacts = await build({ projectDir: application, targets: Platform.WINDOWS.createTarget(['nsis'], Arch.x64), config: {
    appId: 'cn.ainivox.bbtv-editor', productName: 'BBTV剪辑台', electronVersion: '41.0.2',
    ...(process.env.BBTV_ELECTRON_DIST ? { electronDist: process.env.BBTV_ELECTRON_DIST } : {}),
    directories: { app: application, output: path.join(outDir, 'package') },
    files: applicationFiles,
    extraResources, asar: true, npmRebuild: false, electronFuses: { onlyLoadAppFromAsar: true, enableEmbeddedAsarIntegrityValidation: true },
    afterPack: async ({ appOutDir }) => {
      const original = path.join(resources, 'next'), packaged = path.join(appOutDir, 'resources/next');
      const dependencies = JSON.parse(fs.readFileSync(path.join(original, 'runtime-dependencies.json'))).files;
      for (const { path: name, bytes, sha256: expected } of dependencies) {
        if (!name.startsWith('node_modules/') || name.split('/').includes('..') || name.includes('\\')) throw Error('Invalid published runtime dependency ' + name);
        const from = path.join(original, name), to = path.join(packaged, name);
        assert.equal(fs.statSync(from).size, bytes);
        assert.equal(sha256(from), expected);
        fs.mkdirSync(path.dirname(to), { recursive: true });
        fs.copyFileSync(from, to);
        assert.equal(sha256(to), expected);
      }
    },
    forceCodeSigning: mode === 'signed', win: { executableName: 'BBTV-Editor', icon, artifactName: 'BBTV-Editor-Setup-${version}.${ext}' },
    nsis: { include: path.join(component, 'installer.nsh'), oneClick: false, perMachine: false, allowElevation: false, allowToChangeInstallationDirectory: true, createDesktopShortcut: true, createStartMenuShortcut: true, shortcutName: 'BBTV剪辑台', uninstallDisplayName: 'BBTV剪辑台', installerIcon: icon, uninstallerIcon: icon, installerHeaderIcon: icon },
  } });
  const installer = artifacts.find(file => file.endsWith('.exe'));
  assert.ok(installer);
  const report = { version, commit, installer, bytes: fs.statSync(installer).size, sha256: sha256(installer), source, sourceBytes: fs.statSync(source).size, sourceSha256: sha256(source), nativeSha256: nativeReport.sha256, hostDependency: locked, mode };
  fs.writeFileSync(path.join(outDir, 'build-receipt.json'), JSON.stringify(report, null, 2) + '\n');
}
main().catch(error => { console.error(error); process.exitCode = 1; });


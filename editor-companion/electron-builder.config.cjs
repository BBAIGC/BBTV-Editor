'use strict';
/* eslint-disable @typescript-eslint/no-require-imports -- Independent optional editor shell packaging. */
const path = require('node:path');
const project = path.resolve(__dirname, '..');
const { electronFuses } = require('../scripts/lib/bbtv-package-protection.cjs');
const buildRoot = process.env.BBTV_EDITOR_BUILD_ROOT || path.join(project, 'output/builds', require('../package.json').version, 'editor-companion');
const runtimeRoot = process.env.BBTV_EDITOR_RUNTIME_RESOURCES;
const nativeRoot = process.env.BBTV_EDITOR_NATIVE_RESOURCES || path.join(project, 'output/builds', require('../package.json').version, 'editor-native/package');
module.exports = {
  appId: 'cn.ainivox.bbtv-editor', productName: 'BBTV剪辑台', electronVersion: '41.0.2',
  directories: { app: __dirname, output: path.join(buildRoot, 'package') },
  files: [{ from: __dirname, to: '.', filter: ['**/*','!electron-builder.config.cjs','!installer.nsh','!installer-processes.ps1','!**/*.map','!**/*.pdb','!node_modules{,/**/*}'] }],
  extraResources: [
    { from: path.join(project,'desktop/resource-locations.cjs'), to: 'desktop/resource-locations.cjs' },
    { from: path.join(project,'config/package-provenance.json'), to: 'provenance.json' },
    { from: path.join(project,'docs/licenses/BBTV-NOTICE.txt'), to: 'licenses/BBTV-NOTICE.txt' },
    { from: nativeRoot, to: 'editor-native', filter: ['**/*', '!**/*.map', '!**/*.pdb'] },
    { from: path.join(project,'desktop/editor-fullscreen.cjs'), to: 'editor-fullscreen.cjs' },
    { from: process.env.BBTV_EDITOR_SOURCE_ARCHIVE || path.join(buildRoot,'BBTV-Editor-source.zip'), to: 'source/BBTV-Editor-source.zip' },
    ...['runtime.cjs','server-bootstrap.cjs','windows-owned-process.cjs','windows-system-tools.cjs','process-resource-guard.cjs','diagnostics.cjs','editor-host-discovery.cjs','app-updates.cjs','editor-companion.cjs','inference-setup.cjs','inference-runtime.cjs','inference-device-check.cjs','comfy-discovery.cjs','inference-bootstrap.cjs','inference-schedulers.cjs','inference-lora-compat.cjs','model-worker-broker.cjs','inference-source-repair.cjs','comfy-api-source-repair.cjs','h3-image-support.cjs','h3-continuum-plugin.cjs','model-runtime-node.py','continuum-bridge.py'].map(name => ({ from: path.join(project,'desktop',name), to: 'desktop/' + name })),
    { from: path.join(project,'desktop/h3-motion-source-repair.cjs'), to: 'desktop/h3-motion-source-repair.cjs' },
    ...['h3-continuum','h3-image-support','comfy-api-input-repair','seedvr2-source-repair','h3-motion-source-repair'].map(name => ({ from: path.join(project,'desktop/assets',name), to: name, filter: ['**/*', '!**/__pycache__{,/**/*}', '!**/*.pyc'] })),
    ...(runtimeRoot ? [{ from: path.join(runtimeRoot, 'next'), to: 'next', filter: ['**/*', '!data{,/**/*}', '!**/.env{,.*}', '!**/*.log'] }, { from: path.join(runtimeRoot,'media-tools'), to:'media-tools',filter:['**/*'] }] : []),
  ],
  electronDist: path.join(project,'output/build-tools/electron'),
  asar: true, electronFuses, npmRebuild: false, buildDependenciesFromSource: false,
  beforePack: () => require('../scripts/package-editor-source.cjs').rejectSharedEditorPackage(),
  afterPack: async context => {
    if (!require('node:fs').existsSync(path.join(context.appOutDir, 'resources/editor-native/BBTV-Editor.exe'))) throw new Error('Full native editor executable is missing.');
    if (!runtimeRoot) throw new Error('Standalone editor runtime is missing.');
    require('node:child_process').execFileSync(path.join(process.env.SystemRoot || 'C:/Windows','System32/WindowsPowerShell/v1.0/powershell.exe'), ['-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-File',path.join(project,'scripts/copy-desktop-runtime.ps1'),'-SourceRoot',path.join(runtimeRoot,'next'),'-DestinationRoot',path.join(context.appOutDir,'resources/next')], { windowsHide:true,timeout:600000,encoding:'utf8',maxBuffer:256*1024 });
    require(path.join(project,'scripts/lib/bbtv-runtime-dependencies.cjs')).verifyRuntimeDependencies(path.join(context.appOutDir,'resources/next'));
    if (!require('node:fs').existsSync(path.join(context.appOutDir, 'resources/source/BBTV-Editor-source.zip'))) throw new Error('Complete editor source archive is missing.');
  },
  win: { target: [{ target: 'nsis', arch: ['x64'] }], executableName: 'BBTV-Editor', icon: path.join(__dirname,'assets/icon.ico'), artifactName: 'BBTV-Editor-Setup-${version}.${ext}', signAndEditExecutable: true },
  nsis: { include: path.join(__dirname,'installer.nsh'), oneClick: false, perMachine: false, allowElevation: false, allowToChangeInstallationDirectory: true, createDesktopShortcut: true, createStartMenuShortcut: true, shortcutName: 'BBTV剪辑台', uninstallDisplayName: 'BBTV剪辑台', installerIcon: path.join(__dirname,'assets/icon.ico'), uninstallerIcon: path.join(__dirname,'assets/icon.ico'), installerHeaderIcon: path.join(__dirname,'assets/icon.ico') },
};

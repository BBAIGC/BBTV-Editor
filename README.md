# BBTV 剪辑 0.2.7

这里保存 BBTV 剪辑 0.2.7 的 Concat 原生编辑器、Electron 桌面集成，以及剪辑工程与画布会话接口的发行版源码。可独立构建的程序是 Windows x64 原生编辑器。

原生编辑器基于 Concat 0.2.11，参考提交为 `6c9558aa2fd1d62ae75e891ef15817b5cd098aa7`。完整 Rust/Slint 源码、BBTV 的修改、Cargo 锁文件、界面与字体资源均在 `editor-native/concat/`。[Concat 上游](https://github.com/jub0t/Concat/tree/6c9558aa2fd1d62ae75e891ef15817b5cd098aa7)

## 构建原生编辑器

在 Windows x64 安装 Rust stable、Visual Studio 2022 的 C++ 桌面开发工具和 CMake 工具，以及 Python 3.11 或更高版本。在仓库根目录运行：

```powershell
python scripts/build-editor-native.py --version 0.2.7 --profile app
```

脚本按锁文件下载并校验 FFmpeg 和 ONNX Runtime，准备 libclang 与 Skia，使用 Cargo 的 `--locked` 模式构建。产物位于 `output/builds/0.2.7/editor-native/package/`。运行其中的 `BBTV-Editor.exe`，并保留同目录的 DLL。

## 构建 Windows 安装器

在本仓库根目录安装 Node.js 22 或更高版本。构建器使用 Electron 41.0.2、electron-builder 26.8.1 和 7zip-bin 5.2.0。先按上节命令生成原生程序，再根据 `editor-companion/distribution/host-lock.json` 的固定版本链接下载已经公开的宿主安装包及其完整对应源码。旧宿主源码包中的 `BUILD-BBTV.txt`、锁文件和构建脚本说明如何重新构建宿主。

以下 PowerShell 示例从本仓库读取依赖锁，并校验构建所用的宿主文件。

```powershell
npm install --no-save --package-lock=false electron@41.0.2 electron-builder@26.8.1 7zip-bin@5.2.0
$lock = Get-Content editor-companion/distribution/host-lock.json -Raw | ConvertFrom-Json
$work = (New-Item -Force -ItemType Directory output/builds/0.2.7/desktop).FullName
$bin = Join-Path $work 'published-host.exe'
$src = Join-Path $work 'published-host-source.zip'
Invoke-WebRequest $lock.installer.url -OutFile $bin
Invoke-WebRequest $lock.source.url -OutFile $src
$native = (Resolve-Path output/builds/0.2.7/editor-native/package).Path
node editor-companion/distribution/build.cjs $work $bin $src $native preview
```

签名发行构建在已配置 Windows 代码签名证书的环境中使用 `signed`。安装器位于输出目录的 `package` 子目录。源码包根据当前 Git 提交生成。发行依赖锁随安装器保存在 `resources/source/host-lock.json`。宿主的 Next.js、媒体工具和引擎集成按原发行版提取，可从独立的 GitHub 发行附件获取并核对 SHA-256。此次修改的 Electron 壳、原生剪辑和编辑器下载流程来自本仓库。

## 许可证

Concat 原作者为 Jareer Abdullah 与 Concat 贡献者。原生编辑器与 BBTV 对 Concat 的修改采用 AGPL-3.0-or-later。第三方字体、模型和组件各自的许可见原生源树中的说明。[AGPL 许可全文](LICENSE) · [第三方声明](editor-native/concat/THIRD_PARTY_NOTICES.md) · [上游归属](docs/licenses/Concat-NOTICE.txt)

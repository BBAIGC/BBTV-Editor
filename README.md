# BBTV 剪辑 0.2.6

这里保存 BBTV 剪辑 0.2.6 的 Concat 原生编辑器、Electron 桌面集成，以及剪辑工程与画布会话接口的发行版源码。可独立构建的程序是 Windows x64 原生编辑器。

原生编辑器基于 Concat 0.2.11，参考提交为 `6c9558aa2fd1d62ae75e891ef15817b5cd098aa7`。完整 Rust/Slint 源码、BBTV 的修改、Cargo 锁文件、界面与字体资源均在 `editor-native/concat/`。[Concat 上游](https://github.com/jub0t/Concat/tree/6c9558aa2fd1d62ae75e891ef15817b5cd098aa7)

## 构建原生编辑器

在 Windows x64 安装 Rust stable、Visual Studio 2022 的 C++ 桌面开发工具和 CMake 工具，以及 Python 3.11 或更高版本。在仓库根目录运行：

```powershell
python scripts/build-editor-native.py --version 0.2.6 --profile app
```

脚本按锁文件下载并校验 FFmpeg 和 ONNX Runtime，准备 libclang 与 Skia，使用 Cargo 的 `--locked` 模式构建。产物位于 `output/builds/0.2.6/editor-native/package/`。运行其中的 `BBTV-Editor.exe`，并保留同目录的 DLL。

## 发行版与集成

`editor-companion/` 是 Electron 窗口、更新、原生剪辑工具与安装器集成。`app/editor/`、`app/api/editor-*/`、`components/editor-*`、`desktop/editor-*` 及 `lib/editor-*` 保存剪辑网页和会话适配。发行安装器还嵌入 BBTV 画布 0.1.53 的 Next.js 服务。重建完整安装器需要该版画布运行时与构建环境。

本仓库按 0.2.6 已发布对应源码存档提取各源码文件。原生可执行文件 SHA-256 为 `97d972a4fd43dc6e4da6390fea0c04c3ec7f4b535fb086a0c5310368d1988566`。Windows 安装包 SHA-256 为 `8a459986e1b452c40f211bf86ee76f7575ba17505f476ccad52c644d3db0b93d`。[官方版本清单](https://bbtv.ainivox.cn/editor/latest.json)

## 许可证

Concat 原作者为 Jareer Abdullah 与 Concat 贡献者。原生编辑器与 BBTV 对 Concat 的修改采用 AGPL-3.0-or-later。第三方字体、模型和组件各自的许可见原生源树中的说明。[AGPL 许可全文](LICENSE) · [第三方声明](editor-native/concat/THIRD_PARTY_NOTICES.md) · [上游归属](docs/licenses/Concat-NOTICE.txt)

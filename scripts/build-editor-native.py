"""Build the complete pinned Concat editor with project-local dependencies and logs."""
from __future__ import annotations

import argparse
import atexit
import ctypes
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import time
import zipfile

ROOT = Path(__file__).resolve().parent.parent


def digest(filename: Path) -> str:
    with filename.open("rb") as handle:
        return hashlib.file_digest(handle, "sha256").hexdigest()


def short_path(filename: Path) -> str:
    buffer = ctypes.create_unicode_buffer(32768)
    result = ctypes.windll.kernel32.GetShortPathNameW(str(filename), buffer, len(buffer))
    return buffer.value if result else str(filename)


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--version", default=json.loads((ROOT / "package.json").read_text(encoding="utf-8"))["version"])
    parser.add_argument("--prepare-only", action="store_true")
    parser.add_argument("--jobs", type=int, default=12)
    parser.add_argument("--profile", choices=["app", "release", "quick"], default="app", help="Use the optimized shipping profile by default; quick is for development checks.")
    parser.add_argument("--optimize-window", action="store_true", help="Optimise the incremental quick window build without whole-program LTO")
    args = parser.parse_args()
    if not all(part.isdigit() for part in args.version.split(".")) or len(args.version.split(".")) != 3:
        raise ValueError("Invalid version")
    source = ROOT / "editor-native/concat"
    output = ROOT / "output/builds" / args.version / "editor-native"
    downloads, deps, logs = (output / name for name in ["downloads", "deps", "logs"])
    for folder in [downloads, deps, logs, output / "cargo-home", output / "target", output / "temp"]:
        folder.mkdir(parents=True, exist_ok=True)
    locked = {}
    for line in (source / "scripts/ci/deps.lock").read_text(encoding="utf-8").splitlines():
        columns = line.split()
        if len(columns) == 3 and not line.startswith("#"):
            locked[columns[0]] = columns[1:]
    evidence = []
    for name, archive_name, destination in [("ffmpeg-win64", "ffmpeg.zip", deps / "ffmpeg"), ("onnxruntime-win-x64", "onnxruntime.zip", deps)]:
        url, expected = locked[name]
        archive = downloads / archive_name
        if not archive.is_file() or digest(archive) != expected:
            temporary = archive.with_suffix(".download")
            subprocess.run(["curl.exe", "--fail", "--location", "--silent", "--show-error", "--retry", "2", "--max-time", "600", "--output", str(temporary), url], check=True)
            if digest(temporary) != expected:
                raise RuntimeError(f"{name}: download hash mismatch")
            temporary.replace(archive)
        with zipfile.ZipFile(archive) as bundle:
            first = bundle.namelist()[0].split("/")[0]
            if not (destination / first).is_dir():
                bundle.extractall(destination)
        evidence.append({"name": name, "url": url, "sha256": expected, "verified": True, "archive": str(archive)})
    clang = deps / "libclang/clang/native"
    if not (clang / "libclang.dll").is_file():
        subprocess.run([sys.executable, "-m", "pip", "install", "--disable-pip-version-check", "--no-cache-dir", "--target", str(deps / "libclang"), "libclang==18.1.1"], check=True)
    evidence.append({"name": "libclang", "version": "18.1.1", "sha256": digest(clang / "libclang.dll"), "source": "libclang Python wheel"})
    skia = downloads / "skia.tar.gz"
    skia_url = "https://github.com/rust-skia/skia-binaries/releases/download/0.153.3/skia-binaries-b7f043e0b1e2a850e702-x86_64-pc-windows-msvc-d3d-ganesh-gl-jpegd-jpege-pdf.tar.gz"
    skia_hash = "a19adbcb3c8e9d691ce4e9350fcc3e3ce066a0793263d5358185efbceae46f30"
    if not skia.is_file() or digest(skia) != skia_hash:
        subprocess.run(["curl.exe", "--fail", "--location", "--silent", "--show-error", "--retry", "2", "--max-time", "600", "--output", str(skia), skia_url], check=True)
        if digest(skia) != skia_hash:
            raise RuntimeError("Skia binary hash mismatch")
    evidence.append({"name": "skia", "version": "0.153.3", "url": skia_url, "sha256": skia_hash, "verified": True})
    (output / "dependency-verification.json").write_text(json.dumps(evidence, ensure_ascii=False, indent=2), encoding="utf-8")
    if args.prepare_only:
        print(json.dumps({"prepared": True, "output": str(output)}))
        return
    vswhere = Path(os.environ.get("ProgramFiles(x86)", "C:/Program Files (x86)")) / "Microsoft Visual Studio/Installer/vswhere.exe"
    visual_studio = Path(subprocess.check_output([str(vswhere), "-latest", "-property", "installationPath"], encoding="utf-8").strip())
    vcvars = visual_studio / "VC/Auxiliary/Build/vcvars64.bat"
    capture = output / "temp/msvc-environment.cmd"
    capture.write_text(f'@echo off\r\ncall "{vcvars}" >nul\r\nif errorlevel 1 exit /b 1\r\nset\r\n', encoding="ascii")
    variables = subprocess.check_output(["cmd.exe", "/d", "/c", short_path(capture)]).decode("mbcs")
    environment = os.environ.copy()
    for line in variables.splitlines():
        if "=" in line and not line.startswith("="):
            key, value = line.split("=", 1)
            environment[key] = value
    ffmpeg = next((deps / "ffmpeg").iterdir())
    ort = deps / "onnxruntime-win-x64-1.28.0"
    environment.update({
        "CARGO_HOME": short_path(output / "cargo-home"),
        "BBTV_EDITOR_VERSION": json.loads((ROOT / "editor-companion/package.json").read_text(encoding="utf-8"))["version"],
        "CARGO_TARGET_DIR": short_path(output / "target"),
        "FFMPEG_DIR": short_path(ffmpeg),
        "ORT_DIR": short_path(ort),
        "ORT_LIB_LOCATION": short_path(ort / "lib"),
        "ORT_PREFER_DYNAMIC_LINK": "1",
        "LIBCLANG_PATH": short_path(clang),
        "TEMP": short_path(output / "temp"),
        "TMP": short_path(output / "temp"),
        "CARGO_TERM_COLOR": "never",
        "CMAKE_POLICY_VERSION_MINIMUM": "3.5",
        "SKIA_BINARIES_URL": "file://" + short_path(skia).replace("\\", "/"),
        "FORCE_SKIA_BINARIES_DOWNLOAD": "1",
        "GGML_NATIVE": "OFF",
        "GGML_BACKEND_DL": "ON",
        "GGML_CPU_ALL_VARIANTS": "ON",
        "GGML_AVX2": "OFF",
        "GGML_FMA": "OFF",
        "GGML_F16C": "OFF",
        "GGML_BMI2": "OFF",
        "CMAKE_GENERATOR": "Ninja",
        "CMAKE_MAKE_PROGRAM": short_path(visual_studio / "Common7/IDE/CommonExtensions/Microsoft/CMake/Ninja/ninja.exe"),
    })
    environment["PATH"] = str(ffmpeg / "bin") + ";" + str(ort / "lib") + ";" + environment["PATH"]
    # CMake resolves 8.3 aliases back to paths with '&', breaking nested cmd
    # export steps. A temporary drive alias keeps every byte in this build root.
    drive = next((letter + ":" for letter in "QZYXWV" if not Path(letter + ":/").exists()), None)
    if not drive:
        raise RuntimeError("No free drive alias for CMake")
    subprocess.run(["subst.exe", drive, str(output)], check=True)
    atexit.register(lambda: subprocess.run(["subst.exe", drive, "/D"], capture_output=True))
    environment["BBTV_WHISPER_CMAKE_DIR"] = drive + "\\whisper-cmake"
    rustup = str(Path(os.environ["USERPROFILE"]) / ".cargo/bin/rustup.exe")
    compiler = Path(subprocess.check_output([rustup, "which", "--toolchain", "stable", "rustc"], encoding="utf-8").strip())
    cargo = compiler.parent / "cargo.exe"
    if not cargo.is_file():
        cargo = Path(subprocess.check_output([rustup, "which", "--toolchain", "stable", "cargo"], encoding="utf-8").strip())
    environment.update({"RUSTC": str(compiler), "RUSTDOC": str(compiler.parent / "rustdoc.exe")})
    if args.optimize_window and args.profile != "quick":
        raise ValueError("--optimize-window requires --profile quick")
    command = [str(cargo), "build", "--locked", "--profile", args.profile, "-p", "concat", "-j", str(args.jobs)]
    if args.optimize_window:
        command += ["--config", "profile.quick.package.concat.opt-level=1", "--config", "profile.quick.package.concat.codegen-units=64", "--config", 'profile.quick.package.concat.strip="symbols"']
    logfile = logs / ("cargo-" + time.strftime("%Y%m%d-%H%M%S") + ".log")
    start = time.monotonic()
    print(json.dumps({"building": True, "log": str(logfile), "command": command}), flush=True)
    with logfile.open("wb") as handle:
        completed = subprocess.run(command, cwd=short_path(source / "src"), env=environment, stdout=handle, stderr=subprocess.STDOUT)
    result = {"success": completed.returncode == 0, "exitCode": completed.returncode, "elapsedSeconds": round(time.monotonic() - start, 1), "log": str(logfile), "profile": args.profile, "windowOptimized": args.optimize_window, "rust": subprocess.check_output([str(compiler), "--version"], encoding="utf-8").strip(), "fullEditor": True}
    if completed.returncode == 0:
        package = output / "package"
        package.mkdir(exist_ok=True)
        shutil.copy2(output / "target" / args.profile / "concat.exe", package / "BBTV-Editor.exe")
        for folder in [ffmpeg / "bin", ort / "lib"]:
            for filename in folder.glob("*.dll"):
                shutil.copy2(filename, package / filename.name)
        whisper = list((output / "whisper-cmake/bin").glob("ggml-cpu-x64.dll"))
        whisper += sorted((output / "target" / args.profile / "build").glob("whisper-rs-sys-*/out/bin/ggml-cpu-x64.dll"), key=lambda file: file.stat().st_mtime)
        if whisper:
            for filename in whisper[-1].parent.glob("*.dll"):
                shutil.copy2(filename, package / filename.name)
        crt = sorted((visual_studio / "VC/Redist/MSVC").glob("*/x64/Microsoft.VC14*.CRT"))
        if not crt:
            raise RuntimeError("Visual C++ redistributable files are missing")
        for _ in range(2):
            for binary in list(package.glob("*.dll")) + list(package.glob("*.exe")):
                dumpbin = visual_studio / "VC/Tools/MSVC" / sorted((visual_studio / "VC/Tools/MSVC").iterdir())[-1].name / "bin/Hostx64/x64/dumpbin.exe"
                imports = subprocess.check_output([str(dumpbin), "/nologo", "/dependents", str(binary)], env=environment).decode("mbcs", errors="replace")
                for line in imports.splitlines():
                    name = line.strip()
                    if name.lower().endswith(".dll") and (crt[-1] / name).is_file() and not (package / name).exists():
                        shutil.copy2(crt[-1] / name, package / name)
        for name in ["LICENSE", "THIRD_PARTY_NOTICES.md"]:
            shutil.copy2(source / name, package / name)
        result["executable"] = str(package / "BBTV-Editor.exe")
        result["sha256"] = digest(package / "BBTV-Editor.exe")
    (output / "build-result.json").write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding="utf-8")
    print(logfile.read_text(encoding="utf-8", errors="replace")[-10000:])
    print(json.dumps(result, ensure_ascii=False))
    if completed.returncode:
        raise SystemExit(completed.returncode)


if __name__ == "__main__":
    main()

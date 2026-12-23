/**
 * Build one-file Windows launcher:
 *   release/饥困荒野地图查询-1.0.0-单文件版.exe
 *
 * The exe embeds release/…-light-win-x64.zip as a managed resource. On first run it
 * extracts to %LOCALAPPDATA%\JikunMapQuery\app (preserving old data/captures/build on
 * upgrades) and launches the native WebView2 shell. No admin, no installer.
 *
 * Usage:
 *   node scripts/build_single_exe.mjs            # rebuild light zip first, then single exe
 *   node scripts/build_single_exe.mjs --skip-light  # reuse existing light zip
 */
import { spawnSync } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import path from "node:path";

if (process.platform !== "win32") {
  console.error("单文件桌面版构建仅支持 Windows（需要 .NET Framework csc.exe）。");
  process.exit(1);
}

const root = process.cwd();
const skipLight = process.argv.includes("--skip-light");

if (!skipLight) {
  const light = spawnSync(process.execPath, [path.join(root, "scripts", "build_light_native.mjs")], { stdio: "inherit" });
  if (light.status !== 0) throw new Error("light native build failed: " + light.status);
}

const payload = path.resolve(root, "release", "饥困荒野地图查询-1.0.0-light-win-x64.zip");
if (!existsSync(payload)) throw new Error("payload zip not found: " + payload);

const out = path.resolve(root, "release", "饥困荒野地图查询-1.0.0-单文件版.exe");
const csc = "C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe";
const args = [
  "/nologo",
  "/codepage:65001",
  "/target:winexe",
  "/platform:x64",
  "/optimize+",
  `/out:${out}`,
  `/win32icon:${path.resolve(root, "desktop", "build", "icon.ico")}`,
  `/resource:${payload},payload.zip`,
  "/r:System.Windows.Forms.dll",
  "/r:System.Drawing.dll",
  "/r:System.IO.Compression.dll",
  "/r:System.Core.dll",
  path.resolve(root, "scripts", "single_file_stub.cs"),
];
const compile = spawnSync(csc, args, { stdio: "inherit" });
if (compile.status !== 0) throw new Error("csc failed: " + compile.status);
console.log(`single exe: ${out} (${statSync(out).size.toLocaleString()} bytes)`);

/**
 * Build the lightweight non-Electron desktop app (WebView2 + bundled Node runtime):
 *   native/ node.exe, app/server.mjs, node_modules/{sharp,@img,detect-libc,semver},
 *           static/, data/, collector/, sample/, WebView2 DLLs, icon.ico, 饥困荒野地图查询.exe (C# WinForms)
 *   release/饥困荒野地图查询-1.0.0-light-win-x64.zip
 */
import { build } from "esbuild";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, rmSync } from "node:fs";
import path from "node:path";

if (process.platform !== "win32") {
  console.error("桌面版构建仅支持 Windows（需要 csc.exe、WebView2 DLL 与 tar.exe）。");
  process.exit(1);
}

// 这些是 Windows 桌面壳的额外资产，不属于跨平台源码包；缺失时直接给出明确错误。
const requiredAssets = [
  "desktop/server_entry.mjs",
  "desktop/build/wv2/Microsoft.Web.WebView2.Core.dll",
  "desktop/build/wv2/Microsoft.Web.WebView2.WinForms.dll",
  "desktop/build/wv2/WebView2Loader.dll",
  "desktop/build/icon.ico",
];
const missingAssets = requiredAssets.filter((item) => !existsSync(item));
if (missingAssets.length > 0) {
  console.error("桌面版构建资产缺失：");
  for (const item of missingAssets) console.error(`  - ${item}`);
  console.error("这些资产未包含在当前源码仓库中；补齐后才能运行 npm run desktop:light / desktop:single。");
  process.exit(1);
}

const root = path.resolve("native");
const appDir = path.join(root, "app");
mkdirSync(appDir, { recursive: true });

await build({
  entryPoints: ["desktop/server_entry.mjs"],
  outfile: path.join(root, "app", "server.mjs"),
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  packages: "external",
  logLevel: "info",
});

// runtime + production node modules
cpSync(process.execPath, path.join(root, "node.exe"));
const nm = path.join(root, "node_modules");
for (const mod of ["sharp", "@img", "detect-libc", "semver"]) {
  const dst = path.join(nm, mod);
  rmSync(dst, { recursive: true, force: true });
  cpSync(path.join("node_modules", mod), dst, { recursive: true });
}
for (const dir of ["static", "data", "collector", "sample"]) {
  rmSync(path.join(root, dir), { recursive: true, force: true });
  cpSync(dir, path.join(root, dir), { recursive: true });
}

// WebView2 managed assemblies + native loader, icon
for (const dll of ["Microsoft.Web.WebView2.Core.dll", "Microsoft.Web.WebView2.WinForms.dll", "WebView2Loader.dll"]) {
  cpSync(path.join("desktop", "build", "wv2", dll), path.join(root, dll));
}
cpSync(path.join("desktop", "build", "icon.ico"), path.join(root, "icon.ico"));
if (existsSync(path.join("desktop", "使用说明-轻量版.txt"))) {
  cpSync(path.join("desktop", "使用说明-轻量版.txt"), path.join(root, "使用说明.txt"));
}
rmSync(path.join(root, "wv2"), { recursive: true, force: true });
// 演示用样例不随桌面版发布：库被清空重启时不会重新冒出 #1–#3 演示图；样例仅留给仓库测试。
rmSync(path.join(root, "sample"), { recursive: true, force: true });
// 历史快照属于本机运行时数据，不打进分发包（网页/本机 data/history 保留）。
rmSync(path.join(root, "data", "history"), { recursive: true, force: true });
try { rmSync(path.join(root, "server.log"), { force: true }); } catch {}
try { rmSync(path.join(root, "server.port"), { force: true }); } catch {}
rmSync(path.join(root, "webview-data"), { recursive: true, force: true });

const csc = "C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe";
const compile = spawnSync(
  csc,
  [
    "/nologo",
    "/codepage:65001",
    "/target:winexe",
    "/optimize+",
    `/out:${path.resolve(root, "饥困荒野地图查询.exe")}`,
    `/win32icon:${path.resolve(root, "icon.ico")}`,
    `/r:${path.resolve(root, "Microsoft.Web.WebView2.Core.dll")}`,
    `/r:${path.resolve(root, "Microsoft.Web.WebView2.WinForms.dll")}`,
    "/r:System.Windows.Forms.dll",
    "/r:System.Drawing.dll",
    "/r:System.Core.dll",
    path.resolve("scripts", "native_shell.cs"),
  ],
  { stdio: "inherit" },
);
if (compile.status !== 0) throw new Error("csc failed: " + compile.status);

// drop preview/debug leftovers from copied folders
for (const dir of ["static", "data", "collector", "sample"]) {
  // keep as-is; nothing to prune
}

mkdirSync("release", { recursive: true });
rmSync(path.join("release", "饥困荒野地图查询-1.0.0-light-win-x64.zip"), { force: true });
const zip = path.join("release", "饥困荒野地图查询-1.0.0-light-win-x64.zip");
const tar = spawnSync("tar.exe", ["-a", "-c", "-f", zip, "-C", "native", "."], { stdio: "inherit" });
if (tar.status !== 0) throw new Error("tar failed: " + tar.status);
console.log("light native package:", zip);

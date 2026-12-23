// 单文件版启动器：把内嵌的 light zip 解压到 %LOCALAPPDATA%\JikunMapQuery\app 并启动界面。
// 仅首次（或版本变化）解压；升级时保留旧 data / captures / build，数据不丢。
using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.IO.Compression;
using System.Reflection;
using System.Threading;
using System.Windows.Forms;

namespace JikunSingleFile
{
    static class Program
    {
        internal const string AppTitle = "饥困荒野地图查询";
        internal const string InnerExeName = "饥困荒野地图查询.exe";
        internal const string BundleVersion = "2026.12.22-7";
        internal const string MarkerFile = ".bundle-version";
        private const string ResourceName = "payload.zip";

        [STAThread]
        static int Main(string[] args)
        {
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);

            using (Mutex mutex = new Mutex(false, "Local\\JikunMapQuerySingleFile"))
            {
                bool locked = false;
                string targetDir = "";
                try
                {
                    string baseDir = ResolveBaseDir();
                    targetDir = Path.Combine(baseDir, "app");
                    string innerPath = Path.Combine(targetDir, InnerExeName);

                    try { locked = mutex.WaitOne(TimeSpan.FromSeconds(25), false); }
                    catch (AbandonedMutexException) { locked = true; }
                    if (!locked)
                    {
                        MessageBox.Show("另一个解压 / 启动过程正在进行，请稍等几秒再试。", AppTitle, MessageBoxButtons.OK, MessageBoxIcon.Information);
                        return 1;
                    }

                    if (!IsCurrentVersion(innerPath, targetDir))
                    {
                        using (SplashForm form = new SplashForm(baseDir, targetDir))
                        {
                            Application.Run(form);
                            if (!form.Succeeded)
                            {
                                MessageBox.Show(
                                    "首次解压失败：\n" + form.Error + "\n\n请检查磁盘空间后重试；也可以改用轻量 zip 版（解压即用）。",
                                    AppTitle, MessageBoxButtons.OK, MessageBoxIcon.Error);
                                return 1;
                            }
                        }
                    }

                    if (!File.Exists(innerPath))
                    {
                        MessageBox.Show("未找到已解压的程序，请重新运行本 exe。\n\n" + targetDir, AppTitle, MessageBoxButtons.OK, MessageBoxIcon.Error);
                        return 1;
                    }
                    ProcessStartInfo psi = new ProcessStartInfo(innerPath);
                    psi.WorkingDirectory = targetDir;
                    // 用 CreateProcess 直接启动内层 exe：避免 ShellExecute 的「打开文件 - 安全警告」
                    // （外层单文件 exe 由用户双击时仍可能先遇到 SmartScreen，那是另一层提示）。
                    psi.UseShellExecute = false;
                    Process.Start(psi);
                    return 0;
                }
                catch (Exception ex)
                {
                    MessageBox.Show(
                        "启动失败：" + ex.Message + "\n\n解压位置：" + targetDir +
                        "\n如果旧版本还在运行，请先完全关闭它（包括任务栏右下角 / 任务管理器里的 饥困荒野地图查询 与 node.exe），再重新打开本 exe。",
                        AppTitle, MessageBoxButtons.OK, MessageBoxIcon.Error);
                    return 1;
                }
                finally
                {
                    if (locked) { try { mutex.ReleaseMutex(); } catch { } }
                }
            }
        }

        static bool IsCurrentVersion(string innerPath, string targetDir)
        {
            try
            {
                string marker = Path.Combine(targetDir, MarkerFile);
                return File.Exists(innerPath)
                    && File.Exists(marker)
                    && File.ReadAllText(marker).Trim() == BundleVersion;
            }
            catch { return false; }
        }

        /// <summary>优先 %LOCALAPPDATA%\JikunMapQuery；被安全策略拒绝时退到用户目录 / 临时目录。</summary>
        static string ResolveBaseDir()
        {
            string exeDir = "";
            try { exeDir = Path.GetDirectoryName(Assembly.GetExecutingAssembly().Location); } catch { }
            string[] candidates = new string[]
            {
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "JikunMapQuery"),
                exeDir != "" ? Path.Combine(exeDir, "JikunMapQuery-data") : "",
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), "JikunMapQuery"),
                Path.Combine(Path.GetTempPath(), "JikunMapQuery")
            };
            Exception last = null;
            foreach (string candidate in candidates)
            {
                if (string.IsNullOrEmpty(candidate)) continue;
                try
                {
                    Directory.CreateDirectory(candidate);
                    string probe = Path.Combine(candidate, ".write-test-" + Guid.NewGuid().ToString("N"));
                    File.WriteAllText(probe, "ok");
                    File.Delete(probe);
                    return candidate;
                }
                catch (Exception ex) { last = ex; }
            }
            throw new Exception("无法创建可写的数据目录（已尝试 LOCALAPPDATA / 用户目录 / TEMP）。" + (last != null ? " " + last.Message : ""));
        }
    }

    sealed class SplashForm : Form
    {
        private readonly string baseDir;
        private readonly string targetDir;
        private Label statusLabel;
        private ProgressBar progressBar;
        public bool Succeeded;
        public string Error = "";

        public SplashForm(string baseDir, string targetDir)
        {
            this.baseDir = baseDir;
            this.targetDir = targetDir;
            Text = Program.AppTitle;
            FormBorderStyle = FormBorderStyle.FixedDialog;
            MaximizeBox = false;
            MinimizeBox = false;
            StartPosition = FormStartPosition.CenterScreen;
            ClientSize = new Size(470, 168);
            BackColor = Color.FromArgb(251, 248, 240);
            TopMost = true;
            ShowInTaskbar = true;

            Label title = new Label();
            title.Text = Program.AppTitle + " · 单文件版";
            title.Font = new Font("Microsoft YaHei UI", 14F, FontStyle.Bold);
            title.ForeColor = Color.FromArgb(24, 43, 35);
            title.AutoSize = false;
            title.SetBounds(22, 20, 426, 30);
            Controls.Add(title);

            Label note = new Label();
            note.Text = "首次启动：正在把运行文件解压到本机（约 60 MB，几秒钟）。\n之后打开会直接进入，不再解压。数据保存在本机，不会上传。";
            note.Font = new Font("Microsoft YaHei UI", 9F);
            note.ForeColor = Color.FromArgb(96, 108, 99);
            note.AutoSize = false;
            note.SetBounds(22, 53, 426, 42);
            Controls.Add(note);

            statusLabel = new Label();
            statusLabel.Text = "正在准备…";
            statusLabel.Font = new Font("Microsoft YaHei UI", 9F);
            statusLabel.ForeColor = Color.FromArgb(41, 83, 65);
            statusLabel.AutoSize = false;
            statusLabel.SetBounds(22, 100, 426, 20);
            Controls.Add(statusLabel);

            progressBar = new ProgressBar();
            progressBar.Minimum = 0;
            progressBar.Maximum = 100;
            progressBar.Style = ProgressBarStyle.Continuous;
            progressBar.SetBounds(22, 124, 426, 14);
            Controls.Add(progressBar);

            Shown += OnShown;
        }

        void OnShown(object sender, EventArgs e)
        {
            try
            {
                ExtractBundle();
                Succeeded = true;
            }
            catch (Exception ex)
            {
                Error = ex.Message;
            }
            Close();
        }

        void SetProgress(int percent, string text)
        {
            if (percent < 0) percent = 0;
            if (percent > 100) percent = 100;
            progressBar.Value = percent;
            statusLabel.Text = text;
            Application.DoEvents();
        }

        void ExtractBundle()
        {
            string staging = Path.Combine(baseDir, ".staging-" + Guid.NewGuid().ToString("N"));
            string backup = Path.Combine(baseDir, ".old-" + DateTime.Now.ToString("yyyyMMdd-HHmmss"));
            Directory.CreateDirectory(staging);
            try
            {
                SetProgress(2, "正在读取内置程序包…");
                using (Stream resource = Assembly.GetExecutingAssembly().GetManifestResourceStream("payload.zip"))
                {
                    if (resource == null) throw new Exception("内置程序包缺失（payload.zip）");
                    using (ZipArchive archive = new ZipArchive(resource, ZipArchiveMode.Read))
                    {
                        int total = archive.Entries.Count;
                        int done = 0;
                        string stagingRoot = Path.GetFullPath(staging) + Path.DirectorySeparatorChar;
                        foreach (ZipArchiveEntry entry in archive.Entries)
                        {
                            done++;
                            string relative = entry.FullName.Replace('/', Path.DirectorySeparatorChar);
                            while (relative.StartsWith("." + Path.DirectorySeparatorChar)) relative = relative.Substring(2);
                            if (relative.Length == 0) continue;
                            string dest = Path.GetFullPath(Path.Combine(staging, relative));
                            if (!dest.StartsWith(stagingRoot, StringComparison.OrdinalIgnoreCase)) throw new Exception("包内路径非法：" + entry.FullName);
                            bool isDir = entry.FullName.EndsWith("/") || entry.FullName.EndsWith("\\");
                            if (isDir)
                            {
                                Directory.CreateDirectory(dest);
                                continue;
                            }
                            Directory.CreateDirectory(Path.GetDirectoryName(dest));
                            using (Stream src = entry.Open())
                            using (FileStream dst = File.Create(dest))
                            {
                                src.CopyTo(dst, 131072);
                            }
                            if (total > 0 && done % 6 == 0)
                            {
                                SetProgress(5 + (int)(85.0 * done / total), "正在解压运行文件… " + done + " / " + total);
                            }
                        }
                    }
                }
                File.WriteAllText(Path.Combine(staging, Program.MarkerFile), Program.BundleVersion);

                if (Directory.Exists(targetDir))
                {
                    SetProgress(92, "正在保留旧版本的地图、设置与历史…");
                    CopyUserData(targetDir, staging);
                    if (Directory.Exists(backup)) Directory.Delete(backup, true);
                    Directory.Move(targetDir, backup);
                    try { Directory.Move(staging, targetDir); }
                    catch
                    {
                        try { Directory.Move(backup, targetDir); } catch { }
                        throw;
                    }
                    try { Directory.Delete(backup, true); } catch { }
                }
                else
                {
                    if (Directory.Exists(targetDir)) Directory.Delete(targetDir, true);
                    SetProgress(94, "正在完成安装…");
                    Directory.Move(staging, targetDir);
                }
                SetProgress(100, "解压完成，正在打开地图…");
            }
            catch
            {
                try { if (Directory.Exists(staging)) Directory.Delete(staging, true); } catch { }
                throw;
            }
        }

        static void CopyUserData(string oldDir, string newDir)
        {
            foreach (string name in new string[] { "data", "captures", "build" })
            {
                string src = Path.Combine(oldDir, name);
                string dst = Path.Combine(newDir, name);
                if (Directory.Exists(src)) CopyDirectory(src, dst);
            }
        }

        static void CopyDirectory(string src, string dst)
        {
            Directory.CreateDirectory(dst);
            foreach (string file in Directory.GetFiles(src))
            {
                File.Copy(file, Path.Combine(dst, Path.GetFileName(file)), true);
            }
            foreach (string dir in Directory.GetDirectories(src))
            {
                CopyDirectory(dir, Path.Combine(dst, Path.GetFileName(dir)));
            }
        }
    }
}

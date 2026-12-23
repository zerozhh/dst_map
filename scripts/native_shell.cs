// 饥困荒野地图查询 — 轻量原生壳（WinForms + 系统 WebView2，不使用 Electron）。
// 启动同目录的 node.exe + app\server.mjs（同一套图志服务端 / static / data / collector），
// 服务端只监听 127.0.0.1 随机端口，再用系统自带的 WebView2 控件显示，一个普通 Windows 窗口。
using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

internal static class Program
{
    [STAThread]
    private static void Main(string[] args)
    {
        bool created;
        using (var mutex = new Mutex(true, "Global\\JikunMapQueryNative", out created))
        {
            if (!created) return;
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);
            Application.Run(new MainForm());
        }
    }
}

internal sealed class MainForm : Form
{
    private WebView2 webView;
    private Process server;
    private string baseDir;
    private string portFile;
    private string serverLog;
    private string serverUrl;
    private bool exiting;

    public MainForm()
    {
        baseDir = AppDomain.CurrentDomain.BaseDirectory.TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);
        portFile = Path.Combine(baseDir, "server.port");
        serverLog = Path.Combine(baseDir, "server.log");
        Text = "饥困荒野地图查询";
        Width = 1500;
        Height = 940;
        MinimumSize = new Size(1040, 680);
        StartPosition = FormStartPosition.CenterScreen;
        BackColor = Color.FromArgb(13, 43, 35);
        try
        {
            string ico = Path.Combine(baseDir, "icon.ico");
            if (File.Exists(ico)) Icon = new Icon(ico);
        }
        catch { }
    }

    protected override async void OnShown(EventArgs e)
    {
        base.OnShown(e);
        try
        {
            await StartBackendAndWebView();
        }
        catch (Exception ex)
        {
            try { File.AppendAllText(serverLog, "[shell] " + ex + "\r\n"); } catch { }
            MessageBox.Show(this, "启动失败：" + ex.Message + "\r\n\r\n请查看同目录 server.log，或确认系统已安装 WebView2 Runtime（Windows 11 自带）。", "饥困荒野地图查询", MessageBoxButtons.OK, MessageBoxIcon.Error);
            Close();
        }
    }

    private async Task StartBackendAndWebView()
    {
        string nodeExe = Path.Combine(baseDir, "node.exe");
        string serverJs = Path.Combine(baseDir, "app", "server.mjs");
        if (!File.Exists(nodeExe)) throw new Exception("找不到 node.exe：" + nodeExe);
        if (!File.Exists(serverJs)) throw new Exception("找不到服务端：" + serverJs);
        try { File.Delete(portFile); } catch { }
        try { File.Delete(serverLog); } catch { }

        var psi = new ProcessStartInfo
        {
            FileName = nodeExe,
            Arguments = "\"" + serverJs + "\" \"" + baseDir + "\" \"" + portFile + "\" --no-auto-main",
            WorkingDirectory = baseDir,
            UseShellExecute = false,
            CreateNoWindow = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            StandardOutputEncoding = System.Text.Encoding.UTF8,
            StandardErrorEncoding = System.Text.Encoding.UTF8,
        };
        server = new Process { StartInfo = psi, EnableRaisingEvents = true };
        server.OutputDataReceived += delegate(object s, DataReceivedEventArgs ev) { LogLine(ev.Data); };
        server.ErrorDataReceived += delegate(object s, DataReceivedEventArgs ev) { LogLine(ev.Data); };
        server.Start();
        server.BeginOutputReadLine();
        server.BeginErrorReadLine();

        int port = 0;
        for (int i = 0; i < 300; i++)
        {
            await Task.Delay(100);
            if (server.HasExited) break;
            try
            {
                if (File.Exists(portFile))
                {
                    string txt = File.ReadAllText(portFile).Trim();
                    int parsed;
                    if (int.TryParse(txt, out parsed) && parsed > 0) { port = parsed; break; }
                }
            }
            catch { }
        }
        if (port <= 0)
        {
            string tail = "";
            try { tail = File.Exists(serverLog) ? File.ReadAllText(serverLog) : ""; } catch { }
            throw new Exception("内置服务启动超时或失败。" + (tail.Length > 0 ? "\r\n" + tail.Substring(Math.Max(0, tail.Length - 500)) : ""));
        }
        serverUrl = "http://127.0.0.1:" + port + "/";

        string webData = Path.Combine(baseDir, "webview-data");
        Directory.CreateDirectory(webData);
        CoreWebView2Environment env = await CoreWebView2Environment.CreateAsync(null, webData);
        webView = new WebView2();
        webView.Dock = DockStyle.Fill;
        webView.DefaultBackgroundColor = Color.FromArgb(13, 43, 35);
        Controls.Add(webView);
        await webView.EnsureCoreWebView2Async(env);
        webView.CoreWebView2.Settings.IsStatusBarEnabled = false;
        webView.CoreWebView2.Settings.AreDevToolsEnabled = false;
        webView.CoreWebView2.NewWindowRequested += delegate(object s, CoreWebView2NewWindowRequestedEventArgs ev)
        {
            ev.Handled = true;
            try { Process.Start(ev.Uri); } catch { }
        };
        webView.CoreWebView2.DocumentTitleChanged += delegate(object s, object ev)
        {
            try
            {
                string t = webView.CoreWebView2.DocumentTitle;
                if (!string.IsNullOrEmpty(t)) Text = t;
            }
            catch { }
        };
        webView.Source = new Uri(serverUrl);
    }

    private void LogLine(string line)
    {
        if (line == null) return;
        try { File.AppendAllText(serverLog, line + "\r\n"); } catch { }
    }

    protected override void OnFormClosing(FormClosingEventArgs e)
    {
        exiting = true;
        try
        {
            if (server != null && !server.HasExited)
            {
                try { server.Kill(); } catch { }
            }
        }
        catch { }
        try { if (File.Exists(portFile)) File.Delete(portFile); } catch { }
        base.OnFormClosing(e);
    }
}

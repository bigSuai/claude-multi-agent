// 额度看板托盘：后台无窗口启动 server.mjs，托盘图标显示三家额度，双击打开看板。
// 编译：build.cmd（用 Windows 自带的 .NET Framework csc）
using System;
using System.Collections;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.IO;
using System.Net;
using System.Runtime.InteropServices;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using System.Windows.Forms;
using Microsoft.Win32;

static class QuotaTray {
  const string Url = "http://127.0.0.1:7788";
  const string RunKey = @"Software\Microsoft\Windows\CurrentVersion\Run";
  const string RunName = "QuotaDashboardTray";
  static string Dir = Path.GetDirectoryName(Path.GetDirectoryName(Application.ExecutablePath)); // dashboard\
  static NotifyIcon tray;
  static SynchronizationContext ui;
  static IntPtr lastIcon = IntPtr.Zero;
  static ToolStripMenuItem autoItem;

  [DllImport("user32.dll")] static extern bool DestroyIcon(IntPtr h);

  [STAThread]
  static void Main(string[] args) {
    bool fresh;
    using (var mtx = new Mutex(true, "QuotaDashboardTray", out fresh)) {
      if (!fresh) { OpenBoard(); return; }   // 已经在托盘里了：只打开看板
      Application.EnableVisualStyles();
      Application.SetCompatibleTextRenderingDefault(false);
      ui = new WindowsFormsSynchronizationContext();
      SynchronizationContext.SetSynchronizationContext(ui);
      EnsureServer();

      var menu = new ContextMenuStrip();
      var open = new ToolStripMenuItem("打开看板", null, (s, e) => OpenBoard());
      open.Font = new Font(open.Font, FontStyle.Bold);
      menu.Items.Add(open);
      menu.Items.Add(new ToolStripMenuItem("立即刷新", null, (s, e) => Refresh(true)));
      autoItem = new ToolStripMenuItem("开机自动启动", null, (s, e) => ToggleAuto());
      autoItem.Checked = IsAuto();
      menu.Items.Add(autoItem);
      menu.Items.Add(new ToolStripSeparator());
      menu.Items.Add(new ToolStripMenuItem("退出（停止看板服务）", null, (s, e) => Quit()));

      tray = new NotifyIcon { ContextMenuStrip = menu, Visible = true, Text = "额度看板：读取中…" };
      SetIcon(new double[] { -1, -1, -1 });
      tray.DoubleClick += (s, e) => OpenBoard();

      var timer = new System.Windows.Forms.Timer { Interval = 60000 };
      timer.Tick += (s, e) => Refresh(false);
      timer.Start();
      Refresh(false);
      if (Array.IndexOf(args, "--open") >= 0) OpenBoard();
      Application.Run();
    }
  }

  static bool ServerUp() {
    try {
      var req = (HttpWebRequest)WebRequest.Create(Url + "/ping");
      req.Proxy = null; req.Timeout = 1500;
      using (req.GetResponse()) return true;
    } catch { return false; }
  }

  static void EnsureServer() {
    if (ServerUp()) return;
    var node = Environment.GetEnvironmentVariable("MA_NODE");
    if (String.IsNullOrEmpty(node)) node = "node.exe";
    var psi = new ProcessStartInfo(node, "\"" + Path.Combine(Dir, "server.mjs") + "\"") {
      UseShellExecute = false, CreateNoWindow = true, WindowStyle = ProcessWindowStyle.Hidden, WorkingDirectory = Dir };
    Process.Start(psi);
    for (int i = 0; i < 20 && !ServerUp(); i++) Thread.Sleep(200);
  }

  static void OpenBoard() {
    EnsureServer();
    Process.Start(new ProcessStartInfo(Url) { UseShellExecute = true });
  }

  static void Refresh(bool force) {
    Task.Run(() => {
      string json = null;
      try {
        EnsureServer();
        using (var wc = new WebClient { Proxy = null, Encoding = System.Text.Encoding.UTF8 })
          json = wc.DownloadString(Url + "/api/quota" + (force ? "?force" : ""));
      } catch { }
      ui.Post(_ => Apply(json), null);
    });
  }

  // 每家取最紧的那个窗口（剩余最少）画柱子，提示文字列出 5h 和周
  static void Apply(string json) {
    if (json == null) { tray.Text = "额度看板：服务没响应"; SetIcon(new double[] { -1, -1, -1 }); return; }
    var names = new[] { "claude", "codex", "gemini" };
    var labels = new[] { "Claude", "Codex", "Gemini" };
    var bars = new double[3];
    var parts = new List<string>();
    try {
      var root = (Dictionary<string, object>)new JavaScriptSerializer().DeserializeObject(json);
      var quota = (Dictionary<string, object>)root["quota"];
      for (int i = 0; i < 3; i++) {
        bars[i] = -1;
        object qo; if (!quota.TryGetValue(names[i], out qo)) continue;
        var q = (Dictionary<string, object>)qo;
        object wo; if (!q.TryGetValue("windows", out wo) || wo == null) continue;
        string h5 = null, wk = null; double min = 101;
        foreach (var x in (IEnumerable)wo) {
          var w = (Dictionary<string, object>)x;
          double r = Convert.ToDouble(w["remaining"]);
          if (r < min) min = r;
          if ((string)w["window"] == "5h") h5 = Math.Round(r) + "%"; else wk = Math.Round(r) + "%";
        }
        if (min <= 100) bars[i] = min;
        var s = labels[i];
        if (h5 != null) s += " 5h" + h5;
        if (wk != null) s += " 周" + wk;
        parts.Add(s);
      }
    } catch { tray.Text = "额度看板：数据读不懂"; return; }
    var text = string.Join("\n", parts);
    tray.Text = text.Length > 63 ? text.Substring(0, 63) : text; // 托盘提示最多 63 字
    SetIcon(bars);
  }

  // 图标：深色圆角底 + 三根柱子（Claude/Codex/Gemini），柱高 = 剩余额度，偏低变黄、见底变红
  static void SetIcon(double[] bars) {
    var cols = new[] { Color.FromArgb(0xC9, 0x64, 0x42), Color.FromArgb(0x10, 0xA3, 0x7F), Color.FromArgb(0x4F, 0x7D, 0xF3) };
    using (var bmp = new Bitmap(32, 32))
    using (var g = Graphics.FromImage(bmp)) {
      g.SmoothingMode = SmoothingMode.AntiAlias;
      g.Clear(Color.Transparent);
      using (var bg = Rounded(new RectangleF(0.5f, 0.5f, 31, 31), 7))
      using (var br = new SolidBrush(Color.FromArgb(0x2B, 0x29, 0x25))) g.FillPath(br, bg);
      const float top = 5, bottom = 27, w = 6;
      for (int i = 0; i < 3; i++) {
        float x = 5 + i * 8;
        using (var track = new SolidBrush(Color.FromArgb(0x4A, 0x47, 0x41))) g.FillRectangle(track, x, top, w, bottom - top);
        if (bars[i] < 0) continue;
        float h = Math.Max(2, (float)(bars[i] / 100.0) * (bottom - top));
        var c = bars[i] < 15 ? Color.FromArgb(0xE8, 0x6A, 0x55) : bars[i] < 30 ? Color.FromArgb(0xE0, 0xA0, 0x43) : cols[i];
        using (var b = new SolidBrush(c)) g.FillRectangle(b, x, bottom - h, w, h);
      }
      var hicon = bmp.GetHicon();
      tray.Icon = Icon.FromHandle(hicon);
      if (lastIcon != IntPtr.Zero) DestroyIcon(lastIcon);
      lastIcon = hicon;
    }
  }

  static GraphicsPath Rounded(RectangleF r, float rad) {
    var p = new GraphicsPath(); float d = rad * 2;
    p.AddArc(r.X, r.Y, d, d, 180, 90); p.AddArc(r.Right - d, r.Y, d, d, 270, 90);
    p.AddArc(r.Right - d, r.Bottom - d, d, d, 0, 90); p.AddArc(r.X, r.Bottom - d, d, d, 90, 90);
    p.CloseFigure(); return p;
  }

  static bool IsAuto() {
    using (var k = Registry.CurrentUser.OpenSubKey(RunKey)) return k != null && k.GetValue(RunName) != null;
  }
  static void ToggleAuto() {
    using (var k = Registry.CurrentUser.CreateSubKey(RunKey)) {
      if (IsAuto()) k.DeleteValue(RunName, false);
      else k.SetValue(RunName, "\"" + Application.ExecutablePath + "\"");
    }
    autoItem.Checked = IsAuto();
  }

  static void Quit() {
    try {
      var req = (HttpWebRequest)WebRequest.Create(Url + "/shutdown");
      req.Method = "POST"; req.Proxy = null; req.Timeout = 1500; req.ContentLength = 0;
      using (req.GetResponse()) { }
    } catch { }
    tray.Visible = false;
    tray.Dispose();
    if (lastIcon != IntPtr.Zero) DestroyIcon(lastIcon);
    Application.Exit();
  }
}

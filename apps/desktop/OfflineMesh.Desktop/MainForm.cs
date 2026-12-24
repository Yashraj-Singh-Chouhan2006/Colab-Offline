using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

namespace OfflineMesh.Desktop
{
    internal sealed class MainForm : Form
    {
        private const string AppName = "OfflineMesh";
        private const string VirtualHost = "offlinemesh.local";
        private readonly int _apiPort;
        private readonly string _wwwDir;
        private readonly WebView2 _webView;
        private bool _initialized;

        public MainForm(string wwwDir, int apiPort = 4000)
        {
            _wwwDir = wwwDir;
            _apiPort = apiPort;

            Text = "OfflineMesh \u2014 Local-First Collaborative Code Editor";
            Width = 1440;
            Height = 900;
            MinimumSize = new Size(960, 600);
            StartPosition = FormStartPosition.CenterScreen;
            BackColor = Color.FromArgb(11, 18, 32);
            KeyPreview = true;
            try
            {
                Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath);
            }
            catch
            {
                // The default WinForms icon is used if extraction fails.
            }

            _webView = new WebView2();
            _webView.Dock = DockStyle.Fill;
            Controls.Add(_webView);

            Load += OnLoadAsync;
            KeyDown += OnMainKeyDown;
        }

        private async void OnLoadAsync(object sender, EventArgs e)
        {
            if (_initialized) return;
            _initialized = true;
            try
            {
                string userDataFolder = Path.Combine(
                    Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                    AppName,
                    "WebView2");
                Directory.CreateDirectory(userDataFolder);

                CoreWebView2Environment environment =
                    await CoreWebView2Environment.CreateAsync(null, userDataFolder, null);
                await _webView.EnsureCoreWebView2Async(environment);

                CoreWebView2 core = _webView.CoreWebView2;
                if (core == null)
                {
                    throw new InvalidOperationException("The embedded browser did not initialize.");
                }

                core.Settings.AreDefaultContextMenusEnabled = true;
                core.Settings.AreDevToolsEnabled = true;
                core.Settings.AreDefaultScriptDialogsEnabled = true;
                core.Settings.IsStatusBarEnabled = false;
                core.Settings.IsZoomControlEnabled = true;
                core.Settings.AreBrowserAcceleratorKeysEnabled = true;
                try
                {
                    _webView.DefaultBackgroundColor = Color.FromArgb(11, 18, 32);
                }
                catch
                {
                    // Property is unavailable on older WebView2 runtimes.
                }

                core.NavigationStarting += OnNavigationStarting;
                core.NewWindowRequested += OnNewWindowRequested;
                core.PermissionRequested += OnPermissionRequested;
                core.DocumentTitleChanged += OnDocumentTitleChanged;

                // A fixed virtual origin keeps IndexedDB/localStorage workspaces
                // persistent across launches and provides a secure context for
                // WebRTC collaboration and the clipboard API.
                core.SetVirtualHostNameToFolderMapping(
                    VirtualHost,
                    _wwwDir,
                    CoreWebView2HostResourceAccessKind.Allow);
                core.Navigate(
                    "https://" + VirtualHost + "/index.html?apiPort=" +
                    _apiPort.ToString(System.Globalization.CultureInfo.InvariantCulture));
            }
            catch (Exception ex)
            {
                MessageBox.Show(
                    "OfflineMesh could not start its embedded browser.\n\n" + ex.Message +
                    "\n\nInstall the Microsoft Edge WebView2 Runtime, then launch OfflineMesh again:\n" +
                    "https://go.microsoft.com/fwlink/p/?LinkId=2124703",
                    AppName,
                    MessageBoxButtons.OK,
                    MessageBoxIcon.Error);
                Close();
            }
        }

        private bool IsInternalUri(string uri)
        {
            if (string.IsNullOrEmpty(uri)) return true;
            if (uri.StartsWith("about:", StringComparison.OrdinalIgnoreCase) ||
                uri.StartsWith("data:", StringComparison.OrdinalIgnoreCase) ||
                uri.StartsWith("blob:", StringComparison.OrdinalIgnoreCase) ||
                uri.StartsWith("devtools:", StringComparison.OrdinalIgnoreCase) ||
                uri.StartsWith("chrome:", StringComparison.OrdinalIgnoreCase) ||
                uri.StartsWith("edge:", StringComparison.OrdinalIgnoreCase))
            {
                return true;
            }
            try
            {
                Uri target = new Uri(uri);
                return target.Scheme == Uri.UriSchemeHttps &&
                    target.Host.Equals(VirtualHost, StringComparison.OrdinalIgnoreCase);
            }
            catch
            {
                return false;
            }
        }

        private void OnNavigationStarting(object sender, CoreWebView2NavigationStartingEventArgs e)
        {
            if (IsInternalUri(e.Uri)) return;
            e.Cancel = true;
            OpenExternal(e.Uri);
        }

        private void OnNewWindowRequested(object sender, CoreWebView2NewWindowRequestedEventArgs e)
        {
            e.Handled = true;
            if (IsInternalUri(e.Uri))
            {
                try
                {
                    MainForm next = new MainForm(_wwwDir, _apiPort);
                    next.Show();
                }
                catch
                {
                    if (_webView.CoreWebView2 != null) _webView.CoreWebView2.Navigate(e.Uri);
                }
                return;
            }
            OpenExternal(e.Uri);
        }

        private void OnPermissionRequested(object sender, CoreWebView2PermissionRequestedEventArgs e)
        {
            if (e.PermissionKind == CoreWebView2PermissionKind.ClipboardRead ||
                e.PermissionKind == CoreWebView2PermissionKind.Microphone)
            {
                e.State = CoreWebView2PermissionState.Allow;
                e.Handled = true;
            }
        }

        private void OnDocumentTitleChanged(object sender, object e)
        {
            string title = _webView.CoreWebView2 != null ? _webView.CoreWebView2.DocumentTitle : null;
            if (!string.IsNullOrWhiteSpace(title))
            {
                Text = title;
            }
        }

        private void OnMainKeyDown(object sender, KeyEventArgs e)
        {
            if (_webView.CoreWebView2 == null) return;

            if (e.KeyCode == Keys.F5)
            {
                e.Handled = true;
                e.SuppressKeyPress = true;
                if (e.Shift)
                {
                    _webView.CoreWebView2.Reload();
                }
                else
                {
                    _webView.CoreWebView2.Reload();
                }
                return;
            }
            if (e.KeyCode == Keys.F12 || (e.Control && e.Shift && e.KeyCode == Keys.I))
            {
                e.Handled = true;
                e.SuppressKeyPress = true;
                _webView.CoreWebView2.OpenDevToolsWindow();
                return;
            }
            if (e.Control && e.KeyCode == Keys.D0)
            {
                e.Handled = true;
                e.SuppressKeyPress = true;
                _webView.ZoomFactor = 1.0;
                return;
            }
            if (e.Control && (e.KeyCode == Keys.Oemplus || e.KeyCode == Keys.Add))
            {
                e.Handled = true;
                e.SuppressKeyPress = true;
                _webView.ZoomFactor = Math.Min(2.5, _webView.ZoomFactor + 0.1);
                return;
            }
            if (e.Control && (e.KeyCode == Keys.OemMinus || e.KeyCode == Keys.Subtract))
            {
                e.Handled = true;
                e.SuppressKeyPress = true;
                _webView.ZoomFactor = Math.Max(0.5, _webView.ZoomFactor - 0.1);
                return;
            }
        }

        private static void OpenExternal(string uri)
        {
            if (string.IsNullOrEmpty(uri)) return;
            try
            {
                Uri parsed = new Uri(uri);
                if (parsed.Scheme == Uri.UriSchemeHttp ||
                    parsed.Scheme == Uri.UriSchemeHttps ||
                    parsed.Scheme == Uri.UriSchemeMailto)
                {
                    ProcessStartInfo info = new ProcessStartInfo(uri);
                    info.UseShellExecute = true;
                    Process.Start(info);
                }
            }
            catch
            {
                // Ignore links that cannot be opened.
            }
        }

        protected override void Dispose(bool disposing)
        {
            if (disposing)
            {
                try
                {
                    _webView.Dispose();
                }
                catch
                {
                    // Ignore teardown races.
                }
            }
            base.Dispose(disposing);
        }
    }
}

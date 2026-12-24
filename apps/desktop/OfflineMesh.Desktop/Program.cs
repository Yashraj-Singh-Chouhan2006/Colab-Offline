using System;
using System.IO;
using System.Windows.Forms;

namespace OfflineMesh.Desktop
{
    internal static class Program
    {
        [STAThread]
        private static void Main()
        {
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);

            string baseDir = AppDomain.CurrentDomain.BaseDirectory;
            string wwwDir = Path.Combine(baseDir, "www");
            if (!File.Exists(Path.Combine(wwwDir, "index.html")))
            {
                MessageBox.Show(
                    "The OfflineMesh web bundle is missing from:\n\n" + wwwDir +
                    "\n\nPlease reinstall OfflineMesh.",
                    "OfflineMesh",
                    MessageBoxButtons.OK,
                    MessageBoxIcon.Error);
                return;
            }

            // Prefer port 4000, but never give up desktop features just because
            // another (possibly hung/foreign) process owns it: bind the next
            // free fallback port and tell the web UI which port to use.
            int apiPort = 4000;
            LocalApiServer apiServer = LocalApiServer.TryStart(apiPort, wwwDir);
            if (apiServer == null)
            {
                for (int candidate = 4100; candidate <= 4120 && apiServer == null; candidate++)
                {
                    apiServer = LocalApiServer.TryStart(candidate, wwwDir);
                    if (apiServer != null) apiPort = candidate;
                }
            }
            if (apiServer == null)
            {
                apiServer = LocalApiServer.TryStart(0, wwwDir);
                if (apiServer != null) apiPort = apiServer.Port;
            }

            try
            {
                Application.Run(new MainForm(wwwDir, apiPort));
            }
            finally
            {
                if (apiServer != null)
                {
                    try
                    {
                        apiServer.Dispose();
                    }
                    catch
                    {
                        // Ignore teardown failures.
                    }
                }
            }
        }
    }
}

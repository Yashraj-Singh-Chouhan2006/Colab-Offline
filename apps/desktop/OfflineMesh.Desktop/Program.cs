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

            LocalApiServer apiServer = LocalApiServer.TryStart(4000);

            try
            {
                Application.Run(new MainForm(wwwDir));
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

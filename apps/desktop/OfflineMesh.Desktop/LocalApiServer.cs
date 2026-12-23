using System;
using System.Collections;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Net;
using System.Net.Sockets;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;

namespace OfflineMesh.Desktop
{
    /// <summary>
    /// In-process replacement for the development Fastify terminal endpoints
    /// (http://localhost:4000/health, /api/v1/terminal/run-file, /exec). It is
    /// started only on loopback and skips itself if port 4000 is already in use
    /// (for example when the real API server is running alongside the desktop app).
    /// </summary>
    internal sealed class LocalApiServer : IDisposable
    {
        private const int MaxBodyBytes = 20 * 1024 * 1024;
        private const int MaxOutputBytes = 64 * 1024;
        private const string SandboxName = "offlinemesh-ide-sandbox";

        private readonly TcpListener _listener;
        private readonly Thread _acceptThread;
        private readonly JavaScriptSerializer _json = new JavaScriptSerializer();
        private readonly string _workspaceRoot;
        private readonly string _workspacePrefix;
        private volatile bool _running;

        public static LocalApiServer TryStart(int port)
        {
            try
            {
                return new LocalApiServer(port);
            }
            catch (SocketException)
            {
                // Another API server already owns the port; leave it untouched.
                return null;
            }
            catch (ObjectDisposedException)
            {
                return null;
            }
        }

        private LocalApiServer(int port)
        {
            _workspaceRoot = Path.GetFullPath(Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), "OfflineMesh"));
            _workspacePrefix = _workspaceRoot.TrimEnd(Path.DirectorySeparatorChar) + Path.DirectorySeparatorChar;
            try
            {
                Directory.CreateDirectory(_workspaceRoot);
            }
            catch
            {
                // Fall back to the profile root if the directory cannot be created.
                _workspaceRoot = Path.GetFullPath(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile));
                _workspacePrefix = _workspaceRoot.TrimEnd(Path.DirectorySeparatorChar) + Path.DirectorySeparatorChar;
            }

            _listener = new TcpListener(IPAddress.Loopback, port);
            _listener.Start();
            _running = true;
            _acceptThread = new Thread(AcceptLoop);
            _acceptThread.IsBackground = true;
            _acceptThread.Name = "OfflineMesh local API";
            _acceptThread.Start();
        }

        private void AcceptLoop()
        {
            while (_running)
            {
                try
                {
                    TcpClient client = _listener.AcceptTcpClient();
                    ThreadPool.QueueUserWorkItem(HandleClient, client);
                }
                catch (SocketException)
                {
                    if (!_running) break;
                }
                catch (ObjectDisposedException)
                {
                    break;
                }
                catch
                {
                    // Keep the server alive after transient accept failures.
                }
            }
        }

        private sealed class RequestData
        {
            public string Method;
            public string Path;
            public Dictionary<string, string> Headers = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            public byte[] Body = new byte[0];
        }

        private void HandleClient(object state)
        {
            TcpClient client = (TcpClient)state;
            try
            {
                using (client)
                using (NetworkStream stream = client.GetStream())
                {
                    client.ReceiveTimeout = 15000;
                    client.SendTimeout = 15000;

                    RequestData request = ReadRequest(stream);
                    if (request == null) return;

                    if (request.Method.Equals("OPTIONS", StringComparison.OrdinalIgnoreCase))
                    {
                        WriteJson(stream, 204, "No Content", null, true);
                        return;
                    }

                    string path = request.Path;
                    if (request.Method.Equals("GET", StringComparison.OrdinalIgnoreCase) &&
                        (path == "/health" || path == "/api/health"))
                    {
                        Dictionary<string, object> health = new Dictionary<string, object>();
                        health["status"] = "ok";
                        health["mode"] = "desktop";
                        health["workspace"] = _workspaceRoot;
                        WriteJson(stream, 200, "OK", health, false);
                        return;
                    }

                    if (request.Method.Equals("POST", StringComparison.OrdinalIgnoreCase) &&
                        path == "/api/v1/terminal/run-file")
                    {
                        HandleRunFile(stream, request);
                        return;
                    }

                    if (request.Method.Equals("POST", StringComparison.OrdinalIgnoreCase) &&
                        path == "/api/v1/terminal/exec")
                    {
                        HandleExec(stream, request);
                        return;
                    }

                    Dictionary<string, object> missing = new Dictionary<string, object>();
                    missing["error"] = "Not found";
                    WriteJson(stream, 404, "Not Found", missing, false);
                }
            }
            catch
            {
                // Client aborted or sent malformed data; close quietly.
            }
        }

        private static RequestData ReadRequest(NetworkStream stream)
        {
            string requestLine = ReadLine(stream);
            if (string.IsNullOrEmpty(requestLine)) return null;
            string[] parts = requestLine.Split(' ');
            if (parts.Length < 2) return null;

            RequestData request = new RequestData();
            request.Method = parts[0];
            string target = parts[1];
            int queryIndex = target.IndexOf('?');
            request.Path = queryIndex >= 0 ? target.Substring(0, queryIndex) : target;

            while (true)
            {
                string header = ReadLine(stream);
                if (header == null || header.Length == 0) break;
                int colon = header.IndexOf(':');
                if (colon <= 0) continue;
                string name = header.Substring(0, colon).Trim();
                string value = header.Substring(colon + 1).Trim();
                request.Headers[name] = value;
            }

            string lengthHeader;
            int contentLength = 0;
            if (request.Headers.TryGetValue("Content-Length", out lengthHeader))
            {
                int.TryParse(lengthHeader, NumberStyles.Integer, CultureInfo.InvariantCulture, out contentLength);
            }
            if (contentLength > MaxBodyBytes)
            {
                contentLength = MaxBodyBytes;
            }
            if (contentLength > 0)
            {
                byte[] body = new byte[contentLength];
                int offset = 0;
                while (offset < contentLength)
                {
                    int read = stream.Read(body, offset, contentLength - offset);
                    if (read <= 0) break;
                    offset += read;
                }
                if (offset < contentLength)
                {
                    byte[] partial = new byte[offset];
                    Buffer.BlockCopy(body, 0, partial, 0, offset);
                    request.Body = partial;
                }
                else
                {
                    request.Body = body;
                }
            }
            return request;
        }

        private static string ReadLine(NetworkStream stream)
        {
            MemoryStream buffer = new MemoryStream();
            while (buffer.Length < 32768)
            {
                int value = stream.ReadByte();
                if (value < 0) return buffer.Length == 0 ? null : Encoding.ASCII.GetString(buffer.ToArray());
                if (value == '\n') break;
                if (value != '\r') buffer.WriteByte((byte)value);
            }
            return Encoding.ASCII.GetString(buffer.ToArray());
        }

        private static void WriteJson(NetworkStream stream, int status, string reason, object payload, bool emptyBody)
        {
            byte[] body;
            if (emptyBody || payload == null)
            {
                body = new byte[0];
            }
            else
            {
                JavaScriptSerializer serializer = new JavaScriptSerializer();
                serializer.MaxJsonLength = int.MaxValue;
                body = Encoding.UTF8.GetBytes(serializer.Serialize(payload));
            }

            StringBuilder header = new StringBuilder();
            header.Append("HTTP/1.1 ").Append(status.ToString(CultureInfo.InvariantCulture)).Append(' ').Append(reason).Append("\r\n");
            header.Append("Content-Type: application/json; charset=utf-8\r\n");
            header.Append("Content-Length: ").Append(body.Length.ToString(CultureInfo.InvariantCulture)).Append("\r\n");
            header.Append("Access-Control-Allow-Origin: *\r\n");
            header.Append("Access-Control-Allow-Methods: GET, POST, OPTIONS\r\n");
            header.Append("Access-Control-Allow-Headers: Content-Type\r\n");
            header.Append("Access-Control-Allow-Private-Network: true\r\n");
            header.Append("Cache-Control: no-store\r\n");
            header.Append("Connection: close\r\n\r\n");
            byte[] headerBytes = Encoding.ASCII.GetBytes(header.ToString());
            stream.Write(headerBytes, 0, headerBytes.Length);
            if (body.Length > 0) stream.Write(body, 0, body.Length);
            stream.Flush();
        }

        private Dictionary<string, object> DeserializeBody(RequestData request)
        {
            try
            {
                string text = Encoding.UTF8.GetString(request.Body);
                if (string.IsNullOrWhiteSpace(text)) return new Dictionary<string, object>();
                Dictionary<string, object> map = _json.Deserialize<Dictionary<string, object>>(text);
                return map ?? new Dictionary<string, object>();
            }
            catch
            {
                return null;
            }
        }

        private static string GetString(Dictionary<string, object> map, string key)
        {
            object value;
            if (map != null && map.TryGetValue(key, out value) && value != null)
            {
                return value.ToString();
            }
            return string.Empty;
        }

        private void HandleRunFile(NetworkStream stream, RequestData request)
        {
            Dictionary<string, object> body = DeserializeBody(request);
            if (body == null)
            {
                WriteError(stream, 400, "Invalid JSON body");
                return;
            }
            string filePath = GetString(body, "path").Trim();
            string content = GetString(body, "content");
            if (filePath.Length == 0)
            {
                WriteError(stream, 400, "File path is required");
                return;
            }

            string sandboxDir = Path.GetFullPath(Path.Combine(Path.GetTempPath(), SandboxName));
            string sandboxPrefix = sandboxDir.TrimEnd(Path.DirectorySeparatorChar) + Path.DirectorySeparatorChar;
            string targetFile = Path.GetFullPath(Path.Combine(sandboxDir, filePath));
            if (!targetFile.StartsWith(sandboxPrefix, StringComparison.OrdinalIgnoreCase))
            {
                WriteError(stream, 400, "Invalid file path");
                return;
            }

            Directory.CreateDirectory(Path.GetDirectoryName(targetFile));
            File.WriteAllText(targetFile, content ?? string.Empty, new UTF8Encoding(false));

            string ext = Path.GetExtension(filePath).ToLowerInvariant();
            string fileName;
            string arguments;
            ExecResult result;

            if (ext == ".py")
            {
                fileName = "python";
                arguments = QuoteArgument(targetFile);
                result = RunProcess(fileName, arguments, sandboxDir, 15000);
            }
            else if (ext == ".js" || ext == ".mjs" || ext == ".cjs")
            {
                fileName = "node";
                arguments = QuoteArgument(targetFile);
                result = RunProcess(fileName, arguments, sandboxDir, 15000);
            }
            else if (ext == ".ts" || ext == ".tsx")
            {
                string tsxCmd = Path.Combine(_workspaceRoot, "node_modules", ".bin", "tsx.cmd");
                string commandLine;
                if (File.Exists(tsxCmd))
                {
                    commandLine = QuoteArgument(tsxCmd) + " " + QuoteArgument(targetFile);
                }
                else
                {
                    commandLine = "npx tsx " + QuoteArgument(targetFile);
                }
                result = RunProcess("cmd.exe", "/d /s /c \"" + commandLine + "\"", sandboxDir, 20000);
            }
            else if (ext == ".rb")
            {
                result = RunProcess("ruby", QuoteArgument(targetFile), sandboxDir, 15000);
            }
            else if (ext == ".java")
            {
                result = RunProcess("java", QuoteArgument(targetFile), sandboxDir, 20000);
            }
            else if (ext == ".dart")
            {
                result = RunProcess("dart", "run " + QuoteArgument(targetFile), sandboxDir, 20000);
            }
            else
            {
                Dictionary<string, object> skipped = new Dictionary<string, object>();
                skipped["exitCode"] = 0;
                skipped["stdout"] = "Saved " + filePath + " (" + (content ?? string.Empty).Length +
                    " bytes). Direct runner supports .py, .js, .ts, .rb, .java, .dart files.";
                skipped["stderr"] = string.Empty;
                WriteJson(stream, 200, "OK", skipped, false);
                return;
            }

            Dictionary<string, object> response = new Dictionary<string, object>();
            response["exitCode"] = result.ExitCode;
            response["stdout"] = result.Stdout;
            response["stderr"] = result.Stderr;
            WriteJson(stream, 200, "OK", response, false);
        }

        private void HandleExec(NetworkStream stream, RequestData request)
        {
            Dictionary<string, object> body = DeserializeBody(request);
            if (body == null)
            {
                WriteError(stream, 400, "Invalid JSON body");
                return;
            }
            string command = GetString(body, "command").Trim();
            if (command.Length == 0)
            {
                WriteError(stream, 400, "Command is required");
                return;
            }

            string requestedCwd = _workspaceRoot;
            string requestedCwdValue = GetString(body, "cwd");
            if (!string.IsNullOrWhiteSpace(requestedCwdValue) && requestedCwdValue != ".")
            {
                try
                {
                    requestedCwd = Path.GetFullPath(Path.Combine(_workspaceRoot, requestedCwdValue));
                }
                catch
                {
                    requestedCwd = _workspaceRoot;
                }
            }
            bool cwdValid = IsWithin(requestedCwd, _workspaceRoot, _workspacePrefix) && Directory.Exists(requestedCwd);
            string safeCwd = cwdValid ? requestedCwd : _workspaceRoot;

            List<Dictionary<string, object>> ideFiles = ReadIdeFiles(body);
            string execCwd = safeCwd;
            if (ideFiles.Count > 0)
            {
                bool referenced = false;
                foreach (Dictionary<string, object> file in ideFiles)
                {
                    string clean = GetString(file, "path").Replace('\\', '/').TrimStart('/');
                    if (clean.Length == 0) continue;
                    string baseName = clean;
                    int slash = clean.LastIndexOf('/');
                    if (slash >= 0) baseName = clean.Substring(slash + 1);
                    string onDiskPath = Path.Combine(safeCwd, clean.Replace('/', Path.DirectorySeparatorChar));
                    bool onDisk = File.Exists(onDiskPath);
                    if (!onDisk &&
                        (command.IndexOf(clean, StringComparison.OrdinalIgnoreCase) >= 0 ||
                         command.IndexOf(baseName, StringComparison.OrdinalIgnoreCase) >= 0))
                    {
                        referenced = true;
                        break;
                    }
                }
                if (referenced)
                {
                    string sandboxDir = Path.GetFullPath(Path.Combine(Path.GetTempPath(), SandboxName));
                    string sandboxPrefix = sandboxDir.TrimEnd(Path.DirectorySeparatorChar) + Path.DirectorySeparatorChar;
                    Directory.CreateDirectory(sandboxDir);
                    foreach (Dictionary<string, object> file in ideFiles)
                    {
                        string clean = GetString(file, "path").Replace('\\', '/').TrimStart('/');
                        if (clean.Length == 0) continue;
                        string target = Path.GetFullPath(Path.Combine(sandboxDir, clean));
                        if (!target.StartsWith(sandboxPrefix, StringComparison.OrdinalIgnoreCase)) continue;
                        Directory.CreateDirectory(Path.GetDirectoryName(target));
                        File.WriteAllText(target, GetString(file, "content"), new UTF8Encoding(false));
                    }
                    execCwd = sandboxDir;
                }
            }

            Match cdMatch = Regex.Match(command, @"^cd(?:\s+(.+))?$", RegexOptions.IgnoreCase);
            if (cdMatch.Success)
            {
                string targetArg = cdMatch.Groups[1].Success ? cdMatch.Groups[1].Value.Trim().Trim('"', '\'') : string.Empty;
                if (targetArg.Length == 0 || targetArg == "~")
                {
                    WriteExecJson(stream, 0, string.Empty, string.Empty, _workspaceRoot, _workspaceRoot, true);
                    return;
                }
                string nextDir;
                try
                {
                    nextDir = Path.GetFullPath(Path.Combine(safeCwd, targetArg));
                }
                catch
                {
                    nextDir = string.Empty;
                }
                if (nextDir.Length == 0 || !IsWithin(nextDir, _workspaceRoot, _workspacePrefix))
                {
                    WriteExecJson(stream, 1, string.Empty, "cd: cannot navigate outside workspace root", safeCwd, safeCwd, false);
                    return;
                }
                if (!Directory.Exists(nextDir))
                {
                    WriteExecJson(stream, 1, string.Empty, "cd: no such directory: " + targetArg, safeCwd, safeCwd, false);
                    return;
                }
                WriteExecJson(stream, 0, string.Empty, string.Empty, nextDir, safeCwd, true);
                return;
            }

            string script = "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; $ProgressPreference = 'SilentlyContinue'; " + command;
            string encoded = Convert.ToBase64String(Encoding.Unicode.GetBytes(script));
            ExecResult result = RunProcess(
                "powershell.exe",
                "-NoProfile -NonInteractive -EncodedCommand " + encoded,
                execCwd,
                30000);
            WriteExecJson(stream, result.ExitCode, result.Stdout, result.Stderr, safeCwd, safeCwd, false);
        }

        private void WriteExecJson(
            NetworkStream stream,
            int exitCode,
            string stdout,
            string stderr,
            string cwd,
            string relativeBase,
            bool cdSuccess)
        {
            Dictionary<string, object> response = new Dictionary<string, object>();
            response["exitCode"] = exitCode;
            response["stdout"] = stdout ?? string.Empty;
            response["stderr"] = stderr ?? string.Empty;
            response["cwd"] = cwd;
            string relative = RelativeToWorkspace(cwd);
            response["relativeCwd"] = relative;
            if (cdSuccess)
            {
                // `cd` success is reported through relativeCwd; the web app updates
                // its terminal state from that field.
                response["relativeCwd"] = relative;
            }
            WriteJson(stream, 200, "OK", response, false);
        }

        private string RelativeToWorkspace(string directory)
        {
            string normalized = Path.GetFullPath(directory);
            if (normalized.Equals(_workspaceRoot, StringComparison.OrdinalIgnoreCase)) return ".";
            if (!normalized.StartsWith(_workspacePrefix, StringComparison.OrdinalIgnoreCase)) return ".";
            return normalized.Substring(_workspacePrefix.Length).Replace('\\', '/');
        }

        private static bool IsWithin(string candidate, string root, string rootPrefix)
        {
            string normalized = Path.GetFullPath(candidate);
            return normalized.Equals(root, StringComparison.OrdinalIgnoreCase) ||
                normalized.StartsWith(rootPrefix, StringComparison.OrdinalIgnoreCase);
        }

        private static List<Dictionary<string, object>> ReadIdeFiles(Dictionary<string, object> body)
        {
            List<Dictionary<string, object>> files = new List<Dictionary<string, object>>();
            object raw;
            if (body == null || !body.TryGetValue("ideFiles", out raw) || raw == null) return files;
            // JavaScriptSerializer may hand back either object[] or ArrayList.
            IList list = raw as IList;
            if (list == null) return files;
            foreach (object item in list)
            {
                Dictionary<string, object> file = item as Dictionary<string, object>;
                if (file != null) files.Add(file);
            }
            return files;
        }

        private sealed class ExecResult
        {
            public int ExitCode;
            public string Stdout = string.Empty;
            public string Stderr = string.Empty;
        }

        private static ExecResult RunProcess(string fileName, string arguments, string workingDirectory, int timeoutMs)
        {
            ExecResult result = new ExecResult();
            ProcessStartInfo info = new ProcessStartInfo();
            info.FileName = fileName;
            info.Arguments = arguments;
            info.WorkingDirectory = workingDirectory;
            info.UseShellExecute = false;
            info.CreateNoWindow = true;
            info.RedirectStandardOutput = true;
            info.RedirectStandardError = true;
            info.StandardOutputEncoding = Encoding.UTF8;
            info.StandardErrorEncoding = Encoding.UTF8;

            try
            {
                using (Process process = new Process())
                {
                    process.StartInfo = info;
                    process.Start();
                    Task<string> stdoutTask = process.StandardOutput.ReadToEndAsync();
                    Task<string> stderrTask = process.StandardError.ReadToEndAsync();
                    bool exited = process.WaitForExit(timeoutMs);
                    if (!exited)
                    {
                        try
                        {
                            process.Kill();
                        }
                        catch
                        {
                            // Process may have exited between timeout and kill.
                        }
                        result.ExitCode = 124;
                        result.Stderr = "\n[Process timed out]";
                        try
                        {
                            process.WaitForExit(2000);
                        }
                        catch
                        {
                            // Ignore kill races.
                        }
                    }
                    else
                    {
                        result.ExitCode = process.ExitCode;
                    }
                    try
                    {
                        Task.WaitAll(new Task[] { stdoutTask, stderrTask }, 3000);
                    }
                    catch
                    {
                        // Read tasks are best-effort after a kill.
                    }
                    result.Stdout = Truncate(SafeResult(stdoutTask), MaxOutputBytes);
                    result.Stderr = Truncate(result.Stderr + SafeResult(stderrTask), MaxOutputBytes);
                }
            }
            catch (Exception ex)
            {
                result.ExitCode = 1;
                result.Stderr = "Could not start '" + fileName + "': " + ex.Message;
            }
            return result;
        }

        private static string SafeResult(Task<string> task)
        {
            try
            {
                if (task != null && task.IsCompleted) return task.Result ?? string.Empty;
            }
            catch
            {
                // Ignore faulted/cancelled reads.
            }
            return string.Empty;
        }

        private static string Truncate(string value, int max)
        {
            if (string.IsNullOrEmpty(value)) return string.Empty;
            return value.Length <= max ? value : value.Substring(0, max);
        }

        private static string QuoteArgument(string value)
        {
            if (value == null) return "\"\"";
            return "\"" + value.Replace("\"", "\\\"") + "\"";
        }

        private static void WriteError(NetworkStream stream, int status, string message)
        {
            Dictionary<string, object> payload = new Dictionary<string, object>();
            payload["error"] = message;
            WriteJson(stream, status, status == 400 ? "Bad Request" : "Error", payload, false);
        }

        public void Dispose()
        {
            _running = false;
            try
            {
                _listener.Stop();
            }
            catch
            {
                // Already stopped.
            }
        }
    }
}

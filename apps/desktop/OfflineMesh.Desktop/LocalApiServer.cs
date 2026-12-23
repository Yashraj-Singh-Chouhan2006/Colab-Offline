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
        private string _workspaceRoot;
        private string _workspacePrefix;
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

                    if (request.Method.Equals("GET", StringComparison.OrdinalIgnoreCase) &&
                        path == "/api/v1/terminal/toolchains")
                    {
                        HandleToolchains(stream);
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

                    if (request.Method.Equals("GET", StringComparison.OrdinalIgnoreCase) &&
                        path == "/api/v1/workspace/files")
                    {
                        HandleWorkspaceList(stream);
                        return;
                    }

                    if (request.Method.Equals("POST", StringComparison.OrdinalIgnoreCase) &&
                        (path == "/api/v1/workspace/file/create" || path == "/api/v1/workspace/file/write"))
                    {
                        HandleWorkspaceWrite(stream, request, path == "/api/v1/workspace/file/create");
                        return;
                    }

                    if (request.Method.Equals("POST", StringComparison.OrdinalIgnoreCase) &&
                        path == "/api/v1/workspace/folder/create")
                    {
                        HandleWorkspaceMkdir(stream, request);
                        return;
                    }

                    if (request.Method.Equals("POST", StringComparison.OrdinalIgnoreCase) &&
                        path == "/api/v1/workspace/file/rename")
                    {
                        HandleWorkspaceRename(stream, request);
                        return;
                    }

                    if (request.Method.Equals("POST", StringComparison.OrdinalIgnoreCase) &&
                        path == "/api/v1/workspace/file/delete")
                    {
                        HandleWorkspaceDelete(stream, request);
                        return;
                    }

                    if (request.Method.Equals("POST", StringComparison.OrdinalIgnoreCase) &&
                        path == "/api/v1/workspace/open")
                    {
                        HandleWorkspaceOpen(stream, request);
                        return;
                    }

                    if (request.Method.Equals("POST", StringComparison.OrdinalIgnoreCase) &&
                        path == "/api/v1/workspace/project/create")
                    {
                        HandleWorkspaceCreateProject(stream, request);
                        return;
                    }

                    if (request.Method.Equals("POST", StringComparison.OrdinalIgnoreCase) &&
                        path == "/api/v1/workspace/pick-folder")
                    {
                        HandleWorkspacePickFolder(stream);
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
            string runId = Guid.NewGuid().ToString("N").Substring(0, 8);
            ExecResult result;

            if (ext == ".py")
            {
                result = RunResolvedTool("python", QuoteArgument(targetFile), sandboxDir, 30000);
            }
            else if (ext == ".js" || ext == ".mjs" || ext == ".cjs")
            {
                result = RunResolvedTool("node", QuoteArgument(targetFile), sandboxDir, 30000);
            }
            else if (ext == ".ts" || ext == ".tsx")
            {
                string localTsx = Path.Combine(_workspaceRoot, "node_modules", ".bin", "tsx.cmd");
                if (File.Exists(localTsx))
                {
                    result = RunResolvedTool(localTsx, QuoteArgument(targetFile), sandboxDir, 60000);
                }
                else if (FindOnPath("tsx") != null)
                {
                    result = RunResolvedTool("tsx", QuoteArgument(targetFile), sandboxDir, 60000);
                }
                else if (ext == ".ts")
                {
                    // Node 22.6+/24 strips TypeScript types natively.
                    result = RunResolvedTool("node", QuoteArgument(targetFile), sandboxDir, 30000);
                }
                else
                {
                    result = RunResolvedTool("npx", "--yes tsx " + QuoteArgument(targetFile), sandboxDir, 90000);
                }
            }
            else if (ext == ".c")
            {
                if (FindOnPath("gcc") == null)
                {
                    result = MissingTool("gcc", InstallHintFor("gcc"));
                }
                else
                {
                    string outExe = Path.Combine(sandboxDir, "out-" + runId + ".exe");
                    result = CompileThenRun(
                        "gcc",
                        "-std=c11 -Wall -O2 -o " + QuoteArgument(outExe) + " " + QuoteArgument(targetFile) + " -lm",
                        sandboxDir,
                        60000,
                        outExe,
                        string.Empty,
                        sandboxDir,
                        30000,
                        null,
                        outExe);
                }
            }
            else if (ext == ".cpp" || ext == ".cc" || ext == ".cxx")
            {
                if (FindOnPath("g++") == null)
                {
                    result = MissingTool("g++", InstallHintFor("g++"));
                }
                else
                {
                    string outExe = Path.Combine(sandboxDir, "out-" + runId + ".exe");
                    result = CompileThenRun(
                        "g++",
                        "-std=c++17 -Wall -O2 -o " + QuoteArgument(outExe) + " " + QuoteArgument(targetFile),
                        sandboxDir,
                        60000,
                        outExe,
                        string.Empty,
                        sandboxDir,
                        30000,
                        null,
                        outExe);
                }
            }
            else if (ext == ".java")
            {
                if (FindOnPath("javac") == null || FindOnPath("java") == null)
                {
                    result = MissingTool("javac", InstallHintFor("javac"));
                }
                else
                {
                    string baseName = Path.GetFileNameWithoutExtension(targetFile);
                    string className = baseName;
                    Match cls = Regex.Match(
                        content ?? string.Empty,
                        @"\bpublic\s+(?:final\s+|abstract\s+|sealed\s+)?class\s+([A-Za-z_]\w*)");
                    if (cls.Success) className = cls.Groups[1].Value;
                    if (!string.Equals(className, baseName, StringComparison.Ordinal))
                    {
                        // javac requires public class names to match the file name;
                        // the single-file source launcher accepts any file name.
                        result = RunResolvedTool("java", QuoteArgument(targetFile), sandboxDir, 30000);
                    }
                    else
                    {
                        string classesDir = Path.Combine(sandboxDir, "classes-" + runId);
                        Directory.CreateDirectory(classesDir);
                        string mainClass = className;
                        Match pkg = Regex.Match(
                            content ?? string.Empty,
                            @"^\s*package\s+([\w.]+)\s*;",
                            RegexOptions.Multiline);
                        if (pkg.Success) mainClass = pkg.Groups[1].Value + "." + className;
                        result = CompileThenRun(
                            "javac",
                            "-encoding UTF-8 -d " + QuoteArgument(classesDir) + " " + QuoteArgument(targetFile),
                            sandboxDir,
                            60000,
                            "java",
                            "-cp " + QuoteArgument(classesDir) + " " + mainClass,
                            sandboxDir,
                            30000,
                            classesDir,
                            null);
                    }
                }
            }
            else if (ext == ".kt" || ext == ".kts")
            {
                if (FindOnPath("kotlinc") == null)
                {
                    result = MissingTool("kotlinc", InstallHintFor("kotlinc"));
                }
                else if (ext == ".kts")
                {
                    result = RunResolvedTool("kotlinc", "-script " + QuoteArgument(targetFile), sandboxDir, 90000);
                }
                else
                {
                    string outJar = Path.Combine(sandboxDir, "out-" + runId + ".jar");
                    result = CompileThenRun(
                        "kotlinc",
                        QuoteArgument(targetFile) + " -include-runtime -d " + QuoteArgument(outJar),
                        sandboxDir,
                        120000,
                        "java",
                        "-jar " + QuoteArgument(outJar),
                        sandboxDir,
                        30000,
                        null,
                        outJar);
                }
            }
            else if (ext == ".rb")
            {
                result = RunResolvedTool("ruby", QuoteArgument(targetFile), sandboxDir, 30000);
            }
            else if (ext == ".dart")
            {
                if ((content ?? string.Empty).IndexOf("package:flutter/", StringComparison.Ordinal) >= 0)
                {
                    result = new ExecResult();
                    result.ExitCode = 1;
                    result.Stderr =
                        "This file imports Flutter (package:flutter/...), which needs a Flutter project.\n" +
                        "Standalone Dart files run directly. For a widget file, create a Flutter app with " +
                        "`flutter create my_app`, copy lib/ files into it, then run `flutter run`.";
                }
                else
                {
                    result = RunResolvedTool("dart", "run " + QuoteArgument(targetFile), sandboxDir, 60000);
                }
            }
            else
            {
                Dictionary<string, object> skipped = new Dictionary<string, object>();
                skipped["exitCode"] = 0;
                skipped["stdout"] = "Saved " + filePath + " (" + (content ?? string.Empty).Length +
                    " bytes). Compile & run supports .py, .js, .ts, .tsx, .c, .cpp, .java, .kt, .rb, .dart files.";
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
            bool streamResponse = false;
            object streamRaw;
            if (body.TryGetValue("stream", out streamRaw) && streamRaw != null)
            {
                if (streamRaw is bool) streamResponse = (bool)streamRaw;
                else bool.TryParse(streamRaw.ToString(), out streamResponse);
            }

            // The terminal is a real shell: the working directory may be any
            // directory on the machine, not only the IDE workspace.
            string requestedCwd = _workspaceRoot;
            string requestedCwdValue = GetString(body, "cwd");
            if (!string.IsNullOrWhiteSpace(requestedCwdValue) && requestedCwdValue != ".")
            {
                try
                {
                    requestedCwd = ResolveTerminalDirectory(requestedCwdValue, _workspaceRoot);
                }
                catch
                {
                    requestedCwd = _workspaceRoot;
                }
            }
            bool cwdValid = !string.IsNullOrEmpty(requestedCwd) && Directory.Exists(requestedCwd);
            string safeCwd = cwdValid ? Path.GetFullPath(requestedCwd) : _workspaceRoot;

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
                int cdExit = 0;
                string cdError = string.Empty;
                string cdNextDir = safeCwd;
                if (targetArg.Length == 0 || targetArg == "~")
                {
                    cdNextDir = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
                }
                else if (targetArg == "-")
                {
                    cdExit = 1;
                    cdError = "cd: previous directory is not tracked";
                }
                else
                {
                    string normalizedArg = targetArg;
                    if (normalizedArg.StartsWith("/d ", StringComparison.OrdinalIgnoreCase))
                    {
                        normalizedArg = normalizedArg.Substring(3).Trim();
                    }
                    string candidate;
                    try
                    {
                        candidate = ResolveTerminalDirectory(normalizedArg, safeCwd);
                    }
                    catch
                    {
                        candidate = string.Empty;
                    }
                    if (candidate.Length == 0)
                    {
                        cdExit = 1;
                        cdError = "cd: invalid directory: " + targetArg;
                    }
                    else if (!Directory.Exists(candidate))
                    {
                        cdExit = 1;
                        cdError = "cd: no such directory: " + targetArg;
                    }
                    else
                    {
                        cdNextDir = Path.GetFullPath(candidate);
                    }
                }
                if (streamResponse)
                {
                    WriteStreamHeaders(stream);
                    Dictionary<string, object> cdEvent = new Dictionary<string, object>();
                    cdEvent["type"] = "exit";
                    cdEvent["exitCode"] = cdExit;
                    cdEvent["cwd"] = cdExit == 0 ? cdNextDir : safeCwd;
                    cdEvent["relativeCwd"] = RelativeToWorkspace(cdExit == 0 ? cdNextDir : safeCwd);
                    if (cdError.Length > 0)
                    {
                        Dictionary<string, object> errEvent = new Dictionary<string, object>();
                        errEvent["type"] = "stderr";
                        errEvent["text"] = cdError + "\n";
                        WriteStreamEvent(stream, errEvent);
                    }
                    WriteStreamEvent(stream, cdEvent);
                    stream.Flush();
                }
                else
                {
                    WriteExecJson(stream, cdExit, string.Empty, cdError, cdExit == 0 ? cdNextDir : safeCwd, safeCwd, cdExit == 0);
                }
                return;
            }

            string script = "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; $ProgressPreference = 'SilentlyContinue'; " + command;
            string encoded = Convert.ToBase64String(Encoding.Unicode.GetBytes(script));
            if (streamResponse)
            {
                HandleExecStream(stream, encoded, execCwd, safeCwd);
                return;
            }
            ExecResult result = RunProcess(
                "powershell.exe",
                "-NoProfile -NonInteractive -EncodedCommand " + encoded,
                execCwd,
                60000);
            WriteExecJson(stream, result.ExitCode, result.Stdout, result.Stderr, safeCwd, safeCwd, false);
        }

        // --- Streaming exec helpers ---------------------------------------

        private void HandleExecStream(NetworkStream stream, string encodedCommand, string execCwd, string safeCwd)
        {
            WriteStreamHeaders(stream);
            object gate = new object();
            bool clientGone = false;
            Func<string, string, bool> emit = delegate(string type, string text)
            {
                Dictionary<string, object> evt = new Dictionary<string, object>();
                evt["type"] = type;
                evt["text"] = text;
                lock (gate)
                {
                    if (clientGone) return false;
                    try
                    {
                        WriteStreamEventUnlocked(stream, evt);
                        return true;
                    }
                    catch
                    {
                        clientGone = true;
                        return false;
                    }
                }
            };
            Func<bool> cancelled = delegate()
            {
                lock (gate) { return clientGone; }
            };
            StringBuilder stdout = new StringBuilder();
            StringBuilder stderr = new StringBuilder();
            int exitCode = RunProcessStreaming(
                "powershell.exe",
                "-NoProfile -NonInteractive -EncodedCommand " + encodedCommand,
                execCwd,
                120000,
                emit,
                cancelled,
                stdout,
                stderr);
            lock (gate)
            {
                if (!clientGone)
                {
                    Dictionary<string, object> exitEvent = new Dictionary<string, object>();
                    exitEvent["type"] = "exit";
                    exitEvent["exitCode"] = exitCode;
                    exitEvent["cwd"] = safeCwd;
                    exitEvent["relativeCwd"] = RelativeToWorkspace(safeCwd);
                    try
                    {
                        WriteStreamEventUnlocked(stream, exitEvent);
                        stream.Flush();
                    }
                    catch
                    {
                        clientGone = true;
                    }
                }
            }
        }

        private static void WriteStreamHeaders(NetworkStream stream)
        {
            StringBuilder header = new StringBuilder();
            header.Append("HTTP/1.1 200 OK\r\n");
            header.Append("Content-Type: application/x-ndjson; charset=utf-8\r\n");
            header.Append("Cache-Control: no-store\r\n");
            header.Append("Access-Control-Allow-Origin: *\r\n");
            header.Append("Access-Control-Allow-Methods: GET, POST, OPTIONS\r\n");
            header.Append("Access-Control-Allow-Headers: Content-Type\r\n");
            header.Append("Access-Control-Allow-Private-Network: true\r\n");
            header.Append("Connection: close\r\n\r\n");
            byte[] bytes = Encoding.ASCII.GetBytes(header.ToString());
            stream.Write(bytes, 0, bytes.Length);
            stream.Flush();
        }

        private static void WriteStreamEventUnlocked(NetworkStream stream, Dictionary<string, object> evt)
        {
            JavaScriptSerializer serializer = new JavaScriptSerializer();
            serializer.MaxJsonLength = int.MaxValue;
            string line = serializer.Serialize(evt) + "\n";
            byte[] bytes = Encoding.UTF8.GetBytes(line);
            stream.Write(bytes, 0, bytes.Length);
            stream.Flush();
        }

        private static void WriteStreamEvent(NetworkStream stream, Dictionary<string, object> evt)
        {
            WriteStreamEventUnlocked(stream, evt);
        }

        private static void AppendLimited(StringBuilder builder, string text, int max)
        {
            if (builder.Length >= max || string.IsNullOrEmpty(text)) return;
            int remaining = max - builder.Length;
            builder.Append(text.Length <= remaining ? text : text.Substring(0, remaining));
        }

        private static int RunProcessStreaming(
            string fileName,
            string arguments,
            string workingDirectory,
            int timeoutMs,
            Func<string, string, bool> emit,
            Func<bool> cancelled,
            StringBuilder stdout,
            StringBuilder stderr)
        {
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
            ApplyAugmentedPath(info);
            object gate = new object();
            int max = MaxOutputBytes;

            try
            {
                using (Process process = new Process())
                {
                    process.StartInfo = info;
                    process.OutputDataReceived += delegate(object sender, DataReceivedEventArgs e)
                    {
                        if (e.Data == null) return;
                        lock (gate) { AppendLimited(stdout, e.Data + "\n", max); }
                        emit("stdout", e.Data + "\n");
                    };
                    process.ErrorDataReceived += delegate(object sender, DataReceivedEventArgs e)
                    {
                        if (e.Data == null) return;
                        lock (gate) { AppendLimited(stderr, e.Data + "\n", max); }
                        emit("stderr", e.Data + "\n");
                    };
                    process.Start();
                    process.BeginOutputReadLine();
                    process.BeginErrorReadLine();

                    int waited = 0;
                    while (!process.WaitForExit(100))
                    {
                        waited += 100;
                        if (cancelled != null && cancelled())
                        {
                            try { process.Kill(); } catch { }
                            return 130;
                        }
                        if (waited >= timeoutMs)
                        {
                            try { process.Kill(); } catch { }
                            emit("stderr", "\n[Process timed out after " + (timeoutMs / 1000) + "s]\n");
                            return 124;
                        }
                    }
                    try { process.WaitForExit(); } catch { }
                    return process.ExitCode;
                }
            }
            catch (Exception ex)
            {
                emit("stderr", "Could not start '" + fileName + "': " + ex.Message + "\n");
                return 1;
            }
        }

        // --- Real disk workspace endpoints ---------------------------------

        private const long MaxWorkspaceFileBytes = 1024 * 1024;
        private const int MaxWorkspaceFiles = 1000;
        private static readonly string[] WorkspaceIgnoredDirs = new string[]
        {
            ".git", ".hg", ".svn", "node_modules", "dist", "build", ".venv", "venv",
            "__pycache__", ".next", ".dart_tool", ".idea", ".vscode", ".gradle", "target"
        };

        private string ResolveWorkspaceRelative(string rawPath)
        {
            if (string.IsNullOrWhiteSpace(rawPath)) return null;
            string cleaned = rawPath.Trim().Replace('/', Path.DirectorySeparatorChar).Replace('\\', Path.DirectorySeparatorChar);
            cleaned = cleaned.TrimStart(Path.DirectorySeparatorChar);
            if (cleaned.Length == 0) return null;
            if (Path.IsPathRooted(cleaned)) return null;
            string full;
            try
            {
                full = Path.GetFullPath(Path.Combine(_workspaceRoot, cleaned));
            }
            catch
            {
                return null;
            }
            if (full.Equals(_workspaceRoot, StringComparison.OrdinalIgnoreCase)) return null;
            if (!IsWithin(full, _workspaceRoot, _workspacePrefix)) return null;
            return full;
        }

        private string ToRelativeWorkspacePath(string fullPath)
        {
            string normalized = Path.GetFullPath(fullPath);
            if (normalized.StartsWith(_workspacePrefix, StringComparison.OrdinalIgnoreCase))
            {
                return normalized.Substring(_workspacePrefix.Length).Replace('\\', '/');
            }
            return normalized;
        }

        private static bool IsIgnoredWorkspaceDirectory(string name)
        {
            foreach (string ignored in WorkspaceIgnoredDirs)
            {
                if (string.Equals(name, ignored, StringComparison.OrdinalIgnoreCase)) return true;
            }
            return false;
        }

        private static bool TryReadWorkspaceText(string fullPath, out string content, out long size)
        {
            content = string.Empty;
            size = 0;
            try
            {
                FileInfo info = new FileInfo(fullPath);
                size = info.Length;
                if (info.Length > MaxWorkspaceFileBytes) return false;
                byte[] bytes = File.ReadAllBytes(fullPath);
                for (int i = 0; i < bytes.Length; i++)
                {
                    if (bytes[i] == 0) return false;
                }
                content = Encoding.UTF8.GetString(bytes);
                return true;
            }
            catch
            {
                return false;
            }
        }

        private void WalkWorkspace(string directory, List<Dictionary<string, object>> files, List<string> directories, int depth)
        {
            if (depth > 12 || files.Count >= MaxWorkspaceFiles) return;
            IEnumerable<string> entries;
            try
            {
                entries = Directory.EnumerateFileSystemEntries(directory);
            }
            catch
            {
                return;
            }
            foreach (string entry in entries)
            {
                if (files.Count >= MaxWorkspaceFiles) break;
                try
                {
                    if (Directory.Exists(entry))
                    {
                        string dirName = Path.GetFileName(entry);
                        if (IsIgnoredWorkspaceDirectory(dirName)) continue;
                        directories.Add(ToRelativeWorkspacePath(entry));
                        WalkWorkspace(entry, files, directories, depth + 1);
                    }
                    else if (File.Exists(entry))
                    {
                        string content;
                        long size;
                        if (!TryReadWorkspaceText(entry, out content, out size)) continue;
                        Dictionary<string, object> file = new Dictionary<string, object>();
                        file["path"] = ToRelativeWorkspacePath(entry);
                        file["content"] = content;
                        file["size"] = size;
                        files.Add(file);
                    }
                }
                catch
                {
                    // Skip entries that vanish or cannot be read.
                }
            }
        }

        private void HandleWorkspaceList(NetworkStream stream)
        {
            List<Dictionary<string, object>> files = new List<Dictionary<string, object>>();
            List<string> directories = new List<string>();
            try
            {
                Directory.CreateDirectory(_workspaceRoot);
                WalkWorkspace(_workspaceRoot, files, directories, 0);
            }
            catch
            {
                // Return whatever was enumerated.
            }
            files.Sort(delegate(Dictionary<string, object> a, Dictionary<string, object> b)
            {
                return string.Compare(GetString(a, "path"), GetString(b, "path"), StringComparison.OrdinalIgnoreCase);
            });
            directories.Sort(StringComparer.OrdinalIgnoreCase);
            Dictionary<string, object> payload = new Dictionary<string, object>();
            payload["root"] = _workspaceRoot;
            payload["files"] = files;
            payload["directories"] = directories;
            WriteJson(stream, 200, "OK", payload, false);
        }

        private void SetWorkspaceRoot(string directory)
        {
            string full = Path.GetFullPath(directory);
            Directory.CreateDirectory(full);
            _workspaceRoot = full;
            _workspacePrefix = full.TrimEnd(Path.DirectorySeparatorChar) + Path.DirectorySeparatorChar;
        }

        private void HandleWorkspaceOpen(NetworkStream stream, RequestData request)
        {
            Dictionary<string, object> body = DeserializeBody(request);
            string rawPath = GetString(body, "path").Trim().Trim('"', '\'');
            if (string.IsNullOrEmpty(rawPath))
            {
                WriteError(stream, 400, "Folder path is required");
                return;
            }
            string resolved = ResolveTerminalDirectory(rawPath, _workspaceRoot);
            if (!Directory.Exists(resolved))
            {
                WriteError(stream, 404, "Folder not found: " + resolved);
                return;
            }
            SetWorkspaceRoot(resolved);
            HandleWorkspaceList(stream);
        }

        private void HandleWorkspaceCreateProject(NetworkStream stream, RequestData request)
        {
            Dictionary<string, object> body = DeserializeBody(request);
            string rawName = GetString(body, "name").Trim();
            if (string.IsNullOrEmpty(rawName) || rawName.IndexOfAny(Path.GetInvalidFileNameChars()) >= 0)
            {
                WriteError(stream, 400, "Valid project name is required");
                return;
            }
            string parentRaw = GetString(body, "parentDir").Trim();
            string baseParent = string.IsNullOrEmpty(parentRaw)
                ? Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), "OfflineMesh")
                : ResolveTerminalDirectory(parentRaw, _workspaceRoot);

            string projectDir = Path.Combine(baseParent, rawName);
            try
            {
                SetWorkspaceRoot(projectDir);
                string template = GetString(body, "template").Trim().ToLowerInvariant();
                if (template == "python")
                {
                    File.WriteAllText(Path.Combine(projectDir, "main.py"), "def main():\n    print(\"Hello from " + rawName + "!\")\n\nif __name__ == \"__main__\":\n    main()\n", new UTF8Encoding(false));
                    File.WriteAllText(Path.Combine(projectDir, "requirements.txt"), "# Add Python dependencies here\n", new UTF8Encoding(false));
                }
                else if (template == "node" || template == "typescript")
                {
                    File.WriteAllText(Path.Combine(projectDir, "index.ts"), "export function greet(name: string): string {\n  return `Hello, ${name}!`;\n}\n\nconsole.log(greet('" + rawName + "'));\n", new UTF8Encoding(false));
                    File.WriteAllText(Path.Combine(projectDir, "package.json"), "{\n  \"name\": \"" + rawName.ToLowerInvariant().Replace(' ', '-') + "\",\n  \"version\": \"0.1.0\",\n  \"type\": \"module\"\n}\n", new UTF8Encoding(false));
                }
                else if (template == "web")
                {
                    File.WriteAllText(Path.Combine(projectDir, "index.html"), "<!doctype html>\n<html>\n  <body>\n    <h1>" + rawName + "</h1>\n    <script src=\"app.js\"></script>\n  </body>\n</html>\n", new UTF8Encoding(false));
                    File.WriteAllText(Path.Combine(projectDir, "app.js"), "console.log('" + rawName + " ready');\n", new UTF8Encoding(false));
                }
                else if (Directory.GetFiles(projectDir).Length == 0)
                {
                    File.WriteAllText(Path.Combine(projectDir, "README.md"), "# " + rawName + "\n\nCreated in OfflineMesh IDE.\n", new UTF8Encoding(false));
                }
            }
            catch (Exception ex)
            {
                WriteError(stream, 500, "Could not create project: " + ex.Message);
                return;
            }
            HandleWorkspaceList(stream);
        }

        private void HandleWorkspacePickFolder(NetworkStream stream)
        {
            string selected = null;
            Thread sta = new Thread(delegate()
            {
                try
                {
                    using (System.Windows.Forms.FolderBrowserDialog dialog = new System.Windows.Forms.FolderBrowserDialog())
                    {
                        dialog.Description = "Select a project folder to open in OfflineMesh";
                        dialog.SelectedPath = _workspaceRoot;
                        dialog.ShowNewFolderButton = true;
                        if (dialog.ShowDialog() == System.Windows.Forms.DialogResult.OK && !string.IsNullOrEmpty(dialog.SelectedPath))
                        {
                            selected = dialog.SelectedPath;
                        }
                    }
                }
                catch
                {
                    selected = null;
                }
            });
            sta.SetApartmentState(ApartmentState.STA);
            sta.Start();
            sta.Join();

            if (string.IsNullOrEmpty(selected))
            {
                Dictionary<string, object> cancelled = new Dictionary<string, object>();
                cancelled["cancelled"] = true;
                WriteJson(stream, 200, "OK", cancelled, false);
                return;
            }

            SetWorkspaceRoot(selected);
            HandleWorkspaceList(stream);
        }

        private void HandleWorkspaceWrite(NetworkStream stream, RequestData request, bool isCreate)
        {
            Dictionary<string, object> body = DeserializeBody(request);
            if (body == null)
            {
                WriteError(stream, 400, "Invalid JSON body");
                return;
            }
            string rawPath = GetString(body, "path");
            string content = GetString(body, "content");
            bool overwrite = GetBool(body, "overwrite", false);
            string full = ResolveWorkspaceRelative(rawPath);
            if (full == null)
            {
                WriteError(stream, 400, "Invalid workspace path: " + rawPath);
                return;
            }
            try
            {
                if (Directory.Exists(full))
                {
                    WriteError(stream, 400, "Path is a directory: " + rawPath);
                    return;
                }
                bool existed = File.Exists(full);
                if (isCreate && existed && !overwrite)
                {
                    string existing = string.Empty;
                    try { existing = File.ReadAllText(full, Encoding.UTF8); } catch { }
                    Dictionary<string, object> unchanged = new Dictionary<string, object>();
                    unchanged["path"] = ToRelativeWorkspacePath(full);
                    unchanged["existed"] = true;
                    unchanged["content"] = existing;
                    WriteJson(stream, 200, "OK", unchanged, false);
                    return;
                }
                string parent = Path.GetDirectoryName(full);
                if (!string.IsNullOrEmpty(parent)) Directory.CreateDirectory(parent);
                File.WriteAllText(full, content ?? string.Empty, new UTF8Encoding(false));
                Dictionary<string, object> payload = new Dictionary<string, object>();
                payload["path"] = ToRelativeWorkspacePath(full);
                payload["existed"] = existed;
                payload["size"] = Encoding.UTF8.GetByteCount(content ?? string.Empty);
                WriteJson(stream, 200, "OK", payload, false);
            }
            catch (Exception ex)
            {
                WriteError(stream, 500, "Could not write " + rawPath + ": " + ex.Message);
            }
        }

        private void HandleWorkspaceMkdir(NetworkStream stream, RequestData request)
        {
            Dictionary<string, object> body = DeserializeBody(request);
            if (body == null)
            {
                WriteError(stream, 400, "Invalid JSON body");
                return;
            }
            string rawPath = GetString(body, "path");
            string full = ResolveWorkspaceRelative(rawPath);
            if (full == null)
            {
                WriteError(stream, 400, "Invalid workspace path: " + rawPath);
                return;
            }
            try
            {
                if (File.Exists(full))
                {
                    WriteError(stream, 400, "A file already exists at: " + rawPath);
                    return;
                }
                Directory.CreateDirectory(full);
                Dictionary<string, object> payload = new Dictionary<string, object>();
                payload["path"] = ToRelativeWorkspacePath(full);
                payload["absolutePath"] = full;
                WriteJson(stream, 200, "OK", payload, false);
            }
            catch (Exception ex)
            {
                WriteError(stream, 500, "Could not create folder " + rawPath + ": " + ex.Message);
            }
        }

        private void HandleWorkspaceRename(NetworkStream stream, RequestData request)
        {
            Dictionary<string, object> body = DeserializeBody(request);
            if (body == null)
            {
                WriteError(stream, 400, "Invalid JSON body");
                return;
            }
            string oldRaw = GetString(body, "oldPath");
            string newRaw = GetString(body, "newPath");
            if (newRaw.Length == 0) newRaw = GetString(body, "path");
            string oldFull = ResolveWorkspaceRelative(oldRaw);
            string newFull = ResolveWorkspaceRelative(newRaw);
            if (oldFull == null || newFull == null)
            {
                WriteError(stream, 400, "Invalid workspace path");
                return;
            }
            try
            {
                bool isFile = File.Exists(oldFull);
                bool isDir = Directory.Exists(oldFull);
                if (!isFile && !isDir)
                {
                    WriteError(stream, 404, "Source not found: " + oldRaw);
                    return;
                }
                if (File.Exists(newFull) || Directory.Exists(newFull))
                {
                    WriteError(stream, 409, "A file or folder already exists at: " + newRaw);
                    return;
                }
                string parent = Path.GetDirectoryName(newFull);
                if (!string.IsNullOrEmpty(parent)) Directory.CreateDirectory(parent);
                if (isFile) File.Move(oldFull, newFull);
                else Directory.Move(oldFull, newFull);
                Dictionary<string, object> payload = new Dictionary<string, object>();
                payload["oldPath"] = ToRelativeWorkspacePath(oldFull);
                payload["path"] = ToRelativeWorkspacePath(newFull);
                payload["isDirectory"] = isDir;
                WriteJson(stream, 200, "OK", payload, false);
            }
            catch (Exception ex)
            {
                WriteError(stream, 500, "Could not rename " + oldRaw + ": " + ex.Message);
            }
        }

        private void HandleWorkspaceDelete(NetworkStream stream, RequestData request)
        {
            Dictionary<string, object> body = DeserializeBody(request);
            if (body == null)
            {
                WriteError(stream, 400, "Invalid JSON body");
                return;
            }
            string rawPath = GetString(body, "path");
            string full = ResolveWorkspaceRelative(rawPath);
            if (full == null)
            {
                WriteError(stream, 400, "Invalid workspace path: " + rawPath);
                return;
            }
            try
            {
                bool deleted = false;
                bool isDir = Directory.Exists(full);
                if (File.Exists(full))
                {
                    File.Delete(full);
                    deleted = true;
                }
                else if (isDir)
                {
                    Directory.Delete(full, true);
                    deleted = true;
                }
                Dictionary<string, object> payload = new Dictionary<string, object>();
                payload["path"] = ToRelativeWorkspacePath(full);
                payload["deleted"] = deleted;
                WriteJson(stream, 200, "OK", payload, false);
            }
            catch (Exception ex)
            {
                WriteError(stream, 500, "Could not delete " + rawPath + ": " + ex.Message);
            }
        }

        private static bool GetBool(Dictionary<string, object> map, string key, bool fallback)
        {
            object value;
            if (map != null && map.TryGetValue(key, out value) && value != null)
            {
                if (value is bool) return (bool)value;
                bool parsed;
                if (bool.TryParse(value.ToString(), out parsed)) return parsed;
            }
            return fallback;
        }

        // --- Toolchain discovery + compile/run helpers ---------------------

        private sealed class ToolchainSpec
        {
            public string Id;
            public string Label;
            public string Executable;
            public string VersionArgs;

            public ToolchainSpec(string id, string label, string executable, string versionArgs)
            {
                Id = id;
                Label = label;
                Executable = executable;
                VersionArgs = versionArgs;
            }
        }

        private static readonly object ToolchainLock = new object();
        private static List<Dictionary<string, object>> _toolchainCache;
        private static readonly ToolchainSpec[] ToolchainSpecs = new ToolchainSpec[]
        {
            new ToolchainSpec("python", "Python", "python", "--version"),
            new ToolchainSpec("node", "Node.js", "node", "--version"),
            new ToolchainSpec("gcc", "GCC (C)", "gcc", "--version"),
            new ToolchainSpec("g++", "G++ (C++)", "g++", "--version"),
            new ToolchainSpec("javac", "Java (javac)", "javac", "-version"),
            new ToolchainSpec("kotlinc", "Kotlin (kotlinc)", "kotlinc", "-version"),
            new ToolchainSpec("ruby", "Ruby", "ruby", "--version"),
            new ToolchainSpec("dart", "Dart / Flutter", "dart", "--version"),
            new ToolchainSpec("git", "Git", "git", "--version")
        };

        private void HandleToolchains(NetworkStream stream)
        {
            Dictionary<string, object> payload = new Dictionary<string, object>();
            payload["toolchains"] = GetToolchains();
            WriteJson(stream, 200, "OK", payload, false);
        }

        private List<Dictionary<string, object>> GetToolchains()
        {
            lock (ToolchainLock)
            {
                if (_toolchainCache != null) return _toolchainCache;
                List<Dictionary<string, object>> list = new List<Dictionary<string, object>>();
                foreach (ToolchainSpec spec in ToolchainSpecs)
                {
                    string resolved = FindOnPath(spec.Executable);
                    Dictionary<string, object> entry = new Dictionary<string, object>();
                    entry["id"] = spec.Id;
                    entry["label"] = spec.Label;
                    entry["installed"] = resolved != null;
                    entry["path"] = resolved ?? string.Empty;
                    entry["installHint"] = InstallHintFor(spec.Executable);
                    if (resolved != null)
                    {
                        entry["version"] = DetectVersion(resolved, spec.VersionArgs);
                    }
                    list.Add(entry);
                }
                _toolchainCache = list;
                return list;
            }
        }

        private static string DetectVersion(string resolvedPath, string versionArgs)
        {
            ExecResult result = RunResolvedTool(resolvedPath, versionArgs, Path.GetTempPath(), 10000);
            string combined = ((result.Stdout ?? string.Empty) + "\n" + (result.Stderr ?? string.Empty));
            string[] lines = combined.Split(new char[] { '\r', '\n' }, StringSplitOptions.RemoveEmptyEntries);
            foreach (string raw in lines)
            {
                string line = raw.Trim();
                if (line.Length == 0) continue;
                if (line.Length > 100) line = line.Substring(0, 100);
                return line;
            }
            return "installed";
        }

        internal static string FindOnPath(string executable)
        {
            if (string.IsNullOrEmpty(executable)) return null;
            if (Path.IsPathRooted(executable))
            {
                return File.Exists(executable) ? executable : null;
            }
            string pathEnv = Environment.GetEnvironmentVariable("PATH") ?? string.Empty;
            List<string> searchDirs = new List<string>();
            string localAppData = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
            string wingetLinks = Path.Combine(localAppData, "Microsoft", "WinGet", "Links");
            if (Directory.Exists(wingetLinks)) searchDirs.Add(wingetLinks);
            searchDirs.AddRange(pathEnv.Split(new char[] { Path.PathSeparator }, StringSplitOptions.RemoveEmptyEntries));
            // Common install locations that may not be visible to an already-running process.
            searchDirs.Add(Path.Combine(localAppData, "Programs"));
            searchDirs.Add(Path.Combine(localAppData, "Microsoft", "WindowsApps"));
            searchDirs.AddRange(GetExtraToolchainDirs());
            searchDirs.Add(@"C:\ProgramData\chocolatey\bin");
            searchDirs.Add(@"C:\msys64\mingw64\bin");
            searchDirs.Add(@"C:\mingw64\bin");
            searchDirs.Add(Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), "scoop", "shims"));

            bool hasExtension = executable.IndexOf('.') >= 0;
            string[] extensions = hasExtension
                ? new string[] { string.Empty }
                : new string[] { ".exe", ".cmd", ".bat", string.Empty };

            foreach (string rawDir in searchDirs)
            {
                string dir = rawDir.Trim().Trim('"');
                if (dir.Length == 0) continue;
                foreach (string ext in extensions)
                {
                    try
                    {
                        string candidate = Path.Combine(dir, executable + ext);
                        if (File.Exists(candidate)) return candidate;
                    }
                    catch
                    {
                        // Invalid PATH entry; skip it.
                    }
                }
            }
            return null;
        }

        private static readonly object ExtraDirsLock = new object();
        private static List<string> _extraToolchainDirs;

        /// <summary>
        /// Directories where winget/installers place compilers that are not yet
        /// visible in this already-running process's PATH (e.g. WinGet package
        /// folders for WinLibs, Ruby's C:\RubyXY\bin, Kotlin's compiler folder).
        /// </summary>
        private static List<string> GetExtraToolchainDirs()
        {
            lock (ExtraDirsLock)
            {
                if (_extraToolchainDirs != null) return _extraToolchainDirs;
                List<string> dirs = new List<string>();
                HashSet<string> seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
                Action<string> add = delegate(string dir)
                {
                    if (string.IsNullOrEmpty(dir)) return;
                    try
                    {
                        if (Directory.Exists(dir) && seen.Add(dir)) dirs.Add(dir);
                    }
                    catch { }
                };

                string localAppData = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
                add(Path.Combine(localAppData, "Microsoft", "WinGet", "Links"));
                add(Path.Combine(localAppData, "Microsoft", "WindowsApps"));
                add(Path.Combine(localAppData, "Programs", "kotlin", "kotlinc", "bin"));
                add(Path.Combine(localAppData, "Programs", "kotlin", "bin"));

                string packagesRoot = Path.Combine(localAppData, "Microsoft", "WinGet", "Packages");
                try
                {
                    if (Directory.Exists(packagesRoot))
                    {
                        foreach (string pkg in Directory.GetDirectories(packagesRoot))
                        {
                            string[] candidates = new string[]
                            {
                                Path.Combine(pkg, "bin"),
                                Path.Combine(pkg, "mingw64", "bin"),
                                Path.Combine(pkg, "mingw32", "bin"),
                                Path.Combine(pkg, "ucrt64", "bin"),
                                Path.Combine(pkg, "clang64", "bin"),
                            };
                            foreach (string candidate in candidates) add(candidate);
                            // Some packages nest their payload one more folder deep.
                            try
                            {
                                foreach (string sub in Directory.GetDirectories(pkg))
                                {
                                    add(Path.Combine(sub, "bin"));
                                    add(Path.Combine(sub, "mingw64", "bin"));
                                }
                            }
                            catch { }
                        }
                    }
                }
                catch { }

                try
                {
                    foreach (string rubyDir in Directory.GetDirectories(@"C:\", "Ruby*"))
                    {
                        add(Path.Combine(rubyDir, "bin"));
                    }
                }
                catch { }

                try
                {
                    string programFiles = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles);
                    if (!string.IsNullOrEmpty(programFiles) && Directory.Exists(programFiles))
                    {
                        foreach (string dir in Directory.GetDirectories(programFiles, "*WinLibs*"))
                        {
                            add(Path.Combine(dir, "mingw64", "bin"));
                            add(Path.Combine(dir, "mingw32", "bin"));
                        }
                        foreach (string dir in Directory.GetDirectories(programFiles, "Kotlin*"))
                        {
                            add(Path.Combine(dir, "bin"));
                            add(Path.Combine(dir, "kotlinc", "bin"));
                        }
                    }
                }
                catch { }

                _extraToolchainDirs = dirs;
                return dirs;
            }
        }

        private static string BuildAugmentedPath()
        {
            string current = Environment.GetEnvironmentVariable("PATH") ?? string.Empty;
            List<string> extras = GetExtraToolchainDirs();
            if (extras.Count == 0) return current;
            return current + Path.PathSeparator + string.Join(Path.PathSeparator.ToString(), extras.ToArray());
        }

        private static void ApplyAugmentedPath(ProcessStartInfo info)
        {
            try
            {
                info.EnvironmentVariables["PATH"] = BuildAugmentedPath();
            }
            catch
            {
                // Environment mutation is best-effort; the inherited PATH remains.
            }
        }

        private static string InstallHintFor(string executable)
        {
            string key = (executable ?? string.Empty).ToLowerInvariant();
            if (key.EndsWith(".exe") || key.EndsWith(".cmd") || key.EndsWith(".bat"))
            {
                key = key.Substring(0, key.Length - 4);
            }
            switch (key)
            {
                case "python": return "winget install --id Python.Python.3.12 -e";
                case "node": return "winget install --id OpenJS.NodeJS.LTS -e";
                case "gcc":
                case "g++": return "winget install --id BrechtSanders.WinLibs.MCF.UCRT -e";
                case "javac":
                case "java": return "winget install --id EclipseAdoptium.Temurin.25.JDK -e";
                case "kotlinc": return "Download from https://kotlinlang.org/docs/command-line.html (or: scoop install kotlin)";
                case "ruby": return "winget install --id RubyInstallerTeam.Ruby.3.4 -e";
                case "dart": return "Install Flutter SDK (includes Dart): https://docs.flutter.dev/get-started/install/windows";
                case "tsx": return "npm install -g tsx";
                case "git": return "winget install --id Git.Git -e";
                default: return "Install '" + key + "' and make sure it is on PATH";
            }
        }

        private static ExecResult MissingTool(string executable, string hint)
        {
            ExecResult result = new ExecResult();
            result.ExitCode = 127;
            result.Stderr =
                "Toolchain missing: '" + executable + "' was not found in PATH.\n" +
                "Install it with: " + hint + "\n" +
                "After installing, run `toolchains` in the terminal to verify.";
            return result;
        }

        private static ExecResult RunResolvedTool(string executable, string arguments, string workingDirectory, int timeoutMs)
        {
            if (string.IsNullOrEmpty(executable))
            {
                return MissingTool("(unknown)", "Check your installation");
            }
            string resolved = Path.IsPathRooted(executable) ? (File.Exists(executable) ? executable : null) : FindOnPath(executable);
            if (resolved == null)
            {
                return MissingTool(executable, InstallHintFor(executable));
            }
            string lower = resolved.ToLowerInvariant();
            if (lower.EndsWith(".cmd") || lower.EndsWith(".bat"))
            {
                string commandLine = QuoteArgument(resolved) + (arguments.Length > 0 ? " " + arguments : string.Empty);
                return RunProcess("cmd.exe", "/d /s /c \"" + commandLine + "\"", workingDirectory, timeoutMs);
            }
            return RunProcess(resolved, arguments, workingDirectory, timeoutMs);
        }

        private static ExecResult CompileThenRun(
            string compiler,
            string compileArguments,
            string workingDirectory,
            int compileTimeoutMs,
            string runExecutable,
            string runArguments,
            string runWorkingDirectory,
            int runTimeoutMs,
            string cleanupDir,
            string cleanupFile)
        {
            ExecResult compile = RunResolvedTool(compiler, compileArguments, workingDirectory, compileTimeoutMs);
            try
            {
                if (compile.ExitCode != 0)
                {
                    ExecResult failed = new ExecResult();
                    failed.ExitCode = compile.ExitCode;
                    failed.Stdout = compile.Stdout;
                    failed.Stderr = string.IsNullOrEmpty(compile.Stderr) ? compile.Stdout : compile.Stderr;
                    return failed;
                }
                ExecResult run = RunResolvedTool(runExecutable, runArguments, runWorkingDirectory, runTimeoutMs);
                ExecResult combined = new ExecResult();
                combined.ExitCode = run.ExitCode;
                combined.Stdout = run.Stdout;
                string warnings = (compile.Stdout + compile.Stderr).Trim();
                combined.Stderr = warnings.Length > 0 ? warnings + "\n" + run.Stderr : run.Stderr;
                return combined;
            }
            finally
            {
                if (cleanupFile != null)
                {
                    try { if (File.Exists(cleanupFile)) File.Delete(cleanupFile); } catch { }
                }
                if (cleanupDir != null)
                {
                    try { if (Directory.Exists(cleanupDir)) Directory.Delete(cleanupDir, true); } catch { }
                }
            }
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
            if (!normalized.StartsWith(_workspacePrefix, StringComparison.OrdinalIgnoreCase)) return normalized;
            return normalized.Substring(_workspacePrefix.Length).Replace('\\', '/');
        }

        /// <summary>
        /// Resolves a terminal working directory. Accepts absolute paths, drive
        /// roots, paths relative to <paramref name="baseDirectory"/>, and `~`
        /// for the user's home directory.
        /// </summary>
        private static string ResolveTerminalDirectory(string raw, string baseDirectory)
        {
            string value = (raw ?? string.Empty).Trim().Trim('"', '\'');
            if (value.Length == 0) value = "~";
            string home = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
            if (value == "~")
            {
                return home;
            }
            if (value.StartsWith("~/", StringComparison.Ordinal) || value.StartsWith("~\\", StringComparison.Ordinal))
            {
                value = Path.Combine(home, value.Substring(2));
            }
            string baseDir = string.IsNullOrEmpty(baseDirectory) ? Environment.CurrentDirectory : baseDirectory;
            return Path.GetFullPath(Path.IsPathRooted(value) ? value : Path.Combine(baseDir, value));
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
            ApplyAugmentedPath(info);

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

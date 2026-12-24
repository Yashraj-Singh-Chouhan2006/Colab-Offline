using System;
using System.Collections;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Net;
using System.Net.NetworkInformation;
using System.Net.Sockets;
using System.Security.Cryptography;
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
        // Pinned cloudflared release for the internet tunnel. The SHA-256 is
        // verified before execution (supply-chain guard; update both together).
        private const string CloudflaredVersion = "2026.12.2";
        private const string CloudflaredWindowsAmd64Sha256 =
            "6957105acaf646bd45a85f651057bde93738a7124dc41d6324f8abfe530a7264";

        private readonly TcpListener _listener;
        private readonly Thread _acceptThread;
        private readonly JavaScriptSerializer _json = new JavaScriptSerializer();
        private string _workspaceRoot;
        private string _workspacePrefix;
        private volatile bool _running;
        private readonly int _port;
        private readonly string _wwwDir;
        private string _wwwPrefix;
        private readonly string _instanceId;
        private readonly string _apiToken;
        private readonly int _actualPort;

        /// <summary>Actual TCP port this server bound to (0 asks Windows for a free port).</summary>
        public int Port
        {
            get { return _actualPort; }
        }

        private readonly object _tunnelLock = new object();
        private string _tunnelState = "idle";
        private string _tunnelMessage = "";
        private string _tunnelUrl = "";
        private string _tunnelVerifyingUrl = "";
        private bool _tunnelStopping;
        private Process _tunnelProcess;

        private sealed class CollabInvite
        {
            public string Code;
            public string OfferSdp;
            public string AnswerSdp;
            public DateTime ExpiresAt;
        }

        private sealed class RelayPeer
        {
            public NetworkStream Stream;
            public readonly object SendLock = new object();
        }

        private readonly Dictionary<string, CollabInvite> _collabInvites =
            new Dictionary<string, CollabInvite>();
        private readonly object _collabLock = new object();
        private readonly Dictionary<string, List<DateTime>> _inviteRateBuckets =
            new Dictionary<string, List<DateTime>>();
        private readonly object _inviteRateLock = new object();
        private readonly Dictionary<string, List<RelayPeer>> _relayRooms =
            new Dictionary<string, List<RelayPeer>>();
        private readonly object _relayLock = new object();

        private sealed class HttpRelayMessage
        {
            public long Seq;
            public string ClientId;
            public string Data;
        }

        private sealed class HttpRelayRoom
        {
            public readonly List<HttpRelayMessage> Messages = new List<HttpRelayMessage>();
            public long NextSeq;
            public DateTime UpdatedAt = DateTime.UtcNow;
        }

        private readonly Dictionary<string, HttpRelayRoom> _httpRelayRooms =
            new Dictionary<string, HttpRelayRoom>();
        private readonly object _httpRelayLock = new object();

        public static LocalApiServer TryStart(int port)
        {
            return TryStart(port, null);
        }

        public static LocalApiServer TryStart(int port, string wwwDir)
        {
            try
            {
                return new LocalApiServer(port, wwwDir);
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

        private LocalApiServer(int port, string wwwDir)
        {
            _wwwDir = string.IsNullOrEmpty(wwwDir)
                ? Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "www")
                : Path.GetFullPath(wwwDir);
            _wwwPrefix = _wwwDir.TrimEnd(Path.DirectorySeparatorChar) + Path.DirectorySeparatorChar;
            string defaultRoot = Path.GetFullPath(Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), "OfflineMesh"));
            _workspaceRoot = LoadPersistedWorkspaceRoot(defaultRoot);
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

            // Per-instance identity + API token so the frontend can verify it
            // is talking to the real OfflineMesh desktop backend (not another
            // process that happens to own port 4000) and so sensitive endpoints
            // are not open to any website via CORS.
            _instanceId = Guid.NewGuid().ToString("N");
            using (var rng = RandomNumberGenerator.Create())
            {
                var tokenBytes = new byte[24];
                rng.GetBytes(tokenBytes);
                _apiToken = Convert.ToBase64String(tokenBytes);
            }

            // Listen on all interfaces so a friend on the same Wi-Fi/LAN can
            // reach the collaboration signaling + relay endpoints. Sensitive
            // terminal/workspace endpoints still require a loopback caller.
            _listener = new TcpListener(IPAddress.Any, port);
            _listener.Start();
            _actualPort = ((IPEndPoint)_listener.LocalEndpoint).Port;
            _port = _actualPort;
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
            public string RawTarget;
            public Dictionary<string, string> Headers = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            public byte[] Body = new byte[0];
        }

        private static bool IsLoopbackAddress(IPAddress address)
        {
            if (address == null) return false;
            if (IPAddress.IsLoopback(address)) return true;
            if (address.IsIPv4MappedToIPv6)
            {
                return IPAddress.IsLoopback(address.MapToIPv4());
            }
            return false;
        }

        /// <summary>
        /// Only the bundled WebView2 app (https://offlinemesh.local) and local
        /// dev servers may read the API token / workspace path from /health.
        /// Same-origin/non-browser callers (no Origin header) are trusted.
        /// </summary>
        private static bool IsTrustedTokenOrigin(RequestData request)
        {
            string origin;
            if (!request.Headers.TryGetValue("Origin", out origin) || string.IsNullOrEmpty(origin))
            {
                return true;
            }
            string normalized = origin.Trim().TrimEnd('/').ToLowerInvariant();
            if (normalized == "https://offlinemesh.local" || normalized == "http://offlinemesh.local")
            {
                return true;
            }
            if (normalized.StartsWith("https://offlinemesh.local:", StringComparison.Ordinal))
            {
                return true;
            }
            if (normalized.StartsWith("http://localhost:", StringComparison.Ordinal) ||
                normalized.Equals("http://localhost", StringComparison.Ordinal) ||
                normalized.StartsWith("https://localhost:", StringComparison.Ordinal) ||
                normalized.Equals("https://localhost", StringComparison.Ordinal) ||
                normalized.StartsWith("http://127.0.0.1:", StringComparison.Ordinal) ||
                normalized.Equals("http://127.0.0.1", StringComparison.Ordinal) ||
                normalized.StartsWith("https://127.0.0.1:", StringComparison.Ordinal) ||
                normalized.Equals("https://127.0.0.1", StringComparison.Ordinal))
            {
                return true;
            }
            return false;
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

                    bool isLoopback = false;
                    string clientIp = "unknown";
                    try
                    {
                        IPEndPoint remote = client.Client.RemoteEndPoint as IPEndPoint;
                        isLoopback = remote != null && IsLoopbackAddress(remote.Address);
                        if (remote != null) clientIp = remote.Address.ToString();
                    }
                    catch
                    {
                        isLoopback = false;
                    }

                    if (request.Method.Equals("OPTIONS", StringComparison.OrdinalIgnoreCase))
                    {
                        WriteJson(stream, 204, "No Content", null, true);
                        return;
                    }

                    string path = request.Path;

                    // HTTP long-poll relay inbox (works through tunnels/proxies even
                    // when WebSockets or local DNS are restricted).
                    if (path.StartsWith("/api/v1/collab/relay-http/", StringComparison.OrdinalIgnoreCase))
                    {
                        HandleHttpRelay(stream, request, path);
                        return;
                    }

                    // WebSocket relay upgrade for cross-device PeerMesh fallback.
                    string upgradeHeader;
                    if (request.Headers.TryGetValue("Upgrade", out upgradeHeader) &&
                        upgradeHeader.Equals("websocket", StringComparison.OrdinalIgnoreCase) &&
                        path.StartsWith("/api/v1/collab/relay/", StringComparison.OrdinalIgnoreCase))
                    {
                        string roomCode = path.Substring("/api/v1/collab/relay/".Length).Trim('/').ToUpperInvariant();
                        if (Regex.IsMatch(roomCode, "^[A-Z0-9]{6}$"))
                        {
                            HandleRelaySocket(client, stream, request, roomCode);
                            return;
                        }
                    }

                    // Collaboration guests (browser invite link) may reach the
                    // terminal endpoints, authenticated by an active invite code.
                    if (!isLoopback && path.StartsWith("/api/v1/terminal", StringComparison.OrdinalIgnoreCase))
                    {
                        if (!IsAuthorizedGuestTerminal(request, false))
                        {
                            WriteError(stream, 403, "This endpoint requires a valid collaboration invite code");
                            return;
                        }
                    }
                    // Expose only collaboration + guest terminal endpoints to non-loopback LAN peers.
                    if (!isLoopback &&
                        (path.StartsWith("/api/v1/workspace", StringComparison.OrdinalIgnoreCase) ||
                         path.StartsWith("/api/v1/git", StringComparison.OrdinalIgnoreCase) ||
                         path.StartsWith("/api/v1/tunnel", StringComparison.OrdinalIgnoreCase) ||
                         path.StartsWith("/api/v1/collab/proxy", StringComparison.OrdinalIgnoreCase)))
                    {
                        WriteError(stream, 403, "This endpoint is only available on localhost");
                        return;
                    }
                    if (request.Method.Equals("GET", StringComparison.OrdinalIgnoreCase) &&
                        (path == "/health" || path == "/api/health"))
                    {
                        bool trustedOrigin = IsTrustedTokenOrigin(request);
                        Dictionary<string, object> health = new Dictionary<string, object>();
                        health["status"] = "ok";
                        health["mode"] = "desktop";
                        health["instanceId"] = _instanceId;
                        // Only disclose the API token and workspace path to
                        // trusted origins (the WebView2 app or local dev UI).
                        // A random website cannot read the token via CORS.
                        if (trustedOrigin)
                        {
                            health["apiToken"] = _apiToken;
                            if (isLoopback) health["workspace"] = _workspaceRoot;
                        }
                        WriteJson(stream, 200, "OK", health, false);
                        return;
                    }

                    if (request.Method.Equals("GET", StringComparison.OrdinalIgnoreCase) &&
                        path == "/api/v1/network/info")
                    {
                        HandleNetworkInfo(stream);
                        return;
                    }

                    if (path.StartsWith("/api/v1/collab/invites", StringComparison.OrdinalIgnoreCase))
                    {
                        if (!AllowInviteRequest(clientIp, !request.Method.Equals("GET", StringComparison.OrdinalIgnoreCase)))
                        {
                            WriteError(stream, 429, "Too many collaboration requests. Try again shortly.");
                            return;
                        }
                        HandleCollabInvites(stream, request);
                        return;
                    }

                    if (path.StartsWith("/api/v1/collab/proxy", StringComparison.OrdinalIgnoreCase))
                    {
                        if (!CheckApiToken(stream, request)) return;
                        HandleCollabProxy(stream, request);
                        return;
                    }

                    if (path.StartsWith("/api/v1/git/", StringComparison.OrdinalIgnoreCase))
                    {
                        if (!CheckApiToken(stream, request)) return;
                        HandleGit(stream, request);
                        return;
                    }

                    if (path.StartsWith("/api/v1/tunnel/", StringComparison.OrdinalIgnoreCase))
                    {
                        // Tunnel status is read-only; start/stop require the API token.
                        string action = path.Substring("/api/v1/tunnel/".Length).Trim('/').ToLowerInvariant();
                        if ((action == "start" || action == "stop") && request.Method.Equals("POST", StringComparison.OrdinalIgnoreCase))
                        {
                            if (!CheckApiToken(stream, request)) return;
                        }
                        HandleTunnel(stream, request, path);
                        return;
                    }

                    if (request.Method.Equals("GET", StringComparison.OrdinalIgnoreCase) &&
                        path == "/api/v1/terminal/toolchains")
                    {
                        HandleToolchains(stream);
                        return;
                    }

                    if (request.Method.Equals("POST", StringComparison.OrdinalIgnoreCase) &&
                        path == "/api/v1/ai/complete")
                    {
                        HandleAiComplete(stream, request);
                        return;
                    }

                    if (request.Method.Equals("POST", StringComparison.OrdinalIgnoreCase) &&
                        path == "/api/v1/terminal/run-file")
                    {
                        if (!HasValidApiToken(request) && !IsAuthorizedGuestTerminal(request, isLoopback))
                        {
                            WriteError(stream, 401, "Missing or invalid OfflineMesh API token or guest invite.");
                            return;
                        }
                        HandleRunFile(stream, request);
                        return;
                    }

                    if (request.Method.Equals("POST", StringComparison.OrdinalIgnoreCase) &&
                        path == "/api/v1/terminal/exec")
                    {
                        if (!HasValidApiToken(request) && !IsAuthorizedGuestTerminal(request, isLoopback))
                        {
                            WriteError(stream, 401, "Missing or invalid OfflineMesh API token or guest invite.");
                            return;
                        }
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
                        if (!CheckApiToken(stream, request)) return;
                        HandleWorkspaceWrite(stream, request, path == "/api/v1/workspace/file/create");
                        return;
                    }

                    if (request.Method.Equals("POST", StringComparison.OrdinalIgnoreCase) &&
                        path == "/api/v1/workspace/folder/create")
                    {
                        if (!CheckApiToken(stream, request)) return;
                        HandleWorkspaceMkdir(stream, request);
                        return;
                    }

                    if (request.Method.Equals("POST", StringComparison.OrdinalIgnoreCase) &&
                        path == "/api/v1/workspace/file/rename")
                    {
                        if (!CheckApiToken(stream, request)) return;
                        HandleWorkspaceRename(stream, request);
                        return;
                    }

                    if (request.Method.Equals("POST", StringComparison.OrdinalIgnoreCase) &&
                        path == "/api/v1/workspace/file/delete")
                    {
                        if (!CheckApiToken(stream, request)) return;
                        HandleWorkspaceDelete(stream, request);
                        return;
                    }

                    if (request.Method.Equals("POST", StringComparison.OrdinalIgnoreCase) &&
                        path == "/api/v1/workspace/open")
                    {
                        if (!CheckApiToken(stream, request)) return;
                        HandleWorkspaceOpen(stream, request);
                        return;
                    }

                    if (request.Method.Equals("POST", StringComparison.OrdinalIgnoreCase) &&
                        path == "/api/v1/workspace/project/create")
                    {
                        if (!CheckApiToken(stream, request)) return;
                        HandleWorkspaceCreateProject(stream, request);
                        return;
                    }

                    if (request.Method.Equals("POST", StringComparison.OrdinalIgnoreCase) &&
                        path == "/api/v1/workspace/pick-folder")
                    {
                        if (!CheckApiToken(stream, request)) return;
                        HandleWorkspacePickFolder(stream);
                        return;
                    }

                    if (request.Method.Equals("POST", StringComparison.OrdinalIgnoreCase) &&
                        path == "/api/v1/workspace/pick-new-file")
                    {
                        if (!CheckApiToken(stream, request)) return;
                        HandleWorkspacePickNewFile(stream, request);
                        return;
                    }

                    if (request.Method.Equals("POST", StringComparison.OrdinalIgnoreCase) &&
                        path == "/api/v1/workspace/pick-new-folder")
                    {
                        if (!CheckApiToken(stream, request)) return;
                        HandleWorkspacePickNewFolder(stream, request);
                        return;
                    }

                    // Serve the bundled web IDE to LAN / tunnel guests who open an
                    // invite link like https://<tunnel-host>/?join=CODE in a browser.
                    if (!path.StartsWith("/api/", StringComparison.OrdinalIgnoreCase) &&
                        !path.Equals("/health", StringComparison.OrdinalIgnoreCase) &&
                        (request.Method.Equals("GET", StringComparison.OrdinalIgnoreCase) ||
                         request.Method.Equals("HEAD", StringComparison.OrdinalIgnoreCase)))
                    {
                        if (HandleStaticFile(stream, path, request.Method.Equals("HEAD", StringComparison.OrdinalIgnoreCase)))
                        {
                            return;
                        }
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

        private bool HandleStaticFile(NetworkStream stream, string requestPath, bool headOnly)
        {
            try
            {
                string relative = Uri.UnescapeDataString(requestPath ?? "/").Replace('/', Path.DirectorySeparatorChar);
                relative = relative.TrimStart(Path.DirectorySeparatorChar);
                if (relative.Length == 0) relative = "index.html";
                if (relative.Contains("..")) return false;
                string fullPath = Path.GetFullPath(Path.Combine(_wwwDir, relative));
                if (!fullPath.StartsWith(_wwwPrefix, StringComparison.OrdinalIgnoreCase) &&
                    !fullPath.Equals(_wwwDir, StringComparison.OrdinalIgnoreCase))
                {
                    return false;
                }
                if (!File.Exists(fullPath))
                {
                    // Fall back to the SPA entry for extension-less paths.
                    if (Path.GetExtension(relative).Length > 0) return false;
                    fullPath = Path.Combine(_wwwDir, "index.html");
                    if (!File.Exists(fullPath)) return false;
                }
                byte[] body = File.ReadAllBytes(fullPath);
                string extension = Path.GetExtension(fullPath).ToLowerInvariant();
                string contentType = "application/octet-stream";
                if (extension == ".html") contentType = "text/html; charset=utf-8";
                else if (extension == ".js" || extension == ".mjs") contentType = "text/javascript; charset=utf-8";
                else if (extension == ".css") contentType = "text/css; charset=utf-8";
                else if (extension == ".json" || extension == ".map") contentType = "application/json; charset=utf-8";
                else if (extension == ".svg") contentType = "image/svg+xml";
                else if (extension == ".png") contentType = "image/png";
                else if (extension == ".ico") contentType = "image/x-icon";
                else if (extension == ".woff2") contentType = "font/woff2";
                else if (extension == ".txt") contentType = "text/plain; charset=utf-8";

                StringBuilder header = new StringBuilder();
                header.Append("HTTP/1.1 200 OK\r\n");
                header.Append("Content-Type: ").Append(contentType).Append("\r\n");
                header.Append("Content-Length: ").Append(body.Length.ToString(CultureInfo.InvariantCulture)).Append("\r\n");
                header.Append("Access-Control-Allow-Origin: *\r\n");
                header.Append("Cache-Control: no-cache\r\n");
                header.Append("Connection: close\r\n\r\n");
                byte[] headerBytes = Encoding.ASCII.GetBytes(header.ToString());
                stream.Write(headerBytes, 0, headerBytes.Length);
                if (!headOnly && body.Length > 0) stream.Write(body, 0, body.Length);
                stream.Flush();
                return true;
            }
            catch
            {
                return false;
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
            request.RawTarget = target;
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
            header.Append("Access-Control-Allow-Methods: GET, POST, DELETE, OPTIONS\r\n");
            header.Append("Access-Control-Allow-Headers: Content-Type, X-OfflineMesh-Token, X-OfflineMesh-Invite\r\n");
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

        private void HandleAiComplete(NetworkStream stream, RequestData request)
        {
            Dictionary<string, object> body = DeserializeBody(request);
            if (body == null)
            {
                WriteError(stream, 400, "Invalid JSON body");
                return;
            }
            string prefix = GetString(body, "prefix");
            if (prefix.Length > 2000) prefix = prefix.Substring(prefix.Length - 2000);
            string suffix = GetString(body, "suffix");
            if (suffix.Length > 500) suffix = suffix.Substring(0, 500);
            if (prefix.Trim().Length == 0)
            {
                Dictionary<string, object> empty = new Dictionary<string, object>();
                empty["suggestion"] = "";
                WriteJson(stream, 200, "OK", empty, false);
                return;
            }

            string baseUrl = GetString(body, "baseUrl").Trim().TrimEnd('/');
            string apiKey = GetString(body, "apiKey").Trim();
            string model = GetString(body, "model").Trim();
            if (baseUrl.Length > 0 && model.Length > 0)
            {
                Uri parsed;
                if (!Uri.TryCreate(baseUrl, UriKind.Absolute, out parsed) ||
                    (parsed.Scheme != Uri.UriSchemeHttps &&
                     !(parsed.Scheme == Uri.UriSchemeHttp && (parsed.Host == "localhost" || parsed.Host == "127.0.0.1"))))
                {
                    WriteError(stream, 403, "Provider base URL is not allowed");
                    return;
                }
                string host = parsed.Host.ToLowerInvariant();
                if (host != "api.groq.com" && host != "api.tokenrouter.io" &&
                    host != "openrouter.ai" && host != "api.openai.com" &&
                    host != "localhost" && host != "127.0.0.1")
                {
                    WriteError(stream, 403, "Provider base URL is not allowed");
                    return;
                }
            }
            else
            {
                apiKey = GetString(body, "groqApiKey").Trim();
                if (apiKey.Length == 0) apiKey = Environment.GetEnvironmentVariable("GROQ_API_KEY") ?? string.Empty;
                if (apiKey.Length == 0)
                {
                    WriteError(stream, 503, "GROQ_API_KEY is not configured");
                    return;
                }
                baseUrl = "https://api.groq.com/openai/v1";
                model = GetString(body, "groqModel").Trim();
                if (model.Length == 0) model = Environment.GetEnvironmentVariable("GROQ_MODEL") ?? string.Empty;
                if (model.Length == 0) model = "openai/gpt-oss-20b";
            }

            string filePath = GetString(body, "filePath");
            if (filePath.Length == 0) filePath = "untitled";
            string languageId = GetString(body, "languageId");
            if (languageId.Length == 0) languageId = "plaintext";

            try
            {
                JavaScriptSerializer serializer = new JavaScriptSerializer();
                serializer.MaxJsonLength = int.MaxValue;
                Dictionary<string, object> systemMessage = new Dictionary<string, object>();
                systemMessage["role"] = "system";
                systemMessage["content"] = "You are an inline code completion engine. Output ONLY the exact code continuation that belongs immediately at the cursor between PREFIX and SUFFIX. Do not repeat PREFIX, do not add markdown fences, and do not explain.";
                Dictionary<string, object> userMessage = new Dictionary<string, object>();
                userMessage["role"] = "user";
                userMessage["content"] = "File: " + filePath + " (" + languageId + ")\n<PREFIX>\n" + prefix + "\n</PREFIX>\n<SUFFIX>\n" + suffix + "\n</SUFFIX>";
                List<object> messages = new List<object>();
                messages.Add(systemMessage);
                messages.Add(userMessage);
                Dictionary<string, object> payload = new Dictionary<string, object>();
                payload["model"] = model;
                payload["temperature"] = 0.1;
                payload["max_tokens"] = 160;
                payload["stream"] = false;
                payload["messages"] = messages;
                string payloadJson = serializer.Serialize(payload);

                HttpWebRequest webRequest = (HttpWebRequest)WebRequest.Create(baseUrl + "/chat/completions");
                webRequest.Method = "POST";
                webRequest.Timeout = 8000;
                webRequest.ReadWriteTimeout = 8000;
                webRequest.ContentType = "application/json";
                if (apiKey.Length > 0)
                {
                    webRequest.Headers["Authorization"] = "Bearer " + apiKey;
                }
                byte[] requestBytes = Encoding.UTF8.GetBytes(payloadJson);
                using (Stream upload = webRequest.GetRequestStream())
                {
                    upload.Write(requestBytes, 0, requestBytes.Length);
                }
                HttpWebResponse webResponse = null;
                try
                {
                    webResponse = (HttpWebResponse)webRequest.GetResponse();
                }
                catch (WebException ex)
                {
                    webResponse = ex.Response as HttpWebResponse;
                    if (webResponse == null)
                    {
                        WriteError(stream, 502, "AI provider request failed: " + ex.Message);
                        return;
                    }
                }
                using (webResponse)
                {
                    string responseText = string.Empty;
                    using (Stream responseStream = webResponse.GetResponseStream())
                    {
                        if (responseStream != null)
                        {
                            using (StreamReader reader = new StreamReader(responseStream, Encoding.UTF8))
                            {
                                responseText = reader.ReadToEnd();
                            }
                        }
                    }
                    if ((int)webResponse.StatusCode < 200 || (int)webResponse.StatusCode >= 300)
                    {
                        WriteError(stream, 502, "AI provider returned HTTP " + ((int)webResponse.StatusCode).ToString(CultureInfo.InvariantCulture));
                        return;
                    }
                    string suggestion = string.Empty;
                    try
                    {
                        Dictionary<string, object> parsedResponse = serializer.Deserialize<Dictionary<string, object>>(responseText);
                        object choicesObj;
                        if (parsedResponse != null && parsedResponse.TryGetValue("choices", out choicesObj))
                        {
                            object[] choices = choicesObj as object[];
                            if (choices != null && choices.Length > 0)
                            {
                                Dictionary<string, object> first = choices[0] as Dictionary<string, object>;
                                object messageObj;
                                if (first != null && first.TryGetValue("message", out messageObj))
                                {
                                    Dictionary<string, object> message = messageObj as Dictionary<string, object>;
                                    object contentObj;
                                    if (message != null && message.TryGetValue("content", out contentObj) && contentObj != null)
                                    {
                                        suggestion = contentObj.ToString();
                                    }
                                }
                            }
                        }
                    }
                    catch
                    {
                        // Malformed provider response is treated as an empty suggestion.
                    }
                    suggestion = Regex.Replace(suggestion, "^```[a-zA-Z]*\\n?", "");
                    suggestion = Regex.Replace(suggestion, "```$", "");
                    Dictionary<string, object> result = new Dictionary<string, object>();
                    result["suggestion"] = suggestion;
                    WriteJson(stream, 200, "OK", result, false);
                }
            }
            catch (Exception ex)
            {
                WriteError(stream, 502, "AI completion failed: " + ex.Message);
            }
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

            // Prefer running the real workspace file (so relative imports, local
            // modules, assets and node_modules resolve). Fall back to the sandbox
            // when the file only exists in the in-browser CRDT workspace, or when
            // the desktop disk workspace is not connected.
            string runDir = sandboxDir;
            string workspaceTarget = ResolveWorkspaceRelative(filePath);
            if (workspaceTarget != null && File.Exists(workspaceTarget))
            {
                targetFile = workspaceTarget;
                runDir = _workspaceRoot;
                try
                {
                    File.WriteAllText(targetFile, content ?? string.Empty, new UTF8Encoding(false));
                }
                catch
                {
                    // Keep the existing disk content when the write fails.
                }
            }
            else
            {
                Directory.CreateDirectory(Path.GetDirectoryName(targetFile));
                File.WriteAllText(targetFile, content ?? string.Empty, new UTF8Encoding(false));
            }

            string ext = Path.GetExtension(filePath).ToLowerInvariant();
            string runId = Guid.NewGuid().ToString("N").Substring(0, 8);
            string extraCleanup = null;
            ExecResult result;

            try
            {
                if (ext == ".py")
                {
                    string venvPython = Path.Combine(_workspaceRoot, ".venv", "Scripts", "python.exe");
                    string python = File.Exists(venvPython) ? venvPython : "python";
                    result = RunResolvedTool(python, QuoteArgument(targetFile), runDir, 60000);
                }
                else if (ext == ".js" || ext == ".mjs" || ext == ".cjs")
                {
                    result = RunResolvedTool("node", QuoteArgument(targetFile), runDir, 30000);
                }
                else if (ext == ".ts" || ext == ".tsx" || ext == ".jsx" || ext == ".mts" || ext == ".cts")
                {
                    string esbuild = FindEsbuild();
                    if (esbuild != null)
                    {
                        string outFile = Path.Combine(sandboxDir, "run-" + runId + ".cjs");
                        extraCleanup = outFile;
                        bool needsJsx = ext == ".tsx" || ext == ".jsx";
                        string baseArgs =
                            QuoteArgument(targetFile) +
                            " --bundle --platform=node --format=cjs --target=node20" +
                            " --outfile=" + QuoteArgument(outFile) +
                            " --log-level=warning";
                        ExecResult build = RunResolvedTool(
                            esbuild,
                            baseArgs + (needsJsx ? " --jsx=automatic" : string.Empty),
                            runDir,
                            60000);
                        string buildError = build.Stderr ?? string.Empty;
                        if (build.ExitCode != 0 &&
                            buildError.IndexOf("Could not resolve \"react", StringComparison.OrdinalIgnoreCase) >= 0)
                        {
                            // React isn't installed in the workspace: keep React
                            // imports external, then prepend a tiny runtime shim so
                            // standalone TSX/JSX files still execute.
                            build = RunResolvedTool(
                                esbuild,
                                baseArgs +
                                    (needsJsx ? " --jsx=automatic" : string.Empty) +
                                    " --external:react --external:react-dom --external:react-dom/client" +
                                    " --external:react/jsx-runtime --external:react/jsx-dev-runtime",
                                runDir,
                                60000);
                            if (build.ExitCode == 0 && File.Exists(outFile))
                            {
                                string built = File.ReadAllText(outFile, Encoding.UTF8);
                                built = built
                                    .Replace("require(\"react/jsx-runtime\")", "__omReactJsxRuntime")
                                    .Replace("require('react/jsx-runtime')", "__omReactJsxRuntime")
                                    .Replace("require(\"react/jsx-dev-runtime\")", "__omReactJsxRuntime")
                                    .Replace("require('react/jsx-dev-runtime')", "__omReactJsxRuntime")
                                    .Replace("require(\"react-dom/client\")", "__omReactDomClient")
                                    .Replace("require('react-dom/client')", "__omReactDomClient")
                                    .Replace("require(\"react-dom\")", "__omReactDomModule")
                                    .Replace("require('react-dom')", "__omReactDomModule")
                                    .Replace("require(\"react\")", "__omReactModule")
                                    .Replace("require('react')", "__omReactModule");
                                string shim = string.Join("\n", new string[]
                                {
                                    "const __omReact = {",
                                    "  createElement: function(type, props) { var children = Array.prototype.slice.call(arguments, 2); return { type: type, props: props || {}, children: children }; },",
                                    "  Fragment: 'Fragment',",
                                    "  useState: function(init) { return [typeof init === 'function' ? init() : init, function() {}]; },",
                                    "  useReducer: function(r, init) { return [init, function() {}]; },",
                                    "  useEffect: function() {}, useLayoutEffect: function() {}, useMemo: function(fn) { return fn(); },",
                                    "  useCallback: function(fn) { return fn; }, useRef: function(v) { return { current: v }; },",
                                    "  createContext: function(v) { return { Provider: function(p) { return p && p.children; }, _currentValue: v }; },",
                                    "  useContext: function(ctx) { return ctx && ctx._currentValue; }, forwardRef: function(fn) { return fn; },",
                                    "  memo: function(fn) { return fn; }, startTransition: function(fn) { return fn(); }",
                                    "};",
                                    "const __omReactModule = Object.assign({ __esModule: true, default: __omReact }, __omReact);",
                                    "const __omReactJsxRuntime = { jsx: function(type, props, key) { return { type: type, props: props || {}, key: key, children: props && props.children !== undefined ? [props.children] : [] }; }, jsxs: function(type, props, key) { return { type: type, props: props || {}, key: key, children: props && props.children !== undefined ? props.children : [] }; }, Fragment: 'Fragment' };",
                                    "const __omReactDom = { render: function() {}, createRoot: function() { return { render: function() {}, unmount: function() {} }; } };",
                                    "const __omReactDomModule = Object.assign({ __esModule: true, default: __omReactDom }, __omReactDom);",
                                    "const __omReactDomClient = Object.assign({ __esModule: true, default: __omReactDom }, __omReactDom);",
                                }) + "\n";
                                File.WriteAllText(outFile, shim + built, new UTF8Encoding(false));
                            }
                        }
                        if (build.ExitCode != 0)
                        {
                            result = build;
                        }
                        else
                        {
                            result = RunResolvedTool("node", QuoteArgument(outFile), runDir, 60000);
                        }
                    }
                    else
                    {
                        string localTsx = Path.Combine(_workspaceRoot, "node_modules", ".bin", "tsx.cmd");
                        if (File.Exists(localTsx))
                        {
                            result = RunResolvedTool(localTsx, QuoteArgument(targetFile), runDir, 60000);
                        }
                        else if (FindOnPath("tsx") != null)
                        {
                            result = RunResolvedTool("tsx", QuoteArgument(targetFile), runDir, 60000);
                        }
                        else if (ext == ".ts" || ext == ".mts" || ext == ".cts")
                        {
                            // Node 22.6+/24 strips TypeScript types natively.
                            result = RunResolvedTool("node", QuoteArgument(targetFile), runDir, 30000);
                        }
                        else
                        {
                            result = RunResolvedTool("npx", "--yes tsx " + QuoteArgument(targetFile), runDir, 90000);
                        }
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
                            runDir,
                            60000,
                            outExe,
                            string.Empty,
                            runDir,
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
                            runDir,
                            60000,
                            outExe,
                            string.Empty,
                            runDir,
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
                            result = RunResolvedTool("java", QuoteArgument(targetFile), runDir, 30000);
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
                                runDir,
                                60000,
                                "java",
                                "-cp " + QuoteArgument(classesDir) + " " + mainClass,
                                runDir,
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
                        result = RunResolvedTool("kotlinc", "-script " + QuoteArgument(targetFile), runDir, 90000);
                    }
                    else
                    {
                        string outJar = Path.Combine(sandboxDir, "out-" + runId + ".jar");
                        result = CompileThenRun(
                            "kotlinc",
                            QuoteArgument(targetFile) + " -include-runtime -d " + QuoteArgument(outJar),
                            runDir,
                            120000,
                            "java",
                            "-jar " + QuoteArgument(outJar),
                            runDir,
                            30000,
                            null,
                            outJar);
                    }
                }
                else if (ext == ".rb")
                {
                    result = RunResolvedTool("ruby", QuoteArgument(targetFile), runDir, 30000);
                }
                else if (ext == ".go")
                {
                    result = RunResolvedTool("go", "run " + QuoteArgument(targetFile), runDir, 90000);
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
                        result = RunResolvedTool("dart", "run " + QuoteArgument(targetFile), runDir, 60000);
                    }
                }
                else if (ext == ".php")
                {
                    result = RunResolvedTool("php", QuoteArgument(targetFile), runDir, 30000);
                }
                else if (ext == ".rs")
                {
                    string outExe = Path.Combine(sandboxDir, "out-" + runId + ".exe");
                    result = CompileThenRun(
                        "rustc",
                        QuoteArgument(targetFile) + " -O -o " + QuoteArgument(outExe),
                        runDir,
                        90000,
                        outExe,
                        string.Empty,
                        runDir,
                        30000,
                        null,
                        outExe);
                }
                else
                {
                    Dictionary<string, object> skipped = new Dictionary<string, object>();
                    skipped["exitCode"] = 0;
                    skipped["stdout"] = "Saved " + filePath + " (" + (content ?? string.Empty).Length +
                        " bytes). Compile & run supports .py, .js, .jsx, .ts, .tsx, .c, .cpp, .java, .kt, .rb, .go, .dart, .php, .rs files.";
                    skipped["stderr"] = string.Empty;
                    WriteJson(stream, 200, "OK", skipped, false);
                    return;
                }
            }
            finally
            {
                if (extraCleanup != null)
                {
                    try { if (File.Exists(extraCleanup)) File.Delete(extraCleanup); } catch { }
                }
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
            header.Append("Access-Control-Allow-Methods: GET, POST, DELETE, OPTIONS\r\n");
            header.Append("Access-Control-Allow-Headers: Content-Type, X-OfflineMesh-Token, X-OfflineMesh-Invite\r\n");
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

        /// <summary>Detects Python virtual environments and dependency caches by marker files.</summary>
        private static bool IsVirtualEnvDirectory(string directory)
        {
            try
            {
                if (File.Exists(Path.Combine(directory, "pyvenv.cfg"))) return true;
                if (File.Exists(Path.Combine(directory, "Scripts", "python.exe"))) return true;
                if (File.Exists(Path.Combine(directory, "bin", "python"))) return true;
                string name = Path.GetFileName(directory) ?? string.Empty;
                if (name.EndsWith("_env", StringComparison.OrdinalIgnoreCase) ||
                    name.EndsWith("_venv", StringComparison.OrdinalIgnoreCase))
                {
                    return true;
                }
            }
            catch
            {
                // Treat unreadable directories as placeholder-only.
                return true;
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
                        // Hide internal VCS directories entirely, but still show
                        // other folders (node_modules, dist, .venv, …) as collapsed
                        // placeholders without recursively scanning huge trees.
                        if (string.Equals(dirName, ".git", StringComparison.OrdinalIgnoreCase) ||
                            string.Equals(dirName, ".hg", StringComparison.OrdinalIgnoreCase) ||
                            string.Equals(dirName, ".svn", StringComparison.OrdinalIgnoreCase))
                        {
                            continue;
                        }
                        directories.Add(ToRelativeWorkspacePath(entry));
                        if (IsIgnoredWorkspaceDirectory(dirName) || IsVirtualEnvDirectory(entry)) continue;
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

        private static string WorkspaceStateFile()
        {
            return Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                "OfflineMesh",
                "workspace-root.txt");
        }

        private static string LoadPersistedWorkspaceRoot(string fallback)
        {
            try
            {
                string state = WorkspaceStateFile();
                if (File.Exists(state))
                {
                    string stored = (File.ReadAllText(state, Encoding.UTF8) ?? string.Empty).Trim();
                    if (stored.Length > 0 && Directory.Exists(stored))
                    {
                        return Path.GetFullPath(stored);
                    }
                }
            }
            catch
            {
                // Fall back to the default workspace folder.
            }
            return fallback;
        }

        private static void PersistWorkspaceRoot(string root)
        {
            try
            {
                string state = WorkspaceStateFile();
                string dir = Path.GetDirectoryName(state);
                if (!string.IsNullOrEmpty(dir)) Directory.CreateDirectory(dir);
                File.WriteAllText(state, root, new UTF8Encoding(false));
            }
            catch
            {
                // Persistence is best-effort.
            }
        }

        private void SetWorkspaceRoot(string directory)
        {
            string full = Path.GetFullPath(directory);
            Directory.CreateDirectory(full);
            _workspaceRoot = full;
            _workspacePrefix = full.TrimEnd(Path.DirectorySeparatorChar) + Path.DirectorySeparatorChar;
            PersistWorkspaceRoot(full);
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

        private sealed class NativeDialogOwner : System.Windows.Forms.IWin32Window
        {
            private readonly IntPtr _handle;
            public NativeDialogOwner(IntPtr handle) { _handle = handle; }
            public IntPtr Handle { get { return _handle; } }
        }

        /// <summary>
        /// Shows a native Windows file/folder dialog owned by the main app
        /// window so it always appears in front of the IDE instead of behind it.
        /// </summary>
        private static System.Windows.Forms.DialogResult ShowNativeDialog(System.Windows.Forms.CommonDialog dialog)
        {
            IntPtr owner = IntPtr.Zero;
            try { owner = Process.GetCurrentProcess().MainWindowHandle; } catch { }
            if (owner != IntPtr.Zero)
            {
                try { return dialog.ShowDialog(new NativeDialogOwner(owner)); } catch { }
            }
            return dialog.ShowDialog();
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
                        if (ShowNativeDialog(dialog) == System.Windows.Forms.DialogResult.OK && !string.IsNullOrEmpty(dialog.SelectedPath))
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

        private bool IsInsideWorkspaceRoot(string fullPath)
        {
            string normalized = Path.GetFullPath(fullPath);
            return normalized.StartsWith(_workspacePrefix, StringComparison.OrdinalIgnoreCase);
        }

        /// <summary>
        /// Shows the native Windows "Save As" explorer dialog (starting inside
        /// the workspace) so New File picks a real path/name in File Explorer.
        /// The file itself is created by the existing workspace endpoint.
        /// </summary>
        private void HandleWorkspacePickNewFile(NetworkStream stream, RequestData request)
        {
            Dictionary<string, object> body = DeserializeBody(request);
            string suggested = GetString(body, "name");
            if (string.IsNullOrWhiteSpace(suggested)) suggested = "untitled.txt";
            suggested = Path.GetFileName(suggested.Trim());
            if (string.IsNullOrWhiteSpace(suggested)) suggested = "untitled.txt";

            string selected = null;
            Thread sta = new Thread(delegate()
            {
                try
                {
                    using (System.Windows.Forms.SaveFileDialog dialog = new System.Windows.Forms.SaveFileDialog())
                    {
                        dialog.Title = "New File";
                        dialog.InitialDirectory = _workspaceRoot;
                        dialog.FileName = suggested;
                        dialog.Filter = "All files (*.*)|*.*";
                        dialog.OverwritePrompt = false;
                        dialog.CheckPathExists = true;
                        dialog.AddExtension = false;
                        dialog.RestoreDirectory = true;
                        if (ShowNativeDialog(dialog) == System.Windows.Forms.DialogResult.OK &&
                            !string.IsNullOrEmpty(dialog.FileName))
                        {
                            selected = dialog.FileName;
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

            string full = Path.GetFullPath(selected);
            if (!IsInsideWorkspaceRoot(full))
            {
                WriteError(stream, 400, "Choose a location inside the workspace folder (" + _workspaceRoot + ").");
                return;
            }
            string relative = ToRelativeWorkspacePath(full).Replace('\\', '/');
            Dictionary<string, object> payload = new Dictionary<string, object>();
            payload["cancelled"] = false;
            payload["path"] = relative;
            payload["absolutePath"] = full;
            payload["exists"] = File.Exists(full) || Directory.Exists(full);
            WriteJson(stream, 200, "OK", payload, false);
        }

        /// <summary>
        /// Shows the native Windows folder explorer dialog (with its "New Folder"
        /// button) rooted inside the workspace; a new subfolder becomes the real
        /// workspace folder.
        /// </summary>
        private void HandleWorkspacePickNewFolder(NetworkStream stream, RequestData request)
        {
            string selected = null;
            Thread sta = new Thread(delegate()
            {
                try
                {
                    using (System.Windows.Forms.FolderBrowserDialog dialog = new System.Windows.Forms.FolderBrowserDialog())
                    {
                        dialog.Description = "Create or choose a folder inside your workspace";
                        dialog.SelectedPath = _workspaceRoot;
                        dialog.ShowNewFolderButton = true;
                        if (ShowNativeDialog(dialog) == System.Windows.Forms.DialogResult.OK &&
                            !string.IsNullOrEmpty(dialog.SelectedPath))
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

            string full = Path.GetFullPath(selected);
            if (!IsInsideWorkspaceRoot(full))
            {
                WriteError(stream, 400, "Choose a folder inside the workspace folder (" + _workspaceRoot + ").");
                return;
            }
            if (full.TrimEnd(Path.DirectorySeparatorChar).Equals(
                    _workspaceRoot.TrimEnd(Path.DirectorySeparatorChar),
                    StringComparison.OrdinalIgnoreCase))
            {
                WriteError(stream, 400, "Select or create a subfolder inside " + _workspaceRoot + ".");
                return;
            }
            try
            {
                Directory.CreateDirectory(full);
            }
            catch (Exception ex)
            {
                WriteError(stream, 500, "Could not create folder: " + ex.Message);
                return;
            }
            Dictionary<string, object> payload = new Dictionary<string, object>();
            payload["cancelled"] = false;
            payload["path"] = ToRelativeWorkspacePath(full).Replace('\\', '/');
            payload["absolutePath"] = full;
            WriteJson(stream, 200, "OK", payload, false);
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
            new ToolchainSpec("go", "Go", "go", "version"),
            new ToolchainSpec("git", "Git", "git", "--version")
        };

        /// <summary>Finds the bundled esbuild binary used to run TS/TSX/JSX offline.</summary>
        private string FindEsbuild()
        {
            string[] candidates = new string[]
            {
                Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "tools", "esbuild.exe"),
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "OfflineMesh", "tools", "esbuild.exe"),
                Path.Combine(_workspaceRoot, "node_modules", "@esbuild", "win32-x64", "esbuild.exe"),
                Path.Combine(_workspaceRoot, "node_modules", ".bin", "esbuild.cmd"),
            };
            for (int i = 0; i < candidates.Length; i++)
            {
                try
                {
                    if (File.Exists(candidates[i])) return candidates[i];
                }
                catch { }
            }
            return FindOnPath("esbuild");
        }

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
                add(Path.Combine(localAppData, "Programs", "Go", "bin"));
                add(@"C:\Program Files\Go\bin");
                add(@"C:\flutter\bin");
                add(@"C:\Program Files\Eclipse Adoptium"); // handled more specifically below if needed
                add(@"C:\Program Files\Git\cmd");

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
                case "flutter": return "Install Flutter SDK: https://docs.flutter.dev/get-started/install/windows";
                case "go": return "winget install --id GoLang.Go -e";
                case "rustc": return "winget install --id Rustlang.Rustup -e";
                case "php": return "winget install --id PHP.PHP -e";
                case "esbuild": return "pnpm install (bundled with the desktop build)";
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

        // --- Collaboration: network info, invites, LAN proxy and WebSocket relay ---

        private void HandleNetworkInfo(NetworkStream stream)
        {
            ArrayList candidates = new ArrayList();
            try
            {
                foreach (NetworkInterface nic in NetworkInterface.GetAllNetworkInterfaces())
                {
                    if (nic.OperationalStatus != OperationalStatus.Up) continue;
                    if (nic.NetworkInterfaceType == NetworkInterfaceType.Loopback) continue;
                    foreach (UnicastIPAddressInformation info in nic.GetIPProperties().UnicastAddresses)
                    {
                        if (info.Address.AddressFamily != AddressFamily.InterNetwork) continue;
                        if (IPAddress.IsLoopback(info.Address)) continue;
                        string ip = info.Address.ToString();
                        if (!candidates.Contains(ip)) candidates.Add(ip);
                    }
                }
            }
            catch
            {
                // Best-effort interface enumeration.
            }

            string lanIp = null;
            foreach (object candidate in candidates)
            {
                string ip = candidate.ToString();
                if (ip.StartsWith("192.168.")) { lanIp = ip; break; }
            }
            if (lanIp == null)
            {
                foreach (object candidate in candidates)
                {
                    string ip = candidate.ToString();
                    if (ip.StartsWith("10.")) { lanIp = ip; break; }
                }
            }
            if (lanIp == null && candidates.Count > 0) lanIp = candidates[0].ToString();

            Dictionary<string, object> payload = new Dictionary<string, object>();
            payload["lanIp"] = lanIp;
            payload["port"] = _port;
            payload["lanUrl"] = lanIp != null ? "http://" + lanIp + ":" + _port.ToString(CultureInfo.InvariantCulture) : null;
            payload["candidates"] = candidates;
            WriteJson(stream, 200, "OK", payload, false);
        }

        private void PruneInvites()
        {
            DateTime now = DateTime.UtcNow;
            List<string> expired = new List<string>();
            foreach (KeyValuePair<string, CollabInvite> entry in _collabInvites)
            {
                if (entry.Value.ExpiresAt <= now) expired.Add(entry.Key);
            }
            for (int i = 0; i < expired.Count; i++) _collabInvites.Remove(expired[i]);
        }

        private static string NewInviteCode()
        {
            // 6 uppercase letters (A-Z, no digits) so host/join codes are always 6 letters.
            const string alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ";
            byte[] random = new byte[6];
            using (RNGCryptoServiceProvider rng = new RNGCryptoServiceProvider())
            {
                rng.GetBytes(random);
            }
            StringBuilder code = new StringBuilder();
            for (int i = 0; i < 6; i++)
            {
                code.Append(alphabet[random[i] % alphabet.Length]);
            }
            return code.ToString();
        }

        private bool AllowInviteRequest(string clientIp, bool mutating)
        {
            lock (_inviteRateLock)
            {
                DateTime now = DateTime.UtcNow;
                string key = (clientIp ?? "unknown") + (mutating ? ":mut" : ":read");
                List<DateTime> bucket;
                if (!_inviteRateBuckets.TryGetValue(key, out bucket))
                {
                    bucket = new List<DateTime>();
                    _inviteRateBuckets[key] = bucket;
                }
                bucket.RemoveAll(delegate(DateTime t) { return (now - t).TotalSeconds >= 60; });
                int limit = mutating ? 30 : 240;
                if (bucket.Count >= limit) return false;
                bucket.Add(now);
                // Opportunistically drop stale keys to keep memory bounded.
                if (_inviteRateBuckets.Count > 512)
                {
                    List<string> stale = new List<string>();
                    foreach (KeyValuePair<string, List<DateTime>> entry in _inviteRateBuckets)
                    {
                        if (entry.Value.Count == 0) stale.Add(entry.Key);
                    }
                    for (int i = 0; i < stale.Count; i++) _inviteRateBuckets.Remove(stale[i]);
                }
                return true;
            }
        }

        private void HandleHttpRelay(NetworkStream stream, RequestData request, string path)
        {
            string tail = path.Substring("/api/v1/collab/relay-http/".Length);
            string[] segments = tail.Split(new char[] { '/' }, StringSplitOptions.RemoveEmptyEntries);
            if (segments.Length < 2)
            {
                WriteError(stream, 404, "Relay endpoint not found");
                return;
            }
            string code = Uri.UnescapeDataString(segments[0]).Trim().ToUpperInvariant();
            string action = Uri.UnescapeDataString(segments[1]).Trim().ToLowerInvariant();
            if (!Regex.IsMatch(code, "^[A-Z0-9]{6}$"))
            {
                WriteError(stream, 400, "Invalid relay room code");
                return;
            }

            if (action == "send")
            {
                if (!request.Method.Equals("POST", StringComparison.OrdinalIgnoreCase))
                {
                    WriteError(stream, 405, "Use POST for relay send");
                    return;
                }
                Dictionary<string, object> body = DeserializeBody(request);
                if (body == null)
                {
                    WriteError(stream, 400, "Invalid JSON body");
                    return;
                }
                string clientId = GetString(body, "clientId").Trim();
                string data = GetString(body, "data");
                if (clientId.Length == 0 || data.Length == 0)
                {
                    WriteError(stream, 400, "clientId and data are required");
                    return;
                }
                if (data.Length > 2 * 1024 * 1024)
                {
                    WriteError(stream, 413, "Relay message is too large");
                    return;
                }
                long seq = 0;
                lock (_httpRelayLock)
                {
                    PruneHttpRelayRoomsLocked();
                    HttpRelayRoom room;
                    if (!_httpRelayRooms.TryGetValue(code, out room))
                    {
                        room = new HttpRelayRoom();
                        _httpRelayRooms[code] = room;
                    }
                    room.NextSeq += 1;
                    seq = room.NextSeq;
                    HttpRelayMessage msg = new HttpRelayMessage();
                    msg.Seq = seq;
                    msg.ClientId = clientId;
                    msg.Data = data;
                    room.Messages.Add(msg);
                    room.UpdatedAt = DateTime.UtcNow;
                    if (room.Messages.Count > 500)
                    {
                        room.Messages.RemoveRange(0, room.Messages.Count - 500);
                    }
                }
                Dictionary<string, object> ok = new Dictionary<string, object>();
                ok["ok"] = true;
                ok["seq"] = seq;
                WriteJson(stream, 200, "OK", ok, false);
                return;
            }

            if (action == "poll")
            {
                if (!request.Method.Equals("GET", StringComparison.OrdinalIgnoreCase))
                {
                    WriteError(stream, 405, "Use GET for relay poll");
                    return;
                }
                string clientId = GetQueryParam(request.RawTarget, "clientId") ?? string.Empty;
                string afterRaw = GetQueryParam(request.RawTarget, "after") ?? "0";
                long after;
                long.TryParse(afterRaw, out after);
                List<Dictionary<string, object>> messages = new List<Dictionary<string, object>>();
                long nextSeq = 0;
                lock (_httpRelayLock)
                {
                    PruneHttpRelayRoomsLocked();
                    HttpRelayRoom room;
                    if (!_httpRelayRooms.TryGetValue(code, out room))
                    {
                        room = new HttpRelayRoom();
                        _httpRelayRooms[code] = room;
                    }
                    nextSeq = room.NextSeq;
                    for (int i = 0; i < room.Messages.Count; i++)
                    {
                        HttpRelayMessage msg = room.Messages[i];
                        if (msg.Seq <= after) continue;
                        if (msg.ClientId == clientId) continue;
                        Dictionary<string, object> item = new Dictionary<string, object>();
                        item["seq"] = msg.Seq;
                        item["clientId"] = msg.ClientId;
                        item["data"] = msg.Data;
                        messages.Add(item);
                        if (messages.Count >= 120)
                        {
                            // More messages may still be queued: report the last
                            // delivered seq so the next poll resumes here instead
                            // of skipping the rest of the backlog.
                            nextSeq = msg.Seq;
                            break;
                        }
                    }
                }
                Dictionary<string, object> payload = new Dictionary<string, object>();
                payload["messages"] = messages;
                payload["nextSeq"] = nextSeq;
                WriteJson(stream, 200, "OK", payload, false);
                return;
            }

            WriteError(stream, 404, "Unknown relay action");
        }

        private void PruneHttpRelayRoomsLocked()
        {
            if (_httpRelayRooms.Count == 0) return;
            DateTime cutoff = DateTime.UtcNow.AddMinutes(-10);
            List<string> stale = new List<string>();
            foreach (KeyValuePair<string, HttpRelayRoom> entry in _httpRelayRooms)
            {
                if (entry.Value.UpdatedAt < cutoff) stale.Add(entry.Key);
            }
            for (int i = 0; i < stale.Count; i++) _httpRelayRooms.Remove(stale[i]);
        }

        private void HandleCollabInvites(NetworkStream stream, RequestData request)
        {
            string tail = request.Path.Substring("/api/v1/collab/invites".Length).Trim('/');
            string[] segments = tail.Length == 0 ? new string[0] : tail.Split('/');

            lock (_collabLock)
            {
                PruneInvites();

                if (segments.Length == 0)
                {
                    if (!request.Method.Equals("POST", StringComparison.OrdinalIgnoreCase))
                    {
                        WriteError(stream, 405, "Method not allowed");
                        return;
                    }
                    Dictionary<string, object> body = DeserializeBody(request);
                    string offerSdp = GetString(body, "offerSdp");
                    if (offerSdp.Length == 0)
                    {
                        WriteError(stream, 400, "offerSdp is required");
                        return;
                    }
                    string code = NewInviteCode();
                    CollabInvite invite = new CollabInvite();
                    invite.Code = code;
                    invite.OfferSdp = offerSdp;
                    invite.AnswerSdp = null;
                    invite.ExpiresAt = DateTime.UtcNow.AddMinutes(15);
                    _collabInvites[code] = invite;
                    Dictionary<string, object> response = new Dictionary<string, object>();
                    response["code"] = code;
                    response["expiresInSeconds"] = 900;
                    WriteJson(stream, 201, "Created", response, false);
                    return;
                }

                string inviteCode = Uri.UnescapeDataString(segments[0]).ToUpperInvariant();
                CollabInvite existing;
                if (!_collabInvites.TryGetValue(inviteCode, out existing))
                {
                    WriteError(stream, 404, "Invite code not found or expired");
                    return;
                }

                // Revoke an invite (host only clears it locally; the code is
                // deleted immediately so it can no longer be redeemed).
                bool revoke = (segments.Length == 1 &&
                               request.Method.Equals("DELETE", StringComparison.OrdinalIgnoreCase)) ||
                              (segments.Length == 2 &&
                               segments[1].Equals("revoke", StringComparison.OrdinalIgnoreCase) &&
                               request.Method.Equals("POST", StringComparison.OrdinalIgnoreCase));
                if (revoke)
                {
                    _collabInvites.Remove(inviteCode);
                    Dictionary<string, object> revoked = new Dictionary<string, object>();
                    revoked["ok"] = true;
                    revoked["revoked"] = true;
                    WriteJson(stream, 200, "OK", revoked, false);
                    return;
                }

                if (segments.Length == 2 && segments[1].Equals("answer", StringComparison.OrdinalIgnoreCase))
                {
                    if (request.Method.Equals("POST", StringComparison.OrdinalIgnoreCase))
                    {
                        Dictionary<string, object> body = DeserializeBody(request);
                        string answerSdp = GetString(body, "answerSdp");
                        if (answerSdp.Length == 0)
                        {
                            WriteError(stream, 400, "answerSdp is required");
                            return;
                        }
                        existing.AnswerSdp = answerSdp;
                        Dictionary<string, object> ok = new Dictionary<string, object>();
                        ok["ok"] = true;
                        WriteJson(stream, 200, "OK", ok, false);
                        return;
                    }
                    Dictionary<string, object> poll = new Dictionary<string, object>();
                    poll["ready"] = existing.AnswerSdp != null;
                    poll["answerSdp"] = existing.AnswerSdp;
                    WriteJson(stream, 200, "OK", poll, false);
                    return;
                }

                if (segments.Length == 1 && request.Method.Equals("GET", StringComparison.OrdinalIgnoreCase))
                {
                    Dictionary<string, object> info = new Dictionary<string, object>();
                    info["code"] = existing.Code;
                    info["offerSdp"] = existing.OfferSdp;
                    WriteJson(stream, 200, "OK", info, false);
                    return;
                }

                WriteError(stream, 404, "Not found");
            }
        }

        private static string GetQueryParam(string rawTarget, string name)
        {
            if (string.IsNullOrEmpty(rawTarget)) return null;
            int q = rawTarget.IndexOf('?');
            if (q < 0) return null;
            string query = rawTarget.Substring(q + 1);
            string[] pairs = query.Split('&');
            for (int i = 0; i < pairs.Length; i++)
            {
                int eq = pairs[i].IndexOf('=');
                string key = eq >= 0 ? pairs[i].Substring(0, eq) : pairs[i];
                if (!key.Equals(name, StringComparison.OrdinalIgnoreCase)) continue;
                string value = eq >= 0 ? pairs[i].Substring(eq + 1) : string.Empty;
                return Uri.UnescapeDataString(value.Replace("+", " "));
            }
            return null;
        }

        private static string FindCurlExe()
        {
            try
            {
                string systemCurl = Path.Combine(Environment.SystemDirectory, "curl.exe");
                if (File.Exists(systemCurl)) return systemCurl;
            }
            catch { }
            return FindOnPath("curl");
        }

        /// <summary>
        /// Resolves a hostname through Cloudflare DNS-over-HTTPS. Needed for
        /// fresh *.trycloudflare.com quick-tunnel names because the local
        /// router/ISP DNS may keep returning NXDOMAIN for several minutes.
        /// </summary>
        private static List<string> ResolveHostViaDoh(string host)
        {
            List<string> addresses = new List<string>();
            try
            {
                try
                {
                    ServicePointManager.SecurityProtocol = (SecurityProtocolType)(3072 | 768 | 192);
                }
                catch { }
                string url = "https://cloudflare-dns.com/dns-query?name=" +
                    Uri.EscapeDataString(host) + "&type=A";
                HttpWebRequest request = (HttpWebRequest)WebRequest.Create(url);
                request.Method = "GET";
                request.Timeout = 6000;
                request.ReadWriteTimeout = 6000;
                request.Accept = "application/dns-json";
                using (HttpWebResponse response = (HttpWebResponse)request.GetResponse())
                using (Stream stream = response.GetResponseStream())
                using (StreamReader reader = new StreamReader(stream, Encoding.UTF8))
                {
                    string json = reader.ReadToEnd();
                    MatchCollection matches = Regex.Matches(
                        json,
                        "\\\"type\\\"\\s*:\\s*1[^}]*?\\\"data\\\"\\s*:\\s*\\\"([^\\\"]+)\\\"");
                    foreach (Match match in matches)
                    {
                        string ip = match.Groups[1].Value.Trim();
                        if (ip.Length > 0 && !addresses.Contains(ip)) addresses.Add(ip);
                    }
                }
            }
            catch
            {
                // Fall through with whatever was resolved.
            }
            return addresses;
        }

        private static List<string> ResolveHostForTunnel(string host)
        {
            List<string> addresses = new List<string>();
            try
            {
                IPAddress[] system = Dns.GetHostAddresses(host);
                if (system != null)
                {
                    for (int i = 0; i < system.Length; i++)
                    {
                        if (system[i].AddressFamily == AddressFamily.InterNetwork)
                        {
                            string ip = system[i].ToString();
                            if (!addresses.Contains(ip)) addresses.Add(ip);
                        }
                    }
                }
            }
            catch { }
            if (addresses.Count == 0)
            {
                foreach (string ip in ResolveHostViaDoh(host)) addresses.Add(ip);
            }
            return addresses;
        }

        /// <summary>
        /// Small HTTPS request helper using Windows' built-in curl.exe with a
        /// --resolve override. This keeps TLS SNI + certificate validation
        /// correct even when the local DNS resolver has negative-cached the
        /// fresh trycloudflare hostname.
        /// </summary>
        private static bool TryCurlJsonRequest(
            string url,
            string method,
            byte[] requestBody,
            string hostOverride,
            string ipOverride,
            out int statusCode,
            out string responseBody)
        {
            statusCode = 0;
            responseBody = string.Empty;
            string curl = FindCurlExe();
            if (string.IsNullOrEmpty(curl)) return false;
            string bodyFile = null;
            string outFile = null;
            try
            {
                string temp = Path.Combine(Path.GetTempPath(), "offlinemesh-proxy-" + Guid.NewGuid().ToString("N"));
                outFile = temp + ".out";
                StringBuilder args = new StringBuilder();
                args.Append("-sS --max-time 12 --connect-timeout 8 -X ").Append(method);
                args.Append(" -H \"Content-Type: application/json\" -H \"Accept: application/json\"");
                if (!string.IsNullOrEmpty(hostOverride) && !string.IsNullOrEmpty(ipOverride))
                {
                    Uri uri = new Uri(url);
                    int port = uri.Port > 0 ? uri.Port : 443;
                    args.Append(" --resolve \"").Append(hostOverride).Append(':')
                        .Append(port.ToString(CultureInfo.InvariantCulture)).Append(':')
                        .Append(ipOverride).Append('"');
                }
                if (requestBody != null && requestBody.Length > 0 &&
                    !method.Equals("GET", StringComparison.OrdinalIgnoreCase))
                {
                    bodyFile = temp + ".body";
                    File.WriteAllBytes(bodyFile, requestBody);
                    args.Append(" --data-binary @\"").Append(bodyFile).Append('"');
                }
                args.Append(" -o \"").Append(outFile).Append('"');
                args.Append(" -w \"%{http_code}\" \"").Append(url).Append('"');

                ProcessStartInfo info = new ProcessStartInfo(curl, args.ToString());
                info.UseShellExecute = false;
                info.CreateNoWindow = true;
                info.RedirectStandardOutput = true;
                info.RedirectStandardError = true;
                using (Process process = new Process())
                {
                    process.StartInfo = info;
                    process.Start();
                    string stdout = process.StandardOutput.ReadToEnd();
                    string stderr = process.StandardError.ReadToEnd();
                    if (!process.WaitForExit(15000))
                    {
                        try { process.Kill(); } catch { }
                        return false;
                    }
                    int code;
                    if (int.TryParse(stdout.Trim(), out code) && code > 0)
                    {
                        statusCode = code;
                    }
                    else if (!string.IsNullOrEmpty(stderr))
                    {
                        responseBody = stderr;
                    }
                    if (File.Exists(outFile))
                    {
                        responseBody = File.ReadAllText(outFile, Encoding.UTF8);
                    }
                    return statusCode > 0;
                }
            }
            catch
            {
                return false;
            }
            finally
            {
                try { if (bodyFile != null && File.Exists(bodyFile)) File.Delete(bodyFile); } catch { }
                try { if (outFile != null && File.Exists(outFile)) File.Delete(outFile); } catch { }
            }
        }

        private void HandleCollabProxy(NetworkStream stream, RequestData request)
        {
            string target = GetQueryParam(request.RawTarget, "url");
            if (string.IsNullOrEmpty(target) ||
                !(target.StartsWith("http://", StringComparison.OrdinalIgnoreCase) ||
                  target.StartsWith("https://", StringComparison.OrdinalIgnoreCase)))
            {
                WriteError(stream, 400, "A valid http(s) url query parameter is required");
                return;
            }
            if (!request.Method.Equals("GET", StringComparison.OrdinalIgnoreCase) &&
                !request.Method.Equals("POST", StringComparison.OrdinalIgnoreCase) &&
                !request.Method.Equals("DELETE", StringComparison.OrdinalIgnoreCase))
            {
                WriteError(stream, 405, "Only GET, POST and DELETE are allowed through the collaboration proxy");
                return;
            }
            // SSRF guard: only collaboration signaling paths may be proxied, and
            // never loopback / cloud metadata hosts (LAN relay servers are OK).
            try
            {
                Uri targetUri = new Uri(target);
                if (!targetUri.AbsolutePath.StartsWith("/api/v1/collab/", StringComparison.OrdinalIgnoreCase))
                {
                    WriteError(stream, 403, "The collaboration proxy only allows /api/v1/collab/ paths");
                    return;
                }
                string host = targetUri.Host.ToLowerInvariant();
                if (host == "localhost" || host == "127.0.0.1" || host == "::1" ||
                    host == "169.254.169.254" || host == "metadata.google.internal")
                {
                    WriteError(stream, 403, "Loopback and cloud metadata targets are not allowed through the proxy");
                    return;
                }
            }
            catch (UriFormatException)
            {
                WriteError(stream, 400, "Invalid target URL");
                return;
            }
            try
            {
                try
                {
                    ServicePointManager.SecurityProtocol = (SecurityProtocolType)(3072 | 768 | 192);
                }
                catch { }
                Uri proxyTargetUri = new Uri(target);
                if (proxyTargetUri.Scheme.Equals("https", StringComparison.OrdinalIgnoreCase))
                {
                    string proxyHost = proxyTargetUri.Host;
                    List<string> proxyIps = ResolveHostForTunnel(proxyHost);
                    if (proxyIps.Count > 0)
                    {
                        byte[] proxyBody = (request.Body != null && request.Body.Length > 0 &&
                            !request.Method.Equals("GET", StringComparison.OrdinalIgnoreCase))
                            ? request.Body : null;
                        int curlStatus;
                        string curlBody;
                        if (TryCurlJsonRequest(
                            target,
                            request.Method.ToUpperInvariant(),
                            proxyBody,
                            proxyHost,
                            proxyIps[0],
                            out curlStatus,
                            out curlBody))
                        {
                            WriteRawJson(stream, curlStatus, curlBody);
                            return;
                        }
                    }
                }
                HttpWebRequest webRequest = (HttpWebRequest)WebRequest.Create(target);
                webRequest.Method = request.Method;
                webRequest.Timeout = 8000;
                webRequest.ReadWriteTimeout = 8000;
                webRequest.ContentType = "application/json";
                if (request.Body != null && request.Body.Length > 0 &&
                    !request.Method.Equals("GET", StringComparison.OrdinalIgnoreCase))
                {
                    using (Stream upload = webRequest.GetRequestStream())
                    {
                        upload.Write(request.Body, 0, request.Body.Length);
                    }
                }
                HttpWebResponse webResponse = null;
                try
                {
                    webResponse = (HttpWebResponse)webRequest.GetResponse();
                }
                catch (WebException ex)
                {
                    webResponse = ex.Response as HttpWebResponse;
                    if (webResponse == null)
                    {
                        WriteError(stream, 502, "Relay request failed: " + ex.Message);
                        return;
                    }
                }
                using (webResponse)
                {
                    string bodyText = string.Empty;
                    using (Stream responseStream = webResponse.GetResponseStream())
                    {
                        if (responseStream != null)
                        {
                            using (StreamReader reader = new StreamReader(responseStream, Encoding.UTF8))
                            {
                                bodyText = reader.ReadToEnd();
                            }
                        }
                    }
                    WriteRawJson(stream, (int)webResponse.StatusCode, bodyText);
                }
            }
            catch (Exception ex)
            {
                WriteError(stream, 502, "Relay request failed: " + ex.Message);
            }
        }

        private static void WriteRawJson(NetworkStream stream, int status, string bodyText)
        {
            byte[] body = Encoding.UTF8.GetBytes(bodyText ?? string.Empty);
            StringBuilder header = new StringBuilder();
            header.Append("HTTP/1.1 ").Append(status.ToString(CultureInfo.InvariantCulture)).Append(" OK\r\n");
            header.Append("Content-Type: application/json; charset=utf-8\r\n");
            header.Append("Content-Length: ").Append(body.Length.ToString(CultureInfo.InvariantCulture)).Append("\r\n");
            header.Append("Access-Control-Allow-Origin: *\r\n");
            header.Append("Access-Control-Allow-Methods: GET, POST, DELETE, OPTIONS\r\n");
            header.Append("Access-Control-Allow-Headers: Content-Type, X-OfflineMesh-Token, X-OfflineMesh-Invite\r\n");
            header.Append("Access-Control-Allow-Private-Network: true\r\n");
            header.Append("Cache-Control: no-store\r\n");
            header.Append("Connection: close\r\n\r\n");
            byte[] headerBytes = Encoding.ASCII.GetBytes(header.ToString());
            stream.Write(headerBytes, 0, headerBytes.Length);
            if (body.Length > 0) stream.Write(body, 0, body.Length);
            stream.Flush();
        }

        private void HandleRelaySocket(TcpClient client, NetworkStream stream, RequestData request, string roomCode)
        {
            string key;
            if (!request.Headers.TryGetValue("Sec-WebSocket-Key", out key) || string.IsNullOrEmpty(key))
            {
                WriteError(stream, 400, "Missing Sec-WebSocket-Key");
                return;
            }
            lock (_relayLock)
            {
                List<RelayPeer> existing;
                if (_relayRooms.TryGetValue(roomCode, out existing) && existing.Count >= 8)
                {
                    WriteError(stream, 503, "Relay room is full");
                    return;
                }
            }
            string accept;
            using (SHA1 sha1 = SHA1.Create())
            {
                byte[] hash = sha1.ComputeHash(Encoding.ASCII.GetBytes(
                    key.Trim() + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"));
                accept = Convert.ToBase64String(hash);
            }
            string handshake =
                "HTTP/1.1 101 Switching Protocols\r\n" +
                "Upgrade: websocket\r\n" +
                "Connection: Upgrade\r\n" +
                "Sec-WebSocket-Accept: " + accept + "\r\n\r\n";
            byte[] handshakeBytes = Encoding.ASCII.GetBytes(handshake);
            stream.Write(handshakeBytes, 0, handshakeBytes.Length);
            stream.Flush();

            client.ReceiveTimeout = 0;
            RelayPeer peer = new RelayPeer();
            peer.Stream = stream;
            lock (_relayLock)
            {
                List<RelayPeer> room;
                if (!_relayRooms.TryGetValue(roomCode, out room))
                {
                    room = new List<RelayPeer>();
                    _relayRooms[roomCode] = room;
                }
                room.Add(peer);
            }

            try
            {
                while (_running)
                {
                    int opcode;
                    byte[] payload = ReadWebSocketFrame(stream, out opcode);
                    if (payload == null) break;
                    if (opcode == 0x8) break;
                    if (opcode == 0x9)
                    {
                        SendWebSocketFrame(peer, 0xA, payload);
                        continue;
                    }
                    if (opcode != 0x1 && opcode != 0x2) continue;

                    List<RelayPeer> peers = null;
                    lock (_relayLock)
                    {
                        List<RelayPeer> room;
                        if (_relayRooms.TryGetValue(roomCode, out room))
                        {
                            peers = new List<RelayPeer>(room);
                        }
                    }
                    if (peers == null) continue;
                    for (int i = 0; i < peers.Count; i++)
                    {
                        RelayPeer other = peers[i];
                        if (other == peer) continue;
                        try
                        {
                            SendWebSocketFrame(other, opcode, payload);
                        }
                        catch
                        {
                            // A dropping peer is cleaned up by its own read loop.
                        }
                    }
                }
            }
            catch
            {
                // Peer disconnected or sent malformed frames.
            }
            finally
            {
                lock (_relayLock)
                {
                    List<RelayPeer> room;
                    if (_relayRooms.TryGetValue(roomCode, out room))
                    {
                        room.Remove(peer);
                        if (room.Count == 0) _relayRooms.Remove(roomCode);
                    }
                }
            }
        }

        private static bool ReadExact(NetworkStream stream, byte[] buffer, int count)
        {
            int offset = 0;
            while (offset < count)
            {
                int read = stream.Read(buffer, offset, count - offset);
                if (read <= 0) return false;
                offset += read;
            }
            return true;
        }

        private static byte[] ReadWebSocketFrame(NetworkStream stream, out int opcode)
        {
            opcode = 0;
            byte[] head = new byte[2];
            if (!ReadExact(stream, head, 2)) return null;
            opcode = head[0] & 0x0F;
            bool masked = (head[1] & 0x80) != 0;
            long length = head[1] & 0x7F;
            if (length == 126)
            {
                byte[] ext = new byte[2];
                if (!ReadExact(stream, ext, 2)) return null;
                length = ((long)ext[0] << 8) | ext[1];
            }
            else if (length == 127)
            {
                byte[] ext = new byte[8];
                if (!ReadExact(stream, ext, 8)) return null;
                length = 0;
                for (int i = 0; i < 8; i++) length = (length << 8) | ext[i];
            }
            if (length < 0 || length > 16 * 1024 * 1024) return null;
            byte[] mask = new byte[4];
            if (masked && !ReadExact(stream, mask, 4)) return null;
            byte[] payload = new byte[(int)length];
            if (length > 0 && !ReadExact(stream, payload, (int)length)) return null;
            if (masked)
            {
                for (int i = 0; i < payload.Length; i++)
                {
                    payload[i] = (byte)(payload[i] ^ mask[i % 4]);
                }
            }
            return payload;
        }

        private static void SendWebSocketFrame(RelayPeer peer, int opcode, byte[] payload)
        {
            byte[] data = payload ?? new byte[0];
            List<byte> frame = new List<byte>();
            frame.Add((byte)(0x80 | (opcode & 0x0F)));
            if (data.Length < 126)
            {
                frame.Add((byte)data.Length);
            }
            else if (data.Length <= 0xFFFF)
            {
                frame.Add(126);
                frame.Add((byte)((data.Length >> 8) & 0xFF));
                frame.Add((byte)(data.Length & 0xFF));
            }
            else
            {
                frame.Add(127);
                long len = data.Length;
                for (int i = 7; i >= 0; i--)
                {
                    frame.Add((byte)((len >> (8 * i)) & 0xFF));
                }
            }
            byte[] header = frame.ToArray();
            lock (peer.SendLock)
            {
                peer.Stream.Write(header, 0, header.Length);
                if (data.Length > 0) peer.Stream.Write(data, 0, data.Length);
                peer.Stream.Flush();
            }
        }

        // --- Git integration ---

        private void HandleGit(NetworkStream stream, RequestData request)
        {
            if (!request.Method.Equals("POST", StringComparison.OrdinalIgnoreCase))
            {
                WriteError(stream, 405, "Method not allowed");
                return;
            }
            string action = request.Path.Substring("/api/v1/git/".Length).Trim('/').ToLowerInvariant();
            if (action == "status")
            {
                ExecResult check = RunResolvedTool("git", "-C " + QuoteArgument(_workspaceRoot) + " rev-parse --is-inside-work-tree", _workspaceRoot, 8000);
                Dictionary<string, object> payload = new Dictionary<string, object>();
                if (check.ExitCode != 0)
                {
                    payload["isRepo"] = false;
                    payload["branch"] = null;
                    payload["files"] = new ArrayList();
                    payload["raw"] = check.Stderr.Trim();
                    WriteJson(stream, 200, "OK", payload, false);
                    return;
                }
                ExecResult status = RunResolvedTool("git", "-C " + QuoteArgument(_workspaceRoot) + " status --porcelain=v1 -b", _workspaceRoot, 8000);
                ExecResult branchResult = RunResolvedTool("git", "-C " + QuoteArgument(_workspaceRoot) + " rev-parse --abbrev-ref HEAD", _workspaceRoot, 8000);
                string branch = branchResult.ExitCode == 0 ? branchResult.Stdout.Trim() : string.Empty;
                ArrayList files = new ArrayList();
                string[] lines = status.Stdout.Replace("\r", string.Empty).Split('\n');
                for (int i = 0; i < lines.Length; i++)
                {
                    string line = lines[i];
                    if (line.Length < 4) continue;
                    if (line.StartsWith("##")) continue;
                    string indexState = line.Substring(0, 1);
                    string worktreeState = line.Substring(1, 1);
                    string filePath = line.Substring(3).Trim();
                    Dictionary<string, object> file = new Dictionary<string, object>();
                    file["path"] = filePath;
                    file["index"] = indexState;
                    file["worktree"] = worktreeState;
                    file["status"] = (indexState.Trim().Length > 0 ? indexState : worktreeState).Trim();
                    files.Add(file);
                }
                payload["isRepo"] = true;
                payload["branch"] = branch;
                payload["files"] = files;
                payload["raw"] = status.Stdout;
                payload["root"] = _workspaceRoot;
                WriteJson(stream, 200, "OK", payload, false);
                return;
            }
            if (action == "run")
            {
                Dictionary<string, object> body = DeserializeBody(request);
                if (body == null || !body.ContainsKey("args"))
                {
                    WriteError(stream, 400, "args array is required");
                    return;
                }
                object[] rawArgs = body["args"] as object[];
                if (rawArgs == null)
                {
                    ArrayList argList = body["args"] as ArrayList;
                    if (argList != null) rawArgs = argList.ToArray();
                }
                if (rawArgs == null || rawArgs.Length == 0 || rawArgs.Length > 24)
                {
                    WriteError(stream, 400, "args must contain 1-24 items");
                    return;
                }
                StringBuilder args = new StringBuilder();
                args.Append("-C ").Append(QuoteArgument(_workspaceRoot));
                for (int i = 0; i < rawArgs.Length; i++)
                {
                    string value = rawArgs[i] == null ? string.Empty : rawArgs[i].ToString();
                    if (value.Length > 1000 || value.IndexOf('\0') >= 0)
                    {
                        WriteError(stream, 400, "Invalid git argument");
                        return;
                    }
                    args.Append(' ').Append(QuoteArgument(value));
                }
                ExecResult result = RunResolvedTool("git", args.ToString(), _workspaceRoot, 60000);
                Dictionary<string, object> payload = new Dictionary<string, object>();
                payload["exitCode"] = result.ExitCode;
                payload["stdout"] = result.Stdout;
                payload["stderr"] = result.Stderr;
                payload["ok"] = result.ExitCode == 0;
                WriteJson(stream, 200, "OK", payload, false);
                return;
            }
            WriteError(stream, 404, "Unknown git endpoint");
        }

        private Dictionary<string, object> TunnelStatusPayload()
        {
            lock (_tunnelLock)
            {
                Dictionary<string, object> payload = new Dictionary<string, object>();
                payload["state"] = _tunnelState;
                payload["publicUrl"] = _tunnelUrl;
                payload["message"] = _tunnelMessage;
                return payload;
            }
        }

        private void HandleTunnel(NetworkStream stream, RequestData request, string path)
        {
            string action = path.Substring("/api/v1/tunnel/".Length).Trim('/').ToLowerInvariant();
            if (action == "status")
            {
                WriteJson(stream, 200, "OK", TunnelStatusPayload(), false);
                return;
            }
            if (action == "start" && request.Method.Equals("POST", StringComparison.OrdinalIgnoreCase))
            {
                bool startWorker = false;
                lock (_tunnelLock)
                {
                    if (_tunnelState != "running" && _tunnelState != "starting")
                    {
                        _tunnelState = "starting";
                        _tunnelMessage = "Starting internet tunnel…";
                        _tunnelUrl = "";
                        _tunnelVerifyingUrl = "";
                        _tunnelStopping = false;
                        startWorker = true;
                    }
                }
                if (startWorker)
                {
                    Thread worker = new Thread(TunnelWorker);
                    worker.IsBackground = true;
                    worker.Name = "OfflineMesh cloudflared tunnel";
                    worker.Start();
                }
                WriteJson(stream, 200, "OK", TunnelStatusPayload(), false);
                return;
            }
            if (action == "stop" && request.Method.Equals("POST", StringComparison.OrdinalIgnoreCase))
            {
                lock (_tunnelLock)
                {
                    _tunnelStopping = true;
                    if (_tunnelProcess != null)
                    {
                        try { _tunnelProcess.Kill(); } catch { }
                        _tunnelProcess = null;
                    }
                    _tunnelState = "idle";
                    _tunnelUrl = "";
                    _tunnelVerifyingUrl = "";
                    _tunnelMessage = "Tunnel stopped";
                }
                WriteJson(stream, 200, "OK", TunnelStatusPayload(), false);
                return;
            }
            WriteError(stream, 404, "Unknown tunnel endpoint");
        }

        private static string ComputeSha256Hex(string path)
        {
            using (var sha = System.Security.Cryptography.SHA256.Create())
            using (var stream = File.OpenRead(path))
            {
                var hashBytes = sha.ComputeHash(stream);
                return BitConverter.ToString(hashBytes).Replace("-", "").ToLowerInvariant();
            }
        }

        private static string FindCloudflared()
        {
            string localAppData = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
            string[] candidates = new string[]
            {
                Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "tools", "cloudflared.exe"),
                Path.Combine(localAppData, "OfflineMesh", "tools", "cloudflared.exe")
            };
            for (int i = 0; i < candidates.Length; i++)
            {
                if (File.Exists(candidates[i])) return candidates[i];
            }
            try
            {
                string pathEnv = Environment.GetEnvironmentVariable("PATH") ?? string.Empty;
                string[] dirs = pathEnv.Split(';');
                for (int i = 0; i < dirs.Length; i++)
                {
                    if (dirs[i].Trim().Length == 0) continue;
                    string candidate = Path.Combine(dirs[i].Trim(), "cloudflared.exe");
                    if (File.Exists(candidate)) return candidate;
                }
            }
            catch
            {
                // Ignore PATH lookup failures.
            }
            return null;
        }

        private void HandleTunnelLine(string line)
        {
            if (string.IsNullOrEmpty(line)) return;
            string trimmed = line.Trim();
            Match match = Regex.Match(trimmed, @"https://[a-zA-Z0-9-]+\.trycloudflare\.com");
            bool startVerify = false;
            lock (_tunnelLock)
            {
                if (_tunnelStopping) return;
                if (match.Success)
                {
                    if (_tunnelVerifyingUrl != match.Value)
                    {
                        _tunnelUrl = match.Value;
                        _tunnelVerifyingUrl = match.Value;
                        _tunnelState = "starting";
                        _tunnelMessage = "Tunnel created — waiting for public DNS to become reachable…";
                        startVerify = true;
                    }
                }
                else if (_tunnelState == "starting" && string.IsNullOrEmpty(_tunnelUrl) && trimmed.Length > 0)
                {
                    _tunnelMessage = trimmed.Length > 200 ? trimmed.Substring(0, 200) : trimmed;
                }
            }
            if (startVerify)
            {
                Thread verifier = new Thread(delegate() { VerifyTunnelUrl(match.Value); });
                verifier.IsBackground = true;
                verifier.Name = "OfflineMesh tunnel readiness";
                verifier.Start();
            }
        }

        private static void FlushSystemDns()
        {
            try
            {
                ProcessStartInfo info = new ProcessStartInfo("ipconfig", "/flushdns");
                info.UseShellExecute = false;
                info.CreateNoWindow = true;
                info.RedirectStandardOutput = true;
                info.RedirectStandardError = true;
                using (Process p = Process.Start(info))
                {
                    if (p != null)
                    {
                        try { p.StandardOutput.ReadToEnd(); } catch { }
                        p.WaitForExit(4000);
                    }
                }
            }
            catch
            {
                // Best-effort; DNS may still resolve on its own.
            }
        }

        /// <summary>
        /// A fresh trycloudflare hostname can take a few seconds to appear in
        /// the local DNS resolver. Wait until https://host/health actually
        /// responds before reporting the tunnel as running, so the first
        /// invite/signaling request doesn't fail with "Failed to fetch".
        /// </summary>
        private void VerifyTunnelUrl(string url)
        {
            string host;
            try { host = new Uri(url).Host; } catch { return; }
            FlushSystemDns();
            int attempts = 60;
            for (int attempt = 0; attempt < attempts; attempt++)
            {
                lock (_tunnelLock)
                {
                    if (_tunnelStopping || _tunnelUrl != url) return;
                }
                if (attempt > 0 && attempt % 12 == 0) FlushSystemDns();
                List<string> ips = ResolveHostForTunnel(host);
                if (ips.Count > 0)
                {
                    int statusCode;
                    string body;
                    if (TryCurlJsonRequest(
                        url + "/health",
                        "GET",
                        null,
                        host,
                        ips[0],
                        out statusCode,
                        out body) &&
                        statusCode >= 200 && statusCode < 500)
                    {
                        lock (_tunnelLock)
                        {
                            if (_tunnelStopping || _tunnelUrl != url) return;
                            _tunnelState = "running";
                            _tunnelMessage = "Internet tunnel active";
                        }
                        return;
                    }
                }
                Thread.Sleep(1000);
            }
            lock (_tunnelLock)
            {
                if (!_tunnelStopping && _tunnelUrl == url && _tunnelState != "running")
                {
                    _tunnelState = "error";
                    _tunnelMessage =
                        "Tunnel URL was created but did not become reachable (public DNS timeout). Try starting it again.";
                    _tunnelUrl = "";
                    _tunnelVerifyingUrl = "";
                    if (_tunnelProcess != null)
                    {
                        try { _tunnelProcess.Kill(); } catch { }
                        _tunnelProcess = null;
                    }
                }
            }
        }
        private void TunnelWorker()
        {
            try
            {
                string exe = FindCloudflared();
                if (exe == null)
                {
                    string dir = Path.Combine(
                        Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                        "OfflineMesh",
                        "tools");
                    Directory.CreateDirectory(dir);
                    string target = Path.Combine(dir, "cloudflared.exe");
                    lock (_tunnelLock)
                    {
                        if (!_tunnelStopping)
                        {
                            _tunnelState = "starting";
                            _tunnelMessage = "Downloading cloudflared (one-time, ~55 MB)…";
                        }
                    }
                    try
                    {
                        ServicePointManager.SecurityProtocol = (SecurityProtocolType)(3072 | 768 | 192);
                    }
                    catch
                    {
                        // Older runtime: use the default protocol.
                    }
                    string temp = target + ".download";
                    using (WebClient client = new WebClient())
                    {
                        client.Headers.Add("User-Agent", "OfflineMesh");
                        client.DownloadFile(
                            "https://github.com/cloudflare/cloudflared/releases/download/" +
                            CloudflaredVersion + "/cloudflared-windows-amd64.exe",
                            temp);
                    }
                    // Reject a downloaded binary whose SHA-256 doesn't match the
                    // pinned release digest before it ever gets executed.
                    string computedHash = ComputeSha256Hex(temp);
                    if (!computedHash.Equals(CloudflaredWindowsAmd64Sha256, StringComparison.OrdinalIgnoreCase))
                    {
                        try { File.Delete(temp); } catch { }
                        throw new InvalidOperationException(
                            "Downloaded cloudflared failed SHA-256 verification (expected " +
                            CloudflaredWindowsAmd64Sha256 + ", got " + computedHash + ").");
                    }
                    File.WriteAllText(target + ".sha256", computedHash);
                    if (File.Exists(target)) File.Delete(target);
                    File.Move(temp, target);
                    exe = target;
                }

                lock (_tunnelLock)
                {
                    if (_tunnelStopping) return;
                    _tunnelState = "starting";
                    _tunnelMessage = "Opening secure internet tunnel…";
                }

                // Verify the pinned SHA-256 of the existing binary before every
                // run, so a swapped/tampered cloudflared.exe is never executed.
                    string existingHash = ComputeSha256Hex(exe);
                if (!existingHash.Equals(CloudflaredWindowsAmd64Sha256, StringComparison.OrdinalIgnoreCase))
                {
                    lock (_tunnelLock)
                    {
                        _tunnelState = "error";
                        _tunnelMessage =
                            "cloudflared integrity check failed (pinned v" + CloudflaredVersion +
                            " SHA-256 mismatch). Delete " + exe + " and try again.";
                        _tunnelUrl = "";
                    }
                    return;
                }

                ProcessStartInfo info = new ProcessStartInfo();
                info.FileName = exe;
                info.Arguments = "tunnel --url http://localhost:" + _actualPort.ToString(CultureInfo.InvariantCulture) +
                    " --no-autoupdate --protocol http2";
                info.UseShellExecute = false;
                info.CreateNoWindow = true;
                info.RedirectStandardError = true;
                info.RedirectStandardOutput = true;
                Process process = new Process();
                process.StartInfo = info;
                process.ErrorDataReceived += delegate(object sender, DataReceivedEventArgs e) { HandleTunnelLine(e.Data); };
                process.OutputDataReceived += delegate(object sender, DataReceivedEventArgs e) { HandleTunnelLine(e.Data); };
                process.Start();
                lock (_tunnelLock)
                {
                    if (_tunnelStopping)
                    {
                        try { process.Kill(); } catch { }
                        return;
                    }
                    _tunnelProcess = process;
                }
                process.BeginErrorReadLine();
                process.BeginOutputReadLine();
                process.WaitForExit();
                lock (_tunnelLock)
                {
                    if (_tunnelProcess == process) _tunnelProcess = null;
                    if (!_tunnelStopping && _tunnelState == "running")
                    {
                        _tunnelState = "error";
                        _tunnelMessage = "Tunnel closed unexpectedly. Try starting it again.";
                        _tunnelUrl = "";
                    }
                }
            }
            catch (Exception ex)
            {
                lock (_tunnelLock)
                {
                    if (!_tunnelStopping)
                    {
                        _tunnelState = "error";
                        _tunnelMessage = "Tunnel failed: " + ex.Message;
                        _tunnelUrl = "";
                    }
                }
            }
        }

        /// <summary>
        /// Verifies the X-OfflineMesh-Token header for mutating/sensitive endpoints.
        /// Returns true when the request is authorized; writes a 401 and returns
        /// false when the token is missing or wrong.
        /// </summary>
        private bool HasValidApiToken(RequestData request)
        {
            string token;
            return request.Headers.TryGetValue("X-OfflineMesh-Token", out token) &&
                !string.IsNullOrEmpty(token) &&
                token.Equals(_apiToken, StringComparison.Ordinal);
        }

        /// <summary>
        /// Guest browser terminal authorization: a valid, answered (joined)
        /// invite code is required. When the request arrives on loopback (via
        /// the cloudflared tunnel), the Origin must match the active tunnel host
        /// so random localhost websites cannot use a leaked code.
        /// </summary>
        private bool IsAuthorizedGuestTerminal(RequestData request, bool isLoopback)
        {
            string code;
            if (!request.Headers.TryGetValue("X-OfflineMesh-Invite", out code)) return false;
            code = (code ?? string.Empty).Trim().ToUpperInvariant();
            if (!Regex.IsMatch(code, "^[A-Z]{6}$")) return false;
            lock (_collabLock)
            {
                PruneInvites();
                CollabInvite invite;
                if (!_collabInvites.TryGetValue(code, out invite)) return false;
                if (string.IsNullOrEmpty(invite.AnswerSdp)) return false;
                // Keep an actively used session alive (sliding TTL).
                invite.ExpiresAt = DateTime.UtcNow.AddMinutes(30);
            }
            if (isLoopback)
            {
                string origin;
                if (request.Headers.TryGetValue("Origin", out origin) && !string.IsNullOrEmpty(origin))
                {
                    string tunnelUrl;
                    lock (_tunnelLock) { tunnelUrl = _tunnelUrl; }
                    if (string.IsNullOrEmpty(tunnelUrl)) return false;
                    try
                    {
                        return new Uri(origin).Host.Equals(new Uri(tunnelUrl).Host, StringComparison.OrdinalIgnoreCase);
                    }
                    catch
                    {
                        return false;
                    }
                }
            }
            return true;
        }

        private bool CheckApiToken(NetworkStream stream, RequestData request)
        {
            string token;
            if (!request.Headers.TryGetValue("X-OfflineMesh-Token", out token) ||
                string.IsNullOrEmpty(token) ||
                !token.Equals(_apiToken, StringComparison.Ordinal))
            {
                WriteError(stream, 401, "Missing or invalid OfflineMesh API token.");
                return false;
            }
            return true;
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
            lock (_tunnelLock)
            {
                _tunnelStopping = true;
                if (_tunnelProcess != null)
                {
                    try { _tunnelProcess.Kill(); } catch { }
                    _tunnelProcess = null;
                }
            }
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

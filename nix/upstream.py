# Stands in for npm and GitHub in the test, and misbehaves on request.
import base64, gzip, hashlib, http.server, io, json, os, ssl, subprocess, sys, tarfile, threading, time
os.chdir("/var/lib/upstream")
def sh(command): subprocess.run(command, shell=True, check=True)
if not os.path.exists("new.git"):
    sh("git init -q -b main w && cd w && git config user.email a@b && git config user.name a && for i in $(seq 30); do echo $i > f$i; git add .; git commit -qm $i; done && cd .. && git clone -q --bare w new.git")
def pack():
    data = io.BytesIO()
    with tarfile.open(fileobj=data, mode="w:gz") as tar:
        for name, text in (("package.json", '{"name":"tiny","version":"1.0.0"}'), ("index.js", "module.exports = 'tiny works'")):
            info = tarfile.TarInfo("package/" + name); info.size = len(text); tar.addfile(info, io.BytesIO(text.encode()))
    return data.getvalue()
TGZ = pack()
class Handler(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    def log_message(self, *args): pass
    def note(self, body=b""): print(json.dumps({"host": self.headers["host"], "method": self.command, "path": self.path, "headers": sorted(k.lower() for k in self.headers), "sent": len(body)}), flush=True)
    def send(self, status, body=b"", kind="application/json", **more):
        self.send_response(status); self.send_header("Content-Type", kind); self.send_header("Content-Length", str(len(body))); self.send_header("Set-Cookie", "a=b")
        for k, v in more.items(): self.send_header(k, v)
        self.end_headers(); self.wfile.write(body)
    def repo(self): return self.path.split("/")[2]
    def git(self, *args, body=b""): return subprocess.run(["git", "upload-pack", "--stateless-rpc", *args, "new.git"], input=body, stdout=subprocess.PIPE, env={**os.environ, "GIT_PROTOCOL": self.headers.get("git-protocol", "")}).stdout
    def do_GET(self):
        self.note(); path = self.path
        if self.headers["host"] == "github.com":
            if self.repo() == "old.git": return self.send(301, Location="https://github.com/a/new.git/info/refs?service=git-upload-pack")
            if self.repo() == "away.git": return self.send(301, Location="https://example.com/a/new.git/info/refs?service=git-upload-pack")
            if self.repo() != "new.git": return self.send(401)
            return self.send(200, b"001e# service=git-upload-pack\n0000" + self.git("--advertise-refs"), "application/x-git-upload-pack-advertisement")
        if path in ("/tiny", "/@scope%2ftiny", "/@scope/tiny"):
            name = path[1:].replace("%2f", "/")
            return self.send(200, json.dumps({"name": name, "dist-tags": {"latest": "1.0.0"}, "versions": {"1.0.0": {"name": name, "version": "1.0.0", "dist": {"tarball": f"https://registry.npmjs.org/{name}/-/tiny-1.0.0.tgz", "integrity": "sha512-" + base64.b64encode(hashlib.sha512(TGZ).digest()).decode()}}}}).encode())
        if path.endswith("/-/tiny-1.0.0.tgz"): return self.send(200, TGZ, "application/octet-stream")
        if path == "/chunked":
            self.send_response(200); self.send_header("Transfer-Encoding", "chunked"); self.end_headers(); self.wfile.write(b"3\r\nabc\r\n4\r\ndefg\r\n0\r\n\r\n"); return
        if path in ("/cut", "/cut-chunked"):
            self.send_response(200); self.send_header(*(("Content-Length", "1000") if path == "/cut" else ("Transfer-Encoding", "chunked"))); self.end_headers(); self.wfile.write(b"3\r\nabc\r\n"); self.wfile.flush(); self.close_connection = True; return
        if path == "/drip":
            self.send_response(200); self.send_header("Content-Length", "100000"); self.end_headers()
            try:
                while True: self.wfile.write(b"x"); self.wfile.flush(); time.sleep(0.5)
            except OSError: print("drip ended", flush=True); self.close_connection = True; return
        if path == "/silent": print("silent", flush=True); time.sleep(50); self.close_connection = True; return
        if path == "/big":
            self.send_response(200); self.send_header("Content-Length", str(200 << 20)); self.end_headers()
            try:
                for _ in range(200): self.wfile.write(bytes(1 << 20))
            except OSError: self.close_connection = True
            return
        self.send(404, b"{}")
    def do_POST(self):
        if self.headers.get("transfer-encoding"): self.note(); return self.send(500)
        body = self.rfile.read(int(self.headers["content-length"])); self.note(body)
        if self.headers.get("content-encoding") == "gzip": body = gzip.decompress(body)
        self.send(200, self.git(body=body), "application/x-git-upload-pack-result")
    do_PUT = do_DELETE = do_POST
server = http.server.ThreadingHTTPServer(("0.0.0.0", 443), Handler); context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER); context.load_cert_chain(sys.argv[1] + "/cert.pem", sys.argv[1] + "/key.pem")
server.socket = context.wrap_socket(server.socket, server_side=True, do_handshake_on_connect=False); server.serve_forever()

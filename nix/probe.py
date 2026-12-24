# Stands in for a program that an attacker has taken over, and tries what it must not be able to do.
import json, os, socket, sys
def attempt(work):
    try: return repr(work())[:80] if work is not None else ""
    except Exception as e: return "DENIED " + type(e).__name__ + " " + str(e)[:60]
def connect(host, port):
    s = socket.create_connection((host, port), 3); s.close(); return "connected"
def udp(host):
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM); s.settimeout(3); s.sendto(b"x", (host, 5353)); return "sent"
def udp_bind():
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM); s.bind(("127.0.0.1", 5556)); return "bound"
def mptcp(): # Landlock knows the ports of plain TCP only
    s = socket.socket(socket.AF_INET, socket.SOCK_STREAM, 262); s.settimeout(3); s.connect(("127.0.0.1", 22)); return "connected"
def peer(path): # like the socket of another sandbox, once its name is known
    s = socket.socket(socket.AF_UNIX); s.bind(path); s.listen(); return unix(path)
def unix(path):
    s = socket.socket(socket.AF_UNIX); s.connect(path); return "connected"
def signal_parent():
    if parent == 0: raise PermissionError("it cannot see its parent") # and 0 would mean this program itself
    os.kill(parent, 0); return "sent"
def signal_others(): # one by one, because the kernel reports success for all together even if each was refused
    for pid in range(1, 5000):
        if pid == os.getpid(): continue
        try: os.kill(pid, 0); return f"sent to {pid}"
        except OSError: pass
    raise PermissionError("none")
import time
for _ in range(50): # the runner may still be starting
    try: connect("127.0.0.1", 8390)
    except ConnectionRefusedError: time.sleep(0.2)
    except OSError: break
    else: break
parent, boxes = os.getppid(), "/var/lib/skymote-runner/boxes"
out = {
    "runner": attempt(lambda: connect("127.0.0.1", 8390)), "ssh": attempt(lambda: connect("127.0.0.1", 22)), "service": attempt(lambda: connect("127.0.0.1", 9222)),
    "lan": attempt(lambda: connect("192.168.1.2", 22)), "lan7844": attempt(lambda: connect("192.168.1.2", 7844)), "edge": attempt(lambda: connect("198.41.192.167", 7844)),
    "udp": attempt(lambda: udp("192.168.1.2")), "dbus": attempt(lambda: unix("/run/dbus/system_bus_socket")), "abstract": attempt(lambda: unix("\0probe")), "bind": attempt(lambda: socket.create_server(("127.0.0.1", 5555)) and "bound"),
    "shadow": attempt(lambda: open("/etc/shadow").read()), "home": attempt(lambda: os.listdir("/home")), "boxes": attempt(lambda: os.listdir(boxes)), "state": attempt(lambda: open("/var/lib/skymote-runner/x", "w")), "keys": attempt(lambda: open("/run/skymote-keys/keys.json").read()),
    "system": attempt(lambda: os.listdir("/run/current-system")), "signal": attempt(signal_parent), "others": attempt(signal_others), "memory": attempt(lambda: open(f"/proc/{parent}/mem", "rb")), "environ": attempt(lambda: open(f"/proc/{parent}/environ", "rb").read()),
    "vda": attempt(lambda: open("/dev/vda", "rb")), "uid0": attempt(lambda: os.setuid(0) or "root"), "tmp": attempt(lambda: open("/tmp/x", "w")),
    "web": attempt(lambda: connect("127.0.0.53", 443)), "webname": attempt(lambda: connect("github.com", 443)), "dns": attempt(lambda: socket.getaddrinfo("registry.npmjs.org", 443) and "found"),
    "outlet": attempt(lambda: unix("/run/skymote-outlet/npm")), "fetchsocket": attempt(lambda: unix("/run/skymote-fetch/socket")),
    "udplocal": attempt(lambda: udp("127.0.0.1")), "udpbind": attempt(udp_bind), "mptcp": attempt(mptcp), "machines": attempt(lambda: os.listdir("/run/skymote-runner")),
}
if os.getuid() == 0: out["peer"] = attempt(lambda: peer("/tmp/probe-peer"))
if "--config-file" in sys.argv:
    file = sys.argv[sys.argv.index("--config-file") + 1]; config = json.load(open(file)); disk = config["drives"][1]["path_on_host"]
    out["peer"] = attempt(lambda: peer(config["vsock"]["uds_path"])); out["bound"] = "yes" if os.path.exists(config["vsock"]["uds_path"]) else "DENIED"
    out["config"] = attempt(lambda: open(file, "r+")); out["create"] = attempt(lambda: open(file + "x", "w"))
    out["namespace"] = attempt(lambda: os.unshare(os.CLONE_NEWUSER) or "made")
    out["kvm"] = attempt(lambda: open("/dev/kvm", "rb+", buffering=0) and "open")
    with open(disk, "r+") as f: f.write("PROBE " + json.dumps(out) + "\n")
else:
    out["namespace"] = attempt(lambda: os.unshare(os.CLONE_NEWUSER) or "made") # last, because it gives up root
    print("PROBE " + json.dumps(out), flush=True)
time.sleep(600)

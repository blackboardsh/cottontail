# Test servers for cottontail. Usage: python3 servers.py <http-stream|http-stall|echo|websocket>
# Prints the listening port on the first line of stdout, then serves forever.
import base64, hashlib, http.server, socket, socketserver, struct, sys, threading, time

mode = sys.argv[1]

class Server(socketserver.ThreadingMixIn, socketserver.TCPServer):
    daemon_threads = True
    allow_reuse_address = True

class Stream(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    def log_message(self, *a): pass
    def do_GET(self):
        # Chunked body; chunks are spaced out so the client sees them separately.
        self.send_response(200)
        self.send_header("Content-Type", "text/plain")
        self.send_header("Transfer-Encoding", "chunked")
        self.end_headers()
        count = 3 if self.path == "/stream" else 1000
        for i in range(count):
            data = f"chunk {i}\n".encode()
            try:
                self.wfile.write(b"%x\r\n%s\r\n" % (len(data), data))
                self.wfile.flush()
            except (BrokenPipeError, ConnectionResetError):
                return
            time.sleep(0.05)
        self.wfile.write(b"0\r\n\r\n")

class Stall(socketserver.BaseRequestHandler):
    def handle(self):
        data = b""
        while b"\r\n\r\n" not in data:
            chunk = self.request.recv(4096)
            if not chunk: return
            data += chunk
        path = data.split(b" ")[1]
        if path == b"/ok":
            self.request.sendall(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok")
            return
        if path != b"/headers":
            self.request.sendall(b"HTTP/1.1 200 OK\r\nContent-Length: 100\r\n\r\n")
        # The peer stays connected until the client cancels the exchange.
        try:
            while self.request.recv(4096): pass
        except ConnectionResetError:
            pass

class Echo(socketserver.BaseRequestHandler):
    def handle(self):
        while True:
            data = self.request.recv(65536)
            if not data: return
            self.request.sendall(data)

def recv_exact(sock, n):
    buf = b""
    while len(buf) < n:
        part = sock.recv(n - len(buf))
        if not part: raise EOFError
        buf += part
    return buf

def send_frame(sock, opcode, payload, fin=True):
    head = bytes([(0x80 if fin else 0) | opcode])
    n = len(payload)
    if n < 126: head += bytes([n])
    elif n < 65536: head += bytes([126]) + struct.pack(">H", n)
    else: head += bytes([127]) + struct.pack(">Q", n)
    sock.sendall(head + payload)

class WebSocket(socketserver.BaseRequestHandler):
    def handle(self):
        sock = self.request
        data = b""
        while b"\r\n\r\n" not in data:
            data += sock.recv(4096)
        lines = data.split(b"\r\n\r\n")[0].decode().split("\r\n")
        headers = {k.strip().lower(): v.strip() for k, v in (l.split(":", 1) for l in lines[1:])}
        accept = base64.b64encode(hashlib.sha1((headers["sec-websocket-key"] + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").encode()).digest()).decode()
        resp = "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: " + accept + "\r\n"
        if "sec-websocket-protocol" in headers:
            resp += "Sec-WebSocket-Protocol: " + headers["sec-websocket-protocol"].split(",")[0].strip() + "\r\n"
        sock.sendall((resp + "\r\n").encode())
        try:
            while True:
                b0, b1 = recv_exact(sock, 2)
                opcode, n = b0 & 0x0F, b1 & 0x7F
                assert b1 & 0x80, "client frames must be masked"
                if n == 126: n = struct.unpack(">H", recv_exact(sock, 2))[0]
                elif n == 127: n = struct.unpack(">Q", recv_exact(sock, 8))[0]
                mask = recv_exact(sock, 4)
                payload = bytes(b ^ mask[i % 4] for i, b in enumerate(recv_exact(sock, n)))
                if opcode == 8:
                    send_frame(sock, 8, payload)
                    return
                if opcode == 9:
                    send_frame(sock, 10, payload)
                    continue
                if opcode == 1 and payload == b"fragmented":
                    send_frame(sock, 1, b"frag", fin=False)
                    send_frame(sock, 9, b"ping")
                    send_frame(sock, 0, b"mented")
                    continue
                if opcode == 1 and payload == b"bye":
                    send_frame(sock, 8, struct.pack(">H", 4000) + b"server bye")
                    continue
                send_frame(sock, opcode, payload)
        except EOFError:
            return

handler = {"http-stream": Stream, "http-stall": Stall, "echo": Echo, "websocket": WebSocket}[mode]
server = Server(("127.0.0.1", 0), handler)
print(server.server_address[1], flush=True)
server.serve_forever()

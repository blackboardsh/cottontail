# Reports when a client reaches its connection/upgrade, then waits for EOF.
import socket
import sys

mode = sys.argv[1]
with socket.socket() as server:
    server.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    server.bind(("127.0.0.1", 0))
    server.listen(1)
    print(server.getsockname()[1], flush=True)
    with server.accept()[0] as client:
        client.settimeout(10)
        data = b""
        try:
            while True:
                chunk = client.recv(4096)
                if not chunk:
                    raise EOFError("client closed before request")
                data += chunk
                if mode == "handshake" or b"\r\n\r\n" in data:
                    break
            print("waiting", flush=True)
            while client.recv(4096):
                pass
        except ConnectionResetError:
            pass
        print("closed", flush=True)

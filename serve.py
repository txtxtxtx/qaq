import http.server
import socketserver
import os

PORT = 3000
DIR = r"c:\Users\tx_home\WorkBuddy\20260327235751"
os.chdir(DIR)

Handler = http.server.SimpleHTTPRequestHandler

with socketserver.TCPServer(("0.0.0.0", PORT), Handler) as httpd:
    print(f"Server started on port {PORT}")
    print(f"Local:   http://localhost:{PORT}")
    print(f"LAN:     http://192.168.0.2:{PORT}")
    httpd.serve_forever()

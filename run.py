"""
One-click launcher: serves the map, opens it in your browser, and keeps the
data fresh (downloads new hourly digests in the background).

Close this window (or press Ctrl+C) to stop.
"""
import functools
import http.server
import os
import socket
import sys
import threading
import time
import webbrowser

ROOT = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, ROOT)
import fetch  # noqa: E402
import guides  # noqa: E402

HOURS = 168  # 7 days of history
PREFERRED_PORT = 8765


def free_port(preferred):
    for port in [preferred] + list(range(preferred + 1, preferred + 20)):
        with socket.socket() as s:
            try:
                s.bind(("127.0.0.1", port))
                return port
            except OSError:
                continue
    return 0


class QuietHandler(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def send_head(self):
        # Never serve the YouTube key (or other private files) to the browser.
        name = self.path.split("?", 1)[0].rstrip("/").rsplit("/", 1)[-1].lower()
        if name.endswith((".txt", ".py", ".bat")) or "cache" in name:
            self.send_error(404)
            return None
        # No YouTube key means no guides file yet: answer "nothing" instead of an error.
        if name == "guides.json" and not os.path.exists(self.translate_path(self.path)):
            self.send_response(204)
            self.end_headers()
            return None
        return super().send_head()

    def end_headers(self):
        # Always revalidate, so the browser never shows a stale page or stale data after an update.
        self.send_header("Cache-Control", "no-cache")
        super().end_headers()


def updater(first_done):
    while True:
        try:
            fetch.run_once(HOURS)
        except Exception as e:
            print(f"Update failed ({e}); will retry later.", flush=True)
        try:
            guides.update()
        except Exception as e:
            print(f"Guide search failed ({e}); will retry later.", flush=True)
        first_done.set()
        sleep = 3600 - (time.time() % 3600) + 300  # 5 min past the next hour
        print(f"Next update in {int(sleep // 60)} min. Leave this window open.", flush=True)
        time.sleep(sleep)


def main():
    os.chdir(ROOT)
    have_data = os.path.exists(os.path.join(ROOT, "data", "market.json"))
    first_done = threading.Event()
    threading.Thread(target=updater, args=(first_done,), daemon=True).start()
    if not have_data:
        print("First run: downloading market history, this takes a minute or two ...", flush=True)
        first_done.wait()

    port = free_port(PREFERRED_PORT)
    handler = functools.partial(QuietHandler, directory=ROOT)
    server = http.server.ThreadingHTTPServer(("127.0.0.1", port), handler)
    url = f"http://127.0.0.1:{server.server_port}/"
    print(f"\nExiled Street is running at {url}\nClose this window to stop.\n", flush=True)
    webbrowser.open(url)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()

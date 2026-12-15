# /// script
# requires-python = ">=3.11"
# dependencies = [
#     "tornado>=6.6.2",
# ]
# ///
"""Same-origin dev server for the prototype.

MOD-UI's /websocket rejects WebSocket connections whose Origin host differs
from the Host header (Tornado default check_origin). Serving the page from
this server and proxying everything to MOD with the browser's Host header
keeps origin == host, so the browser can talk to MOD directly.

Run:  uv run prototype/serve.py [--port 8080] [--mod 127.0.0.1:18181]
"""
import argparse, json, os
import tornado.httpclient, tornado.ioloop, tornado.web, tornado.websocket

HERE = os.path.dirname(os.path.abspath(__file__))
MOD = "127.0.0.1:18181"


class Index(tornado.web.RequestHandler):
    def get(self):
        path = os.path.join(HERE, "public", "index.html")
        if not os.path.exists(path):
            raise tornado.web.HTTPError(503, "not built: run `npm install && npm run build` in prototype/")
        with open(path, "rb") as f:
            self.set_header("Content-Type", "text/html; charset=utf-8")
            self.set_header("Cache-Control", "no-cache")
            self.write(f.read())


class Bundle(tornado.web.StaticFileHandler):
    """public/app.js, app.css (+ .map): the bundled client. The URL carries a content hash (?v=), so no-cache is enough."""
    def set_extra_headers(self, path):
        self.set_header("Cache-Control", "no-cache")


_release = None


async def mod_release():
    """MOD redirects `/` to `/?v=<release>` and rejects other values."""
    global _release
    if _release is None:
        resp = await tornado.httpclient.AsyncHTTPClient().fetch(f"http://{MOD}/system/info", raise_error=False)
        _release = json.loads(resp.body).get("release", "") if resp.code == 200 else ""
    return _release


class Page(tornado.web.RequestHandler):
    """Serve another prototype page from this folder (e.g. modgui.html)."""

    def get(self, name):
        path = os.path.join(HERE, name)
        if not os.path.isfile(path):
            raise tornado.web.HTTPError(404)
        with open(path, "rb") as f:
            self.set_header("Content-Type", "text/html; charset=utf-8")
            self.write(f.read())


class Proxy(tornado.web.RequestHandler):
    async def upstream(self, path):
        url = f"http://{MOD}/{path}"
        if self.request.query:
            url += "?" + self.request.query
        return url

    async def get(self, path):
        url = await self.upstream(path)
        # keep the browser's Host so MOD sees same-origin
        resp = await tornado.httpclient.AsyncHTTPClient().fetch(
            url, headers={"Host": self.request.host}, raise_error=False, follow_redirects=False)
        self.set_status(resp.code)
        for h in ("Content-Type", "Location"):
            if resp.headers.get(h):
                self.set_header(h, resp.headers.get(h))
        if resp.body:
            self.write(resp.body)


    async def post(self, path):
        url = await self.upstream(path)
        headers = {"Host": self.request.host}
        for h in ("Content-Type", "X-Upload-Config"):
            if self.request.headers.get(h):
                headers[h] = self.request.headers.get(h)
        resp = await tornado.httpclient.AsyncHTTPClient().fetch(
            url, method="POST", body=self.request.body, headers=headers, raise_error=False,
            request_timeout=120)
        self.set_status(resp.code)
        if resp.headers.get("Content-Type"):
            self.set_header("Content-Type", resp.headers.get("Content-Type"))
        if resp.body:
            self.write(resp.body)


class ModProxy(Proxy):
    """The official MOD web UI under /_mod/ (relative asset URLs resolve below this prefix)."""

    async def upstream(self, path):
        if not path and not self.request.query:
            return f"http://{MOD}/?v={await mod_release()}"
        return await super().upstream(path)


class WsProxy(tornado.websocket.WebSocketHandler):
    def check_origin(self, origin):
        return True

    async def open(self):
        req = tornado.httpclient.HTTPRequest(
            f"ws://{MOD}/websocket",
            headers={"Host": self.request.host, "Origin": f"http://{self.request.host}"})
        self.upstream = await tornado.websocket.websocket_connect(
            req, on_message_callback=self._from_mod)

    def _from_mod(self, msg):
        if msg is None:
            self.close()
        else:
            self.write_message(msg)

    async def on_message(self, msg):
        if self.upstream:
            self.upstream.write_message(msg)

    def on_close(self):
        if self.upstream:
            self.upstream.close()


def make_app():
    return tornado.web.Application([
        (r"/", Index),
        (r"/index\.html", Index),
        (r"/(app\.(?:js|css)(?:\.map)?)", Bundle, {"path": os.path.join(HERE, "public")}),
        (r"/(modgui(?:-embed)?\.html)", Page),
        (r"/websocket", WsProxy),
        (r"/_mod/(.*)", ModProxy),
        (r"/(.*)", Proxy),
    ])


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--port", type=int, default=8080)
    ap.add_argument("--mod", default=MOD)
    ns = ap.parse_args()
    MOD = ns.mod
    make_app().listen(ns.port, address="0.0.0.0", max_buffer_size=200*1024*1024)
    print(f"prototype on :{ns.port} -> MOD {MOD}", flush=True)
    tornado.ioloop.IOLoop.current().start()

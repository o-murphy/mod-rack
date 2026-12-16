"""
WebSocket server of the router: the router's configuration (whitelist, routing mode, hardware).

Everything else a client needs (slot order, parameters, bypass, thumbnails, the list of plugins, moving a slot) it takes from MOD itself.

Run with: python -m mod_rack.ws_server
"""

import asyncio
import json
import logging
import argparse

# import sys
import threading
from pathlib import Path

import websockets
from websockets.asyncio.server import ServerConnection

from pydantic import ValidationError

from mod_rack.schema.config import Config, HardwareConfig, PluginConfig, RackConfig, RoutingMode
from mod_rack.rack import OrchestratorMode, Rack
from mod_rack.mod_client import DEFAULT_SERVER_URL
from mod_rack.logger import logger


__all__ = ["main", "ArgNamespace", "get_argparser", "RackWSServer"]


_log = logger.getChild(__name__)


BASE_PATH = Path(__file__).parent
DEFAULT_CONFIG_PATH = BASE_PATH / "assets" / "config_example.toml"


class RackWSServer:
    """
    WebSocket server that exposes the router configuration to clients.

    Protocol:
        Client -> Server:
            {"cmd": "config_get"}
            {"cmd": "config_set" | "plugin_allow" | "plugin_deny" | "plugin_set" | "config_save", ...}

        Server -> Client:
            {"event": "config", ...}
    """

    def __init__(
        self,
        rack: Rack,
        host: str = "0.0.0.0",
        port: int = 9000,
        config_path: Path | None = None,
    ):
        self.rack = rack
        self.config_path = config_path
        self._dirty = False  # config changed since it was loaded / last saved
        self._restart_required = False  # hardware settings are read once at startup
        self.host = host
        self.port = port
        self._clients: set[ServerConnection] = set()
        self._loop: asyncio.AbstractEventLoop | None = None
        self._server_task: asyncio.Task | None = None

    # ------------------------------------------------------------------
    # Router configuration (whitelist, routing mode, hardware)
    # ------------------------------------------------------------------

    def _can_save(self) -> bool:
        # never overwrite the bundled example config
        return self.config_path is not None and self.config_path.resolve() != DEFAULT_CONFIG_PATH.resolve()

    def _config_payload(self, error: str | None = None) -> dict:
        cfg = self.rack.config
        return {
            "event": "config",
            "path": str(self.config_path) if self.config_path else None,
            "can_save": self._can_save(),
            "dirty": self._dirty,
            "restart_required": self._restart_required,
            "mode": self.rack.mode.name,
            "routing_modes": [m.value for m in RoutingMode],
            "rack": cfg.rack.model_dump(mode="json"),
            "hardware": cfg.hardware.model_dump(mode="json"),
            "plugins": [p.model_dump(mode="json") for p in cfg.plugins],
            "error": error,
        }

    def _apply_config_cmd(self, cmd: str, msg: dict) -> str | None:
        """Apply a config command; returns an error text or None. Runs in the WS loop thread."""
        cfg = self.rack.config
        try:
            if cmd == "config_set":
                if "rack" in msg:
                    new_rack = RackConfig.model_validate({**cfg.rack.model_dump(), **msg["rack"]})
                    mode_changed = new_rack.routing_mode != cfg.rack.routing_mode
                    cfg.rack = new_rack
                    if mode_changed:  # re-route the graph for the new mode
                        threading.Thread(target=self.rack.reconnect_seamless, daemon=True).start()
                if "hardware" in msg:
                    cfg.hardware = HardwareConfig.model_validate({**cfg.hardware.model_dump(), **msg["hardware"]})
                    self._restart_required = True

            elif cmd == "plugin_allow":
                plugin = PluginConfig.model_validate(msg["plugin"])
                if cfg.get_plugin_by_uri(plugin.uri):
                    return None
                cfg.plugins.append(plugin)

            elif cmd == "plugin_deny":
                uri = msg["uri"]
                before = len(cfg.plugins)
                cfg.plugins[:] = [p for p in cfg.plugins if p.uri != uri]
                if len(cfg.plugins) == before:
                    return None

            elif cmd == "plugin_set":
                current = cfg.get_plugin_by_uri(msg["uri"])
                if current is None:
                    return f"plugin not in whitelist: {msg['uri']}"
                updated = PluginConfig.model_validate({**current.model_dump(), **msg["fields"], "uri": current.uri})
                cfg.plugins[cfg.plugins.index(current)] = updated

            elif cmd == "config_save":
                if not self._can_save():
                    return "config path is not set (or is the bundled example); start the router with --config <file>"
                assert self.config_path is not None
                self.config_path.write_text(cfg.to_toml(), encoding="utf-8")
                self._dirty = False
                _log.info("[RACK WS] config saved to %s", self.config_path)
                return None
        except (ValidationError, KeyError, TypeError) as err:
            return f"{cmd}: {err}"

        if cmd != "config_save":
            self._dirty = True
        return None

    async def _broadcast(self, message: str) -> None:
        """Send message to all connected clients."""
        if not self._clients:
            return

        dead = set()
        for ws in self._clients:
            try:
                await ws.send(message)
            except websockets.ConnectionClosed:
                dead.add(ws)

        self._clients -= dead

    async def _handle_client(self, websocket: ServerConnection) -> None:
        """Handle a single client connection."""
        self._clients.add(websocket)
        _log.debug("[RACK WS] Client connected: %s", websocket.remote_address)

        # Send the current configuration on connect
        await websocket.send(json.dumps(self._config_payload()))

        try:
            async for raw in websocket:
                try:
                    msg = json.loads(raw)
                    cmd = msg.get("cmd")

                    if cmd == "config_get":
                        await websocket.send(json.dumps(self._config_payload()))

                    elif cmd in ("config_set", "plugin_allow", "plugin_deny", "plugin_set", "config_save"):
                        error = self._apply_config_cmd(cmd, msg)
                        if error:
                            await websocket.send(json.dumps(self._config_payload(error)))
                        else:
                            await self._broadcast(json.dumps(self._config_payload()))

                    else:
                        await websocket.send(json.dumps({"error": f"unknown cmd: {cmd}"}))

                except json.JSONDecodeError:
                    await websocket.send(json.dumps({"error": "invalid json"}))

        except websockets.ConnectionClosed:
            pass
        finally:
            self._clients.discard(websocket)
            _log.debug("[RACK WS] Client disconnected: %s", websocket.remote_address)

    async def _run_server(self) -> None:
        """Main server coroutine."""
        async with websockets.serve(self._handle_client, self.host, self.port):
            _log.debug("[RACK WS] RackWSServer listening on ws://%s:%s", self.host, self.port)
            await asyncio.Future()  # run forever

    def start(self) -> None:
        """Start server in a background thread."""

        def run():
            self._loop = asyncio.new_event_loop()
            asyncio.set_event_loop(self._loop)
            self._loop.run_until_complete(self._run_server())

        thread = threading.Thread(target=run, daemon=True)
        thread.start()

    def run(self) -> None:
        """Run server in current thread (blocking)."""
        self._loop = asyncio.new_event_loop()
        asyncio.set_event_loop(self._loop)
        self._loop.run_until_complete(self._run_server())


class ArgNamespace(argparse.Namespace):
    server: str
    config: str
    rack_ws_port: int
    slave: bool
    verbose: bool


def get_argparser():
    parser = argparse.ArgumentParser(description="MOD Rack WebSocket Server")
    parser.add_argument("--server", "-s", default=DEFAULT_SERVER_URL, help="MOD server URL")
    parser.add_argument("--config", "-c", help="Config", type=Path, default=DEFAULT_CONFIG_PATH)
    parser.add_argument(
        "--rack-ws-port",
        "-p",
        type=int,
        nargs="?",
        const=9000,
        default=None,
        help="Rack WebSocket server on port (default: 9000 if flag present)",
    )
    parser.add_argument("--slave", help="Slave", action="store_true")

    parser.add_argument("--verbose", action="store_true", help="Verbose logging")
    return parser


def main():
    parser = get_argparser()
    ns: ArgNamespace = parser.parse_args()

    if ns.verbose:
        logger.setLevel(logging.DEBUG)

    config = Config.load(ns.config)

    logger.info("Connecting to MOD server at %s...", ns.server)

    mode = OrchestratorMode.OBSERVER if ns.slave else OrchestratorMode.MANAGER
    orchestrator = Rack(ns.server, config, mode)

    # Now the logic works exactly as you wanted:
    if ns.rack_ws_port is not None:
        logger.info("Starting Rack WebSocket server on port %s...", ns.rack_ws_port)
        ws_server = RackWSServer(orchestrator, port=ns.rack_ws_port, config_path=Path(ns.config))
        ws_server.start()
    else:
        logger.info("Rack WebSocket server disabled (no rack-ws-port flag provided).")

    try:
        orchestrator.run()
    except KeyboardInterrupt:
        logger.info("Stopping...")


if __name__ == "__main__":
    main()

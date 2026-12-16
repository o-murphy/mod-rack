"""Python side of web/tests/live/engine.ts: a real `Rack` driven line by line from stdin (`cmd arg...`), answers `ok <json>`."""
import json, sys, time
from mod_rack.rack import Rack, OrchestratorMode
from mod_rack.schema.config import Config

server, cfg = sys.argv[1], sys.argv[2]
rack = Rack(server, Config.load(cfg), OrchestratorMode.MANAGER)
rack.client.ws.connect()
for line in sys.stdin:
    cmd, *a = line.split()
    if cmd == "labels":
        r = [s.label for s in rack.slots]
    elif cmd == "add":
        r = rack.request_add_plugin(a[0], int(a[1]), int(a[2]))
    elif cmd == "addat":
        r = rack.request_add_plugin_at(a[0], int(a[1]))
    elif cmd == "move":
        r = rack.request_move_slot(int(a[0]), int(a[1]))
    elif cmd == "remove":
        r = rack.request_remove_plugin(a[0])
    elif cmd == "clear":
        r = rack.clear()
    elif cmd == "quit":
        break
    else:
        r = "?"
    print("\n@@ok " + json.dumps(r), flush=True)

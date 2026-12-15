from enum import Enum, auto
import logging
import threading
import time
from collections.abc import Callable
from typing import Any, NamedTuple, SupportsIndex, TypeAlias

import secrets
import string
import weakref

from mod_rack.schema.config import Config, HardwareConfig, PluginConfig, RoutingMode
from mod_rack.mod_client import (
    DEFAULT_DEBOUNCE_DELAY,
    GraphAddHwPortEvent,
    Client,
    GraphConnectEvent,
    GraphDisconnectEvent,
    GraphRemoveHwPortEvent,
    PortDirection,
    PortType,
    RemoveAllEvent,
    LoadingEndEvent,
    LoadingStartEvent,
    GraphPluginAddEvent,
    GraphPluginPosEvent,
    GraphPluginRemoveEvent,
    ResetConnectionsEvent,
)
from mod_rack.plugin import Plugin
from mod_rack.logger import logger, ColorPrint
from mod_rack.schema.effect import Port


_log = logger.getChild(__name__)
_cp = ColorPrint(_log)

# Type aliases for callbacks
OnRackOrderChangeCallback = Callable[[list["PluginSlot"]], None]  # order (list of labels)
OnRackOrderChangeCallbackRef: TypeAlias = (
    weakref.ReferenceType[OnRackOrderChangeCallback] | weakref.WeakMethod[OnRackOrderChangeCallback]
)

__all__ = [
    "PluginSlot",
    "HardwareSlot",
    "Rack",
    "Orchestrator",
    "OrchestratorMode",
    "GridLayoutManager",
    "RoutingManager",
]


# =============================================================================
# Slots
# =============================================================================


class PluginSlot:
    """
    Slot for a plugin in the effects chain.

    Slot always contains a plugin (no empty slots).
    Slot is identified by the plugin label.
    """

    def __init__(self, plugin: Plugin, pos_x: float = 0, pos_y: float = 0):
        """
        Create a slot with a plugin.

        Args:
            rig: Parent Rig
            plugin: Plugin (required)
        """
        self.plugin = plugin
        self.pos_x: float = pos_x
        self.pos_y: float = pos_y

    @property
    def label(self) -> str:
        """Unique slot identifier (plugin label)."""
        return self.plugin.label

    def _graph_path(self, port: Port | None = None) -> str:
        return self.plugin._graph_path(port)

    @property
    def audio_inputs(self) -> list[str]:
        return [self._graph_path(p) for p in self.plugin.audio_inputs]

    @property
    def audio_outputs(self) -> list[str]:
        return [self._graph_path(p) for p in self.plugin.audio_outputs]

    @property
    def midi_inputs(self) -> list[str]:
        return [self._graph_path(p) for p in self.plugin.midi_inputs]

    @property
    def midi_outputs(self) -> list[str]:
        return [self._graph_path(p) for p in self.plugin.midi_outputs]

    @property
    def cv_inputs(self) -> list[str]:
        return [self._graph_path(p) for p in self.plugin.cv_inputs]

    @property
    def cv_outputs(self) -> list[str]:
        return [self._graph_path(p) for p in self.plugin.cv_outputs]

    @property
    def join_outputs(self) -> bool:
        return self.plugin.join_outputs

    @property
    def join_inputs(self) -> bool:
        return self.plugin.join_inputs

    @property
    def size(self) -> tuple[int, int]:
        return self.plugin.size

    @staticmethod
    def _label_from_uri(uri: str) -> str:
        """Generate base label from plugin URI."""
        path = uri.split("#")[0].rstrip("/")
        label = path.split("/")[-1]
        return label.replace("#", "_").replace(" ", "_").replace("-", "_")

    def is_pos_changed(self, new_pos: tuple[float, float]):
        new_x, new_y = new_pos
        old_x = self.pos_x
        old_y = self.pos_y
        return abs(old_x - new_x) >= 1.0 or abs(old_y - new_y) >= 1.0

    def __eq__(self, other):
        if not isinstance(other, PluginSlot):
            return False
        return self.label == other.label

    def __hash__(self):
        return hash(self.label)

    def __repr__(self):
        return f"PluginSlot({self.label})"


class HardwareSlot:
    """Hardware I/O slot (capture/playback)."""

    def __init__(
        self,
        direction: PortDirection,
        config: HardwareConfig,
    ):
        # Use regular attributes so they are available immediately
        self.audio_ports: list[str] = []
        self.midi_ports: list[str] = []
        self.cv_ports: list[str] = []

        self.direction = direction

        # Settings from config
        if direction == PortDirection.INPUT:
            self.join_ports = config.join_inputs
            self.label = "hw_in"
        elif direction == PortDirection.OUTPUT:
            self.join_ports = config.join_outputs
            self.label = "hw_out"

    @property
    def audio_inputs(self) -> list[str]:
        """
        For Hardware INPUT (capture) - this is the signal source.
        But in MOD graph terms they behave as OUTPUTS.
        So for compatibility with RoutingManager:
        """
        # If this is an input hardware slot, it has NO inputs in the graph (it's the start)
        return [] if self.direction == PortDirection.INPUT else self.audio_ports

    @property
    def audio_outputs(self) -> list[str]:
        """This is what goes INTO the graph."""
        # If this is an input hardware slot, its ports are OUTPUTS for the graph
        return self.audio_ports if self.direction == PortDirection.INPUT else []

    @property
    def midi_inputs(self) -> list[str]:
        return [] if self.direction == PortDirection.INPUT else self.midi_ports

    @property
    def midi_outputs(self) -> list[str]:
        return self.midi_ports if self.direction == PortDirection.INPUT else []

    @property
    def cv_inputs(self) -> list[str]:
        return [] if self.direction == PortDirection.INPUT else self.cv_ports

    @property
    def cv_outputs(self) -> list[str]:
        return self.cv_ports if self.direction == PortDirection.INPUT else []

    @property
    def join_inputs(self) -> bool:
        return False if self.direction == PortDirection.INPUT else self.join_ports

    @property
    def join_outputs(self) -> bool:
        return self.join_ports if self.direction == PortDirection.INPUT else False

    def __repr__(self):
        return (
            f"HardwareSlot({self.direction.name}, "
            f"audio_ports={self.audio_ports}, "
            f"midi_ports={self.midi_ports}, "
            f"cv_ports={self.cv_ports})"
        )


AnySlot = HardwareSlot | PluginSlot


# =============================================================================
# GridLayoutManager
# =============================================================================


class GridLayoutManager:
    """
    Layout manager for arranging PluginSlots on a grid.

    Attrs:
        X_STEP: Horizontal spacing between plugins.
        Y_STEP: Vertical spacing between rows.
        BASE_X: X coordinate of the first plugin in each row.
        BASE_Y: Y coordinate of the first row.
        Y_THRESHOLD: Maximum Y difference to consider slots in the same row for sorting.
    """

    X_STEP: float = 500.0
    Y_STEP: float = 200.0
    X_MIN_SPACING: float = 70.0
    Y_MIN_SPACING: float = 30.0
    BASE_X: float = 150.0
    BASE_Y: float = 100.0
    Y_THRESHOLD: float = 200.0

    @classmethod
    def sort_slots(cls, slots: list[PluginSlot]) -> list[PluginSlot]:
        """Reuse clustering to get a flat sorted list."""
        rows = cls.get_clustered_rows(slots)
        # Just flatten the list of lists into a single list
        return [slot for row in rows for slot in row]

    @classmethod
    def normalize(cls, slots: list[PluginSlot]) -> dict[PluginSlot, tuple[float, float]]:
        if not slots:
            return {}

        result = {}
        # 1. Get not just a list, but a list of clusters (rows)
        # For this we need to slightly modify or use internal logic of sort_slots
        rows = cls.get_clustered_rows(slots)

        # Start from 0
        prev_y: float = 0.0
        prev_h: float = 0.0

        for row_idx, row_slots in enumerate(rows):
            # Each cluster gets its fixed Y
            y_offset = prev_y + prev_h
            y = cls.BASE_Y + max(row_idx * cls.Y_STEP, y_offset) + cls.Y_MIN_SPACING

            # Sort plugins within row left to right
            row_slots.sort(key=lambda s: s.pos_x or 0)

            prev_w: float = 0.0
            prev_x: float = 0.0
            for col_idx, slot in enumerate(row_slots):
                # Each plugin in row gets its X
                x_offset = prev_x + prev_w
                x = cls.BASE_X + max(col_idx * cls.X_STEP, x_offset) + cls.X_MIN_SPACING
                result[slot] = (x, y)
                prev_x = x
                prev_w, _ = slot.size

            # Find tallest plugin in current row
            # s.size[1] is height
            prev_y = y
            prev_h = max(s.size[1] for s in row_slots) if row_slots else 0

        return result

    @classmethod
    def move_slot(cls, slots: list[PluginSlot], from_idx: int, to_idx: int) -> dict[PluginSlot, tuple[float, float]]:
        """
        Move slot in the list and reassign existing coordinates to slots
        according to their new order.
        """
        if not slots:
            return {}

        # 1. Get stably sorted current list
        ordered_slots = cls.sort_slots(list(slots))

        # 2. Save all current coordinates in the order they are now
        # This is our "template" of positions on screen
        coords_template = [(s.pos_x, s.pos_y) for s in ordered_slots]

        if from_idx < 0 or from_idx >= len(ordered_slots):
            return {s: (s.pos_x, s.pos_y) for s in slots}

        # 3. Perform the reordering of objects in the list
        to_idx = max(0, min(to_idx, len(ordered_slots) - 1))
        slot_to_move = ordered_slots.pop(from_idx)
        ordered_slots.insert(to_idx, slot_to_move)

        # 4. Create result: take reordered slots
        # and give them coordinates from template in order
        result = {}
        for idx, slot in enumerate(ordered_slots):
            new_x, new_y = coords_template[idx]
            result[slot] = (float(new_x), float(new_y))

        return result

    @classmethod
    def get_clustered_rows(cls, slots: list[PluginSlot]) -> list[list[PluginSlot]]:
        if not slots:
            return []

        # 1. Sort ALL slots first by Y, then by X, then by label.
        # This guarantees determinism: with same coordinates order won't change.
        active = sorted(
            slots,
            key=lambda s: (
                s.pos_y if s.pos_y is not None else 0,
                s.pos_x if s.pos_x is not None else 0,
                s.label,
            ),
        )

        rows: list[list[PluginSlot]] = []
        if not active:
            return rows

        current_row = [active[0]]
        rows.append(current_row)

        # Use Y of first element in row as "anchor"
        row_anchor_y = active[0].pos_y

        for i in range(1, len(active)):
            slot = active[i]

            # Compare not with average, but with row anchor.
            # Add small margin (epsilon) to avoid float issues
            if abs(slot.pos_y - row_anchor_y) <= cls.Y_THRESHOLD:
                current_row.append(slot)
            else:
                # Start of new row
                current_row = [slot]
                rows.append(current_row)
                row_anchor_y = slot.pos_y

        # 2. Additionally sort each row by X, so normalization doesn't "shuffle" columns
        for row in rows:
            row.sort(key=lambda s: (s.pos_x if s.pos_x is not None else 0, s.label))

        return rows

    @classmethod
    def get_insertion_coords(cls, slots: list[PluginSlot], index: int | None = None) -> tuple[float, float]:
        """
        Calculates coordinates by either:
        1. Placing the new plugin slightly to the left of the target slot (for middle insertion).
        2. Placing it to the right of the last slot (for end insertion).
        """
        ordered_slots = cls.sort_slots(list(slots))
        total = len(ordered_slots)

        if total == 0 or index == 0:
            return (float(cls.BASE_X), float(cls.BASE_Y))

        if index is None or index >= total:
            last_slot = ordered_slots[-1]

            last_width = last_slot.size[0] if (last_slot.size and last_slot.size[0] > 0) else cls.X_STEP

            new_x = last_slot.pos_x + last_width + cls.X_MIN_SPACING
            new_y = last_slot.pos_y

            return (float(new_x), float(new_y))

        target_slot = ordered_slots[index]

        new_x = max(cls.BASE_X, target_slot.pos_x - 10.0)
        new_y = target_slot.pos_y

        if new_x == target_slot.pos_x:
            new_y -= 1.0

        return (float(new_x), float(new_y))

    @classmethod
    def get_new_row_coords(cls, slots: list[PluginSlot]) -> tuple[float, float]:
        """Return coordinates for starting a new row (below all existing)."""
        rows = cls.get_clustered_rows(slots)
        return (float(cls.BASE_X), float(cls.BASE_Y + len(rows) * cls.Y_STEP))


# =============================================================================
# GridLayoutManager
# =============================================================================


class RoutingManager:
    """
    Stateless manager for calculating connections in the graph.
    Does not manage state, only returns port sets.
    """

    @classmethod
    def _grouped_pairs(cls, outputs: list[str], inputs: list[str]) -> list[tuple[str, str]]:
        n_out = len(outputs)
        n_in = len(inputs)

        pairs = []

        if n_out >= n_in:
            # many outputs -> group to inputs
            for o_idx, out in enumerate(outputs):
                i_idx = int(o_idx * n_in / n_out)
                pairs.append((out, inputs[i_idx]))
        else:
            # many inputs -> group to outputs
            for i_idx, inp in enumerate(inputs):
                o_idx = int(i_idx * n_out / n_in)
                pairs.append((outputs[o_idx], inp))

        return pairs

    @classmethod
    def get_connection_pairs(
        cls,
        inputs: list[str],
        outputs: list[str],
        join_inputs: bool,
        join_outputs: bool,
    ):
        if not outputs or not inputs:
            return []

        n_out = len(outputs)
        n_in = len(inputs)

        # --- AUTO JOIN RULE ---
        # If parity mismatches (odd ↔ even), force join
        if (n_out % 2) != (n_in % 2):
            join_inputs = True
            join_outputs = True

        connections = []

        if join_inputs or join_outputs:
            # All-to-all: each output to each input
            for out in outputs:
                for inp in inputs:
                    connections.append((out, inp))
        else:
            # # Pair-by-index: 1-1, 2-2, and excess to last
            # for i, out in enumerate(outputs):
            #     in_idx = min(i, len(inputs) - 1)
            #     connections.append((out, inputs[in_idx]))

            # if len(inputs) > len(outputs):
            #     last_out = outputs[-1]
            #     for inp in inputs[len(outputs) :]:
            #         connections.append((last_out, inp))
            connections.extend(cls._grouped_pairs(outputs, inputs))

        return connections

    @classmethod
    def get_audio_connection_pairs(cls, src: AnySlot, dst: AnySlot) -> list[tuple[str, str]]:
        """Calculate (output, input) pairs between two slots."""
        outputs = src.audio_outputs
        inputs = dst.audio_inputs

        # Determine join flags
        join_outputs = src.join_outputs
        join_inputs = dst.join_inputs

        return cls.get_connection_pairs(inputs, outputs, join_inputs, join_outputs)

    @classmethod
    def get_midi_connection_pairs(cls, src: AnySlot, dst: AnySlot) -> list[tuple[str, str]]:
        """Calculate (output, input) pairs between two slots."""
        outputs = src.midi_outputs
        inputs = dst.midi_inputs
        # Determine join flags
        join_outputs = src.join_outputs
        join_inputs = dst.join_inputs

        return cls.get_connection_pairs(inputs, outputs, join_inputs, join_outputs)

    @classmethod
    def get_cv_connection_pairs(cls, src: AnySlot, dst: AnySlot) -> list[tuple[str, str]]:
        """Calculate (output, input) pairs between two slots."""
        outputs = src.cv_outputs
        inputs = dst.cv_inputs

        # Determine join flags
        join_outputs = src.join_outputs
        join_inputs = dst.join_inputs

        return cls.get_connection_pairs(inputs, outputs, join_inputs, join_outputs)

    @classmethod
    def calculate_chain_connections(
        cls,
        slots: list[PluginSlot],
        input_slot: HardwareSlot,
        output_slot: HardwareSlot,
        mode: RoutingMode = RoutingMode.HARD_BYPASS,
    ) -> set[tuple[str, str]] | None:
        match mode:
            case RoutingMode.HARD_BYPASS:
                return cls._calculate_hard_bypass_connections(slots, input_slot, output_slot)
            case RoutingMode.TRIPPLE_TRACK:
                return cls._calculate_tripple_track_connections(slots, input_slot, output_slot)
            case RoutingMode.LINEAR:
                return cls._calculate_tripple_track_connections(slots, input_slot, output_slot)
            case RoutingMode.PATCHBAY:
                return None
            case _:
                raise ValueError("Unsupported routing mode")

    @classmethod
    def _calculate_linear_connections(
        cls,
        slots: list[PluginSlot],
        input_slot: HardwareSlot,
        output_slot: HardwareSlot,
    ) -> set[tuple[str, str]]:
        """Return full set of desired connections for the entire chain."""
        desired = set()
        chain = [input_slot] + slots + [output_slot]

        for i in range(len(chain) - 1):
            audio_pairs = cls.get_audio_connection_pairs(chain[i], chain[i + 1])
            midi_pairs = cls.get_midi_connection_pairs(chain[i], chain[i + 1])
            cv_pairs = cls.get_cv_connection_pairs(chain[i], chain[i + 1])

            desired.update(audio_pairs)
            desired.update(midi_pairs)
            desired.update(cv_pairs)

        return desired

    @classmethod
    def _calculate_hard_bypass_connections(
        cls,
        slots: list[PluginSlot],
        input_slot: HardwareSlot,
        output_slot: HardwareSlot,
    ) -> set[tuple[str, str]]:
        """Return full set of connections, passing signal through incompatible slots."""
        desired = set()
        chain = [input_slot] + slots + [output_slot]

        for i in range(len(chain)):
            src = chain[i]

            # --- AUDIO processing ---
            if src.audio_outputs:
                # Find next slot that has at least one audio_input
                for j in range(i + 1, len(chain)):
                    dst = chain[j]
                    if dst.audio_inputs:
                        audio_pairs = cls.get_audio_connection_pairs(src, dst)
                        desired.update(audio_pairs)
                        # Stop only if dst can continue the chain
                        # (has outputs or is the final HW_OUT)
                        if dst.audio_outputs or dst is output_slot:
                            break
                        # Otherwise continue searching - signal must pass further

            # --- MIDI processing ---
            if src.midi_outputs:
                # Find next slot that has at least one midi_input
                for j in range(i + 1, len(chain)):
                    dst = chain[j]
                    if dst.midi_inputs:
                        midi_pairs = cls.get_midi_connection_pairs(src, dst)
                        desired.update(midi_pairs)
                        # Same for MIDI
                        if dst.midi_outputs or dst is output_slot:
                            break

            # --- CV processing ---
            if src.cv_outputs:
                # Find next slot that has at least one cv_input
                for j in range(i + 1, len(chain)):
                    dst = chain[j]
                    if dst.cv_inputs:
                        cv_pairs = cls.get_cv_connection_pairs(src, dst)
                        desired.update(cv_pairs)
                        # Same for CV
                        if dst.cv_outputs or dst is output_slot:
                            break

        return desired

    @classmethod
    def _calculate_tripple_track_connections(
        cls,
        slots: list[PluginSlot],
        input_slot: HardwareSlot,
        output_slot: HardwareSlot,
    ) -> set[tuple[str, str]]:
        """
        TRIPPLE_TRACK mode: Signals go through parallel tracks.
        Audio chain is built only through audio plugins.
        MIDI chain is built only through MIDI plugins.
        CV chain is built only through CV plugins.
        """
        desired = set()
        full_chain = [input_slot] + slots + [output_slot]

        # 1. Form audio track
        audio_nodes = [s for s in full_chain if s.audio_inputs or s.audio_outputs]
        for i in range(len(audio_nodes) - 1):
            src, dst = audio_nodes[i], audio_nodes[i + 1]
            # Connect if there's something to connect
            if src.audio_outputs and dst.audio_inputs:
                desired.update(cls.get_audio_connection_pairs(src, dst))

        # 2. Form MIDI track
        midi_nodes = [s for s in full_chain if s.midi_inputs or s.midi_outputs]
        for i in range(len(midi_nodes) - 1):
            src, dst = midi_nodes[i], midi_nodes[i + 1]
            if src.midi_outputs and dst.midi_inputs:
                desired.update(cls.get_midi_connection_pairs(src, dst))

        # 3. Form CV track
        cv_nodes = [s for s in full_chain if s.cv_inputs or s.cv_outputs]
        for i in range(len(cv_nodes) - 1):
            src, dst = cv_nodes[i], cv_nodes[i + 1]
            if src.cv_outputs and dst.cv_inputs:
                desired.update(cls.get_cv_connection_pairs(src, dst))

        return desired

    @classmethod
    def plan_sync(
        cls,
        desired: set[tuple[str, str]] | None,
        current: set[tuple[str, str]],
    ) -> "ConnectionPlan":
        """
        Pure diff between the connections the router wants and the ones that exist.

        An empty (or None) `desired` plans nothing, so nothing is disconnected either: kept as it
        always was in `reconnect_seamless`. Both lists are sorted.
        """
        if not desired:
            return ConnectionPlan([], [])
        return ConnectionPlan(sorted(desired - current), sorted(current - desired))

    @classmethod
    def plan_chain(
        cls,
        slots: list[PluginSlot],
        input_slot: HardwareSlot,
        output_slot: HardwareSlot,
        mode: RoutingMode,
        current: set[tuple[str, str]],
    ) -> "ConnectionPlan":
        """What to connect / disconnect so that `current` becomes the routing of the (ordered) chain."""
        desired = cls.calculate_chain_connections(slots, input_slot, output_slot, mode)
        return cls.plan_sync(desired, current)


class ConnectionPlan(NamedTuple):
    """Result of RoutingManager.plan_sync: (output, input) pairs to connect and to disconnect."""

    connect: list[tuple[str, str]]
    disconnect: list[tuple[str, str]]


# =============================================================================
# Orchestrator
# =============================================================================


class OrchestratorMode(Enum):
    OBSERVER = auto()  # Only watches
    MANAGER = auto()  # Aligns automatically


class Orchestrator:
    def __init__(
        self,
        server_url: str | None = None,
        config: Config | None = None,
        mode: OrchestratorMode = OrchestratorMode.MANAGER,
    ):
        self.mode = mode
        self.client = Client(server_url)

        # Try to fetch config from server if not provided or empty
        if config is None or not config.plugins:
            fetched = self._fetch_config()
            if fetched:
                config = (
                    fetched
                    if config is None
                    else Config(
                        hardware=config.hardware,
                        rack=config.rack,
                        plugins=fetched.plugins,
                    )
                )

        # Fail if no plugins configured
        if config is None or not config.plugins:
            raise ValueError(
                "No plugins configured. Provide a config file with [[plugins]] "
                "or ensure MODEP file server is available at port 8081."
            )
        self.config = config

        # Installed plugins cache (from server)
        self.installed_plugins: list[dict] = self.client.effect_list()

        # Locks and flags
        self._lock = threading.RLock()
        self._reorder_timer: threading.Timer | None = None
        self._reconnect_timer: threading.Timer | None = None
        self._debounce_delay: float = DEFAULT_DEBOUNCE_DELAY
        self._loading = True
        self._normalizing = False

        # CallBacks
        self._order_change_listeners: set[OnRackOrderChangeCallbackRef] = set()

        # Slots and connections cache
        self.input_slot = HardwareSlot(direction=PortDirection.INPUT, config=self.config.hardware)
        self.output_slot = HardwareSlot(direction=PortDirection.OUTPUT, config=self.config.hardware)
        self.slots: list[PluginSlot] = []
        self._connections: set[tuple[str, str]] = set()

        self._subscribe()

    def _fetch_config(self) -> Config | None:
        """Try to fetch config from MODEP file server (port 8081).

        Note: Only works with MODEP, not standard MOD-UI.
        """
        try:
            data = self.client.download_file("rack/config.toml")
            return Config.parse(data.decode())
        except Exception as err:
            _log.error("[ORCHESTRATOR] Could not fetch config from server: %s", err)
            return None

    def refresh_installed_plugins(self) -> list[dict]:
        """Refresh the installed plugins cache from server."""
        self.installed_plugins = self.client.effect_list()
        return self.installed_plugins

    def lookup_installed(self, uri: str) -> dict | None:
        """Find an installed plugin by URI in cache."""
        for plugin in self.installed_plugins:
            if plugin.get("uri") == uri:
                return plugin
        return None

    def list_installed_plugins(self) -> list[dict]:
        """Return cached list of installed plugins."""
        return self.installed_plugins

    @property
    def normalizing(self):
        return self._normalizing

    @normalizing.setter
    def normalizing(self, value: bool):
        self._normalizing = value

    def run(self):
        self.client.ws.connect()
        while True:
            time.sleep(1)

    def on_rack_order_changed(self, cb: OnRackOrderChangeCallback):
        ref: OnRackOrderChangeCallbackRef
        try:
            ref = weakref.WeakMethod(cb)
        except TypeError:
            ref = weakref.ref(cb)

        with self._lock:
            self._order_change_listeners.add(ref)

    def _subscribe(self):
        # Setup WebSocket callbacks BEFORE connecting so we don't miss initial messages
        self.client.ws.on(LoadingStartEvent, self._on_loading_start)
        self.client.ws.on(LoadingEndEvent, self._on_loading_end)
        self.client.ws.on(GraphAddHwPortEvent, self._on_graph_hw_port_add)
        self.client.ws.on(GraphRemoveHwPortEvent, self._on_graph_hw_port_remove)
        self.client.ws.on(GraphPluginAddEvent, self._on_graph_plugin_add)
        self.client.ws.on(GraphPluginRemoveEvent, self._on_graph_plugin_remove)
        self.client.ws.on(RemoveAllEvent, self._on_remove_all)
        self.client.ws.on(GraphConnectEvent, self._on_graph_connect)
        self.client.ws.on(GraphDisconnectEvent, self._on_graph_disconnect)
        self.client.ws.on(ResetConnectionsEvent, self._on_reset_connections)
        self.client.ws.on(GraphPluginPosEvent, self._on_position_change)

    def _on_loading_start(self, event: LoadingStartEvent):
        with self._lock:
            if not self._loading:
                _cp.red("\u25a0 Reloading detected")
            _cp.yellow("\u25f7 Loading start, initializing...")
            self._loading = True
            self._normalizing = False
            self.slots.clear()
            self._connections.clear()

    def _on_loading_end(self, event: LoadingEndEvent):
        _cp.green("\u25cf Loading end, monitoring...")
        with self._lock:
            self._loading = False
        if not self._loading:
            self._schedule_reorder(force_emit=True)

    def _on_reset_connections(self, event: ResetConnectionsEvent | Any):
        with self._lock:
            self._connections.clear()
            self._schedule_reorder()

    def _on_remove_all(self, event: RemoveAllEvent | Any):
        with self._lock:
            self.slots.clear()
            self._schedule_reorder()

    def _on_graph_hw_port_add(self, event: GraphAddHwPortEvent):
        """
        Handle hardware port added via WebSocket feedback.
        Updates hardware slots.
        """
        _cp.blue(f"+ HW {event.port_type} {event.direction}: {event.symbol}, {event.name}, {event.index}")

        match event.direction:
            case PortDirection.INPUT:
                slot = self.input_slot
            case PortDirection.OUTPUT:
                slot = self.output_slot
            case _:
                return

        match event.port_type:
            case PortType.AUDIO:
                ports_list = slot.audio_ports
            case PortType.MIDI:
                ports_list = slot.midi_ports
            case PortType.CV:
                ports_list = slot.cv_ports
            case _:
                return

        disable_ports = self.config.hardware.disable_ports

        if event.symbol not in disable_ports:
            if event.symbol not in ports_list:
                ports_list.insert(event.index, event.symbol)

        self._schedule_reorder()

    def _on_graph_hw_port_remove(self, event: GraphRemoveHwPortEvent):
        """Handle hardware port removal via WebSocket feedback."""
        _cp.red(f"- HW port: {event.symbol}")

        # Event only has name, no type/direction — search in both slots and both lists
        for slot in (self.input_slot, self.output_slot):
            if event.symbol in slot.audio_ports:
                slot.audio_ports.remove(event.symbol)
                break
            if event.symbol in slot.midi_ports:
                slot.midi_ports.remove(event.symbol)
                break
            if event.symbol in slot.cv_ports:
                slot.cv_ports.remove(event.symbol)
                break

        self._schedule_reorder()

    def _on_graph_plugin_add(self, event: GraphPluginAddEvent):
        """
        Handle plugin added via WebSocket feedback.
        Creates Slot, fetches port info, connects to chain.
        """
        _cp.blue(f"+ Plugin: {event.label}")

        # Check if such slot already exists
        slot = self.get_slot_by_label(event.label)
        if not slot:
            # Just update position

            plugin = Plugin.load_supported(
                self.client,
                uri=event.uri,
                label=event.label,
                config=self.config,
            )

            if not plugin:
                _cp.red(f"Can not load plugin: {event.label}, {event.uri}", logging.WARNING)
                # Defer removal - server may not be ready yet
                threading.Timer(
                    DEFAULT_DEBOUNCE_DELAY,
                    lambda: self.client.effect_remove(event.label),
                ).start()
                return

            # Create slot
            slot = PluginSlot(
                plugin,
                event.x if event.x is not None else 0,
                event.y if event.y is not None else 0,
            )

        with self._lock:
            # Add slot
            self.slots.append(slot)

        if not self._loading:
            self._schedule_reorder(force_emit=True)

    def _on_graph_plugin_remove(self, event: GraphPluginRemoveEvent):
        """
        Handle plugin removed via WebSocket feedback.
        Updates local graph state ONLY.
        """
        _cp.red(f"- Plugin: {event.label}")

        slot = self.get_slot_by_label(event.label)
        if not slot:
            return

        with self._lock:
            self.slots.remove(slot)
            _log.debug("[ORCHESTRATOR] Removed slot: %s", event.label)

        if not self._loading:
            self._schedule_reorder(force_emit=True)

    def _on_graph_connect(self, event: GraphConnectEvent):
        _cp.blue(f"\u221e Connected: {event.src_path} \u21e2 {event.dst_path}")
        with self._lock:
            pair = (event.src_path, event.dst_path)
            if pair not in self._connections:
                self._connections.add(pair)
                _log.debug(
                    "[ORCHESTRATOR] [Cache] Connected: %s -> %s",
                    event.src_path,
                    event.dst_path,
                )
                self._schedule_reconnect()

    def _on_graph_disconnect(self, event: GraphDisconnectEvent):
        _cp.red(f"\u22b6 Disconnected: {event.src_path} \u2307 {event.dst_path}")
        with self._lock:
            pair = (event.src_path, event.dst_path)
            self._connections.discard(pair)
            _log.debug(
                "[ORCHESTRATOR] [Cache] Disconnected: %s -> %s",
                event.src_path,
                event.dst_path,
            )
            self._schedule_reconnect()

    def _on_position_change(self, event: GraphPluginPosEvent):
        _cp.yellow(f"\u2316 Pos: {event.label}, ({event.x}, {event.y})")
        """
        Handle position change from WebSocket.
        Updates slot position and reorders slots based on new coordinates.
        """
        # Skip position updates during normalization (we're sending, not receiving)
        slot = self.get_slot_by_label(event.label)
        if not slot:
            return

        with self._lock:
            x, y = (event.x, event.y)
            if slot.is_pos_changed((x, y)):
                _cp.yellow(f"\u21bb Syncing pos: {slot.label} to {(x, y)}")
                slot.pos_x = x
                slot.pos_y = y

        if not self._loading and not self.normalizing:
            self._schedule_reorder()

    def _normalize_layout(self, *, force: bool = False):
        if self._loading:
            return

        if self._normalizing:
            return

        if self.mode != OrchestratorMode.MANAGER and not force:
            return

        _cp.green("\u21bb Normalization...")
        new_positions = GridLayoutManager.normalize(self.slots)
        self._request_update_positions(new_positions)

    def _request_update_positions(self, positions: dict[PluginSlot, tuple[float, float]]):
        self.normalizing = True
        try:
            for slot, (x, y) in positions.items():
                old_pos = (slot.pos_x, slot.pos_y)
                _cp.yellow(f"\u21c5 Updating pos: {old_pos} -> {(x, y)}")
                if slot.is_pos_changed((x, y)):
                    slot.pos_x = x
                    slot.pos_y = y
                    self.client.effect_position(slot.label, x, y)
        except Exception as err:
            _cp.red(f"\u21c5 Updating pos: error occured: {err}", logging.ERROR)
        finally:
            with self._lock:
                self.normalizing = False

    def _reorder_slots_by_pos(self, *, force_emit=False):
        with self._lock:
            # sort slots by pos
            old_order = [s.label for s in self.slots]
            self.slots = GridLayoutManager.sort_slots(self.slots)
            new_order = [s.label for s in self.slots]

        # then normalize
        self._normalize_layout()

        with self._lock:
            # check order changed
            if old_order != new_order or force_emit or (not self.slots and old_order):
                self._schedule_reconnect()
                self._order_changed_emit()

    def _schedule_reconnect(self):
        if self._reconnect_timer:
            self._reconnect_timer.cancel()

        self._reconnect_timer = threading.Timer(
            self._debounce_delay,
            self.reconnect_seamless,
        )

        self._reconnect_timer.start()

    def _schedule_reorder(self, *, force_emit: bool = False):
        if self._reorder_timer:
            self._reorder_timer.cancel()

        # Timer will call reorder in separate thread after 200ms of quiet
        self._reorder_timer = threading.Timer(
            self._debounce_delay,
            self._reorder_slots_by_pos,
            kwargs={"force_emit": force_emit},
        )

        self._reorder_timer.start()

    def _order_changed_emit(self):
        _cp.green("\u21c5 Slots order changed")
        # then if order was changed process callbacks
        dead = set()

        for ref in self._order_change_listeners:
            cb = ref()
            if cb is None:
                dead.add(ref)
            else:
                cb(self.slots)

    def get_slot_by_label(self, label: str) -> PluginSlot | None:
        """Find slot by its plugin label."""
        for slot in self.slots:
            if slot.label == label:
                return slot
        return None

    # =========================================================================
    # Routing
    # =========================================================================

    def reconnect_seamless(self):
        """Synchronize current connections on server with calculated ideal."""
        if self._loading:
            return

        if self.mode != OrchestratorMode.MANAGER:
            return

        if self.config.rack.routing_mode == RoutingMode.PATCHBAY:
            return

        with self._lock:
            _cp.green("\u223f Calculating connections")

            # 1. What to connect / disconnect: the "ideal" state of the chain against the Orchestrator cache
            plan = RoutingManager.plan_chain(
                self.slots,
                self.input_slot,
                self.output_slot,
                self.config.rack.routing_mode,
                self._connections,
            )

            if not plan.connect and not plan.disconnect:
                return

            # 2. Apply
            _cp.green("\u29c9 Syncing graph")
            for out_p, in_p in plan.connect:
                self.client.effect_connect(out_p, in_p)

            for out_p, in_p in plan.disconnect:
                self.client.effect_disconnect(out_p, in_p)

        _cp.green("\u223f Routing done")

    def _connect_pair(self, src: AnySlot, dst: AnySlot):
        """Proxy method for point connection (e.g., when removing a plugin)."""
        if self.config.rack.routing_mode == RoutingMode.PATCHBAY:
            return

        pairs = RoutingManager.get_audio_connection_pairs(src, dst)
        for out_path, in_path in pairs:
            # Important: we don't add to self._connections ourselves, wait for WS events
            self.client.effect_connect(out_path, in_path)

    def _disconnect_everything(self):
        """Remove all active connections based on current cache."""
        if self.config.rack.routing_mode == RoutingMode.PATCHBAY:
            return

        with self._lock:
            if not self._connections:
                return

            _log.debug(
                "[ORCHESTRATOR] Disconnecting everything: %s connections",
                len(self._connections),
            )

            # Copy for iteration
            current_pairs = list(self._connections)
            for out_path, in_path in current_pairs:
                try:
                    self.client.effect_disconnect(out_path, in_path)
                except Exception as e:
                    _cp.red(
                        f"\u22b6 Error disconnecting {out_path} -> {in_path}: {e}",
                        logging.ERROR,
                    )

    def clear(self):
        """Request removal of all plugins safely."""
        with self._lock:
            if not self.slots:
                return

            _cp.red("\u232b Clearing Rack")

            # 1. Stop order monitoring during mass removal
            # (optional, but useful to have a mass operation flag)

            # 2. Disconnect all cables at once to avoid crackling
            # when reconnecting neighbors that will also disappear
            self._disconnect_everything()

            # 3. Remove plugins.
            # Use direct client call to avoid
            # extra "neighbor" logic in request_remove_plugin
            labels_to_remove = [slot.label for slot in self.slots]

            for label in labels_to_remove:
                self.client.effect_remove(label)

            self.client.reset()

            # 4. Force update state if we want immediate reaction
            # Although WS events will come and trigger reorder themselves.


# =============================================================================
# Rack
# =============================================================================


class Rack(Orchestrator):
    """
    Rig - effects chain: Input -> [Slot 0] -> [Slot 1] -> ... -> Output

    Reactive architecture (Server-as-Source-of-Truth):
    - Client can initiate changes via request_* methods
    - Local state changes ONLY in response to WS feedback
    - WS handlers: _on_plugin_added(), _on_plugin_removed()
    """

    def __init__(
        self,
        server_url: str | None = None,
        config: Config | None = None,
        mode: OrchestratorMode = OrchestratorMode.MANAGER,
    ):
        super().__init__(server_url=server_url, config=config, mode=mode)

    # =========================================================================
    # Request API (initiation without local changes)
    # =========================================================================

    @staticmethod
    def _generate_label(uri: str) -> str:
        """Generate unique label for plugin."""
        base = PluginSlot._label_from_uri(uri)
        alphabet = string.ascii_letters + string.digits
        uid = "".join(secrets.choice(alphabet) for _ in range(8))
        return f"{base}_{uid}"

    def request_add_plugin(self, uri: str, x: int = 500, y: int = 400) -> str | None:
        """
        Request to add plugin via REST.

        Does NOT create local slot - waits for WS feedback.

        Args:
            uri: Plugin URI
            x, y: Position on MOD-UI

        Returns:
            label if REST OK, None if error
        """
        plugin_config = self.config.get_plugin_by_uri(uri)
        if not plugin_config:
            _log.warning("[RACK] Plugin not supported: %s", uri)
            return None

        label = self._generate_label(uri)

        result = self.client.effect_add(label, uri, x, y)

        if not result or not isinstance(result, dict) or not result.get("valid"):
            _log.error("[RACK] Failed to add plugin: %s", uri)
            return None

        _log.debug("[RACK] Requested add %s, waiting for WS feedback", label)
        return label

    def request_add_plugin_at(self, uri: str, insert_index: int) -> str | None:
        """
        Request to add plugin at a specific chain position.

        Calculates the appropriate X,Y coordinates based on the target index,
        so the plugin will be sorted into the correct position.

        Args:
            uri: Plugin URI
            insert_index: Target position in the chain

        Returns:
            label if REST OK, None if error
        """
        # Calculate position for this index
        x, y = GridLayoutManager.get_insertion_coords(self.slots, insert_index)

        return self.request_add_plugin(uri, x=int(x), y=int(y))

    def request_remove_plugin(self, label: str) -> bool:
        """
        Request plugin removal via REST with pre-connect of neighbors.

        Steps:
        1. Find plugin and its neighbors.
        2. Pre-connect neighbors to keep audio seamless.
        3. Call effect_remove.
        4. If remove fails, fallback to seamless_reconnect.

        Args:
            label: Plugin label

        Returns:
            True if remove requested successfully, False otherwise
        """
        slot = self.get_slot_by_label(label)
        if not slot:
            _log.warning("[RACK] Plugin %s not found locally, cannot remove", label)
            return False

        idx = self.slots.index(slot)

        # Find neighbors
        src: AnySlot = self.input_slot
        for s in self.slots[:idx]:
            src = s

        dst: AnySlot = self.output_slot
        for s in self.slots[idx + 1 :]:
            dst = s
            break

        # Pre-connect neighbors
        if src and dst:
            _log.debug("[RACK] Pre-connecting neighbors before removal: %s -> %s", src, dst)
            self._connect_pair(src, dst)

        # Attempt removal
        success = self.client.effect_remove(label)
        if not success:
            _log.debug("[RACK] Remove failed for %s, doing seamless reconnect", label)
        else:
            _log.debug("[RACK] Requested remove %s, waiting for WS feedback", label)

        return success

    def request_move_slot(self, from_idx: int, to_idx: int):
        """
        Move slot to different position in chain.

        Reorders locally, reconnects, and normalizes positions on server.

        Args:
            from_idx: Current position
            to_idx: New position
        """
        if from_idx < 0 or from_idx >= len(self.slots):
            return
        if to_idx < 0 or to_idx >= len(self.slots):
            return
        if from_idx == to_idx:
            return

        _log.debug("Moving slot from idx %s to %s", from_idx, to_idx)

        if self._loading:
            return

        _cp.green("\u21c5 Reordering...")
        new_positions = GridLayoutManager.move_slot(self.slots, from_idx, to_idx)
        self._request_update_positions(new_positions)

        # Force reordering schedule
        self._schedule_reorder()

    # =========================================================================
    # Convenience API
    # =========================================================================

    def __getitem__(self, key: SupportsIndex) -> PluginSlot:
        return self.slots[key]

    def __len__(self) -> int:
        return len(self.slots)

    def get_plugin_by_label(self, label: str) -> Plugin | None:
        """Find plugin by its label."""
        slot = self.get_slot_by_label(label)
        return slot.plugin if slot else None

    def list_supported_plugins(self) -> list[PluginConfig]:
        """List plugins from config."""
        return self.config.plugins

    def list_categories(self) -> list[str]:
        """List plugin categories."""
        return self.config.list_categories()

    def get_plugins_by_category(self, category: str) -> list[PluginConfig]:
        """Get plugins by category."""
        return self.config.get_plugins_by_category(category)

    def __repr__(self):
        slots_str = ", ".join(f"{i}:{s.label}" for i, s in enumerate(self.slots))
        return f"Rig([{slots_str}])"

#!/usr/bin/env bash
# Installs mod-rack (the Node.js service) on a MODEP / MOD-UI host, e.g. a stock MODEP Raspberry Pi image.
# Run it from a checkout of the repository:
#
#   sudo scripts/install.sh [options]        install or update, enable and start the service
#   sudo scripts/install.sh --uninstall      remove the service, the program and the `mod-rack` command (the config stays)
#
# What it does: makes sure Node.js >= 22.18 is there (downloads the official build into <prefix>/node when the system has none), copies the web/ directory
# to <prefix>, installs its runtime dependencies, writes a config from the plugins the MOD server has (only when there is none yet),
# adds a `mod-rack` command and a systemd unit `mod-rack.service` (router + web app).
set -euo pipefail

PREFIX=/opt/mod-rack
CONFIG=/etc/mod-rack/config.toml
SERVER=
WEB_PORT=8080
WS_PORT=9000
ROUTING_MODE=hard_bypass
RUN_USER=
SYSTEMD=1
UNINSTALL=0
BIN_DIR=/usr/local/bin
UNIT_DIR=/etc/systemd/system
NODE_MAJOR=22
NODE_MIN="22.18.0"

usage() {
  cat <<EOF
Usage: install.sh [options]
  --prefix DIR          where the program goes (default $PREFIX)
  --config PATH         the router config (default $CONFIG; made from the MOD plugins when missing)
  --server URL          the MOD server (default: the first of http://127.0.0.1:80 (MODEP), :18181 (mod-desktop) that answers)
  --web-port N          the web app port (default $WEB_PORT)
  --rack-ws-port N      the router config WebSocket port (default $WS_PORT)
  --routing-mode MODE   routing mode of a new config: hard_bypass, linear, tripple_track, patchbay (default $ROUTING_MODE)
  --user NAME           run the service as this user (default root); it owns the config
  --bin-dir DIR         where the \`mod-rack\` command goes (default $BIN_DIR)
  --no-systemd          do not install or start the service
  --uninstall           remove everything installed (keeps the config)
  -h, --help            this text
EOF
}

die() { echo "install.sh: $*" >&2; exit 1; }
say() { echo "==> $*"; }

while [ $# -gt 0 ]; do
  case "$1" in
    --prefix) PREFIX=${2:?}; shift 2 ;;
    --config) CONFIG=${2:?}; shift 2 ;;
    --server) SERVER=${2:?}; shift 2 ;;
    --web-port) WEB_PORT=${2:?}; shift 2 ;;
    --rack-ws-port) WS_PORT=${2:?}; shift 2 ;;
    --routing-mode) ROUTING_MODE=${2:?}; shift 2 ;;
    --user) RUN_USER=${2:?}; shift 2 ;;
    --bin-dir) BIN_DIR=${2:?}; shift 2 ;;
    --unit-dir) UNIT_DIR=${2:?}; shift 2 ;;
    --no-systemd) SYSTEMD=0; shift ;;
    --uninstall) UNINSTALL=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) usage >&2; die "unknown option: $1" ;;
  esac
done

SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)/web"
UNIT="$UNIT_DIR/mod-rack.service"

if [ "$UNINSTALL" = 1 ]; then
  if [ "$SYSTEMD" = 1 ] && command -v systemctl >/dev/null && [ -f "$UNIT" ]; then
    say "stopping the service"
    systemctl disable --now mod-rack.service || true
    rm -f "$UNIT"
    systemctl daemon-reload
  fi
  rm -f "$BIN_DIR/mod-rack"
  rm -rf "$PREFIX"
  say "removed $PREFIX, $BIN_DIR/mod-rack and the service; the config $CONFIG is kept"
  exit 0
fi

[ -f "$SRC/package.json" ] || die "run it from a checkout: $SRC/package.json not found"
[ "$SYSTEMD" = 0 ] || [ "$(id -u)" = 0 ] || die "installing the service needs root (use sudo, or --no-systemd with your own --prefix/--config/--bin-dir)"
[ "$SYSTEMD" = 0 ] || command -v systemctl >/dev/null || die "systemctl not found (use --no-systemd)"

# ---------------------------------------------------------------- Node.js
version_ge() { [ "$(printf '%s\n%s\n' "$2" "$1" | sort -V | head -n1)" = "$2" ]; }   # version_ge A B: A >= B

NODE=
if command -v node >/dev/null; then
  have=$(node -p 'process.versions.node' 2>/dev/null || echo 0)
  if version_ge "$have" "$NODE_MIN"; then NODE=$(command -v node); say "using system Node.js $have ($NODE)"; fi
fi
if [ -z "$NODE" ] && [ -x "$PREFIX/node/bin/node" ]; then
  have=$("$PREFIX/node/bin/node" -p 'process.versions.node')
  if version_ge "$have" "$NODE_MIN"; then NODE="$PREFIX/node/bin/node"; say "using $NODE ($have)"; fi
fi
if [ -z "$NODE" ]; then
  case "$(uname -m)" in
    x86_64) arch=x64 ;;
    aarch64|arm64) arch=arm64 ;;
    armv7l) arch=armv7l ;;
    *) die "no official Node.js build for $(uname -m): install Node.js >= $NODE_MIN yourself and run this again" ;;
  esac
  command -v curl >/dev/null || die "curl is needed to download Node.js"
  command -v xz >/dev/null || die "xz is needed to unpack Node.js (apt install xz-utils)"
  base="https://nodejs.org/dist/latest-v$NODE_MAJOR.x"
  say "downloading Node.js $NODE_MAJOR.x for $arch"
  tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
  curl -fsSL "$base/SHASUMS256.txt" -o "$tmp/SHASUMS256.txt"
  file=$(grep -o "node-v[0-9.]*-linux-$arch\.tar\.xz" "$tmp/SHASUMS256.txt" | head -n1)
  [ -n "$file" ] || die "no linux-$arch build in $base"
  curl -fsSL "$base/$file" -o "$tmp/$file"
  (cd "$tmp" && grep " $file\$" SHASUMS256.txt | sha256sum -c -) || die "checksum of $file does not match"
  rm -rf "$PREFIX/node"; mkdir -p "$PREFIX/node"
  tar -xJf "$tmp/$file" -C "$PREFIX/node" --strip-components=1
  NODE="$PREFIX/node/bin/node"
fi
NODE_DIR=$(dirname "$NODE")

# ---------------------------------------------------------------- MOD server
# MODEP serves MOD-UI on port 80, mod-desktop on 18181: take the first one that answers unless --server says otherwise
if [ -z "$SERVER" ]; then
  for cand in http://127.0.0.1:80 http://127.0.0.1:18181; do
    if [ "$(curl -s -o /dev/null -m 3 -w '%{http_code}' "$cand/" 2>/dev/null || true)" != "000" ] && curl -s -o /dev/null -m 3 "$cand/" 2>/dev/null; then SERVER=$cand; break; fi
  done
  if [ -z "$SERVER" ]; then SERVER=http://127.0.0.1:80; echo "install.sh: no MOD server answered on :80 or :18181; assuming $SERVER (use --server)" >&2; fi
  say "MOD server: $SERVER"
fi

# ---------------------------------------------------------------- program
say "installing the program into $PREFIX"
mkdir -p "$PREFIX"
for d in src assets public; do rm -rf "${PREFIX:?}/$d"; cp -r "$SRC/$d" "$PREFIX/$d"; done
cp "$SRC/package.json" "$SRC/package-lock.json" "$SRC/modgui.html" "$SRC/modgui-embed.html" "$PREFIX/"
(cd "$PREFIX" && PATH="$NODE_DIR:$PATH" npm ci --omit=dev --ignore-scripts --no-audit --no-fund)

mkdir -p "$BIN_DIR"
cat > "$BIN_DIR/mod-rack" <<EOF
#!/bin/sh
exec "$NODE" "$PREFIX/src/node/main.ts" "\$@"
EOF
chmod 755 "$BIN_DIR/mod-rack"

# ---------------------------------------------------------------- config
if [ -f "$CONFIG" ]; then
  say "keeping the config $CONFIG"
else
  mkdir -p "$(dirname "$CONFIG")"
  say "writing $CONFIG from the plugins of $SERVER"
  if ! timeout 120 "$BIN_DIR/mod-rack" config -s "$SERVER" -o "$CONFIG" --routing-mode "$ROUTING_MODE"; then      # a MOD-UI that accepts but never answers must not hang the install
    echo "install.sh: could not read the plugins from $SERVER; using the example config (change it, or run 'mod-rack config' when MOD is up)" >&2
    cp "$PREFIX/assets/config_example.toml" "$CONFIG"
  fi
fi
if [ -n "$RUN_USER" ]; then
  id "$RUN_USER" >/dev/null 2>&1 || die "no such user: $RUN_USER"
  chown "$RUN_USER" "$CONFIG" "$(dirname "$CONFIG")"
fi

# ---------------------------------------------------------------- service
if [ "$SYSTEMD" = 1 ]; then
  say "installing $UNIT"
  mkdir -p "$UNIT_DIR"
  cat > "$UNIT" <<EOF
[Unit]
Description=MOD Rack router and web app
After=network.target modep-mod-ui.service mod-ui.service
Wants=modep-mod-ui.service mod-ui.service

[Service]
Type=simple
${RUN_USER:+User=$RUN_USER}
ExecStart=$NODE $PREFIX/src/node/main.ts headless --server $SERVER --config $CONFIG --rack-ws-port $WS_PORT --web-port $WEB_PORT
Restart=on-failure
RestartSec=5

[Install]
WantedBy=multi-user.target
EOF
  systemctl daemon-reload
  systemctl enable --now mod-rack.service
  say "done: the web app is on port $WEB_PORT, logs: journalctl -u mod-rack -f"
else
  say "done (no service): run  $BIN_DIR/mod-rack headless --server $SERVER --config $CONFIG --rack-ws-port $WS_PORT --web-port $WEB_PORT"
fi

#!/usr/bin/env bash
set -euo pipefail

BUILD_ONLY=0
SKIP_RUN=0
for arg in "$@"; do
  case "$arg" in
    --build) BUILD_ONLY=1 ;;
    --skip-run) SKIP_RUN=1 ;;
  esac
done

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR"

step() { printf '\n==> %s\n' "$1"; }
have() { command -v "$1" >/dev/null 2>&1; }

OS="$(uname -s)"

if [[ "$OS" == "Darwin" ]]; then
  step "Checking Xcode Command Line Tools"
  if ! xcode-select -p >/dev/null 2>&1; then
    echo "Installing Xcode Command Line Tools (approve the system dialog if prompted)..."
    xcode-select --install || true
    echo "Re-run ./setup.sh after Xcode Command Line Tools finish installing."
    exit 0
  fi

  if ! have node || ! have npm; then
    step "Installing Node.js"
    if have brew; then
      brew install node
    else
      echo "Please install Homebrew (https://brew.sh) or Node.js 18+ (https://nodejs.org), then re-run ./setup.sh."
      exit 1
    fi
  fi
elif [[ "$OS" == "Linux" ]]; then
  step "Checking Linux WebKitGTK & system build dependencies"
  if have apt-get; then
    sudo apt-get update
    sudo apt-get install -y \
      libwebkit2gtk-4.1-dev build-essential curl wget file libxdo-dev \
      libssl-dev libayatana-appindicator3-dev librsvg2-dev libxcb1-dev libxrandr2-dev
  elif have dnf; then
    sudo dnf install -y \
      webkit2gtk4.1-devel openssl-devel curl wget file libappindicator-gtk3-devel \
      librsvg2-devel libxcb-devel libXrandr-devel gcc gcc-c++ make
  elif have pacman; then
    sudo pacman -S --needed --noconfirm \
      webkit2gtk-4.1 base-devel curl wget file openssl libappindicator-gtk3 librsvg xdotool
  else
    echo "Unknown Linux package manager. Install WebKitGTK 4.1 dev packages, gcc/make, curl, and OpenSSL dev headers."
  fi

  if ! have node || ! have npm; then
    step "Installing Node.js"
    if have apt-get; then
      sudo apt-get install -y nodejs npm
    elif have dnf; then
      sudo dnf install -y nodejs npm
    elif have pacman; then
      sudo pacman -S --needed --noconfirm nodejs npm
    fi
  fi
else
  echo "On Windows, please run: powershell -ExecutionPolicy Bypass -File .\\setup.ps1"
  exit 1
fi

step "Checking Rust toolchain (rustup / cargo)"
if [[ -f "$HOME/.cargo/env" ]]; then
  # shellcheck disable=SC1091
  source "$HOME/.cargo/env"
fi
if ! have cargo; then
  curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y --default-toolchain stable
  # shellcheck disable=SC1091
  source "$HOME/.cargo/env"
fi
rustup default stable >/dev/null 2>&1 || true

echo "Node:  $(node -v)"
echo "Cargo: $(cargo --version)"

step "Installing npm dependencies"
npm install

if [[ ! -f "$SCRIPT_DIR/src-tauri/icons/icon.png" ]] && have python3; then
  step "Generating default Deskline app icons"
  ICON_SRC="$SCRIPT_DIR/src-tauri/app-icon.png"
  python3 - "$ICON_SRC" <<'PY'
import struct, sys, zlib
w = h = 512
raw = bytearray()
for y in range(h):
    raw.append(0)
    for x in range(w):
        border = (116 <= x <= 396 and (136 <= y <= 164 or 308 <= y <= 336)) or (136 <= y <= 336 and (116 <= x <= 144 or 368 <= x <= 396)) or (176 <= x <= 336 and 364 <= y <= 392)
        if border:
            raw.extend((255, 255, 255, 255))
        else:
            raw.extend((37, 99, 235, 255))
def chunk(tag, data):
    return struct.pack(">I", len(data)) + tag + data + struct.pack(">I", zlib.crc32(tag + data) & 0xffffffff)
ihdr = struct.pack(">IIBBBBB", w, h, 8, 6, 0, 0, 0)
png = b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", ihdr) + chunk(b"IDAT", zlib.compress(bytes(raw), 6)) + chunk(b"IEND", b"")
with open(sys.argv[1], "wb") as f:
    f.write(png)
PY
  npx tauri icon "$ICON_SRC" || true
  rm -f "$ICON_SRC"
fi

if [[ "$SKIP_RUN" -eq 1 ]]; then
  step "Setup complete! Run 'npm run dev' or 'npm run build' in $SCRIPT_DIR."
  exit 0
fi

if [[ "$BUILD_ONLY" -eq 1 ]]; then
  step "Building native Deskline Desktop installer"
  npm run build
else
  step "Launching Deskline Desktop Host"
  npm run dev
fi

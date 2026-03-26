#!/bin/bash

# Configuration
REPO="Pajn/opencode-transcript"
BINARY_NAME="opencode-transcript"
INSTALL_DIR="/usr/local/bin"

# 1. Detect OS
OS_RAW=$(uname -s | tr '[:upper:]' '[:lower:]')
case "$OS_RAW" in
  linux*)  OS="linux" ;;
  darwin*) OS="darwin" ;;
  *)       echo "Unsupported OS: $OS_RAW"; exit 1 ;;
esac

# 2. Detect Architecture
ARCH_RAW=$(uname -m)
case "$ARCH_RAW" in
  x86_64) ARCH="x64" ;;
  arm64|aarch64) ARCH="arm64" ;;
  *)      echo "Unsupported architecture: $ARCH_RAW"; exit 1 ;;
esac

# 3. Construct the filename (Matches your release.yml output)
# Note: macOS x64 was skipped in your requirements, so we check for that
if [ "$OS" = "darwin" ] && [ "$ARCH" = "x64" ]; then
    echo "Error: macOS x64 is not supported for this tool."
    exit 1
fi

FILENAME="${BINARY_NAME}-${OS}-${ARCH}"
URL="https://github.com/${REPO}/releases/latest/download/${FILENAME}"

echo "Downloading ${BINARY_NAME} for ${OS}-${ARCH}..."

# 4. Download the binary
if ! curl -L -o "$BINARY_NAME" "$URL"; then
    echo "Error: Failed to download binary from $URL"
    exit 1
fi

# 5. Install the binary
chmod +x "$BINARY_NAME"

echo "Installing to ${INSTALL_DIR} (may require sudo)..."
if [ -w "$INSTALL_DIR" ]; then
    mv "$BINARY_NAME" "${INSTALL_DIR}/${BINARY_NAME}"
else
    sudo mv "$BINARY_NAME" "${INSTALL_DIR}/${BINARY_NAME}"
fi

echo "Successfully installed ${BINARY_NAME}!"
echo "Try running: ${BINARY_NAME} --help"

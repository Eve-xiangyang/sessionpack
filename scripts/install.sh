#!/bin/sh
set -eu

REPO="${SESSIONPACK_REPO:-OWNER/sessionpack}"
VERSION="${SESSIONPACK_VERSION:-latest}"
INSTALL_DIR="${SPK_INSTALL_DIR:-$HOME/.local/bin}"

if [ "$REPO" = "OWNER/sessionpack" ]; then
  echo "请设置 SESSIONPACK_REPO=owner/repo（GitHub 仓库）后重试。" >&2
  exit 2
fi

case "$(uname -s)" in
  Darwin) OS=macos ;;
  Linux) OS=linux ;;
  *) echo "暂不支持此系统：$(uname -s)" >&2; exit 2 ;;
esac
case "$(uname -m)" in
  arm64|aarch64) ARCH=arm64 ;;
  x86_64|amd64) ARCH=x64 ;;
  *) echo "暂不支持此架构：$(uname -m)" >&2; exit 2 ;;
esac

ASSET="spk-${OS}-${ARCH}"
if [ "$VERSION" = "latest" ]; then
  BASE="https://github.com/${REPO}/releases/latest/download"
else
  BASE="https://github.com/${REPO}/releases/download/${VERSION}"
fi
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT INT TERM
echo "下载 ${BASE}/${ASSET}"
curl -fL --retry 3 --connect-timeout 15 -o "$TMP/$ASSET" "$BASE/$ASSET"
curl -fL --retry 3 --connect-timeout 15 -o "$TMP/$ASSET.sha256" "$BASE/$ASSET.sha256"

EXPECTED="$(awk '{print $1}' "$TMP/$ASSET.sha256")"
if command -v shasum >/dev/null 2>&1; then
  ACTUAL="$(shasum -a 256 "$TMP/$ASSET" | awk '{print $1}')"
else
  ACTUAL="$(sha256sum "$TMP/$ASSET" | awk '{print $1}')"
fi
[ "$EXPECTED" = "$ACTUAL" ] || { echo "SHA-256 校验失败" >&2; exit 1; }

mkdir -p "$INSTALL_DIR"
install -m 0755 "$TMP/$ASSET" "$INSTALL_DIR/spk"
"$INSTALL_DIR/spk" --version
"$INSTALL_DIR/spk" --self-test

case ":$PATH:" in
  *":$INSTALL_DIR:"*) ;;
  *) echo "请把 $INSTALL_DIR 加入 PATH：export PATH=\"$INSTALL_DIR:\$PATH\"" ;;
esac

echo "安装完成：$INSTALL_DIR/spk"
echo "豆包连接器配置："
echo "  spk adapters install doubao"

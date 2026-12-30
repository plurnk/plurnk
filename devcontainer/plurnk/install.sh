#!/bin/sh
# Dev Container Feature installer for Plurnk (https://containers.dev/implementors/features/).
set -eu

VERSION="${VERSION:-latest}"
case "$VERSION" in
    *[!0-9A-Za-z._-]*)
        printf 'plurnk devcontainer feature: invalid version selector: %s\n' "$VERSION" >&2
        exit 1
        ;;
esac

PREFIX="${PREFIX:-/usr/local}"
PLURNK_NPM_PACKAGE="${PLURNK_NPM_PACKAGE:-@plurnk/plurnk@${VERSION}}"
PLURNK_INSTALL_DESKTOP=0
PLURNK_INSTALL_SYSTEMD=0
export PREFIX PLURNK_NPM_PACKAGE PLURNK_INSTALL_DESKTOP PLURNK_INSTALL_SYSTEMD

FEATURE_DIR="$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)"
if [ -f "$FEATURE_DIR/../../install.sh" ]; then
    exec sh "$FEATURE_DIR/../../install.sh"
fi

RELEASE_VER="${VERSION#v}"
if ! printf '%s\n' "$RELEASE_VER" | awk '
    NR == 1 && $0 ~ /^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$/ { ok = 1 }
    NR > 1 { ok = 0 }
    END { exit(ok ? 0 : 1) }
'; then
    FEATURE_JSON="$FEATURE_DIR/devcontainer-feature.json"
    if [ -f "$FEATURE_JSON" ]; then
        RELEASE_VER="$(sed -n 's/^[[:space:]]*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$FEATURE_JSON" | head -n 1)"
        RELEASE_VER="${RELEASE_VER#v}"
    fi
fi
if [ -z "$RELEASE_VER" ]; then
    printf 'plurnk devcontainer feature: unable to determine release tag for installer fallback.\n' >&2
    exit 1
fi

INSTALLER_URL="${PLURNK_INSTALLER_URL:-https://raw.githubusercontent.com/plurnk/plurnk/v${RELEASE_VER}/install.sh}"
TMP_INSTALLER="$(mktemp "${TMPDIR:-/tmp}/plurnk-devcontainer.XXXXXX")"
cleanup() {
    rm -f "$TMP_INSTALLER"
}
trap cleanup EXIT INT TERM

if command -v curl >/dev/null 2>&1; then
    curl -fsSL "$INSTALLER_URL" -o "$TMP_INSTALLER"
elif command -v wget >/dev/null 2>&1; then
    wget -qO "$TMP_INSTALLER" "$INSTALLER_URL"
else
    printf 'plurnk devcontainer feature: curl or wget is required.\n' >&2
    exit 1
fi

sh "$TMP_INSTALLER"

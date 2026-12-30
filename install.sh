#!/bin/sh
# POSIX installer for @plurnk/plurnk with SHA-256-verified release archive and Node.js 26 fallback.
set -eu

DEFAULT_PLURNK_VERSION="14.6.0"
DEFAULT_PLURNK_SHA256=""

DESTDIR_ROOT="${DESTDIR:-}"
case "$DESTDIR_ROOT" in
    ?*/) DESTDIR_ROOT="${DESTDIR_ROOT%/}" ;;
esac
PREFIX_DIR="${PREFIX:-}"
case "$PREFIX_DIR" in
    ?*/) PREFIX_DIR="${PREFIX_DIR%/}" ;;
esac

if [ -n "$PREFIX_DIR" ]; then
    RUNTIME_HOME="${PLURNK_INSTALL_HOME:-$PREFIX_DIR/lib/plurnk}"
    RUNTIME_BIN_DIR="${PLURNK_BIN_DIR:-$PREFIX_DIR/bin}"
    INSTALL_HOME="${DESTDIR_ROOT}${RUNTIME_HOME}"
    BIN_DIR="${DESTDIR_ROOT}${RUNTIME_BIN_DIR}"
else
    INSTALL_HOME="${PLURNK_INSTALL_HOME:-${XDG_DATA_HOME:-$HOME/.local/share}/plurnk}"
    BIN_DIR="${PLURNK_BIN_DIR:-$HOME/.local/bin}"
    RUNTIME_HOME="${INSTALL_HOME#"$DESTDIR_ROOT"}"
    RUNTIME_BIN_DIR="${BIN_DIR#"$DESTDIR_ROOT"}"
fi
NODE_DIST_URL_OVERRIDE="${PLURNK_NODE_DIST_URL:-}"
RELEASE_BASE_URL="${PLURNK_RELEASE_BASE_URL:-https://github.com/plurnk/plurnk/releases/download}"
REGISTRY_URL="${PLURNK_REGISTRY_URL:-https://registry.npmjs.org}"
TARBALL_URL_OVERRIDE="${PLURNK_TARBALL_URL:-}"
EXPLICIT_NPM_PACKAGE="${PLURNK_NPM_PACKAGE:-}"
NPM_PACKAGE="${EXPLICIT_NPM_PACKAGE:-@plurnk/plurnk}"
FORCE_ISOLATED="${PLURNK_ISOLATED_NODE:-0}"
INSTALL_DESKTOP="${PLURNK_INSTALL_DESKTOP:-1}"
INSTALL_SYSTEMD="${PLURNK_INSTALL_SYSTEMD:-1}"

print_usage() {
    cat <<EOF
usage: install.sh [--version <X.Y.Z>] [--sha256 <64-hex>] [--node-version <26.Y.Z>] [--uninstall]

options:
  --version <X.Y.Z>       Install exact @plurnk/plurnk SemVer release (default: ${DEFAULT_PLURNK_VERSION}; env: PLURNK_VERSION)
  --sha256 <64-hex>       Expected 64-hex SHA-256 digest of @plurnk/plurnk tarball (env: PLURNK_SHA256)
  --node-version <26.Y.Z> Download exact isolated Node.js >= 26 release (env: PLURNK_NODE_VERSION)
  --uninstall             Remove installed binaries, runtime, manpages, completions, and desktop files
  -h, --help              Print this help message and exit

environment:
  PLURNK_VERSION          Exact @plurnk/plurnk SemVer version to install (default: ${DEFAULT_PLURNK_VERSION})
  PLURNK_SHA256           Expected 64-hex SHA-256 digest of the @plurnk/plurnk tarball
  PLURNK_NODE_VERSION     Exact isolated Node.js SemVer version (>= 26.0.0)
  PLURNK_NODE_SHA256      Expected 64-hex SHA-256 digest of the Node.js archive
  PLURNK_INSTALL_LIBC     Override Linux libc detection (musl or glibc)
  PLURNK_RELEASE_BASE_URL Release checksum base URL (default: GitHub Releases)
  PLURNK_REGISTRY_URL     npm registry tarball base URL (default: https://registry.npmjs.org)
  PLURNK_TARBALL_URL      Override exact @plurnk/plurnk tarball download URL
  PLURNK_NODE_DIST_URL    Node.js distribution base URL
  PLURNK_INSTALL_HOME     Installation root directory
  PLURNK_BIN_DIR          Executable wrapper directory
EOF
}

UNINSTALL_MODE=0
HAS_VERSION_PIN=0
RAW_VERSION=""
HAS_SHA256_PIN=0
RAW_SHA256=""
HAS_NODE_VERSION_PIN=0
RAW_NODE_VERSION=""

while [ "$#" -gt 0 ]; do
    case "$1" in
        --uninstall)
            UNINSTALL_MODE=1
            shift
            ;;
        --version)
            if [ "$#" -lt 2 ]; then
                printf 'plurnk install: --version requires a SemVer value (X.Y.Z)\n' >&2
                exit 64
            fi
            HAS_VERSION_PIN=1
            RAW_VERSION="$2"
            shift 2
            ;;
        --version=*)
            HAS_VERSION_PIN=1
            RAW_VERSION="${1#--version=}"
            shift
            ;;
        --sha256)
            if [ "$#" -lt 2 ]; then
                printf 'plurnk install: --sha256 requires a 64-character hex SHA-256 digest\n' >&2
                exit 64
            fi
            HAS_SHA256_PIN=1
            RAW_SHA256="$2"
            shift 2
            ;;
        --sha256=*)
            HAS_SHA256_PIN=1
            RAW_SHA256="${1#--sha256=}"
            shift
            ;;
        --node-version)
            if [ "$#" -lt 2 ]; then
                printf 'plurnk install: --node-version requires a SemVer value (26.Y.Z)\n' >&2
                exit 64
            fi
            HAS_NODE_VERSION_PIN=1
            RAW_NODE_VERSION="$2"
            shift 2
            ;;
        --node-version=*)
            HAS_NODE_VERSION_PIN=1
            RAW_NODE_VERSION="${1#--node-version=}"
            shift
            ;;
        -h|--help)
            print_usage
            exit 0
            ;;
        *)
            printf 'plurnk install: unknown option: %s (usage: install.sh [--version <X.Y.Z>] [--sha256 <64-hex>] [--node-version <26.Y.Z>] [--uninstall])\n' "$1" >&2
            exit 64
            ;;
    esac
done

if [ "$HAS_VERSION_PIN" -eq 0 ] && [ -n "${PLURNK_VERSION:-}" ]; then
    HAS_VERSION_PIN=1
    RAW_VERSION="$PLURNK_VERSION"
fi
if [ "$HAS_SHA256_PIN" -eq 0 ] && [ -n "${PLURNK_SHA256:-}" ]; then
    HAS_SHA256_PIN=1
    RAW_SHA256="$PLURNK_SHA256"
fi
if [ "$HAS_NODE_VERSION_PIN" -eq 0 ] && [ -n "${PLURNK_NODE_VERSION:-}" ]; then
    HAS_NODE_VERSION_PIN=1
    RAW_NODE_VERSION="$PLURNK_NODE_VERSION"
fi

PINNED_VERSION=""
PINNED_SHA256=""
STAMPED_SHA256=""
USE_VERIFIED_TARBALL=0
PINNED_NODE_VERSION=""
PINNED_NODE_SHA256=""
LIBC_OVERRIDE="${PLURNK_INSTALL_LIBC:-}"

if [ "$UNINSTALL_MODE" -eq 0 ]; then
    if [ "$HAS_SHA256_PIN" -eq 1 ]; then
        if ! PINNED_SHA256="$(printf '%s\n' "$RAW_SHA256" | awk '
            NR == 1 && $0 ~ /^[0-9A-Fa-f]{64}$/ { ok = 1; out = tolower($0) }
            NR > 1 { ok = 0 }
            END { if (ok) print out; else exit 1 }
        ')"; then
            printf 'plurnk install: invalid --sha256 / PLURNK_SHA256 (expected 64-character hex SHA-256 digest)\n' >&2
            exit 64
        fi
    fi

    if [ -n "$DEFAULT_PLURNK_SHA256" ]; then
        if ! STAMPED_SHA256="$(printf '%s\n' "$DEFAULT_PLURNK_SHA256" | awk '
            NR == 1 && $0 ~ /^[0-9A-Fa-f]{64}$/ { ok = 1; out = tolower($0) }
            NR > 1 { ok = 0 }
            END { if (ok) print out; else exit 1 }
        ')"; then
            printf 'plurnk install: invalid DEFAULT_PLURNK_SHA256 stamp in installer\n' >&2
            exit 64
        fi
    fi

    if [ "$HAS_VERSION_PIN" -eq 1 ]; then
        case "$RAW_VERSION" in
            v*) PINNED_VERSION="${RAW_VERSION#v}" ;;
            *)  PINNED_VERSION="$RAW_VERSION" ;;
        esac
        if ! printf '%s\n' "$PINNED_VERSION" | awk '
            NR == 1 && $0 ~ /^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$/ { ok = 1 }
            NR > 1 { ok = 0 }
            END { exit(ok ? 0 : 1) }
        '; then
            printf 'plurnk install: invalid --version / PLURNK_VERSION %s (expected clean SemVer X.Y.Z)\n' "$RAW_VERSION" >&2
            exit 64
        fi
        USE_VERIFIED_TARBALL=1
    elif [ -n "$EXPLICIT_NPM_PACKAGE" ]; then
        NPM_PACKAGE="$EXPLICIT_NPM_PACKAGE"
        USE_VERIFIED_TARBALL=0
        if [ "$HAS_SHA256_PIN" -eq 1 ] && [ ! -f "$NPM_PACKAGE" ]; then
            printf 'plurnk install: --sha256 / PLURNK_SHA256 requires a SemVer --version or an existing local archive in PLURNK_NPM_PACKAGE\n' >&2
            exit 64
        fi
    else
        case "$DEFAULT_PLURNK_VERSION" in
            v*) PINNED_VERSION="${DEFAULT_PLURNK_VERSION#v}" ;;
            *)  PINNED_VERSION="$DEFAULT_PLURNK_VERSION" ;;
        esac
        if ! printf '%s\n' "$PINNED_VERSION" | awk '
            NR == 1 && $0 ~ /^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$/ { ok = 1 }
            NR > 1 { ok = 0 }
            END { exit(ok ? 0 : 1) }
        '; then
            printf 'plurnk install: invalid DEFAULT_PLURNK_VERSION %s (expected clean SemVer X.Y.Z)\n' "$DEFAULT_PLURNK_VERSION" >&2
            exit 64
        fi
        USE_VERIFIED_TARBALL=1
    fi

    if [ "$HAS_NODE_VERSION_PIN" -eq 1 ]; then
        case "$RAW_NODE_VERSION" in
            v*) PINNED_NODE_VERSION="${RAW_NODE_VERSION#v}" ;;
            *)  PINNED_NODE_VERSION="$RAW_NODE_VERSION" ;;
        esac
        if ! printf '%s\n' "$PINNED_NODE_VERSION" | awk '
            NR == 1 && $0 ~ /^[0-9]+\.[0-9]+\.[0-9]+$/ {
                split($0, parts, ".")
                if ((parts[1] + 0) >= 26) ok = 1
            }
            NR > 1 { ok = 0 }
            END { exit(ok ? 0 : 1) }
        '; then
            printf 'plurnk install: invalid --node-version / PLURNK_NODE_VERSION %s (expected X.Y.Z with major >= 26)\n' "$RAW_NODE_VERSION" >&2
            exit 64
        fi
    fi

    if [ -n "${PLURNK_NODE_SHA256:-}" ]; then
        if ! PINNED_NODE_SHA256="$(printf '%s\n' "$PLURNK_NODE_SHA256" | awk '
            NR == 1 && $0 ~ /^[0-9A-Fa-f]{64}$/ { ok = 1; out = tolower($0) }
            NR > 1 { ok = 0 }
            END { if (ok) print out; else exit 1 }
        ')"; then
            printf 'plurnk install: invalid PLURNK_NODE_SHA256 (expected 64-character hex SHA-256 digest)\n' >&2
            exit 64
        fi
    fi

    if [ -n "$LIBC_OVERRIDE" ]; then
        case "$LIBC_OVERRIDE" in
            musl|glibc) ;;
            *)
                printf 'plurnk install: invalid PLURNK_INSTALL_LIBC: %s (expected musl or glibc)\n' "$LIBC_OVERRIDE" >&2
                exit 64
                ;;
        esac
    fi
fi

if [ -n "$NODE_DIST_URL_OVERRIDE" ]; then
    NODE_DIST_URL="$NODE_DIST_URL_OVERRIDE"
elif [ -n "$PINNED_NODE_VERSION" ]; then
    NODE_DIST_URL="https://nodejs.org/dist/v${PINNED_NODE_VERSION}"
else
    NODE_DIST_URL="https://nodejs.org/dist/latest-v26.x"
fi

STAGE_DIR=""
ensure_stage_dir() {
    if [ -z "$STAGE_DIR" ]; then
        STAGE_DIR="$(mktemp -d "${TMPDIR:-/tmp}/plurnk-install.XXXXXX")"
    fi
}
cleanup() {
    if [ -n "$STAGE_DIR" ] && [ -d "$STAGE_DIR" ]; then
        rm -rf "$STAGE_DIR"
    fi
}
trap cleanup EXIT INT TERM

fetch_url() {
    if command -v curl >/dev/null 2>&1; then
        curl -fsSL "$1" -o "$2"
    elif command -v wget >/dev/null 2>&1; then
        wget -qO "$2" "$1"
    else
        printf 'plurnk install: curl or wget is required to download release archives.\n' >&2
        exit 1
    fi
}

sha256_file() {
    if command -v sha256sum >/dev/null 2>&1; then
        sha256sum "$1" | awk '{print tolower($1)}'
    elif command -v shasum >/dev/null 2>&1; then
        shasum -a 256 "$1" | awk '{print tolower($1)}'
    elif command -v openssl >/dev/null 2>&1; then
        openssl dgst -sha256 "$1" | awk '{print tolower($NF)}'
    else
        printf 'plurnk install: sha256sum, shasum, or openssl is required to verify release archives.\n' >&2
        exit 1
    fi
}

shell_quote() {
    printf "'%s'" "$(printf '%s' "$1" | sed "s/'/'\\\\''/g")"
}

desktop_exec_arg() {
    # shellcheck disable=SC2016
    _escaped="$(printf '%s' "$1" | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g' -e 's/`/\\`/g' -e 's/\$/\\$/g' -e 's/%/%%/g')"
    case "$1" in
        *[[:space:]\"\'\\\$\`\&\|\;\<\>\(\)\*\?\#\~=%]*)
            printf '"%s"' "$_escaped"
            ;;
        *)
            printf '%s' "$_escaped"
            ;;
    esac
}

systemd_exec_arg() {
    # shellcheck disable=SC2016
    _s_escaped="$(printf '%s' "$1" | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g' -e 's/%/%%/g' -e 's/\$/$$/g')"
    case "$1" in
        *[[:space:]\"\'\\\$%]*)
            printf '"%s"' "$_s_escaped"
            ;;
        *)
            printf '%s' "$_s_escaped"
            ;;
    esac
}

write_node_wrapper() {
    _wrapper_path="$1"
    _runtime_entry="$2"
    _quoted_entry="$(shell_quote "$_runtime_entry")"
    if [ "$ISOLATED" -eq 1 ]; then
        _quoted_node_bin_dir="$(shell_quote "$RUNTIME_HOME/node/bin")"
        _quoted_node_bin="$(shell_quote "$RUNTIME_HOME/node/bin/node")"
        cat >"$_wrapper_path" <<EOF
#!/bin/sh
PATH=${_quoted_node_bin_dir}:"\$PATH"
export PATH
exec ${_quoted_node_bin} ${_quoted_entry} "\$@"
EOF
    else
        cat >"$_wrapper_path" <<EOF
#!/bin/sh
exec node ${_quoted_entry} "\$@"
EOF
    fi
    chmod 0755 "$_wrapper_path"
}

UNAME_S="$(uname -s)"
case "$UNAME_S" in
    Linux) OS="linux" ;;
    Darwin) OS="darwin" ;;
    MINGW*|MSYS*|CYGWIN*|Windows_NT)
        printf 'plurnk install: Windows host shell (%s) is not supported; run this installer inside WSL2.\n' "$UNAME_S" >&2
        exit 1
        ;;
    *)
        printf 'plurnk install: unsupported operating system: %s\n' "$UNAME_S" >&2
        exit 1
        ;;
esac

if [ -n "$PREFIX_DIR" ]; then
    SHARE_DIR="${DESTDIR_ROOT}${PREFIX_DIR}/share"
else
    SHARE_DIR="${DESTDIR_ROOT}${XDG_DATA_HOME:-$HOME/.local/share}"
fi

if [ "$UNINSTALL_MODE" -eq 1 ]; then
    if [ -z "$DESTDIR_ROOT" ] && [ -x "$BIN_DIR/plurnk-service" ]; then
        "$BIN_DIR/plurnk-service" stop >/dev/null 2>&1 || true
    fi
    rm -f "$BIN_DIR/plurnk" "$BIN_DIR/plurnk-service"
    rm -rf "$INSTALL_HOME/app" "$INSTALL_HOME/node"
    rmdir "$INSTALL_HOME" 2>/dev/null || true
    rm -f \
        "$SHARE_DIR/man/man1/plurnk.1" \
        "$SHARE_DIR/man/man1/plurnk-service.1" \
        "$SHARE_DIR/bash-completion/completions/plurnk" \
        "$SHARE_DIR/bash-completion/completions/plurnk-service" \
        "$SHARE_DIR/zsh/site-functions/_plurnk" \
        "$SHARE_DIR/zsh/site-functions/_plurnk-service" \
        "$SHARE_DIR/fish/vendor_completions.d/plurnk.fish" \
        "$SHARE_DIR/fish/vendor_completions.d/plurnk-service.fish" \
        "$SHARE_DIR/applications/plurnk.desktop" \
        "$SHARE_DIR/icons/hicolor/scalable/apps/plurnk.svg" \
        "$SHARE_DIR/icons/hicolor/symbolic/apps/plurnk-symbolic.svg" \
        "$SHARE_DIR/icons/hicolor/192x192/apps/plurnk.png" \
        "$SHARE_DIR/icons/hicolor/512x512/apps/plurnk.png"
    if [ -n "$PREFIX_DIR" ]; then
        rm -f \
            "${DESTDIR_ROOT}${PREFIX_DIR}/lib/systemd/user/plurnk.service" \
            "${DESTDIR_ROOT}${PREFIX_DIR}/lib/systemd/user/plurnk.socket"
    fi
    printf 'Uninstalled plurnk from %s (user configuration and databases preserved).\n' "$BIN_DIR"
    exit 0
fi

ISOLATED=1
if [ "$FORCE_ISOLATED" != "1" ] && [ -z "$PINNED_NODE_VERSION" ] && [ -z "$PINNED_NODE_SHA256" ] && command -v node >/dev/null 2>&1 && command -v npm >/dev/null 2>&1; then
    NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || printf '0')"
    case "$NODE_MAJOR" in
        ''|*[!0-9]*) NODE_MAJOR=0 ;;
    esac
    if [ "$NODE_MAJOR" -ge 26 ]; then
        ISOLATED=0
    fi
fi

LIBC_SUFFIX=""
if [ "$OS" = "linux" ]; then
    if [ "$LIBC_OVERRIDE" = "musl" ]; then
        LIBC_SUFFIX="-musl"
    elif [ "$LIBC_OVERRIDE" = "glibc" ]; then
        LIBC_SUFFIX=""
    elif [ -f /etc/alpine-release ] || { ldd --version 2>&1 || true; } | grep -qi musl; then
        LIBC_SUFFIX="-musl"
    fi
fi

EXTRACTED_DIR=""
if [ "$ISOLATED" -eq 1 ]; then
    UNAME_M="$(uname -m)"
    case "$UNAME_M" in
        x86_64|amd64) ARCH="x64" ;;
        aarch64|arm64) ARCH="arm64" ;;
        *)
            printf 'plurnk install: unsupported architecture: %s\n' "$UNAME_M" >&2
            exit 1
            ;;
    esac

    ensure_stage_dir
    DIST_BASE="${NODE_DIST_URL%/}"
    fetch_url "$DIST_BASE/SHASUMS256.txt" "$STAGE_DIR/SHASUMS256.txt"

    MATCH_LINE="$(awk -v os="$OS" -v arch="$ARCH" -v libc="$LIBC_SUFFIX" -v ver="$PINNED_NODE_VERSION" '
        NF >= 2 {
            file = $2
            sub(/^\*/, "", file)
            if (ver != "") {
                if (file == ("node-v" ver "-" os "-" arch libc ".tar.gz")) {
                    print tolower($1) " " file
                    exit
                }
            } else if (file ~ ("^node-v26\\.[0-9]+\\.[0-9]+-" os "-" arch libc "\\.tar\\.gz$")) {
                print tolower($1) " " file
                exit
            }
        }
    ' "$STAGE_DIR/SHASUMS256.txt")"

    if [ -z "$MATCH_LINE" ]; then
        if [ -n "$PINNED_NODE_VERSION" ]; then
            printf 'plurnk install: could not find node-v%s-%s-%s%s.tar.gz in %s/SHASUMS256.txt\n' "$PINNED_NODE_VERSION" "$OS" "$ARCH" "$LIBC_SUFFIX" "$DIST_BASE" >&2
        else
            printf 'plurnk install: could not find node-v26.*-%s-%s%s.tar.gz in %s/SHASUMS256.txt\n' "$OS" "$ARCH" "$LIBC_SUFFIX" "$DIST_BASE" >&2
        fi
        exit 1
    fi

    EXPECTED_SHA="${MATCH_LINE%% *}"
    ARCHIVE_NAME="${MATCH_LINE#* }"
    if [ -n "$PINNED_NODE_SHA256" ] && [ "$EXPECTED_SHA" != "$PINNED_NODE_SHA256" ]; then
        printf 'plurnk install: SHA-256 verification failed for %s in SHASUMS256.txt (pinned PLURNK_NODE_SHA256 %s, listed %s)\n' "$ARCHIVE_NAME" "$PINNED_NODE_SHA256" "$EXPECTED_SHA" >&2
        exit 1
    fi

    fetch_url "$DIST_BASE/$ARCHIVE_NAME" "$STAGE_DIR/$ARCHIVE_NAME"

    ACTUAL_SHA="$(sha256_file "$STAGE_DIR/$ARCHIVE_NAME")"
    if [ "$ACTUAL_SHA" != "$EXPECTED_SHA" ]; then
        printf 'plurnk install: SHA-256 verification failed for %s (expected %s, got %s)\n' "$ARCHIVE_NAME" "$EXPECTED_SHA" "$ACTUAL_SHA" >&2
        exit 1
    fi
    if [ -n "$PINNED_NODE_SHA256" ] && [ "$ACTUAL_SHA" != "$PINNED_NODE_SHA256" ]; then
        printf 'plurnk install: SHA-256 verification failed for %s (pinned PLURNK_NODE_SHA256 %s, got %s)\n' "$ARCHIVE_NAME" "$PINNED_NODE_SHA256" "$ACTUAL_SHA" >&2
        exit 1
    fi

    mkdir -p "$STAGE_DIR/unpack"
    tar -xzf "$STAGE_DIR/$ARCHIVE_NAME" -C "$STAGE_DIR/unpack"
    EXTRACTED_DIR="$(find "$STAGE_DIR/unpack" -mindepth 1 -maxdepth 1 -type d | head -n 1)"
    if [ -z "$EXTRACTED_DIR" ] || [ ! -x "$EXTRACTED_DIR/bin/node" ]; then
        printf 'plurnk install: extracted Node.js archive did not contain bin/node\n' >&2
        exit 1
    fi
fi

NPM_INSTALL_TARGET=""
if [ "$USE_VERIFIED_TARBALL" -eq 1 ]; then
    ensure_stage_dir
    PKG_ARCHIVE="plurnk-plurnk-${PINNED_VERSION}.tgz"
    EXPECTED_PKG_SHA=""
    if [ -n "$PINNED_SHA256" ]; then
        EXPECTED_PKG_SHA="$PINNED_SHA256"
    elif [ -n "$STAMPED_SHA256" ] && [ "$PINNED_VERSION" = "${DEFAULT_PLURNK_VERSION#v}" ]; then
        EXPECTED_PKG_SHA="$STAMPED_SHA256"
    else
        RELEASE_BASE="${RELEASE_BASE_URL%/}"
        SUMS_URL="${RELEASE_BASE}/v${PINNED_VERSION}/SHA256SUMS"
        fetch_url "$SUMS_URL" "$STAGE_DIR/PLURNK_SHA256SUMS"
        EXPECTED_PKG_SHA="$(awk -v pkg="$PKG_ARCHIVE" -v alt="plurnk-${PINNED_VERSION}.tgz" '
            NF >= 2 && $1 ~ /^[0-9A-Fa-f]{64}$/ {
                file = $2
                sub(/^\*/, "", file)
                if (file == pkg || file == alt) {
                    print tolower($1)
                    exit
                }
            }
        ' "$STAGE_DIR/PLURNK_SHA256SUMS")"
        if [ -z "$EXPECTED_PKG_SHA" ]; then
            printf 'plurnk install: could not find %s in %s\n' "$PKG_ARCHIVE" "$SUMS_URL" >&2
            exit 1
        fi
    fi

    if [ -n "$TARBALL_URL_OVERRIDE" ]; then
        PKG_TARBALL_URL="$TARBALL_URL_OVERRIDE"
    else
        REGISTRY_BASE="${REGISTRY_URL%/}"
        PKG_TARBALL_URL="${REGISTRY_BASE}/@plurnk/plurnk/-/plurnk-${PINNED_VERSION}.tgz"
    fi
    fetch_url "$PKG_TARBALL_URL" "$STAGE_DIR/$PKG_ARCHIVE"

    ACTUAL_PKG_SHA="$(sha256_file "$STAGE_DIR/$PKG_ARCHIVE")"
    if [ "$ACTUAL_PKG_SHA" != "$EXPECTED_PKG_SHA" ]; then
        printf 'plurnk install: SHA-256 verification failed for %s (expected %s, got %s)\n' "$PKG_ARCHIVE" "$EXPECTED_PKG_SHA" "$ACTUAL_PKG_SHA" >&2
        exit 1
    fi
    NPM_INSTALL_TARGET="$STAGE_DIR/$PKG_ARCHIVE"
else
    if [ -n "$PINNED_SHA256" ]; then
        ACTUAL_PKG_SHA="$(sha256_file "$NPM_PACKAGE")"
        if [ "$ACTUAL_PKG_SHA" != "$PINNED_SHA256" ]; then
            printf 'plurnk install: SHA-256 verification failed for %s (expected %s, got %s)\n' "$NPM_PACKAGE" "$PINNED_SHA256" "$ACTUAL_PKG_SHA" >&2
            exit 1
        fi
    fi
    NPM_INSTALL_TARGET="$NPM_PACKAGE"
fi

mkdir -p "$INSTALL_HOME/app" "$BIN_DIR"
if [ "$ISOLATED" -eq 1 ]; then
    rm -rf "$INSTALL_HOME/node"
    mv "$EXTRACTED_DIR" "$INSTALL_HOME/node"
    PATH="$INSTALL_HOME/node/bin:$PATH"
    export PATH
    NPM_BIN="$INSTALL_HOME/node/bin/npm"
else
    NPM_BIN="npm"
fi

"$NPM_BIN" install --prefix "$INSTALL_HOME/app" --no-fund --no-audit --ignore-scripts "$NPM_INSTALL_TARGET" >/dev/null

ENTRY_JS="$INSTALL_HOME/app/node_modules/@plurnk/plurnk/bin/plurnk.js"
if [ ! -f "$ENTRY_JS" ]; then
    printf 'plurnk install: expected entrypoint missing at %s\n' "$ENTRY_JS" >&2
    exit 1
fi

RUNTIME_ENTRY_JS="$RUNTIME_HOME/app/node_modules/@plurnk/plurnk/bin/plurnk.js"
WRAPPER="$BIN_DIR/plurnk"
RUNTIME_WRAPPER="$RUNTIME_BIN_DIR/plurnk"
write_node_wrapper "$WRAPPER" "$RUNTIME_ENTRY_JS"

SERVICE_REL=""
if [ -f "$INSTALL_HOME/app/node_modules/@plurnk/plurnk-service/dist/service.js" ]; then
    SERVICE_REL="app/node_modules/@plurnk/plurnk-service"
elif [ -f "$INSTALL_HOME/app/node_modules/@plurnk/plurnk/node_modules/@plurnk/plurnk-service/dist/service.js" ]; then
    SERVICE_REL="app/node_modules/@plurnk/plurnk/node_modules/@plurnk/plurnk-service"
fi
SERVICE_WRAPPER=""
RUNTIME_SERVICE_WRAPPER=""
if [ -n "$SERVICE_REL" ]; then
    SERVICE_WRAPPER="$BIN_DIR/plurnk-service"
    RUNTIME_SERVICE_WRAPPER="$RUNTIME_BIN_DIR/plurnk-service"
    write_node_wrapper "$SERVICE_WRAPPER" "$RUNTIME_HOME/$SERVICE_REL/dist/service.js"
fi

POSIX_DIR="$INSTALL_HOME/app/node_modules/@plurnk/plurnk/dist/posix"
if [ -d "$POSIX_DIR" ]; then
    if [ -f "$POSIX_DIR/man/plurnk.1" ]; then
        mkdir -p "$SHARE_DIR/man/man1"
        cp "$POSIX_DIR/man/plurnk.1" "$SHARE_DIR/man/man1/plurnk.1"
    fi
    if [ -f "$POSIX_DIR/completions/plurnk.bash" ]; then
        mkdir -p "$SHARE_DIR/bash-completion/completions"
        cp "$POSIX_DIR/completions/plurnk.bash" "$SHARE_DIR/bash-completion/completions/plurnk"
    fi
    if [ -f "$POSIX_DIR/completions/_plurnk" ]; then
        mkdir -p "$SHARE_DIR/zsh/site-functions"
        cp "$POSIX_DIR/completions/_plurnk" "$SHARE_DIR/zsh/site-functions/_plurnk"
    fi
    if [ -f "$POSIX_DIR/completions/plurnk.fish" ]; then
        mkdir -p "$SHARE_DIR/fish/vendor_completions.d"
        cp "$POSIX_DIR/completions/plurnk.fish" "$SHARE_DIR/fish/vendor_completions.d/plurnk.fish"
    fi
fi
if [ -n "$SERVICE_REL" ]; then
    SERVICE_DIR="$INSTALL_HOME/$SERVICE_REL"
    if [ -f "$SERVICE_DIR/dist/man/plurnk-service.1" ]; then
        mkdir -p "$SHARE_DIR/man/man1"
        cp "$SERVICE_DIR/dist/man/plurnk-service.1" "$SHARE_DIR/man/man1/plurnk-service.1"
    fi
    if [ -f "$SERVICE_DIR/dist/completions/plurnk-service.bash" ]; then
        mkdir -p "$SHARE_DIR/bash-completion/completions"
        cp "$SERVICE_DIR/dist/completions/plurnk-service.bash" "$SHARE_DIR/bash-completion/completions/plurnk-service"
    fi
    if [ -f "$SERVICE_DIR/dist/completions/_plurnk-service" ]; then
        mkdir -p "$SHARE_DIR/zsh/site-functions"
        cp "$SERVICE_DIR/dist/completions/_plurnk-service" "$SHARE_DIR/zsh/site-functions/_plurnk-service"
    fi
    if [ -f "$SERVICE_DIR/dist/completions/plurnk-service.fish" ]; then
        mkdir -p "$SHARE_DIR/fish/vendor_completions.d"
        cp "$SERVICE_DIR/dist/completions/plurnk-service.fish" "$SHARE_DIR/fish/vendor_completions.d/plurnk-service.fish"
    fi
    if [ -n "$PREFIX_DIR" ] && [ "$INSTALL_SYSTEMD" != "0" ] && [ "$OS" = "linux" ]; then
        SYSTEMD_USER_DIR="${DESTDIR_ROOT}${PREFIX_DIR}/lib/systemd/user"
        if [ -f "$SERVICE_DIR/plurnk.service" ]; then
            mkdir -p "$SYSTEMD_USER_DIR"
            SYSTEMD_EXEC="$(systemd_exec_arg "$RUNTIME_SERVICE_WRAPPER")"
            UNIT_TARGET="$SYSTEMD_USER_DIR/plurnk.service"
            : >"$UNIT_TARGET"
            while IFS= read -r line || [ -n "$line" ]; do
                case "$line" in
                    "ExecStart=/usr/bin/env plurnk-service "*)
                        printf 'ExecStart=%s %s\n' "$SYSTEMD_EXEC" "${line#ExecStart=/usr/bin/env plurnk-service }" >>"$UNIT_TARGET"
                        ;;
                    "ExecReload=/usr/bin/env plurnk-service "*)
                        printf 'ExecReload=%s %s\n' "$SYSTEMD_EXEC" "${line#ExecReload=/usr/bin/env plurnk-service }" >>"$UNIT_TARGET"
                        ;;
                    *)
                        printf '%s\n' "$line" >>"$UNIT_TARGET"
                        ;;
                esac
            done <"$SERVICE_DIR/plurnk.service"
        fi
        if [ -f "$SERVICE_DIR/plurnk.socket" ]; then
            mkdir -p "$SYSTEMD_USER_DIR"
            cp "$SERVICE_DIR/plurnk.socket" "$SYSTEMD_USER_DIR/plurnk.socket"
        fi
    fi
fi

if [ "$INSTALL_DESKTOP" != "0" ] && [ "$OS" = "linux" ]; then
    if [ -f "$POSIX_DIR/applications/plurnk.desktop" ]; then
        if [ -n "$PREFIX_DIR" ]; then
            DESKTOP_DATA_HOME="${DESTDIR_ROOT}${PREFIX_DIR}/share"
        else
            DESKTOP_DATA_HOME="${DESTDIR_ROOT}${XDG_DATA_HOME:-$HOME/.local/share}"
        fi
        APPS_DIR="$DESKTOP_DATA_HOME/applications"
        ICONS_DIR="$DESKTOP_DATA_HOME/icons/hicolor"
        mkdir -p "$APPS_DIR" "$ICONS_DIR/scalable/apps" "$ICONS_DIR/symbolic/apps" "$ICONS_DIR/192x192/apps" "$ICONS_DIR/512x512/apps"
        DESKTOP_EXEC="$(desktop_exec_arg "$RUNTIME_WRAPPER")"
        DESKTOP_TARGET="$APPS_DIR/plurnk.desktop"
        : >"$DESKTOP_TARGET"
        while IFS= read -r line || [ -n "$line" ]; do
            case "$line" in
                "Exec=plurnk "*)
                    printf 'Exec=%s %s\n' "$DESKTOP_EXEC" "${line#Exec=plurnk }" >>"$DESKTOP_TARGET"
                    ;;
                "Exec=plurnk")
                    printf 'Exec=%s\n' "$DESKTOP_EXEC" >>"$DESKTOP_TARGET"
                    ;;
                *)
                    printf '%s\n' "$line" >>"$DESKTOP_TARGET"
                    ;;
            esac
        done <"$POSIX_DIR/applications/plurnk.desktop"
        if [ -f "$POSIX_DIR/icons/hicolor/scalable/apps/plurnk.svg" ]; then
            cp "$POSIX_DIR/icons/hicolor/scalable/apps/plurnk.svg" "$ICONS_DIR/scalable/apps/plurnk.svg"
        fi
        if [ -f "$POSIX_DIR/icons/hicolor/symbolic/apps/plurnk-symbolic.svg" ]; then
            cp "$POSIX_DIR/icons/hicolor/symbolic/apps/plurnk-symbolic.svg" "$ICONS_DIR/symbolic/apps/plurnk-symbolic.svg"
        fi
        if [ -f "$POSIX_DIR/icons/hicolor/192x192/apps/plurnk.png" ]; then
            cp "$POSIX_DIR/icons/hicolor/192x192/apps/plurnk.png" "$ICONS_DIR/192x192/apps/plurnk.png"
        fi
        if [ -f "$POSIX_DIR/icons/hicolor/512x512/apps/plurnk.png" ]; then
            cp "$POSIX_DIR/icons/hicolor/512x512/apps/plurnk.png" "$ICONS_DIR/512x512/apps/plurnk.png"
        fi
        if [ -z "$DESTDIR_ROOT" ]; then
            if command -v update-desktop-database >/dev/null 2>&1; then
                update-desktop-database "$APPS_DIR" >/dev/null 2>&1 || true
            fi
            if command -v gtk-update-icon-cache >/dev/null 2>&1; then
                gtk-update-icon-cache -f -t "$ICONS_DIR" >/dev/null 2>&1 || true
            fi
        fi
        printf 'Installed desktop launcher -> %s\n' "$DESKTOP_TARGET"
    fi
fi

printf 'Installed plurnk -> %s\n' "$WRAPPER"
if [ -n "$SERVICE_WRAPPER" ]; then
    printf 'Installed plurnk-service -> %s\n' "$SERVICE_WRAPPER"
fi
case ":${PATH:-}:" in
    *":$BIN_DIR:"*)
        printf 'Run plurnk to start.\n'
        ;;
    *)
        if [ "$OS" = "darwin" ]; then
            printf 'Add %s to PATH (for example in ~/.zprofile), then run plurnk.\n' "$BIN_DIR"
        else
            printf 'Add %s to PATH, then run plurnk.\n' "$BIN_DIR"
        fi
        ;;
esac

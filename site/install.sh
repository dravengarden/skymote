#!/bin/sh
# Install or update the command `skymote` for this user, on Linux or a Mac with Apple silicon:
#   curl -fsSL https://dravengarden.github.io/skymote/install.sh | sh
# It writes ~/.local/share/skymote and the link ~/.local/bin/skymote. Remove both to uninstall.
set -eu

main() {
    case "$(uname -s)-$(uname -m)" in
        Darwin-arm64) system=aarch64-darwin ;;
        Linux-x86_64) system=x86_64-linux ;;
        Linux-aarch64 | Linux-arm64) system=aarch64-linux ;;
        *) fail "there is no program for $(uname -s) on $(uname -m)" ;;
    esac
    from=${SKYMOTE_RELEASE:-https://github.com/dravengarden/skymote/releases/latest/download}
    share=$HOME/.local/share bin=$HOME/.local/bin name=skymote-$system.tar.gz

    mkdir -p "$share" "$bin"
    if [ -e "$bin/skymote" ] && [ ! -L "$bin/skymote" ]; then fail "$bin/skymote exists and is not a link; move it away first"; fi
    new=$(mktemp -d "$share/.skymote.XXXXXX")
    trap 'rm -rf "$new"' EXIT
    echo "Downloading $name"
    curl -fsSL "$from/$name" -o "$new/$name"
    curl -fsSL "$from/SHA256SUMS" -o "$new/SHA256SUMS"
    (cd "$new" && grep " $name\$" SHA256SUMS >sum && check sum >/dev/null) || fail "the download is damaged"
    tar -xzf "$new/$name" -C "$new"
    version=$("$new/skymote/skymote" --version)

    # A command that is running keeps its old files.
    rm -rf "$share/skymote"
    mv "$new/skymote" "$share/skymote"
    ln -sfn "$share/skymote/skymote" "$bin/skymote"
    echo "Installed $version as $bin/skymote"
    case ":$PATH:" in *":$bin:"*) ;; *) echo "Add $bin to your PATH to use it" ;; esac
}
check() { if command -v sha256sum >/dev/null; then sha256sum -c "$1"; else shasum -a 256 -c "$1"; fi; }
fail() {
    echo "skymote: $1" >&2
    exit 1
}
main

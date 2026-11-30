#!/bin/sh
set -eu

fail() {
    printf '%s\n' "$*" >&2
    exit 1
}

[ "$(uname -s)" = Linux ] || fail 'Run this installer on the Linux Docker host.'
[ "$(id -u)" -eq 0 ] || fail 'Run this installer with sudo.'
case "$(uname -m)" in
    x86_64) arch=x86_64 ;;
    aarch64) arch=aarch64 ;;
    *) fail 'Supported Linux architectures are x86_64 and aarch64.' ;;
esac
for tool in curl sha512sum tar docker dockerd; do
    command -v "$tool" >/dev/null || fail "Install $tool before running this installer."
done

modprobe tun || true
[ -c /dev/net/tun ] || fail 'Enable /dev/net/tun on the Docker host and retry.'

release="https://storage.googleapis.com/gvisor/releases/release/${GVISOR_VERSION:-latest}/$arch"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
trap 'exit 1' HUP INT TERM

(
    cd "$work"
    # Current releases bundle the binaries and sidecars. Older pins use individual files.
    status=$(curl -sSL -w '%{http_code}' -o gvisor.tar.zstd.sha512 "$release/gvisor.tar.zstd.sha512")
    case "$status" in
        200)
            command -v zstd >/dev/null || fail 'Install zstd to unpack the gVisor release archive.'
            curl -fsSL -o gvisor.tar.zstd "$release/gvisor.tar.zstd"
            sha512sum --strict -c gvisor.tar.zstd.sha512
            zstd -d gvisor.tar.zstd -o gvisor.tar
            tar -xf gvisor.tar
            ;;
        404)
            for binary in runsc containerd-shim-runsc-v1; do
                curl -fsSL -o "$binary" "$release/$binary"
                curl -fsSL -o "$binary.sha512" "$release/$binary.sha512"
                sha512sum --strict -c "$binary.sha512"
            done
            ;;
        *) fail "Could not download gVisor release checksum (HTTP $status)." ;;
    esac
    install -d -m 0755 /usr/local/bin
    if [ -d gvisor-bin ]; then
        install -d -m 0755 /usr/local/bin/gvisor-bin
        install -m 0755 gvisor-bin/* /usr/local/bin/gvisor-bin/
    fi
    install -m 0755 runsc containerd-shim-runsc-v1 /usr/local/bin/
)

config=/etc/docker/daemon.json
backup=$config.pre-truebot
install -d /etc/docker
if [ -e "$config" ]; then
    cp -p "$config" "$work/daemon.json"
    if [ ! -e "$backup" ]; then
        cp -p "$config" "$backup"
    fi
fi

if ! /usr/local/bin/runsc install ||
   ! /usr/local/bin/runsc install --runtime=runsc-dind -- --net-raw --allow-packet-socket-write ||
   ! dockerd --validate --config-file "$config"; then
    if [ -e "$work/daemon.json" ]; then
        cp -p "$work/daemon.json" "$config"
    else
        rm -f "$config"
    fi
    fail 'Docker runtime configuration failed. Restored the pre-install daemon configuration.'
fi

runtime_check='{{if and (index .Runtimes "runsc") (index .Runtimes "runsc-dind")}}ok{{end}}'
if [ -d /run/systemd/system ] && command -v systemctl >/dev/null; then
    systemctl reload-or-restart docker
else
    printf 'Reload the Docker daemon manually, then run: docker info --format '\''%s'\''\n' "$runtime_check"
    /usr/local/bin/runsc --version
    exit 0
fi
registered=
for _ in 1 2 3 4 5 6 7 8 9 10; do
    if [ "$(docker info --format "$runtime_check")" = ok ]; then
        registered=1
        break
    fi
    sleep 0.5
done
[ -n "$registered" ] || fail 'Docker has not registered both runsc and runsc-dind.'
/usr/local/bin/runsc --version

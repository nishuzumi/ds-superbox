#!/bin/sh
set -eu
[ "$#" -gt 0 ] || set -- /usr/bin/sleep infinity

if [ "$(id -u)" != 0 ]; then
    exec "$@"
fi

# Replace any old log without opening a path under /tmp as root.
log=$(mktemp /tmp/dockerd.XXXXXX)
chgrp ubuntu "$log"
chmod 0640 "$log"
(
    mv -Tf "$log" /tmp/dockerd.log
    exec dockerd --iptables=false --ip6tables=false --host=unix:///var/run/docker.sock --group=ubuntu --log-level=warn
) >"$log" 2>&1 &
pid=$!

if ! timeout 20 sh -c '
    while [ -d "/proc/$1" ]; do
        curl -qfs --noproxy "*" --unix-socket /var/run/docker.sock http://localhost/_ping >/dev/null 2>&1 && exit 0
        sleep 0.25
    done
    exit 1
' sh "$pid"; then
    if [ ! -d "/proc/$pid" ]; then
        echo 'Docker daemon exited before becoming ready. See /tmp/dockerd.log.' >&2
        exit 1
    fi
    echo 'Docker daemon did not become ready within 20 seconds. See /tmp/dockerd.log.' >&2
fi

export HOME=/home/ubuntu USER=ubuntu LOGNAME=ubuntu
exec setpriv --reuid=1000 --regid=1000 --clear-groups -- "$@"

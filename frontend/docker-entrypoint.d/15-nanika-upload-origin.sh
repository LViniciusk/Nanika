#!/bin/sh
set -eu

invalid_origin() {
    echo "NANIKA_UPLOAD_ORIGIN deve ser uma origem HTTPS, sem caminho, credenciais, consulta ou fragmento." >&2
    exit 1
}

origin=${NANIKA_UPLOAD_ORIGIN:?NANIKA_UPLOAD_ORIGIN é obrigatória.}
case "$origin" in
    *[[:space:]]*) invalid_origin ;;
esac
printf '%s\n' "$origin" |
    grep -Eq '^https://([a-zA-Z0-9.-]+|\[[a-fA-F0-9:.]+\])(:[0-9]{1,5})?/?$' || invalid_origin
origin=${origin%/}
port=$(printf '%s\n' "$origin" | sed -nE 's/^.*:([0-9]{1,5})$/\1/p')
if [ -n "$port" ] && { [ "$port" -lt 1 ] || [ "$port" -gt 65535 ]; }; then
    invalid_origin
fi

printf 'default "%s";\n' "$origin" > /etc/nginx/conf.d/nanika-upload-origin.map

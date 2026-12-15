#!/bin/sh
list="$(dirname "$0")/http-up.urls"
out=""
while read -r url; do
    [ -z "$url" ] && continue
    code=$(curl -sS -o /dev/null -w '%{http_code}' --max-time 15 "$url" 2>"${TMPDIR:-/tmp}/http-up.err")
    status=$?
    if [ "$status" -eq 60 ] || [ "$status" -eq 35 ] || [ "$status" -eq 51 ] || [ "$status" -eq 58 ]; then
        problem="its certificate is not valid"
    elif [ "$status" -ne 0 ]; then
        problem="it did not answer ($(head -c 120 "${TMPDIR:-/tmp}/http-up.err" | tr -d '"\\\n'))"
    elif [ "$code" != "200" ]; then
        problem="it answered $code instead of 200"
    else
        continue
    fi
    entry=$(printf '{"subject":"%s","title":"%s is down: %s","severity":"high"}' "$url" "$url" "$problem")
    out="${out:+$out,}$entry"
done < "$list"
[ -z "$out" ] && exit 0
printf '[%s]\n' "$out"
exit 1

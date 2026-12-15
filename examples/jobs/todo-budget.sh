#!/bin/sh
state="${MAINTAIN_STATE:?}"
mkdir -p "$state"
now=$(grep -rEIw --exclude-dir=.git --exclude-dir=node_modules --exclude-dir=.maintain -e 'TODO|FIXME' . | wc -l | tr -d ' ')
file="$state/todo-count"
if [ ! -f "$file" ]; then
    echo "$now" > "$file"
    exit 0
fi
before=$(cat "$file")
if [ "$now" -le "$before" ]; then
    echo "$now" > "$file"
    exit 0
fi
printf '[{"subject":"todo-count","title":"TODO and FIXME notes grew from %s to %s","severity":"low","detail":"The baseline is the lowest count seen so far. Resolve notes, or delete %s to accept the new count."}]\n' "$before" "$now" "$file"
exit 1

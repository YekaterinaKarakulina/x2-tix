#!/usr/bin/env bash
# Move the app to the X2 SDK of image IMAGE (a tag or a digest of ghcr.io/algox2/x2sdk), the
# one step of an SDK upgrade that changes the repo:
#   1. pull IMAGE on the server and pin it by its digest, which a re-pushed tag cannot move
#   2. read the X2 protocol version it speaks (acr dmmeta.nsversion:x2)
#   3. replace vendor/x2sdk with the image's TypeScript client: the files src/x2.ts imports,
#      and every file they import in turn
#   4. write vendor/x2sdk/VERSION (the pinned image and its protocol), which scripts/setup.sh
#      reads as the image the server runs
#   5. typecheck and run the unit tests
# It leaves the change uncommitted.  Before a deploy, run scripts/itest.sh, which plays the
# whole sale on a separate X2 of the new image; and note that the X2 server promises nothing
# about reading the instance an older server wrote.
#
#   scripts/sdk-update.sh ghcr.io/algox2/x2sdk:0.2.2
#
# X2HOST names the server, which pulls the image (root@2.29.187.39).

set -euo pipefail
host="${X2HOST:-root@2.29.187.39}"
cd "$(dirname "$0")/.."
if [ $# -ne 1 ]; then
    echo "usage: scripts/sdk-update.sh <image, e.g. ghcr.io/algox2/x2sdk:0.2.2>" >&2
    exit 1
fi
image="$1"

meta=$(ssh "$host" bash -s "$image" <<'EOF'
set -euo pipefail
image="$1"
if ! podman pull -q "$image" >/dev/null 2>&1; then
    if ! podman image exists "$image"; then
        echo "sdk-update: cannot pull $image; log in on the server: podman login --authfile /root/.config/containers/auth.json ghcr.io -u <GitHub user>" >&2
        exit 1
    fi
    echo "sdk-update: WARNING: cannot pull $image, so the copy the server holds is pinned; log in to see whether the registry moved the tag" >&2
fi
digest=$(podman image inspect "$image" --format '{{.Digest}}')
repo="${image%@*}"
repo="${repo%:*}"
pinned="$repo@$digest"
proto=$(podman run --rm "$pinned" bash -c 'cd /x2sdk && bin/acr dmmeta.nsversion:x2' | grep -o 'version:[0-9.]*' | cut -d: -f2)
if [ -z "$proto" ]; then
    echo "sdk-update: $pinned prints no protocol version (acr dmmeta.nsversion:x2)" >&2
    exit 1
fi
echo "$pinned $proto"
EOF
)
pinned="${meta% *}"
proto="${meta#* }"
echo "sdk-update: $image is $pinned, protocol $proto"

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
ssh "$host" "podman run --rm $pinned tar -C /x2sdk/ts -cf - lib_x2cli gen" | tar -C "$tmp" -xf -

# the files src/x2.ts imports from vendor/x2sdk, and every file they import in turn
node - "$tmp" > "$tmp/closure" <<'EOF'
const fs = require('node:fs'), path = require('node:path')
const root = process.argv[2]
const seen = new Set()
const todo = [...fs.readFileSync('src/x2.ts', 'utf-8').matchAll(/from '\.\.\/vendor\/x2sdk\/([^']+)'/g)].map((m) => m[1])
while (todo.length) {
  const rel = path.normalize(todo.pop())
  const file = fs.existsSync(path.join(root, rel + '.ts')) ? rel + '.ts' : rel
  if (seen.has(file)) continue
  if (!fs.existsSync(path.join(root, file))) {
    console.error(`sdk-update: the image has no ${file}, which the client imports`)
    process.exit(1)
  }
  seen.add(file)
  for (const m of fs.readFileSync(path.join(root, file), 'utf-8').matchAll(/(?:from|import\()\s*["']([^"']+)["']/g)) {
    if (m[1].startsWith('.')) todo.push(path.join(path.dirname(file), m[1]))
  }
}
console.log([...seen].sort().join('\n'))
EOF
rm -rf vendor/x2sdk/lib_x2cli vendor/x2sdk/gen
while read -r f; do
    install -D -m 644 "$tmp/$f" "vendor/x2sdk/$f"
done < "$tmp/closure"
cat > vendor/x2sdk/VERSION <<EOF
# The X2 SDK this app vendors and the server runs; scripts/sdk-update.sh writes this file.
image $image
pinned $pinned
protocol $proto
EOF
echo "sdk-update: vendor/x2sdk holds $(wc -l < "$tmp/closure") files of $pinned"
pnpm typecheck
pnpm test
git status --short vendor/x2sdk

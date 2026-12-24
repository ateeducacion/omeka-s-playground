#!/bin/sh

# Build a readonly Omeka S bundle and manifest for a specific Omeka version.
#
# Usage:
#   OMEKA_VERSION=4.3.0 scripts/build-omeka-bundle.sh
#   OMEKA_VERSION=4.1.1 scripts/build-omeka-bundle.sh
#
# Environment:
#   OMEKA_VERSION     Required. Must match a version in
#                     src/shared/omeka-versions.js (default: the declared
#                     default version).
#   OMEKA_REF         Override the git remote URL (only used for source
#                     type "git" — backward compat with the old single
#                     version build).
#   OMEKA_REF_BRANCH  Override the git branch (same as above).
#   MYSQL_SHIM_DIR    Local php/mysql-shim checkout to bundle instead of the
#                     pinned commit (see scripts/fetch-mysql-shim.sh).

set -eu

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
REPO_DIR=$(CDPATH= cd -- "$SCRIPT_DIR/.." && pwd)
WORK_DIR=${WORK_DIR:-"$REPO_DIR/.cache/build-omeka"}
DIST_ROOT=${DIST_ROOT:-"$REPO_DIR/assets/omeka"}
MANIFEST_DIR=${MANIFEST_DIR:-"$REPO_DIR/assets/manifests"}

# Resolve the requested version against the shared version resolver so the
# build script, the browser runtime, and the shell UI all share a single
# source of truth for supported versions.
VERSION_REQUEST=${OMEKA_VERSION:-}
META_JSON=$(VERSION_REQUEST="${VERSION_REQUEST}" node --input-type=module -e "
  import('${REPO_DIR}/src/shared/omeka-versions.js').then((m) => {
    const requested = process.env.VERSION_REQUEST || '';
    const resolved = requested ? m.resolveOmekaVersion(requested) : m.DEFAULT_OMEKA_VERSION;
    if (!resolved) {
      console.error(\`Unsupported OMEKA_VERSION: \${requested}\`);
      process.exit(2);
    }
    const meta = m.getOmekaVersionMetadata(resolved);
    process.stdout.write(JSON.stringify(meta));
  }).catch((err) => {
    console.error(err?.stack || String(err));
    process.exit(1);
  });
")

get_meta() {
  printf '%s' "$META_JSON" | node -e "
    let data = '';
    process.stdin.on('data', (c) => { data += c; });
    process.stdin.on('end', () => {
      const meta = JSON.parse(data);
      const key = process.argv[1];
      const value = key.split('.').reduce((o, k) => (o == null ? o : o[k]), meta);
      process.stdout.write(value == null ? '' : String(value));
    });
  " "$1"
}

VERSION=$(get_meta version)
SOURCE_TYPE=$(get_meta source.type)
MANIFEST_FILE=$(get_meta manifestFile)
BUNDLE_DIR_NAME=$(get_meta bundleDir)

if [ -z "$VERSION" ] || [ -z "$SOURCE_TYPE" ] || [ -z "$MANIFEST_FILE" ] || [ -z "$BUNDLE_DIR_NAME" ]; then
  echo "build-omeka-bundle: unable to resolve metadata for version '${VERSION_REQUEST:-<default>}'." >&2
  exit 2
fi

DIST_DIR="$DIST_ROOT/$BUNDLE_DIR_NAME"
MANIFEST_PATH="$MANIFEST_DIR/$MANIFEST_FILE"

case "$SOURCE_TYPE" in
  git)
    SOURCE_REPO=${OMEKA_REF:-$(get_meta source.repository)}
    SOURCE_BRANCH=${OMEKA_REF_BRANCH:-$(get_meta source.branch)}
    SOURCE_DIR=$("$SCRIPT_DIR/fetch-omeka-source.sh" "$SOURCE_REPO" "$SOURCE_BRANCH" "$VERSION")
    SOURCE_COMMIT=$(git -C "$SOURCE_DIR" rev-parse HEAD)
    SOURCE_URL="$SOURCE_REPO"
    SOURCE_REF="$SOURCE_BRANCH"
    ;;
  release-zip)
    RELEASE_URL=$(get_meta source.url)
    SOURCE_DIR=$("$SCRIPT_DIR/fetch-omeka-release.sh" "$VERSION" "$RELEASE_URL")
    SOURCE_COMMIT=""
    SOURCE_URL="$RELEASE_URL"
    SOURCE_REF="v$VERSION"
    ;;
  *)
    echo "build-omeka-bundle: unsupported source type '$SOURCE_TYPE'." >&2
    exit 2
    ;;
esac

STAGE_DIR="$WORK_DIR/$BUNDLE_DIR_NAME/stage"
OMEKA_STAGE="$STAGE_DIR/omeka"

rm -rf "$STAGE_DIR"
mkdir -p "$OMEKA_STAGE" "$DIST_DIR" "$MANIFEST_DIR"

cp -R "$SOURCE_DIR"/. "$OMEKA_STAGE"
rm -rf "$OMEKA_STAGE/.git" "$OMEKA_STAGE/node_modules" "$OMEKA_STAGE/.github" "$OMEKA_STAGE/tests"

# The browser runtime currently lacks fileinfo. Keep the web bundle bootable
# by relaxing the environment gate while we work on a custom runtime build.
perl -0pi -e "s/const PHP_REQUIRED_EXTENSIONS = \\['fileinfo', 'mbstring', 'PDO', 'xml'\\];/const PHP_REQUIRED_EXTENSIONS = ['mbstring', 'PDO'];/" \
  "$OMEKA_STAGE/application/src/Stdlib/Environment.php"

# Keep the browser bundle self-contained. Remote fonts and external CDN assets
# are brittle under SW-scoped static hosting, so force local assets only.
perl -0pi -e "s/'use_externals' => true/'use_externals' => false/" \
  "$OMEKA_STAGE/application/config/module.config.php"
perl -0pi -e "s/\\n\\\$this->headLink\\(\\)->prependStylesheet\\('\\/\\/fonts\\.googleapis\\.com[^\\n]+;//g" \
  "$OMEKA_STAGE/application/view/layout/layout-admin.phtml" \
  "$OMEKA_STAGE/application/view/layout/layout.phtml" \
  "$OMEKA_STAGE/application/view/common/user-bar.phtml"

# Experimental MySQL-dialect mode (?db=mysql, ADR-0037): every bundle carries
# the mysql-shim library at /www/omeka/mysql-shim, and the environment check
# accepts its Doctrine driver without ext-pdo_mysql. Both steps fail the build
# on any mismatch; the default SQLite mode never loads either.
"$SCRIPT_DIR/fetch-mysql-shim.sh" "$OMEKA_STAGE/mysql-shim"
node "$SCRIPT_DIR/patch-omeka-source.mjs" "$OMEKA_STAGE"

if [ ! -d "$OMEKA_STAGE/vendor" ]; then
  if command -v composer >/dev/null 2>&1; then
    composer install --working-dir="$OMEKA_STAGE" --no-dev --prefer-dist --no-progress --no-interaction --ignore-platform-reqs >&2
  else
    echo "composer is required to materialize Omeka vendor dependencies for the browser bundle." >&2
    exit 1
  fi
fi

RELEASE=$(php -r 'preg_match("/const VERSION = \x27([^\x27]+)\x27;/", file_get_contents("'"$OMEKA_STAGE"'/application/Module.php"), $m); echo $m[1] ?? "unknown";')
if [ -z "$RELEASE" ] || [ "$RELEASE" = "unknown" ]; then
  RELEASE="$VERSION"
fi
SAFE_RELEASE=$(printf '%s' "$RELEASE" | sed 's/[^A-Za-z0-9._-]/_/g')
BUNDLE_FILE="omeka-core-${SAFE_RELEASE}.tar.zst"
BUNDLE_PATH="$DIST_DIR/$BUNDLE_FILE"

# Drop any stale bundle(s) in this version's dist dir so the manifest path
# always points at the freshly built artifact.
find "$DIST_DIR" -maxdepth 1 -type f -name 'omeka-core-*.tar.zst' ! -name "$BUNDLE_FILE" -delete 2>/dev/null || true

# `composer install` leaves one dangling symlink in the stage:
# vendor/omeka/composer-addon-installer → application/data/composer-addon-installer
# (Omeka's addon installer, a path-repository package). That plugin only runs
# during `composer install`; the web runtime never loads it, and its real files
# already ship under application/data/. The tar packer never follows symlinks, so
# drop it — bundle-neutral. NOTE: in a fresh CI composer install vendor/omeka holds
# ONLY this symlink, so removing it leaves vendor/omeka empty (pruned below).
find "$OMEKA_STAGE" -type l -name 'composer-addon-installer' -delete 2>/dev/null || true

# Prune empty directories — bundle-neutral. The tar packer records regular files
# only and never emits directory entries (the runtime reconstructs every dir from
# its files' parent paths on extract), so an empty dir was never in the bundle to
# begin with; the pre-tripwire build shipped fine without them. `-depth` makes the
# prune cascade: a dir emptied by the symlink removal above (e.g. vendor/omeka) is
# deleted, and any parent it in turn leaves empty is deleted in the same pass.
find "$OMEKA_STAGE" -depth -type d -empty -delete 2>/dev/null || true

# Tripwire for the real data-loss risk: a stray SYMLINK. The packer walks regular
# files only (isFile()) and never follows symlinks, so any symlink left here would
# vanish from the bundle with no trace — and the file-count parity check (regular
# files on both sides) is blind to it. (Empty dirs are dataless and already pruned
# above, so they are NOT a failure.) Fail loudly instead of shipping a partial tree.
SYMLINKS=$(find "$OMEKA_STAGE" -type l)
if [ -n "$SYMLINKS" ]; then
  echo "ERROR: staged tree has symlinks the tar packer would silently drop:" >&2
  echo "$SYMLINKS" | sed 's/^/    /' >&2
  exit 1
fi

# Pack the staged root-relative tree into a deterministic, zstd-compressed tar
# (`.tar.zst`). The browser runtime extracts it by streaming zstd decode +
# incremental USTAR parsing straight into MEMFS (see lib/streaming-tar-extract.js),
# replacing the old `zip -qr` + PHP ZipArchive path. The helper prints
# {fileCount,bytes,sha256,uncompressedBytes}; the manifest reuses its fileCount so
# the runtime file-count parity check matches exactly.
echo "Creating tar.zst bundle for Omeka $RELEASE..." >&2
BUNDLE_STATS=$(node "$SCRIPT_DIR/build-tar-zst-bundle.mjs" "$OMEKA_STAGE" "$BUNDLE_PATH")
FILE_COUNT=$(printf '%s' "$BUNDLE_STATS" | node -e "let d='';process.stdin.on('data',(c)=>{d+=c;}).on('end',()=>{process.stdout.write(String(JSON.parse(d).fileCount));});")
echo "Bundle created: $BUNDLE_PATH ($FILE_COUNT files)" >&2
if [ ! -f "$BUNDLE_PATH" ]; then
  echo "ERROR: expected tar.zst bundle was not produced: $BUNDLE_PATH" >&2
  exit 1
fi
echo "Final bundle: $BUNDLE_PATH (tar.zst, $(stat -c%s "$BUNDLE_PATH" 2>/dev/null || wc -c < "$BUNDLE_PATH") bytes)" >&2

MANIFEST_ARGS="--channel browser --manifest $MANIFEST_PATH --release $RELEASE --sourceRepository $SOURCE_URL --sourceBranch $SOURCE_REF --bundle $BUNDLE_PATH --fileCount $FILE_COUNT"
if [ -n "$SOURCE_COMMIT" ]; then
  MANIFEST_ARGS="$MANIFEST_ARGS --sourceCommit $SOURCE_COMMIT"
fi

# Intentionally unquoted so shell word-splitting produces separate argv entries.
# shellcheck disable=SC2086
node "$SCRIPT_DIR/generate-manifest.mjs" $MANIFEST_ARGS

# Keep the legacy manifest URL pointing at whichever version is default so
# callers that haven't migrated to version-specific URLs still work.
DEFAULT_VERSION=$(node --input-type=module -e "
  import('${REPO_DIR}/src/shared/omeka-versions.js').then((m) => {
    process.stdout.write(m.DEFAULT_OMEKA_VERSION);
  });
")
if [ "$VERSION" = "$DEFAULT_VERSION" ]; then
  cp "$MANIFEST_PATH" "$MANIFEST_DIR/latest.json"
  echo "Also wrote $MANIFEST_DIR/latest.json (default version alias)" >&2
fi

echo "Bundle written to $BUNDLE_PATH" >&2
echo "Manifest written to $MANIFEST_PATH" >&2

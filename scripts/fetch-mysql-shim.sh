#!/bin/sh

# Install the MySQL-dialect-on-SQLite library (mysql-shim) into a directory.
# scripts/build-omeka-bundle.sh calls it so every core bundle carries the
# library at /www/omeka/mysql-shim (the experimental ?db=mysql mode).
# See docs/architecture/adr/ADR-0037-experimental-mysql-dialect-on-sqlite-mode.md.
#
# The library has its own repository, https://github.com/erseco/mysql-shim. This
# script takes it from a pinned commit and runs the library's own bin/build-dist.sh, which downloads the
# pinned WordPress translator (checksum verified) and writes:
#
#   <target>/autoload.php  <target>/src/  <target>/translator/  <target>/README.txt
#
# This script adds <target>/SOURCE.json: the commit, and a checksum of the PHP
# files. tests/e2e/mysql-shim-candidate.spec.mjs compares it with what runs.
#
# Usage: scripts/fetch-mysql-shim.sh <target directory>
#
# Environment:
#   MYSQL_SHIM_DIR        Local checkout of the library. Skips the download; for
#                         working on the library and the playground together.
#   MYSQL_SHIM_REF        Commit to fetch instead of the pinned one (40 hex digits).
#   MYSQL_SHIM_CACHE_DIR  Download cache (default: <repo>/.cache/mysql-shim).
#   PHP                   PHP binary for the library's build step (default: php).

set -eu

# The pinned commit of the library. This is the only place the pin lives.
#
# Always name a commit of that repository's main branch: one that is on no
# branch, as after a squash merge, is not guaranteed to stay downloadable.
# v0.1.0
MYSQL_SHIM_PINNED_REF="88a8a60b809043b2728b8a35ce290309f7433db2"
MYSQL_SHIM_REPOSITORY="erseco/mysql-shim"

if [ $# -ne 1 ] || [ -z "$1" ]; then
  echo "Usage: $0 <target directory>" >&2
  exit 2
fi

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
REPO_DIR=$(CDPATH= cd -- "$SCRIPT_DIR/.." && pwd)
TARGET=$1
CACHE_DIR=${MYSQL_SHIM_CACHE_DIR:-"$REPO_DIR/.cache/mysql-shim"}
REF=${MYSQL_SHIM_REF:-$MYSQL_SHIM_PINNED_REF}

mkdir -p "$CACHE_DIR"
WORK=$(mktemp -d "$CACHE_DIR/work.XXXXXX")
trap 'rm -rf "$WORK"' EXIT

if [ -n "${MYSQL_SHIM_DIR:-}" ]; then
  LIBRARY_DIR=$MYSQL_SHIM_DIR
  REF=local
  echo "mysql-shim: using the local library at $LIBRARY_DIR" >&2
else
  # Only a full commit id is accepted: a branch or tag could move under us.
  if [ "${#REF}" -ne 40 ] || ! printf '%s' "$REF" | grep -Eq '^[0-9a-f]{40}$'; then
    echo "fetch-mysql-shim: MYSQL_SHIM_REF must be a full 40-digit commit id, got '$REF'." >&2
    exit 2
  fi
  # All zeros is git's null id, what an unset or blanked pin looks like.
  if printf '%s' "$REF" | grep -Eq '^0{40}$'; then
    echo "fetch-mysql-shim: the all-zero id is not a commit. Set MYSQL_SHIM_PINNED_REF in $0," >&2
    echo "or point MYSQL_SHIM_DIR at a local checkout of the library." >&2
    exit 2
  fi

  TARBALL="$CACHE_DIR/$REF.tar.gz"
  if [ ! -f "$TARBALL" ]; then
    echo "mysql-shim: downloading $MYSQL_SHIM_REPOSITORY@$REF" >&2
    # Download next to the cache entry and rename: a parallel build never sees
    # a partial file.
    curl --fail --silent --show-error --location \
      --output "$WORK/source.tar.gz" \
      "https://github.com/$MYSQL_SHIM_REPOSITORY/archive/$REF.tar.gz"
    mv "$WORK/source.tar.gz" "$TARBALL"
  fi

  # GitHub names the top directory <repository name>-<commit>.
  PREFIX="${MYSQL_SHIM_REPOSITORY##*/}-$REF"
  mkdir -p "$WORK/source"
  if ! tar -xzf "$TARBALL" -C "$WORK/source" || [ ! -f "$WORK/source/$PREFIX/bin/build-dist.sh" ]; then
    echo "fetch-mysql-shim: $MYSQL_SHIM_REPOSITORY@$REF is not the mysql-shim library." >&2
    exit 1
  fi
  LIBRARY_DIR="$WORK/source/$PREFIX"
fi

if [ ! -f "$LIBRARY_DIR/bin/build-dist.sh" ] || [ ! -f "$LIBRARY_DIR/autoload.php" ]; then
  echo "fetch-mysql-shim: $LIBRARY_DIR is not the mysql-shim library (bin/build-dist.sh, autoload.php)." >&2
  exit 1
fi

# The library keeps the translator download in one fixed file name. Give each
# run its own copy of that cache so parallel bundle builds cannot write the
# same file, and publish what was downloaded for the next run.
TRANSLATOR_CACHE="$CACHE_DIR/translator"
mkdir -p "$TRANSLATOR_CACHE" "$WORK/translator-cache"
for cached in "$TRANSLATOR_CACHE"/*.zip; do
  if [ -f "$cached" ]; then
    cp "$cached" "$WORK/translator-cache/"
  fi
done

MYSQL_SHIM_CACHE_DIR="$WORK/translator-cache" PHP="${PHP:-php}" \
  sh "$LIBRARY_DIR/bin/build-dist.sh" "$TARGET"

for downloaded in "$WORK/translator-cache"/*.zip; do
  [ -f "$downloaded" ] || continue
  name=$(basename "$downloaded")
  if [ ! -f "$TRANSLATOR_CACHE/$name" ]; then
    cp "$downloaded" "$TRANSLATOR_CACHE/$name.$$"
    mv "$TRANSLATOR_CACHE/$name.$$" "$TRANSLATOR_CACHE/$name"
  fi
done

# The runtime loads these; a change of the library's layout must fail the
# build, not the first page load.
for required in autoload.php src/Doctrine/Dbal2/Driver.php translator/load.php; do
  if [ ! -f "$TARGET/$required" ]; then
    echo "fetch-mysql-shim: the built library is missing $required." >&2
    exit 1
  fi
done

# One checksum for all: of the list "<sha256>  ./<path>" in the order of the paths.
CHECKSUM=$(cd "$TARGET" && find . -type f -name '*.php' -print0 | LC_ALL=C sort -z | xargs -0 shasum -a 256 | shasum -a 256 | cut -d ' ' -f 1)
printf '{"repository":"%s","ref":"%s","sha256":"%s"}\n' "$MYSQL_SHIM_REPOSITORY" "$REF" "$CHECKSUM" > "$TARGET/SOURCE.json"

echo "mysql-shim: installed into $TARGET" >&2

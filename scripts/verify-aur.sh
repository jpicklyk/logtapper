#!/usr/bin/env bash
# Builds and install-tests the rendered AUR package. Runs as root inside an
# archlinux:base-devel container (verify-aur.yml), because makepkg refuses root
# and pacman needs it: dependencies are installed here, the build runs as a
# throwaway user. Never run it on a machine you care about; it installs and
# removes packages.
#
#   scripts/verify-aur.sh <rendered-aur-dir> <out-dir>
#
# <rendered-aur-dir> holds the PKGBUILD from render-packaging.mjs. On success
# <out-dir> holds the PKGBUILD and the .SRCINFO that publish-packages.yml pushes.
set -euo pipefail

src=${1:?usage: verify-aur.sh <rendered-aur-dir> <out-dir>}
out=${2:?usage: verify-aur.sh <rendered-aur-dir> <out-dir>}
build=/home/builder/pkg

id builder >/dev/null 2>&1 || useradd -m builder
rm -rf "$build"
mkdir -p "$build" "$out"
cp "$src/PKGBUILD" "$build/"
chown -R builder: "$build"

# Runtime dependencies come from the PKGBUILD itself, so the test installs what
# a user's helper would.
mapfile -t deps < <(bash -c 'source "$1"; printf "%s\n" "${depends[@]}"' _ "$build/PKGBUILD")
pacman -S --needed --noconfirm "${deps[@]}"

# Checksums are verified by makepkg: a deb whose hash differs from the PKGBUILD fails here.
su builder -c "cd $build && makepkg -f --noconfirm --nodeps"
su builder -c "cd $build && makepkg --printsrcinfo > .SRCINFO"

echo '--- namcap PKGBUILD (errors fail the run)'
namcap "$build/PKGBUILD" | tee /tmp/namcap-pkgbuild.txt
if grep -q ' E: ' /tmp/namcap-pkgbuild.txt; then
  echo 'namcap reported errors in the PKGBUILD' >&2
  exit 1
fi
echo '--- namcap package (informational)'
namcap "$build"/*.pkg.tar.zst || true

echo '--- install'
pacman -U --noconfirm "$build"/*.pkg.tar.zst
pacman -Qi logtapper-bin
for f in /usr/bin/log-tapper /usr/bin/logtapper-mcp /usr/share/applications/LogTapper.desktop \
  /usr/share/icons/hicolor/128x128/apps/log-tapper.png; do
  test -e "$f" || { echo "missing $f" >&2; exit 1; }
done
# Every shared library the app links against must resolve on a stock Arch.
if ldd /usr/bin/log-tapper | grep 'not found'; then
  echo 'log-tapper has unresolved libraries; add the owning package to depends' >&2
  exit 1
fi
exec_cmd=$(sed -n 's/^Exec=//p' /usr/share/applications/LogTapper.desktop | head -n1)
command -v "${exec_cmd%% *}" >/dev/null

echo '--- remove'
pacman -R --noconfirm logtapper-bin
if pacman -Qq logtapper-bin 2>/dev/null; then
  echo 'logtapper-bin still installed after removal' >&2
  exit 1
fi

cp "$build/PKGBUILD" "$build/.SRCINFO" "$out/"
echo "verified; wrote $out/PKGBUILD and $out/.SRCINFO"

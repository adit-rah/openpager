#!/bin/sh
# Xcode Cloud runs this after cloning.
#  1. Writes Config/Local.xcconfig from the workflow's environment variables, so no
#     deployment-specific values live in the repo. Set these in the Xcode Cloud workflow
#     (Environment → Environment Variables):
#        OPENPAGER_TEAM_ID     your 10-character Apple Team ID
#        OPENPAGER_BUNDLE_ID   your bundle identifier
#  2. Regenerates the Xcode project from project.yml so it can never drift.
set -eu

echo "▶ OpenPager post-clone"
echo "  repo: ${CI_PRIMARY_REPOSITORY_PATH:-<unset>}  workflow: ${CI_WORKFLOW:-<unset>}  xcode: ${CI_XCODE_VERSION:-?}"

missing=""
[ -n "${OPENPAGER_TEAM_ID:-}" ] || missing="$missing OPENPAGER_TEAM_ID"
[ -n "${OPENPAGER_BUNDLE_ID:-}" ] || missing="$missing OPENPAGER_BUNDLE_ID"
if [ -n "$missing" ]; then
  echo "error: missing Xcode Cloud environment variable(s):$missing"
  echo "       Add them in the workflow: Environment → Environment Variables."
  exit 1
fi
case "$OPENPAGER_TEAM_ID" in
  [A-Z0-9][A-Z0-9][A-Z0-9][A-Z0-9][A-Z0-9][A-Z0-9][A-Z0-9][A-Z0-9][A-Z0-9][A-Z0-9]) ;;
  *) echo "error: OPENPAGER_TEAM_ID '$OPENPAGER_TEAM_ID' should be 10 uppercase letters/digits"; exit 1 ;;
esac

cd "$CI_PRIMARY_REPOSITORY_PATH/ios"
printf 'DEVELOPMENT_TEAM = %s\nOPENPAGER_BUNDLE_ID = %s\n' "$OPENPAGER_TEAM_ID" "$OPENPAGER_BUNDLE_ID" > Config/Local.xcconfig
echo "▶ Wrote Config/Local.xcconfig (team $OPENPAGER_TEAM_ID, bundle $OPENPAGER_BUNDLE_ID)"

echo "▶ Installing XcodeGen"
if ! command -v xcodegen >/dev/null 2>&1; then
  HOMEBREW_NO_AUTO_UPDATE=1 HOMEBREW_NO_INSTALL_CLEANUP=1 brew install xcodegen
fi
xcodegen --version

echo "▶ Generating OpenPager.xcodeproj from project.yml"
xcodegen generate --spec project.yml
echo "✅ post-clone done"

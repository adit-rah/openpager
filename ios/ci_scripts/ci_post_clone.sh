#!/bin/sh
# Xcode Cloud runs this after cloning.
#  1. Writes Config/Local.xcconfig from the workflow's environment variables, so no
#     deployment-specific values live in the repo. Set these in the Xcode Cloud workflow
#     (Environment → Environment Variables):
#        OPENPAGER_TEAM_ID     your 10-character Apple Team ID
#        OPENPAGER_BUNDLE_ID   your bundle identifier
#  2. Regenerates the Xcode project from project.yml so it can never drift.
set -eu
cd "$CI_PRIMARY_REPOSITORY_PATH/ios"

: "${OPENPAGER_TEAM_ID:?Set OPENPAGER_TEAM_ID in the Xcode Cloud workflow environment}"
: "${OPENPAGER_BUNDLE_ID:?Set OPENPAGER_BUNDLE_ID in the Xcode Cloud workflow environment}"
printf 'DEVELOPMENT_TEAM = %s\nPRODUCT_BUNDLE_IDENTIFIER = %s\n' "$OPENPAGER_TEAM_ID" "$OPENPAGER_BUNDLE_ID" > Config/Local.xcconfig

brew install xcodegen
xcodegen generate

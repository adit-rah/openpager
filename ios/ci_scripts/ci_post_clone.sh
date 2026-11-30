#!/bin/sh
# Xcode Cloud runs this after cloning. Regenerate the project from project.yml so the
# build always matches it, even if someone forgot to run xcodegen before committing.
set -eu
brew install xcodegen
cd "$CI_PRIMARY_REPOSITORY_PATH/ios"
xcodegen generate

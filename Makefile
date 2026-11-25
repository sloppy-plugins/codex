.DEFAULT_GOAL := help
SHELL := /bin/sh
SLOPPY ?= sloppy
PYTHON ?= python3
NPM_REGISTRY ?= https://registry.npmjs.org/
ARGS ?=
SDK_SOURCE ?=
PLUGIN_VERSION := $(shell node -p 'JSON.parse(require("node:fs").readFileSync("plugin.json", "utf8")).plugin.version')
BUMP ?= patch
VERSION ?=
export BUMP VERSION
-include local.mk
export pnpm_config_registry := $(NPM_REGISTRY)
export npm_config_registry := $(NPM_REGISTRY)

.PHONY: help lock test-release deps build package pack publish install enable disable run test lint format format-check check clean

help: ## List available targets
	@awk 'BEGIN {FS = ":.*## "} /^[a-z0-9-]+:.*## / {printf "  %-20s %s\n", $$1, $$2}' $(MAKEFILE_LIST)

deps: ## Install public dependencies, or SDK_SOURCE=/absolute/path/to/typescript-sdk
	if [ -n "$(SDK_SOURCE)" ]; then \
	  npm install --no-save --package-lock=false --workspaces=false --registry="$(NPM_REGISTRY)" "$(SDK_SOURCE)"; \
	else npm ci --registry="$(NPM_REGISTRY)"; fi

lock: ## Refresh the public npm dependency lockfile
	npm install --package-lock-only --ignore-scripts --registry="$(NPM_REGISTRY)"

build: ## Type-check and bundle the plugin, SDK, and runtime dependencies
	npm run build

package: build ## Stage a package without node_modules or development files
	node package.mjs

pack: package ## Create a distributable npm tarball without uploading
	npm pack --pack-destination "$(CURDIR)/build"

publish: check package ## Publish the checked plugin package to public npm
	npm publish --access public --registry=https://registry.npmjs.org/

install: package ## Install the copied plugin package into Sloppy
	"$(SLOPPY)" plugins install "$(CURDIR)/build/package"

enable: ## Trust the installed adapter and enable its service mirroring
	"$(SLOPPY)" plugins enable "codex@$(PLUGIN_VERSION)"

disable: ## Disable the adapter and its service mirroring
	"$(SLOPPY)" plugins disable "codex@$(PLUGIN_VERSION)"

run: ## Start Codex through the installed adapter (ARGS are passed through)
	"$(SLOPPY)" "codex@$(PLUGIN_VERSION)" $(ARGS)

test: package ## Run standalone tests; external service integration is optional
	npm run test

lint: ## Check the source with warnings treated as errors
	npm exec -- eslint . --max-warnings 0

format: ## Format this example's source and documentation
	npm exec -- prettier --write .

format-check: ## Check formatting without changing files
	npm exec -- prettier --check .

check: lint format-check test test-release ## Run all plugin checks

clean: ## Remove generated output while preserving dependencies
	node package.mjs clean

test-release: ## Test versioning and publishing without uploads
	"$(PYTHON)" -W error -m unittest discover -s tests -v

.PHONY: version-bump github-release github-release-dry-run

version-bump: ## Bump plugin and package versions together (BUMP=patch|minor|major or VERSION=X.Y.Z)
	"$(PYTHON)" release.py bump --part "$$BUMP" $${VERSION:+--version "$$VERSION"}

github-release: check pack ## Create a stable GitHub Release and trigger publishing
	"$(PYTHON)" release.py github

github-release-dry-run: check pack ## Validate and preview the GitHub Release command
	"$(PYTHON)" release.py github --dry-run

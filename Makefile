PORT ?= 8080
OMEKA_VERSION ?=
OMEKA_REF ?=
OMEKA_REF_BRANCH ?=

# Basic usage:
#   make help             Show the available targets and common overrides
#   make up               Install deps, prepare runtime assets, build all
#                         Omeka versions, and start the dev server
#   make serve            Start only the local dev server
#   make bundle           Rebuild the readonly Omeka bundle for the default
#                         version (override with OMEKA_VERSION=...)
#   make bundle-all       Rebuild bundles for every supported Omeka version
#
# Common overrides:
#   make serve PORT=9090
#   make bundle OMEKA_VERSION=4.1.1
#   make bundle OMEKA_VERSION=4.3.0 OMEKA_REF=https://github.com/<org>/omeka-s.git OMEKA_REF_BRANCH=<branch>
#   MYSQL_SQLITE_BRIDGE_DIR=<checkout of the library> make bundle
#                         Bundle a local checkout of MySQL SQLite Bridge instead
#                         of the npm package @erseco/mysql-sqlite-bridge

.PHONY: help up deps build-version prepare bundle bundle-all bundle-4.1.1 bundle-4.2.1 bundle-4.3.0 bundle-develop serve clean reset test coverage test-mutation lint format

help:
	@printf '%s\n' \
		'Omeka S Playground Make targets:' \
		'' \
		'  make deps                Install npm dependencies' \
		'  make prepare             Sync browser deps and prepare runtime assets' \
		'  make bundle              Build the readonly Omeka bundle for the default version' \
		'  make bundle-all          Build bundles for every supported Omeka version' \
		'  make bundle-4.1.1        Build only the Omeka 4.1.1 bundle' \
		'  make bundle-4.2.1        Build only the Omeka 4.2.1 bundle' \
		'  make bundle-4.3.0        Build only the Omeka 4.3.0 bundle' \
		'  make bundle-develop      Build only the Omeka develop bundle' \
		'  make serve               Start the local dev server' \
		'  make up                  Run bundle-all + serve' \
		'  make test                Run tests' \
		'  make coverage            Run tests with lcov coverage' \
		'  make lint                Check code with Biome' \
		'  make format              Auto-fix code with Biome' \
		'  make clean               Remove generated caches and bundle artifacts' \
		'  make reset               Alias of clean plus cache reset' \
		'' \
		'Common overrides:' \
		'  PORT=9090 make serve' \
		'  OMEKA_VERSION=4.1.1 make bundle' \
		'  OMEKA_REF=<repo> OMEKA_REF_BRANCH=<branch> make bundle OMEKA_VERSION=4.3.0' \
		'  MYSQL_SQLITE_BRIDGE_DIR=<checkout of the library> make bundle'

deps:
	npm install

# Build metadata (the deployment Build ID) is generated, never committed.
# CI exports BUILD_VERSION so every invocation in one pipeline run reuses it.
build-version:
	npm run build:version

prepare: deps build-version
	npm run sync-browser-deps
	npm run prepare-runtime
	npm run fetch-cli
	npm run build-worker

bundle: prepare
	OMEKA_VERSION=$(OMEKA_VERSION) OMEKA_REF=$(OMEKA_REF) OMEKA_REF_BRANCH=$(OMEKA_REF_BRANCH) npm run bundle

bundle-all: prepare bundle-4.1.1 bundle-4.2.1 bundle-4.3.0 bundle-develop

# Per-version targets so recursive make can parallelise independent builds
# (they share only the worker bundle and the vendor cache).
bundle-4.1.1:
	OMEKA_VERSION=4.1.1 npm run bundle

bundle-4.2.1:
	OMEKA_VERSION=4.2.1 OMEKA_REF=$(OMEKA_REF) OMEKA_REF_BRANCH=$(OMEKA_REF_BRANCH) npm run bundle

bundle-4.3.0:
	OMEKA_VERSION=4.3.0 OMEKA_REF=$(OMEKA_REF) OMEKA_REF_BRANCH=$(OMEKA_REF_BRANCH) npm run bundle

bundle-develop:
	OMEKA_VERSION=develop OMEKA_REF=$(OMEKA_REF) OMEKA_REF_BRANCH=$(OMEKA_REF_BRANCH) npm run bundle

serve:
	PORT=$(PORT) node ./scripts/dev-server.mjs

up: bundle-all serve

clean:
	rm -rf .cache
	rm -rf vendor
	rm -rf dist
	rm -rf assets/omeka/*
	rm -rf assets/manifests/*
	rm -rf assets/cli
	touch assets/omeka/.gitkeep assets/manifests/.gitkeep

# src/generated/build-version.js is generated and git-ignored; several tests
# (and the modules they import) expect it to exist.
test: build-version
	node --test tests/*.test.mjs

coverage: build-version
	mkdir -p coverage
	npx c8 --all --src . --include='*.js' --include='src/**' --include='lib/**' --include='scripts/**' --exclude='src/generated/**' --exclude='**/*.config.*' --exclude='sw.bundle.js' --reporter=lcovonly --reporter=text-summary --report-dir=coverage node --test tests/*.test.mjs

# Mutation testing (StrykerJS, ADR-0036): incremental; the exact scope
# (shared, runtime, SW/worker) is in stryker.config.json. Report in
# reports/mutation/index.html.
test-mutation: build-version
	npx stryker run

test-e2e:
	npm run test:e2e

lint:
	npx @biomejs/biome check

format:
	npx @biomejs/biome check --fix

reset: clean
	rm -rf .cache

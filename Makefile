.PHONY: normalize-lf build-base lint-leaks verify-all verify-hardening verify-ci

normalize-lf:
	npm run normalize-lf

build-base:
	npm run build-base

lint-leaks:
	npm run lint-leaks

verify-all:
	npm run verify-all

verify-hardening:
	npm run verify-hardening

verify-ci:
	npm run verify-ci

.PHONY: standalone
standalone:
	npm --prefix web ci
	npm --prefix web run build
	mkdir -p dist
	CGO_ENABLED=0 go build -trimpath -tags bundled -o dist/whiteboard .

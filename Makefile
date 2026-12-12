.PHONY: standalone standalone-linda standalone-assets
standalone: standalone-assets
	CGO_ENABLED=0 go build -trimpath -tags bundled -o dist/whiteboard .

standalone-linda: standalone-assets
	CGO_ENABLED=0 go build -trimpath -tags bundled,linda -o dist/whiteboard-linda .

standalone-assets:
	npm --prefix web ci
	npm --prefix web run build
	mkdir -p dist

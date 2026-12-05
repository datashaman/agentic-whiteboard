//go:build bundled

package main

import (
	"embed"
	"io/fs"
)

//go:embed web/dist
var assets embed.FS

func init() {
	var err error
	bundledUI, err = fs.Sub(assets, "web/dist")
	if err != nil {
		panic(err)
	}
}

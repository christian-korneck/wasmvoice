// Package wasmvoice holds the site's files for the Go server in cmd/wasmvoice.
package wasmvoice

import "embed"

// Site is the site/ folder as it was at build time. Names that start with "." or "_" (site/_headers) are left out.
//
//go:embed site
var Site embed.FS

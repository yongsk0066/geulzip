# Geulzip

Geulzip builds per-page WOFF2 subsets for static Astro sites. It reads the text and font
weights on each page and rewrites the font declarations and preloads in a copy of the site.
It adds no client-side JavaScript.

Pages can share common characters across a site or within a language. Geulzip measures the
compressed files and checks text shaping before splitting a font. The generated CSS points
back to the original files for new characters and failed requests.

## Build from source

Use Node.js 26+, pnpm 12, Rust 1.88+, a C++17 compiler and `tar`.

```sh
git clone https://github.com/yongsk0066/geulzip.git
cd geulzip
pnpm install --frozen-lockfile
pnpm setup:tools
pnpm build
```

On Linux, run `pnpm exec playwright install-deps chromium` if you need Chromium's system libraries.

## Use with Astro

Geulzip expects one local, upright, static TrueType WOFF2 file per weight. Variable fonts
and pre-split files are unsupported for the primary family.

This example uses Astro 7.5.5 with `<Font cssVariable="--font-pretendard" />` in a shared
layout. Each page has a `<main>` element and uses `font-family: var(--font-pretendard)`.
Set the paths and URLs to match your site.

```js
// geulzip.config.mjs
export default {
  input: "dist",
  output: ".geulzip",
  cache: ".cache/geulzip",
  variable: "--font-pretendard",
  license: "src/assets/fonts/licenses/Pretendard.txt",
  contentSelector: "main",
  articles: [{ url: "/" }, { url: "/blog/hello/" }],
};
```

With Geulzip checked out alongside your site, run these commands from the site root.

```sh
pnpm exec astro build
node ../geulzip/dist/cli.js build
node ../geulzip/dist/cli.js verify
```

`build` checks fonts and layout with page scripts disabled, leaving `dist/` untouched.
`verify` compares `dist/` and `.geulzip/site/` with local scripts enabled.

Deploy only **`.geulzip/site/`**. The manifest and cache contain page text and build metadata.

[Configuration](docs/configuration.md) · [CLI checks](docs/development.md#check-a-site) ·
[Local packages](docs/development.md#pack-for-another-project) · [Rust engine](engine/rust/README.md)

## License

Geulzip is in alpha and has no npm release. First-party code is `UNLICENSED`.
See [third-party notices](docs/development.md#distribution). Use fonts that permit modification
and redistribution.

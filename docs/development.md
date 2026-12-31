# Development

Use the Node.js version in [`.nvmrc`](../.nvmrc) and the pnpm version in
[`package.json`](../package.json). Follow the [source build](../README.md#build-from-source)
before running the tests.

```sh
pnpm check
pnpm test
pnpm test:package
```

The checks cover types and formatting. `pnpm test` builds the compiler and runs Rust and
Node.js tests. `pnpm test:package` installs the tarball offline in a clean project. Both test
commands need only Chromium. Run `pnpm setup:tools --all` to add Firefox and WebKit.

## Check a site

After building the [example](../README.md#use-with-astro), run these commands from the site
root. The Firefox check requires `pnpm setup:tools --all` in the Geulzip checkout.

```sh
node ../geulzip/dist/cli.js info
node ../geulzip/dist/cli.js audit .geulzip --json
node ../geulzip/dist/cli.js verify --browser firefox --url /blog/hello/
```

`info` checks the native executable. `audit` takes the output directory directly and uses
its manifest to compare the original and generated fonts. `verify` reads the site config
and runs Chromium by default. Repeat `--url` to check several pages.

The package exports `build`, `verify`, `audit`, `workerInfo` and their [types](../src/index.ts).

## Pack for another project

Build the tarball from the Geulzip repository root.

```sh
pnpm pack --pack-destination artifacts
```

Install it from your site's root on the same operating system and CPU architecture as the
build host.

```sh
pnpm add -D ../geulzip/artifacts/yongsk0066-geulzip-0.1.0-alpha.1.tgz
pnpm exec geulzip setup
pnpm exec geulzip info
```

The package includes the Rust executable, statically linked HarfBuzz and WOFF2 libraries,
JavaScript and type declarations. The consumer needs Node.js and the browser runtime.
A missing or mismatched executable stops the build.

## Distribution

Geulzip has no npm release. First-party code is marked `UNLICENSED`.
[HarfBuzz](../licenses/HarfBuzz.txt) and [HarfBuzz USE](../licenses/HarfBuzz-USE.txt)
retain their notices. Packaging collects the remaining native dependency notices in
`dist/native/NOTICES.txt`. Supply your own fonts and their notices.

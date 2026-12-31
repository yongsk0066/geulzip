# Configuration

Geulzip reads `geulzip.config.mjs` from the working directory. Use `--config path/to/file.mjs`
to choose another file. The config runs as JavaScript. File paths resolve from the working
directory, while URLs beginning with `/` refer to the root of the built site.

The snippets below show fields of the [example config](../README.md#use-with-astro).
See [Config](../src/types.ts) for the TypeScript definitions.

## Pages

Keep `input`, `output` and `cache` in separate directories. The input must contain no symlinks.
List each URL once in `articles`. Paths must end in `/` or `.html`. Unlisted pages pass through
unchanged.

```js
articles: [
  { url: "/", kind: "page", locale: "ko", contentSelector: "main" },
  { url: "/blog/hello/", kind: "article", locale: "ko" },
  { url: "/en/blog/hello/", kind: "article", locale: "en" },
],
```

Set `contentSelector` globally or override it per page. It defaults to `article` and controls
which element Geulzip measures for layout changes. The scan still covers the whole page.
Use `kind: "page"` to keep a route out of article statistics.

The default viewport widths are 390 and 1440 pixels. Set `widths` for other breakpoints
and `jobs` for parallelism (1–8, default 4).

## Fonts

Each selected page must declare the same Astro font variable and the same local URLs.
Declare only the weights you use (100 to 900 in steps of 100). Each needs a single upright,
static TrueType WOFF2 file. The primary family cannot use italics, variable fonts, Unicode
shards, collections, CFF or remote sources.

Set `license` to the family's notice file. Geulzip copies it into `/_astro/geulzip/` and
references it from the generated CSS. It also preserves the font's embedded notices.

`features` defaults to `"all"`. Use `"text"` only if the site uses default shaping and tabular
figures. It drops optional features such as fractions and some alternates.

## Shared subsets

```js
strategy: {
  mode: "locale",
  weights: [400, 500, 600],
  minPercent: 35,
  maxRatio: 2,
},
```

| Mode             | What pages share                                                                         |
| ---------------- | ---------------------------------------------------------------------------------------- |
| `page` (default) | Nothing. Identical files still have the same URL.                                        |
| `ui`             | Characters in headers, navigation and footers on at least 75% of pages using that weight |
| `site`           | Frequent characters across the site                                                      |
| `locale`         | Frequent characters among pages with the same `locale`                                   |

The example uses the default thresholds. In `site` and `locale` modes, `minPercent` sets
the frequency threshold for common characters among pages using a weight. Geulzip also
keeps common interface text and Latin words together.

A split needs at least three pages and more than 1,500 bytes in potential reuse. `maxRatio`
limits the combined size of the two files relative to a single page subset. If the split
changes shaping, Geulzip adjusts the boundary or keeps one file.

Files under `/_astro/geulzip/` have content hashes in their names, so you can serve them
with `Cache-Control: public, max-age=31536000, immutable`.

## Dynamic text

Geulzip disables site scripts during collection. Add `rules` for text that appears after
interaction. The selector must match an element in the initial document.

```js
rules: [
  { selector: "button[data-copied]", weights: [400], value: { attribute: "data-copied" } },
  { selector: ".counter", weights: [500], value: { literal: "0123456789" } },
],
```

Omit `value` to read `textContent`. Use `{ visibleText: true }` for visible text only.
Check the result by triggering the interaction in a browser.

## Other families

Add entries to `additionalFonts` to scan several families in one pass. Each needs a unique
`variable`, a `license` and distinct source URLs. Each can set its own `rules`, `features`
and `strategy`. For hashed CSS URLs, look up the current filename in `dist/_astro/` when
the config runs. The `.hash.css` names below are placeholders.

```js
additionalFonts: [
  { variable: "--font-mono", license: "licenses/Mono.txt" },
  {
    variable: "--equation",
    license: "licenses/Symbols.txt",
    linked: {
      url: "/_astro/base.hash.css",
      family: "Symbols",
      style: "italic",
      selector: ".formula",
    },
  },
],
```

Use `linked` for a static face in a local stylesheet shared by all selected pages. The
family name must be a single word. Use top-level `@font-face` rules with an explicit
`normal` or `italic` style, a fixed weight and a root-relative WOFF2 URL as the first
source. Use the face only within the given selector.

### Han fallback

`hanFallback` handles characters missing from the primary font in one locale. It requires
a matching set of shards and an upright TrueType source with a single `wght` axis from
100 to 900, defaulting to 100.

```js
additionalFonts: [
  {
    variable: "--font-japanese",
    license: "licenses/Noto.txt",
    hanFallback: {
      locale: "ja",
      family: "Noto Sans JP Variable",
      url: "/_astro/jp.hash.css",
      source: "fonts/jp-wght.woff2",
    },
    strategy: { mode: "locale", weights: [100] },
  },
],
```

The dedicated stylesheet must use a plain `<link rel="stylesheet" href="…">`. Each face
must declare normal style, `font-display: swap`, weight range `100 900`, one local WOFF2 URL
and an explicit Unicode range.

Here `100` identifies the default weight for planning. The subset retains the full axis.
Geulzip checks the character maps of both the shard and the full font because a CSS range
can include missing glyphs. Pages with no matching characters keep their original stylesheet.

New characters use the original shards. If a subset fails to load, the browser can request
the full variable font.

/** One static page. Use /, a slash-terminated path, or a local .html file. */
export type Article = {
  url: string;
  locale?: string;
  kind?: "article" | "page";
  /** Override the content root on index, listing and other non-article pages. */
  contentSelector?: string;
  /** Run Playwright timers for live comparisons of pages with counters driven by animation frames. */
  verificationClock?: "virtual";
};
export type ByWeight<T> = Record<string, T>;

/** Additional states that are absent from static HTML, supplied by the site. */
export type TextRule = {
  selector: string;
  weights: number[];
  /** Defaults to textContent. */
  value?: { attribute: string } | { literal: string } | { visibleText: true };
};

export interface Strategy {
  /** Page-local only, common UI, one shared core per site or one per locale. */
  mode: "page" | "ui" | "site" | "locale";
  /** Required document frequency in percent. */
  minPercent?: number;
  /** Upper bound on first-visit size relative to that weight's exact file. */
  maxRatio?: number;
  weights?: number[];
}

/** A single wght master paired with an existing sharded Han fallback. */
export interface HanFallback {
  url: string;
  locale: string;
  family: string;
  source: string;
}
export interface HanSheet {
  source: string;
  sha256: string;
  url: string;
  shards: { url: string; sha256: string; bytes: number; text: string }[];
}
export interface FontOptions {
  /** Astro property name, or a unique property for a linked companion. */
  variable: string;
  /** Copyright and license notices for this family. */
  license: string;
  /** Optional static companion declared by a local linked CSS file instead of Astro. */
  linked?: { url: string; family: string; style?: "normal" | "italic"; selector?: string };
  /** Repack only fallback ideographs absent from the primary family. */
  hanFallback?: HanFallback;
  strategy?: Strategy;
  /** Use text only on sites with default OpenType shaping plus tabular numbers. */
  features?: "all" | "text";
  rules?: TextRule[];
}

export interface Config extends FontOptions {
  /** Original Astro static build. Never modified. */
  input: string;
  /** Dedicated output container. Replaced after successful validation. */
  output: string;
  /** Directory reserved for private collection and subset caches. */
  cache: string;
  articles: Article[];
  /** Optional companion families collected during the same visit. */
  additionalFonts?: FontOptions[];
  widths?: number[];
  jobs?: number;
  /** Body element used by layout comparisons. */
  contentSelector?: string;
}

export type FontSettings = Required<Omit<FontOptions, "linked" | "hanFallback">> &
  Pick<FontOptions, "linked" | "hanFallback">;
export interface Settings
  extends
    Required<Omit<Config, "additionalFonts" | "linked" | "hanFallback">>,
    Pick<FontOptions, "linked" | "hanFallback"> {
  additionalFonts: FontSettings[];
}
export interface Source {
  axis?: "wght";
  url: string;
  path: string;
  sha256: string;
  bytes: number;
}
export interface Artifact {
  sha256: string;
  bytes: number;
  codepoints: number;
  text: string;
  unicodeRange: string;
  role: "shared" | "page";
}
export interface Planning {
  strategy: Strategy["mode"];
  features: NonNullable<Config["features"]>;
  minPercent: number;
  maxRatio: number;
  candidateCount: number;
  frequencyColumns: string[];
  profiles: Array<{
    locale: string;
    weight: string;
    documents: number;
    shared: string;
    promoted: string;
    frequencies: number[][];
  }>;
  costs: ByWeight<{
    exact: number;
    candidate: number[];
    shared: boolean;
    unsafeBoundary: boolean;
  }>[];
}
export type Result = {
  engine: string;
  versions: Record<string, string>;
  pages: ByWeight<Artifact[]>[];
  planning: Planning;
  ranges: ByWeight<string>[];
  hits: number;
  generated: number;
};
export type Layout = {
  width: number;
  pageWidth: number;
  bodyHeight: number;
  /** Keep dimensions for diagnosing scripted counters without storing their text. */
  boxes?: number[][];
  elements: number;
  digest: string;
};
export type Observation = {
  widths: Layout[];
  requested: string[];
  profiles: Record<string, FontProfile>;
};
export type FontProfile = {
  by: ByWeight<string>;
  computed: string[];
  /** Rendered text in source order, separated by text node for shaping checks. */
  runs: ByWeight<string[]>;
  chrome: ByWeight<string>;
};
export type Asset = Artifact & { url: string };
export type ReportEntry = Article &
  FontUsage & {
    sourceHash: string;
    outputHash: string;
    additionalFonts?: Record<string, FontUsage>;
  };
export type FontUsage = {
  originalBytes: number;
  compiledBytes: number;
  /** Private record of the requested character set before intersecting the source cmap. */
  requested: ByWeight<string>;
  assets: ByWeight<Asset[]>;
  /** Only the checked weights that were actually fetched at the configured widths. */
  loaded: string[];
  /** Private normalized text samples for rechecking shaping after encoding. */
  runs: ByWeight<string[]>;
  /** Header, navigation and footer scalars used to evaluate common UI. */
  chrome: ByWeight<string>;
  /** Weights needed only by configured UI rules, never a CSS preload or static text. */
  reserveWeights: string[];
};
export interface FontReport {
  hanSheet?: HanSheet;
  variable: string;
  family: string;
  license: string;
  original: ByWeight<Omit<Source, "path">>;
  planning: Planning;
}
export interface Report extends FontReport {
  format: "geulzip/v2";
  configurationHash: string;
  versions: Record<string, string>;
  css: "inline";
  additionalFonts?: FontReport[];
  articles: ReportEntry[];
  cache: { scanHits: number; reused: number; generated: number; checked: number };
  timesMs: Record<string, number>;
}

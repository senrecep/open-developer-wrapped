// File extension -> language, for repositories whose owner set no language. Names follow GitHub's spelling, so the same
// language from two providers adds up. Data and prose formats (JSON, YAML, Markdown, SVG, SQL) are left out, as on GitHub.

const BY_EXTENSION: Readonly<Record<string, string>> = {
  ts: 'TypeScript', tsx: 'TypeScript', mts: 'TypeScript', cts: 'TypeScript',
  js: 'JavaScript', jsx: 'JavaScript', mjs: 'JavaScript', cjs: 'JavaScript',
  cs: 'C#', cshtml: 'HTML+Razor', razor: 'HTML+Razor', fs: 'F#', vb: 'Visual Basic .NET',
  java: 'Java', kt: 'Kotlin', kts: 'Kotlin', scala: 'Scala', groovy: 'Groovy', gradle: 'Gradle', clj: 'Clojure',
  swift: 'Swift', m: 'Objective-C', mm: 'Objective-C++', dart: 'Dart',
  c: 'C', h: 'C', cc: 'C++', cpp: 'C++', cxx: 'C++', hpp: 'C++', rs: 'Rust', go: 'Go', zig: 'Zig',
  py: 'Python', rb: 'Ruby', php: 'PHP', pl: 'Perl', lua: 'Lua', r: 'R', jl: 'Julia',
  ex: 'Elixir', exs: 'Elixir', erl: 'Erlang', hs: 'Haskell', sol: 'Solidity', tf: 'HCL',
  sh: 'Shell', bash: 'Shell', zsh: 'Shell', ps1: 'PowerShell', bat: 'Batchfile', cmd: 'Batchfile',
  html: 'HTML', htm: 'HTML', css: 'CSS', scss: 'SCSS', sass: 'Sass', less: 'Less', styl: 'Stylus',
  vue: 'Vue', svelte: 'Svelte', astro: 'Astro', mdx: 'MDX', ejs: 'EJS', hbs: 'Handlebars', twig: 'Twig',
};

/** Committed dependencies, build output and generated or minified files: not the repository's own code. */
const NOT_OWN_CODE = /(?:^|\/)(?:node_modules|bower_components|third[-_]?party|wwwroot\/lib|dist|obj|Pods|\.next|\.yarn)\/|\.min\.(?:js|css)$|\.(?:g|freezed)\.dart$|\.designer\.cs$/i;

/** The language of a repository file, or null when it is not counted. */
export function languageOfPath(path: string): string | null {
  // Lower case and at the top or under public/: `Features/Vendors/` and a Java package `com/x/vendor/` are own code.
  if (NOT_OWN_CODE.test(path) || /^(?:[^/]+\/)?(?:public\/|assets\/)?vendor\//.test(path)) return null;
  const extension = /\.([^./]+)$/.exec(path)?.[1]?.toLowerCase();
  return extension !== undefined && Object.hasOwn(BY_EXTENSION, extension) ? (BY_EXTENSION[extension] ?? null) : null;
}

// The plugin runtime source was split into plugin-runtime.ts (the class),
// plugin-runtime-support.ts and plugin-runtime-lifecycle.ts (extracted
// top-level *Impl functions). Source-contract tests read the merged view and
// use these helpers to slice a method body regardless of where it lives.

/** Index of a method declaration or its extracted *Impl function. */
export function methodIndex(src, name) {
  const impl = src.indexOf(`function ${name}Impl(`);
  if (impl >= 0) return impl;
  const re = new RegExp(`\\n  (?:private\\s+|public\\s+)?(?:async\\s+)?${name}\\(`);
  const m = re.exec(src);
  return m ? m.index + 1 : -1;
}

/** Body of a method in the merged view, from its declaration to its closing brace. */
export function methodSlice(src, name) {
  const impl = src.indexOf(`function ${name}Impl(`);
  if (impl >= 0) {
    const end = src.indexOf("\n}\n", impl);
    return src.slice(impl, end < 0 ? undefined : end);
  }
  const re = new RegExp(`\\n  (?:private\\s+|public\\s+)?(?:async\\s+)?${name}\\(`);
  const m = re.exec(src);
  if (!m) return "";
  const start = m.index + 1;
  const end = src.indexOf("\n  }\n", start);
  return src.slice(start, end < 0 ? undefined : end + 4);
}

# Vendored LiteRT-LM runtime

Google's on-device LLM engine for the browser, used as the fast path when
the device has a usable WebGPU adapter. The existing wllama (CPU/WASM)
engine stays the fallback and the only path on CPU-only hardware.

- `@litert-lm/core` **0.19.0** (Apache-2.0) — `dist/` (JS only; `.d.ts` and
  `.map` files omitted) and `wasm/` (all four loader variants: the loader
  picks one by relaxed-SIMD + JSPI support; see `dist/load.js`).
- `@litertjs/wasm-utils` **2.6.0** (Apache-2.0) — `wasm-utils/index.js`,
  imported by `dist/load.js` as the bare specifier `@litertjs/wasm-utils`;
  resolved by the import map in `index.html`, not by editing vendored code.

Sources: npm (`@litert-lm/core`, `@litertjs/wasm-utils`), upstream repo
https://github.com/google-ai-edge/LiteRT-LM (js/packages/core).

Notes, verified against the vendored code (Nov 2026):
- The runtime must be pointed at this directory explicitly:
  `loadLiteRtLm('./vendor/litert-lm/wasm/')` before `Engine.create()`.
  Without that call it defaults to the jsDelivr CDN copy.
- The WASM module is single-threaded (no SharedArrayBuffer/pthreads in the
  glue code), so it needs **no COOP/COEP headers** and works on GitHub
  Pages as-is. The WebGPU path is the GPU compute path; the WASM host side
  just drives it.
- Model: `hf://litert-community/Qwen3-0.6B/Qwen3-0.6B.litertlm`
  (613,722,264 bytes = 586 MB, Apache-2.0). The runtime downloads it once
  and caches it in the Cache API; it is NOT committed here.
- The JS API is text-only: no vision/audio input. Photo questions keep
  going through the wllama path (see the photo-routing note in index.html).

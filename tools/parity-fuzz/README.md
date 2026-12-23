# parity-fuzz

Grammar-driven differential fuzzer comparing `js2wasm` against real Node (`v24.22.3`).

## Files

- `generate.mjs`: deterministic expression generator covering `Math`, `Object`, `Array.prototype`, `String.prototype`, `String`, `Number`, `Number.prototype`, `JSON`, `Date`, `RegExp`, `Map`, `Set`, `Promise`, `Symbol`, TypedArrays, and web/JS globals with a 41-value edge-case argument pool.
- `run.mjs`: runner that evaluates one expression per process invocation in `node` and `js2wasm` (max 2 concurrent workers), normalizes benign formatting and error stack noise, compares numeric values with `Object.is`, classifies differences (`SILENT UNDEFINED`, `MISSING THROW`, `WRONG ERROR TYPE`, `WRONG VALUE`, `OTHER`), deduplicates findings, and writes results to `corpus/`.
- `corpus/results.json`: aggregated run metadata, counts, and deduplicated findings.
- `corpus/failures.json`: raw failing cases from the latest run.

## Usage

```sh
node tools/parity-fuzz/generate.mjs --max 750 --seed 42
node tools/parity-fuzz/run.mjs --max 750 --seed 42 --concurrency 2
```

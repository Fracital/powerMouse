/**
 * Lazy-loaded linear-memory bridge re-exported for callers referencing
 * `src/wasm/brotliDec.ts`. Implementation lives in `../edgeBundleWire` so
 * `edgeBundleWire.ts` retains zero relative imports under Node 24 native TS.
 */
export {
	decompressBrotliWasm,
	initBrotliDecWasm,
	initBrotliDecWasmAsync,
	isBrotliDecWasmAvailable,
	isBrotliDecWasmReady,
	resetBrotliDecWasmForTest,
	setBrotliDecWasmUrl,
} from '../edgeBundleWire';

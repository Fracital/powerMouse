// Lazily installs Canvas 2D, OffscreenCanvas, WebGL/WebGL2, SVG, MediaSource,
// HTMLMediaElement, EventSource, FileReader, observers, DOM traversal, and
// Navigator extensions onto a Worker-DOM realm target object.
// All properties use Object.defineProperty getters so boot overhead is zero
// until a page script accesses an API.

import { encodeBase64 } from '../base64';
import {
	createNotificationClass,
	createReportingObserverClass,
	VirtualCompressionStream,
	VirtualDecompressionStream,
	VirtualFileReader,
	VirtualGeolocation,
	VirtualReportingHub,
	VirtualSelection,
	VirtualWakeLock,
} from '../realm/mdnWave3Platform';
import {
	VirtualAudioBuffer,
	VirtualAudioBufferSourceNode,
	VirtualAudioContext,
	VirtualAudioProcessingEvent,
	VirtualGainNode,
	VirtualOscillatorNode,
	VirtualPannerNode,
	VirtualScriptProcessorNode,
	VirtualStereoPannerNode,
	type VirtualAudioContextOptions,
} from '../realm/mdnWebAudioRtc';
import { VirtualStorageManager } from '../realm/mdnWebPlatform';
import {
	encodeRgbaToPng,
	VirtualCanvasRenderingContext2D,
	VirtualDOMMatrix,
	VirtualDOMPoint,
	VirtualHTMLCanvasElement,
	VirtualImageBitmap,
	VirtualImageData,
	VirtualOffscreenCanvas,
	VirtualPath2D,
	type VirtualCanvasPixelSource,
	type VirtualContext2DAttributes,
	type VirtualDOMMatrixInit,
	type VirtualDOMPointInit,
} from './mdnCanvasGraphics';
import {
	VirtualCSS,
	VirtualCSSStyleSheet,
	VirtualFontFace,
	VirtualFontFaceSet,
	VirtualPerformanceObserver,
} from './mdnCssomObservers';
import {
	VirtualDOMException,
	VirtualDOMRect,
	VirtualNodeFilter,
	VirtualRange,
	VirtualTreeWalker,
	type VirtualNodeFilterCallback,
} from './mdnDomCore';
import { VirtualMessageEvent } from './mdnEvents';
import {
	VirtualHTMLAudioElement,
	VirtualHTMLImageElement,
	VirtualHTMLMediaElement,
	VirtualHTMLVideoElement,
	VirtualSVGElement,
} from './mdnHtmlElements';
import {
	VirtualSVGDefsElement,
	VirtualSVGGElement,
	VirtualSVGPathElement,
	VirtualSVGSVGElement,
	VirtualSVGUseElement,
	VirtualWebGL2RenderingContext,
	VirtualWebGLRenderingContext,
	type VirtualWebGLContextAttributes,
} from './mdnWebGlSvg';
import {
	markNative,
	markNativeObject,
	markNativePrototype,
} from './nativeSpoof';
import {
	markVirtualEventTrusted,
	VirtualDocument,
	VirtualElement,
	VirtualEvent,
	VirtualEventTarget,
	type VirtualNode,
} from './VirtualDOM';

const MEDIA_URL_NONCE = Math.random().toString(36).slice(2, 10);
let mediaUrlSeq = 0;

export { VirtualHTMLMediaElement, VirtualHTMLVideoElement };

export interface WorkerMediaBridge {
	sendMediaCommand(
		cmd: Record<string, unknown>,
		transfer?: Transferable[],
	): void;
	onMediaEvent(cb: (ev: Record<string, unknown>) => void): () => void;
	sendCanvasFrame?(
		nodeId: number,
		width: number,
		height: number,
		pixels: Uint8Array,
	): void;
	presentBitmap?(nodeId: number, bitmap: ImageBitmap): void;
	onCanvasTransfer?(
		cb: (nodeId: number, offscreen: OffscreenCanvas) => void,
	): () => void;
	getTransferredCanvas?(nodeId: number): OffscreenCanvas | null;
}

export type WorkerCanvasBridge = WorkerMediaBridge;

export interface WorkerGraphicsMediaApisOptions {
	url: string;
	origin: string;
	fetchFn?: typeof fetch;
	mediaBridge?: WorkerMediaBridge;
	canvasBridge?: WorkerCanvasBridge;
	hostMseCodecs?: Record<string, boolean>;
}

export interface WorkerGraphicsMediaApisHandle {
	releaseCanvas?(nodeId: number): void;
	dispose(): void;
}

// ---------------------------------------------------------------------------
// Lazy property helper
// ---------------------------------------------------------------------------

function cloneRanges(arr: Array<[number, number]>): Array<[number, number]> {
	const len = arr.length;
	const out: Array<[number, number]> = new Array(len);
	for (let i = 0; i < len; i++) {
		const entry = arr[i];
		out[i] = [Number(entry[0]), Number(entry[1])];
	}
	return out;
}

function defineLazyProperty(
	obj: Record<string, unknown>,
	key: string,
	factory: () => unknown,
	enumerable = false,
): void {
	const existing = Object.getOwnPropertyDescriptor(obj, key);
	if (existing && !existing.configurable) {
		return;
	}
	const get = markNative(
		function lazyGet(): unknown {
			const value = factory();
			Object.defineProperty(obj, key, {
				configurable: true,
				enumerable,
				writable: true,
				value,
			});
			return value;
		},
		`get ${key}`,
		0,
	);
	const set = markNative(
		function lazySet(value: unknown): void {
			Object.defineProperty(obj, key, {
				configurable: true,
				enumerable,
				writable: true,
				value,
			});
		},
		`set ${key}`,
		1,
	);
	Object.defineProperty(obj, key, {
		configurable: true,
		enumerable,
		get,
		set,
	});
}

// ---------------------------------------------------------------------------
// Canvas wrappers with WebGL/WebGL2 context support
// ---------------------------------------------------------------------------

type AnyCanvasContext =
	| VirtualCanvasRenderingContext2D
	| VirtualWebGLRenderingContext
	| VirtualWebGL2RenderingContext;

const NATIVE_CANVAS_DRAW_METHODS = [
	'clearRect',
	'fillRect',
	'strokeRect',
	'fill',
	'stroke',
	'fillText',
	'strokeText',
	'putImageData',
	'drawImage',
	'reset',
	'clear',
	'drawArrays',
	'drawElements',
	'drawArraysInstanced',
	'drawElementsInstanced',
	'drawRangeElements',
	'blitFramebuffer',
	'clearBufferfv',
	'clearBufferiv',
	'clearBufferuiv',
	'clearBufferfi',
	'finish',
	'flush',
	'commit',
] as const;

const workerOffscreenCtors = new WeakSet<object>();
const capturedOffscreenCtorMap = new WeakMap<
	object,
	typeof OffscreenCanvas | null
>();
const capturedOffscreenPath2DCtorMap = new WeakMap<
	object,
	typeof Path2D | null
>();

const workerPath2DCtors = new WeakSet<object>();
const capturedPath2DCtorMap = new WeakMap<object, typeof Path2D | null>();

function resolveCapturedOffscreenCtor(
	ctor: unknown,
): typeof OffscreenCanvas | null {
	let cur: unknown = ctor;
	while (typeof cur === 'function') {
		if (capturedOffscreenCtorMap.has(cur)) {
			return capturedOffscreenCtorMap.get(cur) ?? null;
		}
		cur = Object.getPrototypeOf(cur);
	}
	return null;
}

function resolveCapturedOffscreenPath2DCtor(
	ctor: unknown,
): typeof Path2D | null {
	let cur: unknown = ctor;
	while (typeof cur === 'function') {
		if (capturedOffscreenPath2DCtorMap.has(cur)) {
			return capturedOffscreenPath2DCtorMap.get(cur) ?? null;
		}
		cur = Object.getPrototypeOf(cur);
	}
	return null;
}

function resolveCapturedPath2DCtor(ctor: unknown): typeof Path2D | null {
	let cur: unknown = ctor;
	while (typeof cur === 'function') {
		if (capturedPath2DCtorMap.has(cur)) {
			return capturedPath2DCtorMap.get(cur) ?? null;
		}
		cur = Object.getPrototypeOf(cur);
	}
	return null;
}

function getNativeOffscreenCanvasCtor(
	captured?: typeof OffscreenCanvas | null,
): typeof OffscreenCanvas | null {
	const g = (globalThis as { OffscreenCanvas?: unknown }).OffscreenCanvas;
	if (
		g === (WorkerOffscreenCanvas as unknown) ||
		g === (VirtualOffscreenCanvas as unknown) ||
		(typeof g === 'function' && workerOffscreenCtors.has(g))
	) {
		return typeof captured === 'function' ? captured : null;
	}
	if (typeof g === 'function') {
		return g as typeof OffscreenCanvas;
	}
	return null;
}

function getNativePath2DCtor(
	captured?: typeof Path2D | null,
): typeof Path2D | null {
	const g = (globalThis as { Path2D?: unknown }).Path2D;
	if (
		g === (WorkerPath2D as unknown) ||
		g === (VirtualPath2D as unknown) ||
		(typeof g === 'function' && workerPath2DCtors.has(g))
	) {
		return typeof captured === 'function' ? captured : null;
	}
	if (typeof g === 'function') {
		return g as typeof Path2D;
	}
	return typeof captured === 'function' ? captured : null;
}

/**
 * The view `data` starting `offset` elements in and holding at most `length`
 * elements (0 for the rest), as WebGL 2's `srcOffset` / `dstOffset` and
 * `srcLength` overloads read it. Element units are the view's own; a
 * DataView counts bytes.
 */
function toNonNegativeInt(value: unknown): number {
	const raw = Number(value);
	return Number.isFinite(raw) ? Math.max(0, Math.trunc(raw)) : 0;
}

export function webGL2OffsetView(
	data: ArrayBufferView,
	offset: number,
	length = 0,
): ArrayBufferView {
	const off = toNonNegativeInt(offset);
	const len = toNonNegativeInt(length);
	if (data instanceof DataView) {
		const start = Math.min(off, data.byteLength);
		const size =
			len > 0
				? Math.min(len, data.byteLength - start)
				: data.byteLength - start;
		return new DataView(data.buffer, data.byteOffset + start, size);
	}
	const typed = data as unknown as {
		length: number;
		subarray(begin: number, end?: number): ArrayBufferView;
	};
	if (typeof typed.subarray !== 'function') return data;
	const start = Math.min(off, typed.length);
	return len > 0 ? typed.subarray(start, start + len) : typed.subarray(start);
}

/**
 * Methods whose WebGL 2 overload takes an ArrayBufferView followed by an
 * element offset (and for some a length): [name, index of the view, index
 * of the offset, index of the length or -1]. The virtual context's
 * implementations predate these overloads and read the view from element
 * 0, so Emscripten, which always passes the whole heap plus an offset
 * (`readPixels(..., HEAPU8, ptr)`, `uniform4fv(loc, HEAPF32, ptr >> 2, n)`),
 * had readPixels write over the start of the wasm memory (krunk.io died with
 * "Out of bounds memory access") and each uniform upload copy the whole heap.
 */
const WEBGL2_OFFSET_OVERLOADS: ReadonlyArray<
	readonly [string, number, number, number]
> = [
	['bufferData', 1, 3, 4],
	['bufferSubData', 2, 3, 4],
	['readPixels', 6, 7, -1],
	['texImage2D', 8, 9, -1],
	['texSubImage2D', 8, 9, -1],
	['texImage3D', 9, 10, -1],
	['texSubImage3D', 10, 11, -1],
	['compressedTexImage2D', 6, 7, 8],
	['compressedTexSubImage2D', 7, 8, 9],
	['compressedTexImage3D', 7, 8, 9],
	['compressedTexSubImage3D', 9, 10, 11],
	...(
		[
			'uniform1fv',
			'uniform2fv',
			'uniform3fv',
			'uniform4fv',
			'uniform1iv',
			'uniform2iv',
			'uniform3iv',
			'uniform4iv',
			'uniform1uiv',
			'uniform2uiv',
			'uniform3uiv',
			'uniform4uiv',
		] as const
	).map((name) => [name, 1, 2, 3] as const),
	...(
		[
			'uniformMatrix2fv',
			'uniformMatrix3fv',
			'uniformMatrix4fv',
			'uniformMatrix2x3fv',
			'uniformMatrix3x2fv',
			'uniformMatrix2x4fv',
			'uniformMatrix4x2fv',
			'uniformMatrix3x4fv',
			'uniformMatrix4x3fv',
		] as const
	).map((name) => [name, 2, 3, 4] as const),
];

const offsetOverloadWrappers = new WeakSet<object>();

/**
 * Gives `proto` own methods that apply the WebGL 2 offset overloads before
 * calling the inherited implementation. Arguments without an offset (or with
 * a PBO offset in place of a view) pass through untouched.
 */
export function installWebGL2OffsetOverloads(proto: object): void {
	const rec = proto as Record<string, unknown>;
	for (const [name, viewIdx, offIdx, lenIdx] of WEBGL2_OFFSET_OVERLOADS) {
		const original = rec[name];
		if (typeof original !== 'function') continue;
		if (offsetOverloadWrappers.has(original)) {
			continue;
		}
		const impl = original as (...args: unknown[]) => unknown;
		const wrapped = {
			[name](this: unknown, ...args: unknown[]): unknown {
				const view = args[viewIdx];
				if (
					args.length > offIdx &&
					view !== null &&
					typeof view === 'object' &&
					ArrayBuffer.isView(view)
				) {
					const next = args.slice();
					next[viewIdx] = webGL2OffsetView(
						view,
						Number(args[offIdx]),
						lenIdx >= 0 ? Number(args[lenIdx] ?? 0) : 0,
					);
					next.length = offIdx;
					return impl.apply(this, next);
				}
				return impl.apply(this, args);
			},
		}[name] as (...args: unknown[]) => unknown;
		Object.defineProperty(wrapped, 'length', {
			value: impl.length,
			configurable: true,
		});
		offsetOverloadWrappers.add(wrapped);
		Object.defineProperty(proto, name, {
			configurable: true,
			enumerable: false,
			writable: true,
			value: wrapped,
		});
	}
}

installWebGL2OffsetOverloads(VirtualWebGL2RenderingContext.prototype);

const hostWebGL2Ctor: unknown = (globalThis as Record<string, unknown>)
	.HostWebGL2RenderingContext;
if (
	typeof hostWebGL2Ctor === 'function' &&
	hostWebGL2Ctor.prototype &&
	typeof hostWebGL2Ctor.prototype === 'object'
) {
	installWebGL2OffsetOverloads(hostWebGL2Ctor.prototype as object);
}

// The worker's own WebGL context classes, taken before any guest global
// replaces them: a context made on a native OffscreenCanvas is one of these.
const nativeWebGLCtor: unknown = (globalThis as Record<string, unknown>)
	.WebGLRenderingContext;
const nativeWebGL2Ctor: unknown = (globalThis as Record<string, unknown>)
	.WebGL2RenderingContext;

function isInstanceOfCtor(value: unknown, ctor: unknown): boolean {
	if (typeof ctor !== 'function') return false;
	try {
		return Function.prototype[Symbol.hasInstance].call(ctor, value);
	} catch {
		return false;
	}
}

/**
 * `instanceof` for the guest's WebGLRenderingContext and
 * WebGL2RenderingContext. A browser's WebGL2 context is not a
 * WebGLRenderingContext (they are sibling interfaces), but
 * VirtualWebGL2RenderingContext (and the remote-worker polyfill's
 * HostWebGL2RenderingContext) extends the WebGL1 class, and a native
 * context from an OffscreenCanvas is an instance of neither virtual class.
 * Emscripten's GL.createContext keeps a context only when
 * `("webgl" == type) == (ctx instanceof WebGLRenderingContext)`, so either
 * mismatch makes every Emscripten game (krunk.io) fail to create its window.
 */
export function isWebGLContextOf(value: unknown, version: 1 | 2): boolean {
	if (value === null || typeof value !== 'object') return false;
	if (version === 2) {
		return (
			isInstanceOfCtor(value, VirtualWebGL2RenderingContext) ||
			isInstanceOfCtor(value, nativeWebGL2Ctor)
		);
	}
	if (
		isInstanceOfCtor(value, VirtualWebGL2RenderingContext) ||
		isInstanceOfCtor(value, nativeWebGL2Ctor)
	) {
		return false;
	}
	return (
		isInstanceOfCtor(value, VirtualWebGLRenderingContext) ||
		isInstanceOfCtor(value, nativeWebGLCtor)
	);
}

function defineWebGLHasInstance(ctor: unknown, version: 1 | 2): void {
	if (typeof ctor !== 'function') return;
	const own = Object.getOwnPropertyDescriptor(ctor, Symbol.hasInstance);
	if (own && !own.configurable) return;
	try {
		Object.defineProperty(ctor, Symbol.hasInstance, {
			configurable: true,
			enumerable: false,
			writable: false,
			value: markNative(
				function hasInstance(value: unknown): boolean {
					return isWebGLContextOf(value, version);
				},
				'[Symbol.hasInstance]',
				1,
			),
		});
	} catch {
		// Leave the default instanceof if the class is frozen.
	}
}

function defineCanvas2DHasInstance(ctor: unknown): void {
	if (typeof ctor !== 'function') return;
	const own = Object.getOwnPropertyDescriptor(ctor, Symbol.hasInstance);
	if (own && !own.configurable) return;
	try {
		const nativeOffscreenCtxProto = (
			globalThis as {
				OffscreenCanvasRenderingContext2D?: { prototype?: object };
			}
		).OffscreenCanvasRenderingContext2D?.prototype;
		const proto = (ctor as { prototype: object }).prototype;
		Object.defineProperty(ctor, Symbol.hasInstance, {
			configurable: true,
			enumerable: false,
			writable: false,
			value: markNative(
				function hasInstance(value: unknown): boolean {
					if (!value || typeof value !== 'object') return false;
					if (Object.prototype.isPrototypeOf.call(proto, value)) return true;
					if (
						nativeOffscreenCtxProto &&
						Object.prototype.isPrototypeOf.call(nativeOffscreenCtxProto, value)
					) {
						return true;
					}
					const tag = (value as { [Symbol.toStringTag]?: unknown })[
						Symbol.toStringTag
					];
					return (
						tag === 'OffscreenCanvasRenderingContext2D' ||
						tag === 'CanvasRenderingContext2D'
					);
				},
				'[Symbol.hasInstance]',
				1,
			),
		});
	} catch {
		// Leave default instanceof if class is frozen.
	}
}

const idlHandlerStore = new WeakMap<
	object,
	Map<string, (ev: VirtualEvent) => void>
>();

function installIdlEventHandler(proto: object, eventName: string): void {
	const prop = `on${eventName}`;
	Object.defineProperty(proto, prop, {
		configurable: true,
		enumerable: true,
		get(this: object) {
			return idlHandlerStore.get(this)?.get(eventName) ?? null;
		},
		set(this: VirtualEventTarget, next: unknown) {
			let map = idlHandlerStore.get(this);
			const prev = map?.get(eventName);
			if (prev) {
				this.removeEventListener(eventName, prev);
				map!.delete(eventName);
			}
			if (typeof next === 'function') {
				const fn = next as (ev: VirtualEvent) => void;
				if (!map) {
					map = new Map();
					idlHandlerStore.set(this, map);
				}
				map.set(eventName, fn);
				this.addEventListener(eventName, fn);
			}
		},
	});
}

export const canvasHostElementMap = new WeakMap<object, object>();
const canvasHostToBackingMap = new WeakMap<object, VirtualCanvasPixelSource>();

function bindCanvasProperty(nativeCtx: unknown, canvasEl: object): void {
	if (!nativeCtx || typeof nativeCtx !== 'object') return;
	try {
		Object.defineProperty(nativeCtx, 'canvas', {
			configurable: true,
			enumerable: true,
			get: () => canvasEl,
		});
	} catch {
		// Ignore non-configurable canvas properties on exotic contexts.
	}
}

function encodeBytesToBase64(bytes: Uint8Array): string {
	return encodeBase64(bytes);
}

function readNativeOffscreenPixelBuffer(
	offscreen: OffscreenCanvas,
): Uint8ClampedArray | null {
	const w = toNonNegativeInt(offscreen.width);
	const h = toNonNegativeInt(offscreen.height);
	if (w === 0 || h === 0) return null;
	if (typeof offscreen.transferToImageBitmap !== 'function') return null;
	try {
		const bitmap = offscreen.transferToImageBitmap() as unknown as {
			width?: number;
			height?: number;
			_rgba?: Uint8Array | null;
			close?: () => void;
		} | null;
		if (!bitmap) return null;
		try {
			const rgba = bitmap._rgba;
			const expected = w * h * 4;
			if (rgba instanceof Uint8Array && rgba.byteLength >= expected) {
				return new Uint8ClampedArray(rgba.buffer, rgba.byteOffset, expected);
			}
		} finally {
			try {
				bitmap.close?.();
			} catch {
				// Ignore close errors on already-closed bitmaps.
			}
		}
	} catch {
		// Fall back to virtual pixel buffer if readback fails.
	}
	return null;
}

function readNativeOffscreenPixelsToDataUrl(
	offscreen: OffscreenCanvas,
	nativeCtx: unknown,
	ctxType: string | null,
): string | null {
	const w = toNonNegativeInt(offscreen.width);
	const h = toNonNegativeInt(offscreen.height);
	if (w === 0 || h === 0) return 'data:,';
	const directToDataUrl = (
		offscreen as unknown as { toDataURL?: (t?: string) => string }
	).toDataURL;
	if (typeof directToDataUrl === 'function') {
		return directToDataUrl.call(offscreen, 'image/png');
	}
	if (
		ctxType === '2d' &&
		nativeCtx &&
		typeof (nativeCtx as { getImageData?: unknown }).getImageData === 'function'
	) {
		try {
			const img = (
				nativeCtx as {
					getImageData: (
						sx: number,
						sy: number,
						sw: number,
						sh: number,
					) => { data: Uint8ClampedArray };
				}
			).getImageData(0, 0, w, h);
			const png = encodeRgbaToPng(w, h, img.data);
			return `data:image/png;base64,${encodeBytesToBase64(png)}`;
		} catch {
			return null;
		}
	}
	if (
		(ctxType === 'webgl' || ctxType === 'webgl2') &&
		nativeCtx &&
		typeof (nativeCtx as { readPixels?: unknown }).readPixels === 'function'
	) {
		try {
			const gl = nativeCtx as {
				RGBA?: number;
				UNSIGNED_BYTE?: number;
				readPixels: (
					x: number,
					y: number,
					width: number,
					height: number,
					format: number,
					type: number,
					pixels: Uint8Array,
				) => void;
			};
			const raw = new Uint8Array(w * h * 4);
			gl.readPixels(
				0,
				0,
				w,
				h,
				gl.RGBA ?? 0x1908,
				gl.UNSIGNED_BYTE ?? 0x1401,
				raw,
			);
			const flipped = new Uint8ClampedArray(w * h * 4);
			const rowBytes = w * 4;
			for (let y = 0; y < h; y++) {
				const srcOff = (h - 1 - y) * rowBytes;
				const dstOff = y * rowBytes;
				flipped.set(raw.subarray(srcOff, srcOff + rowBytes), dstOff);
			}
			const png = encodeRgbaToPng(w, h, flipped);
			return `data:image/png;base64,${encodeBytesToBase64(png)}`;
		} catch {
			return null;
		}
	}
	return null;
}

const MAX_ACTIVE_WEBGL_CONTEXTS = 12;
interface PooledWebGLContextEntry {
	ref: WeakRef<object>;
	ownerRef: WeakRef<object>;
	lost: boolean;
}
const activeWebGLContextPool: PooledWebGLContextEntry[] = [];
const webGLContextPoolEntryMap = new WeakMap<object, PooledWebGLContextEntry>();
const canvasWebGLSetMap = new WeakMap<object, Set<WeakRef<object>>>();
const webGLContextFinalizer =
	typeof FinalizationRegistry === 'function'
		? new FinalizationRegistry<WeakRef<object>>((ctxRef) => {
				const ctx = ctxRef.deref();
				if (ctx) loseNativeWebGLContext(ctx);
			})
		: null;

function getWebGLContextEvictionTier(entry: PooledWebGLContextEntry): number {
	const owner = entry.ownerRef.deref();
	if (!owner) return 0;
	const hostEl = canvasHostElementMap.get(owner) as
		{ isConnected?: boolean; width?: number; height?: number } | undefined;
	if (hostEl && hostEl.isConnected === false) return 0;
	const sizeEl = owner as { width?: number; height?: number };
	const w = Number(sizeEl.width ?? hostEl?.width ?? 0);
	const h = Number(sizeEl.height ?? hostEl?.height ?? 0);
	if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 1 || h <= 1) {
		return 1;
	}
	return 2;
}

function touchNativeWebGLContext(nativeCtx: unknown): void {
	if (!nativeCtx || typeof nativeCtx !== 'object') return;
	const entry = webGLContextPoolEntryMap.get(nativeCtx);
	if (!entry || entry.lost) return;
	const lastIdx = activeWebGLContextPool.length - 1;
	if (lastIdx >= 0 && activeWebGLContextPool[lastIdx] === entry) return;
	const idx = activeWebGLContextPool.indexOf(entry);
	if (idx >= 0) {
		activeWebGLContextPool.splice(idx, 1);
		activeWebGLContextPool.push(entry);
	}
}

function loseNativeWebGLContext(nativeCtx: unknown): void {
	if (!nativeCtx || typeof nativeCtx !== 'object') return;
	const entry = webGLContextPoolEntryMap.get(nativeCtx);
	if (entry) {
		if (entry.lost) return;
		entry.lost = true;
		const idx = activeWebGLContextPool.indexOf(entry);
		if (idx >= 0) activeWebGLContextPool.splice(idx, 1);
	}
	try {
		const ext = (
			nativeCtx as {
				getExtension?: (name: string) => { loseContext?: () => void } | null;
			}
		).getExtension?.('WEBGL_lose_context');
		ext?.loseContext?.();
	} catch {
		// Ignore context loss errors on already-disposed contexts.
	}
}

function trackNativeWebGLContext(
	owner: object,
	nativeCtx: unknown,
	instanceSet?: Set<WeakRef<object>>,
): void {
	if (!nativeCtx || typeof nativeCtx !== 'object') return;
	const ctxObj = nativeCtx as object;
	let poolWrite = 0;
	for (let i = 0; i < activeWebGLContextPool.length; i++) {
		const item = activeWebGLContextPool[i];
		if (!item.lost && item.ref.deref()) {
			if (poolWrite !== i) activeWebGLContextPool[poolWrite] = item;
			poolWrite++;
		}
	}
	if (poolWrite !== activeWebGLContextPool.length) {
		activeWebGLContextPool.length = poolWrite;
	}
	let entry = webGLContextPoolEntryMap.get(ctxObj);
	if (entry && !entry.lost) {
		touchNativeWebGLContext(ctxObj);
		return;
	}
	while (activeWebGLContextPool.length >= MAX_ACTIVE_WEBGL_CONTEXTS) {
		// Evict detached canvases first (tier 0), then tiny/zero-sized probes
		// (tier 1), and only then the least recently used connected canvas (tier 2).
		let evictIdx = 0;
		let evictTier = getWebGLContextEvictionTier(activeWebGLContextPool[0]);
		if (evictTier > 0) {
			for (let i = 1; i < activeWebGLContextPool.length; i++) {
				const tier = getWebGLContextEvictionTier(activeWebGLContextPool[i]);
				if (tier < evictTier) {
					evictTier = tier;
					evictIdx = i;
					if (evictTier === 0) break;
				}
			}
		}
		const [evicted] = activeWebGLContextPool.splice(evictIdx, 1);
		if (evicted && !evicted.lost) {
			const oldCtx = evicted.ref.deref();
			if (oldCtx) {
				loseNativeWebGLContext(oldCtx);
			} else {
				evicted.lost = true;
			}
		}
	}
	const ref = new WeakRef(ctxObj);
	entry = { ref, ownerRef: new WeakRef(owner), lost: false };
	webGLContextPoolEntryMap.set(ctxObj, entry);
	activeWebGLContextPool.push(entry);
	instanceSet?.add(ref);
	webGLContextFinalizer?.register(owner, ref, owner);
}

const moduleCapturedImageDataCtor: typeof ImageData | null =
	typeof (globalThis as { ImageData?: unknown }).ImageData === 'function' &&
	(globalThis as { ImageData?: unknown }).ImageData !==
		(VirtualImageData as unknown)
		? (globalThis as { ImageData: typeof ImageData }).ImageData
		: null;

function getNativeImageDataCtor(): typeof ImageData | null {
	const g = (globalThis as { ImageData?: unknown }).ImageData;
	if (typeof g === 'function' && g !== (VirtualImageData as unknown)) {
		return g as typeof ImageData;
	}
	return moduleCapturedImageDataCtor;
}

const workerCanvasDocMap = new WeakMap<
	WorkerHTMLCanvasElement,
	() => VirtualDocument
>();
const workerCanvasNativeCtorMap = new WeakMap<
	WorkerHTMLCanvasElement,
	typeof OffscreenCanvas | null
>();
const workerCanvasNativePath2DCtorMap = new WeakMap<
	WorkerHTMLCanvasElement,
	typeof Path2D | null
>();
const workerCanvasByDocAndNodeId = new WeakMap<
	VirtualDocument,
	Map<number, WeakRef<WorkerHTMLCanvasElement>>
>();
const pendingTransferredOffscreenByDocAndNodeId = new WeakMap<
	VirtualDocument,
	Map<number, WeakRef<WorkerOffscreenCanvas>>
>();

function pruneDeadCanvasRefs(
	byId: Map<number, WeakRef<WorkerHTMLCanvasElement>>,
): void {
	for (const [id, ref] of byId) {
		if (!ref.deref()) {
			byId.delete(id);
		}
	}
}

export function releaseWorkerCanvas(
	doc: VirtualDocument,
	nodeId: number,
): void {
	const byId = workerCanvasByDocAndNodeId.get(doc);
	if (!byId) return;
	const ref = byId.get(nodeId);
	byId.delete(nodeId);
	const canvas = ref?.deref();
	if (canvas) {
		canvas.releaseNativeContext();
	}
}

interface ResolvedWebGLTexSource {
	source: unknown;
	isPixelFallback: boolean;
	width: number;
	height: number;
}

function makeWebGLFallbackTexSource(
	pixels?: Uint8ClampedArray | null,
	width = 1,
	height = 1,
): ResolvedWebGLTexSource {
	const rawW = Number(width);
	const rawH = Number(height);
	const w = Number.isFinite(rawW) ? Math.max(1, Math.trunc(rawW)) : 1;
	const h = Number.isFinite(rawH) ? Math.max(1, Math.trunc(rawH)) : 1;
	const expectedLen = w * h * 4;
	const hasMatchingPixels =
		pixels instanceof Uint8ClampedArray && pixels.length === expectedLen;
	const NativeImageData = getNativeImageDataCtor();
	if (NativeImageData) {
		try {
			const data = new Uint8ClampedArray(hasMatchingPixels ? expectedLen : 4);
			if (hasMatchingPixels) {
				data.set(pixels);
				return {
					source: new NativeImageData(data, w, h),
					isPixelFallback: false,
					width: w,
					height: h,
				};
			}
			return {
				source: new NativeImageData(data, 1, 1),
				isPixelFallback: false,
				width: 1,
				height: 1,
			};
		} catch {
			// Fall through to Uint8Array pixel-buffer fallback.
		}
	}
	if (hasMatchingPixels) {
		const data = new Uint8Array(expectedLen);
		data.set(pixels);
		return {
			source: data,
			isPixelFallback: true,
			width: w,
			height: h,
		};
	}
	return {
		source: new Uint8Array(4),
		isPixelFallback: true,
		width: 1,
		height: 1,
	};
}

function isUsableNativeBitmapOrFrame(value: unknown): boolean {
	if (!value || typeof value !== 'object') return false;
	if (
		value instanceof VirtualImageBitmap ||
		value instanceof VirtualImageData ||
		value instanceof VirtualElement
	) {
		return false;
	}
	const obj = value as {
		closed?: unknown;
		_closed?: unknown;
		width?: unknown;
		height?: unknown;
		codedWidth?: unknown;
		codedHeight?: unknown;
	};
	if (obj.closed === true || obj._closed === true) return false;
	if (typeof obj.width === 'number' && typeof obj.height === 'number') {
		return obj.width > 0 && obj.height > 0;
	}
	if (
		typeof obj.codedWidth === 'number' &&
		typeof obj.codedHeight === 'number'
	) {
		return obj.codedWidth > 0 && obj.codedHeight > 0;
	}
	return true;
}

function resolveWebGLTexSource(source: unknown): ResolvedWebGLTexSource {
	if (!source || typeof source !== 'object' || ArrayBuffer.isView(source)) {
		return { source, isPixelFallback: false, width: 0, height: 0 };
	}

	if (source instanceof WorkerHTMLCanvasElement) {
		const native = source.getNativeOffscreen();
		if (native) {
			return {
				source: native,
				isPixelFallback: false,
				width: native.width,
				height: native.height,
			};
		}
		const w = Math.trunc(source.width);
		const h = Math.trunc(source.height);
		if (w > 0 && h > 0) {
			return makeWebGLFallbackTexSource(source.getPixelBuffer(), w, h);
		}
		return makeWebGLFallbackTexSource();
	}

	if (source instanceof WorkerOffscreenCanvas) {
		const native = source.getNativeOffscreen();
		if (native) {
			return {
				source: native,
				isPixelFallback: false,
				width: native.width,
				height: native.height,
			};
		}
		const w = Math.trunc(source.width);
		const h = Math.trunc(source.height);
		if (w > 0 && h > 0) {
			return makeWebGLFallbackTexSource(source.getPixelBuffer(), w, h);
		}
		return makeWebGLFallbackTexSource();
	}

	if (
		source instanceof VirtualHTMLCanvasElement ||
		source instanceof VirtualOffscreenCanvas
	) {
		const w = Math.trunc(source.width);
		const h = Math.trunc(source.height);
		if (w > 0 && h > 0) {
			return makeWebGLFallbackTexSource(source.getPixelBuffer(), w, h);
		}
		return makeWebGLFallbackTexSource();
	}

	if (source instanceof VirtualElement && source.localName === 'canvas') {
		const ownerDoc = source.ownerDocument;
		const docCanvases = ownerDoc
			? workerCanvasByDocAndNodeId.get(ownerDoc)
			: undefined;
		const ref = docCanvases?.get(source.nodeId);
		const backing = ref?.deref();
		if (ref && !backing) {
			docCanvases?.delete(source.nodeId);
		}
		if (backing) {
			return resolveWebGLTexSource(backing);
		}
		const pixelSrc = source as unknown as Partial<VirtualCanvasPixelSource>;
		if (typeof pixelSrc.getPixelBuffer === 'function') {
			const w = toNonNegativeInt(pixelSrc.width);
			const h = toNonNegativeInt(pixelSrc.height);
			if (w > 0 && h > 0) {
				return makeWebGLFallbackTexSource(pixelSrc.getPixelBuffer(), w, h);
			}
		}
		return makeWebGLFallbackTexSource();
	}

	if (
		source instanceof VirtualHTMLImageElement ||
		(source instanceof VirtualElement && source.localName === 'img')
	) {
		const imgLike = source as unknown as {
			_imageBitmap?: unknown;
			_decodedBitmap?: unknown;
		};
		const bmp = imgLike._imageBitmap ?? imgLike._decodedBitmap;
		if (bmp instanceof VirtualImageBitmap) {
			if (bmp.width > 0 && bmp.height > 0) {
				return makeWebGLFallbackTexSource(
					bmp.getPixelBuffer(),
					bmp.width,
					bmp.height,
				);
			}
			return makeWebGLFallbackTexSource();
		}
		if (isUsableNativeBitmapOrFrame(bmp)) {
			const b = bmp as { width?: unknown; height?: unknown };
			const rawW = Number(b.width);
			const rawH = Number(b.height);
			return {
				source: bmp,
				isPixelFallback: false,
				width: Number.isFinite(rawW) && rawW > 0 ? rawW : 0,
				height: Number.isFinite(rawH) && rawH > 0 ? rawH : 0,
			};
		}
		return makeWebGLFallbackTexSource();
	}

	if (
		source instanceof VirtualHTMLVideoElement ||
		(source instanceof VirtualElement && source.localName === 'video')
	) {
		const vidLike = source as unknown as {
			_videoFrame?: unknown;
			_imageBitmap?: unknown;
			_decodedBitmap?: unknown;
		};
		const frame =
			vidLike._videoFrame ?? vidLike._imageBitmap ?? vidLike._decodedBitmap;
		if (isUsableNativeBitmapOrFrame(frame)) {
			return { source: frame, isPixelFallback: false, width: 0, height: 0 };
		}
		return makeWebGLFallbackTexSource();
	}

	if (source instanceof VirtualImageData) {
		return makeWebGLFallbackTexSource(source.data, source.width, source.height);
	}

	if (source instanceof VirtualImageBitmap) {
		if (source.width > 0 && source.height > 0) {
			return makeWebGLFallbackTexSource(
				source.getPixelBuffer(),
				source.width,
				source.height,
			);
		}
		return makeWebGLFallbackTexSource();
	}

	return { source, isPixelFallback: false, width: 0, height: 0 };
}

export function unwrapWebGLTexSource(source: unknown): unknown {
	return resolveWebGLTexSource(source).source;
}

const wrappedWebGLTexContexts = new WeakSet<object>();

function wrapNativeWebGLTexMethods(nativeCtx: unknown): void {
	if (!nativeCtx || typeof nativeCtx !== 'object') return;
	if (wrappedWebGLTexContexts.has(nativeCtx)) return;
	wrappedWebGLTexContexts.add(nativeCtx);

	const ctxObj = nativeCtx as Record<string, unknown>;
	const wrapMethod = (
		method: 'texImage2D' | 'texSubImage2D' | 'texImage3D' | 'texSubImage3D',
		transformArgs: (args: unknown[]) => unknown[],
	): void => {
		const orig = ctxObj[method];
		if (typeof orig !== 'function') return;
		try {
			Object.defineProperty(ctxObj, method, {
				configurable: true,
				writable: true,
				value: function wrappedWebGLTex(
					this: unknown,
					...args: unknown[]
				): unknown {
					const nextArgs = transformArgs(args);
					return (orig as (...a: unknown[]) => unknown).apply(this, nextArgs);
				},
			});
		} catch {
			// Ignore non-configurable properties on native WebGL context objects.
		}
	};

	// texImage2D overloads:
	// 6 args: (target, level, internalformat, format, type, source)
	// 9 args: (target, level, internalformat, width, height, border, format, type, source|pixels|pboOffset)
	// 10 args: (target, level, internalformat, width, height, border, format, type, srcData, srcOffset)
	wrapMethod('texImage2D', (args) => {
		if (args.length === 6) {
			const resolved = resolveWebGLTexSource(args[5]);
			if (resolved.isPixelFallback) {
				return [
					args[0],
					args[1],
					args[2],
					resolved.width,
					resolved.height,
					0,
					args[3],
					args[4],
					resolved.source,
				];
			}
			if (resolved.source !== args[5]) {
				const next = args.slice();
				next[5] = resolved.source;
				return next;
			}
			return args;
		}
		if (args.length >= 9) {
			const resolved = resolveWebGLTexSource(args[8]);
			if (resolved.source !== args[8]) {
				const next = args.slice();
				if (resolved.isPixelFallback) {
					next[3] = resolved.width;
					next[4] = resolved.height;
				}
				next[8] = resolved.source;
				return next;
			}
		}
		return args;
	});

	// texSubImage2D overloads:
	// 7 args: (target, level, xoffset, yoffset, format, type, source)
	// 9 args: (target, level, xoffset, yoffset, width, height, format, type, source|pixels|pboOffset)
	// 10 args: (target, level, xoffset, yoffset, width, height, format, type, srcData, srcOffset)
	wrapMethod('texSubImage2D', (args) => {
		if (args.length === 7) {
			const resolved = resolveWebGLTexSource(args[6]);
			if (resolved.isPixelFallback) {
				return [
					args[0],
					args[1],
					args[2],
					args[3],
					resolved.width,
					resolved.height,
					args[4],
					args[5],
					resolved.source,
				];
			}
			if (resolved.source !== args[6]) {
				const next = args.slice();
				next[6] = resolved.source;
				return next;
			}
			return args;
		}
		if (args.length >= 9) {
			const resolved = resolveWebGLTexSource(args[8]);
			if (resolved.source !== args[8]) {
				const next = args.slice();
				if (resolved.isPixelFallback) {
					next[4] = resolved.width;
					next[5] = resolved.height;
				}
				next[8] = resolved.source;
				return next;
			}
		}
		return args;
	});

	// texImage3D overloads (WebGL2):
	// 10 args: (target, level, internalformat, width, height, depth, border, format, type, source|pixels|pboOffset)
	// 11 args: (target, level, internalformat, width, height, depth, border, format, type, srcData, srcOffset)
	wrapMethod('texImage3D', (args) => {
		if (args.length >= 10) {
			const resolved = resolveWebGLTexSource(args[9]);
			if (resolved.source !== args[9]) {
				const next = args.slice();
				if (resolved.isPixelFallback) {
					next[3] = resolved.width;
					next[4] = resolved.height;
					next[5] = 1;
				}
				next[9] = resolved.source;
				return next;
			}
		}
		return args;
	});

	// texSubImage3D overloads (WebGL2):
	// 11 args: (target, level, xoffset, yoffset, zoffset, width, height, depth, format, type, source|pixels|pboOffset)
	// 12 args: (target, level, xoffset, yoffset, zoffset, width, height, depth, format, type, srcData, srcOffset)
	wrapMethod('texSubImage3D', (args) => {
		if (args.length >= 11) {
			const resolved = resolveWebGLTexSource(args[10]);
			if (resolved.source !== args[10]) {
				const next = args.slice();
				if (resolved.isPixelFallback) {
					next[5] = resolved.width;
					next[6] = resolved.height;
					next[7] = 1;
				}
				next[10] = resolved.source;
				return next;
			}
		}
		return args;
	});
}

function unwrapNativeDrawImageSource(source: unknown): {
	skip: boolean;
	nativeSource: unknown;
} {
	if (!source || typeof source !== 'object') {
		return { skip: false, nativeSource: source };
	}
	const srcObj = source as {
		getNativeOffscreen?: () => { width: number; height: number } | null;
		_imageBitmap?: unknown;
		_decodedBitmap?: unknown;
		nodeType?: number;
	};
	if (typeof srcObj.getNativeOffscreen === 'function') {
		const native = srcObj.getNativeOffscreen();
		if (native && native.width > 0 && native.height > 0) {
			return { skip: false, nativeSource: native };
		}
		return { skip: true, nativeSource: null };
	}
	if (
		source instanceof WorkerHTMLCanvasElement ||
		source instanceof WorkerOffscreenCanvas
	) {
		const native = source.getNativeOffscreen();
		if (native && native.width > 0 && native.height > 0) {
			return { skip: false, nativeSource: native };
		}
		return { skip: true, nativeSource: null };
	}
	if (
		source instanceof VirtualImageBitmap ||
		(source as { closed?: unknown }).closed === true ||
		(source as { _closed?: unknown })._closed === true
	) {
		return { skip: true, nativeSource: null };
	}
	const bmp = srcObj._imageBitmap ?? srcObj._decodedBitmap;
	if (bmp && typeof bmp === 'object') {
		return isUsableNativeBitmapOrFrame(bmp)
			? { skip: false, nativeSource: bmp }
			: { skip: true, nativeSource: null };
	}
	if (
		source instanceof VirtualHTMLImageElement ||
		source instanceof VirtualHTMLCanvasElement ||
		source instanceof VirtualHTMLVideoElement ||
		source instanceof VirtualElement ||
		srcObj.nodeType === 1
	) {
		return { skip: true, nativeSource: null };
	}
	return { skip: false, nativeSource: source };
}

const wrappedDrawImageContexts = new WeakSet<object>();

function wrapNativeDrawImage(nativeCtx: unknown): void {
	if (!nativeCtx || typeof nativeCtx !== 'object') return;
	if (wrappedDrawImageContexts.has(nativeCtx)) return;
	wrappedDrawImageContexts.add(nativeCtx);
	const ctxObj = nativeCtx as Record<string, unknown>;
	const orig = ctxObj.drawImage;
	if (typeof orig !== 'function') return;
	try {
		Object.defineProperty(ctxObj, 'drawImage', {
			configurable: true,
			writable: true,
			value: function wrappedNativeDrawImage(
				this: unknown,
				...args: unknown[]
			): unknown {
				if (args.length > 0) {
					const unwrapped = unwrapNativeDrawImageSource(args[0]);
					if (unwrapped.skip) return undefined;
					if (unwrapped.nativeSource !== args[0]) {
						const nextArgs = args.slice();
						nextArgs[0] = unwrapped.nativeSource;
						return (orig as (...a: unknown[]) => unknown).apply(this, nextArgs);
					}
				}
				return (orig as (...a: unknown[]) => unknown).apply(this, args);
			},
		});
	} catch {
		// Ignore non-configurable drawImage on native context objects.
	}
}

type Path2DCommand =
	| readonly ['closePath']
	| readonly ['moveTo', number, number]
	| readonly ['lineTo', number, number]
	| readonly ['bezierCurveTo', number, number, number, number, number, number]
	| readonly ['quadraticCurveTo', number, number, number, number]
	| readonly ['arc', number, number, number, number, number, boolean?]
	| readonly ['arcTo', number, number, number, number, number]
	| readonly [
			'ellipse',
			number,
			number,
			number,
			number,
			number,
			number,
			number,
			boolean?,
	  ]
	| readonly ['rect', number, number, number, number]
	| readonly [
			'roundRect',
			number,
			number,
			number,
			number,
			(
				| number
				| VirtualDOMPointInit
				| Array<number | VirtualDOMPointInit>
				| undefined
			),
	  ];

function replaySubpathsOntoTarget(
	target: Record<string, unknown>,
	path: VirtualPath2D,
): void {
	const moveTo =
		typeof target.moveTo === 'function'
			? (target.moveTo as (x: number, y: number) => void)
			: null;
	const lineTo =
		typeof target.lineTo === 'function'
			? (target.lineTo as (x: number, y: number) => void)
			: null;
	const closePath =
		typeof target.closePath === 'function'
			? (target.closePath as () => void)
			: null;
	for (const sp of path.getSubpaths()) {
		const pts = sp.points;
		if (pts.length === 0) continue;
		moveTo?.call(target, pts[0].x, pts[0].y);
		if (lineTo) {
			for (let i = 1; i < pts.length; i++) {
				lineTo.call(target, pts[i].x, pts[i].y);
			}
		}
		if (sp.closed) {
			closePath?.call(target);
		}
	}
}

export class WorkerPath2D extends VirtualPath2D {
	private _initialized = false;
	private _inSuperCall = false;
	private _nativePath: Path2D | null = null;
	private _capturedNativeCtor: typeof Path2D | null = null;
	private _ops: Path2DCommand[] = [];
	private _initialSvg: string | null = null;
	private _hasComplexSource = false;

	constructor(path?: VirtualPath2D | Path2D | string) {
		super(
			path instanceof VirtualPath2D || typeof path === 'string'
				? path
				: undefined,
		);
		this._initialized = true;
		const captured = resolveCapturedPath2DCtor(new.target);
		this._capturedNativeCtor = captured;
		const NativePath2D = getNativePath2DCtor(captured);

		if (typeof path === 'string') {
			this._initialSvg = path;
			this._hasComplexSource = true;
		} else if (path instanceof WorkerPath2D) {
			if (path._hasComplexSource) {
				this._hasComplexSource = true;
				if (path._initialSvg !== null && path._ops.length === 0) {
					this._initialSvg = path._initialSvg;
				}
			} else {
				this._ops = path._ops.slice();
			}
		} else if (path instanceof VirtualPath2D) {
			this._hasComplexSource = true;
		} else if (
			path !== undefined &&
			path !== null &&
			typeof path === 'object'
		) {
			this._hasComplexSource = true;
		}

		if (NativePath2D) {
			try {
				if (path === undefined) {
					this._nativePath = new NativePath2D();
				} else if (typeof path === 'string') {
					this._nativePath = new NativePath2D(path);
				} else {
					const nativeOther = unwrapNativePath2D(path, NativePath2D);
					this._nativePath = nativeOther
						? new NativePath2D(nativeOther)
						: new NativePath2D();
				}
			} catch {
				this._nativePath = null;
			}
		}
	}

	private _runSuper(fn: () => void): void {
		this._inSuperCall = true;
		try {
			fn();
		} finally {
			this._inSuperCall = false;
		}
	}

	/** @internal */
	_canReplayOpsDirectly(): boolean {
		return !this._hasComplexSource;
	}

	/** @internal */
	_replayOpsOnto(target: Record<string, unknown>): void {
		for (const op of this._ops) {
			switch (op[0]) {
				case 'closePath':
					if (typeof target.closePath === 'function') {
						(target.closePath as () => void).call(target);
					}
					break;
				case 'moveTo':
					if (typeof target.moveTo === 'function') {
						(target.moveTo as (x: number, y: number) => void).call(
							target,
							op[1],
							op[2],
						);
					}
					break;
				case 'lineTo':
					if (typeof target.lineTo === 'function') {
						(target.lineTo as (x: number, y: number) => void).call(
							target,
							op[1],
							op[2],
						);
					}
					break;
				case 'bezierCurveTo':
					if (typeof target.bezierCurveTo === 'function') {
						(
							target.bezierCurveTo as (
								cp1x: number,
								cp1y: number,
								cp2x: number,
								cp2y: number,
								x: number,
								y: number,
							) => void
						).call(target, op[1], op[2], op[3], op[4], op[5], op[6]);
					}
					break;
				case 'quadraticCurveTo':
					if (typeof target.quadraticCurveTo === 'function') {
						(
							target.quadraticCurveTo as (
								cpx: number,
								cpy: number,
								x: number,
								y: number,
							) => void
						).call(target, op[1], op[2], op[3], op[4]);
					}
					break;
				case 'arc':
					if (typeof target.arc === 'function') {
						const fn = target.arc as (
							x: number,
							y: number,
							r: number,
							s: number,
							e: number,
							ccw?: boolean,
						) => void;
						if (op[6] !== undefined) {
							fn.call(target, op[1], op[2], op[3], op[4], op[5], op[6]);
						} else {
							fn.call(target, op[1], op[2], op[3], op[4], op[5]);
						}
					}
					break;
				case 'arcTo':
					if (typeof target.arcTo === 'function') {
						(
							target.arcTo as (
								x1: number,
								y1: number,
								x2: number,
								y2: number,
								r: number,
							) => void
						).call(target, op[1], op[2], op[3], op[4], op[5]);
					}
					break;
				case 'ellipse':
					if (typeof target.ellipse === 'function') {
						const fn = target.ellipse as (
							x: number,
							y: number,
							rx: number,
							ry: number,
							rot: number,
							s: number,
							e: number,
							ccw?: boolean,
						) => void;
						if (op[8] !== undefined) {
							fn.call(
								target,
								op[1],
								op[2],
								op[3],
								op[4],
								op[5],
								op[6],
								op[7],
								op[8],
							);
						} else {
							fn.call(target, op[1], op[2], op[3], op[4], op[5], op[6], op[7]);
						}
					}
					break;
				case 'rect':
					if (typeof target.rect === 'function') {
						(
							target.rect as (
								x: number,
								y: number,
								w: number,
								h: number,
							) => void
						).call(target, op[1], op[2], op[3], op[4]);
					}
					break;
				case 'roundRect':
					if (typeof target.roundRect === 'function') {
						const fn = target.roundRect as (
							x: number,
							y: number,
							w: number,
							h: number,
							radii?: unknown,
						) => void;
						if (op[5] !== undefined) {
							fn.call(target, op[1], op[2], op[3], op[4], op[5]);
						} else {
							fn.call(target, op[1], op[2], op[3], op[4]);
						}
					}
					break;
			}
		}
	}

	getNativePath2D(captured?: typeof Path2D | null): Path2D | null {
		if (this._nativePath) return this._nativePath;
		const NativePath2D = getNativePath2DCtor(
			captured ?? this._capturedNativeCtor,
		);
		if (!NativePath2D) return null;
		try {
			let built: Path2D;
			if (!this._hasComplexSource) {
				built = new NativePath2D();
				this._replayOpsOnto(built as unknown as Record<string, unknown>);
			} else if (this._initialSvg !== null && this._ops.length === 0) {
				built = new NativePath2D(this._initialSvg);
			} else {
				built = new NativePath2D();
				replaySubpathsOntoTarget(
					built as unknown as Record<string, unknown>,
					this,
				);
			}
			this._nativePath = built;
			return built;
		} catch {
			return null;
		}
	}

	override addPath(
		path: VirtualPath2D,
		transform?: VirtualDOMMatrixInit,
	): void {
		if (!this._initialized || this._inSuperCall) {
			if (path instanceof VirtualPath2D) {
				super.addPath(path, transform);
			}
			return;
		}
		if (this._nativePath && typeof this._nativePath.addPath === 'function') {
			const nativeOther = unwrapNativePath2D(path, this._capturedNativeCtor);
			if (nativeOther) {
				if (transform !== undefined) {
					this._nativePath.addPath(nativeOther, transform as DOMMatrix2DInit);
				} else {
					this._nativePath.addPath(nativeOther);
				}
			}
		}
		if (path instanceof VirtualPath2D) {
			this._runSuper(() => super.addPath(path, transform));
		}
		if (
			transform !== undefined ||
			!(path instanceof WorkerPath2D) ||
			path._hasComplexSource
		) {
			this._hasComplexSource = true;
			this._initialSvg = null;
		} else {
			for (const op of path._ops) {
				this._ops.push(op);
			}
		}
	}

	override closePath(): void {
		if (!this._initialized || this._inSuperCall) {
			super.closePath();
			return;
		}
		this._nativePath?.closePath();
		this._runSuper(() => super.closePath());
		if (this._hasComplexSource) {
			this._initialSvg = null;
		} else {
			this._ops.push(['closePath']);
		}
	}

	override moveTo(x: number, y: number): void {
		if (!this._initialized || this._inSuperCall) {
			super.moveTo(x, y);
			return;
		}
		this._nativePath?.moveTo(x, y);
		this._runSuper(() => super.moveTo(x, y));
		if (this._hasComplexSource) {
			this._initialSvg = null;
		} else {
			this._ops.push(['moveTo', x, y]);
		}
	}

	override lineTo(x: number, y: number): void {
		if (!this._initialized || this._inSuperCall) {
			super.lineTo(x, y);
			return;
		}
		this._nativePath?.lineTo(x, y);
		this._runSuper(() => super.lineTo(x, y));
		if (this._hasComplexSource) {
			this._initialSvg = null;
		} else {
			this._ops.push(['lineTo', x, y]);
		}
	}

	override bezierCurveTo(
		cp1x: number,
		cp1y: number,
		cp2x: number,
		cp2y: number,
		x: number,
		y: number,
	): void {
		if (!this._initialized || this._inSuperCall) {
			super.bezierCurveTo(cp1x, cp1y, cp2x, cp2y, x, y);
			return;
		}
		this._nativePath?.bezierCurveTo(cp1x, cp1y, cp2x, cp2y, x, y);
		this._runSuper(() => super.bezierCurveTo(cp1x, cp1y, cp2x, cp2y, x, y));
		if (this._hasComplexSource) {
			this._initialSvg = null;
		} else {
			this._ops.push(['bezierCurveTo', cp1x, cp1y, cp2x, cp2y, x, y]);
		}
	}

	override quadraticCurveTo(
		cpx: number,
		cpy: number,
		x: number,
		y: number,
	): void {
		if (!this._initialized || this._inSuperCall) {
			super.quadraticCurveTo(cpx, cpy, x, y);
			return;
		}
		this._nativePath?.quadraticCurveTo(cpx, cpy, x, y);
		this._runSuper(() => super.quadraticCurveTo(cpx, cpy, x, y));
		if (this._hasComplexSource) {
			this._initialSvg = null;
		} else {
			this._ops.push(['quadraticCurveTo', cpx, cpy, x, y]);
		}
	}

	override arc(
		x: number,
		y: number,
		radius: number,
		startAngle: number,
		endAngle: number,
		counterclockwise?: boolean,
	): void {
		if (!this._initialized || this._inSuperCall) {
			super.arc(x, y, radius, startAngle, endAngle, counterclockwise);
			return;
		}
		if (this._nativePath) {
			if (counterclockwise !== undefined) {
				this._nativePath.arc(
					x,
					y,
					radius,
					startAngle,
					endAngle,
					counterclockwise,
				);
			} else {
				this._nativePath.arc(x, y, radius, startAngle, endAngle);
			}
		}
		this._runSuper(() =>
			super.arc(x, y, radius, startAngle, endAngle, counterclockwise),
		);
		if (this._hasComplexSource) {
			this._initialSvg = null;
		} else {
			this._ops.push([
				'arc',
				x,
				y,
				radius,
				startAngle,
				endAngle,
				counterclockwise,
			]);
		}
	}

	override arcTo(
		x1: number,
		y1: number,
		x2: number,
		y2: number,
		radius: number,
	): void {
		if (!this._initialized || this._inSuperCall) {
			super.arcTo(x1, y1, x2, y2, radius);
			return;
		}
		this._nativePath?.arcTo(x1, y1, x2, y2, radius);
		this._runSuper(() => super.arcTo(x1, y1, x2, y2, radius));
		if (this._hasComplexSource) {
			this._initialSvg = null;
		} else {
			this._ops.push(['arcTo', x1, y1, x2, y2, radius]);
		}
	}

	override ellipse(
		x: number,
		y: number,
		radiusX: number,
		radiusY: number,
		rotation: number,
		startAngle: number,
		endAngle: number,
		counterclockwise?: boolean,
	): void {
		if (!this._initialized || this._inSuperCall) {
			super.ellipse(
				x,
				y,
				radiusX,
				radiusY,
				rotation,
				startAngle,
				endAngle,
				counterclockwise,
			);
			return;
		}
		if (this._nativePath) {
			if (counterclockwise !== undefined) {
				this._nativePath.ellipse(
					x,
					y,
					radiusX,
					radiusY,
					rotation,
					startAngle,
					endAngle,
					counterclockwise,
				);
			} else {
				this._nativePath.ellipse(
					x,
					y,
					radiusX,
					radiusY,
					rotation,
					startAngle,
					endAngle,
				);
			}
		}
		this._runSuper(() =>
			super.ellipse(
				x,
				y,
				radiusX,
				radiusY,
				rotation,
				startAngle,
				endAngle,
				counterclockwise,
			),
		);
		if (this._hasComplexSource) {
			this._initialSvg = null;
		} else {
			this._ops.push([
				'ellipse',
				x,
				y,
				radiusX,
				radiusY,
				rotation,
				startAngle,
				endAngle,
				counterclockwise,
			]);
		}
	}

	override rect(x: number, y: number, w: number, h: number): void {
		if (!this._initialized || this._inSuperCall) {
			super.rect(x, y, w, h);
			return;
		}
		this._nativePath?.rect(x, y, w, h);
		this._runSuper(() => super.rect(x, y, w, h));
		if (this._hasComplexSource) {
			this._initialSvg = null;
		} else {
			this._ops.push(['rect', x, y, w, h]);
		}
	}

	override roundRect(
		x: number,
		y: number,
		w: number,
		h: number,
		radii?: number | VirtualDOMPointInit | Array<number | VirtualDOMPointInit>,
	): void {
		if (!this._initialized || this._inSuperCall) {
			super.roundRect(x, y, w, h, radii);
			return;
		}
		if (this._nativePath && typeof this._nativePath.roundRect === 'function') {
			if (radii !== undefined) {
				this._nativePath.roundRect(x, y, w, h, radii as number);
			} else {
				this._nativePath.roundRect(x, y, w, h);
			}
		}
		this._runSuper(() => super.roundRect(x, y, w, h, radii));
		if (this._hasComplexSource) {
			this._initialSvg = null;
		} else {
			this._ops.push(['roundRect', x, y, w, h, radii]);
		}
	}
}
markNativePrototype(WorkerPath2D, 'Path2D');
workerPath2DCtors.add(WorkerPath2D);

export function unwrapNativePath2D(
	path: unknown,
	captured?: typeof Path2D | null,
): Path2D | null {
	if (!path || typeof path !== 'object') return null;
	if (path instanceof WorkerPath2D) {
		return path.getNativePath2D(captured);
	}
	if (path instanceof VirtualPath2D) {
		const NativePath2D = getNativePath2DCtor(captured);
		if (!NativePath2D) return null;
		try {
			const built = new NativePath2D();
			replaySubpathsOntoTarget(
				built as unknown as Record<string, unknown>,
				path,
			);
			return built;
		} catch {
			return null;
		}
	}
	const NativePath2D = getNativePath2DCtor(captured);
	if (NativePath2D && isInstanceOfCtor(path, NativePath2D)) {
		return path as Path2D;
	}
	if (Object.prototype.toString.call(path) === '[object Path2D]') {
		return path as Path2D;
	}
	return null;
}

function replayVirtualPath2DOntoContext(
	ctx: unknown,
	path: VirtualPath2D,
): void {
	if (!ctx || typeof ctx !== 'object') return;
	const c = ctx as Record<string, unknown>;
	if (typeof c.beginPath === 'function') {
		(c.beginPath as () => void).call(ctx);
	}
	if (path instanceof WorkerPath2D && path._canReplayOpsDirectly()) {
		path._replayOpsOnto(c);
		return;
	}
	replaySubpathsOntoTarget(c, path);
}

const NATIVE_CANVAS2D_PATH_METHODS = [
	'fill',
	'stroke',
	'clip',
	'isPointInPath',
	'isPointInStroke',
] as const;

const wrappedNativeCanvas2DContexts = new WeakSet<object>();

export function wrapNativeCanvas2DMethods(
	nativeCtx: unknown,
	capturedPath2DCtor?: typeof Path2D | null,
): void {
	if (!nativeCtx || typeof nativeCtx !== 'object') return;
	if (wrappedNativeCanvas2DContexts.has(nativeCtx)) return;
	wrappedNativeCanvas2DContexts.add(nativeCtx);

	wrapNativeDrawImage(nativeCtx);

	const ctxObj = nativeCtx as Record<string, unknown>;
	for (const method of NATIVE_CANVAS2D_PATH_METHODS) {
		const orig = ctxObj[method];
		if (typeof orig !== 'function') continue;
		const origFn = orig as (...a: unknown[]) => unknown;
		try {
			Object.defineProperty(ctxObj, method, {
				configurable: true,
				writable: true,
				value: function wrappedNativePath2DMethod(
					this: unknown,
					...args: unknown[]
				): unknown {
					const firstArg = args[0];
					if (firstArg instanceof VirtualPath2D) {
						const nativePath = unwrapNativePath2D(firstArg, capturedPath2DCtor);
						if (nativePath) {
							const nextArgs = args.slice();
							nextArgs[0] = nativePath;
							return origFn.apply(this, nextArgs);
						}
						replayVirtualPath2DOntoContext(this, firstArg);
						return origFn.apply(this, args.slice(1));
					}
					return origFn.apply(this, args);
				},
			});
		} catch {
			// Ignore non-configurable path methods on native context objects.
		}
	}
}

class WorkerHTMLCanvasElement extends VirtualHTMLCanvasElement {
	private _glCtx:
		VirtualWebGLRenderingContext | VirtualWebGL2RenderingContext | null = null;
	private _ctxType: string | null = null;
	private _nativeOffscreen: OffscreenCanvas | null = null;
	private _nativeCtx: unknown = null;
	private _isWorkerNativeOffscreen = false;
	private _preserveDrawingBuffer = false;
	private _presentInFlight = false;
	private _presentDirty = false;
	private _presentMicrotaskQueued = false;
	private _presentCancelRegistered = false;
	private _presentCancelFn: (() => void) | null = null;
	private _presentRafId: number | null = null;
	private _presentRafCancel: (() => void) | null = null;
	private _transferredControl = false;

	getNativeOffscreen(): OffscreenCanvas | null {
		return this._nativeOffscreen;
	}

	releaseNativeContext(): void {
		this._presentDirty = false;
		this._presentInFlight = false;
		this._preserveDrawingBuffer = false;
		this._presentMicrotaskQueued = false;
		this._presentRafCancel?.();
		this._presentRafId = null;
		this._presentRafCancel = null;
		this._presentCancelFn = null;
		if (
			this._nativeCtx &&
			(this._ctxType === 'webgl' || this._ctxType === 'webgl2')
		) {
			loseNativeWebGLContext(this._nativeCtx);
		}
		webGLContextFinalizer?.unregister(this);
		const hostEl = canvasHostElementMap.get(this) as
			{ nodeId?: unknown } | undefined;
		const rawNodeId =
			typeof hostEl?.nodeId === 'number' && hostEl.nodeId > 0
				? hostEl.nodeId
				: (this as unknown as { nodeId?: unknown }).nodeId;
		if (
			typeof rawNodeId === 'number' &&
			Number.isFinite(rawNodeId) &&
			rawNodeId > 0
		) {
			const resolveDoc = workerCanvasDocMap.get(this);
			if (resolveDoc) {
				workerCanvasByDocAndNodeId.get(resolveDoc())?.delete(rawNodeId);
			}
		}
		this._nativeCtx = null;
		this._nativeOffscreen = null;
	}

	private _registerForDocLookup(): void {
		const hostEl = canvasHostElementMap.get(this) as
			{ nodeId?: unknown } | undefined;
		const rawNodeId =
			typeof hostEl?.nodeId === 'number' && hostEl.nodeId > 0
				? hostEl.nodeId
				: (this as unknown as { nodeId?: unknown }).nodeId;
		if (
			typeof rawNodeId !== 'number' ||
			!Number.isFinite(rawNodeId) ||
			rawNodeId <= 0
		) {
			return;
		}
		const resolveDoc = workerCanvasDocMap.get(this);
		if (!resolveDoc) return;
		const doc = resolveDoc();
		let byId = workerCanvasByDocAndNodeId.get(doc);
		if (!byId) {
			byId = new Map<number, WeakRef<WorkerHTMLCanvasElement>>();
			workerCanvasByDocAndNodeId.set(doc, byId);
		} else if (byId.size > 64) {
			pruneDeadCanvasRefs(byId);
		}
		byId.set(rawNodeId, new WeakRef(this));
	}

	private _getTransferredOffscreen(): OffscreenCanvas | null {
		const entry = canvasBridgeMap.get(this);
		if (!entry || entry.isDisposed()) return null;
		const hostEl = canvasHostElementMap.get(this) as
			{ nodeId?: unknown } | undefined;
		const rawNodeId =
			typeof hostEl?.nodeId === 'number' && hostEl.nodeId > 0
				? hostEl.nodeId
				: (this as unknown as { nodeId?: unknown }).nodeId;
		if (
			typeof rawNodeId !== 'number' ||
			!Number.isFinite(rawNodeId) ||
			rawNodeId <= 0
		) {
			return null;
		}
		if (typeof entry.bridge.getTransferredCanvas === 'function') {
			const direct = entry.bridge.getTransferredCanvas(rawNodeId);
			if (direct) return direct;
		}
		return entry.getLocalTransferredCanvas?.(rawNodeId) ?? null;
	}

	private _flushBitmapPresent(): void {
		if (this._presentRafCancel) {
			const cancel = this._presentRafCancel;
			this._presentRafCancel = null;
			this._presentRafId = null;
			cancel();
		} else {
			this._presentRafId = null;
		}
		if (!this._presentDirty || !this._isWorkerNativeOffscreen) return;
		const currentEntry = canvasBridgeMap.get(this);
		if (!currentEntry || currentEntry.isDisposed()) return;
		const presenterBridge = currentEntry.canvasBridge ?? currentEntry.bridge;
		if (typeof presenterBridge.presentBitmap !== 'function') return;
		const hostEl = canvasHostElementMap.get(this) as
			{ nodeId?: unknown } | undefined;
		const rawNodeId =
			typeof hostEl?.nodeId === 'number' && hostEl.nodeId > 0
				? hostEl.nodeId
				: (this as unknown as { nodeId?: unknown }).nodeId;
		if (
			typeof rawNodeId !== 'number' ||
			!Number.isFinite(rawNodeId) ||
			rawNodeId <= 0
		) {
			return;
		}
		const offscreen = this._nativeOffscreen;
		if (!offscreen || offscreen.width <= 0 || offscreen.height <= 0) {
			return;
		}
		const isWebGL = this._ctxType === 'webgl' || this._ctxType === 'webgl2';
		const useNonDestructiveSnapshot =
			(!isWebGL || this._preserveDrawingBuffer) &&
			typeof globalThis.createImageBitmap === 'function';
		if (useNonDestructiveSnapshot) {
			if (this._presentInFlight) return;
			this._presentDirty = false;
			if (isWebGL && this._nativeCtx) {
				touchNativeWebGLContext(this._nativeCtx);
			}
			this._presentInFlight = true;
			void globalThis.createImageBitmap(offscreen).then(
				(bitmap) => {
					this._presentInFlight = false;
					if (bitmap) {
						if (
							currentEntry.isDisposed() ||
							!this._isWorkerNativeOffscreen ||
							this._nativeOffscreen !== offscreen
						) {
							try {
								bitmap.close?.();
							} catch {
								// Ignore close errors on disposed bitmap.
							}
							return;
						}
						presenterBridge.presentBitmap?.(rawNodeId, bitmap);
					}
					if (this._presentDirty && this._isWorkerNativeOffscreen) {
						this._scheduleBitmapPresent();
					}
				},
				() => {
					this._presentInFlight = false;
				},
			);
			return;
		}
		if (typeof offscreen.transferToImageBitmap !== 'function') {
			return;
		}
		this._presentDirty = false;
		if (this._nativeCtx && isWebGL) {
			touchNativeWebGLContext(this._nativeCtx);
		}
		try {
			const bitmap = offscreen.transferToImageBitmap();
			if (bitmap) {
				if (currentEntry.isDisposed()) {
					try {
						bitmap.close?.();
					} catch {
						// Ignore close errors on disposed bitmap.
					}
					return;
				}
				presenterBridge.presentBitmap(rawNodeId, bitmap);
			}
		} catch {
			// Ignore transferToImageBitmap failures on detached/zero-sized surfaces.
		}
	}

	private _scheduleBitmapPresent(): void {
		if (!this._isWorkerNativeOffscreen) return;
		const isWebGL = this._ctxType === 'webgl' || this._ctxType === 'webgl2';
		if (isWebGL && this._nativeCtx) {
			touchNativeWebGLContext(this._nativeCtx);
		}
		if (
			this._presentDirty &&
			(this._presentMicrotaskQueued || this._presentRafId !== null)
		) {
			return;
		}
		this._presentDirty = true;
		const entry = canvasBridgeMap.get(this);
		if (!entry || entry.isDisposed()) return;
		const targetBridge = entry.canvasBridge ?? entry.bridge;
		if (typeof targetBridge.presentBitmap !== 'function') return;

		// WebGL contexts with preserveDrawingBuffer: false clear their drawing
		// buffer between frames, so flush in a same-frame microtask (after all
		// synchronous clear/draw calls in this turn and before compositor clear).
		if (isWebGL && !this._presentMicrotaskQueued) {
			this._presentMicrotaskQueued = true;
			queueMicrotask(() => {
				this._presentMicrotaskQueued = false;
				this._flushBitmapPresent();
			});
		}

		if (this._presentRafId === null) {
			if (typeof globalThis.requestAnimationFrame === 'function') {
				const id = globalThis.requestAnimationFrame(() =>
					this._flushBitmapPresent(),
				);
				this._presentRafId = id;
				this._presentRafCancel = () => {
					if (typeof globalThis.cancelAnimationFrame === 'function') {
						globalThis.cancelAnimationFrame(id);
					}
				};
			} else if (!isWebGL) {
				const timer = setTimeout(() => this._flushBitmapPresent(), 0);
				this._presentRafId = timer as unknown as number;
				this._presentRafCancel = () => clearTimeout(timer);
			}
		}

		if (!this._presentCancelRegistered) {
			this._presentCancelRegistered = true;
			const cancelFn = () => {
				this._presentDirty = false;
				this._presentInFlight = false;
				this._presentMicrotaskQueued = false;
				this._presentRafCancel?.();
				this._presentRafId = null;
				this._presentRafCancel = null;
			};
			this._presentCancelFn = cancelFn;
			entry.registerCancel?.(cancelFn);
		}
	}

	private _attachDirtyFramePresenter(nativeCtx: unknown): void {
		if (!nativeCtx || typeof nativeCtx !== 'object') return;
		const ctxObj = nativeCtx as Record<string, unknown>;
		for (const method of NATIVE_CANVAS_DRAW_METHODS) {
			const orig = ctxObj[method];
			if (typeof orig !== 'function') continue;
			const origFn = orig as (...a: unknown[]) => unknown;
			try {
				if (method === 'drawImage') {
					Object.defineProperty(ctxObj, method, {
						configurable: true,
						writable: true,
						value: (function (canvasEl: WorkerHTMLCanvasElement) {
							return function wrappedPresentDrawImage(
								this: unknown,
								...args: unknown[]
							): unknown {
								if (args.length > 0) {
									const unwrapped = unwrapNativeDrawImageSource(args[0]);
									if (unwrapped.skip) return undefined;
									if (unwrapped.nativeSource !== args[0]) {
										const nextArgs = args.slice();
										nextArgs[0] = unwrapped.nativeSource;
										const res = origFn.apply(this, nextArgs);
										if (!canvasEl._presentDirty) {
											canvasEl._scheduleBitmapPresent();
										}
										return res;
									}
								}
								const res = origFn.apply(this, args);
								if (!canvasEl._presentDirty) {
									canvasEl._scheduleBitmapPresent();
								}
								return res;
							};
						})(this),
					});
				} else {
					Object.defineProperty(ctxObj, method, {
						configurable: true,
						writable: true,
						value: (function (canvasEl: WorkerHTMLCanvasElement) {
							return function wrappedPresentDraw(
								this: unknown,
								...args: unknown[]
							): unknown {
								const res = origFn.apply(this, args);
								if (!canvasEl._presentDirty) {
									canvasEl._scheduleBitmapPresent();
								}
								return res;
							};
						})(this),
					});
				}
			} catch {
				// Ignore non-configurable properties on native context objects.
			}
		}
	}

	override get width(): number {
		return super.width;
	}

	override set width(value: number) {
		if (this._transferredControl) {
			throw new VirtualDOMException(
				'Cannot resize a canvas whose control has been transferred to offscreen.',
				'InvalidStateError',
			);
		}
		super.width = value;
		const offscreen = this._nativeOffscreen ?? this._getTransferredOffscreen();
		if (offscreen) {
			try {
				offscreen.width = super.width;
			} catch {
				// Ignore if offscreen cannot be resized.
			}
			if (this._isWorkerNativeOffscreen) {
				this._scheduleBitmapPresent();
			}
		}
	}

	override get height(): number {
		return super.height;
	}

	override set height(value: number) {
		if (this._transferredControl) {
			throw new VirtualDOMException(
				'Cannot resize a canvas whose control has been transferred to offscreen.',
				'InvalidStateError',
			);
		}
		super.height = value;
		const offscreen = this._nativeOffscreen ?? this._getTransferredOffscreen();
		if (offscreen) {
			try {
				offscreen.height = super.height;
			} catch {
				// Ignore if offscreen cannot be resized.
			}
			if (this._isWorkerNativeOffscreen) {
				this._scheduleBitmapPresent();
			}
		}
	}

	override getContext(
		contextId: '2d',
		options?: Partial<VirtualContext2DAttributes>,
	): VirtualCanvasRenderingContext2D;
	override getContext(
		contextId: string,
		options?: Partial<
			VirtualContext2DAttributes & VirtualWebGLContextAttributes
		>,
	): AnyCanvasContext | null;
	override getContext(
		contextId: string,
		options?: Partial<
			VirtualContext2DAttributes & VirtualWebGLContextAttributes
		>,
	): AnyCanvasContext | null {
		const normalizedType =
			contextId === 'experimental-webgl' ? 'webgl' : contextId;
		if (this._ctxType && this._ctxType !== normalizedType) return null;

		if (this._nativeCtx && this._ctxType === normalizedType) {
			if (normalizedType === 'webgl' || normalizedType === 'webgl2') {
				touchNativeWebGLContext(this._nativeCtx);
			}
			return this._nativeCtx as AnyCanvasContext;
		}

		const glOptions =
			normalizedType === 'webgl' || normalizedType === 'webgl2'
				? { powerPreference: 'high-performance', ...options }
				: options;

		const transferred = this._getTransferredOffscreen();
		if (transferred && typeof transferred.getContext === 'function') {
			try {
				if (transferred.width !== this.width) {
					transferred.width = this.width;
				}
				if (transferred.height !== this.height) {
					transferred.height = this.height;
				}
				let nativeCtx: unknown = transferred.getContext(
					contextId as '2d',
					glOptions as never,
				);
				if (!nativeCtx && contextId === 'experimental-webgl') {
					nativeCtx = transferred.getContext('webgl', glOptions as never);
				}
				if (nativeCtx) {
					this._ctxType = normalizedType;
					this._nativeOffscreen = transferred;
					this._nativeCtx = nativeCtx;
					this._isWorkerNativeOffscreen = false;
					this._registerForDocLookup();
					const hostEl = canvasHostElementMap.get(this);
					if (hostEl) {
						canvasHostToBackingMap.set(
							hostEl,
							this as unknown as VirtualCanvasPixelSource,
						);
					}
					bindCanvasProperty(nativeCtx, hostEl ?? this);
					if (normalizedType === '2d') {
						const bridgeEntry = canvasBridgeMap.get(this);
						wrapNativeCanvas2DMethods(
							nativeCtx,
							bridgeEntry?.nativePath2DCtor ??
								workerCanvasNativePath2DCtorMap.get(this),
						);
					} else if (
						normalizedType === 'webgl' ||
						normalizedType === 'webgl2'
					) {
						wrapNativeWebGLTexMethods(nativeCtx);
						trackNativeWebGLContext(
							this,
							nativeCtx,
							canvasWebGLSetMap.get(this),
						);
					}
					return nativeCtx as unknown as AnyCanvasContext;
				}
			} catch {
				// Fall back to Worker-native or virtual context if transferred OffscreenCanvas fails.
			}
		}

		if (
			normalizedType === '2d' ||
			normalizedType === 'webgl' ||
			normalizedType === 'webgl2'
		) {
			const entry = canvasBridgeMap.get(this);
			const NativeOffscreenCtor = getNativeOffscreenCanvasCtor(
				entry?.nativeOffscreenCtor ?? workerCanvasNativeCtorMap.get(this),
			);
			if (NativeOffscreenCtor) {
				try {
					const workerOffscreen = new NativeOffscreenCtor(
						Math.max(0, Math.trunc(this.width)),
						Math.max(0, Math.trunc(this.height)),
					);
					if (
						workerOffscreen &&
						typeof workerOffscreen.getContext === 'function'
					) {
						let nativeCtx: unknown = workerOffscreen.getContext(
							contextId as '2d',
							glOptions as never,
						);
						if (!nativeCtx && contextId === 'experimental-webgl') {
							nativeCtx = workerOffscreen.getContext(
								'webgl',
								glOptions as never,
							);
						}
						if (nativeCtx) {
							this._ctxType = normalizedType;
							this._nativeOffscreen = workerOffscreen;
							this._nativeCtx = nativeCtx;
							this._isWorkerNativeOffscreen = true;
							const requestedPreserve = Boolean(
								(glOptions as { preserveDrawingBuffer?: unknown } | undefined)
									?.preserveDrawingBuffer,
							);
							const actualPreserve =
								(normalizedType === 'webgl' || normalizedType === 'webgl2') &&
								typeof (
									nativeCtx as {
										getContextAttributes?: () => {
											preserveDrawingBuffer?: boolean;
										} | null;
									}
								).getContextAttributes === 'function'
									? Boolean(
											(
												nativeCtx as {
													getContextAttributes: () => {
														preserveDrawingBuffer?: boolean;
													} | null;
												}
											).getContextAttributes()?.preserveDrawingBuffer,
										)
									: false;
							this._preserveDrawingBuffer = requestedPreserve || actualPreserve;
							this._registerForDocLookup();
							const hostEl = canvasHostElementMap.get(this);
							if (hostEl) {
								canvasHostToBackingMap.set(
									hostEl,
									this as unknown as VirtualCanvasPixelSource,
								);
							}
							bindCanvasProperty(nativeCtx, hostEl ?? this);
							if (normalizedType === '2d') {
								wrapNativeCanvas2DMethods(
									nativeCtx,
									entry?.nativePath2DCtor ??
										workerCanvasNativePath2DCtorMap.get(this),
								);
							}
							this._attachDirtyFramePresenter(nativeCtx);
							if (normalizedType === 'webgl' || normalizedType === 'webgl2') {
								wrapNativeWebGLTexMethods(nativeCtx);
								trackNativeWebGLContext(
									this,
									nativeCtx,
									canvasWebGLSetMap.get(this),
								);
							}
							return nativeCtx as unknown as AnyCanvasContext;
						}
					}
				} catch (err) {
					// Fall back to virtual context if Worker-native OffscreenCanvas fails.
					if (!warnedWorkerNativeOffscreenError) {
						warnedWorkerNativeOffscreenError = true;
						console.warn(
							'[vdom] worker-native OffscreenCanvas.getContext failed:',
							normalizedType,
							err,
						);
					}
				}
			}
		}

		if (contextId === '2d') {
			this._ctxType = '2d';
			this._registerForDocLookup();
			const ctx2d = VirtualHTMLCanvasElement.prototype.getContext.call(
				this,
				'2d',
				options,
			);
			const hostEl = canvasHostElementMap.get(this);
			if (hostEl) {
				canvasHostToBackingMap.set(
					hostEl,
					this as unknown as VirtualCanvasPixelSource,
				);
			}
			bindCanvasProperty(ctx2d, hostEl ?? this);
			return ctx2d;
		}
		if (contextId === 'webgl' || contextId === 'experimental-webgl') {
			this._ctxType = 'webgl';
			if (!this._glCtx) {
				this._glCtx = new VirtualWebGLRenderingContext(this, options);
				const hostEl = canvasHostElementMap.get(this);
				if (hostEl) {
					canvasHostToBackingMap.set(
						hostEl,
						this as unknown as VirtualCanvasPixelSource,
					);
				}
				bindCanvasProperty(this._glCtx, hostEl ?? this);
			}
			return this._glCtx;
		}
		if (contextId === 'webgl2') {
			this._ctxType = 'webgl2';
			if (!this._glCtx) {
				this._glCtx = new VirtualWebGL2RenderingContext(this, options);
				const hostEl = canvasHostElementMap.get(this);
				if (hostEl) {
					canvasHostToBackingMap.set(
						hostEl,
						this as unknown as VirtualCanvasPixelSource,
					);
				}
				bindCanvasProperty(this._glCtx, hostEl ?? this);
			}
			return this._glCtx;
		}
		return null;
	}

	override toDataURL(type = 'image/png', quality?: number): string {
		if (this._nativeOffscreen) {
			const encoded = readNativeOffscreenPixelsToDataUrl(
				this._nativeOffscreen,
				this._nativeCtx,
				this._ctxType,
			);
			if (encoded !== null) return encoded;
		}
		return VirtualHTMLCanvasElement.prototype.toDataURL.call(
			this,
			type,
			quality,
		);
	}

	override toBlob(
		callback: (blob: Blob | null) => void,
		type = 'image/png',
		quality?: number,
	): void {
		if (
			this._nativeOffscreen &&
			typeof this._nativeOffscreen.convertToBlob === 'function'
		) {
			if (
				this._nativeOffscreen.width <= 0 ||
				this._nativeOffscreen.height <= 0
			) {
				callback(null);
				return;
			}
			this._nativeOffscreen.convertToBlob({ type, quality }).then(
				(blob) => callback(blob),
				() => callback(null),
			);
			return;
		}
		VirtualHTMLCanvasElement.prototype.toBlob.call(
			this,
			callback,
			type,
			quality,
		);
	}

	override convertToBlob(options?: {
		type?: string;
		quality?: number;
	}): Promise<Blob> {
		if (
			this._nativeOffscreen &&
			typeof this._nativeOffscreen.convertToBlob === 'function'
		) {
			return this._nativeOffscreen.convertToBlob(options);
		}
		return VirtualHTMLCanvasElement.prototype.convertToBlob.call(this, options);
	}

	override getPixelBuffer(): Uint8ClampedArray {
		if (this._nativeOffscreen) {
			// Read back host-backed WebGL/WebGL2 OffscreenCanvas pixels so 2D
			// ctx.drawImage(glCanvas, ...) composites rendered frames instead of
			// an all-zero virtual backing buffer (e.g. Rive image meshes on vite.dev).
			const nativePixels = readNativeOffscreenPixelBuffer(
				this._nativeOffscreen,
			);
			if (nativePixels) return nativePixels;
		}
		return VirtualHTMLCanvasElement.prototype.getPixelBuffer.call(this);
	}

	override transferToImageBitmap(): VirtualImageBitmap {
		if (
			this._nativeOffscreen &&
			typeof this._nativeOffscreen.transferToImageBitmap === 'function'
		) {
			return this._nativeOffscreen.transferToImageBitmap() as unknown as VirtualImageBitmap;
		}
		return VirtualHTMLCanvasElement.prototype.transferToImageBitmap.call(this);
	}

	override transferControlToOffscreen(): VirtualOffscreenCanvas {
		if (this._transferredControl || this._ctxType !== null || this._nativeCtx) {
			throw new VirtualDOMException(
				'Cannot transfer control from a canvas that already has a context or was transferred.',
				'InvalidStateError',
			);
		}
		this._transferredControl = true;
		const hostEl = canvasHostElementMap.get(this) as
			{ nodeId?: unknown } | undefined;
		const rawNodeId =
			typeof hostEl?.nodeId === 'number' && hostEl.nodeId > 0
				? hostEl.nodeId
				: (this as unknown as { nodeId?: unknown }).nodeId;
		const validNodeId =
			typeof rawNodeId === 'number' &&
			Number.isFinite(rawNodeId) &&
			rawNodeId > 0
				? rawNodeId
				: 0;
		const entry = canvasBridgeMap.get(this);
		const capturedCtor =
			entry?.nativeOffscreenCtor ?? workerCanvasNativeCtorMap.get(this) ?? null;
		const capturedPath2DCtor =
			entry?.nativePath2DCtor ??
			workerCanvasNativePath2DCtorMap.get(this) ??
			null;
		const transferred =
			this._nativeOffscreen ?? this._getTransferredOffscreen();
		const wrapped = WorkerOffscreenCanvas._fromTransferredControl(
			this.width,
			this.height,
			transferred,
			validNodeId,
			entry,
			capturedCtor,
			canvasWebGLSetMap.get(this),
			capturedPath2DCtor,
		);
		if (!transferred && validNodeId > 0) {
			const resolveDoc = workerCanvasDocMap.get(this);
			if (resolveDoc) {
				const doc = resolveDoc();
				let byId = pendingTransferredOffscreenByDocAndNodeId.get(doc);
				if (!byId) {
					byId = new Map();
					pendingTransferredOffscreenByDocAndNodeId.set(doc, byId);
				}
				byId.set(validNodeId, new WeakRef(wrapped));
			}
		}
		return wrapped;
	}
}

const virtualOffscreenWidthDesc = Object.getOwnPropertyDescriptor(
	VirtualOffscreenCanvas.prototype,
	'width',
);
const virtualOffscreenHeightDesc = Object.getOwnPropertyDescriptor(
	VirtualOffscreenCanvas.prototype,
	'height',
);

type CanvasBridgeEntry = {
	bridge: WorkerMediaBridge;
	canvasBridge?: WorkerCanvasBridge;
	nativeOffscreenCtor?: typeof OffscreenCanvas | null;
	nativePath2DCtor?: typeof Path2D | null;
	isDisposed: () => boolean;
	getLocalTransferredCanvas?: (nodeId: number) => OffscreenCanvas | null;
	registerCancel?: (cancel: () => void) => void;
};

let skipWorkerOffscreenNativeAlloc = false;

class WorkerOffscreenCanvas extends VirtualOffscreenCanvas {
	private _glCtx:
		VirtualWebGLRenderingContext | VirtualWebGL2RenderingContext | null = null;
	private _ctxType: string | null = null;
	private _nativeOffscreen: OffscreenCanvas | null = null;
	private _nativeCtx: unknown = null;
	private _usedVirtualFallback = false;
	private _hostNodeId = 0;
	private _hostBridgeEntry: CanvasBridgeEntry | undefined = undefined;
	private _capturedPath2DCtor: typeof Path2D | null = null;
	private _isHostTransferredOffscreen = false;
	private _instanceWebGLSet: Set<WeakRef<object>> | undefined = undefined;
	private _presentDirty = false;
	private _presentMicrotaskQueued = false;
	private _presentCancelRegistered = false;
	private _presentRafId: number | null = null;
	private _presentRafCancel: (() => void) | null = null;

	static _fromTransferredControl(
		width: number,
		height: number,
		transferred: OffscreenCanvas | null,
		hostNodeId: number,
		bridgeEntry: CanvasBridgeEntry | undefined,
		capturedCtor: typeof OffscreenCanvas | null,
		instanceWebGLSet: Set<WeakRef<object>> | undefined,
		capturedPath2DCtor: typeof Path2D | null = null,
	): WorkerOffscreenCanvas {
		const w = toNonNegativeInt(width);
		const h = toNonNegativeInt(height);
		skipWorkerOffscreenNativeAlloc = Boolean(transferred);
		let wrapped: WorkerOffscreenCanvas;
		try {
			wrapped = new WorkerOffscreenCanvas(w, h);
		} finally {
			skipWorkerOffscreenNativeAlloc = false;
		}
		wrapped._hostNodeId = hostNodeId;
		wrapped._hostBridgeEntry = bridgeEntry;
		wrapped._capturedPath2DCtor =
			capturedPath2DCtor ?? bridgeEntry?.nativePath2DCtor ?? null;
		wrapped._instanceWebGLSet = instanceWebGLSet;
		if (transferred) {
			try {
				if (transferred.width !== w) transferred.width = w;
				if (transferred.height !== h) transferred.height = h;
			} catch {
				// Ignore if transferred OffscreenCanvas cannot be resized yet.
			}
			wrapped._nativeOffscreen = transferred;
			wrapped._isHostTransferredOffscreen = true;
		} else if (!wrapped._nativeOffscreen && capturedCtor) {
			const NativeOffscreenCtor = getNativeOffscreenCanvasCtor(capturedCtor);
			if (NativeOffscreenCtor) {
				try {
					const native = new NativeOffscreenCtor(w, h);
					if (native && typeof native === 'object') {
						wrapped._nativeOffscreen = native;
					}
				} catch {
					wrapped._nativeOffscreen = null;
				}
			}
		}
		return wrapped;
	}

	_adoptTransferredOffscreen(offscreen: OffscreenCanvas): boolean {
		if (this._ctxType !== null || this._nativeCtx || !offscreen) return false;
		const w = this.width;
		const h = this.height;
		try {
			if (offscreen.width !== w) offscreen.width = w;
			if (offscreen.height !== h) offscreen.height = h;
		} catch {
			// Ignore resize errors on transferred OffscreenCanvas.
		}
		this._nativeOffscreen = offscreen;
		this._isHostTransferredOffscreen = true;
		return true;
	}

	private _lookupLateTransferredOffscreen(): OffscreenCanvas | null {
		const entry = this._hostBridgeEntry;
		if (!entry || entry.isDisposed() || this._hostNodeId <= 0) return null;
		if (typeof entry.bridge.getTransferredCanvas === 'function') {
			const direct = entry.bridge.getTransferredCanvas(this._hostNodeId);
			if (direct) return direct;
		}
		return entry.getLocalTransferredCanvas?.(this._hostNodeId) ?? null;
	}

	private _shouldPresentBitmaps(): boolean {
		return (
			!this._isHostTransferredOffscreen &&
			this._hostNodeId > 0 &&
			Boolean(this._hostBridgeEntry)
		);
	}

	private _flushBitmapPresent(): void {
		if (this._presentRafCancel) {
			const cancel = this._presentRafCancel;
			this._presentRafCancel = null;
			this._presentRafId = null;
			cancel();
		} else {
			this._presentRafId = null;
		}
		if (!this._presentDirty || !this._shouldPresentBitmaps()) return;
		const entry = this._hostBridgeEntry;
		if (!entry || entry.isDisposed()) return;
		const presenterBridge = entry.canvasBridge ?? entry.bridge;
		if (typeof presenterBridge.presentBitmap !== 'function') return;
		const offscreen = this._nativeOffscreen;
		if (
			!offscreen ||
			typeof offscreen.transferToImageBitmap !== 'function' ||
			offscreen.width <= 0 ||
			offscreen.height <= 0
		) {
			return;
		}
		this._presentDirty = false;
		if (
			this._nativeCtx &&
			(this._ctxType === 'webgl' || this._ctxType === 'webgl2')
		) {
			touchNativeWebGLContext(this._nativeCtx);
		}
		try {
			const bitmap = offscreen.transferToImageBitmap();
			if (bitmap) {
				if (entry.isDisposed()) {
					try {
						bitmap.close?.();
					} catch {
						// Ignore close errors on disposed bitmap.
					}
					return;
				}
				presenterBridge.presentBitmap(this._hostNodeId, bitmap);
			}
		} catch {
			// Ignore transferToImageBitmap failures on detached/zero-sized surfaces.
		}
	}

	private _scheduleBitmapPresent(): void {
		if (!this._shouldPresentBitmaps()) return;
		const isWebGL = this._ctxType === 'webgl' || this._ctxType === 'webgl2';
		if (isWebGL && this._nativeCtx) {
			touchNativeWebGLContext(this._nativeCtx);
		}
		if (
			this._presentDirty &&
			(this._presentMicrotaskQueued || this._presentRafId !== null)
		) {
			return;
		}
		this._presentDirty = true;
		const entry = this._hostBridgeEntry;
		if (!entry || entry.isDisposed()) return;
		const targetBridge = entry.canvasBridge ?? entry.bridge;
		if (typeof targetBridge.presentBitmap !== 'function') return;

		if (isWebGL && !this._presentMicrotaskQueued) {
			this._presentMicrotaskQueued = true;
			queueMicrotask(() => {
				this._presentMicrotaskQueued = false;
				this._flushBitmapPresent();
			});
		}

		if (this._presentRafId === null) {
			if (typeof globalThis.requestAnimationFrame === 'function') {
				const id = globalThis.requestAnimationFrame(() =>
					this._flushBitmapPresent(),
				);
				this._presentRafId = id;
				this._presentRafCancel = () => {
					if (typeof globalThis.cancelAnimationFrame === 'function') {
						globalThis.cancelAnimationFrame(id);
					}
				};
			} else if (!isWebGL) {
				const timer = setTimeout(() => this._flushBitmapPresent(), 0);
				this._presentRafId = timer as unknown as number;
				this._presentRafCancel = () => clearTimeout(timer);
			}
		}

		if (!this._presentCancelRegistered) {
			this._presentCancelRegistered = true;
			entry.registerCancel?.(() => {
				this._presentDirty = false;
				this._presentMicrotaskQueued = false;
				this._presentRafCancel?.();
				this._presentRafId = null;
				this._presentRafCancel = null;
			});
		}
	}

	private _attachDirtyFramePresenter(nativeCtx: unknown): void {
		if (!nativeCtx || typeof nativeCtx !== 'object') return;
		const ctxObj = nativeCtx as Record<string, unknown>;
		for (const method of NATIVE_CANVAS_DRAW_METHODS) {
			const orig = ctxObj[method];
			if (typeof orig !== 'function') continue;
			const origFn = orig as (...a: unknown[]) => unknown;
			try {
				if (method === 'drawImage') {
					Object.defineProperty(ctxObj, method, {
						configurable: true,
						writable: true,
						value: (function (canvasEl: WorkerOffscreenCanvas) {
							return function wrappedPresentDrawImage(
								this: unknown,
								...args: unknown[]
							): unknown {
								if (args.length > 0) {
									const unwrapped = unwrapNativeDrawImageSource(args[0]);
									if (unwrapped.skip) return undefined;
									if (unwrapped.nativeSource !== args[0]) {
										const nextArgs = args.slice();
										nextArgs[0] = unwrapped.nativeSource;
										const res = origFn.apply(this, nextArgs);
										if (!canvasEl._presentDirty) {
											canvasEl._scheduleBitmapPresent();
										}
										return res;
									}
								}
								const res = origFn.apply(this, args);
								if (!canvasEl._presentDirty) {
									canvasEl._scheduleBitmapPresent();
								}
								return res;
							};
						})(this),
					});
				} else {
					Object.defineProperty(ctxObj, method, {
						configurable: true,
						writable: true,
						value: (function (canvasEl: WorkerOffscreenCanvas) {
							return function wrappedPresentDraw(
								this: unknown,
								...args: unknown[]
							): unknown {
								const res = origFn.apply(this, args);
								if (!canvasEl._presentDirty) {
									canvasEl._scheduleBitmapPresent();
								}
								return res;
							};
						})(this),
					});
				}
			} catch {
				// Ignore non-configurable properties on native context objects.
			}
		}
	}

	getNativeOffscreen(): OffscreenCanvas | null {
		return this._nativeOffscreen;
	}

	constructor(width = 0, height = 0) {
		const w = toNonNegativeInt(width);
		const h = toNonNegativeInt(height);
		super(w, h);
		this._capturedPath2DCtor = resolveCapturedOffscreenPath2DCtor(new.target);
		if (skipWorkerOffscreenNativeAlloc) {
			return;
		}
		const captured = resolveCapturedOffscreenCtor(new.target);
		const NativeOffscreenCtor = getNativeOffscreenCanvasCtor(captured);
		if (NativeOffscreenCtor) {
			try {
				const native = new NativeOffscreenCtor(w, h);
				if (native && typeof native === 'object') {
					this._nativeOffscreen = native;
				}
			} catch {
				this._nativeOffscreen = null;
			}
		}
	}

	override get width(): number {
		if (this._nativeOffscreen) {
			return this._nativeOffscreen.width;
		}
		return Number(virtualOffscreenWidthDesc?.get?.call(this) ?? 0);
	}

	override set width(value: number) {
		virtualOffscreenWidthDesc?.set?.call(this, value);
		if (this._nativeOffscreen) {
			try {
				this._nativeOffscreen.width = Number(
					virtualOffscreenWidthDesc?.get?.call(this) ?? toNonNegativeInt(value),
				);
			} catch {
				// Ignore if backing native OffscreenCanvas cannot be resized.
			}
			if (this._shouldPresentBitmaps() && this._ctxType !== null) {
				this._scheduleBitmapPresent();
			}
		}
	}

	override get height(): number {
		if (this._nativeOffscreen) {
			return this._nativeOffscreen.height;
		}
		return Number(virtualOffscreenHeightDesc?.get?.call(this) ?? 0);
	}

	override set height(value: number) {
		virtualOffscreenHeightDesc?.set?.call(this, value);
		if (this._nativeOffscreen) {
			try {
				this._nativeOffscreen.height = Number(
					virtualOffscreenHeightDesc?.get?.call(this) ??
						toNonNegativeInt(value),
				);
			} catch {
				// Ignore if backing native OffscreenCanvas cannot be resized.
			}
			if (this._shouldPresentBitmaps() && this._ctxType !== null) {
				this._scheduleBitmapPresent();
			}
		}
	}

	override getPixelBuffer(): Uint8ClampedArray {
		if (this._nativeOffscreen && !this._usedVirtualFallback) {
			const nativePixels = readNativeOffscreenPixelBuffer(
				this._nativeOffscreen,
			);
			if (nativePixels) return nativePixels;
		}
		return VirtualOffscreenCanvas.prototype.getPixelBuffer.call(this);
	}

	override getContext(
		contextId: '2d',
		options?: Partial<VirtualContext2DAttributes>,
	): VirtualCanvasRenderingContext2D;
	override getContext(
		contextId: string,
		options?: Partial<
			VirtualContext2DAttributes & VirtualWebGLContextAttributes
		>,
	): AnyCanvasContext | null;
	override getContext(
		contextId: string,
		options?: Partial<
			VirtualContext2DAttributes & VirtualWebGLContextAttributes
		>,
	): AnyCanvasContext | null {
		const normalizedType =
			contextId === 'experimental-webgl' ? 'webgl' : contextId;
		if (this._ctxType && this._ctxType !== normalizedType) return null;

		if (this._nativeCtx && this._ctxType === normalizedType) {
			if (normalizedType === 'webgl' || normalizedType === 'webgl2') {
				touchNativeWebGLContext(this._nativeCtx);
			}
			return this._nativeCtx as AnyCanvasContext;
		}

		// Late-bind host-transferred OffscreenCanvas if it arrived after
		// transferControlToOffscreen() and before the first getContext().
		if (!this._isHostTransferredOffscreen && this._hostNodeId > 0) {
			const lateTransferred = this._lookupLateTransferredOffscreen();
			if (lateTransferred) {
				this._adoptTransferredOffscreen(lateTransferred);
			}
		}

		const glOptions =
			normalizedType === 'webgl' || normalizedType === 'webgl2'
				? { powerPreference: 'high-performance', ...options }
				: options;

		if (
			this._nativeOffscreen &&
			typeof this._nativeOffscreen.getContext === 'function'
		) {
			try {
				let nativeCtx: unknown = this._nativeOffscreen.getContext(
					contextId as '2d',
					glOptions as never,
				);
				if (!nativeCtx && contextId === 'experimental-webgl') {
					nativeCtx = this._nativeOffscreen.getContext(
						'webgl',
						glOptions as never,
					);
				}
				if (nativeCtx) {
					this._ctxType = normalizedType;
					this._nativeCtx = nativeCtx;
					this._usedVirtualFallback = false;
					bindCanvasProperty(nativeCtx, this);
					if (normalizedType === '2d') {
						wrapNativeCanvas2DMethods(
							nativeCtx,
							this._capturedPath2DCtor ??
								this._hostBridgeEntry?.nativePath2DCtor,
						);
					}
					if (this._shouldPresentBitmaps()) {
						this._attachDirtyFramePresenter(nativeCtx);
					}
					if (normalizedType === 'webgl' || normalizedType === 'webgl2') {
						wrapNativeWebGLTexMethods(nativeCtx);
						trackNativeWebGLContext(this, nativeCtx, this._instanceWebGLSet);
					}
					return nativeCtx as unknown as AnyCanvasContext;
				}
			} catch {
				// Fall back to VirtualOffscreenCanvas when native getContext fails.
			}
		}

		if (contextId === '2d') {
			this._ctxType = '2d';
			this._usedVirtualFallback = true;
			return VirtualOffscreenCanvas.prototype.getContext.call(
				this,
				'2d',
				options,
			);
		}
		if (contextId === 'webgl' || contextId === 'experimental-webgl') {
			this._ctxType = 'webgl';
			this._usedVirtualFallback = true;
			if (!this._glCtx) {
				this._glCtx = new VirtualWebGLRenderingContext(this, options);
			}
			return this._glCtx;
		}
		if (contextId === 'webgl2') {
			this._ctxType = 'webgl2';
			this._usedVirtualFallback = true;
			if (!this._glCtx) {
				this._glCtx = new VirtualWebGL2RenderingContext(this, options);
			}
			return this._glCtx;
		}
		return null;
	}

	override transferToImageBitmap(): VirtualImageBitmap {
		if (
			this._nativeOffscreen &&
			!this._usedVirtualFallback &&
			typeof this._nativeOffscreen.transferToImageBitmap === 'function'
		) {
			return this._nativeOffscreen.transferToImageBitmap() as unknown as VirtualImageBitmap;
		}
		return VirtualOffscreenCanvas.prototype.transferToImageBitmap.call(this);
	}

	override async convertToBlob(options?: {
		type?: string;
		quality?: number;
	}): Promise<Blob> {
		if (
			this._nativeOffscreen &&
			!this._usedVirtualFallback &&
			typeof this._nativeOffscreen.convertToBlob === 'function'
		) {
			return this._nativeOffscreen.convertToBlob(options);
		}
		return VirtualOffscreenCanvas.prototype.convertToBlob.call(this, options);
	}

	override toDataURL(type = 'image/png', quality?: number): string {
		return VirtualOffscreenCanvas.prototype.toDataURL.call(this, type, quality);
	}
}
markNativePrototype(WorkerOffscreenCanvas, 'OffscreenCanvas');
workerOffscreenCtors.add(WorkerOffscreenCanvas);

// ---------------------------------------------------------------------------
// createImageBitmap shim
// ---------------------------------------------------------------------------

interface ImageBitmapSourceLike {
	width?: number;
	height?: number;
	naturalWidth?: number;
	naturalHeight?: number;
	data?: Uint8ClampedArray;
	getPixelBuffer?: () => Uint8ClampedArray;
}

interface CreateImageBitmapOptionsLike {
	resizeWidth?: number;
	resizeHeight?: number;
}

function isPixelSource(value: unknown): value is VirtualCanvasPixelSource {
	return (
		typeof value === 'object' &&
		value !== null &&
		typeof (value as VirtualCanvasPixelSource).getPixelBuffer === 'function'
	);
}

async function createVirtualImageBitmap(
	image: ImageBitmapSourceLike | Blob | null | undefined,
	sxOrOptions?: number | CreateImageBitmapOptionsLike,
	sy?: number,
	sw?: number,
	sh?: number,
	options?: CreateImageBitmapOptionsLike,
): Promise<VirtualImageBitmap> {
	if (!image || typeof image !== 'object') {
		throw new TypeError(
			"Failed to execute 'createImageBitmap': The provided value is not a valid image source.",
		);
	}

	const opts =
		typeof sxOrOptions === 'object' && sxOrOptions !== null
			? sxOrOptions
			: options;

	let srcWidth: number;
	let srcHeight: number;
	let srcPixels: Uint8ClampedArray | null = null;

	const finiteTrunc = (val: unknown, fallback: number): number => {
		const n = Number(val);
		return Number.isFinite(n) ? Math.trunc(n) : fallback;
	};

	if (isPixelSource(image)) {
		srcWidth = Math.max(0, finiteTrunc(image.width, 0));
		srcHeight = Math.max(0, finiteTrunc(image.height, 0));
		srcPixels = image.getPixelBuffer();
	} else if (image instanceof VirtualImageData) {
		srcWidth = image.width;
		srcHeight = image.height;
		srcPixels = image.data;
	} else {
		const like = image as ImageBitmapSourceLike;
		srcWidth = Math.max(
			0,
			finiteTrunc(like.naturalWidth || like.width || 1, 1),
		);
		srcHeight = Math.max(
			0,
			finiteTrunc(like.naturalHeight || like.height || 1, 1),
		);
		if (like.data instanceof Uint8ClampedArray) {
			srcPixels = like.data;
		}
	}

	const hasCrop =
		typeof sxOrOptions === 'number' &&
		typeof sy === 'number' &&
		typeof sw === 'number' &&
		typeof sh === 'number';

	const cropX = hasCrop ? Math.max(0, finiteTrunc(sxOrOptions, 0)) : 0;
	const cropY = hasCrop ? Math.max(0, finiteTrunc(sy, 0)) : 0;
	const rawOutW = opts?.resizeWidth ?? (hasCrop ? Math.abs(sw) : srcWidth || 1);
	const rawOutH =
		opts?.resizeHeight ?? (hasCrop ? Math.abs(sh) : srcHeight || 1);
	const outWidth = Math.max(1, finiteTrunc(rawOutW, srcWidth || 1));
	const outHeight = Math.max(1, finiteTrunc(rawOutH, srcHeight || 1));

	const outPixels = new Uint8ClampedArray(outWidth * outHeight * 4);
	if (srcPixels && srcWidth > 0 && srcHeight > 0) {
		const copyW = Math.min(outWidth, Math.max(0, srcWidth - cropX));
		const copyH = Math.min(outHeight, Math.max(0, srcHeight - cropY));
		for (let y = 0; y < copyH; y++) {
			const srcRow = ((cropY + y) * srcWidth + cropX) * 4;
			const dstRow = y * outWidth * 4;
			const len = copyW * 4;
			if (
				srcRow + len <= srcPixels.length &&
				dstRow + len <= outPixels.length
			) {
				outPixels.set(srcPixels.subarray(srcRow, srcRow + len), dstRow);
			}
		}
	}

	return new VirtualImageBitmap(outWidth, outHeight, outPixels);
}

// ---------------------------------------------------------------------------
// MediaSource & SourceBuffer
// ---------------------------------------------------------------------------

let nextMediaSourceId = 1;
let nextSourceBufferId = 1;

const mediaSourceUrlMap = new Map<string, VirtualMediaSource>();
const mediaSourceUrlReverse = new WeakMap<VirtualMediaSource, Set<string>>();

export function registerMediaSourceObjectUrl(
	ms: VirtualMediaSource,
	url: string,
): string {
	const key = String(url);
	mediaSourceUrlMap.set(key, ms);
	let urls = mediaSourceUrlReverse.get(ms);
	if (!urls) {
		urls = new Set<string>();
		mediaSourceUrlReverse.set(ms, urls);
	}
	urls.add(key);
	return key;
}

export function resolveMediaSourceByUrl(
	url: string,
): VirtualMediaSource | undefined {
	return mediaSourceUrlMap.get(String(url));
}

export interface VirtualTimeRanges {
	readonly length: number;
	start(index: number): number;
	end(index: number): number;
}

function createTimeRanges(ranges: Array<[number, number]>): VirtualTimeRanges {
	return {
		get length(): number {
			return ranges.length;
		},
		start(index: number): number {
			const raw = Number(index);
			const idx = Number.isFinite(raw) ? Math.trunc(raw) : NaN;
			if (!Number.isFinite(idx) || idx < 0 || idx >= ranges.length) {
				throw new VirtualDOMException(
					`Index ${raw} is out of bounds.`,
					'IndexSizeError',
				);
			}
			return ranges[idx][0];
		},
		end(index: number): number {
			const raw = Number(index);
			const idx = Number.isFinite(raw) ? Math.trunc(raw) : NaN;
			if (!Number.isFinite(idx) || idx < 0 || idx >= ranges.length) {
				throw new VirtualDOMException(
					`Index ${raw} is out of bounds.`,
					'IndexSizeError',
				);
			}
			return ranges[idx][1];
		},
	};
}

export class VirtualSourceBuffer extends VirtualEventTarget {
	private _mode: 'segments' | 'sequence' = 'segments';
	private _timestampOffset = 0;
	private _appendWindowStart = 0;
	private _appendWindowEnd = Infinity;

	onupdatestart: ((ev: VirtualEvent) => void) | null = null;
	onupdate: ((ev: VirtualEvent) => void) | null = null;
	onupdateend: ((ev: VirtualEvent) => void) | null = null;
	onerror: ((ev: VirtualEvent) => void) | null = null;
	onabort: ((ev: VirtualEvent) => void) | null = null;

	readonly _sbId: number;
	private _updating = false;
	private _localUpdateStartPending = 0;
	private _quotaExceededMessage: string | null = null;
	private _mimeType: string;
	private _ranges: Array<[number, number]> = [];
	private _totalBytes = 0;
	private _bridge: WorkerMediaBridge | null = null;
	private _msId = 0;
	private _bridgeUnsub: (() => void) | null = null;

	get mode(): 'segments' | 'sequence' {
		return this._mode;
	}
	set mode(value: 'segments' | 'sequence') {
		if (value !== 'segments' && value !== 'sequence') return;
		this._mode = value;
		if (this._bridge) {
			this._bridge.sendMediaCommand({
				type: 'ms_sb_prop',
				msId: this._msId,
				sbId: this._sbId,
				prop: 'mode',
				value,
			});
		}
	}

	get timestampOffset(): number {
		return this._timestampOffset;
	}
	set timestampOffset(value: number) {
		const num = Number(value);
		if (!Number.isFinite(num)) return;
		this._timestampOffset = num;
		if (this._bridge) {
			this._bridge.sendMediaCommand({
				type: 'ms_sb_prop',
				msId: this._msId,
				sbId: this._sbId,
				prop: 'timestampOffset',
				value: num,
			});
		}
	}

	get appendWindowStart(): number {
		return this._appendWindowStart;
	}
	set appendWindowStart(value: number) {
		const num = Number(value);
		if (!Number.isFinite(num) || num < 0) return;
		this._appendWindowStart = num;
		if (this._bridge) {
			this._bridge.sendMediaCommand({
				type: 'ms_sb_prop',
				msId: this._msId,
				sbId: this._sbId,
				prop: 'appendWindowStart',
				value: num,
			});
		}
	}

	get appendWindowEnd(): number {
		return this._appendWindowEnd;
	}
	set appendWindowEnd(value: number) {
		const num = Number(value);
		if (num !== Infinity && (!Number.isFinite(num) || num <= 0)) return;
		this._appendWindowEnd = num;
		if (this._bridge) {
			this._bridge.sendMediaCommand({
				type: 'ms_sb_prop',
				msId: this._msId,
				sbId: this._sbId,
				prop: 'appendWindowEnd',
				value: num,
			});
		}
	}

	constructor(mimeType = '', bridge?: WorkerMediaBridge, msId = 0) {
		super();
		this._sbId = nextSourceBufferId++;
		this._mimeType = mimeType;
		if (bridge) {
			this._bridge = bridge;
			this._msId = msId;
			this._bridgeUnsub = bridge.onMediaEvent((ev) => {
				if (ev.kind !== 'sb' || Number(ev.sbId) !== this._sbId) return;
				if (Array.isArray(ev.buffered)) {
					this._ranges = cloneRanges(ev.buffered as Array<[number, number]>);
				}
				const evType = String(ev.type ?? '');
				switch (evType) {
					case 'updatestart':
						this._updating = true;
						if (this._localUpdateStartPending > 0) {
							this._localUpdateStartPending--;
						} else {
							this._emit('updatestart');
						}
						break;
					case 'update':
						this._updating = false;
						this._emit('update');
						break;
					case 'updateend':
						this._updating = false;
						this._emit('updateend');
						break;
					case 'error':
						this._updating = false;
						if (ev.errorName === 'QuotaExceededError') {
							this._quotaExceededMessage =
								typeof ev.message === 'string' && ev.message
									? ev.message
									: 'The SourceBuffer is full, and cannot free space to append additional buffers.';
							this._emit('updateend');
						} else {
							this._emit('error');
						}
						break;
					case 'abort':
						this._updating = false;
						this._emit('abort');
						break;
				}
			});
		}
	}

	get updating(): boolean {
		return this._updating;
	}

	get buffered(): VirtualTimeRanges {
		return createTimeRanges(this._ranges);
	}

	get mimeType(): string {
		return this._mimeType;
	}

	/** @internal */
	_disposeBridge(): void {
		this._bridgeUnsub?.();
		this._bridgeUnsub = null;
	}

	private _emit(type: string): void {
		const ev = new VirtualEvent(type);
		const handler = (this as unknown as Record<string, unknown>)[`on${type}`];
		if (typeof handler === 'function') {
			(handler as (e: VirtualEvent) => void).call(this, ev);
		}
		this.dispatchEvent(ev);
	}

	appendBuffer(data: ArrayBuffer | ArrayBufferView): void {
		if (this._updating) {
			throw new VirtualDOMException(
				'This SourceBuffer is still processing an earlier update.',
				'InvalidStateError',
			);
		}
		if (this._quotaExceededMessage !== null) {
			const msg = this._quotaExceededMessage;
			this._quotaExceededMessage = null;
			throw new VirtualDOMException(msg, 'QuotaExceededError');
		}
		if (this._bridge) {
			const copy =
				data instanceof ArrayBuffer
					? new Uint8Array(data.slice(0))
					: new Uint8Array(
							new Uint8Array(data.buffer, data.byteOffset, data.byteLength),
						);
			this._updating = true;
			this._localUpdateStartPending++;
			this._emit('updatestart');
			this._bridge.sendMediaCommand(
				{
					type: 'ms_append',
					msId: this._msId,
					sbId: this._sbId,
					data: copy,
				},
				[copy.buffer],
			);
			return;
		}
		const byteLength =
			data instanceof ArrayBuffer ? data.byteLength : data.byteLength;
		this._updating = true;
		this._emit('updatestart');
		queueMicrotask(() => {
			if (!this._updating) return;
			this._totalBytes += byteLength;
			if (this._totalBytes > 0) {
				const endSec =
					this.appendWindowStart + Math.max(0.1, this._totalBytes / 16000);
				this._ranges = [[this.appendWindowStart, endSec]];
			}
			this._updating = false;
			this._emit('update');
			this._emit('updateend');
		});
	}

	abort(): void {
		this._quotaExceededMessage = null;
		if (this._bridge) {
			this._bridge.sendMediaCommand({
				type: 'ms_abort',
				msId: this._msId,
				sbId: this._sbId,
			});
		}
		if (this._updating) {
			this._updating = false;
			this._emit('abort');
			this._emit('updateend');
		}
	}

	remove(start: number, end: number): void {
		if (this._updating) {
			throw new VirtualDOMException(
				'This SourceBuffer is still processing an earlier update.',
				'InvalidStateError',
			);
		}
		this._quotaExceededMessage = null;
		if (
			start < 0 ||
			Number.isNaN(end) ||
			end <= start ||
			!Number.isFinite(start)
		) {
			throw new TypeError('Invalid remove range.');
		}
		if (this._bridge) {
			this._updating = true;
			this._localUpdateStartPending++;
			this._emit('updatestart');
			this._bridge.sendMediaCommand({
				type: 'ms_remove',
				msId: this._msId,
				sbId: this._sbId,
				start,
				end,
			});
			return;
		}
		this._updating = true;
		this._emit('updatestart');
		queueMicrotask(() => {
			if (!this._updating) return;
			const ranges = this._ranges;
			const next: Array<[number, number]> = [];
			for (let i = 0; i < ranges.length; i++) {
				const r = ranges[i];
				const s = r[0];
				const e = r[1];
				if (e <= start || s >= end) {
					next.push(r);
				} else {
					if (s < start) next.push([s, start]);
					if (e > end) next.push([end, e]);
				}
			}
			this._ranges = next;
			this._updating = false;
			this._emit('update');
			this._emit('updateend');
		});
	}

	changeType(type: string): void {
		if (this._updating) {
			throw new VirtualDOMException(
				'This SourceBuffer is still processing an earlier update.',
				'InvalidStateError',
			);
		}
		const raw = String(type);
		if (!raw || !VirtualMediaSource.isTypeSupported(raw)) {
			throw new VirtualDOMException(
				`The type provided ('${raw}') is unsupported.`,
				'NotSupportedError',
			);
		}
		this._mimeType = raw;
		if (this._bridge) {
			this._bridge.sendMediaCommand({
				type: 'ms_change_type',
				msId: this._msId,
				sbId: this._sbId,
				mimeType: raw,
			});
		}
	}
}

export class VirtualSourceBufferList
	extends VirtualEventTarget
	implements Iterable<VirtualSourceBuffer>
{
	declare onaddsourcebuffer: ((ev: VirtualEvent) => void) | null;
	declare onremovesourcebuffer: ((ev: VirtualEvent) => void) | null;
	private _items: VirtualSourceBuffer[] = [];

	get length(): number {
		return this._items.length;
	}

	/** @internal */
	_add(sb: VirtualSourceBuffer): void {
		const idx = this._items.length;
		this._items.push(sb);
		(this as unknown as Record<number, VirtualSourceBuffer>)[idx] = sb;
		const ev = new VirtualEvent('addsourcebuffer');
		this.dispatchEvent(ev);
	}

	/** @internal */
	_remove(sb: VirtualSourceBuffer): boolean {
		const idx = this._items.indexOf(sb);
		if (idx < 0) return false;
		this._items.splice(idx, 1);
		for (let i = idx; i < this._items.length; i++) {
			(this as unknown as Record<number, VirtualSourceBuffer>)[i] =
				this._items[i];
		}
		delete (this as unknown as Record<number, VirtualSourceBuffer>)[
			this._items.length
		];
		const ev = new VirtualEvent('removesourcebuffer');
		this.dispatchEvent(ev);
		return true;
	}

	[Symbol.iterator](): Iterator<VirtualSourceBuffer> {
		return this._items[Symbol.iterator]();
	}
}
installIdlEventHandler(VirtualSourceBufferList.prototype, 'addsourcebuffer');
installIdlEventHandler(VirtualSourceBufferList.prototype, 'removesourcebuffer');

const MSE_CONTAINER_MIME_RE =
	/^(video|audio)\/(mp4|webm|ogg|mpeg|aac|flac|wav|mp2t)$/i;
const MSE_VIDEO_CODECS_MP4_RE =
	/^(avc[13]\.[0-9a-f]{4,6}|h264|vp0?9(?:\.[0-9]+)*|av0?1(?:\.[0-9A-Za-z]+)*|mp4v\.[0-9A-Za-z.]+)$/i;
const MSE_AUDIO_CODECS_MP4_RE = /^(mp4a(?:\.[0-9a-f]+)*|aac|opus|flac|mp3)$/i;
const MSE_VIDEO_CODECS_WEBM_RE =
	/^(vp8(?:\.[0-9]+)*|vp0?9(?:\.[0-9]+)*|av0?1(?:\.[0-9A-Za-z]+)*)$/i;
const MSE_AUDIO_CODECS_WEBM_RE = /^(opus|vorbis)$/i;
const MSE_VIDEO_CODECS_OGG_RE = /^(theora|vp8)$/i;
const MSE_AUDIO_CODECS_OGG_RE = /^(vorbis|opus|flac)$/i;
const MSE_AUDIO_CODECS_STANDALONE_RE =
	/^(mp4a(?:\.[0-9a-f]+)*|aac|mp3|mpeg|flac|opus|pcm)$/i;
function isMseMp4AudioCodec(codec: string): boolean {
	return (
		codec === 'mp4a.40.2' ||
		codec === 'mp4a.40.5' ||
		codec === 'mp4a' ||
		codec === 'aac' ||
		codec === 'opus' ||
		codec === 'flac' ||
		codec === 'mp3' ||
		MSE_AUDIO_CODECS_MP4_RE.test(codec)
	);
}
function isMseMp4VideoCodec(codec: string): boolean {
	return (
		codec === 'avc1.42E01E' ||
		codec === 'avc1.4d401f' ||
		codec === 'avc1.64001f' ||
		codec === 'avc1.640028' ||
		codec === 'h264' ||
		codec === 'vp9' ||
		codec === 'vp09' ||
		codec === 'av1' ||
		codec === 'av01' ||
		MSE_VIDEO_CODECS_MP4_RE.test(codec)
	);
}
function isMseWebmAudioCodec(codec: string): boolean {
	return (
		codec === 'opus' ||
		codec === 'vorbis' ||
		MSE_AUDIO_CODECS_WEBM_RE.test(codec)
	);
}
function isMseWebmVideoCodec(codec: string): boolean {
	return (
		codec === 'vp8' ||
		codec === 'vp9' ||
		codec === 'vp09' ||
		codec === 'av1' ||
		codec === 'av01' ||
		MSE_VIDEO_CODECS_WEBM_RE.test(codec)
	);
}
function isMseOggAudioCodec(codec: string): boolean {
	return (
		codec === 'vorbis' ||
		codec === 'opus' ||
		codec === 'flac' ||
		MSE_AUDIO_CODECS_OGG_RE.test(codec)
	);
}
function isMseOggVideoCodec(codec: string): boolean {
	return (
		codec === 'theora' || codec === 'vp8' || MSE_VIDEO_CODECS_OGG_RE.test(codec)
	);
}
function isMseStandaloneAudioCodec(codec: string): boolean {
	return (
		codec === 'mp4a.40.2' ||
		codec === 'mp4a.40.5' ||
		codec === 'mp4a' ||
		codec === 'aac' ||
		codec === 'mp3' ||
		codec === 'mpeg' ||
		codec === 'flac' ||
		codec === 'opus' ||
		codec === 'pcm' ||
		MSE_AUDIO_CODECS_STANDALONE_RE.test(codec)
	);
}
function isMseCodecRequiredContainer(subtype: string): boolean {
	return subtype === 'mp4' || subtype === 'webm' || subtype === 'ogg';
}

let hostMseCodecsMap: Record<string, boolean> | null = null;
let hostMseFamilySupport: Map<string, boolean> | null = null;

function mseCodecFamilyKey(essence: string, codec: string): string | null {
	let s = 0;
	let e = codec.length;
	while (
		s < e &&
		(codec.charCodeAt(s) === 32 ||
			(codec.charCodeAt(s) >= 9 && codec.charCodeAt(s) <= 13))
	)
		s++;
	while (
		e > s &&
		(codec.charCodeAt(e - 1) === 32 ||
			(codec.charCodeAt(e - 1) >= 9 && codec.charCodeAt(e - 1) <= 13))
	)
		e--;
	if (s === e) return null;
	if (codec.charCodeAt(s) > 127 || codec.charCodeAt(e - 1) > 127) {
		const c = codec.trim().toLowerCase();
		if (essence === 'video/mp4') {
			if (c.startsWith('avc1') || c.startsWith('avc3') || c === 'h264') {
				return 'video/mp4:avc1';
			}
			if (c.startsWith('av01') || c.startsWith('av1')) return 'video/mp4:av01';
			if (c.startsWith('vp09') || c.startsWith('vp9')) return 'video/mp4:vp9';
		} else if (essence === 'video/webm') {
			if (c.startsWith('vp09') || c.startsWith('vp9')) return 'video/webm:vp9';
			if (c.startsWith('vp8')) return 'video/webm:vp8';
			if (c.startsWith('av01') || c.startsWith('av1')) return 'video/webm:av01';
		} else if (essence === 'audio/mp4') {
			if (c.startsWith('mp4a') || c === 'aac') return 'audio/mp4:mp4a';
		} else if (essence === 'audio/webm') {
			if (c === 'opus') return 'audio/webm:opus';
			if (c === 'vorbis') return 'audio/webm:vorbis';
		}
		return null;
	}
	const len = e - s;
	if (len < 3) return null;
	const c0 = codec.charCodeAt(s) | 32;
	const c1 = codec.charCodeAt(s + 1) | 32;
	const c2 = codec.charCodeAt(s + 2) | 32;
	if (essence === 'video/mp4') {
		if (c0 === 97 && c1 === 118) {
			if (
				len >= 4 &&
				c2 === 99 &&
				(codec.charCodeAt(s + 3) === 49 || codec.charCodeAt(s + 3) === 51)
			) {
				return 'video/mp4:avc1';
			}
			if (
				c2 === 49 ||
				(len >= 4 && c2 === 48 && codec.charCodeAt(s + 3) === 49)
			) {
				return 'video/mp4:av01';
			}
		} else if (c0 === 104 && len === 4) {
			if (c1 === 50 && c2 === 54 && codec.charCodeAt(s + 3) === 52) {
				return 'video/mp4:avc1';
			}
		} else if (c0 === 118 && c1 === 112) {
			if (
				c2 === 57 ||
				(len >= 4 && c2 === 48 && codec.charCodeAt(s + 3) === 57)
			) {
				return 'video/mp4:vp9';
			}
		}
	} else if (essence === 'video/webm') {
		if (c0 === 118 && c1 === 112) {
			if (
				c2 === 57 ||
				(len >= 4 && c2 === 48 && codec.charCodeAt(s + 3) === 57)
			) {
				return 'video/webm:vp9';
			}
			if (c2 === 56) return 'video/webm:vp8';
		} else if (c0 === 97 && c1 === 118) {
			if (
				c2 === 49 ||
				(len >= 4 && c2 === 48 && codec.charCodeAt(s + 3) === 49)
			) {
				return 'video/webm:av01';
			}
		}
	} else if (essence === 'audio/mp4') {
		if (
			len >= 4 &&
			c0 === 109 &&
			c1 === 112 &&
			c2 === 52 &&
			(codec.charCodeAt(s + 3) | 32) === 97
		) {
			return 'audio/mp4:mp4a';
		}
		if (len === 3 && c0 === 97 && c1 === 97 && c2 === 99) {
			return 'audio/mp4:mp4a';
		}
	} else if (essence === 'audio/webm') {
		if (
			len === 4 &&
			c0 === 111 &&
			c1 === 112 &&
			c2 === 117 &&
			(codec.charCodeAt(s + 3) | 32) === 115
		) {
			return 'audio/webm:opus';
		}
		if (
			len === 6 &&
			c0 === 118 &&
			c1 === 111 &&
			c2 === 114 &&
			(codec.charCodeAt(s + 3) | 32) === 98 &&
			(codec.charCodeAt(s + 4) | 32) === 105 &&
			(codec.charCodeAt(s + 5) | 32) === 115
		) {
			return 'audio/webm:vorbis';
		}
	}
	return null;
}

const WS_GLOBAL_RE = /\s+/g;

function normalizeMimeLookupKey(mime: string): string {
	switch (mime) {
		case 'video/mp4':
		case 'video/webm':
		case 'audio/mp4':
		case 'audio/webm':
		case 'audio/mpeg':
		case 'audio/ogg':
		case 'video/ogg':
			return mime;
	}
	const t = mime.trim().toLowerCase();
	let needsCollapse = false;
	for (let i = 0; i < t.length; i++) {
		const c = t.charCodeAt(i);
		if (
			c > 127 ||
			(c <= 32 && (c !== 32 || (i + 1 < t.length && t.charCodeAt(i + 1) <= 32)))
		) {
			needsCollapse = true;
			break;
		}
	}
	return needsCollapse ? t.replace(WS_GLOBAL_RE, ' ') : t;
}

function extractMseCodecs(mimeType: string): {
	essence: string;
	codecs: string[];
} | null {
	const semiIdx = mimeType.indexOf(';');
	const rawEssence = semiIdx === -1 ? mimeType : mimeType.slice(0, semiIdx);
	const essence =
		rawEssence === 'video/mp4' ||
		rawEssence === 'audio/mp4' ||
		rawEssence === 'video/webm' ||
		rawEssence === 'audio/webm' ||
		rawEssence === 'audio/mpeg'
			? rawEssence
			: rawEssence.trim().toLowerCase();
	if (semiIdx === -1) return { essence, codecs: [] };
	const codecs: string[] = [];
	let pStart = semiIdx + 1;
	while (pStart <= mimeType.length) {
		const pEnd = mimeType.indexOf(';', pStart);
		const partEnd = pEnd === -1 ? mimeType.length : pEnd;
		const eqIdx = mimeType.indexOf('=', pStart);
		if (eqIdx !== -1 && eqIdx < partEnd) {
			let ks = pStart;
			let ke = eqIdx;
			while (ks < ke && mimeType.charCodeAt(ks) <= 32) ks++;
			while (ke > ks && mimeType.charCodeAt(ke - 1) <= 32) ke--;
			const isCodecs =
				ke - ks === 6 &&
				(mimeType.charCodeAt(ks) | 32) === 99 &&
				(mimeType.charCodeAt(ks + 1) | 32) === 111 &&
				(mimeType.charCodeAt(ks + 2) | 32) === 100 &&
				(mimeType.charCodeAt(ks + 3) | 32) === 101 &&
				(mimeType.charCodeAt(ks + 4) | 32) === 99 &&
				(mimeType.charCodeAt(ks + 5) | 32) === 115;
			if (isCodecs) {
				let val = mimeType.slice(eqIdx + 1, partEnd).trim();
				if (
					(val.startsWith('"') && val.endsWith('"')) ||
					(val.startsWith("'") && val.endsWith("'"))
				) {
					val = val.slice(1, -1).trim();
				}
				if (val) {
					let cStart = 0;
					for (;;) {
						const comma = val.indexOf(',', cStart);
						const t = (
							comma === -1 ? val.slice(cStart) : val.slice(cStart, comma)
						).trim();
						if (t) codecs.push(t);
						if (comma === -1) break;
						cStart = comma + 1;
					}
				}
			}
		}
		if (pEnd === -1) break;
		pStart = pEnd + 1;
	}
	return { essence, codecs };
}

export function setHostMseCodecs(
	codecs: Record<string, boolean> | null | undefined,
): void {
	if (!codecs || typeof codecs !== 'object') {
		hostMseCodecsMap = null;
		hostMseFamilySupport = null;
		return;
	}
	const exact: Record<string, boolean> = Object.create(null);
	const families = new Map<string, boolean>();
	for (const rawMime in codecs) {
		if (!Object.prototype.hasOwnProperty.call(codecs, rawMime)) continue;
		const supported = Boolean(codecs[rawMime]);
		exact[normalizeMimeLookupKey(rawMime)] = supported;
		const parsed = extractMseCodecs(rawMime);
		if (!parsed) continue;
		for (const codec of parsed.codecs) {
			const fam = mseCodecFamilyKey(parsed.essence, codec);
			if (!fam) continue;
			// True if any probed profile in this family is supported on the host.
			families.set(fam, (families.get(fam) ?? false) || supported);
		}
	}
	hostMseCodecsMap = exact;
	hostMseFamilySupport = families;
}

function isSupportedMseMime(mimeType: string): boolean {
	if (typeof mimeType !== 'string') return false;
	const trimmed = mimeType.trim();
	if (!trimmed) return false;
	const semiIdx = trimmed.indexOf(';');
	const essence = (semiIdx === -1 ? trimmed : trimmed.slice(0, semiIdx)).trim();
	let kind: string;
	let subtype: string;
	let lowerEssence: string;
	switch (essence) {
		case 'video/mp4':
			kind = 'video';
			subtype = 'mp4';
			lowerEssence = essence;
			break;
		case 'video/webm':
			kind = 'video';
			subtype = 'webm';
			lowerEssence = essence;
			break;
		case 'audio/mp4':
			kind = 'audio';
			subtype = 'mp4';
			lowerEssence = essence;
			break;
		case 'audio/webm':
			kind = 'audio';
			subtype = 'webm';
			lowerEssence = essence;
			break;
		case 'audio/mpeg':
			kind = 'audio';
			subtype = 'mpeg';
			lowerEssence = essence;
			break;
		case 'audio/ogg':
			kind = 'audio';
			subtype = 'ogg';
			lowerEssence = essence;
			break;
		case 'video/mp2t':
			kind = 'video';
			subtype = 'mp2t';
			lowerEssence = essence;
			break;
		default: {
			const containerMatch = MSE_CONTAINER_MIME_RE.exec(essence);
			if (!containerMatch) return false;
			kind = containerMatch[1].toLowerCase();
			subtype = containerMatch[2].toLowerCase();
			lowerEssence = `${kind}/${subtype}`;
			break;
		}
	}
	const requiresCodecs = isMseCodecRequiredContainer(subtype);
	if (semiIdx === -1) {
		return !requiresCodecs;
	}

	let sawCodecs = false;
	const trackParsed = Boolean(hostMseCodecsMap && hostMseFamilySupport);
	let parsedCodecs: string[] | null = null;
	const tLen = trimmed.length;
	let pStart = semiIdx + 1;
	while (pStart < tLen) {
		const pEnd = trimmed.indexOf(';', pStart);
		const partEnd = pEnd === -1 ? tLen : pEnd;
		const part = trimmed.slice(pStart, partEnd).trim();
		if (part) {
			const eqIdx = part.indexOf('=');
			if (eqIdx === -1) return false;
			let ks = 0;
			let ke = eqIdx;
			while (ks < ke && part.charCodeAt(ks) <= 32) ks++;
			while (ke > ks && part.charCodeAt(ke - 1) <= 32) ke--;
			const isCodecs =
				ke - ks === 6 &&
				(part.charCodeAt(ks) | 32) === 99 &&
				(part.charCodeAt(ks + 1) | 32) === 111 &&
				(part.charCodeAt(ks + 2) | 32) === 100 &&
				(part.charCodeAt(ks + 3) | 32) === 101 &&
				(part.charCodeAt(ks + 4) | 32) === 99 &&
				(part.charCodeAt(ks + 5) | 32) === 115;
			if (isCodecs) {
				let val = part.slice(eqIdx + 1).trim();
				if (
					(val.startsWith('"') && val.endsWith('"')) ||
					(val.startsWith("'") && val.endsWith("'"))
				) {
					val = val.slice(1, -1).trim();
				}
				sawCodecs = true;
				if (!val) return false;
				let cStart = 0;
				for (;;) {
					const comma = val.indexOf(',', cStart);
					const codec = (
						comma === -1 ? val.slice(cStart) : val.slice(cStart, comma)
					).trim();
					if (!codec) return false;
					if (subtype === 'mp4' || subtype === 'mp2t') {
						const ok =
							kind === 'video'
								? isMseMp4VideoCodec(codec) || isMseMp4AudioCodec(codec)
								: isMseMp4AudioCodec(codec);
						if (!ok) return false;
					} else if (subtype === 'webm') {
						const ok =
							kind === 'video'
								? isMseWebmVideoCodec(codec) || isMseWebmAudioCodec(codec)
								: isMseWebmAudioCodec(codec);
						if (!ok) return false;
					} else if (subtype === 'ogg') {
						const ok =
							kind === 'video'
								? isMseOggVideoCodec(codec) || isMseOggAudioCodec(codec)
								: isMseOggAudioCodec(codec);
						if (!ok) return false;
					} else {
						if (kind !== 'audio' || !isMseStandaloneAudioCodec(codec)) {
							return false;
						}
					}
					if (trackParsed) (parsedCodecs ??= []).push(codec);
					if (comma === -1) break;
					cStart = comma + 1;
				}
			}
		}
		if (pEnd === -1) break;
		pStart = pEnd + 1;
	}
	if (requiresCodecs && !sawCodecs) return false;
	const nativeMs = (
		globalThis as {
			MediaSource?: { isTypeSupported?: (mime: string) => boolean };
		}
	).MediaSource;
	if (nativeMs && typeof nativeMs.isTypeSupported === 'function') {
		try {
			if (!nativeMs.isTypeSupported(trimmed)) return false;
		} catch {
			return false;
		}
	}
	if (hostMseCodecsMap) {
		const exactKey = normalizeMimeLookupKey(trimmed);
		if (Object.prototype.hasOwnProperty.call(hostMseCodecsMap, exactKey)) {
			if (!hostMseCodecsMap[exactKey]) return false;
		} else if (hostMseFamilySupport && parsedCodecs) {
			for (let i = 0; i < parsedCodecs.length; i++) {
				const fam = mseCodecFamilyKey(lowerEssence, parsedCodecs[i]);
				if (fam && hostMseFamilySupport.get(fam) === false) {
					return false;
				}
			}
		}
	}
	return true;
}

export class VirtualMediaSource extends VirtualEventTarget {
	// VirtualMediaSource does not implement MediaSourceHandle or cross-worker
	// srcObject handle forwarding; advertising true causes MSE-in-Workers players
	// (e.g. Twitch Amazon IVS) to pick the unsupported mse-worker sink.
	static readonly canConstructInDedicatedWorker = false;

	static isTypeSupported(mimeType: string): boolean {
		return isSupportedMseMime(mimeType);
	}

	readonly _msId: number;
	readonly sourceBuffers = new VirtualSourceBufferList();
	readonly activeSourceBuffers = new VirtualSourceBufferList();

	declare onsourceopen: ((ev: VirtualEvent) => void) | null;
	declare onsourceended: ((ev: VirtualEvent) => void) | null;
	declare onsourceclose: ((ev: VirtualEvent) => void) | null;

	private _readyState: 'closed' | 'open' | 'ended' = 'closed';
	private _duration = Number.NaN;
	private _bridge: WorkerMediaBridge | null = null;
	private _bridgeUnsub: (() => void) | null = null;
	private _endedFired = false;

	constructor(bridge?: WorkerMediaBridge) {
		super();
		this._msId = nextMediaSourceId++;
		if (bridge) {
			this._bridge = bridge;
			this._bridgeUnsub = bridge.onMediaEvent((ev) => {
				if (ev.kind !== 'ms' || Number(ev.msId) !== this._msId) return;
				if (
					ev.readyState === 'closed' ||
					ev.readyState === 'open' ||
					ev.readyState === 'ended'
				) {
					this._readyState = ev.readyState;
				}
				const evType = String(ev.type ?? '');
				if (evType === 'sourceopen') {
					this._endedFired = false;
					const e = new VirtualEvent('sourceopen');
					this.dispatchEvent(e);
				} else if (evType === 'sourceended') {
					if (this._endedFired) return;
					this._endedFired = true;
					const e = new VirtualEvent('sourceended');
					this.dispatchEvent(e);
				} else if (evType === 'sourceclose') {
					const e = new VirtualEvent('sourceclose');
					this.dispatchEvent(e);
				}
			});
			bridge.sendMediaCommand({ type: 'ms_create', msId: this._msId });
		}
	}

	get readyState(): 'closed' | 'open' | 'ended' {
		return this._readyState;
	}

	get duration(): number {
		return this._duration;
	}

	set duration(value: number) {
		const num = Number(value);
		if (Number.isNaN(num) || num < 0) {
			throw new TypeError('Duration must be a non-negative number.');
		}
		this._duration = num;
		if (this._bridge) {
			this._bridge.sendMediaCommand({
				type: 'ms_duration',
				msId: this._msId,
				duration: num,
			});
		}
	}

	addSourceBuffer(mimeType: string): VirtualSourceBuffer {
		const raw = String(mimeType);
		if (!raw || !VirtualMediaSource.isTypeSupported(raw)) {
			throw new VirtualDOMException(
				`The type provided ('${raw}') is unsupported.`,
				'NotSupportedError',
			);
		}
		if (this._readyState === 'closed') {
			this._readyState = 'open';
		}
		const sb = new VirtualSourceBuffer(
			raw,
			this._bridge ?? undefined,
			this._msId,
		);
		this.sourceBuffers._add(sb);
		this.activeSourceBuffers._add(sb);
		if (this._bridge) {
			this._bridge.sendMediaCommand({
				type: 'ms_add_sb',
				msId: this._msId,
				sbId: sb._sbId,
				mimeType,
			});
		}
		return sb;
	}

	removeSourceBuffer(sourceBuffer: VirtualSourceBuffer): void {
		const removed = this.sourceBuffers._remove(sourceBuffer);
		this.activeSourceBuffers._remove(sourceBuffer);
		if (!removed) {
			throw new VirtualDOMException(
				'The SourceBuffer provided is not in sourceBuffers.',
				'NotFoundError',
			);
		}
		if (this._bridge) {
			this._bridge.sendMediaCommand({
				type: 'ms_remove_sb',
				msId: this._msId,
				sbId: sourceBuffer._sbId,
			});
		}
		sourceBuffer._disposeBridge();
	}

	endOfStream(error?: 'network' | 'decode'): void {
		this._readyState = 'ended';
		if (this._bridge) {
			this._bridge.sendMediaCommand({
				type: 'ms_end',
				msId: this._msId,
				error,
			});
		}
		if (!this._endedFired) {
			this._endedFired = true;
			const ev = new VirtualEvent('sourceended');
			this.dispatchEvent(ev);
		}
	}

	setLiveSeekableRange(start: number, end: number): void {
		if (
			!Number.isFinite(start) ||
			Number.isNaN(end) ||
			start < 0 ||
			start > end
		) {
			throw new TypeError('Invalid live seekable range.');
		}
	}

	clearLiveSeekableRange(): void {
		// No-op in virtual MediaSource.
	}

	/** @internal */
	_disposeBridge(): void {
		this._bridgeUnsub?.();
		this._bridgeUnsub = null;
		for (const sb of this.sourceBuffers) {
			sb._disposeBridge();
		}
		const urls = mediaSourceUrlReverse.get(this);
		if (urls) {
			for (const u of urls) {
				mediaSourceUrlMap.delete(u);
			}
			urls.clear();
		}
	}
}

// ---------------------------------------------------------------------------
// Media element & Canvas 2D host bridge hooks (installed lazily)
// ---------------------------------------------------------------------------

interface SyncedMediaState {
	currentTime: number;
	duration: number;
	paused: boolean;
	ended: boolean;
	readyState: number;
	networkState: number;
	videoWidth: number;
	videoHeight: number;
	muted: boolean;
	volume: number;
	playbackRate: number;
	buffered: Array<[number, number]>;
	played: Array<[number, number]>;
	seekable: Array<[number, number]>;
	error: { code: number; message: string } | null;
	suppressPlay: boolean;
	suppressPause: boolean;
	suppressVolumeChange: boolean;
}

interface MediaBridgeSession {
	bridge: WorkerMediaBridge;
	elementsByNodeId: Map<number, VirtualHTMLMediaElement>;
	disposed: boolean;
}

const mediaBridgeByDoc = new WeakMap<object, MediaBridgeSession>();
const mediaBridgeByEl = new WeakMap<object, MediaBridgeSession>();
const syncedMediaStateByEl = new WeakMap<object, SyncedMediaState>();
const mediaSrcObjectByEl = new WeakMap<VirtualHTMLMediaElement, unknown>();
const mediaSrcMediaSourceByEl = new WeakMap<
	VirtualHTMLMediaElement,
	VirtualMediaSource
>();

let mediaProtoHooksInstalled = false;

/**
 * Re-emits host media state after a media element is recreated on the host
 * following a cross-batch detach and reconnect.
 */
export function reemitMediaHostState(el: unknown): void {
	if (!(el instanceof VirtualHTMLMediaElement)) return;
	const session = getMediaSessionForEl(el);
	if (!session || el.nodeId <= 0) return;
	const state = syncedMediaStateByEl.get(el);
	const srcObj = mediaSrcObjectByEl.get(el);
	if (srcObj instanceof VirtualMediaSource) {
		session.bridge.sendMediaCommand({
			type: 'media_attach_ms',
			nodeId: el.nodeId,
			msId: srcObj._msId,
		});
	} else {
		const attrSrc = el.getAttribute('src');
		if (attrSrc !== null && attrSrc !== '') {
			const ms =
				resolveMediaSourceByUrl(attrSrc) ?? mediaSrcMediaSourceByEl.get(el);
			if (ms) {
				session.bridge.sendMediaCommand({
					type: 'media_attach_ms',
					nodeId: el.nodeId,
					msId: ms._msId,
				});
			} else {
				session.bridge.sendMediaCommand({
					type: 'media_set_prop',
					nodeId: el.nodeId,
					prop: 'src',
					value: el.src || attrSrc,
				});
			}
		}
	}
	session.bridge.sendMediaCommand({
		type: 'media_set_prop',
		nodeId: el.nodeId,
		prop: 'muted',
		value: state ? state.muted : el.muted,
	});
	session.bridge.sendMediaCommand({
		type: 'media_set_prop',
		nodeId: el.nodeId,
		prop: 'volume',
		value: state ? state.volume : el.volume,
	});
	session.bridge.sendMediaCommand({
		type: 'media_set_prop',
		nodeId: el.nodeId,
		prop: 'playbackRate',
		value: state ? state.playbackRate : el.playbackRate,
	});
	session.bridge.sendMediaCommand({
		type: 'media_set_prop',
		nodeId: el.nodeId,
		prop: 'loop',
		value: el.loop,
	});
	session.bridge.sendMediaCommand({
		type: 'media_set_prop',
		nodeId: el.nodeId,
		prop: 'autoplay',
		value: el.autoplay,
	});
	const currentTime = state ? state.currentTime : el.currentTime;
	if (Number.isFinite(currentTime) && currentTime > 0) {
		session.bridge.sendMediaCommand({
			type: 'media_seek',
			nodeId: el.nodeId,
			currentTime,
		});
	}
	const paused = state ? state.paused : el.paused;
	const ended = state ? state.ended : el.ended;
	if (!paused && !ended) {
		session.bridge.sendMediaCommand({
			type: 'media_play',
			nodeId: el.nodeId,
		});
	}
}

function ensureSyncedMediaState(el: VirtualHTMLMediaElement): SyncedMediaState {
	let state = syncedMediaStateByEl.get(el);
	if (!state) {
		state = {
			currentTime: 0,
			duration: Number.NaN,
			paused: true,
			ended: false,
			readyState: 0,
			networkState: 0,
			videoWidth: 0,
			videoHeight: 0,
			muted: el.hasAttribute('muted'),
			volume: 1,
			playbackRate: 1,
			buffered: [],
			played: [],
			seekable: [],
			error: null,
			suppressPlay: false,
			suppressPause: false,
			suppressVolumeChange: false,
		};
		syncedMediaStateByEl.set(el, state);
	}
	return state;
}

function getMediaSessionForEl(
	el: VirtualHTMLMediaElement,
): MediaBridgeSession | undefined {
	let session = mediaBridgeByEl.get(el);
	if (!session && el.ownerDocument) {
		session = mediaBridgeByDoc.get(el.ownerDocument);
	}
	if (!session || session.disposed) return undefined;
	if (el.nodeId > 0) {
		session.elementsByNodeId.set(el.nodeId, el);
	}
	return session;
}

function ensureMediaProtoHooksInstalled(): void {
	if (mediaProtoHooksInstalled) return;
	mediaProtoHooksInstalled = true;

	const proto = VirtualHTMLMediaElement.prototype;
	const videoProto = VirtualHTMLVideoElement.prototype;

	const srcDesc = Object.getOwnPropertyDescriptor(proto, 'src')!;
	const ctDesc = Object.getOwnPropertyDescriptor(proto, 'currentTime')!;
	const durDesc = Object.getOwnPropertyDescriptor(proto, 'duration')!;
	const pausedDesc = Object.getOwnPropertyDescriptor(proto, 'paused')!;
	const endedDesc = Object.getOwnPropertyDescriptor(proto, 'ended')!;
	const mutedDesc = Object.getOwnPropertyDescriptor(proto, 'muted')!;
	const volDesc = Object.getOwnPropertyDescriptor(proto, 'volume')!;
	const rateDesc = Object.getOwnPropertyDescriptor(proto, 'playbackRate')!;
	const readyDesc = Object.getOwnPropertyDescriptor(proto, 'readyState')!;
	const netDesc = Object.getOwnPropertyDescriptor(proto, 'networkState')!;
	const errDesc = Object.getOwnPropertyDescriptor(proto, 'error')!;
	const loopDesc = Object.getOwnPropertyDescriptor(proto, 'loop')!;
	const ctrlDesc = Object.getOwnPropertyDescriptor(proto, 'controls')!;
	const autoDesc = Object.getOwnPropertyDescriptor(proto, 'autoplay')!;
	const vwDesc = Object.getOwnPropertyDescriptor(videoProto, 'videoWidth')!;
	const vhDesc = Object.getOwnPropertyDescriptor(videoProto, 'videoHeight')!;

	const origPlay = proto.play;
	const origPause = proto.pause;
	const origLoad = proto.load;
	const origSetAttr = VirtualElement.prototype.setAttribute;
	const origRemoveAttr = VirtualElement.prototype.removeAttribute;

	let insideSrcSetter = false;

	const dispatchSrcUpdate = (
		el: VirtualHTMLMediaElement,
		rawValue: string,
	): void => {
		const ms = resolveMediaSourceByUrl(rawValue);
		if (ms) {
			mediaSrcMediaSourceByEl.set(el, ms);
		} else {
			mediaSrcMediaSourceByEl.delete(el);
		}
		const session = getMediaSessionForEl(el);
		if (!session || el.nodeId <= 0) return;
		const state = syncedMediaStateByEl.get(el);
		if (state) {
			state.currentTime = 0;
			state.duration = Number.NaN;
			state.ended = false;
			state.readyState = 0;
			state.buffered = [];
			state.played = [];
			state.seekable = [];
			state.videoWidth = 0;
			state.videoHeight = 0;
			state.error = null;
		}
		if (ms) {
			session.bridge.sendMediaCommand({
				type: 'media_attach_ms',
				nodeId: el.nodeId,
				msId: ms._msId,
			});
		} else {
			const resolved = rawValue === '' ? '' : srcDesc.get!.call(el) || rawValue;
			session.bridge.sendMediaCommand({
				type: 'media_set_prop',
				nodeId: el.nodeId,
				prop: 'src',
				value: resolved,
			});
		}
	};

	Object.defineProperty(proto, 'srcObject', {
		configurable: true,
		enumerable: true,
		get(this: VirtualHTMLMediaElement): unknown {
			return mediaSrcObjectByEl.get(this) ?? null;
		},
		set(this: VirtualHTMLMediaElement, value: unknown): void {
			mediaSrcObjectByEl.set(this, value ?? null);
			if (value instanceof VirtualMediaSource) {
				mediaSrcMediaSourceByEl.set(this, value);
			} else {
				mediaSrcMediaSourceByEl.delete(this);
			}
			const session = getMediaSessionForEl(this);
			if (!session || this.nodeId <= 0) return;
			const state = syncedMediaStateByEl.get(this);
			if (state) {
				state.currentTime = 0;
				state.duration = Number.NaN;
				state.ended = false;
				state.readyState = 0;
				state.buffered = [];
				state.played = [];
				state.seekable = [];
				state.videoWidth = 0;
				state.videoHeight = 0;
				state.error = null;
			}
			if (value instanceof VirtualMediaSource) {
				session.bridge.sendMediaCommand({
					type: 'media_attach_ms',
					nodeId: this.nodeId,
					msId: value._msId,
				});
			} else if (value === null || value === undefined) {
				session.bridge.sendMediaCommand({
					type: 'media_set_prop',
					nodeId: this.nodeId,
					prop: 'src',
					value: '',
				});
			}
		},
	});

	Object.defineProperty(proto, 'src', {
		configurable: true,
		enumerable: srcDesc.enumerable ?? false,
		get: srcDesc.get,
		set(this: VirtualHTMLMediaElement, value: string): void {
			const str = String(value);
			insideSrcSetter = true;
			try {
				srcDesc.set!.call(this, str);
			} finally {
				insideSrcSetter = false;
			}
			dispatchSrcUpdate(this, str);
		},
	});

	proto.setAttribute = function setAttribute(
		this: VirtualHTMLMediaElement,
		name: string,
		value: string,
	): void {
		const rawName = String(name);
		const rawVal = String(value);
		origSetAttr.call(this, rawName, rawVal);
		if (
			!insideSrcSetter &&
			rawName.length === 3 &&
			(rawName === 'src' ||
				((rawName.charCodeAt(0) | 32) === 115 &&
					(rawName.charCodeAt(1) | 32) === 114 &&
					(rawName.charCodeAt(2) | 32) === 99))
		) {
			dispatchSrcUpdate(this, rawVal);
		}
	};

	proto.removeAttribute = function removeAttribute(
		this: VirtualHTMLMediaElement,
		name: string,
	): void {
		const rawName = String(name);
		origRemoveAttr.call(this, rawName);
		if (
			!insideSrcSetter &&
			rawName.length === 3 &&
			(rawName === 'src' ||
				((rawName.charCodeAt(0) | 32) === 115 &&
					(rawName.charCodeAt(1) | 32) === 114 &&
					(rawName.charCodeAt(2) | 32) === 99))
		) {
			dispatchSrcUpdate(this, '');
		}
	};

	proto.play = function play(this: VirtualHTMLMediaElement): Promise<void> {
		const session = getMediaSessionForEl(this);
		if (session && this.nodeId > 0) {
			const state = ensureSyncedMediaState(this);
			if (state.paused) {
				state.suppressPlay = true;
			}
			state.paused = false;
			state.ended = false;
			session.bridge.sendMediaCommand({
				type: 'media_play',
				nodeId: this.nodeId,
			});
		}
		return origPlay.call(this);
	};

	proto.pause = function pause(this: VirtualHTMLMediaElement): void {
		const session = getMediaSessionForEl(this);
		if (session && this.nodeId > 0) {
			const state = ensureSyncedMediaState(this);
			if (!state.paused) {
				state.suppressPause = true;
			}
			state.paused = true;
			session.bridge.sendMediaCommand({
				type: 'media_pause',
				nodeId: this.nodeId,
			});
		}
		origPause.call(this);
	};

	proto.load = function load(this: VirtualHTMLMediaElement): void {
		const session = getMediaSessionForEl(this);
		if (session && this.nodeId > 0) {
			const state = ensureSyncedMediaState(this);
			state.paused = true;
			state.ended = false;
			state.currentTime = 0;
			state.duration = Number.NaN;
			state.readyState = 0;
			state.buffered = [];
			state.played = [];
			state.seekable = [];
			state.videoWidth = 0;
			state.videoHeight = 0;
			state.error = null;
			session.bridge.sendMediaCommand({
				type: 'media_load',
				nodeId: this.nodeId,
			});
		}
		origLoad.call(this);
	};

	Object.defineProperty(proto, 'currentTime', {
		configurable: true,
		enumerable: ctDesc.enumerable ?? false,
		get(this: VirtualHTMLMediaElement): number {
			const state = syncedMediaStateByEl.get(this);
			return state ? state.currentTime : ctDesc.get!.call(this);
		},
		set(this: VirtualHTMLMediaElement, value: number): void {
			ctDesc.set!.call(this, value);
			const n = Number(value);
			const session = getMediaSessionForEl(this);
			if (session && this.nodeId > 0 && Number.isFinite(n)) {
				const t = Math.max(0, n);
				ensureSyncedMediaState(this).currentTime = t;
				session.bridge.sendMediaCommand({
					type: 'media_seek',
					nodeId: this.nodeId,
					currentTime: t,
				});
			}
		},
	});

	Object.defineProperty(proto, 'volume', {
		configurable: true,
		enumerable: volDesc.enumerable ?? false,
		get(this: VirtualHTMLMediaElement): number {
			const state = syncedMediaStateByEl.get(this);
			return state ? state.volume : volDesc.get!.call(this);
		},
		set(this: VirtualHTMLMediaElement, value: number): void {
			const prev =
				syncedMediaStateByEl.get(this)?.volume ?? volDesc.get!.call(this);
			volDesc.set!.call(this, value);
			const n = Number(value);
			const session = getMediaSessionForEl(this);
			if (session && this.nodeId > 0) {
				const state = ensureSyncedMediaState(this);
				state.volume = n;
				if (prev !== n) state.suppressVolumeChange = true;
				session.bridge.sendMediaCommand({
					type: 'media_set_prop',
					nodeId: this.nodeId,
					prop: 'volume',
					value: n,
				});
			}
		},
	});

	Object.defineProperty(proto, 'muted', {
		configurable: true,
		enumerable: mutedDesc.enumerable ?? false,
		get(this: VirtualHTMLMediaElement): boolean {
			const state = syncedMediaStateByEl.get(this);
			return state ? state.muted : mutedDesc.get!.call(this);
		},
		set(this: VirtualHTMLMediaElement, value: boolean): void {
			const prev =
				syncedMediaStateByEl.get(this)?.muted ?? mutedDesc.get!.call(this);
			mutedDesc.set!.call(this, value);
			const next = Boolean(value);
			const session = getMediaSessionForEl(this);
			if (session && this.nodeId > 0) {
				const state = ensureSyncedMediaState(this);
				state.muted = next;
				if (prev !== next) state.suppressVolumeChange = true;
				session.bridge.sendMediaCommand({
					type: 'media_set_prop',
					nodeId: this.nodeId,
					prop: 'muted',
					value: next,
				});
			}
		},
	});

	Object.defineProperty(proto, 'playbackRate', {
		configurable: true,
		enumerable: rateDesc.enumerable ?? false,
		get(this: VirtualHTMLMediaElement): number {
			const state = syncedMediaStateByEl.get(this);
			return state ? state.playbackRate : rateDesc.get!.call(this);
		},
		set(this: VirtualHTMLMediaElement, value: number): void {
			rateDesc.set!.call(this, value);
			const n = Number(value);
			const session = getMediaSessionForEl(this);
			if (session && this.nodeId > 0 && Number.isFinite(n)) {
				ensureSyncedMediaState(this).playbackRate = n;
				session.bridge.sendMediaCommand({
					type: 'media_set_prop',
					nodeId: this.nodeId,
					prop: 'playbackRate',
					value: n,
				});
			}
		},
	});

	for (const [prop, desc] of [
		['loop', loopDesc],
		['controls', ctrlDesc],
		['autoplay', autoDesc],
	] as const) {
		Object.defineProperty(proto, prop, {
			configurable: true,
			enumerable: desc.enumerable ?? false,
			get: desc.get,
			set(this: VirtualHTMLMediaElement, value: boolean): void {
				desc.set!.call(this, value);
				const session = getMediaSessionForEl(this);
				if (session && this.nodeId > 0) {
					session.bridge.sendMediaCommand({
						type: 'media_set_prop',
						nodeId: this.nodeId,
						prop,
						value: Boolean(value),
					});
				}
			},
		});
	}

	Object.defineProperty(proto, 'duration', {
		configurable: true,
		enumerable: durDesc.enumerable ?? false,
		get(this: VirtualHTMLMediaElement): number {
			const state = syncedMediaStateByEl.get(this);
			return state ? state.duration : durDesc.get!.call(this);
		},
	});
	Object.defineProperty(proto, 'paused', {
		configurable: true,
		enumerable: pausedDesc.enumerable ?? false,
		get(this: VirtualHTMLMediaElement): boolean {
			const state = syncedMediaStateByEl.get(this);
			return state ? state.paused : pausedDesc.get!.call(this);
		},
	});
	Object.defineProperty(proto, 'ended', {
		configurable: true,
		enumerable: endedDesc.enumerable ?? false,
		get(this: VirtualHTMLMediaElement): boolean {
			const state = syncedMediaStateByEl.get(this);
			return state ? state.ended : endedDesc.get!.call(this);
		},
	});
	Object.defineProperty(proto, 'readyState', {
		configurable: true,
		enumerable: readyDesc.enumerable ?? false,
		get(this: VirtualHTMLMediaElement): number {
			const state = syncedMediaStateByEl.get(this);
			return state ? state.readyState : readyDesc.get!.call(this);
		},
	});
	Object.defineProperty(proto, 'networkState', {
		configurable: true,
		enumerable: netDesc.enumerable ?? false,
		get(this: VirtualHTMLMediaElement): number {
			const state = syncedMediaStateByEl.get(this);
			return state ? state.networkState : netDesc.get!.call(this);
		},
	});
	Object.defineProperty(proto, 'buffered', {
		configurable: true,
		enumerable: false,
		get(this: VirtualHTMLMediaElement): VirtualTimeRanges {
			const state = syncedMediaStateByEl.get(this);
			return createTimeRanges(state ? state.buffered : []);
		},
	});
	Object.defineProperty(proto, 'played', {
		configurable: true,
		enumerable: false,
		get(this: VirtualHTMLMediaElement): VirtualTimeRanges {
			const state = syncedMediaStateByEl.get(this);
			return createTimeRanges(state ? state.played : []);
		},
	});
	Object.defineProperty(proto, 'seekable', {
		configurable: true,
		enumerable: false,
		get(this: VirtualHTMLMediaElement): VirtualTimeRanges {
			const state = syncedMediaStateByEl.get(this);
			return createTimeRanges(state ? state.seekable : []);
		},
	});
	Object.defineProperty(proto, 'error', {
		configurable: true,
		enumerable: errDesc.enumerable ?? false,
		get(
			this: VirtualHTMLMediaElement,
		): { code: number; message: string } | null {
			const state = syncedMediaStateByEl.get(this);
			return state ? state.error : errDesc.get!.call(this);
		},
	});

	Object.defineProperty(videoProto, 'videoWidth', {
		configurable: true,
		enumerable: vwDesc.enumerable ?? false,
		get(this: VirtualHTMLVideoElement): number {
			const state = syncedMediaStateByEl.get(this);
			return state ? state.videoWidth : vwDesc.get!.call(this);
		},
	});
	Object.defineProperty(videoProto, 'videoHeight', {
		configurable: true,
		enumerable: vhDesc.enumerable ?? false,
		get(this: VirtualHTMLVideoElement): number {
			const state = syncedMediaStateByEl.get(this);
			return state ? state.videoHeight : vhDesc.get!.call(this);
		},
	});
}

const MAX_CANVAS_FRAME_PIXELS = 4096 * 4096;
let warnedWorkerNativeOffscreenError = false;
const canvasBridgeMap = new WeakMap<object, CanvasBridgeEntry>();
const canvasFlushPending = new WeakSet<object>();
const canvasFlushBuffers = new WeakMap<object, Uint8Array>();
let canvasProtoHooksInstalled = false;

function scheduleCanvasFrameFlush(
	canvas: VirtualCanvasPixelSource,
	bridge: WorkerMediaBridge,
	isDisposed: () => boolean,
): void {
	if (typeof bridge.sendCanvasFrame !== 'function') return;
	const hostEl = canvasHostElementMap.get(canvas) as
		{ nodeId?: unknown } | undefined;
	const rawNodeId =
		typeof hostEl?.nodeId === 'number' && hostEl.nodeId > 0
			? hostEl.nodeId
			: (canvas as unknown as { nodeId?: unknown }).nodeId;
	if (
		typeof rawNodeId !== 'number' ||
		!Number.isFinite(rawNodeId) ||
		rawNodeId <= 0
	) {
		return;
	}
	const w = canvas.width | 0;
	const h = canvas.height | 0;
	if (w <= 0 || h <= 0 || w * h > MAX_CANVAS_FRAME_PIXELS) return;
	if (canvasFlushPending.has(canvas)) return;
	canvasFlushPending.add(canvas);
	queueMicrotask(() => {
		canvasFlushPending.delete(canvas);
		if (isDisposed() || typeof bridge.sendCanvasFrame !== 'function') return;
		const currentHostEl = canvasHostElementMap.get(canvas) as
			{ nodeId?: unknown } | undefined;
		const nId =
			typeof currentHostEl?.nodeId === 'number' && currentHostEl.nodeId > 0
				? currentHostEl.nodeId
				: (canvas as unknown as { nodeId?: unknown }).nodeId;
		if (typeof nId !== 'number' || !Number.isFinite(nId) || nId <= 0) return;
		const cw = canvas.width | 0;
		const ch = canvas.height | 0;
		if (cw <= 0 || ch <= 0 || cw * ch > MAX_CANVAS_FRAME_PIXELS) return;
		const expectedBytes = cw * ch * 4;
		const pixels = canvas.getPixelBuffer();
		if (!pixels || pixels.byteLength < expectedBytes) return;
		let copy = canvasFlushBuffers.get(canvas);
		if (!copy || copy.byteLength !== expectedBytes) {
			copy = new Uint8Array(expectedBytes);
			canvasFlushBuffers.set(canvas, copy);
		}
		copy.set(
			pixels.byteLength === expectedBytes
				? pixels
				: pixels.subarray(0, expectedBytes),
		);
		bridge.sendCanvasFrame(nId, cw, ch, copy);
		if (copy.byteLength === 0) {
			canvasFlushBuffers.delete(canvas);
		}
	});
}

function ensureCanvasProtoHooksInstalled(): void {
	if (canvasProtoHooksInstalled) return;
	canvasProtoHooksInstalled = true;
	const ctxProto = VirtualCanvasRenderingContext2D.prototype;
	const drawMethods = [
		'clearRect',
		'fillRect',
		'strokeRect',
		'fill',
		'stroke',
		'fillText',
		'strokeText',
		'putImageData',
		'drawImage',
	] as const;
	for (const method of drawMethods) {
		const orig = ctxProto[method] as (...args: unknown[]) => unknown;
		if (method === 'drawImage') {
			(ctxProto as unknown as Record<string, unknown>)[method] =
				function wrappedDrawImage(
					this: VirtualCanvasRenderingContext2D,
					...args: unknown[]
				): unknown {
					const source = args[0];
					let drawArgs = args;
					if (
						source &&
						typeof source === 'object' &&
						typeof (source as { getPixelBuffer?: unknown }).getPixelBuffer !==
							'function'
					) {
						const hostBmp = source as {
							width?: unknown;
							height?: unknown;
							_rgba?: unknown;
						};
						if (
							hostBmp._rgba instanceof Uint8Array &&
							typeof hostBmp.width === 'number' &&
							typeof hostBmp.height === 'number' &&
							hostBmp.width > 0 &&
							hostBmp.height > 0 &&
							hostBmp._rgba.byteLength >= hostBmp.width * hostBmp.height * 4
						) {
							const rgba = hostBmp._rgba;
							const bw = Math.trunc(hostBmp.width);
							const bh = Math.trunc(hostBmp.height);
							const clamped = new Uint8ClampedArray(
								rgba.buffer,
								rgba.byteOffset,
								bw * bh * 4,
							);
							drawArgs = args.slice();
							drawArgs[0] = {
								width: bw,
								height: bh,
								getPixelBuffer: () => clamped,
							};
						} else if (
							source instanceof VirtualHTMLImageElement ||
							source instanceof WorkerHTMLCanvasElement ||
							source instanceof WorkerOffscreenCanvas ||
							'naturalWidth' in source ||
							'width' in source
						) {
							return undefined;
						}
					}
					const res = orig.apply(this, drawArgs);
					const canvas = canvasHostToBackingMap.get(this.canvas) ?? this.canvas;
					const entry = canvasBridgeMap.get(canvas);
					if (entry && !entry.isDisposed()) {
						scheduleCanvasFrameFlush(canvas, entry.bridge, entry.isDisposed);
					}
					return res;
				};
			continue;
		}
		(ctxProto as unknown as Record<string, unknown>)[method] = function wrapped(
			this: VirtualCanvasRenderingContext2D,
			...args: unknown[]
		): unknown {
			const res = orig.apply(this, args);
			const canvas = canvasHostToBackingMap.get(this.canvas) ?? this.canvas;
			const entry = canvasBridgeMap.get(canvas);
			if (entry && !entry.isDisposed()) {
				scheduleCanvasFrameFlush(canvas, entry.bridge, entry.isDisposed);
			}
			return res;
		};
	}
}

// ---------------------------------------------------------------------------
// EventSource
// ---------------------------------------------------------------------------

export interface VirtualEventSourceInit {
	withCredentials?: boolean;
}

export class VirtualEventSource extends VirtualEventTarget {
	static readonly CONNECTING = 0;
	static readonly OPEN = 1;
	static readonly CLOSED = 2;

	readonly CONNECTING = 0;
	readonly OPEN = 1;
	readonly CLOSED = 2;

	readonly url: string;
	readonly withCredentials: boolean;

	declare onopen: ((ev: VirtualEvent) => void) | null;
	declare onmessage: ((ev: VirtualMessageEvent) => void) | null;
	declare onerror: ((ev: VirtualEvent) => void) | null;

	private _readyState: 0 | 1 | 2 = 0;
	private _abortController: AbortController | null = null;
	private _lastEventId = '';
	private _retryMs = 3000;
	private _origin: string;
	private _fetchFn: typeof fetch | undefined;
	private _onCloseCallback?: (instance: VirtualEventSource) => void;
	private _closeNotified = false;

	constructor(
		url: string | URL,
		init: VirtualEventSourceInit | null = {},
		baseUrl = 'about:blank',
		origin = 'null',
		fetchFn?: typeof fetch,
		onCloseCallback?: (instance: VirtualEventSource) => void,
	) {
		super();
		const rawUrl = String(url);
		let resolved: string;
		try {
			resolved = new URL(rawUrl, baseUrl).href;
		} catch {
			resolved = rawUrl;
		}
		this.url = resolved;
		this.withCredentials = Boolean((init ?? {}).withCredentials);
		this._origin = origin;
		this._fetchFn = fetchFn;
		this._onCloseCallback = onCloseCallback;

		void this._connect();
	}

	get readyState(): 0 | 1 | 2 {
		return this._readyState;
	}

	private _notifyCloseOnce(): void {
		if (this._closeNotified) return;
		this._closeNotified = true;
		this._onCloseCallback?.(this);
	}

	close(): void {
		if (this._readyState === 2) return;
		this._readyState = 2;
		if (this._abortController) {
			const ac = this._abortController;
			this._abortController = null;
			try {
				ac.abort();
			} catch {
				// Ignore abort errors during EventSource close.
			}
		}
		this._notifyCloseOnce();
	}

	private _isClosed(): boolean {
		return this._readyState === 2;
	}

	private _fireError(): void {
		const ev = new VirtualEvent('error');
		this.dispatchEvent(ev);
	}

	private _fireOpen(): void {
		const ev = new VirtualEvent('open');
		this.dispatchEvent(ev);
	}

	private _dispatchSseEvent(eventType: string, data: string): void {
		const ev = new VirtualMessageEvent(eventType, {
			data,
			origin: this._origin,
			lastEventId: this._lastEventId,
		});
		this.dispatchEvent(ev);
	}

	private async _connect(): Promise<void> {
		const doFetch = this._fetchFn ?? globalThis.fetch;
		if (typeof doFetch !== 'function') {
			this._readyState = 2;
			this._fireError();
			return;
		}

		const ac = new AbortController();
		this._abortController = ac;

		try {
			const headers: Record<string, string> = {
				Accept: 'text/event-stream',
				'Cache-Control': 'no-cache',
			};
			if (this._lastEventId) {
				headers['Last-Event-ID'] = this._lastEventId;
			}
			const response = await doFetch(this.url, {
				method: 'GET',
				headers,
				credentials: this.withCredentials ? 'include' : 'same-origin',
				signal: ac.signal,
			});

			if (this._readyState === 2) {
				await response.body?.cancel().catch(() => {});
				return;
			}
			if (!response.ok || !response.body) {
				await response.body?.cancel().catch(() => {});
				this._readyState = 2;
				this._fireError();
				return;
			}

			this._readyState = 1;
			this._fireOpen();

			const reader = response.body.getReader();
			let streamDone = false;
			const decoder = new TextDecoder('utf-8');
			let buffer = '';
			let eventType = 'message';
			let dataLines: string[] = [];

			const flushEvent = (): void => {
				if (dataLines.length === 0) {
					eventType = 'message';
					return;
				}
				let payload = dataLines[0];
				for (let i = 1; i < dataLines.length; i++)
					payload += `\n${dataLines[i]}`;
				const type = eventType || 'message';
				eventType = 'message';
				dataLines = [];
				this._dispatchSseEvent(type, payload);
			};

			try {
				while (this._readyState === 1) {
					const { done, value } = await reader.read();
					if (done) {
						streamDone = true;
						break;
					}
					buffer += decoder.decode(value, { stream: true });
					if (buffer.indexOf('\r') === -1) {
						let lineStart = 0;
						for (;;) {
							const nl = buffer.indexOf('\n', lineStart);
							if (nl === -1) {
								if (lineStart > 0) buffer = buffer.slice(lineStart);
								break;
							}
							if (nl === lineStart) {
								flushEvent();
								lineStart = nl + 1;
								continue;
							}
							if (buffer.charCodeAt(lineStart) === 58) {
								lineStart = nl + 1;
								continue;
							}
							const colonIdx = buffer.indexOf(':', lineStart);
							const fieldEnd =
								colonIdx === -1 || colonIdx >= nl ? nl : colonIdx;
							const valStart =
								fieldEnd === nl
									? nl
									: fieldEnd + 1 < nl && buffer.charCodeAt(fieldEnd + 1) === 32
										? fieldEnd + 2
										: fieldEnd + 1;
							const fieldLen = fieldEnd - lineStart;
							const c0 = buffer.charCodeAt(lineStart);
							if (
								fieldLen === 4 &&
								c0 === 100 &&
								buffer.charCodeAt(lineStart + 1) === 97 &&
								buffer.charCodeAt(lineStart + 2) === 116 &&
								buffer.charCodeAt(lineStart + 3) === 97
							) {
								dataLines.push(buffer.slice(valStart, nl));
							} else if (
								fieldLen === 5 &&
								c0 === 101 &&
								buffer.charCodeAt(lineStart + 1) === 118 &&
								buffer.charCodeAt(lineStart + 2) === 101 &&
								buffer.charCodeAt(lineStart + 3) === 110 &&
								buffer.charCodeAt(lineStart + 4) === 116
							) {
								eventType = buffer.slice(valStart, nl);
							} else if (
								fieldLen === 2 &&
								c0 === 105 &&
								buffer.charCodeAt(lineStart + 1) === 100
							) {
								const val = buffer.slice(valStart, nl);
								if (val.indexOf('\0') === -1) {
									this._lastEventId = val;
								}
							} else if (
								fieldLen === 5 &&
								c0 === 114 &&
								buffer.charCodeAt(lineStart + 1) === 101 &&
								buffer.charCodeAt(lineStart + 2) === 116 &&
								buffer.charCodeAt(lineStart + 3) === 114 &&
								buffer.charCodeAt(lineStart + 4) === 121 &&
								valStart < nl
							) {
								let allDigits = true;
								for (let j = valStart; j < nl; j++) {
									const c = buffer.charCodeAt(j);
									if (c < 48 || c > 57) {
										allDigits = false;
										break;
									}
								}
								if (allDigits) {
									const parsedRetry = Number.parseInt(
										buffer.slice(valStart, nl),
										10,
									);
									if (Number.isSafeInteger(parsedRetry)) {
										this._retryMs = parsedRetry;
									}
								}
							}
							lineStart = nl + 1;
						}
						continue;
					}
					const lines = buffer.split(/\r\n|\r|\n/);
					buffer = lines.pop() ?? '';

					for (let i = 0; i < lines.length; i++) {
						const line = lines[i];
						if (line === '') {
							flushEvent();
							continue;
						}
						if (line.startsWith(':')) continue;
						const colonIdx = line.indexOf(':');
						const field = colonIdx === -1 ? line : line.slice(0, colonIdx);
						let val = colonIdx === -1 ? '' : line.slice(colonIdx + 1);
						if (val.startsWith(' ')) val = val.slice(1);

						if (field === 'event') {
							eventType = val;
						} else if (field === 'data') {
							dataLines.push(val);
						} else if (field === 'id' && !val.includes('\0')) {
							this._lastEventId = val;
						} else if (field === 'retry' && val.length > 0) {
							let allDigits = true;
							for (let j = 0; j < val.length; j++) {
								const c = val.charCodeAt(j);
								if (c < 48 || c > 57) {
									allDigits = false;
									break;
								}
							}
							if (allDigits) {
								const parsedRetry = Number.parseInt(val, 10);
								if (Number.isSafeInteger(parsedRetry)) {
									this._retryMs = parsedRetry;
								}
							}
						}
					}
				}
			} finally {
				if (!streamDone) {
					await reader.cancel().catch(() => {});
				}
				reader.releaseLock();
			}

			const tail = decoder.decode();
			if (tail) {
				buffer += tail;
			}
			flushEvent();
			if (!this._isClosed()) {
				this._readyState = 2;
				this._fireError();
			}
		} catch {
			if (!this._isClosed()) {
				this._readyState = 2;
				this._fireError();
			}
		} finally {
			this._notifyCloseOnce();
		}
	}
}
installIdlEventHandler(VirtualMediaSource.prototype, 'sourceopen');
installIdlEventHandler(VirtualMediaSource.prototype, 'sourceended');
installIdlEventHandler(VirtualMediaSource.prototype, 'sourceclose');
installIdlEventHandler(VirtualEventSource.prototype, 'open');
installIdlEventHandler(VirtualEventSource.prototype, 'message');
installIdlEventHandler(VirtualEventSource.prototype, 'error');

// ---------------------------------------------------------------------------
// VisualViewport
// ---------------------------------------------------------------------------

export class VirtualVisualViewport extends VirtualEventTarget {
	offsetLeft = 0;
	offsetTop = 0;
	pageLeft = 0;
	pageTop = 0;
	scale = 1;

	declare onresize: ((ev: VirtualEvent) => void) | null;
	declare onscroll: ((ev: VirtualEvent) => void) | null;
	declare onscrollend: ((ev: VirtualEvent) => void) | null;

	private _getWidth: () => number;
	private _getHeight: () => number;

	constructor(getWidth: () => number, getHeight: () => number) {
		super();
		this._getWidth = getWidth;
		this._getHeight = getHeight;
	}

	get width(): number {
		return this._getWidth();
	}

	get height(): number {
		return this._getHeight();
	}
}
installIdlEventHandler(VirtualVisualViewport.prototype, 'resize');
installIdlEventHandler(VirtualVisualViewport.prototype, 'scroll');
installIdlEventHandler(VirtualVisualViewport.prototype, 'scrollend');
Object.defineProperty(VirtualVisualViewport.prototype, Symbol.toStringTag, {
	value: 'VisualViewport',
	configurable: true,
});

// ---------------------------------------------------------------------------
// NodeIterator
// ---------------------------------------------------------------------------

export class VirtualNodeIterator {
	readonly root: VirtualNode;
	readonly whatToShow: number;
	readonly filter: VirtualNodeFilterCallback;
	referenceNode: VirtualNode;
	pointerBeforeReferenceNode = true;
	private _active = false;

	constructor(
		root: VirtualNode,
		whatToShow: number = VirtualNodeFilter.SHOW_ALL,
		filter: VirtualNodeFilterCallback = null,
	) {
		this.root = root;
		this.whatToShow = whatToShow >>> 0;
		this.filter = filter;
		this.referenceNode = root;
	}

	private _accepts(node: VirtualNode): boolean {
		if (this._active) {
			throw new VirtualDOMException(
				'NodeIterator filter is already active.',
				'InvalidStateError',
			);
		}
		const bit = 1 << (node.nodeType - 1);
		if ((bit & this.whatToShow) === 0) {
			return false;
		}
		if (!this.filter) {
			return true;
		}
		this._active = true;
		try {
			const res =
				typeof this.filter === 'function'
					? this.filter(node)
					: this.filter.acceptNode(node);
			return Number(res) === VirtualNodeFilter.FILTER_ACCEPT;
		} finally {
			this._active = false;
		}
	}

	private _following(node: VirtualNode): VirtualNode | null {
		if (node.firstChild) return node.firstChild;
		let curr: VirtualNode | null = node;
		while (curr && curr !== this.root) {
			if (curr.nextSibling) return curr.nextSibling;
			curr = curr.parentNode;
		}
		return null;
	}

	private _preceding(node: VirtualNode): VirtualNode | null {
		if (node === this.root) return null;
		if (node.previousSibling) {
			let curr: VirtualNode = node.previousSibling;
			while (curr.lastChild) {
				curr = curr.lastChild;
			}
			return curr;
		}
		return node.parentNode;
	}

	nextNode(): VirtualNode | null {
		let node: VirtualNode | null = this.referenceNode;
		let beforeNode = this.pointerBeforeReferenceNode;

		while (node) {
			if (!beforeNode) {
				node = this._following(node);
				if (!node) return null;
			} else {
				beforeNode = false;
			}
			if (this._accepts(node)) {
				this.referenceNode = node;
				this.pointerBeforeReferenceNode = false;
				return node;
			}
		}
		return null;
	}

	previousNode(): VirtualNode | null {
		let node: VirtualNode | null = this.referenceNode;
		let beforeNode = this.pointerBeforeReferenceNode;

		while (node) {
			if (beforeNode) {
				node = this._preceding(node);
				if (!node) return null;
			} else {
				beforeNode = true;
			}
			if (this._accepts(node)) {
				this.referenceNode = node;
				this.pointerBeforeReferenceNode = true;
				return node;
			}
		}
		return null;
	}

	detach(): void {
		// No-op per WHATWG DOM spec.
	}
}
Object.defineProperty(VirtualNodeIterator.prototype, Symbol.toStringTag, {
	value: 'NodeIterator',
	configurable: true,
});

// ---------------------------------------------------------------------------
// XPathResult
// ---------------------------------------------------------------------------

export class VirtualXPathResult {
	static readonly ANY_TYPE = 0;
	static readonly NUMBER_TYPE = 1;
	static readonly STRING_TYPE = 2;
	static readonly BOOLEAN_TYPE = 3;
	static readonly UNORDERED_NODE_ITERATOR_TYPE = 4;
	static readonly ORDERED_NODE_ITERATOR_TYPE = 5;
	static readonly UNORDERED_NODE_SNAPSHOT_TYPE = 6;
	static readonly ORDERED_NODE_SNAPSHOT_TYPE = 7;
	static readonly ANY_UNORDERED_NODE_TYPE = 8;
	static readonly FIRST_ORDERED_NODE_TYPE = 9;

	readonly ANY_TYPE = 0;
	readonly NUMBER_TYPE = 1;
	readonly STRING_TYPE = 2;
	readonly BOOLEAN_TYPE = 3;
	readonly UNORDERED_NODE_ITERATOR_TYPE = 4;
	readonly ORDERED_NODE_ITERATOR_TYPE = 5;
	readonly UNORDERED_NODE_SNAPSHOT_TYPE = 6;
	readonly ORDERED_NODE_SNAPSHOT_TYPE = 7;
	readonly ANY_UNORDERED_NODE_TYPE = 8;
	readonly FIRST_ORDERED_NODE_TYPE = 9;

	readonly resultType: number;
	readonly invalidIteratorState = false;

	private _numberValue: number;
	private _stringValue: string;
	private _booleanValue: boolean;
	private _nodes: VirtualNode[];
	private _iterIndex = 0;

	constructor(
		resultType: number = VirtualXPathResult.ANY_TYPE,
		values: {
			numberValue?: number;
			stringValue?: string;
			booleanValue?: boolean;
			nodes?: VirtualNode[];
		} = {},
	) {
		this.resultType = resultType;
		this._numberValue = values.numberValue ?? Number.NaN;
		this._stringValue = values.stringValue ?? '';
		this._booleanValue = values.booleanValue ?? false;
		this._nodes = values.nodes ? values.nodes.slice() : [];
	}

	get numberValue(): number {
		if (this.resultType !== VirtualXPathResult.NUMBER_TYPE) {
			throw new VirtualDOMException(
				'The result type is not NUMBER_TYPE.',
				'TypeError',
			);
		}
		return this._numberValue;
	}

	get stringValue(): string {
		if (this.resultType !== VirtualXPathResult.STRING_TYPE) {
			throw new VirtualDOMException(
				'The result type is not STRING_TYPE.',
				'TypeError',
			);
		}
		return this._stringValue;
	}

	get booleanValue(): boolean {
		if (this.resultType !== VirtualXPathResult.BOOLEAN_TYPE) {
			throw new VirtualDOMException(
				'The result type is not BOOLEAN_TYPE.',
				'TypeError',
			);
		}
		return this._booleanValue;
	}

	get singleNodeValue(): VirtualNode | null {
		if (
			this.resultType !== VirtualXPathResult.ANY_UNORDERED_NODE_TYPE &&
			this.resultType !== VirtualXPathResult.FIRST_ORDERED_NODE_TYPE
		) {
			throw new VirtualDOMException(
				'The result type is not a single node type.',
				'TypeError',
			);
		}
		return this._nodes[0] ?? null;
	}

	get snapshotLength(): number {
		if (
			this.resultType !== VirtualXPathResult.UNORDERED_NODE_SNAPSHOT_TYPE &&
			this.resultType !== VirtualXPathResult.ORDERED_NODE_SNAPSHOT_TYPE
		) {
			throw new VirtualDOMException(
				'The result type is not a snapshot type.',
				'TypeError',
			);
		}
		return this._nodes.length;
	}

	iterateNext(): VirtualNode | null {
		if (
			this.resultType !== VirtualXPathResult.UNORDERED_NODE_ITERATOR_TYPE &&
			this.resultType !== VirtualXPathResult.ORDERED_NODE_ITERATOR_TYPE
		) {
			throw new VirtualDOMException(
				'The result type is not an iterator type.',
				'TypeError',
			);
		}
		if (this._iterIndex >= this._nodes.length) return null;
		return this._nodes[this._iterIndex++] ?? null;
	}

	snapshotItem(index: number): VirtualNode | null {
		if (
			this.resultType !== VirtualXPathResult.UNORDERED_NODE_SNAPSHOT_TYPE &&
			this.resultType !== VirtualXPathResult.ORDERED_NODE_SNAPSHOT_TYPE
		) {
			throw new VirtualDOMException(
				'The result type is not a snapshot type.',
				'TypeError',
			);
		}
		return this._nodes[index] ?? null;
	}
}
Object.defineProperty(VirtualXPathResult.prototype, Symbol.toStringTag, {
	value: 'XPathResult',
	configurable: true,
});

// ---------------------------------------------------------------------------
// Navigator extension shims
// ---------------------------------------------------------------------------

export interface VirtualMediaDeviceInfo {
	readonly deviceId: string;
	readonly kind: 'audioinput' | 'audiooutput' | 'videoinput';
	readonly label: string;
	readonly groupId: string;
	toJSON(): Record<string, string>;
}

export class VirtualMediaDevices extends VirtualEventTarget {
	declare ondevicechange: ((ev: VirtualEvent) => void) | null;

	async enumerateDevices(): Promise<VirtualMediaDeviceInfo[]> {
		return [];
	}

	async getUserMedia(_constraints?: unknown): Promise<never> {
		throw new VirtualDOMException(
			'Requested device not found',
			'NotFoundError',
		);
	}

	async getDisplayMedia(_constraints?: unknown): Promise<never> {
		throw new VirtualDOMException('Permission denied', 'NotAllowedError');
	}

	getSupportedConstraints(): Record<string, boolean> {
		return {
			aspectRatio: true,
			autoGainControl: true,
			channelCount: true,
			deviceId: true,
			echoCancellation: true,
			facingMode: true,
			frameRate: true,
			groupId: true,
			height: true,
			noiseSuppression: true,
			sampleRate: true,
			sampleSize: true,
			width: true,
		};
	}
}

export class VirtualBatteryManager extends VirtualEventTarget {
	readonly charging = true;
	readonly chargingTime = 0;
	readonly dischargingTime = Infinity;
	readonly level = 1;

	declare onchargingchange: ((ev: VirtualEvent) => void) | null;
	declare onchargingtimechange: ((ev: VirtualEvent) => void) | null;
	declare ondischargingtimechange: ((ev: VirtualEvent) => void) | null;
	declare onlevelchange: ((ev: VirtualEvent) => void) | null;
}
installIdlEventHandler(VirtualMediaDevices.prototype, 'devicechange');
installIdlEventHandler(VirtualBatteryManager.prototype, 'chargingchange');
installIdlEventHandler(VirtualBatteryManager.prototype, 'chargingtimechange');
installIdlEventHandler(
	VirtualBatteryManager.prototype,
	'dischargingtimechange',
);
installIdlEventHandler(VirtualBatteryManager.prototype, 'levelchange');

export class VirtualCredentialsContainer {
	async get(_options?: unknown): Promise<null> {
		return null;
	}

	async store(credential: unknown): Promise<unknown> {
		return credential;
	}

	async create(_options?: unknown): Promise<null> {
		return null;
	}

	async preventSilentAccess(): Promise<void> {
		// No-op in worker realm.
	}
}
Object.defineProperty(
	VirtualCredentialsContainer.prototype,
	Symbol.toStringTag,
	{
		value: 'CredentialsContainer',
		configurable: true,
	},
);

export type VirtualServiceWorkerState =
	| 'parsed'
	| 'installing'
	| 'installed'
	| 'activating'
	| 'activated'
	| 'redundant';

const SW_PLAIN_CLONE_FALLBACK = Symbol('sw-plain-clone-fallback');

function clonePlainSwMessage(
	value: unknown,
	depth: number,
	seen: Set<object> | null,
): unknown {
	if (depth > 16) return SW_PLAIN_CLONE_FALLBACK;
	if (
		value === null ||
		value === undefined ||
		typeof value === 'string' ||
		typeof value === 'number' ||
		typeof value === 'boolean'
	) {
		return value;
	}
	if (typeof value !== 'object') return SW_PLAIN_CLONE_FALLBACK;
	let visited = seen;
	if (visited !== null) {
		if (visited.has(value)) return SW_PLAIN_CLONE_FALLBACK;
		visited.add(value);
	}
	if (Array.isArray(value)) {
		const len = value.length;
		const out = new Array(len);
		for (let i = 0; i < len; i++) {
			const desc = Object.getOwnPropertyDescriptor(value, i);
			if (!desc || desc.get || desc.set) return SW_PLAIN_CLONE_FALLBACK;
			const elem = desc.value;
			if (elem !== null && typeof elem === 'object' && visited === null) {
				visited = new Set<object>();
				visited.add(value);
			}
			const c = clonePlainSwMessage(elem, depth + 1, visited);
			if (c === SW_PLAIN_CLONE_FALLBACK) return SW_PLAIN_CLONE_FALLBACK;
			out[i] = c;
		}
		return out;
	}
	if (Object.getPrototypeOf(value) !== Object.prototype) {
		return SW_PLAIN_CLONE_FALLBACK;
	}
	const rec = value as Record<string, unknown>;
	const out: Record<string, unknown> = {};
	for (const k in rec) {
		if (!Object.prototype.hasOwnProperty.call(rec, k)) continue;
		const desc = Object.getOwnPropertyDescriptor(rec, k);
		if (!desc || desc.get || desc.set) return SW_PLAIN_CLONE_FALLBACK;
		const prop = desc.value;
		if (prop !== null && typeof prop === 'object' && visited === null) {
			visited = new Set<object>();
			visited.add(value);
		}
		const c = clonePlainSwMessage(prop, depth + 1, visited);
		if (c === SW_PLAIN_CLONE_FALLBACK) return SW_PLAIN_CLONE_FALLBACK;
		if (k === '__proto__') {
			Object.defineProperty(out, k, {
				value: c,
				enumerable: true,
				configurable: true,
				writable: true,
			});
		} else {
			out[k] = c;
		}
	}
	return out;
}

export class VirtualServiceWorker extends VirtualEventTarget {
	readonly scriptURL: string;
	private _state: VirtualServiceWorkerState = 'parsed';
	onstatechange: ((ev: VirtualEvent) => void) | null = null;
	onerror: ((ev: VirtualEvent) => void) | null = null;
	/** @internal */
	_deliverMessage: ((data: unknown, ports: unknown[]) => void) | null = null;

	constructor(scriptURL: string) {
		super();
		this.scriptURL = scriptURL;
	}

	get state(): VirtualServiceWorkerState {
		return this._state;
	}

	/** @internal */
	_setState(next: VirtualServiceWorkerState): void {
		if (this._state === next) return;
		this._state = next;
		const ev = new VirtualEvent('statechange');
		if (typeof this.onstatechange === 'function') {
			try {
				this.onstatechange.call(this, ev);
			} catch {
				// Ignore listener errors.
			}
		}
		this.dispatchEvent(ev);
	}

	postMessage(
		message: unknown,
		transfer?: unknown[] | { transfer?: unknown[] },
	): void {
		if (this._state === 'redundant' || !this._deliverMessage) return;
		const transferList = Array.isArray(transfer)
			? transfer
			: transfer &&
				  typeof transfer === 'object' &&
				  Array.isArray((transfer as { transfer?: unknown[] }).transfer)
				? (transfer as { transfer: unknown[] }).transfer
				: [];
		const ports: unknown[] = [];
		for (const item of transferList) {
			if (
				item &&
				typeof item === 'object' &&
				typeof (item as { postMessage?: unknown }).postMessage === 'function'
			) {
				ports.push(item);
			}
		}
		let cloned: unknown;
		const fast = clonePlainSwMessage(message, 0, null);
		if (fast !== SW_PLAIN_CLONE_FALLBACK) {
			cloned = fast;
		} else {
			cloned = message;
			try {
				if (typeof structuredClone === 'function') {
					cloned = structuredClone(message);
				}
			} catch {
				// Fall back to direct reference when message contains non-cloneable handles.
			}
		}
		const deliver = this._deliverMessage;
		queueMicrotask(() => {
			if (this._state === 'redundant') return;
			deliver(cloned, ports);
		});
	}
}

export class VirtualServiceWorkerRegistration extends VirtualEventTarget {
	readonly scope: string;
	installing: VirtualServiceWorker | null = null;
	waiting: VirtualServiceWorker | null = null;
	active: VirtualServiceWorker | null = null;
	readonly updateViaCache: 'imports' | 'all' | 'none';
	onupdatefound: ((ev: VirtualEvent) => void) | null = null;
	/** @internal */
	_onUpdate: (() => Promise<void>) | null = null;
	/** @internal */
	_onUnregister: (() => Promise<boolean>) | null = null;

	readonly navigationPreload = {
		enable: async (): Promise<void> => {},
		disable: async (): Promise<void> => {},
		setHeaderValue: async (_value: string): Promise<void> => {},
		getState: async (): Promise<{ enabled: boolean; headerValue: string }> => ({
			enabled: false,
			headerValue: 'true',
		}),
	};

	readonly pushManager = {
		getSubscription: async (): Promise<null> => null,
		permissionState: async (): Promise<'denied'> => 'denied',
		subscribe: async (): Promise<never> => {
			throw new VirtualDOMException(
				'Push notifications are not available.',
				'NotAllowedError',
			);
		},
	};

	constructor(
		scope: string,
		updateViaCache: 'imports' | 'all' | 'none' = 'imports',
	) {
		super();
		this.scope = scope;
		this.updateViaCache = updateViaCache;
	}

	/** @internal */
	_dispatchUpdateFound(): void {
		const ev = new VirtualEvent('updatefound');
		if (typeof this.onupdatefound === 'function') {
			try {
				this.onupdatefound.call(this, ev);
			} catch {
				// Ignore listener errors.
			}
		}
		this.dispatchEvent(ev);
	}

	async update(): Promise<this> {
		if (this._onUpdate) {
			await this._onUpdate();
		}
		return this;
	}

	async unregister(): Promise<boolean> {
		if (this._onUnregister) {
			return this._onUnregister();
		}
		return false;
	}

	async showNotification(): Promise<void> {}

	async getNotifications(): Promise<unknown[]> {
		return [];
	}
}

export interface VirtualServiceWorkerContainerOptions {
	origin: string;
	getUrl?: () => string;
	fetchFn?: typeof fetch;
	getCaches?: () => unknown;
	getTarget?: () => Record<string, unknown>;
}

function createExtendableEvent(
	type: string,
	extra?: Record<string, unknown>,
): {
	event: VirtualEvent & { waitUntil(promise: Promise<unknown>): void };
	promises: Promise<unknown>[];
} {
	const promises: Promise<unknown>[] = [];
	const ev = new VirtualEvent(type) as VirtualEvent & {
		waitUntil(promise: Promise<unknown>): void;
	};
	ev.waitUntil = (p: Promise<unknown>): void => {
		promises.push(Promise.resolve(p));
	};
	if (extra) {
		for (const k in extra) {
			if (!Object.prototype.hasOwnProperty.call(extra, k)) continue;
			const v = extra[k];
			try {
				Object.defineProperty(ev, k, {
					value: v,
					enumerable: true,
					configurable: true,
				});
			} catch {
				// Ignore read-only properties.
			}
		}
	}
	return { event: ev, promises };
}

export class VirtualServiceWorkerContainer extends VirtualEventTarget {
	private _controller: VirtualServiceWorker | null = null;
	oncontrollerchange: ((ev: VirtualEvent) => void) | null = null;
	onmessage: ((ev: VirtualMessageEvent) => void) | null = null;
	onmessageerror: ((ev: VirtualMessageEvent) => void) | null = null;

	private _origin: string;
	private _defaultScope: string;
	private _getUrl: () => string;
	private _fetchFn?: typeof fetch;
	private _getCaches?: () => unknown;
	private _getTarget?: () => Record<string, unknown>;
	private _registrations = new Map<string, VirtualServiceWorkerRegistration>();
	private _readyPromise: Promise<VirtualServiceWorkerRegistration> | null =
		null;
	private _readyResolve:
		((reg: VirtualServiceWorkerRegistration) => void) | null = null;
	private _disposed = false;

	constructor(originOrOptions: string | VirtualServiceWorkerContainerOptions) {
		super();
		const stripSlashes = (value: string) => {
			let end = value.length;
			while (end > 0 && value.charCodeAt(end - 1) === 47) end--;
			return end === value.length ? value : value.slice(0, end);
		};
		if (typeof originOrOptions === 'string') {
			this._origin = originOrOptions;
			this._defaultScope =
				originOrOptions && originOrOptions !== 'null'
					? `${stripSlashes(originOrOptions)}/`
					: '/';
			this._getUrl = () => this._defaultScope;
		} else {
			this._origin = originOrOptions.origin;
			this._defaultScope =
				originOrOptions.origin && originOrOptions.origin !== 'null'
					? `${stripSlashes(originOrOptions.origin)}/`
					: '/';
			this._getUrl = originOrOptions.getUrl ?? (() => this._defaultScope);
			this._fetchFn = originOrOptions.fetchFn;
			this._getCaches = originOrOptions.getCaches;
			this._getTarget = originOrOptions.getTarget;
		}
	}

	get controller(): VirtualServiceWorker | null {
		return this._controller;
	}

	get ready(): Promise<VirtualServiceWorkerRegistration> {
		const active = this._findMatchingRegistration(this._getUrl());
		if (active?.active) {
			return Promise.resolve(active);
		}
		if (!this._fetchFn && this._registrations.size === 0) {
			if (!this._readyPromise) {
				this._readyPromise = Promise.resolve(
					new VirtualServiceWorkerRegistration(this._defaultScope),
				);
			}
			return this._readyPromise;
		}
		if (!this._readyPromise) {
			this._readyPromise = new Promise<VirtualServiceWorkerRegistration>(
				(resolve) => {
					this._readyResolve = resolve;
				},
			);
		}
		return this._readyPromise;
	}

	private _urlInScope(scope: string, urlStr?: string): boolean {
		const target = urlStr ?? this._getUrl();
		return target.startsWith(scope);
	}

	private _findMatchingRegistration(
		urlStr: string,
	): VirtualServiceWorkerRegistration | undefined {
		let best: VirtualServiceWorkerRegistration | undefined;
		let bestLen = -1;
		for (const [scope, reg] of this._registrations.entries()) {
			if (urlStr.startsWith(scope) && scope.length > bestLen) {
				best = reg;
				bestLen = scope.length;
			}
		}
		return best;
	}

	private _setController(
		worker: VirtualServiceWorker | null,
		forceEvent = false,
	): void {
		const changed = this._controller !== worker;
		this._controller = worker;
		if (changed || forceEvent) {
			const ev = new VirtualEvent('controllerchange');
			if (typeof this.oncontrollerchange === 'function') {
				try {
					this.oncontrollerchange.call(this, ev);
				} catch {
					// Ignore listener errors.
				}
			}
			this.dispatchEvent(ev);
		}
	}

	private _deliverClientMessage(
		data: unknown,
		transfer?: unknown[],
		source?: VirtualServiceWorker,
	): void {
		if (this._disposed) return;
		const ports =
			Array.isArray(transfer) && transfer.length > 0
				? transfer.filter(
						(p) =>
							p &&
							typeof p === 'object' &&
							typeof (p as { postMessage?: unknown }).postMessage ===
								'function',
					)
				: [];
		queueMicrotask(() => {
			if (this._disposed) return;
			const ev = markVirtualEventTrusted(
				new VirtualMessageEvent('message', {
					data,
					origin: this._origin,
					source: source ?? null,
					ports,
				}),
			);
			if (typeof this.onmessage === 'function') {
				try {
					this.onmessage.call(this, ev);
				} catch {
					// Ignore listener errors.
				}
			}
			this.dispatchEvent(ev);
		});
	}

	async register(
		scriptURL: string | URL,
		options?: {
			scope?: string;
			type?: 'classic' | 'module';
			updateViaCache?: 'imports' | 'all' | 'none';
		},
	): Promise<VirtualServiceWorkerRegistration> {
		const baseUrl = this._getUrl() || this._defaultScope;
		const scriptUrlText = String(scriptURL);
		let resolvedScript: URL;
		try {
			resolvedScript = new URL(scriptUrlText, baseUrl);
		} catch {
			throw new TypeError(
				`Failed to register a ServiceWorker: Invalid scriptURL '${scriptUrlText}'`,
			);
		}
		if (
			this._origin &&
			this._origin !== 'null' &&
			resolvedScript.origin !== this._origin
		) {
			throw new VirtualDOMException(
				`Failed to register a ServiceWorker: The origin of the provided scriptURL ('${resolvedScript.origin}') does not match the current origin ('${this._origin}').`,
				'SecurityError',
			);
		}
		let scopeUrl: URL;
		const rawScope = options?.scope;
		if (rawScope) {
			const scopeText = String(rawScope);
			try {
				scopeUrl = new URL(scopeText, baseUrl);
			} catch {
				throw new TypeError(
					`Failed to register a ServiceWorker: Invalid scope '${scopeText}'`,
				);
			}
		} else {
			scopeUrl = new URL('./', resolvedScript.href);
		}
		if (
			this._origin &&
			this._origin !== 'null' &&
			scopeUrl.origin !== this._origin
		) {
			throw new VirtualDOMException(
				`Failed to register a ServiceWorker: The origin of the provided scope ('${scopeUrl.origin}') does not match the current origin ('${this._origin}').`,
				'SecurityError',
			);
		}
		const scope = scopeUrl.href;
		const updateViaCache = options?.updateViaCache ?? 'imports';

		if (!this._fetchFn) {
			const stub = new VirtualServiceWorkerRegistration(scope, updateViaCache);
			this._registrations.set(scope, stub);
			return stub;
		}

		const resp = await this._fetchFn(resolvedScript.href, {
			credentials: 'same-origin',
		});
		if (!resp || (typeof resp.ok === 'boolean' && !resp.ok)) {
			throw new TypeError(
				`Failed to register a ServiceWorker for scope ('${scope}') with script ('${resolvedScript.href}'): A bad HTTP response code (${resp?.status ?? 'unknown'}) was received when fetching the script.`,
			);
		}
		const scriptText = await resp.text();
		if (this._disposed) {
			return new VirtualServiceWorkerRegistration(scope, updateViaCache);
		}

		let registration = this._registrations.get(scope);
		if (!registration) {
			registration = new VirtualServiceWorkerRegistration(
				scope,
				updateViaCache,
			);
			markNativePrototype(
				VirtualServiceWorkerRegistration,
				'ServiceWorkerRegistration',
			);
			this._registrations.set(scope, registration);
		}

		const worker = new VirtualServiceWorker(resolvedScript.href);
		markNativePrototype(VirtualServiceWorker, 'ServiceWorker');

		registration._onUpdate = async () => {
			await this.register(resolvedScript.href, options);
		};
		registration._onUnregister = async () => {
			const existed = this._registrations.delete(scope);
			if (registration!.active) registration!.active._setState('redundant');
			if (registration!.waiting) registration!.waiting._setState('redundant');
			if (registration!.installing)
				registration!.installing._setState('redundant');
			registration!.active = null;
			registration!.waiting = null;
			registration!.installing = null;
			if (this._controller === worker) {
				this._setController(null);
			}
			return existed;
		};

		registration.installing = worker;
		worker._setState('installing');
		registration._dispatchUpdateFound();

		const swEvents = new VirtualEventTarget();
		let skipWaitingCalled = false;
		let claimCalled = false;

		const makeClientSnapshot = () => ({
			id: 'vdom-client-1',
			type: 'window',
			frameType: 'top-level',
			url: this._getUrl(),
			focused: true,
			visibilityState: 'visible',
			postMessage: (data: unknown, transfer?: unknown[]) => {
				this._deliverClientMessage(data, transfer, worker);
			},
		});

		const swClients = {
			claim: async (): Promise<void> => {
				claimCalled = true;
				if (!this._disposed && this._urlInScope(scope)) {
					this._setController(worker);
				}
			},
			matchAll: async (): Promise<unknown[]> =>
				this._urlInScope(scope) ? [makeClientSnapshot()] : [],
			get: async (id: string): Promise<unknown> =>
				id === 'vdom-client-1' && this._urlInScope(scope)
					? makeClientSnapshot()
					: undefined,
			openWindow: async (): Promise<null> => null,
		};

		const swSkipWaiting = async (): Promise<void> => {
			skipWaitingCalled = true;
		};

		const boundFetch = this._fetchFn;
		const swFetch = (
			input: RequestInfo | URL,
			init?: RequestInit,
		): Promise<Response> => {
			let resolved: RequestInfo | URL;
			if (typeof input === 'string' || input instanceof URL) {
				try {
					resolved = new URL(String(input), resolvedScript.href).href;
				} catch (err) {
					return Promise.reject(err);
				}
			} else {
				resolved = input;
			}
			return boundFetch(resolved, init);
		};

		const swLocation = {
			href: resolvedScript.href,
			origin: resolvedScript.origin,
			protocol: resolvedScript.protocol,
			host: resolvedScript.host,
			hostname: resolvedScript.hostname,
			port: resolvedScript.port,
			pathname: resolvedScript.pathname,
			search: resolvedScript.search,
			hash: resolvedScript.hash,
			toString: () => resolvedScript.href,
		};

		const targetObj = this._getTarget?.();
		const swSelf: Record<string, unknown> = {
			registration,
			clients: swClients,
			skipWaiting: swSkipWaiting,
			fetch: swFetch,
			location: swLocation,
			oninstall: null,
			onactivate: null,
			onmessage: null,
			onmessageerror: null,
			onfetch: null,
			addEventListener: (
				type: string,
				listener: ((ev: VirtualEvent) => void) | null,
				opts?: boolean | { once?: boolean; capture?: boolean },
			) => swEvents.addEventListener(type, listener, opts),
			removeEventListener: (
				type: string,
				listener: ((ev: VirtualEvent) => void) | null,
				opts?: boolean | { capture?: boolean },
			) => swEvents.removeEventListener(type, listener, opts),
			dispatchEvent: (ev: VirtualEvent) => swEvents.dispatchEvent(ev),
			importScripts: (..._urls: string[]) => {},
			URL: targetObj?.URL ?? URL,
			URLSearchParams: targetObj?.URLSearchParams ?? URLSearchParams,
			Headers: targetObj?.Headers ?? Headers,
			Request: targetObj?.Request ?? Request,
			Response: targetObj?.Response ?? Response,
			MessageChannel: targetObj?.MessageChannel ?? globalThis.MessageChannel,
			MessagePort: targetObj?.MessagePort ?? globalThis.MessagePort,
			console,
			setTimeout,
			clearTimeout,
			setInterval,
			clearInterval,
			queueMicrotask,
			TextEncoder,
			TextDecoder,
			AbortController,
			AbortSignal,
			Blob,
			crypto: targetObj?.crypto ?? globalThis.crypto,
			performance: targetObj?.performance ?? globalThis.performance,
			atob: targetObj?.atob ?? globalThis.atob,
			btoa: targetObj?.btoa ?? globalThis.btoa,
		};
		swSelf.self = swSelf;
		swSelf.globalThis = swSelf;
		Object.defineProperty(swSelf, 'caches', {
			get: () => this._getCaches?.() ?? targetObj?.caches,
			enumerable: true,
			configurable: true,
		});
		Object.defineProperty(swSelf, 'indexedDB', {
			get: () => targetObj?.indexedDB,
			enumerable: true,
			configurable: true,
		});

		const dispatchSwEvent = (type: string, ev: VirtualEvent): void => {
			const propHandler = swSelf[`on${type}`];
			if (typeof propHandler === 'function') {
				(propHandler as (e: VirtualEvent) => void).call(swSelf, ev);
			}
			swEvents.dispatchEvent(ev);
		};

		worker._deliverMessage = (data: unknown, ports: unknown[]): void => {
			if (this._disposed) return;
			const msgEv = markVirtualEventTrusted(
				new VirtualMessageEvent('message', {
					data,
					origin: this._origin,
					source: makeClientSnapshot(),
					ports,
				}),
			) as VirtualMessageEvent & { waitUntil?: (p: Promise<unknown>) => void };
			msgEv.waitUntil = (p: Promise<unknown>): void => {
				Promise.resolve(p).catch(() => {});
			};
			try {
				dispatchSwEvent('message', msgEv);
			} catch {
				// Ignore uncaught errors in SW message handler.
			}
		};

		try {
			const fn = new Function(
				'self',
				'caches',
				'clients',
				'skipWaiting',
				'registration',
				'fetch',
				'location',
				'addEventListener',
				'removeEventListener',
				'dispatchEvent',
				'importScripts',
				'MessageChannel',
				'MessagePort',
				scriptText,
			);
			fn.call(
				swSelf,
				swSelf,
				swSelf.caches,
				swClients,
				swSkipWaiting,
				registration,
				swFetch,
				swLocation,
				swSelf.addEventListener,
				swSelf.removeEventListener,
				swSelf.dispatchEvent,
				swSelf.importScripts,
				swSelf.MessageChannel,
				swSelf.MessagePort,
			);
		} catch (err) {
			worker._setState('redundant');
			if (registration.installing === worker) {
				registration.installing = null;
			}
			throw err;
		}

		// Run install -> activate -> claim lifecycle asynchronously after register() resolves.
		const reg = registration;
		const isRedundant = (): boolean => worker.state === 'redundant';
		void (async () => {
			await Promise.resolve();
			if (this._disposed || isRedundant()) return;

			const { event: installEv, promises: installPromises } =
				createExtendableEvent('install');
			try {
				dispatchSwEvent('install', installEv);
				if (installPromises.length > 0) {
					await Promise.all(installPromises);
				}
			} catch {
				worker._setState('redundant');
				if (reg.installing === worker) reg.installing = null;
				return;
			}
			if (this._disposed || isRedundant()) return;

			if (reg.installing === worker) reg.installing = null;
			reg.waiting = worker;
			worker._setState('installed');

			const shouldActivate =
				skipWaitingCalled || !this._controller || reg.active === null;
			if (!shouldActivate) return;

			const prevActive = reg.active;
			if (prevActive && prevActive !== worker) {
				prevActive._setState('redundant');
			}
			reg.waiting = null;
			reg.active = worker;
			worker._setState('activating');

			const { event: activateEv, promises: activatePromises } =
				createExtendableEvent('activate');
			try {
				dispatchSwEvent('activate', activateEv);
				if (activatePromises.length > 0) {
					await Promise.all(activatePromises);
				}
			} catch {
				// Per spec, activate rejection does not necessarily discard the worker,
				// but finish transitioning to activated so waiters do not hang.
			}
			if (this._disposed || isRedundant()) return;

			worker._setState('activated');
			if (this._readyResolve && this._urlInScope(scope)) {
				const resolveReady = this._readyResolve;
				this._readyResolve = null;
				resolveReady(reg);
			}
			if (claimCalled && this._urlInScope(scope)) {
				// Re-fire controllerchange now that state === 'activated' so pages
				// gating on controller.state === 'activated' wake immediately.
				this._setController(worker, true);
			}
		})();

		return registration;
	}

	async getRegistration(
		clientURL?: string | URL,
	): Promise<VirtualServiceWorkerRegistration | undefined> {
		const baseUrl = this._getUrl() || this._defaultScope;
		const resolved = clientURL
			? new URL(String(clientURL), baseUrl).href
			: baseUrl;
		return this._findMatchingRegistration(resolved);
	}

	async getRegistrations(): Promise<VirtualServiceWorkerRegistration[]> {
		return this._registrations.size === 0
			? []
			: Array.from(this._registrations.values());
	}

	startMessages(): void {
		// Messages are delivered immediately in worker realm.
	}

	/** @internal */
	_dispose(): void {
		this._disposed = true;
		this._registrations.clear();
		this._controller = null;
	}
}

export class VirtualNetworkInformation extends VirtualEventTarget {
	readonly effectiveType = '4g';
	readonly downlink = 10;
	readonly rtt = 50;
	readonly saveData = false;
	readonly type = 'wifi';
	declare onchange: ((ev: VirtualEvent) => void) | null;
}
installIdlEventHandler(VirtualNetworkInformation.prototype, 'change');

for (const [ctor, tag] of [
	[VirtualBatteryManager, 'BatteryManager'],
	[VirtualEventSource, 'EventSource'],
	[VirtualMediaDevices, 'MediaDevices'],
	[VirtualMediaSource, 'MediaSource'],
	[VirtualNetworkInformation, 'NetworkInformation'],
	[VirtualServiceWorker, 'ServiceWorker'],
	[VirtualServiceWorkerContainer, 'ServiceWorkerContainer'],
	[VirtualServiceWorkerRegistration, 'ServiceWorkerRegistration'],
	[VirtualSourceBuffer, 'SourceBuffer'],
	[VirtualSourceBufferList, 'SourceBufferList'],
] as const) {
	Object.defineProperty(ctor.prototype, Symbol.toStringTag, {
		value: tag,
		configurable: true,
	});
}

// ---------------------------------------------------------------------------
// Main installer
// ---------------------------------------------------------------------------

const WRAPPED_CREATE_OBJECT_URL = Symbol('stompWrappedCreateObjectURL');

export function installWorkerGraphicsMediaApis(
	target: Record<string, unknown>,
	options: WorkerGraphicsMediaApisOptions,
	mediaBridge?: WorkerMediaBridge,
): WorkerGraphicsMediaApisHandle {
	const bridge = mediaBridge ?? options.mediaBridge;
	const canvasBridge = options.canvasBridge ?? bridge;
	if (options.hostMseCodecs !== undefined) {
		setHostMseCodecs(options.hostMseCodecs);
	}
	const capturedNativeOffscreenCtor = getNativeOffscreenCanvasCtor();
	const capturedNativePath2DCtor = getNativePath2DCtor();
	let disposed = false;
	let fallbackDoc: VirtualDocument | null = null;
	let rawTargetDoc: VirtualDocument | null = null;
	let fallbackNodeId = 1_000_000;
	let reportingHub: VirtualReportingHub | null = null;
	let wakeLockInstance: VirtualWakeLock | null = null;
	let batteryInstance: VirtualBatteryManager | null = null;
	let serviceWorkerContainer: VirtualServiceWorkerContainer | null = null;
	const activeEventSources = new Set<VirtualEventSource>();
	const activeMediaSources = new Set<VirtualMediaSource>();
	const activeAudioContexts = new Set<VirtualAudioContext>();
	const activeCanvasPresenterCancels = new Set<WeakRef<() => void>>();
	const instanceWebGLContexts = new Set<WeakRef<object>>();
	const pendingAudioDecodes = new Map<
		number,
		{
			resolve: (buf: VirtualAudioBuffer | null) => void;
			timer: ReturnType<typeof setTimeout>;
		}
	>();
	const revokedObjectUrls = new Set<string>();

	let mediaSession: MediaBridgeSession | null = null;
	let mediaEventUnsub: (() => void) | null = null;
	const transferredCanvases = new Map<number, OffscreenCanvas>();
	let canvasTransferUnsub: (() => void) | null = null;
	const getLocalTransferredCanvas = (nodeId: number): OffscreenCanvas | null =>
		transferredCanvases.get(nodeId) ?? null;
	const registerCanvasPresenterCancel = (cancel: () => void): void => {
		for (const ref of activeCanvasPresenterCancels) {
			if (!ref.deref()) activeCanvasPresenterCancels.delete(ref);
		}
		activeCanvasPresenterCancels.add(new WeakRef(cancel));
	};

	const emitMediaCommand = (
		cmd: Record<string, unknown>,
		transfer?: Transferable[],
	): void => {
		if (disposed || !bridge) return;
		const sendFn =
			bridge.sendMediaCommand ??
			(
				bridge as unknown as {
					sendCommand?: (
						c: Record<string, unknown>,
						t?: Transferable[],
					) => void;
				}
			).sendCommand;
		sendFn?.call(bridge, cmd, transfer);
	};

	const bindDocToMediaSession = (doc: VirtualDocument): void => {
		if (!mediaSession) return;
		mediaBridgeByDoc.set(doc, mediaSession);
		try {
			const raw =
				doc.documentElement?.ownerDocument ??
				doc.firstChild?.ownerDocument ??
				doc.createDocumentFragment().ownerDocument;
			if (raw && raw !== doc) {
				rawTargetDoc = raw;
				mediaBridgeByDoc.set(raw, mediaSession);
			}
		} catch {
			// Ignore mock documents without createDocumentFragment.
		}
	};

	ensureCanvasProtoHooksInstalled();

	if (bridge) {
		ensureMediaProtoHooksInstalled();
		if (typeof bridge.onCanvasTransfer === 'function') {
			canvasTransferUnsub = bridge.onCanvasTransfer((nodeId, offscreen) => {
				if (disposed) return;
				if (Number.isFinite(nodeId) && nodeId > 0 && offscreen) {
					transferredCanvases.set(nodeId, offscreen);
					// Sync initial width/height from the virtual <canvas> element so
					// attributes set before CANVAS_TRANSFER arrived (which ViewportHost
					// skips on transferred canvases to avoid InvalidStateError) take
					// effect immediately on the OffscreenCanvas.
					try {
						const curDoc = getDocument();
						const el = curDoc?.getNodeById?.(nodeId);
						if (el instanceof VirtualElement && el.localName === 'canvas') {
							const wAttr = el.getAttribute('width');
							const hAttr = el.getAttribute('height');
							if (wAttr !== null) {
								const rawW = Number(wAttr);
								if (Number.isFinite(rawW)) {
									const w = Math.max(0, Math.trunc(rawW));
									if (offscreen.width !== w) offscreen.width = w;
								}
							}
							if (hAttr !== null) {
								const rawH = Number(hAttr);
								if (Number.isFinite(rawH)) {
									const h = Math.max(0, Math.trunc(rawH));
									if (offscreen.height !== h) offscreen.height = h;
								}
							}
						}
						const pendingMap = curDoc
							? pendingTransferredOffscreenByDocAndNodeId.get(curDoc)
							: undefined;
						const pendingRef = pendingMap?.get(nodeId);
						if (pendingRef) {
							pendingMap?.delete(nodeId);
							pendingRef.deref()?._adoptTransferredOffscreen(offscreen);
						}
					} catch {
						// Ignore if OffscreenCanvas cannot be resized yet.
					}
				}
			});
		}
		mediaSession = {
			bridge,
			elementsByNodeId: new Map(),
			disposed: false,
		};
		if (target.document instanceof VirtualDocument) {
			bindDocToMediaSession(target.document);
		}
		mediaEventUnsub = bridge.onMediaEvent((ev) => {
			if (disposed || !mediaSession) return;
			if (ev.kind === 'audio') {
				const bufferId = Number(ev.bufferId);
				const pending = Number.isFinite(bufferId)
					? pendingAudioDecodes.get(bufferId)
					: undefined;
				if (pending) {
					clearTimeout(pending.timer);
					pendingAudioDecodes.delete(bufferId);
					if (
						ev.type === 'audio_decoded' &&
						!ev.fallback &&
						typeof ev.length === 'number' &&
						Number.isFinite(ev.length) &&
						typeof ev.sampleRate === 'number' &&
						Number.isFinite(ev.sampleRate) &&
						typeof ev.numberOfChannels === 'number' &&
						Number.isFinite(ev.numberOfChannels)
					) {
						try {
							const buf = new VirtualAudioBuffer(
								{
									numberOfChannels: Math.max(
										1,
										Math.min(32, Math.floor(ev.numberOfChannels)),
									),
									length: Math.max(1, Math.floor(ev.length)),
									sampleRate: Math.max(
										3000,
										Math.min(768000, Number(ev.sampleRate)),
									),
								},
								bufferId,
								true,
							);
							pending.resolve(buf);
							return;
						} catch {
							// Fall back to local buffer construction.
						}
					}
					pending.resolve(null);
				}
				return;
			}
			if (ev.kind !== 'media') return;
			const nodeId = Number(ev.nodeId);
			if (!Number.isFinite(nodeId) || nodeId <= 0) return;
			let el = mediaSession.elementsByNodeId.get(nodeId);
			if (!el) {
				const doc =
					rawTargetDoc ??
					(target.document instanceof VirtualDocument
						? target.document
						: fallbackDoc);
				const node = doc?.getNodeById(nodeId);
				if (node instanceof VirtualHTMLMediaElement) {
					el = node;
					mediaSession.elementsByNodeId.set(nodeId, node);
				}
			}
			if (!el) return;
			const state = ensureSyncedMediaState(el);
			const incoming = ev.state as Record<string, unknown> | undefined;
			if (incoming && typeof incoming === 'object') {
				if (typeof incoming.currentTime === 'number') {
					state.currentTime = incoming.currentTime;
				}
				if (typeof incoming.duration === 'number') {
					state.duration = incoming.duration;
				}
				if (typeof incoming.paused === 'boolean') {
					state.paused = incoming.paused;
				}
				if (typeof incoming.ended === 'boolean') {
					state.ended = incoming.ended;
				}
				if (typeof incoming.readyState === 'number') {
					state.readyState = incoming.readyState;
				}
				if (typeof incoming.networkState === 'number') {
					state.networkState = incoming.networkState;
				}
				if (typeof incoming.videoWidth === 'number') {
					state.videoWidth = incoming.videoWidth;
				}
				if (typeof incoming.videoHeight === 'number') {
					state.videoHeight = incoming.videoHeight;
				}
				if (typeof incoming.muted === 'boolean') {
					state.muted = incoming.muted;
				}
				if (typeof incoming.volume === 'number') {
					state.volume = incoming.volume;
				}
				if (typeof incoming.playbackRate === 'number') {
					state.playbackRate = incoming.playbackRate;
				}
				if (Array.isArray(incoming.buffered)) {
					state.buffered = cloneRanges(
						incoming.buffered as Array<[number, number]>,
					);
				}
				if (Array.isArray(incoming.played)) {
					state.played = cloneRanges(
						incoming.played as Array<[number, number]>,
					);
				}
				if (Array.isArray(incoming.seekable)) {
					state.seekable = cloneRanges(
						incoming.seekable as Array<[number, number]>,
					);
				}
				if ('error' in incoming) {
					if (incoming.error && typeof incoming.error === 'object') {
						const rawErr = incoming.error as {
							code?: unknown;
							message?: unknown;
						};
						state.error = {
							code: Number(rawErr.code) || 0,
							message: String(rawErr.message ?? ''),
						};
					} else {
						state.error = null;
					}
				}
			}
			const evType = String(ev.type ?? '');
			if (!evType) return;
			if (evType === 'play' && state.suppressPlay) {
				state.suppressPlay = false;
				return;
			}
			if (evType === 'pause' && state.suppressPause) {
				state.suppressPause = false;
				return;
			}
			if (evType === 'volumechange' && state.suppressVolumeChange) {
				state.suppressVolumeChange = false;
				return;
			}
			const vEv = new VirtualEvent(evType, {
				bubbles: false,
				cancelable: false,
			});
			markVirtualEventTrusted(vEv);
			el.dispatchEvent(vEv);
		});
	}

	const getDocument = (): VirtualDocument => {
		const existing = target.document;
		if (existing instanceof VirtualDocument) {
			if (mediaSession && !mediaBridgeByDoc.has(existing)) {
				bindDocToMediaSession(existing);
			}
			return existing;
		}
		if (!fallbackDoc) {
			fallbackDoc = new VirtualDocument({ url: options.url });
			if (mediaSession) {
				bindDocToMediaSession(fallbackDoc);
			}
		}
		return fallbackDoc;
	};

	const targetUrl = target.URL as
		| {
				createObjectURL?: (obj: unknown) => string;
				revokeObjectURL?: (url: string) => void;
		  }
		| undefined;
	if (targetUrl && typeof targetUrl.createObjectURL === 'function') {
		const origCreate = targetUrl.createObjectURL;
		const origRevoke = targetUrl.revokeObjectURL;
		if (
			!(origCreate as unknown as Record<symbol, boolean>)[
				WRAPPED_CREATE_OBJECT_URL
			]
		) {
			const wrappedCreate = markNative(
				function createObjectURL(obj: unknown): string {
					if (obj instanceof VirtualMediaSource) {
						const originPart =
							options.origin && options.origin !== 'null'
								? options.origin
								: 'null';
						const uuid =
							typeof crypto !== 'undefined' &&
							typeof crypto.randomUUID === 'function'
								? crypto.randomUUID()
								: `${MEDIA_URL_NONCE}-${(++mediaUrlSeq).toString(36)}`;
						const blobUrl = `blob:${originPart}/${uuid}`;
						revokedObjectUrls.delete(blobUrl);
						return registerMediaSourceObjectUrl(obj, blobUrl);
					}
					const outUrl = origCreate.call(targetUrl, obj);
					if (typeof outUrl === 'string') {
						revokedObjectUrls.delete(outUrl);
					}
					return outUrl;
				},
				'createObjectURL',
				1,
			);
			(wrappedCreate as unknown as Record<symbol, boolean>)[
				WRAPPED_CREATE_OBJECT_URL
			] = true;
			targetUrl.createObjectURL = wrappedCreate;

			if (typeof origRevoke === 'function') {
				targetUrl.revokeObjectURL = markNative(
					function revokeObjectURL(url: string): void {
						const key = String(url);
						if (revokedObjectUrls.has(key)) return;
						if (revokedObjectUrls.size >= 2048) {
							revokedObjectUrls.clear();
						}
						revokedObjectUrls.add(key);
						const hadMs = mediaSourceUrlMap.delete(key);
						if (hadMs) return;
						origRevoke.call(targetUrl, url);
					},
					'revokeObjectURL',
					1,
				);
			}
		}
	}

	const nextNodeId = (): number => ++fallbackNodeId;

	// --- Graphics ---
	defineCanvas2DHasInstance(VirtualCanvasRenderingContext2D);
	defineLazyProperty(target, 'CanvasRenderingContext2D', () => {
		markNativePrototype(
			VirtualCanvasRenderingContext2D,
			'CanvasRenderingContext2D',
		);
		return VirtualCanvasRenderingContext2D;
	});
	defineLazyProperty(target, 'OffscreenCanvas', () => {
		class ScopedOffscreenCanvas extends WorkerOffscreenCanvas {}
		Object.defineProperty(ScopedOffscreenCanvas, Symbol.hasInstance, {
			configurable: true,
			enumerable: false,
			writable: false,
			value: markNative(
				function hasInstance(value: unknown): boolean {
					if (!value || typeof value !== 'object') return false;
					if (
						value instanceof WorkerOffscreenCanvas ||
						value instanceof VirtualOffscreenCanvas
					) {
						return true;
					}
					if (
						capturedNativeOffscreenCtor &&
						isInstanceOfCtor(value, capturedNativeOffscreenCtor)
					) {
						return true;
					}
					return (
						Object.prototype.toString.call(value) === '[object OffscreenCanvas]'
					);
				},
				'[Symbol.hasInstance]',
				1,
			),
		});
		workerOffscreenCtors.add(ScopedOffscreenCanvas);
		capturedOffscreenCtorMap.set(
			ScopedOffscreenCanvas,
			capturedNativeOffscreenCtor,
		);
		capturedOffscreenPath2DCtorMap.set(
			ScopedOffscreenCanvas,
			capturedNativePath2DCtor,
		);
		markNativePrototype(ScopedOffscreenCanvas, 'OffscreenCanvas');
		return ScopedOffscreenCanvas;
	});
	defineLazyProperty(target, 'ImageData', () => {
		markNativePrototype(VirtualImageData, 'ImageData');
		return VirtualImageData;
	});
	defineLazyProperty(target, 'Path2D', () => {
		class ScopedPath2D extends WorkerPath2D {}
		Object.defineProperty(ScopedPath2D, Symbol.hasInstance, {
			configurable: true,
			enumerable: false,
			writable: false,
			value: markNative(
				function hasInstance(value: unknown): boolean {
					if (!value || typeof value !== 'object') return false;
					if (value instanceof WorkerPath2D || value instanceof VirtualPath2D) {
						return true;
					}
					if (
						capturedNativePath2DCtor &&
						isInstanceOfCtor(value, capturedNativePath2DCtor)
					) {
						return true;
					}
					return Object.prototype.toString.call(value) === '[object Path2D]';
				},
				'[Symbol.hasInstance]',
				1,
			),
		});
		workerPath2DCtors.add(ScopedPath2D);
		capturedPath2DCtorMap.set(ScopedPath2D, capturedNativePath2DCtor);
		markNativePrototype(ScopedPath2D, 'Path2D');
		return ScopedPath2D;
	});
	defineLazyProperty(target, 'DOMMatrix', () => {
		markNativePrototype(VirtualDOMMatrix, 'DOMMatrix');
		return VirtualDOMMatrix;
	});
	defineLazyProperty(target, 'DOMPoint', () => {
		markNativePrototype(VirtualDOMPoint, 'DOMPoint');
		return VirtualDOMPoint;
	});
	defineLazyProperty(target, 'DOMRect', () => {
		markNativePrototype(VirtualDOMRect, 'DOMRect');
		return VirtualDOMRect;
	});
	// Tag both prototypes now, not when the guest first reads the global: a
	// WebGL2 context made before that read must not print as WebGL 1.
	markNativePrototype(VirtualWebGLRenderingContext, 'WebGLRenderingContext');
	markNativePrototype(VirtualWebGL2RenderingContext, 'WebGL2RenderingContext');
	defineWebGLHasInstance(VirtualWebGLRenderingContext, 1);
	defineWebGLHasInstance(VirtualWebGL2RenderingContext, 2);
	defineLazyProperty(
		target,
		'WebGLRenderingContext',
		() => VirtualWebGLRenderingContext,
	);
	defineLazyProperty(
		target,
		'WebGL2RenderingContext',
		() => VirtualWebGL2RenderingContext,
	);
	defineLazyProperty(target, 'HTMLCanvasElement', () => {
		if (bridge || canvasBridge) {
			const activeBridge = bridge ?? canvasBridge!;
			class BridgedHTMLCanvasElement extends WorkerHTMLCanvasElement {
				constructor(width?: number, height?: number) {
					super(width, height);
					workerCanvasDocMap.set(this, getDocument);
					workerCanvasNativeCtorMap.set(this, capturedNativeOffscreenCtor);
					workerCanvasNativePath2DCtorMap.set(this, capturedNativePath2DCtor);
					canvasWebGLSetMap.set(this, instanceWebGLContexts);
					canvasBridgeMap.set(this, {
						bridge: activeBridge,
						canvasBridge,
						nativeOffscreenCtor: capturedNativeOffscreenCtor,
						nativePath2DCtor: capturedNativePath2DCtor,
						isDisposed: () => disposed,
						getLocalTransferredCanvas,
						registerCancel: registerCanvasPresenterCancel,
					});
				}
			}
			markNativePrototype(BridgedHTMLCanvasElement, 'HTMLCanvasElement');
			return BridgedHTMLCanvasElement;
		}
		class ScopedHTMLCanvasElement extends WorkerHTMLCanvasElement {
			constructor(width?: number, height?: number) {
				super(width, height);
				workerCanvasDocMap.set(this, getDocument);
				workerCanvasNativeCtorMap.set(this, capturedNativeOffscreenCtor);
				workerCanvasNativePath2DCtorMap.set(this, capturedNativePath2DCtor);
				canvasWebGLSetMap.set(this, instanceWebGLContexts);
			}
		}
		markNativePrototype(ScopedHTMLCanvasElement, 'HTMLCanvasElement');
		return ScopedHTMLCanvasElement;
	});
	defineLazyProperty(target, 'SVGElement', () => {
		markNativePrototype(VirtualSVGElement, 'SVGElement');
		return VirtualSVGElement;
	});
	defineLazyProperty(target, 'SVGSVGElement', () => {
		markNativePrototype(VirtualSVGSVGElement, 'SVGSVGElement');
		return VirtualSVGSVGElement;
	});
	defineLazyProperty(target, 'SVGPathElement', () => {
		markNativePrototype(VirtualSVGPathElement, 'SVGPathElement');
		return VirtualSVGPathElement;
	});
	defineLazyProperty(target, 'SVGGElement', () => {
		markNativePrototype(VirtualSVGGElement, 'SVGGElement');
		return VirtualSVGGElement;
	});
	defineLazyProperty(target, 'SVGDefsElement', () => {
		markNativePrototype(VirtualSVGDefsElement, 'SVGDefsElement');
		return VirtualSVGDefsElement;
	});
	defineLazyProperty(target, 'SVGUseElement', () => {
		markNativePrototype(VirtualSVGUseElement, 'SVGUseElement');
		return VirtualSVGUseElement;
	});

	defineLazyProperty(target, 'Image', () => {
		class WorkerImage extends VirtualHTMLImageElement {
			constructor(width?: number, height?: number) {
				super(getDocument(), nextNodeId(), 'img');
				if (width !== undefined) {
					this.width = width;
				}
				if (height !== undefined) {
					this.height = height;
				}
			}
		}
		markNativePrototype(WorkerImage, 'HTMLImageElement');
		markNative(WorkerImage, 'Image');
		return WorkerImage;
	});

	defineLazyProperty(target, 'createImageBitmap', () =>
		markNative(createVirtualImageBitmap, 'createImageBitmap'),
	);

	// --- Media & Streaming ---
	defineLazyProperty(target, 'HTMLMediaElement', () => {
		markNativePrototype(VirtualHTMLMediaElement, 'HTMLMediaElement');
		return VirtualHTMLMediaElement;
	});
	defineLazyProperty(target, 'HTMLVideoElement', () => {
		markNativePrototype(VirtualHTMLVideoElement, 'HTMLVideoElement');
		return VirtualHTMLVideoElement;
	});
	defineLazyProperty(target, 'HTMLAudioElement', () => {
		markNativePrototype(VirtualHTMLAudioElement, 'HTMLAudioElement');
		return VirtualHTMLAudioElement;
	});

	defineLazyProperty(target, 'Audio', () => {
		class WorkerAudio extends VirtualHTMLAudioElement {
			constructor(src?: string) {
				super(getDocument(), nextNodeId(), 'audio');
				if (mediaSession) {
					mediaBridgeByEl.set(this, mediaSession);
				}
				this.preload = 'auto';
				if (src !== undefined) {
					this.src = String(src);
				}
			}
		}
		markNativePrototype(WorkerAudio, 'HTMLAudioElement');
		markNative(WorkerAudio, 'Audio');
		return WorkerAudio;
	});

	defineLazyProperty(target, 'MediaSource', () => {
		if (bridge) {
			class BridgedMediaSource extends VirtualMediaSource {
				constructor() {
					super(bridge);
					activeMediaSources.add(this);
				}
			}
			markNativePrototype(BridgedMediaSource, 'MediaSource');
			return BridgedMediaSource;
		}
		markNativePrototype(VirtualMediaSource, 'MediaSource');
		return VirtualMediaSource;
	});
	defineLazyProperty(target, 'SourceBuffer', () => {
		markNativePrototype(VirtualSourceBuffer, 'SourceBuffer');
		return VirtualSourceBuffer;
	});

	// --- Host-bridged Web Audio ---
	const createHostDecodeFn = bridge
		? (
				_ctxId: number,
				bufferId: number,
				_data: ArrayBuffer,
			): Promise<VirtualAudioBuffer | null> =>
				new Promise((resolve) => {
					if (disposed) {
						resolve(null);
						return;
					}
					const timer = setTimeout(() => {
						pendingAudioDecodes.delete(bufferId);
						resolve(null);
					}, 15000);
					if (
						typeof (timer as unknown as { unref?: () => void }).unref ===
						'function'
					) {
						(timer as unknown as { unref: () => void }).unref();
					}
					pendingAudioDecodes.set(bufferId, { resolve, timer });
				})
		: undefined;

	const getBridgedAudioContextCtor = (): new (
		ctxOptions?: VirtualAudioContextOptions,
	) => VirtualAudioContext => {
		class BridgedAudioContext extends VirtualAudioContext {
			constructor(ctxOptions?: VirtualAudioContextOptions) {
				super({
					...ctxOptions,
					onHostCommand:
						ctxOptions?.onHostCommand ??
						(bridge ? emitMediaCommand : undefined),
					onHostDecode: ctxOptions?.onHostDecode ?? createHostDecodeFn,
				});
				activeAudioContexts.add(this);
			}

			override async close(): Promise<void> {
				activeAudioContexts.delete(this);
				return VirtualAudioContext.prototype.close.call(this);
			}
		}
		markNativePrototype(BridgedAudioContext, 'AudioContext');
		return BridgedAudioContext;
	};

	if (bridge || !('AudioContext' in target)) {
		let cachedAudioContextCtor:
			| (new (ctxOptions?: VirtualAudioContextOptions) => VirtualAudioContext)
			| null = null;
		const resolveAudioCtxCtor = () => {
			if (!cachedAudioContextCtor) {
				cachedAudioContextCtor = getBridgedAudioContextCtor();
			}
			return cachedAudioContextCtor;
		};
		defineLazyProperty(target, 'AudioContext', resolveAudioCtxCtor);
		defineLazyProperty(target, 'webkitAudioContext', resolveAudioCtxCtor);
	}
	defineLazyProperty(target, 'AudioBuffer', () => {
		markNativePrototype(VirtualAudioBuffer, 'AudioBuffer');
		return VirtualAudioBuffer;
	});
	defineLazyProperty(target, 'GainNode', () => {
		markNativePrototype(VirtualGainNode, 'GainNode');
		return VirtualGainNode;
	});
	defineLazyProperty(target, 'OscillatorNode', () => {
		markNativePrototype(VirtualOscillatorNode, 'OscillatorNode');
		return VirtualOscillatorNode;
	});
	defineLazyProperty(target, 'AudioBufferSourceNode', () => {
		markNativePrototype(VirtualAudioBufferSourceNode, 'AudioBufferSourceNode');
		return VirtualAudioBufferSourceNode;
	});
	defineLazyProperty(target, 'StereoPannerNode', () => {
		markNativePrototype(VirtualStereoPannerNode, 'StereoPannerNode');
		return VirtualStereoPannerNode;
	});
	defineLazyProperty(target, 'PannerNode', () => {
		markNativePrototype(VirtualPannerNode, 'PannerNode');
		return VirtualPannerNode;
	});
	defineLazyProperty(target, 'ScriptProcessorNode', () => {
		markNativePrototype(VirtualScriptProcessorNode, 'ScriptProcessorNode');
		return VirtualScriptProcessorNode;
	});
	defineLazyProperty(target, 'AudioProcessingEvent', () => {
		markNativePrototype(VirtualAudioProcessingEvent, 'AudioProcessingEvent');
		return VirtualAudioProcessingEvent;
	});

	defineLazyProperty(target, 'EventSource', () => {
		class ScopedEventSource extends VirtualEventSource {
			constructor(url: string | URL, init?: VirtualEventSourceInit) {
				super(url, init, options.url, options.origin, options.fetchFn, (es) => {
					activeEventSources.delete(es);
				});
				activeEventSources.add(this);
			}
		}
		markNativePrototype(ScopedEventSource, 'EventSource');
		return ScopedEventSource;
	});

	defineLazyProperty(target, 'FileReader', () => {
		markNativePrototype(VirtualFileReader, 'FileReader');
		return VirtualFileReader;
	});
	defineLazyProperty(target, 'CompressionStream', () => {
		// Keep native constructors so fetch().body and native ReadableStream work with pipeThrough.
		if (typeof globalThis.CompressionStream === 'function') {
			return globalThis.CompressionStream;
		}
		markNativePrototype(VirtualCompressionStream, 'CompressionStream');
		return VirtualCompressionStream;
	});
	defineLazyProperty(target, 'DecompressionStream', () => {
		if (typeof globalThis.DecompressionStream === 'function') {
			return globalThis.DecompressionStream;
		}
		markNativePrototype(VirtualDecompressionStream, 'DecompressionStream');
		return VirtualDecompressionStream;
	});

	// --- Observers & Platform ---
	defineLazyProperty(target, 'PerformanceObserver', () => {
		markNativePrototype(VirtualPerformanceObserver, 'PerformanceObserver');
		return VirtualPerformanceObserver;
	});
	defineLazyProperty(target, 'Notification', () => {
		const ctor = createNotificationClass('default');
		markNativePrototype(ctor, 'Notification');
		return ctor;
	});
	defineLazyProperty(target, 'ReportingObserver', () => {
		if (!reportingHub) {
			reportingHub = new VirtualReportingHub();
		}
		const ctor = createReportingObserverClass(reportingHub);
		markNativePrototype(ctor, 'ReportingObserver');
		return ctor;
	});
	defineLazyProperty(target, 'VisualViewport', () => {
		markNativePrototype(VirtualVisualViewport, 'VisualViewport');
		return VirtualVisualViewport;
	});
	defineLazyProperty(
		target,
		'visualViewport',
		() => {
			markNativePrototype(VirtualVisualViewport, 'VisualViewport');
			return new VirtualVisualViewport(
				() => {
					const w = Number(target.innerWidth);
					return Number.isFinite(w) && w > 0 ? w : 1280;
				},
				() => {
					const h = Number(target.innerHeight);
					return Number.isFinite(h) && h > 0 ? h : 720;
				},
			);
		},
		true,
	);
	defineLazyProperty(target, 'FontFace', () => {
		markNativePrototype(VirtualFontFace, 'FontFace');
		return VirtualFontFace;
	});
	defineLazyProperty(target, 'FontFaceSet', () => {
		markNativePrototype(VirtualFontFaceSet, 'FontFaceSet');
		return VirtualFontFaceSet;
	});
	defineLazyProperty(target, 'CSSStyleSheet', () => {
		markNativePrototype(VirtualCSSStyleSheet, 'CSSStyleSheet');
		return VirtualCSSStyleSheet;
	});
	defineLazyProperty(target, 'CSS', () => {
		markNativeObject(VirtualCSS, 'CSS');
		return VirtualCSS;
	});
	defineLazyProperty(target, 'Selection', () => {
		markNativePrototype(VirtualSelection, 'Selection');
		return VirtualSelection;
	});
	defineLazyProperty(target, 'Range', () => {
		markNativePrototype(VirtualRange, 'Range');
		return VirtualRange;
	});
	defineLazyProperty(target, 'TreeWalker', () => {
		markNativePrototype(VirtualTreeWalker, 'TreeWalker');
		return VirtualTreeWalker;
	});
	defineLazyProperty(target, 'NodeIterator', () => {
		markNativePrototype(VirtualNodeIterator, 'NodeIterator');
		return VirtualNodeIterator;
	});
	defineLazyProperty(target, 'XPathResult', () => {
		markNativePrototype(VirtualXPathResult, 'XPathResult');
		return VirtualXPathResult;
	});

	// --- Navigator extensions ---
	const nav = target.navigator;
	if (nav && typeof nav === 'object') {
		const navigatorTarget = nav as Record<string, unknown>;

		defineLazyProperty(
			navigatorTarget,
			'geolocation',
			() => {
				markNativePrototype(VirtualGeolocation, 'Geolocation');
				return new VirtualGeolocation();
			},
			true,
		);
		defineLazyProperty(
			navigatorTarget,
			'mediaDevices',
			() => {
				markNativePrototype(VirtualMediaDevices, 'MediaDevices');
				return new VirtualMediaDevices();
			},
			true,
		);
		defineLazyProperty(
			navigatorTarget,
			'storage',
			() => {
				markNativePrototype(VirtualStorageManager, 'StorageManager');
				return new VirtualStorageManager();
			},
			true,
		);
		defineLazyProperty(
			navigatorTarget,
			'wakeLock',
			() => {
				markNativePrototype(VirtualWakeLock, 'WakeLock');
				if (!wakeLockInstance) {
					wakeLockInstance = new VirtualWakeLock();
				}
				return wakeLockInstance;
			},
			true,
		);
		defineLazyProperty(
			navigatorTarget,
			'vibrate',
			() =>
				markNative(
					(_pattern: number | number[]): boolean => false,
					'vibrate',
					1,
				),
			true,
		);
		defineLazyProperty(
			navigatorTarget,
			'getBattery',
			() =>
				markNative(
					async (): Promise<VirtualBatteryManager> => {
						markNativePrototype(VirtualBatteryManager, 'BatteryManager');
						if (!batteryInstance) {
							batteryInstance = new VirtualBatteryManager();
						}
						return batteryInstance;
					},
					'getBattery',
					0,
				),
			true,
		);
		defineLazyProperty(
			navigatorTarget,
			'credentials',
			() => {
				markNativePrototype(
					VirtualCredentialsContainer,
					'CredentialsContainer',
				);
				return new VirtualCredentialsContainer();
			},
			true,
		);
		defineLazyProperty(
			navigatorTarget,
			'serviceWorker',
			() => {
				markNativePrototype(
					VirtualServiceWorkerContainer,
					'ServiceWorkerContainer',
				);
				if (!serviceWorkerContainer) {
					serviceWorkerContainer = new VirtualServiceWorkerContainer({
						origin: options.origin,
						getUrl: () => {
							const doc = target.document as
								{ baseURI?: string; URL?: string } | undefined;
							return doc?.baseURI || doc?.URL || options.url;
						},
						fetchFn: options.fetchFn,
						getCaches: () => target.caches,
						getTarget: () => target,
					});
				}
				return serviceWorkerContainer;
			},
			true,
		);
		defineLazyProperty(
			navigatorTarget,
			'connection',
			() => {
				markNativePrototype(VirtualNetworkInformation, 'NetworkInformation');
				return new VirtualNetworkInformation();
			},
			true,
		);
		defineLazyProperty(navigatorTarget, 'deviceMemory', () => 8, true);
		defineLazyProperty(navigatorTarget, 'pdfViewerEnabled', () => true, true);
	}

	return {
		releaseCanvas(nodeId: number): void {
			transferredCanvases.delete(nodeId);
			const curDoc = getDocument();
			if (curDoc) {
				releaseWorkerCanvas(curDoc, nodeId);
			}
		},
		dispose(): void {
			if (disposed) return;
			disposed = true;
			for (const ref of activeCanvasPresenterCancels) {
				const cancel = ref.deref();
				if (!cancel) continue;
				try {
					cancel();
				} catch {
					// Ignore cancel errors during teardown.
				}
			}
			activeCanvasPresenterCancels.clear();
			for (const ref of instanceWebGLContexts) {
				const ctx = ref.deref();
				if (ctx) {
					loseNativeWebGLContext(ctx);
				}
			}
			instanceWebGLContexts.clear();
			for (const pending of pendingAudioDecodes.values()) {
				clearTimeout(pending.timer);
				pending.resolve(null);
			}
			pendingAudioDecodes.clear();
			if (activeAudioContexts.size > 0) {
				const ctxs = new Array<
					typeof activeAudioContexts extends Set<infer T> ? T : never
				>(activeAudioContexts.size);
				let idx = 0;
				for (const ctx of activeAudioContexts) ctxs[idx++] = ctx;
				for (let i = 0; i < ctxs.length; i++) {
					try {
						const result = ctxs[i].close();
						if (result && typeof result.catch === 'function') {
							result.catch(() => {});
						}
					} catch {
						// Ignore audio context close errors during teardown.
					}
				}
			}
			activeAudioContexts.clear();
			if (mediaSession) {
				mediaSession.disposed = true;
				mediaSession.elementsByNodeId.clear();
			}
			mediaEventUnsub?.();
			mediaEventUnsub = null;
			canvasTransferUnsub?.();
			canvasTransferUnsub = null;
			transferredCanvases.clear();
			revokedObjectUrls.clear();
			for (const ms of activeMediaSources) {
				try {
					ms._disposeBridge();
				} catch {
					// Ignore media source dispose errors during teardown.
				}
			}
			activeMediaSources.clear();
			if (activeEventSources.size > 0) {
				const sources = new Array<
					typeof activeEventSources extends Set<infer T> ? T : never
				>(activeEventSources.size);
				let idx = 0;
				for (const es of activeEventSources) sources[idx++] = es;
				for (let i = 0; i < sources.length; i++) {
					try {
						sources[i].close();
					} catch {
						// Ignore errors during teardown.
					}
				}
			}
			activeEventSources.clear();
			if (wakeLockInstance) {
				void wakeLockInstance.releaseAll().catch(() => {});
				wakeLockInstance = null;
			}
			if (serviceWorkerContainer) {
				serviceWorkerContainer._dispose();
				serviceWorkerContainer = null;
			}
			batteryInstance = null;
			reportingHub = null;
			fallbackDoc = null;
			rawTargetDoc = null;
		},
	};
}

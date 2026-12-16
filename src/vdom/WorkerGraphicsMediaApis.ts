// Lazily installs Canvas 2D, OffscreenCanvas, WebGL/WebGL2, SVG, MediaSource,
// HTMLMediaElement, EventSource, FileReader, observers, DOM traversal, and
// Navigator extensions onto a Worker-DOM realm target object.
// All properties use Object.defineProperty getters so boot overhead is zero
// until a page script accesses an API.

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
} from './mdnCanvasGraphics';
import {
	VirtualCSS,
	VirtualCSSStyleSheet,
	VirtualFontFace,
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
	VirtualDocument,
	VirtualElement,
	VirtualEvent,
	VirtualEventTarget,
	type VirtualNode,
} from './VirtualDOM';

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
}

export interface WorkerGraphicsMediaApisHandle {
	dispose(): void;
}

// ---------------------------------------------------------------------------
// Lazy property helper
// ---------------------------------------------------------------------------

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

class WorkerHTMLCanvasElement extends VirtualHTMLCanvasElement {
	private _glCtx:
		VirtualWebGLRenderingContext | VirtualWebGL2RenderingContext | null = null;
	private _ctxType: string | null = null;
	private _nativeOffscreen: OffscreenCanvas | null = null;
	private _nativeCtx: unknown = null;
	private _isWorkerNativeOffscreen = false;
	private _presentDirty = false;
	private _presentRafId: number | null = null;
	private _presentRafCancel: (() => void) | null = null;

	private _getTransferredOffscreen(): OffscreenCanvas | null {
		const entry = canvasBridgeMap.get(this);
		if (!entry || entry.isDisposed()) return null;
		const rawNodeId = (this as unknown as { nodeId?: unknown }).nodeId;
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

	private _scheduleBitmapPresent(): void {
		if (!this._isWorkerNativeOffscreen) return;
		this._presentDirty = true;
		if (this._presentRafId !== null) return;
		const entry = canvasBridgeMap.get(this);
		if (!entry || entry.isDisposed()) return;
		const targetBridge = entry.canvasBridge ?? entry.bridge;
		if (typeof targetBridge.presentBitmap !== 'function') return;

		const flush = (): void => {
			this._presentRafId = null;
			this._presentRafCancel = null;
			if (!this._presentDirty || !this._isWorkerNativeOffscreen) return;
			const currentEntry = canvasBridgeMap.get(this);
			if (!currentEntry || currentEntry.isDisposed()) return;
			const presenterBridge = currentEntry.canvasBridge ?? currentEntry.bridge;
			if (typeof presenterBridge.presentBitmap !== 'function') return;
			const rawNodeId = (this as unknown as { nodeId?: unknown }).nodeId;
			if (
				typeof rawNodeId !== 'number' ||
				!Number.isFinite(rawNodeId) ||
				rawNodeId <= 0
			) {
				return;
			}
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
		};

		if (typeof globalThis.requestAnimationFrame === 'function') {
			const id = globalThis.requestAnimationFrame(() => flush());
			this._presentRafId = id;
			this._presentRafCancel = () => {
				if (typeof globalThis.cancelAnimationFrame === 'function') {
					globalThis.cancelAnimationFrame(id);
				}
			};
		} else {
			const timer = setTimeout(() => flush(), 0);
			this._presentRafId = timer as unknown as number;
			this._presentRafCancel = () => clearTimeout(timer);
		}
		entry.registerCancel?.(() => {
			this._presentDirty = false;
			this._presentRafCancel?.();
			this._presentRafId = null;
			this._presentRafCancel = null;
		});
	}

	private _attachDirtyFramePresenter(nativeCtx: unknown): void {
		if (!nativeCtx || typeof nativeCtx !== 'object') return;
		const ctxObj = nativeCtx as Record<string, unknown>;
		const schedulePresent = (): void => {
			this._scheduleBitmapPresent();
		};
		for (const method of NATIVE_CANVAS_DRAW_METHODS) {
			const orig = ctxObj[method];
			if (typeof orig !== 'function') continue;
			try {
				Object.defineProperty(ctxObj, method, {
					configurable: true,
					writable: true,
					value: function wrappedPresentDraw(
						this: unknown,
						...args: unknown[]
					): unknown {
						const res = (orig as (...a: unknown[]) => unknown).apply(
							this,
							args,
						);
						schedulePresent();
						return res;
					},
				});
			} catch {
				// Ignore non-configurable properties on native context objects.
			}
		}
	}

	override get width(): number {
		return super.width;
	}

	override set width(value: number) {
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
			return this._nativeCtx as AnyCanvasContext;
		}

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
					options as never,
				);
				if (!nativeCtx && contextId === 'experimental-webgl') {
					nativeCtx = transferred.getContext('webgl', options as never);
				}
				if (nativeCtx) {
					this._ctxType = normalizedType;
					this._nativeOffscreen = transferred;
					this._nativeCtx = nativeCtx;
					this._isWorkerNativeOffscreen = false;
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
				entry?.nativeOffscreenCtor,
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
							options as never,
						);
						if (!nativeCtx && contextId === 'experimental-webgl') {
							nativeCtx = workerOffscreen.getContext('webgl', options as never);
						}
						if (nativeCtx) {
							this._ctxType = normalizedType;
							this._nativeOffscreen = workerOffscreen;
							this._nativeCtx = nativeCtx;
							this._isWorkerNativeOffscreen = true;
							this._attachDirtyFramePresenter(nativeCtx);
							return nativeCtx as unknown as AnyCanvasContext;
						}
					}
				} catch {
					// Fall back to virtual context if Worker-native OffscreenCanvas fails.
				}
			}
		}

		if (contextId === '2d') {
			this._ctxType = '2d';
			return VirtualHTMLCanvasElement.prototype.getContext.call(
				this,
				'2d',
				options,
			);
		}
		if (contextId === 'webgl' || contextId === 'experimental-webgl') {
			this._ctxType = 'webgl';
			if (!this._glCtx) {
				this._glCtx = new VirtualWebGLRenderingContext(this, options);
			}
			return this._glCtx;
		}
		if (contextId === 'webgl2') {
			this._ctxType = 'webgl2';
			if (!this._glCtx) {
				this._glCtx = new VirtualWebGL2RenderingContext(this, options);
			}
			return this._glCtx;
		}
		return null;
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

class WorkerOffscreenCanvas extends VirtualOffscreenCanvas {
	private _glCtx:
		VirtualWebGLRenderingContext | VirtualWebGL2RenderingContext | null = null;
	private _ctxType: string | null = null;
	private _nativeOffscreen: OffscreenCanvas | null = null;
	private _nativeCtx: unknown = null;
	private _usedVirtualFallback = false;

	constructor(width = 0, height = 0) {
		const w = Math.max(0, Math.trunc(Number(width) || 0));
		const h = Math.max(0, Math.trunc(Number(height) || 0));
		super(w, h);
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
					virtualOffscreenWidthDesc?.get?.call(this) ??
						Math.max(0, Math.trunc(Number(value) || 0)),
				);
			} catch {
				// Ignore if backing native OffscreenCanvas cannot be resized.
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
						Math.max(0, Math.trunc(Number(value) || 0)),
				);
			} catch {
				// Ignore if backing native OffscreenCanvas cannot be resized.
			}
		}
	}

	override getPixelBuffer(): Uint8ClampedArray {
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
			return this._nativeCtx as AnyCanvasContext;
		}

		if (
			this._nativeOffscreen &&
			typeof this._nativeOffscreen.getContext === 'function'
		) {
			try {
				let nativeCtx: unknown = this._nativeOffscreen.getContext(
					contextId as '2d',
					options as never,
				);
				if (!nativeCtx && contextId === 'experimental-webgl') {
					nativeCtx = this._nativeOffscreen.getContext(
						'webgl',
						options as never,
					);
				}
				if (nativeCtx) {
					this._ctxType = normalizedType;
					this._nativeCtx = nativeCtx;
					this._usedVirtualFallback = false;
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

	if (isPixelSource(image)) {
		srcWidth = Math.max(0, Math.trunc(image.width));
		srcHeight = Math.max(0, Math.trunc(image.height));
		srcPixels = image.getPixelBuffer();
	} else if (image instanceof VirtualImageData) {
		srcWidth = image.width;
		srcHeight = image.height;
		srcPixels = image.data;
	} else {
		const like = image as ImageBitmapSourceLike;
		srcWidth = Math.max(0, Math.trunc(like.naturalWidth || like.width || 1));
		srcHeight = Math.max(0, Math.trunc(like.naturalHeight || like.height || 1));
		if (like.data instanceof Uint8ClampedArray) {
			srcPixels = like.data;
		}
	}

	const hasCrop =
		typeof sxOrOptions === 'number' &&
		typeof sy === 'number' &&
		typeof sw === 'number' &&
		typeof sh === 'number';

	const cropX = hasCrop ? Math.max(0, Math.trunc(sxOrOptions)) : 0;
	const cropY = hasCrop ? Math.max(0, Math.trunc(sy)) : 0;
	const outWidth = Math.max(
		1,
		Math.trunc(opts?.resizeWidth ?? (hasCrop ? Math.abs(sw) : srcWidth || 1)),
	);
	const outHeight = Math.max(
		1,
		Math.trunc(opts?.resizeHeight ?? (hasCrop ? Math.abs(sh) : srcHeight || 1)),
	);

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
			if (index < 0 || index >= ranges.length) {
				throw new VirtualDOMException(
					`Index ${index} is out of bounds.`,
					'IndexSizeError',
				);
			}
			return ranges[index][0];
		},
		end(index: number): number {
			if (index < 0 || index >= ranges.length) {
				throw new VirtualDOMException(
					`Index ${index} is out of bounds.`,
					'IndexSizeError',
				);
			}
			return ranges[index][1];
		},
	};
}

export class VirtualSourceBuffer extends VirtualEventTarget {
	mode: 'segments' | 'sequence' = 'segments';
	timestampOffset = 0;
	appendWindowStart = 0;
	appendWindowEnd = Infinity;

	onupdatestart: ((ev: VirtualEvent) => void) | null = null;
	onupdate: ((ev: VirtualEvent) => void) | null = null;
	onupdateend: ((ev: VirtualEvent) => void) | null = null;
	onerror: ((ev: VirtualEvent) => void) | null = null;
	onabort: ((ev: VirtualEvent) => void) | null = null;

	readonly _sbId: number;
	private _updating = false;
	private _mimeType: string;
	private _ranges: Array<[number, number]> = [];
	private _totalBytes = 0;
	private _bridge: WorkerMediaBridge | null = null;
	private _msId = 0;
	private _bridgeUnsub: (() => void) | null = null;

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
					this._ranges = (ev.buffered as Array<[number, number]>).map(
						([s, e]) => [Number(s), Number(e)],
					);
				}
				const evType = String(ev.type ?? '');
				switch (evType) {
					case 'updatestart':
						this._updating = true;
						this._emit('updatestart');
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
						this._emit('error');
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
		if (this._bridge) {
			const copy =
				data instanceof ArrayBuffer
					? new Uint8Array(data.slice(0))
					: new Uint8Array(
							new Uint8Array(data.buffer, data.byteOffset, data.byteLength),
						);
			this._updating = true;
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
				const endSec = Math.max(0.1, this._totalBytes / 16000);
				this._ranges = [[this.appendWindowStart, endSec]];
			}
			this._updating = false;
			this._emit('update');
			this._emit('updateend');
		});
	}

	abort(): void {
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
		if (start < 0 || end <= start || !Number.isFinite(start)) {
			throw new TypeError('Invalid remove range.');
		}
		if (this._bridge) {
			this._updating = true;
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
			this._ranges = this._ranges.filter(([s, e]) => e <= start || s >= end);
			this._updating = false;
			this._emit('update');
			this._emit('updateend');
		});
	}

	changeType(type: string): void {
		if (!type || !VirtualMediaSource.isTypeSupported(type)) {
			throw new VirtualDOMException(
				`The type provided ('${String(type)}') is unsupported.`,
				'NotSupportedError',
			);
		}
		this._mimeType = type;
		if (this._bridge) {
			this._bridge.sendMediaCommand({
				type: 'ms_change_type',
				msId: this._msId,
				sbId: this._sbId,
				mimeType: type,
			});
		}
	}
}

export class VirtualSourceBufferList
	extends VirtualEventTarget
	implements Iterable<VirtualSourceBuffer>
{
	onaddsourcebuffer: ((ev: VirtualEvent) => void) | null = null;
	onremovesourcebuffer: ((ev: VirtualEvent) => void) | null = null;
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
		this.onaddsourcebuffer?.(ev);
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
		this.onremovesourcebuffer?.(ev);
		this.dispatchEvent(ev);
		return true;
	}

	[Symbol.iterator](): Iterator<VirtualSourceBuffer> {
		return this._items[Symbol.iterator]();
	}
}

const MSE_CONTAINER_MIME_RE =
	/^(video|audio)\/(mp4|webm|ogg|mpeg|aac|flac|wav)$/i;
const MSE_VIDEO_CODECS_MP4_RE =
	/^(avc[13]\.[0-9a-f]{4,6}|h264|vp0?9(?:\.[0-9]+)*|av0?1(?:\.[0-9A-Za-z]+)*|hev1\.[0-9A-Za-z.]+|hvc1\.[0-9A-Za-z.]+|mp4v\.[0-9A-Za-z.]+)$/i;
const MSE_AUDIO_CODECS_MP4_RE =
	/^(mp4a(?:\.[0-9a-f]+)*|aac|opus|flac|ac-3|ec-3|alac|mp3)$/i;
const MSE_VIDEO_CODECS_WEBM_RE =
	/^(vp8(?:\.[0-9]+)*|vp0?9(?:\.[0-9]+)*|av0?1(?:\.[0-9A-Za-z]+)*)$/i;
const MSE_AUDIO_CODECS_WEBM_RE = /^(opus|vorbis)$/i;
const MSE_VIDEO_CODECS_OGG_RE = /^(theora|vp8)$/i;
const MSE_AUDIO_CODECS_OGG_RE = /^(vorbis|opus|flac)$/i;
const MSE_AUDIO_CODECS_STANDALONE_RE =
	/^(mp4a(?:\.[0-9a-f]+)*|aac|mp3|mpeg|flac|opus|pcm)$/i;

function isSupportedMseMime(mimeType: string): boolean {
	if (typeof mimeType !== 'string') return false;
	const trimmed = mimeType.trim();
	if (!trimmed) return false;
	const semiIdx = trimmed.indexOf(';');
	const essence = (semiIdx === -1 ? trimmed : trimmed.slice(0, semiIdx)).trim();
	const containerMatch = MSE_CONTAINER_MIME_RE.exec(essence);
	if (!containerMatch) return false;
	if (semiIdx === -1) return true;

	const kind = containerMatch[1].toLowerCase();
	const subtype = containerMatch[2].toLowerCase();
	const rawParams = trimmed.slice(semiIdx + 1).trim();
	if (!rawParams) return false;

	const parts = rawParams.split(';');
	for (const part of parts) {
		const eqIdx = part.indexOf('=');
		if (eqIdx === -1) return false;
		const key = part.slice(0, eqIdx).trim().toLowerCase();
		let val = part.slice(eqIdx + 1).trim();
		if (
			(val.startsWith('"') && val.endsWith('"')) ||
			(val.startsWith("'") && val.endsWith("'"))
		) {
			val = val.slice(1, -1).trim();
		}
		if (key !== 'codecs') continue;
		if (!val) return false;
		const codecs = val.split(',').map((c) => c.trim());
		if (codecs.some((c) => !c)) return false;
		for (const codec of codecs) {
			if (subtype === 'mp4') {
				const ok =
					kind === 'video'
						? MSE_VIDEO_CODECS_MP4_RE.test(codec) ||
							MSE_AUDIO_CODECS_MP4_RE.test(codec)
						: MSE_AUDIO_CODECS_MP4_RE.test(codec);
				if (!ok) return false;
			} else if (subtype === 'webm') {
				const ok =
					kind === 'video'
						? MSE_VIDEO_CODECS_WEBM_RE.test(codec) ||
							MSE_AUDIO_CODECS_WEBM_RE.test(codec)
						: MSE_AUDIO_CODECS_WEBM_RE.test(codec);
				if (!ok) return false;
			} else if (subtype === 'ogg') {
				const ok =
					kind === 'video'
						? MSE_VIDEO_CODECS_OGG_RE.test(codec) ||
							MSE_AUDIO_CODECS_OGG_RE.test(codec)
						: MSE_AUDIO_CODECS_OGG_RE.test(codec);
				if (!ok) return false;
			} else {
				if (kind !== 'audio' || !MSE_AUDIO_CODECS_STANDALONE_RE.test(codec)) {
					return false;
				}
			}
		}
	}
	return true;
}

export class VirtualMediaSource extends VirtualEventTarget {
	static readonly canConstructInDedicatedWorker = true;

	static isTypeSupported(mimeType: string): boolean {
		return isSupportedMseMime(mimeType);
	}

	readonly _msId: number;
	readonly sourceBuffers = new VirtualSourceBufferList();
	readonly activeSourceBuffers = new VirtualSourceBufferList();

	onsourceopen: ((ev: VirtualEvent) => void) | null = null;
	onsourceended: ((ev: VirtualEvent) => void) | null = null;
	onsourceclose: ((ev: VirtualEvent) => void) | null = null;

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
					this.onsourceopen?.(e);
					this.dispatchEvent(e);
				} else if (evType === 'sourceended') {
					if (this._endedFired) return;
					this._endedFired = true;
					const e = new VirtualEvent('sourceended');
					this.onsourceended?.(e);
					this.dispatchEvent(e);
				} else if (evType === 'sourceclose') {
					const e = new VirtualEvent('sourceclose');
					this.onsourceclose?.(e);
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
		if (!mimeType || !VirtualMediaSource.isTypeSupported(mimeType)) {
			throw new VirtualDOMException(
				`The type provided ('${String(mimeType)}') is unsupported.`,
				'NotSupportedError',
			);
		}
		if (this._readyState === 'closed') {
			this._readyState = 'open';
		}
		const sb = new VirtualSourceBuffer(
			mimeType,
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
			this.onsourceended?.(ev);
			this.dispatchEvent(ev);
		}
	}

	setLiveSeekableRange(start: number, end: number): void {
		if (start < 0 || start > end) {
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

let mediaProtoHooksInstalled = false;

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
		const session = getMediaSessionForEl(el);
		if (!session || el.nodeId <= 0) return;
		const state = syncedMediaStateByEl.get(el);
		if (state) {
			state.currentTime = 0;
			state.ended = false;
			state.readyState = 0;
			state.buffered = [];
		}
		const ms = resolveMediaSourceByUrl(rawValue);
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
		origSetAttr.call(this, name, value);
		if (!insideSrcSetter && String(name).toLowerCase() === 'src') {
			dispatchSrcUpdate(this, String(value));
		}
	};

	proto.removeAttribute = function removeAttribute(
		this: VirtualHTMLMediaElement,
		name: string,
	): void {
		origRemoveAttr.call(this, name);
		if (!insideSrcSetter && String(name).toLowerCase() === 'src') {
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
			state.readyState = 0;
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
const canvasBridgeMap = new WeakMap<
	object,
	{
		bridge: WorkerMediaBridge;
		canvasBridge?: WorkerCanvasBridge;
		nativeOffscreenCtor?: typeof OffscreenCanvas | null;
		isDisposed: () => boolean;
		getLocalTransferredCanvas?: (nodeId: number) => OffscreenCanvas | null;
		registerCancel?: (cancel: () => void) => void;
	}
>();
const canvasFlushPending = new WeakSet<object>();
let canvasProtoHooksInstalled = false;

function scheduleCanvasFrameFlush(
	canvas: VirtualCanvasPixelSource,
	bridge: WorkerMediaBridge,
	isDisposed: () => boolean,
): void {
	if (typeof bridge.sendCanvasFrame !== 'function') return;
	const rawNodeId = (canvas as unknown as { nodeId?: unknown }).nodeId;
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
		const nId = (canvas as unknown as { nodeId?: unknown }).nodeId;
		if (typeof nId !== 'number' || !Number.isFinite(nId) || nId <= 0) return;
		const cw = canvas.width | 0;
		const ch = canvas.height | 0;
		if (cw <= 0 || ch <= 0 || cw * ch > MAX_CANVAS_FRAME_PIXELS) return;
		const expectedBytes = cw * ch * 4;
		const pixels = canvas.getPixelBuffer();
		if (!pixels || pixels.byteLength < expectedBytes) return;
		const copy = new Uint8Array(expectedBytes);
		copy.set(pixels.subarray(0, expectedBytes));
		bridge.sendCanvasFrame(nId, cw, ch, copy);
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
		(ctxProto as unknown as Record<string, unknown>)[method] = function wrapped(
			this: VirtualCanvasRenderingContext2D,
			...args: unknown[]
		): unknown {
			const res = orig.apply(this, args);
			const entry = canvasBridgeMap.get(this.canvas);
			if (entry && !entry.isDisposed()) {
				scheduleCanvasFrameFlush(this.canvas, entry.bridge, entry.isDisposed);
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

	onopen: ((ev: VirtualEvent) => void) | null = null;
	onmessage: ((ev: VirtualMessageEvent) => void) | null = null;
	onerror: ((ev: VirtualEvent) => void) | null = null;

	private _readyState: 0 | 1 | 2 = 0;
	private _abortController: AbortController | null = null;
	private _lastEventId = '';
	private _origin: string;
	private _fetchFn: typeof fetch | undefined;
	private _onCloseCallback?: (instance: VirtualEventSource) => void;

	constructor(
		url: string | URL,
		init: VirtualEventSourceInit = {},
		baseUrl = 'about:blank',
		origin = 'null',
		fetchFn?: typeof fetch,
		onCloseCallback?: (instance: VirtualEventSource) => void,
	) {
		super();
		let resolved: string;
		try {
			resolved = new URL(String(url), baseUrl).href;
		} catch {
			resolved = String(url);
		}
		this.url = resolved;
		this.withCredentials = Boolean(init.withCredentials);
		this._origin = origin;
		this._fetchFn = fetchFn;
		this._onCloseCallback = onCloseCallback;

		void this._connect();
	}

	get readyState(): 0 | 1 | 2 {
		return this._readyState;
	}

	close(): void {
		if (this._readyState === 2) return;
		this._readyState = 2;
		if (this._abortController) {
			this._abortController.abort();
			this._abortController = null;
		}
		this._onCloseCallback?.(this);
	}

	private _isClosed(): boolean {
		return this._readyState === 2;
	}

	private _fireError(): void {
		const ev = new VirtualEvent('error');
		this.onerror?.(ev);
		this.dispatchEvent(ev);
	}

	private _fireOpen(): void {
		const ev = new VirtualEvent('open');
		this.onopen?.(ev);
		this.dispatchEvent(ev);
	}

	private _dispatchSseEvent(eventType: string, data: string): void {
		const ev = new VirtualMessageEvent(eventType, {
			data,
			origin: this._origin,
			lastEventId: this._lastEventId,
		});
		if (eventType === 'message') {
			this.onmessage?.(ev);
		}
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

			if (this._readyState === 2) return;
			if (!response.ok || !response.body) {
				this._readyState = 2;
				this._fireError();
				return;
			}

			this._readyState = 1;
			this._fireOpen();

			const reader = response.body.getReader();
			const decoder = new TextDecoder('utf-8');
			let buffer = '';
			let eventType = 'message';
			let dataLines: string[] = [];

			const flushEvent = (): void => {
				if (dataLines.length === 0) {
					eventType = 'message';
					return;
				}
				const payload = dataLines.join('\n');
				const type = eventType || 'message';
				eventType = 'message';
				dataLines = [];
				this._dispatchSseEvent(type, payload);
			};

			while (this._readyState === 1) {
				const { done, value } = await reader.read();
				if (done) break;
				buffer += decoder.decode(value, { stream: true });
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
					}
				}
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
			this._onCloseCallback?.(this);
		}
	}
}

// ---------------------------------------------------------------------------
// VisualViewport
// ---------------------------------------------------------------------------

export class VirtualVisualViewport extends VirtualEventTarget {
	offsetLeft = 0;
	offsetTop = 0;
	pageLeft = 0;
	pageTop = 0;
	scale = 1;

	onresize: ((ev: VirtualEvent) => void) | null = null;
	onscroll: ((ev: VirtualEvent) => void) | null = null;
	onscrollend: ((ev: VirtualEvent) => void) | null = null;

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
	ondevicechange: ((ev: VirtualEvent) => void) | null = null;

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

	onchargingchange: ((ev: VirtualEvent) => void) | null = null;
	onchargingtimechange: ((ev: VirtualEvent) => void) | null = null;
	ondischargingtimechange: ((ev: VirtualEvent) => void) | null = null;
	onlevelchange: ((ev: VirtualEvent) => void) | null = null;
}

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

export class VirtualServiceWorkerRegistration extends VirtualEventTarget {
	readonly scope: string;
	readonly active = null;
	readonly installing = null;
	readonly waiting = null;
	readonly updateViaCache = 'imports';
	onupdatefound: ((ev: VirtualEvent) => void) | null = null;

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

	constructor(scope: string) {
		super();
		this.scope = scope;
	}

	async update(): Promise<this> {
		return this;
	}

	async unregister(): Promise<boolean> {
		return false;
	}

	async showNotification(): Promise<void> {}

	async getNotifications(): Promise<unknown[]> {
		return [];
	}
}

export class VirtualServiceWorkerContainer extends VirtualEventTarget {
	readonly controller = null;
	oncontrollerchange: ((ev: VirtualEvent) => void) | null = null;
	onmessage: ((ev: VirtualMessageEvent) => void) | null = null;
	onmessageerror: ((ev: VirtualMessageEvent) => void) | null = null;

	private _defaultScope: string;
	private _readyPromise: Promise<VirtualServiceWorkerRegistration> | null =
		null;

	constructor(origin: string) {
		super();
		this._defaultScope =
			origin && origin !== 'null' ? `${origin.replace(/\/+$/, '')}/` : '/';
	}

	get ready(): Promise<VirtualServiceWorkerRegistration> {
		if (!this._readyPromise) {
			this._readyPromise = Promise.resolve(
				new VirtualServiceWorkerRegistration(this._defaultScope),
			);
		}
		return this._readyPromise;
	}

	async register(
		_scriptURL: string | URL,
		options?: { scope?: string },
	): Promise<VirtualServiceWorkerRegistration> {
		const scope = options?.scope
			? new URL(options.scope, this._defaultScope).href
			: this._defaultScope;
		return new VirtualServiceWorkerRegistration(scope);
	}

	async getRegistration(
		_clientURL?: string | URL,
	): Promise<VirtualServiceWorkerRegistration | undefined> {
		return undefined;
	}

	async getRegistrations(): Promise<VirtualServiceWorkerRegistration[]> {
		return [];
	}

	startMessages(): void {
		// No-op in worker realm.
	}
}

export class VirtualNetworkInformation extends VirtualEventTarget {
	readonly effectiveType = '4g';
	readonly downlink = 10;
	readonly rtt = 50;
	readonly saveData = false;
	readonly type = 'wifi';
	onchange: ((ev: VirtualEvent) => void) | null = null;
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
	const capturedNativeOffscreenCtor = getNativeOffscreenCanvasCtor();
	let disposed = false;
	let fallbackDoc: VirtualDocument | null = null;
	let rawTargetDoc: VirtualDocument | null = null;
	let fallbackNodeId = 1_000_000;
	let reportingHub: VirtualReportingHub | null = null;
	let wakeLockInstance: VirtualWakeLock | null = null;
	let batteryInstance: VirtualBatteryManager | null = null;
	const activeEventSources = new Set<VirtualEventSource>();
	const activeMediaSources = new Set<VirtualMediaSource>();
	const activeAudioContexts = new Set<VirtualAudioContext>();
	const activeCanvasPresenterCancels = new Set<() => void>();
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
		activeCanvasPresenterCancels.add(cancel);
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

	if (bridge) {
		ensureMediaProtoHooksInstalled();
		if (typeof bridge.sendCanvasFrame === 'function') {
			ensureCanvasProtoHooksInstalled();
		}
		if (typeof bridge.onCanvasTransfer === 'function') {
			canvasTransferUnsub = bridge.onCanvasTransfer((nodeId, offscreen) => {
				if (disposed) return;
				if (Number.isFinite(nodeId) && nodeId > 0 && offscreen) {
					transferredCanvases.set(nodeId, offscreen);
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
						typeof ev.sampleRate === 'number' &&
						typeof ev.numberOfChannels === 'number'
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
					state.buffered = (incoming.buffered as Array<[number, number]>).map(
						([s, e]) => [Number(s), Number(e)],
					);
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
			const handler = (el as unknown as Record<string, unknown>)[`on${evType}`];
			if (typeof handler === 'function') {
				(handler as (e: VirtualEvent) => void).call(el, vEv);
			}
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
								: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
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
	defineLazyProperty(target, 'CanvasRenderingContext2D', () => {
		markNativePrototype(
			VirtualCanvasRenderingContext2D,
			'CanvasRenderingContext2D',
		);
		return VirtualCanvasRenderingContext2D;
	});
	defineLazyProperty(target, 'OffscreenCanvas', () => {
		class ScopedOffscreenCanvas extends WorkerOffscreenCanvas {}
		workerOffscreenCtors.add(ScopedOffscreenCanvas);
		capturedOffscreenCtorMap.set(
			ScopedOffscreenCanvas,
			capturedNativeOffscreenCtor,
		);
		markNativePrototype(ScopedOffscreenCanvas, 'OffscreenCanvas');
		return ScopedOffscreenCanvas;
	});
	defineLazyProperty(target, 'ImageData', () => {
		markNativePrototype(VirtualImageData, 'ImageData');
		return VirtualImageData;
	});
	defineLazyProperty(target, 'Path2D', () => {
		markNativePrototype(VirtualPath2D, 'Path2D');
		return VirtualPath2D;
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
	defineLazyProperty(target, 'WebGLRenderingContext', () => {
		markNativePrototype(VirtualWebGLRenderingContext, 'WebGLRenderingContext');
		return VirtualWebGLRenderingContext;
	});
	defineLazyProperty(target, 'WebGL2RenderingContext', () => {
		markNativePrototype(
			VirtualWebGL2RenderingContext,
			'WebGL2RenderingContext',
		);
		return VirtualWebGL2RenderingContext;
	});
	defineLazyProperty(target, 'HTMLCanvasElement', () => {
		if (bridge || canvasBridge) {
			const activeBridge = bridge ?? canvasBridge!;
			class BridgedHTMLCanvasElement extends WorkerHTMLCanvasElement {
				constructor(width?: number, height?: number) {
					super(width, height);
					canvasBridgeMap.set(this, {
						bridge: activeBridge,
						canvasBridge,
						nativeOffscreenCtor: capturedNativeOffscreenCtor,
						isDisposed: () => disposed,
						getLocalTransferredCanvas,
						registerCancel: registerCanvasPresenterCancel,
					});
				}
			}
			markNativePrototype(BridgedHTMLCanvasElement, 'HTMLCanvasElement');
			return BridgedHTMLCanvasElement;
		}
		markNativePrototype(WorkerHTMLCanvasElement, 'HTMLCanvasElement');
		return WorkerHTMLCanvasElement;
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
					}, 250);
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
		markNativePrototype(VirtualCompressionStream, 'CompressionStream');
		return VirtualCompressionStream;
	});
	defineLazyProperty(target, 'DecompressionStream', () => {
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
				return new VirtualServiceWorkerContainer(options.origin);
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
		dispose(): void {
			if (disposed) return;
			disposed = true;
			for (const cancel of activeCanvasPresenterCancels) {
				try {
					cancel();
				} catch {
					// Ignore cancel errors during teardown.
				}
			}
			activeCanvasPresenterCancels.clear();
			for (const pending of pendingAudioDecodes.values()) {
				clearTimeout(pending.timer);
				pending.resolve(null);
			}
			pendingAudioDecodes.clear();
			for (const ctx of Array.from(activeAudioContexts)) {
				ctx.close().catch(() => {});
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
				ms._disposeBridge();
			}
			activeMediaSources.clear();
			for (const es of Array.from(activeEventSources)) {
				try {
					es.close();
				} catch {
					// Ignore errors during teardown.
				}
			}
			activeEventSources.clear();
			if (wakeLockInstance) {
				void wakeLockInstance.releaseAll().catch(() => {});
				wakeLockInstance = null;
			}
			batteryInstance = null;
			reportingHub = null;
			fallbackDoc = null;
			rawTargetDoc = null;
		},
	};
}

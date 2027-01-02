/**
 * MDN Canvas 2D Graphics and Geometry APIs for virtual DOM execution.
 * Implements DOMPointReadOnly, DOMPoint, DOMMatrixReadOnly, DOMMatrix,
 * ImageData, Path2D, CanvasGradient, CanvasPattern, TextMetrics, ImageBitmap,
 * CanvasRenderingContext2D (with real RGBA pixel rasterization),
 * HTMLCanvasElement, and OffscreenCanvas.
 *
 * Pure TypeScript with zero side effects on import and no Node-only imports.
 */

import { encodeBase64 } from '../base64';
import { crc32 } from '../crc32';

export interface VirtualDOMPointInit {
	x?: number;
	y?: number;
	z?: number;
	w?: number;
}

export interface VirtualDOMMatrix2DInit {
	a?: number;
	b?: number;
	c?: number;
	d?: number;
	e?: number;
	f?: number;
	m11?: number;
	m12?: number;
	m21?: number;
	m22?: number;
	m41?: number;
	m42?: number;
}

export interface VirtualDOMMatrixInit extends VirtualDOMMatrix2DInit {
	m13?: number;
	m14?: number;
	m23?: number;
	m24?: number;
	m31?: number;
	m32?: number;
	m33?: number;
	m34?: number;
	m43?: number;
	m44?: number;
	is2D?: boolean;
}

export type VirtualColorSpace = 'srgb' | 'display-p3';

export interface VirtualImageDataSettings {
	colorSpace?: VirtualColorSpace;
}

export interface VirtualContext2DAttributes {
	alpha: boolean;
	colorSpace: VirtualColorSpace;
	desynchronized: boolean;
	willReadFrequently: boolean;
}

export type VirtualCanvasFillRule = 'nonzero' | 'evenodd';
export type VirtualCanvasLineCap = 'butt' | 'round' | 'square';
export type VirtualCanvasLineJoin = 'miter' | 'round' | 'bevel';
export type VirtualCanvasTextAlign =
	'start' | 'end' | 'left' | 'right' | 'center';
export type VirtualCanvasTextBaseline =
	'top' | 'hanging' | 'middle' | 'alphabetic' | 'ideographic' | 'bottom';
export type VirtualCanvasDirection = 'ltr' | 'rtl' | 'inherit';
export type VirtualImageSmoothingQuality = 'low' | 'medium' | 'high';

export type VirtualCanvasStyle =
	string | VirtualCanvasGradient | VirtualCanvasPattern;

export interface VirtualCanvasPixelSource {
	readonly width: number;
	readonly height: number;
	getPixelBuffer(): Uint8ClampedArray;
}

const IS_LITTLE_ENDIAN = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;

const DEG_TO_RAD = Math.PI / 180;
const RAD_TO_DEG = 180 / Math.PI;

function normalizeZero(v: number): number {
	return v === 0 ? 0 : v;
}

function copyMatrix16(src: Float32Array | Float64Array): number[] {
	return [
		src[0],
		src[1],
		src[2],
		src[3],
		src[4],
		src[5],
		src[6],
		src[7],
		src[8],
		src[9],
		src[10],
		src[11],
		src[12],
		src[13],
		src[14],
		src[15],
	];
}

// ---------------------------------------------------------------------------
// DOMPointReadOnly & DOMPoint
// ---------------------------------------------------------------------------

export class VirtualDOMPointReadOnly {
	get [Symbol.toStringTag](): string {
		return 'DOMPointReadOnly';
	}

	protected _x: number;
	protected _y: number;
	protected _z: number;
	protected _w: number;

	constructor(x = 0, y = 0, z = 0, w = 1) {
		this._x = Number(x);
		this._y = Number(y);
		this._z = Number(z);
		this._w = Number(w);
	}

	get x(): number {
		return this._x;
	}

	get y(): number {
		return this._y;
	}

	get z(): number {
		return this._z;
	}

	get w(): number {
		return this._w;
	}

	static fromPoint(
		other: VirtualDOMPointInit | null = {},
	): VirtualDOMPointReadOnly {
		const o = other ?? {};
		return new VirtualDOMPointReadOnly(o.x ?? 0, o.y ?? 0, o.z ?? 0, o.w ?? 1);
	}

	matrixTransform(
		matrix?: VirtualDOMMatrixInit | VirtualDOMMatrixReadOnly,
	): VirtualDOMPoint {
		const m =
			matrix instanceof VirtualDOMMatrixReadOnly
				? matrix
				: VirtualDOMMatrixReadOnly.fromMatrix(matrix);
		return m.transformPoint(this);
	}

	toJSON(): { x: number; y: number; z: number; w: number } {
		return {
			x: this._x,
			y: this._y,
			z: this._z,
			w: this._w,
		};
	}
}

export class VirtualDOMPoint extends VirtualDOMPointReadOnly {
	override get [Symbol.toStringTag](): string {
		return 'DOMPoint';
	}

	constructor(x = 0, y = 0, z = 0, w = 1) {
		super(x, y, z, w);
	}

	override get x(): number {
		return this._x;
	}

	override set x(value: number) {
		this._x = Number(value);
	}

	override get y(): number {
		return this._y;
	}

	override set y(value: number) {
		this._y = Number(value);
	}

	override get z(): number {
		return this._z;
	}

	override set z(value: number) {
		this._z = Number(value);
	}

	override get w(): number {
		return this._w;
	}

	override set w(value: number) {
		this._w = Number(value);
	}

	static override fromPoint(
		other: VirtualDOMPointInit | null = {},
	): VirtualDOMPoint {
		const o = other ?? {};
		return new VirtualDOMPoint(o.x ?? 0, o.y ?? 0, o.z ?? 0, o.w ?? 1);
	}
}

// ---------------------------------------------------------------------------
// DOMMatrixReadOnly & DOMMatrix
// ---------------------------------------------------------------------------

// Column-major 4x4 storage:
// index 0..3:  m11, m12, m13, m14
// index 4..7:  m21, m22, m23, m24
// index 8..11: m31, m32, m33, m34
// index 12..15: m41, m42, m43, m44

function createIdentityArray(): Float64Array {
	const m = new Float64Array(16);
	m[0] = 1;
	m[5] = 1;
	m[10] = 1;
	m[15] = 1;
	return m;
}

function multiply4x4(a: Float64Array, b: Float64Array): Float64Array {
	const out = new Float64Array(16);
	for (let col = 0; col < 4; col++) {
		const c4 = col * 4;
		for (let row = 0; row < 4; row++) {
			out[c4 + row] =
				a[row] * b[c4] +
				a[4 + row] * b[c4 + 1] +
				a[8 + row] * b[c4 + 2] +
				a[12 + row] * b[c4 + 3];
		}
	}
	return out;
}

function multiply4x4Into(
	out: Float64Array,
	a: Float64Array,
	b: Float64Array,
): void {
	const a0 = a[0],
		a1 = a[1],
		a2 = a[2],
		a3 = a[3];
	const a4 = a[4],
		a5 = a[5],
		a6 = a[6],
		a7 = a[7];
	const a8 = a[8],
		a9 = a[9],
		a10 = a[10],
		a11 = a[11];
	const a12 = a[12],
		a13 = a[13],
		a14 = a[14],
		a15 = a[15];
	for (let col = 0; col < 4; col++) {
		const c4 = col * 4;
		const b0 = b[c4];
		const b1 = b[c4 + 1];
		const b2 = b[c4 + 2];
		const b3 = b[c4 + 3];
		out[c4] = a0 * b0 + a4 * b1 + a8 * b2 + a12 * b3;
		out[c4 + 1] = a1 * b0 + a5 * b1 + a9 * b2 + a13 * b3;
		out[c4 + 2] = a2 * b0 + a6 * b1 + a10 * b2 + a14 * b3;
		out[c4 + 3] = a3 * b0 + a7 * b1 + a11 * b2 + a15 * b3;
	}
}

function multiply2DInto(
	out: Float64Array,
	a: Float64Array,
	b: Float64Array,
): void {
	const a0 = a[0],
		a1 = a[1],
		a4 = a[4],
		a5 = a[5],
		a12 = a[12],
		a13 = a[13];
	const b0 = b[0],
		b1 = b[1],
		b4 = b[4],
		b5 = b[5],
		b12 = b[12],
		b13 = b[13];
	out[0] = a0 * b0 + a4 * b1;
	out[1] = a1 * b0 + a5 * b1;
	out[4] = a0 * b4 + a4 * b5;
	out[5] = a1 * b4 + a5 * b5;
	out[12] = a0 * b12 + a4 * b13 + a12;
	out[13] = a1 * b12 + a5 * b13 + a13;
}

function invert4x4(m: Float64Array): Float64Array {
	const inv = new Float64Array(16);
	const m00 = m[0],
		m01 = m[1],
		m02 = m[2],
		m03 = m[3];
	const m10 = m[4],
		m11 = m[5],
		m12 = m[6],
		m13 = m[7];
	const m20 = m[8],
		m21 = m[9],
		m22 = m[10],
		m23 = m[11];
	const m30 = m[12],
		m31 = m[13],
		m32 = m[14],
		m33 = m[15];

	const b00 = m00 * m11 - m01 * m10;
	const b01 = m00 * m12 - m02 * m10;
	const b02 = m00 * m13 - m03 * m10;
	const b03 = m01 * m12 - m02 * m11;
	const b04 = m01 * m13 - m03 * m11;
	const b05 = m02 * m13 - m03 * m12;
	const b06 = m20 * m31 - m21 * m30;
	const b07 = m20 * m32 - m22 * m30;
	const b08 = m20 * m33 - m23 * m30;
	const b09 = m21 * m32 - m22 * m31;
	const b10 = m21 * m33 - m23 * m31;
	const b11 = m22 * m33 - m23 * m32;

	const det =
		b00 * b11 - b01 * b10 + b02 * b09 + b03 * b08 - b04 * b07 + b05 * b06;

	if (!det || !Number.isFinite(det)) {
		inv.fill(Number.NaN);
		return inv;
	}

	const invDet = 1 / det;
	inv[0] = (m11 * b11 - m12 * b10 + m13 * b09) * invDet;
	inv[1] = (m02 * b10 - m01 * b11 - m03 * b09) * invDet;
	inv[2] = (m31 * b05 - m32 * b04 + m33 * b03) * invDet;
	inv[3] = (m22 * b04 - m21 * b05 - m23 * b03) * invDet;
	inv[4] = (m12 * b08 - m10 * b11 - m13 * b07) * invDet;
	inv[5] = (m00 * b11 - m02 * b08 + m03 * b07) * invDet;
	inv[6] = (m32 * b02 - m30 * b05 - m33 * b01) * invDet;
	inv[7] = (m20 * b05 - m22 * b02 + m23 * b01) * invDet;
	inv[8] = (m10 * b10 - m11 * b08 + m13 * b06) * invDet;
	inv[9] = (m01 * b08 - m00 * b10 - m03 * b06) * invDet;
	inv[10] = (m30 * b04 - m31 * b02 + m33 * b00) * invDet;
	inv[11] = (m21 * b02 - m20 * b04 - m23 * b00) * invDet;
	inv[12] = (m11 * b07 - m10 * b09 - m12 * b06) * invDet;
	inv[13] = (m00 * b09 - m01 * b07 + m02 * b06) * invDet;
	inv[14] = (m31 * b01 - m30 * b03 - m32 * b00) * invDet;
	inv[15] = (m20 * b03 - m21 * b01 + m22 * b00) * invDet;
	return inv;
}

function parseCssLengthPx(raw: string): number {
	const val = parseFloat(raw);
	if (!Number.isFinite(val)) return Number.NaN;
	let end = raw.length;
	while (end > 0) {
		const c = raw.charCodeAt(end - 1);
		if (c <= 32) end--;
		else if (c > 127) {
			end = raw.trimEnd().length;
			break;
		} else break;
	}
	if (end < 2) return val;
	const c1 = raw.charCodeAt(end - 1) | 32;
	const c2 = raw.charCodeAt(end - 2) | 32;
	if (c2 === 112) {
		if (c1 === 120) return val; // px
		if (c1 === 116) return (val * 96) / 72; // pt
		if (c1 === 99) return val * 16; // pc
	} else if (c2 === 101 && c1 === 109) {
		return val * 16; // em / rem
	} else if (c2 === 99 && c1 === 109) {
		return (val * 96) / 2.54; // cm
	} else if (c2 === 109 && c1 === 109) {
		return (val * 96) / 25.4; // mm
	} else if (c2 === 105 && c1 === 110) {
		return val * 96; // in
	}
	return val;
}

function parseCssAngleDeg(raw: string): number {
	const val = parseFloat(raw);
	if (!Number.isFinite(val)) return Number.NaN;
	let end = raw.length;
	while (end > 0) {
		const c = raw.charCodeAt(end - 1);
		if (c <= 32) end--;
		else if (c > 127) {
			end = raw.trimEnd().length;
			break;
		} else break;
	}
	if (end >= 3) {
		const c1 = raw.charCodeAt(end - 1) | 32;
		const c2 = raw.charCodeAt(end - 2) | 32;
		const c3 = raw.charCodeAt(end - 3) | 32;
		if (c3 === 114 && c2 === 97 && c1 === 100) {
			if (end >= 4 && (raw.charCodeAt(end - 4) | 32) === 103) {
				return val * 0.9; // grad
			}
			return (val * 180) / Math.PI; // rad
		}
		if (
			end >= 4 &&
			(raw.charCodeAt(end - 4) | 32) === 116 &&
			c3 === 117 &&
			c2 === 114 &&
			c1 === 110
		) {
			return val * 360; // turn
		}
	}
	return val;
}

function isAsciiNone(raw: string): boolean {
	if (raw === 'none') return true;
	if (raw.length !== 4) return false;
	return (
		(raw.charCodeAt(0) | 32) === 110 &&
		(raw.charCodeAt(1) | 32) === 111 &&
		(raw.charCodeAt(2) | 32) === 110 &&
		(raw.charCodeAt(3) | 32) === 101
	);
}

function parseMatrixString(str: string): { m: Float64Array; is2D: boolean } {
	const trimmed = str.trim();
	if (!trimmed || isAsciiNone(trimmed)) {
		return { m: createIdentityArray(), is2D: true };
	}
	let m = createIdentityArray();
	let is2D = true;
	let pos = 0;
	let matchedAny = false;
	const fnRe = /\s*([a-zA-Z0-9]+)\(([^)]*)\)/y;
	while (pos < trimmed.length) {
		fnRe.lastIndex = pos;
		const match = fnRe.exec(trimmed);
		if (!match) {
			let ws = pos;
			const tLen = trimmed.length;
			let onlyWs = true;
			while (ws < tLen) {
				const c = trimmed.charCodeAt(ws);
				if (c > 127) {
					onlyWs = trimmed.slice(ws).trim().length === 0;
					break;
				}
				if (
					c !== 32 &&
					c !== 9 &&
					c !== 10 &&
					c !== 13 &&
					c !== 12 &&
					c !== 11
				) {
					onlyWs = false;
					break;
				}
				ws++;
			}
			if (onlyWs) break;
			throw new SyntaxError(`Unsupported matrix string: ${str}`);
		}
		matchedAny = true;
		pos = fnRe.lastIndex;
		const rawFn = match[1];
		let fn =
			rawFn === 'matrix' || rawFn === 'matrix3d'
				? rawFn
				: rawFn.length === 6 || rawFn.length === 8
					? rawFn.toLowerCase()
					: rawFn;
		if (fn === 'matrix' || fn === 'matrix3d') {
			const expected = fn === 'matrix' ? 6 : 16;
			const raw = match[2];
			const rLen = raw.length;
			const next =
				expected === 6 ? createIdentityArray() : new Float64Array(16);
			let count = 0;
			let start = 0;
			let valid = true;
			for (let i = 0; i <= rLen; i++) {
				if (i === rLen || raw.charCodeAt(i) === 44) {
					let s = start;
					let e = i;
					while (s < e && raw.charCodeAt(s) <= 32) s++;
					while (e > s && raw.charCodeAt(e - 1) <= 32) e--;
					if (s < e) {
						if (count >= expected) {
							valid = false;
							break;
						}
						const n = Number(raw.slice(s, e));
						if (!Number.isFinite(n)) {
							valid = false;
							break;
						}
						if (expected === 6) {
							if (count === 0) next[0] = n;
							else if (count === 1) next[1] = n;
							else if (count === 2) next[4] = n;
							else if (count === 3) next[5] = n;
							else if (count === 4) next[12] = n;
							else next[13] = n;
						} else {
							next[count] = n;
						}
						count++;
					}
					start = i + 1;
				}
			}
			if (!valid || count !== expected) {
				throw new SyntaxError(`Invalid ${fn} string: ${str}`);
			}
			m = multiply4x4(m, next);
			if (expected === 16) is2D = false;
			continue;
		}
		const argStr = match[2];
		const args: string[] = [];
		const argLen = argStr.length;
		let aStart = 0;
		while (aStart < argLen) {
			const comma = argStr.indexOf(',', aStart);
			let s = aStart;
			let e = comma === -1 ? argLen : comma;
			while (s < e) {
				const c = argStr.charCodeAt(s);
				if (c !== 32 && (c < 9 || c > 13)) break;
				s++;
			}
			while (e > s) {
				const c = argStr.charCodeAt(e - 1);
				if (c !== 32 && (c < 9 || c > 13)) break;
				e--;
			}
			if (e > s) args.push(argStr.slice(s, e));
			if (comma === -1) break;
			aStart = comma + 1;
		}
		if (
			fn !== 'translate' &&
			fn !== 'scale' &&
			fn !== 'rotate' &&
			fn !== 'skew' &&
			fn !== 'skewx' &&
			fn !== 'skewy' &&
			fn !== 'translate3d' &&
			fn !== 'scale3d' &&
			fn !== 'rotate3d' &&
			fn !== 'translatex' &&
			fn !== 'translatey' &&
			fn !== 'translatez' &&
			fn !== 'scalex' &&
			fn !== 'scaley' &&
			fn !== 'scalez' &&
			fn !== 'rotatex' &&
			fn !== 'rotatey' &&
			fn !== 'rotatez' &&
			fn !== 'perspective'
		) {
			fn = rawFn.toLowerCase();
		}
		if (fn === 'translate') {
			if (args.length < 1 || args.length > 2) {
				throw new SyntaxError(`Invalid translate string: ${str}`);
			}
			const tx = parseCssLengthPx(args[0]);
			const ty = args.length > 1 ? parseCssLengthPx(args[1]) : 0;
			if (!Number.isFinite(tx) || !Number.isFinite(ty)) {
				throw new SyntaxError(`Invalid translate string: ${str}`);
			}
			const next = createIdentityArray();
			next[12] = tx;
			next[13] = ty;
			m = multiply4x4(m, next);
		} else if (fn === 'translatex' || fn === 'translatey') {
			if (args.length !== 1) {
				throw new SyntaxError(`Invalid ${fn} string: ${str}`);
			}
			const t = parseCssLengthPx(args[0]);
			if (!Number.isFinite(t)) {
				throw new SyntaxError(`Invalid ${fn} string: ${str}`);
			}
			const next = createIdentityArray();
			if (fn === 'translatex') next[12] = t;
			else next[13] = t;
			m = multiply4x4(m, next);
		} else if (fn === 'scale') {
			if (args.length < 1 || args.length > 2) {
				throw new SyntaxError(`Invalid scale string: ${str}`);
			}
			const sx = Number(args[0]);
			const sy = args.length > 1 ? Number(args[1]) : sx;
			if (!Number.isFinite(sx) || !Number.isFinite(sy)) {
				throw new SyntaxError(`Invalid scale string: ${str}`);
			}
			const next = createIdentityArray();
			next[0] = sx;
			next[5] = sy;
			m = multiply4x4(m, next);
		} else if (fn === 'scalex' || fn === 'scaley') {
			if (args.length !== 1) {
				throw new SyntaxError(`Invalid ${fn} string: ${str}`);
			}
			const s = Number(args[0]);
			if (!Number.isFinite(s)) {
				throw new SyntaxError(`Invalid ${fn} string: ${str}`);
			}
			const next = createIdentityArray();
			if (fn === 'scalex') next[0] = s;
			else next[5] = s;
			m = multiply4x4(m, next);
		} else if (fn === 'rotate') {
			if (args.length !== 1) {
				throw new SyntaxError(`Invalid rotate string: ${str}`);
			}
			const deg = parseCssAngleDeg(args[0]);
			if (!Number.isFinite(deg)) {
				throw new SyntaxError(`Invalid rotate string: ${str}`);
			}
			const rad = deg * DEG_TO_RAD;
			const cos = Math.cos(rad);
			const sin = Math.sin(rad);
			const next = createIdentityArray();
			next[0] = cos;
			next[1] = sin;
			next[4] = -sin;
			next[5] = cos;
			m = multiply4x4(m, next);
		} else if (fn === 'skew' || fn === 'skewx' || fn === 'skewy') {
			if (
				(fn === 'skew' && (args.length < 1 || args.length > 2)) ||
				(fn !== 'skew' && args.length !== 1)
			) {
				throw new SyntaxError(`Invalid ${fn} string: ${str}`);
			}
			const ax = fn === 'skewy' ? 0 : parseCssAngleDeg(args[0]);
			const ay =
				fn === 'skewy'
					? parseCssAngleDeg(args[0])
					: fn === 'skew' && args.length > 1
						? parseCssAngleDeg(args[1])
						: 0;
			if (!Number.isFinite(ax) || !Number.isFinite(ay)) {
				throw new SyntaxError(`Invalid ${fn} string: ${str}`);
			}
			const next = createIdentityArray();
			next[4] = Math.tan(ax * DEG_TO_RAD);
			next[1] = Math.tan(ay * DEG_TO_RAD);
			m = multiply4x4(m, next);
		} else {
			throw new SyntaxError(`Unsupported matrix string: ${str}`);
		}
	}
	if (!matchedAny) {
		throw new SyntaxError(`Unsupported matrix string: ${str}`);
	}
	return { m, is2D };
}

function matrixFromInit(init?: VirtualDOMMatrixInit): {
	m: Float64Array;
	is2D: boolean;
} {
	if (!init) {
		return { m: createIdentityArray(), is2D: true };
	}
	const m = createIdentityArray();
	const a = init.m11 ?? init.a ?? 1;
	const b = init.m12 ?? init.b ?? 0;
	const c = init.m21 ?? init.c ?? 0;
	const d = init.m22 ?? init.d ?? 1;
	const e = init.m41 ?? init.e ?? 0;
	const f = init.m42 ?? init.f ?? 0;

	m[0] = a;
	m[1] = b;
	m[2] = init.m13 ?? 0;
	m[3] = init.m14 ?? 0;
	m[4] = c;
	m[5] = d;
	m[6] = init.m23 ?? 0;
	m[7] = init.m24 ?? 0;
	m[8] = init.m31 ?? 0;
	m[9] = init.m32 ?? 0;
	m[10] = init.m33 ?? 1;
	m[11] = init.m34 ?? 0;
	m[12] = e;
	m[13] = f;
	m[14] = init.m43 ?? 0;
	m[15] = init.m44 ?? 1;

	const has3DValues =
		m[2] !== 0 ||
		m[3] !== 0 ||
		m[6] !== 0 ||
		m[7] !== 0 ||
		m[8] !== 0 ||
		m[9] !== 0 ||
		m[10] !== 1 ||
		m[11] !== 0 ||
		m[14] !== 0 ||
		m[15] !== 1;

	let is2D = !has3DValues;
	const rawIs2D = init.is2D;
	if (rawIs2D !== undefined) {
		const coercedIs2D = Boolean(rawIs2D);
		if (coercedIs2D && has3DValues) {
			throw new TypeError(
				'DOMMatrixInit has is2D=true with non-2D matrix components',
			);
		}
		is2D = coercedIs2D;
	}
	return { m, is2D };
}

export class VirtualDOMMatrixReadOnly {
	get [Symbol.toStringTag](): string {
		return 'DOMMatrixReadOnly';
	}

	protected _m: Float64Array;
	protected _is2D: boolean;

	constructor(init?: string | number[] | VirtualDOMMatrixInit) {
		if (init === undefined) {
			this._m = createIdentityArray();
			this._is2D = true;
		} else if (typeof init === 'string') {
			const parsed = parseMatrixString(init);
			this._m = parsed.m;
			this._is2D = parsed.is2D;
		} else if (Array.isArray(init)) {
			if (init.length === 6) {
				this._m = createIdentityArray();
				this._m[0] = Number(init[0]);
				this._m[1] = Number(init[1]);
				this._m[4] = Number(init[2]);
				this._m[5] = Number(init[3]);
				this._m[12] = Number(init[4]);
				this._m[13] = Number(init[5]);
				this._is2D = true;
			} else if (init.length === 16) {
				this._m = new Float64Array(16);
				for (let i = 0; i < 16; i++) {
					this._m[i] = Number(init[i]);
				}
				this._is2D = false;
			} else {
				throw new TypeError(
					`DOMMatrix sequence must have 6 or 16 elements, got ${init.length}`,
				);
			}
		} else {
			const parsed = matrixFromInit(init);
			this._m = parsed.m;
			this._is2D = parsed.is2D;
		}
	}

	get a(): number {
		return this._m[0];
	}
	get b(): number {
		return this._m[1];
	}
	get c(): number {
		return this._m[4];
	}
	get d(): number {
		return this._m[5];
	}
	get e(): number {
		return this._m[12];
	}
	get f(): number {
		return this._m[13];
	}

	get m11(): number {
		return this._m[0];
	}
	get m12(): number {
		return this._m[1];
	}
	get m13(): number {
		return this._m[2];
	}
	get m14(): number {
		return this._m[3];
	}
	get m21(): number {
		return this._m[4];
	}
	get m22(): number {
		return this._m[5];
	}
	get m23(): number {
		return this._m[6];
	}
	get m24(): number {
		return this._m[7];
	}
	get m31(): number {
		return this._m[8];
	}
	get m32(): number {
		return this._m[9];
	}
	get m33(): number {
		return this._m[10];
	}
	get m34(): number {
		return this._m[11];
	}
	get m41(): number {
		return this._m[12];
	}
	get m42(): number {
		return this._m[13];
	}
	get m43(): number {
		return this._m[14];
	}
	get m44(): number {
		return this._m[15];
	}

	get is2D(): boolean {
		return this._is2D;
	}

	get isIdentity(): boolean {
		const m = this._m;
		return (
			m[0] === 1 &&
			m[1] === 0 &&
			m[2] === 0 &&
			m[3] === 0 &&
			m[4] === 0 &&
			m[5] === 1 &&
			m[6] === 0 &&
			m[7] === 0 &&
			m[8] === 0 &&
			m[9] === 0 &&
			m[10] === 1 &&
			m[11] === 0 &&
			m[12] === 0 &&
			m[13] === 0 &&
			m[14] === 0 &&
			m[15] === 1
		);
	}

	static fromMatrix(
		other?: VirtualDOMMatrixInit | null,
	): VirtualDOMMatrixReadOnly {
		return new VirtualDOMMatrixReadOnly(other ?? undefined);
	}

	static fromFloat32Array(array32: Float32Array): VirtualDOMMatrixReadOnly {
		if (array32.length !== 16) {
			throw new TypeError(
				`Expected Float32Array of length 16, got ${array32.length}`,
			);
		}
		return new VirtualDOMMatrixReadOnly(copyMatrix16(array32));
	}

	static fromFloat64Array(array64: Float64Array): VirtualDOMMatrixReadOnly {
		if (array64.length !== 16) {
			throw new TypeError(
				`Expected Float64Array of length 16, got ${array64.length}`,
			);
		}
		return new VirtualDOMMatrixReadOnly(copyMatrix16(array64));
	}

	protected _cloneMutable(): VirtualDOMMatrix {
		const clone = new VirtualDOMMatrix();
		clone._m.set(this._m);
		clone._is2D = this._is2D;
		return clone;
	}

	translate(tx = 0, ty = 0, tz = 0): VirtualDOMMatrix {
		return this._cloneMutable().translateSelf(tx, ty, tz);
	}

	scale(
		scaleX = 1,
		scaleY?: number,
		scaleZ = 1,
		originX = 0,
		originY = 0,
		originZ = 0,
	): VirtualDOMMatrix {
		return this._cloneMutable().scaleSelf(
			scaleX,
			scaleY,
			scaleZ,
			originX,
			originY,
			originZ,
		);
	}

	scale3d(scale = 1, originX = 0, originY = 0, originZ = 0): VirtualDOMMatrix {
		return this._cloneMutable().scale3dSelf(scale, originX, originY, originZ);
	}

	rotate(rotX = 0, rotY?: number, rotZ?: number): VirtualDOMMatrix {
		return this._cloneMutable().rotateSelf(rotX, rotY, rotZ);
	}

	rotateFromVector(x = 0, y = 0): VirtualDOMMatrix {
		return this._cloneMutable().rotateFromVectorSelf(x, y);
	}

	rotateAxisAngle(x = 0, y = 0, z = 0, angle = 0): VirtualDOMMatrix {
		return this._cloneMutable().rotateAxisAngleSelf(x, y, z, angle);
	}

	skewX(sx = 0): VirtualDOMMatrix {
		return this._cloneMutable().skewXSelf(sx);
	}

	skewY(sy = 0): VirtualDOMMatrix {
		return this._cloneMutable().skewYSelf(sy);
	}

	/** @internal */
	protected _multiplyFrom(other: VirtualDOMMatrixReadOnly, pre: boolean): void {
		if (this._is2D && other._is2D) {
			if (pre) {
				multiply2DInto(this._m, other._m, this._m);
			} else {
				multiply2DInto(this._m, this._m, other._m);
			}
		} else {
			this._m = pre
				? multiply4x4(other._m, this._m)
				: multiply4x4(this._m, other._m);
			this._is2D = false;
		}
	}

	multiply(other?: VirtualDOMMatrixInit | null): VirtualDOMMatrix {
		const rhs =
			other instanceof VirtualDOMMatrixReadOnly
				? other
				: new VirtualDOMMatrixReadOnly(other ?? undefined);
		const out = new VirtualDOMMatrix();
		if (this._is2D && rhs._is2D) {
			multiply2DInto(out._m, this._m, rhs._m);
		} else {
			multiply4x4Into(out._m, this._m, rhs._m);
			out._is2D = false;
		}
		return out;
	}

	flipX(): VirtualDOMMatrix {
		const out = this._cloneMutable();
		out._m[0] = out._m[0] === 0 ? 0 : -out._m[0];
		out._m[1] = out._m[1] === 0 ? 0 : -out._m[1];
		out._m[2] = out._m[2] === 0 ? 0 : -out._m[2];
		out._m[3] = out._m[3] === 0 ? 0 : -out._m[3];
		return out;
	}

	flipY(): VirtualDOMMatrix {
		const out = this._cloneMutable();
		out._m[4] = out._m[4] === 0 ? 0 : -out._m[4];
		out._m[5] = out._m[5] === 0 ? 0 : -out._m[5];
		out._m[6] = out._m[6] === 0 ? 0 : -out._m[6];
		out._m[7] = out._m[7] === 0 ? 0 : -out._m[7];
		return out;
	}

	inverse(): VirtualDOMMatrix {
		return this._cloneMutable().invertSelf();
	}

	transformPoint(point: VirtualDOMPointInit | null = {}): VirtualDOMPoint {
		const p = point ?? {};
		const x = p.x ?? 0;
		const y = p.y ?? 0;
		const z = p.z ?? 0;
		const w = p.w ?? 1;
		const m = this._m;
		return new VirtualDOMPoint(
			x * m[0] + y * m[4] + z * m[8] + w * m[12],
			x * m[1] + y * m[5] + z * m[9] + w * m[13],
			x * m[2] + y * m[6] + z * m[10] + w * m[14],
			x * m[3] + y * m[7] + z * m[11] + w * m[15],
		);
	}

	toFloat32Array(): Float32Array {
		return new Float32Array(this._m);
	}

	toFloat64Array(): Float64Array {
		return new Float64Array(this._m);
	}

	toJSON(): {
		a: number;
		b: number;
		c: number;
		d: number;
		e: number;
		f: number;
		m11: number;
		m12: number;
		m13: number;
		m14: number;
		m21: number;
		m22: number;
		m23: number;
		m24: number;
		m31: number;
		m32: number;
		m33: number;
		m34: number;
		m41: number;
		m42: number;
		m43: number;
		m44: number;
		is2D: boolean;
		isIdentity: boolean;
	} {
		return {
			a: this.a,
			b: this.b,
			c: this.c,
			d: this.d,
			e: this.e,
			f: this.f,
			m11: this.m11,
			m12: this.m12,
			m13: this.m13,
			m14: this.m14,
			m21: this.m21,
			m22: this.m22,
			m23: this.m23,
			m24: this.m24,
			m31: this.m31,
			m32: this.m32,
			m33: this.m33,
			m34: this.m34,
			m41: this.m41,
			m42: this.m42,
			m43: this.m43,
			m44: this.m44,
			is2D: this.is2D,
			isIdentity: this.isIdentity,
		};
	}

	toString(): string {
		const m = this._m;
		if (this._is2D) {
			return `matrix(${normalizeZero(m[0])}, ${normalizeZero(m[1])}, ${normalizeZero(m[4])}, ${normalizeZero(m[5])}, ${normalizeZero(m[12])}, ${normalizeZero(m[13])})`;
		}
		return `matrix3d(${normalizeZero(m[0])}, ${normalizeZero(m[1])}, ${normalizeZero(m[2])}, ${normalizeZero(m[3])}, ${normalizeZero(m[4])}, ${normalizeZero(m[5])}, ${normalizeZero(m[6])}, ${normalizeZero(m[7])}, ${normalizeZero(m[8])}, ${normalizeZero(m[9])}, ${normalizeZero(m[10])}, ${normalizeZero(m[11])}, ${normalizeZero(m[12])}, ${normalizeZero(m[13])}, ${normalizeZero(m[14])}, ${normalizeZero(m[15])})`;
	}
}

export class VirtualDOMMatrix extends VirtualDOMMatrixReadOnly {
	override get [Symbol.toStringTag](): string {
		return 'DOMMatrix';
	}

	constructor(init?: string | number[] | VirtualDOMMatrixInit) {
		super(init);
	}

	override get a(): number {
		return this._m[0];
	}
	override set a(v: number) {
		this._m[0] = Number(v);
	}
	override get b(): number {
		return this._m[1];
	}
	override set b(v: number) {
		this._m[1] = Number(v);
	}
	override get c(): number {
		return this._m[4];
	}
	override set c(v: number) {
		this._m[4] = Number(v);
	}
	override get d(): number {
		return this._m[5];
	}
	override set d(v: number) {
		this._m[5] = Number(v);
	}
	override get e(): number {
		return this._m[12];
	}
	override set e(v: number) {
		this._m[12] = Number(v);
	}
	override get f(): number {
		return this._m[13];
	}
	override set f(v: number) {
		this._m[13] = Number(v);
	}

	override get m11(): number {
		return this._m[0];
	}
	override set m11(v: number) {
		this._m[0] = Number(v);
	}
	override get m12(): number {
		return this._m[1];
	}
	override set m12(v: number) {
		this._m[1] = Number(v);
	}
	override get m13(): number {
		return this._m[2];
	}
	override set m13(v: number) {
		const n = Number(v);
		this._m[2] = n;
		if (n !== 0) this._is2D = false;
	}
	override get m14(): number {
		return this._m[3];
	}
	override set m14(v: number) {
		const n = Number(v);
		this._m[3] = n;
		if (n !== 0) this._is2D = false;
	}
	override get m21(): number {
		return this._m[4];
	}
	override set m21(v: number) {
		this._m[4] = Number(v);
	}
	override get m22(): number {
		return this._m[5];
	}
	override set m22(v: number) {
		this._m[5] = Number(v);
	}
	override get m23(): number {
		return this._m[6];
	}
	override set m23(v: number) {
		const n = Number(v);
		this._m[6] = n;
		if (n !== 0) this._is2D = false;
	}
	override get m24(): number {
		return this._m[7];
	}
	override set m24(v: number) {
		const n = Number(v);
		this._m[7] = n;
		if (n !== 0) this._is2D = false;
	}
	override get m31(): number {
		return this._m[8];
	}
	override set m31(v: number) {
		const n = Number(v);
		this._m[8] = n;
		if (n !== 0) this._is2D = false;
	}
	override get m32(): number {
		return this._m[9];
	}
	override set m32(v: number) {
		const n = Number(v);
		this._m[9] = n;
		if (n !== 0) this._is2D = false;
	}
	override get m33(): number {
		return this._m[10];
	}
	override set m33(v: number) {
		const n = Number(v);
		this._m[10] = n;
		if (n !== 1) this._is2D = false;
	}
	override get m34(): number {
		return this._m[11];
	}
	override set m34(v: number) {
		const n = Number(v);
		this._m[11] = n;
		if (n !== 0) this._is2D = false;
	}
	override get m41(): number {
		return this._m[12];
	}
	override set m41(v: number) {
		this._m[12] = Number(v);
	}
	override get m42(): number {
		return this._m[13];
	}
	override set m42(v: number) {
		this._m[13] = Number(v);
	}
	override get m43(): number {
		return this._m[14];
	}
	override set m43(v: number) {
		const n = Number(v);
		this._m[14] = n;
		if (n !== 0) this._is2D = false;
	}
	override get m44(): number {
		return this._m[15];
	}
	override set m44(v: number) {
		const n = Number(v);
		this._m[15] = n;
		if (n !== 1) this._is2D = false;
	}

	static override fromMatrix(
		other?: VirtualDOMMatrixInit | null,
	): VirtualDOMMatrix {
		return new VirtualDOMMatrix(other ?? undefined);
	}

	static override fromFloat32Array(array32: Float32Array): VirtualDOMMatrix {
		if (array32.length !== 16) {
			throw new TypeError(
				`Expected Float32Array of length 16, got ${array32.length}`,
			);
		}
		return new VirtualDOMMatrix(copyMatrix16(array32));
	}

	static override fromFloat64Array(array64: Float64Array): VirtualDOMMatrix {
		if (array64.length !== 16) {
			throw new TypeError(
				`Expected Float64Array of length 16, got ${array64.length}`,
			);
		}
		return new VirtualDOMMatrix(copyMatrix16(array64));
	}

	multiplySelf(other?: VirtualDOMMatrixInit | null): this {
		const rhs =
			other instanceof VirtualDOMMatrixReadOnly
				? other
				: new VirtualDOMMatrixReadOnly(other ?? undefined);
		this._multiplyFrom(rhs, false);
		return this;
	}

	preMultiplySelf(other?: VirtualDOMMatrixInit | null): this {
		const lhs =
			other instanceof VirtualDOMMatrixReadOnly
				? other
				: new VirtualDOMMatrixReadOnly(other ?? undefined);
		this._multiplyFrom(lhs, true);
		return this;
	}

	translateSelf(tx = 0, ty = 0, tz = 0): this {
		const m = this._m;
		if (this._is2D && tz === 0) {
			m[12] = m[0] * tx + m[4] * ty + m[12];
			m[13] = m[1] * tx + m[5] * ty + m[13];
			return this;
		}
		m[12] = m[0] * tx + m[4] * ty + m[8] * tz + m[12];
		m[13] = m[1] * tx + m[5] * ty + m[9] * tz + m[13];
		m[14] = m[2] * tx + m[6] * ty + m[10] * tz + m[14];
		m[15] = m[3] * tx + m[7] * ty + m[11] * tz + m[15];
		if (tz !== 0) {
			this._is2D = false;
		}
		return this;
	}

	scaleSelf(
		scaleX = 1,
		scaleY?: number,
		scaleZ = 1,
		originX = 0,
		originY = 0,
		originZ = 0,
	): this {
		const sy = scaleY === undefined ? scaleX : scaleY;
		const hasOrigin = originX !== 0 || originY !== 0 || originZ !== 0;
		if (hasOrigin) {
			this.translateSelf(originX, originY, originZ);
		}
		const m = this._m;
		if (this._is2D && scaleZ === 1) {
			m[0] *= scaleX;
			m[1] *= scaleX;
			m[4] *= sy;
			m[5] *= sy;
		} else {
			m[0] *= scaleX;
			m[1] *= scaleX;
			m[2] *= scaleX;
			m[3] *= scaleX;
			m[4] *= sy;
			m[5] *= sy;
			m[6] *= sy;
			m[7] *= sy;
			m[8] *= scaleZ;
			m[9] *= scaleZ;
			m[10] *= scaleZ;
			m[11] *= scaleZ;
		}
		if (scaleZ !== 1 || originZ !== 0) {
			this._is2D = false;
		}
		if (hasOrigin) {
			this.translateSelf(-originX, -originY, -originZ);
		}
		return this;
	}

	scale3dSelf(scale = 1, originX = 0, originY = 0, originZ = 0): this {
		return this.scaleSelf(scale, scale, scale, originX, originY, originZ);
	}

	rotateSelf(rotX = 0, rotY?: number, rotZ?: number): this {
		if (rotY === undefined && rotZ === undefined) {
			rotZ = rotX;
			rotX = 0;
			rotY = 0;
		}
		const rx = rotX ?? 0;
		const ry = rotY ?? 0;
		const rz = rotZ ?? 0;
		if (rz !== 0) {
			const rad = rz * DEG_TO_RAD;
			const cos = Math.cos(rad);
			const sin = Math.sin(rad);
			const m = this._m;
			const m0 = m[0];
			const m1 = m[1];
			const m4 = m[4];
			const m5 = m[5];
			m[0] = m0 * cos + m4 * sin;
			m[1] = m1 * cos + m5 * sin;
			m[4] = m4 * cos - m0 * sin;
			m[5] = m5 * cos - m1 * sin;
			if (!this._is2D) {
				const m2 = m[2];
				const m3 = m[3];
				const m6 = m[6];
				const m7 = m[7];
				m[2] = m2 * cos + m6 * sin;
				m[3] = m3 * cos + m7 * sin;
				m[6] = m6 * cos - m2 * sin;
				m[7] = m7 * cos - m3 * sin;
			}
		}
		if (ry !== 0) {
			this.rotateAxisAngleSelf(0, 1, 0, ry);
			this._is2D = false;
		}
		if (rx !== 0) {
			this.rotateAxisAngleSelf(1, 0, 0, rx);
			this._is2D = false;
		}
		return this;
	}

	rotateFromVectorSelf(x = 0, y = 0): this {
		if (x === 0 && y === 0) return this;
		const angleDeg = Math.atan2(y, x) * RAD_TO_DEG;
		return this.rotateSelf(angleDeg);
	}

	rotateAxisAngleSelf(x = 0, y = 0, z = 0, angle = 0): this {
		const len = Math.sqrt(x * x + y * y + z * z);
		if (len === 0) return this;
		const nx = x / len;
		const ny = y / len;
		const nz = z / len;
		const rad = angle * DEG_TO_RAD;
		const cos = Math.cos(rad);
		const sin = Math.sin(rad);
		const t = 1 - cos;

		const r = createIdentityArray();
		r[0] = t * nx * nx + cos;
		r[1] = t * nx * ny + sin * nz;
		r[2] = t * nx * nz - sin * ny;
		r[4] = t * nx * ny - sin * nz;
		r[5] = t * ny * ny + cos;
		r[6] = t * ny * nz + sin * nx;
		r[8] = t * nx * nz + sin * ny;
		r[9] = t * ny * nz - sin * nx;
		r[10] = t * nz * nz + cos;

		this._m = multiply4x4(this._m, r);
		if (nx !== 0 || ny !== 0) {
			this._is2D = false;
		}
		return this;
	}

	skewXSelf(sx = 0): this {
		const tan = Math.tan(sx * DEG_TO_RAD);
		const m = this._m;
		if (this._is2D) {
			m[4] += m[0] * tan;
			m[5] += m[1] * tan;
		} else {
			m[4] += m[0] * tan;
			m[5] += m[1] * tan;
			m[6] += m[2] * tan;
			m[7] += m[3] * tan;
		}
		return this;
	}

	skewYSelf(sy = 0): this {
		const tan = Math.tan(sy * DEG_TO_RAD);
		const m = this._m;
		if (this._is2D) {
			m[0] += m[4] * tan;
			m[1] += m[5] * tan;
		} else {
			m[0] += m[4] * tan;
			m[1] += m[5] * tan;
			m[2] += m[6] * tan;
			m[3] += m[7] * tan;
		}
		return this;
	}

	invertSelf(): this {
		if (this._is2D) {
			const a = this._m[0];
			const b = this._m[1];
			const c = this._m[4];
			const d = this._m[5];
			const e = this._m[12];
			const f = this._m[13];
			const det = a * d - b * c;
			if (!det || !Number.isFinite(det)) {
				this._m.fill(Number.NaN);
				this._is2D = false;
				return this;
			}
			const invDet = 1 / det;
			this._m[0] = d * invDet;
			this._m[1] = -b * invDet;
			this._m[4] = -c * invDet;
			this._m[5] = a * invDet;
			this._m[12] = (c * f - d * e) * invDet;
			this._m[13] = (b * e - a * f) * invDet;
			return this;
		}
		this._m = invert4x4(this._m);
		return this;
	}

	setMatrixValue(transformList: string): this {
		const parsed = parseMatrixString(transformList);
		this._m = parsed.m;
		this._is2D = parsed.is2D;
		return this;
	}
}

// ---------------------------------------------------------------------------
// ImageData & ImageBitmap
// ---------------------------------------------------------------------------

function toCanvasLong(value: number): number {
	const n = Number(value);
	return Number.isFinite(n) ? Math.trunc(n) : 0;
}

function createDomError(message: string, name: string): Error {
	if (typeof DOMException === 'function') {
		return new DOMException(message, name);
	}
	const err = new Error(message);
	err.name = name;
	return err;
}

function createIndexSizeError(message: string): Error {
	return createDomError(message, 'IndexSizeError');
}

export class VirtualImageData {
	get [Symbol.toStringTag](): string {
		return 'ImageData';
	}

	readonly width: number;
	readonly height: number;
	readonly data: Uint8ClampedArray;
	readonly colorSpace: VirtualColorSpace;

	constructor(
		swOrData: number | Uint8ClampedArray,
		shOrSw: number,
		shOrSettings?: number | VirtualImageDataSettings,
		settings?: VirtualImageDataSettings,
	) {
		if (swOrData instanceof Uint8ClampedArray) {
			const sw = Math.floor(shOrSw);
			if (!Number.isFinite(sw) || sw <= 0) {
				throw createIndexSizeError(
					'ImageData width must be a positive integer',
				);
			}
			if (swOrData.length === 0 || swOrData.length % 4 !== 0) {
				throw createDomError(
					'ImageData byte length must be a positive multiple of 4',
					'InvalidStateError',
				);
			}
			const totalPixels = swOrData.length / 4;
			if (totalPixels % sw !== 0) {
				throw createIndexSizeError(
					'ImageData length is not a multiple of 4 * width',
				);
			}
			const computedSh = totalPixels / sw;
			let sh = computedSh;
			let opts = settings;
			if (typeof shOrSettings === 'number') {
				sh = Math.floor(shOrSettings);
				if (sh !== computedSh) {
					throw createIndexSizeError(
						`ImageData height ${sh} does not match data length for width ${sw}`,
					);
				}
			} else if (shOrSettings && typeof shOrSettings === 'object') {
				opts = shOrSettings;
			}
			this.width = sw;
			this.height = sh;
			this.data = swOrData;
			this.colorSpace = opts?.colorSpace ?? 'srgb';
		} else {
			const sw = Math.floor(swOrData);
			const sh = Math.floor(shOrSw);
			if (!Number.isFinite(sw) || sw <= 0 || !Number.isFinite(sh) || sh <= 0) {
				throw createIndexSizeError(
					'ImageData width and height must be positive integers',
				);
			}
			const opts =
				shOrSettings && typeof shOrSettings === 'object'
					? shOrSettings
					: settings;
			this.width = sw;
			this.height = sh;
			this.data = new Uint8ClampedArray(sw * sh * 4);
			this.colorSpace = opts?.colorSpace ?? 'srgb';
		}
	}
}

const closedImageBitmaps = new WeakSet<VirtualImageBitmap>();

export class VirtualImageBitmap implements VirtualCanvasPixelSource {
	get [Symbol.toStringTag](): string {
		return 'ImageBitmap';
	}

	private _width: number;
	private _height: number;
	private _data: Uint8ClampedArray;
	private _closed = false;

	constructor(width: number, height: number, data: Uint8ClampedArray) {
		this._width = width;
		this._height = height;
		this._data = new Uint8ClampedArray(data);
	}

	get width(): number {
		return this._closed ? 0 : this._width;
	}

	get height(): number {
		return this._closed ? 0 : this._height;
	}

	getPixelBuffer(): Uint8ClampedArray {
		return this._closed ? new Uint8ClampedArray(0) : this._data;
	}

	close(): void {
		this._closed = true;
		closedImageBitmaps.add(this);
		this._data = new Uint8ClampedArray(0);
	}
}

// ---------------------------------------------------------------------------
// Path2D
// ---------------------------------------------------------------------------

interface Point2D {
	x: number;
	y: number;
}

interface Subpath {
	points: Point2D[];
	closed: boolean;
}

interface RoundRectRadii {
	tlx: number;
	tly: number;
	trx: number;
	try_: number;
	brx: number;
	bry: number;
	blx: number;
	bly: number;
}

type RadiusInput =
	number | VirtualDOMPointInit | Array<number | VirtualDOMPointInit>;

function normalizeRadiusItem(item: number | VirtualDOMPointInit): {
	x: number;
	y: number;
} {
	if (typeof item === 'number') {
		const r = Number.isFinite(item) ? Math.max(0, item) : 0;
		return { x: r, y: r };
	}
	if (!item || typeof item !== 'object') {
		return { x: 0, y: 0 };
	}
	const rx = Number(item.x ?? 0);
	const ry = Number(item.y ?? 0);
	return {
		x: Number.isFinite(rx) ? Math.max(0, rx) : 0,
		y: Number.isFinite(ry) ? Math.max(0, ry) : 0,
	};
}

function normalizeRoundRectRadii(
	radii: RadiusInput | undefined,
	w: number,
	h: number,
): RoundRectRadii {
	const list = Array.isArray(radii)
		? radii
		: radii === undefined
			? [0]
			: [radii];
	let tl: { x: number; y: number };
	let tr: { x: number; y: number };
	let br: { x: number; y: number };
	let bl: { x: number; y: number };

	if (list.length === 0) {
		tl = tr = br = bl = { x: 0, y: 0 };
	} else if (list.length === 1) {
		const r = normalizeRadiusItem(list[0]);
		tl = tr = br = bl = r;
	} else if (list.length === 2) {
		tl = br = normalizeRadiusItem(list[0]);
		tr = bl = normalizeRadiusItem(list[1]);
	} else if (list.length === 3) {
		tl = normalizeRadiusItem(list[0]);
		tr = bl = normalizeRadiusItem(list[1]);
		br = normalizeRadiusItem(list[2]);
	} else {
		tl = normalizeRadiusItem(list[0]);
		tr = normalizeRadiusItem(list[1]);
		br = normalizeRadiusItem(list[2]);
		bl = normalizeRadiusItem(list[3]);
	}

	const aw = Math.abs(w);
	const ah = Math.abs(h);
	// Scale down overlapping corner radii per CSS Backgrounds & Borders Level 3.
	const scale = Math.min(
		1,
		tl.x + tr.x > 0 ? aw / (tl.x + tr.x) : 1,
		bl.x + br.x > 0 ? aw / (bl.x + br.x) : 1,
		tl.y + bl.y > 0 ? ah / (tl.y + bl.y) : 1,
		tr.y + br.y > 0 ? ah / (tr.y + br.y) : 1,
	);

	return {
		tlx: tl.x * scale,
		tly: tl.y * scale,
		trx: tr.x * scale,
		try_: tr.y * scale,
		brx: br.x * scale,
		bry: br.y * scale,
		blx: bl.x * scale,
		bly: bl.y * scale,
	};
}

function appendEllipsePoints(
	target: Point2D[],
	cx: number,
	cy: number,
	rx: number,
	ry: number,
	rotation: number,
	startAngle: number,
	endAngle: number,
	counterclockwise: boolean,
): void {
	let delta = endAngle - startAngle;
	if (!counterclockwise) {
		if (delta >= Math.PI * 2) {
			delta = Math.PI * 2;
		} else {
			while (delta < 0) delta += Math.PI * 2;
		}
	} else {
		if (delta <= -Math.PI * 2) {
			delta = -Math.PI * 2;
		} else {
			while (delta > 0) delta -= Math.PI * 2;
		}
	}

	const maxR = Math.max(rx, ry, 1);
	const arcLen = Math.abs(delta) * maxR;
	const steps = Math.max(12, Math.min(256, Math.ceil(arcLen / 1.5)));
	const dTheta = delta / steps;
	const cosStep = Math.cos(dTheta);
	const sinStep = Math.sin(dTheta);
	let u = Math.cos(startAngle);
	let v = Math.sin(startAngle);
	if (rotation === 0) {
		for (let i = 0; i <= steps; i++) {
			target.push({
				x: cx + u * rx,
				y: cy + v * ry,
			});
			const nu = u * cosStep - v * sinStep;
			v = u * sinStep + v * cosStep;
			u = nu;
		}
	} else {
		const cosRot = Math.cos(rotation);
		const sinRot = Math.sin(rotation);
		for (let i = 0; i <= steps; i++) {
			const lx = u * rx;
			const ly = v * ry;
			target.push({
				x: cx + lx * cosRot - ly * sinRot,
				y: cy + lx * sinRot + ly * cosRot,
			});
			const nu = u * cosStep - v * sinStep;
			v = u * sinStep + v * cosStep;
			u = nu;
		}
	}
}

function isIdentity2D(m: ArrayLike<number>): boolean {
	return (
		m[0] === 1 &&
		m[1] === 0 &&
		m[2] === 0 &&
		m[3] === 1 &&
		m[4] === 0 &&
		m[5] === 0
	);
}

export class VirtualPath2D {
	get [Symbol.toStringTag](): string {
		return 'Path2D';
	}

	private _subpaths: Subpath[] = [];

	constructor(path?: VirtualPath2D | string) {
		if (path instanceof VirtualPath2D) {
			this.addPath(path);
		} else if (typeof path === 'string') {
			let blank = true;
			for (let k = 0; k < path.length; k++) {
				const c = path.charCodeAt(k);
				if (
					c === 32 ||
					c === 9 ||
					c === 10 ||
					c === 13 ||
					c === 12 ||
					c === 11
				) {
					continue;
				}
				blank = c >= 128 ? path.trim().length === 0 : false;
				break;
			}
			if (!blank) this._parseSvgPath(path);
		}
	}

	/** Internal helper for the 2D context rasterizer. */
	getSubpaths(): Subpath[] {
		return this._subpaths;
	}

	private _currentSubpath(): Subpath | null {
		return this._subpaths.length > 0
			? this._subpaths[this._subpaths.length - 1]
			: null;
	}

	private _lastPoint(): Point2D | null {
		const sp = this._currentSubpath();
		if (!sp || sp.points.length === 0) return null;
		return sp.points[sp.points.length - 1];
	}

	addPath(path: VirtualPath2D, transform?: VirtualDOMMatrixInit): void {
		const m = transform
			? transform instanceof VirtualDOMMatrixReadOnly
				? transform
				: new VirtualDOMMatrixReadOnly(transform)
			: null;
		const isId =
			!m ||
			(m.a === 1 &&
				m.b === 0 &&
				m.c === 0 &&
				m.d === 1 &&
				m.e === 0 &&
				m.f === 0);
		// Snapshot length so self-addition (p.addPath(p)) cannot loop forever.
		const spCount = path._subpaths.length;
		for (let s = 0; s < spCount; s++) {
			const sp = path._subpaths[s];
			const srcPts = sp.points;
			const ptCount = srcPts.length;
			const pts = new Array<Point2D>(ptCount);
			if (isId) {
				for (let i = 0; i < ptCount; i++) {
					const pt = srcPts[i];
					pts[i] = { x: pt.x, y: pt.y };
				}
			} else {
				const a = m.a;
				const b = m.b;
				const c = m.c;
				const d = m.d;
				const e = m.e;
				const f = m.f;
				for (let i = 0; i < ptCount; i++) {
					const pt = srcPts[i];
					pts[i] = {
						x: pt.x * a + pt.y * c + e,
						y: pt.x * b + pt.y * d + f,
					};
				}
			}
			this._subpaths.push({ points: pts, closed: sp.closed });
		}
	}

	closePath(): void {
		const sp = this._currentSubpath();
		if (!sp || sp.points.length === 0) return;
		sp.closed = true;
		const first = sp.points[0];
		this._subpaths.push({
			points: [{ x: first.x, y: first.y }],
			closed: false,
		});
	}

	moveTo(x: number, y: number): void {
		if (!Number.isFinite(x) || !Number.isFinite(y)) return;
		this._subpaths.push({
			points: [{ x, y }],
			closed: false,
		});
	}

	lineTo(x: number, y: number): void {
		if (!Number.isFinite(x) || !Number.isFinite(y)) return;
		const sp = this._currentSubpath();
		if (!sp) {
			this.moveTo(x, y);
			return;
		}
		sp.points.push({ x, y });
	}

	bezierCurveTo(
		cp1x: number,
		cp1y: number,
		cp2x: number,
		cp2y: number,
		x: number,
		y: number,
	): void {
		if (
			!Number.isFinite(cp1x) ||
			!Number.isFinite(cp1y) ||
			!Number.isFinite(cp2x) ||
			!Number.isFinite(cp2y) ||
			!Number.isFinite(x) ||
			!Number.isFinite(y)
		) {
			return;
		}
		let start = this._lastPoint();
		if (!start) {
			this.moveTo(cp1x, cp1y);
			start = { x: cp1x, y: cp1y };
		}
		const sp = this._currentSubpath()!;
		const s1x = cp1x - start.x;
		const s1y = cp1y - start.y;
		const s2x = cp2x - cp1x;
		const s2y = cp2y - cp1y;
		const s3x = x - cp2x;
		const s3y = y - cp2y;
		const approxLen =
			Math.sqrt(s1x * s1x + s1y * s1y) +
			Math.sqrt(s2x * s2x + s2y * s2y) +
			Math.sqrt(s3x * s3x + s3y * s3y);
		const steps = Math.max(12, Math.min(128, Math.ceil(approxLen / 2)));
		const x0 = start.x;
		const y0 = start.y;
		const h = 1 / steps;
		const h2 = h * h;
		const h3 = h2 * h;
		const ax = -x0 + 3 * cp1x - 3 * cp2x + x;
		const bx = 3 * x0 - 6 * cp1x + 3 * cp2x;
		const cx = -3 * x0 + 3 * cp1x;
		const ay = -y0 + 3 * cp1y - 3 * cp2y + y;
		const by = 3 * y0 - 6 * cp1y + 3 * cp2y;
		const cy = -3 * y0 + 3 * cp1y;
		let px = x0;
		let dx = cx * h + bx * h2 + ax * h3;
		let d2x = 2 * bx * h2 + 6 * ax * h3;
		const d3x = 6 * ax * h3;
		let py = y0;
		let dy = cy * h + by * h2 + ay * h3;
		let d2y = 2 * by * h2 + 6 * ay * h3;
		const d3y = 6 * ay * h3;
		for (let i = 1; i < steps; i++) {
			px += dx;
			dx += d2x;
			d2x += d3x;
			py += dy;
			dy += d2y;
			d2y += d3y;
			sp.points.push({ x: px, y: py });
		}
		sp.points.push({ x, y });
	}

	quadraticCurveTo(cpx: number, cpy: number, x: number, y: number): void {
		if (
			!Number.isFinite(cpx) ||
			!Number.isFinite(cpy) ||
			!Number.isFinite(x) ||
			!Number.isFinite(y)
		) {
			return;
		}
		let start = this._lastPoint();
		if (!start) {
			this.moveTo(cpx, cpy);
			start = { x: cpx, y: cpy };
		}
		const sp = this._currentSubpath()!;
		const d1x = cpx - start.x;
		const d1y = cpy - start.y;
		const d2x = x - cpx;
		const d2y = y - cpy;
		const approxLen =
			Math.sqrt(d1x * d1x + d1y * d1y) + Math.sqrt(d2x * d2x + d2y * d2y);
		const steps = Math.max(10, Math.min(128, Math.ceil(approxLen / 2)));
		for (let i = 1; i <= steps; i++) {
			const t = i / steps;
			const mt = 1 - t;
			const px = mt * mt * start.x + 2 * mt * t * cpx + t * t * x;
			const py = mt * mt * start.y + 2 * mt * t * cpy + t * t * y;
			sp.points.push({ x: px, y: py });
		}
	}

	arc(
		x: number,
		y: number,
		radius: number,
		startAngle: number,
		endAngle: number,
		counterclockwise = false,
	): void {
		if (
			!Number.isFinite(x) ||
			!Number.isFinite(y) ||
			!Number.isFinite(radius) ||
			!Number.isFinite(startAngle) ||
			!Number.isFinite(endAngle)
		) {
			return;
		}
		if (radius < 0) {
			throw new DOMException(
				'Arc radius must be non-negative',
				'IndexSizeError',
			);
		}
		this.ellipse(
			x,
			y,
			radius,
			radius,
			0,
			startAngle,
			endAngle,
			counterclockwise,
		);
	}

	arcTo(x1: number, y1: number, x2: number, y2: number, radius: number): void {
		if (
			!Number.isFinite(x1) ||
			!Number.isFinite(y1) ||
			!Number.isFinite(x2) ||
			!Number.isFinite(y2) ||
			!Number.isFinite(radius)
		) {
			return;
		}
		if (radius < 0) {
			throw new DOMException(
				'arcTo radius must be non-negative',
				'IndexSizeError',
			);
		}
		const p0 = this._lastPoint();
		if (!p0) {
			this.moveTo(x1, y1);
			return;
		}
		const dx0 = p0.x - x1;
		const dy0 = p0.y - y1;
		const dx1 = x2 - x1;
		const dy1 = y2 - y1;
		const len0 = Math.sqrt(dx0 * dx0 + dy0 * dy0);
		const len1 = Math.sqrt(dx1 * dx1 + dy1 * dy1);
		if (radius === 0 || len0 === 0 || len1 === 0) {
			this.lineTo(x1, y1);
			return;
		}
		const u0x = dx0 / len0;
		const u0y = dy0 / len0;
		const u1x = dx1 / len1;
		const u1y = dy1 / len1;
		const cross = u0x * u1y - u0y * u1x;
		if (Math.abs(cross) < 1e-9) {
			this.lineTo(x1, y1);
			return;
		}
		const dot = Math.max(-1, Math.min(1, u0x * u1x + u0y * u1y));
		const halfAngle = Math.acos(dot) / 2;
		const dist = radius / Math.tan(halfAngle);
		const t0x = x1 + u0x * dist;
		const t0y = y1 + u0y * dist;
		const t1x = x1 + u1x * dist;
		const t1y = y1 + u1y * dist;
		const bisX = u0x + u1x;
		const bisY = u0y + u1y;
		const bisLen = Math.sqrt(bisX * bisX + bisY * bisY);
		const centerDist = radius / Math.sin(halfAngle);
		const cx = x1 + (bisX / bisLen) * centerDist;
		const cy = y1 + (bisY / bisLen) * centerDist;
		const startAngle = Math.atan2(t0y - cy, t0x - cx);
		const endAngle = Math.atan2(t1y - cy, t1x - cx);
		const ccw = cross > 0;
		this.lineTo(t0x, t0y);
		this.arc(cx, cy, radius, startAngle, endAngle, ccw);
	}

	ellipse(
		x: number,
		y: number,
		radiusX: number,
		radiusY: number,
		rotation: number,
		startAngle: number,
		endAngle: number,
		counterclockwise = false,
	): void {
		if (
			!Number.isFinite(x) ||
			!Number.isFinite(y) ||
			!Number.isFinite(radiusX) ||
			!Number.isFinite(radiusY) ||
			!Number.isFinite(rotation) ||
			!Number.isFinite(startAngle) ||
			!Number.isFinite(endAngle)
		) {
			return;
		}
		if (radiusX < 0 || radiusY < 0) {
			throw new DOMException(
				'Ellipse radii must be non-negative',
				'IndexSizeError',
			);
		}
		const pts: Point2D[] = [];
		appendEllipsePoints(
			pts,
			x,
			y,
			radiusX,
			radiusY,
			rotation,
			startAngle,
			endAngle,
			counterclockwise,
		);
		if (pts.length === 0) return;
		const sp = this._currentSubpath();
		if (!sp) {
			this._subpaths.push({ points: pts, closed: false });
		} else {
			for (const pt of pts) {
				sp.points.push(pt);
			}
		}
	}

	rect(x: number, y: number, w: number, h: number): void {
		if (
			!Number.isFinite(x) ||
			!Number.isFinite(y) ||
			!Number.isFinite(w) ||
			!Number.isFinite(h)
		) {
			return;
		}
		this._subpaths.push({
			points: [
				{ x, y },
				{ x: x + w, y },
				{ x: x + w, y: y + h },
				{ x, y: y + h },
			],
			closed: true,
		});
		this._subpaths.push({ points: [{ x, y }], closed: false });
	}

	roundRect(
		x: number,
		y: number,
		w: number,
		h: number,
		radii: RadiusInput = 0,
	): void {
		if (
			!Number.isFinite(x) ||
			!Number.isFinite(y) ||
			!Number.isFinite(w) ||
			!Number.isFinite(h)
		) {
			return;
		}
		const x0 = w >= 0 ? x : x + w;
		const y0 = h >= 0 ? y : y + h;
		const aw = Math.abs(w);
		const ah = Math.abs(h);
		const r = normalizeRoundRectRadii(radii, aw, ah);

		const pts: Point2D[] = [];
		// Top-right corner
		if (r.trx > 0 || r.try_ > 0) {
			appendEllipsePoints(
				pts,
				x0 + aw - r.trx,
				y0 + r.try_,
				r.trx,
				r.try_,
				0,
				-Math.PI / 2,
				0,
				false,
			);
		} else {
			pts.push({ x: x0 + aw, y: y0 });
		}
		// Bottom-right corner
		if (r.brx > 0 || r.bry > 0) {
			appendEllipsePoints(
				pts,
				x0 + aw - r.brx,
				y0 + ah - r.bry,
				r.brx,
				r.bry,
				0,
				0,
				Math.PI / 2,
				false,
			);
		} else {
			pts.push({ x: x0 + aw, y: y0 + ah });
		}
		// Bottom-left corner
		if (r.blx > 0 || r.bly > 0) {
			appendEllipsePoints(
				pts,
				x0 + r.blx,
				y0 + ah - r.bly,
				r.blx,
				r.bly,
				0,
				Math.PI / 2,
				Math.PI,
				false,
			);
		} else {
			pts.push({ x: x0, y: y0 + ah });
		}
		// Top-left corner
		if (r.tlx > 0 || r.tly > 0) {
			appendEllipsePoints(
				pts,
				x0 + r.tlx,
				y0 + r.tly,
				r.tlx,
				r.tly,
				0,
				Math.PI,
				(Math.PI * 3) / 2,
				false,
			);
		} else {
			pts.push({ x: x0, y: y0 });
		}

		this._subpaths.push({ points: pts, closed: true });
		this._subpaths.push({ points: [{ x: x0, y: y0 }], closed: false });
	}

	private _parseSvgPath(d: string): void {
		let pos = 0;
		const len = d.length;
		const skipSep = (): void => {
			while (pos < len) {
				const c = d.charCodeAt(pos);
				if (
					c === 32 ||
					c === 9 ||
					c === 10 ||
					c === 13 ||
					c === 12 ||
					c === 44
				) {
					pos++;
				} else {
					break;
				}
			}
		};
		const isCmdChar = (c: number): boolean =>
			(c >= 65 && c <= 90) || (c >= 97 && c <= 122);
		const readNum = (): number | null => {
			while (pos < len) {
				const ch = d.charCodeAt(pos);
				if (
					ch === 32 ||
					ch === 9 ||
					ch === 10 ||
					ch === 13 ||
					ch === 12 ||
					ch === 44
				) {
					pos++;
				} else {
					break;
				}
			}
			if (pos >= len) return null;
			const start = pos;
			let neg = false;
			const first = d.charCodeAt(pos);
			if (first === 43 || first === 45) {
				neg = first === 45;
				pos++;
				if (pos >= len) return null;
			}
			let c: number;
			let val = 0;
			let intDigits = 0;
			while (pos < len && (c = d.charCodeAt(pos)) >= 48 && c <= 57) {
				val = val * 10 + (c - 48);
				intDigits++;
				pos++;
			}
			let fracDigits = 0;
			let fracScale = 1;
			if (pos < len && d.charCodeAt(pos) === 46) {
				pos++;
				while (pos < len && (c = d.charCodeAt(pos)) >= 48 && c <= 57) {
					val = val * 10 + (c - 48);
					fracScale *= 10;
					fracDigits++;
					pos++;
				}
			}
			const totalDigits = intDigits + fracDigits;
			if (totalDigits === 0) {
				pos = start;
				return null;
			}
			let hasExp = false;
			if (
				pos < len &&
				(d.charCodeAt(pos) === 101 || d.charCodeAt(pos) === 69)
			) {
				const expStart = pos;
				pos++;
				if (
					pos < len &&
					(d.charCodeAt(pos) === 43 || d.charCodeAt(pos) === 45)
				) {
					pos++;
				}
				while (pos < len && (c = d.charCodeAt(pos)) >= 48 && c <= 57) {
					hasExp = true;
					pos++;
				}
				if (!hasExp) pos = expStart;
			}
			if (!hasExp && totalDigits <= 15) {
				const out = fracDigits > 0 ? val / fracScale : val;
				return neg ? -out : out;
			}
			const n = Number(d.slice(start, pos));
			return Number.isFinite(n) ? n : 0;
		};
		const readFlag = (): number | null => {
			skipSep();
			if (pos >= len) return null;
			const c = d.charCodeAt(pos);
			if (c === 48 || c === 49) {
				pos++;
				return c - 48;
			}
			return null;
		};
		const nextNum = (): number => readNum() ?? 0;

		let cmd = '';
		let prevCmd = '';
		let cx = 0;
		let cy = 0;
		let startX = 0;
		let startY = 0;
		let lastCtrlX = 0;
		let lastCtrlY = 0;

		while (pos < len) {
			skipSep();
			if (pos >= len) break;
			const ch = d.charCodeAt(pos);
			if (isCmdChar(ch)) {
				cmd = d[pos++];
			} else if (!cmd) {
				break;
			}
			switch (cmd) {
				case 'M': {
					const x = readNum();
					if (x === null) {
						cmd = '';
						break;
					}
					cx = x;
					cy = nextNum();
					startX = cx;
					startY = cy;
					this.moveTo(cx, cy);
					prevCmd = 'M';
					cmd = 'L';
					break;
				}
				case 'm': {
					const dx = readNum();
					if (dx === null) {
						cmd = '';
						break;
					}
					cx += dx;
					cy += nextNum();
					startX = cx;
					startY = cy;
					this.moveTo(cx, cy);
					prevCmd = 'M';
					cmd = 'l';
					break;
				}
				case 'L': {
					const x = readNum();
					if (x === null) {
						cmd = '';
						break;
					}
					cx = x;
					cy = nextNum();
					this.lineTo(cx, cy);
					prevCmd = 'L';
					break;
				}
				case 'l': {
					const dx = readNum();
					if (dx === null) {
						cmd = '';
						break;
					}
					cx += dx;
					cy += nextNum();
					this.lineTo(cx, cy);
					prevCmd = 'L';
					break;
				}
				case 'H': {
					const x = readNum();
					if (x === null) {
						cmd = '';
						break;
					}
					cx = x;
					this.lineTo(cx, cy);
					prevCmd = 'H';
					break;
				}
				case 'h': {
					const dx = readNum();
					if (dx === null) {
						cmd = '';
						break;
					}
					cx += dx;
					this.lineTo(cx, cy);
					prevCmd = 'H';
					break;
				}
				case 'V': {
					const y = readNum();
					if (y === null) {
						cmd = '';
						break;
					}
					cy = y;
					this.lineTo(cx, cy);
					prevCmd = 'V';
					break;
				}
				case 'v': {
					const dy = readNum();
					if (dy === null) {
						cmd = '';
						break;
					}
					cy += dy;
					this.lineTo(cx, cy);
					prevCmd = 'V';
					break;
				}
				case 'C': {
					const x1 = readNum();
					if (x1 === null) {
						cmd = '';
						break;
					}
					const y1 = nextNum();
					const x2 = nextNum();
					const y2 = nextNum();
					cx = nextNum();
					cy = nextNum();
					this.bezierCurveTo(x1, y1, x2, y2, cx, cy);
					lastCtrlX = x2;
					lastCtrlY = y2;
					prevCmd = 'C';
					break;
				}
				case 'c': {
					const dx1 = readNum();
					if (dx1 === null) {
						cmd = '';
						break;
					}
					const x1 = cx + dx1;
					const y1 = cy + nextNum();
					const x2 = cx + nextNum();
					const y2 = cy + nextNum();
					cx += nextNum();
					cy += nextNum();
					this.bezierCurveTo(x1, y1, x2, y2, cx, cy);
					lastCtrlX = x2;
					lastCtrlY = y2;
					prevCmd = 'C';
					break;
				}
				case 'S': {
					const x2 = readNum();
					if (x2 === null) {
						cmd = '';
						break;
					}
					const x1 =
						prevCmd === 'C' || prevCmd === 'S' ? 2 * cx - lastCtrlX : cx;
					const y1 =
						prevCmd === 'C' || prevCmd === 'S' ? 2 * cy - lastCtrlY : cy;
					const y2 = nextNum();
					cx = nextNum();
					cy = nextNum();
					this.bezierCurveTo(x1, y1, x2, y2, cx, cy);
					lastCtrlX = x2;
					lastCtrlY = y2;
					prevCmd = 'S';
					break;
				}
				case 's': {
					const dx2 = readNum();
					if (dx2 === null) {
						cmd = '';
						break;
					}
					const x1 =
						prevCmd === 'C' || prevCmd === 'S' ? 2 * cx - lastCtrlX : cx;
					const y1 =
						prevCmd === 'C' || prevCmd === 'S' ? 2 * cy - lastCtrlY : cy;
					const x2 = cx + dx2;
					const y2 = cy + nextNum();
					cx += nextNum();
					cy += nextNum();
					this.bezierCurveTo(x1, y1, x2, y2, cx, cy);
					lastCtrlX = x2;
					lastCtrlY = y2;
					prevCmd = 'S';
					break;
				}
				case 'Q': {
					const x1 = readNum();
					if (x1 === null) {
						cmd = '';
						break;
					}
					const y1 = nextNum();
					cx = nextNum();
					cy = nextNum();
					this.quadraticCurveTo(x1, y1, cx, cy);
					lastCtrlX = x1;
					lastCtrlY = y1;
					prevCmd = 'Q';
					break;
				}
				case 'q': {
					const dx1 = readNum();
					if (dx1 === null) {
						cmd = '';
						break;
					}
					const x1 = cx + dx1;
					const y1 = cy + nextNum();
					cx += nextNum();
					cy += nextNum();
					this.quadraticCurveTo(x1, y1, cx, cy);
					lastCtrlX = x1;
					lastCtrlY = y1;
					prevCmd = 'Q';
					break;
				}
				case 'T': {
					const x = readNum();
					if (x === null) {
						cmd = '';
						break;
					}
					const x1 =
						prevCmd === 'Q' || prevCmd === 'T' ? 2 * cx - lastCtrlX : cx;
					const y1 =
						prevCmd === 'Q' || prevCmd === 'T' ? 2 * cy - lastCtrlY : cy;
					cx = x;
					cy = nextNum();
					this.quadraticCurveTo(x1, y1, cx, cy);
					lastCtrlX = x1;
					lastCtrlY = y1;
					prevCmd = 'T';
					break;
				}
				case 't': {
					const dx = readNum();
					if (dx === null) {
						cmd = '';
						break;
					}
					const x1 =
						prevCmd === 'Q' || prevCmd === 'T' ? 2 * cx - lastCtrlX : cx;
					const y1 =
						prevCmd === 'Q' || prevCmd === 'T' ? 2 * cy - lastCtrlY : cy;
					cx += dx;
					cy += nextNum();
					this.quadraticCurveTo(x1, y1, cx, cy);
					lastCtrlX = x1;
					lastCtrlY = y1;
					prevCmd = 'T';
					break;
				}
				case 'A':
				case 'a': {
					const rxRaw = readNum();
					if (rxRaw === null) {
						cmd = '';
						break;
					}
					const ryRaw = nextNum();
					const xRotDeg = nextNum();
					const largeArc = readFlag() ?? 0;
					const sweep = readFlag() ?? 0;
					const isRel = cmd === 'a';
					const x2 = nextNum() + (isRel ? cx : 0);
					const y2 = nextNum() + (isRel ? cy : 0);
					this._appendSvgArc(
						cx,
						cy,
						rxRaw,
						ryRaw,
						xRotDeg,
						largeArc,
						sweep,
						x2,
						y2,
					);
					cx = x2;
					cy = y2;
					prevCmd = 'A';
					break;
				}
				case 'Z':
				case 'z': {
					this.closePath();
					cx = startX;
					cy = startY;
					prevCmd = 'Z';
					cmd = '';
					break;
				}
				default: {
					cmd = '';
					break;
				}
			}
		}
	}

	private _appendSvgArc(
		x1: number,
		y1: number,
		rxIn: number,
		ryIn: number,
		xAxisRotationDeg: number,
		largeArcFlag: number,
		sweepFlag: number,
		x2: number,
		y2: number,
	): void {
		if (x1 === x2 && y1 === y2) return;
		let rx = Math.abs(rxIn);
		let ry = Math.abs(ryIn);
		if (rx === 0 || ry === 0) {
			this.lineTo(x2, y2);
			return;
		}
		const phi = (xAxisRotationDeg * Math.PI) / 180;
		const cosPhi = Math.cos(phi);
		const sinPhi = Math.sin(phi);
		const dx2 = (x1 - x2) / 2;
		const dy2 = (y1 - y2) / 2;
		const x1p = cosPhi * dx2 + sinPhi * dy2;
		const y1p = -sinPhi * dx2 + cosPhi * dy2;
		const lambda = (x1p * x1p) / (rx * rx) + (y1p * y1p) / (ry * ry);
		if (lambda > 1) {
			const scale = Math.sqrt(lambda);
			rx *= scale;
			ry *= scale;
		}
		const rx2 = rx * rx;
		const ry2 = ry * ry;
		const x1p2 = x1p * x1p;
		const y1p2 = y1p * y1p;
		const num = Math.max(0, rx2 * ry2 - rx2 * y1p2 - ry2 * x1p2);
		const den = rx2 * y1p2 + ry2 * x1p2;
		const coef =
			(largeArcFlag === sweepFlag ? -1 : 1) *
			Math.sqrt(den > 0 ? num / den : 0);
		const cxp = coef * ((rx * y1p) / ry);
		const cyp = coef * (-(ry * x1p) / rx);
		const arcCx = cosPhi * cxp - sinPhi * cyp + (x1 + x2) / 2;
		const arcCy = sinPhi * cxp + cosPhi * cyp + (y1 + y2) / 2;
		const vecAngle = (
			ux: number,
			uy: number,
			vx: number,
			vy: number,
		): number => {
			const dot = ux * vx + uy * vy;
			const l = Math.sqrt((ux * ux + uy * uy) * (vx * vx + vy * vy));
			const cos = l > 0 ? Math.max(-1, Math.min(1, dot / l)) : 1;
			const sign = ux * vy - uy * vx < 0 ? -1 : 1;
			return sign * Math.acos(cos);
		};
		const theta1 = vecAngle(1, 0, (x1p - cxp) / rx, (y1p - cyp) / ry);
		let dTheta = vecAngle(
			(x1p - cxp) / rx,
			(y1p - cyp) / ry,
			(-x1p - cxp) / rx,
			(-y1p - cyp) / ry,
		);
		if (!sweepFlag && dTheta > 0) dTheta -= Math.PI * 2;
		if (sweepFlag && dTheta < 0) dTheta += Math.PI * 2;
		const sp = this._currentSubpath();
		const target = sp ? sp.points : [{ x: x1, y: y1 }];
		if (!sp) this._subpaths.push({ points: target, closed: false });
		appendEllipsePoints(
			target,
			arcCx,
			arcCy,
			rx,
			ry,
			phi,
			theta1,
			theta1 + dTheta,
			sweepFlag === 0,
		);
	}
}

// ---------------------------------------------------------------------------
// Color Parsing & Gradient / Pattern / TextMetrics
// ---------------------------------------------------------------------------

interface RGBA {
	r: number;
	g: number;
	b: number;
	a: number; // 0..1
}

const NAMED_COLORS: Record<string, [number, number, number, number]> = {
	transparent: [0, 0, 0, 0],
	black: [0, 0, 0, 1],
	white: [255, 255, 255, 1],
	red: [255, 0, 0, 1],
	green: [0, 128, 0, 1],
	lime: [0, 255, 0, 1],
	blue: [0, 0, 255, 1],
	yellow: [255, 255, 0, 1],
	cyan: [0, 255, 255, 1],
	aqua: [0, 255, 255, 1],
	magenta: [255, 0, 255, 1],
	fuchsia: [255, 0, 255, 1],
	gray: [128, 128, 128, 1],
	grey: [128, 128, 128, 1],
	silver: [192, 192, 192, 1],
	maroon: [128, 0, 0, 1],
	olive: [128, 128, 0, 1],
	purple: [128, 0, 128, 1],
	teal: [0, 128, 128, 1],
	navy: [0, 0, 128, 1],
	orange: [255, 165, 0, 1],
	pink: [255, 192, 203, 1],
	brown: [165, 42, 42, 1],
	gold: [255, 215, 0, 1],
	indigo: [75, 0, 130, 1],
	violet: [238, 130, 238, 1],
	coral: [255, 127, 80, 1],
	salmon: [250, 128, 114, 1],
	crimson: [220, 20, 60, 1],
	tomato: [255, 99, 71, 1],
	rebeccapurple: [102, 51, 153, 1],
	skyblue: [135, 206, 235, 1],
	steelblue: [70, 130, 180, 1],
	royalblue: [65, 105, 225, 1],
	dodgerblue: [30, 144, 255, 1],
	cornflowerblue: [100, 149, 237, 1],
	darkblue: [0, 0, 139, 1],
	lightblue: [173, 216, 230, 1],
	darkred: [139, 0, 0, 1],
	darkgreen: [0, 100, 0, 1],
	lightgreen: [144, 238, 144, 1],
	darkgray: [169, 169, 169, 1],
	darkgrey: [169, 169, 169, 1],
	lightgray: [211, 211, 211, 1],
	lightgrey: [211, 211, 211, 1],
};
Object.setPrototypeOf(NAMED_COLORS, null);

function clampByte(v: number): number {
	if (!(v > 0)) return 0;
	if (v >= 255) return 255;
	return (v + 0.5) | 0;
}

const FAST_ATAN2_PI = Math.PI;
const FAST_ATAN2_HALF_PI = Math.PI * 0.5;

// Minimax octant polynomial for conic gradients (max error ~2.03e-4 rad).
function fastAtan2(y: number, x: number): number {
	const ax = x < 0 ? -x : x;
	const ay = y < 0 ? -y : y;
	const min = ax < ay ? ax : ay;
	const max = ax < ay ? ay : ax;
	if (max === 0) return 0;
	const a = min / max;
	const s = a * a;
	let r = ((-0.0464964749 * s + 0.15931422) * s - 0.327622764) * s * a + a;
	if (ay > ax) r = FAST_ATAN2_HALF_PI - r;
	if (x < 0) r = FAST_ATAN2_PI - r;
	if (y < 0) r = -r;
	return r;
}

function clampUnit(v: number): number {
	if (!(v > 0)) return 0;
	if (v >= 1) return 1;
	return v;
}

function isValidCompositeOp(op: string): boolean {
	switch (op) {
		case 'source-over':
		case 'source-in':
		case 'source-out':
		case 'source-atop':
		case 'destination-over':
		case 'destination-in':
		case 'destination-out':
		case 'destination-atop':
		case 'lighter':
		case 'copy':
		case 'xor':
		case 'multiply':
		case 'screen':
		case 'overlay':
		case 'darken':
		case 'lighten':
		case 'color-dodge':
		case 'color-burn':
		case 'hard-light':
		case 'soft-light':
		case 'difference':
		case 'exclusion':
		case 'hue':
		case 'saturation':
		case 'color':
		case 'luminosity':
			return true;
		default:
			return false;
	}
}

function blendChannel(op: string, cb: number, cs: number): number {
	switch (op) {
		case 'darken':
			return cb < cs ? cb : cs;
		case 'lighten':
			return cb > cs ? cb : cs;
		case 'color-dodge':
			if (cb === 0) return 0;
			if (cs === 1) return 1;
			return Math.min(1, cb / (1 - cs));
		case 'color-burn':
			if (cb === 1) return 1;
			if (cs === 0) return 0;
			return 1 - Math.min(1, (1 - cb) / cs);
		case 'hard-light':
			return cs <= 0.5 ? 2 * cb * cs : 1 - 2 * (1 - cb) * (1 - cs);
		case 'overlay':
			return cb <= 0.5 ? 2 * cb * cs : 1 - 2 * (1 - cb) * (1 - cs);
		case 'soft-light': {
			if (cs <= 0.5) return cb - (1 - 2 * cs) * cb * (1 - cb);
			const d = cb <= 0.25 ? ((16 * cb - 12) * cb + 4) * cb : Math.sqrt(cb);
			return cb + (2 * cs - 1) * (d - cb);
		}
		case 'difference':
			return Math.abs(cb - cs);
		case 'exclusion':
			return cb + cs - 2 * cb * cs;
		default:
			return cs;
	}
}

function rgbLum(r: number, g: number, b: number): number {
	return 0.3 * r + 0.59 * g + 0.11 * b;
}

function rgbSat(r: number, g: number, b: number): number {
	return Math.max(r, g, b) - Math.min(r, g, b);
}

function clipColor(r: number, g: number, b: number): [number, number, number] {
	const l = rgbLum(r, g, b);
	const n = Math.min(r, g, b);
	const x = Math.max(r, g, b);
	let cr = r;
	let cg = g;
	let cb = b;
	if (n < 0) {
		const denom = l - n;
		cr = l + ((cr - l) * l) / denom;
		cg = l + ((cg - l) * l) / denom;
		cb = l + ((cb - l) * l) / denom;
	}
	if (x > 1) {
		const denom = x - l;
		cr = l + ((cr - l) * (1 - l)) / denom;
		cg = l + ((cg - l) * (1 - l)) / denom;
		cb = l + ((cb - l) * (1 - l)) / denom;
	}
	return [clampUnit(cr), clampUnit(cg), clampUnit(cb)];
}

function setLum(
	r: number,
	g: number,
	b: number,
	l: number,
): [number, number, number] {
	const d = l - rgbLum(r, g, b);
	return clipColor(r + d, g + d, b + d);
}

function setSat(
	r: number,
	g: number,
	b: number,
	s: number,
): [number, number, number] {
	let lo = 0;
	let mid = 1;
	let hi = 2;
	let vLo = r;
	let vMid = g;
	let vHi = b;
	if (vMid < vLo) {
		const ti = lo;
		lo = mid;
		mid = ti;
		const tv = vLo;
		vLo = vMid;
		vMid = tv;
	}
	if (vHi < vMid) {
		const ti = mid;
		mid = hi;
		hi = ti;
		const tv = vMid;
		vMid = vHi;
		vHi = tv;
		if (vMid < vLo) {
			mid = lo;
			const tv2 = vLo;
			vLo = vMid;
			vMid = tv2;
		}
	}
	const out: [number, number, number] = [0, 0, 0];
	if (vHi > vLo) {
		out[mid] = ((vMid - vLo) * s) / (vHi - vLo);
		out[hi] = s;
	}
	return out;
}

function blendRgb(
	op: string,
	sr: number,
	sg: number,
	sb: number,
	dr: number,
	dg: number,
	db: number,
): [number, number, number] {
	if (op === 'hue') {
		const [r, g, b] = setSat(sr, sg, sb, rgbSat(dr, dg, db));
		return setLum(r, g, b, rgbLum(dr, dg, db));
	}
	if (op === 'saturation') {
		const [r, g, b] = setSat(dr, dg, db, rgbSat(sr, sg, sb));
		return setLum(r, g, b, rgbLum(dr, dg, db));
	}
	if (op === 'color') {
		return setLum(sr, sg, sb, rgbLum(dr, dg, db));
	}
	if (op === 'luminosity') {
		return setLum(dr, dg, db, rgbLum(sr, sg, sb));
	}
	return [
		blendChannel(op, dr, sr),
		blendChannel(op, dg, sg),
		blendChannel(op, db, sb),
	];
}

function blendPackedOpU32(
	op: string,
	dp: number,
	sr: number,
	sg: number,
	sb: number,
	sa: number,
): number {
	const srcA = clampUnit(sa);
	if (op === 'copy') {
		return (
			((clampByte(srcA * 255) << 24) |
				((clampByte(sb) & 255) << 16) |
				((clampByte(sg) & 255) << 8) |
				(clampByte(sr) & 255)) >>>
			0
		);
	}
	const dr = dp & 255;
	const dg = (dp >>> 8) & 255;
	const db = (dp >>> 16) & 255;
	const dstA = (dp >>> 24) / 255;
	if (op === 'multiply') {
		if (srcA >= 1 && dstA >= 1) {
			return (
				(0xff000000 |
					((((sb * db) / 255 + 0.5) | 0) << 16) |
					((((sg * dg) / 255 + 0.5) | 0) << 8) |
					(((sr * dr) / 255 + 0.5) | 0)) >>>
				0
			);
		}
		const outA = srcA + dstA - srcA * dstA;
		if (outA <= 0) return 0;
		const invOutA = 1 / outA;
		const kSrc = srcA * (1 - dstA);
		const kDst = dstA * (1 - srcA);
		const kBoth = srcA * dstA;
		const r = clampByte(
			(kSrc * sr + kDst * dr + kBoth * ((sr * dr) / 255)) * invOutA,
		);
		const g = clampByte(
			(kSrc * sg + kDst * dg + kBoth * ((sg * dg) / 255)) * invOutA,
		);
		const b = clampByte(
			(kSrc * sb + kDst * db + kBoth * ((sb * db) / 255)) * invOutA,
		);
		return ((clampByte(outA * 255) << 24) | (b << 16) | (g << 8) | r) >>> 0;
	}
	if (op === 'screen') {
		if (srcA >= 1 && dstA >= 1) {
			return (
				(0xff000000 |
					(((255 - ((255 - sb) * (255 - db)) / 255 + 0.5) | 0) << 16) |
					(((255 - ((255 - sg) * (255 - dg)) / 255 + 0.5) | 0) << 8) |
					((255 - ((255 - sr) * (255 - dr)) / 255 + 0.5) | 0)) >>>
				0
			);
		}
		const outA = srcA + dstA - srcA * dstA;
		if (outA <= 0) return 0;
		const invOutA = 1 / outA;
		const kSrc = srcA * (1 - dstA);
		const kDst = dstA * (1 - srcA);
		const kBoth = srcA * dstA;
		const r = clampByte(
			(kSrc * sr +
				kDst * dr +
				kBoth * (255 - ((255 - sr) * (255 - dr)) / 255)) *
				invOutA,
		);
		const g = clampByte(
			(kSrc * sg +
				kDst * dg +
				kBoth * (255 - ((255 - sg) * (255 - dg)) / 255)) *
				invOutA,
		);
		const b = clampByte(
			(kSrc * sb +
				kDst * db +
				kBoth * (255 - ((255 - sb) * (255 - db)) / 255)) *
				invOutA,
		);
		return ((clampByte(outA * 255) << 24) | (b << 16) | (g << 8) | r) >>> 0;
	}
	if (srcA >= 1 && dstA >= 1) {
		if (op === 'darken') {
			return (
				(0xff000000 |
					((sb < db ? sb : db) << 16) |
					((sg < dg ? sg : dg) << 8) |
					(sr < dr ? sr : dr)) >>>
				0
			);
		}
		if (op === 'lighten') {
			return (
				(0xff000000 |
					((sb > db ? sb : db) << 16) |
					((sg > dg ? sg : dg) << 8) |
					(sr > dr ? sr : dr)) >>>
				0
			);
		}
		if (op === 'difference') {
			return (
				(0xff000000 |
					((sb > db ? sb - db : db - sb) << 16) |
					((sg > dg ? sg - dg : dg - sg) << 8) |
					(sr > dr ? sr - dr : dr - sr)) >>>
				0
			);
		}
		if (op === 'exclusion') {
			const inv255 = 1 / 255;
			return (
				(0xff000000 |
					(((sb + db - 2 * sb * db * inv255 + 0.5) | 0) << 16) |
					(((sg + dg - 2 * sg * dg * inv255 + 0.5) | 0) << 8) |
					((sr + dr - 2 * sr * dr * inv255 + 0.5) | 0)) >>>
				0
			);
		}
		if (op === 'overlay') {
			const inv255 = 1 / 255;
			const br =
				dr <= 127
					? 2 * sr * dr * inv255
					: 255 - 2 * (255 - sr) * (255 - dr) * inv255;
			const bg =
				dg <= 127
					? 2 * sg * dg * inv255
					: 255 - 2 * (255 - sg) * (255 - dg) * inv255;
			const bb =
				db <= 127
					? 2 * sb * db * inv255
					: 255 - 2 * (255 - sb) * (255 - db) * inv255;
			return (
				(0xff000000 |
					(((bb + 0.5) | 0) << 16) |
					(((bg + 0.5) | 0) << 8) |
					((br + 0.5) | 0)) >>>
				0
			);
		}
	}
	let fa: number;
	let fb: number;
	switch (op) {
		case 'source-in':
			fa = dstA;
			fb = 0;
			break;
		case 'source-out':
			fa = 1 - dstA;
			fb = 0;
			break;
		case 'source-atop':
			fa = dstA;
			fb = 1 - srcA;
			break;
		case 'destination-over':
			fa = 1 - dstA;
			fb = 1;
			break;
		case 'destination-in':
			fa = 0;
			fb = srcA;
			break;
		case 'destination-out':
			fa = 0;
			fb = 1 - srcA;
			break;
		case 'destination-atop':
			fa = 1 - dstA;
			fb = srcA;
			break;
		case 'lighter':
			fa = 1;
			fb = 1;
			break;
		case 'xor':
			fa = 1 - dstA;
			fb = 1 - srcA;
			break;
		case 'overlay':
		case 'darken':
		case 'lighten':
		case 'color-dodge':
		case 'color-burn':
		case 'hard-light':
		case 'soft-light':
		case 'difference':
		case 'exclusion': {
			const outA = srcA + dstA - srcA * dstA;
			if (outA <= 0) return 0;
			const inv255 = 1 / 255;
			let br: number;
			let bg: number;
			let bb: number;
			if (op === 'darken') {
				br = sr < dr ? sr : dr;
				bg = sg < dg ? sg : dg;
				bb = sb < db ? sb : db;
			} else if (op === 'lighten') {
				br = sr > dr ? sr : dr;
				bg = sg > dg ? sg : dg;
				bb = sb > db ? sb : db;
			} else if (op === 'difference') {
				br = sr > dr ? sr - dr : dr - sr;
				bg = sg > dg ? sg - dg : dg - sg;
				bb = sb > db ? sb - db : db - sb;
			} else if (op === 'exclusion') {
				br = sr + dr - 2 * sr * dr * inv255;
				bg = sg + dg - 2 * sg * dg * inv255;
				bb = sb + db - 2 * sb * db * inv255;
			} else if (op === 'overlay') {
				br =
					dr <= 127
						? 2 * sr * dr * inv255
						: 255 - 2 * (255 - sr) * (255 - dr) * inv255;
				bg =
					dg <= 127
						? 2 * sg * dg * inv255
						: 255 - 2 * (255 - sg) * (255 - dg) * inv255;
				bb =
					db <= 127
						? 2 * sb * db * inv255
						: 255 - 2 * (255 - sb) * (255 - db) * inv255;
			} else if (op === 'hard-light') {
				br =
					sr <= 127
						? 2 * sr * dr * inv255
						: 255 - 2 * (255 - sr) * (255 - dr) * inv255;
				bg =
					sg <= 127
						? 2 * sg * dg * inv255
						: 255 - 2 * (255 - sg) * (255 - dg) * inv255;
				bb =
					sb <= 127
						? 2 * sb * db * inv255
						: 255 - 2 * (255 - sb) * (255 - db) * inv255;
			} else if (op === 'color-dodge') {
				br =
					dr === 0 ? 0 : sr === 255 ? 255 : Math.min(255, dr / (1 - sr / 255));
				bg =
					dg === 0 ? 0 : sg === 255 ? 255 : Math.min(255, dg / (1 - sg / 255));
				bb =
					db === 0 ? 0 : sb === 255 ? 255 : Math.min(255, db / (1 - sb / 255));
			} else if (op === 'color-burn') {
				br =
					dr === 255
						? 255
						: sr === 0
							? 0
							: 255 - Math.min(255, (255 - dr) / (sr / 255));
				bg =
					dg === 255
						? 255
						: sg === 0
							? 0
							: 255 - Math.min(255, (255 - dg) / (sg / 255));
				bb =
					db === 255
						? 255
						: sb === 0
							? 0
							: 255 - Math.min(255, (255 - db) / (sb / 255));
			} else {
				const cbR = dr * inv255;
				const csR = sr * inv255;
				br =
					(csR <= 0.5
						? cbR - (1 - 2 * csR) * cbR * (1 - cbR)
						: cbR +
							(2 * csR - 1) *
								((cbR <= 0.25
									? ((16 * cbR - 12) * cbR + 4) * cbR
									: Math.sqrt(cbR)) -
									cbR)) * 255;
				const cbG = dg * inv255;
				const csG = sg * inv255;
				bg =
					(csG <= 0.5
						? cbG - (1 - 2 * csG) * cbG * (1 - cbG)
						: cbG +
							(2 * csG - 1) *
								((cbG <= 0.25
									? ((16 * cbG - 12) * cbG + 4) * cbG
									: Math.sqrt(cbG)) -
									cbG)) * 255;
				const cbB = db * inv255;
				const csB = sb * inv255;
				bb =
					(csB <= 0.5
						? cbB - (1 - 2 * csB) * cbB * (1 - cbB)
						: cbB +
							(2 * csB - 1) *
								((cbB <= 0.25
									? ((16 * cbB - 12) * cbB + 4) * cbB
									: Math.sqrt(cbB)) -
									cbB)) * 255;
			}
			if (srcA >= 1 && dstA >= 1) {
				return (
					(0xff000000 |
						(clampByte(bb) << 16) |
						(clampByte(bg) << 8) |
						clampByte(br)) >>>
					0
				);
			}
			const invOutA = 1 / outA;
			const kSrc = srcA * (1 - dstA);
			const kDst = dstA * (1 - srcA);
			const kBoth = srcA * dstA;
			const r = clampByte((kSrc * sr + kDst * dr + kBoth * br) * invOutA);
			const g = clampByte((kSrc * sg + kDst * dg + kBoth * bg) * invOutA);
			const b = clampByte((kSrc * sb + kDst * db + kBoth * bb) * invOutA);
			return ((clampByte(outA * 255) << 24) | (b << 16) | (g << 8) | r) >>> 0;
		}
		case 'hue':
		case 'saturation':
		case 'color':
		case 'luminosity': {
			const outA = srcA + dstA - srcA * dstA;
			if (outA <= 0) return 0;
			const srN = sr / 255;
			const sgN = sg / 255;
			const sbN = sb / 255;
			const drN = dr / 255;
			const dgN = dg / 255;
			const dbN = db / 255;
			const sLum = 0.3 * srN + 0.59 * sgN + 0.11 * sbN;
			const dLum = 0.3 * drN + 0.59 * dgN + 0.11 * dbN;
			let br: number;
			let bg: number;
			let bb: number;
			let targetLum = dLum;
			if (op === 'color') {
				br = srN;
				bg = sgN;
				bb = sbN;
			} else if (op === 'luminosity') {
				br = drN;
				bg = dgN;
				bb = dbN;
				targetLum = sLum;
			} else {
				const sat =
					op === 'hue'
						? Math.max(drN, dgN, dbN) - Math.min(drN, dgN, dbN)
						: Math.max(srN, sgN, sbN) - Math.min(srN, sgN, sbN);
				let v0 = op === 'hue' ? srN : drN;
				let v1 = op === 'hue' ? sgN : dgN;
				let v2 = op === 'hue' ? sbN : dbN;
				let lo = 0;
				let mid = 1;
				if (v1 < v0) {
					lo = 1;
					mid = 0;
					const tv = v0;
					v0 = v1;
					v1 = tv;
				}
				if (v2 < v1) {
					mid = 2;
					const tv = v1;
					v1 = v2;
					v2 = tv;
				}
				if (v1 < v0) {
					const ti = lo;
					lo = mid;
					mid = ti;
					const tv = v0;
					v0 = v1;
					v1 = tv;
				}
				if (v2 > v0) {
					v1 = ((v1 - v0) * sat) / (v2 - v0);
					v2 = sat;
				} else {
					v1 = 0;
					v2 = 0;
				}
				v0 = 0;
				br = lo === 0 ? v0 : mid === 0 ? v1 : v2;
				bg = lo === 1 ? v0 : mid === 1 ? v1 : v2;
				bb = lo === 2 ? v0 : mid === 2 ? v1 : v2;
			}
			const d = targetLum - (0.3 * br + 0.59 * bg + 0.11 * bb);
			br += d;
			bg += d;
			bb += d;
			const l = 0.3 * br + 0.59 * bg + 0.11 * bb;
			const n = br < bg ? (br < bb ? br : bb) : bg < bb ? bg : bb;
			const x = br > bg ? (br > bb ? br : bb) : bg > bb ? bg : bb;
			if (n < 0) {
				const denom = l - n;
				br = l + ((br - l) * l) / denom;
				bg = l + ((bg - l) * l) / denom;
				bb = l + ((bb - l) * l) / denom;
			}
			if (x > 1) {
				const denom = x - l;
				br = l + ((br - l) * (1 - l)) / denom;
				bg = l + ((bg - l) * (1 - l)) / denom;
				bb = l + ((bb - l) * (1 - l)) / denom;
			}
			br = br <= 0 ? 0 : br >= 1 ? 1 : br;
			bg = bg <= 0 ? 0 : bg >= 1 ? 1 : bg;
			bb = bb <= 0 ? 0 : bb >= 1 ? 1 : bb;
			if (srcA >= 1 && dstA >= 1) {
				return (
					(0xff000000 |
						(clampByte(bb * 255) << 16) |
						(clampByte(bg * 255) << 8) |
						clampByte(br * 255)) >>>
					0
				);
			}
			const invOutA = 1 / outA;
			const kSrc = srcA * (1 - dstA);
			const kDst = dstA * (1 - srcA);
			const kBoth = srcA * dstA;
			const r = clampByte((kSrc * sr + kDst * dr + kBoth * br * 255) * invOutA);
			const g = clampByte((kSrc * sg + kDst * dg + kBoth * bg * 255) * invOutA);
			const b = clampByte((kSrc * sb + kDst * db + kBoth * bb * 255) * invOutA);
			return ((clampByte(outA * 255) << 24) | (b << 16) | (g << 8) | r) >>> 0;
		}
		default:
			fa = 1;
			fb = 1 - srcA;
			break;
	}
	const outA = clampUnit(srcA * fa + dstA * fb);
	if (outA <= 0) return 0;
	const invOutA = 1 / outA;
	const r = clampByte((sr * srcA * fa + dr * dstA * fb) * invOutA);
	const g = clampByte((sg * srcA * fa + dg * dstA * fb) * invOutA);
	const b = clampByte((sb * srcA * fa + db * dstA * fb) * invOutA);
	return ((clampByte(outA * 255) << 24) | (b << 16) | (g << 8) | r) >>> 0;
}

const BLEND_LUT_R = new Float64Array(256);
const BLEND_LUT_G = new Float64Array(256);
const BLEND_LUT_B = new Float64Array(256);
const SEP_LUT_R_U8 = new Uint8Array(256);
const SEP_LUT_G_U8 = new Uint8Array(256);
const SEP_LUT_B_U8 = new Uint8Array(256);

let _strokeSpanLo = 0;
let _strokeSpanHi = 0;

function computeStrokeRectRowSpan(
	p0x: number,
	ryUy: number,
	ryUx: number,
	ux: number,
	uy: number,
	invUx: number,
	invUy: number,
	alongMin: number,
	alongMax: number,
	halfW: number,
	minX: number,
	maxX: number,
): boolean {
	let rxLo = -Infinity;
	let rxHi = Infinity;
	if (ux > 0) {
		const a0 = (alongMin - ryUy) * invUx;
		const a1 = (alongMax - ryUy) * invUx;
		if (a0 > rxLo) rxLo = a0;
		if (a1 < rxHi) rxHi = a1;
	} else if (ux < 0) {
		const a0 = (alongMax - ryUy) * invUx;
		const a1 = (alongMin - ryUy) * invUx;
		if (a0 > rxLo) rxLo = a0;
		if (a1 < rxHi) rxHi = a1;
	} else if (ryUy < alongMin || ryUy > alongMax) {
		return false;
	}
	if (uy > 0) {
		const pLo = (ryUx - halfW) * invUy;
		const pHi = (ryUx + halfW) * invUy;
		if (pLo > rxLo) rxLo = pLo;
		if (pHi < rxHi) rxHi = pHi;
	} else if (uy < 0) {
		const pLo = (ryUx + halfW) * invUy;
		const pHi = (ryUx - halfW) * invUy;
		if (pLo > rxLo) rxLo = pLo;
		if (pHi < rxHi) rxHi = pHi;
	} else if (ryUx < -halfW || ryUx > halfW) {
		return false;
	}
	if (rxLo > rxHi) return false;
	let lo = Math.max(minX, Math.floor(rxLo + p0x - 0.5) - 1);
	let hi = Math.min(maxX, Math.ceil(rxHi + p0x - 0.5) + 1);
	while (lo <= hi) {
		const rx = lo + 0.5 - p0x;
		const along = rx * ux + ryUy;
		const perp = -rx * uy + ryUx;
		if (
			along >= alongMin &&
			along <= alongMax &&
			perp >= -halfW &&
			perp <= halfW
		) {
			break;
		}
		lo++;
	}
	while (hi >= lo) {
		const rx = hi + 0.5 - p0x;
		const along = rx * ux + ryUy;
		const perp = -rx * uy + ryUx;
		if (
			along >= alongMin &&
			along <= alongMax &&
			perp >= -halfW &&
			perp <= halfW
		) {
			break;
		}
		hi--;
	}
	if (lo > hi) return false;
	_strokeSpanLo = lo;
	_strokeSpanHi = hi;
	return true;
}

function buildGradLut256(
	stops: ReadonlyArray<{ offset: number; color: RGBA }>,
	firstPacked: number,
	lastPacked: number,
): Uint32Array {
	const stopCount = stops.length;
	const firstOff = stops[0].offset;
	const lastOff = stops[stopCount - 1].offset;
	const lut = new Uint32Array(256);
	let sIdx = 0;
	for (let i = 0; i < 256; i++) {
		const t = i / 255;
		if (t <= firstOff) {
			lut[i] = firstPacked;
		} else if (t >= lastOff) {
			lut[i] = lastPacked;
		} else {
			while (sIdx < stopCount - 2 && t > stops[sIdx + 1].offset) sIdx++;
			const a = stops[sIdx];
			const b = stops[sIdx + 1];
			const span = b.offset - a.offset;
			const f = span > 0 ? (t - a.offset) / span : 0;
			const r = (a.color.r + (b.color.r - a.color.r) * f + 0.5) | 0;
			const g = (a.color.g + (b.color.g - a.color.g) * f + 0.5) | 0;
			const bl = (a.color.b + (b.color.b - a.color.b) * f + 0.5) | 0;
			lut[i] =
				(0xff000000 | ((bl & 255) << 16) | ((g & 255) << 8) | (r & 255)) >>> 0;
		}
	}
	return lut;
}

function buildGradLut256Alpha(
	stops: ReadonlyArray<{ offset: number; color: RGBA }>,
): Uint32Array {
	const stopCount = stops.length;
	const first = stops[0];
	const last = stops[stopCount - 1];
	const firstOff = first.offset;
	const lastOff = last.offset;
	const firstPacked =
		((clampByte(first.color.a * 255) << 24) |
			((first.color.b & 255) << 16) |
			((first.color.g & 255) << 8) |
			(first.color.r & 255)) >>>
		0;
	const lastPacked =
		((clampByte(last.color.a * 255) << 24) |
			((last.color.b & 255) << 16) |
			((last.color.g & 255) << 8) |
			(last.color.r & 255)) >>>
		0;
	const lut = new Uint32Array(256);
	let sIdx = 0;
	for (let i = 0; i < 256; i++) {
		const t = i / 255;
		if (t <= firstOff) {
			lut[i] = firstPacked;
		} else if (t >= lastOff) {
			lut[i] = lastPacked;
		} else {
			while (sIdx < stopCount - 2 && t > stops[sIdx + 1].offset) sIdx++;
			const a = stops[sIdx];
			const b = stops[sIdx + 1];
			const span = b.offset - a.offset;
			const f = span > 0 ? (t - a.offset) / span : 0;
			const r = (a.color.r + (b.color.r - a.color.r) * f + 0.5) | 0;
			const g = (a.color.g + (b.color.g - a.color.g) * f + 0.5) | 0;
			const bl = (a.color.b + (b.color.b - a.color.b) * f + 0.5) | 0;
			const al = clampByte((a.color.a + (b.color.a - a.color.a) * f) * 255);
			lut[i] =
				((al << 24) | ((bl & 255) << 16) | ((g & 255) << 8) | (r & 255)) >>> 0;
		}
	}
	return lut;
}

function hslToRgb(h: number, s: number, l: number): [number, number, number] {
	const hue = (((h % 360) + 360) % 360) / 360;
	if (s === 0) {
		const v = clampByte(l * 255);
		return [v, v, v];
	}
	const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
	const p = 2 * l - q;
	const hue2rgb = (t: number): number => {
		let tt = t;
		if (tt < 0) tt += 1;
		if (tt > 1) tt -= 1;
		if (tt < 1 / 6) return p + (q - p) * 6 * tt;
		if (tt < 1 / 2) return q;
		if (tt < 2 / 3) return p + (q - p) * (2 / 3 - tt) * 6;
		return p;
	};
	return [
		clampByte(hue2rgb(hue + 1 / 3) * 255),
		clampByte(hue2rgb(hue) * 255),
		clampByte(hue2rgb(hue - 1 / 3) * 255),
	];
}

const parseHueDegrees = parseCssAngleDeg;

function parseColorChannel(raw: string): number {
	const s = raw.trim();
	if (s.endsWith('%')) {
		return clampByte((parseFloat(s) / 100) * 255);
	}
	return clampByte(parseFloat(s));
}

function parseAlphaChannel(raw: string): number {
	const s = raw.trim();
	if (s.endsWith('%')) {
		return clampUnit(parseFloat(s) / 100);
	}
	return clampUnit(parseFloat(s));
}

const COLOR_CACHE_MAX = 512;
const COLOR_PARSE_CACHE = new Map<string, RGBA | null>();
let fastColorPos = 0;

function isAsciiSpace(code: number): boolean {
	return code === 32 || code === 9 || code === 10 || code === 13 || code === 12;
}

function hexDigit(code: number): number {
	if (code >= 48 && code <= 57) return code - 48;
	const lower = code | 32;
	if (lower >= 97 && lower <= 102) return lower - 87;
	return -1;
}

function parseFastUnsignedNumber(input: string, end: number): number {
	let pos = fastColorPos;
	while (pos < end && isAsciiSpace(input.charCodeAt(pos))) pos++;
	let hasDigit = false;
	let value = 0;
	while (pos < end) {
		const c = input.charCodeAt(pos);
		if (c >= 48 && c <= 57) {
			hasDigit = true;
			value = value * 10 + (c - 48);
			pos++;
		} else {
			break;
		}
	}
	if (pos < end && input.charCodeAt(pos) === 46) {
		pos++;
		let fracNum = 0;
		let fracScale = 1;
		while (pos < end) {
			const c = input.charCodeAt(pos);
			if (c >= 48 && c <= 57) {
				hasDigit = true;
				fracNum = fracNum * 10 + (c - 48);
				fracScale *= 10;
				if (fracScale > 1e15) return Number.NaN;
				pos++;
			} else {
				break;
			}
		}
		if (fracScale > 1) {
			value += fracNum / fracScale;
		}
	}
	if (!hasDigit) return Number.NaN;
	while (pos < end && isAsciiSpace(input.charCodeAt(pos))) pos++;
	fastColorPos = pos;
	return value;
}

function parseCssColorFast(input: string): RGBA | undefined {
	const len = input.length;
	let start = 0;
	let end = len;
	while (start < end && isAsciiSpace(input.charCodeAt(start))) start++;
	while (end > start && isAsciiSpace(input.charCodeAt(end - 1))) end--;
	const span = end - start;
	if (span === 0) return undefined;

	const first = input.charCodeAt(start);
	if (first === 35) {
		const hexLen = span - 1;
		if (hexLen === 3) {
			const h0 = hexDigit(input.charCodeAt(start + 1));
			const h1 = hexDigit(input.charCodeAt(start + 2));
			const h2 = hexDigit(input.charCodeAt(start + 3));
			if (h0 < 0 || h1 < 0 || h2 < 0) return undefined;
			return { r: h0 * 17, g: h1 * 17, b: h2 * 17, a: 1 };
		}
		if (hexLen === 4) {
			const h0 = hexDigit(input.charCodeAt(start + 1));
			const h1 = hexDigit(input.charCodeAt(start + 2));
			const h2 = hexDigit(input.charCodeAt(start + 3));
			const h3 = hexDigit(input.charCodeAt(start + 4));
			if (h0 < 0 || h1 < 0 || h2 < 0 || h3 < 0) return undefined;
			return { r: h0 * 17, g: h1 * 17, b: h2 * 17, a: (h3 * 17) / 255 };
		}
		if (hexLen === 6) {
			const h0 = hexDigit(input.charCodeAt(start + 1));
			const h1 = hexDigit(input.charCodeAt(start + 2));
			const h2 = hexDigit(input.charCodeAt(start + 3));
			const h3 = hexDigit(input.charCodeAt(start + 4));
			const h4 = hexDigit(input.charCodeAt(start + 5));
			const h5 = hexDigit(input.charCodeAt(start + 6));
			if (h0 < 0 || h1 < 0 || h2 < 0 || h3 < 0 || h4 < 0 || h5 < 0) {
				return undefined;
			}
			return {
				r: (h0 << 4) | h1,
				g: (h2 << 4) | h3,
				b: (h4 << 4) | h5,
				a: 1,
			};
		}
		if (hexLen === 8) {
			const h0 = hexDigit(input.charCodeAt(start + 1));
			const h1 = hexDigit(input.charCodeAt(start + 2));
			const h2 = hexDigit(input.charCodeAt(start + 3));
			const h3 = hexDigit(input.charCodeAt(start + 4));
			const h4 = hexDigit(input.charCodeAt(start + 5));
			const h5 = hexDigit(input.charCodeAt(start + 6));
			const h6 = hexDigit(input.charCodeAt(start + 7));
			const h7 = hexDigit(input.charCodeAt(start + 8));
			if (
				h0 < 0 ||
				h1 < 0 ||
				h2 < 0 ||
				h3 < 0 ||
				h4 < 0 ||
				h5 < 0 ||
				h6 < 0 ||
				h7 < 0
			) {
				return undefined;
			}
			return {
				r: (h0 << 4) | h1,
				g: (h2 << 4) | h3,
				b: (h4 << 4) | h5,
				a: ((h6 << 4) | h7) / 255,
			};
		}
		return undefined;
	}

	if (
		span >= 10 &&
		(first | 32) === 114 &&
		(input.charCodeAt(start + 1) | 32) === 103 &&
		(input.charCodeAt(start + 2) | 32) === 98
	) {
		let pos = start + 3;
		if ((input.charCodeAt(pos) | 32) === 97) pos++;
		if (pos >= end || input.charCodeAt(pos) !== 40) return undefined;
		pos++;
		fastColorPos = pos;
		const r = parseFastUnsignedNumber(input, end);
		if (
			Number.isNaN(r) ||
			fastColorPos >= end ||
			input.charCodeAt(fastColorPos) !== 44
		) {
			return undefined;
		}
		fastColorPos++;
		const g = parseFastUnsignedNumber(input, end);
		if (
			Number.isNaN(g) ||
			fastColorPos >= end ||
			input.charCodeAt(fastColorPos) !== 44
		) {
			return undefined;
		}
		fastColorPos++;
		const b = parseFastUnsignedNumber(input, end);
		if (Number.isNaN(b) || fastColorPos >= end) return undefined;
		let a = 1;
		if (input.charCodeAt(fastColorPos) === 44) {
			fastColorPos++;
			a = parseFastUnsignedNumber(input, end);
			if (Number.isNaN(a) || fastColorPos >= end) return undefined;
		}
		if (input.charCodeAt(fastColorPos) !== 41 || fastColorPos + 1 !== end) {
			return undefined;
		}
		return {
			r: clampByte(r),
			g: clampByte(g),
			b: clampByte(b),
			a: clampUnit(a),
		};
	}

	return undefined;
}

const COLOR_CACHE_EVICT_BATCH = COLOR_CACHE_MAX >> 3;

function cacheCssColor(input: string, result: RGBA | null): RGBA | null {
	if (input.length <= 64) {
		if (COLOR_PARSE_CACHE.size >= COLOR_CACHE_MAX) {
			let evicted = 0;
			for (const key of COLOR_PARSE_CACHE.keys()) {
				COLOR_PARSE_CACHE.delete(key);
				if (++evicted >= COLOR_CACHE_EVICT_BATCH) break;
			}
		}
		COLOR_PARSE_CACHE.set(input, result);
	}
	return result;
}

const COLOR_WS_SPLIT_RE = /\s+/;

function matchColorFuncBody(s: string, prefix: string): string | null {
	const pLen = prefix.length;
	const len = s.length;
	if (
		len <= pLen + 1 ||
		!s.startsWith(prefix) ||
		s.charCodeAt(len - 1) !== 41
	) {
		return null;
	}
	const open = s.charCodeAt(pLen) === 97 ? pLen + 1 : pLen;
	if (s.charCodeAt(open) !== 40 || open + 2 >= len) return null;
	if (s.indexOf(')', open + 1) !== len - 1) return null;
	return s.slice(open + 1, len - 1);
}

function splitCssColorParts(body: string): string[] {
	const firstComma = body.indexOf(',');
	if (firstComma !== -1) {
		const out: string[] = [body.slice(0, firstComma)];
		let start = firstComma + 1;
		for (;;) {
			const next = body.indexOf(',', start);
			if (next === -1) {
				out.push(body.slice(start));
				return out;
			}
			out.push(body.slice(start, next));
			start = next + 1;
		}
	}
	const len = body.length;
	const out: string[] = [];
	let i = 0;
	while (i < len) {
		let c = body.charCodeAt(i);
		if (c === 32 || c === 47 || (c >= 9 && c <= 13)) {
			i++;
			continue;
		}
		// Fall back to regex splitting so non-ASCII JS whitespace keeps exact parity.
		if (c > 127) {
			return (
				body.indexOf('/') === -1 ? body : body.replace(/\s*\/\s*/, ' ')
			).split(COLOR_WS_SPLIT_RE);
		}
		const start = i++;
		while (i < len) {
			c = body.charCodeAt(i);
			if (c === 32 || c === 47 || (c >= 9 && c <= 13)) break;
			if (c > 127) {
				return (
					body.indexOf('/') === -1 ? body : body.replace(/\s*\/\s*/, ' ')
				).split(COLOR_WS_SPLIT_RE);
			}
			i++;
		}
		out.push(body.slice(start, i));
	}
	return out;
}

function hexNibble(c: number): number {
	if (c >= 48 && c <= 57) return c - 48;
	if (c >= 97 && c <= 102) return c - 87;
	return -1;
}

export function parseCssColor(input: string): RGBA | null {
	const cached = COLOR_PARSE_CACHE.get(input);
	if (cached !== undefined) return cached;

	const fast = parseCssColorFast(input);
	if (fast !== undefined) {
		return cacheCssColor(input, fast);
	}

	const s = input.trim().toLowerCase();
	if (!s) return cacheCssColor(input, null);

	const named = NAMED_COLORS[s];
	if (named) {
		return cacheCssColor(input, {
			r: named[0],
			g: named[1],
			b: named[2],
			a: named[3],
		});
	}

	if (s[0] === '#') {
		const hLen = s.length - 1;
		if (hLen === 3 || hLen === 4) {
			const r = hexNibble(s.charCodeAt(1));
			const g = hexNibble(s.charCodeAt(2));
			const b = hexNibble(s.charCodeAt(3));
			if (r < 0 || g < 0 || b < 0) return cacheCssColor(input, null);
			if (hLen === 3) {
				return cacheCssColor(input, {
					r: (r << 4) | r,
					g: (g << 4) | g,
					b: (b << 4) | b,
					a: 1,
				});
			}
			const a = hexNibble(s.charCodeAt(4));
			if (a < 0) return cacheCssColor(input, null);
			return cacheCssColor(input, {
				r: (r << 4) | r,
				g: (g << 4) | g,
				b: (b << 4) | b,
				a: ((a << 4) | a) / 255,
			});
		}
		if (hLen === 6 || hLen === 8) {
			const r1 = hexNibble(s.charCodeAt(1));
			const r2 = hexNibble(s.charCodeAt(2));
			const g1 = hexNibble(s.charCodeAt(3));
			const g2 = hexNibble(s.charCodeAt(4));
			const b1 = hexNibble(s.charCodeAt(5));
			const b2 = hexNibble(s.charCodeAt(6));
			if (r1 < 0 || r2 < 0 || g1 < 0 || g2 < 0 || b1 < 0 || b2 < 0) {
				return cacheCssColor(input, null);
			}
			if (hLen === 6) {
				return cacheCssColor(input, {
					r: (r1 << 4) | r2,
					g: (g1 << 4) | g2,
					b: (b1 << 4) | b2,
					a: 1,
				});
			}
			const a1 = hexNibble(s.charCodeAt(7));
			const a2 = hexNibble(s.charCodeAt(8));
			if (a1 < 0 || a2 < 0) return cacheCssColor(input, null);
			return cacheCssColor(input, {
				r: (r1 << 4) | r2,
				g: (g1 << 4) | g2,
				b: (b1 << 4) | b2,
				a: ((a1 << 4) | a2) / 255,
			});
		}
		return cacheCssColor(input, null);
	}

	const rgbBody = matchColorFuncBody(s, 'rgb');
	if (rgbBody !== null) {
		const parts = splitCssColorParts(rgbBody.trim());
		if (parts.length !== 3 && parts.length !== 4) {
			return cacheCssColor(input, null);
		}
		const r = parseColorChannel(parts[0]);
		const g = parseColorChannel(parts[1]);
		const b = parseColorChannel(parts[2]);
		const a = parts.length === 4 ? parseAlphaChannel(parts[3]) : 1;
		if (
			Number.isNaN(r) ||
			Number.isNaN(g) ||
			Number.isNaN(b) ||
			Number.isNaN(a)
		) {
			return cacheCssColor(input, null);
		}
		return cacheCssColor(input, { r, g, b, a });
	}

	const hslBody = matchColorFuncBody(s, 'hsl');
	if (hslBody !== null) {
		const parts = splitCssColorParts(hslBody.trim());
		if (parts.length !== 3 && parts.length !== 4) {
			return cacheCssColor(input, null);
		}
		const h = parseHueDegrees(parts[0]);
		const sat = clampUnit(parseFloat(parts[1]) / 100);
		const lit = clampUnit(parseFloat(parts[2]) / 100);
		const a = parts.length === 4 ? parseAlphaChannel(parts[3]) : 1;
		if (
			Number.isNaN(h) ||
			Number.isNaN(sat) ||
			Number.isNaN(lit) ||
			Number.isNaN(a)
		) {
			return cacheCssColor(input, null);
		}
		const [r, g, b] = hslToRgb(h, sat, lit);
		return cacheCssColor(input, { r, g, b, a });
	}

	return cacheCssColor(input, null);
}

const HEX_DIGITS = '0123456789abcdef';

function serializeColor(c: RGBA): string {
	if (c.a === 1) {
		return `#${HEX_DIGITS[(c.r >>> 4) & 15]}${HEX_DIGITS[c.r & 15]}${HEX_DIGITS[(c.g >>> 4) & 15]}${HEX_DIGITS[c.g & 15]}${HEX_DIGITS[(c.b >>> 4) & 15]}${HEX_DIGITS[c.b & 15]}`;
	}
	return `rgba(${c.r}, ${c.g}, ${c.b}, ${Number(c.a.toFixed(4))})`;
}

const serializedColorCache = new WeakMap<RGBA, string>();

function serializeColorCached(c: RGBA): string {
	const cached = serializedColorCache.get(c);
	if (cached !== undefined) return cached;
	const out = serializeColor(c);
	serializedColorCache.set(c, out);
	return out;
}

export class VirtualCanvasGradient {
	get [Symbol.toStringTag](): string {
		return 'CanvasGradient';
	}

	readonly kind: 'linear' | 'radial' | 'conic';
	readonly params: number[];
	private _stops: Array<{ offset: number; color: RGBA }> = [];
	private _lutOpaqueCache: Uint32Array | null = null;
	private _lutAlphaCache: Uint32Array | null = null;

	_getStops(): Array<{ offset: number; color: RGBA }> {
		return this._stops;
	}

	_getMultiLutOpaque(firstPacked: number, lastPacked: number): Uint32Array {
		if (this._lutOpaqueCache) return this._lutOpaqueCache;
		const lut = buildGradLut256(this._stops, firstPacked, lastPacked);
		this._lutOpaqueCache = lut;
		return lut;
	}

	_getMultiLutAlpha(): Uint32Array {
		if (this._lutAlphaCache) return this._lutAlphaCache;
		const lut = buildGradLut256Alpha(this._stops);
		this._lutAlphaCache = lut;
		return lut;
	}

	constructor(kind: 'linear' | 'radial' | 'conic', params: number[]) {
		this.kind = kind;
		this.params = params;
	}

	addColorStop(offset: number, color: string): void {
		const off = Number(offset);
		const col = String(color);
		if (!Number.isFinite(off)) {
			throw new TypeError('Color stop offset must be finite');
		}
		if (off < 0 || off > 1) {
			throw new DOMException(
				'Color stop offset must be in [0, 1]',
				'IndexSizeError',
			);
		}
		const parsed = parseCssColor(col);
		if (!parsed) {
			throw new DOMException(`Invalid color stop: ${col}`, 'SyntaxError');
		}
		const len = this._stops.length;
		const needsSort = len > 0 && off < this._stops[len - 1].offset;
		this._stops.push({ offset: off, color: parsed });
		if (needsSort) this._stops.sort((a, b) => a.offset - b.offset);
		this._lutOpaqueCache = null;
		this._lutAlphaCache = null;
	}

	sample(x: number, y: number): RGBA {
		if (this._stops.length === 0) {
			return { r: 0, g: 0, b: 0, a: 0 };
		}
		let t: number;
		if (this.kind === 'linear') {
			const [x0, y0, x1, y1] = this.params;
			const dx = x1 - x0;
			const dy = y1 - y0;
			const lenSq = dx * dx + dy * dy;
			t = lenSq > 0 ? ((x - x0) * dx + (y - y0) * dy) / lenSq : 0;
		} else if (this.kind === 'radial') {
			const [x0, y0, r0, x1, y1, r1] = this.params;
			const dx = x - x1;
			const dy = y - y1;
			const dist = Math.sqrt(dx * dx + dy * dy);
			const dr = r1 - r0;
			t = dr !== 0 ? (dist - r0) / dr : dist <= r1 ? 0 : 1;
			void x0;
			void y0;
		} else {
			const [startAngle, cx, cy] = this.params;
			const twoPi = Math.PI * 2;
			const raw = (fastAtan2(y - cy, x - cx) - startAngle) % twoPi;
			t = (raw < 0 ? raw + twoPi : raw) / twoPi;
		}
		t = clampUnit(t);

		if (t <= this._stops[0].offset) return this._stops[0].color;
		const last = this._stops[this._stops.length - 1];
		if (t >= last.offset) return last.color;

		for (let i = 0; i < this._stops.length - 1; i++) {
			const a = this._stops[i];
			const b = this._stops[i + 1];
			if (t >= a.offset && t <= b.offset) {
				const span = b.offset - a.offset;
				const f = span > 0 ? (t - a.offset) / span : 0;
				return {
					r: Math.round(a.color.r + (b.color.r - a.color.r) * f),
					g: Math.round(a.color.g + (b.color.g - a.color.g) * f),
					b: Math.round(a.color.b + (b.color.b - a.color.b) * f),
					a: a.color.a + (b.color.a - a.color.a) * f,
				};
			}
		}
		return last.color;
	}
}

export class VirtualCanvasPattern {
	get [Symbol.toStringTag](): string {
		return 'CanvasPattern';
	}

	readonly source: VirtualCanvasPixelSource;
	readonly repetition: string;
	private _transform: VirtualDOMMatrix = new VirtualDOMMatrix();
	private _invA = 1;
	private _invB = 0;
	private _invC = 0;
	private _invD = 1;
	private _invE = 0;
	private _invF = 0;
	private _isIdentity = true;
	private _repeatX: boolean;
	private _repeatY: boolean;
	private _sampleOut: RGBA = { r: 0, g: 0, b: 0, a: 0 };

	_isIdentityTransform(): boolean {
		return this._isIdentity;
	}

	_inverseFields(): [number, number, number, number, number, number] | null {
		if (
			!Number.isFinite(this._invA) ||
			!Number.isFinite(this._invB) ||
			!Number.isFinite(this._invC) ||
			!Number.isFinite(this._invD) ||
			!Number.isFinite(this._invE) ||
			!Number.isFinite(this._invF)
		) {
			return null;
		}
		return [
			this._invA,
			this._invB,
			this._invC,
			this._invD,
			this._invE,
			this._invF,
		];
	}

	constructor(source: VirtualCanvasPixelSource, repetition: string) {
		this.source = source;
		this.repetition = repetition || 'repeat';
		this._repeatX =
			this.repetition === 'repeat' || this.repetition === 'repeat-x';
		this._repeatY =
			this.repetition === 'repeat' || this.repetition === 'repeat-y';
	}

	setTransform(matrix?: VirtualDOMMatrixInit): void {
		this._transform = matrix
			? new VirtualDOMMatrix(matrix)
			: new VirtualDOMMatrix();
		const inv = this._transform.inverse();
		this._invA = inv.a;
		this._invB = inv.b;
		this._invC = inv.c;
		this._invD = inv.d;
		this._invE = inv.e;
		this._invF = inv.f;
		this._isIdentity =
			inv.a === 1 &&
			inv.b === 0 &&
			inv.c === 0 &&
			inv.d === 1 &&
			inv.e === 0 &&
			inv.f === 0;
	}

	sample(x: number, y: number): RGBA {
		const out = this._sampleOut;
		const w = this.source.width;
		const h = this.source.height;
		if (w <= 0 || h <= 0) {
			out.r = 0;
			out.g = 0;
			out.b = 0;
			out.a = 0;
			return out;
		}
		const px = this._isIdentity
			? x
			: this._invA * x + this._invC * y + this._invE;
		const py = this._isIdentity
			? y
			: this._invB * x + this._invD * y + this._invF;
		if (!Number.isFinite(px) || !Number.isFinite(py)) {
			out.r = 0;
			out.g = 0;
			out.b = 0;
			out.a = 0;
			return out;
		}
		let sx = Math.floor(px);
		let sy = Math.floor(py);
		if (!Number.isFinite(sx) || !Number.isFinite(sy)) {
			out.r = 0;
			out.g = 0;
			out.b = 0;
			out.a = 0;
			return out;
		}

		if (this._repeatX) {
			if ((w & (w - 1)) === 0) {
				sx &= w - 1;
			} else {
				sx %= w;
				if (sx < 0) sx += w;
			}
		} else if (sx < 0 || sx >= w) {
			out.r = 0;
			out.g = 0;
			out.b = 0;
			out.a = 0;
			return out;
		}
		if (this._repeatY) {
			if ((h & (h - 1)) === 0) {
				sy &= h - 1;
			} else {
				sy %= h;
				if (sy < 0) sy += h;
			}
		} else if (sy < 0 || sy >= h) {
			out.r = 0;
			out.g = 0;
			out.b = 0;
			out.a = 0;
			return out;
		}

		const buf = this.source.getPixelBuffer();
		const idx = (sy * w + sx) * 4;
		out.r = buf[idx];
		out.g = buf[idx + 1];
		out.b = buf[idx + 2];
		out.a = buf[idx + 3] / 255;
		return out;
	}
}

export class VirtualTextMetrics {
	get [Symbol.toStringTag](): string {
		return 'TextMetrics';
	}

	readonly width: number;
	readonly actualBoundingBoxLeft: number;
	readonly actualBoundingBoxRight: number;
	readonly fontBoundingBoxAscent: number;
	readonly fontBoundingBoxDescent: number;
	readonly actualBoundingBoxAscent: number;
	readonly actualBoundingBoxDescent: number;
	readonly emHeightAscent: number;
	readonly emHeightDescent: number;
	readonly hangingBaseline: number;
	readonly alphabeticBaseline: number;
	readonly ideographicBaseline: number;

	constructor(width: number, fontSize: number) {
		const ascent = fontSize * 0.8;
		const descent = fontSize * 0.2;
		this.width = width;
		this.actualBoundingBoxLeft = 0;
		this.actualBoundingBoxRight = width;
		this.fontBoundingBoxAscent = ascent;
		this.fontBoundingBoxDescent = descent;
		this.actualBoundingBoxAscent = ascent;
		this.actualBoundingBoxDescent = descent;
		this.emHeightAscent = ascent;
		this.emHeightDescent = descent;
		this.hangingBaseline = fontSize * 0.65;
		this.alphabeticBaseline = 0;
		this.ideographicBaseline = -descent;
	}
}

// ---------------------------------------------------------------------------
// Compact 5x7 Bitmap Font (for real pixel fillText / strokeText)
// ---------------------------------------------------------------------------

// Each glyph is 7 rows of 5 bits (MSB on the left, 0b10000 = column 0).
const BITMAP_FONT_5X7: Record<string, number[]> = {
	' ': [0, 0, 0, 0, 0, 0, 0],
	'!': [0x04, 0x04, 0x04, 0x04, 0x04, 0x00, 0x04],
	'-': [0x00, 0x00, 0x00, 0x1f, 0x00, 0x00, 0x00],
	'.': [0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x04],
	':': [0x00, 0x04, 0x00, 0x00, 0x00, 0x04, 0x00],
	'0': [0x0e, 0x11, 0x13, 0x15, 0x19, 0x11, 0x0e],
	'1': [0x04, 0x0c, 0x04, 0x04, 0x04, 0x04, 0x0e],
	'2': [0x0e, 0x11, 0x01, 0x06, 0x08, 0x10, 0x1f],
	'3': [0x1f, 0x02, 0x04, 0x02, 0x01, 0x11, 0x0e],
	'4': [0x02, 0x06, 0x0a, 0x12, 0x1f, 0x02, 0x02],
	'5': [0x1f, 0x10, 0x1e, 0x01, 0x01, 0x11, 0x0e],
	'6': [0x06, 0x08, 0x10, 0x1e, 0x11, 0x11, 0x0e],
	'7': [0x1f, 0x01, 0x02, 0x04, 0x08, 0x08, 0x08],
	'8': [0x0e, 0x11, 0x11, 0x0e, 0x11, 0x11, 0x0e],
	'9': [0x0e, 0x11, 0x11, 0x0f, 0x01, 0x02, 0x0c],
	A: [0x0e, 0x11, 0x11, 0x1f, 0x11, 0x11, 0x11],
	B: [0x1e, 0x11, 0x11, 0x1e, 0x11, 0x11, 0x1e],
	C: [0x0e, 0x11, 0x10, 0x10, 0x10, 0x11, 0x0e],
	D: [0x1e, 0x11, 0x11, 0x11, 0x11, 0x11, 0x1e],
	E: [0x1f, 0x10, 0x10, 0x1e, 0x10, 0x10, 0x1f],
	F: [0x1f, 0x10, 0x10, 0x1e, 0x10, 0x10, 0x10],
	G: [0x0e, 0x11, 0x10, 0x17, 0x11, 0x11, 0x0f],
	H: [0x11, 0x11, 0x11, 0x1f, 0x11, 0x11, 0x11],
	I: [0x0e, 0x04, 0x04, 0x04, 0x04, 0x04, 0x0e],
	J: [0x07, 0x02, 0x02, 0x02, 0x12, 0x12, 0x0c],
	K: [0x11, 0x12, 0x14, 0x18, 0x14, 0x12, 0x11],
	L: [0x10, 0x10, 0x10, 0x10, 0x10, 0x10, 0x1f],
	M: [0x11, 0x1b, 0x15, 0x15, 0x11, 0x11, 0x11],
	N: [0x11, 0x19, 0x15, 0x13, 0x11, 0x11, 0x11],
	O: [0x0e, 0x11, 0x11, 0x11, 0x11, 0x11, 0x0e],
	P: [0x1e, 0x11, 0x11, 0x1e, 0x10, 0x10, 0x10],
	Q: [0x0e, 0x11, 0x11, 0x11, 0x15, 0x12, 0x0d],
	R: [0x1e, 0x11, 0x11, 0x1e, 0x14, 0x12, 0x11],
	S: [0x0f, 0x10, 0x10, 0x0e, 0x01, 0x01, 0x1e],
	T: [0x1f, 0x04, 0x04, 0x04, 0x04, 0x04, 0x04],
	U: [0x11, 0x11, 0x11, 0x11, 0x11, 0x11, 0x0e],
	V: [0x11, 0x11, 0x11, 0x11, 0x11, 0x0a, 0x04],
	W: [0x11, 0x11, 0x11, 0x15, 0x15, 0x1b, 0x11],
	X: [0x11, 0x11, 0x0a, 0x04, 0x0a, 0x11, 0x11],
	Y: [0x11, 0x11, 0x0a, 0x04, 0x04, 0x04, 0x04],
	Z: [0x1f, 0x01, 0x02, 0x04, 0x08, 0x10, 0x1f],
};

const FALLBACK_GLYPH = [0x1f, 0x11, 0x11, 0x11, 0x11, 0x11, 0x1f];

const GLYPH_BY_CODE: number[][] = new Array(128);
for (let c = 0; c < 128; c++) {
	GLYPH_BY_CODE[c] =
		BITMAP_FONT_5X7[String.fromCharCode(c).toUpperCase()] ?? FALLBACK_GLYPH;
}
const TEXT_ROW_MIN_Y = new Int32Array(7);
const TEXT_ROW_MAX_Y = new Int32Array(7);

const FONT_SIZE_RE = /(\d+(?:\.\d+)?)\s*(px|pt|em|rem)\b/i;
const fontSizeCache = new Map<string, number>();

function parseFontSize(font: string): number {
	const cached = fontSizeCache.get(font);
	if (cached !== undefined) return cached;
	const m = FONT_SIZE_RE.exec(font);
	let size = 10;
	if (m) {
		const n = parseFloat(m[1]);
		const unit = m[2];
		const uLen = unit.length;
		if (uLen === 2) {
			const c0 = unit.charCodeAt(0) | 32;
			const c1 = unit.charCodeAt(1) | 32;
			if (c0 === 112 && c1 === 116)
				size = n * (96 / 72); // pt
			else if (c0 === 101 && c1 === 109)
				size = n * 16; // em
			else size = Math.max(1, n);
		} else if (
			uLen === 3 &&
			(unit.charCodeAt(0) | 32) === 114 &&
			(unit.charCodeAt(1) | 32) === 101 &&
			(unit.charCodeAt(2) | 32) === 109
		) {
			size = n * 16; // rem
		} else {
			size = Math.max(1, n);
		}
	}
	if (fontSizeCache.size >= 128) fontSizeCache.clear();
	fontSizeCache.set(font, size);
	return size;
}

// ---------------------------------------------------------------------------
// CanvasRenderingContext2D
// ---------------------------------------------------------------------------

interface Context2DState {
	matrix: Float64Array; // 2D affine [a, b, c, d, e, f]
	fillStyle: VirtualCanvasStyle;
	fillStyleRaw: string | null;
	fillColor: RGBA;
	strokeStyle: VirtualCanvasStyle;
	strokeStyleRaw: string | null;
	strokeColor: RGBA;
	lineWidth: number;
	lineCap: VirtualCanvasLineCap;
	lineJoin: VirtualCanvasLineJoin;
	miterLimit: number;
	lineDash: number[];
	lineDashOffset: number;
	globalAlpha: number;
	globalCompositeOperation: string;
	font: string;
	textAlign: VirtualCanvasTextAlign;
	textBaseline: VirtualCanvasTextBaseline;
	direction: VirtualCanvasDirection;
	shadowBlur: number;
	shadowColor: string;
	shadowColorRgba: RGBA;
	shadowOffsetX: number;
	shadowOffsetY: number;
	imageSmoothingEnabled: boolean;
	imageSmoothingQuality: VirtualImageSmoothingQuality;
	filter: string;
	letterSpacing: string;
	wordSpacing: string;
	fontKerning: string;
	fontStretch: string;
	fontVariantCaps: string;
	textRendering: string;
	lang: string;
	clipMask: Uint8Array | null;
	clipRect: [number, number, number, number] | null;
}

const EMPTY_LINE_DASH: number[] = [];

function createDefaultState(): Context2DState {
	const matrix = new Float64Array(6);
	matrix[0] = 1;
	matrix[3] = 1;
	return {
		matrix,
		fillStyle: '#000000',
		fillStyleRaw: '#000000',
		fillColor: { r: 0, g: 0, b: 0, a: 1 },
		strokeStyle: '#000000',
		strokeStyleRaw: '#000000',
		strokeColor: { r: 0, g: 0, b: 0, a: 1 },
		lineWidth: 1,
		lineCap: 'butt',
		lineJoin: 'miter',
		miterLimit: 10,
		lineDash: EMPTY_LINE_DASH,
		lineDashOffset: 0,
		globalAlpha: 1,
		globalCompositeOperation: 'source-over',
		font: '10px sans-serif',
		textAlign: 'start',
		textBaseline: 'alphabetic',
		direction: 'inherit',
		shadowBlur: 0,
		shadowColor: 'rgba(0, 0, 0, 0)',
		shadowColorRgba: { r: 0, g: 0, b: 0, a: 0 },
		shadowOffsetX: 0,
		shadowOffsetY: 0,
		imageSmoothingEnabled: true,
		imageSmoothingQuality: 'low',
		filter: 'none',
		letterSpacing: '0px',
		wordSpacing: '0px',
		fontKerning: 'auto',
		fontStretch: 'normal',
		fontVariantCaps: 'normal',
		textRendering: 'auto',
		lang: 'inherit',
		clipMask: null,
		clipRect: null,
	};
}

function cloneState(s: Context2DState): Context2DState {
	const sm = s.matrix;
	const matrix = new Float64Array(6);
	matrix[0] = sm[0];
	matrix[1] = sm[1];
	matrix[2] = sm[2];
	matrix[3] = sm[3];
	matrix[4] = sm[4];
	matrix[5] = sm[5];
	const cr = s.clipRect;
	return {
		matrix,
		fillStyle: s.fillStyle,
		fillStyleRaw: s.fillStyleRaw,
		fillColor: s.fillColor,
		strokeStyle: s.strokeStyle,
		strokeStyleRaw: s.strokeStyleRaw,
		strokeColor: s.strokeColor,
		lineWidth: s.lineWidth,
		lineCap: s.lineCap,
		lineJoin: s.lineJoin,
		miterLimit: s.miterLimit,
		lineDash: s.lineDash.length === 0 ? EMPTY_LINE_DASH : s.lineDash.slice(),
		lineDashOffset: s.lineDashOffset,
		globalAlpha: s.globalAlpha,
		globalCompositeOperation: s.globalCompositeOperation,
		font: s.font,
		textAlign: s.textAlign,
		textBaseline: s.textBaseline,
		direction: s.direction,
		shadowBlur: s.shadowBlur,
		shadowColor: s.shadowColor,
		shadowColorRgba: s.shadowColorRgba,
		shadowOffsetX: s.shadowOffsetX,
		shadowOffsetY: s.shadowOffsetY,
		imageSmoothingEnabled: s.imageSmoothingEnabled,
		imageSmoothingQuality: s.imageSmoothingQuality,
		filter: s.filter,
		letterSpacing: s.letterSpacing,
		wordSpacing: s.wordSpacing,
		fontKerning: s.fontKerning,
		fontStretch: s.fontStretch,
		fontVariantCaps: s.fontVariantCaps,
		textRendering: s.textRendering,
		lang: s.lang,
		clipMask: s.clipMask,
		clipRect: cr ? [cr[0], cr[1], cr[2], cr[3]] : null,
	};
}

function extractAxisAlignedClipRect(
	subpaths: Subpath[],
	transform: Float64Array | null,
	w: number,
	h: number,
): [number, number, number, number] | null {
	let sp: Subpath | null = null;
	for (let i = 0; i < subpaths.length; i++) {
		if (subpaths[i].points.length < 2) continue;
		if (sp !== null) return null;
		sp = subpaths[i];
	}
	if (!sp) return [1, 1, 0, 0];
	const pts = sp.points;
	const len = pts.length;
	const isClosed4 = sp.closed && len === 4;
	const isClosed5 = len === 5 && pts[4].x === pts[0].x && pts[4].y === pts[0].y;
	if (!isClosed4 && !isClosed5) return null;
	const ma = transform ? transform[0] : 1;
	const mb = transform ? transform[1] : 0;
	const mc = transform ? transform[2] : 0;
	const md = transform ? transform[3] : 1;
	const me = transform ? transform[4] : 0;
	const mf = transform ? transform[5] : 0;
	if (mb !== 0 || mc !== 0) return null;
	let minX = Infinity;
	let maxX = -Infinity;
	let minY = Infinity;
	let maxY = -Infinity;
	let prevHoriz = -1;
	for (let i = 0; i < 4; i++) {
		const a = pts[i];
		const b = pts[(i + 1) % 4];
		const ax = a.x * ma + me;
		const ay = a.y * md + mf;
		const bx = b.x * ma + me;
		const by = b.y * md + mf;
		if (!Number.isFinite(ax) || !Number.isFinite(ay)) return null;
		const isHoriz = ay === by;
		const isVert = ax === bx;
		if (isHoriz === isVert) return null;
		const dir = isHoriz ? 1 : 0;
		if (prevHoriz !== -1 && dir === prevHoriz) return null;
		prevHoriz = dir;
		if (ax < minX) minX = ax;
		if (ax > maxX) maxX = ax;
		if (ay < minY) minY = ay;
		if (ay > maxY) maxY = ay;
	}
	if (minX >= maxX || minY >= maxY) return [1, 1, 0, 0];
	const xStart = Math.max(0, Math.ceil(minX - 0.5));
	const xEnd = Math.min(w - 1, Math.floor(maxX - 0.5));
	const yStart = Math.max(0, Math.ceil(minY - 0.5));
	const yEnd = Math.min(h - 1, Math.ceil(maxY - 0.5) - 1);
	if (xStart > xEnd || yStart > yEnd) return [1, 1, 0, 0];
	return [xStart, yStart, xEnd, yEnd];
}

interface CanvasOwner extends VirtualCanvasPixelSource {
	width: number;
	height: number;
}

export class VirtualCanvasRenderingContext2D {
	get [Symbol.toStringTag](): string {
		return 'CanvasRenderingContext2D';
	}

	readonly canvas: CanvasOwner;
	private _attributes: VirtualContext2DAttributes;
	private _state: Context2DState;
	private _stack: Context2DState[] = [];
	private _path: VirtualPath2D = new VirtualPath2D();

	constructor(
		canvas: CanvasOwner,
		options?: Partial<VirtualContext2DAttributes>,
	) {
		this.canvas = canvas;
		this._attributes = {
			alpha: options?.alpha ?? true,
			colorSpace: options?.colorSpace ?? 'srgb',
			desynchronized: options?.desynchronized ?? false,
			willReadFrequently: options?.willReadFrequently ?? false,
		};
		this._state = createDefaultState();
	}

	/** Called by owning canvas when width or height is resized. */
	_resetOnResize(): void {
		this._state = createDefaultState();
		this._stack = [];
		this._path = new VirtualPath2D();
	}

	// -- State properties --

	get fillStyle(): VirtualCanvasStyle {
		return this._state.fillStyle;
	}

	set fillStyle(value: VirtualCanvasStyle) {
		if (typeof value === 'string') {
			if (value === this._state.fillStyleRaw) return;
			const parsed = parseCssColor(value);
			if (parsed) {
				this._state.fillStyleRaw = value;
				this._state.fillColor = parsed;
				this._state.fillStyle = serializeColorCached(parsed);
			}
			return;
		}
		if (
			value instanceof VirtualCanvasGradient ||
			value instanceof VirtualCanvasPattern
		) {
			this._state.fillStyle = value;
			this._state.fillStyleRaw = null;
		}
	}

	get strokeStyle(): VirtualCanvasStyle {
		return this._state.strokeStyle;
	}

	set strokeStyle(value: VirtualCanvasStyle) {
		if (typeof value === 'string') {
			if (value === this._state.strokeStyleRaw) return;
			const parsed = parseCssColor(value);
			if (parsed) {
				this._state.strokeStyleRaw = value;
				this._state.strokeColor = parsed;
				this._state.strokeStyle = serializeColorCached(parsed);
			}
			return;
		}
		if (
			value instanceof VirtualCanvasGradient ||
			value instanceof VirtualCanvasPattern
		) {
			this._state.strokeStyle = value;
			this._state.strokeStyleRaw = null;
		}
	}

	get lineWidth(): number {
		return this._state.lineWidth;
	}

	set lineWidth(value: number) {
		const n = Number(value);
		if (Number.isFinite(n) && n > 0) {
			this._state.lineWidth = n;
		}
	}

	get lineCap(): VirtualCanvasLineCap {
		return this._state.lineCap;
	}

	set lineCap(value: VirtualCanvasLineCap) {
		if (value === 'butt' || value === 'round' || value === 'square') {
			this._state.lineCap = value;
		}
	}

	get lineJoin(): VirtualCanvasLineJoin {
		return this._state.lineJoin;
	}

	set lineJoin(value: VirtualCanvasLineJoin) {
		if (value === 'miter' || value === 'round' || value === 'bevel') {
			this._state.lineJoin = value;
		}
	}

	get miterLimit(): number {
		return this._state.miterLimit;
	}

	set miterLimit(value: number) {
		const n = Number(value);
		if (Number.isFinite(n) && n > 0) {
			this._state.miterLimit = n;
		}
	}

	get lineDashOffset(): number {
		return this._state.lineDashOffset;
	}

	set lineDashOffset(value: number) {
		const n = Number(value);
		if (Number.isFinite(n)) {
			this._state.lineDashOffset = n;
		}
	}

	get globalAlpha(): number {
		return this._state.globalAlpha;
	}

	set globalAlpha(value: number) {
		const n = Number(value);
		if (Number.isFinite(n) && n >= 0 && n <= 1) {
			this._state.globalAlpha = n;
		}
	}

	get globalCompositeOperation(): string {
		return this._state.globalCompositeOperation;
	}

	set globalCompositeOperation(value: string) {
		if (value === this._state.globalCompositeOperation) return;
		if (isValidCompositeOp(value)) {
			this._state.globalCompositeOperation = value;
		}
	}

	get font(): string {
		return this._state.font;
	}

	set font(value: string) {
		if (typeof value === 'string') {
			const trimmed = value.trim();
			if (trimmed) this._state.font = trimmed;
		}
	}

	get textAlign(): VirtualCanvasTextAlign {
		return this._state.textAlign;
	}

	set textAlign(value: VirtualCanvasTextAlign) {
		if (
			value === 'start' ||
			value === 'end' ||
			value === 'left' ||
			value === 'right' ||
			value === 'center'
		) {
			this._state.textAlign = value;
		}
	}

	get textBaseline(): VirtualCanvasTextBaseline {
		return this._state.textBaseline;
	}

	set textBaseline(value: VirtualCanvasTextBaseline) {
		if (
			value === 'top' ||
			value === 'hanging' ||
			value === 'middle' ||
			value === 'alphabetic' ||
			value === 'ideographic' ||
			value === 'bottom'
		) {
			this._state.textBaseline = value;
		}
	}

	get direction(): VirtualCanvasDirection {
		return this._state.direction;
	}

	set direction(value: VirtualCanvasDirection) {
		if (value === 'ltr' || value === 'rtl' || value === 'inherit') {
			this._state.direction = value;
		}
	}

	get shadowBlur(): number {
		return this._state.shadowBlur;
	}

	set shadowBlur(value: number) {
		const n = Number(value);
		if (Number.isFinite(n) && n >= 0) {
			this._state.shadowBlur = n;
		}
	}

	get shadowColor(): string {
		return this._state.shadowColor;
	}

	set shadowColor(value: string) {
		if (typeof value === 'string') {
			if (value === this._state.shadowColor) return;
			const parsed = parseCssColor(value);
			if (parsed) {
				this._state.shadowColorRgba = parsed;
				this._state.shadowColor = serializeColorCached(parsed);
			}
		}
	}

	get shadowOffsetX(): number {
		return this._state.shadowOffsetX;
	}

	set shadowOffsetX(value: number) {
		const n = Number(value);
		if (Number.isFinite(n)) {
			this._state.shadowOffsetX = n;
		}
	}

	get shadowOffsetY(): number {
		return this._state.shadowOffsetY;
	}

	set shadowOffsetY(value: number) {
		const n = Number(value);
		if (Number.isFinite(n)) {
			this._state.shadowOffsetY = n;
		}
	}

	get imageSmoothingEnabled(): boolean {
		return this._state.imageSmoothingEnabled;
	}

	set imageSmoothingEnabled(value: boolean) {
		this._state.imageSmoothingEnabled = Boolean(value);
	}

	get imageSmoothingQuality(): VirtualImageSmoothingQuality {
		return this._state.imageSmoothingQuality;
	}

	set imageSmoothingQuality(value: VirtualImageSmoothingQuality) {
		if (value === 'low' || value === 'medium' || value === 'high') {
			this._state.imageSmoothingQuality = value;
		}
	}

	get filter(): string {
		return this._state.filter;
	}

	set filter(value: string) {
		if (typeof value === 'string') {
			this._state.filter = value;
		}
	}

	get letterSpacing(): string {
		return this._state.letterSpacing;
	}
	set letterSpacing(value: string) {
		this._state.letterSpacing = String(value);
	}
	get wordSpacing(): string {
		return this._state.wordSpacing;
	}
	set wordSpacing(value: string) {
		this._state.wordSpacing = String(value);
	}
	get fontKerning(): string {
		return this._state.fontKerning;
	}
	set fontKerning(value: string) {
		this._state.fontKerning = String(value);
	}
	get fontStretch(): string {
		return this._state.fontStretch;
	}
	set fontStretch(value: string) {
		this._state.fontStretch = String(value);
	}
	get fontVariantCaps(): string {
		return this._state.fontVariantCaps;
	}
	set fontVariantCaps(value: string) {
		this._state.fontVariantCaps = String(value);
	}
	get textRendering(): string {
		return this._state.textRendering;
	}
	set textRendering(value: string) {
		this._state.textRendering = String(value);
	}
	get lang(): string {
		return this._state.lang;
	}
	set lang(value: string) {
		this._state.lang = String(value);
	}

	// -- State stack --

	save(): void {
		this._stack.push(cloneState(this._state));
	}

	restore(): void {
		const prev = this._stack.pop();
		if (prev) {
			this._state = prev;
		}
	}

	reset(): void {
		this.canvas.getPixelBuffer().fill(0);
		this._state = createDefaultState();
		this._stack = [];
		this._path = new VirtualPath2D();
	}

	isContextLost(): boolean {
		return false;
	}

	getContextAttributes(): VirtualContext2DAttributes {
		return { ...this._attributes };
	}

	// -- Transforms --

	private _transformPoint(x: number, y: number): Point2D {
		const m = this._state.matrix;
		return {
			x: x * m[0] + y * m[2] + m[4],
			y: x * m[1] + y * m[3] + m[5],
		};
	}

	private _ctmMatrix(): VirtualDOMMatrix {
		const m = this._state.matrix;
		const out = new VirtualDOMMatrix();
		out.a = m[0];
		out.b = m[1];
		out.c = m[2];
		out.d = m[3];
		out.e = m[4];
		out.f = m[5];
		return out;
	}

	scale(x: number, y: number): void {
		if (!Number.isFinite(x) || !Number.isFinite(y)) return;
		const m = this._state.matrix;
		m[0] *= x;
		m[1] *= x;
		m[2] *= y;
		m[3] *= y;
	}

	rotate(angle: number): void {
		if (!Number.isFinite(angle)) return;
		const c = Math.cos(angle);
		const s = Math.sin(angle);
		this.transform(c, s, -s, c, 0, 0);
	}

	translate(x: number, y: number): void {
		if (!Number.isFinite(x) || !Number.isFinite(y)) return;
		const m = this._state.matrix;
		m[4] += m[0] * x + m[2] * y;
		m[5] += m[1] * x + m[3] * y;
	}

	transform(
		a: number,
		b: number,
		c: number,
		d: number,
		e: number,
		f: number,
	): void {
		if (
			!Number.isFinite(a) ||
			!Number.isFinite(b) ||
			!Number.isFinite(c) ||
			!Number.isFinite(d) ||
			!Number.isFinite(e) ||
			!Number.isFinite(f)
		) {
			return;
		}
		const m = this._state.matrix;
		const ma = m[0],
			mb = m[1],
			mc = m[2],
			md = m[3],
			me = m[4],
			mf = m[5];
		m[0] = ma * a + mc * b;
		m[1] = mb * a + md * b;
		m[2] = ma * c + mc * d;
		m[3] = mb * c + md * d;
		m[4] = ma * e + mc * f + me;
		m[5] = mb * e + md * f + mf;
	}

	setTransform(
		aOrMatrix?: number | VirtualDOMMatrixInit,
		b?: number,
		c?: number,
		d?: number,
		e?: number,
		f?: number,
	): void {
		if (aOrMatrix === undefined || aOrMatrix === null) {
			this.resetTransform();
			return;
		}
		if (typeof aOrMatrix === 'object') {
			let a: number,
				bVal: number,
				cVal: number,
				dVal: number,
				eVal: number,
				fVal: number;
			if (aOrMatrix instanceof VirtualDOMMatrixReadOnly) {
				a = aOrMatrix.a;
				bVal = aOrMatrix.b;
				cVal = aOrMatrix.c;
				dVal = aOrMatrix.d;
				eVal = aOrMatrix.e;
				fVal = aOrMatrix.f;
			} else if (
				aOrMatrix.m11 === undefined &&
				aOrMatrix.m12 === undefined &&
				aOrMatrix.m21 === undefined &&
				aOrMatrix.m22 === undefined &&
				aOrMatrix.m41 === undefined &&
				aOrMatrix.m42 === undefined
			) {
				a = aOrMatrix.a ?? 1;
				bVal = aOrMatrix.b ?? 0;
				cVal = aOrMatrix.c ?? 0;
				dVal = aOrMatrix.d ?? 1;
				eVal = aOrMatrix.e ?? 0;
				fVal = aOrMatrix.f ?? 0;
			} else {
				const mat = new VirtualDOMMatrix(aOrMatrix);
				a = mat.a;
				bVal = mat.b;
				cVal = mat.c;
				dVal = mat.d;
				eVal = mat.e;
				fVal = mat.f;
			}
			if (
				!Number.isFinite(a) ||
				!Number.isFinite(bVal) ||
				!Number.isFinite(cVal) ||
				!Number.isFinite(dVal) ||
				!Number.isFinite(eVal) ||
				!Number.isFinite(fVal)
			) {
				return;
			}
			const m = this._state.matrix;
			m[0] = a;
			m[1] = bVal;
			m[2] = cVal;
			m[3] = dVal;
			m[4] = eVal;
			m[5] = fVal;
			return;
		}
		const bVal = b ?? 0;
		const cVal = c ?? 0;
		const dVal = d ?? 1;
		const eVal = e ?? 0;
		const fVal = f ?? 0;
		if (
			!Number.isFinite(aOrMatrix) ||
			!Number.isFinite(bVal) ||
			!Number.isFinite(cVal) ||
			!Number.isFinite(dVal) ||
			!Number.isFinite(eVal) ||
			!Number.isFinite(fVal)
		) {
			return;
		}
		const m = this._state.matrix;
		m[0] = aOrMatrix;
		m[1] = bVal;
		m[2] = cVal;
		m[3] = dVal;
		m[4] = eVal;
		m[5] = fVal;
	}

	getTransform(): VirtualDOMMatrix {
		return this._ctmMatrix();
	}

	resetTransform(): void {
		const m = this._state.matrix;
		m[0] = 1;
		m[1] = 0;
		m[2] = 0;
		m[3] = 1;
		m[4] = 0;
		m[5] = 0;
	}

	// -- Line dash --

	setLineDash(segments: number[]): void {
		if (!Array.isArray(segments)) return;
		const clean: number[] = [];
		for (const v of segments) {
			const n = Number(v);
			if (!Number.isFinite(n) || n < 0) return;
			clean.push(n);
		}
		const n = clean.length;
		if (n % 2 === 1) {
			for (let i = 0; i < n; i++) clean.push(clean[i]);
		}
		this._state.lineDash = clean;
	}

	getLineDash(): number[] {
		return this._state.lineDash.slice();
	}

	// -- Path building (stored in device space per HTML Canvas 2D spec) --

	beginPath(): void {
		this._path = new VirtualPath2D();
	}

	closePath(): void {
		this._path.closePath();
	}

	moveTo(x: number, y: number): void {
		const pt = this._transformPoint(x, y);
		this._path.moveTo(pt.x, pt.y);
	}

	lineTo(x: number, y: number): void {
		const pt = this._transformPoint(x, y);
		this._path.lineTo(pt.x, pt.y);
	}

	bezierCurveTo(
		cp1x: number,
		cp1y: number,
		cp2x: number,
		cp2y: number,
		x: number,
		y: number,
	): void {
		const p1 = this._transformPoint(cp1x, cp1y);
		const p2 = this._transformPoint(cp2x, cp2y);
		const p3 = this._transformPoint(x, y);
		this._path.bezierCurveTo(p1.x, p1.y, p2.x, p2.y, p3.x, p3.y);
	}

	quadraticCurveTo(cpx: number, cpy: number, x: number, y: number): void {
		const p1 = this._transformPoint(cpx, cpy);
		const p2 = this._transformPoint(x, y);
		this._path.quadraticCurveTo(p1.x, p1.y, p2.x, p2.y);
	}

	arc(
		x: number,
		y: number,
		radius: number,
		startAngle: number,
		endAngle: number,
		counterclockwise = false,
	): void {
		const local = new VirtualPath2D();
		local.arc(x, y, radius, startAngle, endAngle, counterclockwise);
		this._appendLocalPath(local);
	}

	arcTo(x1: number, y1: number, x2: number, y2: number, radius: number): void {
		if (
			!Number.isFinite(x1) ||
			!Number.isFinite(y1) ||
			!Number.isFinite(x2) ||
			!Number.isFinite(y2) ||
			!Number.isFinite(radius)
		) {
			return;
		}
		if (radius < 0) {
			throw new RangeError('arcTo radius must be non-negative');
		}
		const p1 = this._transformPoint(x1, y1);
		const p2 = this._transformPoint(x2, y2);
		const scale = this._averageScale();
		this._path.arcTo(p1.x, p1.y, p2.x, p2.y, radius * scale);
	}

	ellipse(
		x: number,
		y: number,
		radiusX: number,
		radiusY: number,
		rotation: number,
		startAngle: number,
		endAngle: number,
		counterclockwise = false,
	): void {
		const local = new VirtualPath2D();
		local.ellipse(
			x,
			y,
			radiusX,
			radiusY,
			rotation,
			startAngle,
			endAngle,
			counterclockwise,
		);
		this._appendLocalPath(local);
	}

	rect(x: number, y: number, w: number, h: number): void {
		const local = new VirtualPath2D();
		local.rect(x, y, w, h);
		this._path.addPath(local, this._ctmMatrix());
	}

	roundRect(
		x: number,
		y: number,
		w: number,
		h: number,
		radii: RadiusInput = 0,
	): void {
		const local = new VirtualPath2D();
		local.roundRect(x, y, w, h, radii);
		this._path.addPath(local, this._ctmMatrix());
	}

	private _appendLocalPath(local: VirtualPath2D): void {
		const ctm = this._ctmMatrix();
		const subpaths = local.getSubpaths();
		if (subpaths.length === 0) return;
		const existing = this._path.getSubpaths();
		const cur = existing.length > 0 ? existing[existing.length - 1] : null;
		const first = subpaths[0];
		if (cur && !cur.closed && first.points.length > 0) {
			for (const pt of first.points) {
				cur.points.push({
					x: pt.x * ctm.a + pt.y * ctm.c + ctm.e,
					y: pt.x * ctm.b + pt.y * ctm.d + ctm.f,
				});
			}
			for (let i = 1; i < subpaths.length; i++) {
				const sp = subpaths[i];
				existing.push({
					points: sp.points.map((pt) => ({
						x: pt.x * ctm.a + pt.y * ctm.c + ctm.e,
						y: pt.x * ctm.b + pt.y * ctm.d + ctm.f,
					})),
					closed: sp.closed,
				});
			}
		} else {
			this._path.addPath(local, ctm);
		}
	}

	// -- Rectangles --

	clearRect(x: number, y: number, w: number, h: number): void {
		if (
			w === 0 ||
			h === 0 ||
			!Number.isFinite(x) ||
			!Number.isFinite(y) ||
			!Number.isFinite(w) ||
			!Number.isFinite(h)
		) {
			return;
		}
		const cw = this.canvas.width;
		const ch = this.canvas.height;
		if (cw <= 0 || ch <= 0) return;

		const m = this._state.matrix;
		if (m[1] === 0 && m[2] === 0) {
			const x0 = x * m[0] + m[4];
			const y0 = y * m[3] + m[5];
			const x1 = (x + w) * m[0] + m[4];
			const y1 = (y + h) * m[3] + m[5];
			if (x0 === x1 || y0 === y1) return;
			const left = x0 < x1 ? x0 : x1;
			const right = x0 < x1 ? x1 : x0;
			const top = y0 < y1 ? y0 : y1;
			const bottom = y0 < y1 ? y1 : y0;
			let xStart = Math.max(0, Math.ceil(left - 0.5));
			let xEnd = Math.min(cw - 1, Math.floor(right - 0.5));
			let yStart = Math.max(0, Math.ceil(top - 0.5));
			let yEnd = Math.min(ch - 1, Math.ceil(bottom - 0.5) - 1);
			const clipRect = this._state.clipRect;
			if (clipRect) {
				if (clipRect[0] > xStart) xStart = clipRect[0];
				if (clipRect[1] > yStart) yStart = clipRect[1];
				if (clipRect[2] < xEnd) xEnd = clipRect[2];
				if (clipRect[3] < yEnd) yEnd = clipRect[3];
			}
			if (xStart > xEnd || yStart > yEnd) return;

			const buf = this.canvas.getPixelBuffer();
			const clipMask = this._state.clipMask;
			if (!clipMask) {
				if (
					xStart === 0 &&
					xEnd === cw - 1 &&
					yStart === 0 &&
					yEnd === ch - 1
				) {
					buf.fill(0);
					return;
				}
				const rowStartOff = xStart * 4;
				const rowEndOff = (xEnd + 1) * 4;
				const stride = cw * 4;
				for (let py = yStart; py <= yEnd; py++) {
					const rowBase = py * stride;
					buf.fill(0, rowBase + rowStartOff, rowBase + rowEndOff);
				}
				return;
			}
			if ((buf.byteOffset & 3) === 0 && (buf.byteLength & 3) === 0) {
				const u32 = new Uint32Array(
					buf.buffer,
					buf.byteOffset,
					buf.byteLength >>> 2,
				);
				for (let py = yStart; py <= yEnd; py++) {
					const row = py * cw;
					for (let px = xStart; px <= xEnd; px++) {
						const pIdx = row + px;
						if (clipMask[pIdx] !== 0) u32[pIdx] = 0;
					}
				}
				return;
			}
			for (let py = yStart; py <= yEnd; py++) {
				const row = py * cw;
				for (let px = xStart; px <= xEnd; px++) {
					const pIdx = row + px;
					if (clipMask[pIdx] === 0) continue;
					const bIdx = pIdx * 4;
					buf[bIdx] = 0;
					buf[bIdx + 1] = 0;
					buf[bIdx + 2] = 0;
					buf[bIdx + 3] = 0;
				}
			}
			return;
		}

		const p = new VirtualPath2D();
		p.rect(x, y, w, h);
		this._rasterizeFillSolidSpan(
			p.getSubpaths(),
			'nonzero',
			0,
			0,
			0,
			isIdentity2D(m) ? null : m,
			0,
		);
	}

	fillRect(x: number, y: number, w: number, h: number): void {
		if (
			w === 0 ||
			h === 0 ||
			!Number.isFinite(x) ||
			!Number.isFinite(y) ||
			!Number.isFinite(w) ||
			!Number.isFinite(h)
		) {
			return;
		}
		const m = this._state.matrix;
		const fillOp = this._state.globalCompositeOperation;
		if (
			m[1] === 0 &&
			m[2] === 0 &&
			typeof this._state.fillStyle === 'string' &&
			(fillOp === 'multiply' ||
				fillOp === 'screen' ||
				fillOp === 'darken' ||
				fillOp === 'lighten' ||
				fillOp === 'overlay' ||
				fillOp === 'color-dodge' ||
				fillOp === 'color-burn' ||
				fillOp === 'hard-light' ||
				fillOp === 'soft-light' ||
				fillOp === 'difference' ||
				fillOp === 'exclusion') &&
			IS_LITTLE_ENDIAN
		) {
			const cw = this.canvas.width;
			const ch = this.canvas.height;
			if (cw <= 0 || ch <= 0) return;
			const x0 = x * m[0] + m[4];
			const y0 = y * m[3] + m[5];
			const x1 = (x + w) * m[0] + m[4];
			const y1 = (y + h) * m[3] + m[5];
			if (x0 === x1 || y0 === y1) return;
			const left = x0 < x1 ? x0 : x1;
			const right = x0 < x1 ? x1 : x0;
			const top = y0 < y1 ? y0 : y1;
			const bottom = y0 < y1 ? y1 : y0;
			const xStart = Math.max(0, Math.ceil(left - 0.5));
			const xEnd = Math.min(cw - 1, Math.floor(right - 0.5));
			const yStart = Math.max(0, Math.ceil(top - 0.5));
			const yEnd = Math.min(ch - 1, Math.ceil(bottom - 0.5) - 1);
			if (xStart > xEnd || yStart > yEnd) return;
			const buf = this.canvas.getPixelBuffer();
			if ((buf.byteOffset & 3) === 0 && (buf.byteLength & 3) === 0) {
				const fc = this._state.fillColor;
				const srcA = clampUnit(fc.a * this._state.globalAlpha);
				const sr = fc.r;
				const sg = fc.g;
				const sb = fc.b;
				const invSrcA = 1 - srcA;
				const saByte = clampByte(srcA * 255);
				const packedSrc =
					((saByte << 24) |
						((sb & 255) << 16) |
						((sg & 255) << 8) |
						(sr & 255)) >>>
					0;
				const lutR = BLEND_LUT_R;
				const lutG = BLEND_LUT_G;
				const lutB = BLEND_LUT_B;
				if (fillOp === 'multiply') {
					for (let d = 0; d < 256; d++) {
						lutR[d] = (sr * d) / 255;
						lutG[d] = (sg * d) / 255;
						lutB[d] = (sb * d) / 255;
					}
				} else if (fillOp === 'screen') {
					const invSr = 255 - sr;
					const invSg = 255 - sg;
					const invSb = 255 - sb;
					for (let d = 0; d < 256; d++) {
						const invD = 255 - d;
						lutR[d] = 255 - (invSr * invD) / 255;
						lutG[d] = 255 - (invSg * invD) / 255;
						lutB[d] = 255 - (invSb * invD) / 255;
					}
				} else {
					const srN = sr / 255;
					const sgN = sg / 255;
					const sbN = sb / 255;
					for (let d = 0; d < 256; d++) {
						const dn = d / 255;
						lutR[d] = blendChannel(fillOp, dn, srN) * 255;
						lutG[d] = blendChannel(fillOp, dn, sgN) * 255;
						lutB[d] = blendChannel(fillOp, dn, sbN) * 255;
					}
				}
				const u32 = new Uint32Array(
					buf.buffer,
					buf.byteOffset,
					buf.byteLength >>> 2,
				);
				const clipMask = this._state.clipMask;
				const clipRect = this._state.clipRect;
				let sx0 = xStart;
				let sx1 = xEnd;
				let sy0 = yStart;
				let sy1 = yEnd;
				if (clipRect) {
					if (clipRect[0] > sx0) sx0 = clipRect[0];
					if (clipRect[1] > sy0) sy0 = clipRect[1];
					if (clipRect[2] < sx1) sx1 = clipRect[2];
					if (clipRect[3] < sy1) sy1 = clipRect[3];
				}
				if (sx0 > sx1 || sy0 > sy1) return;
				if (srcA === 1 && !clipMask) {
					const lutRu8 = SEP_LUT_R_U8;
					const lutGu8 = SEP_LUT_G_U8;
					const lutBu8 = SEP_LUT_B_U8;
					for (let d = 0; d < 256; d++) {
						lutRu8[d] = clampByte(lutR[d]);
						lutGu8[d] = clampByte(lutG[d]);
						lutBu8[d] = clampByte(lutB[d]);
					}
					for (let py = sy0; py <= sy1; py++) {
						const row = py * cw;
						let px = sx0;
						for (; px <= sx1; px++) {
							const pIdx = row + px;
							const dp = u32[pIdx];
							if (dp >>> 24 !== 255) break;
							u32[pIdx] =
								(0xff000000 |
									(lutBu8[(dp >>> 16) & 255] << 16) |
									(lutGu8[(dp >>> 8) & 255] << 8) |
									lutRu8[dp & 255]) >>>
								0;
						}
						for (; px <= sx1; px++) {
							const pIdx = row + px;
							const dp = u32[pIdx];
							const da = dp >>> 24;
							if (da === 0) {
								u32[pIdx] = packedSrc;
							} else if (da === 255) {
								u32[pIdx] =
									(0xff000000 |
										(lutBu8[(dp >>> 16) & 255] << 16) |
										(lutGu8[(dp >>> 8) & 255] << 8) |
										lutRu8[dp & 255]) >>>
									0;
							} else {
								const dstA = da / 255;
								const dr = dp & 255;
								const dg = (dp >>> 8) & 255;
								const db = (dp >>> 16) & 255;
								const kSrc = 1 - dstA;
								const r = clampByte(kSrc * sr + dstA * lutR[dr]);
								const g = clampByte(kSrc * sg + dstA * lutG[dg]);
								const b = clampByte(kSrc * sb + dstA * lutB[db]);
								u32[pIdx] = (0xff000000 | (b << 16) | (g << 8) | r) >>> 0;
							}
						}
					}
					return;
				}
				if (srcA > 0 && srcA < 1 && !clipMask) {
					const lutRu8 = SEP_LUT_R_U8;
					const lutGu8 = SEP_LUT_G_U8;
					const lutBu8 = SEP_LUT_B_U8;
					for (let d = 0; d < 256; d++) {
						lutRu8[d] = clampByte(invSrcA * d + srcA * lutR[d]);
						lutGu8[d] = clampByte(invSrcA * d + srcA * lutG[d]);
						lutBu8[d] = clampByte(invSrcA * d + srcA * lutB[d]);
					}
					for (let py = sy0; py <= sy1; py++) {
						const row = py * cw;
						let px = sx0;
						for (; px <= sx1; px++) {
							const pIdx = row + px;
							const dp = u32[pIdx];
							if (dp >>> 24 !== 255) break;
							u32[pIdx] =
								(0xff000000 |
									(lutBu8[(dp >>> 16) & 255] << 16) |
									(lutGu8[(dp >>> 8) & 255] << 8) |
									lutRu8[dp & 255]) >>>
								0;
						}
						for (; px <= sx1; px++) {
							const pIdx = row + px;
							const dp = u32[pIdx];
							const da = dp >>> 24;
							if (da === 0) {
								u32[pIdx] = packedSrc;
							} else if (da === 255) {
								u32[pIdx] =
									(0xff000000 |
										(lutBu8[(dp >>> 16) & 255] << 16) |
										(lutGu8[(dp >>> 8) & 255] << 8) |
										lutRu8[dp & 255]) >>>
									0;
							} else {
								const dstA = da / 255;
								const outA = srcA + dstA - srcA * dstA;
								if (outA <= 0) {
									u32[pIdx] = 0;
									continue;
								}
								const dr = dp & 255;
								const dg = (dp >>> 8) & 255;
								const db = (dp >>> 16) & 255;
								const kSrc = srcA * (1 - dstA);
								const kDst = dstA * invSrcA;
								const kBoth = srcA * dstA;
								const r = clampByte(
									(kSrc * sr + kDst * dr + kBoth * lutR[dr]) / outA,
								);
								const g = clampByte(
									(kSrc * sg + kDst * dg + kBoth * lutG[dg]) / outA,
								);
								const b = clampByte(
									(kSrc * sb + kDst * db + kBoth * lutB[db]) / outA,
								);
								u32[pIdx] =
									((clampByte(outA * 255) << 24) | (b << 16) | (g << 8) | r) >>>
									0;
							}
						}
					}
					return;
				}
				for (let py = sy0; py <= sy1; py++) {
					const row = py * cw;
					for (let px = sx0; px <= sx1; px++) {
						const pIdx = row + px;
						if (clipMask && clipMask[pIdx] === 0) continue;
						const dp = u32[pIdx];
						const da = dp >>> 24;
						if (da === 0) {
							u32[pIdx] = srcA === 0 ? 0 : packedSrc;
						} else if (da === 255) {
							const dr = dp & 255;
							const dg = (dp >>> 8) & 255;
							const db = (dp >>> 16) & 255;
							const r = clampByte(invSrcA * dr + srcA * lutR[dr]);
							const g = clampByte(invSrcA * dg + srcA * lutG[dg]);
							const b = clampByte(invSrcA * db + srcA * lutB[db]);
							u32[pIdx] = (0xff000000 | (b << 16) | (g << 8) | r) >>> 0;
						} else {
							const dstA = da / 255;
							const outA = srcA + dstA - srcA * dstA;
							if (outA <= 0) {
								u32[pIdx] = 0;
								continue;
							}
							const dr = dp & 255;
							const dg = (dp >>> 8) & 255;
							const db = (dp >>> 16) & 255;
							const kSrc = srcA * (1 - dstA);
							const kDst = dstA * invSrcA;
							const kBoth = srcA * dstA;
							const r = clampByte(
								(kSrc * sr + kDst * dr + kBoth * lutR[dr]) / outA,
							);
							const g = clampByte(
								(kSrc * sg + kDst * dg + kBoth * lutG[dg]) / outA,
							);
							const b = clampByte(
								(kSrc * sb + kDst * db + kBoth * lutB[db]) / outA,
							);
							u32[pIdx] =
								((clampByte(outA * 255) << 24) | (b << 16) | (g << 8) | r) >>>
								0;
						}
					}
				}
				return;
			}
		}
		if (
			m[1] === 0 &&
			m[2] === 0 &&
			typeof this._state.fillStyle === 'string' &&
			(fillOp === 'hue' ||
				fillOp === 'saturation' ||
				fillOp === 'color' ||
				fillOp === 'luminosity') &&
			IS_LITTLE_ENDIAN
		) {
			const cw = this.canvas.width;
			const ch = this.canvas.height;
			if (cw <= 0 || ch <= 0) return;
			const x0 = x * m[0] + m[4];
			const y0 = y * m[3] + m[5];
			const x1 = (x + w) * m[0] + m[4];
			const y1 = (y + h) * m[3] + m[5];
			if (x0 === x1 || y0 === y1) return;
			const left = x0 < x1 ? x0 : x1;
			const right = x0 < x1 ? x1 : x0;
			const top = y0 < y1 ? y0 : y1;
			const bottom = y0 < y1 ? y1 : y0;
			const xStart = Math.max(0, Math.ceil(left - 0.5));
			const xEnd = Math.min(cw - 1, Math.floor(right - 0.5));
			const yStart = Math.max(0, Math.ceil(top - 0.5));
			const yEnd = Math.min(ch - 1, Math.ceil(bottom - 0.5) - 1);
			if (xStart > xEnd || yStart > yEnd) return;
			const buf = this.canvas.getPixelBuffer();
			if ((buf.byteOffset & 3) === 0 && (buf.byteLength & 3) === 0) {
				const fc = this._state.fillColor;
				const srcA = clampUnit(fc.a * this._state.globalAlpha);
				const sr = fc.r;
				const sg = fc.g;
				const sb = fc.b;
				const srN = sr / 255;
				const sgN = sg / 255;
				const sbN = sb / 255;
				const sLum = 0.3 * srN + 0.59 * sgN + 0.11 * sbN;
				const sMin = Math.min(srN, sgN, sbN);
				const sMax = Math.max(srN, sgN, sbN);
				const sSat = sMax - sMin;
				let hMid = 1;
				let hHi = 2;
				let hSpan = 0;
				let hMidDiff = 0;
				if (fillOp === 'hue' && sSat > 0) {
					let lo = 0;
					let mid = 1;
					let hi = 2;
					let vLo = srN;
					let vMid = sgN;
					let vHi = sbN;
					if (vMid < vLo) {
						const ti = lo;
						lo = mid;
						mid = ti;
						const tv = vLo;
						vLo = vMid;
						vMid = tv;
					}
					if (vHi < vMid) {
						const ti = mid;
						mid = hi;
						hi = ti;
						const tv = vMid;
						vMid = vHi;
						vHi = tv;
						if (vMid < vLo) {
							mid = lo;
							const tv2 = vLo;
							vLo = vMid;
							vMid = tv2;
						}
					}
					hMid = mid;
					hHi = hi;
					hSpan = vHi - vLo;
					hMidDiff = vMid - vLo;
				}
				const invSrcA = 1 - srcA;
				const saByte = clampByte(srcA * 255);
				const packedSrc =
					((saByte << 24) |
						((sb & 255) << 16) |
						((sg & 255) << 8) |
						(sr & 255)) >>>
					0;
				const u32 = new Uint32Array(
					buf.buffer,
					buf.byteOffset,
					buf.byteLength >>> 2,
				);
				const clipMask = this._state.clipMask;
				const clipRect = this._state.clipRect;
				let sx0 = xStart;
				let sx1 = xEnd;
				let sy0 = yStart;
				let sy1 = yEnd;
				if (clipRect) {
					if (clipRect[0] > sx0) sx0 = clipRect[0];
					if (clipRect[1] > sy0) sy0 = clipRect[1];
					if (clipRect[2] < sx1) sx1 = clipRect[2];
					if (clipRect[3] < sy1) sy1 = clipRect[3];
				}
				if (sx0 > sx1 || sy0 > sy1) return;
				let prevDp = -1;
				let prevOut = 0;
				for (let py = sy0; py <= sy1; py++) {
					const row = py * cw;
					for (let px = sx0; px <= sx1; px++) {
						const pIdx = row + px;
						if (clipMask && clipMask[pIdx] === 0) continue;
						const dp = u32[pIdx];
						if (dp === prevDp) {
							u32[pIdx] = prevOut;
							continue;
						}
						const da = dp >>> 24;
						if (da === 0) {
							prevDp = dp;
							prevOut = srcA === 0 ? 0 : packedSrc;
							u32[pIdx] = prevOut;
							continue;
						}
						const dr = dp & 255;
						const dg = (dp >>> 8) & 255;
						const db = (dp >>> 16) & 255;
						const drN = dr / 255;
						const dgN = dg / 255;
						const dbN = db / 255;
						const dLum = 0.3 * drN + 0.59 * dgN + 0.11 * dbN;
						let r0 = 0;
						let g0 = 0;
						let b0 = 0;
						let targetLum = dLum;
						if (fillOp === 'hue') {
							if (hSpan > 0) {
								const dSat = Math.max(drN, dgN, dbN) - Math.min(drN, dgN, dbN);
								const midVal = (hMidDiff * dSat) / hSpan;
								if (hMid === 0) r0 = midVal;
								else if (hMid === 1) g0 = midVal;
								else b0 = midVal;
								if (hHi === 0) r0 = dSat;
								else if (hHi === 1) g0 = dSat;
								else b0 = dSat;
							}
						} else if (fillOp === 'saturation') {
							let lo = 0;
							let mid = 1;
							let hi = 2;
							let vLo = drN;
							let vMid = dgN;
							let vHi = dbN;
							if (vMid < vLo) {
								const ti = lo;
								lo = mid;
								mid = ti;
								const tv = vLo;
								vLo = vMid;
								vMid = tv;
							}
							if (vHi < vMid) {
								const ti = mid;
								mid = hi;
								hi = ti;
								const tv = vMid;
								vMid = vHi;
								vHi = tv;
								if (vMid < vLo) {
									mid = lo;
									const tv2 = vLo;
									vLo = vMid;
									vMid = tv2;
								}
							}
							if (vHi > vLo) {
								const midVal = ((vMid - vLo) * sSat) / (vHi - vLo);
								if (mid === 0) r0 = midVal;
								else if (mid === 1) g0 = midVal;
								else b0 = midVal;
								if (hi === 0) r0 = sSat;
								else if (hi === 1) g0 = sSat;
								else b0 = sSat;
							}
						} else if (fillOp === 'color') {
							r0 = srN;
							g0 = sgN;
							b0 = sbN;
						} else {
							r0 = drN;
							g0 = dgN;
							b0 = dbN;
							targetLum = sLum;
						}
						const d = targetLum - (0.3 * r0 + 0.59 * g0 + 0.11 * b0);
						let cr = r0 + d;
						let cg = g0 + d;
						let cb = b0 + d;
						const l = 0.3 * cr + 0.59 * cg + 0.11 * cb;
						const n = Math.min(cr, cg, cb);
						const xMax = Math.max(cr, cg, cb);
						if (n < 0) {
							const denom = l - n;
							cr = l + ((cr - l) * l) / denom;
							cg = l + ((cg - l) * l) / denom;
							cb = l + ((cb - l) * l) / denom;
						}
						if (xMax > 1) {
							const denom = xMax - l;
							cr = l + ((cr - l) * (1 - l)) / denom;
							cg = l + ((cg - l) * (1 - l)) / denom;
							cb = l + ((cb - l) * (1 - l)) / denom;
						}
						const br = clampUnit(cr) * 255;
						const bg = clampUnit(cg) * 255;
						const bb = clampUnit(cb) * 255;
						if (da === 255) {
							const r = clampByte(invSrcA * dr + srcA * br);
							const g = clampByte(invSrcA * dg + srcA * bg);
							const b = clampByte(invSrcA * db + srcA * bb);
							const out = (0xff000000 | (b << 16) | (g << 8) | r) >>> 0;
							prevDp = dp;
							prevOut = out;
							u32[pIdx] = out;
						} else {
							const dstA = da / 255;
							const outA = srcA + dstA - srcA * dstA;
							if (outA <= 0) {
								prevDp = dp;
								prevOut = 0;
								u32[pIdx] = 0;
								continue;
							}
							const kSrc = srcA * (1 - dstA);
							const kDst = dstA * invSrcA;
							const kBoth = srcA * dstA;
							const r = clampByte((kSrc * sr + kDst * dr + kBoth * br) / outA);
							const g = clampByte((kSrc * sg + kDst * dg + kBoth * bg) / outA);
							const b = clampByte((kSrc * sb + kDst * db + kBoth * bb) / outA);
							const out =
								((clampByte(outA * 255) << 24) | (b << 16) | (g << 8) | r) >>>
								0;
							prevDp = dp;
							prevOut = out;
							u32[pIdx] = out;
						}
					}
				}
				return;
			}
		}
		if (
			m[1] === 0 &&
			m[2] === 0 &&
			typeof this._state.fillStyle === 'string' &&
			fillOp === 'destination-atop' &&
			IS_LITTLE_ENDIAN
		) {
			const cw = this.canvas.width;
			const ch = this.canvas.height;
			if (cw <= 0 || ch <= 0) return;
			const x0 = x * m[0] + m[4];
			const y0 = y * m[3] + m[5];
			const x1 = (x + w) * m[0] + m[4];
			const y1 = (y + h) * m[3] + m[5];
			if (x0 === x1 || y0 === y1) return;
			const left = x0 < x1 ? x0 : x1;
			const right = x0 < x1 ? x1 : x0;
			const top = y0 < y1 ? y0 : y1;
			const bottom = y0 < y1 ? y1 : y0;
			const xStart = Math.max(0, Math.ceil(left - 0.5));
			const xEnd = Math.min(cw - 1, Math.floor(right - 0.5));
			const yStart = Math.max(0, Math.ceil(top - 0.5));
			const yEnd = Math.min(ch - 1, Math.ceil(bottom - 0.5) - 1);
			if (xStart > xEnd || yStart > yEnd) return;
			const buf = this.canvas.getPixelBuffer();
			if ((buf.byteOffset & 3) === 0 && (buf.byteLength & 3) === 0) {
				const fc = this._state.fillColor;
				const srcA = clampUnit(fc.a * this._state.globalAlpha);
				const u32 = new Uint32Array(
					buf.buffer,
					buf.byteOffset,
					buf.byteLength >>> 2,
				);
				const clipMask = this._ensureClipMask();
				if (srcA === 0) {
					if (!clipMask) {
						const xEndExcl = xEnd + 1;
						if (xStart === 0 && xEndExcl === cw) {
							u32.fill(0, yStart * cw, (yEnd + 1) * cw);
						} else {
							for (let py = yStart; py <= yEnd; py++) {
								const row = py * cw;
								u32.fill(0, row + xStart, row + xEndExcl);
							}
						}
					} else {
						for (let py = yStart; py <= yEnd; py++) {
							const row = py * cw;
							for (let px = xStart; px <= xEnd; px++) {
								const pIdx = row + px;
								if (clipMask[pIdx] !== 0) u32[pIdx] = 0;
							}
						}
					}
					return;
				}
				const sr = fc.r;
				const sg = fc.g;
				const sb = fc.b;
				const saByte = clampByte(srcA * 255);
				const packedSrc =
					((saByte << 24) |
						((sb & 255) << 16) |
						((sg & 255) << 8) |
						(sr & 255)) >>>
					0;
				const alphaShift = saByte << 24;
				for (let py = yStart; py <= yEnd; py++) {
					const row = py * cw;
					for (let px = xStart; px <= xEnd; px++) {
						const pIdx = row + px;
						if (clipMask && clipMask[pIdx] === 0) continue;
						const dp = u32[pIdx];
						const da = dp >>> 24;
						if (da === 0) {
							u32[pIdx] = packedSrc;
						} else if (da === 255) {
							u32[pIdx] = (alphaShift | (dp & 0x00ffffff)) >>> 0;
						} else {
							const dstA = da / 255;
							const invDstA = 1 - dstA;
							const wDst = dstA;
							const r = clampByte(sr * invDstA + (dp & 255) * wDst);
							const g = clampByte(sg * invDstA + ((dp >>> 8) & 255) * wDst);
							const b = clampByte(sb * invDstA + ((dp >>> 16) & 255) * wDst);
							u32[pIdx] = (alphaShift | (b << 16) | (g << 8) | r) >>> 0;
						}
					}
				}
				return;
			}
		}
		if (
			m[1] === 0 &&
			m[2] === 0 &&
			typeof this._state.fillStyle === 'string' &&
			fillOp === 'xor' &&
			IS_LITTLE_ENDIAN
		) {
			const cw = this.canvas.width;
			const ch = this.canvas.height;
			if (cw <= 0 || ch <= 0) return;
			const x0 = x * m[0] + m[4];
			const y0 = y * m[3] + m[5];
			const x1 = (x + w) * m[0] + m[4];
			const y1 = (y + h) * m[3] + m[5];
			if (x0 === x1 || y0 === y1) return;
			const left = x0 < x1 ? x0 : x1;
			const right = x0 < x1 ? x1 : x0;
			const top = y0 < y1 ? y0 : y1;
			const bottom = y0 < y1 ? y1 : y0;
			const xStart = Math.max(0, Math.ceil(left - 0.5));
			const xEnd = Math.min(cw - 1, Math.floor(right - 0.5));
			const yStart = Math.max(0, Math.ceil(top - 0.5));
			const yEnd = Math.min(ch - 1, Math.ceil(bottom - 0.5) - 1);
			if (xStart > xEnd || yStart > yEnd) return;
			const buf = this.canvas.getPixelBuffer();
			if ((buf.byteOffset & 3) === 0 && (buf.byteLength & 3) === 0) {
				const fc = this._state.fillColor;
				const srcA = clampUnit(fc.a * this._state.globalAlpha);
				if (srcA === 0) return;
				const sr = fc.r;
				const sg = fc.g;
				const sb = fc.b;
				const invSrcA = 1 - srcA;
				const packedSrc =
					((clampByte(srcA * 255) << 24) |
						((sb & 255) << 16) |
						((sg & 255) << 8) |
						(sr & 255)) >>>
					0;
				const naOpaque = clampByte(invSrcA * 255);
				const u32 = new Uint32Array(
					buf.buffer,
					buf.byteOffset,
					buf.byteLength >>> 2,
				);
				const clipMask = this._ensureClipMask();
				for (let py = yStart; py <= yEnd; py++) {
					const row = py * cw;
					for (let px = xStart; px <= xEnd; px++) {
						const pIdx = row + px;
						if (clipMask && clipMask[pIdx] === 0) continue;
						const dp = u32[pIdx];
						const da = dp >>> 24;
						if (da === 0) {
							u32[pIdx] = packedSrc;
						} else if (da === 255) {
							u32[pIdx] =
								naOpaque === 0
									? 0
									: ((naOpaque << 24) | (dp & 0x00ffffff)) >>> 0;
						} else {
							const dstA = da / 255;
							const wSrc = srcA * (1 - dstA);
							const wDst = dstA * invSrcA;
							const outA = clampUnit(wSrc + wDst);
							if (outA <= 0) {
								u32[pIdx] = 0;
							} else {
								const invOutA = 1 / outA;
								const r = clampByte((sr * wSrc + (dp & 255) * wDst) * invOutA);
								const g = clampByte(
									(sg * wSrc + ((dp >>> 8) & 255) * wDst) * invOutA,
								);
								const b = clampByte(
									(sb * wSrc + ((dp >>> 16) & 255) * wDst) * invOutA,
								);
								u32[pIdx] =
									((clampByte(outA * 255) << 24) | (b << 16) | (g << 8) | r) >>>
									0;
							}
						}
					}
				}
				return;
			}
		}
		if (
			m[1] === 0 &&
			m[2] === 0 &&
			typeof this._state.fillStyle === 'string' &&
			fillOp === 'source-out' &&
			IS_LITTLE_ENDIAN
		) {
			const cw = this.canvas.width;
			const ch = this.canvas.height;
			if (cw <= 0 || ch <= 0) return;
			const x0 = x * m[0] + m[4];
			const y0 = y * m[3] + m[5];
			const x1 = (x + w) * m[0] + m[4];
			const y1 = (y + h) * m[3] + m[5];
			if (x0 === x1 || y0 === y1) return;
			const left = x0 < x1 ? x0 : x1;
			const right = x0 < x1 ? x1 : x0;
			const top = y0 < y1 ? y0 : y1;
			const bottom = y0 < y1 ? y1 : y0;
			const xStart = Math.max(0, Math.ceil(left - 0.5));
			const xEnd = Math.min(cw - 1, Math.floor(right - 0.5));
			const yStart = Math.max(0, Math.ceil(top - 0.5));
			const yEnd = Math.min(ch - 1, Math.ceil(bottom - 0.5) - 1);
			if (xStart > xEnd || yStart > yEnd) return;
			const buf = this.canvas.getPixelBuffer();
			if ((buf.byteOffset & 3) === 0 && (buf.byteLength & 3) === 0) {
				const fc = this._state.fillColor;
				const srcA = clampUnit(fc.a * this._state.globalAlpha);
				const u32 = new Uint32Array(
					buf.buffer,
					buf.byteOffset,
					buf.byteLength >>> 2,
				);
				const clipMask = this._ensureClipMask();
				if (srcA === 0) {
					if (!clipMask) {
						const xEndExcl = xEnd + 1;
						if (xStart === 0 && xEndExcl === cw) {
							u32.fill(0, yStart * cw, (yEnd + 1) * cw);
						} else {
							for (let py = yStart; py <= yEnd; py++) {
								const row = py * cw;
								u32.fill(0, row + xStart, row + xEndExcl);
							}
						}
					} else {
						for (let py = yStart; py <= yEnd; py++) {
							const row = py * cw;
							for (let px = xStart; px <= xEnd; px++) {
								const pIdx = row + px;
								if (clipMask[pIdx] !== 0) u32[pIdx] = 0;
							}
						}
					}
					return;
				}
				const rgb =
					(((fc.b & 255) << 16) | ((fc.g & 255) << 8) | (fc.r & 255)) >>> 0;
				const packedSrc = ((clampByte(srcA * 255) << 24) | rgb) >>> 0;
				for (let py = yStart; py <= yEnd; py++) {
					const row = py * cw;
					for (let px = xStart; px <= xEnd; px++) {
						const pIdx = row + px;
						if (clipMask && clipMask[pIdx] === 0) continue;
						const da = u32[pIdx] >>> 24;
						if (da === 255) {
							u32[pIdx] = 0;
						} else if (da === 0) {
							u32[pIdx] = packedSrc;
						} else {
							const na = clampByte(srcA * (1 - da / 255) * 255);
							u32[pIdx] = ((na << 24) | rgb) >>> 0;
						}
					}
				}
				return;
			}
		}
		if (
			m[1] === 0 &&
			m[2] === 0 &&
			typeof this._state.fillStyle === 'string' &&
			fillOp === 'destination-over' &&
			IS_LITTLE_ENDIAN
		) {
			const cw = this.canvas.width;
			const ch = this.canvas.height;
			if (cw <= 0 || ch <= 0) return;
			const x0 = x * m[0] + m[4];
			const y0 = y * m[3] + m[5];
			const x1 = (x + w) * m[0] + m[4];
			const y1 = (y + h) * m[3] + m[5];
			if (x0 === x1 || y0 === y1) return;
			const left = x0 < x1 ? x0 : x1;
			const right = x0 < x1 ? x1 : x0;
			const top = y0 < y1 ? y0 : y1;
			const bottom = y0 < y1 ? y1 : y0;
			const xStart = Math.max(0, Math.ceil(left - 0.5));
			const xEnd = Math.min(cw - 1, Math.floor(right - 0.5));
			const yStart = Math.max(0, Math.ceil(top - 0.5));
			const yEnd = Math.min(ch - 1, Math.ceil(bottom - 0.5) - 1);
			if (xStart > xEnd || yStart > yEnd) return;
			const buf = this.canvas.getPixelBuffer();
			if ((buf.byteOffset & 3) === 0 && (buf.byteLength & 3) === 0) {
				const fc = this._state.fillColor;
				const srcA = clampUnit(fc.a * this._state.globalAlpha);
				if (srcA === 0) return;
				const sr = fc.r;
				const sg = fc.g;
				const sb = fc.b;
				const packedSrc =
					((clampByte(srcA * 255) << 24) |
						((sb & 255) << 16) |
						((sg & 255) << 8) |
						(sr & 255)) >>>
					0;
				const u32 = new Uint32Array(
					buf.buffer,
					buf.byteOffset,
					buf.byteLength >>> 2,
				);
				const clipMask = this._ensureClipMask();
				for (let py = yStart; py <= yEnd; py++) {
					const row = py * cw;
					for (let px = xStart; px <= xEnd; px++) {
						const pIdx = row + px;
						if (clipMask && clipMask[pIdx] === 0) continue;
						const dp = u32[pIdx];
						const da = dp >>> 24;
						if (da === 255) continue;
						if (da === 0) {
							u32[pIdx] = packedSrc;
						} else {
							const dstA = da / 255;
							const wSrc = srcA * (1 - dstA);
							const outA = wSrc + dstA;
							const invOutA = 1 / outA;
							const r = clampByte((sr * wSrc + (dp & 255) * dstA) * invOutA);
							const g = clampByte(
								(sg * wSrc + ((dp >>> 8) & 255) * dstA) * invOutA,
							);
							const b = clampByte(
								(sb * wSrc + ((dp >>> 16) & 255) * dstA) * invOutA,
							);
							u32[pIdx] =
								((clampByte(outA * 255) << 24) | (b << 16) | (g << 8) | r) >>>
								0;
						}
					}
				}
				return;
			}
		}
		if (
			m[1] === 0 &&
			m[2] === 0 &&
			typeof this._state.fillStyle === 'string' &&
			fillOp === 'source-atop' &&
			IS_LITTLE_ENDIAN
		) {
			const cw = this.canvas.width;
			const ch = this.canvas.height;
			if (cw <= 0 || ch <= 0) return;
			const x0 = x * m[0] + m[4];
			const y0 = y * m[3] + m[5];
			const x1 = (x + w) * m[0] + m[4];
			const y1 = (y + h) * m[3] + m[5];
			if (x0 === x1 || y0 === y1) return;
			const left = x0 < x1 ? x0 : x1;
			const right = x0 < x1 ? x1 : x0;
			const top = y0 < y1 ? y0 : y1;
			const bottom = y0 < y1 ? y1 : y0;
			const xStart = Math.max(0, Math.ceil(left - 0.5));
			const xEnd = Math.min(cw - 1, Math.floor(right - 0.5));
			const yStart = Math.max(0, Math.ceil(top - 0.5));
			const yEnd = Math.min(ch - 1, Math.ceil(bottom - 0.5) - 1);
			if (xStart > xEnd || yStart > yEnd) return;
			const buf = this.canvas.getPixelBuffer();
			if ((buf.byteOffset & 3) === 0 && (buf.byteLength & 3) === 0) {
				const fc = this._state.fillColor;
				const srcA = clampUnit(fc.a * this._state.globalAlpha);
				const sr = fc.r;
				const sg = fc.g;
				const sb = fc.b;
				const rgb = (((sb & 255) << 16) | ((sg & 255) << 8) | (sr & 255)) >>> 0;
				const opaqueSrc = srcA === 1;
				const invSrcA = 1 - srcA;
				const srA = sr * srcA;
				const sgA = sg * srcA;
				const sbA = sb * srcA;
				const u32 = new Uint32Array(
					buf.buffer,
					buf.byteOffset,
					buf.byteLength >>> 2,
				);
				const clipMask = this._ensureClipMask();
				for (let py = yStart; py <= yEnd; py++) {
					const row = py * cw;
					for (let px = xStart; px <= xEnd; px++) {
						const pIdx = row + px;
						if (clipMask && clipMask[pIdx] === 0) continue;
						const dp = u32[pIdx];
						const da = dp >>> 24;
						if (da === 0) {
							u32[pIdx] = 0;
						} else if (opaqueSrc) {
							u32[pIdx] = ((da << 24) | rgb) >>> 0;
						} else {
							const r = clampByte(srA + (dp & 255) * invSrcA);
							const g = clampByte(sgA + ((dp >>> 8) & 255) * invSrcA);
							const b = clampByte(sbA + ((dp >>> 16) & 255) * invSrcA);
							u32[pIdx] = ((da << 24) | (b << 16) | (g << 8) | r) >>> 0;
						}
					}
				}
				return;
			}
		}
		if (
			m[1] === 0 &&
			m[2] === 0 &&
			typeof this._state.fillStyle === 'string' &&
			fillOp === 'source-in' &&
			IS_LITTLE_ENDIAN
		) {
			const cw = this.canvas.width;
			const ch = this.canvas.height;
			if (cw <= 0 || ch <= 0) return;
			const x0 = x * m[0] + m[4];
			const y0 = y * m[3] + m[5];
			const x1 = (x + w) * m[0] + m[4];
			const y1 = (y + h) * m[3] + m[5];
			if (x0 === x1 || y0 === y1) return;
			const left = x0 < x1 ? x0 : x1;
			const right = x0 < x1 ? x1 : x0;
			const top = y0 < y1 ? y0 : y1;
			const bottom = y0 < y1 ? y1 : y0;
			const xStart = Math.max(0, Math.ceil(left - 0.5));
			const xEnd = Math.min(cw - 1, Math.floor(right - 0.5));
			const yStart = Math.max(0, Math.ceil(top - 0.5));
			const yEnd = Math.min(ch - 1, Math.ceil(bottom - 0.5) - 1);
			if (xStart > xEnd || yStart > yEnd) return;
			const buf = this.canvas.getPixelBuffer();
			if ((buf.byteOffset & 3) === 0 && (buf.byteLength & 3) === 0) {
				const fc = this._state.fillColor;
				const srcA = clampUnit(fc.a * this._state.globalAlpha);
				const u32 = new Uint32Array(
					buf.buffer,
					buf.byteOffset,
					buf.byteLength >>> 2,
				);
				const clipMask = this._ensureClipMask();
				if (srcA === 0) {
					if (!clipMask) {
						const xEndExcl = xEnd + 1;
						if (xStart === 0 && xEndExcl === cw) {
							u32.fill(0, yStart * cw, (yEnd + 1) * cw);
						} else {
							for (let py = yStart; py <= yEnd; py++) {
								const row = py * cw;
								u32.fill(0, row + xStart, row + xEndExcl);
							}
						}
					} else {
						for (let py = yStart; py <= yEnd; py++) {
							const row = py * cw;
							for (let px = xStart; px <= xEnd; px++) {
								const pIdx = row + px;
								if (clipMask[pIdx] !== 0) u32[pIdx] = 0;
							}
						}
					}
					return;
				}
				const rgb =
					(((fc.b & 255) << 16) | ((fc.g & 255) << 8) | (fc.r & 255)) >>> 0;
				const packedSrc = ((clampByte(srcA * 255) << 24) | rgb) >>> 0;
				for (let py = yStart; py <= yEnd; py++) {
					const row = py * cw;
					for (let px = xStart; px <= xEnd; px++) {
						const pIdx = row + px;
						if (clipMask && clipMask[pIdx] === 0) continue;
						const da = u32[pIdx] >>> 24;
						if (da === 0) {
							u32[pIdx] = 0;
						} else if (da === 255) {
							u32[pIdx] = packedSrc;
						} else {
							const na = clampByte(da * srcA);
							u32[pIdx] = ((na << 24) | rgb) >>> 0;
						}
					}
				}
				return;
			}
		}
		if (
			m[1] === 0 &&
			m[2] === 0 &&
			typeof this._state.fillStyle === 'string' &&
			fillOp === 'lighter' &&
			IS_LITTLE_ENDIAN
		) {
			const cw = this.canvas.width;
			const ch = this.canvas.height;
			if (cw <= 0 || ch <= 0) return;
			const x0 = x * m[0] + m[4];
			const y0 = y * m[3] + m[5];
			const x1 = (x + w) * m[0] + m[4];
			const y1 = (y + h) * m[3] + m[5];
			if (x0 === x1 || y0 === y1) return;
			const left = x0 < x1 ? x0 : x1;
			const right = x0 < x1 ? x1 : x0;
			const top = y0 < y1 ? y0 : y1;
			const bottom = y0 < y1 ? y1 : y0;
			const xStart = Math.max(0, Math.ceil(left - 0.5));
			const xEnd = Math.min(cw - 1, Math.floor(right - 0.5));
			const yStart = Math.max(0, Math.ceil(top - 0.5));
			const yEnd = Math.min(ch - 1, Math.ceil(bottom - 0.5) - 1);
			if (xStart > xEnd || yStart > yEnd) return;
			const buf = this.canvas.getPixelBuffer();
			if ((buf.byteOffset & 3) === 0 && (buf.byteLength & 3) === 0) {
				const fc = this._state.fillColor;
				const srcA = clampUnit(fc.a * this._state.globalAlpha);
				const sr = fc.r;
				const sg = fc.g;
				const sb = fc.b;
				const srA = sr * srcA;
				const sgA = sg * srcA;
				const sbA = sb * srcA;
				const saByte = clampByte(srcA * 255);
				const packedSrc =
					((saByte << 24) |
						((sb & 255) << 16) |
						((sg & 255) << 8) |
						(sr & 255)) >>>
					0;
				const u32 = new Uint32Array(
					buf.buffer,
					buf.byteOffset,
					buf.byteLength >>> 2,
				);
				const clipMask = this._ensureClipMask();
				for (let py = yStart; py <= yEnd; py++) {
					const row = py * cw;
					for (let px = xStart; px <= xEnd; px++) {
						const pIdx = row + px;
						if (clipMask && clipMask[pIdx] === 0) continue;
						const dp = u32[pIdx];
						const da = dp >>> 24;
						if (da === 0) {
							u32[pIdx] = srcA === 0 ? 0 : packedSrc;
						} else if (da === 255) {
							const r = clampByte(srA + (dp & 255));
							const g = clampByte(sgA + ((dp >>> 8) & 255));
							const b = clampByte(sbA + ((dp >>> 16) & 255));
							u32[pIdx] = (0xff000000 | (b << 16) | (g << 8) | r) >>> 0;
						} else {
							const dstA = da / 255;
							const sumA = srcA + dstA;
							const outA = sumA > 1 ? 1 : sumA;
							const invOutA = 1 / outA;
							const r = clampByte((srA + (dp & 255) * dstA) * invOutA);
							const g = clampByte((sgA + ((dp >>> 8) & 255) * dstA) * invOutA);
							const b = clampByte((sbA + ((dp >>> 16) & 255) * dstA) * invOutA);
							u32[pIdx] =
								((clampByte(outA * 255) << 24) | (b << 16) | (g << 8) | r) >>>
								0;
						}
					}
				}
				return;
			}
		}
		if (
			m[1] === 0 &&
			m[2] === 0 &&
			typeof this._state.fillStyle === 'string' &&
			(fillOp === 'destination-out' || fillOp === 'destination-in') &&
			IS_LITTLE_ENDIAN
		) {
			const cw = this.canvas.width;
			const ch = this.canvas.height;
			if (cw <= 0 || ch <= 0) return;
			const x0 = x * m[0] + m[4];
			const y0 = y * m[3] + m[5];
			const x1 = (x + w) * m[0] + m[4];
			const y1 = (y + h) * m[3] + m[5];
			if (x0 === x1 || y0 === y1) return;
			const left = x0 < x1 ? x0 : x1;
			const right = x0 < x1 ? x1 : x0;
			const top = y0 < y1 ? y0 : y1;
			const bottom = y0 < y1 ? y1 : y0;
			const xStart = Math.max(0, Math.ceil(left - 0.5));
			const xEnd = Math.min(cw - 1, Math.floor(right - 0.5));
			const yStart = Math.max(0, Math.ceil(top - 0.5));
			const yEnd = Math.min(ch - 1, Math.ceil(bottom - 0.5) - 1);
			if (xStart > xEnd || yStart > yEnd) return;
			const buf = this.canvas.getPixelBuffer();
			if ((buf.byteOffset & 3) === 0 && (buf.byteLength & 3) === 0) {
				const srcA = clampUnit(
					this._state.fillColor.a * this._state.globalAlpha,
				);
				const keep = fillOp === 'destination-out' ? 1 - srcA : srcA;
				if (keep === 1) return;
				const u32 = new Uint32Array(
					buf.buffer,
					buf.byteOffset,
					buf.byteLength >>> 2,
				);
				const clipMask = this._ensureClipMask();
				if (keep === 0) {
					if (!clipMask) {
						const xEndExcl = xEnd + 1;
						if (xStart === 0 && xEndExcl === cw) {
							u32.fill(0, yStart * cw, (yEnd + 1) * cw);
						} else {
							for (let py = yStart; py <= yEnd; py++) {
								const row = py * cw;
								u32.fill(0, row + xStart, row + xEndExcl);
							}
						}
					} else {
						for (let py = yStart; py <= yEnd; py++) {
							const row = py * cw;
							for (let px = xStart; px <= xEnd; px++) {
								const pIdx = row + px;
								if (clipMask[pIdx] !== 0) u32[pIdx] = 0;
							}
						}
					}
					return;
				}
				for (let py = yStart; py <= yEnd; py++) {
					const row = py * cw;
					for (let px = xStart; px <= xEnd; px++) {
						const pIdx = row + px;
						if (clipMask && clipMask[pIdx] === 0) continue;
						const dp = u32[pIdx];
						const da = dp >>> 24;
						if (da === 0) continue;
						const na = clampByte(da * keep);
						u32[pIdx] = ((na << 24) | (dp & 0x00ffffff)) >>> 0;
					}
				}
				return;
			}
		}
		if (
			m[1] === 0 &&
			m[2] === 0 &&
			typeof this._state.fillStyle === 'string' &&
			(fillOp === 'source-over' || fillOp === 'copy')
		) {
			const isCopy = fillOp === 'copy';
			const cw = this.canvas.width;
			const ch = this.canvas.height;
			if (cw <= 0 || ch <= 0) return;
			const x0 = x * m[0] + m[4];
			const y0 = y * m[3] + m[5];
			const x1 = (x + w) * m[0] + m[4];
			const y1 = (y + h) * m[3] + m[5];
			if (x0 === x1 || y0 === y1) return;
			const left = x0 < x1 ? x0 : x1;
			const right = x0 < x1 ? x1 : x0;
			const top = y0 < y1 ? y0 : y1;
			const bottom = y0 < y1 ? y1 : y0;
			let xStart = Math.max(0, Math.ceil(left - 0.5));
			let xEnd = Math.min(cw - 1, Math.floor(right - 0.5));
			let yStart = Math.max(0, Math.ceil(top - 0.5));
			let yEnd = Math.min(ch - 1, Math.ceil(bottom - 0.5) - 1);
			const clipRect = this._state.clipRect;
			if (clipRect) {
				if (clipRect[0] > xStart) xStart = clipRect[0];
				if (clipRect[1] > yStart) yStart = clipRect[1];
				if (clipRect[2] < xEnd) xEnd = clipRect[2];
				if (clipRect[3] < yEnd) yEnd = clipRect[3];
			}
			if (xStart > xEnd || yStart > yEnd) return;

			const fc = this._state.fillColor;
			const srcA = clampUnit(fc.a * this._state.globalAlpha);
			if (srcA === 0 && !isCopy) return;
			const sr = fc.r;
			const sg = fc.g;
			const sb = fc.b;
			const saByte = clampByte(srcA * 255);
			const buf = this.canvas.getPixelBuffer();
			const clipMask = this._state.clipMask;
			if (!clipMask && (srcA === 1 || isCopy)) {
				if (
					IS_LITTLE_ENDIAN &&
					(buf.byteOffset & 3) === 0 &&
					(buf.byteLength & 3) === 0
				) {
					const u32 = new Uint32Array(
						buf.buffer,
						buf.byteOffset,
						buf.byteLength >>> 2,
					);
					const packed =
						(((saByte & 255) << 24) |
							((sb & 255) << 16) |
							((sg & 255) << 8) |
							(sr & 255)) >>>
						0;
					const xEndExcl = xEnd + 1;
					if (xStart === 0 && xEndExcl === cw) {
						u32.fill(packed, yStart * cw, (yEnd + 1) * cw);
					} else {
						for (let py = yStart; py <= yEnd; py++) {
							const rowOff = py * cw;
							u32.fill(packed, rowOff + xStart, rowOff + xEndExcl);
						}
					}
					return;
				}
				const stride = cw * 4;
				const rowStartOff = xStart * 4;
				const rowEndOff = (xEnd + 1) * 4;
				for (let py = yStart; py <= yEnd; py++) {
					let off = py * stride + rowStartOff;
					const endOff = py * stride + rowEndOff;
					while (off < endOff) {
						buf[off] = sr;
						buf[off + 1] = sg;
						buf[off + 2] = sb;
						buf[off + 3] = saByte;
						off += 4;
					}
				}
				return;
			}
			if (clipMask && isCopy) {
				if (
					IS_LITTLE_ENDIAN &&
					(buf.byteOffset & 3) === 0 &&
					(buf.byteLength & 3) === 0
				) {
					const u32 = new Uint32Array(
						buf.buffer,
						buf.byteOffset,
						buf.byteLength >>> 2,
					);
					const packed =
						(((saByte & 255) << 24) |
							((sb & 255) << 16) |
							((sg & 255) << 8) |
							(sr & 255)) >>>
						0;
					for (let py = yStart; py <= yEnd; py++) {
						const row = py * cw;
						for (let px = xStart; px <= xEnd; px++) {
							const pIdx = row + px;
							if (clipMask[pIdx] !== 0) u32[pIdx] = packed;
						}
					}
					return;
				}
				for (let py = yStart; py <= yEnd; py++) {
					const row = py * cw;
					for (let px = xStart; px <= xEnd; px++) {
						const pIdx = row + px;
						if (clipMask[pIdx] === 0) continue;
						const off = pIdx * 4;
						buf[off] = sr;
						buf[off + 1] = sg;
						buf[off + 2] = sb;
						buf[off + 3] = saByte;
					}
				}
				return;
			}
			const invSrcA = 1 - srcA;
			if (
				IS_LITTLE_ENDIAN &&
				(buf.byteOffset & 3) === 0 &&
				(buf.byteLength & 3) === 0
			) {
				const u32 = new Uint32Array(
					buf.buffer,
					buf.byteOffset,
					buf.byteLength >>> 2,
				);
				const srA = sr * srcA;
				const sgA = sg * srcA;
				const sbA = sb * srcA;
				const packedSrc =
					((saByte << 24) |
						((sb & 255) << 16) |
						((sg & 255) << 8) |
						(sr & 255)) >>>
					0;
				let prevDp = -1;
				let prevOut = 0;
				for (let py = yStart; py <= yEnd; py++) {
					const row = py * cw;
					for (let px = xStart; px <= xEnd; px++) {
						const pIdx = row + px;
						if (clipMask && clipMask[pIdx] === 0) continue;
						const dp = u32[pIdx];
						if (dp === prevDp) {
							u32[pIdx] = prevOut;
							continue;
						}
						const da = dp >>> 24;
						if (da === 0) {
							prevDp = dp;
							prevOut = packedSrc;
							u32[pIdx] = packedSrc;
						} else if (da === 255) {
							const r = (srA + (dp & 255) * invSrcA + 0.5) | 0;
							const g = (sgA + ((dp >>> 8) & 255) * invSrcA + 0.5) | 0;
							const b = (sbA + ((dp >>> 16) & 255) * invSrcA + 0.5) | 0;
							const out = ((255 << 24) | (b << 16) | (g << 8) | r) >>> 0;
							prevDp = dp;
							prevOut = out;
							u32[pIdx] = out;
						} else {
							const dstA = da / 255;
							const dstW = dstA * invSrcA;
							const outA = srcA + dstW;
							const invOutA = 1 / outA;
							const r = clampByte((srA + (dp & 255) * dstW) * invOutA);
							const g = clampByte((sgA + ((dp >>> 8) & 255) * dstW) * invOutA);
							const b = clampByte((sbA + ((dp >>> 16) & 255) * dstW) * invOutA);
							const out =
								((clampByte(outA * 255) << 24) | (b << 16) | (g << 8) | r) >>>
								0;
							prevDp = dp;
							prevOut = out;
							u32[pIdx] = out;
						}
					}
				}
				return;
			}
			if (
				clipMask &&
				srcA === 1 &&
				IS_LITTLE_ENDIAN &&
				(buf.byteOffset & 3) === 0 &&
				(buf.byteLength & 3) === 0
			) {
				const u32 = new Uint32Array(
					buf.buffer,
					buf.byteOffset,
					buf.byteLength >>> 2,
				);
				const packed =
					((255 << 24) |
						((sb & 255) << 16) |
						((sg & 255) << 8) |
						(sr & 255)) >>>
					0;
				for (let py = yStart; py <= yEnd; py++) {
					const row = py * cw;
					for (let px = xStart; px <= xEnd; px++) {
						const pIdx = row + px;
						if (clipMask[pIdx] !== 0) u32[pIdx] = packed;
					}
				}
				return;
			}
			for (let py = yStart; py <= yEnd; py++) {
				const row = py * cw;
				for (let px = xStart; px <= xEnd; px++) {
					const pIdx = row + px;
					if (clipMask && clipMask[pIdx] === 0) continue;
					const idx = pIdx * 4;
					if (srcA === 1 || buf[idx + 3] === 0) {
						buf[idx] = sr;
						buf[idx + 1] = sg;
						buf[idx + 2] = sb;
						buf[idx + 3] = saByte;
					} else {
						const dstA = buf[idx + 3] / 255;
						const outA = srcA + dstA * invSrcA;
						const invOutA = 1 / outA;
						const dstW = dstA * invSrcA;
						buf[idx] = clampByte((sr * srcA + buf[idx] * dstW) * invOutA);
						buf[idx + 1] = clampByte(
							(sg * srcA + buf[idx + 1] * dstW) * invOutA,
						);
						buf[idx + 2] = clampByte(
							(sb * srcA + buf[idx + 2] * dstW) * invOutA,
						);
						buf[idx + 3] = clampByte(outA * 255);
					}
				}
			}
			return;
		}
		if (
			this._state.globalCompositeOperation === 'source-over' &&
			this._state.globalAlpha > 0 &&
			this._state.globalAlpha <= 1 &&
			isIdentity2D(m) &&
			IS_LITTLE_ENDIAN &&
			this._state.fillStyle instanceof VirtualCanvasGradient
		) {
			const clipMask = this._state.clipMask;
			const clipRect = this._state.clipRect;
			const grad = this._state.fillStyle;
			const stops = grad._getStops();
			const stopCount = stops.length;
			let allOpaque = stopCount > 0;
			for (let s = 0; s < stopCount; s++) {
				if (stops[s].color.a !== 1) {
					allOpaque = false;
					break;
				}
			}
			const cw = this.canvas.width;
			const ch = this.canvas.height;
			const buf = this.canvas.getPixelBuffer();
			if (
				allOpaque &&
				cw > 0 &&
				ch > 0 &&
				(buf.byteOffset & 3) === 0 &&
				(buf.byteLength & 3) === 0
			) {
				const left = w < 0 ? x + w : x;
				const right = w < 0 ? x : x + w;
				const top = h < 0 ? y + h : y;
				const bottom = h < 0 ? y : y + h;
				let xStart = Math.max(0, Math.ceil(left - 0.5));
				let xEnd = Math.min(cw - 1, Math.floor(right - 0.5));
				let yStart = Math.max(0, Math.ceil(top - 0.5));
				let yEnd = Math.min(ch - 1, Math.ceil(bottom - 0.5) - 1);
				if (clipRect) {
					if (clipRect[0] > xStart) xStart = clipRect[0];
					if (clipRect[1] > yStart) yStart = clipRect[1];
					if (clipRect[2] < xEnd) xEnd = clipRect[2];
					if (clipRect[3] < yEnd) yEnd = clipRect[3];
				}
				if (xStart > xEnd || yStart > yEnd) return;
				const u32 = new Uint32Array(
					buf.buffer,
					buf.byteOffset,
					buf.byteLength >>> 2,
				);
				const ga = this._state.globalAlpha;
				const fullAlpha = ga === 1;
				const invGa = 1 - ga;
				const gaByte = clampByte(ga * 255);
				const firstStop = stops[0];
				const lastStop = stops[stopCount - 1];
				const firstPacked =
					((gaByte << 24) |
						((firstStop.color.b & 255) << 16) |
						((firstStop.color.g & 255) << 8) |
						(firstStop.color.r & 255)) >>>
					0;
				const lastPacked =
					((gaByte << 24) |
						((lastStop.color.b & 255) << 16) |
						((lastStop.color.g & 255) << 8) |
						(lastStop.color.r & 255)) >>>
					0;
				if (stopCount >= 2 && !clipMask && fullAlpha) {
					this._fillRectGradMultiStopLut(
						grad,
						stops,
						firstPacked,
						lastPacked,
						u32,
						cw,
						xStart,
						xEnd,
						yStart,
						yEnd,
					);
					return;
				}
				if (stopCount >= 2) {
					this._fillRectGradMultiStopAlphaLut(
						grad,
						stops,
						u32,
						cw,
						xStart,
						xEnd,
						yStart,
						yEnd,
						ga,
						clipMask,
					);
					return;
				}
				if (grad.kind === 'linear') {
					const [gx0, gy0, gx1, gy1] = grad.params;
					const gdx = gx1 - gx0;
					const gdy = gy1 - gy0;
					const lenSq = gdx * gdx + gdy * gdy;
					for (let py = yStart; py <= yEnd; py++) {
						const baseT = (py + 0.5 - gy0) * gdy;
						const rowOff = py * cw;
						for (let px = xStart; px <= xEnd; px++) {
							const di = rowOff + px;
							if (clipMask && clipMask[di] === 0) continue;
							const rawT =
								lenSq > 0 ? ((px + 0.5 - gx0) * gdx + baseT) / lenSq : 0;
							const t = rawT <= 0 ? 0 : rawT >= 1 ? 1 : rawT;
							let packed = lastPacked;
							if (t <= firstStop.offset) {
								packed = firstPacked;
							} else if (t < lastStop.offset) {
								for (let s = 0; s < stopCount - 1; s++) {
									const a = stops[s];
									const b = stops[s + 1];
									if (t >= a.offset && t <= b.offset) {
										const span = b.offset - a.offset;
										const f = span > 0 ? (t - a.offset) / span : 0;
										const r =
											(a.color.r + (b.color.r - a.color.r) * f + 0.5) | 0;
										const g =
											(a.color.g + (b.color.g - a.color.g) * f + 0.5) | 0;
										const bl =
											(a.color.b + (b.color.b - a.color.b) * f + 0.5) | 0;
										packed =
											((gaByte << 24) |
												((bl & 255) << 16) |
												((g & 255) << 8) |
												(r & 255)) >>>
											0;
										break;
									}
								}
							}
							if (fullAlpha) {
								u32[di] = packed;
							} else {
								const dp = u32[di];
								const da = dp >>> 24;
								if (da === 0) {
									u32[di] = packed;
								} else if (da === 255) {
									const r = clampByte((packed & 255) * ga + (dp & 255) * invGa);
									const g = clampByte(
										((packed >>> 8) & 255) * ga + ((dp >>> 8) & 255) * invGa,
									);
									const bl = clampByte(
										((packed >>> 16) & 255) * ga + ((dp >>> 16) & 255) * invGa,
									);
									u32[di] = (0xff000000 | (bl << 16) | (g << 8) | r) >>> 0;
								} else {
									const dstW = (da / 255) * invGa;
									const outA = ga + dstW;
									const invOutA = 1 / outA;
									const r = clampByte(
										((packed & 255) * ga + (dp & 255) * dstW) * invOutA,
									);
									const g = clampByte(
										(((packed >>> 8) & 255) * ga + ((dp >>> 8) & 255) * dstW) *
											invOutA,
									);
									const bl = clampByte(
										(((packed >>> 16) & 255) * ga +
											((dp >>> 16) & 255) * dstW) *
											invOutA,
									);
									u32[di] =
										((clampByte(outA * 255) << 24) |
											(bl << 16) |
											(g << 8) |
											r) >>>
										0;
								}
							}
						}
					}
				} else if (grad.kind === 'radial') {
					const [, , r0, rx1, ry1, r1] = grad.params;
					const dr = r1 - r0;
					const invDr = dr !== 0 ? 1 / dr : 0;
					const r0Sq = r0 > 0 ? r0 * r0 : 0;
					const r1Sq = r1 > 0 ? r1 * r1 : 0;
					for (let py = yStart; py <= yEnd; py++) {
						const dyR = py + 0.5 - ry1;
						const dySq = dyR * dyR;
						const rowOff = py * cw;
						for (let px = xStart; px <= xEnd; px++) {
							const di = rowOff + px;
							if (clipMask && clipMask[di] === 0) continue;
							const dxR = px + 0.5 - rx1;
							const distSq = dxR * dxR + dySq;
							let t: number;
							if (dr > 0) {
								if (distSq <= r0Sq) t = 0;
								else if (distSq >= r1Sq) t = 1;
								else t = (Math.sqrt(distSq) - r0) * invDr;
							} else if (dr === 0) {
								t = distSq <= r1Sq ? 0 : 1;
							} else {
								const rawT = (Math.sqrt(distSq) - r0) * invDr;
								t = rawT <= 0 ? 0 : rawT >= 1 ? 1 : rawT;
							}
							let packed = lastPacked;
							if (t <= firstStop.offset) {
								packed = firstPacked;
							} else if (t < lastStop.offset) {
								for (let s = 0; s < stopCount - 1; s++) {
									const a = stops[s];
									const b = stops[s + 1];
									if (t >= a.offset && t <= b.offset) {
										const span = b.offset - a.offset;
										const f = span > 0 ? (t - a.offset) / span : 0;
										const r =
											(a.color.r + (b.color.r - a.color.r) * f + 0.5) | 0;
										const g =
											(a.color.g + (b.color.g - a.color.g) * f + 0.5) | 0;
										const bl =
											(a.color.b + (b.color.b - a.color.b) * f + 0.5) | 0;
										packed =
											((gaByte << 24) |
												((bl & 255) << 16) |
												((g & 255) << 8) |
												(r & 255)) >>>
											0;
										break;
									}
								}
							}
							if (fullAlpha) {
								u32[di] = packed;
							} else {
								const dp = u32[di];
								const da = dp >>> 24;
								if (da === 0) {
									u32[di] = packed;
								} else if (da === 255) {
									const r = clampByte((packed & 255) * ga + (dp & 255) * invGa);
									const g = clampByte(
										((packed >>> 8) & 255) * ga + ((dp >>> 8) & 255) * invGa,
									);
									const bl = clampByte(
										((packed >>> 16) & 255) * ga + ((dp >>> 16) & 255) * invGa,
									);
									u32[di] = (0xff000000 | (bl << 16) | (g << 8) | r) >>> 0;
								} else {
									const dstW = (da / 255) * invGa;
									const outA = ga + dstW;
									const invOutA = 1 / outA;
									const r = clampByte(
										((packed & 255) * ga + (dp & 255) * dstW) * invOutA,
									);
									const g = clampByte(
										(((packed >>> 8) & 255) * ga + ((dp >>> 8) & 255) * dstW) *
											invOutA,
									);
									const bl = clampByte(
										(((packed >>> 16) & 255) * ga +
											((dp >>> 16) & 255) * dstW) *
											invOutA,
									);
									u32[di] =
										((clampByte(outA * 255) << 24) |
											(bl << 16) |
											(g << 8) |
											r) >>>
										0;
								}
							}
						}
					}
				} else {
					const [startAngle, cx, cy] = grad.params;
					const twoPi = Math.PI * 2;
					const invTwoPi = 1 / twoPi;
					for (let py = yStart; py <= yEnd; py++) {
						const dyC = py + 0.5 - cy;
						const rowOff = py * cw;
						for (let px = xStart; px <= xEnd; px++) {
							const di = rowOff + px;
							if (clipMask && clipMask[di] === 0) continue;
							let rawAngle = fastAtan2(dyC, px + 0.5 - cx) - startAngle;
							while (rawAngle < 0) rawAngle += twoPi;
							while (rawAngle >= twoPi) rawAngle -= twoPi;
							const rawT = rawAngle * invTwoPi;
							const t = rawT <= 0 ? 0 : rawT >= 1 ? 1 : rawT;
							let packed = lastPacked;
							if (t <= firstStop.offset) {
								packed = firstPacked;
							} else if (t < lastStop.offset) {
								for (let s = 0; s < stopCount - 1; s++) {
									const a = stops[s];
									const b = stops[s + 1];
									if (t >= a.offset && t <= b.offset) {
										const span = b.offset - a.offset;
										const f = span > 0 ? (t - a.offset) / span : 0;
										const r =
											(a.color.r + (b.color.r - a.color.r) * f + 0.5) | 0;
										const g =
											(a.color.g + (b.color.g - a.color.g) * f + 0.5) | 0;
										const bl =
											(a.color.b + (b.color.b - a.color.b) * f + 0.5) | 0;
										packed =
											((gaByte << 24) |
												((bl & 255) << 16) |
												((g & 255) << 8) |
												(r & 255)) >>>
											0;
										break;
									}
								}
							}
							if (fullAlpha) {
								u32[di] = packed;
							} else {
								const dp = u32[di];
								const da = dp >>> 24;
								if (da === 0) {
									u32[di] = packed;
								} else if (da === 255) {
									const r = clampByte((packed & 255) * ga + (dp & 255) * invGa);
									const g = clampByte(
										((packed >>> 8) & 255) * ga + ((dp >>> 8) & 255) * invGa,
									);
									const bl = clampByte(
										((packed >>> 16) & 255) * ga + ((dp >>> 16) & 255) * invGa,
									);
									u32[di] = (0xff000000 | (bl << 16) | (g << 8) | r) >>> 0;
								} else {
									const dstW = (da / 255) * invGa;
									const outA = ga + dstW;
									const invOutA = 1 / outA;
									const r = clampByte(
										((packed & 255) * ga + (dp & 255) * dstW) * invOutA,
									);
									const g = clampByte(
										(((packed >>> 8) & 255) * ga + ((dp >>> 8) & 255) * dstW) *
											invOutA,
									);
									const bl = clampByte(
										(((packed >>> 16) & 255) * ga +
											((dp >>> 16) & 255) * dstW) *
											invOutA,
									);
									u32[di] =
										((clampByte(outA * 255) << 24) |
											(bl << 16) |
											(g << 8) |
											r) >>>
										0;
								}
							}
						}
					}
				}
				return;
			}
			if (
				!allOpaque &&
				stopCount > 0 &&
				cw > 0 &&
				ch > 0 &&
				(buf.byteOffset & 3) === 0 &&
				(buf.byteLength & 3) === 0
			) {
				const left = w < 0 ? x + w : x;
				const right = w < 0 ? x : x + w;
				const top = h < 0 ? y + h : y;
				const bottom = h < 0 ? y : y + h;
				let xStart = Math.max(0, Math.ceil(left - 0.5));
				let xEnd = Math.min(cw - 1, Math.floor(right - 0.5));
				let yStart = Math.max(0, Math.ceil(top - 0.5));
				let yEnd = Math.min(ch - 1, Math.ceil(bottom - 0.5) - 1);
				if (clipRect) {
					if (clipRect[0] > xStart) xStart = clipRect[0];
					if (clipRect[1] > yStart) yStart = clipRect[1];
					if (clipRect[2] < xEnd) xEnd = clipRect[2];
					if (clipRect[3] < yEnd) yEnd = clipRect[3];
				}
				if (xStart > xEnd || yStart > yEnd) return;
				const u32 = new Uint32Array(
					buf.buffer,
					buf.byteOffset,
					buf.byteLength >>> 2,
				);
				const ga = this._state.globalAlpha;
				const firstStop = stops[0];
				const lastStop = stops[stopCount - 1];
				const kind = grad.kind;
				const gp = grad.params;
				const gdx = kind === 'linear' ? gp[2] - gp[0] : 0;
				const gdy = kind === 'linear' ? gp[3] - gp[1] : 0;
				const lenSq = gdx * gdx + gdy * gdy;
				const r0 = kind === 'radial' ? gp[2] : 0;
				const rx1 = kind === 'radial' ? gp[3] : 0;
				const ry1 = kind === 'radial' ? gp[4] : 0;
				const r1 = kind === 'radial' ? gp[5] : 0;
				const dr = r1 - r0;
				const invDr = dr !== 0 ? 1 / dr : 0;
				const startAngle = kind === 'conic' ? gp[0] : 0;
				const cx = kind === 'conic' ? gp[1] : 0;
				const cy = kind === 'conic' ? gp[2] : 0;
				const twoPi = Math.PI * 2;
				const invTwoPi = 1 / twoPi;
				if (stopCount === 2) {
					const s0 = stops[0];
					const s1 = stops[1];
					const o0 = s0.offset;
					const o1 = s1.offset;
					const span01 = o1 - o0;
					const invSpan01 = span01 > 0 ? 1 / span01 : 0;
					const r0c = s0.color.r;
					const g0c = s0.color.g;
					const b0c = s0.color.b;
					const a0c = s0.color.a * ga;
					const r1c = s1.color.r;
					const g1c = s1.color.g;
					const b1c = s1.color.b;
					const a1c = s1.color.a * ga;
					const drS = r1c - r0c;
					const dgS = g1c - g0c;
					const dbS = b1c - b0c;
					const daS = a1c - a0c;
					const a0Clamped = clampUnit(a0c);
					const a1Clamped = clampUnit(a1c);
					const p0 =
						((clampByte(a0Clamped * 255) << 24) |
							((b0c & 255) << 16) |
							((g0c & 255) << 8) |
							(r0c & 255)) >>>
						0;
					const p1 =
						((clampByte(a1Clamped * 255) << 24) |
							((b1c & 255) << 16) |
							((g1c & 255) << 8) |
							(r1c & 255)) >>>
						0;
					const inv255 = 1 / 255;
					if (kind === 'linear') {
						for (let py = yStart; py <= yEnd; py++) {
							const rowOff = py * cw;
							const baseT = (py + 0.5 - gp[1]) * gdy;
							for (let px = xStart; px <= xEnd; px++) {
								const di = rowOff + px;
								if (clipMask && clipMask[di] === 0) continue;
								const rawT =
									lenSq > 0 ? ((px + 0.5 - gp[0]) * gdx + baseT) / lenSq : 0;
								const t = rawT <= 0 ? 0 : rawT >= 1 ? 1 : rawT;
								let r: number;
								let g: number;
								let bl: number;
								let srcA: number;
								let packed: number;
								if (t <= o0) {
									r = r0c;
									g = g0c;
									bl = b0c;
									srcA = a0Clamped;
									packed = p0;
								} else if (t >= o1) {
									r = r1c;
									g = g1c;
									bl = b1c;
									srcA = a1Clamped;
									packed = p1;
								} else {
									const f = (t - o0) * invSpan01;
									r = (r0c + drS * f + 0.5) | 0;
									g = (g0c + dgS * f + 0.5) | 0;
									bl = (b0c + dbS * f + 0.5) | 0;
									srcA = clampUnit(a0c + daS * f);
									packed =
										((clampByte(srcA * 255) << 24) |
											((bl & 255) << 16) |
											((g & 255) << 8) |
											(r & 255)) >>>
										0;
								}
								if (srcA <= 0) continue;
								const dp = u32[di];
								const da = dp >>> 24;
								if (srcA >= 1 || da === 0) {
									u32[di] = packed;
								} else if (da === 255) {
									const invA = 1 - srcA;
									const outR = (r * srcA + (dp & 255) * invA + 0.5) | 0;
									const outG = (g * srcA + ((dp >>> 8) & 255) * invA + 0.5) | 0;
									const outB =
										(bl * srcA + ((dp >>> 16) & 255) * invA + 0.5) | 0;
									u32[di] =
										(0xff000000 | (outB << 16) | (outG << 8) | outR) >>> 0;
								} else {
									const dstA = da * inv255;
									const dstW = dstA * (1 - srcA);
									const outA = srcA + dstW;
									const invOutA = 1 / outA;
									const outR = clampByte(
										(r * srcA + (dp & 255) * dstW) * invOutA,
									);
									const outG = clampByte(
										(g * srcA + ((dp >>> 8) & 255) * dstW) * invOutA,
									);
									const outB = clampByte(
										(bl * srcA + ((dp >>> 16) & 255) * dstW) * invOutA,
									);
									u32[di] =
										((clampByte(outA * 255) << 24) |
											(outB << 16) |
											(outG << 8) |
											outR) >>>
										0;
								}
							}
						}
						return;
					}
					const isRadial = kind === 'radial';
					const r0Sq = r0 > 0 ? r0 * r0 : 0;
					const r1Sq = r1 > 0 ? r1 * r1 : 0;
					const clampRadial = dr > 0 && r0 >= 0;
					for (let py = yStart; py <= yEnd; py++) {
						const rowOff = py * cw;
						const dyR = isRadial ? py + 0.5 - ry1 : 0;
						const dySq = dyR * dyR;
						const dyC = !isRadial ? py + 0.5 - cy : 0;
						for (let px = xStart; px <= xEnd; px++) {
							const di = rowOff + px;
							if (clipMask && clipMask[di] === 0) continue;
							let rawT: number;
							if (isRadial) {
								const dxR = px + 0.5 - rx1;
								const distSq = dxR * dxR + dySq;
								if (clampRadial) {
									if (distSq <= r0Sq) rawT = 0;
									else if (distSq >= r1Sq) rawT = 1;
									else rawT = (Math.sqrt(distSq) - r0) * invDr;
								} else if (dr === 0) {
									rawT = distSq <= r1Sq ? 0 : 1;
								} else {
									rawT = (Math.sqrt(distSq) - r0) * invDr;
								}
							} else {
								let rawAngle = fastAtan2(dyC, px + 0.5 - cx) - startAngle;
								while (rawAngle < 0) rawAngle += twoPi;
								while (rawAngle >= twoPi) rawAngle -= twoPi;
								rawT = rawAngle * invTwoPi;
							}
							const t = rawT <= 0 ? 0 : rawT >= 1 ? 1 : rawT;
							let r: number;
							let g: number;
							let bl: number;
							let srcA: number;
							let packed: number;
							if (t <= o0) {
								r = r0c;
								g = g0c;
								bl = b0c;
								srcA = a0Clamped;
								packed = p0;
							} else if (t >= o1) {
								r = r1c;
								g = g1c;
								bl = b1c;
								srcA = a1Clamped;
								packed = p1;
							} else {
								const f = (t - o0) * invSpan01;
								r = (r0c + drS * f + 0.5) | 0;
								g = (g0c + dgS * f + 0.5) | 0;
								bl = (b0c + dbS * f + 0.5) | 0;
								srcA = clampUnit(a0c + daS * f);
								packed =
									((clampByte(srcA * 255) << 24) |
										((bl & 255) << 16) |
										((g & 255) << 8) |
										(r & 255)) >>>
									0;
							}
							if (srcA <= 0) continue;
							const dp = u32[di];
							const da = dp >>> 24;
							if (srcA >= 1 || da === 0) {
								u32[di] = packed;
							} else if (da === 255) {
								const invA = 1 - srcA;
								const outR = (r * srcA + (dp & 255) * invA + 0.5) | 0;
								const outG = (g * srcA + ((dp >>> 8) & 255) * invA + 0.5) | 0;
								const outB = (bl * srcA + ((dp >>> 16) & 255) * invA + 0.5) | 0;
								u32[di] =
									(0xff000000 | (outB << 16) | (outG << 8) | outR) >>> 0;
							} else {
								const dstA = da * inv255;
								const dstW = dstA * (1 - srcA);
								const outA = srcA + dstW;
								const invOutA = 1 / outA;
								const outR = clampByte(
									(r * srcA + (dp & 255) * dstW) * invOutA,
								);
								const outG = clampByte(
									(g * srcA + ((dp >>> 8) & 255) * dstW) * invOutA,
								);
								const outB = clampByte(
									(bl * srcA + ((dp >>> 16) & 255) * dstW) * invOutA,
								);
								u32[di] =
									((clampByte(outA * 255) << 24) |
										(outB << 16) |
										(outG << 8) |
										outR) >>>
									0;
							}
						}
					}
					return;
				}
				if (stopCount >= 3) {
					this._fillRectGradMultiStopAlphaLut(
						grad,
						stops,
						u32,
						cw,
						xStart,
						xEnd,
						yStart,
						yEnd,
						ga,
						clipMask,
					);
					return;
				}
				for (let py = yStart; py <= yEnd; py++) {
					const rowOff = py * cw;
					const baseT = kind === 'linear' ? (py + 0.5 - gp[1]) * gdy : 0;
					const dyR = kind === 'radial' ? py + 0.5 - ry1 : 0;
					const dySq = dyR * dyR;
					const dyC = kind === 'conic' ? py + 0.5 - cy : 0;
					for (let px = xStart; px <= xEnd; px++) {
						const di = rowOff + px;
						if (clipMask && clipMask[di] === 0) continue;
						let rawT: number;
						if (kind === 'linear') {
							rawT = lenSq > 0 ? ((px + 0.5 - gp[0]) * gdx + baseT) / lenSq : 0;
						} else if (kind === 'radial') {
							const dxR = px + 0.5 - rx1;
							const distSq = dxR * dxR + dySq;
							if (dr > 0 && r0 >= 0) {
								if (distSq <= r0 * r0) rawT = 0;
								else if (distSq >= r1 * r1) rawT = 1;
								else rawT = (Math.sqrt(distSq) - r0) * invDr;
							} else if (dr === 0) {
								rawT = distSq <= r1 * r1 ? 0 : 1;
							} else {
								rawT = (Math.sqrt(distSq) - r0) * invDr;
							}
						} else {
							let rawAngle = fastAtan2(dyC, px + 0.5 - cx) - startAngle;
							while (rawAngle < 0) rawAngle += twoPi;
							while (rawAngle >= twoPi) rawAngle -= twoPi;
							rawT = rawAngle * invTwoPi;
						}
						const t = rawT <= 0 ? 0 : rawT >= 1 ? 1 : rawT;
						let r: number;
						let g: number;
						let bl: number;
						let stopA: number;
						if (t <= firstStop.offset) {
							r = firstStop.color.r;
							g = firstStop.color.g;
							bl = firstStop.color.b;
							stopA = firstStop.color.a;
						} else if (t >= lastStop.offset) {
							r = lastStop.color.r;
							g = lastStop.color.g;
							bl = lastStop.color.b;
							stopA = lastStop.color.a;
						} else {
							r = lastStop.color.r;
							g = lastStop.color.g;
							bl = lastStop.color.b;
							stopA = lastStop.color.a;
							for (let s = 0; s < stopCount - 1; s++) {
								const a = stops[s];
								const b = stops[s + 1];
								if (t >= a.offset && t <= b.offset) {
									const span = b.offset - a.offset;
									const f = span > 0 ? (t - a.offset) / span : 0;
									r = Math.round(a.color.r + (b.color.r - a.color.r) * f);
									g = Math.round(a.color.g + (b.color.g - a.color.g) * f);
									bl = Math.round(a.color.b + (b.color.b - a.color.b) * f);
									stopA = a.color.a + (b.color.a - a.color.a) * f;
									break;
								}
							}
						}
						const srcA = clampUnit(stopA * ga);
						if (srcA <= 0) continue;
						const dp = u32[di];
						const da = dp >>> 24;
						if (srcA >= 1 || da === 0) {
							u32[di] =
								((clampByte(srcA * 255) << 24) |
									((bl & 255) << 16) |
									((g & 255) << 8) |
									(r & 255)) >>>
								0;
						} else if (da === 255) {
							const invA = 1 - srcA;
							const outR = clampByte(r * srcA + (dp & 255) * invA);
							const outG = clampByte(g * srcA + ((dp >>> 8) & 255) * invA);
							const outB = clampByte(bl * srcA + ((dp >>> 16) & 255) * invA);
							u32[di] = (0xff000000 | (outB << 16) | (outG << 8) | outR) >>> 0;
						} else {
							const dstA = da / 255;
							const dstW = dstA * (1 - srcA);
							const outA = srcA + dstW;
							const invOutA = 1 / outA;
							const outR = clampByte((r * srcA + (dp & 255) * dstW) * invOutA);
							const outG = clampByte(
								(g * srcA + ((dp >>> 8) & 255) * dstW) * invOutA,
							);
							const outB = clampByte(
								(bl * srcA + ((dp >>> 16) & 255) * dstW) * invOutA,
							);
							u32[di] =
								((clampByte(outA * 255) << 24) |
									(outB << 16) |
									(outG << 8) |
									outR) >>>
								0;
						}
					}
				}
				return;
			}
		}
		if (
			this._state.globalCompositeOperation === 'source-over' &&
			this._state.globalAlpha > 0 &&
			this._state.globalAlpha <= 1 &&
			isIdentity2D(m) &&
			IS_LITTLE_ENDIAN &&
			this._state.fillStyle instanceof VirtualCanvasPattern &&
			!this._state.fillStyle._isIdentityTransform() &&
			this._state.fillStyle.source !== this.canvas
		) {
			if (
				this._fillRectPatternTransformedSourceOver(
					this._state.fillStyle,
					x,
					y,
					w,
					h,
					this._state.globalAlpha,
					this._state.clipMask,
				)
			) {
				return;
			}
		}
		if (
			this._state.globalCompositeOperation === 'source-over' &&
			this._state.globalAlpha > 0 &&
			this._state.globalAlpha <= 1 &&
			isIdentity2D(m) &&
			IS_LITTLE_ENDIAN &&
			this._state.fillStyle instanceof VirtualCanvasPattern &&
			this._state.fillStyle._isIdentityTransform() &&
			this._state.fillStyle.source !== this.canvas
		) {
			const clipMask = this._state.clipMask;
			const clipRect = this._state.clipRect;
			const pat = this._state.fillStyle;
			const src = pat.source;
			const sw = src.width;
			const sh = src.height;
			const cw = this.canvas.width;
			const ch = this.canvas.height;
			const dstBuf = this.canvas.getPixelBuffer();
			const srcBuf = src.getPixelBuffer();
			if (
				sw > 0 &&
				sh > 0 &&
				cw > 0 &&
				ch > 0 &&
				srcBuf !== dstBuf &&
				(srcBuf.byteOffset & 3) === 0 &&
				(srcBuf.byteLength & 3) === 0 &&
				(dstBuf.byteOffset & 3) === 0 &&
				(dstBuf.byteLength & 3) === 0
			) {
				const left = w < 0 ? x + w : x;
				const right = w < 0 ? x : x + w;
				const top = h < 0 ? y + h : y;
				const bottom = h < 0 ? y : y + h;
				const rep = pat.repetition;
				const repeatX = rep === 'repeat' || rep === 'repeat-x';
				const repeatY = rep === 'repeat' || rep === 'repeat-y';
				let xStart = Math.max(0, Math.ceil(left - 0.5));
				let xEndRaw = Math.min(cw - 1, Math.floor(right - 0.5));
				let yStart = Math.max(0, Math.ceil(top - 0.5));
				let yEndRaw = Math.min(ch - 1, Math.ceil(bottom - 0.5) - 1);
				if (clipRect) {
					if (clipRect[0] > xStart) xStart = clipRect[0];
					if (clipRect[1] > yStart) yStart = clipRect[1];
					if (clipRect[2] < xEndRaw) xEndRaw = clipRect[2];
					if (clipRect[3] < yEndRaw) yEndRaw = clipRect[3];
				}
				const xEnd = repeatX ? xEndRaw : Math.min(xEndRaw, sw - 1);
				const yEnd = repeatY ? yEndRaw : Math.min(yEndRaw, sh - 1);
				if (xStart > xEnd || yStart > yEnd) return;
				const srcU32 = new Uint32Array(
					srcBuf.buffer,
					srcBuf.byteOffset,
					srcBuf.byteLength >>> 2,
				);
				const dstU32 = new Uint32Array(
					dstBuf.buffer,
					dstBuf.byteOffset,
					dstBuf.byteLength >>> 2,
				);
				const ga = this._state.globalAlpha;
				const fullAlpha = ga === 1;
				const sxStart = repeatX ? ((xStart % sw) + sw) % sw : xStart;
				if (fullAlpha && !clipMask && repeatX && repeatY) {
					if (
						this._fillRectPatRepeatOpaque(
							srcU32,
							dstU32,
							sw,
							sh,
							cw,
							xStart,
							xEnd,
							yStart,
							yEnd,
							sxStart,
						)
					) {
						return;
					}
				}
				for (let py = yStart; py <= yEnd; py++) {
					const sy = repeatY ? ((py % sh) + sh) % sh : py;
					const srcRow = sy * sw;
					const dstRow = py * cw;
					let sx = sxStart;
					if (fullAlpha) {
						for (let px = xStart; px <= xEnd; px++) {
							if (clipMask && clipMask[dstRow + px] === 0) {
								sx++;
								if (sx === sw) sx = 0;
								continue;
							}
							const sp = srcU32[srcRow + sx];
							const sa = sp >>> 24;
							if (sa === 255) {
								dstU32[dstRow + px] = sp;
							} else if (sa !== 0) {
								const di = dstRow + px;
								const dp = dstU32[di];
								const da = dp >>> 24;
								if (da === 0) {
									dstU32[di] = sp;
								} else {
									const srcA = sa / 255;
									const dstA = da / 255;
									const invSrcA = 1 - srcA;
									const outA = srcA + dstA * invSrcA;
									const invOutA = 1 / outA;
									const dstW = dstA * invSrcA;
									const r = clampByte(
										((sp & 255) * srcA + (dp & 255) * dstW) * invOutA,
									);
									const g = clampByte(
										(((sp >>> 8) & 255) * srcA + ((dp >>> 8) & 255) * dstW) *
											invOutA,
									);
									const b = clampByte(
										(((sp >>> 16) & 255) * srcA + ((dp >>> 16) & 255) * dstW) *
											invOutA,
									);
									dstU32[di] =
										((clampByte(outA * 255) << 24) |
											(b << 16) |
											(g << 8) |
											r) >>>
										0;
								}
							}
							sx++;
							if (sx === sw) sx = 0;
						}
					} else {
						for (let px = xStart; px <= xEnd; px++) {
							if (clipMask && clipMask[dstRow + px] === 0) {
								sx++;
								if (sx === sw) sx = 0;
								continue;
							}
							const sp = srcU32[srcRow + sx];
							const sa = sp >>> 24;
							if (sa !== 0) {
								const srcA = (sa / 255) * ga;
								const di = dstRow + px;
								const dp = dstU32[di];
								const da = dp >>> 24;
								if (da === 0) {
									dstU32[di] =
										((clampByte(srcA * 255) << 24) | (sp & 0x00ffffff)) >>> 0;
								} else if (da === 255) {
									const invSrcA = 1 - srcA;
									const r = clampByte((sp & 255) * srcA + (dp & 255) * invSrcA);
									const g = clampByte(
										((sp >>> 8) & 255) * srcA + ((dp >>> 8) & 255) * invSrcA,
									);
									const b = clampByte(
										((sp >>> 16) & 255) * srcA + ((dp >>> 16) & 255) * invSrcA,
									);
									dstU32[di] = (0xff000000 | (b << 16) | (g << 8) | r) >>> 0;
								} else {
									const dstA = da / 255;
									const invSrcA = 1 - srcA;
									const dstW = dstA * invSrcA;
									const outA = srcA + dstW;
									const invOutA = 1 / outA;
									const r = clampByte(
										((sp & 255) * srcA + (dp & 255) * dstW) * invOutA,
									);
									const g = clampByte(
										(((sp >>> 8) & 255) * srcA + ((dp >>> 8) & 255) * dstW) *
											invOutA,
									);
									const b = clampByte(
										(((sp >>> 16) & 255) * srcA + ((dp >>> 16) & 255) * dstW) *
											invOutA,
									);
									dstU32[di] =
										((clampByte(outA * 255) << 24) |
											(b << 16) |
											(g << 8) |
											r) >>>
										0;
								}
							}
							sx++;
							if (sx === sw) sx = 0;
						}
					}
				}
				return;
			}
		}
		if (
			this._state.globalCompositeOperation !== 'source-over' &&
			this._state.globalAlpha > 0 &&
			this._state.globalAlpha <= 1 &&
			isIdentity2D(m) &&
			IS_LITTLE_ENDIAN &&
			(this._state.fillStyle instanceof VirtualCanvasGradient ||
				(this._state.fillStyle instanceof VirtualCanvasPattern &&
					this._state.fillStyle.source !== this.canvas))
		) {
			if (this._fillRectGradPatOp(x, y, w, h)) return;
		}
		const p = new VirtualPath2D();
		p.rect(x, y, w, h);
		this.fill(p);
	}

	strokeRect(x: number, y: number, w: number, h: number): void {
		if (
			(w === 0 && h === 0) ||
			!Number.isFinite(x) ||
			!Number.isFinite(y) ||
			!Number.isFinite(w) ||
			!Number.isFinite(h)
		) {
			return;
		}
		const st = this._state;
		const m = st.matrix;
		const op = st.globalCompositeOperation;
		const isSourceOver = op === 'source-over';
		const isMul = op === 'multiply';
		const isScreen = op === 'screen';
		if (
			w !== 0 &&
			h !== 0 &&
			m[0] === 1 &&
			m[1] === 0 &&
			m[2] === 0 &&
			m[3] === 1 &&
			!st.clipMask &&
			!st.clipRect &&
			st.lineDash.length === 0 &&
			st.lineCap !== 'round' &&
			(isSourceOver || isMul || isScreen) &&
			typeof st.strokeStyle === 'string' &&
			IS_LITTLE_ENDIAN
		) {
			const cw = this.canvas.width;
			const ch = this.canvas.height;
			const buf = this.canvas.getPixelBuffer();
			if (
				cw > 0 &&
				ch > 0 &&
				(buf.byteOffset & 3) === 0 &&
				(buf.byteLength & 3) === 0
			) {
				const sc = st.strokeColor;
				const srcA = clampUnit(sc.a * st.globalAlpha);
				if (srcA === 0) return;
				const u32 = new Uint32Array(
					buf.buffer,
					buf.byteOffset,
					buf.byteLength >>> 2,
				);
				const opaque = srcA >= 1;
				const sr = sc.r;
				const sg = sc.g;
				const sb = sc.b;
				const packed =
					((clampByte(srcA * 255) << 24) |
						((clampByte(sb) & 255) << 16) |
						((clampByte(sg) & 255) << 8) |
						(clampByte(sr) & 255)) >>>
					0;
				const invSrcA = 1 - srcA;
				const srA = sr * srcA;
				const sgA = sg * srcA;
				const sbA = sb * srcA;
				const tx = m[4];
				const ty = m[5];
				const left = (w < 0 ? x + w : x) + tx;
				const right = (w < 0 ? x : x + w) + tx;
				const top = (h < 0 ? y + h : y) + ty;
				const bottom = (h < 0 ? y : y + h) + ty;
				const halfW = st.lineWidth * 0.5;
				const capExt = st.lineCap === 'square' ? halfW : 0;
				const inv255 = 1 / 255;
				const fillStrip = (
					sx0: number,
					sx1: number,
					sy0: number,
					sy1: number,
				): void => {
					const xs = Math.max(0, Math.ceil(sx0 - 0.5));
					const xe = Math.min(cw - 1, Math.floor(sx1 - 0.5));
					const ys = Math.max(0, Math.ceil(sy0 - 0.5));
					const ye = Math.min(ch - 1, Math.floor(sy1 - 0.5));
					if (xs > xe || ys > ye) return;
					if (isSourceOver) {
						if (opaque) {
							const endX = xe + 1;
							for (let py = ys; py <= ye; py++) {
								const row = py * cw;
								u32.fill(packed, row + xs, row + endX);
							}
						} else {
							let prevDp = 0;
							let prevOut = 0;
							let hasPrev = false;
							for (let py = ys; py <= ye; py++) {
								const row = py * cw;
								for (let px = xs; px <= xe; px++) {
									const pIdx = row + px;
									const dp = u32[pIdx];
									if (hasPrev && dp === prevDp) {
										u32[pIdx] = prevOut;
										continue;
									}
									const da = dp >>> 24;
									let out: number;
									if (da === 0) {
										out = packed;
									} else if (da === 255) {
										const r = clampByte(srA + (dp & 255) * invSrcA);
										const g = clampByte(sgA + ((dp >>> 8) & 255) * invSrcA);
										const b = clampByte(sbA + ((dp >>> 16) & 255) * invSrcA);
										out = (0xff000000 | (b << 16) | (g << 8) | r) >>> 0;
									} else {
										const dstFactor = da * inv255 * invSrcA;
										const outA = srcA + dstFactor;
										const invA = 1 / outA;
										const r = clampByte((srA + (dp & 255) * dstFactor) * invA);
										const g = clampByte(
											(sgA + ((dp >>> 8) & 255) * dstFactor) * invA,
										);
										const b = clampByte(
											(sbA + ((dp >>> 16) & 255) * dstFactor) * invA,
										);
										out =
											((clampByte(outA * 255) << 24) |
												(b << 16) |
												(g << 8) |
												r) >>>
											0;
									}
									prevDp = dp;
									prevOut = out;
									hasPrev = true;
									u32[pIdx] = out;
								}
							}
						}
					} else {
						let prevDp = 0;
						let prevOut = 0;
						let hasPrev = false;
						for (let py = ys; py <= ye; py++) {
							const row = py * cw;
							for (let px = xs; px <= xe; px++) {
								const pIdx = row + px;
								const dp = u32[pIdx];
								if (hasPrev && dp === prevDp) {
									u32[pIdx] = prevOut;
									continue;
								}
								let out: number;
								if (opaque && dp >>> 24 === 255) {
									const dr = dp & 255;
									const dg = (dp >>> 8) & 255;
									const db = (dp >>> 16) & 255;
									let r: number;
									let g: number;
									let b: number;
									if (isMul) {
										r = (sr * dr * inv255 + 0.5) | 0;
										g = (sg * dg * inv255 + 0.5) | 0;
										b = (sb * db * inv255 + 0.5) | 0;
									} else {
										r = (sr + dr - sr * dr * inv255 + 0.5) | 0;
										g = (sg + dg - sg * dg * inv255 + 0.5) | 0;
										b = (sb + db - sb * db * inv255 + 0.5) | 0;
									}
									out = (0xff000000 | (b << 16) | (g << 8) | r) >>> 0;
								} else {
									out = blendPackedOpU32(op, dp, sr, sg, sb, srcA);
								}
								prevDp = dp;
								prevOut = out;
								hasPrev = true;
								u32[pIdx] = out;
							}
						}
					}
				};
				if (isSourceOver) {
					const hX0 = left - capExt;
					const hX1 = right + capExt;
					fillStrip(hX0, hX1, top - halfW, top + halfW);
					fillStrip(hX0, hX1, bottom - halfW, bottom + halfW);
					const vY0 = top - capExt;
					const vY1 = bottom + capExt;
					fillStrip(left - halfW, left + halfW, vY0, vY1);
					fillStrip(right - halfW, right + halfW, vY0, vY1);
					return;
				}
				if (bottom - top > st.lineWidth && right - left > st.lineWidth) {
					const hX0 =
						left - capExt < left - halfW ? left - capExt : left - halfW;
					const hX1 =
						right + capExt > right + halfW ? right + capExt : right + halfW;
					const topYe = Math.floor(top + halfW - 0.5);
					const botYs = Math.ceil(bottom - halfW - 0.5);
					fillStrip(hX0, hX1, top - halfW, top + halfW);
					fillStrip(hX0, hX1, bottom - halfW, bottom + halfW);
					const vY0 = topYe + 1 + 0.5;
					const vY1 = botYs - 1 + 0.5;
					if (vY0 <= vY1) {
						fillStrip(left - halfW, left + halfW, vY0, vY1);
						fillStrip(right - halfW, right + halfW, vY0, vY1);
					}
					return;
				}
			}
		}
		const p = new VirtualPath2D();
		p.rect(x, y, w, h);
		this.stroke(p);
	}

	// -- Fill, Stroke, Clip, Hit-testing --

	private _resolveSubpaths(path?: VirtualPath2D): Subpath[] {
		if (!path) return this._path.getSubpaths();
		const srcSubpaths = path.getSubpaths();
		const m = this._state.matrix;
		if (isIdentity2D(m)) return srcSubpaths;
		const a = m[0];
		const b = m[1];
		const c = m[2];
		const d = m[3];
		const e = m[4];
		const f = m[5];
		const spCount = srcSubpaths.length;
		const out = new Array<Subpath>(spCount);
		for (let s = 0; s < spCount; s++) {
			const sp = srcSubpaths[s];
			const srcPts = sp.points;
			const ptCount = srcPts.length;
			const pts = new Array<Point2D>(ptCount);
			for (let i = 0; i < ptCount; i++) {
				const pt = srcPts[i];
				pts[i] = {
					x: pt.x * a + pt.y * c + e,
					y: pt.x * b + pt.y * d + f,
				};
			}
			out[s] = { points: pts, closed: sp.closed };
		}
		return out;
	}

	fill(
		pathOrRule?: VirtualPath2D | VirtualCanvasFillRule,
		maybeRule?: VirtualCanvasFillRule,
	): void {
		let path: VirtualPath2D | undefined;
		let rule: VirtualCanvasFillRule = 'nonzero';
		if (pathOrRule instanceof VirtualPath2D) {
			path = pathOrRule;
			if (maybeRule === 'evenodd') rule = 'evenodd';
		} else if (pathOrRule === 'evenodd') {
			rule = 'evenodd';
		}

		const subpaths = path ? path.getSubpaths() : this._path.getSubpaths();
		const transform =
			path && !isIdentity2D(this._state.matrix) ? this._state.matrix : null;
		const fillStyle = this._state.fillStyle;
		if (typeof fillStyle === 'string') {
			const c = this._state.fillColor;
			const alpha = c.a * this._state.globalAlpha;
			const compOp = this._state.globalCompositeOperation;
			if (compOp === 'source-over') {
				if (alpha <= 0) return;
				if (alpha >= 1) {
					this._rasterizeFillSolidSpan(
						subpaths,
						rule,
						c.r,
						c.g,
						c.b,
						transform,
					);
				} else {
					this._rasterizeFillSolidSpan(
						subpaths,
						rule,
						c.r,
						c.g,
						c.b,
						transform,
						clampByte(alpha * 255),
						alpha,
					);
				}
				return;
			}
			if (
				(compOp === 'copy' ||
					compOp === 'destination-out' ||
					compOp === 'destination-in' ||
					compOp === 'lighter' ||
					compOp === 'destination-over' ||
					compOp === 'source-in' ||
					compOp === 'source-out' ||
					compOp === 'source-atop' ||
					compOp === 'destination-atop' ||
					compOp === 'xor' ||
					compOp === 'multiply' ||
					compOp === 'screen' ||
					compOp === 'darken' ||
					compOp === 'lighten' ||
					compOp === 'overlay' ||
					compOp === 'color-dodge' ||
					compOp === 'color-burn' ||
					compOp === 'hard-light' ||
					compOp === 'soft-light' ||
					compOp === 'difference' ||
					compOp === 'exclusion' ||
					compOp === 'hue' ||
					compOp === 'saturation' ||
					compOp === 'color' ||
					compOp === 'luminosity') &&
				alpha >= 0 &&
				alpha <= 1 &&
				IS_LITTLE_ENDIAN
			) {
				const buf = this.canvas.getPixelBuffer();
				if ((buf.byteOffset & 3) === 0 && (buf.byteLength & 3) === 0) {
					this._rasterizeFillSolidSpan(
						subpaths,
						rule,
						c.r,
						c.g,
						c.b,
						transform,
						clampByte(alpha * 255),
						alpha,
						compOp,
					);
					return;
				}
			}
			this._rasterizeFillSubpaths(
				subpaths,
				rule,
				(idx) => {
					this._blendPixel(idx, c.r, c.g, c.b, alpha);
				},
				false,
				transform,
			);
			return;
		}
		if (
			this._state.globalCompositeOperation === 'source-over' &&
			this._state.globalAlpha > 0 &&
			this._state.globalAlpha <= 1 &&
			IS_LITTLE_ENDIAN &&
			fillStyle instanceof VirtualCanvasGradient
		) {
			const stops = fillStyle._getStops();
			const stopCount = stops.length;
			let allOpaque = stopCount > 0;
			for (let s = 0; s < stopCount; s++) {
				if (stops[s].color.a !== 1) {
					allOpaque = false;
					break;
				}
			}
			const buf = this.canvas.getPixelBuffer();
			if (
				(allOpaque || stopCount === 2) &&
				(buf.byteOffset & 3) === 0 &&
				(buf.byteLength & 3) === 0
			) {
				this._rasterizeFillSubpaths(
					subpaths,
					rule,
					() => {},
					false,
					transform,
					fillStyle,
					null,
					this._state.globalAlpha,
				);
				return;
			}
		}
		if (
			this._state.globalCompositeOperation === 'source-over' &&
			this._state.globalAlpha > 0 &&
			this._state.globalAlpha <= 1 &&
			IS_LITTLE_ENDIAN &&
			fillStyle instanceof VirtualCanvasPattern &&
			fillStyle.source !== this.canvas &&
			(fillStyle._isIdentityTransform() || fillStyle._inverseFields() !== null)
		) {
			const srcBuf = fillStyle.source.getPixelBuffer();
			const dstBuf = this.canvas.getPixelBuffer();
			if (
				fillStyle.source.width > 0 &&
				fillStyle.source.height > 0 &&
				srcBuf !== dstBuf &&
				(srcBuf.byteOffset & 3) === 0 &&
				(srcBuf.byteLength & 3) === 0 &&
				(dstBuf.byteOffset & 3) === 0 &&
				(dstBuf.byteLength & 3) === 0
			) {
				this._rasterizeFillSubpaths(
					subpaths,
					rule,
					() => {},
					false,
					transform,
					null,
					fillStyle,
					this._state.globalAlpha,
				);
				return;
			}
		}
		if (
			this._state.globalCompositeOperation !== 'source-over' &&
			this._state.globalAlpha > 0 &&
			this._state.globalAlpha <= 1 &&
			IS_LITTLE_ENDIAN &&
			(fillStyle instanceof VirtualCanvasGradient ||
				(fillStyle instanceof VirtualCanvasPattern &&
					fillStyle.source !== this.canvas &&
					(fillStyle._isIdentityTransform() ||
						fillStyle._inverseFields() !== null)))
		) {
			if (
				this._rasterizeFillGradPatOp(
					subpaths,
					rule,
					transform,
					fillStyle instanceof VirtualCanvasGradient ? fillStyle : null,
					fillStyle instanceof VirtualCanvasPattern ? fillStyle : null,
				)
			) {
				return;
			}
		}
		this._rasterizeFillSubpaths(
			subpaths,
			rule,
			(idx, px, py) => {
				const c = this._sampleStyle(fillStyle, this._state.fillColor, px, py);
				this._blendPixel(idx, c.r, c.g, c.b, c.a * this._state.globalAlpha);
			},
			false,
			transform,
		);
	}

	stroke(path?: VirtualPath2D): void {
		const subpaths = this._resolveSubpaths(path);
		const halfW = (this._state.lineWidth * this._averageScale()) / 2;
		if (halfW <= 0) return;
		const dash = this._state.lineDash;
		const dashOffset = this._state.lineDashOffset;

		for (const sp of subpaths) {
			const pts = sp.points;
			if (pts.length < 2) continue;
			const segs: Array<[Point2D, Point2D]> = [];
			for (let i = 0; i < pts.length - 1; i++) {
				segs.push([pts[i], pts[i + 1]]);
			}
			if (sp.closed) {
				segs.push([pts[pts.length - 1], pts[0]]);
			}
			const dashedSegs =
				dash.length > 0 ? this._applyLineDash(segs, dash, dashOffset) : segs;
			for (const [p0, p1] of dashedSegs) {
				this._rasterizeStrokeSegment(p0, p1, halfW);
			}
		}
	}

	private _ensureClipMask(): Uint8Array | null {
		const st = this._state;
		if (st.clipMask) return st.clipMask;
		const r = st.clipRect;
		if (!r) return null;
		const w = this.canvas.width;
		const h = this.canvas.height;
		const mask = new Uint8Array(w * h);
		const x0 = Math.max(0, r[0]);
		const y0 = Math.max(0, r[1]);
		const x1 = Math.min(w - 1, r[2]);
		const y1 = Math.min(h - 1, r[3]);
		for (let py = y0; py <= y1; py++) {
			mask.fill(1, py * w + x0, py * w + x1 + 1);
		}
		st.clipMask = mask;
		st.clipRect = null;
		return mask;
	}

	clip(
		pathOrRule?: VirtualPath2D | VirtualCanvasFillRule,
		maybeRule?: VirtualCanvasFillRule,
	): void {
		let path: VirtualPath2D | undefined;
		let rule: VirtualCanvasFillRule = 'nonzero';
		if (pathOrRule instanceof VirtualPath2D) {
			path = pathOrRule;
			if (maybeRule === 'evenodd') rule = 'evenodd';
		} else if (pathOrRule === 'evenodd') {
			rule = 'evenodd';
		}
		const w = this.canvas.width;
		const h = this.canvas.height;
		const subpaths = path ? path.getSubpaths() : this._path.getSubpaths();
		const transform =
			path && !isIdentity2D(this._state.matrix) ? this._state.matrix : null;
		if (!this._state.clipMask) {
			const rect = extractAxisAlignedClipRect(subpaths, transform, w, h);
			if (rect) {
				const prevRect = this._state.clipRect;
				if (prevRect) {
					const x0 = prevRect[0] > rect[0] ? prevRect[0] : rect[0];
					const y0 = prevRect[1] > rect[1] ? prevRect[1] : rect[1];
					const x1 = prevRect[2] < rect[2] ? prevRect[2] : rect[2];
					const y1 = prevRect[3] < rect[3] ? prevRect[3] : rect[3];
					this._state.clipRect =
						x0 > x1 || y0 > y1 ? [1, 1, 0, 0] : [x0, y0, x1, y1];
				} else {
					this._state.clipRect = rect;
				}
				return;
			}
		}
		const prev = this._ensureClipMask();
		const nextMask = new Uint8Array(w * h);
		this._rasterizeFillMaskSpan(nextMask, subpaths, rule, transform);
		if (prev) {
			const byteLen = nextMask.length;
			const wordLen = byteLen >>> 2;
			if (
				wordLen > 0 &&
				(nextMask.byteOffset & 3) === 0 &&
				(prev.byteOffset & 3) === 0
			) {
				const dstU32 = new Uint32Array(
					nextMask.buffer,
					nextMask.byteOffset,
					wordLen,
				);
				const prevU32 = new Uint32Array(prev.buffer, prev.byteOffset, wordLen);
				for (let i = 0; i < wordLen; i++) {
					dstU32[i] &= prevU32[i];
				}
				for (let i = wordLen << 2; i < byteLen; i++) {
					nextMask[i] &= prev[i];
				}
			} else {
				for (let i = 0; i < byteLen; i++) {
					nextMask[i] &= prev[i];
				}
			}
		}
		this._state.clipMask = nextMask;
		this._state.clipRect = null;
	}

	isPointInPath(
		xOrPath: number | VirtualPath2D,
		yOrX: number,
		ruleOrY?: VirtualCanvasFillRule | number,
		maybeRule?: VirtualCanvasFillRule,
	): boolean {
		let subpaths: Subpath[];
		let px: number;
		let py: number;
		let rule: VirtualCanvasFillRule = 'nonzero';

		if (xOrPath instanceof VirtualPath2D) {
			subpaths = this._resolveSubpaths(xOrPath);
			px = yOrX;
			py = typeof ruleOrY === 'number' ? ruleOrY : 0;
			if (maybeRule === 'evenodd') rule = 'evenodd';
		} else {
			subpaths = this._path.getSubpaths();
			px = xOrPath;
			py = yOrX;
			if (ruleOrY === 'evenodd') rule = 'evenodd';
		}

		if (!Number.isFinite(px) || !Number.isFinite(py)) {
			return false;
		}
		return pointInSubpaths(subpaths, px, py, rule);
	}

	isPointInStroke(
		xOrPath: number | VirtualPath2D,
		yOrX: number,
		maybeY?: number,
	): boolean {
		let subpaths: Subpath[];
		let px: number;
		let py: number;
		if (xOrPath instanceof VirtualPath2D) {
			subpaths = this._resolveSubpaths(xOrPath);
			px = yOrX;
			py = maybeY ?? 0;
		} else {
			subpaths = this._path.getSubpaths();
			px = xOrPath;
			py = yOrX;
		}
		if (!Number.isFinite(px) || !Number.isFinite(py)) {
			return false;
		}
		const halfW = (this._state.lineWidth * this._averageScale()) / 2;
		for (const sp of subpaths) {
			const pts = sp.points;
			if (pts.length < 2) continue;
			const count = sp.closed ? pts.length : pts.length - 1;
			for (let i = 0; i < count; i++) {
				const a = pts[i];
				const b = pts[(i + 1) % pts.length];
				if (pointToSegmentDistance(px, py, a.x, a.y, b.x, b.y) <= halfW) {
					return true;
				}
			}
		}
		return false;
	}

	// -- Text --

	measureText(text: string): VirtualTextMetrics {
		const fontSize = parseFontSize(this._state.font);
		const charAdvance = fontSize * 0.6;
		return new VirtualTextMetrics(String(text).length * charAdvance, fontSize);
	}

	fillText(text: string, x: number, y: number, maxWidth?: number): void {
		this._renderText(String(text), x, y, maxWidth, false);
	}

	strokeText(text: string, x: number, y: number, maxWidth?: number): void {
		this._renderText(String(text), x, y, maxWidth, true);
	}

	private _renderText(
		text: string,
		x: number,
		y: number,
		maxWidth: number | undefined,
		strokeOnly: boolean,
	): void {
		if (
			!text ||
			!Number.isFinite(x) ||
			!Number.isFinite(y) ||
			(maxWidth !== undefined && (!Number.isFinite(maxWidth) || maxWidth <= 0))
		) {
			return;
		}
		const fontSize = parseFontSize(this._state.font);
		const rawWidth = text.length * fontSize * 0.6;
		const scaleX =
			maxWidth !== undefined && maxWidth > 0 && rawWidth > maxWidth
				? maxWidth / rawWidth
				: 1;
		const totalWidth = rawWidth * scaleX;

		let offsetX = 0;
		if (this._state.textAlign === 'center') {
			offsetX = -totalWidth / 2;
		} else if (
			this._state.textAlign === 'right' ||
			this._state.textAlign === 'end'
		) {
			offsetX = -totalWidth;
		}

		let offsetY = -fontSize * 0.8;
		if (
			this._state.textBaseline === 'top' ||
			this._state.textBaseline === 'hanging'
		) {
			offsetY = 0;
		} else if (this._state.textBaseline === 'middle') {
			offsetY = -fontSize * 0.5;
		} else if (
			this._state.textBaseline === 'bottom' ||
			this._state.textBaseline === 'ideographic'
		) {
			offsetY = -fontSize;
		}

		const cellW = (fontSize * 0.6 * scaleX) / 6;
		const cellH = fontSize / 7;
		const style = strokeOnly ? this._state.strokeStyle : this._state.fillStyle;
		const fallbackColor = strokeOnly
			? this._state.strokeColor
			: this._state.fillColor;

		const w = this.canvas.width;
		const h = this.canvas.height;
		let clipMask = this._state.clipMask;
		const clipRect = this._state.clipRect;
		const m = this._state.matrix;

		if (
			typeof style === 'string' &&
			this._state.globalCompositeOperation === 'source-over' &&
			m[1] === 0 &&
			m[2] === 0 &&
			IS_LITTLE_ENDIAN &&
			w > 0 &&
			h > 0
		) {
			const effAlpha = clampUnit(fallbackColor.a * this._state.globalAlpha);
			if (effAlpha === 0) return;
			const buf = this.canvas.getPixelBuffer();
			if ((buf.byteOffset & 3) === 0 && (buf.byteLength & 3) === 0) {
				const u32 = new Uint32Array(
					buf.buffer,
					buf.byteOffset,
					buf.byteLength >>> 2,
				);
				const sr = fallbackColor.r;
				const sg = fallbackColor.g;
				const sb = fallbackColor.b;
				const opaque = effAlpha >= 1;
				const packed =
					((clampByte(effAlpha * 255) << 24) |
						((clampByte(sb) & 255) << 16) |
						((clampByte(sg) & 255) << 8) |
						(clampByte(sr) & 255)) >>>
					0;
				const invSrcA = 1 - effAlpha;
				const srA = sr * effAlpha;
				const sgA = sg * effAlpha;
				const sbA = sb * effAlpha;
				const sxM = m[0];
				const syM = m[3];
				const tx = m[4];
				const ty = m[5];
				const gy0 = y + offsetY;
				let anyRowVisible = false;
				for (let row = 0; row < 7; row++) {
					const ly = gy0 + row * cellH;
					const p0y = ly * syM + ty;
					const p1y = (ly + cellH) * syM + ty;
					let minPy = Math.max(0, Math.floor(p0y < p1y ? p0y : p1y));
					let maxPy = Math.min(h - 1, Math.floor(p0y > p1y ? p0y : p1y));
					if (clipRect) {
						if (clipRect[1] > minPy) minPy = clipRect[1];
						if (clipRect[3] < maxPy) maxPy = clipRect[3];
					}
					TEXT_ROW_MIN_Y[row] = minPy;
					TEXT_ROW_MAX_Y[row] = maxPy;
					if (minPy <= maxPy) anyRowVisible = true;
				}
				if (!anyRowVisible) return;
				const inv255 = 1 / 255;
				let prevDp = 0;
				let prevOut = 0;
				let hasPrev = false;
				for (let ci = 0; ci < text.length; ci++) {
					const code = text.charCodeAt(ci);
					const glyph =
						code < 128
							? GLYPH_BY_CODE[code]
							: (BITMAP_FONT_5X7[text[ci].toUpperCase()] ?? FALLBACK_GLYPH);
					const gx0 = x + offsetX + ci * fontSize * 0.6 * scaleX;
					for (let row = 0; row < 7; row++) {
						const bits = glyph[row];
						if (bits === 0) continue;
						const minPy = TEXT_ROW_MIN_Y[row];
						const maxPy = TEXT_ROW_MAX_Y[row];
						if (minPy > maxPy) continue;
						for (let col = 0; col < 5; col++) {
							if ((bits & (1 << (4 - col))) === 0) continue;
							if (strokeOnly) {
								const up = row > 0 && (glyph[row - 1] & (1 << (4 - col))) !== 0;
								const dn = row < 6 && (glyph[row + 1] & (1 << (4 - col))) !== 0;
								const lf = col > 0 && (bits & (1 << (5 - col))) !== 0;
								const rt = col < 4 && (bits & (1 << (3 - col))) !== 0;
								if (up && dn && lf && rt) continue;
							}
							const lx = gx0 + col * cellW;
							const p0x = lx * sxM + tx;
							const p1x = (lx + cellW) * sxM + tx;
							let minPx = Math.max(0, Math.floor(p0x < p1x ? p0x : p1x));
							let maxPx = Math.min(w - 1, Math.floor(p0x > p1x ? p0x : p1x));
							if (clipRect) {
								if (clipRect[0] > minPx) minPx = clipRect[0];
								if (clipRect[2] < maxPx) maxPx = clipRect[2];
							}
							if (minPx > maxPx) continue;
							const endPx = maxPx + 1;
							if (opaque) {
								if (clipMask) {
									for (let py = minPy; py <= maxPy; py++) {
										const rowBase = py * w;
										for (let px = minPx; px <= maxPx; px++) {
											const pIdx = rowBase + px;
											if (clipMask[pIdx] !== 0) u32[pIdx] = packed;
										}
									}
								} else if (endPx - minPx >= 8) {
									for (let py = minPy; py <= maxPy; py++) {
										const rowBase = py * w;
										u32.fill(packed, rowBase + minPx, rowBase + endPx);
									}
								} else {
									for (let py = minPy; py <= maxPy; py++) {
										const rowBase = py * w;
										for (let px = minPx; px <= maxPx; px++) {
											u32[rowBase + px] = packed;
										}
									}
								}
							} else {
								for (let py = minPy; py <= maxPy; py++) {
									const rowBase = py * w;
									for (let px = minPx; px <= maxPx; px++) {
										const pIdx = rowBase + px;
										if (clipMask && clipMask[pIdx] === 0) continue;
										const dp = u32[pIdx];
										if (hasPrev && dp === prevDp) {
											u32[pIdx] = prevOut;
											continue;
										}
										const da = dp >>> 24;
										let out: number;
										if (da === 0) {
											out = packed;
										} else if (da === 255) {
											const r = clampByte(srA + (dp & 255) * invSrcA);
											const g = clampByte(sgA + ((dp >>> 8) & 255) * invSrcA);
											const b = clampByte(sbA + ((dp >>> 16) & 255) * invSrcA);
											out = (0xff000000 | (b << 16) | (g << 8) | r) >>> 0;
										} else {
											const dstA = da * inv255;
											const dstFactor = dstA * invSrcA;
											const outA = effAlpha + dstFactor;
											const invA = 1 / outA;
											const r = clampByte(
												(srA + (dp & 255) * dstFactor) * invA,
											);
											const g = clampByte(
												(sgA + ((dp >>> 8) & 255) * dstFactor) * invA,
											);
											const b = clampByte(
												(sbA + ((dp >>> 16) & 255) * dstFactor) * invA,
											);
											out =
												((clampByte(outA * 255) << 24) |
													(b << 16) |
													(g << 8) |
													r) >>>
												0;
										}
										prevDp = dp;
										prevOut = out;
										hasPrev = true;
										u32[pIdx] = out;
									}
								}
							}
						}
					}
				}
				return;
			}
		}

		if (
			typeof style === 'string' &&
			this._state.globalCompositeOperation !== 'source-over' &&
			m[1] === 0 &&
			m[2] === 0 &&
			IS_LITTLE_ENDIAN &&
			w > 0 &&
			h > 0
		) {
			const effAlpha = clampUnit(fallbackColor.a * this._state.globalAlpha);
			const textOp = this._state.globalCompositeOperation;
			const opCode =
				effAlpha === 1
					? textOp === 'multiply'
						? 0
						: textOp === 'screen'
							? 1
							: textOp === 'overlay'
								? 2
								: textOp === 'darken'
									? 3
									: textOp === 'lighten'
										? 4
										: textOp === 'difference'
											? 5
											: textOp === 'exclusion'
												? 6
												: -1
					: -1;
			const inv255 = 1 / 255;
			const buf = this.canvas.getPixelBuffer();
			if ((buf.byteOffset & 3) === 0 && (buf.byteLength & 3) === 0) {
				const u32 = new Uint32Array(
					buf.buffer,
					buf.byteOffset,
					buf.byteLength >>> 2,
				);
				const sr = fallbackColor.r;
				const sg = fallbackColor.g;
				const sb = fallbackColor.b;
				const sxM = m[0];
				const syM = m[3];
				const tx = m[4];
				const ty = m[5];
				const gy0 = y + offsetY;
				let anyRowVisible = false;
				for (let row = 0; row < 7; row++) {
					const ly = gy0 + row * cellH;
					const p0y = ly * syM + ty;
					const p1y = (ly + cellH) * syM + ty;
					let minPy = Math.max(0, Math.floor(p0y < p1y ? p0y : p1y));
					let maxPy = Math.min(h - 1, Math.floor(p0y > p1y ? p0y : p1y));
					if (clipRect) {
						if (clipRect[1] > minPy) minPy = clipRect[1];
						if (clipRect[3] < maxPy) maxPy = clipRect[3];
					}
					TEXT_ROW_MIN_Y[row] = minPy;
					TEXT_ROW_MAX_Y[row] = maxPy;
					if (minPy <= maxPy) anyRowVisible = true;
				}
				if (!anyRowVisible) return;
				let prevDp = 0;
				let prevOut = 0;
				let hasPrev = false;
				for (let ci = 0; ci < text.length; ci++) {
					const code = text.charCodeAt(ci);
					const glyph =
						code < 128
							? GLYPH_BY_CODE[code]
							: (BITMAP_FONT_5X7[text[ci].toUpperCase()] ?? FALLBACK_GLYPH);
					const gx0 = x + offsetX + ci * fontSize * 0.6 * scaleX;
					for (let row = 0; row < 7; row++) {
						const bits = glyph[row];
						if (bits === 0) continue;
						const minPy = TEXT_ROW_MIN_Y[row];
						const maxPy = TEXT_ROW_MAX_Y[row];
						if (minPy > maxPy) continue;
						for (let col = 0; col < 5; col++) {
							if ((bits & (1 << (4 - col))) === 0) continue;
							if (strokeOnly) {
								const up = row > 0 && (glyph[row - 1] & (1 << (4 - col))) !== 0;
								const dn = row < 6 && (glyph[row + 1] & (1 << (4 - col))) !== 0;
								const lf = col > 0 && (bits & (1 << (5 - col))) !== 0;
								const rt = col < 4 && (bits & (1 << (3 - col))) !== 0;
								if (up && dn && lf && rt) continue;
							}
							const lx = gx0 + col * cellW;
							const p0x = lx * sxM + tx;
							const p1x = (lx + cellW) * sxM + tx;
							let minPx = Math.max(0, Math.floor(p0x < p1x ? p0x : p1x));
							let maxPx = Math.min(w - 1, Math.floor(p0x > p1x ? p0x : p1x));
							if (clipRect) {
								if (clipRect[0] > minPx) minPx = clipRect[0];
								if (clipRect[2] < maxPx) maxPx = clipRect[2];
							}
							if (minPx > maxPx) continue;
							for (let py = minPy; py <= maxPy; py++) {
								const rowBase = py * w;
								for (let px = minPx; px <= maxPx; px++) {
									const pIdx = rowBase + px;
									if (clipMask && clipMask[pIdx] === 0) continue;
									const dp = u32[pIdx];
									if (hasPrev && dp === prevDp) {
										u32[pIdx] = prevOut;
										continue;
									}
									let out: number;
									if (opCode >= 0 && dp >>> 24 === 255) {
										const dr = dp & 255;
										const dg = (dp >>> 8) & 255;
										const db = (dp >>> 16) & 255;
										let r: number;
										let g: number;
										let b: number;
										if (opCode === 0) {
											r = (sr * dr * inv255 + 0.5) | 0;
											g = (sg * dg * inv255 + 0.5) | 0;
											b = (sb * db * inv255 + 0.5) | 0;
										} else if (opCode === 1) {
											r = (255 - (255 - sr) * (255 - dr) * inv255 + 0.5) | 0;
											g = (255 - (255 - sg) * (255 - dg) * inv255 + 0.5) | 0;
											b = (255 - (255 - sb) * (255 - db) * inv255 + 0.5) | 0;
										} else if (opCode === 2) {
											r =
												((dr <= 127
													? 2 * sr * dr * inv255
													: 255 - 2 * (255 - sr) * (255 - dr) * inv255) +
													0.5) |
												0;
											g =
												((dg <= 127
													? 2 * sg * dg * inv255
													: 255 - 2 * (255 - sg) * (255 - dg) * inv255) +
													0.5) |
												0;
											b =
												((db <= 127
													? 2 * sb * db * inv255
													: 255 - 2 * (255 - sb) * (255 - db) * inv255) +
													0.5) |
												0;
										} else if (opCode === 3) {
											r = sr < dr ? sr : dr;
											g = sg < dg ? sg : dg;
											b = sb < db ? sb : db;
										} else if (opCode === 4) {
											r = sr > dr ? sr : dr;
											g = sg > dg ? sg : dg;
											b = sb > db ? sb : db;
										} else if (opCode === 5) {
											r = sr > dr ? sr - dr : dr - sr;
											g = sg > dg ? sg - dg : dg - sg;
											b = sb > db ? sb - db : db - sb;
										} else {
											r = (sr + dr - 2 * sr * dr * inv255 + 0.5) | 0;
											g = (sg + dg - 2 * sg * dg * inv255 + 0.5) | 0;
											b = (sb + db - 2 * sb * db * inv255 + 0.5) | 0;
										}
										out = (0xff000000 | (b << 16) | (g << 8) | r) >>> 0;
									} else {
										out = blendPackedOpU32(textOp, dp, sr, sg, sb, effAlpha);
									}
									prevDp = dp;
									prevOut = out;
									hasPrev = true;
									u32[pIdx] = out;
								}
							}
						}
					}
				}
				return;
			}
		}

		if (!clipMask && clipRect) clipMask = this._ensureClipMask();

		if (
			style instanceof VirtualCanvasGradient &&
			style.kind === 'linear' &&
			this._state.globalAlpha === 1 &&
			m[1] === 0 &&
			m[2] === 0 &&
			IS_LITTLE_ENDIAN
		) {
			const textOp = this._state.globalCompositeOperation;
			if (textOp === 'source-over') {
				if (
					this._renderTextGradSourceOver(
						style,
						text,
						x,
						offsetX,
						fontSize,
						scaleX,
						y + offsetY,
						cellW,
						cellH,
						w,
						h,
						m,
						clipMask,
						strokeOnly,
					)
				) {
					return;
				}
			} else {
				const opCode =
					textOp === 'multiply'
						? 0
						: textOp === 'screen'
							? 1
							: textOp === 'overlay'
								? 2
								: textOp === 'darken'
									? 3
									: textOp === 'lighten'
										? 4
										: textOp === 'difference'
											? 5
											: textOp === 'exclusion'
												? 6
												: -1;
				if (
					opCode >= 0 &&
					this._renderTextGradOp(
						style,
						textOp,
						opCode,
						text,
						x,
						offsetX,
						fontSize,
						scaleX,
						y + offsetY,
						cellW,
						cellH,
						w,
						h,
						m,
						clipMask,
						strokeOnly,
					)
				) {
					return;
				}
			}
		}

		if (
			style instanceof VirtualCanvasPattern &&
			style.source !== this.canvas &&
			this._state.globalAlpha === 1 &&
			m[1] === 0 &&
			m[2] === 0 &&
			IS_LITTLE_ENDIAN
		) {
			const patOp = this._state.globalCompositeOperation;
			if (patOp === 'source-over') {
				if (
					this._renderTextPatternSourceOver(
						style,
						text,
						x,
						offsetX,
						fontSize,
						scaleX,
						y + offsetY,
						cellW,
						cellH,
						w,
						h,
						m,
						clipMask,
						strokeOnly,
					)
				) {
					return;
				}
			} else if (
				this._renderTextPatternOp(
					style,
					patOp,
					text,
					x,
					offsetX,
					fontSize,
					scaleX,
					y + offsetY,
					cellW,
					cellH,
					w,
					h,
					m,
					clipMask,
					strokeOnly,
				)
			) {
				return;
			}
		}

		for (let ci = 0; ci < text.length; ci++) {
			const code = text.charCodeAt(ci);
			const glyph =
				code < 128
					? GLYPH_BY_CODE[code]
					: (BITMAP_FONT_5X7[text[ci].toUpperCase()] ?? FALLBACK_GLYPH);
			const gx0 = x + offsetX + ci * fontSize * 0.6 * scaleX;
			const gy0 = y + offsetY;

			for (let row = 0; row < 7; row++) {
				const bits = glyph[row];
				for (let col = 0; col < 5; col++) {
					if ((bits & (1 << (4 - col))) === 0) continue;
					if (strokeOnly) {
						const up = row > 0 && (glyph[row - 1] & (1 << (4 - col))) !== 0;
						const dn = row < 6 && (glyph[row + 1] & (1 << (4 - col))) !== 0;
						const lf = col > 0 && (bits & (1 << (5 - col))) !== 0;
						const rt = col < 4 && (bits & (1 << (3 - col))) !== 0;
						if (up && dn && lf && rt) continue;
					}
					const lx = gx0 + col * cellW;
					const ly = gy0 + row * cellH;
					const p0 = this._transformPoint(lx, ly);
					const p1 = this._transformPoint(lx + cellW, ly + cellH);
					const minPx = Math.max(0, Math.floor(Math.min(p0.x, p1.x)));
					const maxPx = Math.min(w - 1, Math.floor(Math.max(p0.x, p1.x)));
					const minPy = Math.max(0, Math.floor(Math.min(p0.y, p1.y)));
					const maxPy = Math.min(h - 1, Math.floor(Math.max(p0.y, p1.y)));
					for (let py = minPy; py <= maxPy; py++) {
						for (let px = minPx; px <= maxPx; px++) {
							const pIdx = py * w + px;
							if (clipMask && clipMask[pIdx] === 0) continue;
							const c = this._sampleStyle(style, fallbackColor, px, py);
							this._blendPixel(
								pIdx * 4,
								c.r,
								c.g,
								c.b,
								c.a * this._state.globalAlpha,
							);
						}
					}
				}
			}
		}
	}

	private _renderTextGradOp(
		grad: VirtualCanvasGradient,
		op: string,
		opCode: number,
		text: string,
		x: number,
		offsetX: number,
		fontSize: number,
		scaleX: number,
		baseY: number,
		cellW: number,
		cellH: number,
		w: number,
		h: number,
		m: Float64Array,
		clipMask: Uint8Array | null,
		strokeOnly: boolean,
	): boolean {
		const stops = grad._getStops();
		const stopCount = stops.length;
		if (stopCount < 2) return false;
		for (let s = 0; s < stopCount; s++) {
			if (stops[s].color.a !== 1) return false;
		}
		const buf = this.canvas.getPixelBuffer();
		if ((buf.byteOffset & 3) !== 0 || (buf.byteLength & 3) !== 0) return false;
		const first = stops[0];
		const last = stops[stopCount - 1];
		const firstPacked =
			(0xff000000 |
				((first.color.b & 255) << 16) |
				((first.color.g & 255) << 8) |
				(first.color.r & 255)) >>>
			0;
		const lastPacked =
			(0xff000000 |
				((last.color.b & 255) << 16) |
				((last.color.g & 255) << 8) |
				(last.color.r & 255)) >>>
			0;
		const lut = grad._getMultiLutOpaque(firstPacked, lastPacked);
		const [gx0, gy0, gx1, gy1] = grad.params;
		const gdx = gx1 - gx0;
		const gdy = gy1 - gy0;
		const lenSq = gdx * gdx + gdy * gdy;
		const linScale = lenSq > 0 ? 255 / lenSq : 0;
		const dtX = gdx * linScale;
		const u32 = new Uint32Array(
			buf.buffer,
			buf.byteOffset,
			buf.byteLength >>> 2,
		);
		const sxM = m[0];
		const syM = m[3];
		const tx = m[4];
		const ty = m[5];
		const inv255 = 1 / 255;
		for (let ci = 0; ci < text.length; ci++) {
			const code = text.charCodeAt(ci);
			const glyph =
				code < 128
					? GLYPH_BY_CODE[code]
					: (BITMAP_FONT_5X7[text[ci].toUpperCase()] ?? FALLBACK_GLYPH);
			const charX = x + offsetX + ci * fontSize * 0.6 * scaleX;
			for (let row = 0; row < 7; row++) {
				const bits = glyph[row];
				if (bits === 0) continue;
				const ly = baseY + row * cellH;
				const p0y = ly * syM + ty;
				const p1y = (ly + cellH) * syM + ty;
				const minPy = Math.max(0, Math.floor(p0y < p1y ? p0y : p1y));
				const maxPy = Math.min(h - 1, Math.floor(p0y > p1y ? p0y : p1y));
				if (minPy > maxPy) continue;
				for (let col = 0; col < 5; col++) {
					if ((bits & (1 << (4 - col))) === 0) continue;
					if (strokeOnly) {
						const up = row > 0 && (glyph[row - 1] & (1 << (4 - col))) !== 0;
						const dn = row < 6 && (glyph[row + 1] & (1 << (4 - col))) !== 0;
						const lf = col > 0 && (bits & (1 << (5 - col))) !== 0;
						const rt = col < 4 && (bits & (1 << (3 - col))) !== 0;
						if (up && dn && lf && rt) continue;
					}
					const lx = charX + col * cellW;
					const p0x = lx * sxM + tx;
					const p1x = (lx + cellW) * sxM + tx;
					const minPx = Math.max(0, Math.floor(p0x < p1x ? p0x : p1x));
					const maxPx = Math.min(w - 1, Math.floor(p0x > p1x ? p0x : p1x));
					if (minPx > maxPx) continue;
					const baseTiX = (minPx + 0.5 - gx0) * gdx;
					for (let py = minPy; py <= maxPy; py++) {
						const rowBase = py * w;
						let ti = (baseTiX + (py + 0.5 - gy0) * gdy) * linScale;
						for (let px = minPx; px <= maxPx; px++, ti += dtX) {
							const pIdx = rowBase + px;
							if (clipMask && clipMask[pIdx] === 0) continue;
							const sp = lut[ti <= 0 ? 0 : ti >= 255 ? 255 : (ti + 0.5) | 0];
							const dp = u32[pIdx];
							if (dp >>> 24 === 255) {
								const sr = sp & 255;
								const sg = (sp >>> 8) & 255;
								const sb = (sp >>> 16) & 255;
								const dr = dp & 255;
								const dg = (dp >>> 8) & 255;
								const db = (dp >>> 16) & 255;
								let r: number;
								let g: number;
								let b: number;
								if (opCode === 0) {
									r = (sr * dr * inv255 + 0.5) | 0;
									g = (sg * dg * inv255 + 0.5) | 0;
									b = (sb * db * inv255 + 0.5) | 0;
								} else if (opCode === 1) {
									r = (255 - (255 - sr) * (255 - dr) * inv255 + 0.5) | 0;
									g = (255 - (255 - sg) * (255 - dg) * inv255 + 0.5) | 0;
									b = (255 - (255 - sb) * (255 - db) * inv255 + 0.5) | 0;
								} else if (opCode === 2) {
									r =
										((dr <= 127
											? 2 * sr * dr * inv255
											: 255 - 2 * (255 - sr) * (255 - dr) * inv255) +
											0.5) |
										0;
									g =
										((dg <= 127
											? 2 * sg * dg * inv255
											: 255 - 2 * (255 - sg) * (255 - dg) * inv255) +
											0.5) |
										0;
									b =
										((db <= 127
											? 2 * sb * db * inv255
											: 255 - 2 * (255 - sb) * (255 - db) * inv255) +
											0.5) |
										0;
								} else if (opCode === 3) {
									r = sr < dr ? sr : dr;
									g = sg < dg ? sg : dg;
									b = sb < db ? sb : db;
								} else if (opCode === 4) {
									r = sr > dr ? sr : dr;
									g = sg > dg ? sg : dg;
									b = sb > db ? sb : db;
								} else if (opCode === 5) {
									r = sr > dr ? sr - dr : dr - sr;
									g = sg > dg ? sg - dg : dg - sg;
									b = sb > db ? sb - db : db - sb;
								} else {
									r = (sr + dr - 2 * sr * dr * inv255 + 0.5) | 0;
									g = (sg + dg - 2 * sg * dg * inv255 + 0.5) | 0;
									b = (sb + db - 2 * sb * db * inv255 + 0.5) | 0;
								}
								u32[pIdx] = (0xff000000 | (b << 16) | (g << 8) | r) >>> 0;
							} else {
								u32[pIdx] = blendPackedOpU32(
									op,
									dp,
									sp & 255,
									(sp >>> 8) & 255,
									(sp >>> 16) & 255,
									1,
								);
							}
						}
					}
				}
			}
		}
		return true;
	}

	private _renderTextGradSourceOver(
		grad: VirtualCanvasGradient,
		text: string,
		x: number,
		offsetX: number,
		fontSize: number,
		scaleX: number,
		baseY: number,
		cellW: number,
		cellH: number,
		w: number,
		h: number,
		m: Float64Array,
		clipMask: Uint8Array | null,
		strokeOnly: boolean,
	): boolean {
		const stops = grad._getStops();
		const stopCount = stops.length;
		if (stopCount < 2) return false;
		for (let s = 0; s < stopCount; s++) {
			if (stops[s].color.a !== 1) return false;
		}
		const buf = this.canvas.getPixelBuffer();
		if ((buf.byteOffset & 3) !== 0 || (buf.byteLength & 3) !== 0) return false;
		const first = stops[0];
		const last = stops[stopCount - 1];
		const firstPacked =
			(0xff000000 |
				((first.color.b & 255) << 16) |
				((first.color.g & 255) << 8) |
				(first.color.r & 255)) >>>
			0;
		const lastPacked =
			(0xff000000 |
				((last.color.b & 255) << 16) |
				((last.color.g & 255) << 8) |
				(last.color.r & 255)) >>>
			0;
		const lut = grad._getMultiLutOpaque(firstPacked, lastPacked);
		const [gx0, gy0, gx1, gy1] = grad.params;
		const gdx = gx1 - gx0;
		const gdy = gy1 - gy0;
		const lenSq = gdx * gdx + gdy * gdy;
		const linScale = lenSq > 0 ? 255 / lenSq : 0;
		const dtX = gdx * linScale;
		const u32 = new Uint32Array(
			buf.buffer,
			buf.byteOffset,
			buf.byteLength >>> 2,
		);
		const sxM = m[0];
		const syM = m[3];
		const tx = m[4];
		const ty = m[5];
		for (let ci = 0; ci < text.length; ci++) {
			const code = text.charCodeAt(ci);
			const glyph =
				code < 128
					? GLYPH_BY_CODE[code]
					: (BITMAP_FONT_5X7[text[ci].toUpperCase()] ?? FALLBACK_GLYPH);
			const charX = x + offsetX + ci * fontSize * 0.6 * scaleX;
			for (let row = 0; row < 7; row++) {
				const bits = glyph[row];
				if (bits === 0) continue;
				const ly = baseY + row * cellH;
				const p0y = ly * syM + ty;
				const p1y = (ly + cellH) * syM + ty;
				const minPy = Math.max(0, Math.floor(p0y < p1y ? p0y : p1y));
				const maxPy = Math.min(h - 1, Math.floor(p0y > p1y ? p0y : p1y));
				if (minPy > maxPy) continue;
				for (let col = 0; col < 5; col++) {
					if ((bits & (1 << (4 - col))) === 0) continue;
					if (strokeOnly) {
						const up = row > 0 && (glyph[row - 1] & (1 << (4 - col))) !== 0;
						const dn = row < 6 && (glyph[row + 1] & (1 << (4 - col))) !== 0;
						const lf = col > 0 && (bits & (1 << (5 - col))) !== 0;
						const rt = col < 4 && (bits & (1 << (3 - col))) !== 0;
						if (up && dn && lf && rt) continue;
					}
					const lx = charX + col * cellW;
					const p0x = lx * sxM + tx;
					const p1x = (lx + cellW) * sxM + tx;
					const minPx = Math.max(0, Math.floor(p0x < p1x ? p0x : p1x));
					const maxPx = Math.min(w - 1, Math.floor(p0x > p1x ? p0x : p1x));
					if (minPx > maxPx) continue;
					const startX = minPx + 0.5 - gx0;
					for (let py = minPy; py <= maxPy; py++) {
						const rowOff = py * w;
						if (lenSq <= 0) {
							if (!clipMask) {
								u32.fill(firstPacked, rowOff + minPx, rowOff + maxPx + 1);
							} else {
								for (let px = minPx; px <= maxPx; px++) {
									const pIdx = rowOff + px;
									if (clipMask[pIdx] !== 0) u32[pIdx] = firstPacked;
								}
							}
							continue;
						}
						let ti = (startX * gdx + (py + 0.5 - gy0) * gdy) * linScale;
						if (!clipMask) {
							for (let px = minPx; px <= maxPx; px++, ti += dtX) {
								u32[rowOff + px] =
									lut[ti <= 0 ? 0 : ti >= 255 ? 255 : (ti + 0.5) | 0];
							}
						} else {
							for (let px = minPx; px <= maxPx; px++, ti += dtX) {
								const pIdx = rowOff + px;
								if (clipMask[pIdx] !== 0) {
									u32[pIdx] =
										lut[ti <= 0 ? 0 : ti >= 255 ? 255 : (ti + 0.5) | 0];
								}
							}
						}
					}
				}
			}
		}
		return true;
	}

	private _renderTextPatternOp(
		pat: VirtualCanvasPattern,
		op: string,
		text: string,
		x: number,
		offsetX: number,
		fontSize: number,
		scaleX: number,
		baseY: number,
		cellW: number,
		cellH: number,
		w: number,
		h: number,
		m: Float64Array,
		clipMask: Uint8Array | null,
		strokeOnly: boolean,
	): boolean {
		const src = pat.source;
		const sw = src.width;
		const sh = src.height;
		if (sw <= 0 || sh <= 0) return false;
		const dstBuf = this.canvas.getPixelBuffer();
		const srcBuf = src.getPixelBuffer();
		if (
			srcBuf === dstBuf ||
			(srcBuf.byteOffset & 3) !== 0 ||
			(srcBuf.byteLength & 3) !== 0 ||
			(dstBuf.byteOffset & 3) !== 0 ||
			(dstBuf.byteLength & 3) !== 0
		) {
			return false;
		}
		const isId = pat._isIdentityTransform();
		const patInv = isId ? null : pat._inverseFields();
		if (!isId && !patInv) return false;
		const rep = pat.repetition;
		const repeatX = rep === 'repeat' || rep === 'repeat-x';
		const repeatY = rep === 'repeat' || rep === 'repeat-y';
		const pow2X = (sw & (sw - 1)) === 0;
		const maskX = sw - 1;
		const pow2Y = (sh & (sh - 1)) === 0;
		const maskY = sh - 1;
		const srcU32 = new Uint32Array(
			srcBuf.buffer,
			srcBuf.byteOffset,
			srcBuf.byteLength >>> 2,
		);
		const dstU32 = new Uint32Array(
			dstBuf.buffer,
			dstBuf.byteOffset,
			dstBuf.byteLength >>> 2,
		);
		const sxM = m[0];
		const syM = m[3];
		const tx = m[4];
		const ty = m[5];
		const inv255 = 1 / 255;
		const opCode =
			op === 'multiply'
				? 0
				: op === 'screen'
					? 1
					: op === 'overlay'
						? 2
						: op === 'darken'
							? 3
							: op === 'lighten'
								? 4
								: op === 'difference'
									? 5
									: op === 'exclusion'
										? 6
										: -1;
		for (let ci = 0; ci < text.length; ci++) {
			const code = text.charCodeAt(ci);
			const glyph =
				code < 128
					? GLYPH_BY_CODE[code]
					: (BITMAP_FONT_5X7[text[ci].toUpperCase()] ?? FALLBACK_GLYPH);
			const charX = x + offsetX + ci * fontSize * 0.6 * scaleX;
			for (let row = 0; row < 7; row++) {
				const bits = glyph[row];
				if (bits === 0) continue;
				const ly = baseY + row * cellH;
				const p0y = ly * syM + ty;
				const p1y = (ly + cellH) * syM + ty;
				const minPy = Math.max(0, Math.floor(p0y < p1y ? p0y : p1y));
				const maxPy = Math.min(h - 1, Math.floor(p0y > p1y ? p0y : p1y));
				if (minPy > maxPy) continue;
				for (let col = 0; col < 5; col++) {
					if ((bits & (1 << (4 - col))) === 0) continue;
					if (strokeOnly) {
						const up = row > 0 && (glyph[row - 1] & (1 << (4 - col))) !== 0;
						const dn = row < 6 && (glyph[row + 1] & (1 << (4 - col))) !== 0;
						const lf = col > 0 && (bits & (1 << (5 - col))) !== 0;
						const rt = col < 4 && (bits & (1 << (3 - col))) !== 0;
						if (up && dn && lf && rt) continue;
					}
					const lx = charX + col * cellW;
					const p0x = lx * sxM + tx;
					const p1x = (lx + cellW) * sxM + tx;
					const minPx = Math.max(0, Math.floor(p0x < p1x ? p0x : p1x));
					const maxPx = Math.min(w - 1, Math.floor(p0x > p1x ? p0x : p1x));
					if (minPx > maxPx) continue;
					for (let py = minPy; py <= maxPy; py++) {
						const rowBase = py * w;
						const rowUx = patInv ? patInv[2] * (py + 0.5) + patInv[4] : 0;
						const rowUy = patInv ? patInv[3] * (py + 0.5) + patInv[5] : 0;
						for (let px = minPx; px <= maxPx; px++) {
							const pIdx = rowBase + px;
							if (clipMask && clipMask[pIdx] === 0) continue;
							let sx = patInv ? Math.floor(patInv[0] * (px + 0.5) + rowUx) : px;
							let sy = patInv ? Math.floor(patInv[1] * (px + 0.5) + rowUy) : py;
							if (repeatX) {
								if (pow2X) sx &= maskX;
								else {
									sx %= sw;
									if (sx < 0) sx += sw;
								}
							} else if (sx < 0 || sx >= sw) {
								dstU32[pIdx] = blendPackedOpU32(op, dstU32[pIdx], 0, 0, 0, 0);
								continue;
							}
							if (repeatY) {
								if (pow2Y) sy &= maskY;
								else {
									sy %= sh;
									if (sy < 0) sy += sh;
								}
							} else if (sy < 0 || sy >= sh) {
								dstU32[pIdx] = blendPackedOpU32(op, dstU32[pIdx], 0, 0, 0, 0);
								continue;
							}
							const sp = srcU32[sy * sw + sx];
							const dp = dstU32[pIdx];
							if (opCode >= 0 && (dp & sp) >>> 24 === 255) {
								const sr = sp & 255;
								const sg = (sp >>> 8) & 255;
								const sb = (sp >>> 16) & 255;
								const dr = dp & 255;
								const dg = (dp >>> 8) & 255;
								const db = (dp >>> 16) & 255;
								let r: number;
								let g: number;
								let b: number;
								if (opCode === 0) {
									r = (sr * dr * inv255 + 0.5) | 0;
									g = (sg * dg * inv255 + 0.5) | 0;
									b = (sb * db * inv255 + 0.5) | 0;
								} else if (opCode === 1) {
									r = (255 - (255 - sr) * (255 - dr) * inv255 + 0.5) | 0;
									g = (255 - (255 - sg) * (255 - dg) * inv255 + 0.5) | 0;
									b = (255 - (255 - sb) * (255 - db) * inv255 + 0.5) | 0;
								} else if (opCode === 2) {
									r =
										((dr <= 127
											? 2 * sr * dr * inv255
											: 255 - 2 * (255 - sr) * (255 - dr) * inv255) +
											0.5) |
										0;
									g =
										((dg <= 127
											? 2 * sg * dg * inv255
											: 255 - 2 * (255 - sg) * (255 - dg) * inv255) +
											0.5) |
										0;
									b =
										((db <= 127
											? 2 * sb * db * inv255
											: 255 - 2 * (255 - sb) * (255 - db) * inv255) +
											0.5) |
										0;
								} else if (opCode === 3) {
									r = sr < dr ? sr : dr;
									g = sg < dg ? sg : dg;
									b = sb < db ? sb : db;
								} else if (opCode === 4) {
									r = sr > dr ? sr : dr;
									g = sg > dg ? sg : dg;
									b = sb > db ? sb : db;
								} else if (opCode === 5) {
									r = sr > dr ? sr - dr : dr - sr;
									g = sg > dg ? sg - dg : dg - sg;
									b = sb > db ? sb - db : db - sb;
								} else {
									r = (sr + dr - 2 * sr * dr * inv255 + 0.5) | 0;
									g = (sg + dg - 2 * sg * dg * inv255 + 0.5) | 0;
									b = (sb + db - 2 * sb * db * inv255 + 0.5) | 0;
								}
								dstU32[pIdx] = (0xff000000 | (b << 16) | (g << 8) | r) >>> 0;
							} else {
								dstU32[pIdx] = blendPackedOpU32(
									op,
									dp,
									sp & 255,
									(sp >>> 8) & 255,
									(sp >>> 16) & 255,
									(sp >>> 24) * inv255,
								);
							}
						}
					}
				}
			}
		}
		return true;
	}

	private _renderTextPatternSourceOver(
		pat: VirtualCanvasPattern,
		text: string,
		x: number,
		offsetX: number,
		fontSize: number,
		scaleX: number,
		baseY: number,
		cellW: number,
		cellH: number,
		w: number,
		h: number,
		m: Float64Array,
		clipMask: Uint8Array | null,
		strokeOnly: boolean,
	): boolean {
		const isId = pat._isIdentityTransform();
		const patInv = isId ? null : pat._inverseFields();
		if (!isId && !patInv) return false;
		const src = pat.source;
		const sw = src.width;
		const sh = src.height;
		const dstBuf = this.canvas.getPixelBuffer();
		const srcBuf = src.getPixelBuffer();
		if (
			sw <= 0 ||
			sh <= 0 ||
			srcBuf === dstBuf ||
			(srcBuf.byteOffset & 3) !== 0 ||
			(srcBuf.byteLength & 3) !== 0 ||
			(dstBuf.byteOffset & 3) !== 0 ||
			(dstBuf.byteLength & 3) !== 0
		) {
			return false;
		}
		const srcU32 = new Uint32Array(
			srcBuf.buffer,
			srcBuf.byteOffset,
			srcBuf.byteLength >>> 2,
		);
		const dstU32 = new Uint32Array(
			dstBuf.buffer,
			dstBuf.byteOffset,
			dstBuf.byteLength >>> 2,
		);
		const rep = pat.repetition;
		const repeatX = rep === 'repeat' || rep === 'repeat-x';
		const repeatY = rep === 'repeat' || rep === 'repeat-y';
		const pow2X = (sw & (sw - 1)) === 0;
		const maskX = sw - 1;
		const pow2Y = (sh & (sh - 1)) === 0;
		const maskY = sh - 1;
		const inv255 = 1 / 255;
		const sxM = m[0];
		const syM = m[3];
		const tx = m[4];
		const ty = m[5];
		for (let ci = 0; ci < text.length; ci++) {
			const code = text.charCodeAt(ci);
			const glyph =
				code < 128
					? GLYPH_BY_CODE[code]
					: (BITMAP_FONT_5X7[text[ci].toUpperCase()] ?? FALLBACK_GLYPH);
			const charX = x + offsetX + ci * fontSize * 0.6 * scaleX;
			for (let row = 0; row < 7; row++) {
				const bits = glyph[row];
				if (bits === 0) continue;
				const ly = baseY + row * cellH;
				const p0y = ly * syM + ty;
				const p1y = (ly + cellH) * syM + ty;
				const minPy = Math.max(0, Math.floor(p0y < p1y ? p0y : p1y));
				const maxPy = Math.min(h - 1, Math.floor(p0y > p1y ? p0y : p1y));
				if (minPy > maxPy) continue;
				for (let col = 0; col < 5; col++) {
					if ((bits & (1 << (4 - col))) === 0) continue;
					if (strokeOnly) {
						const up = row > 0 && (glyph[row - 1] & (1 << (4 - col))) !== 0;
						const dn = row < 6 && (glyph[row + 1] & (1 << (4 - col))) !== 0;
						const lf = col > 0 && (bits & (1 << (5 - col))) !== 0;
						const rt = col < 4 && (bits & (1 << (3 - col))) !== 0;
						if (up && dn && lf && rt) continue;
					}
					const lx = charX + col * cellW;
					const p0x = lx * sxM + tx;
					const p1x = (lx + cellW) * sxM + tx;
					const minPx = Math.max(0, Math.floor(p0x < p1x ? p0x : p1x));
					const maxPx = Math.min(w - 1, Math.floor(p0x > p1x ? p0x : p1x));
					if (minPx > maxPx) continue;
					for (let py = minPy; py <= maxPy; py++) {
						const rowOff = py * w;
						const cy = py + 0.5;
						const rowUx = patInv ? patInv[2] * cy + patInv[4] : 0;
						const rowUy = patInv ? patInv[3] * cy + patInv[5] : 0;
						for (let px = minPx; px <= maxPx; px++) {
							const pIdx = rowOff + px;
							if (clipMask && clipMask[pIdx] === 0) continue;
							let sx: number;
							let sy: number;
							if (patInv) {
								const cx = px + 0.5;
								sx = Math.floor(patInv[0] * cx + rowUx);
								sy = Math.floor(patInv[1] * cx + rowUy);
							} else {
								sx = px;
								sy = py;
							}
							if (repeatX) {
								if (pow2X) sx &= maskX;
								else {
									sx %= sw;
									if (sx < 0) sx += sw;
								}
							} else if (sx < 0 || sx >= sw) continue;
							if (repeatY) {
								if (pow2Y) sy &= maskY;
								else {
									sy %= sh;
									if (sy < 0) sy += sh;
								}
							} else if (sy < 0 || sy >= sh) continue;
							const sp = srcU32[sy * sw + sx];
							const saByte = sp >>> 24;
							if (saByte === 0) continue;
							if (saByte === 255) {
								dstU32[pIdx] = sp;
							} else {
								const dp = dstU32[pIdx];
								const daByte = dp >>> 24;
								if (daByte === 0) {
									dstU32[pIdx] = sp;
								} else if (daByte === 255) {
									const srcA = saByte * inv255;
									const invA = 1 - srcA;
									const r = clampByte((sp & 255) * srcA + (dp & 255) * invA);
									const g = clampByte(
										((sp >>> 8) & 255) * srcA + ((dp >>> 8) & 255) * invA,
									);
									const b = clampByte(
										((sp >>> 16) & 255) * srcA + ((dp >>> 16) & 255) * invA,
									);
									dstU32[pIdx] = (0xff000000 | (b << 16) | (g << 8) | r) >>> 0;
								} else {
									const srcA = saByte * inv255;
									const dstA = daByte * inv255;
									const dstW = dstA * (1 - srcA);
									const outA = srcA + dstW;
									const invOutA = 1 / outA;
									const r = clampByte(
										((sp & 255) * srcA + (dp & 255) * dstW) * invOutA,
									);
									const g = clampByte(
										(((sp >>> 8) & 255) * srcA + ((dp >>> 8) & 255) * dstW) *
											invOutA,
									);
									const b = clampByte(
										(((sp >>> 16) & 255) * srcA + ((dp >>> 16) & 255) * dstW) *
											invOutA,
									);
									dstU32[pIdx] =
										((clampByte(outA * 255) << 24) |
											(b << 16) |
											(g << 8) |
											r) >>>
										0;
								}
							}
						}
					}
				}
			}
		}
		return true;
	}

	// -- ImageData --

	createImageData(
		swOrImageData: number | VirtualImageData,
		sh?: number,
		settings?: VirtualImageDataSettings,
	): VirtualImageData {
		if (swOrImageData instanceof VirtualImageData) {
			return new VirtualImageData(swOrImageData.width, swOrImageData.height, {
				colorSpace: swOrImageData.colorSpace,
			});
		}
		const w = toCanvasLong(swOrImageData);
		const h = toCanvasLong(sh ?? 0);
		if (w === 0 || h === 0) {
			throw createIndexSizeError(
				'The source width or height in createImageData cannot be zero.',
			);
		}
		return new VirtualImageData(
			Math.abs(w),
			Math.abs(h),
			settings ?? { colorSpace: this._attributes.colorSpace },
		);
	}

	getImageData(
		sx: number,
		sy: number,
		sw: number,
		sh: number,
		settings?: VirtualImageDataSettings,
	): VirtualImageData {
		let x = toCanvasLong(sx);
		let y = toCanvasLong(sy);
		let w = toCanvasLong(sw);
		let h = toCanvasLong(sh);
		if (w === 0 || h === 0) {
			throw createIndexSizeError(
				'The source width or height in getImageData cannot be zero.',
			);
		}
		if (w < 0) {
			x += w;
			w = -w;
		}
		if (h < 0) {
			y += h;
			h = -h;
		}
		const src = this.canvas.getPixelBuffer();
		const cw = this.canvas.width;
		const ch = this.canvas.height;
		const imgSettings = settings ?? { colorSpace: this._attributes.colorSpace };
		if (x === 0 && y === 0 && w === cw && h === ch) {
			return new VirtualImageData(src.slice(0, w * h * 4), w, h, imgSettings);
		}
		const out = new VirtualImageData(w, h, imgSettings);

		const srcX0 = Math.max(0, x);
		const srcY0 = Math.max(0, y);
		const srcX1 = Math.min(cw, x + w);
		const srcY1 = Math.min(ch, y + h);
		if (srcX0 < srcX1 && srcY0 < srcY1) {
			const dst = out.data;
			const copyBytes = (srcX1 - srcX0) * 4;
			const srcStride = cw * 4;
			const dstStride = w * 4;
			let srcRowOff = srcY0 * srcStride + srcX0 * 4;
			let dstRowOff = (srcY0 - y) * dstStride + (srcX0 - x) * 4;
			if (copyBytes === srcStride && copyBytes === dstStride) {
				dst.set(
					src.subarray(srcRowOff, srcRowOff + (srcY1 - srcY0) * srcStride),
					dstRowOff,
				);
			} else {
				for (let syPos = srcY0; syPos < srcY1; syPos++) {
					dst.set(src.subarray(srcRowOff, srcRowOff + copyBytes), dstRowOff);
					srcRowOff += srcStride;
					dstRowOff += dstStride;
				}
			}
		}
		return out;
	}

	putImageData(
		imageData: VirtualImageData,
		dx: number,
		dy: number,
		dirtyX?: number,
		dirtyY?: number,
		dirtyWidth?: number,
		dirtyHeight?: number,
	): void {
		const dst = this.canvas.getPixelBuffer();
		const cw = this.canvas.width;
		const ch = this.canvas.height;
		const ix = toCanvasLong(dx);
		const iy = toCanvasLong(dy);

		let sx0 = dirtyX !== undefined ? toCanvasLong(dirtyX) : 0;
		let sy0 = dirtyY !== undefined ? toCanvasLong(dirtyY) : 0;
		let dw =
			dirtyWidth !== undefined ? toCanvasLong(dirtyWidth) : imageData.width;
		let dh =
			dirtyHeight !== undefined ? toCanvasLong(dirtyHeight) : imageData.height;

		if (dw < 0) {
			sx0 += dw;
			dw = -dw;
		}
		if (dh < 0) {
			sy0 += dh;
			dh = -dh;
		}
		const sx1 = Math.min(imageData.width, sx0 + dw);
		const sy1 = Math.min(imageData.height, sy0 + dh);
		sx0 = Math.max(0, sx0);
		sy0 = Math.max(0, sy0);

		const clipX0 = Math.max(sx0, -ix);
		const clipY0 = Math.max(sy0, -iy);
		const clipX1 = Math.min(sx1, cw - ix);
		const clipY1 = Math.min(sy1, ch - iy);
		if (clipX0 < clipX1 && clipY0 < clipY1) {
			const src = imageData.data;
			const imgW = imageData.width;
			const copyBytes = (clipX1 - clipX0) * 4;
			const srcStride = imgW * 4;
			const dstStride = cw * 4;
			let srcRowOff = clipY0 * srcStride + clipX0 * 4;
			let dstRowOff = (iy + clipY0) * dstStride + (ix + clipX0) * 4;
			if (copyBytes === srcStride && srcStride === dstStride) {
				const totalBytes = (clipY1 - clipY0) * srcStride;
				dst.set(src.subarray(srcRowOff, srcRowOff + totalBytes), dstRowOff);
			} else {
				for (let sy = clipY0; sy < clipY1; sy++) {
					dst.set(src.subarray(srcRowOff, srcRowOff + copyBytes), dstRowOff);
					srcRowOff += srcStride;
					dstRowOff += dstStride;
				}
			}
		}
	}

	// -- Gradients, Patterns, drawImage --

	createLinearGradient(
		x0: number,
		y0: number,
		x1: number,
		y1: number,
	): VirtualCanvasGradient {
		if (
			!Number.isFinite(x0) ||
			!Number.isFinite(y0) ||
			!Number.isFinite(x1) ||
			!Number.isFinite(y1)
		) {
			throw new TypeError('Linear gradient coordinates must be finite numbers');
		}
		return new VirtualCanvasGradient('linear', [x0, y0, x1, y1]);
	}

	createRadialGradient(
		x0: number,
		y0: number,
		r0: number,
		x1: number,
		y1: number,
		r1: number,
	): VirtualCanvasGradient {
		if (
			!Number.isFinite(x0) ||
			!Number.isFinite(y0) ||
			!Number.isFinite(r0) ||
			!Number.isFinite(x1) ||
			!Number.isFinite(y1) ||
			!Number.isFinite(r1)
		) {
			throw new TypeError('Radial gradient arguments must be finite numbers');
		}
		if (r0 < 0 || r1 < 0) {
			throw new DOMException(
				'Radial gradient radii must be non-negative',
				'IndexSizeError',
			);
		}
		return new VirtualCanvasGradient('radial', [x0, y0, r0, x1, y1, r1]);
	}

	createConicGradient(
		startAngle: number,
		x: number,
		y: number,
	): VirtualCanvasGradient {
		if (
			!Number.isFinite(startAngle) ||
			!Number.isFinite(x) ||
			!Number.isFinite(y)
		) {
			throw new TypeError('Conic gradient arguments must be finite numbers');
		}
		return new VirtualCanvasGradient('conic', [startAngle, x, y]);
	}

	createPattern(
		image: VirtualCanvasPixelSource,
		repetition: string | null,
	): VirtualCanvasPattern | null {
		if (!image || image.width === 0 || image.height === 0) return null;
		return new VirtualCanvasPattern(image, repetition ?? 'repeat');
	}

	drawImage(
		image: VirtualCanvasPixelSource,
		a: number,
		b: number,
		c?: number,
		d?: number,
		e?: number,
		f?: number,
		g?: number,
		h?: number,
	): void {
		if (image instanceof VirtualImageBitmap && closedImageBitmaps.has(image)) {
			throw createDomError(
				'The image source is detached.',
				'InvalidStateError',
			);
		}
		if (!image || image.width <= 0 || image.height <= 0) return;
		let sx = 0,
			sy = 0,
			sw = image.width,
			sh = image.height;
		let dx = a,
			dy = b,
			dw = image.width,
			dh = image.height;
		if (
			e !== undefined &&
			f !== undefined &&
			g !== undefined &&
			h !== undefined
		) {
			sx = a;
			sy = b;
			sw = c!;
			sh = d!;
			dx = e;
			dy = f;
			dw = g;
			dh = h;
		} else if (c !== undefined && d !== undefined) {
			dw = c;
			dh = d;
		}
		if (
			!Number.isFinite(sx) ||
			!Number.isFinite(sy) ||
			!Number.isFinite(sw) ||
			!Number.isFinite(sh) ||
			!Number.isFinite(dx) ||
			!Number.isFinite(dy) ||
			!Number.isFinite(dw) ||
			!Number.isFinite(dh) ||
			dw === 0 ||
			dh === 0 ||
			sw === 0 ||
			sh === 0
		) {
			return;
		}

		const rawSrcBuf = image.getPixelBuffer();
		const dstBufCurrent = this.canvas.getPixelBuffer();
		const srcBuf =
			image === this.canvas || rawSrcBuf.buffer === dstBufCurrent.buffer
				? rawSrcBuf.slice()
				: rawSrcBuf;
		const imgW = image.width;
		const imgH = image.height;
		const cw = this.canvas.width;
		const ch = this.canvas.height;
		const clipMask = this._state.clipMask;
		const clipRect = this._state.clipRect;
		const globalAlpha = this._state.globalAlpha;
		const m = this._state.matrix;
		const drawOp = this._state.globalCompositeOperation;
		if (
			((drawOp === 'source-over' && globalAlpha > 0 && globalAlpha <= 1) ||
				(drawOp === 'copy' &&
					globalAlpha > 0 &&
					globalAlpha <= 1 &&
					!clipMask) ||
				((drawOp === 'destination-out' ||
					drawOp === 'lighter' ||
					drawOp === 'destination-in' ||
					drawOp === 'destination-over' ||
					drawOp === 'source-in' ||
					drawOp === 'source-out' ||
					drawOp === 'source-atop' ||
					drawOp === 'destination-atop' ||
					drawOp === 'xor' ||
					drawOp === 'multiply' ||
					drawOp === 'screen' ||
					drawOp === 'darken' ||
					drawOp === 'lighten' ||
					drawOp === 'overlay' ||
					drawOp === 'color-dodge' ||
					drawOp === 'color-burn' ||
					drawOp === 'hard-light' ||
					drawOp === 'soft-light' ||
					drawOp === 'difference' ||
					drawOp === 'exclusion' ||
					drawOp === 'hue' ||
					drawOp === 'saturation' ||
					drawOp === 'color' ||
					drawOp === 'luminosity') &&
					globalAlpha > 0 &&
					globalAlpha <= 1 &&
					!clipMask &&
					IS_LITTLE_ENDIAN)) &&
			m[0] === 1 &&
			m[1] === 0 &&
			m[2] === 0 &&
			m[3] === 1 &&
			(m[4] | 0) === m[4] &&
			(m[5] | 0) === m[5] &&
			sw > 0 &&
			sh > 0 &&
			dw === sw &&
			dh === sh &&
			(sx | 0) === sx &&
			(sy | 0) === sy &&
			(dx | 0) === dx &&
			(dy | 0) === dy &&
			(dw | 0) === dw &&
			(dh | 0) === dh
		) {
			const tdx = dx + m[4];
			const tdy = dy + m[5];
			let clipX0 = Math.max(0, -sx, -tdx);
			let clipY0 = Math.max(0, -sy, -tdy);
			let clipX1 = Math.min(sw, imgW - sx, cw - tdx);
			let clipY1 = Math.min(sh, imgH - sy, ch - tdy);
			if (clipRect) {
				if (clipRect[0] - tdx > clipX0) clipX0 = clipRect[0] - tdx;
				if (clipRect[1] - tdy > clipY0) clipY0 = clipRect[1] - tdy;
				if (clipRect[2] + 1 - tdx < clipX1) clipX1 = clipRect[2] + 1 - tdx;
				if (clipRect[3] + 1 - tdy < clipY1) clipY1 = clipRect[3] + 1 - tdy;
			}
			if (clipX0 < clipX1 && clipY0 < clipY1) {
				const dstBuf = this.canvas.getPixelBuffer();
				if (srcBuf !== dstBuf) {
					const copyW = clipX1 - clipX0;
					if (drawOp === 'copy') {
						if (globalAlpha === 1) {
							const srcStride = imgW * 4;
							const dstStride = cw * 4;
							const rowBytes = copyW * 4;
							let srcOff = (sy + clipY0) * srcStride + (sx + clipX0) * 4;
							let dstOff = (tdy + clipY0) * dstStride + (tdx + clipX0) * 4;
							for (let row = clipY0; row < clipY1; row++) {
								dstBuf.set(srcBuf.subarray(srcOff, srcOff + rowBytes), dstOff);
								srcOff += srcStride;
								dstOff += dstStride;
							}
							return;
						}
						if (
							IS_LITTLE_ENDIAN &&
							(srcBuf.byteOffset & 3) === 0 &&
							(srcBuf.byteLength & 3) === 0 &&
							(dstBuf.byteOffset & 3) === 0 &&
							(dstBuf.byteLength & 3) === 0
						) {
							const srcU32 = new Uint32Array(
								srcBuf.buffer,
								srcBuf.byteOffset,
								srcBuf.byteLength >>> 2,
							);
							const dstU32 = new Uint32Array(
								dstBuf.buffer,
								dstBuf.byteOffset,
								dstBuf.byteLength >>> 2,
							);
							let srcRowPx = (sy + clipY0) * imgW + (sx + clipX0);
							let dstRowPx = (tdy + clipY0) * cw + (tdx + clipX0);
							for (let row = clipY0; row < clipY1; row++) {
								for (let col = 0; col < copyW; col++) {
									const sp = srcU32[srcRowPx + col];
									const sa = sp >>> 24;
									const na = clampByte((sa / 255) * globalAlpha * 255);
									dstU32[dstRowPx + col] =
										((na << 24) | (sp & 0x00ffffff)) >>> 0;
								}
								srcRowPx += imgW;
								dstRowPx += cw;
							}
							return;
						}
					}
					if (
						IS_LITTLE_ENDIAN &&
						(srcBuf.byteOffset & 3) === 0 &&
						(srcBuf.byteLength & 3) === 0 &&
						(dstBuf.byteOffset & 3) === 0 &&
						(dstBuf.byteLength & 3) === 0
					) {
						const srcU32 = new Uint32Array(
							srcBuf.buffer,
							srcBuf.byteOffset,
							srcBuf.byteLength >>> 2,
						);
						const dstU32 = new Uint32Array(
							dstBuf.buffer,
							dstBuf.byteOffset,
							dstBuf.byteLength >>> 2,
						);
						let srcRowPx = (sy + clipY0) * imgW + (sx + clipX0);
						let dstRowPx = (tdy + clipY0) * cw + (tdx + clipX0);
						if (
							drawOp === 'multiply' ||
							drawOp === 'screen' ||
							drawOp === 'darken' ||
							drawOp === 'lighten' ||
							drawOp === 'overlay' ||
							drawOp === 'color-dodge' ||
							drawOp === 'color-burn' ||
							drawOp === 'hard-light' ||
							drawOp === 'soft-light' ||
							drawOp === 'difference' ||
							drawOp === 'exclusion'
						) {
							this._drawImage1to1SepBlend(
								drawOp,
								srcU32,
								dstU32,
								imgW,
								cw,
								srcRowPx,
								dstRowPx,
								clipY0,
								clipY1,
								copyW,
								globalAlpha,
							);
							return;
						}
						if (
							drawOp === 'hue' ||
							drawOp === 'saturation' ||
							drawOp === 'color' ||
							drawOp === 'luminosity'
						) {
							const gaInv255 = globalAlpha * (1 / 255);
							const inv255 = 1 / 255;
							let prevSp = 0;
							let prevDp = 0;
							let prevOut = 0;
							for (let row = clipY0; row < clipY1; row++) {
								for (let col = 0; col < copyW; col++) {
									const di = dstRowPx + col;
									const dp = dstU32[di];
									const da = dp >>> 24;
									const sp = srcU32[srcRowPx + col];
									const sa = sp >>> 24;
									if (sa === 0) {
										if (da === 0) dstU32[di] = 0;
										continue;
									}
									if (sp === prevSp && dp === prevDp) {
										dstU32[di] = prevOut;
										continue;
									}
									const srcA = sa * gaInv255;
									if (da === 0) {
										const out =
											((clampByte(srcA * 255) << 24) | (sp & 0x00ffffff)) >>> 0;
										prevSp = sp;
										prevDp = dp;
										prevOut = out;
										dstU32[di] = out;
										continue;
									}
									const sr = sp & 255;
									const sg = (sp >>> 8) & 255;
									const sb = (sp >>> 16) & 255;
									const dr = dp & 255;
									const dg = (dp >>> 8) & 255;
									const db = (dp >>> 16) & 255;
									const srN = sr * inv255;
									const sgN = sg * inv255;
									const sbN = sb * inv255;
									const drN = dr * inv255;
									const dgN = dg * inv255;
									const dbN = db * inv255;
									let r0 = 0;
									let g0 = 0;
									let b0 = 0;
									let targetLum = 0.3 * drN + 0.59 * dgN + 0.11 * dbN;
									if (drawOp === 'hue' || drawOp === 'saturation') {
										const isHue = drawOp === 'hue';
										const cR = isHue ? srN : drN;
										const cG = isHue ? sgN : dgN;
										const cB = isHue ? sbN : dbN;
										const sat = isHue
											? Math.max(drN, dgN, dbN) - Math.min(drN, dgN, dbN)
											: Math.max(srN, sgN, sbN) - Math.min(srN, sgN, sbN);
										let lo = 0;
										let mid = 1;
										let hi = 2;
										let vLo = cR;
										let vMid = cG;
										let vHi = cB;
										if (vMid < vLo) {
											const ti = lo;
											lo = mid;
											mid = ti;
											const tv = vLo;
											vLo = vMid;
											vMid = tv;
										}
										if (vHi < vMid) {
											const ti = mid;
											mid = hi;
											hi = ti;
											const tv = vMid;
											vMid = vHi;
											vHi = tv;
											if (vMid < vLo) {
												mid = lo;
												const tv2 = vLo;
												vLo = vMid;
												vMid = tv2;
											}
										}
										if (vHi > vLo) {
											const midVal = ((vMid - vLo) * sat) / (vHi - vLo);
											if (mid === 0) r0 = midVal;
											else if (mid === 1) g0 = midVal;
											else b0 = midVal;
											if (hi === 0) r0 = sat;
											else if (hi === 1) g0 = sat;
											else b0 = sat;
										}
									} else if (drawOp === 'color') {
										r0 = srN;
										g0 = sgN;
										b0 = sbN;
									} else {
										r0 = drN;
										g0 = dgN;
										b0 = dbN;
										targetLum = 0.3 * srN + 0.59 * sgN + 0.11 * sbN;
									}
									const d = targetLum - (0.3 * r0 + 0.59 * g0 + 0.11 * b0);
									let cr = r0 + d;
									let cg = g0 + d;
									let cb = b0 + d;
									const l = 0.3 * cr + 0.59 * cg + 0.11 * cb;
									const n = Math.min(cr, cg, cb);
									const xMax = Math.max(cr, cg, cb);
									if (n < 0) {
										const denom = l - n;
										cr = l + ((cr - l) * l) / denom;
										cg = l + ((cg - l) * l) / denom;
										cb = l + ((cb - l) * l) / denom;
									}
									if (xMax > 1) {
										const denom = xMax - l;
										cr = l + ((cr - l) * (1 - l)) / denom;
										cg = l + ((cg - l) * (1 - l)) / denom;
										cb = l + ((cb - l) * (1 - l)) / denom;
									}
									const br = clampUnit(cr) * 255;
									const bg = clampUnit(cg) * 255;
									const bb = clampUnit(cb) * 255;
									const invSrcA = 1 - srcA;
									let out: number;
									if (da === 255) {
										const r = clampByte(invSrcA * dr + srcA * br);
										const g = clampByte(invSrcA * dg + srcA * bg);
										const b = clampByte(invSrcA * db + srcA * bb);
										out = (0xff000000 | (b << 16) | (g << 8) | r) >>> 0;
									} else {
										const dstA = da * inv255;
										const kBoth = srcA * dstA;
										const outA = srcA + dstA - kBoth;
										if (outA <= 0) {
											dstU32[di] = 0;
											continue;
										}
										const invOutA = 1 / outA;
										const kSrc = srcA * (1 - dstA);
										const kDst = dstA * invSrcA;
										const r = clampByte(
											(kSrc * sr + kDst * dr + kBoth * br) * invOutA,
										);
										const g = clampByte(
											(kSrc * sg + kDst * dg + kBoth * bg) * invOutA,
										);
										const b = clampByte(
											(kSrc * sb + kDst * db + kBoth * bb) * invOutA,
										);
										out =
											((clampByte(outA * 255) << 24) |
												(b << 16) |
												(g << 8) |
												r) >>>
											0;
									}
									prevSp = sp;
									prevDp = dp;
									prevOut = out;
									dstU32[di] = out;
								}
								srcRowPx += imgW;
								dstRowPx += cw;
							}
							return;
						}
						if (drawOp === 'destination-atop') {
							const gaInv255 = globalAlpha * (1 / 255);
							const inv255 = 1 / 255;
							let prevSp = 0;
							let prevDp = 0;
							let prevOut = 0;
							for (let row = clipY0; row < clipY1; row++) {
								for (let col = 0; col < copyW; col++) {
									const di = dstRowPx + col;
									const sp = srcU32[srcRowPx + col];
									const sa = sp >>> 24;
									if (sa === 0) {
										dstU32[di] = 0;
										continue;
									}
									const dp = dstU32[di];
									if (sp === prevSp && dp === prevDp) {
										dstU32[di] = prevOut;
										continue;
									}
									const saByte = clampByte(sa * gaInv255 * 255);
									const da = dp >>> 24;
									let out: number;
									if (da === 0) {
										out = ((saByte << 24) | (sp & 0x00ffffff)) >>> 0;
									} else if (da === 255) {
										out = ((saByte << 24) | (dp & 0x00ffffff)) >>> 0;
									} else {
										const dstA = da * inv255;
										const invDstA = 1 - dstA;
										const r = clampByte(
											(sp & 255) * invDstA + (dp & 255) * dstA,
										);
										const g = clampByte(
											((sp >>> 8) & 255) * invDstA + ((dp >>> 8) & 255) * dstA,
										);
										const b = clampByte(
											((sp >>> 16) & 255) * invDstA +
												((dp >>> 16) & 255) * dstA,
										);
										out = ((saByte << 24) | (b << 16) | (g << 8) | r) >>> 0;
									}
									prevSp = sp;
									prevDp = dp;
									prevOut = out;
									dstU32[di] = out;
								}
								srcRowPx += imgW;
								dstRowPx += cw;
							}
							return;
						}
						if (drawOp === 'xor') {
							const gaInv255 = globalAlpha * (1 / 255);
							const inv255 = 1 / 255;
							let prevSp = 0;
							let prevDp = 0;
							let prevOut = 0;
							for (let row = clipY0; row < clipY1; row++) {
								for (let col = 0; col < copyW; col++) {
									const di = dstRowPx + col;
									const dp = dstU32[di];
									const da = dp >>> 24;
									const sp = srcU32[srcRowPx + col];
									const sa = sp >>> 24;
									if (sa === 0) {
										if (da === 0) dstU32[di] = 0;
										continue;
									}
									if (sp === prevSp && dp === prevDp) {
										dstU32[di] = prevOut;
										continue;
									}
									const srcA = sa * gaInv255;
									const invSrcA = 1 - srcA;
									let out: number;
									if (da === 0) {
										out =
											((clampByte(srcA * 255) << 24) | (sp & 0x00ffffff)) >>> 0;
									} else if (da === 255) {
										out =
											invSrcA <= 0
												? 0
												: ((clampByte(invSrcA * 255) << 24) |
														(dp & 0x00ffffff)) >>>
													0;
									} else {
										const dstA = da * inv255;
										const wSrc = srcA * (1 - dstA);
										const wDst = dstA * invSrcA;
										const outA = clampUnit(wSrc + wDst);
										if (outA <= 0) {
											out = 0;
										} else {
											const invOutA = 1 / outA;
											const r = clampByte(
												((sp & 255) * wSrc + (dp & 255) * wDst) * invOutA,
											);
											const g = clampByte(
												(((sp >>> 8) & 255) * wSrc +
													((dp >>> 8) & 255) * wDst) *
													invOutA,
											);
											const b = clampByte(
												(((sp >>> 16) & 255) * wSrc +
													((dp >>> 16) & 255) * wDst) *
													invOutA,
											);
											out =
												((clampByte(outA * 255) << 24) |
													(b << 16) |
													(g << 8) |
													r) >>>
												0;
										}
									}
									prevSp = sp;
									prevDp = dp;
									prevOut = out;
									dstU32[di] = out;
								}
								srcRowPx += imgW;
								dstRowPx += cw;
							}
							return;
						}
						if (drawOp === 'source-in') {
							for (let row = clipY0; row < clipY1; row++) {
								for (let col = 0; col < copyW; col++) {
									const di = dstRowPx + col;
									const dp = dstU32[di];
									const da = dp >>> 24;
									if (da === 0) {
										dstU32[di] = 0;
										continue;
									}
									const sp = srcU32[srcRowPx + col];
									const sa = sp >>> 24;
									if (sa === 0) {
										dstU32[di] = 0;
										continue;
									}
									const srcA = (sa / 255) * globalAlpha;
									if (da === 255) {
										dstU32[di] =
											((clampByte(srcA * 255) << 24) | (sp & 0x00ffffff)) >>> 0;
									} else {
										const na = clampByte(srcA * da);
										dstU32[di] = ((na << 24) | (sp & 0x00ffffff)) >>> 0;
									}
								}
								srcRowPx += imgW;
								dstRowPx += cw;
							}
							return;
						}
						if (drawOp === 'source-out') {
							for (let row = clipY0; row < clipY1; row++) {
								for (let col = 0; col < copyW; col++) {
									const di = dstRowPx + col;
									const dp = dstU32[di];
									const da = dp >>> 24;
									if (da === 255) {
										dstU32[di] = 0;
										continue;
									}
									const sp = srcU32[srcRowPx + col];
									const sa = sp >>> 24;
									if (sa === 0) {
										dstU32[di] = 0;
										continue;
									}
									const srcA = (sa / 255) * globalAlpha;
									if (da === 0) {
										dstU32[di] =
											((clampByte(srcA * 255) << 24) | (sp & 0x00ffffff)) >>> 0;
									} else {
										const na = clampByte(srcA * (1 - da / 255) * 255);
										dstU32[di] = ((na << 24) | (sp & 0x00ffffff)) >>> 0;
									}
								}
								srcRowPx += imgW;
								dstRowPx += cw;
							}
							return;
						}
						if (drawOp === 'source-atop') {
							const gaInv255 = globalAlpha * (1 / 255);
							let prevSp = 0;
							let prevDp = 0;
							let prevOut = 0;
							for (let row = clipY0; row < clipY1; row++) {
								for (let col = 0; col < copyW; col++) {
									const di = dstRowPx + col;
									const dp = dstU32[di];
									const da = dp >>> 24;
									if (da === 0) {
										dstU32[di] = 0;
										continue;
									}
									const sp = srcU32[srcRowPx + col];
									const sa = sp >>> 24;
									if (sa === 0) continue;
									if (sp === prevSp && dp === prevDp) {
										dstU32[di] = prevOut;
										continue;
									}
									const srcA = sa * gaInv255;
									let out: number;
									if (srcA === 1) {
										out = ((da << 24) | (sp & 0x00ffffff)) >>> 0;
									} else {
										const invSrcA = 1 - srcA;
										const r = clampByte(
											(sp & 255) * srcA + (dp & 255) * invSrcA,
										);
										const g = clampByte(
											((sp >>> 8) & 255) * srcA + ((dp >>> 8) & 255) * invSrcA,
										);
										const b = clampByte(
											((sp >>> 16) & 255) * srcA +
												((dp >>> 16) & 255) * invSrcA,
										);
										out = ((da << 24) | (b << 16) | (g << 8) | r) >>> 0;
									}
									prevSp = sp;
									prevDp = dp;
									prevOut = out;
									dstU32[di] = out;
								}
								srcRowPx += imgW;
								dstRowPx += cw;
							}
							return;
						}
						if (drawOp === 'destination-in') {
							for (let row = clipY0; row < clipY1; row++) {
								for (let col = 0; col < copyW; col++) {
									const sp = srcU32[srcRowPx + col];
									const sa = sp >>> 24;
									const di = dstRowPx + col;
									const dp = dstU32[di];
									const da = dp >>> 24;
									if (da === 0 || sa === 0) {
										dstU32[di] = 0;
										continue;
									}
									const srcA = (sa / 255) * globalAlpha;
									if (srcA === 1) continue;
									const na = clampByte(da * srcA);
									dstU32[di] = ((na << 24) | (dp & 0x00ffffff)) >>> 0;
								}
								srcRowPx += imgW;
								dstRowPx += cw;
							}
							return;
						}
						if (drawOp === 'destination-over') {
							for (let row = clipY0; row < clipY1; row++) {
								for (let col = 0; col < copyW; col++) {
									const di = dstRowPx + col;
									const dp = dstU32[di];
									const da = dp >>> 24;
									if (da === 255) continue;
									const sp = srcU32[srcRowPx + col];
									const sa = sp >>> 24;
									if (sa === 0) {
										if (da === 0) dstU32[di] = 0;
										continue;
									}
									const srcA = (sa / 255) * globalAlpha;
									if (da === 0) {
										dstU32[di] =
											((clampByte(srcA * 255) << 24) | (sp & 0x00ffffff)) >>> 0;
									} else {
										const dstA = da / 255;
										const wSrc = srcA * (1 - dstA);
										const outA = wSrc + dstA;
										const invOutA = 1 / outA;
										const r = clampByte(
											((sp & 255) * wSrc + (dp & 255) * dstA) * invOutA,
										);
										const g = clampByte(
											(((sp >>> 8) & 255) * wSrc + ((dp >>> 8) & 255) * dstA) *
												invOutA,
										);
										const b = clampByte(
											(((sp >>> 16) & 255) * wSrc +
												((dp >>> 16) & 255) * dstA) *
												invOutA,
										);
										dstU32[di] =
											((clampByte(outA * 255) << 24) |
												(b << 16) |
												(g << 8) |
												r) >>>
											0;
									}
								}
								srcRowPx += imgW;
								dstRowPx += cw;
							}
							return;
						}
						if (drawOp === 'destination-out') {
							for (let row = clipY0; row < clipY1; row++) {
								for (let col = 0; col < copyW; col++) {
									const sp = srcU32[srcRowPx + col];
									const sa = sp >>> 24;
									const di = dstRowPx + col;
									const dp = dstU32[di];
									const da = dp >>> 24;
									if (sa === 0) {
										if (da === 0) dstU32[di] = 0;
										continue;
									}
									if (da === 0) {
										dstU32[di] = 0;
										continue;
									}
									const keep = 1 - (sa / 255) * globalAlpha;
									if (keep <= 0) {
										dstU32[di] = 0;
									} else {
										const na = clampByte(da * keep);
										dstU32[di] = ((na << 24) | (dp & 0x00ffffff)) >>> 0;
									}
								}
								srcRowPx += imgW;
								dstRowPx += cw;
							}
							return;
						}
						if (drawOp === 'lighter') {
							const gaInv255 = globalAlpha * (1 / 255);
							const inv255 = 1 / 255;
							let prevSp = 0;
							let prevDp = 0;
							let prevOut = 0;
							for (let row = clipY0; row < clipY1; row++) {
								for (let col = 0; col < copyW; col++) {
									const sp = srcU32[srcRowPx + col];
									const sa = sp >>> 24;
									const di = dstRowPx + col;
									const dp = dstU32[di];
									const da = dp >>> 24;
									if (sa === 0) {
										if (da === 0) dstU32[di] = 0;
										continue;
									}
									if (sp === prevSp && dp === prevDp) {
										dstU32[di] = prevOut;
										continue;
									}
									const srcA = sa * gaInv255;
									let out: number;
									if (da === 0) {
										out =
											((clampByte(srcA * 255) << 24) | (sp & 0x00ffffff)) >>> 0;
									} else if (da === 255) {
										const r = clampByte((sp & 255) * srcA + (dp & 255));
										const g = clampByte(
											((sp >>> 8) & 255) * srcA + ((dp >>> 8) & 255),
										);
										const b = clampByte(
											((sp >>> 16) & 255) * srcA + ((dp >>> 16) & 255),
										);
										out = (0xff000000 | (b << 16) | (g << 8) | r) >>> 0;
									} else {
										const dstA = da * inv255;
										const sumA = srcA + dstA;
										const outA = sumA > 1 ? 1 : sumA;
										const invOutA = 1 / outA;
										const r = clampByte(
											((sp & 255) * srcA + (dp & 255) * dstA) * invOutA,
										);
										const g = clampByte(
											(((sp >>> 8) & 255) * srcA + ((dp >>> 8) & 255) * dstA) *
												invOutA,
										);
										const b = clampByte(
											(((sp >>> 16) & 255) * srcA +
												((dp >>> 16) & 255) * dstA) *
												invOutA,
										);
										out =
											((clampByte(outA * 255) << 24) |
												(b << 16) |
												(g << 8) |
												r) >>>
											0;
									}
									prevSp = sp;
									prevDp = dp;
									prevOut = out;
									dstU32[di] = out;
								}
								srcRowPx += imgW;
								dstRowPx += cw;
							}
							return;
						}
						if (globalAlpha === 1) {
							if (!clipMask) {
								let prevSp = 0;
								let prevDp = 0;
								let prevOut = 0;
								for (let row = clipY0; row < clipY1; row++) {
									for (let col = 0; col < copyW; col++) {
										const sp = srcU32[srcRowPx + col];
										const sa = sp >>> 24;
										if (sa === 0) continue;
										const di = dstRowPx + col;
										if (sa === 255) {
											dstU32[di] = sp;
											continue;
										}
										const dp = dstU32[di];
										const da = dp >>> 24;
										if (da === 0) {
											dstU32[di] = sp;
											continue;
										}
										if (sp === prevSp && dp === prevDp) {
											dstU32[di] = prevOut;
											continue;
										}
										let out: number;
										if (da === 255) {
											const invSa = 255 - sa;
											const r =
												(((sp & 255) * sa + (dp & 255) * invSa + 127) * 257) >>>
												16;
											const g =
												((((sp >>> 8) & 255) * sa +
													((dp >>> 8) & 255) * invSa +
													127) *
													257) >>>
												16;
											const b =
												((((sp >>> 16) & 255) * sa +
													((dp >>> 16) & 255) * invSa +
													127) *
													257) >>>
												16;
											out = (0xff000000 | (b << 16) | (g << 8) | r) >>> 0;
										} else {
											const srcA = sa * (1 / 255);
											const dstA = da * (1 / 255);
											const invSrcA = 1 - srcA;
											const dstW = dstA * invSrcA;
											const outA = srcA + dstW;
											const invOutA = 1 / outA;
											const r = clampByte(
												((sp & 255) * srcA + (dp & 255) * dstW) * invOutA,
											);
											const g = clampByte(
												(((sp >>> 8) & 255) * srcA +
													((dp >>> 8) & 255) * dstW) *
													invOutA,
											);
											const b = clampByte(
												(((sp >>> 16) & 255) * srcA +
													((dp >>> 16) & 255) * dstW) *
													invOutA,
											);
											out =
												((clampByte(outA * 255) << 24) |
													(b << 16) |
													(g << 8) |
													r) >>>
												0;
										}
										prevSp = sp;
										prevDp = dp;
										prevOut = out;
										dstU32[di] = out;
									}
									srcRowPx += imgW;
									dstRowPx += cw;
								}
							} else {
								for (let row = clipY0; row < clipY1; row++) {
									for (let col = 0; col < copyW; col++) {
										const di = dstRowPx + col;
										if (clipMask[di] === 0) continue;
										const sp = srcU32[srcRowPx + col];
										const sa = sp >>> 24;
										if (sa === 0) continue;
										if (sa === 255) {
											dstU32[di] = sp;
											continue;
										}
										const dp = dstU32[di];
										const da = dp >>> 24;
										if (da === 0) {
											dstU32[di] = sp;
										} else if (da === 255) {
											const srcA = sa / 255;
											const invSrcA = 1 - srcA;
											const r =
												((sp & 255) * srcA + (dp & 255) * invSrcA + 0.5) | 0;
											const g =
												(((sp >>> 8) & 255) * srcA +
													((dp >>> 8) & 255) * invSrcA +
													0.5) |
												0;
											const b =
												(((sp >>> 16) & 255) * srcA +
													((dp >>> 16) & 255) * invSrcA +
													0.5) |
												0;
											dstU32[di] =
												(0xff000000 | (b << 16) | (g << 8) | r) >>> 0;
										} else {
											const srcA = sa / 255;
											const dstA = da / 255;
											const invSrcA = 1 - srcA;
											const outA = srcA + dstA * invSrcA;
											const invOutA = 1 / outA;
											const dstW = dstA * invSrcA;
											const r = clampByte(
												((sp & 255) * srcA + (dp & 255) * dstW) * invOutA,
											);
											const g = clampByte(
												(((sp >>> 8) & 255) * srcA +
													((dp >>> 8) & 255) * dstW) *
													invOutA,
											);
											const b = clampByte(
												(((sp >>> 16) & 255) * srcA +
													((dp >>> 16) & 255) * dstW) *
													invOutA,
											);
											dstU32[di] =
												((clampByte(outA * 255) << 24) |
													(b << 16) |
													(g << 8) |
													r) >>>
												0;
										}
									}
									srcRowPx += imgW;
									dstRowPx += cw;
								}
							}
						} else {
							const invGa = 1 - globalAlpha;
							const gaInv255 = globalAlpha * (1 / 255);
							const inv255 = 1 / 255;
							let prevSp = 0;
							let prevDp = 0;
							let prevOut = 0;
							for (let row = clipY0; row < clipY1; row++) {
								for (let col = 0; col < copyW; col++) {
									if (clipMask && clipMask[dstRowPx + col] === 0) continue;
									const si = srcRowPx + col;
									const sp = srcU32[si];
									const sa = sp >>> 24;
									if (sa === 0) continue;
									const di = dstRowPx + col;
									const dp = dstU32[di];
									if (sp === prevSp && dp === prevDp) {
										dstU32[di] = prevOut;
										continue;
									}
									const da = dp >>> 24;
									let out: number;
									if (sa === 255 && da === 255) {
										const r =
											((sp & 255) * globalAlpha + (dp & 255) * invGa + 0.5) | 0;
										const g =
											(((sp >>> 8) & 255) * globalAlpha +
												((dp >>> 8) & 255) * invGa +
												0.5) |
											0;
										const b =
											(((sp >>> 16) & 255) * globalAlpha +
												((dp >>> 16) & 255) * invGa +
												0.5) |
											0;
										out = ((255 << 24) | (b << 16) | (g << 8) | r) >>> 0;
									} else if (da === 0) {
										const srcA = sa * gaInv255;
										out =
											((clampByte(srcA * 255) << 24) | (sp & 0xffffff)) >>> 0;
									} else {
										const srcA = sa * gaInv255;
										const dstA = da * inv255;
										const invSrcA = 1 - srcA;
										const dstW = dstA * invSrcA;
										const outA = srcA + dstW;
										const invOutA = 1 / outA;
										const r = clampByte(
											((sp & 255) * srcA + (dp & 255) * dstW) * invOutA,
										);
										const g = clampByte(
											(((sp >>> 8) & 255) * srcA + ((dp >>> 8) & 255) * dstW) *
												invOutA,
										);
										const b = clampByte(
											(((sp >>> 16) & 255) * srcA +
												((dp >>> 16) & 255) * dstW) *
												invOutA,
										);
										out =
											((clampByte(outA * 255) << 24) |
												(b << 16) |
												(g << 8) |
												r) >>>
											0;
									}
									prevSp = sp;
									prevDp = dp;
									prevOut = out;
									dstU32[di] = out;
								}
								srcRowPx += imgW;
								dstRowPx += cw;
							}
						}
						return;
					}
					if (!clipMask && globalAlpha === 1) {
						const srcStride = imgW * 4;
						const dstStride = cw * 4;
						let srcRowOff = (sy + clipY0) * srcStride + (sx + clipX0) * 4;
						let dstRowOff = (tdy + clipY0) * dstStride + (tdx + clipX0) * 4;
						for (let row = clipY0; row < clipY1; row++) {
							let sOff = srcRowOff;
							let dOff = dstRowOff;
							for (let col = 0; col < copyW; col++) {
								const sa = srcBuf[sOff + 3];
								if (sa === 255 || (sa !== 0 && dstBuf[dOff + 3] === 0)) {
									dstBuf[dOff] = srcBuf[sOff];
									dstBuf[dOff + 1] = srcBuf[sOff + 1];
									dstBuf[dOff + 2] = srcBuf[sOff + 2];
									dstBuf[dOff + 3] = sa;
								} else if (sa !== 0) {
									const srcA = sa / 255;
									const dstA = dstBuf[dOff + 3] / 255;
									const invSrcA = 1 - srcA;
									const outA = srcA + dstA * invSrcA;
									const invOutA = 1 / outA;
									const dstW = dstA * invSrcA;
									dstBuf[dOff] = clampByte(
										(srcBuf[sOff] * srcA + dstBuf[dOff] * dstW) * invOutA,
									);
									dstBuf[dOff + 1] = clampByte(
										(srcBuf[sOff + 1] * srcA + dstBuf[dOff + 1] * dstW) *
											invOutA,
									);
									dstBuf[dOff + 2] = clampByte(
										(srcBuf[sOff + 2] * srcA + dstBuf[dOff + 2] * dstW) *
											invOutA,
									);
									dstBuf[dOff + 3] = clampByte(outA * 255);
								}
								sOff += 4;
								dOff += 4;
							}
							srcRowOff += srcStride;
							dstRowOff += dstStride;
						}
						return;
					}
				}
			} else {
				return;
			}
		}
		const dstBufScaled = this.canvas.getPixelBuffer();
		if (
			((drawOp === 'source-over' && globalAlpha > 0 && globalAlpha <= 1) ||
				(drawOp === 'copy' && globalAlpha > 0 && globalAlpha <= 1) ||
				((drawOp === 'destination-out' ||
					drawOp === 'destination-in' ||
					drawOp === 'lighter' ||
					drawOp === 'destination-over' ||
					drawOp === 'source-in' ||
					drawOp === 'source-out' ||
					drawOp === 'source-atop' ||
					drawOp === 'destination-atop' ||
					drawOp === 'xor' ||
					drawOp === 'multiply' ||
					drawOp === 'screen' ||
					drawOp === 'darken' ||
					drawOp === 'lighten' ||
					drawOp === 'overlay' ||
					drawOp === 'color-dodge' ||
					drawOp === 'color-burn' ||
					drawOp === 'hard-light' ||
					drawOp === 'soft-light' ||
					drawOp === 'difference' ||
					drawOp === 'exclusion' ||
					drawOp === 'hue' ||
					drawOp === 'saturation' ||
					drawOp === 'color' ||
					drawOp === 'luminosity') &&
					globalAlpha > 0 &&
					globalAlpha <= 1)) &&
			m[1] === 0 &&
			m[2] === 0 &&
			m[0] !== 0 &&
			m[3] !== 0 &&
			IS_LITTLE_ENDIAN &&
			srcBuf !== dstBufScaled &&
			(srcBuf.byteOffset & 3) === 0 &&
			(srcBuf.byteLength & 3) === 0 &&
			(dstBufScaled.byteOffset & 3) === 0 &&
			(dstBufScaled.byteLength & 3) === 0
		) {
			const tdx = dx * m[0] + m[4];
			const tdy = dy * m[3] + m[5];
			const tdw = dw * m[0];
			const tdh = dh * m[3];
			let minX = Math.max(0, Math.floor(Math.min(tdx, tdx + tdw)));
			let maxX = Math.min(cw - 1, Math.ceil(Math.max(tdx, tdx + tdw)));
			let minY = Math.max(0, Math.floor(Math.min(tdy, tdy + tdh)));
			let maxY = Math.min(ch - 1, Math.ceil(Math.max(tdy, tdy + tdh)));
			if (clipRect) {
				if (clipRect[0] > minX) minX = clipRect[0];
				if (clipRect[1] > minY) minY = clipRect[1];
				if (clipRect[2] < maxX) maxX = clipRect[2];
				if (clipRect[3] < maxY) maxY = clipRect[3];
			}
			if (minX <= maxX && minY <= maxY) {
				const spanW = maxX - minX + 1;
				const ixLut = new Int32Array(spanW);
				for (let col = 0; col < spanW; col++) {
					const u = (minX + col + 0.5 - tdx) / tdw;
					if (u < 0 || u >= 1) {
						ixLut[col] = -1;
						continue;
					}
					const ix = Math.floor(sx + u * sw);
					ixLut[col] = ix >= 0 && ix < imgW ? ix : -1;
				}
				const srcU32 = new Uint32Array(
					srcBuf.buffer,
					srcBuf.byteOffset,
					srcBuf.byteLength >>> 2,
				);
				const dstU32 = new Uint32Array(
					dstBufScaled.buffer,
					dstBufScaled.byteOffset,
					dstBufScaled.byteLength >>> 2,
				);
				if (
					drawOp === 'hue' ||
					drawOp === 'saturation' ||
					drawOp === 'color' ||
					drawOp === 'luminosity'
				) {
					const gaInv255 = globalAlpha * (1 / 255);
					const inv255 = 1 / 255;
					const invTdh = 1 / tdh;
					let prevSp = 0;
					let prevDp = 0;
					let prevOut = 0;
					for (let py = minY; py <= maxY; py++) {
						const v = (py + 0.5 - tdy) * invTdh;
						if (v < 0 || v >= 1) continue;
						const iy = Math.floor(sy + v * sh);
						if (iy < 0 || iy >= imgH) continue;
						const srcRowPx = iy * imgW;
						const dstRowPx = py * cw + minX;
						for (let col = 0; col < spanW; col++) {
							const di = dstRowPx + col;
							if (clipMask && clipMask[di] === 0) continue;
							const ix = ixLut[col];
							if (ix < 0) continue;
							const dp = dstU32[di];
							const da = dp >>> 24;
							const sp = srcU32[srcRowPx + ix];
							const sa = sp >>> 24;
							if (sa === 0) {
								if (da === 0) dstU32[di] = 0;
								continue;
							}
							if (sp === prevSp && dp === prevDp) {
								dstU32[di] = prevOut;
								continue;
							}
							const srcA = sa * gaInv255;
							if (da === 0) {
								const out =
									((clampByte(srcA * 255) << 24) | (sp & 0x00ffffff)) >>> 0;
								prevSp = sp;
								prevDp = dp;
								prevOut = out;
								dstU32[di] = out;
								continue;
							}
							const sr = sp & 255;
							const sg = (sp >>> 8) & 255;
							const sb = (sp >>> 16) & 255;
							const dr = dp & 255;
							const dg = (dp >>> 8) & 255;
							const db = (dp >>> 16) & 255;
							const srN = sr * inv255;
							const sgN = sg * inv255;
							const sbN = sb * inv255;
							const drN = dr * inv255;
							const dgN = dg * inv255;
							const dbN = db * inv255;
							let r0 = 0;
							let g0 = 0;
							let b0 = 0;
							let targetLum = 0.3 * drN + 0.59 * dgN + 0.11 * dbN;
							if (drawOp === 'hue' || drawOp === 'saturation') {
								const isHue = drawOp === 'hue';
								const cR = isHue ? srN : drN;
								const cG = isHue ? sgN : dgN;
								const cB = isHue ? sbN : dbN;
								const sat = isHue
									? Math.max(drN, dgN, dbN) - Math.min(drN, dgN, dbN)
									: Math.max(srN, sgN, sbN) - Math.min(srN, sgN, sbN);
								let lo = 0;
								let mid = 1;
								let hi = 2;
								let vLo = cR;
								let vMid = cG;
								let vHi = cB;
								if (vMid < vLo) {
									const ti = lo;
									lo = mid;
									mid = ti;
									const tv = vLo;
									vLo = vMid;
									vMid = tv;
								}
								if (vHi < vMid) {
									const ti = mid;
									mid = hi;
									hi = ti;
									const tv = vMid;
									vMid = vHi;
									vHi = tv;
									if (vMid < vLo) {
										mid = lo;
										const tv2 = vLo;
										vLo = vMid;
										vMid = tv2;
									}
								}
								if (vHi > vLo) {
									const midVal = ((vMid - vLo) * sat) / (vHi - vLo);
									if (mid === 0) r0 = midVal;
									else if (mid === 1) g0 = midVal;
									else b0 = midVal;
									if (hi === 0) r0 = sat;
									else if (hi === 1) g0 = sat;
									else b0 = sat;
								}
							} else if (drawOp === 'color') {
								r0 = srN;
								g0 = sgN;
								b0 = sbN;
							} else {
								r0 = drN;
								g0 = dgN;
								b0 = dbN;
								targetLum = 0.3 * srN + 0.59 * sgN + 0.11 * sbN;
							}
							const d = targetLum - (0.3 * r0 + 0.59 * g0 + 0.11 * b0);
							let cr = r0 + d;
							let cg = g0 + d;
							let cb = b0 + d;
							const l = 0.3 * cr + 0.59 * cg + 0.11 * cb;
							const n = Math.min(cr, cg, cb);
							const xMax = Math.max(cr, cg, cb);
							if (n < 0) {
								const denom = l - n;
								cr = l + ((cr - l) * l) / denom;
								cg = l + ((cg - l) * l) / denom;
								cb = l + ((cb - l) * l) / denom;
							}
							if (xMax > 1) {
								const denom = xMax - l;
								cr = l + ((cr - l) * (1 - l)) / denom;
								cg = l + ((cg - l) * (1 - l)) / denom;
								cb = l + ((cb - l) * (1 - l)) / denom;
							}
							const br = clampUnit(cr) * 255;
							const bg = clampUnit(cg) * 255;
							const bb = clampUnit(cb) * 255;
							const invSrcA = 1 - srcA;
							let out: number;
							if (da === 255) {
								const r = clampByte(invSrcA * dr + srcA * br);
								const g = clampByte(invSrcA * dg + srcA * bg);
								const b = clampByte(invSrcA * db + srcA * bb);
								out = (0xff000000 | (b << 16) | (g << 8) | r) >>> 0;
							} else {
								const dstA = da * inv255;
								const kBoth = srcA * dstA;
								const outA = srcA + dstA - kBoth;
								if (outA <= 0) {
									dstU32[di] = 0;
									continue;
								}
								const invOutA = 1 / outA;
								const kSrc = srcA * (1 - dstA);
								const kDst = dstA * invSrcA;
								const r = clampByte(
									(kSrc * sr + kDst * dr + kBoth * br) * invOutA,
								);
								const g = clampByte(
									(kSrc * sg + kDst * dg + kBoth * bg) * invOutA,
								);
								const b = clampByte(
									(kSrc * sb + kDst * db + kBoth * bb) * invOutA,
								);
								out =
									((clampByte(outA * 255) << 24) | (b << 16) | (g << 8) | r) >>>
									0;
							}
							prevSp = sp;
							prevDp = dp;
							prevOut = out;
							dstU32[di] = out;
						}
					}
					return;
				}
				if (
					drawOp === 'multiply' ||
					drawOp === 'screen' ||
					drawOp === 'darken' ||
					drawOp === 'lighten' ||
					drawOp === 'overlay' ||
					drawOp === 'color-dodge' ||
					drawOp === 'color-burn' ||
					drawOp === 'hard-light' ||
					drawOp === 'soft-light' ||
					drawOp === 'difference' ||
					drawOp === 'exclusion'
				) {
					this._drawImageScaledSepBlend(
						drawOp,
						srcU32,
						dstU32,
						imgW,
						imgH,
						cw,
						minX,
						minY,
						maxY,
						spanW,
						ixLut,
						tdy,
						tdh,
						sy,
						sh,
						globalAlpha,
						clipMask,
					);
					return;
				}
				if (drawOp === 'destination-atop') {
					const gaInv255 = globalAlpha * (1 / 255);
					const inv255 = 1 / 255;
					const invTdh = 1 / tdh;
					let prevSp = 0;
					let prevDp = 0;
					let prevOut = 0;
					for (let py = minY; py <= maxY; py++) {
						const v = (py + 0.5 - tdy) * invTdh;
						if (v < 0 || v >= 1) continue;
						const iy = Math.floor(sy + v * sh);
						if (iy < 0 || iy >= imgH) continue;
						const srcRowPx = iy * imgW;
						const dstRowPx = py * cw + minX;
						for (let col = 0; col < spanW; col++) {
							const di = dstRowPx + col;
							if (clipMask && clipMask[di] === 0) continue;
							const ix = ixLut[col];
							if (ix < 0) continue;
							const sp = srcU32[srcRowPx + ix];
							const sa = sp >>> 24;
							if (sa === 0) {
								dstU32[di] = 0;
								continue;
							}
							const dp = dstU32[di];
							if (sp === prevSp && dp === prevDp) {
								dstU32[di] = prevOut;
								continue;
							}
							const saByte = clampByte(sa * gaInv255 * 255);
							const da = dp >>> 24;
							let out: number;
							if (da === 0) {
								out = ((saByte << 24) | (sp & 0x00ffffff)) >>> 0;
							} else if (da === 255) {
								out = ((saByte << 24) | (dp & 0x00ffffff)) >>> 0;
							} else {
								const dstA = da * inv255;
								const invDstA = 1 - dstA;
								const r = clampByte((sp & 255) * invDstA + (dp & 255) * dstA);
								const g = clampByte(
									((sp >>> 8) & 255) * invDstA + ((dp >>> 8) & 255) * dstA,
								);
								const b = clampByte(
									((sp >>> 16) & 255) * invDstA + ((dp >>> 16) & 255) * dstA,
								);
								out = ((saByte << 24) | (b << 16) | (g << 8) | r) >>> 0;
							}
							prevSp = sp;
							prevDp = dp;
							prevOut = out;
							dstU32[di] = out;
						}
					}
					return;
				}
				if (drawOp === 'xor') {
					const gaInv255 = globalAlpha * (1 / 255);
					const inv255 = 1 / 255;
					const invTdh = 1 / tdh;
					let prevSp = 0;
					let prevDp = 0;
					let prevOut = 0;
					for (let py = minY; py <= maxY; py++) {
						const v = (py + 0.5 - tdy) * invTdh;
						if (v < 0 || v >= 1) continue;
						const iy = Math.floor(sy + v * sh);
						if (iy < 0 || iy >= imgH) continue;
						const srcRowPx = iy * imgW;
						const dstRowPx = py * cw + minX;
						for (let col = 0; col < spanW; col++) {
							const di = dstRowPx + col;
							if (clipMask && clipMask[di] === 0) continue;
							const ix = ixLut[col];
							if (ix < 0) continue;
							const dp = dstU32[di];
							const da = dp >>> 24;
							const sp = srcU32[srcRowPx + ix];
							const sa = sp >>> 24;
							if (sa === 0) {
								if (da === 0) dstU32[di] = 0;
								continue;
							}
							if (sp === prevSp && dp === prevDp) {
								dstU32[di] = prevOut;
								continue;
							}
							const srcA = sa * gaInv255;
							const invSrcA = 1 - srcA;
							let out: number;
							if (da === 0) {
								out = ((clampByte(srcA * 255) << 24) | (sp & 0x00ffffff)) >>> 0;
							} else if (da === 255) {
								out =
									invSrcA <= 0
										? 0
										: ((clampByte(invSrcA * 255) << 24) | (dp & 0x00ffffff)) >>>
											0;
							} else {
								const dstA = da * inv255;
								const wSrc = srcA * (1 - dstA);
								const wDst = dstA * invSrcA;
								const outA = clampUnit(wSrc + wDst);
								if (outA <= 0) {
									out = 0;
								} else {
									const invOutA = 1 / outA;
									const r = clampByte(
										((sp & 255) * wSrc + (dp & 255) * wDst) * invOutA,
									);
									const g = clampByte(
										(((sp >>> 8) & 255) * wSrc + ((dp >>> 8) & 255) * wDst) *
											invOutA,
									);
									const b = clampByte(
										(((sp >>> 16) & 255) * wSrc + ((dp >>> 16) & 255) * wDst) *
											invOutA,
									);
									out =
										((clampByte(outA * 255) << 24) |
											(b << 16) |
											(g << 8) |
											r) >>>
										0;
								}
							}
							prevSp = sp;
							prevDp = dp;
							prevOut = out;
							dstU32[di] = out;
						}
					}
					return;
				}
				if (drawOp === 'source-in') {
					for (let py = minY; py <= maxY; py++) {
						const v = (py + 0.5 - tdy) / tdh;
						if (v < 0 || v >= 1) continue;
						const iy = Math.floor(sy + v * sh);
						if (iy < 0 || iy >= imgH) continue;
						const srcRowPx = iy * imgW;
						const dstRowPx = py * cw + minX;
						for (let col = 0; col < spanW; col++) {
							const di = dstRowPx + col;
							if (clipMask && clipMask[di] === 0) continue;
							const ix = ixLut[col];
							if (ix < 0) continue;
							const dp = dstU32[di];
							const da = dp >>> 24;
							if (da === 0) {
								dstU32[di] = 0;
								continue;
							}
							const sp = srcU32[srcRowPx + ix];
							const sa = sp >>> 24;
							if (sa === 0) {
								dstU32[di] = 0;
								continue;
							}
							const srcA = (sa / 255) * globalAlpha;
							if (da === 255) {
								dstU32[di] =
									((clampByte(srcA * 255) << 24) | (sp & 0x00ffffff)) >>> 0;
							} else {
								const na = clampByte(srcA * da);
								dstU32[di] = ((na << 24) | (sp & 0x00ffffff)) >>> 0;
							}
						}
					}
					return;
				}
				if (drawOp === 'source-out') {
					for (let py = minY; py <= maxY; py++) {
						const v = (py + 0.5 - tdy) / tdh;
						if (v < 0 || v >= 1) continue;
						const iy = Math.floor(sy + v * sh);
						if (iy < 0 || iy >= imgH) continue;
						const srcRowPx = iy * imgW;
						const dstRowPx = py * cw + minX;
						for (let col = 0; col < spanW; col++) {
							const di = dstRowPx + col;
							if (clipMask && clipMask[di] === 0) continue;
							const ix = ixLut[col];
							if (ix < 0) continue;
							const dp = dstU32[di];
							const da = dp >>> 24;
							if (da === 255) {
								dstU32[di] = 0;
								continue;
							}
							const sp = srcU32[srcRowPx + ix];
							const sa = sp >>> 24;
							if (sa === 0) {
								dstU32[di] = 0;
								continue;
							}
							const srcA = (sa / 255) * globalAlpha;
							if (da === 0) {
								dstU32[di] =
									((clampByte(srcA * 255) << 24) | (sp & 0x00ffffff)) >>> 0;
							} else {
								const na = clampByte(srcA * (1 - da / 255) * 255);
								dstU32[di] = ((na << 24) | (sp & 0x00ffffff)) >>> 0;
							}
						}
					}
					return;
				}
				if (drawOp === 'source-atop') {
					const gaInv255 = globalAlpha * (1 / 255);
					const invTdh = 1 / tdh;
					let prevSp = 0;
					let prevDp = 0;
					let prevOut = 0;
					for (let py = minY; py <= maxY; py++) {
						const v = (py + 0.5 - tdy) * invTdh;
						if (v < 0 || v >= 1) continue;
						const iy = Math.floor(sy + v * sh);
						if (iy < 0 || iy >= imgH) continue;
						const srcRowPx = iy * imgW;
						const dstRowPx = py * cw + minX;
						for (let col = 0; col < spanW; col++) {
							const di = dstRowPx + col;
							if (clipMask && clipMask[di] === 0) continue;
							const ix = ixLut[col];
							if (ix < 0) continue;
							const dp = dstU32[di];
							const da = dp >>> 24;
							if (da === 0) {
								dstU32[di] = 0;
								continue;
							}
							const sp = srcU32[srcRowPx + ix];
							const sa = sp >>> 24;
							if (sa === 0) continue;
							if (sp === prevSp && dp === prevDp) {
								dstU32[di] = prevOut;
								continue;
							}
							const srcA = sa * gaInv255;
							let out: number;
							if (srcA === 1) {
								out = ((da << 24) | (sp & 0x00ffffff)) >>> 0;
							} else {
								const invSrcA = 1 - srcA;
								const r = clampByte((sp & 255) * srcA + (dp & 255) * invSrcA);
								const g = clampByte(
									((sp >>> 8) & 255) * srcA + ((dp >>> 8) & 255) * invSrcA,
								);
								const b = clampByte(
									((sp >>> 16) & 255) * srcA + ((dp >>> 16) & 255) * invSrcA,
								);
								out = ((da << 24) | (b << 16) | (g << 8) | r) >>> 0;
							}
							prevSp = sp;
							prevDp = dp;
							prevOut = out;
							dstU32[di] = out;
						}
					}
					return;
				}
				if (drawOp === 'lighter') {
					const gaInv255 = globalAlpha * (1 / 255);
					const inv255 = 1 / 255;
					const invTdh = 1 / tdh;
					let prevSp = 0;
					let prevDp = 0;
					let prevOut = 0;
					for (let py = minY; py <= maxY; py++) {
						const v = (py + 0.5 - tdy) * invTdh;
						if (v < 0 || v >= 1) continue;
						const iy = Math.floor(sy + v * sh);
						if (iy < 0 || iy >= imgH) continue;
						const srcRowPx = iy * imgW;
						const dstRowPx = py * cw + minX;
						for (let col = 0; col < spanW; col++) {
							const di = dstRowPx + col;
							if (clipMask && clipMask[di] === 0) continue;
							const ix = ixLut[col];
							if (ix < 0) continue;
							const sp = srcU32[srcRowPx + ix];
							const sa = sp >>> 24;
							const dp = dstU32[di];
							const da = dp >>> 24;
							if (sa === 0) {
								if (da === 0) dstU32[di] = 0;
								continue;
							}
							if (sp === prevSp && dp === prevDp) {
								dstU32[di] = prevOut;
								continue;
							}
							const srcA = sa * gaInv255;
							let out: number;
							if (da === 0) {
								out = ((clampByte(srcA * 255) << 24) | (sp & 0x00ffffff)) >>> 0;
							} else if (da === 255) {
								const r = clampByte((sp & 255) * srcA + (dp & 255));
								const g = clampByte(
									((sp >>> 8) & 255) * srcA + ((dp >>> 8) & 255),
								);
								const b = clampByte(
									((sp >>> 16) & 255) * srcA + ((dp >>> 16) & 255),
								);
								out = (0xff000000 | (b << 16) | (g << 8) | r) >>> 0;
							} else {
								const dstA = da * inv255;
								const sumA = srcA + dstA;
								const outA = sumA > 1 ? 1 : sumA;
								const invOutA = 1 / outA;
								const r = clampByte(
									((sp & 255) * srcA + (dp & 255) * dstA) * invOutA,
								);
								const g = clampByte(
									(((sp >>> 8) & 255) * srcA + ((dp >>> 8) & 255) * dstA) *
										invOutA,
								);
								const b = clampByte(
									(((sp >>> 16) & 255) * srcA + ((dp >>> 16) & 255) * dstA) *
										invOutA,
								);
								out =
									((clampByte(outA * 255) << 24) | (b << 16) | (g << 8) | r) >>>
									0;
							}
							prevSp = sp;
							prevDp = dp;
							prevOut = out;
							dstU32[di] = out;
						}
					}
					return;
				}
				if (drawOp === 'destination-over') {
					for (let py = minY; py <= maxY; py++) {
						const v = (py + 0.5 - tdy) / tdh;
						if (v < 0 || v >= 1) continue;
						const iy = Math.floor(sy + v * sh);
						if (iy < 0 || iy >= imgH) continue;
						const srcRowPx = iy * imgW;
						const dstRowPx = py * cw + minX;
						for (let col = 0; col < spanW; col++) {
							const di = dstRowPx + col;
							if (clipMask && clipMask[di] === 0) continue;
							const ix = ixLut[col];
							if (ix < 0) continue;
							const dp = dstU32[di];
							const da = dp >>> 24;
							if (da === 255) continue;
							const sp = srcU32[srcRowPx + ix];
							const sa = sp >>> 24;
							if (sa === 0) {
								if (da === 0) dstU32[di] = 0;
								continue;
							}
							const srcA = (sa / 255) * globalAlpha;
							if (da === 0) {
								dstU32[di] =
									((clampByte(srcA * 255) << 24) | (sp & 0x00ffffff)) >>> 0;
							} else {
								const dstA = da / 255;
								const wSrc = srcA * (1 - dstA);
								const outA = wSrc + dstA;
								const r = clampByte(
									((sp & 255) * wSrc + (dp & 255) * dstA) / outA,
								);
								const g = clampByte(
									(((sp >>> 8) & 255) * wSrc + ((dp >>> 8) & 255) * dstA) /
										outA,
								);
								const b = clampByte(
									(((sp >>> 16) & 255) * wSrc + ((dp >>> 16) & 255) * dstA) /
										outA,
								);
								dstU32[di] =
									((clampByte(outA * 255) << 24) | (b << 16) | (g << 8) | r) >>>
									0;
							}
						}
					}
					return;
				}
				if (drawOp === 'copy') {
					if (globalAlpha === 1) {
						for (let py = minY; py <= maxY; py++) {
							const v = (py + 0.5 - tdy) / tdh;
							if (v < 0 || v >= 1) continue;
							const iy = Math.floor(sy + v * sh);
							if (iy < 0 || iy >= imgH) continue;
							const srcRowPx = iy * imgW;
							const dstRowPx = py * cw + minX;
							for (let col = 0; col < spanW; col++) {
								if (clipMask && clipMask[dstRowPx + col] === 0) continue;
								const ix = ixLut[col];
								if (ix < 0) continue;
								dstU32[dstRowPx + col] = srcU32[srcRowPx + ix];
							}
						}
					} else {
						for (let py = minY; py <= maxY; py++) {
							const v = (py + 0.5 - tdy) / tdh;
							if (v < 0 || v >= 1) continue;
							const iy = Math.floor(sy + v * sh);
							if (iy < 0 || iy >= imgH) continue;
							const srcRowPx = iy * imgW;
							const dstRowPx = py * cw + minX;
							for (let col = 0; col < spanW; col++) {
								if (clipMask && clipMask[dstRowPx + col] === 0) continue;
								const ix = ixLut[col];
								if (ix < 0) continue;
								const sp = srcU32[srcRowPx + ix];
								const sa = sp >>> 24;
								const na = clampByte((sa / 255) * globalAlpha * 255);
								dstU32[dstRowPx + col] = ((na << 24) | (sp & 0x00ffffff)) >>> 0;
							}
						}
					}
					return;
				}
				if (drawOp === 'destination-out') {
					for (let py = minY; py <= maxY; py++) {
						const v = (py + 0.5 - tdy) / tdh;
						if (v < 0 || v >= 1) continue;
						const iy = Math.floor(sy + v * sh);
						if (iy < 0 || iy >= imgH) continue;
						const srcRowPx = iy * imgW;
						const dstRowPx = py * cw + minX;
						for (let col = 0; col < spanW; col++) {
							const di = dstRowPx + col;
							if (clipMask && clipMask[di] === 0) continue;
							const ix = ixLut[col];
							if (ix < 0) continue;
							const sp = srcU32[srcRowPx + ix];
							const sa = sp >>> 24;
							const dp = dstU32[di];
							const da = dp >>> 24;
							if (sa === 0) {
								if (da === 0) dstU32[di] = 0;
								continue;
							}
							if (da === 0) {
								dstU32[di] = 0;
								continue;
							}
							const keep = 1 - (sa / 255) * globalAlpha;
							if (keep <= 0) {
								dstU32[di] = 0;
							} else {
								const na = clampByte(da * keep);
								dstU32[di] = ((na << 24) | (dp & 0x00ffffff)) >>> 0;
							}
						}
					}
					return;
				}
				if (drawOp === 'destination-in') {
					for (let py = minY; py <= maxY; py++) {
						const v = (py + 0.5 - tdy) / tdh;
						if (v < 0 || v >= 1) continue;
						const iy = Math.floor(sy + v * sh);
						if (iy < 0 || iy >= imgH) continue;
						const srcRowPx = iy * imgW;
						const dstRowPx = py * cw + minX;
						for (let col = 0; col < spanW; col++) {
							const di = dstRowPx + col;
							if (clipMask && clipMask[di] === 0) continue;
							const ix = ixLut[col];
							if (ix < 0) continue;
							const sp = srcU32[srcRowPx + ix];
							const sa = sp >>> 24;
							const dp = dstU32[di];
							const da = dp >>> 24;
							if (da === 0 || sa === 0) {
								dstU32[di] = 0;
								continue;
							}
							const srcA = (sa / 255) * globalAlpha;
							if (srcA === 1) continue;
							const na = clampByte(da * srcA);
							dstU32[di] = ((na << 24) | (dp & 0x00ffffff)) >>> 0;
						}
					}
					return;
				}
				if (globalAlpha === 1) {
					this._drawImageScaledSourceOverGa1(
						srcU32,
						dstU32,
						imgW,
						imgH,
						cw,
						minX,
						minY,
						maxY,
						spanW,
						ixLut,
						tdy,
						tdh,
						sy,
						sh,
						clipMask,
					);
				} else {
					const invGa = 1 - globalAlpha;
					const gaInv255 = globalAlpha * (1 / 255);
					const inv255 = 1 / 255;
					const invTdh = 1 / tdh;
					let prevSp = 0;
					let prevDp = 0;
					let prevOut = 0;
					for (let py = minY; py <= maxY; py++) {
						const v = (py + 0.5 - tdy) * invTdh;
						if (v < 0 || v >= 1) continue;
						const iy = Math.floor(sy + v * sh);
						if (iy < 0 || iy >= imgH) continue;
						const srcRowPx = iy * imgW;
						const dstRowPx = py * cw + minX;
						for (let col = 0; col < spanW; col++) {
							if (clipMask && clipMask[dstRowPx + col] === 0) continue;
							const ix = ixLut[col];
							if (ix < 0) continue;
							const sp = srcU32[srcRowPx + ix];
							const sa = sp >>> 24;
							if (sa === 0) continue;
							const di = dstRowPx + col;
							const dp = dstU32[di];
							if (sp === prevSp && dp === prevDp) {
								dstU32[di] = prevOut;
								continue;
							}
							const da = dp >>> 24;
							let out: number;
							if (sa === 255 && da === 255) {
								const r =
									((sp & 255) * globalAlpha + (dp & 255) * invGa + 0.5) | 0;
								const g =
									(((sp >>> 8) & 255) * globalAlpha +
										((dp >>> 8) & 255) * invGa +
										0.5) |
									0;
								const b =
									(((sp >>> 16) & 255) * globalAlpha +
										((dp >>> 16) & 255) * invGa +
										0.5) |
									0;
								out = ((255 << 24) | (b << 16) | (g << 8) | r) >>> 0;
							} else if (da === 0) {
								const srcA = sa * gaInv255;
								out = ((clampByte(srcA * 255) << 24) | (sp & 0xffffff)) >>> 0;
							} else {
								const srcA = sa * gaInv255;
								const dstA = da * inv255;
								const invSrcA = 1 - srcA;
								const dstW = dstA * invSrcA;
								const outA = srcA + dstW;
								const invOutA = 1 / outA;
								const r = clampByte(
									((sp & 255) * srcA + (dp & 255) * dstW) * invOutA,
								);
								const g = clampByte(
									(((sp >>> 8) & 255) * srcA + ((dp >>> 8) & 255) * dstW) *
										invOutA,
								);
								const b = clampByte(
									(((sp >>> 16) & 255) * srcA + ((dp >>> 16) & 255) * dstW) *
										invOutA,
								);
								out =
									((clampByte(outA * 255) << 24) | (b << 16) | (g << 8) | r) >>>
									0;
							}
							prevSp = sp;
							prevDp = dp;
							prevOut = out;
							dstU32[di] = out;
						}
					}
				}
			}
			return;
		}
		const inv = this._ctmMatrix().inverse();
		const ia = inv.a;
		const ib = inv.b;
		const ic = inv.c;
		const id = inv.d;
		const ie = inv.e;
		const if_ = inv.f;
		const c0 = this._transformPoint(dx, dy);
		const c1 = this._transformPoint(dx + dw, dy);
		const c2 = this._transformPoint(dx + dw, dy + dh);
		const c3 = this._transformPoint(dx, dy + dh);
		let minX = Math.max(0, Math.floor(Math.min(c0.x, c1.x, c2.x, c3.x)));
		let maxX = Math.min(cw - 1, Math.ceil(Math.max(c0.x, c1.x, c2.x, c3.x)));
		let minY = Math.max(0, Math.floor(Math.min(c0.y, c1.y, c2.y, c3.y)));
		let maxY = Math.min(ch - 1, Math.ceil(Math.max(c0.y, c1.y, c2.y, c3.y)));
		if (clipRect) {
			if (clipRect[0] > minX) minX = clipRect[0];
			if (clipRect[1] > minY) minY = clipRect[1];
			if (clipRect[2] < maxX) maxX = clipRect[2];
			if (clipRect[3] < maxY) maxY = clipRect[3];
		}

		if (
			((drawOp === 'source-over' && globalAlpha > 0 && globalAlpha <= 1) ||
				(drawOp === 'copy' && globalAlpha > 0 && globalAlpha <= 1) ||
				((drawOp === 'destination-out' ||
					drawOp === 'lighter' ||
					drawOp === 'destination-in' ||
					drawOp === 'destination-over' ||
					drawOp === 'source-in' ||
					drawOp === 'source-out' ||
					drawOp === 'source-atop' ||
					drawOp === 'destination-atop' ||
					drawOp === 'xor' ||
					drawOp === 'multiply' ||
					drawOp === 'screen' ||
					drawOp === 'darken' ||
					drawOp === 'lighten' ||
					drawOp === 'overlay' ||
					drawOp === 'color-dodge' ||
					drawOp === 'color-burn' ||
					drawOp === 'hard-light' ||
					drawOp === 'soft-light' ||
					drawOp === 'difference' ||
					drawOp === 'exclusion' ||
					drawOp === 'hue' ||
					drawOp === 'saturation' ||
					drawOp === 'color' ||
					drawOp === 'luminosity') &&
					globalAlpha > 0 &&
					globalAlpha <= 1)) &&
			IS_LITTLE_ENDIAN &&
			srcBuf !== dstBufScaled &&
			(srcBuf.byteOffset & 3) === 0 &&
			(srcBuf.byteLength & 3) === 0 &&
			(dstBufScaled.byteOffset & 3) === 0 &&
			(dstBufScaled.byteLength & 3) === 0
		) {
			const srcU32 = new Uint32Array(
				srcBuf.buffer,
				srcBuf.byteOffset,
				srcBuf.byteLength >>> 2,
			);
			const dstU32 = new Uint32Array(
				dstBufScaled.buffer,
				dstBufScaled.byteOffset,
				dstBufScaled.byteLength >>> 2,
			);
			const invDw = 1 / dw;
			const invDh = 1 / dh;
			if (drawOp === 'copy') {
				if (globalAlpha === 1) {
					this._drawImageRotatedCopyGa1(
						srcU32,
						dstU32,
						imgW,
						imgH,
						cw,
						minX,
						maxX,
						minY,
						maxY,
						ia,
						ib,
						ic,
						id,
						ie,
						if_,
						dx,
						dy,
						invDw,
						invDh,
						sx,
						sy,
						sw,
						sh,
						clipMask,
					);
				} else {
					for (let py = minY; py <= maxY; py++) {
						const ty = py + 0.5;
						const rowOff = py * cw;
						const cty = ic * ty;
						const dty = id * ty;
						for (let px = minX; px <= maxX; px++) {
							const pIdx = rowOff + px;
							if (clipMask && clipMask[pIdx] === 0) continue;
							const tx = px + 0.5;
							const u = (ia * tx + cty + ie - dx) * invDw;
							if (u < 0 || u >= 1) continue;
							const v = (ib * tx + dty + if_ - dy) * invDh;
							if (v < 0 || v >= 1) continue;
							const ix = Math.floor(sx + u * sw);
							const iy = Math.floor(sy + v * sh);
							if (ix < 0 || ix >= imgW || iy < 0 || iy >= imgH) continue;
							const sp = srcU32[iy * imgW + ix];
							const sa = sp >>> 24;
							const na = clampByte((sa / 255) * globalAlpha * 255);
							dstU32[pIdx] = ((na << 24) | (sp & 0x00ffffff)) >>> 0;
						}
					}
				}
				return;
			}
			if (drawOp === 'destination-out') {
				for (let py = minY; py <= maxY; py++) {
					const ty = py + 0.5;
					const rowOff = py * cw;
					const cty = ic * ty;
					const dty = id * ty;
					for (let px = minX; px <= maxX; px++) {
						const pIdx = rowOff + px;
						if (clipMask && clipMask[pIdx] === 0) continue;
						const tx = px + 0.5;
						const u = (ia * tx + cty + ie - dx) * invDw;
						if (u < 0 || u >= 1) continue;
						const v = (ib * tx + dty + if_ - dy) * invDh;
						if (v < 0 || v >= 1) continue;
						const ix = Math.floor(sx + u * sw);
						const iy = Math.floor(sy + v * sh);
						if (ix < 0 || ix >= imgW || iy < 0 || iy >= imgH) continue;
						const sp = srcU32[iy * imgW + ix];
						const sa = sp >>> 24;
						const dp = dstU32[pIdx];
						const da = dp >>> 24;
						if (sa === 0) {
							if (da === 0) dstU32[pIdx] = 0;
							continue;
						}
						if (da === 0) {
							dstU32[pIdx] = 0;
							continue;
						}
						const keep = 1 - (sa / 255) * globalAlpha;
						if (keep <= 0) {
							dstU32[pIdx] = 0;
						} else {
							const na = clampByte(da * keep);
							dstU32[pIdx] = ((na << 24) | (dp & 0x00ffffff)) >>> 0;
						}
					}
				}
				return;
			}
			if (drawOp === 'destination-atop') {
				const gaInv255 = globalAlpha * (1 / 255);
				const inv255 = 1 / 255;
				let prevSp = 0;
				let prevDp = 0;
				let prevOut = 0;
				for (let py = minY; py <= maxY; py++) {
					const ty = py + 0.5;
					const rowOff = py * cw;
					const cty = ic * ty;
					const dty = id * ty;
					for (let px = minX; px <= maxX; px++) {
						const pIdx = rowOff + px;
						if (clipMask && clipMask[pIdx] === 0) continue;
						const tx = px + 0.5;
						const u = (ia * tx + cty + ie - dx) * invDw;
						if (u < 0 || u >= 1) continue;
						const v = (ib * tx + dty + if_ - dy) * invDh;
						if (v < 0 || v >= 1) continue;
						const ix = Math.floor(sx + u * sw);
						const iy = Math.floor(sy + v * sh);
						if (ix < 0 || ix >= imgW || iy < 0 || iy >= imgH) continue;
						const sp = srcU32[iy * imgW + ix];
						const sa = sp >>> 24;
						if (sa === 0) {
							dstU32[pIdx] = 0;
							continue;
						}
						const dp = dstU32[pIdx];
						if (sp === prevSp && dp === prevDp) {
							dstU32[pIdx] = prevOut;
							continue;
						}
						const saByte = clampByte(sa * gaInv255 * 255);
						const da = dp >>> 24;
						let out: number;
						if (da === 0) {
							out = ((saByte << 24) | (sp & 0x00ffffff)) >>> 0;
						} else if (da === 255) {
							out = ((saByte << 24) | (dp & 0x00ffffff)) >>> 0;
						} else {
							const dstA = da * inv255;
							const invDstA = 1 - dstA;
							const r = clampByte((sp & 255) * invDstA + (dp & 255) * dstA);
							const g = clampByte(
								((sp >>> 8) & 255) * invDstA + ((dp >>> 8) & 255) * dstA,
							);
							const b = clampByte(
								((sp >>> 16) & 255) * invDstA + ((dp >>> 16) & 255) * dstA,
							);
							out = ((saByte << 24) | (b << 16) | (g << 8) | r) >>> 0;
						}
						prevSp = sp;
						prevDp = dp;
						prevOut = out;
						dstU32[pIdx] = out;
					}
				}
				return;
			}
			if (drawOp === 'xor') {
				const gaInv255 = globalAlpha * (1 / 255);
				const inv255 = 1 / 255;
				let prevSp = 0;
				let prevDp = 0;
				let prevOut = 0;
				for (let py = minY; py <= maxY; py++) {
					const ty = py + 0.5;
					const rowOff = py * cw;
					const cty = ic * ty;
					const dty = id * ty;
					for (let px = minX; px <= maxX; px++) {
						const pIdx = rowOff + px;
						if (clipMask && clipMask[pIdx] === 0) continue;
						const tx = px + 0.5;
						const u = (ia * tx + cty + ie - dx) * invDw;
						if (u < 0 || u >= 1) continue;
						const v = (ib * tx + dty + if_ - dy) * invDh;
						if (v < 0 || v >= 1) continue;
						const ix = Math.floor(sx + u * sw);
						const iy = Math.floor(sy + v * sh);
						if (ix < 0 || ix >= imgW || iy < 0 || iy >= imgH) continue;
						const sp = srcU32[iy * imgW + ix];
						const sa = sp >>> 24;
						const dp = dstU32[pIdx];
						const da = dp >>> 24;
						if (sa === 0) {
							if (da === 0) dstU32[pIdx] = 0;
							continue;
						}
						if (sp === prevSp && dp === prevDp) {
							dstU32[pIdx] = prevOut;
							continue;
						}
						const srcA = sa * gaInv255;
						const invSrcA = 1 - srcA;
						let out: number;
						if (da === 0) {
							out = ((clampByte(srcA * 255) << 24) | (sp & 0x00ffffff)) >>> 0;
						} else if (da === 255) {
							out =
								invSrcA <= 0
									? 0
									: ((clampByte(invSrcA * 255) << 24) | (dp & 0x00ffffff)) >>>
										0;
						} else {
							const dstA = da * inv255;
							const wSrc = srcA * (1 - dstA);
							const wDst = dstA * invSrcA;
							const outA = clampUnit(wSrc + wDst);
							if (outA <= 0) {
								out = 0;
							} else {
								const invOutA = 1 / outA;
								const r = clampByte(
									((sp & 255) * wSrc + (dp & 255) * wDst) * invOutA,
								);
								const g = clampByte(
									(((sp >>> 8) & 255) * wSrc + ((dp >>> 8) & 255) * wDst) *
										invOutA,
								);
								const b = clampByte(
									(((sp >>> 16) & 255) * wSrc + ((dp >>> 16) & 255) * wDst) *
										invOutA,
								);
								out =
									((clampByte(outA * 255) << 24) | (b << 16) | (g << 8) | r) >>>
									0;
							}
						}
						prevSp = sp;
						prevDp = dp;
						prevOut = out;
						dstU32[pIdx] = out;
					}
				}
				return;
			}
			if (drawOp === 'source-in') {
				for (let py = minY; py <= maxY; py++) {
					const ty = py + 0.5;
					const rowOff = py * cw;
					const cty = ic * ty;
					const dty = id * ty;
					for (let px = minX; px <= maxX; px++) {
						const pIdx = rowOff + px;
						if (clipMask && clipMask[pIdx] === 0) continue;
						const tx = px + 0.5;
						const u = (ia * tx + cty + ie - dx) * invDw;
						if (u < 0 || u >= 1) continue;
						const v = (ib * tx + dty + if_ - dy) * invDh;
						if (v < 0 || v >= 1) continue;
						const ix = Math.floor(sx + u * sw);
						const iy = Math.floor(sy + v * sh);
						if (ix < 0 || ix >= imgW || iy < 0 || iy >= imgH) continue;
						const dp = dstU32[pIdx];
						const da = dp >>> 24;
						if (da === 0) {
							dstU32[pIdx] = 0;
							continue;
						}
						const sp = srcU32[iy * imgW + ix];
						const sa = sp >>> 24;
						if (sa === 0) {
							dstU32[pIdx] = 0;
							continue;
						}
						const srcA = (sa / 255) * globalAlpha;
						if (da === 255) {
							dstU32[pIdx] =
								((clampByte(srcA * 255) << 24) | (sp & 0x00ffffff)) >>> 0;
						} else {
							const na = clampByte(srcA * da);
							dstU32[pIdx] = ((na << 24) | (sp & 0x00ffffff)) >>> 0;
						}
					}
				}
				return;
			}
			if (drawOp === 'source-out') {
				for (let py = minY; py <= maxY; py++) {
					const ty = py + 0.5;
					const rowOff = py * cw;
					const cty = ic * ty;
					const dty = id * ty;
					for (let px = minX; px <= maxX; px++) {
						const pIdx = rowOff + px;
						if (clipMask && clipMask[pIdx] === 0) continue;
						const tx = px + 0.5;
						const u = (ia * tx + cty + ie - dx) * invDw;
						if (u < 0 || u >= 1) continue;
						const v = (ib * tx + dty + if_ - dy) * invDh;
						if (v < 0 || v >= 1) continue;
						const ix = Math.floor(sx + u * sw);
						const iy = Math.floor(sy + v * sh);
						if (ix < 0 || ix >= imgW || iy < 0 || iy >= imgH) continue;
						const dp = dstU32[pIdx];
						const da = dp >>> 24;
						if (da === 255) {
							dstU32[pIdx] = 0;
							continue;
						}
						const sp = srcU32[iy * imgW + ix];
						const sa = sp >>> 24;
						if (sa === 0) {
							dstU32[pIdx] = 0;
							continue;
						}
						const srcA = (sa / 255) * globalAlpha;
						if (da === 0) {
							dstU32[pIdx] =
								((clampByte(srcA * 255) << 24) | (sp & 0x00ffffff)) >>> 0;
						} else {
							const na = clampByte(srcA * (1 - da / 255) * 255);
							dstU32[pIdx] = ((na << 24) | (sp & 0x00ffffff)) >>> 0;
						}
					}
				}
				return;
			}
			if (drawOp === 'source-atop') {
				const gaInv255 = globalAlpha * (1 / 255);
				let prevSp = 0;
				let prevDp = 0;
				let prevOut = 0;
				for (let py = minY; py <= maxY; py++) {
					const ty = py + 0.5;
					const rowOff = py * cw;
					const cty = ic * ty;
					const dty = id * ty;
					for (let px = minX; px <= maxX; px++) {
						const pIdx = rowOff + px;
						if (clipMask && clipMask[pIdx] === 0) continue;
						const tx = px + 0.5;
						const u = (ia * tx + cty + ie - dx) * invDw;
						if (u < 0 || u >= 1) continue;
						const v = (ib * tx + dty + if_ - dy) * invDh;
						if (v < 0 || v >= 1) continue;
						const ix = Math.floor(sx + u * sw);
						const iy = Math.floor(sy + v * sh);
						if (ix < 0 || ix >= imgW || iy < 0 || iy >= imgH) continue;
						const dp = dstU32[pIdx];
						const da = dp >>> 24;
						if (da === 0) {
							dstU32[pIdx] = 0;
							continue;
						}
						const sp = srcU32[iy * imgW + ix];
						const sa = sp >>> 24;
						if (sa === 0) continue;
						if (sp === prevSp && dp === prevDp) {
							dstU32[pIdx] = prevOut;
							continue;
						}
						const srcA = sa * gaInv255;
						const invSrcA = 1 - srcA;
						const r = clampByte((sp & 255) * srcA + (dp & 255) * invSrcA);
						const g = clampByte(
							((sp >>> 8) & 255) * srcA + ((dp >>> 8) & 255) * invSrcA,
						);
						const b = clampByte(
							((sp >>> 16) & 255) * srcA + ((dp >>> 16) & 255) * invSrcA,
						);
						const out = ((da << 24) | (b << 16) | (g << 8) | r) >>> 0;
						prevSp = sp;
						prevDp = dp;
						prevOut = out;
						dstU32[pIdx] = out;
					}
				}
				return;
			}
			if (drawOp === 'destination-in') {
				for (let py = minY; py <= maxY; py++) {
					const ty = py + 0.5;
					const rowOff = py * cw;
					const cty = ic * ty;
					const dty = id * ty;
					for (let px = minX; px <= maxX; px++) {
						const pIdx = rowOff + px;
						if (clipMask && clipMask[pIdx] === 0) continue;
						const tx = px + 0.5;
						const u = (ia * tx + cty + ie - dx) * invDw;
						if (u < 0 || u >= 1) continue;
						const v = (ib * tx + dty + if_ - dy) * invDh;
						if (v < 0 || v >= 1) continue;
						const ix = Math.floor(sx + u * sw);
						const iy = Math.floor(sy + v * sh);
						if (ix < 0 || ix >= imgW || iy < 0 || iy >= imgH) continue;
						const sp = srcU32[iy * imgW + ix];
						const sa = sp >>> 24;
						const dp = dstU32[pIdx];
						const da = dp >>> 24;
						if (da === 0 || sa === 0) {
							dstU32[pIdx] = 0;
							continue;
						}
						const srcA = (sa / 255) * globalAlpha;
						if (srcA === 1) continue;
						const na = clampByte(da * srcA);
						dstU32[pIdx] = ((na << 24) | (dp & 0x00ffffff)) >>> 0;
					}
				}
				return;
			}
			if (drawOp === 'destination-over') {
				for (let py = minY; py <= maxY; py++) {
					const ty = py + 0.5;
					const rowOff = py * cw;
					const cty = ic * ty;
					const dty = id * ty;
					for (let px = minX; px <= maxX; px++) {
						const pIdx = rowOff + px;
						if (clipMask && clipMask[pIdx] === 0) continue;
						const tx = px + 0.5;
						const u = (ia * tx + cty + ie - dx) * invDw;
						if (u < 0 || u >= 1) continue;
						const v = (ib * tx + dty + if_ - dy) * invDh;
						if (v < 0 || v >= 1) continue;
						const ix = Math.floor(sx + u * sw);
						const iy = Math.floor(sy + v * sh);
						if (ix < 0 || ix >= imgW || iy < 0 || iy >= imgH) continue;
						const dp = dstU32[pIdx];
						const da = dp >>> 24;
						if (da === 255) continue;
						const sp = srcU32[iy * imgW + ix];
						const sa = sp >>> 24;
						if (sa === 0) {
							if (da === 0) dstU32[pIdx] = 0;
							continue;
						}
						const srcA = (sa / 255) * globalAlpha;
						if (da === 0) {
							dstU32[pIdx] =
								((clampByte(srcA * 255) << 24) | (sp & 0x00ffffff)) >>> 0;
						} else {
							const dstA = da / 255;
							const wSrc = srcA * (1 - dstA);
							const outA = wSrc + dstA;
							const r = clampByte(
								((sp & 255) * wSrc + (dp & 255) * dstA) / outA,
							);
							const g = clampByte(
								(((sp >>> 8) & 255) * wSrc + ((dp >>> 8) & 255) * dstA) / outA,
							);
							const b = clampByte(
								(((sp >>> 16) & 255) * wSrc + ((dp >>> 16) & 255) * dstA) /
									outA,
							);
							dstU32[pIdx] =
								((clampByte(outA * 255) << 24) | (b << 16) | (g << 8) | r) >>>
								0;
						}
					}
				}
				return;
			}
			if (
				drawOp === 'hue' ||
				drawOp === 'saturation' ||
				drawOp === 'color' ||
				drawOp === 'luminosity'
			) {
				const gaInv255 = globalAlpha * (1 / 255);
				const inv255 = 1 / 255;
				let prevSp = 0;
				let prevDp = 0;
				let prevOut = 0;
				for (let py = minY; py <= maxY; py++) {
					const ty = py + 0.5;
					const rowOff = py * cw;
					const cty = ic * ty;
					const dty = id * ty;
					for (let px = minX; px <= maxX; px++) {
						const pIdx = rowOff + px;
						if (clipMask && clipMask[pIdx] === 0) continue;
						const tx = px + 0.5;
						const u = (ia * tx + cty + ie - dx) * invDw;
						if (u < 0 || u >= 1) continue;
						const v = (ib * tx + dty + if_ - dy) * invDh;
						if (v < 0 || v >= 1) continue;
						const ix = Math.floor(sx + u * sw);
						const iy = Math.floor(sy + v * sh);
						if (ix < 0 || ix >= imgW || iy < 0 || iy >= imgH) continue;
						const dp = dstU32[pIdx];
						const da = dp >>> 24;
						const sp = srcU32[iy * imgW + ix];
						const sa = sp >>> 24;
						if (sa === 0) {
							if (da === 0) dstU32[pIdx] = 0;
							continue;
						}
						if (sp === prevSp && dp === prevDp) {
							dstU32[pIdx] = prevOut;
							continue;
						}
						const srcA = sa * gaInv255;
						if (da === 0) {
							const out =
								((clampByte(srcA * 255) << 24) | (sp & 0x00ffffff)) >>> 0;
							prevSp = sp;
							prevDp = dp;
							prevOut = out;
							dstU32[pIdx] = out;
							continue;
						}
						const sr = sp & 255;
						const sg = (sp >>> 8) & 255;
						const sb = (sp >>> 16) & 255;
						const dr = dp & 255;
						const dg = (dp >>> 8) & 255;
						const db = (dp >>> 16) & 255;
						const srN = sr * inv255;
						const sgN = sg * inv255;
						const sbN = sb * inv255;
						const drN = dr * inv255;
						const dgN = dg * inv255;
						const dbN = db * inv255;
						let r0 = 0;
						let g0 = 0;
						let b0 = 0;
						let targetLum = 0.3 * drN + 0.59 * dgN + 0.11 * dbN;
						if (drawOp === 'hue' || drawOp === 'saturation') {
							const isHue = drawOp === 'hue';
							const cR = isHue ? srN : drN;
							const cG = isHue ? sgN : dgN;
							const cB = isHue ? sbN : dbN;
							const sat = isHue
								? Math.max(drN, dgN, dbN) - Math.min(drN, dgN, dbN)
								: Math.max(srN, sgN, sbN) - Math.min(srN, sgN, sbN);
							let lo = 0;
							let mid = 1;
							let hi = 2;
							let vLo = cR;
							let vMid = cG;
							let vHi = cB;
							if (vMid < vLo) {
								const ti = lo;
								lo = mid;
								mid = ti;
								const tv = vLo;
								vLo = vMid;
								vMid = tv;
							}
							if (vHi < vMid) {
								const ti = mid;
								mid = hi;
								hi = ti;
								const tv = vMid;
								vMid = vHi;
								vHi = tv;
								if (vMid < vLo) {
									mid = lo;
									const tv2 = vLo;
									vLo = vMid;
									vMid = tv2;
								}
							}
							if (vHi > vLo) {
								const midVal = ((vMid - vLo) * sat) / (vHi - vLo);
								if (mid === 0) r0 = midVal;
								else if (mid === 1) g0 = midVal;
								else b0 = midVal;
								if (hi === 0) r0 = sat;
								else if (hi === 1) g0 = sat;
								else b0 = sat;
							}
						} else if (drawOp === 'color') {
							r0 = srN;
							g0 = sgN;
							b0 = sbN;
						} else {
							r0 = drN;
							g0 = dgN;
							b0 = dbN;
							targetLum = 0.3 * srN + 0.59 * sgN + 0.11 * sbN;
						}
						const d = targetLum - (0.3 * r0 + 0.59 * g0 + 0.11 * b0);
						let cr = r0 + d;
						let cg = g0 + d;
						let cb = b0 + d;
						const l = 0.3 * cr + 0.59 * cg + 0.11 * cb;
						const n = Math.min(cr, cg, cb);
						const xMax = Math.max(cr, cg, cb);
						if (n < 0) {
							const denom = l - n;
							cr = l + ((cr - l) * l) / denom;
							cg = l + ((cg - l) * l) / denom;
							cb = l + ((cb - l) * l) / denom;
						}
						if (xMax > 1) {
							const denom = xMax - l;
							cr = l + ((cr - l) * (1 - l)) / denom;
							cg = l + ((cg - l) * (1 - l)) / denom;
							cb = l + ((cb - l) * (1 - l)) / denom;
						}
						const br = clampUnit(cr) * 255;
						const bg = clampUnit(cg) * 255;
						const bb = clampUnit(cb) * 255;
						const invSrcA = 1 - srcA;
						let out: number;
						if (da === 255) {
							const r = clampByte(invSrcA * dr + srcA * br);
							const g = clampByte(invSrcA * dg + srcA * bg);
							const b = clampByte(invSrcA * db + srcA * bb);
							out = (0xff000000 | (b << 16) | (g << 8) | r) >>> 0;
						} else {
							const dstA = da * inv255;
							const kBoth = srcA * dstA;
							const outA = srcA + dstA - kBoth;
							if (outA <= 0) {
								dstU32[pIdx] = 0;
								continue;
							}
							const invOutA = 1 / outA;
							const kSrc = srcA * (1 - dstA);
							const kDst = dstA * invSrcA;
							const r = clampByte(
								(kSrc * sr + kDst * dr + kBoth * br) * invOutA,
							);
							const g = clampByte(
								(kSrc * sg + kDst * dg + kBoth * bg) * invOutA,
							);
							const b = clampByte(
								(kSrc * sb + kDst * db + kBoth * bb) * invOutA,
							);
							out =
								((clampByte(outA * 255) << 24) | (b << 16) | (g << 8) | r) >>>
								0;
						}
						prevSp = sp;
						prevDp = dp;
						prevOut = out;
						dstU32[pIdx] = out;
					}
				}
				return;
			}
			if (
				drawOp === 'multiply' ||
				drawOp === 'screen' ||
				drawOp === 'darken' ||
				drawOp === 'lighten' ||
				drawOp === 'overlay' ||
				drawOp === 'color-dodge' ||
				drawOp === 'color-burn' ||
				drawOp === 'hard-light' ||
				drawOp === 'soft-light' ||
				drawOp === 'difference' ||
				drawOp === 'exclusion'
			) {
				this._drawImageRotatedSepBlend(
					drawOp,
					srcU32,
					dstU32,
					imgW,
					imgH,
					cw,
					minX,
					maxX,
					minY,
					maxY,
					ia,
					ib,
					ic,
					id,
					ie,
					if_,
					dx,
					dy,
					invDw,
					invDh,
					sx,
					sy,
					sw,
					sh,
					globalAlpha,
					clipMask,
				);
				return;
			}
			if (drawOp === 'lighter') {
				const gaInv255 = globalAlpha * (1 / 255);
				const inv255 = 1 / 255;
				let prevSp = 0;
				let prevDp = 0;
				let prevOut = 0;
				for (let py = minY; py <= maxY; py++) {
					const ty = py + 0.5;
					const rowOff = py * cw;
					const cty = ic * ty;
					const dty = id * ty;
					for (let px = minX; px <= maxX; px++) {
						const pIdx = rowOff + px;
						if (clipMask && clipMask[pIdx] === 0) continue;
						const tx = px + 0.5;
						const u = (ia * tx + cty + ie - dx) * invDw;
						if (u < 0 || u >= 1) continue;
						const v = (ib * tx + dty + if_ - dy) * invDh;
						if (v < 0 || v >= 1) continue;
						const ix = Math.floor(sx + u * sw);
						const iy = Math.floor(sy + v * sh);
						if (ix < 0 || ix >= imgW || iy < 0 || iy >= imgH) continue;
						const sp = srcU32[iy * imgW + ix];
						const sa = sp >>> 24;
						const dp = dstU32[pIdx];
						const da = dp >>> 24;
						if (sa === 0) {
							if (da === 0) dstU32[pIdx] = 0;
							continue;
						}
						if (sp === prevSp && dp === prevDp) {
							dstU32[pIdx] = prevOut;
							continue;
						}
						const srcA = sa * gaInv255;
						let out: number;
						if (da === 0) {
							out = ((clampByte(srcA * 255) << 24) | (sp & 0x00ffffff)) >>> 0;
						} else if (da === 255) {
							const r = clampByte((sp & 255) * srcA + (dp & 255));
							const g = clampByte(
								((sp >>> 8) & 255) * srcA + ((dp >>> 8) & 255),
							);
							const b = clampByte(
								((sp >>> 16) & 255) * srcA + ((dp >>> 16) & 255),
							);
							out = (0xff000000 | (b << 16) | (g << 8) | r) >>> 0;
						} else {
							const dstA = da * inv255;
							const sumA = srcA + dstA;
							const outA = sumA > 1 ? 1 : sumA;
							const invOutA = 1 / outA;
							const r = clampByte(
								((sp & 255) * srcA + (dp & 255) * dstA) * invOutA,
							);
							const g = clampByte(
								(((sp >>> 8) & 255) * srcA + ((dp >>> 8) & 255) * dstA) *
									invOutA,
							);
							const b = clampByte(
								(((sp >>> 16) & 255) * srcA + ((dp >>> 16) & 255) * dstA) *
									invOutA,
							);
							out =
								((clampByte(outA * 255) << 24) | (b << 16) | (g << 8) | r) >>>
								0;
						}
						prevSp = sp;
						prevDp = dp;
						prevOut = out;
						dstU32[pIdx] = out;
					}
				}
				return;
			}
			this._drawImageRotatedSourceOver(
				srcU32,
				dstU32,
				imgW,
				imgH,
				cw,
				minX,
				maxX,
				minY,
				maxY,
				ia,
				ib,
				ic,
				id,
				ie,
				if_,
				dx,
				dy,
				invDw,
				invDh,
				sx,
				sy,
				sw,
				sh,
				globalAlpha,
				clipMask,
			);
			return;
		}

		for (let py = minY; py <= maxY; py++) {
			const ty = py + 0.5;
			const rowOff = py * cw;
			const cty = ic * ty;
			const dty = id * ty;
			for (let px = minX; px <= maxX; px++) {
				const pIdx = rowOff + px;
				if (clipMask && clipMask[pIdx] === 0) continue;
				const tx = px + 0.5;
				const lx = ia * tx + cty + ie;
				const ly = ib * tx + dty + if_;
				const u = (lx - dx) / dw;
				const v = (ly - dy) / dh;
				if (u < 0 || u >= 1 || v < 0 || v >= 1) continue;
				const ix = Math.floor(sx + u * sw);
				const iy = Math.floor(sy + v * sh);
				if (ix < 0 || ix >= imgW || iy < 0 || iy >= imgH) {
					continue;
				}
				const sIdx = (iy * imgW + ix) * 4;
				this._blendPixel(
					pIdx * 4,
					srcBuf[sIdx],
					srcBuf[sIdx + 1],
					srcBuf[sIdx + 2],
					(srcBuf[sIdx + 3] / 255) * globalAlpha,
				);
			}
		}
	}

	private _drawImageScaledSepBlend(
		drawOp: string,
		srcU32: Uint32Array,
		dstU32: Uint32Array,
		imgW: number,
		imgH: number,
		cw: number,
		minX: number,
		minY: number,
		maxY: number,
		spanW: number,
		ixLut: Int32Array,
		tdy: number,
		tdh: number,
		sy: number,
		sh: number,
		globalAlpha: number,
		clipMask: Uint8Array | null,
	): void {
		const invTdh = 1 / tdh;
		for (let py = minY; py <= maxY; py++) {
			const v = (py + 0.5 - tdy) * invTdh;
			if (v < 0 || v >= 1) continue;
			const iy = Math.floor(sy + v * sh);
			if (iy < 0 || iy >= imgH) continue;
			const srcRowPx = iy * imgW;
			const dstRowPx = py * cw + minX;
			this._drawImage1to1SepBlendMasked(
				drawOp,
				srcU32,
				dstU32,
				srcRowPx,
				dstRowPx,
				spanW,
				ixLut,
				globalAlpha,
				clipMask,
			);
		}
	}

	private _drawImage1to1SepBlendMasked(
		drawOp: string,
		srcU32: Uint32Array,
		dstU32: Uint32Array,
		srcRowPx: number,
		dstRowPx: number,
		spanW: number,
		ixLut: Int32Array,
		globalAlpha: number,
		clipMask: Uint8Array | null,
	): void {
		const inv255 = 1 / 255;
		const gaScale = globalAlpha * inv255;
		let col = 0;
		if (globalAlpha === 1 && !clipMask) {
			if (drawOp === 'multiply') {
				for (; col < spanW; col++) {
					const ix = ixLut[col];
					if (ix < 0) continue;
					const di = dstRowPx + col;
					const dp = dstU32[di];
					const sp = srcU32[srcRowPx + ix];
					if ((dp & sp) >>> 24 !== 255) break;
					const r = ((sp & 255) * (dp & 255) * inv255 + 0.5) | 0;
					const g =
						(((sp >>> 8) & 255) * ((dp >>> 8) & 255) * inv255 + 0.5) | 0;
					const b =
						(((sp >>> 16) & 255) * ((dp >>> 16) & 255) * inv255 + 0.5) | 0;
					dstU32[di] = (0xff000000 | (b << 16) | (g << 8) | r) >>> 0;
				}
			} else if (drawOp === 'screen') {
				for (; col < spanW; col++) {
					const ix = ixLut[col];
					if (ix < 0) continue;
					const di = dstRowPx + col;
					const dp = dstU32[di];
					const sp = srcU32[srcRowPx + ix];
					if ((dp & sp) >>> 24 !== 255) break;
					const r =
						(255 - (255 - (sp & 255)) * (255 - (dp & 255)) * inv255 + 0.5) | 0;
					const g =
						(255 -
							(255 - ((sp >>> 8) & 255)) * (255 - ((dp >>> 8) & 255)) * inv255 +
							0.5) |
						0;
					const b =
						(255 -
							(255 - ((sp >>> 16) & 255)) *
								(255 - ((dp >>> 16) & 255)) *
								inv255 +
							0.5) |
						0;
					dstU32[di] = (0xff000000 | (b << 16) | (g << 8) | r) >>> 0;
				}
			} else if (drawOp === 'overlay') {
				for (; col < spanW; col++) {
					const ix = ixLut[col];
					if (ix < 0) continue;
					const di = dstRowPx + col;
					const dp = dstU32[di];
					const sp = srcU32[srcRowPx + ix];
					if ((dp & sp) >>> 24 !== 255) break;
					const sr = sp & 255;
					const sg = (sp >>> 8) & 255;
					const sb = (sp >>> 16) & 255;
					const dr = dp & 255;
					const dg = (dp >>> 8) & 255;
					const db = (dp >>> 16) & 255;
					const r =
						((dr <= 127
							? 2 * sr * dr * inv255
							: 255 - 2 * (255 - sr) * (255 - dr) * inv255) +
							0.5) |
						0;
					const g =
						((dg <= 127
							? 2 * sg * dg * inv255
							: 255 - 2 * (255 - sg) * (255 - dg) * inv255) +
							0.5) |
						0;
					const b =
						((db <= 127
							? 2 * sb * db * inv255
							: 255 - 2 * (255 - sb) * (255 - db) * inv255) +
							0.5) |
						0;
					dstU32[di] = (0xff000000 | (b << 16) | (g << 8) | r) >>> 0;
				}
			} else if (drawOp === 'darken') {
				for (; col < spanW; col++) {
					const ix = ixLut[col];
					if (ix < 0) continue;
					const di = dstRowPx + col;
					const dp = dstU32[di];
					const sp = srcU32[srcRowPx + ix];
					if ((dp & sp) >>> 24 !== 255) break;
					const sr = sp & 255;
					const sg = (sp >>> 8) & 255;
					const sb = (sp >>> 16) & 255;
					const dr = dp & 255;
					const dg = (dp >>> 8) & 255;
					const db = (dp >>> 16) & 255;
					const r = sr < dr ? sr : dr;
					const g = sg < dg ? sg : dg;
					const b = sb < db ? sb : db;
					dstU32[di] = (0xff000000 | (b << 16) | (g << 8) | r) >>> 0;
				}
			} else if (drawOp === 'lighten') {
				for (; col < spanW; col++) {
					const ix = ixLut[col];
					if (ix < 0) continue;
					const di = dstRowPx + col;
					const dp = dstU32[di];
					const sp = srcU32[srcRowPx + ix];
					if ((dp & sp) >>> 24 !== 255) break;
					const sr = sp & 255;
					const sg = (sp >>> 8) & 255;
					const sb = (sp >>> 16) & 255;
					const dr = dp & 255;
					const dg = (dp >>> 8) & 255;
					const db = (dp >>> 16) & 255;
					const r = sr > dr ? sr : dr;
					const g = sg > dg ? sg : dg;
					const b = sb > db ? sb : db;
					dstU32[di] = (0xff000000 | (b << 16) | (g << 8) | r) >>> 0;
				}
			} else if (drawOp === 'difference') {
				for (; col < spanW; col++) {
					const ix = ixLut[col];
					if (ix < 0) continue;
					const di = dstRowPx + col;
					const dp = dstU32[di];
					const sp = srcU32[srcRowPx + ix];
					if ((dp & sp) >>> 24 !== 255) break;
					const sr = sp & 255;
					const sg = (sp >>> 8) & 255;
					const sb = (sp >>> 16) & 255;
					const dr = dp & 255;
					const dg = (dp >>> 8) & 255;
					const db = (dp >>> 16) & 255;
					const r = sr > dr ? sr - dr : dr - sr;
					const g = sg > dg ? sg - dg : dg - sg;
					const b = sb > db ? sb - db : db - sb;
					dstU32[di] = (0xff000000 | (b << 16) | (g << 8) | r) >>> 0;
				}
			} else if (drawOp === 'exclusion') {
				for (; col < spanW; col++) {
					const ix = ixLut[col];
					if (ix < 0) continue;
					const di = dstRowPx + col;
					const dp = dstU32[di];
					const sp = srcU32[srcRowPx + ix];
					if ((dp & sp) >>> 24 !== 255) break;
					const sr = sp & 255;
					const sg = (sp >>> 8) & 255;
					const sb = (sp >>> 16) & 255;
					const dr = dp & 255;
					const dg = (dp >>> 8) & 255;
					const db = (dp >>> 16) & 255;
					const r = (sr + dr - 2 * sr * dr * inv255 + 0.5) | 0;
					const g = (sg + dg - 2 * sg * dg * inv255 + 0.5) | 0;
					const b = (sb + db - 2 * sb * db * inv255 + 0.5) | 0;
					dstU32[di] = (0xff000000 | (b << 16) | (g << 8) | r) >>> 0;
				}
			}
		}
		let prevSp = 0;
		let prevDp = 0;
		let prevOut = 0;
		for (; col < spanW; col++) {
			const di = dstRowPx + col;
			if (clipMask && clipMask[di] === 0) continue;
			const ix = ixLut[col];
			if (ix < 0) continue;
			const dp = dstU32[di];
			const da = dp >>> 24;
			const sp = srcU32[srcRowPx + ix];
			const sa = sp >>> 24;
			if (sa === 0) {
				if (da === 0) dstU32[di] = 0;
				continue;
			}
			if (sp === prevSp && dp === prevDp) {
				dstU32[di] = prevOut;
				continue;
			}
			const srcA = sa * gaScale;
			if (da === 0) {
				const out = ((clampByte(srcA * 255) << 24) | (sp & 0x00ffffff)) >>> 0;
				prevSp = sp;
				prevDp = dp;
				prevOut = out;
				dstU32[di] = out;
				continue;
			}
			const sr = sp & 255;
			const sg = (sp >>> 8) & 255;
			const sb = (sp >>> 16) & 255;
			const dr = dp & 255;
			const dg = (dp >>> 8) & 255;
			const db = (dp >>> 16) & 255;
			let br: number;
			let bg: number;
			let bb: number;
			if (drawOp === 'multiply') {
				br = sr * dr * inv255;
				bg = sg * dg * inv255;
				bb = sb * db * inv255;
			} else if (drawOp === 'screen') {
				br = 255 - (255 - sr) * (255 - dr) * inv255;
				bg = 255 - (255 - sg) * (255 - dg) * inv255;
				bb = 255 - (255 - sb) * (255 - db) * inv255;
			} else if (drawOp === 'darken') {
				br = sr < dr ? sr : dr;
				bg = sg < dg ? sg : dg;
				bb = sb < db ? sb : db;
			} else if (drawOp === 'lighten') {
				br = sr > dr ? sr : dr;
				bg = sg > dg ? sg : dg;
				bb = sb > db ? sb : db;
			} else if (drawOp === 'difference') {
				br = sr > dr ? sr - dr : dr - sr;
				bg = sg > dg ? sg - dg : dg - sg;
				bb = sb > db ? sb - db : db - sb;
			} else if (drawOp === 'exclusion') {
				br = sr + dr - 2 * sr * dr * inv255;
				bg = sg + dg - 2 * sg * dg * inv255;
				bb = sb + db - 2 * sb * db * inv255;
			} else if (drawOp === 'overlay') {
				br =
					dr <= 127
						? 2 * sr * dr * inv255
						: 255 - 2 * (255 - sr) * (255 - dr) * inv255;
				bg =
					dg <= 127
						? 2 * sg * dg * inv255
						: 255 - 2 * (255 - sg) * (255 - dg) * inv255;
				bb =
					db <= 127
						? 2 * sb * db * inv255
						: 255 - 2 * (255 - sb) * (255 - db) * inv255;
			} else if (drawOp === 'hard-light') {
				br =
					sr <= 127
						? 2 * sr * dr * inv255
						: 255 - 2 * (255 - sr) * (255 - dr) * inv255;
				bg =
					sg <= 127
						? 2 * sg * dg * inv255
						: 255 - 2 * (255 - sg) * (255 - dg) * inv255;
				bb =
					sb <= 127
						? 2 * sb * db * inv255
						: 255 - 2 * (255 - sb) * (255 - db) * inv255;
			} else if (drawOp === 'color-dodge') {
				br =
					dr === 0 ? 0 : sr === 255 ? 255 : Math.min(255, dr / (1 - sr / 255));
				bg =
					dg === 0 ? 0 : sg === 255 ? 255 : Math.min(255, dg / (1 - sg / 255));
				bb =
					db === 0 ? 0 : sb === 255 ? 255 : Math.min(255, db / (1 - sb / 255));
			} else if (drawOp === 'color-burn') {
				br =
					dr === 255
						? 255
						: sr === 0
							? 0
							: 255 - Math.min(255, (255 - dr) / (sr / 255));
				bg =
					dg === 255
						? 255
						: sg === 0
							? 0
							: 255 - Math.min(255, (255 - dg) / (sg / 255));
				bb =
					db === 255
						? 255
						: sb === 0
							? 0
							: 255 - Math.min(255, (255 - db) / (sb / 255));
			} else {
				const cbR = dr * inv255;
				const csR = sr * inv255;
				br =
					(csR <= 0.5
						? cbR - (1 - 2 * csR) * cbR * (1 - cbR)
						: cbR +
							(2 * csR - 1) *
								((cbR <= 0.25
									? ((16 * cbR - 12) * cbR + 4) * cbR
									: Math.sqrt(cbR)) -
									cbR)) * 255;
				const cbG = dg * inv255;
				const csG = sg * inv255;
				bg =
					(csG <= 0.5
						? cbG - (1 - 2 * csG) * cbG * (1 - cbG)
						: cbG +
							(2 * csG - 1) *
								((cbG <= 0.25
									? ((16 * cbG - 12) * cbG + 4) * cbG
									: Math.sqrt(cbG)) -
									cbG)) * 255;
				const cbB = db * inv255;
				const csB = sb * inv255;
				bb =
					(csB <= 0.5
						? cbB - (1 - 2 * csB) * cbB * (1 - cbB)
						: cbB +
							(2 * csB - 1) *
								((cbB <= 0.25
									? ((16 * cbB - 12) * cbB + 4) * cbB
									: Math.sqrt(cbB)) -
									cbB)) * 255;
			}
			const invSrcA = 1 - srcA;
			let out: number;
			if (da === 255) {
				const r = clampByte(invSrcA * dr + srcA * br);
				const g = clampByte(invSrcA * dg + srcA * bg);
				const b = clampByte(invSrcA * db + srcA * bb);
				out = (0xff000000 | (b << 16) | (g << 8) | r) >>> 0;
			} else {
				const dstA = da * inv255;
				const kBoth = srcA * dstA;
				const outA = srcA + dstA - kBoth;
				if (outA <= 0) {
					dstU32[di] = 0;
					continue;
				}
				const invOutA = 1 / outA;
				const kSrc = srcA * (1 - dstA);
				const kDst = dstA * invSrcA;
				const r = clampByte((kSrc * sr + kDst * dr + kBoth * br) * invOutA);
				const g = clampByte((kSrc * sg + kDst * dg + kBoth * bg) * invOutA);
				const b = clampByte((kSrc * sb + kDst * db + kBoth * bb) * invOutA);
				out = ((clampByte(outA * 255) << 24) | (b << 16) | (g << 8) | r) >>> 0;
			}
			prevSp = sp;
			prevDp = dp;
			prevOut = out;
			dstU32[di] = out;
		}
	}

	private _drawImageRotatedSepBlend(
		drawOp: string,
		srcU32: Uint32Array,
		dstU32: Uint32Array,
		imgW: number,
		imgH: number,
		cw: number,
		minX: number,
		maxX: number,
		minY: number,
		maxY: number,
		ia: number,
		ib: number,
		ic: number,
		id: number,
		ie: number,
		if_: number,
		dx: number,
		dy: number,
		invDw: number,
		invDh: number,
		sx: number,
		sy: number,
		sw: number,
		sh: number,
		globalAlpha: number,
		clipMask: Uint8Array | null,
	): void {
		const inv255 = 1 / 255;
		const gaScale = globalAlpha * inv255;
		const duDx = ia * invDw;
		const dvDx = ib * invDh;
		const duDy = ic * invDw;
		const dvDy = id * invDh;
		const tx0 = minX + 0.5;
		const baseU0 = (ia * tx0 + ie - dx) * invDw;
		const baseV0 = (ib * tx0 + if_ - dy) * invDh;
		const fastOp =
			globalAlpha === 1 && !clipMask
				? drawOp === 'multiply'
					? 0
					: drawOp === 'screen'
						? 1
						: drawOp === 'overlay'
							? 2
							: -1
				: -1;
		for (let py = minY; py <= maxY; py++) {
			const ty = py + 0.5;
			let u = baseU0 + ty * duDy;
			let v = baseV0 + ty * dvDy;
			const rowOff = py * cw;
			let px = minX;
			if (fastOp === 0) {
				for (; px <= maxX; px++) {
					if (u < 0 || u >= 1 || v < 0 || v >= 1) {
						u += duDx;
						v += dvDx;
						continue;
					}
					const ix = Math.floor(sx + u * sw);
					const iy = Math.floor(sy + v * sh);
					if (ix < 0 || ix >= imgW || iy < 0 || iy >= imgH) {
						u += duDx;
						v += dvDx;
						continue;
					}
					const pIdx = rowOff + px;
					const dp = dstU32[pIdx];
					const sp = srcU32[iy * imgW + ix];
					if ((dp & sp) >>> 24 !== 255) break;
					u += duDx;
					v += dvDx;
					const r = ((sp & 255) * (dp & 255) * inv255 + 0.5) | 0;
					const g =
						(((sp >>> 8) & 255) * ((dp >>> 8) & 255) * inv255 + 0.5) | 0;
					const b =
						(((sp >>> 16) & 255) * ((dp >>> 16) & 255) * inv255 + 0.5) | 0;
					dstU32[pIdx] = (0xff000000 | (b << 16) | (g << 8) | r) >>> 0;
				}
			} else if (fastOp === 1) {
				for (; px <= maxX; px++) {
					if (u < 0 || u >= 1 || v < 0 || v >= 1) {
						u += duDx;
						v += dvDx;
						continue;
					}
					const ix = Math.floor(sx + u * sw);
					const iy = Math.floor(sy + v * sh);
					if (ix < 0 || ix >= imgW || iy < 0 || iy >= imgH) {
						u += duDx;
						v += dvDx;
						continue;
					}
					const pIdx = rowOff + px;
					const dp = dstU32[pIdx];
					const sp = srcU32[iy * imgW + ix];
					if ((dp & sp) >>> 24 !== 255) break;
					u += duDx;
					v += dvDx;
					const r =
						(255 - (255 - (sp & 255)) * (255 - (dp & 255)) * inv255 + 0.5) | 0;
					const g =
						(255 -
							(255 - ((sp >>> 8) & 255)) * (255 - ((dp >>> 8) & 255)) * inv255 +
							0.5) |
						0;
					const b =
						(255 -
							(255 - ((sp >>> 16) & 255)) *
								(255 - ((dp >>> 16) & 255)) *
								inv255 +
							0.5) |
						0;
					dstU32[pIdx] = (0xff000000 | (b << 16) | (g << 8) | r) >>> 0;
				}
			} else if (fastOp === 2) {
				for (; px <= maxX; px++) {
					if (u < 0 || u >= 1 || v < 0 || v >= 1) {
						u += duDx;
						v += dvDx;
						continue;
					}
					const ix = Math.floor(sx + u * sw);
					const iy = Math.floor(sy + v * sh);
					if (ix < 0 || ix >= imgW || iy < 0 || iy >= imgH) {
						u += duDx;
						v += dvDx;
						continue;
					}
					const pIdx = rowOff + px;
					const dp = dstU32[pIdx];
					const sp = srcU32[iy * imgW + ix];
					if ((dp & sp) >>> 24 !== 255) break;
					u += duDx;
					v += dvDx;
					const sr = sp & 255;
					const sg = (sp >>> 8) & 255;
					const sb = (sp >>> 16) & 255;
					const dr = dp & 255;
					const dg = (dp >>> 8) & 255;
					const db = (dp >>> 16) & 255;
					const r =
						((dr <= 127
							? 2 * sr * dr * inv255
							: 255 - 2 * (255 - sr) * (255 - dr) * inv255) +
							0.5) |
						0;
					const g =
						((dg <= 127
							? 2 * sg * dg * inv255
							: 255 - 2 * (255 - sg) * (255 - dg) * inv255) +
							0.5) |
						0;
					const b =
						((db <= 127
							? 2 * sb * db * inv255
							: 255 - 2 * (255 - sb) * (255 - db) * inv255) +
							0.5) |
						0;
					dstU32[pIdx] = (0xff000000 | (b << 16) | (g << 8) | r) >>> 0;
				}
			}
			let prevSp = 0;
			let prevDp = 0;
			let prevOut = 0;
			for (; px <= maxX; px++) {
				const cu = u;
				const cv = v;
				u += duDx;
				v += dvDx;
				const pIdx = rowOff + px;
				if (clipMask && clipMask[pIdx] === 0) continue;
				if (cu < 0 || cu >= 1 || cv < 0 || cv >= 1) continue;
				const ix = Math.floor(sx + cu * sw);
				const iy = Math.floor(sy + cv * sh);
				if (ix < 0 || ix >= imgW || iy < 0 || iy >= imgH) continue;
				const dp = dstU32[pIdx];
				const da = dp >>> 24;
				const sp = srcU32[iy * imgW + ix];
				const sa = sp >>> 24;
				if (sa === 0) {
					if (da === 0) dstU32[pIdx] = 0;
					continue;
				}
				if (sp === prevSp && dp === prevDp) {
					dstU32[pIdx] = prevOut;
					continue;
				}
				const srcA = sa * gaScale;
				if (da === 0) {
					const out = ((clampByte(srcA * 255) << 24) | (sp & 0x00ffffff)) >>> 0;
					prevSp = sp;
					prevDp = dp;
					prevOut = out;
					dstU32[pIdx] = out;
					continue;
				}
				const sr = sp & 255;
				const sg = (sp >>> 8) & 255;
				const sb = (sp >>> 16) & 255;
				const dr = dp & 255;
				const dg = (dp >>> 8) & 255;
				const db = (dp >>> 16) & 255;
				let br: number;
				let bg: number;
				let bb: number;
				if (drawOp === 'multiply') {
					br = sr * dr * inv255;
					bg = sg * dg * inv255;
					bb = sb * db * inv255;
				} else if (drawOp === 'screen') {
					br = 255 - (255 - sr) * (255 - dr) * inv255;
					bg = 255 - (255 - sg) * (255 - dg) * inv255;
					bb = 255 - (255 - sb) * (255 - db) * inv255;
				} else if (drawOp === 'darken') {
					br = sr < dr ? sr : dr;
					bg = sg < dg ? sg : dg;
					bb = sb < db ? sb : db;
				} else if (drawOp === 'lighten') {
					br = sr > dr ? sr : dr;
					bg = sg > dg ? sg : dg;
					bb = sb > db ? sb : db;
				} else if (drawOp === 'difference') {
					br = sr > dr ? sr - dr : dr - sr;
					bg = sg > dg ? sg - dg : dg - sg;
					bb = sb > db ? sb - db : db - sb;
				} else if (drawOp === 'exclusion') {
					br = sr + dr - 2 * sr * dr * inv255;
					bg = sg + dg - 2 * sg * dg * inv255;
					bb = sb + db - 2 * sb * db * inv255;
				} else if (drawOp === 'overlay') {
					br =
						dr <= 127
							? 2 * sr * dr * inv255
							: 255 - 2 * (255 - sr) * (255 - dr) * inv255;
					bg =
						dg <= 127
							? 2 * sg * dg * inv255
							: 255 - 2 * (255 - sg) * (255 - dg) * inv255;
					bb =
						db <= 127
							? 2 * sb * db * inv255
							: 255 - 2 * (255 - sb) * (255 - db) * inv255;
				} else if (drawOp === 'hard-light') {
					br =
						sr <= 127
							? 2 * sr * dr * inv255
							: 255 - 2 * (255 - sr) * (255 - dr) * inv255;
					bg =
						sg <= 127
							? 2 * sg * dg * inv255
							: 255 - 2 * (255 - sg) * (255 - dg) * inv255;
					bb =
						sb <= 127
							? 2 * sb * db * inv255
							: 255 - 2 * (255 - sb) * (255 - db) * inv255;
				} else if (drawOp === 'color-dodge') {
					br =
						dr === 0
							? 0
							: sr === 255
								? 255
								: Math.min(255, dr / (1 - sr / 255));
					bg =
						dg === 0
							? 0
							: sg === 255
								? 255
								: Math.min(255, dg / (1 - sg / 255));
					bb =
						db === 0
							? 0
							: sb === 255
								? 255
								: Math.min(255, db / (1 - sb / 255));
				} else if (drawOp === 'color-burn') {
					br =
						dr === 255
							? 255
							: sr === 0
								? 0
								: 255 - Math.min(255, (255 - dr) / (sr / 255));
					bg =
						dg === 255
							? 255
							: sg === 0
								? 0
								: 255 - Math.min(255, (255 - dg) / (sg / 255));
					bb =
						db === 255
							? 255
							: sb === 0
								? 0
								: 255 - Math.min(255, (255 - db) / (sb / 255));
				} else {
					const cbR = dr * inv255;
					const csR = sr * inv255;
					br =
						(csR <= 0.5
							? cbR - (1 - 2 * csR) * cbR * (1 - cbR)
							: cbR +
								(2 * csR - 1) *
									((cbR <= 0.25
										? ((16 * cbR - 12) * cbR + 4) * cbR
										: Math.sqrt(cbR)) -
										cbR)) * 255;
					const cbG = dg * inv255;
					const csG = sg * inv255;
					bg =
						(csG <= 0.5
							? cbG - (1 - 2 * csG) * cbG * (1 - cbG)
							: cbG +
								(2 * csG - 1) *
									((cbG <= 0.25
										? ((16 * cbG - 12) * cbG + 4) * cbG
										: Math.sqrt(cbG)) -
										cbG)) * 255;
					const cbB = db * inv255;
					const csB = sb * inv255;
					bb =
						(csB <= 0.5
							? cbB - (1 - 2 * csB) * cbB * (1 - cbB)
							: cbB +
								(2 * csB - 1) *
									((cbB <= 0.25
										? ((16 * cbB - 12) * cbB + 4) * cbB
										: Math.sqrt(cbB)) -
										cbB)) * 255;
				}
				const invSrcA = 1 - srcA;
				let out: number;
				if (da === 255) {
					const r = clampByte(invSrcA * dr + srcA * br);
					const g = clampByte(invSrcA * dg + srcA * bg);
					const b = clampByte(invSrcA * db + srcA * bb);
					out = (0xff000000 | (b << 16) | (g << 8) | r) >>> 0;
				} else {
					const dstA = da * inv255;
					const kBoth = srcA * dstA;
					const outA = srcA + dstA - kBoth;
					if (outA <= 0) {
						dstU32[pIdx] = 0;
						continue;
					}
					const invOutA = 1 / outA;
					const kSrc = srcA * (1 - dstA);
					const kDst = dstA * invSrcA;
					const r = clampByte((kSrc * sr + kDst * dr + kBoth * br) * invOutA);
					const g = clampByte((kSrc * sg + kDst * dg + kBoth * bg) * invOutA);
					const b = clampByte((kSrc * sb + kDst * db + kBoth * bb) * invOutA);
					out =
						((clampByte(outA * 255) << 24) | (b << 16) | (g << 8) | r) >>> 0;
				}
				prevSp = sp;
				prevDp = dp;
				prevOut = out;
				dstU32[pIdx] = out;
			}
		}
	}

	private _drawImage1to1SepBlend(
		drawOp: string,
		srcU32: Uint32Array,
		dstU32: Uint32Array,
		imgW: number,
		cw: number,
		srcRowPx: number,
		dstRowPx: number,
		clipY0: number,
		clipY1: number,
		copyW: number,
		globalAlpha: number,
	): void {
		const inv255 = 1 / 255;
		const gaScale = globalAlpha * inv255;
		const fastOp =
			globalAlpha === 1
				? drawOp === 'multiply'
					? 0
					: drawOp === 'screen'
						? 1
						: drawOp === 'overlay'
							? 2
							: drawOp === 'darken'
								? 3
								: drawOp === 'lighten'
									? 4
									: drawOp === 'difference'
										? 5
										: drawOp === 'exclusion'
											? 6
											: -1
				: -1;
		for (let row = clipY0; row < clipY1; row++) {
			let col = 0;
			if (fastOp === 0) {
				for (; col < copyW; col++) {
					const di = dstRowPx + col;
					const dp = dstU32[di];
					const sp = srcU32[srcRowPx + col];
					if ((dp & sp) >>> 24 !== 255) break;
					const r = ((sp & 255) * (dp & 255) * inv255 + 0.5) | 0;
					const g =
						(((sp >>> 8) & 255) * ((dp >>> 8) & 255) * inv255 + 0.5) | 0;
					const b =
						(((sp >>> 16) & 255) * ((dp >>> 16) & 255) * inv255 + 0.5) | 0;
					dstU32[di] = (0xff000000 | (b << 16) | (g << 8) | r) >>> 0;
				}
			} else if (fastOp === 1) {
				for (; col < copyW; col++) {
					const di = dstRowPx + col;
					const dp = dstU32[di];
					const sp = srcU32[srcRowPx + col];
					if ((dp & sp) >>> 24 !== 255) break;
					const r =
						(255 - (255 - (sp & 255)) * (255 - (dp & 255)) * inv255 + 0.5) | 0;
					const g =
						(255 -
							(255 - ((sp >>> 8) & 255)) * (255 - ((dp >>> 8) & 255)) * inv255 +
							0.5) |
						0;
					const b =
						(255 -
							(255 - ((sp >>> 16) & 255)) *
								(255 - ((dp >>> 16) & 255)) *
								inv255 +
							0.5) |
						0;
					dstU32[di] = (0xff000000 | (b << 16) | (g << 8) | r) >>> 0;
				}
			} else if (fastOp === 2) {
				for (; col < copyW; col++) {
					const di = dstRowPx + col;
					const dp = dstU32[di];
					const sp = srcU32[srcRowPx + col];
					if ((dp & sp) >>> 24 !== 255) break;
					const sr = sp & 255;
					const sg = (sp >>> 8) & 255;
					const sb = (sp >>> 16) & 255;
					const dr = dp & 255;
					const dg = (dp >>> 8) & 255;
					const db = (dp >>> 16) & 255;
					const r =
						((dr <= 127
							? 2 * sr * dr * inv255
							: 255 - 2 * (255 - sr) * (255 - dr) * inv255) +
							0.5) |
						0;
					const g =
						((dg <= 127
							? 2 * sg * dg * inv255
							: 255 - 2 * (255 - sg) * (255 - dg) * inv255) +
							0.5) |
						0;
					const b =
						((db <= 127
							? 2 * sb * db * inv255
							: 255 - 2 * (255 - sb) * (255 - db) * inv255) +
							0.5) |
						0;
					dstU32[di] = (0xff000000 | (b << 16) | (g << 8) | r) >>> 0;
				}
			} else if (fastOp === 3) {
				for (; col < copyW; col++) {
					const di = dstRowPx + col;
					const dp = dstU32[di];
					const sp = srcU32[srcRowPx + col];
					if ((dp & sp) >>> 24 !== 255) break;
					const sr = sp & 255;
					const sg = (sp >>> 8) & 255;
					const sb = (sp >>> 16) & 255;
					const dr = dp & 255;
					const dg = (dp >>> 8) & 255;
					const db = (dp >>> 16) & 255;
					const r = sr < dr ? sr : dr;
					const g = sg < dg ? sg : dg;
					const b = sb < db ? sb : db;
					dstU32[di] = (0xff000000 | (b << 16) | (g << 8) | r) >>> 0;
				}
			} else if (fastOp === 4) {
				for (; col < copyW; col++) {
					const di = dstRowPx + col;
					const dp = dstU32[di];
					const sp = srcU32[srcRowPx + col];
					if ((dp & sp) >>> 24 !== 255) break;
					const sr = sp & 255;
					const sg = (sp >>> 8) & 255;
					const sb = (sp >>> 16) & 255;
					const dr = dp & 255;
					const dg = (dp >>> 8) & 255;
					const db = (dp >>> 16) & 255;
					const r = sr > dr ? sr : dr;
					const g = sg > dg ? sg : dg;
					const b = sb > db ? sb : db;
					dstU32[di] = (0xff000000 | (b << 16) | (g << 8) | r) >>> 0;
				}
			} else if (fastOp === 5) {
				for (; col < copyW; col++) {
					const di = dstRowPx + col;
					const dp = dstU32[di];
					const sp = srcU32[srcRowPx + col];
					if ((dp & sp) >>> 24 !== 255) break;
					const sr = sp & 255;
					const sg = (sp >>> 8) & 255;
					const sb = (sp >>> 16) & 255;
					const dr = dp & 255;
					const dg = (dp >>> 8) & 255;
					const db = (dp >>> 16) & 255;
					const r = sr > dr ? sr - dr : dr - sr;
					const g = sg > dg ? sg - dg : dg - sg;
					const b = sb > db ? sb - db : db - sb;
					dstU32[di] = (0xff000000 | (b << 16) | (g << 8) | r) >>> 0;
				}
			} else if (fastOp === 6) {
				for (; col < copyW; col++) {
					const di = dstRowPx + col;
					const dp = dstU32[di];
					const sp = srcU32[srcRowPx + col];
					if ((dp & sp) >>> 24 !== 255) break;
					const sr = sp & 255;
					const sg = (sp >>> 8) & 255;
					const sb = (sp >>> 16) & 255;
					const dr = dp & 255;
					const dg = (dp >>> 8) & 255;
					const db = (dp >>> 16) & 255;
					const r = (sr + dr - 2 * sr * dr * inv255 + 0.5) | 0;
					const g = (sg + dg - 2 * sg * dg * inv255 + 0.5) | 0;
					const b = (sb + db - 2 * sb * db * inv255 + 0.5) | 0;
					dstU32[di] = (0xff000000 | (b << 16) | (g << 8) | r) >>> 0;
				}
			}
			let prevSp = 0;
			let prevDp = 0;
			let prevOut = 0;
			for (; col < copyW; col++) {
				const di = dstRowPx + col;
				const dp = dstU32[di];
				const da = dp >>> 24;
				const sp = srcU32[srcRowPx + col];
				const sa = sp >>> 24;
				if (sa === 0) {
					if (da === 0) dstU32[di] = 0;
					continue;
				}
				if (sp === prevSp && dp === prevDp) {
					dstU32[di] = prevOut;
					continue;
				}
				const srcA = sa * gaScale;
				if (da === 0) {
					const out = ((clampByte(srcA * 255) << 24) | (sp & 0x00ffffff)) >>> 0;
					prevSp = sp;
					prevDp = dp;
					prevOut = out;
					dstU32[di] = out;
					continue;
				}
				const sr = sp & 255;
				const sg = (sp >>> 8) & 255;
				const sb = (sp >>> 16) & 255;
				const dr = dp & 255;
				const dg = (dp >>> 8) & 255;
				const db = (dp >>> 16) & 255;
				let br: number;
				let bg: number;
				let bb: number;
				if (drawOp === 'multiply') {
					br = sr * dr * inv255;
					bg = sg * dg * inv255;
					bb = sb * db * inv255;
				} else if (drawOp === 'screen') {
					br = 255 - (255 - sr) * (255 - dr) * inv255;
					bg = 255 - (255 - sg) * (255 - dg) * inv255;
					bb = 255 - (255 - sb) * (255 - db) * inv255;
				} else if (drawOp === 'darken') {
					br = sr < dr ? sr : dr;
					bg = sg < dg ? sg : dg;
					bb = sb < db ? sb : db;
				} else if (drawOp === 'lighten') {
					br = sr > dr ? sr : dr;
					bg = sg > dg ? sg : dg;
					bb = sb > db ? sb : db;
				} else if (drawOp === 'difference') {
					br = sr > dr ? sr - dr : dr - sr;
					bg = sg > dg ? sg - dg : dg - sg;
					bb = sb > db ? sb - db : db - sb;
				} else if (drawOp === 'exclusion') {
					br = sr + dr - 2 * sr * dr * inv255;
					bg = sg + dg - 2 * sg * dg * inv255;
					bb = sb + db - 2 * sb * db * inv255;
				} else if (drawOp === 'overlay') {
					br =
						dr <= 127
							? 2 * sr * dr * inv255
							: 255 - 2 * (255 - sr) * (255 - dr) * inv255;
					bg =
						dg <= 127
							? 2 * sg * dg * inv255
							: 255 - 2 * (255 - sg) * (255 - dg) * inv255;
					bb =
						db <= 127
							? 2 * sb * db * inv255
							: 255 - 2 * (255 - sb) * (255 - db) * inv255;
				} else if (drawOp === 'hard-light') {
					br =
						sr <= 127
							? 2 * sr * dr * inv255
							: 255 - 2 * (255 - sr) * (255 - dr) * inv255;
					bg =
						sg <= 127
							? 2 * sg * dg * inv255
							: 255 - 2 * (255 - sg) * (255 - dg) * inv255;
					bb =
						sb <= 127
							? 2 * sb * db * inv255
							: 255 - 2 * (255 - sb) * (255 - db) * inv255;
				} else if (drawOp === 'color-dodge') {
					br =
						dr === 0
							? 0
							: sr === 255
								? 255
								: Math.min(255, dr / (1 - sr / 255));
					bg =
						dg === 0
							? 0
							: sg === 255
								? 255
								: Math.min(255, dg / (1 - sg / 255));
					bb =
						db === 0
							? 0
							: sb === 255
								? 255
								: Math.min(255, db / (1 - sb / 255));
				} else if (drawOp === 'color-burn') {
					br =
						dr === 255
							? 255
							: sr === 0
								? 0
								: 255 - Math.min(255, (255 - dr) / (sr / 255));
					bg =
						dg === 255
							? 255
							: sg === 0
								? 0
								: 255 - Math.min(255, (255 - dg) / (sg / 255));
					bb =
						db === 255
							? 255
							: sb === 0
								? 0
								: 255 - Math.min(255, (255 - db) / (sb / 255));
				} else {
					const cbR = dr * inv255;
					const csR = sr * inv255;
					br =
						(csR <= 0.5
							? cbR - (1 - 2 * csR) * cbR * (1 - cbR)
							: cbR +
								(2 * csR - 1) *
									((cbR <= 0.25
										? ((16 * cbR - 12) * cbR + 4) * cbR
										: Math.sqrt(cbR)) -
										cbR)) * 255;
					const cbG = dg * inv255;
					const csG = sg * inv255;
					bg =
						(csG <= 0.5
							? cbG - (1 - 2 * csG) * cbG * (1 - cbG)
							: cbG +
								(2 * csG - 1) *
									((cbG <= 0.25
										? ((16 * cbG - 12) * cbG + 4) * cbG
										: Math.sqrt(cbG)) -
										cbG)) * 255;
					const cbB = db * inv255;
					const csB = sb * inv255;
					bb =
						(csB <= 0.5
							? cbB - (1 - 2 * csB) * cbB * (1 - cbB)
							: cbB +
								(2 * csB - 1) *
									((cbB <= 0.25
										? ((16 * cbB - 12) * cbB + 4) * cbB
										: Math.sqrt(cbB)) -
										cbB)) * 255;
				}
				const invSrcA = 1 - srcA;
				let out: number;
				if (da === 255) {
					const r = clampByte(invSrcA * dr + srcA * br);
					const g = clampByte(invSrcA * dg + srcA * bg);
					const b = clampByte(invSrcA * db + srcA * bb);
					out = (0xff000000 | (b << 16) | (g << 8) | r) >>> 0;
				} else {
					const dstA = da * inv255;
					const kBoth = srcA * dstA;
					const outA = srcA + dstA - kBoth;
					if (outA <= 0) {
						dstU32[di] = 0;
						continue;
					}
					const invOutA = 1 / outA;
					const kSrc = srcA * (1 - dstA);
					const kDst = dstA * invSrcA;
					const r = clampByte((kSrc * sr + kDst * dr + kBoth * br) * invOutA);
					const g = clampByte((kSrc * sg + kDst * dg + kBoth * bg) * invOutA);
					const b = clampByte((kSrc * sb + kDst * db + kBoth * bb) * invOutA);
					out =
						((clampByte(outA * 255) << 24) | (b << 16) | (g << 8) | r) >>> 0;
				}
				prevSp = sp;
				prevDp = dp;
				prevOut = out;
				dstU32[di] = out;
			}
			srcRowPx += imgW;
			dstRowPx += cw;
		}
	}

	private _drawImageScaledSourceOverGa1(
		srcU32: Uint32Array,
		dstU32: Uint32Array,
		imgW: number,
		imgH: number,
		cw: number,
		minX: number,
		minY: number,
		maxY: number,
		spanW: number,
		ixLut: Int32Array,
		tdy: number,
		tdh: number,
		sy: number,
		sh: number,
		clipMask: Uint8Array | null,
	): void {
		const invTdh = 1 / tdh;
		if (!clipMask) {
			let prevSp = 0;
			let prevDp = 0;
			let prevOut = 0;
			for (let py = minY; py <= maxY; py++) {
				const v = (py + 0.5 - tdy) * invTdh;
				if (v < 0 || v >= 1) continue;
				const iy = Math.floor(sy + v * sh);
				if (iy < 0 || iy >= imgH) continue;
				const srcRowPx = iy * imgW;
				const dstRowPx = py * cw + minX;
				for (let col = 0; col < spanW; col++) {
					const ix = ixLut[col];
					if (ix < 0) continue;
					const sp = srcU32[srcRowPx + ix];
					const sa = sp >>> 24;
					if (sa === 0) continue;
					const di = dstRowPx + col;
					if (sa === 255) {
						dstU32[di] = sp;
						continue;
					}
					const dp = dstU32[di];
					const da = dp >>> 24;
					if (da === 0) {
						dstU32[di] = sp;
						continue;
					}
					if (sp === prevSp && dp === prevDp) {
						dstU32[di] = prevOut;
						continue;
					}
					let out: number;
					if (da === 255) {
						const invSa = 255 - sa;
						const r =
							(((sp & 255) * sa + (dp & 255) * invSa + 127) * 257) >>> 16;
						const g =
							((((sp >>> 8) & 255) * sa + ((dp >>> 8) & 255) * invSa + 127) *
								257) >>>
							16;
						const b =
							((((sp >>> 16) & 255) * sa + ((dp >>> 16) & 255) * invSa + 127) *
								257) >>>
							16;
						out = (0xff000000 | (b << 16) | (g << 8) | r) >>> 0;
					} else {
						const srcA = sa * (1 / 255);
						const dstA = da * (1 / 255);
						const invSrcA = 1 - srcA;
						const dstW = dstA * invSrcA;
						const outA = srcA + dstW;
						const invOutA = 1 / outA;
						const r = clampByte(
							((sp & 255) * srcA + (dp & 255) * dstW) * invOutA,
						);
						const g = clampByte(
							(((sp >>> 8) & 255) * srcA + ((dp >>> 8) & 255) * dstW) * invOutA,
						);
						const b = clampByte(
							(((sp >>> 16) & 255) * srcA + ((dp >>> 16) & 255) * dstW) *
								invOutA,
						);
						out =
							((clampByte(outA * 255) << 24) | (b << 16) | (g << 8) | r) >>> 0;
					}
					prevSp = sp;
					prevDp = dp;
					prevOut = out;
					dstU32[di] = out;
				}
			}
		} else {
			for (let py = minY; py <= maxY; py++) {
				const v = (py + 0.5 - tdy) * invTdh;
				if (v < 0 || v >= 1) continue;
				const iy = Math.floor(sy + v * sh);
				if (iy < 0 || iy >= imgH) continue;
				const srcRowPx = iy * imgW;
				const dstRowPx = py * cw + minX;
				for (let col = 0; col < spanW; col++) {
					const di = dstRowPx + col;
					if (clipMask[di] === 0) continue;
					const ix = ixLut[col];
					if (ix < 0) continue;
					const sp = srcU32[srcRowPx + ix];
					const sa = sp >>> 24;
					if (sa === 0) continue;
					if (sa === 255) {
						dstU32[di] = sp;
					} else {
						const dp = dstU32[di];
						const da = dp >>> 24;
						if (da === 0) {
							dstU32[di] = sp;
						} else if (da === 255) {
							const srcA = sa / 255;
							const invSrcA = 1 - srcA;
							const r = ((sp & 255) * srcA + (dp & 255) * invSrcA + 0.5) | 0;
							const g =
								(((sp >>> 8) & 255) * srcA +
									((dp >>> 8) & 255) * invSrcA +
									0.5) |
								0;
							const b =
								(((sp >>> 16) & 255) * srcA +
									((dp >>> 16) & 255) * invSrcA +
									0.5) |
								0;
							dstU32[di] = (0xff000000 | (b << 16) | (g << 8) | r) >>> 0;
						} else {
							const srcA = sa / 255;
							const dstA = da / 255;
							const invSrcA = 1 - srcA;
							const outA = srcA + dstA * invSrcA;
							const invOutA = 1 / outA;
							const dstW = dstA * invSrcA;
							const r = clampByte(
								((sp & 255) * srcA + (dp & 255) * dstW) * invOutA,
							);
							const g = clampByte(
								(((sp >>> 8) & 255) * srcA + ((dp >>> 8) & 255) * dstW) *
									invOutA,
							);
							const b = clampByte(
								(((sp >>> 16) & 255) * srcA + ((dp >>> 16) & 255) * dstW) *
									invOutA,
							);
							dstU32[di] =
								((clampByte(outA * 255) << 24) | (b << 16) | (g << 8) | r) >>>
								0;
						}
					}
				}
			}
		}
	}

	private _drawImageRotatedCopyGa1(
		srcU32: Uint32Array,
		dstU32: Uint32Array,
		imgW: number,
		imgH: number,
		cw: number,
		minX: number,
		maxX: number,
		minY: number,
		maxY: number,
		ia: number,
		ib: number,
		ic: number,
		id: number,
		ie: number,
		if_: number,
		dx: number,
		dy: number,
		invDw: number,
		invDh: number,
		sx: number,
		sy: number,
		sw: number,
		sh: number,
		clipMask: Uint8Array | null,
	): void {
		const duDx = ia * invDw;
		const dvDx = ib * invDh;
		const duDy = ic * invDw;
		const dvDy = id * invDh;
		const tx0 = minX + 0.5;
		const baseU0 = (ia * tx0 + ie - dx) * invDw;
		const baseV0 = (ib * tx0 + if_ - dy) * invDh;
		if (!clipMask) {
			for (let py = minY; py <= maxY; py++) {
				const ty = py + 0.5;
				let u = baseU0 + ty * duDy;
				let v = baseV0 + ty * dvDy;
				const rowOff = py * cw;
				for (let px = minX; px <= maxX; px++) {
					const cu = u;
					const cv = v;
					u += duDx;
					v += dvDx;
					if (cu < 0 || cu >= 1 || cv < 0 || cv >= 1) continue;
					const ix = Math.floor(sx + cu * sw);
					const iy = Math.floor(sy + cv * sh);
					if (ix < 0 || ix >= imgW || iy < 0 || iy >= imgH) continue;
					dstU32[rowOff + px] = srcU32[iy * imgW + ix];
				}
			}
		} else {
			for (let py = minY; py <= maxY; py++) {
				const ty = py + 0.5;
				let u = baseU0 + ty * duDy;
				let v = baseV0 + ty * dvDy;
				const rowOff = py * cw;
				for (let px = minX; px <= maxX; px++) {
					const cu = u;
					const cv = v;
					u += duDx;
					v += dvDx;
					const pIdx = rowOff + px;
					if (clipMask[pIdx] === 0) continue;
					if (cu < 0 || cu >= 1 || cv < 0 || cv >= 1) continue;
					const ix = Math.floor(sx + cu * sw);
					const iy = Math.floor(sy + cv * sh);
					if (ix < 0 || ix >= imgW || iy < 0 || iy >= imgH) continue;
					dstU32[pIdx] = srcU32[iy * imgW + ix];
				}
			}
		}
	}

	private _drawImageRotatedSourceOver(
		srcU32: Uint32Array,
		dstU32: Uint32Array,
		imgW: number,
		imgH: number,
		cw: number,
		minX: number,
		maxX: number,
		minY: number,
		maxY: number,
		ia: number,
		ib: number,
		ic: number,
		id: number,
		ie: number,
		if_: number,
		dx: number,
		dy: number,
		invDw: number,
		invDh: number,
		sx: number,
		sy: number,
		sw: number,
		sh: number,
		globalAlpha: number,
		clipMask: Uint8Array | null,
	): void {
		const duDx = ia * invDw;
		const dvDx = ib * invDh;
		const duDy = ic * invDw;
		const dvDy = id * invDh;
		const tx0 = minX + 0.5;
		const baseU0 = (ia * tx0 + ie - dx) * invDw;
		const baseV0 = (ib * tx0 + if_ - dy) * invDh;
		if (globalAlpha === 1) {
			let prevSp = 0;
			let prevDp = 0;
			let prevOut = 0;
			for (let py = minY; py <= maxY; py++) {
				const ty = py + 0.5;
				let u = baseU0 + ty * duDy;
				let v = baseV0 + ty * dvDy;
				const rowOff = py * cw;
				for (let px = minX; px <= maxX; px++) {
					const cu = u;
					const cv = v;
					u += duDx;
					v += dvDx;
					const pIdx = rowOff + px;
					if (clipMask && clipMask[pIdx] === 0) continue;
					if (cu < 0 || cu >= 1 || cv < 0 || cv >= 1) continue;
					const ix = Math.floor(sx + cu * sw);
					const iy = Math.floor(sy + cv * sh);
					if (ix < 0 || ix >= imgW || iy < 0 || iy >= imgH) continue;
					const sp = srcU32[iy * imgW + ix];
					const sa = sp >>> 24;
					if (sa === 0) continue;
					if (sa === 255) {
						dstU32[pIdx] = sp;
						continue;
					}
					const dp = dstU32[pIdx];
					const da = dp >>> 24;
					if (da === 0) {
						dstU32[pIdx] = sp;
						continue;
					}
					if (sp === prevSp && dp === prevDp) {
						dstU32[pIdx] = prevOut;
						continue;
					}
					let out: number;
					if (da === 255) {
						const invSa = 255 - sa;
						const r =
							(((sp & 255) * sa + (dp & 255) * invSa + 127) * 257) >>> 16;
						const g =
							((((sp >>> 8) & 255) * sa + ((dp >>> 8) & 255) * invSa + 127) *
								257) >>>
							16;
						const b =
							((((sp >>> 16) & 255) * sa + ((dp >>> 16) & 255) * invSa + 127) *
								257) >>>
							16;
						out = (0xff000000 | (b << 16) | (g << 8) | r) >>> 0;
					} else {
						const srcA = sa * (1 / 255);
						const dstA = da * (1 / 255);
						const invSrcA = 1 - srcA;
						const dstW = dstA * invSrcA;
						const outA = srcA + dstW;
						const invOutA = 1 / outA;
						const r = clampByte(
							((sp & 255) * srcA + (dp & 255) * dstW) * invOutA,
						);
						const g = clampByte(
							(((sp >>> 8) & 255) * srcA + ((dp >>> 8) & 255) * dstW) * invOutA,
						);
						const b = clampByte(
							(((sp >>> 16) & 255) * srcA + ((dp >>> 16) & 255) * dstW) *
								invOutA,
						);
						out =
							((clampByte(outA * 255) << 24) | (b << 16) | (g << 8) | r) >>> 0;
					}
					prevSp = sp;
					prevDp = dp;
					prevOut = out;
					dstU32[pIdx] = out;
				}
			}
		} else {
			const invGa = 1 - globalAlpha;
			const gaInv255 = globalAlpha * (1 / 255);
			const inv255 = 1 / 255;
			let prevSp = 0;
			let prevDp = 0;
			let prevOut = 0;
			for (let py = minY; py <= maxY; py++) {
				const ty = py + 0.5;
				let u = baseU0 + ty * duDy;
				let v = baseV0 + ty * dvDy;
				const rowOff = py * cw;
				for (let px = minX; px <= maxX; px++) {
					const cu = u;
					const cv = v;
					u += duDx;
					v += dvDx;
					const pIdx = rowOff + px;
					if (clipMask && clipMask[pIdx] === 0) continue;
					if (cu < 0 || cu >= 1 || cv < 0 || cv >= 1) continue;
					const ix = Math.floor(sx + cu * sw);
					const iy = Math.floor(sy + cv * sh);
					if (ix < 0 || ix >= imgW || iy < 0 || iy >= imgH) continue;
					const sp = srcU32[iy * imgW + ix];
					const sa = sp >>> 24;
					if (sa === 0) continue;
					const dp = dstU32[pIdx];
					if (sp === prevSp && dp === prevDp) {
						dstU32[pIdx] = prevOut;
						continue;
					}
					const da = dp >>> 24;
					let out: number;
					if (sa === 255 && da === 255) {
						const r = ((sp & 255) * globalAlpha + (dp & 255) * invGa + 0.5) | 0;
						const g =
							(((sp >>> 8) & 255) * globalAlpha +
								((dp >>> 8) & 255) * invGa +
								0.5) |
							0;
						const b =
							(((sp >>> 16) & 255) * globalAlpha +
								((dp >>> 16) & 255) * invGa +
								0.5) |
							0;
						out = (0xff000000 | (b << 16) | (g << 8) | r) >>> 0;
					} else if (da === 0) {
						const srcA = sa * gaInv255;
						out = ((clampByte(srcA * 255) << 24) | (sp & 0xffffff)) >>> 0;
					} else if (da === 255) {
						const srcA = sa * gaInv255;
						const invSrcA = 1 - srcA;
						const r = ((sp & 255) * srcA + (dp & 255) * invSrcA + 0.5) | 0;
						const g =
							(((sp >>> 8) & 255) * srcA + ((dp >>> 8) & 255) * invSrcA + 0.5) |
							0;
						const b =
							(((sp >>> 16) & 255) * srcA +
								((dp >>> 16) & 255) * invSrcA +
								0.5) |
							0;
						out = (0xff000000 | (b << 16) | (g << 8) | r) >>> 0;
					} else {
						const srcA = sa * gaInv255;
						const dstA = da * inv255;
						const invSrcA = 1 - srcA;
						const dstW = dstA * invSrcA;
						const outA = srcA + dstW;
						const invOutA = 1 / outA;
						const r = clampByte(
							((sp & 255) * srcA + (dp & 255) * dstW) * invOutA,
						);
						const g = clampByte(
							(((sp >>> 8) & 255) * srcA + ((dp >>> 8) & 255) * dstW) * invOutA,
						);
						const b = clampByte(
							(((sp >>> 16) & 255) * srcA + ((dp >>> 16) & 255) * dstW) *
								invOutA,
						);
						out =
							((clampByte(outA * 255) << 24) | (b << 16) | (g << 8) | r) >>> 0;
					}
					prevSp = sp;
					prevDp = dp;
					prevOut = out;
					dstU32[pIdx] = out;
				}
			}
		}
	}

	// -- Internal Rasterization Helpers --

	private _averageScale(): number {
		const m = this._state.matrix;
		const sx = Math.sqrt(m[0] * m[0] + m[1] * m[1]);
		const sy = Math.sqrt(m[2] * m[2] + m[3] * m[3]);
		return (sx + sy) / 2;
	}

	private _sampleStyle(
		style: VirtualCanvasStyle,
		solidColor: RGBA,
		px: number,
		py: number,
	): RGBA {
		if (style instanceof VirtualCanvasGradient) {
			return style.sample(px + 0.5, py + 0.5);
		}
		if (style instanceof VirtualCanvasPattern) {
			return style.sample(px + 0.5, py + 0.5);
		}
		return solidColor;
	}

	private _blendPixel(
		idx: number,
		sr: number,
		sg: number,
		sb: number,
		sa: number,
	): void {
		const buf = this.canvas.getPixelBuffer();
		const op = this._state.globalCompositeOperation;
		const srcA = clampUnit(sa);

		if (op === 'copy') {
			buf[idx] = sr;
			buf[idx + 1] = sg;
			buf[idx + 2] = sb;
			buf[idx + 3] = clampByte(srcA * 255);
			return;
		}

		if (srcA === 0 && op === 'source-over') return;

		const dr = buf[idx];
		const dg = buf[idx + 1];
		const db = buf[idx + 2];
		const dstA = buf[idx + 3] / 255;

		if (op === 'source-over') {
			if (srcA === 1 || dstA === 0) {
				buf[idx] = sr;
				buf[idx + 1] = sg;
				buf[idx + 2] = sb;
				buf[idx + 3] = clampByte(srcA * 255);
				return;
			}
			const outA = srcA + dstA * (1 - srcA);
			const invA = 1 / outA;
			buf[idx] = clampByte((sr * srcA + dr * dstA * (1 - srcA)) * invA);
			buf[idx + 1] = clampByte((sg * srcA + dg * dstA * (1 - srcA)) * invA);
			buf[idx + 2] = clampByte((sb * srcA + db * dstA * (1 - srcA)) * invA);
			buf[idx + 3] = clampByte(outA * 255);
			return;
		}

		let fa: number;
		let fb: number;
		switch (op) {
			case 'source-in':
				fa = dstA;
				fb = 0;
				break;
			case 'source-out':
				fa = 1 - dstA;
				fb = 0;
				break;
			case 'source-atop':
				fa = dstA;
				fb = 1 - srcA;
				break;
			case 'destination-over':
				fa = 1 - dstA;
				fb = 1;
				break;
			case 'destination-in':
				fa = 0;
				fb = srcA;
				break;
			case 'destination-out':
				fa = 0;
				fb = 1 - srcA;
				break;
			case 'destination-atop':
				fa = 1 - dstA;
				fb = srcA;
				break;
			case 'lighter':
				fa = 1;
				fb = 1;
				break;
			case 'xor':
				fa = 1 - dstA;
				fb = 1 - srcA;
				break;
			case 'multiply': {
				const mr = (sr * dr) / 255;
				const mg = (sg * dg) / 255;
				const mb = (sb * db) / 255;
				const outA = srcA + dstA - srcA * dstA;
				if (outA <= 0) {
					buf[idx] = buf[idx + 1] = buf[idx + 2] = buf[idx + 3] = 0;
					return;
				}
				buf[idx] = clampByte(
					(srcA * (1 - dstA) * sr + dstA * (1 - srcA) * dr + srcA * dstA * mr) /
						outA,
				);
				buf[idx + 1] = clampByte(
					(srcA * (1 - dstA) * sg + dstA * (1 - srcA) * dg + srcA * dstA * mg) /
						outA,
				);
				buf[idx + 2] = clampByte(
					(srcA * (1 - dstA) * sb + dstA * (1 - srcA) * db + srcA * dstA * mb) /
						outA,
				);
				buf[idx + 3] = clampByte(outA * 255);
				return;
			}
			case 'screen': {
				const scR = 255 - ((255 - sr) * (255 - dr)) / 255;
				const scG = 255 - ((255 - sg) * (255 - dg)) / 255;
				const scB = 255 - ((255 - sb) * (255 - db)) / 255;
				const outA = srcA + dstA - srcA * dstA;
				if (outA <= 0) {
					buf[idx] = buf[idx + 1] = buf[idx + 2] = buf[idx + 3] = 0;
					return;
				}
				buf[idx] = clampByte(
					(srcA * (1 - dstA) * sr +
						dstA * (1 - srcA) * dr +
						srcA * dstA * scR) /
						outA,
				);
				buf[idx + 1] = clampByte(
					(srcA * (1 - dstA) * sg +
						dstA * (1 - srcA) * dg +
						srcA * dstA * scG) /
						outA,
				);
				buf[idx + 2] = clampByte(
					(srcA * (1 - dstA) * sb +
						dstA * (1 - srcA) * db +
						srcA * dstA * scB) /
						outA,
				);
				buf[idx + 3] = clampByte(outA * 255);
				return;
			}
			case 'overlay':
			case 'darken':
			case 'lighten':
			case 'color-dodge':
			case 'color-burn':
			case 'hard-light':
			case 'soft-light':
			case 'difference':
			case 'exclusion':
			case 'hue':
			case 'saturation':
			case 'color':
			case 'luminosity': {
				const outA = srcA + dstA - srcA * dstA;
				if (outA <= 0) {
					buf[idx] = buf[idx + 1] = buf[idx + 2] = buf[idx + 3] = 0;
					return;
				}
				const [br, bg, bb] = blendRgb(
					op,
					sr / 255,
					sg / 255,
					sb / 255,
					dr / 255,
					dg / 255,
					db / 255,
				);
				const invOutA = 1 / outA;
				const kSrc = srcA * (1 - dstA);
				const kDst = dstA * (1 - srcA);
				const kBoth = srcA * dstA;
				buf[idx] = clampByte(
					(kSrc * sr + kDst * dr + kBoth * br * 255) * invOutA,
				);
				buf[idx + 1] = clampByte(
					(kSrc * sg + kDst * dg + kBoth * bg * 255) * invOutA,
				);
				buf[idx + 2] = clampByte(
					(kSrc * sb + kDst * db + kBoth * bb * 255) * invOutA,
				);
				buf[idx + 3] = clampByte(outA * 255);
				return;
			}
			default:
				fa = 1;
				fb = 1 - srcA;
				break;
		}

		const outA = clampUnit(srcA * fa + dstA * fb);
		if (outA <= 0) {
			buf[idx] = buf[idx + 1] = buf[idx + 2] = buf[idx + 3] = 0;
			return;
		}
		buf[idx] = clampByte((sr * srcA * fa + dr * dstA * fb) / outA);
		buf[idx + 1] = clampByte((sg * srcA * fa + dg * dstA * fb) / outA);
		buf[idx + 2] = clampByte((sb * srcA * fa + db * dstA * fb) / outA);
		buf[idx + 3] = clampByte(outA * 255);
	}

	private _rasterizeFillSolidSpan(
		subpaths: Subpath[],
		rule: VirtualCanvasFillRule,
		r: number,
		g: number,
		b: number,
		transform: Float64Array | null = null,
		aByte = 255,
		srcAlpha = 1,
		compOp = 'source-over',
	): void {
		const w = this.canvas.width;
		const h = this.canvas.height;
		if (w <= 0 || h <= 0) return;

		const edgeX0: number[] = [];
		const edgeY0: number[] = [];
		const edgeY1: number[] = [];
		const edgeSlope: number[] = [];
		const edgeDir: number[] = [];
		let minY = h;
		let maxY = -1;

		const ma = transform ? transform[0] : 1;
		const mb = transform ? transform[1] : 0;
		const mc = transform ? transform[2] : 0;
		const md = transform ? transform[3] : 1;
		const me = transform ? transform[4] : 0;
		const mf = transform ? transform[5] : 0;

		for (let s = 0; s < subpaths.length; s++) {
			const pts = subpaths[s].points;
			const len = pts.length;
			if (len < 2) continue;
			for (let i = 0; i < len; i++) {
				const a = pts[i];
				const bv = pts[(i + 1) % len];
				const ax = transform ? a.x * ma + a.y * mc + me : a.x;
				const ay = transform ? a.x * mb + a.y * md + mf : a.y;
				const bx = transform ? bv.x * ma + bv.y * mc + me : bv.x;
				const by = transform ? bv.x * mb + bv.y * md + mf : bv.y;
				if (ay === by) continue;
				const dir = by > ay ? 1 : -1;
				const y0 = dir === 1 ? ay : by;
				const x0 = dir === 1 ? ax : bx;
				const y1 = dir === 1 ? by : ay;
				const x1 = dir === 1 ? bx : ax;
				if (y1 <= 0 || y0 >= h) continue;
				edgeX0.push(x0);
				edgeY0.push(y0);
				edgeY1.push(y1);
				edgeSlope.push((x1 - x0) / (y1 - y0));
				edgeDir.push(dir);
				if (y0 < minY) minY = y0;
				if (y1 > maxY) maxY = y1;
			}
		}

		const edgeCount = edgeX0.length;
		if (edgeCount === 0) return;
		let yStart = Math.max(0, Math.floor(minY));
		let yEnd = Math.min(h - 1, Math.ceil(maxY));
		const clipMask = this._state.clipMask;
		const clipRect = this._state.clipRect;
		if (clipRect) {
			if (clipRect[1] > yStart) yStart = clipRect[1];
			if (clipRect[3] < yEnd) yEnd = clipRect[3];
		}
		if (yStart > yEnd) return;
		const isEvenOdd = rule === 'evenodd';
		const buf = this.canvas.getPixelBuffer();
		const rByte = clampByte(r);
		const gByte = clampByte(g);
		const bByte = clampByte(b);
		const aClamped = clampByte(aByte);
		const isTranslucent = srcAlpha < 1;
		const useU32 =
			(isTranslucent || compOp !== 'source-over' || !clipMask) &&
			IS_LITTLE_ENDIAN &&
			(buf.byteOffset & 3) === 0 &&
			(buf.byteLength & 3) === 0;
		const u32 = useU32
			? new Uint32Array(buf.buffer, buf.byteOffset, buf.byteLength >>> 2)
			: null;
		const packed = useU32
			? (((aClamped & 255) << 24) |
					((bByte & 255) << 16) |
					((gByte & 255) << 8) |
					(rByte & 255)) >>>
				0
			: 0;
		const invSrcA = 1 - srcAlpha;
		const srA = r * srcAlpha;
		const sgA = g * srcAlpha;
		const sbA = b * srcAlpha;
		const crossX: number[] = [];
		const crossDir: number[] = [];

		if (
			compOp === 'hue' ||
			compOp === 'saturation' ||
			compOp === 'color' ||
			compOp === 'luminosity'
		) {
			const dstU32 = u32;
			if (dstU32) {
				const srN = r / 255;
				const sgN = g / 255;
				const sbN = b / 255;
				const sLum = 0.3 * srN + 0.59 * sgN + 0.11 * sbN;
				const sSat = Math.max(srN, sgN, sbN) - Math.min(srN, sgN, sbN);
				let hMid = 1;
				let hHi = 2;
				let hSpan = 0;
				let hMidDiff = 0;
				if (compOp === 'hue' && sSat > 0) {
					let lo = 0;
					let mid = 1;
					let hi = 2;
					let vLo = srN;
					let vMid = sgN;
					let vHi = sbN;
					if (vMid < vLo) {
						const ti = lo;
						lo = mid;
						mid = ti;
						const tv = vLo;
						vLo = vMid;
						vMid = tv;
					}
					if (vHi < vMid) {
						const ti = mid;
						mid = hi;
						hi = ti;
						const tv = vMid;
						vMid = vHi;
						vHi = tv;
						if (vMid < vLo) {
							mid = lo;
							const tv2 = vLo;
							vLo = vMid;
							vMid = tv2;
						}
					}
					hMid = mid;
					hHi = hi;
					hSpan = vHi - vLo;
					hMidDiff = vMid - vLo;
				}
				let prevDp = -1;
				let prevOut = 0;
				for (let y = yStart; y <= yEnd; y++) {
					const sy = y + 0.5;
					crossX.length = 0;
					crossDir.length = 0;
					for (let e = 0; e < edgeCount; e++) {
						const ey0 = edgeY0[e];
						if (sy >= ey0 && sy < edgeY1[e]) {
							crossX.push(edgeX0[e] + (sy - ey0) * edgeSlope[e]);
							crossDir.push(edgeDir[e]);
						}
					}
					const cLen = crossX.length;
					if (cLen < 2) continue;
					for (let i = 1; i < cLen; i++) {
						const kx = crossX[i];
						const kd = crossDir[i];
						let j = i - 1;
						while (j >= 0 && crossX[j] > kx) {
							crossX[j + 1] = crossX[j];
							crossDir[j + 1] = crossDir[j];
							j--;
						}
						crossX[j + 1] = kx;
						crossDir[j + 1] = kd;
					}
					let winding = 0;
					let parity = 0;
					const rowBase = y * w;
					for (let i = 0; i < cLen - 1; i++) {
						winding += crossDir[i];
						parity ^= 1;
						const inside = isEvenOdd ? parity === 1 : winding !== 0;
						if (!inside) continue;
						let xStart = Math.max(0, Math.ceil(crossX[i] - 0.5));
						let xEnd = Math.min(w - 1, Math.floor(crossX[i + 1] - 0.5));
						if (clipRect) {
							if (clipRect[0] > xStart) xStart = clipRect[0];
							if (clipRect[2] < xEnd) xEnd = clipRect[2];
						}
						if (xStart > xEnd) continue;
						for (let x = xStart; x <= xEnd; x++) {
							const pIdx = rowBase + x;
							if (clipMask && clipMask[pIdx] === 0) continue;
							const dp = dstU32[pIdx];
							if (dp === prevDp) {
								dstU32[pIdx] = prevOut;
								continue;
							}
							const da = dp >>> 24;
							if (da === 0) {
								prevDp = dp;
								prevOut = srcAlpha === 0 ? 0 : packed;
								dstU32[pIdx] = prevOut;
								continue;
							}
							const dr = dp & 255;
							const dg = (dp >>> 8) & 255;
							const db = (dp >>> 16) & 255;
							const drN = dr / 255;
							const dgN = dg / 255;
							const dbN = db / 255;
							let r0 = 0;
							let g0 = 0;
							let b0 = 0;
							let targetLum = 0.3 * drN + 0.59 * dgN + 0.11 * dbN;
							if (compOp === 'hue') {
								if (hSpan > 0) {
									const dSat =
										Math.max(drN, dgN, dbN) - Math.min(drN, dgN, dbN);
									const midVal = (hMidDiff * dSat) / hSpan;
									if (hMid === 0) r0 = midVal;
									else if (hMid === 1) g0 = midVal;
									else b0 = midVal;
									if (hHi === 0) r0 = dSat;
									else if (hHi === 1) g0 = dSat;
									else b0 = dSat;
								}
							} else if (compOp === 'saturation') {
								let lo = 0;
								let mid = 1;
								let hi = 2;
								let vLo = drN;
								let vMid = dgN;
								let vHi = dbN;
								if (vMid < vLo) {
									const ti = lo;
									lo = mid;
									mid = ti;
									const tv = vLo;
									vLo = vMid;
									vMid = tv;
								}
								if (vHi < vMid) {
									const ti = mid;
									mid = hi;
									hi = ti;
									const tv = vMid;
									vMid = vHi;
									vHi = tv;
									if (vMid < vLo) {
										mid = lo;
										const tv2 = vLo;
										vLo = vMid;
										vMid = tv2;
									}
								}
								if (vHi > vLo) {
									const midVal = ((vMid - vLo) * sSat) / (vHi - vLo);
									if (mid === 0) r0 = midVal;
									else if (mid === 1) g0 = midVal;
									else b0 = midVal;
									if (hi === 0) r0 = sSat;
									else if (hi === 1) g0 = sSat;
									else b0 = sSat;
								}
							} else if (compOp === 'color') {
								r0 = srN;
								g0 = sgN;
								b0 = sbN;
							} else {
								r0 = drN;
								g0 = dgN;
								b0 = dbN;
								targetLum = sLum;
							}
							const d = targetLum - (0.3 * r0 + 0.59 * g0 + 0.11 * b0);
							let cr = r0 + d;
							let cg = g0 + d;
							let cb = b0 + d;
							const l = 0.3 * cr + 0.59 * cg + 0.11 * cb;
							const n = Math.min(cr, cg, cb);
							const xMax = Math.max(cr, cg, cb);
							if (n < 0) {
								const denom = l - n;
								cr = l + ((cr - l) * l) / denom;
								cg = l + ((cg - l) * l) / denom;
								cb = l + ((cb - l) * l) / denom;
							}
							if (xMax > 1) {
								const denom = xMax - l;
								cr = l + ((cr - l) * (1 - l)) / denom;
								cg = l + ((cg - l) * (1 - l)) / denom;
								cb = l + ((cb - l) * (1 - l)) / denom;
							}
							const br = clampUnit(cr) * 255;
							const bg = clampUnit(cg) * 255;
							const bb = clampUnit(cb) * 255;
							if (da === 255) {
								const nr = clampByte(invSrcA * dr + srcAlpha * br);
								const ng = clampByte(invSrcA * dg + srcAlpha * bg);
								const nb = clampByte(invSrcA * db + srcAlpha * bb);
								const out = (0xff000000 | (nb << 16) | (ng << 8) | nr) >>> 0;
								prevDp = dp;
								prevOut = out;
								dstU32[pIdx] = out;
							} else {
								const dstA = da / 255;
								const outA = srcAlpha + dstA - srcAlpha * dstA;
								if (outA <= 0) {
									prevDp = dp;
									prevOut = 0;
									dstU32[pIdx] = 0;
									continue;
								}
								const kSrc = srcAlpha * (1 - dstA);
								const kDst = dstA * invSrcA;
								const kBoth = srcAlpha * dstA;
								const nr = clampByte(
									(kSrc * r + kDst * dr + kBoth * br) / outA,
								);
								const ng = clampByte(
									(kSrc * g + kDst * dg + kBoth * bg) / outA,
								);
								const nb = clampByte(
									(kSrc * b + kDst * db + kBoth * bb) / outA,
								);
								const out =
									((clampByte(outA * 255) << 24) |
										(nb << 16) |
										(ng << 8) |
										nr) >>>
									0;
								prevDp = dp;
								prevOut = out;
								dstU32[pIdx] = out;
							}
						}
					}
				}
				return;
			}
		}

		if (
			compOp === 'multiply' ||
			compOp === 'screen' ||
			compOp === 'darken' ||
			compOp === 'lighten' ||
			compOp === 'overlay' ||
			compOp === 'color-dodge' ||
			compOp === 'color-burn' ||
			compOp === 'hard-light' ||
			compOp === 'soft-light' ||
			compOp === 'difference' ||
			compOp === 'exclusion'
		) {
			const dstU32 = u32;
			if (dstU32) {
				const lutR = BLEND_LUT_R;
				const lutG = BLEND_LUT_G;
				const lutB = BLEND_LUT_B;
				if (compOp === 'multiply') {
					for (let d = 0; d < 256; d++) {
						lutR[d] = (r * d) / 255;
						lutG[d] = (g * d) / 255;
						lutB[d] = (b * d) / 255;
					}
				} else if (compOp === 'screen') {
					const invSr = 255 - r;
					const invSg = 255 - g;
					const invSb = 255 - b;
					for (let d = 0; d < 256; d++) {
						const invD = 255 - d;
						lutR[d] = 255 - (invSr * invD) / 255;
						lutG[d] = 255 - (invSg * invD) / 255;
						lutB[d] = 255 - (invSb * invD) / 255;
					}
				} else {
					const srN = r / 255;
					const sgN = g / 255;
					const sbN = b / 255;
					for (let d = 0; d < 256; d++) {
						const dn = d / 255;
						lutR[d] = blendChannel(compOp, dn, srN) * 255;
						lutG[d] = blendChannel(compOp, dn, sgN) * 255;
						lutB[d] = blendChannel(compOp, dn, sbN) * 255;
					}
				}
				const opaqueNoClip = srcAlpha === 1 && !clipMask;
				let lutRu8: Uint8Array | null = null;
				let lutGu8: Uint8Array | null = null;
				let lutBu8: Uint8Array | null = null;
				if (opaqueNoClip) {
					lutRu8 = SEP_LUT_R_U8;
					lutGu8 = SEP_LUT_G_U8;
					lutBu8 = SEP_LUT_B_U8;
					for (let d = 0; d < 256; d++) {
						lutRu8[d] = clampByte(lutR[d]);
						lutGu8[d] = clampByte(lutG[d]);
						lutBu8[d] = clampByte(lutB[d]);
					}
				}
				for (let y = yStart; y <= yEnd; y++) {
					const sy = y + 0.5;
					crossX.length = 0;
					crossDir.length = 0;
					for (let e = 0; e < edgeCount; e++) {
						const ey0 = edgeY0[e];
						if (sy >= ey0 && sy < edgeY1[e]) {
							crossX.push(edgeX0[e] + (sy - ey0) * edgeSlope[e]);
							crossDir.push(edgeDir[e]);
						}
					}
					const cLen = crossX.length;
					if (cLen < 2) continue;
					for (let i = 1; i < cLen; i++) {
						const kx = crossX[i];
						const kd = crossDir[i];
						let j = i - 1;
						while (j >= 0 && crossX[j] > kx) {
							crossX[j + 1] = crossX[j];
							crossDir[j + 1] = crossDir[j];
							j--;
						}
						crossX[j + 1] = kx;
						crossDir[j + 1] = kd;
					}
					let winding = 0;
					let parity = 0;
					const rowBase = y * w;
					for (let i = 0; i < cLen - 1; i++) {
						winding += crossDir[i];
						parity ^= 1;
						const inside = isEvenOdd ? parity === 1 : winding !== 0;
						if (!inside) continue;
						let xStart = Math.max(0, Math.ceil(crossX[i] - 0.5));
						let xEnd = Math.min(w - 1, Math.floor(crossX[i + 1] - 0.5));
						if (clipRect) {
							if (clipRect[0] > xStart) xStart = clipRect[0];
							if (clipRect[2] < xEnd) xEnd = clipRect[2];
						}
						if (xStart > xEnd) continue;
						if (lutRu8 && lutGu8 && lutBu8) {
							let x = xStart;
							for (; x <= xEnd; x++) {
								const pIdx = rowBase + x;
								const dp = dstU32[pIdx];
								if (dp >>> 24 !== 255) break;
								dstU32[pIdx] =
									(0xff000000 |
										(lutBu8[(dp >>> 16) & 255] << 16) |
										(lutGu8[(dp >>> 8) & 255] << 8) |
										lutRu8[dp & 255]) >>>
									0;
							}
							if (x > xEnd) continue;
							xStart = x;
						}
						for (let x = xStart; x <= xEnd; x++) {
							const pIdx = rowBase + x;
							if (clipMask && clipMask[pIdx] === 0) continue;
							const dp = dstU32[pIdx];
							const da = dp >>> 24;
							if (da === 0) {
								dstU32[pIdx] = srcAlpha === 0 ? 0 : packed;
							} else if (da === 255) {
								const dr = dp & 255;
								const dg = (dp >>> 8) & 255;
								const db = (dp >>> 16) & 255;
								const nr = clampByte(invSrcA * dr + srcAlpha * lutR[dr]);
								const ng = clampByte(invSrcA * dg + srcAlpha * lutG[dg]);
								const nb = clampByte(invSrcA * db + srcAlpha * lutB[db]);
								dstU32[pIdx] = (0xff000000 | (nb << 16) | (ng << 8) | nr) >>> 0;
							} else {
								const dstA = da / 255;
								const outA = srcAlpha + dstA - srcAlpha * dstA;
								if (outA <= 0) {
									dstU32[pIdx] = 0;
									continue;
								}
								const dr = dp & 255;
								const dg = (dp >>> 8) & 255;
								const db = (dp >>> 16) & 255;
								const kSrc = srcAlpha * (1 - dstA);
								const kDst = dstA * invSrcA;
								const kBoth = srcAlpha * dstA;
								const nr = clampByte(
									(kSrc * r + kDst * dr + kBoth * lutR[dr]) / outA,
								);
								const ng = clampByte(
									(kSrc * g + kDst * dg + kBoth * lutG[dg]) / outA,
								);
								const nb = clampByte(
									(kSrc * b + kDst * db + kBoth * lutB[db]) / outA,
								);
								dstU32[pIdx] =
									((clampByte(outA * 255) << 24) |
										(nb << 16) |
										(ng << 8) |
										nr) >>>
									0;
							}
						}
					}
				}
				return;
			}
		}

		if (compOp === 'destination-atop' || compOp === 'xor') {
			const dstU32 = u32;
			if (dstU32) {
				const rgb =
					(((bByte & 255) << 16) | ((gByte & 255) << 8) | (rByte & 255)) >>> 0;
				const isDestAtop = compOp === 'destination-atop';
				for (let y = yStart; y <= yEnd; y++) {
					const sy = y + 0.5;
					crossX.length = 0;
					crossDir.length = 0;
					for (let e = 0; e < edgeCount; e++) {
						const ey0 = edgeY0[e];
						if (sy >= ey0 && sy < edgeY1[e]) {
							crossX.push(edgeX0[e] + (sy - ey0) * edgeSlope[e]);
							crossDir.push(edgeDir[e]);
						}
					}
					const cLen = crossX.length;
					if (cLen < 2) continue;
					for (let i = 1; i < cLen; i++) {
						const kx = crossX[i];
						const kd = crossDir[i];
						let j = i - 1;
						while (j >= 0 && crossX[j] > kx) {
							crossX[j + 1] = crossX[j];
							crossDir[j + 1] = crossDir[j];
							j--;
						}
						crossX[j + 1] = kx;
						crossDir[j + 1] = kd;
					}
					let winding = 0;
					let parity = 0;
					const rowBase = y * w;
					for (let i = 0; i < cLen - 1; i++) {
						winding += crossDir[i];
						parity ^= 1;
						const inside = isEvenOdd ? parity === 1 : winding !== 0;
						if (!inside) continue;
						let xStart = Math.max(0, Math.ceil(crossX[i] - 0.5));
						let xEnd = Math.min(w - 1, Math.floor(crossX[i + 1] - 0.5));
						if (clipRect) {
							if (clipRect[0] > xStart) xStart = clipRect[0];
							if (clipRect[2] < xEnd) xEnd = clipRect[2];
						}
						if (xStart > xEnd) continue;
						if (isDestAtop) {
							if (srcAlpha <= 0) {
								if (!clipMask) {
									if (xStart <= xEnd) {
										dstU32.fill(0, rowBase + xStart, rowBase + xEnd + 1);
									}
								} else {
									for (let x = xStart; x <= xEnd; x++) {
										const pIdx = rowBase + x;
										if (clipMask[pIdx] !== 0) dstU32[pIdx] = 0;
									}
								}
							} else {
								for (let x = xStart; x <= xEnd; x++) {
									const pIdx = rowBase + x;
									if (clipMask && clipMask[pIdx] === 0) continue;
									const dp = dstU32[pIdx];
									const da = dp >>> 24;
									if (da === 0) {
										dstU32[pIdx] = packed;
									} else if (da === 255) {
										dstU32[pIdx] = ((aClamped << 24) | (dp & 0x00ffffff)) >>> 0;
									} else {
										const dstA = da / 255;
										const invDstA = 1 - dstA;
										const nr = clampByte(r * invDstA + (dp & 255) * dstA);
										const ng = clampByte(
											g * invDstA + ((dp >>> 8) & 255) * dstA,
										);
										const nb = clampByte(
											b * invDstA + ((dp >>> 16) & 255) * dstA,
										);
										dstU32[pIdx] =
											((aClamped << 24) | (nb << 16) | (ng << 8) | nr) >>> 0;
									}
								}
							}
						} else {
							for (let x = xStart; x <= xEnd; x++) {
								const pIdx = rowBase + x;
								if (clipMask && clipMask[pIdx] === 0) continue;
								const dp = dstU32[pIdx];
								const da = dp >>> 24;
								if (srcAlpha <= 0) {
									if (da === 0) dstU32[pIdx] = 0;
									continue;
								}
								if (da === 0) {
									dstU32[pIdx] = ((aClamped << 24) | rgb) >>> 0;
								} else if (da === 255) {
									dstU32[pIdx] =
										invSrcA <= 0
											? 0
											: ((clampByte(invSrcA * 255) << 24) |
													(dp & 0x00ffffff)) >>>
												0;
								} else {
									const dstA = da / 255;
									const wSrc = srcAlpha * (1 - dstA);
									const wDst = dstA * invSrcA;
									const outA = clampUnit(wSrc + wDst);
									if (outA <= 0) {
										dstU32[pIdx] = 0;
									} else {
										const nr = clampByte((r * wSrc + (dp & 255) * wDst) / outA);
										const ng = clampByte(
											(g * wSrc + ((dp >>> 8) & 255) * wDst) / outA,
										);
										const nb = clampByte(
											(b * wSrc + ((dp >>> 16) & 255) * wDst) / outA,
										);
										dstU32[pIdx] =
											((clampByte(outA * 255) << 24) |
												(nb << 16) |
												(ng << 8) |
												nr) >>>
											0;
									}
								}
							}
						}
					}
				}
				return;
			}
		}

		for (let y = yStart; y <= yEnd; y++) {
			const sy = y + 0.5;
			crossX.length = 0;
			crossDir.length = 0;
			for (let e = 0; e < edgeCount; e++) {
				const ey0 = edgeY0[e];
				if (sy >= ey0 && sy < edgeY1[e]) {
					crossX.push(edgeX0[e] + (sy - ey0) * edgeSlope[e]);
					crossDir.push(edgeDir[e]);
				}
			}
			const cLen = crossX.length;
			if (cLen < 2) continue;
			for (let i = 1; i < cLen; i++) {
				const kx = crossX[i];
				const kd = crossDir[i];
				let j = i - 1;
				while (j >= 0 && crossX[j] > kx) {
					crossX[j + 1] = crossX[j];
					crossDir[j + 1] = crossDir[j];
					j--;
				}
				crossX[j + 1] = kx;
				crossDir[j + 1] = kd;
			}

			let winding = 0;
			let parity = 0;
			const rowBase = y * w;
			for (let i = 0; i < cLen - 1; i++) {
				winding += crossDir[i];
				parity ^= 1;
				const inside = isEvenOdd ? parity === 1 : winding !== 0;
				if (!inside) continue;
				let xStart = Math.max(0, Math.ceil(crossX[i] - 0.5));
				let xEnd = Math.min(w - 1, Math.floor(crossX[i + 1] - 0.5));
				if (clipRect) {
					if (clipRect[0] > xStart) xStart = clipRect[0];
					if (clipRect[2] < xEnd) xEnd = clipRect[2];
				}
				if (xStart > xEnd) continue;
				if (compOp === 'copy' && u32) {
					if (!clipMask) {
						if (xStart <= xEnd) {
							u32.fill(packed, rowBase + xStart, rowBase + xEnd + 1);
						}
					} else {
						for (let x = xStart; x <= xEnd; x++) {
							const pIdx = rowBase + x;
							if (clipMask[pIdx] !== 0) u32[pIdx] = packed;
						}
					}
				} else if (compOp === 'destination-out' && u32) {
					if (srcAlpha >= 1) {
						if (!clipMask) {
							if (xStart <= xEnd) {
								u32.fill(0, rowBase + xStart, rowBase + xEnd + 1);
							}
						} else {
							for (let x = xStart; x <= xEnd; x++) {
								const pIdx = rowBase + x;
								if (clipMask[pIdx] !== 0) u32[pIdx] = 0;
							}
						}
					} else if (srcAlpha > 0) {
						for (let x = xStart; x <= xEnd; x++) {
							const pIdx = rowBase + x;
							if (clipMask && clipMask[pIdx] === 0) continue;
							const dp = u32[pIdx];
							const da = dp >>> 24;
							if (da === 0) continue;
							const na = clampByte(da * invSrcA);
							u32[pIdx] = ((na << 24) | (dp & 0x00ffffff)) >>> 0;
						}
					}
				} else if (compOp === 'destination-in' && u32) {
					if (srcAlpha <= 0) {
						if (!clipMask) {
							if (xStart <= xEnd) {
								u32.fill(0, rowBase + xStart, rowBase + xEnd + 1);
							}
						} else {
							for (let x = xStart; x <= xEnd; x++) {
								const pIdx = rowBase + x;
								if (clipMask[pIdx] !== 0) u32[pIdx] = 0;
							}
						}
					} else if (srcAlpha < 1) {
						for (let x = xStart; x <= xEnd; x++) {
							const pIdx = rowBase + x;
							if (clipMask && clipMask[pIdx] === 0) continue;
							const dp = u32[pIdx];
							const da = dp >>> 24;
							if (da === 0) continue;
							const na = clampByte(da * srcAlpha);
							u32[pIdx] = ((na << 24) | (dp & 0x00ffffff)) >>> 0;
						}
					}
				} else if (compOp === 'lighter' && u32) {
					if (srcAlpha > 0) {
						for (let x = xStart; x <= xEnd; x++) {
							const pIdx = rowBase + x;
							if (clipMask && clipMask[pIdx] === 0) continue;
							const dp = u32[pIdx];
							const da = dp >>> 24;
							if (da === 0) {
								u32[pIdx] = packed;
							} else if (da === 255) {
								const nr = clampByte(srA + (dp & 255));
								const ng = clampByte(sgA + ((dp >>> 8) & 255));
								const nb = clampByte(sbA + ((dp >>> 16) & 255));
								u32[pIdx] = (0xff000000 | (nb << 16) | (ng << 8) | nr) >>> 0;
							} else {
								const dstA = da / 255;
								const sumA = srcAlpha + dstA;
								const outA = sumA > 1 ? 1 : sumA;
								const nr = clampByte((srA + (dp & 255) * dstA) / outA);
								const ng = clampByte((sgA + ((dp >>> 8) & 255) * dstA) / outA);
								const nb = clampByte((sbA + ((dp >>> 16) & 255) * dstA) / outA);
								u32[pIdx] =
									((clampByte(outA * 255) << 24) |
										(nb << 16) |
										(ng << 8) |
										nr) >>>
									0;
							}
						}
					}
				} else if (compOp === 'destination-over' && u32) {
					if (srcAlpha > 0) {
						for (let x = xStart; x <= xEnd; x++) {
							const pIdx = rowBase + x;
							if (clipMask && clipMask[pIdx] === 0) continue;
							const dp = u32[pIdx];
							const da = dp >>> 24;
							if (da === 255) continue;
							if (da === 0) {
								u32[pIdx] = packed;
							} else {
								const dstA = da / 255;
								const wSrc = srcAlpha * (1 - dstA);
								const outA = wSrc + dstA;
								const nr = clampByte((r * wSrc + (dp & 255) * dstA) / outA);
								const ng = clampByte(
									(g * wSrc + ((dp >>> 8) & 255) * dstA) / outA,
								);
								const nb = clampByte(
									(b * wSrc + ((dp >>> 16) & 255) * dstA) / outA,
								);
								u32[pIdx] =
									((clampByte(outA * 255) << 24) |
										(nb << 16) |
										(ng << 8) |
										nr) >>>
									0;
							}
						}
					}
				} else if (compOp === 'source-in' && u32) {
					if (srcAlpha <= 0) {
						if (!clipMask) {
							if (xStart <= xEnd) {
								u32.fill(0, rowBase + xStart, rowBase + xEnd + 1);
							}
						} else {
							for (let x = xStart; x <= xEnd; x++) {
								const pIdx = rowBase + x;
								if (clipMask[pIdx] !== 0) u32[pIdx] = 0;
							}
						}
					} else {
						const rgb =
							(((bByte & 255) << 16) | ((gByte & 255) << 8) | (rByte & 255)) >>>
							0;
						for (let x = xStart; x <= xEnd; x++) {
							const pIdx = rowBase + x;
							if (clipMask && clipMask[pIdx] === 0) continue;
							const da = u32[pIdx] >>> 24;
							if (da === 0) {
								u32[pIdx] = 0;
							} else if (da === 255) {
								u32[pIdx] = packed;
							} else {
								const na = clampByte(srcAlpha * da);
								u32[pIdx] = ((na << 24) | rgb) >>> 0;
							}
						}
					}
				} else if (compOp === 'source-out' && u32) {
					if (srcAlpha <= 0) {
						if (!clipMask) {
							if (xStart <= xEnd) {
								u32.fill(0, rowBase + xStart, rowBase + xEnd + 1);
							}
						} else {
							for (let x = xStart; x <= xEnd; x++) {
								const pIdx = rowBase + x;
								if (clipMask[pIdx] !== 0) u32[pIdx] = 0;
							}
						}
					} else {
						const rgb =
							(((bByte & 255) << 16) | ((gByte & 255) << 8) | (rByte & 255)) >>>
							0;
						for (let x = xStart; x <= xEnd; x++) {
							const pIdx = rowBase + x;
							if (clipMask && clipMask[pIdx] === 0) continue;
							const da = u32[pIdx] >>> 24;
							if (da === 255) {
								u32[pIdx] = 0;
							} else if (da === 0) {
								u32[pIdx] = packed;
							} else {
								const na = clampByte(srcAlpha * (1 - da / 255) * 255);
								u32[pIdx] = ((na << 24) | rgb) >>> 0;
							}
						}
					}
				} else if (compOp === 'source-atop' && u32) {
					for (let x = xStart; x <= xEnd; x++) {
						const pIdx = rowBase + x;
						if (clipMask && clipMask[pIdx] === 0) continue;
						const dp = u32[pIdx];
						const da = dp >>> 24;
						if (da === 0) {
							u32[pIdx] = 0;
						} else if (srcAlpha > 0) {
							const nr = clampByte(srA + (dp & 255) * invSrcA);
							const ng = clampByte(sgA + ((dp >>> 8) & 255) * invSrcA);
							const nb = clampByte(sbA + ((dp >>> 16) & 255) * invSrcA);
							u32[pIdx] = ((da << 24) | (nb << 16) | (ng << 8) | nr) >>> 0;
						}
					}
				} else if (isTranslucent) {
					if (u32) {
						for (let x = xStart; x <= xEnd; x++) {
							const pIdx = rowBase + x;
							if (clipMask && clipMask[pIdx] === 0) continue;
							const dp = u32[pIdx];
							const da = dp >>> 24;
							if (da === 0) {
								u32[pIdx] = packed;
							} else if (da === 255) {
								const nr = clampByte(srA + (dp & 255) * invSrcA);
								const ng = clampByte(sgA + ((dp >>> 8) & 255) * invSrcA);
								const nb = clampByte(sbA + ((dp >>> 16) & 255) * invSrcA);
								u32[pIdx] = (0xff000000 | (nb << 16) | (ng << 8) | nr) >>> 0;
							} else {
								const dstW = (da / 255) * invSrcA;
								const outA = srcAlpha + dstW;
								const invA = 1 / outA;
								const nr = clampByte((srA + (dp & 255) * dstW) * invA);
								const ng = clampByte((sgA + ((dp >>> 8) & 255) * dstW) * invA);
								const nb = clampByte((sbA + ((dp >>> 16) & 255) * dstW) * invA);
								u32[pIdx] =
									((clampByte(outA * 255) << 24) |
										(nb << 16) |
										(ng << 8) |
										nr) >>>
									0;
							}
						}
					} else {
						for (let x = xStart; x <= xEnd; x++) {
							const pIdx = rowBase + x;
							if (clipMask && clipMask[pIdx] === 0) continue;
							this._blendPixel(pIdx * 4, r, g, b, srcAlpha);
						}
					}
				} else if (clipMask) {
					for (let x = xStart; x <= xEnd; x++) {
						const pIdx = rowBase + x;
						if (clipMask[pIdx] === 0) continue;
						const off = pIdx * 4;
						buf[off] = rByte;
						buf[off + 1] = gByte;
						buf[off + 2] = bByte;
						buf[off + 3] = aClamped;
					}
				} else if (u32) {
					if (xStart <= xEnd) {
						u32.fill(packed, rowBase + xStart, rowBase + xEnd + 1);
					}
				} else {
					let off = (rowBase + xStart) * 4;
					const endOff = (rowBase + xEnd) * 4;
					while (off <= endOff) {
						buf[off] = rByte;
						buf[off + 1] = gByte;
						buf[off + 2] = bByte;
						buf[off + 3] = aClamped;
						off += 4;
					}
				}
			}
		}
	}

	private _rasterizeFillMaskSpan(
		mask: Uint8Array,
		subpaths: Subpath[],
		rule: VirtualCanvasFillRule,
		transform: Float64Array | null = null,
	): void {
		const w = this.canvas.width;
		const h = this.canvas.height;
		if (w <= 0 || h <= 0) return;

		const edgeX0: number[] = [];
		const edgeY0: number[] = [];
		const edgeY1: number[] = [];
		const edgeSlope: number[] = [];
		const edgeDir: number[] = [];
		let minY = h;
		let maxY = -1;

		const ma = transform ? transform[0] : 1;
		const mb = transform ? transform[1] : 0;
		const mc = transform ? transform[2] : 0;
		const md = transform ? transform[3] : 1;
		const me = transform ? transform[4] : 0;
		const mf = transform ? transform[5] : 0;

		for (let s = 0; s < subpaths.length; s++) {
			const pts = subpaths[s].points;
			const len = pts.length;
			if (len < 2) continue;
			for (let i = 0; i < len; i++) {
				const a = pts[i];
				const bv = pts[(i + 1) % len];
				const ax = transform ? a.x * ma + a.y * mc + me : a.x;
				const ay = transform ? a.x * mb + a.y * md + mf : a.y;
				const bx = transform ? bv.x * ma + bv.y * mc + me : bv.x;
				const by = transform ? bv.x * mb + bv.y * md + mf : bv.y;
				if (ay === by) continue;
				const dir = by > ay ? 1 : -1;
				const y0 = dir === 1 ? ay : by;
				const x0 = dir === 1 ? ax : bx;
				const y1 = dir === 1 ? by : ay;
				const x1 = dir === 1 ? bx : ax;
				if (y1 <= 0 || y0 >= h) continue;
				edgeX0.push(x0);
				edgeY0.push(y0);
				edgeY1.push(y1);
				edgeSlope.push((x1 - x0) / (y1 - y0));
				edgeDir.push(dir);
				if (y0 < minY) minY = y0;
				if (y1 > maxY) maxY = y1;
			}
		}

		const edgeCount = edgeX0.length;
		if (edgeCount === 0) return;
		const yStart = Math.max(0, Math.floor(minY));
		const yEnd = Math.min(h - 1, Math.ceil(maxY));
		const isEvenOdd = rule === 'evenodd';
		const crossX: number[] = [];
		const crossDir: number[] = [];

		for (let y = yStart; y <= yEnd; y++) {
			const sy = y + 0.5;
			crossX.length = 0;
			crossDir.length = 0;
			for (let e = 0; e < edgeCount; e++) {
				const ey0 = edgeY0[e];
				if (sy >= ey0 && sy < edgeY1[e]) {
					crossX.push(edgeX0[e] + (sy - ey0) * edgeSlope[e]);
					crossDir.push(edgeDir[e]);
				}
			}
			const cLen = crossX.length;
			if (cLen < 2) continue;
			for (let i = 1; i < cLen; i++) {
				const kx = crossX[i];
				const kd = crossDir[i];
				let j = i - 1;
				while (j >= 0 && crossX[j] > kx) {
					crossX[j + 1] = crossX[j];
					crossDir[j + 1] = crossDir[j];
					j--;
				}
				crossX[j + 1] = kx;
				crossDir[j + 1] = kd;
			}

			let winding = 0;
			let parity = 0;
			const rowBase = y * w;
			for (let i = 0; i < cLen - 1; i++) {
				winding += crossDir[i];
				parity ^= 1;
				const inside = isEvenOdd ? parity === 1 : winding !== 0;
				if (!inside) continue;
				const xStart = Math.max(0, Math.ceil(crossX[i] - 0.5));
				const xEnd = Math.min(w - 1, Math.floor(crossX[i + 1] - 0.5));
				if (xStart <= xEnd) {
					mask.fill(1, rowBase + xStart, rowBase + xEnd + 1);
				}
			}
		}
	}

	private _fillRectPatternTransformedSourceOver(
		pat: VirtualCanvasPattern,
		x: number,
		y: number,
		w: number,
		h: number,
		ga: number,
		clipMask: Uint8Array | null,
	): boolean {
		const invFields = pat._inverseFields();
		if (!invFields) return false;
		const [invA, invB, invC, invD, invE, invF] = invFields;
		const src = pat.source;
		const sw = src.width;
		const sh = src.height;
		const cw = this.canvas.width;
		const ch = this.canvas.height;
		const dstBuf = this.canvas.getPixelBuffer();
		const srcBuf = src.getPixelBuffer();
		if (
			sw <= 0 ||
			sh <= 0 ||
			cw <= 0 ||
			ch <= 0 ||
			srcBuf === dstBuf ||
			(srcBuf.byteOffset & 3) !== 0 ||
			(srcBuf.byteLength & 3) !== 0 ||
			(dstBuf.byteOffset & 3) !== 0 ||
			(dstBuf.byteLength & 3) !== 0
		) {
			return false;
		}
		const left = w < 0 ? x + w : x;
		const right = w < 0 ? x : x + w;
		const top = h < 0 ? y + h : y;
		const bottom = h < 0 ? y : y + h;
		let xStart = Math.max(0, Math.ceil(left - 0.5));
		let xEnd = Math.min(cw - 1, Math.floor(right - 0.5));
		let yStart = Math.max(0, Math.ceil(top - 0.5));
		let yEnd = Math.min(ch - 1, Math.ceil(bottom - 0.5) - 1);
		const clipRect = this._state.clipRect;
		if (clipRect) {
			if (clipRect[0] > xStart) xStart = clipRect[0];
			if (clipRect[1] > yStart) yStart = clipRect[1];
			if (clipRect[2] < xEnd) xEnd = clipRect[2];
			if (clipRect[3] < yEnd) yEnd = clipRect[3];
		}
		if (xStart > xEnd || yStart > yEnd) return true;
		const srcU32 = new Uint32Array(
			srcBuf.buffer,
			srcBuf.byteOffset,
			srcBuf.byteLength >>> 2,
		);
		const dstU32 = new Uint32Array(
			dstBuf.buffer,
			dstBuf.byteOffset,
			dstBuf.byteLength >>> 2,
		);
		const rep = pat.repetition;
		const repeatX = rep === 'repeat' || rep === 'repeat-x';
		const repeatY = rep === 'repeat' || rep === 'repeat-y';
		const pow2X = (sw & (sw - 1)) === 0;
		const maskX = sw - 1;
		const pow2Y = (sh & (sh - 1)) === 0;
		const maskY = sh - 1;
		const fullAlpha = ga === 1;
		const inv255 = 1 / 255;
		const gaScale = ga * inv255;
		let prevSp = 0;
		let prevDp = 0;
		let prevOut = 0;
		for (let py = yStart; py <= yEnd; py++) {
			const cy = py + 0.5;
			const dstRow = py * cw;
			const rowUx = invC * cy + invE;
			const rowUy = invD * cy + invF;
			for (let px = xStart; px <= xEnd; px++) {
				const di = dstRow + px;
				if (!clipMask || clipMask[di] !== 0) {
					const cx = px + 0.5;
					let sx = Math.floor(invA * cx + rowUx);
					let sy = Math.floor(invB * cx + rowUy);
					let inBounds = true;
					if (repeatX) {
						if (pow2X) {
							sx &= maskX;
						} else {
							sx %= sw;
							if (sx < 0) sx += sw;
						}
					} else if (sx < 0 || sx >= sw) {
						inBounds = false;
					}
					if (inBounds) {
						if (repeatY) {
							if (pow2Y) {
								sy &= maskY;
							} else {
								sy %= sh;
								if (sy < 0) sy += sh;
							}
						} else if (sy < 0 || sy >= sh) {
							inBounds = false;
						}
					}
					if (inBounds) {
						const sp = srcU32[sy * sw + sx];
						const saByte = sp >>> 24;
						if (saByte !== 0) {
							if (fullAlpha && saByte === 255) {
								dstU32[di] = sp;
							} else {
								const dp = dstU32[di];
								if (sp === prevSp && dp === prevDp) {
									dstU32[di] = prevOut;
									continue;
								}
								const sr = sp & 255;
								const sg = (sp >>> 8) & 255;
								const sb = (sp >>> 16) & 255;
								const srcA = fullAlpha ? saByte * inv255 : saByte * gaScale;
								const da = dp >>> 24;
								let out: number;
								if (da === 0) {
									out = fullAlpha
										? sp
										: ((clampByte(srcA * 255) << 24) |
												(sb << 16) |
												(sg << 8) |
												sr) >>>
											0;
								} else if (da === 255) {
									const invA = 1 - srcA;
									const outR = clampByte(sr * srcA + (dp & 255) * invA);
									const outG = clampByte(sg * srcA + ((dp >>> 8) & 255) * invA);
									const outB = clampByte(
										sb * srcA + ((dp >>> 16) & 255) * invA,
									);
									out = (0xff000000 | (outB << 16) | (outG << 8) | outR) >>> 0;
								} else {
									const dstA = da * inv255;
									const dstW = dstA * (1 - srcA);
									const outA = srcA + dstW;
									const invOutA = 1 / outA;
									const outR = clampByte(
										(sr * srcA + (dp & 255) * dstW) * invOutA,
									);
									const outG = clampByte(
										(sg * srcA + ((dp >>> 8) & 255) * dstW) * invOutA,
									);
									const outB = clampByte(
										(sb * srcA + ((dp >>> 16) & 255) * dstW) * invOutA,
									);
									out =
										((clampByte(outA * 255) << 24) |
											(outB << 16) |
											(outG << 8) |
											outR) >>>
										0;
								}
								prevSp = sp;
								prevDp = dp;
								prevOut = out;
								dstU32[di] = out;
							}
						}
					}
				}
			}
		}
		return true;
	}

	private _fillRectPatRepeatOpaque(
		srcU32: Uint32Array,
		dstU32: Uint32Array,
		sw: number,
		sh: number,
		cw: number,
		xStart: number,
		xEnd: number,
		yStart: number,
		yEnd: number,
		sxStart: number,
	): boolean {
		const totalSrc = sw * sh;
		for (let i = 0; i < totalSrc; i++) {
			if (srcU32[i] >>> 24 !== 255) return false;
		}
		const spanW = xEnd - xStart + 1;
		const rowsToTile = Math.min(sh, yEnd - yStart + 1);
		for (let r = 0; r < rowsToTile; r++) {
			const py = yStart + r;
			const sy = ((py % sh) + sh) % sh;
			const srcRow = sy * sw;
			const dstStart = py * cw + xStart;
			const head = Math.min(spanW, sw - sxStart);
			dstU32.set(
				srcU32.subarray(srcRow + sxStart, srcRow + sxStart + head),
				dstStart,
			);
			let filled = head;
			if (filled < spanW && sxStart > 0) {
				const tail = Math.min(sxStart, spanW - filled);
				dstU32.set(srcU32.subarray(srcRow, srcRow + tail), dstStart + filled);
				filled += tail;
			}
			while (filled < spanW) {
				const copyLen = Math.min(filled, spanW - filled);
				dstU32.copyWithin(dstStart + filled, dstStart, dstStart + copyLen);
				filled += copyLen;
			}
		}
		for (let py = yStart + rowsToTile; py <= yEnd; py++) {
			const dstStart = py * cw + xStart;
			const prevStart = (py - sh) * cw + xStart;
			dstU32.copyWithin(dstStart, prevStart, prevStart + spanW);
		}
		return true;
	}

	private _fillRectPatternMultiply(
		style: VirtualCanvasPattern,
		dstBuf: Uint8ClampedArray,
		dstU32: Uint32Array,
		cw: number,
		xStart: number,
		xEndRaw: number,
		yStart: number,
		yEndRaw: number,
		ga: number,
		clipMask: Uint8Array | null,
	): boolean {
		const src = style.source;
		const sw = src.width;
		const sh = src.height;
		const srcBuf = src.getPixelBuffer();
		if (
			sw <= 0 ||
			sh <= 0 ||
			srcBuf === dstBuf ||
			(srcBuf.byteOffset & 3) !== 0 ||
			(srcBuf.byteLength & 3) !== 0
		) {
			return false;
		}
		const rep = style.repetition;
		const repeatX = rep === 'repeat' || rep === 'repeat-x';
		const repeatY = rep === 'repeat' || rep === 'repeat-y';
		const xEnd = repeatX ? xEndRaw : Math.min(xEndRaw, sw - 1);
		const yEnd = repeatY ? yEndRaw : Math.min(yEndRaw, sh - 1);
		if (xStart > xEnd || yStart > yEnd) return true;
		const srcU32 = new Uint32Array(
			srcBuf.buffer,
			srcBuf.byteOffset,
			srcBuf.byteLength >>> 2,
		);
		const sxStart = repeatX ? ((xStart % sw) + sw) % sw : xStart;
		const gaScale = ga / 255;
		const inv255 = 1 / 255;
		let prevSp = 0;
		let prevDp = 0;
		let prevOut = 0;
		for (let py = yStart; py <= yEnd; py++) {
			const sy = repeatY ? ((py % sh) + sh) % sh : py;
			const srcRow = sy * sw;
			const dstRow = py * cw;
			let sx = sxStart;
			for (let px = xStart; px <= xEnd; px++) {
				const pIdx = dstRow + px;
				if (!clipMask || clipMask[pIdx] !== 0) {
					const sp = srcU32[srcRow + sx];
					const saByte = sp >>> 24;
					if (saByte !== 0) {
						const dp = dstU32[pIdx];
						if (sp === prevSp && dp === prevDp) {
							dstU32[pIdx] = prevOut;
							sx++;
							if (sx === sw) sx = 0;
							continue;
						}
						const daByte = dp >>> 24;
						const sr = sp & 255;
						const sg = (sp >>> 8) & 255;
						const sb = (sp >>> 16) & 255;
						let out: number;
						if (saByte === 255 && ga === 1 && daByte === 255) {
							const r = (sr * (dp & 255) * inv255 + 0.5) | 0;
							const g = (sg * ((dp >>> 8) & 255) * inv255 + 0.5) | 0;
							const b = (sb * ((dp >>> 16) & 255) * inv255 + 0.5) | 0;
							out = (0xff000000 | (b << 16) | (g << 8) | r) >>> 0;
						} else if (daByte === 0) {
							const outAByte = clampByte(saByte * ga);
							out = ((outAByte << 24) | (sp & 0x00ffffff)) >>> 0;
						} else {
							const srcA = saByte * gaScale;
							const dstA = daByte * inv255;
							const outA = srcA + dstA - srcA * dstA;
							const invOutA = 1 / outA;
							const kSrc = srcA * (1 - dstA);
							const kDst = dstA * (1 - srcA);
							const kBoth = srcA * dstA;
							const dr = dp & 255;
							const dg = (dp >>> 8) & 255;
							const db = (dp >>> 16) & 255;
							const r = clampByte(
								(kSrc * sr + kDst * dr + kBoth * (sr * dr * inv255)) * invOutA,
							);
							const g = clampByte(
								(kSrc * sg + kDst * dg + kBoth * (sg * dg * inv255)) * invOutA,
							);
							const b = clampByte(
								(kSrc * sb + kDst * db + kBoth * (sb * db * inv255)) * invOutA,
							);
							out =
								((clampByte(outA * 255) << 24) | (b << 16) | (g << 8) | r) >>>
								0;
						}
						prevSp = sp;
						prevDp = dp;
						prevOut = out;
						dstU32[pIdx] = out;
					}
				}
				sx++;
				if (sx === sw) sx = 0;
			}
		}
		return true;
	}

	private _fillRectGradMultiStopLut(
		grad: VirtualCanvasGradient,
		stops: ReadonlyArray<{ offset: number; color: RGBA }>,
		firstPacked: number,
		lastPacked: number,
		u32: Uint32Array,
		cw: number,
		xStart: number,
		xEnd: number,
		yStart: number,
		yEnd: number,
	): void {
		const lut = grad._getMultiLutOpaque(firstPacked, lastPacked);
		const kind = grad.kind;
		if (kind === 'linear') {
			const [gx0, gy0, gx1, gy1] = grad.params;
			const gdx = gx1 - gx0;
			const gdy = gy1 - gy0;
			const lenSq = gdx * gdx + gdy * gdy;
			if (lenSq <= 0) {
				for (let py = yStart; py <= yEnd; py++) {
					u32.fill(firstPacked, py * cw + xStart, py * cw + xEnd + 1);
				}
				return;
			}
			const scale = 255 / lenSq;
			const dt = gdx * scale;
			const startX = xStart + 0.5 - gx0;
			for (let py = yStart; py <= yEnd; py++) {
				let ti = (startX * gdx + (py + 0.5 - gy0) * gdy) * scale;
				const rowOff = py * cw;
				for (let px = xStart; px <= xEnd; px++) {
					const idx = ti <= 0 ? 0 : ti >= 255 ? 255 : (ti + 0.5) | 0;
					u32[rowOff + px] = lut[idx];
					ti += dt;
				}
			}
			return;
		}
		if (kind === 'radial') {
			const [, , rad0, rx1, ry1, rad1] = grad.params;
			const dRad = rad1 - rad0;
			const scale = dRad !== 0 ? 255 / dRad : 0;
			for (let py = yStart; py <= yEnd; py++) {
				const dyR = py + 0.5 - ry1;
				const dySq = dyR * dyR;
				const rowOff = py * cw;
				for (let px = xStart; px <= xEnd; px++) {
					const dxR = px + 0.5 - rx1;
					const dist = Math.sqrt(dxR * dxR + dySq);
					let idx: number;
					if (dRad !== 0) {
						const ti = (dist - rad0) * scale;
						idx = ti <= 0 ? 0 : ti >= 255 ? 255 : (ti + 0.5) | 0;
					} else {
						idx = dist <= rad1 ? 0 : 255;
					}
					u32[rowOff + px] = lut[idx];
				}
			}
			return;
		}
		const [startAngle, cx, cy] = grad.params;
		const twoPi = Math.PI * 2;
		const scale = 255 / twoPi;
		for (let py = yStart; py <= yEnd; py++) {
			const dyC = py + 0.5 - cy;
			const rowOff = py * cw;
			for (let px = xStart; px <= xEnd; px++) {
				let rawAngle = fastAtan2(dyC, px + 0.5 - cx) - startAngle;
				while (rawAngle < 0) rawAngle += twoPi;
				while (rawAngle >= twoPi) rawAngle -= twoPi;
				const ti = rawAngle * scale;
				const idx = ti <= 0 ? 0 : ti >= 255 ? 255 : (ti + 0.5) | 0;
				u32[rowOff + px] = lut[idx];
			}
		}
	}

	private _fillRectGradMultiStopAlphaLut(
		grad: VirtualCanvasGradient,
		stops: ReadonlyArray<{ offset: number; color: RGBA }>,
		u32: Uint32Array,
		cw: number,
		xStart: number,
		xEnd: number,
		yStart: number,
		yEnd: number,
		ga: number,
		clipMask: Uint8Array | null,
	): void {
		const lut = grad._getMultiLutAlpha();
		const kind = grad.kind;
		const gp = grad.params;
		const gx0 = kind === 'linear' ? gp[0] : 0;
		const gy0 = kind === 'linear' ? gp[1] : 0;
		const gdx = kind === 'linear' ? gp[2] - gx0 : 0;
		const gdy = kind === 'linear' ? gp[3] - gy0 : 0;
		const lenSq = gdx * gdx + gdy * gdy;
		const linScale = lenSq > 0 ? 255 / lenSq : 0;
		const dt = gdx * linScale;
		const r0 = kind === 'radial' ? gp[2] : 0;
		const rx1 = kind === 'radial' ? gp[3] : 0;
		const ry1 = kind === 'radial' ? gp[4] : 0;
		const r1 = kind === 'radial' ? gp[5] : 0;
		const dr = r1 - r0;
		const radScale = dr !== 0 ? 255 / dr : 0;
		const startAngle = kind === 'conic' ? gp[0] : 0;
		const cx = kind === 'conic' ? gp[1] : 0;
		const cy = kind === 'conic' ? gp[2] : 0;
		const twoPi = Math.PI * 2;
		const conicScale = 255 / twoPi;
		const inv255 = 1 / 255;
		const gaScale = ga * inv255;
		const startX = xStart + 0.5 - gx0;
		let prevSp = -1;
		let prevDp = -1;
		let prevOut = 0;
		for (let py = yStart; py <= yEnd; py++) {
			const rowOff = py * cw;
			let ti =
				kind === 'linear'
					? (startX * gdx + (py + 0.5 - gy0) * gdy) * linScale
					: 0;
			const dyR = kind === 'radial' ? py + 0.5 - ry1 : 0;
			const dySq = dyR * dyR;
			const dyC = kind === 'conic' ? py + 0.5 - cy : 0;
			for (let px = xStart; px <= xEnd; px++) {
				const di = rowOff + px;
				if (clipMask && clipMask[di] === 0) {
					ti += dt;
					continue;
				}
				let idx: number;
				if (kind === 'linear') {
					idx =
						lenSq > 0 ? (ti <= 0 ? 0 : ti >= 255 ? 255 : (ti + 0.5) | 0) : 0;
					ti += dt;
				} else if (kind === 'radial') {
					const dxR = px + 0.5 - rx1;
					const dist = Math.sqrt(dxR * dxR + dySq);
					if (dr !== 0) {
						const rti = (dist - r0) * radScale;
						idx = rti <= 0 ? 0 : rti >= 255 ? 255 : (rti + 0.5) | 0;
					} else {
						idx = dist <= r1 ? 0 : 255;
					}
				} else {
					let rawAngle = fastAtan2(dyC, px + 0.5 - cx) - startAngle;
					while (rawAngle < 0) rawAngle += twoPi;
					while (rawAngle >= twoPi) rawAngle -= twoPi;
					const cti = rawAngle * conicScale;
					idx = cti <= 0 ? 0 : cti >= 255 ? 255 : (cti + 0.5) | 0;
				}
				const sp = lut[idx];
				const saByte = sp >>> 24;
				if (saByte === 0) continue;
				const dp = u32[di];
				if (sp === prevSp && dp === prevDp) {
					u32[di] = prevOut;
					continue;
				}
				const srcA = clampUnit(saByte * gaScale);
				if (srcA <= 0) continue;
				const r = sp & 255;
				const g = (sp >>> 8) & 255;
				const bl = (sp >>> 16) & 255;
				const da = dp >>> 24;
				let out: number;
				if (srcA >= 1 || da === 0) {
					out =
						ga === 1
							? sp
							: ((clampByte(srcA * 255) << 24) | (bl << 16) | (g << 8) | r) >>>
								0;
				} else if (da === 255) {
					const invA = 1 - srcA;
					const outR = clampByte(r * srcA + (dp & 255) * invA);
					const outG = clampByte(g * srcA + ((dp >>> 8) & 255) * invA);
					const outB = clampByte(bl * srcA + ((dp >>> 16) & 255) * invA);
					out = (0xff000000 | (outB << 16) | (outG << 8) | outR) >>> 0;
				} else {
					const dstA = da * inv255;
					const dstW = dstA * (1 - srcA);
					const outA = srcA + dstW;
					const invOutA = 1 / outA;
					const outR = clampByte((r * srcA + (dp & 255) * dstW) * invOutA);
					const outG = clampByte(
						(g * srcA + ((dp >>> 8) & 255) * dstW) * invOutA,
					);
					const outB = clampByte(
						(bl * srcA + ((dp >>> 16) & 255) * dstW) * invOutA,
					);
					out =
						((clampByte(outA * 255) << 24) |
							(outB << 16) |
							(outG << 8) |
							outR) >>>
						0;
				}
				prevSp = sp;
				prevDp = dp;
				prevOut = out;
				u32[di] = out;
			}
		}
	}

	private _fillRectGrad2StopMultiply(
		style: VirtualCanvasGradient,
		stops: ReadonlyArray<{ offset: number; color: RGBA }>,
		dstU32: Uint32Array,
		cw: number,
		xStart: number,
		xEnd: number,
		yStart: number,
		yEnd: number,
		ga: number,
		clipMask: Uint8Array | null,
	): void {
		const s0 = stops[0];
		const s1 = stops[1];
		const o0 = s0.offset;
		const o1 = s1.offset;
		const span = o1 - o0;
		const invSpan = span > 0 ? 1 / span : 0;
		const r0 = s0.color.r;
		const g0 = s0.color.g;
		const b0 = s0.color.b;
		const a0 = s0.color.a * ga;
		const r1 = s1.color.r;
		const g1 = s1.color.g;
		const b1 = s1.color.b;
		const a1 = s1.color.a * ga;
		const drS = r1 - r0;
		const dgS = g1 - g0;
		const dbS = b1 - b0;
		const daS = a1 - a0;
		const kind = style.kind;
		const inv255 = 1 / 255;
		const twoPi = Math.PI * 2;
		const invTwoPi = 1 / twoPi;
		const gx0 = kind === 'linear' ? style.params[0] : 0;
		const gy0 = kind === 'linear' ? style.params[1] : 0;
		const gdx = kind === 'linear' ? style.params[2] - gx0 : 0;
		const gdy = kind === 'linear' ? style.params[3] - gy0 : 0;
		const gLenSq = gdx * gdx + gdy * gdy;
		const invLenSq = gLenSq > 0 ? 1 / gLenSq : 0;
		const gr0 = kind === 'radial' ? style.params[2] : 0;
		const grx1 = kind === 'radial' ? style.params[3] : 0;
		const gry1 = kind === 'radial' ? style.params[4] : 0;
		const gr1 = kind === 'radial' ? style.params[5] : 0;
		const gdr = gr1 - gr0;
		const invDr = gdr !== 0 ? 1 / gdr : 0;
		const startAngle = kind === 'conic' ? style.params[0] : 0;
		const gcx = kind === 'conic' ? style.params[1] : 0;
		const gcy = kind === 'conic' ? style.params[2] : 0;
		let prevKey = NaN;
		let prevDp = -1;
		let prevOut = 0;
		if (kind === 'linear') {
			for (let py = yStart; py <= yEnd; py++) {
				const cy = py + 0.5;
				const dstRow = py * cw;
				const linRow = (cy - gy0) * gdy;
				for (let px = xStart; px <= xEnd; px++) {
					const pIdx = dstRow + px;
					if (clipMask && clipMask[pIdx] === 0) continue;
					const t =
						invLenSq > 0 ? ((px + 0.5 - gx0) * gdx + linRow) * invLenSq : 0;
					const ct = t <= o0 ? o0 : t >= o1 ? o1 : t;
					const dp = dstU32[pIdx];
					if (ct === prevKey && dp === prevDp) {
						dstU32[pIdx] = prevOut;
						continue;
					}
					let sr: number;
					let sg: number;
					let sb: number;
					let sa: number;
					if (ct <= o0) {
						sr = r0;
						sg = g0;
						sb = b0;
						sa = a0;
					} else if (ct >= o1) {
						sr = r1;
						sg = g1;
						sb = b1;
						sa = a1;
					} else {
						const f = (ct - o0) * invSpan;
						sr = (r0 + drS * f + 0.5) | 0;
						sg = (g0 + dgS * f + 0.5) | 0;
						sb = (b0 + dbS * f + 0.5) | 0;
						sa = a0 + daS * f;
					}
					const srcA = sa <= 0 ? 0 : sa >= 1 ? 1 : sa;
					if (srcA === 0) continue;
					const daByte = dp >>> 24;
					let out: number;
					if (srcA === 1 && daByte === 255) {
						const r = (sr * (dp & 255) * inv255 + 0.5) | 0;
						const g = (sg * ((dp >>> 8) & 255) * inv255 + 0.5) | 0;
						const b = (sb * ((dp >>> 16) & 255) * inv255 + 0.5) | 0;
						out = (0xff000000 | (b << 16) | (g << 8) | r) >>> 0;
					} else if (daByte === 0) {
						out =
							((clampByte(srcA * 255) << 24) |
								((sb & 255) << 16) |
								((sg & 255) << 8) |
								(sr & 255)) >>>
							0;
					} else {
						const dstA = daByte * inv255;
						const outA = srcA + dstA - srcA * dstA;
						const invOutA = 1 / outA;
						const kSrc = srcA * (1 - dstA);
						const kDst = dstA * (1 - srcA);
						const kBoth = srcA * dstA;
						const dr = dp & 255;
						const dg = (dp >>> 8) & 255;
						const db = (dp >>> 16) & 255;
						const r = clampByte(
							(kSrc * sr + kDst * dr + kBoth * (sr * dr * inv255)) * invOutA,
						);
						const g = clampByte(
							(kSrc * sg + kDst * dg + kBoth * (sg * dg * inv255)) * invOutA,
						);
						const b = clampByte(
							(kSrc * sb + kDst * db + kBoth * (sb * db * inv255)) * invOutA,
						);
						out =
							((clampByte(outA * 255) << 24) | (b << 16) | (g << 8) | r) >>> 0;
					}
					prevKey = ct;
					prevDp = dp;
					prevOut = out;
					dstU32[pIdx] = out;
				}
			}
			return;
		}
		for (let py = yStart; py <= yEnd; py++) {
			const cy = py + 0.5;
			const dstRow = py * cw;
			const radDy = cy - gry1;
			const radDySq = radDy * radDy;
			const conicDy = cy - gcy;
			for (let px = xStart; px <= xEnd; px++) {
				const pIdx = dstRow + px;
				if (clipMask && clipMask[pIdx] === 0) continue;
				const cx = px + 0.5;
				let t: number;
				if (kind === 'radial') {
					const dxR = cx - grx1;
					const dist = Math.sqrt(dxR * dxR + radDySq);
					t = invDr !== 0 ? (dist - gr0) * invDr : dist <= gr1 ? 0 : 1;
				} else {
					let raw = fastAtan2(conicDy, cx - gcx) - startAngle;
					while (raw < 0) raw += twoPi;
					while (raw >= twoPi) raw -= twoPi;
					t = raw * invTwoPi;
				}
				const ct = t <= o0 ? o0 : t >= o1 ? o1 : t;
				const dp = dstU32[pIdx];
				if (ct === prevKey && dp === prevDp) {
					dstU32[pIdx] = prevOut;
					continue;
				}
				let sr: number;
				let sg: number;
				let sb: number;
				let sa: number;
				if (ct <= o0) {
					sr = r0;
					sg = g0;
					sb = b0;
					sa = a0;
				} else if (ct >= o1) {
					sr = r1;
					sg = g1;
					sb = b1;
					sa = a1;
				} else {
					const f = (ct - o0) * invSpan;
					sr = (r0 + drS * f + 0.5) | 0;
					sg = (g0 + dgS * f + 0.5) | 0;
					sb = (b0 + dbS * f + 0.5) | 0;
					sa = a0 + daS * f;
				}
				const srcA = sa <= 0 ? 0 : sa >= 1 ? 1 : sa;
				if (srcA === 0) continue;
				const daByte = dp >>> 24;
				let out: number;
				if (srcA === 1 && daByte === 255) {
					const r = (sr * (dp & 255) * inv255 + 0.5) | 0;
					const g = (sg * ((dp >>> 8) & 255) * inv255 + 0.5) | 0;
					const b = (sb * ((dp >>> 16) & 255) * inv255 + 0.5) | 0;
					out = (0xff000000 | (b << 16) | (g << 8) | r) >>> 0;
				} else if (daByte === 0) {
					out =
						((clampByte(srcA * 255) << 24) |
							((sb & 255) << 16) |
							((sg & 255) << 8) |
							(sr & 255)) >>>
						0;
				} else {
					const dstA = daByte * inv255;
					const outA = srcA + dstA - srcA * dstA;
					const invOutA = 1 / outA;
					const kSrc = srcA * (1 - dstA);
					const kDst = dstA * (1 - srcA);
					const kBoth = srcA * dstA;
					const dr = dp & 255;
					const dg = (dp >>> 8) & 255;
					const db = (dp >>> 16) & 255;
					const r = clampByte(
						(kSrc * sr + kDst * dr + kBoth * (sr * dr * inv255)) * invOutA,
					);
					const g = clampByte(
						(kSrc * sg + kDst * dg + kBoth * (sg * dg * inv255)) * invOutA,
					);
					const b = clampByte(
						(kSrc * sb + kDst * db + kBoth * (sb * db * inv255)) * invOutA,
					);
					out =
						((clampByte(outA * 255) << 24) | (b << 16) | (g << 8) | r) >>> 0;
				}
				prevKey = ct;
				prevDp = dp;
				prevOut = out;
				dstU32[pIdx] = out;
			}
		}
	}

	private _fillRectPatternTransformedOp(
		op: string,
		opCode: number,
		srcU32: Uint32Array,
		dstU32: Uint32Array,
		sw: number,
		cw: number,
		maskX: number,
		maskY: number,
		xStart: number,
		xEndRaw: number,
		yStart: number,
		yEndRaw: number,
		invA: number,
		invB: number,
		invC: number,
		invD: number,
		invE: number,
		invF: number,
	): void {
		const inv255 = 1 / 255;
		let prevSp = 0;
		let prevDp = 0;
		let prevOut = 0;
		if (opCode === 0) {
			for (let py = yStart; py <= yEndRaw; py++) {
				const cy = py + 0.5;
				const dstRow = py * cw;
				const rowUx = invC * cy + invE;
				const rowUy = invD * cy + invF;
				for (let px = xStart; px <= xEndRaw; px++) {
					const cx = px + 0.5;
					const sx = Math.floor(invA * cx + rowUx) & maskX;
					const sy = Math.floor(invB * cx + rowUy) & maskY;
					const pIdx = dstRow + px;
					const sp = srcU32[sy * sw + sx];
					if (sp >>> 24 === 0) continue;
					const dp = dstU32[pIdx];
					if (sp === prevSp && dp === prevDp) {
						dstU32[pIdx] = prevOut;
						continue;
					}
					let out: number;
					if ((dp & sp) >>> 24 === 255) {
						const r = ((sp & 255) * (dp & 255) * inv255 + 0.5) | 0;
						const g =
							(((sp >>> 8) & 255) * ((dp >>> 8) & 255) * inv255 + 0.5) | 0;
						const b =
							(((sp >>> 16) & 255) * ((dp >>> 16) & 255) * inv255 + 0.5) | 0;
						out = (0xff000000 | (b << 16) | (g << 8) | r) >>> 0;
					} else {
						out = blendPackedOpU32(
							op,
							dp,
							sp & 255,
							(sp >>> 8) & 255,
							(sp >>> 16) & 255,
							(sp >>> 24) * inv255,
						);
					}
					prevSp = sp;
					prevDp = dp;
					prevOut = out;
					dstU32[pIdx] = out;
				}
			}
		} else if (opCode === 1) {
			for (let py = yStart; py <= yEndRaw; py++) {
				const cy = py + 0.5;
				const dstRow = py * cw;
				const rowUx = invC * cy + invE;
				const rowUy = invD * cy + invF;
				for (let px = xStart; px <= xEndRaw; px++) {
					const cx = px + 0.5;
					const sx = Math.floor(invA * cx + rowUx) & maskX;
					const sy = Math.floor(invB * cx + rowUy) & maskY;
					const pIdx = dstRow + px;
					const sp = srcU32[sy * sw + sx];
					if (sp >>> 24 === 0) continue;
					const dp = dstU32[pIdx];
					if (sp === prevSp && dp === prevDp) {
						dstU32[pIdx] = prevOut;
						continue;
					}
					let out: number;
					if ((dp & sp) >>> 24 === 255) {
						const r =
							(255 - (255 - (sp & 255)) * (255 - (dp & 255)) * inv255 + 0.5) |
							0;
						const g =
							(255 -
								(255 - ((sp >>> 8) & 255)) *
									(255 - ((dp >>> 8) & 255)) *
									inv255 +
								0.5) |
							0;
						const b =
							(255 -
								(255 - ((sp >>> 16) & 255)) *
									(255 - ((dp >>> 16) & 255)) *
									inv255 +
								0.5) |
							0;
						out = (0xff000000 | (b << 16) | (g << 8) | r) >>> 0;
					} else {
						out = blendPackedOpU32(
							op,
							dp,
							sp & 255,
							(sp >>> 8) & 255,
							(sp >>> 16) & 255,
							(sp >>> 24) * inv255,
						);
					}
					prevSp = sp;
					prevDp = dp;
					prevOut = out;
					dstU32[pIdx] = out;
				}
			}
		} else if (opCode === 2) {
			for (let py = yStart; py <= yEndRaw; py++) {
				const cy = py + 0.5;
				const dstRow = py * cw;
				const rowUx = invC * cy + invE;
				const rowUy = invD * cy + invF;
				for (let px = xStart; px <= xEndRaw; px++) {
					const cx = px + 0.5;
					const sx = Math.floor(invA * cx + rowUx) & maskX;
					const sy = Math.floor(invB * cx + rowUy) & maskY;
					const pIdx = dstRow + px;
					const sp = srcU32[sy * sw + sx];
					if (sp >>> 24 === 0) continue;
					const dp = dstU32[pIdx];
					if (sp === prevSp && dp === prevDp) {
						dstU32[pIdx] = prevOut;
						continue;
					}
					let out: number;
					if ((dp & sp) >>> 24 === 255) {
						const sr = sp & 255;
						const sg = (sp >>> 8) & 255;
						const sb = (sp >>> 16) & 255;
						const dr = dp & 255;
						const dg = (dp >>> 8) & 255;
						const db = (dp >>> 16) & 255;
						const r =
							((dr <= 127
								? 2 * sr * dr * inv255
								: 255 - 2 * (255 - sr) * (255 - dr) * inv255) +
								0.5) |
							0;
						const g =
							((dg <= 127
								? 2 * sg * dg * inv255
								: 255 - 2 * (255 - sg) * (255 - dg) * inv255) +
								0.5) |
							0;
						const b =
							((db <= 127
								? 2 * sb * db * inv255
								: 255 - 2 * (255 - sb) * (255 - db) * inv255) +
								0.5) |
							0;
						out = (0xff000000 | (b << 16) | (g << 8) | r) >>> 0;
					} else {
						out = blendPackedOpU32(
							op,
							dp,
							sp & 255,
							(sp >>> 8) & 255,
							(sp >>> 16) & 255,
							(sp >>> 24) * inv255,
						);
					}
					prevSp = sp;
					prevDp = dp;
					prevOut = out;
					dstU32[pIdx] = out;
				}
			}
		} else {
			for (let py = yStart; py <= yEndRaw; py++) {
				const cy = py + 0.5;
				const dstRow = py * cw;
				const rowUx = invC * cy + invE;
				const rowUy = invD * cy + invF;
				for (let px = xStart; px <= xEndRaw; px++) {
					const cx = px + 0.5;
					const sx = Math.floor(invA * cx + rowUx) & maskX;
					const sy = Math.floor(invB * cx + rowUy) & maskY;
					const pIdx = dstRow + px;
					const sp = srcU32[sy * sw + sx];
					if (sp >>> 24 === 0) continue;
					const dp = dstU32[pIdx];
					if (sp === prevSp && dp === prevDp) {
						dstU32[pIdx] = prevOut;
						continue;
					}
					let out: number;
					if ((dp & sp) >>> 24 === 255) {
						const sr = sp & 255;
						const sg = (sp >>> 8) & 255;
						const sb = (sp >>> 16) & 255;
						const dr = dp & 255;
						const dg = (dp >>> 8) & 255;
						const db = (dp >>> 16) & 255;
						let r: number;
						let g: number;
						let b: number;
						if (opCode === 3) {
							r = sr < dr ? sr : dr;
							g = sg < dg ? sg : dg;
							b = sb < db ? sb : db;
						} else if (opCode === 4) {
							r = sr > dr ? sr : dr;
							g = sg > dg ? sg : dg;
							b = sb > db ? sb : db;
						} else if (opCode === 5) {
							r = sr > dr ? sr - dr : dr - sr;
							g = sg > dg ? sg - dg : dg - sg;
							b = sb > db ? sb - db : db - sb;
						} else {
							r = (sr + dr - 2 * sr * dr * inv255 + 0.5) | 0;
							g = (sg + dg - 2 * sg * dg * inv255 + 0.5) | 0;
							b = (sb + db - 2 * sb * db * inv255 + 0.5) | 0;
						}
						out = (0xff000000 | (b << 16) | (g << 8) | r) >>> 0;
					} else {
						out = blendPackedOpU32(
							op,
							dp,
							sp & 255,
							(sp >>> 8) & 255,
							(sp >>> 16) & 255,
							(sp >>> 24) * inv255,
						);
					}
					prevSp = sp;
					prevDp = dp;
					prevOut = out;
					dstU32[pIdx] = out;
				}
			}
		}
	}

	private _fillRectGradMultiLutBlendOp(
		grad: VirtualCanvasGradient,
		multiLut: Uint32Array,
		allOpaque: boolean,
		op: string,
		opCode: number,
		dstU32: Uint32Array,
		cw: number,
		xStart: number,
		xEndRaw: number,
		yStart: number,
		yEndRaw: number,
		ga: number,
		clipMask: Uint8Array | null,
	): void {
		const kind = grad.kind;
		const gp = grad.params;
		const gx0 = kind === 'linear' ? gp[0] : 0;
		const gy0 = kind === 'linear' ? gp[1] : 0;
		const gdx = kind === 'linear' ? gp[2] - gx0 : 0;
		const gdy = kind === 'linear' ? gp[3] - gy0 : 0;
		const gLenSq = gdx * gdx + gdy * gdy;
		const linScale = gLenSq > 0 ? 255 / gLenSq : 0;
		const gr0 = kind === 'radial' ? gp[2] : 0;
		const grx1 = kind === 'radial' ? gp[3] : 0;
		const gry1 = kind === 'radial' ? gp[4] : 0;
		const gr1 = kind === 'radial' ? gp[5] : 0;
		const gdr = gr1 - gr0;
		const radScale = gdr !== 0 ? 255 / gdr : 0;
		const startAngle = kind === 'conic' ? gp[0] : 0;
		const gcx = kind === 'conic' ? gp[1] : 0;
		const gcy = kind === 'conic' ? gp[2] : 0;
		const twoPi = Math.PI * 2;
		const conicScale = 255 / twoPi;
		const inv255 = 1 / 255;
		const gaScale = ga * inv255;
		const fastOpaque = allOpaque && ga === 1;
		let prevSp = -1;
		let prevDp = -1;
		let prevOut = 0;
		if (kind === 'linear') {
			const dtDx = gdx * linScale;
			const x0Off = xStart + 0.5 - gx0;
			for (let py = yStart; py <= yEndRaw; py++) {
				const cy = py + 0.5;
				const rowOff = py * cw;
				let ti = linScale > 0 ? (x0Off * gdx + (cy - gy0) * gdy) * linScale : 0;
				for (let px = xStart; px <= xEndRaw; px++) {
					const pIdx = rowOff + px;
					if (clipMask && clipMask[pIdx] === 0) {
						ti += dtDx;
						continue;
					}
					const sp = multiLut[ti <= 0 ? 0 : ti >= 255 ? 255 : (ti + 0.5) | 0];
					ti += dtDx;
					const dp = dstU32[pIdx];
					if (sp === prevSp && dp === prevDp) {
						dstU32[pIdx] = prevOut;
						continue;
					}
					let out: number;
					if (fastOpaque && dp >>> 24 === 255) {
						const sr = sp & 255;
						const sg = (sp >>> 8) & 255;
						const sb = (sp >>> 16) & 255;
						const dr = dp & 255;
						const dg = (dp >>> 8) & 255;
						const db = (dp >>> 16) & 255;
						let r: number;
						let g: number;
						let b: number;
						if (opCode === 0) {
							r = sr < dr ? sr : dr;
							g = sg < dg ? sg : dg;
							b = sb < db ? sb : db;
						} else if (opCode === 1) {
							r = sr > dr ? sr : dr;
							g = sg > dg ? sg : dg;
							b = sb > db ? sb : db;
						} else if (opCode === 2) {
							r = sr > dr ? sr - dr : dr - sr;
							g = sg > dg ? sg - dg : dg - sg;
							b = sb > db ? sb - db : db - sb;
						} else {
							r = (sr + dr - 2 * sr * dr * inv255 + 0.5) | 0;
							g = (sg + dg - 2 * sg * dg * inv255 + 0.5) | 0;
							b = (sb + db - 2 * sb * db * inv255 + 0.5) | 0;
						}
						out = (0xff000000 | (b << 16) | (g << 8) | r) >>> 0;
					} else {
						out = blendPackedOpU32(
							op,
							dp,
							sp & 255,
							(sp >>> 8) & 255,
							(sp >>> 16) & 255,
							allOpaque ? ga : (sp >>> 24) * gaScale,
						);
					}
					prevSp = sp;
					prevDp = dp;
					prevOut = out;
					dstU32[pIdx] = out;
				}
			}
			return;
		}
		for (let py = yStart; py <= yEndRaw; py++) {
			const cy = py + 0.5;
			const dyR = cy - gry1;
			const dyRSq = dyR * dyR;
			const dyC = cy - gcy;
			const rowOff = py * cw;
			for (let px = xStart; px <= xEndRaw; px++) {
				const pIdx = rowOff + px;
				if (clipMask && clipMask[pIdx] === 0) continue;
				const cx = px + 0.5;
				let ti: number;
				if (kind === 'radial') {
					const dxR = cx - grx1;
					const dist = Math.sqrt(dxR * dxR + dyRSq);
					ti = gdr !== 0 ? (dist - gr0) * radScale : dist <= gr1 ? 0 : 255;
				} else {
					let raw = fastAtan2(dyC, cx - gcx) - startAngle;
					while (raw < 0) raw += twoPi;
					while (raw >= twoPi) raw -= twoPi;
					ti = raw * conicScale;
				}
				const sp = multiLut[ti <= 0 ? 0 : ti >= 255 ? 255 : (ti + 0.5) | 0];
				const dp = dstU32[pIdx];
				if (sp === prevSp && dp === prevDp) {
					dstU32[pIdx] = prevOut;
					continue;
				}
				let out: number;
				if (fastOpaque && dp >>> 24 === 255) {
					const sr = sp & 255;
					const sg = (sp >>> 8) & 255;
					const sb = (sp >>> 16) & 255;
					const dr = dp & 255;
					const dg = (dp >>> 8) & 255;
					const db = (dp >>> 16) & 255;
					let r: number;
					let g: number;
					let b: number;
					if (opCode === 0) {
						r = sr < dr ? sr : dr;
						g = sg < dg ? sg : dg;
						b = sb < db ? sb : db;
					} else if (opCode === 1) {
						r = sr > dr ? sr : dr;
						g = sg > dg ? sg : dg;
						b = sb > db ? sb : db;
					} else if (opCode === 2) {
						r = sr > dr ? sr - dr : dr - sr;
						g = sg > dg ? sg - dg : dg - sg;
						b = sb > db ? sb - db : db - sb;
					} else {
						r = (sr + dr - 2 * sr * dr * inv255 + 0.5) | 0;
						g = (sg + dg - 2 * sg * dg * inv255 + 0.5) | 0;
						b = (sb + db - 2 * sb * db * inv255 + 0.5) | 0;
					}
					out = (0xff000000 | (b << 16) | (g << 8) | r) >>> 0;
				} else {
					out = blendPackedOpU32(
						op,
						dp,
						sp & 255,
						(sp >>> 8) & 255,
						(sp >>> 16) & 255,
						allOpaque ? ga : (sp >>> 24) * gaScale,
					);
				}
				prevSp = sp;
				prevDp = dp;
				prevOut = out;
				dstU32[pIdx] = out;
			}
		}
	}

	private _fillRectGradPatOp(
		x: number,
		y: number,
		w: number,
		h: number,
	): boolean {
		const cw = this.canvas.width;
		const ch = this.canvas.height;
		if (cw <= 0 || ch <= 0) return true;
		const dstBuf = this.canvas.getPixelBuffer();
		if ((dstBuf.byteOffset & 3) !== 0 || (dstBuf.byteLength & 3) !== 0) {
			return false;
		}
		const style = this._state.fillStyle;
		const op = this._state.globalCompositeOperation;
		const ga = this._state.globalAlpha;
		const clipMask = this._state.clipMask;
		const clipRect = this._state.clipRect;
		const left = w < 0 ? x + w : x;
		const right = w < 0 ? x : x + w;
		const top = h < 0 ? y + h : y;
		const bottom = h < 0 ? y : y + h;
		let xStart = Math.max(0, Math.ceil(left - 0.5));
		let xEndRaw = Math.min(cw - 1, Math.floor(right - 0.5));
		let yStart = Math.max(0, Math.ceil(top - 0.5));
		let yEndRaw = Math.min(ch - 1, Math.ceil(bottom - 0.5) - 1);
		if (clipRect) {
			if (clipRect[0] > xStart) xStart = clipRect[0];
			if (clipRect[1] > yStart) yStart = clipRect[1];
			if (clipRect[2] < xEndRaw) xEndRaw = clipRect[2];
			if (clipRect[3] < yEndRaw) yEndRaw = clipRect[3];
		}
		if (xStart > xEndRaw || yStart > yEndRaw) return true;
		const dstU32 = new Uint32Array(
			dstBuf.buffer,
			dstBuf.byteOffset,
			dstBuf.byteLength >>> 2,
		);
		if (style instanceof VirtualCanvasPattern) {
			if (op === 'multiply' && style._isIdentityTransform()) {
				return this._fillRectPatternMultiply(
					style,
					dstBuf,
					dstU32,
					cw,
					xStart,
					xEndRaw,
					yStart,
					yEndRaw,
					ga,
					clipMask,
				);
			}
			const src = style.source;
			const sw = src.width;
			const sh = src.height;
			const srcBuf = src.getPixelBuffer();
			if (
				sw <= 0 ||
				sh <= 0 ||
				srcBuf === dstBuf ||
				(srcBuf.byteOffset & 3) !== 0 ||
				(srcBuf.byteLength & 3) !== 0
			) {
				return false;
			}
			const rep = style.repetition;
			const repeatX = rep === 'repeat' || rep === 'repeat-x';
			const repeatY = rep === 'repeat' || rep === 'repeat-y';
			const patInv = style._isIdentityTransform()
				? null
				: style._inverseFields();
			if (!style._isIdentityTransform() && !patInv) return false;
			const xEnd = repeatX || patInv ? xEndRaw : Math.min(xEndRaw, sw - 1);
			const yEnd = repeatY || patInv ? yEndRaw : Math.min(yEndRaw, sh - 1);
			if (xStart > xEnd || yStart > yEnd) return true;
			const srcU32 = new Uint32Array(
				srcBuf.buffer,
				srcBuf.byteOffset,
				srcBuf.byteLength >>> 2,
			);
			const skipTransparentSrc =
				op !== 'copy' &&
				op !== 'source-in' &&
				op !== 'source-out' &&
				op !== 'destination-in' &&
				op !== 'destination-atop';
			const inv255 = 1 / 255;
			const gaScale = ga * inv255;
			if (patInv) {
				const [invA, invB, invC, invD, invE, invF] = patInv;
				const pow2X = (sw & (sw - 1)) === 0;
				const maskX = sw - 1;
				const pow2Y = (sh & (sh - 1)) === 0;
				const maskY = sh - 1;
				const opCode =
					op === 'multiply'
						? 0
						: op === 'screen'
							? 1
							: op === 'overlay'
								? 2
								: op === 'darken'
									? 3
									: op === 'lighten'
										? 4
										: op === 'difference'
											? 5
											: op === 'exclusion'
												? 6
												: -1;
				if (
					opCode >= 0 &&
					repeatX &&
					repeatY &&
					pow2X &&
					pow2Y &&
					ga === 1 &&
					!clipMask
				) {
					this._fillRectPatternTransformedOp(
						op,
						opCode,
						srcU32,
						dstU32,
						sw,
						cw,
						maskX,
						maskY,
						xStart,
						xEndRaw,
						yStart,
						yEndRaw,
						invA,
						invB,
						invC,
						invD,
						invE,
						invF,
					);
					return true;
				}
				for (let py = yStart; py <= yEndRaw; py++) {
					const cy = py + 0.5;
					const dstRow = py * cw;
					const rowUx = invC * cy + invE;
					const rowUy = invD * cy + invF;
					for (let px = xStart; px <= xEndRaw; px++) {
						const pIdx = dstRow + px;
						if (clipMask && clipMask[pIdx] === 0) continue;
						const cx = px + 0.5;
						let sx = Math.floor(invA * cx + rowUx);
						let sy = Math.floor(invB * cx + rowUy);
						let inBounds = true;
						if (repeatX) {
							if (pow2X) sx &= maskX;
							else {
								sx %= sw;
								if (sx < 0) sx += sw;
							}
						} else if (sx < 0 || sx >= sw) inBounds = false;
						if (inBounds) {
							if (repeatY) {
								if (pow2Y) sy &= maskY;
								else {
									sy %= sh;
									if (sy < 0) sy += sh;
								}
							} else if (sy < 0 || sy >= sh) inBounds = false;
						}
						if (!inBounds) {
							if (!skipTransparentSrc) {
								dstU32[pIdx] = blendPackedOpU32(op, dstU32[pIdx], 0, 0, 0, 0);
							}
							continue;
						}
						const sp = srcU32[sy * sw + sx];
						const saByte = sp >>> 24;
						if (skipTransparentSrc && saByte === 0) continue;
						dstU32[pIdx] = blendPackedOpU32(
							op,
							dstU32[pIdx],
							sp & 255,
							(sp >>> 8) & 255,
							(sp >>> 16) & 255,
							saByte * gaScale,
						);
					}
				}
				return true;
			}
			const sxStart = repeatX ? ((xStart % sw) + sw) % sw : xStart;
			const idOpCode =
				ga === 1 && !clipMask
					? op === 'screen'
						? 0
						: op === 'overlay'
							? 1
							: op === 'darken'
								? 2
								: op === 'lighten'
									? 3
									: op === 'difference'
										? 4
										: op === 'exclusion'
											? 5
											: -1
					: -1;
			for (let py = yStart; py <= yEnd; py++) {
				const sy = repeatY ? ((py % sh) + sh) % sh : py;
				const srcRow = sy * sw;
				const dstRow = py * cw;
				let sx = sxStart;
				if (idOpCode >= 0) {
					let prevSp = 0;
					let prevDp = 0;
					let prevOut = 0;
					for (let px = xStart; px <= xEnd; px++) {
						const pIdx = dstRow + px;
						const sp = srcU32[srcRow + sx];
						if (sp >>> 24 === 0) {
							if (++sx === sw) sx = 0;
							continue;
						}
						const dp = dstU32[pIdx];
						if (sp === prevSp && dp === prevDp) {
							dstU32[pIdx] = prevOut;
							if (++sx === sw) sx = 0;
							continue;
						}
						let out: number;
						if ((dp & sp) >>> 24 === 255) {
							const sr = sp & 255;
							const sg = (sp >>> 8) & 255;
							const sb = (sp >>> 16) & 255;
							const dr = dp & 255;
							const dg = (dp >>> 8) & 255;
							const db = (dp >>> 16) & 255;
							let r: number;
							let g: number;
							let b: number;
							if (idOpCode === 0) {
								r = (255 - (255 - sr) * (255 - dr) * inv255 + 0.5) | 0;
								g = (255 - (255 - sg) * (255 - dg) * inv255 + 0.5) | 0;
								b = (255 - (255 - sb) * (255 - db) * inv255 + 0.5) | 0;
							} else if (idOpCode === 1) {
								r =
									((dr <= 127
										? 2 * sr * dr * inv255
										: 255 - 2 * (255 - sr) * (255 - dr) * inv255) +
										0.5) |
									0;
								g =
									((dg <= 127
										? 2 * sg * dg * inv255
										: 255 - 2 * (255 - sg) * (255 - dg) * inv255) +
										0.5) |
									0;
								b =
									((db <= 127
										? 2 * sb * db * inv255
										: 255 - 2 * (255 - sb) * (255 - db) * inv255) +
										0.5) |
									0;
							} else if (idOpCode === 2) {
								r = sr < dr ? sr : dr;
								g = sg < dg ? sg : dg;
								b = sb < db ? sb : db;
							} else if (idOpCode === 3) {
								r = sr > dr ? sr : dr;
								g = sg > dg ? sg : dg;
								b = sb > db ? sb : db;
							} else if (idOpCode === 4) {
								r = sr > dr ? sr - dr : dr - sr;
								g = sg > dg ? sg - dg : dg - sg;
								b = sb > db ? sb - db : db - sb;
							} else {
								r = (sr + dr - 2 * sr * dr * inv255 + 0.5) | 0;
								g = (sg + dg - 2 * sg * dg * inv255 + 0.5) | 0;
								b = (sb + db - 2 * sb * db * inv255 + 0.5) | 0;
							}
							out = (0xff000000 | (b << 16) | (g << 8) | r) >>> 0;
						} else {
							out = blendPackedOpU32(
								op,
								dp,
								sp & 255,
								(sp >>> 8) & 255,
								(sp >>> 16) & 255,
								(sp >>> 24) * inv255,
							);
						}
						prevSp = sp;
						prevDp = dp;
						prevOut = out;
						dstU32[pIdx] = out;
						sx++;
						if (sx === sw) sx = 0;
					}
					continue;
				}
				for (let px = xStart; px <= xEnd; px++) {
					const pIdx = dstRow + px;
					if (!clipMask || clipMask[pIdx] !== 0) {
						const sp = srcU32[srcRow + sx];
						const saByte = sp >>> 24;
						if (skipTransparentSrc && saByte === 0) {
							sx++;
							if (sx === sw) sx = 0;
							continue;
						}
						const sr = sp & 255;
						const sg = (sp >>> 8) & 255;
						const sb = (sp >>> 16) & 255;
						const sa = saByte * gaScale;
						dstU32[pIdx] = blendPackedOpU32(op, dstU32[pIdx], sr, sg, sb, sa);
					}
					sx++;
					if (sx === sw) sx = 0;
				}
			}
			return true;
		}
		if (style instanceof VirtualCanvasGradient) {
			const stops = style._getStops();
			const stopCount = stops.length;
			if (stopCount === 0) return false;
			if (
				op === 'multiply' &&
				stopCount === 2 &&
				(stops[0].color.a !== 1 ||
					stops[1].color.a !== 1 ||
					stops[1].offset - stops[0].offset < 0.5)
			) {
				this._fillRectGrad2StopMultiply(
					style,
					stops,
					dstU32,
					cw,
					xStart,
					xEndRaw,
					yStart,
					yEndRaw,
					ga,
					clipMask,
				);
				return true;
			}
			const first = stops[0];
			const last = stops[stopCount - 1];
			let allOpaque = stopCount >= 2;
			if (allOpaque) {
				for (let s = 0; s < stopCount; s++) {
					if (stops[s].color.a !== 1) {
						allOpaque = false;
						break;
					}
				}
			}
			const multiLut = allOpaque
				? style._getMultiLutOpaque(
						(0xff000000 |
							((first.color.b & 255) << 16) |
							((first.color.g & 255) << 8) |
							(first.color.r & 255)) >>>
							0,
						(0xff000000 |
							((last.color.b & 255) << 16) |
							((last.color.g & 255) << 8) |
							(last.color.r & 255)) >>>
							0,
					)
				: stopCount >= 2
					? style._getMultiLutAlpha()
					: null;
			const gaScale = ga / 255;
			if (op === 'multiply' && multiLut && style.kind === 'linear') {
				this._fillRectGradLinearMultiLutMultiply(
					style,
					multiLut,
					allOpaque,
					dstU32,
					cw,
					xStart,
					xEndRaw,
					yStart,
					yEndRaw,
					ga,
					clipMask,
				);
				return true;
			}
			if (op === 'screen' && multiLut && style.kind === 'linear') {
				this._fillRectGradLinearMultiLutScreen(
					style,
					multiLut,
					allOpaque,
					dstU32,
					cw,
					xStart,
					xEndRaw,
					yStart,
					yEndRaw,
					ga,
					clipMask,
				);
				return true;
			}
			if (op === 'overlay' && multiLut && style.kind === 'linear') {
				this._fillRectGradLinearMultiLutOverlay(
					style,
					multiLut,
					allOpaque,
					dstU32,
					cw,
					xStart,
					xEndRaw,
					yStart,
					yEndRaw,
					ga,
					clipMask,
				);
				return true;
			}
			if (op === 'multiply' && multiLut && style.kind === 'radial') {
				this._fillRectGradRadialMultiLutMultiply(
					style,
					multiLut,
					allOpaque,
					dstU32,
					cw,
					xStart,
					xEndRaw,
					yStart,
					yEndRaw,
					ga,
					clipMask,
				);
				return true;
			}
			if (op === 'screen' && multiLut && style.kind === 'radial') {
				this._fillRectGradRadialMultiLutScreen(
					style,
					multiLut,
					allOpaque,
					dstU32,
					cw,
					xStart,
					xEndRaw,
					yStart,
					yEndRaw,
					ga,
					clipMask,
				);
				return true;
			}
			if (op === 'overlay' && multiLut && style.kind === 'radial') {
				this._fillRectGradRadialMultiLutOverlay(
					style,
					multiLut,
					allOpaque,
					dstU32,
					cw,
					xStart,
					xEndRaw,
					yStart,
					yEndRaw,
					ga,
					clipMask,
				);
				return true;
			}
			if (
				multiLut &&
				style.kind === 'conic' &&
				(op === 'multiply' || op === 'screen' || op === 'overlay')
			) {
				const opCode = op === 'multiply' ? 0 : op === 'screen' ? 1 : 2;
				this._fillRectGradConicMultiLutOp(
					style,
					multiLut,
					allOpaque,
					opCode,
					dstU32,
					cw,
					xStart,
					xEndRaw,
					yStart,
					yEndRaw,
					ga,
					clipMask,
				);
				return true;
			}
			if (
				multiLut &&
				(op === 'darken' ||
					op === 'lighten' ||
					op === 'difference' ||
					op === 'exclusion')
			) {
				const opCode =
					op === 'darken'
						? 0
						: op === 'lighten'
							? 1
							: op === 'difference'
								? 2
								: 3;
				this._fillRectGradMultiLutBlendOp(
					style,
					multiLut,
					allOpaque,
					op,
					opCode,
					dstU32,
					cw,
					xStart,
					xEndRaw,
					yStart,
					yEndRaw,
					ga,
					clipMask,
				);
				return true;
			}
			const firstOff = first.offset;
			const lastOff = last.offset;
			const kind = style.kind;
			const twoPi = Math.PI * 2;
			const gx0 = kind === 'linear' ? style.params[0] : 0;
			const gy0 = kind === 'linear' ? style.params[1] : 0;
			const gdx = kind === 'linear' ? style.params[2] - gx0 : 0;
			const gdy = kind === 'linear' ? style.params[3] - gy0 : 0;
			const gLenSq = gdx * gdx + gdy * gdy;
			const invLenSq = gLenSq > 0 ? 1 / gLenSq : 0;
			const gr0 = kind === 'radial' ? style.params[2] : 0;
			const grx1 = kind === 'radial' ? style.params[3] : 0;
			const gry1 = kind === 'radial' ? style.params[4] : 0;
			const gr1 = kind === 'radial' ? style.params[5] : 0;
			const gdr = gr1 - gr0;
			const invDr = gdr !== 0 ? 1 / gdr : 0;
			const startAngle = kind === 'conic' ? style.params[0] : 0;
			const gcx = kind === 'conic' ? style.params[1] : 0;
			const gcy = kind === 'conic' ? style.params[2] : 0;
			const invTwoPi = 1 / twoPi;
			for (let py = yStart; py <= yEndRaw; py++) {
				const cy = py + 0.5;
				const dstRow = py * cw;
				const linRow = (cy - gy0) * gdy;
				const radDy = cy - gry1;
				const radDySq = radDy * radDy;
				const conicDy = cy - gcy;
				for (let px = xStart; px <= xEndRaw; px++) {
					const pIdx = dstRow + px;
					if (clipMask && clipMask[pIdx] === 0) continue;
					const cx = px + 0.5;
					let t: number;
					if (kind === 'linear') {
						t = invLenSq > 0 ? ((cx - gx0) * gdx + linRow) * invLenSq : 0;
					} else if (kind === 'radial') {
						const dxR = cx - grx1;
						const dist = Math.sqrt(dxR * dxR + radDySq);
						t = invDr !== 0 ? (dist - gr0) * invDr : dist <= gr1 ? 0 : 1;
					} else {
						let raw = fastAtan2(conicDy, cx - gcx) - startAngle;
						while (raw < 0) raw += twoPi;
						while (raw >= twoPi) raw -= twoPi;
						t = raw * invTwoPi;
					}
					if (t <= 0) t = 0;
					else if (t >= 1) t = 1;
					if (multiLut) {
						const ti = t * 255;
						const sp = multiLut[ti <= 0 ? 0 : ti >= 255 ? 255 : (ti + 0.5) | 0];
						dstU32[pIdx] = blendPackedOpU32(
							op,
							dstU32[pIdx],
							sp & 255,
							(sp >>> 8) & 255,
							(sp >>> 16) & 255,
							allOpaque ? ga : (sp >>> 24) * gaScale,
						);
						continue;
					}
					let sr: number;
					let sg: number;
					let sb: number;
					let sa: number;
					if (t <= firstOff) {
						sr = first.color.r;
						sg = first.color.g;
						sb = first.color.b;
						sa = first.color.a * ga;
					} else if (t >= lastOff) {
						sr = last.color.r;
						sg = last.color.g;
						sb = last.color.b;
						sa = last.color.a * ga;
					} else {
						sr = last.color.r;
						sg = last.color.g;
						sb = last.color.b;
						sa = last.color.a * ga;
						for (let s = 0; s < stopCount - 1; s++) {
							const a = stops[s];
							const b = stops[s + 1];
							if (t >= a.offset && t <= b.offset) {
								const span = b.offset - a.offset;
								const f = span > 0 ? (t - a.offset) / span : 0;
								sr = Math.round(a.color.r + (b.color.r - a.color.r) * f);
								sg = Math.round(a.color.g + (b.color.g - a.color.g) * f);
								sb = Math.round(a.color.b + (b.color.b - a.color.b) * f);
								sa = (a.color.a + (b.color.a - a.color.a) * f) * ga;
								break;
							}
						}
					}
					dstU32[pIdx] = blendPackedOpU32(op, dstU32[pIdx], sr, sg, sb, sa);
				}
			}
			return true;
		}
		return false;
	}

	private _fillRectGradLinearMultiLutMultiply(
		grad: VirtualCanvasGradient,
		lut: Uint32Array,
		allOpaque: boolean,
		dstU32: Uint32Array,
		cw: number,
		xStart: number,
		xEnd: number,
		yStart: number,
		yEnd: number,
		ga: number,
		clipMask: Uint8Array | null,
	): void {
		const [gx0, gy0, gx1, gy1] = grad.params;
		const gdx = gx1 - gx0;
		const gdy = gy1 - gy0;
		const gLenSq = gdx * gdx + gdy * gdy;
		const tiScale = gLenSq > 0 ? 255 / gLenSq : 0;
		const inv255 = 1 / 255;
		const gaScale = ga * inv255;
		const fullGa = ga === 1;
		for (let py = yStart; py <= yEnd; py++) {
			const dstRow = py * cw;
			const linRow = (py + 0.5 - gy0) * gdy;
			for (let px = xStart; px <= xEnd; px++) {
				const pIdx = dstRow + px;
				if (clipMask && clipMask[pIdx] === 0) continue;
				const ti =
					tiScale > 0 ? ((px + 0.5 - gx0) * gdx + linRow) * tiScale : 0;
				const sp = lut[ti <= 0 ? 0 : ti >= 255 ? 255 : (ti + 0.5) | 0];
				const saByte = allOpaque ? 255 : sp >>> 24;
				const srcA = allOpaque ? ga : saByte * gaScale;
				if (srcA <= 0) continue;
				const dp = dstU32[pIdx];
				const da = dp >>> 24;
				const sr = sp & 255;
				const sg = (sp >>> 8) & 255;
				const sb = (sp >>> 16) & 255;
				if (allOpaque && fullGa && da === 255) {
					const r = (sr * (dp & 255) * inv255 + 0.5) | 0;
					const g = (sg * ((dp >>> 8) & 255) * inv255 + 0.5) | 0;
					const b = (sb * ((dp >>> 16) & 255) * inv255 + 0.5) | 0;
					dstU32[pIdx] = (0xff000000 | (b << 16) | (g << 8) | r) >>> 0;
				} else if (da === 0) {
					dstU32[pIdx] =
						((clampByte(srcA * 255) << 24) | (sp & 0x00ffffff)) >>> 0;
				} else {
					const dstA = da * inv255;
					const outA = srcA + dstA - srcA * dstA;
					const invOutA = 1 / outA;
					const kSrc = srcA * (1 - dstA);
					const kDst = dstA * (1 - srcA);
					const kBoth = srcA * dstA;
					const dr = dp & 255;
					const dg = (dp >>> 8) & 255;
					const db = (dp >>> 16) & 255;
					const r = clampByte(
						(kSrc * sr + kDst * dr + kBoth * (sr * dr * inv255)) * invOutA,
					);
					const g = clampByte(
						(kSrc * sg + kDst * dg + kBoth * (sg * dg * inv255)) * invOutA,
					);
					const b = clampByte(
						(kSrc * sb + kDst * db + kBoth * (sb * db * inv255)) * invOutA,
					);
					dstU32[pIdx] =
						((clampByte(outA * 255) << 24) | (b << 16) | (g << 8) | r) >>> 0;
				}
			}
		}
	}

	private _fillRectGradLinearMultiLutScreen(
		grad: VirtualCanvasGradient,
		lut: Uint32Array,
		allOpaque: boolean,
		dstU32: Uint32Array,
		cw: number,
		xStart: number,
		xEnd: number,
		yStart: number,
		yEnd: number,
		ga: number,
		clipMask: Uint8Array | null,
	): void {
		const [gx0, gy0, gx1, gy1] = grad.params;
		const gdx = gx1 - gx0;
		const gdy = gy1 - gy0;
		const gLenSq = gdx * gdx + gdy * gdy;
		const tiScale = gLenSq > 0 ? 255 / gLenSq : 0;
		const inv255 = 1 / 255;
		const gaScale = ga * inv255;
		const fullGa = ga === 1;
		for (let py = yStart; py <= yEnd; py++) {
			const dstRow = py * cw;
			const linRow = (py + 0.5 - gy0) * gdy;
			for (let px = xStart; px <= xEnd; px++) {
				const pIdx = dstRow + px;
				if (clipMask && clipMask[pIdx] === 0) continue;
				const ti =
					tiScale > 0 ? ((px + 0.5 - gx0) * gdx + linRow) * tiScale : 0;
				const sp = lut[ti <= 0 ? 0 : ti >= 255 ? 255 : (ti + 0.5) | 0];
				const saByte = allOpaque ? 255 : sp >>> 24;
				const srcA = allOpaque ? ga : saByte * gaScale;
				if (srcA <= 0) continue;
				const dp = dstU32[pIdx];
				const da = dp >>> 24;
				const sr = sp & 255;
				const sg = (sp >>> 8) & 255;
				const sb = (sp >>> 16) & 255;
				if (allOpaque && fullGa && da === 255) {
					const r = (255 - (255 - sr) * (255 - (dp & 255)) * inv255 + 0.5) | 0;
					const g =
						(255 - (255 - sg) * (255 - ((dp >>> 8) & 255)) * inv255 + 0.5) | 0;
					const b =
						(255 - (255 - sb) * (255 - ((dp >>> 16) & 255)) * inv255 + 0.5) | 0;
					dstU32[pIdx] = (0xff000000 | (b << 16) | (g << 8) | r) >>> 0;
				} else if (da === 0) {
					dstU32[pIdx] =
						((clampByte(srcA * 255) << 24) | (sp & 0x00ffffff)) >>> 0;
				} else {
					const dstA = da * inv255;
					const outA = srcA + dstA - srcA * dstA;
					const invOutA = 1 / outA;
					const kSrc = srcA * (1 - dstA);
					const kDst = dstA * (1 - srcA);
					const kBoth = srcA * dstA;
					const dr = dp & 255;
					const dg = (dp >>> 8) & 255;
					const db = (dp >>> 16) & 255;
					const r = clampByte(
						(kSrc * sr +
							kDst * dr +
							kBoth * (255 - (255 - sr) * (255 - dr) * inv255)) *
							invOutA,
					);
					const g = clampByte(
						(kSrc * sg +
							kDst * dg +
							kBoth * (255 - (255 - sg) * (255 - dg) * inv255)) *
							invOutA,
					);
					const b = clampByte(
						(kSrc * sb +
							kDst * db +
							kBoth * (255 - (255 - sb) * (255 - db) * inv255)) *
							invOutA,
					);
					dstU32[pIdx] =
						((clampByte(outA * 255) << 24) | (b << 16) | (g << 8) | r) >>> 0;
				}
			}
		}
	}

	private _fillRectGradLinearMultiLutOverlay(
		grad: VirtualCanvasGradient,
		lut: Uint32Array,
		allOpaque: boolean,
		dstU32: Uint32Array,
		cw: number,
		xStart: number,
		xEnd: number,
		yStart: number,
		yEnd: number,
		ga: number,
		clipMask: Uint8Array | null,
	): void {
		const [gx0, gy0, gx1, gy1] = grad.params;
		const gdx = gx1 - gx0;
		const gdy = gy1 - gy0;
		const gLenSq = gdx * gdx + gdy * gdy;
		const tiScale = gLenSq > 0 ? 255 / gLenSq : 0;
		const inv255 = 1 / 255;
		const gaScale = ga * inv255;
		const fullGa = ga === 1;
		for (let py = yStart; py <= yEnd; py++) {
			const dstRow = py * cw;
			const linRow = (py + 0.5 - gy0) * gdy;
			for (let px = xStart; px <= xEnd; px++) {
				const pIdx = dstRow + px;
				if (clipMask && clipMask[pIdx] === 0) continue;
				const ti =
					tiScale > 0 ? ((px + 0.5 - gx0) * gdx + linRow) * tiScale : 0;
				const sp = lut[ti <= 0 ? 0 : ti >= 255 ? 255 : (ti + 0.5) | 0];
				const saByte = allOpaque ? 255 : sp >>> 24;
				const srcA = allOpaque ? ga : saByte * gaScale;
				if (srcA <= 0) continue;
				const dp = dstU32[pIdx];
				const da = dp >>> 24;
				const sr = sp & 255;
				const sg = (sp >>> 8) & 255;
				const sb = (sp >>> 16) & 255;
				if (allOpaque && fullGa && da === 255) {
					const dr = dp & 255;
					const dg = (dp >>> 8) & 255;
					const db = (dp >>> 16) & 255;
					const r =
						((dr < 128
							? 2 * dr * sr * inv255
							: 255 - 2 * (255 - dr) * (255 - sr) * inv255) +
							0.5) |
						0;
					const g =
						((dg < 128
							? 2 * dg * sg * inv255
							: 255 - 2 * (255 - dg) * (255 - sg) * inv255) +
							0.5) |
						0;
					const b =
						((db < 128
							? 2 * db * sb * inv255
							: 255 - 2 * (255 - db) * (255 - sb) * inv255) +
							0.5) |
						0;
					dstU32[pIdx] = (0xff000000 | (b << 16) | (g << 8) | r) >>> 0;
				} else if (da === 0) {
					dstU32[pIdx] =
						((clampByte(srcA * 255) << 24) | (sp & 0x00ffffff)) >>> 0;
				} else {
					const dstA = da * inv255;
					const outA = srcA + dstA - srcA * dstA;
					const invOutA = 1 / outA;
					const kSrc = srcA * (1 - dstA);
					const kDst = dstA * (1 - srcA);
					const kBoth = srcA * dstA;
					const dr = dp & 255;
					const dg = (dp >>> 8) & 255;
					const db = (dp >>> 16) & 255;
					const br =
						dr < 128
							? 2 * dr * sr * inv255
							: 255 - 2 * (255 - dr) * (255 - sr) * inv255;
					const bg =
						dg < 128
							? 2 * dg * sg * inv255
							: 255 - 2 * (255 - dg) * (255 - sg) * inv255;
					const bb =
						db < 128
							? 2 * db * sb * inv255
							: 255 - 2 * (255 - db) * (255 - sb) * inv255;
					const r = clampByte((kSrc * sr + kDst * dr + kBoth * br) * invOutA);
					const g = clampByte((kSrc * sg + kDst * dg + kBoth * bg) * invOutA);
					const b = clampByte((kSrc * sb + kDst * db + kBoth * bb) * invOutA);
					dstU32[pIdx] =
						((clampByte(outA * 255) << 24) | (b << 16) | (g << 8) | r) >>> 0;
				}
			}
		}
	}

	private _fillRectGradRadialMultiLutMultiply(
		grad: VirtualCanvasGradient,
		lut: Uint32Array,
		allOpaque: boolean,
		dstU32: Uint32Array,
		cw: number,
		xStart: number,
		xEnd: number,
		yStart: number,
		yEnd: number,
		ga: number,
		clipMask: Uint8Array | null,
	): void {
		const [, , r0, rx1, ry1, r1] = grad.params;
		const drRad = r1 - r0;
		const tiScale = drRad !== 0 ? 255 / drRad : 0;
		const inv255 = 1 / 255;
		const gaScale = ga * inv255;
		const fullGa = ga === 1;
		for (let py = yStart; py <= yEnd; py++) {
			const dstRow = py * cw;
			const dy = py + 0.5 - ry1;
			const dySq = dy * dy;
			for (let px = xStart; px <= xEnd; px++) {
				const pIdx = dstRow + px;
				if (clipMask && clipMask[pIdx] === 0) continue;
				const dx = px + 0.5 - rx1;
				const dist = Math.sqrt(dx * dx + dySq);
				const ti = tiScale !== 0 ? (dist - r0) * tiScale : dist <= r1 ? 0 : 255;
				const sp = lut[ti <= 0 ? 0 : ti >= 255 ? 255 : (ti + 0.5) | 0];
				const saByte = allOpaque ? 255 : sp >>> 24;
				const srcA = allOpaque ? ga : saByte * gaScale;
				if (srcA <= 0) continue;
				const dp = dstU32[pIdx];
				const da = dp >>> 24;
				const sr = sp & 255;
				const sg = (sp >>> 8) & 255;
				const sb = (sp >>> 16) & 255;
				if (allOpaque && fullGa && da === 255) {
					const r = (sr * (dp & 255) * inv255 + 0.5) | 0;
					const g = (sg * ((dp >>> 8) & 255) * inv255 + 0.5) | 0;
					const b = (sb * ((dp >>> 16) & 255) * inv255 + 0.5) | 0;
					dstU32[pIdx] = (0xff000000 | (b << 16) | (g << 8) | r) >>> 0;
				} else if (da === 0) {
					dstU32[pIdx] =
						((clampByte(srcA * 255) << 24) | (sp & 0x00ffffff)) >>> 0;
				} else {
					const dstA = da * inv255;
					const outA = srcA + dstA - srcA * dstA;
					const invOutA = 1 / outA;
					const kSrc = srcA * (1 - dstA);
					const kDst = dstA * (1 - srcA);
					const kBoth = srcA * dstA;
					const dr = dp & 255;
					const dg = (dp >>> 8) & 255;
					const db = (dp >>> 16) & 255;
					const r = clampByte(
						(kSrc * sr + kDst * dr + kBoth * (sr * dr * inv255)) * invOutA,
					);
					const g = clampByte(
						(kSrc * sg + kDst * dg + kBoth * (sg * dg * inv255)) * invOutA,
					);
					const b = clampByte(
						(kSrc * sb + kDst * db + kBoth * (sb * db * inv255)) * invOutA,
					);
					dstU32[pIdx] =
						((clampByte(outA * 255) << 24) | (b << 16) | (g << 8) | r) >>> 0;
				}
			}
		}
	}

	private _fillRectGradRadialMultiLutScreen(
		grad: VirtualCanvasGradient,
		lut: Uint32Array,
		allOpaque: boolean,
		dstU32: Uint32Array,
		cw: number,
		xStart: number,
		xEnd: number,
		yStart: number,
		yEnd: number,
		ga: number,
		clipMask: Uint8Array | null,
	): void {
		const [, , r0, rx1, ry1, r1] = grad.params;
		const drRad = r1 - r0;
		const tiScale = drRad !== 0 ? 255 / drRad : 0;
		const inv255 = 1 / 255;
		const gaScale = ga * inv255;
		const fullGa = ga === 1;
		for (let py = yStart; py <= yEnd; py++) {
			const dstRow = py * cw;
			const dy = py + 0.5 - ry1;
			const dySq = dy * dy;
			for (let px = xStart; px <= xEnd; px++) {
				const pIdx = dstRow + px;
				if (clipMask && clipMask[pIdx] === 0) continue;
				const dx = px + 0.5 - rx1;
				const dist = Math.sqrt(dx * dx + dySq);
				const ti = tiScale !== 0 ? (dist - r0) * tiScale : dist <= r1 ? 0 : 255;
				const sp = lut[ti <= 0 ? 0 : ti >= 255 ? 255 : (ti + 0.5) | 0];
				const saByte = allOpaque ? 255 : sp >>> 24;
				const srcA = allOpaque ? ga : saByte * gaScale;
				if (srcA <= 0) continue;
				const dp = dstU32[pIdx];
				const da = dp >>> 24;
				const sr = sp & 255;
				const sg = (sp >>> 8) & 255;
				const sb = (sp >>> 16) & 255;
				if (allOpaque && fullGa && da === 255) {
					const r = (255 - (255 - sr) * (255 - (dp & 255)) * inv255 + 0.5) | 0;
					const g =
						(255 - (255 - sg) * (255 - ((dp >>> 8) & 255)) * inv255 + 0.5) | 0;
					const b =
						(255 - (255 - sb) * (255 - ((dp >>> 16) & 255)) * inv255 + 0.5) | 0;
					dstU32[pIdx] = (0xff000000 | (b << 16) | (g << 8) | r) >>> 0;
				} else if (da === 0) {
					dstU32[pIdx] =
						((clampByte(srcA * 255) << 24) | (sp & 0x00ffffff)) >>> 0;
				} else {
					const dstA = da * inv255;
					const outA = srcA + dstA - srcA * dstA;
					const invOutA = 1 / outA;
					const kSrc = srcA * (1 - dstA);
					const kDst = dstA * (1 - srcA);
					const kBoth = srcA * dstA;
					const dr = dp & 255;
					const dg = (dp >>> 8) & 255;
					const db = (dp >>> 16) & 255;
					const r = clampByte(
						(kSrc * sr +
							kDst * dr +
							kBoth * (255 - (255 - sr) * (255 - dr) * inv255)) *
							invOutA,
					);
					const g = clampByte(
						(kSrc * sg +
							kDst * dg +
							kBoth * (255 - (255 - sg) * (255 - dg) * inv255)) *
							invOutA,
					);
					const b = clampByte(
						(kSrc * sb +
							kDst * db +
							kBoth * (255 - (255 - sb) * (255 - db) * inv255)) *
							invOutA,
					);
					dstU32[pIdx] =
						((clampByte(outA * 255) << 24) | (b << 16) | (g << 8) | r) >>> 0;
				}
			}
		}
	}

	private _fillRectGradRadialMultiLutOverlay(
		grad: VirtualCanvasGradient,
		lut: Uint32Array,
		allOpaque: boolean,
		dstU32: Uint32Array,
		cw: number,
		xStart: number,
		xEnd: number,
		yStart: number,
		yEnd: number,
		ga: number,
		clipMask: Uint8Array | null,
	): void {
		const [, , r0, rx1, ry1, r1] = grad.params;
		const drRad = r1 - r0;
		const tiScale = drRad !== 0 ? 255 / drRad : 0;
		const inv255 = 1 / 255;
		const gaScale = ga * inv255;
		const fullGa = ga === 1;
		for (let py = yStart; py <= yEnd; py++) {
			const dstRow = py * cw;
			const dy = py + 0.5 - ry1;
			const dySq = dy * dy;
			for (let px = xStart; px <= xEnd; px++) {
				const pIdx = dstRow + px;
				if (clipMask && clipMask[pIdx] === 0) continue;
				const dx = px + 0.5 - rx1;
				const dist = Math.sqrt(dx * dx + dySq);
				const ti = tiScale !== 0 ? (dist - r0) * tiScale : dist <= r1 ? 0 : 255;
				const sp = lut[ti <= 0 ? 0 : ti >= 255 ? 255 : (ti + 0.5) | 0];
				const saByte = allOpaque ? 255 : sp >>> 24;
				const srcA = allOpaque ? ga : saByte * gaScale;
				if (srcA <= 0) continue;
				const dp = dstU32[pIdx];
				const da = dp >>> 24;
				const sr = sp & 255;
				const sg = (sp >>> 8) & 255;
				const sb = (sp >>> 16) & 255;
				if (allOpaque && fullGa && da === 255) {
					const dr = dp & 255;
					const dg = (dp >>> 8) & 255;
					const db = (dp >>> 16) & 255;
					const r =
						((dr < 128
							? 2 * dr * sr * inv255
							: 255 - 2 * (255 - dr) * (255 - sr) * inv255) +
							0.5) |
						0;
					const g =
						((dg < 128
							? 2 * dg * sg * inv255
							: 255 - 2 * (255 - dg) * (255 - sg) * inv255) +
							0.5) |
						0;
					const b =
						((db < 128
							? 2 * db * sb * inv255
							: 255 - 2 * (255 - db) * (255 - sb) * inv255) +
							0.5) |
						0;
					dstU32[pIdx] = (0xff000000 | (b << 16) | (g << 8) | r) >>> 0;
				} else if (da === 0) {
					dstU32[pIdx] =
						((clampByte(srcA * 255) << 24) | (sp & 0x00ffffff)) >>> 0;
				} else {
					const dstA = da * inv255;
					const outA = srcA + dstA - srcA * dstA;
					const invOutA = 1 / outA;
					const kSrc = srcA * (1 - dstA);
					const kDst = dstA * (1 - srcA);
					const kBoth = srcA * dstA;
					const dr = dp & 255;
					const dg = (dp >>> 8) & 255;
					const db = (dp >>> 16) & 255;
					const br =
						dr < 128
							? 2 * dr * sr * inv255
							: 255 - 2 * (255 - dr) * (255 - sr) * inv255;
					const bg =
						dg < 128
							? 2 * dg * sg * inv255
							: 255 - 2 * (255 - dg) * (255 - sg) * inv255;
					const bb =
						db < 128
							? 2 * db * sb * inv255
							: 255 - 2 * (255 - db) * (255 - sb) * inv255;
					const r = clampByte((kSrc * sr + kDst * dr + kBoth * br) * invOutA);
					const g = clampByte((kSrc * sg + kDst * dg + kBoth * bg) * invOutA);
					const b = clampByte((kSrc * sb + kDst * db + kBoth * bb) * invOutA);
					dstU32[pIdx] =
						((clampByte(outA * 255) << 24) | (b << 16) | (g << 8) | r) >>> 0;
				}
			}
		}
	}

	private _fillRectGradConicMultiLutOp(
		grad: VirtualCanvasGradient,
		lut: Uint32Array,
		allOpaque: boolean,
		opCode: number,
		dstU32: Uint32Array,
		cw: number,
		xStart: number,
		xEnd: number,
		yStart: number,
		yEnd: number,
		ga: number,
		clipMask: Uint8Array | null,
	): void {
		const [startAngle, cx, cy] = grad.params;
		const twoPi = Math.PI * 2;
		const tiScale = 255 / twoPi;
		const inv255 = 1 / 255;
		const gaScale = ga * inv255;
		const fullGa = ga === 1;
		for (let py = yStart; py <= yEnd; py++) {
			const dstRow = py * cw;
			const dy = py + 0.5 - cy;
			for (let px = xStart; px <= xEnd; px++) {
				const pIdx = dstRow + px;
				if (clipMask && clipMask[pIdx] === 0) continue;
				let raw = fastAtan2(dy, px + 0.5 - cx) - startAngle;
				while (raw < 0) raw += twoPi;
				while (raw >= twoPi) raw -= twoPi;
				const ti = raw * tiScale;
				const sp = lut[ti <= 0 ? 0 : ti >= 255 ? 255 : (ti + 0.5) | 0];
				const saByte = allOpaque ? 255 : sp >>> 24;
				const srcA = allOpaque ? ga : saByte * gaScale;
				if (srcA <= 0) continue;
				const dp = dstU32[pIdx];
				const da = dp >>> 24;
				const sr = sp & 255;
				const sg = (sp >>> 8) & 255;
				const sb = (sp >>> 16) & 255;
				if (allOpaque && fullGa && da === 255) {
					const dr = dp & 255;
					const dg = (dp >>> 8) & 255;
					const db = (dp >>> 16) & 255;
					let r: number;
					let g: number;
					let b: number;
					if (opCode === 0) {
						r = (sr * dr * inv255 + 0.5) | 0;
						g = (sg * dg * inv255 + 0.5) | 0;
						b = (sb * db * inv255 + 0.5) | 0;
					} else if (opCode === 1) {
						r = (255 - (255 - sr) * (255 - dr) * inv255 + 0.5) | 0;
						g = (255 - (255 - sg) * (255 - dg) * inv255 + 0.5) | 0;
						b = (255 - (255 - sb) * (255 - db) * inv255 + 0.5) | 0;
					} else {
						r =
							((dr < 128
								? 2 * dr * sr * inv255
								: 255 - 2 * (255 - dr) * (255 - sr) * inv255) +
								0.5) |
							0;
						g =
							((dg < 128
								? 2 * dg * sg * inv255
								: 255 - 2 * (255 - dg) * (255 - sg) * inv255) +
								0.5) |
							0;
						b =
							((db < 128
								? 2 * db * sb * inv255
								: 255 - 2 * (255 - db) * (255 - sb) * inv255) +
								0.5) |
							0;
					}
					dstU32[pIdx] = (0xff000000 | (b << 16) | (g << 8) | r) >>> 0;
				} else if (da === 0) {
					dstU32[pIdx] =
						((clampByte(srcA * 255) << 24) | (sp & 0x00ffffff)) >>> 0;
				} else {
					const dstA = da * inv255;
					const outA = srcA + dstA - srcA * dstA;
					const invOutA = 1 / outA;
					const kSrc = srcA * (1 - dstA);
					const kDst = dstA * (1 - srcA);
					const kBoth = srcA * dstA;
					const dr = dp & 255;
					const dg = (dp >>> 8) & 255;
					const db = (dp >>> 16) & 255;
					let br: number;
					let bg: number;
					let bb: number;
					if (opCode === 0) {
						br = sr * dr * inv255;
						bg = sg * dg * inv255;
						bb = sb * db * inv255;
					} else if (opCode === 1) {
						br = 255 - (255 - sr) * (255 - dr) * inv255;
						bg = 255 - (255 - sg) * (255 - dg) * inv255;
						bb = 255 - (255 - sb) * (255 - db) * inv255;
					} else {
						br =
							dr < 128
								? 2 * dr * sr * inv255
								: 255 - 2 * (255 - dr) * (255 - sr) * inv255;
						bg =
							dg < 128
								? 2 * dg * sg * inv255
								: 255 - 2 * (255 - dg) * (255 - sg) * inv255;
						bb =
							db < 128
								? 2 * db * sb * inv255
								: 255 - 2 * (255 - db) * (255 - sb) * inv255;
					}
					const r = clampByte((kSrc * sr + kDst * dr + kBoth * br) * invOutA);
					const g = clampByte((kSrc * sg + kDst * dg + kBoth * bg) * invOutA);
					const b = clampByte((kSrc * sb + kDst * db + kBoth * bb) * invOutA);
					dstU32[pIdx] =
						((clampByte(outA * 255) << 24) | (b << 16) | (g << 8) | r) >>> 0;
				}
			}
		}
	}

	private _rasterizeFillGradPatOp(
		subpaths: Subpath[],
		rule: VirtualCanvasFillRule,
		transform: Float64Array | null,
		grad: VirtualCanvasGradient | null,
		pat: VirtualCanvasPattern | null,
	): boolean {
		const w = this.canvas.width;
		const h = this.canvas.height;
		if (w <= 0 || h <= 0) return true;
		const dstBuf = this.canvas.getPixelBuffer();
		if ((dstBuf.byteOffset & 3) !== 0 || (dstBuf.byteLength & 3) !== 0) {
			return false;
		}
		let patSrcU32: Uint32Array | null = null;
		let patW = 0;
		let patH = 0;
		let patRepeatX = true;
		let patRepeatY = true;
		let patInv: [number, number, number, number, number, number] | null = null;
		if (pat) {
			patInv = pat._isIdentityTransform() ? null : pat._inverseFields();
			if (!pat._isIdentityTransform() && !patInv) return false;
			const sBuf = pat.source.getPixelBuffer();
			if (
				pat.source.width <= 0 ||
				pat.source.height <= 0 ||
				sBuf === dstBuf ||
				(sBuf.byteOffset & 3) !== 0 ||
				(sBuf.byteLength & 3) !== 0
			) {
				return false;
			}
			patSrcU32 = new Uint32Array(
				sBuf.buffer,
				sBuf.byteOffset,
				sBuf.byteLength >>> 2,
			);
			patW = pat.source.width;
			patH = pat.source.height;
			const rep = pat.repetition;
			patRepeatX = rep === 'repeat' || rep === 'repeat-x';
			patRepeatY = rep === 'repeat' || rep === 'repeat-y';
		}
		const stops = grad ? grad._getStops() : null;
		const stopCount = stops ? stops.length : 0;
		if (grad && stopCount === 0) return false;
		const dstU32 = new Uint32Array(
			dstBuf.buffer,
			dstBuf.byteOffset,
			dstBuf.byteLength >>> 2,
		);
		const op = this._state.globalCompositeOperation;
		const skipTransparentSrc =
			op !== 'copy' &&
			op !== 'source-in' &&
			op !== 'source-out' &&
			op !== 'destination-in' &&
			op !== 'destination-atop';
		const patGaScale = this._state.globalAlpha / 255;
		const ga = this._state.globalAlpha;
		const clipMask = this._state.clipMask;
		const clipRect = this._state.clipRect;
		const isEvenOdd = rule === 'evenodd';
		const edgeX0: number[] = [];
		const edgeY0: number[] = [];
		const edgeY1: number[] = [];
		const edgeSlope: number[] = [];
		const edgeDir: number[] = [];
		let minY = h;
		let maxY = -1;
		const ma = transform ? transform[0] : 1;
		const mb = transform ? transform[1] : 0;
		const mc = transform ? transform[2] : 0;
		const md = transform ? transform[3] : 1;
		const me = transform ? transform[4] : 0;
		const mf = transform ? transform[5] : 0;
		for (let s = 0; s < subpaths.length; s++) {
			const pts = subpaths[s].points;
			const len = pts.length;
			if (len < 2) continue;
			for (let i = 0; i < len; i++) {
				const a = pts[i];
				const b = pts[(i + 1) % len];
				const ax = transform ? a.x * ma + a.y * mc + me : a.x;
				const ay = transform ? a.x * mb + a.y * md + mf : a.y;
				const bx = transform ? b.x * ma + b.y * mc + me : b.x;
				const by = transform ? b.x * mb + b.y * md + mf : b.y;
				if (ay === by) continue;
				const dir = by > ay ? 1 : -1;
				const y0 = dir === 1 ? ay : by;
				const x0 = dir === 1 ? ax : bx;
				const y1 = dir === 1 ? by : ay;
				const x1 = dir === 1 ? bx : ax;
				if (y1 <= 0 || y0 >= h) continue;
				edgeX0.push(x0);
				edgeY0.push(y0);
				edgeY1.push(y1);
				edgeSlope.push((x1 - x0) / (y1 - y0));
				edgeDir.push(dir);
				if (y0 < minY) minY = y0;
				if (y1 > maxY) maxY = y1;
			}
		}
		const edgeCount = edgeX0.length;
		if (edgeCount === 0) return true;
		let yStart = Math.max(0, Math.floor(minY));
		let yEnd = Math.min(h - 1, Math.ceil(maxY));
		if (clipRect) {
			if (clipRect[1] > yStart) yStart = clipRect[1];
			if (clipRect[3] < yEnd) yEnd = clipRect[3];
		}
		if (yStart > yEnd) return true;
		const crossX: number[] = [];
		const crossDir: number[] = [];
		const first = stops ? stops[0] : null;
		const last = stops ? stops[stopCount - 1] : null;
		let gradAllOpaque = Boolean(stops && stopCount >= 2);
		if (gradAllOpaque && stops) {
			for (let s = 0; s < stopCount; s++) {
				if (stops[s].color.a !== 1) {
					gradAllOpaque = false;
					break;
				}
			}
		}
		const gradMultiLut =
			grad && stops && first && last && stopCount >= 2
				? gradAllOpaque
					? grad._getMultiLutOpaque(
							(0xff000000 |
								((first.color.b & 255) << 16) |
								((first.color.g & 255) << 8) |
								(first.color.r & 255)) >>>
								0,
							(0xff000000 |
								((last.color.b & 255) << 16) |
								((last.color.g & 255) << 8) |
								(last.color.r & 255)) >>>
								0,
						)
					: grad._getMultiLutAlpha()
				: null;
		const kind = grad ? grad.kind : '';
		const twoPi = Math.PI * 2;
		const invTwoPi = 1 / twoPi;
		const gx0 = grad && kind === 'linear' ? grad.params[0] : 0;
		const gy0 = grad && kind === 'linear' ? grad.params[1] : 0;
		const gdx = grad && kind === 'linear' ? grad.params[2] - gx0 : 0;
		const gdy = grad && kind === 'linear' ? grad.params[3] - gy0 : 0;
		const gLenSq = gdx * gdx + gdy * gdy;
		const invLenSq = gLenSq > 0 ? 1 / gLenSq : 0;
		const gr0 = grad && kind === 'radial' ? grad.params[2] : 0;
		const grx1 = grad && kind === 'radial' ? grad.params[3] : 0;
		const gry1 = grad && kind === 'radial' ? grad.params[4] : 0;
		const gr1 = grad && kind === 'radial' ? grad.params[5] : 0;
		const gdr = gr1 - gr0;
		const invDr = gdr !== 0 ? 1 / gdr : 0;
		const startAngle = grad && kind === 'conic' ? grad.params[0] : 0;
		const gcx = grad && kind === 'conic' ? grad.params[1] : 0;
		const gcy = grad && kind === 'conic' ? grad.params[2] : 0;
		const gradOpCode =
			gradMultiLut && op === 'multiply'
				? 0
				: gradMultiLut && op === 'screen'
					? 1
					: gradMultiLut && op === 'overlay'
						? 2
						: gradMultiLut && op === 'darken'
							? 3
							: gradMultiLut && op === 'lighten'
								? 4
								: gradMultiLut && op === 'difference'
									? 5
									: gradMultiLut && op === 'exclusion'
										? 6
										: -1;
		const patOpId =
			pat && ga === 1
				? op === 'multiply'
					? 0
					: op === 'screen'
						? 1
						: op === 'overlay'
							? 2
							: op === 'darken'
								? 3
								: op === 'lighten'
									? 4
									: op === 'difference'
										? 5
										: op === 'exclusion'
											? 6
											: -1
				: -1;
		const inv255 = 1 / 255;
		const linScale = gLenSq > 0 ? 255 / gLenSq : 0;
		const radScale = gdr !== 0 ? 255 / gdr : 0;
		const conicScale = 255 / twoPi;
		for (let py = yStart; py <= yEnd; py++) {
			const sy = py + 0.5;
			crossX.length = 0;
			crossDir.length = 0;
			for (let e = 0; e < edgeCount; e++) {
				if (edgeY0[e] <= sy && edgeY1[e] > sy) {
					crossX.push(edgeX0[e] + (sy - edgeY0[e]) * edgeSlope[e]);
					crossDir.push(edgeDir[e]);
				}
			}
			const cLen = crossX.length;
			if (cLen < 2) continue;
			for (let i = 1; i < cLen; i++) {
				const kx = crossX[i];
				const kd = crossDir[i];
				let j = i - 1;
				while (j >= 0 && crossX[j] > kx) {
					crossX[j + 1] = crossX[j];
					crossDir[j + 1] = crossDir[j];
					j--;
				}
				crossX[j + 1] = kx;
				crossDir[j + 1] = kd;
			}
			const dstRow = py * w;
			const linRow = (sy - gy0) * gdy;
			const radDy = sy - gry1;
			const radDySq = radDy * radDy;
			const conicDy = sy - gcy;
			const patY = pat
				? patRepeatY
					? ((py % patH) + patH) % patH
					: py < patH
						? py
						: -1
				: -1;
			const patRow = patY >= 0 ? patY * patW : -1;
			let winding = 0;
			for (let i = 0; i < cLen - 1; i++) {
				winding += crossDir[i];
				const inside = isEvenOdd ? (winding & 1) !== 0 : winding !== 0;
				if (!inside) continue;
				let xs = Math.max(0, Math.ceil(crossX[i] - 0.5));
				let xe = Math.min(w - 1, Math.floor(crossX[i + 1] - 0.5));
				if (clipRect) {
					if (clipRect[0] > xs) xs = clipRect[0];
					if (clipRect[2] < xe) xe = clipRect[2];
				}
				if (xs > xe) continue;
				if (pat && patSrcU32) {
					if (patInv) {
						const [invA, invB, invC, invD, invE, invF] = patInv;
						const pow2X = (patW & (patW - 1)) === 0;
						const maskX = patW - 1;
						const pow2Y = (patH & (patH - 1)) === 0;
						const maskY = patH - 1;
						const rowUx = invC * sy + invE;
						const rowUy = invD * sy + invF;
						for (let px = xs; px <= xe; px++) {
							const pIdx = dstRow + px;
							if (clipMask && clipMask[pIdx] === 0) continue;
							const cx = px + 0.5;
							let sx = Math.floor(invA * cx + rowUx);
							let syP = Math.floor(invB * cx + rowUy);
							let inBounds = true;
							if (patRepeatX) {
								if (pow2X) sx &= maskX;
								else {
									sx %= patW;
									if (sx < 0) sx += patW;
								}
							} else if (sx < 0 || sx >= patW) inBounds = false;
							if (inBounds) {
								if (patRepeatY) {
									if (pow2Y) syP &= maskY;
									else {
										syP %= patH;
										if (syP < 0) syP += patH;
									}
								} else if (syP < 0 || syP >= patH) inBounds = false;
							}
							if (!inBounds) {
								if (!skipTransparentSrc) {
									dstU32[pIdx] = blendPackedOpU32(op, dstU32[pIdx], 0, 0, 0, 0);
								}
								continue;
							}
							const sp = patSrcU32[syP * patW + sx];
							const dp = dstU32[pIdx];
							if (patOpId >= 0 && (dp & sp) >>> 24 === 255) {
								if (patOpId === 0) {
									const r = ((sp & 255) * (dp & 255) * inv255 + 0.5) | 0;
									const g =
										(((sp >>> 8) & 255) * ((dp >>> 8) & 255) * inv255 + 0.5) |
										0;
									const b =
										(((sp >>> 16) & 255) * ((dp >>> 16) & 255) * inv255 + 0.5) |
										0;
									dstU32[pIdx] = (0xff000000 | (b << 16) | (g << 8) | r) >>> 0;
								} else if (patOpId === 1) {
									const r =
										(255 -
											(255 - (sp & 255)) * (255 - (dp & 255)) * inv255 +
											0.5) |
										0;
									const g =
										(255 -
											(255 - ((sp >>> 8) & 255)) *
												(255 - ((dp >>> 8) & 255)) *
												inv255 +
											0.5) |
										0;
									const b =
										(255 -
											(255 - ((sp >>> 16) & 255)) *
												(255 - ((dp >>> 16) & 255)) *
												inv255 +
											0.5) |
										0;
									dstU32[pIdx] = (0xff000000 | (b << 16) | (g << 8) | r) >>> 0;
								} else if (patOpId === 2) {
									const sr = sp & 255;
									const sg = (sp >>> 8) & 255;
									const sb = (sp >>> 16) & 255;
									const dr = dp & 255;
									const dg = (dp >>> 8) & 255;
									const db = (dp >>> 16) & 255;
									const r =
										((dr <= 127
											? 2 * sr * dr * inv255
											: 255 - 2 * (255 - sr) * (255 - dr) * inv255) +
											0.5) |
										0;
									const g =
										((dg <= 127
											? 2 * sg * dg * inv255
											: 255 - 2 * (255 - sg) * (255 - dg) * inv255) +
											0.5) |
										0;
									const b =
										((db <= 127
											? 2 * sb * db * inv255
											: 255 - 2 * (255 - sb) * (255 - db) * inv255) +
											0.5) |
										0;
									dstU32[pIdx] = (0xff000000 | (b << 16) | (g << 8) | r) >>> 0;
								} else {
									const sr = sp & 255;
									const sg = (sp >>> 8) & 255;
									const sb = (sp >>> 16) & 255;
									const dr = dp & 255;
									const dg = (dp >>> 8) & 255;
									const db = (dp >>> 16) & 255;
									let r: number;
									let g: number;
									let b: number;
									if (patOpId === 3) {
										r = sr < dr ? sr : dr;
										g = sg < dg ? sg : dg;
										b = sb < db ? sb : db;
									} else if (patOpId === 4) {
										r = sr > dr ? sr : dr;
										g = sg > dg ? sg : dg;
										b = sb > db ? sb : db;
									} else if (patOpId === 5) {
										r = sr > dr ? sr - dr : dr - sr;
										g = sg > dg ? sg - dg : dg - sg;
										b = sb > db ? sb - db : db - sb;
									} else {
										r = (sr + dr - 2 * sr * dr * inv255 + 0.5) | 0;
										g = (sg + dg - 2 * sg * dg * inv255 + 0.5) | 0;
										b = (sb + db - 2 * sb * db * inv255 + 0.5) | 0;
									}
									dstU32[pIdx] = (0xff000000 | (b << 16) | (g << 8) | r) >>> 0;
								}
								continue;
							}
							const saByte = sp >>> 24;
							if (!skipTransparentSrc || saByte !== 0) {
								dstU32[pIdx] = blendPackedOpU32(
									op,
									dp,
									sp & 255,
									(sp >>> 8) & 255,
									(sp >>> 16) & 255,
									saByte * patGaScale,
								);
							}
						}
						continue;
					}
					if (patRow < 0) continue;
					const xEnd = patRepeatX ? xe : Math.min(xe, patW - 1);
					if (xs > xEnd) continue;
					let sx = patRepeatX ? ((xs % patW) + patW) % patW : xs;
					for (let px = xs; px <= xEnd; px++) {
						const pIdx = dstRow + px;
						if (!clipMask || clipMask[pIdx] !== 0) {
							const sp = patSrcU32[patRow + sx];
							const dp = dstU32[pIdx];
							if (patOpId >= 0 && (dp & sp) >>> 24 === 255) {
								if (patOpId === 0) {
									const r = ((sp & 255) * (dp & 255) * inv255 + 0.5) | 0;
									const g =
										(((sp >>> 8) & 255) * ((dp >>> 8) & 255) * inv255 + 0.5) |
										0;
									const b =
										(((sp >>> 16) & 255) * ((dp >>> 16) & 255) * inv255 + 0.5) |
										0;
									dstU32[pIdx] = (0xff000000 | (b << 16) | (g << 8) | r) >>> 0;
								} else if (patOpId === 1) {
									const r =
										(255 -
											(255 - (sp & 255)) * (255 - (dp & 255)) * inv255 +
											0.5) |
										0;
									const g =
										(255 -
											(255 - ((sp >>> 8) & 255)) *
												(255 - ((dp >>> 8) & 255)) *
												inv255 +
											0.5) |
										0;
									const b =
										(255 -
											(255 - ((sp >>> 16) & 255)) *
												(255 - ((dp >>> 16) & 255)) *
												inv255 +
											0.5) |
										0;
									dstU32[pIdx] = (0xff000000 | (b << 16) | (g << 8) | r) >>> 0;
								} else if (patOpId === 2) {
									const sr = sp & 255;
									const sg = (sp >>> 8) & 255;
									const sb = (sp >>> 16) & 255;
									const dr = dp & 255;
									const dg = (dp >>> 8) & 255;
									const db = (dp >>> 16) & 255;
									const r =
										((dr <= 127
											? 2 * sr * dr * inv255
											: 255 - 2 * (255 - sr) * (255 - dr) * inv255) +
											0.5) |
										0;
									const g =
										((dg <= 127
											? 2 * sg * dg * inv255
											: 255 - 2 * (255 - sg) * (255 - dg) * inv255) +
											0.5) |
										0;
									const b =
										((db <= 127
											? 2 * sb * db * inv255
											: 255 - 2 * (255 - sb) * (255 - db) * inv255) +
											0.5) |
										0;
									dstU32[pIdx] = (0xff000000 | (b << 16) | (g << 8) | r) >>> 0;
								} else {
									const sr = sp & 255;
									const sg = (sp >>> 8) & 255;
									const sb = (sp >>> 16) & 255;
									const dr = dp & 255;
									const dg = (dp >>> 8) & 255;
									const db = (dp >>> 16) & 255;
									let r: number;
									let g: number;
									let b: number;
									if (patOpId === 3) {
										r = sr < dr ? sr : dr;
										g = sg < dg ? sg : dg;
										b = sb < db ? sb : db;
									} else if (patOpId === 4) {
										r = sr > dr ? sr : dr;
										g = sg > dg ? sg : dg;
										b = sb > db ? sb : db;
									} else if (patOpId === 5) {
										r = sr > dr ? sr - dr : dr - sr;
										g = sg > dg ? sg - dg : dg - sg;
										b = sb > db ? sb - db : db - sb;
									} else {
										r = (sr + dr - 2 * sr * dr * inv255 + 0.5) | 0;
										g = (sg + dg - 2 * sg * dg * inv255 + 0.5) | 0;
										b = (sb + db - 2 * sb * db * inv255 + 0.5) | 0;
									}
									dstU32[pIdx] = (0xff000000 | (b << 16) | (g << 8) | r) >>> 0;
								}
							} else {
								const saByte = sp >>> 24;
								if (!skipTransparentSrc || saByte !== 0) {
									dstU32[pIdx] = blendPackedOpU32(
										op,
										dp,
										sp & 255,
										(sp >>> 8) & 255,
										(sp >>> 16) & 255,
										saByte * patGaScale,
									);
								}
							}
						}
						sx++;
						if (sx === patW) sx = 0;
					}
				} else if (grad && stops && first && last) {
					if (gradMultiLut && gradOpCode >= 0) {
						this._fillGradMultiLutOpSpan(
							dstU32,
							dstRow,
							xs,
							xe,
							sy,
							kind,
							gradOpCode,
							gradMultiLut,
							gradAllOpaque,
							ga,
							patGaScale,
							clipMask,
							gx0,
							gy0,
							gdx,
							gdy,
							linScale,
							gr0,
							grx1,
							gry1,
							gr1,
							gdr,
							radScale,
							startAngle,
							gcx,
							gcy,
							twoPi,
							conicScale,
						);
						continue;
					}
					for (let px = xs; px <= xe; px++) {
						const pIdx = dstRow + px;
						if (clipMask && clipMask[pIdx] === 0) continue;
						const cx = px + 0.5;
						let t: number;
						if (kind === 'linear') {
							t = invLenSq > 0 ? ((cx - gx0) * gdx + linRow) * invLenSq : 0;
						} else if (kind === 'radial') {
							const dxR = cx - grx1;
							const dist = Math.sqrt(dxR * dxR + radDySq);
							t = invDr !== 0 ? (dist - gr0) * invDr : dist <= gr1 ? 0 : 1;
						} else {
							let raw = fastAtan2(conicDy, cx - gcx) - startAngle;
							while (raw < 0) raw += twoPi;
							while (raw >= twoPi) raw -= twoPi;
							t = raw * invTwoPi;
						}
						if (t <= 0) t = 0;
						else if (t >= 1) t = 1;
						if (gradMultiLut) {
							const ti = t * 255;
							const sp =
								gradMultiLut[ti <= 0 ? 0 : ti >= 255 ? 255 : (ti + 0.5) | 0];
							dstU32[pIdx] = blendPackedOpU32(
								op,
								dstU32[pIdx],
								sp & 255,
								(sp >>> 8) & 255,
								(sp >>> 16) & 255,
								gradAllOpaque ? ga : (sp >>> 24) * patGaScale,
							);
							continue;
						}
						let sr = last.color.r;
						let sg = last.color.g;
						let sb = last.color.b;
						let sa = last.color.a * ga;
						if (t <= first.offset) {
							sr = first.color.r;
							sg = first.color.g;
							sb = first.color.b;
							sa = first.color.a * ga;
						} else if (t < last.offset) {
							for (let st = 0; st < stopCount - 1; st++) {
								const a = stops[st];
								const b = stops[st + 1];
								if (t >= a.offset && t <= b.offset) {
									const span = b.offset - a.offset;
									const f = span > 0 ? (t - a.offset) / span : 0;
									sr = Math.round(a.color.r + (b.color.r - a.color.r) * f);
									sg = Math.round(a.color.g + (b.color.g - a.color.g) * f);
									sb = Math.round(a.color.b + (b.color.b - a.color.b) * f);
									sa = (a.color.a + (b.color.a - a.color.a) * f) * ga;
									break;
								}
							}
						}
						dstU32[pIdx] = blendPackedOpU32(op, dstU32[pIdx], sr, sg, sb, sa);
					}
				}
			}
		}
		return true;
	}

	private _fillGradMultiLutOpSpan(
		dstU32: Uint32Array,
		rowBase: number,
		xs: number,
		xe: number,
		sy: number,
		kind: string,
		opCode: number,
		lut: Uint32Array,
		allOpaque: boolean,
		ga: number,
		gaScale: number,
		clipMask: Uint8Array | null,
		gx0: number,
		gy0: number,
		gdx: number,
		gdy: number,
		linScale: number,
		gr0: number,
		grx1: number,
		gry1: number,
		gr1: number,
		gdr: number,
		radScale: number,
		startAngle: number,
		gcx: number,
		gcy: number,
		twoPi: number,
		conicScale: number,
	): void {
		const inv255 = 1 / 255;
		const fullGa = ga === 1;
		const linRow = (sy - gy0) * gdy;
		if (!clipMask && kind === 'linear' && allOpaque && fullGa && linScale > 0) {
			const dt = gdx * linScale;
			let ti = ((xs + 0.5 - gx0) * gdx + linRow) * linScale;
			if (opCode === 0) {
				let px = xs;
				for (; px <= xe; px++, ti += dt) {
					const pIdx = rowBase + px;
					const dp = dstU32[pIdx];
					if (dp >>> 24 !== 255) break;
					const sp = lut[ti <= 0 ? 0 : ti >= 255 ? 255 : (ti + 0.5) | 0];
					const r = ((sp & 255) * (dp & 255) * inv255 + 0.5) | 0;
					const g =
						(((sp >>> 8) & 255) * ((dp >>> 8) & 255) * inv255 + 0.5) | 0;
					const b =
						(((sp >>> 16) & 255) * ((dp >>> 16) & 255) * inv255 + 0.5) | 0;
					dstU32[pIdx] = (0xff000000 | (b << 16) | (g << 8) | r) >>> 0;
				}
				if (px > xe) return;
				xs = px;
			} else if (opCode === 1) {
				let px = xs;
				for (; px <= xe; px++, ti += dt) {
					const pIdx = rowBase + px;
					const dp = dstU32[pIdx];
					if (dp >>> 24 !== 255) break;
					const sp = lut[ti <= 0 ? 0 : ti >= 255 ? 255 : (ti + 0.5) | 0];
					const r =
						(255 - (255 - (sp & 255)) * (255 - (dp & 255)) * inv255 + 0.5) | 0;
					const g =
						(255 -
							(255 - ((sp >>> 8) & 255)) * (255 - ((dp >>> 8) & 255)) * inv255 +
							0.5) |
						0;
					const b =
						(255 -
							(255 - ((sp >>> 16) & 255)) *
								(255 - ((dp >>> 16) & 255)) *
								inv255 +
							0.5) |
						0;
					dstU32[pIdx] = (0xff000000 | (b << 16) | (g << 8) | r) >>> 0;
				}
				if (px > xe) return;
				xs = px;
			} else if (opCode === 2) {
				let px = xs;
				for (; px <= xe; px++, ti += dt) {
					const pIdx = rowBase + px;
					const dp = dstU32[pIdx];
					if (dp >>> 24 !== 255) break;
					const sp = lut[ti <= 0 ? 0 : ti >= 255 ? 255 : (ti + 0.5) | 0];
					const sr = sp & 255;
					const sg = (sp >>> 8) & 255;
					const sb = (sp >>> 16) & 255;
					const dr = dp & 255;
					const dg = (dp >>> 8) & 255;
					const db = (dp >>> 16) & 255;
					const r =
						((dr < 128
							? 2 * dr * sr * inv255
							: 255 - 2 * (255 - dr) * (255 - sr) * inv255) +
							0.5) |
						0;
					const g =
						((dg < 128
							? 2 * dg * sg * inv255
							: 255 - 2 * (255 - dg) * (255 - sg) * inv255) +
							0.5) |
						0;
					const b =
						((db < 128
							? 2 * db * sb * inv255
							: 255 - 2 * (255 - db) * (255 - sb) * inv255) +
							0.5) |
						0;
					dstU32[pIdx] = (0xff000000 | (b << 16) | (g << 8) | r) >>> 0;
				}
				if (px > xe) return;
				xs = px;
			} else {
				let px = xs;
				for (; px <= xe; px++, ti += dt) {
					const pIdx = rowBase + px;
					const dp = dstU32[pIdx];
					if (dp >>> 24 !== 255) break;
					const sp = lut[ti <= 0 ? 0 : ti >= 255 ? 255 : (ti + 0.5) | 0];
					const sr = sp & 255;
					const sg = (sp >>> 8) & 255;
					const sb = (sp >>> 16) & 255;
					const dr = dp & 255;
					const dg = (dp >>> 8) & 255;
					const db = (dp >>> 16) & 255;
					let r: number;
					let g: number;
					let b: number;
					if (opCode === 3) {
						r = sr < dr ? sr : dr;
						g = sg < dg ? sg : dg;
						b = sb < db ? sb : db;
					} else if (opCode === 4) {
						r = sr > dr ? sr : dr;
						g = sg > dg ? sg : dg;
						b = sb > db ? sb : db;
					} else if (opCode === 5) {
						r = sr > dr ? sr - dr : dr - sr;
						g = sg > dg ? sg - dg : dg - sg;
						b = sb > db ? sb - db : db - sb;
					} else {
						r = (sr + dr - 2 * sr * dr * inv255 + 0.5) | 0;
						g = (sg + dg - 2 * sg * dg * inv255 + 0.5) | 0;
						b = (sb + db - 2 * sb * db * inv255 + 0.5) | 0;
					}
					dstU32[pIdx] = (0xff000000 | (b << 16) | (g << 8) | r) >>> 0;
				}
				if (px > xe) return;
				xs = px;
			}
		}
		const dyR = sy - gry1;
		const dyRSq = dyR * dyR;
		if (!clipMask && kind === 'radial' && allOpaque && fullGa && gdr !== 0) {
			if (opCode === 0) {
				let px = xs;
				for (; px <= xe; px++) {
					const pIdx = rowBase + px;
					const dp = dstU32[pIdx];
					if (dp >>> 24 !== 255) break;
					const dxR = px + 0.5 - grx1;
					const ti = (Math.sqrt(dxR * dxR + dyRSq) - gr0) * radScale;
					const sp = lut[ti <= 0 ? 0 : ti >= 255 ? 255 : (ti + 0.5) | 0];
					const r = ((sp & 255) * (dp & 255) * inv255 + 0.5) | 0;
					const g =
						(((sp >>> 8) & 255) * ((dp >>> 8) & 255) * inv255 + 0.5) | 0;
					const b =
						(((sp >>> 16) & 255) * ((dp >>> 16) & 255) * inv255 + 0.5) | 0;
					dstU32[pIdx] = (0xff000000 | (b << 16) | (g << 8) | r) >>> 0;
				}
				if (px > xe) return;
				xs = px;
			} else if (opCode === 1) {
				let px = xs;
				for (; px <= xe; px++) {
					const pIdx = rowBase + px;
					const dp = dstU32[pIdx];
					if (dp >>> 24 !== 255) break;
					const dxR = px + 0.5 - grx1;
					const ti = (Math.sqrt(dxR * dxR + dyRSq) - gr0) * radScale;
					const sp = lut[ti <= 0 ? 0 : ti >= 255 ? 255 : (ti + 0.5) | 0];
					const r =
						(255 - (255 - (sp & 255)) * (255 - (dp & 255)) * inv255 + 0.5) | 0;
					const g =
						(255 -
							(255 - ((sp >>> 8) & 255)) * (255 - ((dp >>> 8) & 255)) * inv255 +
							0.5) |
						0;
					const b =
						(255 -
							(255 - ((sp >>> 16) & 255)) *
								(255 - ((dp >>> 16) & 255)) *
								inv255 +
							0.5) |
						0;
					dstU32[pIdx] = (0xff000000 | (b << 16) | (g << 8) | r) >>> 0;
				}
				if (px > xe) return;
				xs = px;
			} else if (opCode === 2) {
				let px = xs;
				for (; px <= xe; px++) {
					const pIdx = rowBase + px;
					const dp = dstU32[pIdx];
					if (dp >>> 24 !== 255) break;
					const dxR = px + 0.5 - grx1;
					const ti = (Math.sqrt(dxR * dxR + dyRSq) - gr0) * radScale;
					const sp = lut[ti <= 0 ? 0 : ti >= 255 ? 255 : (ti + 0.5) | 0];
					const sr = sp & 255;
					const sg = (sp >>> 8) & 255;
					const sb = (sp >>> 16) & 255;
					const dr = dp & 255;
					const dg = (dp >>> 8) & 255;
					const db = (dp >>> 16) & 255;
					const r =
						((dr < 128
							? 2 * dr * sr * inv255
							: 255 - 2 * (255 - dr) * (255 - sr) * inv255) +
							0.5) |
						0;
					const g =
						((dg < 128
							? 2 * dg * sg * inv255
							: 255 - 2 * (255 - dg) * (255 - sg) * inv255) +
							0.5) |
						0;
					const b =
						((db < 128
							? 2 * db * sb * inv255
							: 255 - 2 * (255 - db) * (255 - sb) * inv255) +
							0.5) |
						0;
					dstU32[pIdx] = (0xff000000 | (b << 16) | (g << 8) | r) >>> 0;
				}
				if (px > xe) return;
				xs = px;
			} else {
				let px = xs;
				for (; px <= xe; px++) {
					const pIdx = rowBase + px;
					const dp = dstU32[pIdx];
					if (dp >>> 24 !== 255) break;
					const dxR = px + 0.5 - grx1;
					const ti = (Math.sqrt(dxR * dxR + dyRSq) - gr0) * radScale;
					const sp = lut[ti <= 0 ? 0 : ti >= 255 ? 255 : (ti + 0.5) | 0];
					const sr = sp & 255;
					const sg = (sp >>> 8) & 255;
					const sb = (sp >>> 16) & 255;
					const dr = dp & 255;
					const dg = (dp >>> 8) & 255;
					const db = (dp >>> 16) & 255;
					let r: number;
					let g: number;
					let b: number;
					if (opCode === 3) {
						r = sr < dr ? sr : dr;
						g = sg < dg ? sg : dg;
						b = sb < db ? sb : db;
					} else if (opCode === 4) {
						r = sr > dr ? sr : dr;
						g = sg > dg ? sg : dg;
						b = sb > db ? sb : db;
					} else if (opCode === 5) {
						r = sr > dr ? sr - dr : dr - sr;
						g = sg > dg ? sg - dg : dg - sg;
						b = sb > db ? sb - db : db - sb;
					} else {
						r = (sr + dr - 2 * sr * dr * inv255 + 0.5) | 0;
						g = (sg + dg - 2 * sg * dg * inv255 + 0.5) | 0;
						b = (sb + db - 2 * sb * db * inv255 + 0.5) | 0;
					}
					dstU32[pIdx] = (0xff000000 | (b << 16) | (g << 8) | r) >>> 0;
				}
				if (px > xe) return;
				xs = px;
			}
		}
		const dyC = sy - gcy;
		for (let px = xs; px <= xe; px++) {
			const pIdx = rowBase + px;
			if (clipMask && clipMask[pIdx] === 0) continue;
			const cx = px + 0.5;
			let ti: number;
			if (kind === 'linear') {
				ti = linScale > 0 ? ((cx - gx0) * gdx + linRow) * linScale : 0;
			} else if (kind === 'radial') {
				const dxR = cx - grx1;
				const dist = Math.sqrt(dxR * dxR + dyRSq);
				ti = gdr !== 0 ? (dist - gr0) * radScale : dist <= gr1 ? 0 : 255;
			} else {
				let raw = fastAtan2(dyC, cx - gcx) - startAngle;
				while (raw < 0) raw += twoPi;
				while (raw >= twoPi) raw -= twoPi;
				ti = raw * conicScale;
			}
			const sp = lut[ti <= 0 ? 0 : ti >= 255 ? 255 : (ti + 0.5) | 0];
			const saByte = allOpaque ? 255 : sp >>> 24;
			const srcA = allOpaque ? ga : saByte * gaScale;
			if (srcA <= 0) continue;
			const dp = dstU32[pIdx];
			const da = dp >>> 24;
			const sr = sp & 255;
			const sg = (sp >>> 8) & 255;
			const sb = (sp >>> 16) & 255;
			if (allOpaque && fullGa && da === 255) {
				const dr = dp & 255;
				const dg = (dp >>> 8) & 255;
				const db = (dp >>> 16) & 255;
				let r: number;
				let g: number;
				let b: number;
				if (opCode === 0) {
					r = (sr * dr * inv255 + 0.5) | 0;
					g = (sg * dg * inv255 + 0.5) | 0;
					b = (sb * db * inv255 + 0.5) | 0;
				} else if (opCode === 1) {
					r = (255 - (255 - sr) * (255 - dr) * inv255 + 0.5) | 0;
					g = (255 - (255 - sg) * (255 - dg) * inv255 + 0.5) | 0;
					b = (255 - (255 - sb) * (255 - db) * inv255 + 0.5) | 0;
				} else if (opCode === 2) {
					r =
						((dr < 128
							? 2 * dr * sr * inv255
							: 255 - 2 * (255 - dr) * (255 - sr) * inv255) +
							0.5) |
						0;
					g =
						((dg < 128
							? 2 * dg * sg * inv255
							: 255 - 2 * (255 - dg) * (255 - sg) * inv255) +
							0.5) |
						0;
					b =
						((db < 128
							? 2 * db * sb * inv255
							: 255 - 2 * (255 - db) * (255 - sb) * inv255) +
							0.5) |
						0;
				} else if (opCode === 3) {
					r = sr < dr ? sr : dr;
					g = sg < dg ? sg : dg;
					b = sb < db ? sb : db;
				} else if (opCode === 4) {
					r = sr > dr ? sr : dr;
					g = sg > dg ? sg : dg;
					b = sb > db ? sb : db;
				} else if (opCode === 5) {
					r = sr > dr ? sr - dr : dr - sr;
					g = sg > dg ? sg - dg : dg - sg;
					b = sb > db ? sb - db : db - sb;
				} else {
					r = (sr + dr - 2 * sr * dr * inv255 + 0.5) | 0;
					g = (sg + dg - 2 * sg * dg * inv255 + 0.5) | 0;
					b = (sb + db - 2 * sb * db * inv255 + 0.5) | 0;
				}
				dstU32[pIdx] = (0xff000000 | (b << 16) | (g << 8) | r) >>> 0;
			} else if (da === 0) {
				dstU32[pIdx] =
					((clampByte(srcA * 255) << 24) | (sp & 0x00ffffff)) >>> 0;
			} else {
				const dstA = da * inv255;
				const outA = srcA + dstA - srcA * dstA;
				const invOutA = 1 / outA;
				const kSrc = srcA * (1 - dstA);
				const kDst = dstA * (1 - srcA);
				const kBoth = srcA * dstA;
				const dr = dp & 255;
				const dg = (dp >>> 8) & 255;
				const db = (dp >>> 16) & 255;
				let br: number;
				let bg: number;
				let bb: number;
				if (opCode === 0) {
					br = sr * dr * inv255;
					bg = sg * dg * inv255;
					bb = sb * db * inv255;
				} else if (opCode === 1) {
					br = 255 - (255 - sr) * (255 - dr) * inv255;
					bg = 255 - (255 - sg) * (255 - dg) * inv255;
					bb = 255 - (255 - sb) * (255 - db) * inv255;
				} else if (opCode === 2) {
					br =
						dr < 128
							? 2 * dr * sr * inv255
							: 255 - 2 * (255 - dr) * (255 - sr) * inv255;
					bg =
						dg < 128
							? 2 * dg * sg * inv255
							: 255 - 2 * (255 - dg) * (255 - sg) * inv255;
					bb =
						db < 128
							? 2 * db * sb * inv255
							: 255 - 2 * (255 - db) * (255 - sb) * inv255;
				} else if (opCode === 3) {
					br = sr < dr ? sr : dr;
					bg = sg < dg ? sg : dg;
					bb = sb < db ? sb : db;
				} else if (opCode === 4) {
					br = sr > dr ? sr : dr;
					bg = sg > dg ? sg : dg;
					bb = sb > db ? sb : db;
				} else if (opCode === 5) {
					br = sr > dr ? sr - dr : dr - sr;
					bg = sg > dg ? sg - dg : dg - sg;
					bb = sb > db ? sb - db : db - sb;
				} else {
					br = sr + dr - 2 * sr * dr * inv255;
					bg = sg + dg - 2 * sg * dg * inv255;
					bb = sb + db - 2 * sb * db * inv255;
				}
				const r = clampByte((kSrc * sr + kDst * dr + kBoth * br) * invOutA);
				const g = clampByte((kSrc * sg + kDst * dg + kBoth * bg) * invOutA);
				const b = clampByte((kSrc * sb + kDst * db + kBoth * bb) * invOutA);
				dstU32[pIdx] =
					((clampByte(outA * 255) << 24) | (b << 16) | (g << 8) | r) >>> 0;
			}
		}
	}

	private _fillGradMultiStopLutSpan(
		dstU32: Uint32Array,
		rowBase: number,
		xStart: number,
		xEnd: number,
		py: number,
		kind: string,
		lut: Uint32Array,
		gx0: number,
		gy0: number,
		gdx: number,
		gdy: number,
		gLenSq: number,
		linScale: number,
		gr0: number,
		grx1: number,
		gry1: number,
		gr1: number,
		gdr: number,
		radScale: number,
		gStartAngle: number,
		gcx: number,
		gcy: number,
		gTwoPi: number,
		conicScale: number,
		firstPacked: number,
	): void {
		if (kind === 'linear') {
			if (gLenSq <= 0) {
				dstU32.fill(firstPacked, rowBase + xStart, rowBase + xEnd + 1);
				return;
			}
			const dt = gdx * linScale;
			let ti = ((xStart + 0.5 - gx0) * gdx + (py - gy0) * gdy) * linScale;
			for (let x = xStart; x <= xEnd; x++) {
				const idx = ti <= 0 ? 0 : ti >= 255 ? 255 : (ti + 0.5) | 0;
				dstU32[rowBase + x] = lut[idx];
				ti += dt;
			}
			return;
		}
		if (kind === 'radial') {
			const dyR = py - gry1;
			const dyRSq = dyR * dyR;
			for (let x = xStart; x <= xEnd; x++) {
				const dxR = x + 0.5 - grx1;
				const dist = Math.sqrt(dxR * dxR + dyRSq);
				let idx: number;
				if (gdr !== 0) {
					const ti = (dist - gr0) * radScale;
					idx = ti <= 0 ? 0 : ti >= 255 ? 255 : (ti + 0.5) | 0;
				} else {
					idx = dist <= gr1 ? 0 : 255;
				}
				dstU32[rowBase + x] = lut[idx];
			}
			return;
		}
		const dyC = py - gcy;
		for (let x = xStart; x <= xEnd; x++) {
			let rawAngle = fastAtan2(dyC, x + 0.5 - gcx) - gStartAngle;
			while (rawAngle < 0) rawAngle += gTwoPi;
			while (rawAngle >= gTwoPi) rawAngle -= gTwoPi;
			const ti = rawAngle * conicScale;
			const idx = ti <= 0 ? 0 : ti >= 255 ? 255 : (ti + 0.5) | 0;
			dstU32[rowBase + x] = lut[idx];
		}
	}

	private _fillGrad2StopOpaqueSpan(
		dstU32: Uint32Array,
		rowBase: number,
		xStart: number,
		xEnd: number,
		py: number,
		kind: string,
		gx0: number,
		gy0: number,
		gdx: number,
		gdy: number,
		gLenSq: number,
		gr0: number,
		grx1: number,
		gry1: number,
		gr1: number,
		gdr: number,
		gInvDr: number,
		gStartAngle: number,
		gcx: number,
		gcy: number,
		gTwoPi: number,
		gInvTwoPi: number,
		o0: number,
		o1: number,
		r0: number,
		g0: number,
		b0: number,
		dr: number,
		dg: number,
		db: number,
		firstPacked: number,
		lastPacked: number,
	): void {
		const span = o1 - o0;
		if (kind === 'linear') {
			let num = (xStart + 0.5 - gx0) * gdx + (py - gy0) * gdy;
			for (let x = xStart; x <= xEnd; x++) {
				const t = gLenSq > 0 ? num / gLenSq : 0;
				if (t <= o0) {
					dstU32[rowBase + x] = firstPacked;
				} else if (t >= o1) {
					dstU32[rowBase + x] = lastPacked;
				} else {
					const f = span > 0 ? (t - o0) / span : 0;
					const r = (r0 + dr * f + 0.5) | 0;
					const g = (g0 + dg * f + 0.5) | 0;
					const bl = (b0 + db * f + 0.5) | 0;
					dstU32[rowBase + x] =
						(0xff000000 | ((bl & 255) << 16) | ((g & 255) << 8) | (r & 255)) >>>
						0;
				}
				num += gdx;
			}
			return;
		}
		if (kind === 'radial') {
			const dyR = py - gry1;
			const dyRSq = dyR * dyR;
			for (let x = xStart; x <= xEnd; x++) {
				const dxR = x + 0.5 - grx1;
				const dist = Math.sqrt(dxR * dxR + dyRSq);
				const t = gdr !== 0 ? (dist - gr0) * gInvDr : dist <= gr1 ? 0 : 1;
				if (t <= o0) {
					dstU32[rowBase + x] = firstPacked;
				} else if (t >= o1) {
					dstU32[rowBase + x] = lastPacked;
				} else {
					const f = span > 0 ? (t - o0) / span : 0;
					const r = (r0 + dr * f + 0.5) | 0;
					const g = (g0 + dg * f + 0.5) | 0;
					const bl = (b0 + db * f + 0.5) | 0;
					dstU32[rowBase + x] =
						(0xff000000 | ((bl & 255) << 16) | ((g & 255) << 8) | (r & 255)) >>>
						0;
				}
			}
			return;
		}
		const dyC = py - gcy;
		for (let x = xStart; x <= xEnd; x++) {
			let rawAngle = fastAtan2(dyC, x + 0.5 - gcx) - gStartAngle;
			while (rawAngle < 0) rawAngle += gTwoPi;
			while (rawAngle >= gTwoPi) rawAngle -= gTwoPi;
			const t = rawAngle * gInvTwoPi;
			if (t <= o0) {
				dstU32[rowBase + x] = firstPacked;
			} else if (t >= o1) {
				dstU32[rowBase + x] = lastPacked;
			} else {
				const f = span > 0 ? (t - o0) / span : 0;
				const r = (r0 + dr * f + 0.5) | 0;
				const g = (g0 + dg * f + 0.5) | 0;
				const bl = (b0 + db * f + 0.5) | 0;
				dstU32[rowBase + x] =
					(0xff000000 | ((bl & 255) << 16) | ((g & 255) << 8) | (r & 255)) >>>
					0;
			}
		}
	}

	private _rasterizeFillSubpaths(
		subpaths: Subpath[],
		rule: VirtualCanvasFillRule,
		plot: (idx: number, px: number, py: number) => void,
		ignoreClip = false,
		transform: Float64Array | null = null,
		linearGrad: VirtualCanvasGradient | null = null,
		repeatPat: VirtualCanvasPattern | null = null,
		gradAlpha = 1,
	): void {
		const w = this.canvas.width;
		const h = this.canvas.height;
		if (w <= 0 || h <= 0) return;

		const edgeX0: number[] = [];
		const edgeY0: number[] = [];
		const edgeY1: number[] = [];
		const edgeSlope: number[] = [];
		const edgeDir: number[] = [];
		let minY = h;
		let maxY = -1;

		const ma = transform ? transform[0] : 1;
		const mb = transform ? transform[1] : 0;
		const mc = transform ? transform[2] : 0;
		const md = transform ? transform[3] : 1;
		const me = transform ? transform[4] : 0;
		const mf = transform ? transform[5] : 0;

		for (let s = 0; s < subpaths.length; s++) {
			const pts = subpaths[s].points;
			const len = pts.length;
			if (len < 2) continue;
			for (let i = 0; i < len; i++) {
				const a = pts[i];
				const b = pts[(i + 1) % len];
				const ax = transform ? a.x * ma + a.y * mc + me : a.x;
				const ay = transform ? a.x * mb + a.y * md + mf : a.y;
				const bx = transform ? b.x * ma + b.y * mc + me : b.x;
				const by = transform ? b.x * mb + b.y * md + mf : b.y;
				if (ay === by) continue;
				const dir = by > ay ? 1 : -1;
				const y0 = dir === 1 ? ay : by;
				const x0 = dir === 1 ? ax : bx;
				const y1 = dir === 1 ? by : ay;
				const x1 = dir === 1 ? bx : ax;
				if (y1 <= 0 || y0 >= h) continue;
				edgeX0.push(x0);
				edgeY0.push(y0);
				edgeY1.push(y1);
				edgeSlope.push((x1 - x0) / (y1 - y0));
				edgeDir.push(dir);
				if (y0 < minY) minY = y0;
				if (y1 > maxY) maxY = y1;
			}
		}

		const edgeCount = edgeX0.length;
		if (edgeCount === 0) return;
		let yStart = Math.max(0, Math.floor(minY));
		let yEnd = Math.min(h - 1, Math.ceil(maxY));
		const clipMask = ignoreClip ? null : this._state.clipMask;
		const clipRect = ignoreClip ? null : this._state.clipRect;
		if (clipRect) {
			if (clipRect[1] > yStart) yStart = clipRect[1];
			if (clipRect[3] < yEnd) yEnd = clipRect[3];
		}
		if (yStart > yEnd) return;
		const isEvenOdd = rule === 'evenodd';
		const crossX: number[] = [];
		const crossDir: number[] = [];

		let dstU32: Uint32Array | null = null;
		let gStops: Array<{ offset: number; color: RGBA }> | null = null;
		let gStopCount = 0;
		let gFirstOff = 0;
		let gLastOff = 0;
		let gFirstPacked = 0;
		let gLastPacked = 0;
		let gKind: string | null = null;
		let gx0 = 0;
		let gy0 = 0;
		let gdx = 0;
		let gdy = 0;
		let gLenSq = 0;
		let gr0 = 0;
		let grx1 = 0;
		let gry1 = 0;
		let gr1 = 0;
		let gdr = 0;
		let gInvDr = 0;
		let gStartAngle = 0;
		let gcx = 0;
		let gcy = 0;
		const gTwoPi = Math.PI * 2;
		const gInvTwoPi = 1 / gTwoPi;
		const gFullAlpha = gradAlpha === 1;
		const gInvGa = 1 - gradAlpha;
		const gGaByte = clampByte(gradAlpha * 255);
		let gTwoStopAlpha = false;
		let gO0 = 0;
		let gO1 = 0;
		let gInvSpan01 = 0;
		let gR0 = 0;
		let gG0 = 0;
		let gB0 = 0;
		let gA0 = 0;
		let gR1 = 0;
		let gG1 = 0;
		let gB1 = 0;
		let gDrS = 0;
		let gDgS = 0;
		let gDbS = 0;
		let gDaS = 0;
		let gA0Clamped = 0;
		let gA1Clamped = 0;
		let gP0 = 0;
		let gP1 = 0;
		if (linearGrad) {
			const buf = this.canvas.getPixelBuffer();
			dstU32 = new Uint32Array(
				buf.buffer,
				buf.byteOffset,
				buf.byteLength >>> 2,
			);
			gStops = linearGrad._getStops();
			gStopCount = gStops.length;
			const fs = gStops[0];
			const ls = gStops[gStopCount - 1];
			gFirstOff = fs.offset;
			gLastOff = ls.offset;
			if (gStopCount === 2) {
				gTwoStopAlpha = fs.color.a !== 1 || ls.color.a !== 1;
				gO0 = fs.offset;
				gO1 = ls.offset;
				const span01 = gO1 - gO0;
				gInvSpan01 = span01 > 0 ? 1 / span01 : 0;
				gR0 = fs.color.r;
				gG0 = fs.color.g;
				gB0 = fs.color.b;
				gA0 = fs.color.a * gradAlpha;
				gR1 = ls.color.r;
				gG1 = ls.color.g;
				gB1 = ls.color.b;
				const gA1 = ls.color.a * gradAlpha;
				gDrS = gR1 - gR0;
				gDgS = gG1 - gG0;
				gDbS = gB1 - gB0;
				gDaS = gA1 - gA0;
				gA0Clamped = clampUnit(gA0);
				gA1Clamped = clampUnit(gA1);
				gP0 =
					((clampByte(gA0Clamped * 255) << 24) |
						((gB0 & 255) << 16) |
						((gG0 & 255) << 8) |
						(gR0 & 255)) >>>
					0;
				gP1 =
					((clampByte(gA1Clamped * 255) << 24) |
						((gB1 & 255) << 16) |
						((gG1 & 255) << 8) |
						(gR1 & 255)) >>>
					0;
			}
			gFirstPacked =
				((gGaByte << 24) |
					((fs.color.b & 255) << 16) |
					((fs.color.g & 255) << 8) |
					(fs.color.r & 255)) >>>
				0;
			gLastPacked =
				((gGaByte << 24) |
					((ls.color.b & 255) << 16) |
					((ls.color.g & 255) << 8) |
					(ls.color.r & 255)) >>>
				0;
			gKind = linearGrad.kind;
			if (gKind === 'linear') {
				gx0 = linearGrad.params[0];
				gy0 = linearGrad.params[1];
				gdx = linearGrad.params[2] - gx0;
				gdy = linearGrad.params[3] - gy0;
				gLenSq = gdx * gdx + gdy * gdy;
			} else if (gKind === 'radial') {
				gr0 = linearGrad.params[2];
				grx1 = linearGrad.params[3];
				gry1 = linearGrad.params[4];
				gr1 = linearGrad.params[5];
				gdr = gr1 - gr0;
				gInvDr = gdr !== 0 ? 1 / gdr : 0;
			} else {
				gStartAngle = linearGrad.params[0];
				gcx = linearGrad.params[1];
				gcy = linearGrad.params[2];
			}
		}
		let gMultiLut: Uint32Array | null = null;
		let gLinScale = 0;
		let gRadScale = 0;
		let gConicScale = 0;
		if (
			linearGrad &&
			gStops &&
			gStopCount >= 3 &&
			!gTwoStopAlpha &&
			gFullAlpha &&
			!clipMask
		) {
			let allOpaque = true;
			for (let s = 0; s < gStopCount; s++) {
				if (gStops[s].color.a !== 1) {
					allOpaque = false;
					break;
				}
			}
			if (allOpaque) {
				gMultiLut = linearGrad._getMultiLutOpaque(gFirstPacked, gLastPacked);
				gLinScale = gLenSq > 0 ? 255 / gLenSq : 0;
				gRadScale = gdr !== 0 ? 255 / gdr : 0;
				gConicScale = 255 / gTwoPi;
			}
		}
		let patSrcU32: Uint32Array | null = null;
		let patW = 0;
		let patH = 0;
		let patRepeatX = true;
		let patRepeatY = true;
		let patAllOpaque = false;
		let patInv: [number, number, number, number, number, number] | null = null;
		if (repeatPat) {
			patInv = repeatPat._isIdentityTransform()
				? null
				: repeatPat._inverseFields();
			const buf = this.canvas.getPixelBuffer();
			dstU32 = new Uint32Array(
				buf.buffer,
				buf.byteOffset,
				buf.byteLength >>> 2,
			);
			const sBuf = repeatPat.source.getPixelBuffer();
			patSrcU32 = new Uint32Array(
				sBuf.buffer,
				sBuf.byteOffset,
				sBuf.byteLength >>> 2,
			);
			patW = repeatPat.source.width;
			patH = repeatPat.source.height;
			const rep = repeatPat.repetition;
			patRepeatX = rep === 'repeat' || rep === 'repeat-x';
			patRepeatY = rep === 'repeat' || rep === 'repeat-y';
			if (!patInv && gFullAlpha && !clipMask && patRepeatX) {
				patAllOpaque = true;
				const totalPat = patW * patH;
				for (let i = 0; i < totalPat; i++) {
					if (patSrcU32[i] >>> 24 !== 255) {
						patAllOpaque = false;
						break;
					}
				}
			}
		}

		for (let y = yStart; y <= yEnd; y++) {
			const sy = y + 0.5;
			crossX.length = 0;
			crossDir.length = 0;
			for (let e = 0; e < edgeCount; e++) {
				const ey0 = edgeY0[e];
				if (sy >= ey0 && sy < edgeY1[e]) {
					crossX.push(edgeX0[e] + (sy - ey0) * edgeSlope[e]);
					crossDir.push(edgeDir[e]);
				}
			}
			const cLen = crossX.length;
			if (cLen < 2) continue;
			for (let i = 1; i < cLen; i++) {
				const kx = crossX[i];
				const kd = crossDir[i];
				let j = i - 1;
				while (j >= 0 && crossX[j] > kx) {
					crossX[j + 1] = crossX[j];
					crossDir[j + 1] = crossDir[j];
					j--;
				}
				crossX[j + 1] = kx;
				crossDir[j + 1] = kd;
			}

			let winding = 0;
			let parity = 0;
			const rowBase = y * w;
			for (let i = 0; i < cLen - 1; i++) {
				winding += crossDir[i];
				parity ^= 1;
				const inside = isEvenOdd ? parity === 1 : winding !== 0;
				if (!inside) continue;
				let xStart = Math.max(0, Math.ceil(crossX[i] - 0.5));
				let xEnd = Math.min(w - 1, Math.floor(crossX[i + 1] - 0.5));
				if (clipRect) {
					if (clipRect[0] > xStart) xStart = clipRect[0];
					if (clipRect[2] < xEnd) xEnd = clipRect[2];
				}
				if (xStart > xEnd) continue;
				if (dstU32 && gStops && gTwoStopAlpha) {
					const py = y + 0.5;
					const baseT = (py - gy0) * gdy;
					const dyR = py - gry1;
					const dyRSq = dyR * dyR;
					const dyC = py - gcy;
					for (let x = xStart; x <= xEnd; x++) {
						const pIdx = rowBase + x;
						if (clipMask && clipMask[pIdx] === 0) continue;
						const px = x + 0.5;
						let rawT: number;
						if (gKind === 'linear') {
							rawT = gLenSq > 0 ? ((px - gx0) * gdx + baseT) / gLenSq : 0;
						} else if (gKind === 'radial') {
							const dxR = px - grx1;
							const dist = Math.sqrt(dxR * dxR + dyRSq);
							rawT = gdr !== 0 ? (dist - gr0) * gInvDr : dist <= gr1 ? 0 : 1;
						} else {
							let rawAngle = fastAtan2(dyC, px - gcx) - gStartAngle;
							while (rawAngle < 0) rawAngle += gTwoPi;
							while (rawAngle >= gTwoPi) rawAngle -= gTwoPi;
							rawT = rawAngle * gInvTwoPi;
						}
						const t = rawT <= 0 ? 0 : rawT >= 1 ? 1 : rawT;
						let r: number;
						let g: number;
						let bl: number;
						let srcA: number;
						let packed: number;
						if (t <= gO0) {
							r = gR0;
							g = gG0;
							bl = gB0;
							srcA = gA0Clamped;
							packed = gP0;
						} else if (t >= gO1) {
							r = gR1;
							g = gG1;
							bl = gB1;
							srcA = gA1Clamped;
							packed = gP1;
						} else {
							const f = (t - gO0) * gInvSpan01;
							r = (gR0 + gDrS * f + 0.5) | 0;
							g = (gG0 + gDgS * f + 0.5) | 0;
							bl = (gB0 + gDbS * f + 0.5) | 0;
							srcA = clampUnit(gA0 + gDaS * f);
							packed =
								((clampByte(srcA * 255) << 24) |
									((bl & 255) << 16) |
									((g & 255) << 8) |
									(r & 255)) >>>
								0;
						}
						if (srcA <= 0) continue;
						const dp = dstU32[pIdx];
						const da = dp >>> 24;
						if (srcA >= 1 || da === 0) {
							dstU32[pIdx] = packed;
						} else if (da === 255) {
							const invA = 1 - srcA;
							const outR = (r * srcA + (dp & 255) * invA + 0.5) | 0;
							const outG = (g * srcA + ((dp >>> 8) & 255) * invA + 0.5) | 0;
							const outB = (bl * srcA + ((dp >>> 16) & 255) * invA + 0.5) | 0;
							dstU32[pIdx] =
								(0xff000000 | (outB << 16) | (outG << 8) | outR) >>> 0;
						} else {
							const dstA = da / 255;
							const dstW = dstA * (1 - srcA);
							const outA = srcA + dstW;
							const invOutA = 1 / outA;
							const outR = clampByte((r * srcA + (dp & 255) * dstW) * invOutA);
							const outG = clampByte(
								(g * srcA + ((dp >>> 8) & 255) * dstW) * invOutA,
							);
							const outB = clampByte(
								(bl * srcA + ((dp >>> 16) & 255) * dstW) * invOutA,
							);
							dstU32[pIdx] =
								((clampByte(outA * 255) << 24) |
									(outB << 16) |
									(outG << 8) |
									outR) >>>
								0;
						}
					}
				} else if (
					dstU32 &&
					gStops &&
					gStopCount === 2 &&
					gFullAlpha &&
					!clipMask
				) {
					this._fillGrad2StopOpaqueSpan(
						dstU32,
						rowBase,
						xStart,
						xEnd,
						y + 0.5,
						gKind ?? '',
						gx0,
						gy0,
						gdx,
						gdy,
						gLenSq,
						gr0,
						grx1,
						gry1,
						gr1,
						gdr,
						gInvDr,
						gStartAngle,
						gcx,
						gcy,
						gTwoPi,
						gInvTwoPi,
						gO0,
						gO1,
						gR0,
						gG0,
						gB0,
						gDrS,
						gDgS,
						gDbS,
						gFirstPacked,
						gLastPacked,
					);
				} else if (dstU32 && gMultiLut) {
					this._fillGradMultiStopLutSpan(
						dstU32,
						rowBase,
						xStart,
						xEnd,
						y + 0.5,
						gKind ?? '',
						gMultiLut,
						gx0,
						gy0,
						gdx,
						gdy,
						gLenSq,
						gLinScale,
						gr0,
						grx1,
						gry1,
						gr1,
						gdr,
						gRadScale,
						gStartAngle,
						gcx,
						gcy,
						gTwoPi,
						gConicScale,
						gFirstPacked,
					);
				} else if (dstU32 && gStops) {
					const py = y + 0.5;
					const baseT = (py - gy0) * gdy;
					const dyR = py - gry1;
					const dyRSq = dyR * dyR;
					const dyC = py - gcy;
					for (let x = xStart; x <= xEnd; x++) {
						const pIdx = rowBase + x;
						if (clipMask && clipMask[pIdx] === 0) continue;
						const px = x + 0.5;
						let rawT: number;
						if (gKind === 'linear') {
							rawT = gLenSq > 0 ? ((px - gx0) * gdx + baseT) / gLenSq : 0;
						} else if (gKind === 'radial') {
							const dxR = px - grx1;
							const dist = Math.sqrt(dxR * dxR + dyRSq);
							rawT = gdr !== 0 ? (dist - gr0) * gInvDr : dist <= gr1 ? 0 : 1;
						} else {
							let rawAngle = fastAtan2(dyC, px - gcx) - gStartAngle;
							while (rawAngle < 0) rawAngle += gTwoPi;
							while (rawAngle >= gTwoPi) rawAngle -= gTwoPi;
							rawT = rawAngle * gInvTwoPi;
						}
						const t = rawT <= 0 ? 0 : rawT >= 1 ? 1 : rawT;
						let packed = gLastPacked;
						if (t <= gFirstOff) {
							packed = gFirstPacked;
						} else if (t < gLastOff) {
							for (let s = 0; s < gStopCount - 1; s++) {
								const a = gStops[s];
								const b = gStops[s + 1];
								if (t >= a.offset && t <= b.offset) {
									const span = b.offset - a.offset;
									const f = span > 0 ? (t - a.offset) / span : 0;
									const r = (a.color.r + (b.color.r - a.color.r) * f + 0.5) | 0;
									const g = (a.color.g + (b.color.g - a.color.g) * f + 0.5) | 0;
									const bl =
										(a.color.b + (b.color.b - a.color.b) * f + 0.5) | 0;
									packed =
										((gGaByte << 24) |
											((bl & 255) << 16) |
											((g & 255) << 8) |
											(r & 255)) >>>
										0;
									break;
								}
							}
						}
						if (gFullAlpha) {
							dstU32[pIdx] = packed;
						} else {
							const dp = dstU32[pIdx];
							const da = dp >>> 24;
							if (da === 0) {
								dstU32[pIdx] = packed;
							} else if (da === 255) {
								const r = clampByte(
									(packed & 255) * gradAlpha + (dp & 255) * gInvGa,
								);
								const g = clampByte(
									((packed >>> 8) & 255) * gradAlpha +
										((dp >>> 8) & 255) * gInvGa,
								);
								const bl = clampByte(
									((packed >>> 16) & 255) * gradAlpha +
										((dp >>> 16) & 255) * gInvGa,
								);
								dstU32[pIdx] = (0xff000000 | (bl << 16) | (g << 8) | r) >>> 0;
							} else {
								const dstW = (da / 255) * gInvGa;
								const outA = gradAlpha + dstW;
								const r = clampByte(
									((packed & 255) * gradAlpha + (dp & 255) * dstW) / outA,
								);
								const g = clampByte(
									(((packed >>> 8) & 255) * gradAlpha +
										((dp >>> 8) & 255) * dstW) /
										outA,
								);
								const bl = clampByte(
									(((packed >>> 16) & 255) * gradAlpha +
										((dp >>> 16) & 255) * dstW) /
										outA,
								);
								dstU32[pIdx] =
									((clampByte(outA * 255) << 24) |
										(bl << 16) |
										(g << 8) |
										r) >>>
									0;
							}
						}
					}
				} else if (dstU32 && patSrcU32) {
					if (patInv) {
						const [invA, invB, invC, invD, invE, invF] = patInv;
						const pow2X = (patW & (patW - 1)) === 0;
						const maskX = patW - 1;
						const pow2Y = (patH & (patH - 1)) === 0;
						const maskY = patH - 1;
						const cy = y + 0.5;
						const rowUx = invC * cy + invE;
						const rowUy = invD * cy + invF;
						const inv255 = 1 / 255;
						const gaScale = gradAlpha * inv255;
						for (let x = xStart; x <= xEnd; x++) {
							const pIdx = rowBase + x;
							if (clipMask && clipMask[pIdx] === 0) continue;
							const cx = x + 0.5;
							let sx = Math.floor(invA * cx + rowUx);
							let syP = Math.floor(invB * cx + rowUy);
							if (patRepeatX) {
								if (pow2X) sx &= maskX;
								else {
									sx %= patW;
									if (sx < 0) sx += patW;
								}
							} else if (sx < 0 || sx >= patW) continue;
							if (patRepeatY) {
								if (pow2Y) syP &= maskY;
								else {
									syP %= patH;
									if (syP < 0) syP += patH;
								}
							} else if (syP < 0 || syP >= patH) continue;
							const sp = patSrcU32[syP * patW + sx];
							const saByte = sp >>> 24;
							if (saByte === 0) continue;
							if (gFullAlpha && saByte === 255) {
								dstU32[pIdx] = sp;
							} else {
								const sr = sp & 255;
								const sg = (sp >>> 8) & 255;
								const sb = (sp >>> 16) & 255;
								const srcA = gFullAlpha ? saByte * inv255 : saByte * gaScale;
								const dp = dstU32[pIdx];
								const da = dp >>> 24;
								if (da === 0) {
									dstU32[pIdx] = gFullAlpha
										? sp
										: ((clampByte(srcA * 255) << 24) |
												(sb << 16) |
												(sg << 8) |
												sr) >>>
											0;
								} else if (da === 255) {
									const invA = 1 - srcA;
									const outR = clampByte(sr * srcA + (dp & 255) * invA);
									const outG = clampByte(sg * srcA + ((dp >>> 8) & 255) * invA);
									const outB = clampByte(
										sb * srcA + ((dp >>> 16) & 255) * invA,
									);
									dstU32[pIdx] =
										(0xff000000 | (outB << 16) | (outG << 8) | outR) >>> 0;
								} else {
									const dstA = da * inv255;
									const dstW = dstA * (1 - srcA);
									const outA = srcA + dstW;
									const invOutA = 1 / outA;
									const outR = clampByte(
										(sr * srcA + (dp & 255) * dstW) * invOutA,
									);
									const outG = clampByte(
										(sg * srcA + ((dp >>> 8) & 255) * dstW) * invOutA,
									);
									const outB = clampByte(
										(sb * srcA + ((dp >>> 16) & 255) * dstW) * invOutA,
									);
									dstU32[pIdx] =
										((clampByte(outA * 255) << 24) |
											(outB << 16) |
											(outG << 8) |
											outR) >>>
										0;
								}
							}
						}
						continue;
					}
					if (!patRepeatY && (y < 0 || y >= patH)) continue;
					const px0 = patRepeatX ? xStart : Math.max(xStart, 0);
					const px1 = patRepeatX ? xEnd : Math.min(xEnd, patW - 1);
					if (px0 > px1) continue;
					const sy = patRepeatY ? ((y % patH) + patH) % patH : y;
					const srcRow = sy * patW;
					let sx = patRepeatX ? ((px0 % patW) + patW) % patW : px0;
					if (patAllOpaque) {
						const spanW = px1 - px0 + 1;
						const dstStart = rowBase + px0;
						const head = Math.min(spanW, patW - sx);
						dstU32.set(
							patSrcU32.subarray(srcRow + sx, srcRow + sx + head),
							dstStart,
						);
						let filled = head;
						if (filled < spanW && sx > 0) {
							const tail = Math.min(sx, spanW - filled);
							dstU32.set(
								patSrcU32.subarray(srcRow, srcRow + tail),
								dstStart + filled,
							);
							filled += tail;
						}
						while (filled < spanW) {
							const copyLen = Math.min(filled, spanW - filled);
							dstU32.copyWithin(
								dstStart + filled,
								dstStart,
								dstStart + copyLen,
							);
							filled += copyLen;
						}
					} else if (gFullAlpha) {
						for (let x = px0; x <= px1; x++) {
							const pIdx = rowBase + x;
							if (clipMask && clipMask[pIdx] === 0) {
								sx++;
								if (sx === patW) sx = 0;
								continue;
							}
							const sp = patSrcU32[srcRow + sx];
							const sa = sp >>> 24;
							if (sa === 255) {
								dstU32[pIdx] = sp;
							} else if (sa !== 0) {
								const dp = dstU32[pIdx];
								const da = dp >>> 24;
								if (da === 0) {
									dstU32[pIdx] = sp;
								} else {
									const srcA = sa / 255;
									const dstA = da / 255;
									const invSrcA = 1 - srcA;
									const dstW = dstA * invSrcA;
									const outA = srcA + dstW;
									const invOutA = 1 / outA;
									const r = clampByte(
										((sp & 255) * srcA + (dp & 255) * dstW) * invOutA,
									);
									const g = clampByte(
										(((sp >>> 8) & 255) * srcA + ((dp >>> 8) & 255) * dstW) *
											invOutA,
									);
									const bl = clampByte(
										(((sp >>> 16) & 255) * srcA + ((dp >>> 16) & 255) * dstW) *
											invOutA,
									);
									dstU32[pIdx] =
										((clampByte(outA * 255) << 24) |
											(bl << 16) |
											(g << 8) |
											r) >>>
										0;
								}
							}
							sx++;
							if (sx === patW) sx = 0;
						}
					} else {
						for (let x = px0; x <= px1; x++) {
							const pIdx = rowBase + x;
							if (clipMask && clipMask[pIdx] === 0) {
								sx++;
								if (sx === patW) sx = 0;
								continue;
							}
							const sp = patSrcU32[srcRow + sx];
							const sa = sp >>> 24;
							if (sa !== 0) {
								const srcA = (sa / 255) * gradAlpha;
								const dp = dstU32[pIdx];
								const da = dp >>> 24;
								if (da === 0) {
									dstU32[pIdx] =
										((clampByte(srcA * 255) << 24) | (sp & 0x00ffffff)) >>> 0;
								} else if (da === 255) {
									const invSrcA = 1 - srcA;
									const r = clampByte((sp & 255) * srcA + (dp & 255) * invSrcA);
									const g = clampByte(
										((sp >>> 8) & 255) * srcA + ((dp >>> 8) & 255) * invSrcA,
									);
									const bl = clampByte(
										((sp >>> 16) & 255) * srcA + ((dp >>> 16) & 255) * invSrcA,
									);
									dstU32[pIdx] = (0xff000000 | (bl << 16) | (g << 8) | r) >>> 0;
								} else {
									const dstA = da / 255;
									const invSrcA = 1 - srcA;
									const dstW = dstA * invSrcA;
									const outA = srcA + dstW;
									const r = clampByte(
										((sp & 255) * srcA + (dp & 255) * dstW) / outA,
									);
									const g = clampByte(
										(((sp >>> 8) & 255) * srcA + ((dp >>> 8) & 255) * dstW) /
											outA,
									);
									const bl = clampByte(
										(((sp >>> 16) & 255) * srcA + ((dp >>> 16) & 255) * dstW) /
											outA,
									);
									dstU32[pIdx] =
										((clampByte(outA * 255) << 24) |
											(bl << 16) |
											(g << 8) |
											r) >>>
										0;
								}
							}
							sx++;
							if (sx === patW) sx = 0;
						}
					}
				} else {
					for (let x = xStart; x <= xEnd; x++) {
						const pIdx = rowBase + x;
						if (clipMask && clipMask[pIdx] === 0) continue;
						plot(pIdx * 4, x, y);
					}
				}
			}
		}
	}

	private _rasterizeStrokeSegmentPat(
		pat: VirtualCanvasPattern,
		p0: Point2D,
		p1: Point2D,
		len: number,
		ux: number,
		uy: number,
		halfW: number,
		cap: VirtualCanvasLineCap,
		w: number,
		minX: number,
		maxX: number,
		minY: number,
		maxY: number,
		alpha: number,
		strokeOp: string,
		clipMask: Uint8Array | null,
	): boolean {
		const src = pat.source;
		const sw = src.width;
		const sh = src.height;
		if (sw <= 0 || sh <= 0 || src === this.canvas) return false;
		const dstBuf = this.canvas.getPixelBuffer();
		const srcBuf = src.getPixelBuffer();
		if (
			srcBuf === dstBuf ||
			(srcBuf.byteOffset & 3) !== 0 ||
			(srcBuf.byteLength & 3) !== 0 ||
			(dstBuf.byteOffset & 3) !== 0 ||
			(dstBuf.byteLength & 3) !== 0
		) {
			return false;
		}
		const dstU32 = new Uint32Array(
			dstBuf.buffer,
			dstBuf.byteOffset,
			dstBuf.byteLength >>> 2,
		);
		const srcU32 = new Uint32Array(
			srcBuf.buffer,
			srcBuf.byteOffset,
			srcBuf.byteLength >>> 2,
		);
		const rep = pat.repetition;
		const repeatX = rep === 'repeat' || rep === 'repeat-x';
		const repeatY = rep === 'repeat' || rep === 'repeat-y';
		const isIdentityPat = pat._isIdentityTransform();
		const patInv = isIdentityPat ? null : pat._inverseFields();
		if (!isIdentityPat && !patInv) return false;
		const xEnd = repeatX || patInv ? maxX : Math.min(maxX, sw - 1);
		const yEnd = repeatY || patInv ? maxY : Math.min(maxY, sh - 1);
		if (minX > xEnd || minY > yEnd) return true;
		const isSourceOver = strokeOp === 'source-over';
		const isMultiply = strokeOp === 'multiply';
		const isScreen = strokeOp === 'screen';
		const isOverlay = strokeOp === 'overlay';
		const dldeOp =
			strokeOp === 'darken'
				? 0
				: strokeOp === 'lighten'
					? 1
					: strokeOp === 'difference'
						? 2
						: strokeOp === 'exclusion'
							? 3
							: -1;
		const skipTransparentSrc =
			strokeOp !== 'copy' &&
			strokeOp !== 'source-in' &&
			strokeOp !== 'source-out' &&
			strokeOp !== 'destination-in' &&
			strokeOp !== 'destination-atop';
		const inv255 = 1 / 255;
		const gaScale = alpha * inv255;
		const isRound = cap === 'round';
		const isSquare = cap === 'square';
		const alongMin = isSquare ? -halfW : 0;
		const alongMax = isSquare ? len + halfW : len;
		const halfWSq = halfW * halfW;
		const segDx = p1.x - p0.x;
		const segDy = p1.y - p0.y;
		const segLenSq = segDx * segDx + segDy * segDy;
		const invSegLenSq = segLenSq > 0 ? 1 / segLenSq : 0;
		const pow2X = (sw & (sw - 1)) === 0;
		const maskX = sw - 1;
		const pow2Y = (sh & (sh - 1)) === 0;
		const maskY = sh - 1;
		const invUx = ux !== 0 ? 1 / ux : 0;
		const invUy = uy !== 0 ? 1 / uy : 0;
		const p0x = p0.x;
		const p0y = p0.y;

		for (let py = minY; py <= yEnd; py++) {
			const cy = py + 0.5;
			const ry = cy - p0y;
			const dstRow = py * w;
			const sy = repeatY ? ((py % sh) + sh) % sh : py;
			const srcRow = sy * sw;
			const rowUx = patInv ? patInv[2] * cy + patInv[4] : 0;
			const rowUy = patInv ? patInv[3] * cy + patInv[5] : 0;
			let pxStart = minX;
			let pxEnd = xEnd;
			if (!isRound) {
				if (
					!computeStrokeRectRowSpan(
						p0x,
						ry * uy,
						ry * ux,
						ux,
						uy,
						invUx,
						invUy,
						alongMin,
						alongMax,
						halfW,
						minX,
						xEnd,
					)
				) {
					continue;
				}
				pxStart = _strokeSpanLo;
				pxEnd = _strokeSpanHi;
			}
			let sx = repeatX ? ((pxStart % sw) + sw) % sw : pxStart;
			for (let px = pxStart; px <= pxEnd; px++) {
				const pIdx = dstRow + px;
				if (!clipMask || clipMask[pIdx] !== 0) {
					const cx = px + 0.5;
					let hit = true;
					if (isRound) {
						const rx = cx - p0x;
						let tSeg = (rx * segDx + ry * segDy) * invSegLenSq;
						if (tSeg < 0) tSeg = 0;
						else if (tSeg > 1) tSeg = 1;
						const ddx = rx - tSeg * segDx;
						const ddy = ry - tSeg * segDy;
						hit = ddx * ddx + ddy * ddy <= halfWSq;
					}
					if (hit) {
						let sp = 0;
						if (patInv) {
							let psx = Math.floor(patInv[0] * cx + rowUx);
							let psy = Math.floor(patInv[1] * cx + rowUy);
							let inBounds = true;
							if (repeatX) {
								if (pow2X) psx &= maskX;
								else {
									psx %= sw;
									if (psx < 0) psx += sw;
								}
							} else if (psx < 0 || psx >= sw) inBounds = false;
							if (inBounds) {
								if (repeatY) {
									if (pow2Y) psy &= maskY;
									else {
										psy %= sh;
										if (psy < 0) psy += sh;
									}
								} else if (psy < 0 || psy >= sh) inBounds = false;
							}
							if (inBounds) sp = srcU32[psy * sw + psx];
						} else {
							sp = srcU32[srcRow + sx];
						}
						const saByte = sp >>> 24;
						if (isSourceOver) {
							if (saByte !== 0) {
								const dp = dstU32[pIdx];
								const daByte = dp >>> 24;
								if (saByte === 255 && alpha === 1) {
									dstU32[pIdx] = sp;
								} else if (daByte === 0) {
									dstU32[pIdx] =
										((clampByte(saByte * alpha) << 24) | (sp & 0x00ffffff)) >>>
										0;
								} else if (daByte === 255) {
									const srcA = saByte * gaScale;
									const invSrcA = 1 - srcA;
									const r = clampByte((sp & 255) * srcA + (dp & 255) * invSrcA);
									const g = clampByte(
										((sp >>> 8) & 255) * srcA + ((dp >>> 8) & 255) * invSrcA,
									);
									const b = clampByte(
										((sp >>> 16) & 255) * srcA + ((dp >>> 16) & 255) * invSrcA,
									);
									dstU32[pIdx] = (0xff000000 | (b << 16) | (g << 8) | r) >>> 0;
								} else {
									const srcA = saByte * gaScale;
									const dstA = daByte * inv255;
									const dstW = dstA * (1 - srcA);
									const outA = srcA + dstW;
									const invOutA = 1 / outA;
									const r = clampByte(
										((sp & 255) * srcA + (dp & 255) * dstW) * invOutA,
									);
									const g = clampByte(
										(((sp >>> 8) & 255) * srcA + ((dp >>> 8) & 255) * dstW) *
											invOutA,
									);
									const b = clampByte(
										(((sp >>> 16) & 255) * srcA + ((dp >>> 16) & 255) * dstW) *
											invOutA,
									);
									dstU32[pIdx] =
										((clampByte(outA * 255) << 24) |
											(b << 16) |
											(g << 8) |
											r) >>>
										0;
								}
							}
						} else if (isMultiply) {
							if (saByte !== 0) {
								const dp = dstU32[pIdx];
								const daByte = dp >>> 24;
								const sr = sp & 255;
								const sg = (sp >>> 8) & 255;
								const sb = (sp >>> 16) & 255;
								if (saByte === 255 && alpha === 1 && daByte === 255) {
									const r = (sr * (dp & 255) * inv255 + 0.5) | 0;
									const g = (sg * ((dp >>> 8) & 255) * inv255 + 0.5) | 0;
									const b = (sb * ((dp >>> 16) & 255) * inv255 + 0.5) | 0;
									dstU32[pIdx] = (0xff000000 | (b << 16) | (g << 8) | r) >>> 0;
								} else if (daByte === 0) {
									dstU32[pIdx] =
										((clampByte(saByte * alpha) << 24) | (sp & 0x00ffffff)) >>>
										0;
								} else {
									const srcA = saByte * gaScale;
									const dstA = daByte * inv255;
									const outA = srcA + dstA - srcA * dstA;
									const invOutA = 1 / outA;
									const kSrc = srcA * (1 - dstA);
									const kDst = dstA * (1 - srcA);
									const kBoth = srcA * dstA;
									const dr = dp & 255;
									const dg = (dp >>> 8) & 255;
									const db = (dp >>> 16) & 255;
									const r = clampByte(
										(kSrc * sr + kDst * dr + kBoth * (sr * dr * inv255)) *
											invOutA,
									);
									const g = clampByte(
										(kSrc * sg + kDst * dg + kBoth * (sg * dg * inv255)) *
											invOutA,
									);
									const b = clampByte(
										(kSrc * sb + kDst * db + kBoth * (sb * db * inv255)) *
											invOutA,
									);
									dstU32[pIdx] =
										((clampByte(outA * 255) << 24) |
											(b << 16) |
											(g << 8) |
											r) >>>
										0;
								}
							}
						} else if (isScreen) {
							if (saByte !== 0) {
								const dp = dstU32[pIdx];
								const sr = sp & 255;
								const sg = (sp >>> 8) & 255;
								const sb = (sp >>> 16) & 255;
								if (saByte === 255 && alpha === 1 && dp >>> 24 === 255) {
									const r =
										(255 - (255 - sr) * (255 - (dp & 255)) * inv255 + 0.5) | 0;
									const g =
										(255 -
											(255 - sg) * (255 - ((dp >>> 8) & 255)) * inv255 +
											0.5) |
										0;
									const b =
										(255 -
											(255 - sb) * (255 - ((dp >>> 16) & 255)) * inv255 +
											0.5) |
										0;
									dstU32[pIdx] = (0xff000000 | (b << 16) | (g << 8) | r) >>> 0;
								} else {
									dstU32[pIdx] = blendPackedOpU32(
										strokeOp,
										dp,
										sr,
										sg,
										sb,
										saByte * gaScale,
									);
								}
							}
						} else if (isOverlay) {
							if (saByte !== 0) {
								const dp = dstU32[pIdx];
								const sr = sp & 255;
								const sg = (sp >>> 8) & 255;
								const sb = (sp >>> 16) & 255;
								if (saByte === 255 && alpha === 1 && dp >>> 24 === 255) {
									const dr = dp & 255;
									const dg = (dp >>> 8) & 255;
									const db = (dp >>> 16) & 255;
									const r =
										((dr <= 127
											? 2 * sr * dr * inv255
											: 255 - 2 * (255 - sr) * (255 - dr) * inv255) +
											0.5) |
										0;
									const g =
										((dg <= 127
											? 2 * sg * dg * inv255
											: 255 - 2 * (255 - sg) * (255 - dg) * inv255) +
											0.5) |
										0;
									const b =
										((db <= 127
											? 2 * sb * db * inv255
											: 255 - 2 * (255 - sb) * (255 - db) * inv255) +
											0.5) |
										0;
									dstU32[pIdx] = (0xff000000 | (b << 16) | (g << 8) | r) >>> 0;
								} else {
									dstU32[pIdx] = blendPackedOpU32(
										strokeOp,
										dp,
										sr,
										sg,
										sb,
										saByte * gaScale,
									);
								}
							}
						} else if (dldeOp >= 0) {
							if (saByte !== 0) {
								const dp = dstU32[pIdx];
								const sr = sp & 255;
								const sg = (sp >>> 8) & 255;
								const sb = (sp >>> 16) & 255;
								if (saByte === 255 && alpha === 1 && dp >>> 24 === 255) {
									const dr = dp & 255;
									const dg = (dp >>> 8) & 255;
									const db = (dp >>> 16) & 255;
									let r: number;
									let g: number;
									let b: number;
									if (dldeOp === 0) {
										r = sr < dr ? sr : dr;
										g = sg < dg ? sg : dg;
										b = sb < db ? sb : db;
									} else if (dldeOp === 1) {
										r = sr > dr ? sr : dr;
										g = sg > dg ? sg : dg;
										b = sb > db ? sb : db;
									} else if (dldeOp === 2) {
										r = sr > dr ? sr - dr : dr - sr;
										g = sg > dg ? sg - dg : dg - sg;
										b = sb > db ? sb - db : db - sb;
									} else {
										r = (sr + dr - 2 * sr * dr * inv255 + 0.5) | 0;
										g = (sg + dg - 2 * sg * dg * inv255 + 0.5) | 0;
										b = (sb + db - 2 * sb * db * inv255 + 0.5) | 0;
									}
									dstU32[pIdx] = (0xff000000 | (b << 16) | (g << 8) | r) >>> 0;
								} else {
									dstU32[pIdx] = blendPackedOpU32(
										strokeOp,
										dp,
										sr,
										sg,
										sb,
										saByte * gaScale,
									);
								}
							}
						} else if (!skipTransparentSrc || saByte !== 0) {
							dstU32[pIdx] = blendPackedOpU32(
								strokeOp,
								dstU32[pIdx],
								sp & 255,
								(sp >>> 8) & 255,
								(sp >>> 16) & 255,
								saByte * gaScale,
							);
						}
					}
				}
				sx++;
				if (sx === sw) sx = 0;
			}
		}
		return true;
	}

	private _rasterizeStrokeSegmentGrad(
		grad: VirtualCanvasGradient,
		p0: Point2D,
		p1: Point2D,
		len: number,
		ux: number,
		uy: number,
		halfW: number,
		cap: VirtualCanvasLineCap,
		w: number,
		minX: number,
		maxX: number,
		minY: number,
		maxY: number,
		alpha: number,
		strokeOp: string,
		clipMask: Uint8Array | null,
	): boolean {
		const stops = grad._getStops();
		const stopCount = stops.length;
		if (stopCount === 0) return false;
		const buf = this.canvas.getPixelBuffer();
		if ((buf.byteOffset & 3) !== 0 || (buf.byteLength & 3) !== 0) return false;
		const u32 = new Uint32Array(
			buf.buffer,
			buf.byteOffset,
			buf.byteLength >>> 2,
		);
		const kind = grad.kind;
		const twoPi = Math.PI * 2;
		const invTwoPi = 1 / twoPi;
		const gx0 = kind === 'linear' ? grad.params[0] : 0;
		const gy0 = kind === 'linear' ? grad.params[1] : 0;
		const gdx = kind === 'linear' ? grad.params[2] - gx0 : 0;
		const gdy = kind === 'linear' ? grad.params[3] - gy0 : 0;
		const gLenSq = gdx * gdx + gdy * gdy;
		const invLenSq = gLenSq > 0 ? 1 / gLenSq : 0;
		const gr0 = kind === 'radial' ? grad.params[2] : 0;
		const grx1 = kind === 'radial' ? grad.params[3] : 0;
		const gry1 = kind === 'radial' ? grad.params[4] : 0;
		const gr1 = kind === 'radial' ? grad.params[5] : 0;
		const gdr = gr1 - gr0;
		const invDr = gdr !== 0 ? 1 / gdr : 0;
		const startAngle = kind === 'conic' ? grad.params[0] : 0;
		const gcx = kind === 'conic' ? grad.params[1] : 0;
		const gcy = kind === 'conic' ? grad.params[2] : 0;
		const first = stops[0];
		const last = stops[stopCount - 1];
		const isTwoStop = stopCount === 2;
		let multiLut: Uint32Array | null = null;
		let multiLutOpaque = false;
		if (!isTwoStop && stopCount >= 3) {
			let allOpaque = true;
			for (let s = 0; s < stopCount; s++) {
				if (stops[s].color.a !== 1) {
					allOpaque = false;
					break;
				}
			}
			multiLutOpaque = allOpaque;
			if (allOpaque) {
				multiLut = grad._getMultiLutOpaque(
					(0xff000000 |
						((first.color.b & 255) << 16) |
						((first.color.g & 255) << 8) |
						(first.color.r & 255)) >>>
						0,
					(0xff000000 |
						((last.color.b & 255) << 16) |
						((last.color.g & 255) << 8) |
						(last.color.r & 255)) >>>
						0,
				);
			} else {
				multiLut = grad._getMultiLutAlpha();
			}
		}
		const o0 = first.offset;
		const o1 = last.offset;
		const span01 = o1 - o0;
		const invSpan01 = span01 > 0 ? 1 / span01 : 0;
		const r0 = first.color.r;
		const g0 = first.color.g;
		const b0 = first.color.b;
		const a0 = first.color.a * alpha;
		const r1 = last.color.r;
		const g1 = last.color.g;
		const b1 = last.color.b;
		const a1 = last.color.a * alpha;
		const drS = r1 - r0;
		const dgS = g1 - g0;
		const dbS = b1 - b0;
		const daS = a1 - a0;
		const isSourceOver = strokeOp === 'source-over';
		const isMultiply = strokeOp === 'multiply';
		const isScreen = strokeOp === 'screen';
		const isOverlay = strokeOp === 'overlay';
		const dldeOp =
			strokeOp === 'darken'
				? 0
				: strokeOp === 'lighten'
					? 1
					: strokeOp === 'difference'
						? 2
						: strokeOp === 'exclusion'
							? 3
							: -1;
		const inv255 = 1 / 255;
		const isRound = cap === 'round';
		const isSquare = cap === 'square';
		const alongMin = isSquare ? -halfW : 0;
		const alongMax = isSquare ? len + halfW : len;
		const halfWSq = halfW * halfW;
		const segDx = p1.x - p0.x;
		const segDy = p1.y - p0.y;
		const segLenSq = segDx * segDx + segDy * segDy;
		const invSegLenSq = segLenSq > 0 ? 1 / segLenSq : 0;
		const invUx = ux !== 0 ? 1 / ux : 0;
		const invUy = uy !== 0 ? 1 / uy : 0;
		const p0x = p0.x;
		const p0y = p0.y;

		for (let py = minY; py <= maxY; py++) {
			const cy = py + 0.5;
			const ry = cy - p0y;
			const dstRow = py * w;
			const linRow = (cy - gy0) * gdy;
			const radDy = cy - gry1;
			const radDySq = radDy * radDy;
			const conicDy = cy - gcy;
			let pxStart = minX;
			let pxEnd = maxX;
			if (!isRound) {
				if (
					!computeStrokeRectRowSpan(
						p0x,
						ry * uy,
						ry * ux,
						ux,
						uy,
						invUx,
						invUy,
						alongMin,
						alongMax,
						halfW,
						minX,
						maxX,
					)
				) {
					continue;
				}
				pxStart = _strokeSpanLo;
				pxEnd = _strokeSpanHi;
			}
			for (let px = pxStart; px <= pxEnd; px++) {
				const pIdx = dstRow + px;
				if (clipMask && clipMask[pIdx] === 0) continue;
				const cx = px + 0.5;
				if (isRound) {
					const rx = cx - p0x;
					let tSeg = (rx * segDx + ry * segDy) * invSegLenSq;
					if (tSeg < 0) tSeg = 0;
					else if (tSeg > 1) tSeg = 1;
					const ddx = rx - tSeg * segDx;
					const ddy = ry - tSeg * segDy;
					if (ddx * ddx + ddy * ddy > halfWSq) continue;
				}
				let t: number;
				if (kind === 'linear') {
					t = invLenSq > 0 ? ((cx - gx0) * gdx + linRow) * invLenSq : 0;
				} else if (kind === 'radial') {
					const dxR = cx - grx1;
					const dist = Math.sqrt(dxR * dxR + radDySq);
					t = invDr !== 0 ? (dist - gr0) * invDr : dist <= gr1 ? 0 : 1;
				} else {
					let raw = fastAtan2(conicDy, cx - gcx) - startAngle;
					while (raw < 0) raw += twoPi;
					while (raw >= twoPi) raw -= twoPi;
					t = raw * invTwoPi;
				}
				let sr: number;
				let sg: number;
				let sb: number;
				let sa: number;
				if (t <= o0) {
					sr = r0;
					sg = g0;
					sb = b0;
					sa = a0;
				} else if (t >= o1) {
					sr = r1;
					sg = g1;
					sb = b1;
					sa = a1;
				} else if (isTwoStop) {
					const f = (t - o0) * invSpan01;
					sr = (r0 + drS * f + 0.5) | 0;
					sg = (g0 + dgS * f + 0.5) | 0;
					sb = (b0 + dbS * f + 0.5) | 0;
					sa = a0 + daS * f;
				} else if (multiLut) {
					const ti = t * 255;
					const sp = multiLut[ti <= 0 ? 0 : ti >= 255 ? 255 : (ti + 0.5) | 0];
					sr = sp & 255;
					sg = (sp >>> 8) & 255;
					sb = (sp >>> 16) & 255;
					sa = multiLutOpaque ? alpha : (sp >>> 24) * inv255 * alpha;
				} else {
					sr = r1;
					sg = g1;
					sb = b1;
					sa = a1;
					for (let s = 0; s < stopCount - 1; s++) {
						const a = stops[s];
						const b = stops[s + 1];
						if (t >= a.offset && t <= b.offset) {
							const span = b.offset - a.offset;
							const f = span > 0 ? (t - a.offset) / span : 0;
							sr = Math.round(a.color.r + (b.color.r - a.color.r) * f);
							sg = Math.round(a.color.g + (b.color.g - a.color.g) * f);
							sb = Math.round(a.color.b + (b.color.b - a.color.b) * f);
							sa = (a.color.a + (b.color.a - a.color.a) * f) * alpha;
							break;
						}
					}
				}
				if (isSourceOver) {
					const srcA = sa <= 0 ? 0 : sa >= 1 ? 1 : sa;
					if (srcA === 0) continue;
					const dp = u32[pIdx];
					const daByte = dp >>> 24;
					if (srcA === 1 || daByte === 0) {
						u32[pIdx] =
							((clampByte(srcA * 255) << 24) |
								((sb & 255) << 16) |
								((sg & 255) << 8) |
								(sr & 255)) >>>
							0;
					} else if (daByte === 255) {
						const invSrcA = 1 - srcA;
						const r = clampByte(sr * srcA + (dp & 255) * invSrcA);
						const g = clampByte(sg * srcA + ((dp >>> 8) & 255) * invSrcA);
						const b = clampByte(sb * srcA + ((dp >>> 16) & 255) * invSrcA);
						u32[pIdx] = (0xff000000 | (b << 16) | (g << 8) | r) >>> 0;
					} else {
						const dstA = daByte * inv255;
						const dstW = dstA * (1 - srcA);
						const outA = srcA + dstW;
						const invOutA = 1 / outA;
						const r = clampByte((sr * srcA + (dp & 255) * dstW) * invOutA);
						const g = clampByte(
							(sg * srcA + ((dp >>> 8) & 255) * dstW) * invOutA,
						);
						const b = clampByte(
							(sb * srcA + ((dp >>> 16) & 255) * dstW) * invOutA,
						);
						u32[pIdx] =
							((clampByte(outA * 255) << 24) | (b << 16) | (g << 8) | r) >>> 0;
					}
				} else if (isMultiply) {
					const srcA = sa <= 0 ? 0 : sa >= 1 ? 1 : sa;
					if (srcA === 0) continue;
					const dp = u32[pIdx];
					const daByte = dp >>> 24;
					if (srcA === 1 && daByte === 255) {
						const r = (sr * (dp & 255) * inv255 + 0.5) | 0;
						const g = (sg * ((dp >>> 8) & 255) * inv255 + 0.5) | 0;
						const b = (sb * ((dp >>> 16) & 255) * inv255 + 0.5) | 0;
						u32[pIdx] = (0xff000000 | (b << 16) | (g << 8) | r) >>> 0;
					} else if (daByte === 0) {
						u32[pIdx] =
							((clampByte(srcA * 255) << 24) |
								((sb & 255) << 16) |
								((sg & 255) << 8) |
								(sr & 255)) >>>
							0;
					} else {
						const dstA = daByte * inv255;
						const outA = srcA + dstA - srcA * dstA;
						const invOutA = 1 / outA;
						const kSrc = srcA * (1 - dstA);
						const kDst = dstA * (1 - srcA);
						const kBoth = srcA * dstA;
						const dr = dp & 255;
						const dg = (dp >>> 8) & 255;
						const db = (dp >>> 16) & 255;
						const r = clampByte(
							(kSrc * sr + kDst * dr + kBoth * (sr * dr * inv255)) * invOutA,
						);
						const g = clampByte(
							(kSrc * sg + kDst * dg + kBoth * (sg * dg * inv255)) * invOutA,
						);
						const b = clampByte(
							(kSrc * sb + kDst * db + kBoth * (sb * db * inv255)) * invOutA,
						);
						u32[pIdx] =
							((clampByte(outA * 255) << 24) | (b << 16) | (g << 8) | r) >>> 0;
					}
				} else if (isScreen) {
					const srcA = sa <= 0 ? 0 : sa >= 1 ? 1 : sa;
					if (srcA === 0) continue;
					const dp = u32[pIdx];
					if (srcA === 1 && dp >>> 24 === 255) {
						const r =
							(255 - (255 - sr) * (255 - (dp & 255)) * inv255 + 0.5) | 0;
						const g =
							(255 - (255 - sg) * (255 - ((dp >>> 8) & 255)) * inv255 + 0.5) |
							0;
						const b =
							(255 - (255 - sb) * (255 - ((dp >>> 16) & 255)) * inv255 + 0.5) |
							0;
						u32[pIdx] = (0xff000000 | (b << 16) | (g << 8) | r) >>> 0;
					} else {
						u32[pIdx] = blendPackedOpU32(strokeOp, dp, sr, sg, sb, srcA);
					}
				} else if (isOverlay) {
					const srcA = sa <= 0 ? 0 : sa >= 1 ? 1 : sa;
					if (srcA === 0) continue;
					const dp = u32[pIdx];
					if (srcA === 1 && dp >>> 24 === 255) {
						const dr = dp & 255;
						const dg = (dp >>> 8) & 255;
						const db = (dp >>> 16) & 255;
						const r =
							((dr <= 127
								? 2 * sr * dr * inv255
								: 255 - 2 * (255 - sr) * (255 - dr) * inv255) +
								0.5) |
							0;
						const g =
							((dg <= 127
								? 2 * sg * dg * inv255
								: 255 - 2 * (255 - sg) * (255 - dg) * inv255) +
								0.5) |
							0;
						const b =
							((db <= 127
								? 2 * sb * db * inv255
								: 255 - 2 * (255 - sb) * (255 - db) * inv255) +
								0.5) |
							0;
						u32[pIdx] = (0xff000000 | (b << 16) | (g << 8) | r) >>> 0;
					} else {
						u32[pIdx] = blendPackedOpU32(strokeOp, dp, sr, sg, sb, srcA);
					}
				} else if (dldeOp >= 0) {
					const srcA = sa <= 0 ? 0 : sa >= 1 ? 1 : sa;
					if (srcA === 0) continue;
					const dp = u32[pIdx];
					if (srcA === 1 && dp >>> 24 === 255) {
						const dr = dp & 255;
						const dg = (dp >>> 8) & 255;
						const db = (dp >>> 16) & 255;
						let r: number;
						let g: number;
						let b: number;
						if (dldeOp === 0) {
							r = sr < dr ? sr : dr;
							g = sg < dg ? sg : dg;
							b = sb < db ? sb : db;
						} else if (dldeOp === 1) {
							r = sr > dr ? sr : dr;
							g = sg > dg ? sg : dg;
							b = sb > db ? sb : db;
						} else if (dldeOp === 2) {
							r = sr > dr ? sr - dr : dr - sr;
							g = sg > dg ? sg - dg : dg - sg;
							b = sb > db ? sb - db : db - sb;
						} else {
							r = (sr + dr - 2 * sr * dr * inv255 + 0.5) | 0;
							g = (sg + dg - 2 * sg * dg * inv255 + 0.5) | 0;
							b = (sb + db - 2 * sb * db * inv255 + 0.5) | 0;
						}
						u32[pIdx] = (0xff000000 | (b << 16) | (g << 8) | r) >>> 0;
					} else {
						u32[pIdx] = blendPackedOpU32(strokeOp, dp, sr, sg, sb, srcA);
					}
				} else {
					u32[pIdx] = blendPackedOpU32(strokeOp, u32[pIdx], sr, sg, sb, sa);
				}
			}
		}
		return true;
	}

	private _rasterizeStrokeSegment(
		p0: Point2D,
		p1: Point2D,
		halfW: number,
	): void {
		const w = this.canvas.width;
		const h = this.canvas.height;
		if (w <= 0 || h <= 0) return;

		const dx = p1.x - p0.x;
		const dy = p1.y - p0.y;
		const len = Math.sqrt(dx * dx + dy * dy);
		const pad = halfW + 1;
		let minX = Math.max(0, Math.floor(Math.min(p0.x, p1.x) - pad));
		let maxX = Math.min(w - 1, Math.ceil(Math.max(p0.x, p1.x) + pad));
		let minY = Math.max(0, Math.floor(Math.min(p0.y, p1.y) - pad));
		let maxY = Math.min(h - 1, Math.ceil(Math.max(p0.y, p1.y) + pad));
		const clipRect = this._state.clipRect;
		if (clipRect) {
			if (clipRect[0] > minX) minX = clipRect[0];
			if (clipRect[1] > minY) minY = clipRect[1];
			if (clipRect[2] < maxX) maxX = clipRect[2];
			if (clipRect[3] < maxY) maxY = clipRect[3];
		}
		if (minX > maxX || minY > maxY) return;

		const ux = len > 0 ? dx / len : 1;
		const uy = len > 0 ? dy / len : 0;
		const cap = this._state.lineCap;
		const clipMask = this._state.clipMask;
		const alpha = this._state.globalAlpha;

		const strokeOp = this._state.globalCompositeOperation;
		if (
			len > 0 &&
			(strokeOp === 'source-over' ||
				strokeOp === 'copy' ||
				strokeOp === 'destination-out' ||
				strokeOp === 'destination-in' ||
				strokeOp === 'lighter' ||
				strokeOp === 'destination-over' ||
				strokeOp === 'source-in' ||
				strokeOp === 'source-out' ||
				strokeOp === 'source-atop' ||
				strokeOp === 'destination-atop' ||
				strokeOp === 'xor' ||
				strokeOp === 'multiply' ||
				strokeOp === 'screen' ||
				strokeOp === 'darken' ||
				strokeOp === 'lighten' ||
				strokeOp === 'overlay' ||
				strokeOp === 'color-dodge' ||
				strokeOp === 'color-burn' ||
				strokeOp === 'hard-light' ||
				strokeOp === 'soft-light' ||
				strokeOp === 'difference' ||
				strokeOp === 'exclusion' ||
				strokeOp === 'hue' ||
				strokeOp === 'saturation' ||
				strokeOp === 'color' ||
				strokeOp === 'luminosity') &&
			typeof this._state.strokeStyle === 'string' &&
			IS_LITTLE_ENDIAN
		) {
			const sc = this._state.strokeColor;
			const effAlpha = clampUnit(sc.a * alpha);
			if (effAlpha === 0 && strokeOp === 'source-over') return;
			const buf = this.canvas.getPixelBuffer();
			if ((buf.byteOffset & 3) === 0 && (buf.byteLength & 3) === 0) {
				const u32 = new Uint32Array(
					buf.buffer,
					buf.byteOffset,
					buf.byteLength >>> 2,
				);
				const sr = sc.r;
				const sg = sc.g;
				const sb = sc.b;
				const opaque = effAlpha >= 1;
				const packed =
					((clampByte(effAlpha * 255) << 24) |
						((clampByte(sb) & 255) << 16) |
						((clampByte(sg) & 255) << 8) |
						(clampByte(sr) & 255)) >>>
					0;
				const p0x = p0.x;
				const p0y = p0.y;
				const p1x = p1.x;
				const p1y = p1.y;
				const isRound = cap === 'round';
				const halfWSq = halfW * halfW;
				const alongMin = cap === 'square' ? -halfW : 0;
				const alongMax = cap === 'square' ? len + halfW : len;
				if (opaque && strokeOp === 'source-over') {
					if (isRound) {
						const invUx = ux !== 0 ? 1 / ux : 0;
						const invUy = uy !== 0 ? 1 / uy : 0;
						for (let py = minY; py <= maxY; py++) {
							const ry = py + 0.5 - p0y;
							const rySq = ry * ry;
							const ry1 = py + 0.5 - p1y;
							const ry1Sq = ry1 * ry1;
							const ryUy = ry * uy;
							const ryUx = ry * ux;
							let loF = Infinity;
							let hiF = -Infinity;
							if (rySq <= halfWSq) {
								const dx0 = Math.sqrt(halfWSq - rySq);
								if (p0x - dx0 < loF) loF = p0x - dx0;
								if (p0x + dx0 > hiF) hiF = p0x + dx0;
							}
							if (ry1Sq <= halfWSq) {
								const dx1 = Math.sqrt(halfWSq - ry1Sq);
								if (p1x - dx1 < loF) loF = p1x - dx1;
								if (p1x + dx1 > hiF) hiF = p1x + dx1;
							}
							let rxLo = -Infinity;
							let rxHi = Infinity;
							let hasBody = true;
							if (ux > 0) {
								const a0 = -ryUy * invUx;
								const a1 = (len - ryUy) * invUx;
								if (a0 > rxLo) rxLo = a0;
								if (a1 < rxHi) rxHi = a1;
							} else if (ux < 0) {
								const a0 = (len - ryUy) * invUx;
								const a1 = -ryUy * invUx;
								if (a0 > rxLo) rxLo = a0;
								if (a1 < rxHi) rxHi = a1;
							} else if (ryUy < 0 || ryUy > len) {
								hasBody = false;
							}
							if (hasBody) {
								if (uy > 0) {
									const pLo = (ryUx - halfW) * invUy;
									const pHi = (ryUx + halfW) * invUy;
									if (pLo > rxLo) rxLo = pLo;
									if (pHi < rxHi) rxHi = pHi;
								} else if (uy < 0) {
									const pLo = (ryUx + halfW) * invUy;
									const pHi = (ryUx - halfW) * invUy;
									if (pLo > rxLo) rxLo = pLo;
									if (pHi < rxHi) rxHi = pHi;
								} else if (ryUx < -halfW || ryUx > halfW) {
									hasBody = false;
								}
							}
							if (hasBody && rxLo <= rxHi) {
								if (rxLo + p0x < loF) loF = rxLo + p0x;
								if (rxHi + p0x > hiF) hiF = rxHi + p0x;
							}
							if (loF > hiF) continue;
							let lo = Math.max(minX, Math.floor(loF - 0.5) - 1);
							let hi = Math.min(maxX, Math.ceil(hiF - 0.5) + 1);
							while (lo <= hi) {
								const cx = lo + 0.5;
								const rx = cx - p0x;
								const along = rx * ux + ryUy;
								let inside: boolean;
								if (along < 0) inside = rx * rx + rySq <= halfWSq;
								else if (along > len) {
									const rx1 = cx - p1x;
									inside = rx1 * rx1 + ry1Sq <= halfWSq;
								} else {
									const perp = -rx * uy + ryUx;
									inside = perp >= -halfW && perp <= halfW;
								}
								if (inside) break;
								lo++;
							}
							while (hi >= lo) {
								const cx = hi + 0.5;
								const rx = cx - p0x;
								const along = rx * ux + ryUy;
								let inside: boolean;
								if (along < 0) inside = rx * rx + rySq <= halfWSq;
								else if (along > len) {
									const rx1 = cx - p1x;
									inside = rx1 * rx1 + ry1Sq <= halfWSq;
								} else {
									const perp = -rx * uy + ryUx;
									inside = perp >= -halfW && perp <= halfW;
								}
								if (inside) break;
								hi--;
							}
							if (lo > hi) continue;
							const rowBase = py * w;
							if (!clipMask) {
								u32.fill(packed, rowBase + lo, rowBase + hi + 1);
							} else {
								for (let px = lo; px <= hi; px++) {
									const pIdx = rowBase + px;
									if (clipMask[pIdx] !== 0) u32[pIdx] = packed;
								}
							}
						}
					} else {
						const invUx = ux !== 0 ? 1 / ux : 0;
						const invUy = uy !== 0 ? 1 / uy : 0;
						for (let py = minY; py <= maxY; py++) {
							const ry = py + 0.5 - p0y;
							const ryUy = ry * uy;
							const ryUx = ry * ux;
							let rxLo = -Infinity;
							let rxHi = Infinity;
							if (ux > 0) {
								const a0 = (alongMin - ryUy) * invUx;
								const a1 = (alongMax - ryUy) * invUx;
								if (a0 > rxLo) rxLo = a0;
								if (a1 < rxHi) rxHi = a1;
							} else if (ux < 0) {
								const a0 = (alongMax - ryUy) * invUx;
								const a1 = (alongMin - ryUy) * invUx;
								if (a0 > rxLo) rxLo = a0;
								if (a1 < rxHi) rxHi = a1;
							} else if (ryUy < alongMin || ryUy > alongMax) {
								continue;
							}
							if (uy > 0) {
								const pLo = (ryUx - halfW) * invUy;
								const pHi = (ryUx + halfW) * invUy;
								if (pLo > rxLo) rxLo = pLo;
								if (pHi < rxHi) rxHi = pHi;
							} else if (uy < 0) {
								const pLo = (ryUx + halfW) * invUy;
								const pHi = (ryUx - halfW) * invUy;
								if (pLo > rxLo) rxLo = pLo;
								if (pHi < rxHi) rxHi = pHi;
							} else if (ryUx < -halfW || ryUx > halfW) {
								continue;
							}
							if (rxLo > rxHi) continue;
							let lo = Math.max(minX, Math.floor(rxLo + p0x - 0.5) - 1);
							let hi = Math.min(maxX, Math.ceil(rxHi + p0x - 0.5) + 1);
							while (lo <= hi) {
								const rx = lo + 0.5 - p0x;
								const along = rx * ux + ryUy;
								const perp = -rx * uy + ryUx;
								if (
									along >= alongMin &&
									along <= alongMax &&
									perp >= -halfW &&
									perp <= halfW
								) {
									break;
								}
								lo++;
							}
							while (hi >= lo) {
								const rx = hi + 0.5 - p0x;
								const along = rx * ux + ryUy;
								const perp = -rx * uy + ryUx;
								if (
									along >= alongMin &&
									along <= alongMax &&
									perp >= -halfW &&
									perp <= halfW
								) {
									break;
								}
								hi--;
							}
							if (lo > hi) continue;
							const rowBase = py * w;
							if (!clipMask) {
								u32.fill(packed, rowBase + lo, rowBase + hi + 1);
							} else {
								for (let px = lo; px <= hi; px++) {
									const pIdx = rowBase + px;
									if (clipMask[pIdx] !== 0) u32[pIdx] = packed;
								}
							}
						}
					}
				} else if (strokeOp === 'source-over') {
					const invSrcA = 1 - effAlpha;
					const srA = sr * effAlpha;
					const sgA = sg * effAlpha;
					const sbA = sb * effAlpha;
					if (!isRound) {
						const invUx = ux !== 0 ? 1 / ux : 0;
						const invUy = uy !== 0 ? 1 / uy : 0;
						for (let py = minY; py <= maxY; py++) {
							const ry = py + 0.5 - p0y;
							const ryUy = ry * uy;
							const ryUx = ry * ux;
							let rxLo = -Infinity;
							let rxHi = Infinity;
							if (ux > 0) {
								const a0 = (alongMin - ryUy) * invUx;
								const a1 = (alongMax - ryUy) * invUx;
								if (a0 > rxLo) rxLo = a0;
								if (a1 < rxHi) rxHi = a1;
							} else if (ux < 0) {
								const a0 = (alongMax - ryUy) * invUx;
								const a1 = (alongMin - ryUy) * invUx;
								if (a0 > rxLo) rxLo = a0;
								if (a1 < rxHi) rxHi = a1;
							} else if (ryUy < alongMin || ryUy > alongMax) {
								continue;
							}
							if (uy > 0) {
								const pLo = (ryUx - halfW) * invUy;
								const pHi = (ryUx + halfW) * invUy;
								if (pLo > rxLo) rxLo = pLo;
								if (pHi < rxHi) rxHi = pHi;
							} else if (uy < 0) {
								const pLo = (ryUx + halfW) * invUy;
								const pHi = (ryUx - halfW) * invUy;
								if (pLo > rxLo) rxLo = pLo;
								if (pHi < rxHi) rxHi = pHi;
							} else if (ryUx < -halfW || ryUx > halfW) {
								continue;
							}
							if (rxLo > rxHi) continue;
							let lo = Math.max(minX, Math.floor(rxLo + p0x - 0.5) - 1);
							let hi = Math.min(maxX, Math.ceil(rxHi + p0x - 0.5) + 1);
							while (lo <= hi) {
								const rx = lo + 0.5 - p0x;
								const along = rx * ux + ryUy;
								const perp = -rx * uy + ryUx;
								if (
									along >= alongMin &&
									along <= alongMax &&
									perp >= -halfW &&
									perp <= halfW
								) {
									break;
								}
								lo++;
							}
							while (hi >= lo) {
								const rx = hi + 0.5 - p0x;
								const along = rx * ux + ryUy;
								const perp = -rx * uy + ryUx;
								if (
									along >= alongMin &&
									along <= alongMax &&
									perp >= -halfW &&
									perp <= halfW
								) {
									break;
								}
								hi--;
							}
							if (lo > hi) continue;
							const rowBase = py * w;
							for (let px = lo; px <= hi; px++) {
								const pIdx = rowBase + px;
								if (clipMask && clipMask[pIdx] === 0) continue;
								const dp = u32[pIdx];
								const da = dp >>> 24;
								if (da === 0) {
									u32[pIdx] = packed;
								} else if (da === 255) {
									const r = clampByte(srA + (dp & 255) * invSrcA);
									const g = clampByte(sgA + ((dp >>> 8) & 255) * invSrcA);
									const b = clampByte(sbA + ((dp >>> 16) & 255) * invSrcA);
									u32[pIdx] = (0xff000000 | (b << 16) | (g << 8) | r) >>> 0;
								} else {
									const dstA = da / 255;
									const dstFactor = dstA * invSrcA;
									const outA = effAlpha + dstFactor;
									const invA = 1 / outA;
									const r = clampByte((srA + (dp & 255) * dstFactor) * invA);
									const g = clampByte(
										(sgA + ((dp >>> 8) & 255) * dstFactor) * invA,
									);
									const b = clampByte(
										(sbA + ((dp >>> 16) & 255) * dstFactor) * invA,
									);
									u32[pIdx] =
										((clampByte(outA * 255) << 24) |
											(b << 16) |
											(g << 8) |
											r) >>>
										0;
								}
							}
						}
					} else {
						for (let py = minY; py <= maxY; py++) {
							const ry = py + 0.5 - p0y;
							const rySq = ry * ry;
							const ry1 = py + 0.5 - p1y;
							const ry1Sq = ry1 * ry1;
							const ryUy = ry * uy;
							const ryUx = ry * ux;
							const rowBase = py * w;
							for (let px = minX; px <= maxX; px++) {
								const pIdx = rowBase + px;
								if (clipMask && clipMask[pIdx] === 0) continue;
								const cx = px + 0.5;
								const rx = cx - p0x;
								const along = rx * ux + ryUy;
								if (along < 0) {
									if (rx * rx + rySq > halfWSq) continue;
								} else if (along > len) {
									const rx1 = cx - p1x;
									if (rx1 * rx1 + ry1Sq > halfWSq) continue;
								} else {
									const perp = -rx * uy + ryUx;
									if (perp < -halfW || perp > halfW) continue;
								}
								const dp = u32[pIdx];
								const da = dp >>> 24;
								if (da === 0) {
									u32[pIdx] = packed;
								} else if (da === 255) {
									const r = clampByte(srA + (dp & 255) * invSrcA);
									const g = clampByte(sgA + ((dp >>> 8) & 255) * invSrcA);
									const b = clampByte(sbA + ((dp >>> 16) & 255) * invSrcA);
									u32[pIdx] = (0xff000000 | (b << 16) | (g << 8) | r) >>> 0;
								} else {
									const dstA = da / 255;
									const dstFactor = dstA * invSrcA;
									const outA = effAlpha + dstFactor;
									const invA = 1 / outA;
									const r = clampByte((srA + (dp & 255) * dstFactor) * invA);
									const g = clampByte(
										(sgA + ((dp >>> 8) & 255) * dstFactor) * invA,
									);
									const b = clampByte(
										(sbA + ((dp >>> 16) & 255) * dstFactor) * invA,
									);
									u32[pIdx] =
										((clampByte(outA * 255) << 24) |
											(b << 16) |
											(g << 8) |
											r) >>>
										0;
								}
							}
						}
					}
				} else if (
					strokeOp === 'hue' ||
					strokeOp === 'saturation' ||
					strokeOp === 'color' ||
					strokeOp === 'luminosity'
				) {
					const invSrcA = 1 - effAlpha;
					const srN = sr / 255;
					const sgN = sg / 255;
					const sbN = sb / 255;
					const sLum = 0.3 * srN + 0.59 * sgN + 0.11 * sbN;
					const sSat = Math.max(srN, sgN, sbN) - Math.min(srN, sgN, sbN);
					let hMid = 1;
					let hHi = 2;
					let hSpan = 0;
					let hMidDiff = 0;
					if (strokeOp === 'hue' && sSat > 0) {
						let lo = 0;
						let mid = 1;
						let hi = 2;
						let vLo = srN;
						let vMid = sgN;
						let vHi = sbN;
						if (vMid < vLo) {
							const ti = lo;
							lo = mid;
							mid = ti;
							const tv = vLo;
							vLo = vMid;
							vMid = tv;
						}
						if (vHi < vMid) {
							const ti = mid;
							mid = hi;
							hi = ti;
							const tv = vMid;
							vMid = vHi;
							vHi = tv;
							if (vMid < vLo) {
								mid = lo;
								const tv2 = vLo;
								vLo = vMid;
								vMid = tv2;
							}
						}
						hMid = mid;
						hHi = hi;
						hSpan = vHi - vLo;
						hMidDiff = vMid - vLo;
					}
					const invUx = ux !== 0 ? 1 / ux : 0;
					const invUy = uy !== 0 ? 1 / uy : 0;
					for (let py = minY; py <= maxY; py++) {
						const ry = py + 0.5 - p0y;
						const rySq = ry * ry;
						const ry1 = py + 0.5 - p1y;
						const ry1Sq = ry1 * ry1;
						const ryUy = ry * uy;
						const ryUx = ry * ux;
						let pxStart = minX;
						let pxEnd = maxX;
						if (!isRound) {
							if (
								!computeStrokeRectRowSpan(
									p0x,
									ryUy,
									ryUx,
									ux,
									uy,
									invUx,
									invUy,
									alongMin,
									alongMax,
									halfW,
									minX,
									maxX,
								)
							) {
								continue;
							}
							pxStart = _strokeSpanLo;
							pxEnd = _strokeSpanHi;
						}
						let prevDp = -1;
						let prevOut = 0;
						const rowBase = py * w;
						for (let px = pxStart; px <= pxEnd; px++) {
							const pIdx = rowBase + px;
							if (clipMask && clipMask[pIdx] === 0) continue;
							if (isRound) {
								const cx = px + 0.5;
								const rx = cx - p0x;
								const along = rx * ux + ryUy;
								if (along < 0) {
									if (rx * rx + rySq > halfWSq) continue;
								} else if (along > len) {
									const rx1 = cx - p1x;
									if (rx1 * rx1 + ry1Sq > halfWSq) continue;
								} else {
									const perp = -rx * uy + ryUx;
									if (perp < -halfW || perp > halfW) continue;
								}
							}
							const dp = u32[pIdx];
							if (dp === prevDp) {
								u32[pIdx] = prevOut;
								continue;
							}
							const da = dp >>> 24;
							if (da === 0) {
								prevDp = dp;
								prevOut = effAlpha === 0 ? 0 : packed;
								u32[pIdx] = prevOut;
								continue;
							}
							const dr = dp & 255;
							const dg = (dp >>> 8) & 255;
							const db = (dp >>> 16) & 255;
							const drN = dr / 255;
							const dgN = dg / 255;
							const dbN = db / 255;
							let r0 = 0;
							let g0 = 0;
							let b0 = 0;
							let targetLum = 0.3 * drN + 0.59 * dgN + 0.11 * dbN;
							if (strokeOp === 'hue') {
								if (hSpan > 0) {
									const dSat =
										Math.max(drN, dgN, dbN) - Math.min(drN, dgN, dbN);
									const midVal = (hMidDiff * dSat) / hSpan;
									if (hMid === 0) r0 = midVal;
									else if (hMid === 1) g0 = midVal;
									else b0 = midVal;
									if (hHi === 0) r0 = dSat;
									else if (hHi === 1) g0 = dSat;
									else b0 = dSat;
								}
							} else if (strokeOp === 'saturation') {
								let lo = 0;
								let mid = 1;
								let hi = 2;
								let vLo = drN;
								let vMid = dgN;
								let vHi = dbN;
								if (vMid < vLo) {
									const ti = lo;
									lo = mid;
									mid = ti;
									const tv = vLo;
									vLo = vMid;
									vMid = tv;
								}
								if (vHi < vMid) {
									const ti = mid;
									mid = hi;
									hi = ti;
									const tv = vMid;
									vMid = vHi;
									vHi = tv;
									if (vMid < vLo) {
										mid = lo;
										const tv2 = vLo;
										vLo = vMid;
										vMid = tv2;
									}
								}
								if (vHi > vLo) {
									const midVal = ((vMid - vLo) * sSat) / (vHi - vLo);
									if (mid === 0) r0 = midVal;
									else if (mid === 1) g0 = midVal;
									else b0 = midVal;
									if (hi === 0) r0 = sSat;
									else if (hi === 1) g0 = sSat;
									else b0 = sSat;
								}
							} else if (strokeOp === 'color') {
								r0 = srN;
								g0 = sgN;
								b0 = sbN;
							} else {
								r0 = drN;
								g0 = dgN;
								b0 = dbN;
								targetLum = sLum;
							}
							const d = targetLum - (0.3 * r0 + 0.59 * g0 + 0.11 * b0);
							let cr = r0 + d;
							let cg = g0 + d;
							let cb = b0 + d;
							const l = 0.3 * cr + 0.59 * cg + 0.11 * cb;
							const n = Math.min(cr, cg, cb);
							const xMax = Math.max(cr, cg, cb);
							if (n < 0) {
								const denom = l - n;
								cr = l + ((cr - l) * l) / denom;
								cg = l + ((cg - l) * l) / denom;
								cb = l + ((cb - l) * l) / denom;
							}
							if (xMax > 1) {
								const denom = xMax - l;
								cr = l + ((cr - l) * (1 - l)) / denom;
								cg = l + ((cg - l) * (1 - l)) / denom;
								cb = l + ((cb - l) * (1 - l)) / denom;
							}
							const br = clampUnit(cr) * 255;
							const bg = clampUnit(cg) * 255;
							const bb = clampUnit(cb) * 255;
							if (da === 255) {
								const r = clampByte(invSrcA * dr + effAlpha * br);
								const g = clampByte(invSrcA * dg + effAlpha * bg);
								const b = clampByte(invSrcA * db + effAlpha * bb);
								const out = (0xff000000 | (b << 16) | (g << 8) | r) >>> 0;
								prevDp = dp;
								prevOut = out;
								u32[pIdx] = out;
							} else {
								const dstA = da / 255;
								const outA = effAlpha + dstA - effAlpha * dstA;
								if (outA <= 0) {
									prevDp = dp;
									prevOut = 0;
									u32[pIdx] = 0;
									continue;
								}
								const kSrc = effAlpha * (1 - dstA);
								const kDst = dstA * invSrcA;
								const kBoth = effAlpha * dstA;
								const r = clampByte(
									(kSrc * sr + kDst * dr + kBoth * br) / outA,
								);
								const g = clampByte(
									(kSrc * sg + kDst * dg + kBoth * bg) / outA,
								);
								const b = clampByte(
									(kSrc * sb + kDst * db + kBoth * bb) / outA,
								);
								const out =
									((clampByte(outA * 255) << 24) | (b << 16) | (g << 8) | r) >>>
									0;
								prevDp = dp;
								prevOut = out;
								u32[pIdx] = out;
							}
						}
					}
				} else if (
					strokeOp === 'multiply' ||
					strokeOp === 'screen' ||
					strokeOp === 'darken' ||
					strokeOp === 'lighten' ||
					strokeOp === 'overlay' ||
					strokeOp === 'color-dodge' ||
					strokeOp === 'color-burn' ||
					strokeOp === 'hard-light' ||
					strokeOp === 'soft-light' ||
					strokeOp === 'difference' ||
					strokeOp === 'exclusion'
				) {
					const invSrcA = 1 - effAlpha;
					const lutR = BLEND_LUT_R;
					const lutG = BLEND_LUT_G;
					const lutB = BLEND_LUT_B;
					if (strokeOp === 'multiply') {
						for (let d = 0; d < 256; d++) {
							lutR[d] = (sr * d) / 255;
							lutG[d] = (sg * d) / 255;
							lutB[d] = (sb * d) / 255;
						}
					} else if (strokeOp === 'screen') {
						const invSr = 255 - sr;
						const invSg = 255 - sg;
						const invSb = 255 - sb;
						for (let d = 0; d < 256; d++) {
							const invD = 255 - d;
							lutR[d] = 255 - (invSr * invD) / 255;
							lutG[d] = 255 - (invSg * invD) / 255;
							lutB[d] = 255 - (invSb * invD) / 255;
						}
					} else {
						const srN = sr / 255;
						const sgN = sg / 255;
						const sbN = sb / 255;
						for (let d = 0; d < 256; d++) {
							const dn = d / 255;
							lutR[d] = blendChannel(strokeOp, dn, srN) * 255;
							lutG[d] = blendChannel(strokeOp, dn, sgN) * 255;
							lutB[d] = blendChannel(strokeOp, dn, sbN) * 255;
						}
					}
					const opaqueNoClip = effAlpha === 1 && !clipMask;
					let lutRu8: Uint8Array | null = null;
					let lutGu8: Uint8Array | null = null;
					let lutBu8: Uint8Array | null = null;
					if (opaqueNoClip) {
						lutRu8 = SEP_LUT_R_U8;
						lutGu8 = SEP_LUT_G_U8;
						lutBu8 = SEP_LUT_B_U8;
						for (let d = 0; d < 256; d++) {
							lutRu8[d] = clampByte(lutR[d]);
							lutGu8[d] = clampByte(lutG[d]);
							lutBu8[d] = clampByte(lutB[d]);
						}
					}
					const invUx = ux !== 0 ? 1 / ux : 0;
					const invUy = uy !== 0 ? 1 / uy : 0;
					for (let py = minY; py <= maxY; py++) {
						const ry = py + 0.5 - p0y;
						const rySq = ry * ry;
						const ry1 = py + 0.5 - p1y;
						const ry1Sq = ry1 * ry1;
						const ryUy = ry * uy;
						const ryUx = ry * ux;
						let pxStart = minX;
						let pxEnd = maxX;
						if (!isRound) {
							if (
								!computeStrokeRectRowSpan(
									p0x,
									ryUy,
									ryUx,
									ux,
									uy,
									invUx,
									invUy,
									alongMin,
									alongMax,
									halfW,
									minX,
									maxX,
								)
							) {
								continue;
							}
							pxStart = _strokeSpanLo;
							pxEnd = _strokeSpanHi;
						}
						const rowBase = py * w;
						for (let px = pxStart; px <= pxEnd; px++) {
							const pIdx = rowBase + px;
							if (clipMask && clipMask[pIdx] === 0) continue;
							if (isRound) {
								const cx = px + 0.5;
								const rx = cx - p0x;
								const along = rx * ux + ryUy;
								if (along < 0) {
									if (rx * rx + rySq > halfWSq) continue;
								} else if (along > len) {
									const rx1 = cx - p1x;
									if (rx1 * rx1 + ry1Sq > halfWSq) continue;
								} else {
									const perp = -rx * uy + ryUx;
									if (perp < -halfW || perp > halfW) continue;
								}
							}
							const dp = u32[pIdx];
							const da = dp >>> 24;
							if (da === 0) {
								u32[pIdx] = effAlpha === 0 ? 0 : packed;
							} else if (da === 255) {
								if (lutRu8 && lutGu8 && lutBu8) {
									u32[pIdx] =
										(0xff000000 |
											(lutBu8[(dp >>> 16) & 255] << 16) |
											(lutGu8[(dp >>> 8) & 255] << 8) |
											lutRu8[dp & 255]) >>>
										0;
								} else {
									const dr = dp & 255;
									const dg = (dp >>> 8) & 255;
									const db = (dp >>> 16) & 255;
									const r = clampByte(invSrcA * dr + effAlpha * lutR[dr]);
									const g = clampByte(invSrcA * dg + effAlpha * lutG[dg]);
									const b = clampByte(invSrcA * db + effAlpha * lutB[db]);
									u32[pIdx] = (0xff000000 | (b << 16) | (g << 8) | r) >>> 0;
								}
							} else {
								const dstA = da / 255;
								const outA = effAlpha + dstA - effAlpha * dstA;
								if (outA <= 0) {
									u32[pIdx] = 0;
									continue;
								}
								const dr = dp & 255;
								const dg = (dp >>> 8) & 255;
								const db = (dp >>> 16) & 255;
								const kSrc = effAlpha * (1 - dstA);
								const kDst = dstA * invSrcA;
								const kBoth = effAlpha * dstA;
								const r = clampByte(
									(kSrc * sr + kDst * dr + kBoth * lutR[dr]) / outA,
								);
								const g = clampByte(
									(kSrc * sg + kDst * dg + kBoth * lutG[dg]) / outA,
								);
								const b = clampByte(
									(kSrc * sb + kDst * db + kBoth * lutB[db]) / outA,
								);
								u32[pIdx] =
									((clampByte(outA * 255) << 24) | (b << 16) | (g << 8) | r) >>>
									0;
							}
						}
					}
				} else {
					const invSrcA = 1 - effAlpha;
					const srA = sr * effAlpha;
					const sgA = sg * effAlpha;
					const sbA = sb * effAlpha;
					const invUx = ux !== 0 ? 1 / ux : 0;
					const invUy = uy !== 0 ? 1 / uy : 0;
					for (let py = minY; py <= maxY; py++) {
						const ry = py + 0.5 - p0y;
						const rySq = ry * ry;
						const ry1 = py + 0.5 - p1y;
						const ry1Sq = ry1 * ry1;
						const ryUy = ry * uy;
						const ryUx = ry * ux;
						let pxStart = minX;
						let pxEnd = maxX;
						if (!isRound) {
							if (
								!computeStrokeRectRowSpan(
									p0x,
									ryUy,
									ryUx,
									ux,
									uy,
									invUx,
									invUy,
									alongMin,
									alongMax,
									halfW,
									minX,
									maxX,
								)
							) {
								continue;
							}
							pxStart = _strokeSpanLo;
							pxEnd = _strokeSpanHi;
						}
						const rowBase = py * w;
						for (let px = pxStart; px <= pxEnd; px++) {
							const pIdx = rowBase + px;
							if (clipMask && clipMask[pIdx] === 0) continue;
							if (isRound) {
								const cx = px + 0.5;
								const rx = cx - p0x;
								const along = rx * ux + ryUy;
								if (along < 0) {
									if (rx * rx + rySq > halfWSq) continue;
								} else if (along > len) {
									const rx1 = cx - p1x;
									if (rx1 * rx1 + ry1Sq > halfWSq) continue;
								} else {
									const perp = -rx * uy + ryUx;
									if (perp < -halfW || perp > halfW) continue;
								}
							}
							if (strokeOp === 'copy') {
								u32[pIdx] = packed;
							} else if (strokeOp === 'destination-out') {
								const dp = u32[pIdx];
								const da = dp >>> 24;
								if (da === 0) continue;
								if (effAlpha >= 1) {
									u32[pIdx] = 0;
								} else {
									const na = clampByte(da * invSrcA);
									u32[pIdx] = ((na << 24) | (dp & 0x00ffffff)) >>> 0;
								}
							} else if (strokeOp === 'destination-in') {
								const dp = u32[pIdx];
								const da = dp >>> 24;
								if (da === 0) continue;
								if (effAlpha <= 0) {
									u32[pIdx] = 0;
								} else if (effAlpha < 1) {
									const na = clampByte(da * effAlpha);
									u32[pIdx] = ((na << 24) | (dp & 0x00ffffff)) >>> 0;
								}
							} else if (strokeOp === 'destination-over') {
								if (effAlpha > 0) {
									const dp = u32[pIdx];
									const da = dp >>> 24;
									if (da === 255) continue;
									if (da === 0) {
										u32[pIdx] = packed;
									} else {
										const dstA = da / 255;
										const wSrc = effAlpha * (1 - dstA);
										const outA = wSrc + dstA;
										const r = clampByte((sr * wSrc + (dp & 255) * dstA) / outA);
										const g = clampByte(
											(sg * wSrc + ((dp >>> 8) & 255) * dstA) / outA,
										);
										const b = clampByte(
											(sb * wSrc + ((dp >>> 16) & 255) * dstA) / outA,
										);
										u32[pIdx] =
											((clampByte(outA * 255) << 24) |
												(b << 16) |
												(g << 8) |
												r) >>>
											0;
									}
								}
							} else if (strokeOp === 'source-in') {
								const dp = u32[pIdx];
								const da = dp >>> 24;
								if (da === 0 || effAlpha <= 0) {
									u32[pIdx] = 0;
								} else if (da === 255) {
									u32[pIdx] = packed;
								} else {
									const na = clampByte(effAlpha * da);
									u32[pIdx] = ((na << 24) | (packed & 0x00ffffff)) >>> 0;
								}
							} else if (strokeOp === 'source-out') {
								const dp = u32[pIdx];
								const da = dp >>> 24;
								if (da === 255 || effAlpha <= 0) {
									u32[pIdx] = 0;
								} else if (da === 0) {
									u32[pIdx] = packed;
								} else {
									const na = clampByte(effAlpha * (1 - da / 255) * 255);
									u32[pIdx] = ((na << 24) | (packed & 0x00ffffff)) >>> 0;
								}
							} else if (strokeOp === 'source-atop') {
								const dp = u32[pIdx];
								const da = dp >>> 24;
								if (da === 0) {
									u32[pIdx] = 0;
								} else if (effAlpha > 0) {
									const r = clampByte(srA + (dp & 255) * invSrcA);
									const g = clampByte(sgA + ((dp >>> 8) & 255) * invSrcA);
									const b = clampByte(sbA + ((dp >>> 16) & 255) * invSrcA);
									u32[pIdx] = ((da << 24) | (b << 16) | (g << 8) | r) >>> 0;
								}
							} else if (strokeOp === 'destination-atop') {
								if (effAlpha <= 0) {
									u32[pIdx] = 0;
								} else {
									const dp = u32[pIdx];
									const da = dp >>> 24;
									const saByte = packed & 0xff000000;
									if (da === 0) {
										u32[pIdx] = packed;
									} else if (da === 255) {
										u32[pIdx] = (saByte | (dp & 0x00ffffff)) >>> 0;
									} else {
										const dstA = da / 255;
										const invDstA = 1 - dstA;
										const r = clampByte(sr * invDstA + (dp & 255) * dstA);
										const g = clampByte(
											sg * invDstA + ((dp >>> 8) & 255) * dstA,
										);
										const b = clampByte(
											sb * invDstA + ((dp >>> 16) & 255) * dstA,
										);
										u32[pIdx] = (saByte | (b << 16) | (g << 8) | r) >>> 0;
									}
								}
							} else if (strokeOp === 'xor') {
								const dp = u32[pIdx];
								const da = dp >>> 24;
								if (effAlpha <= 0) {
									if (da === 0) u32[pIdx] = 0;
								} else if (da === 0) {
									u32[pIdx] = packed;
								} else if (da === 255) {
									u32[pIdx] =
										invSrcA <= 0
											? 0
											: ((clampByte(invSrcA * 255) << 24) |
													(dp & 0x00ffffff)) >>>
												0;
								} else {
									const dstA = da / 255;
									const wSrc = effAlpha * (1 - dstA);
									const wDst = dstA * invSrcA;
									const outA = clampUnit(wSrc + wDst);
									if (outA <= 0) {
										u32[pIdx] = 0;
									} else {
										const r = clampByte((sr * wSrc + (dp & 255) * wDst) / outA);
										const g = clampByte(
											(sg * wSrc + ((dp >>> 8) & 255) * wDst) / outA,
										);
										const b = clampByte(
											(sb * wSrc + ((dp >>> 16) & 255) * wDst) / outA,
										);
										u32[pIdx] =
											((clampByte(outA * 255) << 24) |
												(b << 16) |
												(g << 8) |
												r) >>>
											0;
									}
								}
							} else if (effAlpha > 0) {
								const dp = u32[pIdx];
								const da = dp >>> 24;
								if (da === 0) {
									u32[pIdx] = packed;
								} else if (da === 255) {
									const r = clampByte(srA + (dp & 255));
									const g = clampByte(sgA + ((dp >>> 8) & 255));
									const b = clampByte(sbA + ((dp >>> 16) & 255));
									u32[pIdx] = (0xff000000 | (b << 16) | (g << 8) | r) >>> 0;
								} else {
									const dstA = da / 255;
									const sumA = effAlpha + dstA;
									const outA = sumA > 1 ? 1 : sumA;
									const r = clampByte((srA + (dp & 255) * dstA) / outA);
									const g = clampByte((sgA + ((dp >>> 8) & 255) * dstA) / outA);
									const b = clampByte(
										(sbA + ((dp >>> 16) & 255) * dstA) / outA,
									);
									u32[pIdx] =
										((clampByte(outA * 255) << 24) |
											(b << 16) |
											(g << 8) |
											r) >>>
										0;
								}
							}
						}
					}
				}
				return;
			}
		}

		if (
			len > 0 &&
			IS_LITTLE_ENDIAN &&
			this._state.strokeStyle instanceof VirtualCanvasGradient
		) {
			if (
				this._rasterizeStrokeSegmentGrad(
					this._state.strokeStyle,
					p0,
					p1,
					len,
					ux,
					uy,
					halfW,
					cap,
					w,
					minX,
					maxX,
					minY,
					maxY,
					alpha,
					strokeOp,
					clipMask,
				)
			) {
				return;
			}
		}
		if (
			len > 0 &&
			IS_LITTLE_ENDIAN &&
			this._state.strokeStyle instanceof VirtualCanvasPattern
		) {
			if (
				this._rasterizeStrokeSegmentPat(
					this._state.strokeStyle,
					p0,
					p1,
					len,
					ux,
					uy,
					halfW,
					cap,
					w,
					minX,
					maxX,
					minY,
					maxY,
					alpha,
					strokeOp,
					clipMask,
				)
			) {
				return;
			}
		}

		for (let py = minY; py <= maxY; py++) {
			const cy = py + 0.5;
			for (let px = minX; px <= maxX; px++) {
				const pIdx = py * w + px;
				if (clipMask && clipMask[pIdx] === 0) continue;
				const cx = px + 0.5;
				let hit: boolean;
				if (len === 0) {
					const dx = cx - p0.x;
					const dy = cy - p0.y;
					hit = dx * dx + dy * dy <= halfW * halfW;
				} else {
					const rx = cx - p0.x;
					const ry = cy - p0.y;
					const along = rx * ux + ry * uy;
					const perp = Math.abs(-rx * uy + ry * ux);
					if (cap === 'round') {
						hit =
							pointToSegmentDistance(cx, cy, p0.x, p0.y, p1.x, p1.y) <= halfW;
					} else if (cap === 'square') {
						hit = along >= -halfW && along <= len + halfW && perp <= halfW;
					} else {
						hit = along >= 0 && along <= len && perp <= halfW;
					}
				}
				if (!hit) continue;
				const c = this._sampleStyle(
					this._state.strokeStyle,
					this._state.strokeColor,
					px,
					py,
				);
				this._blendPixel(pIdx * 4, c.r, c.g, c.b, c.a * alpha);
			}
		}
	}

	private _applyLineDash(
		segs: Array<[Point2D, Point2D]>,
		dash: number[],
		offset: number,
	): Array<[Point2D, Point2D]> {
		const patternLen = dash.reduce((acc, v) => acc + v, 0);
		if (patternLen <= 0) return segs;

		let pos = ((offset % patternLen) + patternLen) % patternLen;
		let dashIdx = 0;
		while (pos >= dash[dashIdx]) {
			pos -= dash[dashIdx];
			dashIdx = (dashIdx + 1) % dash.length;
		}
		let draw = dashIdx % 2 === 0;
		let rem = dash[dashIdx] - pos;

		const out: Array<[Point2D, Point2D]> = [];
		for (const [a, b] of segs) {
			const dx = b.x - a.x;
			const dy = b.y - a.y;
			const segLen = Math.sqrt(dx * dx + dy * dy);
			if (segLen === 0) continue;
			let walked = 0;
			while (walked < segLen) {
				const step = Math.min(rem, segLen - walked);
				const t0 = walked / segLen;
				const t1 = (walked + step) / segLen;
				if (draw) {
					out.push([
						{ x: a.x + dx * t0, y: a.y + dy * t0 },
						{ x: a.x + dx * t1, y: a.y + dy * t1 },
					]);
				}
				walked += step;
				rem -= step;
				if (rem <= 1e-9) {
					dashIdx = (dashIdx + 1) % dash.length;
					draw = dashIdx % 2 === 0;
					rem = dash[dashIdx];
				}
			}
		}
		return out;
	}
}

function pointToSegmentDistance(
	px: number,
	py: number,
	x0: number,
	y0: number,
	x1: number,
	y1: number,
): number {
	const dx = x1 - x0;
	const dy = y1 - y0;
	const lenSq = dx * dx + dy * dy;
	if (lenSq === 0) {
		const ex = px - x0;
		const ey = py - y0;
		return Math.sqrt(ex * ex + ey * ey);
	}
	const t = Math.max(0, Math.min(1, ((px - x0) * dx + (py - y0) * dy) / lenSq));
	const ex = px - (x0 + t * dx);
	const ey = py - (y0 + t * dy);
	return Math.sqrt(ex * ex + ey * ey);
}

function pointInSubpaths(
	subpaths: Subpath[],
	px: number,
	py: number,
	rule: VirtualCanvasFillRule,
): boolean {
	let winding = 0;
	let parity = 0;
	for (const sp of subpaths) {
		const pts = sp.points;
		if (pts.length < 2) continue;
		for (let i = 0; i < pts.length; i++) {
			const a = pts[i];
			const b = pts[(i + 1) % pts.length];
			if (a.y === b.y) continue;
			const dir = b.y > a.y ? 1 : -1;
			const y0 = dir === 1 ? a.y : b.y;
			const x0 = dir === 1 ? a.x : b.x;
			const y1 = dir === 1 ? b.y : a.y;
			const x1 = dir === 1 ? b.x : a.x;
			if (py >= y0 && py < y1) {
				const crossX = x0 + ((py - y0) / (y1 - y0)) * (x1 - x0);
				if (crossX > px) {
					winding += dir;
					parity ^= 1;
				}
			}
		}
	}
	return rule === 'evenodd' ? parity === 1 : winding !== 0;
}

// ---------------------------------------------------------------------------
// Pure TypeScript PNG Encoder + Base64
// ---------------------------------------------------------------------------

function adler32(bytes: Uint8Array): number {
	let a = 1;
	let b = 0;
	const len = bytes.length;
	let i = 0;
	while (i < len) {
		const end = Math.min(i + 5552, len);
		const end4 = end - 3;
		for (; i < end4; i += 4) {
			const b0 = bytes[i];
			const b1 = bytes[i + 1];
			const b2 = bytes[i + 2];
			const b3 = bytes[i + 3];
			b += (a << 2) + (b0 << 2) + b1 * 3 + (b2 << 1) + b3;
			a += b0 + b1 + b2 + b3;
		}
		for (; i < end; i++) {
			a += bytes[i];
			b += a;
		}
		a %= 65521;
		b %= 65521;
	}
	return ((b << 16) | a) >>> 0;
}

function writeU32BE(buf: Uint8Array, offset: number, value: number): void {
	const v = value >>> 0;
	buf[offset] = (v >>> 24) & 0xff;
	buf[offset + 1] = (v >>> 16) & 0xff;
	buf[offset + 2] = (v >>> 8) & 0xff;
	buf[offset + 3] = v & 0xff;
}

function makePngChunk(type: string, data: Uint8Array): Uint8Array {
	const chunk = new Uint8Array(12 + data.length);
	writeU32BE(chunk, 0, data.length);
	for (let i = 0; i < 4; i++) {
		chunk[4 + i] = type.charCodeAt(i);
	}
	chunk.set(data, 8);
	const crc = crc32(chunk.subarray(4, 8 + data.length));
	writeU32BE(chunk, 8 + data.length, crc);
	return chunk;
}

function reverseBits(code: number, bits: number): number {
	let rev = 0;
	for (let i = 0; i < bits; i++) {
		rev = (rev << 1) | ((code >>> i) & 1);
	}
	return rev;
}

// RFC 1951 section 3.2.6 fixed Huffman tables (pre-reversed for LSB-first bit packing).
const FIXED_LIT_CODE = new Uint16Array(288);
const FIXED_LIT_BITS = new Uint8Array(288);
for (let i = 0; i <= 143; i++) {
	FIXED_LIT_CODE[i] = reverseBits(0x30 + i, 8);
	FIXED_LIT_BITS[i] = 8;
}
for (let i = 144; i <= 255; i++) {
	FIXED_LIT_CODE[i] = reverseBits(0x190 + (i - 144), 9);
	FIXED_LIT_BITS[i] = 9;
}
for (let i = 256; i <= 279; i++) {
	FIXED_LIT_CODE[i] = reverseBits(i - 256, 7);
	FIXED_LIT_BITS[i] = 7;
}
for (let i = 280; i <= 287; i++) {
	FIXED_LIT_CODE[i] = reverseBits(0xc0 + (i - 280), 8);
	FIXED_LIT_BITS[i] = 8;
}

const FIXED_DIST_CODE = new Uint8Array(30);
for (let i = 0; i < 30; i++) {
	FIXED_DIST_CODE[i] = reverseBits(i, 5);
}

const LEN_BASE = [
	3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67,
	83, 99, 115, 131, 163, 195, 227, 258,
];
const LEN_EXTRA = [
	0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5,
	5, 5, 0,
];
const LEN_SYM = new Uint16Array(259);
const LEN_EXTRA_BITS = new Uint8Array(259);
const LEN_EXTRA_VAL = new Uint8Array(259);
for (let i = 0; i < LEN_BASE.length; i++) {
	const base = LEN_BASE[i];
	const extra = LEN_EXTRA[i];
	const count = i === LEN_BASE.length - 1 ? 1 : 1 << extra;
	for (let k = 0; k < count && base + k <= 258; k++) {
		LEN_SYM[base + k] = 257 + i;
		LEN_EXTRA_BITS[base + k] = extra;
		LEN_EXTRA_VAL[base + k] = k;
	}
}

const DIST_BASE = [
	1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769,
	1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577,
];

function zlibStore(raw: Uint8Array): Uint8Array {
	const maxBlock = 65535;
	const blockCount = Math.max(1, Math.ceil(raw.length / maxBlock));
	const totalLen = 2 + raw.length + blockCount * 5 + 4;
	const out = new Uint8Array(totalLen);
	let offset = 0;

	// Zlib header: CMF=0x78 (deflate, 32K window), FLG=0x01 (no dict, FCHECK).
	out[offset++] = 0x78;
	out[offset++] = 0x01;

	let srcPos = 0;
	for (let b = 0; b < blockCount; b++) {
		const isFinal = b === blockCount - 1 ? 1 : 0;
		const len = Math.min(maxBlock, raw.length - srcPos);
		const nlen = ~len & 0xffff;
		out[offset++] = isFinal; // BFINAL | BTYPE=00 (stored)
		out[offset++] = len & 0xff;
		out[offset++] = (len >>> 8) & 0xff;
		out[offset++] = nlen & 0xff;
		out[offset++] = (nlen >>> 8) & 0xff;
		out.set(raw.subarray(srcPos, srcPos + len), offset);
		offset += len;
		srcPos += len;
	}

	const checksum = adler32(raw);
	out[offset++] = (checksum >>> 24) & 0xff;
	out[offset++] = (checksum >>> 16) & 0xff;
	out[offset++] = (checksum >>> 8) & 0xff;
	out[offset] = checksum & 0xff;
	return out;
}

const ZLIB_WINDOW_SIZE = 32768;
const ZLIB_HASH_SIZE = 32768;
const ZLIB_HEAD_SCRATCH = new Int32Array(ZLIB_HASH_SIZE);
const ZLIB_PREV_SCRATCH = new Int32Array(ZLIB_WINDOW_SIZE);

function zlibDeflate(raw: Uint8Array): Uint8Array {
	const len = raw.length;
	if (len === 0) return zlibStore(raw);

	const WINDOW_SIZE = ZLIB_WINDOW_SIZE;
	const WINDOW_MASK = WINDOW_SIZE - 1;
	const MAX_CHAIN = 8;

	const head = ZLIB_HEAD_SCRATCH;
	const prev = ZLIB_PREV_SCRATCH;
	head.fill(-1);

	let out = new Uint8Array(Math.max(256, Math.min(len + 64, (len >>> 2) + 64)));
	let outLen = out.length;
	let outPos = 0;
	let bitBuf = 0b011;
	let bitLen = 3;
	const storedMax = 2 + len + Math.max(1, Math.ceil(len / 65535)) * 5 + 4;
	const bailAt = storedMax - 4;

	const growOut = (need: number) => {
		let nextCap = outLen * 2;
		while (nextCap < outPos + need) nextCap *= 2;
		const next = new Uint8Array(nextCap);
		next.set(out.subarray(0, outPos));
		out = next;
		outLen = nextCap;
	};

	// Zlib header: CMF=0x78 (deflate, 32K window), FLG=0x01 (no dict, FCHECK).
	out[outPos++] = 0x78;
	out[outPos++] = 0x01;

	// Single final fixed-Huffman DEFLATE block: BFINAL=1, BTYPE=01 (seeded above).

	let nextCheck = 1024;
	let pos = 0;
	while (pos < len) {
		if (outPos >= bailAt) return zlibStore(raw);
		if (pos >= nextCheck) {
			if (outPos >= pos + (pos >>> 5) + 16) return zlibStore(raw);
			nextCheck = pos + 1024;
		}
		let bestLen = 0;
		let bestDist = 0;

		if (pos + 2 < len) {
			const b0 = raw[pos];
			const b1 = raw[pos + 1];
			const b2 = raw[pos + 2];
			const h = Math.imul((b0 << 16) | (b1 << 8) | b2, 2654435761) >>> 17;
			let cand = head[h];
			prev[pos & WINDOW_MASK] = cand;
			head[h] = pos;

			const maxLen = Math.min(258, len - pos);
			let steps = 0;
			while (cand >= 0 && pos - cand <= WINDOW_SIZE && steps < MAX_CHAIN) {
				steps++;
				if (
					(bestLen < 3 || raw[cand + bestLen] === raw[pos + bestLen]) &&
					raw[cand] === b0 &&
					raw[cand + 1] === b1 &&
					raw[cand + 2] === b2
				) {
					let m = 3;
					const maxLen8 = maxLen - 7;
					while (m < maxLen8) {
						if (raw[cand + m] !== raw[pos + m]) break;
						if (raw[cand + m + 1] !== raw[pos + m + 1]) {
							m += 1;
							break;
						}
						if (raw[cand + m + 2] !== raw[pos + m + 2]) {
							m += 2;
							break;
						}
						if (raw[cand + m + 3] !== raw[pos + m + 3]) {
							m += 3;
							break;
						}
						if (raw[cand + m + 4] !== raw[pos + m + 4]) {
							m += 4;
							break;
						}
						if (raw[cand + m + 5] !== raw[pos + m + 5]) {
							m += 5;
							break;
						}
						if (raw[cand + m + 6] !== raw[pos + m + 6]) {
							m += 6;
							break;
						}
						if (raw[cand + m + 7] !== raw[pos + m + 7]) {
							m += 7;
							break;
						}
						m += 8;
					}
					if (m >= maxLen8) {
						while (m < maxLen && raw[cand + m] === raw[pos + m]) {
							m++;
						}
					}
					if (m > bestLen) {
						bestLen = m;
						bestDist = pos - cand;
						if (bestLen === maxLen) break;
					}
				}
				const nextCand = prev[cand & WINDOW_MASK];
				if (nextCand >= cand) break;
				cand = nextCand;
			}
		}

		if (bestLen >= 3) {
			const lSym = LEN_SYM[bestLen];
			bitBuf |= FIXED_LIT_CODE[lSym] << bitLen;
			bitLen += FIXED_LIT_BITS[lSym];
			if (bitLen >= 8) {
				if (outPos + 4 > outLen) growOut(4);
				while (bitLen >= 8) {
					out[outPos++] = bitBuf & 0xff;
					bitBuf >>>= 8;
					bitLen -= 8;
				}
			}
			const lExtra = LEN_EXTRA_BITS[bestLen];
			if (lExtra > 0) {
				bitBuf |= LEN_EXTRA_VAL[bestLen] << bitLen;
				bitLen += lExtra;
				if (bitLen >= 8) {
					if (outPos + 4 > outLen) growOut(4);
					while (bitLen >= 8) {
						out[outPos++] = bitBuf & 0xff;
						bitBuf >>>= 8;
						bitLen -= 8;
					}
				}
			}

			let dSym: number;
			let dExtra: number;
			if (bestDist <= 4) {
				dSym = bestDist - 1;
				dExtra = 0;
			} else {
				const d = bestDist - 1;
				const msb = 31 - Math.clz32(d);
				dExtra = msb - 1;
				dSym = (dExtra + 1) * 2 + ((d >>> dExtra) & 1);
			}
			bitBuf |= FIXED_DIST_CODE[dSym] << bitLen;
			bitLen += 5;
			if (bitLen >= 8) {
				if (outPos + 4 > outLen) growOut(4);
				while (bitLen >= 8) {
					out[outPos++] = bitBuf & 0xff;
					bitBuf >>>= 8;
					bitLen -= 8;
				}
			}
			if (dExtra > 0) {
				bitBuf |= (bestDist - DIST_BASE[dSym]) << bitLen;
				bitLen += dExtra;
				if (bitLen >= 8) {
					if (outPos + 4 > outLen) growOut(4);
					while (bitLen >= 8) {
						out[outPos++] = bitBuf & 0xff;
						bitBuf >>>= 8;
						bitLen -= 8;
					}
				}
			}

			// Insert intermediate hash positions for short matches so nearby
			// patterns are still found; skip on long runs for O(n) speed.
			if (bestLen <= 16) {
				const endInsert = Math.min(pos + bestLen, len - 2);
				for (let p = pos + 1; p < endInsert; p++) {
					const h =
						Math.imul(
							(raw[p] << 16) | (raw[p + 1] << 8) | raw[p + 2],
							2654435761,
						) >>> 17;
					prev[p & WINDOW_MASK] = head[h];
					head[h] = p;
				}
			}
			pos += bestLen;
		} else {
			const lit = raw[pos];
			bitBuf |= FIXED_LIT_CODE[lit] << bitLen;
			bitLen += FIXED_LIT_BITS[lit];
			if (bitLen >= 8) {
				if (outPos + 4 > outLen) growOut(4);
				while (bitLen >= 8) {
					out[outPos++] = bitBuf & 0xff;
					bitBuf >>>= 8;
					bitLen -= 8;
				}
			}
			pos++;
		}
	}

	// End-of-block symbol (256).
	bitBuf |= FIXED_LIT_CODE[256] << bitLen;
	bitLen += FIXED_LIT_BITS[256];
	if (bitLen >= 8) {
		if (outPos + 4 > outLen) growOut(4);
		while (bitLen >= 8) {
			out[outPos++] = bitBuf & 0xff;
			bitBuf >>>= 8;
			bitLen -= 8;
		}
	}
	if (bitLen > 0) {
		if (outPos + 1 > outLen) growOut(1);
		out[outPos++] = bitBuf & 0xff;
	}

	// Fall back to stored blocks if incompressible data expanded past stored size.
	if (outPos >= bailAt) {
		return zlibStore(raw);
	}

	if (outPos + 4 > outLen) growOut(4);
	const checksum = adler32(raw);
	out[outPos++] = (checksum >>> 24) & 0xff;
	out[outPos++] = (checksum >>> 16) & 0xff;
	out[outPos++] = (checksum >>> 8) & 0xff;
	out[outPos++] = checksum & 0xff;
	return out.subarray(0, outPos);
}

const PNG_SIGNATURE = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
const EMPTY_BYTES = new Uint8Array(0);

export function encodeRgbaToPng(
	width: number,
	height: number,
	rgba: Uint8ClampedArray,
): Uint8Array {
	const signature = PNG_SIGNATURE;

	const ihdrData = new Uint8Array(13);
	writeU32BE(ihdrData, 0, width);
	writeU32BE(ihdrData, 4, height);
	ihdrData[8] = 8; // bit depth
	ihdrData[9] = 6; // color type RGBA
	ihdrData[10] = 0; // compression
	ihdrData[11] = 0; // filter
	ihdrData[12] = 0; // interlace
	const ihdr = makePngChunk('IHDR', ihdrData);

	const rowBytes = width * 4;
	const rawScanlines = new Uint8Array(height * (rowBytes + 1));
	for (let y = 0; y < height; y++) {
		const dstRow = y * (rowBytes + 1);
		rawScanlines[dstRow] = 0; // filter type None
		const srcRow = y * rowBytes;
		rawScanlines.set(rgba.subarray(srcRow, srcRow + rowBytes), dstRow + 1);
	}
	const idat = makePngChunk('IDAT', zlibDeflate(rawScanlines));
	const iend = makePngChunk('IEND', EMPTY_BYTES);

	const png = new Uint8Array(
		signature.length + ihdr.length + idat.length + iend.length,
	);
	let pos = 0;
	png.set(signature, pos);
	pos += signature.length;
	png.set(ihdr, pos);
	pos += ihdr.length;
	png.set(idat, pos);
	pos += idat.length;
	png.set(iend, pos);
	return png;
}

// ---------------------------------------------------------------------------
// HTMLCanvasElement & OffscreenCanvas
// ---------------------------------------------------------------------------

function normalizeCanvasDim(value: number): number {
	const n = Number(value);
	return Number.isFinite(n) && n > 0 ? Math.trunc(n) : 0;
}

export class VirtualOffscreenCanvas implements VirtualCanvasPixelSource {
	get [Symbol.toStringTag](): string {
		return 'OffscreenCanvas';
	}

	private _width: number;
	private _height: number;
	private _pixels: Uint8ClampedArray;
	private _ctx2d: VirtualCanvasRenderingContext2D | null = null;

	constructor(width: number, height: number) {
		this._width = normalizeCanvasDim(width);
		this._height = normalizeCanvasDim(height);
		this._pixels = new Uint8ClampedArray(this._width * this._height * 4);
	}

	get width(): number {
		return this._width;
	}

	set width(value: number) {
		const n = normalizeCanvasDim(value);
		this._width = n;
		const byteLen = this._width * this._height * 4;
		if (this._pixels.byteLength === byteLen) {
			this._pixels.fill(0);
		} else {
			this._pixels = new Uint8ClampedArray(byteLen);
		}
		this._ctx2d?._resetOnResize();
	}

	get height(): number {
		return this._height;
	}

	set height(value: number) {
		const n = normalizeCanvasDim(value);
		this._height = n;
		const byteLen = this._width * this._height * 4;
		if (this._pixels.byteLength === byteLen) {
			this._pixels.fill(0);
		} else {
			this._pixels = new Uint8ClampedArray(byteLen);
		}
		this._ctx2d?._resetOnResize();
	}

	getPixelBuffer(): Uint8ClampedArray {
		return this._pixels;
	}

	getContext(
		contextId: '2d',
		options?: Partial<VirtualContext2DAttributes>,
	): VirtualCanvasRenderingContext2D;
	getContext(
		contextId: string,
		options?: Partial<VirtualContext2DAttributes>,
	): VirtualCanvasRenderingContext2D | null;
	getContext(
		contextId: string,
		options?: Partial<VirtualContext2DAttributes>,
	): VirtualCanvasRenderingContext2D | null {
		if (contextId !== '2d') return null;
		if (!this._ctx2d) {
			this._ctx2d = new VirtualCanvasRenderingContext2D(this, options);
		}
		return this._ctx2d;
	}

	toDataURL(type = 'image/png', _quality?: number): string {
		if (this._width === 0 || this._height === 0) {
			return 'data:,';
		}
		const mime = type === 'image/png' ? 'image/png' : 'image/png';
		const png = encodeRgbaToPng(this._width, this._height, this._pixels);
		return `data:${mime};base64,${encodeBase64(png)}`;
	}

	async convertToBlob(options?: {
		type?: string;
		quality?: number;
	}): Promise<Blob> {
		if (this._width === 0 || this._height === 0) {
			throw createDomError(
				'The source width or height is zero.',
				'InvalidStateError',
			);
		}
		const mime = options?.type === 'image/png' ? 'image/png' : 'image/png';
		const png = encodeRgbaToPng(this._width, this._height, this._pixels);
		const copy = new Uint8Array(png.byteLength);
		copy.set(png);
		return new Blob([copy.buffer], { type: mime });
	}

	transferToImageBitmap(): VirtualImageBitmap {
		const bitmap = new VirtualImageBitmap(
			this._width,
			this._height,
			this._pixels,
		);
		this._pixels.fill(0);
		return bitmap;
	}
}

export class VirtualHTMLCanvasElement implements VirtualCanvasPixelSource {
	get [Symbol.toStringTag](): string {
		return 'HTMLCanvasElement';
	}

	readonly tagName = 'CANVAS';
	private _width: number;
	private _height: number;
	private _pixels: Uint8ClampedArray;
	private _ctx2d: VirtualCanvasRenderingContext2D | null = null;
	private _transferred = false;

	constructor(width = 300, height = 150) {
		this._width = normalizeCanvasDim(width);
		this._height = normalizeCanvasDim(height);
		this._pixels = new Uint8ClampedArray(this._width * this._height * 4);
	}

	get width(): number {
		return this._width;
	}

	set width(value: number) {
		const n = normalizeCanvasDim(value);
		this._width = n;
		const byteLen = this._width * this._height * 4;
		if (this._pixels.byteLength === byteLen) {
			this._pixels.fill(0);
		} else {
			this._pixels = new Uint8ClampedArray(byteLen);
		}
		this._ctx2d?._resetOnResize();
	}

	get height(): number {
		return this._height;
	}

	set height(value: number) {
		const n = normalizeCanvasDim(value);
		this._height = n;
		const byteLen = this._width * this._height * 4;
		if (this._pixels.byteLength === byteLen) {
			this._pixels.fill(0);
		} else {
			this._pixels = new Uint8ClampedArray(byteLen);
		}
		this._ctx2d?._resetOnResize();
	}

	getPixelBuffer(): Uint8ClampedArray {
		return this._pixels;
	}

	getContext(
		contextId: '2d',
		options?: Partial<VirtualContext2DAttributes>,
	): VirtualCanvasRenderingContext2D;
	getContext(
		contextId: string,
		options?: Partial<VirtualContext2DAttributes>,
	): VirtualCanvasRenderingContext2D | null;
	getContext(
		contextId: string,
		options?: Partial<VirtualContext2DAttributes>,
	): VirtualCanvasRenderingContext2D | null {
		if (this._transferred) {
			throw new DOMException(
				'Cannot get context after transferControlToOffscreen',
				'InvalidStateError',
			);
		}
		if (contextId !== '2d') return null;
		if (!this._ctx2d) {
			this._ctx2d = new VirtualCanvasRenderingContext2D(this, options);
		}
		return this._ctx2d;
	}

	toDataURL(type = 'image/png', _quality?: number): string {
		if (this._width === 0 || this._height === 0) {
			return 'data:,';
		}
		const mime = type === 'image/png' ? 'image/png' : 'image/png';
		const png = encodeRgbaToPng(this._width, this._height, this._pixels);
		return `data:${mime};base64,${encodeBase64(png)}`;
	}

	toBlob(
		callback: (blob: Blob | null) => void,
		type = 'image/png',
		_quality?: number,
	): void {
		if (this._width === 0 || this._height === 0) {
			callback(null);
			return;
		}
		const mime = type === 'image/png' ? 'image/png' : 'image/png';
		const png = encodeRgbaToPng(this._width, this._height, this._pixels);
		const copy = new Uint8Array(png.byteLength);
		copy.set(png);
		callback(new Blob([copy.buffer], { type: mime }));
	}

	convertToBlob(options?: { type?: string; quality?: number }): Promise<Blob> {
		const mime = options?.type === 'image/png' ? 'image/png' : 'image/png';
		const png = encodeRgbaToPng(this._width, this._height, this._pixels);
		const copy = new Uint8Array(png.byteLength);
		copy.set(png);
		return Promise.resolve(new Blob([copy.buffer], { type: mime }));
	}

	transferToImageBitmap(): VirtualImageBitmap {
		return new VirtualImageBitmap(this._width, this._height, this._pixels);
	}

	transferControlToOffscreen(): VirtualOffscreenCanvas {
		if (this._transferred || this._ctx2d) {
			if (typeof DOMException === 'function') {
				throw new DOMException(
					'Cannot transfer control from a canvas that already has a context or was transferred',
					'InvalidStateError',
				);
			}
			const err = new Error(
				'Cannot transfer control from a canvas that already has a context or was transferred',
			);
			err.name = 'InvalidStateError';
			throw err;
		}
		this._transferred = true;
		return new VirtualOffscreenCanvas(this._width, this._height);
	}
}

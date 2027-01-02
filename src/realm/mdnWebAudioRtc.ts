// Spec-faithful virtual WebAudio and WebRTC/Media APIs for isolated realms.
// Zero side effects on import, pure TypeScript, no host global mutations.

// ---------------------------------------------------------------------------
// 1. Internal DOMException, Event, EventTarget, and ID helpers
// ---------------------------------------------------------------------------

const DETUNE_SCALE = Math.LN2 / 1200;
function detuneToRatio(detune: number): number {
	return detune === 0 ? 1 : Math.exp(detune * DETUNE_SCALE);
}

function domExceptionCode(name: string): number {
	switch (name) {
		case 'IndexSizeError':
			return 1;
		case 'NotFoundError':
			return 8;
		case 'NotSupportedError':
			return 9;
		case 'InvalidStateError':
			return 11;
		case 'SyntaxError':
			return 12;
		case 'InvalidModificationError':
			return 13;
		case 'InvalidAccessError':
			return 15;
		case 'SecurityError':
			return 18;
		case 'NetworkError':
			return 19;
		case 'AbortError':
			return 20;
		case 'DataCloneError':
			return 25;
		default:
			return 0;
	}
}

export class VirtualAudioRtcDOMException extends Error {
	readonly code: number;

	constructor(message = '', name = 'Error') {
		super(message);
		this.name = name;
		this.code = domExceptionCode(name);
	}
}

export interface VirtualAudioRtcEventInit {
	bubbles?: boolean;
	cancelable?: boolean;
	composed?: boolean;
}

export class VirtualAudioRtcEvent {
	readonly type: string;
	readonly bubbles: boolean;
	readonly cancelable: boolean;
	readonly composed: boolean;
	readonly isTrusted: boolean = false;
	readonly timeStamp: number;
	target: unknown = null;
	currentTarget: unknown = null;
	defaultPrevented = false;
	_stopImmediatePropagation = false;

	constructor(type: string, init: VirtualAudioRtcEventInit | null = {}) {
		const opts = init ?? {};
		this.type = String(type);
		this.bubbles = Boolean(opts.bubbles);
		this.cancelable = Boolean(opts.cancelable);
		this.composed = Boolean(opts.composed);
		this.timeStamp = Date.now();
	}

	preventDefault(): void {
		if (this.cancelable) {
			this.defaultPrevented = true;
		}
	}

	stopPropagation(): void {
		// No DOM tree propagation in virtual media/audio targets.
	}

	stopImmediatePropagation(): void {
		this._stopImmediatePropagation = true;
	}
}

export type VirtualEventListenerCallback =
	| ((event: VirtualAudioRtcEvent) => void)
	| { handleEvent(event: VirtualAudioRtcEvent): void };

interface ListenerEntry {
	callback: VirtualEventListenerCallback;
	once: boolean;
}

export class VirtualAudioRtcEventTarget {
	readonly #listeners = new Map<string, ListenerEntry[]>();

	addEventListener(
		type: string,
		callback: VirtualEventListenerCallback | null | undefined,
		options?:
			boolean | { once?: boolean; capture?: boolean; signal?: AbortSignal },
	): void {
		if (!callback) return;
		const signal =
			typeof options === 'object' && options !== null
				? options.signal
				: undefined;
		if (signal?.aborted) return;
		const key = String(type);
		const once =
			typeof options === 'object' && options !== null
				? Boolean(options.once)
				: false;
		let list = this.#listeners.get(key);
		if (!list) {
			list = [];
			this.#listeners.set(key, list);
		}
		if (list.some((entry) => entry.callback === callback)) {
			return;
		}
		list.push({ callback, once });
		if (signal) {
			signal.addEventListener(
				'abort',
				() => {
					this.removeEventListener(key, callback);
				},
				{ once: true },
			);
		}
	}

	removeEventListener(
		type: string,
		callback: VirtualEventListenerCallback | null | undefined,
	): void {
		if (!callback) return;
		const key = String(type);
		const list = this.#listeners.get(key);
		if (!list) return;
		const idx = list.findIndex((entry) => entry.callback === callback);
		if (idx !== -1) {
			list.splice(idx, 1);
		}
	}

	dispatchEvent(event: VirtualAudioRtcEvent): boolean {
		event.target = this;
		event.currentTarget = this;
		event._stopImmediatePropagation = false;

		try {
			const handlerKey = `on${event.type}`;
			const propHandler = (this as unknown as Record<string, unknown>)[
				handlerKey
			];
			if (typeof propHandler === 'function') {
				(propHandler as (ev: VirtualAudioRtcEvent) => void).call(this, event);
			}

			if (!event._stopImmediatePropagation) {
				const list = this.#listeners.get(event.type);
				if (list && list.length > 0) {
					const single = list.length === 1;
					const snapshot = single ? list : list.slice();
					const snapLen = single ? 1 : snapshot.length;
					for (let i = 0; i < snapLen; i++) {
						const entry = snapshot[i];
						if (entry.once) {
							this.removeEventListener(event.type, entry.callback);
						}
						if (typeof entry.callback === 'function') {
							entry.callback.call(this, event);
						} else if (typeof entry.callback.handleEvent === 'function') {
							entry.callback.handleEvent(event);
						}
						if (event._stopImmediatePropagation) {
							break;
						}
					}
				}
			}
		} finally {
			event._stopImmediatePropagation = false;
		}

		return !event.defaultPrevented;
	}
}

let virtualIdCounter = 0;
const HEX2: string[] = new Array(256);
for (let i = 0; i < 256; i++)
	HEX2[i] = '0123456789abcdef'[i >>> 4]! + '0123456789abcdef'[i & 15]!;

function hex4(v: number): string {
	return HEX2[(v >>> 8) & 0xff] + HEX2[v & 0xff];
}

function hex6(v: number): string {
	return HEX2[(v >>> 16) & 0xff] + HEX2[(v >>> 8) & 0xff] + HEX2[v & 0xff];
}

function hex8(v: number): string {
	return (
		HEX2[(v >>> 24) & 0xff] +
		HEX2[(v >>> 16) & 0xff] +
		HEX2[(v >>> 8) & 0xff] +
		HEX2[v & 0xff]
	);
}

function generateVirtualUuid(): string {
	virtualIdCounter += 1;
	const n = virtualIdCounter;
	const r1 = Math.floor(Math.random() * 0xffffffff) >>> 0;
	const r2 = Math.floor(Math.random() * 0xffff) >>> 0;
	const r3 = 0x4000 | (Math.floor(Math.random() * 0x0fff) & 0x0fff);
	const r4 = 0x8000 | (Math.floor(Math.random() * 0x3fff) & 0x3fff);
	const r5b = Math.floor(Math.random() * 0xffffff) >>> 0;
	return (
		hex8(r1) +
		'-' +
		hex4(r2) +
		'-' +
		hex4(r3) +
		'-' +
		hex4(r4) +
		'-' +
		hex6(n) +
		hex6(r5b)
	);
}

function cloneBytes(data: ArrayBuffer | ArrayBufferView): Uint8Array {
	const out = new Uint8Array(data.byteLength);
	out.set(
		data instanceof ArrayBuffer
			? new Uint8Array(data)
			: new Uint8Array(data.buffer, data.byteOffset, data.byteLength),
	);
	return out;
}

let cachedUtf8Encoder: TextEncoder | null | undefined;
let cachedUtf8Decoder: TextDecoder | null | undefined;

function getUtf8Encoder(): TextEncoder | null {
	if (cachedUtf8Encoder !== undefined) return cachedUtf8Encoder;
	cachedUtf8Encoder =
		typeof TextEncoder === 'function' ? new TextEncoder() : null;
	return cachedUtf8Encoder;
}

function getUtf8Decoder(): TextDecoder | null {
	if (cachedUtf8Decoder !== undefined) return cachedUtf8Decoder;
	cachedUtf8Decoder =
		typeof TextDecoder === 'function' ? new TextDecoder('utf-8') : null;
	return cachedUtf8Decoder;
}

function encodeUtf8Bytes(text: string): Uint8Array {
	const enc = getUtf8Encoder();
	if (enc !== null) return enc.encode(text);
	const out: number[] = [];
	for (let i = 0; i < text.length; i++) {
		let cp = text.charCodeAt(i);
		if (cp >= 0xd800 && cp <= 0xdbff && i + 1 < text.length) {
			const low = text.charCodeAt(i + 1);
			if (low >= 0xdc00 && low <= 0xdfff) {
				cp = 0x10000 + ((cp - 0xd800) << 10) + (low - 0xdc00);
				i += 1;
			}
		}
		if (cp <= 0x7f) {
			out.push(cp);
		} else if (cp <= 0x7ff) {
			out.push(0xc0 | (cp >> 6), 0x80 | (cp & 0x3f));
		} else if (cp <= 0xffff) {
			out.push(
				0xe0 | (cp >> 12),
				0x80 | ((cp >> 6) & 0x3f),
				0x80 | (cp & 0x3f),
			);
		} else {
			out.push(
				0xf0 | (cp >> 18),
				0x80 | ((cp >> 12) & 0x3f),
				0x80 | ((cp >> 6) & 0x3f),
				0x80 | (cp & 0x3f),
			);
		}
	}
	return new Uint8Array(out);
}

function decodeUtf8Bytes(bytes: Uint8Array): string {
	const dec = getUtf8Decoder();
	if (dec !== null) return dec.decode(bytes);
	let out = '';
	let i = 0;
	while (i < bytes.length) {
		const b0 = bytes[i++];
		if (b0 < 0x80) {
			out += String.fromCharCode(b0);
		} else if ((b0 & 0xe0) === 0xc0 && i < bytes.length) {
			const b1 = bytes[i++];
			out += String.fromCharCode(((b0 & 0x1f) << 6) | (b1 & 0x3f));
		} else if ((b0 & 0xf0) === 0xe0 && i + 1 < bytes.length) {
			const b1 = bytes[i++];
			const b2 = bytes[i++];
			out += String.fromCharCode(
				((b0 & 0x0f) << 12) | ((b1 & 0x3f) << 6) | (b2 & 0x3f),
			);
		} else if ((b0 & 0xf8) === 0xf0 && i + 2 < bytes.length) {
			const b1 = bytes[i++];
			const b2 = bytes[i++];
			const b3 = bytes[i++];
			const cp =
				((b0 & 0x07) << 18) |
				((b1 & 0x3f) << 12) |
				((b2 & 0x3f) << 6) |
				(b3 & 0x3f);
			const offset = cp - 0x10000;
			out += String.fromCharCode(
				0xd800 + (offset >> 10),
				0xdc00 + (offset & 0x3ff),
			);
		} else {
			out += '\ufffd';
		}
	}
	return out;
}

// ---------------------------------------------------------------------------
// 2. WebAudio: VirtualAudioParam
// ---------------------------------------------------------------------------

export type VirtualAutomationRate = 'a-rate' | 'k-rate';

type ParamEventKind =
	'setValue' | 'linearRamp' | 'exponentialRamp' | 'setTarget' | 'setValueCurve';

interface ParamAutomationEvent {
	kind: ParamEventKind;
	time: number;
	value: number;
	timeConstant?: number;
	duration?: number;
	values?: Float32Array;
}

const FLOAT32_MAX = 3.4028234663852886e38;

let nextAudioContextId = 1;
let nextAudioNodeId = 1;
let nextAudioBufferId = 1;

export interface VirtualAudioParamMutation {
	value: number;
	method: string;
	time?: number;
	timeConstant?: number;
}

export class VirtualAudioParam {
	readonly defaultValue: number;
	readonly minValue: number;
	readonly maxValue: number;
	#automationRate: VirtualAutomationRate;
	#value: number;
	#events: ParamAutomationEvent[] = [];
	#onMutate?: (info: VirtualAudioParamMutation) => void;

	constructor(
		defaultValue: number,
		minValue = -FLOAT32_MAX,
		maxValue = FLOAT32_MAX,
		automationRate: VirtualAutomationRate = 'a-rate',
		onMutate?: (info: VirtualAudioParamMutation) => void,
	) {
		this.defaultValue = defaultValue;
		this.minValue = minValue;
		this.maxValue = maxValue;
		this.#automationRate = automationRate;
		this.#value = this.#clamp(defaultValue);
		this.#onMutate = onMutate;
	}

	/** @internal */
	_setOnMutate(onMutate?: (info: VirtualAudioParamMutation) => void): void {
		this.#onMutate = onMutate;
	}

	get automationRate(): VirtualAutomationRate {
		return this.#automationRate;
	}

	set automationRate(rate: VirtualAutomationRate) {
		const r = String(rate);
		if (r !== 'a-rate' && r !== 'k-rate') {
			throw new TypeError(`Invalid automationRate: ${r}`);
		}
		this.#automationRate = r;
	}

	get value(): number {
		return this.#value;
	}

	set value(next: number) {
		const num = Number(next);
		if (!Number.isFinite(num)) return;
		this.#value = this.#clamp(num);
		this.#onMutate?.({ value: this.#value, method: 'value' });
	}

	setValueAtTime(value: number, startTime: number): this {
		const num = Number(value);
		if (!Number.isFinite(num)) {
			throw new TypeError('setValueAtTime value must be finite');
		}
		this.#assertNonNegativeTime(startTime, 'startTime');
		const clamped = this.#clamp(num);
		this.#insertEvent({
			kind: 'setValue',
			time: startTime,
			value: clamped,
		});
		this.#onMutate?.({
			value: clamped,
			method: 'setValueAtTime',
			time: startTime,
		});
		return this;
	}

	linearRampToValueAtTime(value: number, endTime: number): this {
		const num = Number(value);
		if (!Number.isFinite(num)) {
			throw new TypeError('linearRampToValueAtTime value must be finite');
		}
		this.#assertNonNegativeTime(endTime, 'endTime');
		const clamped = this.#clamp(num);
		this.#insertEvent({
			kind: 'linearRamp',
			time: endTime,
			value: clamped,
		});
		this.#onMutate?.({
			value: clamped,
			method: 'linearRampToValueAtTime',
			time: endTime,
		});
		return this;
	}

	exponentialRampToValueAtTime(value: number, endTime: number): this {
		this.#assertNonNegativeTime(endTime, 'endTime');
		const num = Number(value);
		if (!Number.isFinite(num) || num === 0) {
			throw new RangeError(
				'exponentialRampToValueAtTime value must be finite and non-zero',
			);
		}
		const clamped = this.#clamp(num);
		this.#insertEvent({
			kind: 'exponentialRamp',
			time: endTime,
			value: clamped,
		});
		this.#onMutate?.({
			value: clamped,
			method: 'exponentialRampToValueAtTime',
			time: endTime,
		});
		return this;
	}

	setTargetAtTime(
		target: number,
		startTime: number,
		timeConstant: number,
	): this {
		const num = Number(target);
		if (!Number.isFinite(num)) {
			throw new TypeError('setTargetAtTime target must be finite');
		}
		this.#assertNonNegativeTime(startTime, 'startTime');
		if (!Number.isFinite(timeConstant) || timeConstant < 0) {
			throw new RangeError('timeConstant must be non-negative');
		}
		const clamped = this.#clamp(num);
		this.#insertEvent({
			kind: 'setTarget',
			time: startTime,
			value: clamped,
			timeConstant,
		});
		this.#onMutate?.({
			value: clamped,
			method: 'setTargetAtTime',
			time: startTime,
			timeConstant,
		});
		return this;
	}

	setValueCurveAtTime(
		values: Float32Array | readonly number[],
		startTime: number,
		duration: number,
	): this {
		this.#assertNonNegativeTime(startTime, 'startTime');
		if (!Number.isFinite(duration) || duration <= 0) {
			throw new RangeError('duration must be positive');
		}
		if (!values || values.length < 2) {
			throw new VirtualAudioRtcDOMException(
				'values array must contain at least 2 elements',
				'InvalidStateError',
			);
		}
		const len = values.length;
		const curve = new Float32Array(len);
		for (let i = 0; i < len; i++) {
			const v = values[i];
			curve[i] = v;
			if (!Number.isFinite(curve[i])) {
				throw new TypeError('setValueCurveAtTime values must be finite');
			}
		}
		this.#insertEvent({
			kind: 'setValueCurve',
			time: startTime,
			value: this.#clamp(curve[curve.length - 1]),
			duration,
			values: curve,
		});
		return this;
	}

	cancelScheduledValues(cancelTime: number): this {
		this.#assertNonNegativeTime(cancelTime, 'cancelTime');
		const events = this.#events;
		const len = events.length;
		if (len > 0) {
			let keep = 0;
			for (let i = 0; i < len; i++) {
				if (events[i].time < cancelTime) keep++;
			}
			if (keep === 0) {
				events.length = 0;
			} else if (keep < len) {
				const next = new Array<ParamAutomationEvent>(keep);
				let w = 0;
				for (let i = 0; i < len; i++) {
					const ev = events[i];
					if (ev.time < cancelTime) next[w++] = ev;
				}
				this.#events = next;
			}
		}
		this.#onMutate?.({
			value: this.#value,
			method: 'cancelScheduledValues',
			time: cancelTime,
		});
		return this;
	}

	cancelAndHoldAtTime(cancelTime: number): this {
		this.#assertNonNegativeTime(cancelTime, 'cancelTime');
		const heldValue = this._getValueAtTime(cancelTime);
		const kept: ParamAutomationEvent[] = [];
		for (const ev of this.#events) {
			if (ev.time >= cancelTime) continue;
			if (
				ev.kind === 'setValueCurve' &&
				ev.duration !== undefined &&
				ev.values &&
				ev.time + ev.duration > cancelTime
			) {
				const clippedDuration = cancelTime - ev.time;
				if (clippedDuration > 0) {
					const fraction = clippedDuration / ev.duration;
					const newLen = Math.max(2, Math.round(ev.values.length * fraction));
					const clipped = new Float32Array(newLen);
					for (let i = 0; i < newLen; i++) {
						const t = ev.time + (i / (newLen - 1)) * clippedDuration;
						const norm = (t - ev.time) / ev.duration;
						const scaled = norm * (ev.values.length - 1);
						const lo = Math.floor(scaled);
						const hi = Math.min(ev.values.length - 1, lo + 1);
						const frac = scaled - lo;
						clipped[i] = ev.values[lo] + (ev.values[hi] - ev.values[lo]) * frac;
					}
					clipped[newLen - 1] = heldValue;
					kept.push({
						...ev,
						duration: clippedDuration,
						values: clipped,
						value: heldValue,
					});
				}
				continue;
			}
			kept.push(ev);
		}
		this.#events = kept;
		this.#insertEvent({
			kind: 'setValue',
			time: cancelTime,
			value: heldValue,
		});
		return this;
	}

	/** @internal */
	_hasEvents(): boolean {
		return this.#events.length > 0;
	}

	/** @internal */
	_getValueAtTime(time: number): number {
		if (this.#events.length === 0) {
			return this.#value;
		}
		let current = this.#value;
		let currentTime = 0;

		for (let i = 0; i < this.#events.length; i++) {
			const ev = this.#events[i];
			if (ev.kind === 'linearRamp') {
				if (time <= ev.time) {
					const span = ev.time - currentTime;
					if (span <= 0) return ev.value;
					const ratio = Math.max(0, Math.min(1, (time - currentTime) / span));
					return this.#clamp(current + (ev.value - current) * ratio);
				}
				current = ev.value;
				currentTime = ev.time;
				continue;
			}

			if (ev.kind === 'exponentialRamp') {
				if (time <= ev.time) {
					const span = ev.time - currentTime;
					if (span <= 0 || current === 0 || current * ev.value <= 0) {
						return ev.value;
					}
					const ratio = Math.max(0, Math.min(1, (time - currentTime) / span));
					return this.#clamp(
						current * Math.exp(ratio * Math.log(ev.value / current)),
					);
				}
				current = ev.value;
				currentTime = ev.time;
				continue;
			}

			if (time < ev.time) {
				break;
			}

			if (ev.kind === 'setValue') {
				current = ev.value;
				currentTime = ev.time;
			} else if (ev.kind === 'setTarget') {
				const nextEv = this.#events[i + 1];
				const endT =
					nextEv && nextEv.time < time ? nextEv.time : Math.max(time, ev.time);
				const tc = ev.timeConstant ?? 0;
				if (tc === 0) {
					current = ev.value;
				} else {
					current =
						ev.value + (current - ev.value) * Math.exp(-(endT - ev.time) / tc);
				}
				currentTime = endT;
				if (time <= endT && (!nextEv || time < nextEv.time)) {
					return this.#clamp(current);
				}
			} else if (ev.kind === 'setValueCurve' && ev.values && ev.duration) {
				const endT = ev.time + ev.duration;
				if (time <= endT) {
					const norm = (time - ev.time) / ev.duration;
					const scaled = norm * (ev.values.length - 1);
					const lo = Math.floor(scaled);
					const hi = Math.min(ev.values.length - 1, lo + 1);
					const frac = scaled - lo;
					return this.#clamp(
						ev.values[lo] + (ev.values[hi] - ev.values[lo]) * frac,
					);
				}
				current = ev.values[ev.values.length - 1];
				currentTime = endT;
			}
		}

		return this.#clamp(current);
	}

	#clamp(v: number): number {
		if (v < this.minValue) return this.minValue;
		if (v > this.maxValue) return this.maxValue;
		return v;
	}

	#assertNonNegativeTime(t: number, label: string): void {
		if (!Number.isFinite(t) || t < 0) {
			throw new RangeError(`${label} must be a non-negative finite number`);
		}
	}

	#insertEvent(event: ParamAutomationEvent): void {
		let idx = this.#events.length;
		while (idx > 0 && this.#events[idx - 1].time > event.time) {
			idx -= 1;
		}
		this.#events.splice(idx, 0, event);
	}
}

// ---------------------------------------------------------------------------
// 3. WebAudio: AudioBuffer, PeriodicWave, and AudioNode graph
// ---------------------------------------------------------------------------

export type VirtualChannelCountMode = 'max' | 'clamped-max' | 'explicit';
export type VirtualChannelInterpretation = 'speakers' | 'discrete';

export interface VirtualAudioBufferOptions {
	numberOfChannels?: number;
	length: number;
	sampleRate: number;
}

export class VirtualAudioBuffer {
	get [Symbol.toStringTag](): string {
		return 'AudioBuffer';
	}
	readonly sampleRate: number;
	readonly length: number;
	readonly duration: number;
	readonly numberOfChannels: number;
	readonly _audioBufferId: number;
	/** @internal */
	_hostDecoded: boolean;
	readonly #channels: Float32Array[];

	constructor(
		options: VirtualAudioBufferOptions,
		bufferId?: number,
		hostDecoded = false,
	) {
		const numberOfChannels = Number(options.numberOfChannels ?? 1);
		const length = Math.floor(Number(options.length));
		const sampleRate = Number(options.sampleRate);
		if (
			!Number.isInteger(numberOfChannels) ||
			numberOfChannels < 1 ||
			numberOfChannels > 32
		) {
			throw new VirtualAudioRtcDOMException(
				'numberOfChannels must be between 1 and 32',
				'NotSupportedError',
			);
		}
		if (!Number.isFinite(length) || length < 1) {
			throw new VirtualAudioRtcDOMException(
				'length must be at least 1',
				'NotSupportedError',
			);
		}
		if (
			!Number.isFinite(sampleRate) ||
			sampleRate < 3000 ||
			sampleRate > 768000
		) {
			throw new VirtualAudioRtcDOMException(
				'sampleRate out of supported range',
				'NotSupportedError',
			);
		}
		this._audioBufferId =
			typeof bufferId === 'number' && Number.isFinite(bufferId)
				? bufferId
				: nextAudioBufferId++;
		this._hostDecoded = Boolean(hostDecoded);
		this.numberOfChannels = numberOfChannels;
		this.length = length;
		this.sampleRate = sampleRate;
		this.duration = length / sampleRate;
		this.#channels = [];
		for (let ch = 0; ch < numberOfChannels; ch++) {
			this.#channels.push(new Float32Array(length));
		}
	}

	getChannelData(channel: number): Float32Array {
		if (
			!Number.isInteger(channel) ||
			channel < 0 ||
			channel >= this.numberOfChannels
		) {
			throw new VirtualAudioRtcDOMException(
				`Channel index ${channel} out of bounds`,
				'IndexSizeError',
			);
		}
		return this.#channels[channel];
	}

	copyFromChannel(
		destination: Float32Array,
		channelNumber: number,
		bufferOffset = 0,
	): void {
		const src = this.getChannelData(channelNumber);
		const rawOffset = Number(bufferOffset);
		const offset = Number.isFinite(rawOffset)
			? Math.max(0, Math.trunc(rawOffset))
			: 0;
		const count = Math.min(
			destination.length,
			Math.max(0, src.length - offset),
		);
		for (let i = 0; i < count; i++) {
			destination[i] = src[offset + i];
		}
	}

	copyToChannel(
		source: Float32Array,
		channelNumber: number,
		bufferOffset = 0,
	): void {
		const dst = this.getChannelData(channelNumber);
		const rawOffset = Number(bufferOffset);
		const offset = Number.isFinite(rawOffset)
			? Math.max(0, Math.trunc(rawOffset))
			: 0;
		const count = Math.min(source.length, Math.max(0, dst.length - offset));
		for (let i = 0; i < count; i++) {
			dst[offset + i] = source[i];
		}
	}
}

export interface VirtualPeriodicWaveOptions {
	real?: Float32Array | readonly number[];
	imag?: Float32Array | readonly number[];
	disableNormalization?: boolean;
}

export class VirtualPeriodicWave {
	readonly _real: Float32Array;
	readonly _imag: Float32Array;
	readonly _disableNormalization: boolean;

	constructor(
		_context: VirtualBaseAudioContext,
		options: VirtualPeriodicWaveOptions | null = {},
	) {
		const opts = options ?? {};
		const rawReal = opts.real;
		const rawImag = opts.imag;
		let real: Float32Array;
		if (rawReal) {
			if (
				Array.isArray(rawReal) ||
				(ArrayBuffer.isView(rawReal) && !(rawReal instanceof DataView))
			) {
				const src = rawReal as ArrayLike<number>;
				const n = src.length;
				real = new Float32Array(n);
				for (let i = 0; i < n; i++) real[i] = src[i];
			} else {
				real = Float32Array.from(rawReal);
			}
		} else {
			real = new Float32Array(2);
		}
		let imag: Float32Array;
		if (rawImag) {
			if (
				Array.isArray(rawImag) ||
				(ArrayBuffer.isView(rawImag) && !(rawImag instanceof DataView))
			) {
				const src = rawImag as ArrayLike<number>;
				const n = src.length;
				imag = new Float32Array(n);
				for (let i = 0; i < n; i++) imag[i] = src[i];
			} else {
				imag = Float32Array.from(rawImag);
			}
		} else {
			imag = new Float32Array(2);
			imag[1] = 1;
		}
		if (real.length !== imag.length || real.length < 2) {
			throw new VirtualAudioRtcDOMException(
				'PeriodicWave real and imag arrays must have the same length >= 2',
				'IndexSizeError',
			);
		}
		this._real = real;
		this._imag = imag;
		this._disableNormalization = Boolean(opts.disableNormalization);
	}
}

export interface VirtualAudioNodeOptions {
	channelCount?: number;
	channelCountMode?: VirtualChannelCountMode;
	channelInterpretation?: VirtualChannelInterpretation;
}

export class VirtualAudioNode extends VirtualAudioRtcEventTarget {
	readonly context: VirtualBaseAudioContext;
	readonly numberOfInputs: number;
	readonly numberOfOutputs: number;
	readonly _audioNodeId: number;
	#channelCount = 2;
	#channelCountMode: VirtualChannelCountMode = 'max';
	#channelInterpretation: VirtualChannelInterpretation = 'speakers';

	/** @internal */
	readonly _inputNodes = new Set<VirtualAudioNode>();
	/** @internal */
	readonly _outputNodes = new Set<VirtualAudioNode>();
	/** @internal */
	readonly _outputParams = new Set<VirtualAudioParam>();

	constructor(
		context: VirtualBaseAudioContext,
		numberOfInputs: number,
		numberOfOutputs: number,
		options: VirtualAudioNodeOptions | null = {},
	) {
		super();
		const opts = options ?? {};
		this.context = context;
		this.numberOfInputs = numberOfInputs;
		this.numberOfOutputs = numberOfOutputs;
		this._audioNodeId = nextAudioNodeId++;
		const rawChannelCount = opts.channelCount;
		if (rawChannelCount !== undefined) {
			this.channelCount = rawChannelCount;
		}
		const rawChannelCountMode = opts.channelCountMode;
		if (rawChannelCountMode !== undefined) {
			this.channelCountMode = rawChannelCountMode;
		}
		const rawChannelInterpretation = opts.channelInterpretation;
		if (rawChannelInterpretation !== undefined) {
			this.channelInterpretation = rawChannelInterpretation;
		}
	}

	get channelCount(): number {
		return this.#channelCount;
	}

	set channelCount(value: number) {
		const n = Math.floor(value);
		if (!Number.isFinite(n) || n < 1 || n > 32) {
			throw new VirtualAudioRtcDOMException(
				'channelCount must be between 1 and 32',
				'NotSupportedError',
			);
		}
		this.#channelCount = n;
	}

	get channelCountMode(): VirtualChannelCountMode {
		return this.#channelCountMode;
	}

	set channelCountMode(mode: VirtualChannelCountMode) {
		const m = String(mode);
		if (m !== 'max' && m !== 'clamped-max' && m !== 'explicit') {
			throw new TypeError(`Invalid channelCountMode: ${m}`);
		}
		this.#channelCountMode = m;
	}

	get channelInterpretation(): VirtualChannelInterpretation {
		return this.#channelInterpretation;
	}

	set channelInterpretation(interp: VirtualChannelInterpretation) {
		const i = String(interp);
		if (i !== 'speakers' && i !== 'discrete') {
			throw new TypeError(`Invalid channelInterpretation: ${i}`);
		}
		this.#channelInterpretation = i;
	}

	connect(
		destinationNode: VirtualAudioNode,
		output?: number,
		input?: number,
	): VirtualAudioNode;
	connect(destinationParam: VirtualAudioParam, output?: number): void;
	connect(
		destination: VirtualAudioNode | VirtualAudioParam,
		output = 0,
		input = 0,
	): VirtualAudioNode | void {
		const outIdx = Math.trunc(Number(output));
		if (
			!Number.isFinite(outIdx) ||
			outIdx < 0 ||
			outIdx >= this.numberOfOutputs
		) {
			throw new VirtualAudioRtcDOMException(
				`Output index ${outIdx} out of bounds`,
				'IndexSizeError',
			);
		}
		if (destination instanceof VirtualAudioParam) {
			this._outputParams.add(destination);
			return;
		}
		if (destination.context !== this.context) {
			throw new VirtualAudioRtcDOMException(
				'Cannot connect AudioNodes from different AudioContexts',
				'InvalidAccessError',
			);
		}
		const inIdx = Math.trunc(Number(input));
		if (
			!Number.isFinite(inIdx) ||
			inIdx < 0 ||
			inIdx >= destination.numberOfInputs
		) {
			throw new VirtualAudioRtcDOMException(
				`Input index ${inIdx} out of bounds`,
				'IndexSizeError',
			);
		}
		this._outputNodes.add(destination);
		destination._inputNodes.add(this);
		return destination;
	}

	disconnect(): void;
	disconnect(output: number): void;
	disconnect(
		destinationNode: VirtualAudioNode,
		output?: number,
		input?: number,
	): void;
	disconnect(destinationParam: VirtualAudioParam, output?: number): void;
	disconnect(
		destinationOrOutput?: VirtualAudioNode | VirtualAudioParam | number,
	): void {
		if (
			destinationOrOutput === undefined ||
			typeof destinationOrOutput === 'number'
		) {
			if (typeof destinationOrOutput === 'number') {
				const outIdx = Math.trunc(destinationOrOutput);
				if (
					!Number.isFinite(outIdx) ||
					outIdx < 0 ||
					outIdx >= this.numberOfOutputs
				) {
					throw new VirtualAudioRtcDOMException(
						`Output index ${destinationOrOutput} out of bounds`,
						'IndexSizeError',
					);
				}
			}
			for (const target of this._outputNodes) {
				target._inputNodes.delete(this);
			}
			this._outputNodes.clear();
			this._outputParams.clear();
			return;
		}
		if (destinationOrOutput instanceof VirtualAudioParam) {
			if (!this._outputParams.delete(destinationOrOutput)) {
				throw new VirtualAudioRtcDOMException(
					'Target AudioParam is not connected',
					'InvalidAccessError',
				);
			}
			return;
		}
		if (!this._outputNodes.delete(destinationOrOutput)) {
			throw new VirtualAudioRtcDOMException(
				'Target AudioNode is not connected',
				'InvalidAccessError',
			);
		}
		destinationOrOutput._inputNodes.delete(this);
	}

	/** @internal */
	_renderInputs(
		numChannels: number,
		length: number,
		sampleRate: number,
		startTime: number,
		cache: Map<VirtualAudioNode, Float32Array[]>,
		visiting: Set<VirtualAudioNode>,
	): Float32Array[] {
		const mix: Float32Array[] = [];
		for (let ch = 0; ch < numChannels; ch++) {
			mix.push(new Float32Array(length));
		}
		for (const inputNode of this._inputNodes) {
			const rendered = inputNode._render(
				numChannels,
				length,
				sampleRate,
				startTime,
				cache,
				visiting,
			);
			const srcCount = rendered.length;
			if (srcCount === 0) continue;
			for (let ch = 0; ch < numChannels; ch++) {
				const src = rendered[Math.min(ch, srcCount - 1)];
				const dst = mix[ch];
				for (let i = 0; i < length; i++) {
					dst[i] += src[i];
				}
			}
		}
		return mix;
	}

	/** @internal */
	_render(
		numChannels: number,
		length: number,
		sampleRate: number,
		startTime: number,
		cache: Map<VirtualAudioNode, Float32Array[]>,
		visiting: Set<VirtualAudioNode>,
	): Float32Array[] {
		const cached = cache.get(this);
		if (cached) return cached;
		if (visiting.has(this)) {
			const zeros: Float32Array[] = [];
			for (let ch = 0; ch < numChannels; ch++) {
				zeros.push(new Float32Array(length));
			}
			return zeros;
		}
		visiting.add(this);
		const out = this._process(
			numChannels,
			length,
			sampleRate,
			startTime,
			cache,
			visiting,
		);
		visiting.delete(this);
		cache.set(this, out);
		return out;
	}

	/** @internal */
	protected _process(
		numChannels: number,
		length: number,
		sampleRate: number,
		startTime: number,
		cache: Map<VirtualAudioNode, Float32Array[]>,
		visiting: Set<VirtualAudioNode>,
	): Float32Array[] {
		return this._renderInputs(
			numChannels,
			length,
			sampleRate,
			startTime,
			cache,
			visiting,
		);
	}
}

export class VirtualAudioDestinationNode extends VirtualAudioNode {
	readonly maxChannelCount: number;

	constructor(context: VirtualBaseAudioContext, maxChannelCount = 2) {
		super(context, 1, 0, {
			channelCount: maxChannelCount,
			channelCountMode: 'explicit',
		});
		this.maxChannelCount = maxChannelCount;
	}
}

export interface VirtualGainOptions extends VirtualAudioNodeOptions {
	gain?: number;
}

export class VirtualGainNode extends VirtualAudioNode {
	readonly gain: VirtualAudioParam;

	constructor(
		context: VirtualBaseAudioContext,
		options: VirtualGainOptions | null = {},
	) {
		const opts = options ?? {};
		super(context, 1, 1, opts);
		const rawGain = opts.gain;
		const gainNum = rawGain !== undefined ? Number(rawGain) : 1;
		const initialGain = Number.isFinite(gainNum) ? gainNum : 1;
		this.gain = new VirtualAudioParam(
			initialGain,
			-FLOAT32_MAX,
			FLOAT32_MAX,
			'a-rate',
			(info) => {
				this.context._emitHostCommand({
					type: 'audio_gain_set',
					ctxId: this.context._audioCtxId,
					nodeId: this._audioNodeId,
					value: info.value,
					method: info.method,
					time: info.time,
					timeConstant: info.timeConstant,
				});
			},
		);
		if (rawGain !== undefined) {
			this.context._emitHostCommand({
				type: 'audio_gain_set',
				ctxId: this.context._audioCtxId,
				nodeId: this._audioNodeId,
				value: this.gain.value,
				method: 'value',
			});
		}
	}

	protected override _process(
		numChannels: number,
		length: number,
		sampleRate: number,
		startTime: number,
		cache: Map<VirtualAudioNode, Float32Array[]>,
		visiting: Set<VirtualAudioNode>,
	): Float32Array[] {
		const inputs = this._renderInputs(
			numChannels,
			length,
			sampleRate,
			startTime,
			cache,
			visiting,
		);
		if (!this.gain._hasEvents()) {
			const g = this.gain.value;
			if (g === 1) return inputs;
			if (g === 0) {
				for (let ch = 0; ch < numChannels; ch++) {
					inputs[ch].fill(0);
				}
				return inputs;
			}
			for (let ch = 0; ch < numChannels; ch++) {
				const buf = inputs[ch];
				for (let i = 0; i < length; i++) {
					buf[i] *= g;
				}
			}
			return inputs;
		}
		for (let i = 0; i < length; i++) {
			const g = this.gain._getValueAtTime(startTime + i / sampleRate);
			for (let ch = 0; ch < numChannels; ch++) {
				inputs[ch][i] *= g;
			}
		}
		return inputs;
	}
}

export interface VirtualStereoPannerOptions extends VirtualAudioNodeOptions {
	pan?: number;
}

export class VirtualStereoPannerNode extends VirtualAudioNode {
	readonly pan: VirtualAudioParam;

	constructor(
		context: VirtualBaseAudioContext,
		options: VirtualStereoPannerOptions | null = {},
	) {
		const opts = options ?? {};
		super(context, 1, 1, opts);
		const rawPan = opts.pan;
		const panNum = rawPan !== undefined ? Number(rawPan) : 0;
		const initialPan = Number.isFinite(panNum) ? panNum : 0;
		this.pan = new VirtualAudioParam(initialPan, -1, 1, 'a-rate', (info) => {
			this.context._emitHostCommand({
				type: 'audio_panner_set',
				ctxId: this.context._audioCtxId,
				nodeId: this._audioNodeId,
				kind: 'stereo',
				pan: info.value,
				method: info.method,
				time: info.time,
				timeConstant: info.timeConstant,
			});
		});
		if (rawPan !== undefined) {
			this.context._emitHostCommand({
				type: 'audio_panner_set',
				ctxId: this.context._audioCtxId,
				nodeId: this._audioNodeId,
				kind: 'stereo',
				pan: this.pan.value,
				method: 'value',
			});
		}
	}

	protected override _process(
		numChannels: number,
		length: number,
		sampleRate: number,
		startTime: number,
		cache: Map<VirtualAudioNode, Float32Array[]>,
		visiting: Set<VirtualAudioNode>,
	): Float32Array[] {
		const inputs = this._renderInputs(
			Math.max(2, numChannels),
			length,
			sampleRate,
			startTime,
			cache,
			visiting,
		);
		const left = inputs[0];
		const right = inputs[1] ?? inputs[0];
		const invSr = 1 / sampleRate;
		let prevPan = NaN;
		let gainL = 0;
		let gainR = 0;
		for (let i = 0; i < length; i++) {
			const pan = Math.max(
				-1,
				Math.min(1, this.pan._getValueAtTime(startTime + i * invSr)),
			);
			if (pan !== prevPan) {
				prevPan = pan;
				const x = (pan + 1) * 0.5;
				gainL = Math.cos((x * Math.PI) / 2);
				gainR = Math.sin((x * Math.PI) / 2);
			}
			const mono = (left[i] + right[i]) * 0.5;
			left[i] = mono * gainL;
			if (right !== left) {
				right[i] = mono * gainR;
			}
		}
		return inputs.slice(0, numChannels);
	}
}

export type VirtualPanningModelType = 'equalpower' | 'HRTF';
export type VirtualDistanceModelType = 'linear' | 'inverse' | 'exponential';

export interface VirtualPannerOptions extends VirtualAudioNodeOptions {
	panningModel?: VirtualPanningModelType;
	distanceModel?: VirtualDistanceModelType;
	positionX?: number;
	positionY?: number;
	positionZ?: number;
	orientationX?: number;
	orientationY?: number;
	orientationZ?: number;
	refDistance?: number;
	maxDistance?: number;
	rolloffFactor?: number;
	coneInnerAngle?: number;
	coneOuterAngle?: number;
	coneOuterGain?: number;
}

export class VirtualPannerNode extends VirtualAudioNode {
	readonly positionX: VirtualAudioParam;
	readonly positionY: VirtualAudioParam;
	readonly positionZ: VirtualAudioParam;
	readonly orientationX: VirtualAudioParam;
	readonly orientationY: VirtualAudioParam;
	readonly orientationZ: VirtualAudioParam;

	#panningModel: VirtualPanningModelType = 'equalpower';
	#distanceModel: VirtualDistanceModelType = 'inverse';
	#refDistance = 1;
	#maxDistance = 10000;
	#rolloffFactor = 1;
	#coneInnerAngle = 360;
	#coneOuterAngle = 360;
	#coneOuterGain = 0;

	constructor(
		context: VirtualBaseAudioContext,
		options: VirtualPannerOptions | null = {},
	) {
		const opts = options ?? {};
		super(context, 1, 1, opts);
		const panningModel = opts.panningModel;
		if (panningModel) this.#panningModel = panningModel;
		const distanceModel = opts.distanceModel;
		if (distanceModel) this.#distanceModel = distanceModel;
		const refDistance = opts.refDistance;
		if (refDistance !== undefined) this.#refDistance = refDistance;
		const maxDistance = opts.maxDistance;
		if (maxDistance !== undefined) this.#maxDistance = maxDistance;
		const rolloffFactor = opts.rolloffFactor;
		if (rolloffFactor !== undefined) this.#rolloffFactor = rolloffFactor;
		const coneInnerAngle = opts.coneInnerAngle;
		if (coneInnerAngle !== undefined) this.#coneInnerAngle = coneInnerAngle;
		const coneOuterAngle = opts.coneOuterAngle;
		if (coneOuterAngle !== undefined) this.#coneOuterAngle = coneOuterAngle;
		const coneOuterGain = opts.coneOuterGain;
		if (coneOuterGain !== undefined) this.#coneOuterGain = coneOuterGain;

		const emitSpatial = (): void => {
			this.context._emitHostCommand({
				type: 'audio_panner_set',
				ctxId: this.context._audioCtxId,
				nodeId: this._audioNodeId,
				kind: 'spatial',
				positionX: this.positionX.value,
				positionY: this.positionY.value,
				positionZ: this.positionZ.value,
				orientationX: this.orientationX.value,
				orientationY: this.orientationY.value,
				orientationZ: this.orientationZ.value,
				panningModel: this.#panningModel,
				distanceModel: this.#distanceModel,
				refDistance: this.#refDistance,
				maxDistance: this.#maxDistance,
				rolloffFactor: this.#rolloffFactor,
				coneInnerAngle: this.#coneInnerAngle,
				coneOuterAngle: this.#coneOuterAngle,
				coneOuterGain: this.#coneOuterGain,
			});
		};

		this.positionX = new VirtualAudioParam(
			opts.positionX ?? 0,
			-FLOAT32_MAX,
			FLOAT32_MAX,
			'a-rate',
			emitSpatial,
		);
		this.positionY = new VirtualAudioParam(
			opts.positionY ?? 0,
			-FLOAT32_MAX,
			FLOAT32_MAX,
			'a-rate',
			emitSpatial,
		);
		this.positionZ = new VirtualAudioParam(
			opts.positionZ ?? 0,
			-FLOAT32_MAX,
			FLOAT32_MAX,
			'a-rate',
			emitSpatial,
		);
		this.orientationX = new VirtualAudioParam(
			opts.orientationX ?? 1,
			-FLOAT32_MAX,
			FLOAT32_MAX,
			'a-rate',
			emitSpatial,
		);
		this.orientationY = new VirtualAudioParam(
			opts.orientationY ?? 0,
			-FLOAT32_MAX,
			FLOAT32_MAX,
			'a-rate',
			emitSpatial,
		);
		this.orientationZ = new VirtualAudioParam(
			opts.orientationZ ?? 0,
			-FLOAT32_MAX,
			FLOAT32_MAX,
			'a-rate',
			emitSpatial,
		);
	}

	get panningModel(): VirtualPanningModelType {
		return this.#panningModel;
	}
	set panningModel(v: VirtualPanningModelType) {
		this.#panningModel = v;
		this.#emitState();
	}

	get distanceModel(): VirtualDistanceModelType {
		return this.#distanceModel;
	}
	set distanceModel(v: VirtualDistanceModelType) {
		this.#distanceModel = v;
		this.#emitState();
	}

	get refDistance(): number {
		return this.#refDistance;
	}
	set refDistance(v: number) {
		const n = Number(v);
		if (!Number.isFinite(n)) {
			throw new TypeError('refDistance must be finite');
		}
		if (n < 0) {
			throw new RangeError('refDistance must be non-negative');
		}
		this.#refDistance = n;
		this.#emitState();
	}

	get maxDistance(): number {
		return this.#maxDistance;
	}
	set maxDistance(v: number) {
		const n = Number(v);
		if (!Number.isFinite(n)) {
			throw new TypeError('maxDistance must be finite');
		}
		if (n <= 0) {
			throw new RangeError('maxDistance must be positive');
		}
		this.#maxDistance = n;
		this.#emitState();
	}

	get rolloffFactor(): number {
		return this.#rolloffFactor;
	}
	set rolloffFactor(v: number) {
		const n = Number(v);
		if (!Number.isFinite(n)) {
			throw new TypeError('rolloffFactor must be finite');
		}
		if (n < 0) {
			throw new RangeError('rolloffFactor must be non-negative');
		}
		this.#rolloffFactor = n;
		this.#emitState();
	}

	get coneInnerAngle(): number {
		return this.#coneInnerAngle;
	}
	set coneInnerAngle(v: number) {
		const n = Number(v);
		if (!Number.isFinite(n)) {
			throw new TypeError('coneInnerAngle must be finite');
		}
		this.#coneInnerAngle = n;
		this.#emitState();
	}

	get coneOuterAngle(): number {
		return this.#coneOuterAngle;
	}
	set coneOuterAngle(v: number) {
		const n = Number(v);
		if (!Number.isFinite(n)) {
			throw new TypeError('coneOuterAngle must be finite');
		}
		this.#coneOuterAngle = n;
		this.#emitState();
	}

	get coneOuterGain(): number {
		return this.#coneOuterGain;
	}
	set coneOuterGain(v: number) {
		const n = Number(v);
		if (!Number.isFinite(n)) {
			throw new TypeError('coneOuterGain must be finite');
		}
		if (n < 0 || n > 1) {
			throw new VirtualAudioRtcDOMException(
				'coneOuterGain must be in [0, 1]',
				'InvalidStateError',
			);
		}
		this.#coneOuterGain = n;
		this.#emitState();
	}

	setPosition(x: number, y: number, z: number): void {
		this.positionX.value = x;
		this.positionY.value = y;
		this.positionZ.value = z;
	}

	setOrientation(x: number, y: number, z: number): void {
		this.orientationX.value = x;
		this.orientationY.value = y;
		this.orientationZ.value = z;
	}

	#emitState(): void {
		this.context._emitHostCommand({
			type: 'audio_panner_set',
			ctxId: this.context._audioCtxId,
			nodeId: this._audioNodeId,
			kind: 'spatial',
			positionX: this.positionX.value,
			positionY: this.positionY.value,
			positionZ: this.positionZ.value,
			orientationX: this.orientationX.value,
			orientationY: this.orientationY.value,
			orientationZ: this.orientationZ.value,
			panningModel: this.#panningModel,
			distanceModel: this.#distanceModel,
			refDistance: this.#refDistance,
			maxDistance: this.#maxDistance,
			rolloffFactor: this.#rolloffFactor,
			coneInnerAngle: this.#coneInnerAngle,
			coneOuterAngle: this.#coneOuterAngle,
			coneOuterGain: this.#coneOuterGain,
		});
	}
}

export class VirtualAudioScheduledSourceNode extends VirtualAudioNode {
	onended: ((event: VirtualAudioRtcEvent) => void) | null = null;
	protected _started = false;
	protected _startTime = 0;
	protected _stopTime = Infinity;
	protected _endedDispatched = false;

	constructor(
		context: VirtualBaseAudioContext,
		options: VirtualAudioNodeOptions | null = {},
	) {
		super(context, 0, 1, options ?? {});
	}

	start(when = 0): void {
		if (this._started) {
			throw new VirtualAudioRtcDOMException(
				'Cannot call start more than once',
				'InvalidStateError',
			);
		}
		if (!Number.isFinite(when) || when < 0) {
			throw new RangeError('start time must be non-negative');
		}
		this._started = true;
		this._startTime = when;
		this.context._registerSource(this);
	}

	stop(when = 0): void {
		if (!this._started) {
			throw new VirtualAudioRtcDOMException(
				'Cannot call stop without calling start first',
				'InvalidStateError',
			);
		}
		if (!Number.isFinite(when) || when < 0) {
			throw new RangeError('stop time must be non-negative');
		}
		this._stopTime = when;
	}

	/** @internal */
	_notifyRenderEnd(endTime: number): void {
		if (this._started && !this._endedDispatched && this._stopTime <= endTime) {
			this._endedDispatched = true;
			this.dispatchEvent(new VirtualAudioRtcEvent('ended'));
		}
	}
}

export type VirtualOscillatorType =
	'sine' | 'square' | 'sawtooth' | 'triangle' | 'custom';

export interface VirtualOscillatorOptions extends VirtualAudioNodeOptions {
	type?: VirtualOscillatorType;
	frequency?: number;
	detune?: number;
	periodicWave?: VirtualPeriodicWave;
}

export class VirtualOscillatorNode extends VirtualAudioScheduledSourceNode {
	#type: VirtualOscillatorType = 'sine';
	#periodicWave: VirtualPeriodicWave | null = null;
	readonly frequency: VirtualAudioParam;
	readonly detune: VirtualAudioParam;

	constructor(
		context: VirtualBaseAudioContext,
		options: VirtualOscillatorOptions | null = {},
	) {
		const opts = options ?? {};
		super(context, opts);
		const nyquist = context.sampleRate / 2;
		const rawFreq = opts.frequency;
		const freqNum = rawFreq !== undefined ? Number(rawFreq) : 440;
		const initialFreq = Number.isFinite(freqNum) ? freqNum : 440;
		const rawDetune = opts.detune;
		const detuneNum = rawDetune !== undefined ? Number(rawDetune) : 0;
		const initialDetune = Number.isFinite(detuneNum) ? detuneNum : 0;
		this.frequency = new VirtualAudioParam(initialFreq, -nyquist, nyquist);
		this.detune = new VirtualAudioParam(initialDetune, -153600, 153600);
		const periodicWave = opts.periodicWave;
		if (periodicWave) {
			this.setPeriodicWave(periodicWave);
		} else {
			const type = opts.type;
			if (type) {
				this.type = type;
			}
		}
	}

	get type(): VirtualOscillatorType {
		return this.#type;
	}

	set type(value: VirtualOscillatorType) {
		const t = String(value);
		if (t === 'custom') {
			throw new VirtualAudioRtcDOMException(
				'Use setPeriodicWave to set custom oscillator type',
				'InvalidStateError',
			);
		}
		if (
			t !== 'sine' &&
			t !== 'square' &&
			t !== 'sawtooth' &&
			t !== 'triangle'
		) {
			throw new TypeError(`Invalid oscillator type: ${t}`);
		}
		this.#type = t;
		this.#periodicWave = null;
	}

	setPeriodicWave(periodicWave: VirtualPeriodicWave): void {
		this.#periodicWave = periodicWave;
		this.#type = 'custom';
	}

	override start(when = 0): void {
		super.start(when);
		const chain = this.context._collectOutputChain(this);
		this.context._emitHostCommand({
			type: 'audio_osc_start',
			ctxId: this.context._audioCtxId,
			nodeId: this._audioNodeId,
			oscType: this.#type,
			frequency: this.frequency.value,
			detune: this.detune.value,
			when,
			...chain,
		});
	}

	override stop(when = 0): void {
		super.stop(when);
		this.context._emitHostCommand({
			type: 'audio_osc_stop',
			ctxId: this.context._audioCtxId,
			nodeId: this._audioNodeId,
			when,
		});
	}

	protected override _process(
		numChannels: number,
		length: number,
		sampleRate: number,
		startTime: number,
	): Float32Array[] {
		const out: Float32Array[] = [];
		for (let ch = 0; ch < numChannels; ch++) {
			out.push(new Float32Array(length));
		}
		if (!this._started) {
			return out;
		}

		const twoPi = 2 * Math.PI;
		const halfTwoPi = Math.PI;
		const invSr = 1 / sampleRate;
		const twoPiInvSr = twoPi * invSr;
		const invTwoPi = 1 / twoPi;
		const oscType = this.#type;
		const startAt = this._startTime;
		const stopAt = this._stopTime;
		let phase = 0;
		const mono = out[0];

		if (oscType === 'sine') {
			if (!this.frequency._hasEvents() && !this.detune._hasEvents()) {
				const detuneVal = this.detune._getValueAtTime(startTime);
				const freq =
					detuneVal === 0
						? this.frequency._getValueAtTime(startTime)
						: this.frequency._getValueAtTime(startTime) *
							detuneToRatio(detuneVal);
				const inc = freq * twoPiInvSr;
				const stepCos = Math.cos(inc);
				const stepSin = Math.sin(inc);
				let curCos = 1;
				let curSin = 0;
				let renorm = 0;
				let started = false;
				for (let i = 0; i < length; i++) {
					const t = startTime + i * invSr;
					if (t < startAt || t >= stopAt) {
						continue;
					}
					if (!started) {
						started = true;
						mono[i] = Math.sin(0);
					} else if (++renorm === 256) {
						const invLen = 1 / Math.sqrt(curCos * curCos + curSin * curSin);
						curCos *= invLen;
						curSin *= invLen;
						renorm = 0;
						mono[i] = curSin;
					} else {
						mono[i] = curSin;
					}
					const nextCos = curCos * stepCos - curSin * stepSin;
					curSin = curSin * stepCos + curCos * stepSin;
					curCos = nextCos;
				}
			} else {
				let curSin = 0;
				let curCos = 1;
				let stepSin = 0;
				let stepCos = 1;
				let prevFreq = NaN;
				let phasorReady = false;
				let renorm = 0;
				for (let i = 0; i < length; i++) {
					const t = startTime + i * invSr;
					if (t < startAt || t >= stopAt) {
						continue;
					}
					const detuneVal = this.detune._getValueAtTime(t);
					const freq =
						detuneVal === 0
							? this.frequency._getValueAtTime(t)
							: this.frequency._getValueAtTime(t) * detuneToRatio(detuneVal);
					if (freq !== prevFreq) {
						prevFreq = freq;
						phasorReady = false;
						mono[i] = Math.sin(phase);
					} else if (!phasorReady) {
						const inc = freq * twoPiInvSr;
						stepCos = Math.cos(inc);
						stepSin = Math.sin(inc);
						curCos = Math.cos(phase);
						curSin = Math.sin(phase);
						phasorReady = true;
						renorm = 0;
						mono[i] = curSin;
						const nextCos = curCos * stepCos - curSin * stepSin;
						curSin = curSin * stepCos + curCos * stepSin;
						curCos = nextCos;
					} else {
						if (++renorm === 256) {
							const invLen = 1 / Math.sqrt(curCos * curCos + curSin * curSin);
							curCos *= invLen;
							curSin *= invLen;
							renorm = 0;
						}
						mono[i] = curSin;
						const nextCos = curCos * stepCos - curSin * stepSin;
						curSin = curSin * stepCos + curCos * stepSin;
						curCos = nextCos;
					}
					phase += freq * twoPiInvSr;
				}
			}
		} else if (oscType === 'square') {
			if (!this.frequency._hasEvents() && !this.detune._hasEvents()) {
				const detuneVal = this.detune._getValueAtTime(startTime);
				const freq =
					detuneVal === 0
						? this.frequency._getValueAtTime(startTime)
						: this.frequency._getValueAtTime(startTime) *
							detuneToRatio(detuneVal);
				const inc = freq * twoPiInvSr;
				for (let i = 0; i < length; i++) {
					const t = startTime + i * invSr;
					if (t < startAt || t >= stopAt) {
						continue;
					}
					let p = phase % twoPi;
					if (p < 0) p += twoPi;
					mono[i] = p <= halfTwoPi ? 1 : -1;
					phase += inc;
				}
			} else {
				for (let i = 0; i < length; i++) {
					const t = startTime + i * invSr;
					if (t < startAt || t >= stopAt) {
						continue;
					}
					const detuneVal = this.detune._getValueAtTime(t);
					const freq =
						detuneVal === 0
							? this.frequency._getValueAtTime(t)
							: this.frequency._getValueAtTime(t) * detuneToRatio(detuneVal);
					let p = phase % twoPi;
					if (p < 0) p += twoPi;
					mono[i] = p <= halfTwoPi ? 1 : -1;
					phase += freq * twoPiInvSr;
				}
			}
		} else if (oscType === 'sawtooth') {
			if (!this.frequency._hasEvents() && !this.detune._hasEvents()) {
				const detuneVal = this.detune._getValueAtTime(startTime);
				const freq =
					detuneVal === 0
						? this.frequency._getValueAtTime(startTime)
						: this.frequency._getValueAtTime(startTime) *
							detuneToRatio(detuneVal);
				const inc = freq * twoPiInvSr;
				for (let i = 0; i < length; i++) {
					const t = startTime + i * invSr;
					if (t < startAt || t >= stopAt) {
						continue;
					}
					const cyc = (phase * invTwoPi) % 1;
					const norm = cyc < 0 ? cyc + 1 : cyc;
					mono[i] = 2 * norm - 1;
					phase += inc;
				}
			} else {
				for (let i = 0; i < length; i++) {
					const t = startTime + i * invSr;
					if (t < startAt || t >= stopAt) {
						continue;
					}
					const detuneVal = this.detune._getValueAtTime(t);
					const freq =
						detuneVal === 0
							? this.frequency._getValueAtTime(t)
							: this.frequency._getValueAtTime(t) * detuneToRatio(detuneVal);
					const cyc = (phase * invTwoPi) % 1;
					const norm = cyc < 0 ? cyc + 1 : cyc;
					mono[i] = 2 * norm - 1;
					phase += freq * twoPiInvSr;
				}
			}
		} else if (oscType === 'triangle') {
			if (!this.frequency._hasEvents() && !this.detune._hasEvents()) {
				const detuneVal = this.detune._getValueAtTime(startTime);
				const freq =
					detuneVal === 0
						? this.frequency._getValueAtTime(startTime)
						: this.frequency._getValueAtTime(startTime) *
							detuneToRatio(detuneVal);
				const inc = freq * twoPiInvSr;
				for (let i = 0; i < length; i++) {
					const t = startTime + i * invSr;
					if (t < startAt || t >= stopAt) {
						continue;
					}
					const cyc = (phase * invTwoPi) % 1;
					const norm = cyc < 0 ? cyc + 1 : cyc;
					mono[i] =
						norm < 0.25 ? 4 * norm : norm < 0.75 ? 2 - 4 * norm : 4 * norm - 4;
					phase += inc;
				}
			} else {
				for (let i = 0; i < length; i++) {
					const t = startTime + i * invSr;
					if (t < startAt || t >= stopAt) {
						continue;
					}
					const detuneVal = this.detune._getValueAtTime(t);
					const freq =
						detuneVal === 0
							? this.frequency._getValueAtTime(t)
							: this.frequency._getValueAtTime(t) * detuneToRatio(detuneVal);
					const cyc = (phase * invTwoPi) % 1;
					const norm = cyc < 0 ? cyc + 1 : cyc;
					mono[i] =
						norm < 0.25 ? 4 * norm : norm < 0.75 ? 2 - 4 * norm : 4 * norm - 4;
					phase += freq * twoPiInvSr;
				}
			}
		} else if (oscType === 'custom' && this.#periodicWave) {
			const real = this.#periodicWave._real;
			const imag = this.#periodicWave._imag;
			const len = real.length;
			if (!this.frequency._hasEvents() && !this.detune._hasEvents()) {
				const detuneVal = this.detune._getValueAtTime(startTime);
				const freq =
					detuneVal === 0
						? this.frequency._getValueAtTime(startTime)
						: this.frequency._getValueAtTime(startTime) *
							detuneToRatio(detuneVal);
				const inc = freq * twoPiInvSr;
				const stepCos = Math.cos(inc);
				const stepSin = Math.sin(inc);
				let curCos = 1;
				let curSin = 0;
				let renorm = 0;
				for (let i = 0; i < length; i++) {
					const t = startTime + i * invSr;
					if (t < startAt || t >= stopAt) {
						continue;
					}
					if (++renorm === 256) {
						const invLen = 1 / Math.sqrt(curCos * curCos + curSin * curSin);
						curCos *= invLen;
						curSin *= invLen;
						renorm = 0;
					}
					let sum = 0;
					if (len > 1) {
						let ck = curCos;
						let sk = curSin;
						sum = real[1] * ck + imag[1] * sk;
						for (let k = 2; k < len; k++) {
							const nextC = ck * curCos - sk * curSin;
							sk = sk * curCos + ck * curSin;
							ck = nextC;
							sum += real[k] * ck + imag[k] * sk;
						}
					}
					mono[i] = sum;
					const nextCos = curCos * stepCos - curSin * stepSin;
					curSin = curSin * stepCos + curCos * stepSin;
					curCos = nextCos;
				}
			} else {
				for (let i = 0; i < length; i++) {
					const t = startTime + i * invSr;
					if (t < startAt || t >= stopAt) {
						continue;
					}
					const detuneVal = this.detune._getValueAtTime(t);
					const freq =
						detuneVal === 0
							? this.frequency._getValueAtTime(t)
							: this.frequency._getValueAtTime(t) * detuneToRatio(detuneVal);
					let sum = 0;
					if (len > 1) {
						const c1 = Math.cos(phase);
						const s1 = Math.sin(phase);
						let ck = c1;
						let sk = s1;
						sum = real[1] * ck + imag[1] * sk;
						for (let k = 2; k < len; k++) {
							const nextC = ck * c1 - sk * s1;
							sk = sk * c1 + ck * s1;
							ck = nextC;
							sum += real[k] * ck + imag[k] * sk;
						}
					}
					mono[i] = sum;
					phase += freq * twoPiInvSr;
				}
			}
		}

		for (let ch = 1; ch < numChannels; ch++) {
			out[ch].set(mono);
		}
		return out;
	}
}

export interface VirtualAudioBufferSourceOptions extends VirtualAudioNodeOptions {
	buffer?: VirtualAudioBuffer | null;
	detune?: number;
	loop?: boolean;
	loopEnd?: number;
	loopStart?: number;
	playbackRate?: number;
}

export class VirtualAudioBufferSourceNode extends VirtualAudioScheduledSourceNode {
	buffer: VirtualAudioBuffer | null = null;
	readonly playbackRate: VirtualAudioParam;
	readonly detune: VirtualAudioParam;
	loop = false;
	loopStart = 0;
	loopEnd = 0;

	#offset = 0;
	#duration: number | undefined = undefined;

	constructor(
		context: VirtualBaseAudioContext,
		options: VirtualAudioBufferSourceOptions | null = {},
	) {
		const opts = options ?? {};
		super(context, opts);
		this.buffer = opts.buffer ?? null;
		this.playbackRate = new VirtualAudioParam(
			opts.playbackRate ?? 1,
			-FLOAT32_MAX,
			FLOAT32_MAX,
		);
		this.detune = new VirtualAudioParam(opts.detune ?? 0, -153600, 153600);
		this.loop = Boolean(opts.loop);
		this.loopStart = opts.loopStart ?? 0;
		this.loopEnd = opts.loopEnd ?? 0;
	}

	override start(when = 0, offset = 0, duration?: number): void {
		const off = Number(offset);
		if (!Number.isFinite(off) || off < 0) {
			throw new RangeError('offset must be non-negative');
		}
		const dur = duration !== undefined ? Number(duration) : undefined;
		if (dur !== undefined && (!Number.isFinite(dur) || dur < 0)) {
			throw new RangeError('duration must be non-negative');
		}
		super.start(when);
		this.#offset = off;
		this.#duration = dur;
		if (this.buffer) {
			const chain = this.context._collectOutputChain(this);
			const cmd: Record<string, unknown> = {
				type: 'audio_play_buffer',
				ctxId: this.context._audioCtxId,
				nodeId: this._audioNodeId,
				bufferId: this.buffer._audioBufferId,
				when,
				offset: off,
				duration: dur,
				loop: this.loop,
				loopStart: this.loopStart,
				loopEnd: this.loopEnd,
				playbackRate: this.playbackRate.value,
				detune: this.detune.value,
				...chain,
			};
			if (!this.buffer._hostDecoded) {
				const channels: Uint8Array[] = [];
				for (let ch = 0; ch < this.buffer.numberOfChannels; ch++) {
					const f32 = this.buffer.getChannelData(ch);
					channels.push(
						new Uint8Array(
							f32.buffer.slice(f32.byteOffset, f32.byteOffset + f32.byteLength),
						),
					);
				}
				cmd.sampleRate = this.buffer.sampleRate;
				cmd.length = this.buffer.length;
				cmd.channels = channels;
				this.buffer._hostDecoded = true;
			}
			this.context._emitHostCommand(cmd);
		}
	}

	override stop(when = 0): void {
		super.stop(when);
		this.context._emitHostCommand({
			type: 'audio_buffer_stop',
			ctxId: this.context._audioCtxId,
			nodeId: this._audioNodeId,
			when,
		});
	}

	protected override _process(
		numChannels: number,
		length: number,
		sampleRate: number,
		startTime: number,
	): Float32Array[] {
		const out: Float32Array[] = [];
		for (let ch = 0; ch < numChannels; ch++) {
			out.push(new Float32Array(length));
		}
		if (!this._started || !this.buffer) {
			return out;
		}

		const buf = this.buffer;
		const bufLen = buf.length;
		const rateScale = buf.sampleRate / sampleRate;
		const maxStop =
			this.#duration !== undefined
				? Math.min(this._stopTime, this._startTime + this.#duration)
				: this._stopTime;

		const rawLoopStart = Number.isFinite(this.loopStart) ? this.loopStart : 0;
		const loopStartIdx = Math.max(
			0,
			Math.min(bufLen, rawLoopStart * buf.sampleRate),
		);
		const loopEndIdx =
			Number.isFinite(this.loopEnd) &&
			this.loopEnd > rawLoopStart &&
			this.loopEnd <= buf.duration
				? this.loopEnd * buf.sampleRate
				: bufLen;
		const loopSpan = loopEndIdx - loopStartIdx;

		let readPos = this.#offset * buf.sampleRate;
		const invSr = 1 / sampleRate;
		const lastSrcCh = buf.numberOfChannels - 1;
		const srcChs: Float32Array[] = [];
		for (let ch = 0; ch < numChannels; ch++) {
			srcChs.push(buf.getChannelData(ch < lastSrcCh ? ch : lastSrcCh));
		}

		if (!this.playbackRate._hasEvents() && !this.detune._hasEvents()) {
			const detuneVal = this.detune._getValueAtTime(startTime);
			const constStep =
				this.playbackRate._getValueAtTime(startTime) *
				detuneToRatio(detuneVal) *
				rateScale;
			if (
				!this.loop &&
				constStep === 1 &&
				readPos >= 0 &&
				readPos === Math.floor(readPos)
			) {
				let firstIdx = 0;
				while (
					firstIdx < length &&
					startTime + firstIdx * invSr < this._startTime
				) {
					firstIdx++;
				}
				let endIdx = firstIdx;
				while (endIdx < length && startTime + endIdx * invSr < maxStop) {
					endIdx++;
				}
				const copyLen = Math.max(
					0,
					Math.min(endIdx - firstIdx, bufLen - readPos),
				);
				if (copyLen > 0) {
					for (let ch = 0; ch < numChannels; ch++) {
						out[ch].set(
							srcChs[ch].subarray(readPos, readPos + copyLen),
							firstIdx,
						);
					}
				}
				return out;
			}
			const loopFlag = this.loop && loopSpan > 0;
			const loopStartFloor = Math.floor(loopStartIdx);
			for (let i = 0; i < length; i++) {
				const t = startTime + i * invSr;
				if (t < this._startTime || t >= maxStop) {
					continue;
				}
				if (readPos >= bufLen) {
					if (loopFlag) {
						readPos = loopStartIdx + ((readPos - loopStartIdx) % loopSpan);
					} else {
						break;
					}
				}
				const idx0 = Math.floor(readPos);
				const frac = readPos - idx0;
				const idx1 =
					idx0 + 1 < bufLen ? idx0 + 1 : loopFlag ? loopStartFloor : idx0;
				if (frac === 0) {
					for (let ch = 0; ch < numChannels; ch++) {
						out[ch][i] = srcChs[ch][idx0] ?? 0;
					}
				} else {
					for (let ch = 0; ch < numChannels; ch++) {
						const srcCh = srcChs[ch];
						const s0 = srcCh[idx0] ?? 0;
						const s1 = srcCh[idx1] ?? 0;
						out[ch][i] = s0 + (s1 - s0) * frac;
					}
				}
				readPos += constStep;
				if (loopFlag && readPos >= loopEndIdx) {
					readPos = loopStartIdx + ((readPos - loopStartIdx) % loopSpan);
				}
			}
			return out;
		}

		for (let i = 0; i < length; i++) {
			const t = startTime + i * invSr;
			if (t < this._startTime || t >= maxStop) {
				continue;
			}
			if (readPos >= bufLen) {
				if (this.loop && loopSpan > 0) {
					readPos = loopStartIdx + ((readPos - loopStartIdx) % loopSpan);
				} else {
					break;
				}
			}

			const idx0 = Math.floor(readPos);
			const frac = readPos - idx0;
			const idx1 =
				idx0 + 1 < bufLen
					? idx0 + 1
					: this.loop && loopSpan > 0
						? Math.floor(loopStartIdx)
						: idx0;

			for (let ch = 0; ch < numChannels; ch++) {
				const srcCh = srcChs[ch];
				const s0 = srcCh[idx0] ?? 0;
				const s1 = srcCh[idx1] ?? 0;
				out[ch][i] = s0 + (s1 - s0) * frac;
			}

			const step =
				this.playbackRate._getValueAtTime(t) *
				detuneToRatio(this.detune._getValueAtTime(t)) *
				rateScale;
			readPos += step;
			if (this.loop && loopSpan > 0 && readPos >= loopEndIdx) {
				readPos = loopStartIdx + ((readPos - loopStartIdx) % loopSpan);
			}
		}

		return out;
	}
}

function isValidScriptProcessorBufferSize(size: number): boolean {
	return (
		size === 256 ||
		size === 512 ||
		size === 1024 ||
		size === 2048 ||
		size === 4096 ||
		size === 8192 ||
		size === 16384
	);
}

export interface VirtualAudioProcessingEventInit extends VirtualAudioRtcEventInit {
	playbackTime: number;
	inputBuffer: VirtualAudioBuffer;
	outputBuffer: VirtualAudioBuffer;
}

export class VirtualAudioProcessingEvent extends VirtualAudioRtcEvent {
	readonly playbackTime: number;
	readonly inputBuffer: VirtualAudioBuffer;
	readonly outputBuffer: VirtualAudioBuffer;

	constructor(type: string, init: VirtualAudioProcessingEventInit) {
		if (!init || typeof init !== 'object') {
			throw new TypeError(
				"Failed to construct 'AudioProcessingEvent': 2nd argument is not an object.",
			);
		}
		super(type, init);
		const playbackTime = Number(init.playbackTime);
		if (!Number.isFinite(playbackTime)) {
			throw new TypeError(
				"Failed to construct 'AudioProcessingEvent': The provided double value is non-finite.",
			);
		}
		this.playbackTime = playbackTime;
		this.inputBuffer = init.inputBuffer;
		this.outputBuffer = init.outputBuffer;
	}
}

export class VirtualScriptProcessorNode extends VirtualAudioNode {
	readonly bufferSize: number;
	readonly #inputChannelCount: number;
	readonly #outputChannelCount: number;
	onaudioprocess: ((event: VirtualAudioProcessingEvent) => void) | null = null;

	constructor(
		context: VirtualBaseAudioContext,
		bufferSize = 4096,
		numberOfInputChannels = 2,
		numberOfOutputChannels = 2,
	) {
		const rawSize =
			bufferSize === undefined ? 4096 : Math.floor(Number(bufferSize));
		const resolvedSize = rawSize === 0 ? 4096 : rawSize;
		if (!isValidScriptProcessorBufferSize(resolvedSize)) {
			throw new VirtualAudioRtcDOMException(
				'bufferSize must be 0 or a power of two between 256 and 16384',
				'IndexSizeError',
			);
		}
		const inCh =
			numberOfInputChannels === undefined
				? 2
				: Math.floor(Number(numberOfInputChannels));
		const outCh =
			numberOfOutputChannels === undefined
				? 2
				: Math.floor(Number(numberOfOutputChannels));
		if (
			!Number.isFinite(inCh) ||
			inCh < 0 ||
			inCh > 32 ||
			!Number.isFinite(outCh) ||
			outCh < 0 ||
			outCh > 32
		) {
			throw new VirtualAudioRtcDOMException(
				'Channel count must be between 0 and 32',
				'IndexSizeError',
			);
		}
		if (inCh === 0 && outCh === 0) {
			throw new VirtualAudioRtcDOMException(
				'numberOfInputChannels and numberOfOutputChannels cannot both be 0',
				'NotSupportedError',
			);
		}
		super(context, 1, 1, {
			channelCount: Math.max(1, inCh),
			channelCountMode: 'explicit',
		});
		this.bufferSize = resolvedSize;
		this.#inputChannelCount = inCh;
		this.#outputChannelCount = outCh;
	}

	/** @internal */
	_stepVirtualAudioProcess(playbackTime: number): void {
		const inputBuffer = new VirtualAudioBuffer({
			numberOfChannels: Math.max(1, this.#inputChannelCount),
			length: this.bufferSize,
			sampleRate: this.context.sampleRate,
		});
		const outputBuffer = new VirtualAudioBuffer({
			numberOfChannels: Math.max(1, this.#outputChannelCount),
			length: this.bufferSize,
			sampleRate: this.context.sampleRate,
		});
		this.dispatchEvent(
			new VirtualAudioProcessingEvent('audioprocess', {
				playbackTime,
				inputBuffer,
				outputBuffer,
			}),
		);
	}

	protected override _process(
		numChannels: number,
		length: number,
		sampleRate: number,
		startTime: number,
		cache: Map<VirtualAudioNode, Float32Array[]>,
		visiting: Set<VirtualAudioNode>,
	): Float32Array[] {
		const inCount = this.#inputChannelCount;
		const outCount = this.#outputChannelCount;
		const renderedInputs =
			inCount > 0
				? this._renderInputs(
						inCount,
						length,
						sampleRate,
						startTime,
						cache,
						visiting,
					)
				: [];
		const out: Float32Array[] = [];
		for (let ch = 0; ch < numChannels; ch++) {
			out.push(new Float32Array(length));
		}
		const bufSize = this.bufferSize;
		for (let offset = 0; offset < length; offset += bufSize) {
			const chunkLen = Math.min(bufSize, length - offset);
			const inputBuffer = new VirtualAudioBuffer({
				numberOfChannels: Math.max(1, inCount),
				length: bufSize,
				sampleRate,
			});
			for (let ch = 0; ch < inCount; ch++) {
				const src = renderedInputs[ch];
				if (src) {
					inputBuffer
						.getChannelData(ch)
						.set(src.subarray(offset, offset + chunkLen));
				}
			}
			const outputBuffer = new VirtualAudioBuffer({
				numberOfChannels: Math.max(1, outCount),
				length: bufSize,
				sampleRate,
			});
			this.dispatchEvent(
				new VirtualAudioProcessingEvent('audioprocess', {
					playbackTime: startTime + offset / sampleRate,
					inputBuffer,
					outputBuffer,
				}),
			);
			if (outCount > 0) {
				for (let ch = 0; ch < numChannels; ch++) {
					const srcCh = Math.min(ch, outCount - 1);
					const srcData = outputBuffer.getChannelData(srcCh);
					out[ch].set(srcData.subarray(0, chunkLen), offset);
				}
			}
		}
		return out;
	}
}

// ---------------------------------------------------------------------------
// 4. WebAudio: VirtualAnalyserNode (real radix-2 FFT + Blackman window)
// ---------------------------------------------------------------------------

function isPowerOfTwo(n: number): boolean {
	return n >= 32 && n <= 32768 && (n & (n - 1)) === 0;
}

interface FftWorkspace {
	window: Float64Array;
	cosTable: Float64Array;
	sinTable: Float64Array;
	real: Float64Array;
	imag: Float64Array;
}

const fftWorkspaceCache = new Map<number, FftWorkspace>();

function getFftWorkspace(n: number): FftWorkspace {
	const cached = fftWorkspaceCache.get(n);
	if (cached) return cached;
	const window = new Float64Array(n);
	const a0 = 0.42;
	const a1 = 0.5;
	const a2 = 0.08;
	const denom = Math.max(1, n - 1);
	for (let i = 0; i < n; i++) {
		window[i] =
			a0 -
			a1 * Math.cos((2 * Math.PI * i) / denom) +
			a2 * Math.cos((4 * Math.PI * i) / denom);
	}
	const cosTable = new Float64Array(n);
	const sinTable = new Float64Array(n);
	for (let size = 2; size <= n; size <<= 1) {
		const half = size >> 1;
		const angleStep = (-2 * Math.PI) / size;
		for (let k = 0; k < half; k++) {
			const angle = angleStep * k;
			cosTable[half + k] = Math.cos(angle);
			sinTable[half + k] = Math.sin(angle);
		}
	}
	const ws: FftWorkspace = {
		window,
		cosTable,
		sinTable,
		real: new Float64Array(n),
		imag: new Float64Array(n),
	};
	if (fftWorkspaceCache.size >= 8) {
		const oldest = fftWorkspaceCache.keys().next().value;
		if (oldest !== undefined) fftWorkspaceCache.delete(oldest);
	}
	fftWorkspaceCache.set(n, ws);
	return ws;
}

function computeFftMagnitudes(timeDomain: Float32Array): Float32Array {
	const n = timeDomain.length;
	const { window, cosTable, sinTable, real, imag } = getFftWorkspace(n);
	imag.fill(0);

	for (let i = 0; i < n; i++) {
		real[i] = timeDomain[i] * window[i];
	}

	// Bit-reversal permutation
	let j = 0;
	for (let i = 0; i < n; i++) {
		if (i < j) {
			const tr = real[i];
			real[i] = real[j];
			real[j] = tr;
		}
		let bit = n >> 1;
		while (j >= bit && bit > 0) {
			j -= bit;
			bit >>= 1;
		}
		j += bit;
	}

	// Cooley-Tukey radix-2 DIT FFT
	for (let size = 2; size <= n; size <<= 1) {
		const half = size >> 1;
		for (let start = 0; start < n; start += size) {
			for (let k = 0; k < half; k++) {
				const wr = cosTable[half + k];
				const wi = sinTable[half + k];
				const evenIdx = start + k;
				const oddIdx = evenIdx + half;
				const tr = wr * real[oddIdx] - wi * imag[oddIdx];
				const ti = wr * imag[oddIdx] + wi * real[oddIdx];
				real[oddIdx] = real[evenIdx] - tr;
				imag[oddIdx] = imag[evenIdx] - ti;
				real[evenIdx] += tr;
				imag[evenIdx] += ti;
			}
		}
	}

	const bins = n >> 1;
	const mags = new Float32Array(bins);
	const invN = 1 / n;
	for (let i = 0; i < bins; i++) {
		const r = real[i];
		const im = imag[i];
		mags[i] = Math.sqrt(r * r + im * im) * invN;
	}
	return mags;
}

export interface VirtualAnalyserOptions extends VirtualAudioNodeOptions {
	fftSize?: number;
	maxDecibels?: number;
	minDecibels?: number;
	smoothingTimeConstant?: number;
}

export class VirtualAnalyserNode extends VirtualAudioNode {
	#fftSize = 2048;
	#minDecibels = -100;
	#maxDecibels = -30;
	#smoothingTimeConstant = 0.8;
	#ringBuffer = new Float32Array(2048);
	#hasCaptured = false;
	#prevMagnitudes: Float32Array | null = null;

	constructor(
		context: VirtualBaseAudioContext,
		options: VirtualAnalyserOptions | null = {},
	) {
		const opts = options ?? {};
		super(context, 1, 1, opts);
		const rawFftSize = opts.fftSize;
		if (rawFftSize !== undefined) {
			this.fftSize = rawFftSize;
		}
		const rawMinDb = opts.minDecibels;
		const rawMaxDb = opts.maxDecibels;
		if (rawMinDb !== undefined && rawMaxDb !== undefined) {
			if (
				!Number.isFinite(rawMinDb) ||
				!Number.isFinite(rawMaxDb) ||
				rawMinDb >= rawMaxDb
			) {
				throw new VirtualAudioRtcDOMException(
					'minDecibels must be finite and less than maxDecibels',
					'IndexSizeError',
				);
			}
			this.#minDecibels = rawMinDb;
			this.#maxDecibels = rawMaxDb;
		} else {
			if (rawMinDb !== undefined) {
				this.minDecibels = rawMinDb;
			}
			if (rawMaxDb !== undefined) {
				this.maxDecibels = rawMaxDb;
			}
		}
		const rawSmoothing = opts.smoothingTimeConstant;
		if (rawSmoothing !== undefined) {
			this.smoothingTimeConstant = rawSmoothing;
		}
	}

	get fftSize(): number {
		return this.#fftSize;
	}

	set fftSize(value: number) {
		const n = Math.floor(value);
		if (!isPowerOfTwo(n)) {
			throw new VirtualAudioRtcDOMException(
				'fftSize must be a power of 2 between 32 and 32768',
				'IndexSizeError',
			);
		}
		if (n !== this.#fftSize) {
			this.#fftSize = n;
			this.#ringBuffer = new Float32Array(n);
			this.#hasCaptured = false;
			this.#prevMagnitudes = null;
		}
	}

	get frequencyBinCount(): number {
		return this.#fftSize >> 1;
	}

	get minDecibels(): number {
		return this.#minDecibels;
	}

	set minDecibels(value: number) {
		if (!Number.isFinite(value) || value >= this.#maxDecibels) {
			throw new VirtualAudioRtcDOMException(
				'minDecibels must be less than maxDecibels',
				'IndexSizeError',
			);
		}
		this.#minDecibels = value;
	}

	get maxDecibels(): number {
		return this.#maxDecibels;
	}

	set maxDecibels(value: number) {
		if (!Number.isFinite(value) || value <= this.#minDecibels) {
			throw new VirtualAudioRtcDOMException(
				'maxDecibels must be greater than minDecibels',
				'IndexSizeError',
			);
		}
		this.#maxDecibels = value;
	}

	get smoothingTimeConstant(): number {
		return this.#smoothingTimeConstant;
	}

	set smoothingTimeConstant(value: number) {
		if (!Number.isFinite(value) || value < 0 || value > 1) {
			throw new VirtualAudioRtcDOMException(
				'smoothingTimeConstant must be in [0, 1]',
				'IndexSizeError',
			);
		}
		this.#smoothingTimeConstant = value;
	}

	getFloatTimeDomainData(array: Float32Array): void {
		this.#ensureSamples();
		const count = Math.min(array.length, this.#fftSize);
		for (let i = 0; i < count; i++) {
			array[i] = this.#ringBuffer[i];
		}
	}

	getByteTimeDomainData(array: Uint8Array): void {
		this.#ensureSamples();
		const count = Math.min(array.length, this.#fftSize);
		for (let i = 0; i < count; i++) {
			const scaled = Math.floor(128 * (this.#ringBuffer[i] + 1));
			array[i] = Math.max(0, Math.min(255, scaled));
		}
	}

	getFloatFrequencyData(array: Float32Array): void {
		const mags = this.#computeSmoothedMagnitudes();
		const count = Math.min(array.length, mags.length);
		for (let i = 0; i < count; i++) {
			const mag = mags[i];
			array[i] = mag > 0 ? 20 * Math.log10(mag) : -Infinity;
		}
	}

	getByteFrequencyData(array: Uint8Array): void {
		const mags = this.#computeSmoothedMagnitudes();
		const count = Math.min(array.length, mags.length);
		const range = this.#maxDecibels - this.#minDecibels;
		for (let i = 0; i < count; i++) {
			const mag = mags[i];
			const db = mag > 0 ? 20 * Math.log10(mag) : -Infinity;
			if (db <= this.#minDecibels || !Number.isFinite(db)) {
				array[i] = 0;
			} else if (db >= this.#maxDecibels) {
				array[i] = 255;
			} else {
				array[i] = Math.floor((255 * (db - this.#minDecibels)) / range);
			}
		}
	}

	protected override _process(
		numChannels: number,
		length: number,
		sampleRate: number,
		startTime: number,
		cache: Map<VirtualAudioNode, Float32Array[]>,
		visiting: Set<VirtualAudioNode>,
	): Float32Array[] {
		const inputs = this._renderInputs(
			numChannels,
			length,
			sampleRate,
			startTime,
			cache,
			visiting,
		);
		this.#captureFromChannels(inputs, length);
		return inputs;
	}

	#captureFromChannels(channels: Float32Array[], length: number): void {
		const n = this.#fftSize;
		const numCh = channels.length;
		if (numCh === 0 || length === 0) return;

		if (length >= n) {
			const offset = length - n;
			for (let i = 0; i < n; i++) {
				let sum = 0;
				for (let ch = 0; ch < numCh; ch++) {
					sum += channels[ch][offset + i];
				}
				this.#ringBuffer[i] = sum / numCh;
			}
		} else {
			this.#ringBuffer.copyWithin(0, length);
			const dstStart = n - length;
			for (let i = 0; i < length; i++) {
				let sum = 0;
				for (let ch = 0; ch < numCh; ch++) {
					sum += channels[ch][i];
				}
				this.#ringBuffer[dstStart + i] = sum / numCh;
			}
		}
		this.#hasCaptured = true;
	}

	#ensureSamples(): void {
		if (!this.#hasCaptured && this._inputNodes.size > 0) {
			const cache = new Map<VirtualAudioNode, Float32Array[]>();
			const visiting = new Set<VirtualAudioNode>();
			const channels = this._renderInputs(
				1,
				this.#fftSize,
				this.context.sampleRate,
				this.context.currentTime,
				cache,
				visiting,
			);
			this.#captureFromChannels(channels, this.#fftSize);
		}
	}

	#computeSmoothedMagnitudes(): Float32Array {
		this.#ensureSamples();
		const current = computeFftMagnitudes(this.#ringBuffer);
		if (
			!this.#prevMagnitudes ||
			this.#prevMagnitudes.length !== current.length
		) {
			this.#prevMagnitudes = current;
			return current;
		}
		const alpha = this.#smoothingTimeConstant;
		const out = new Float32Array(current.length);
		for (let i = 0; i < current.length; i++) {
			out[i] = alpha * this.#prevMagnitudes[i] + (1 - alpha) * current[i];
		}
		this.#prevMagnitudes = out;
		return out;
	}
}

// ---------------------------------------------------------------------------
// 5. WebAudio: VirtualBiquadFilterNode
// ---------------------------------------------------------------------------

export type VirtualBiquadFilterType =
	| 'lowpass'
	| 'highpass'
	| 'bandpass'
	| 'lowshelf'
	| 'highshelf'
	| 'peaking'
	| 'notch'
	| 'allpass';

export interface VirtualBiquadFilterOptions extends VirtualAudioNodeOptions {
	type?: VirtualBiquadFilterType;
	Q?: number;
	detune?: number;
	frequency?: number;
	gain?: number;
}

interface BiquadCoeffs {
	b0: number;
	b1: number;
	b2: number;
	a1: number;
	a2: number;
}

function computeBiquadCoeffs(
	type: VirtualBiquadFilterType,
	freqHz: number,
	sampleRate: number,
	q: number,
	gainDb: number,
): BiquadCoeffs {
	const nyquist = sampleRate / 2;
	const clampedFreq = Number.isFinite(freqHz)
		? Math.max(1e-3, Math.min(nyquist - 1e-3, freqHz))
		: 1e-3;
	const w0 = (2 * Math.PI * clampedFreq) / sampleRate;
	const cosW0 = Math.cos(w0);
	const sinW0 = Math.sin(w0);
	const safeQ = Number.isFinite(q) ? Math.max(1e-4, q) : 1e-4;
	const alpha = sinW0 / (2 * safeQ);
	const safeGainDb = Number.isFinite(gainDb) ? gainDb : 0;
	const a = safeGainDb === 0 ? 1 : Math.exp(safeGainDb * (Math.LN10 / 40));

	let b0 = 1;
	let b1 = 0;
	let b2 = 0;
	let a0 = 1;
	let a1 = 0;
	let a2 = 0;

	switch (type) {
		case 'lowpass':
			b0 = (1 - cosW0) / 2;
			b1 = 1 - cosW0;
			b2 = (1 - cosW0) / 2;
			a0 = 1 + alpha;
			a1 = -2 * cosW0;
			a2 = 1 - alpha;
			break;
		case 'highpass':
			b0 = (1 + cosW0) / 2;
			b1 = -(1 + cosW0);
			b2 = (1 + cosW0) / 2;
			a0 = 1 + alpha;
			a1 = -2 * cosW0;
			a2 = 1 - alpha;
			break;
		case 'bandpass':
			b0 = alpha;
			b1 = 0;
			b2 = -alpha;
			a0 = 1 + alpha;
			a1 = -2 * cosW0;
			a2 = 1 - alpha;
			break;
		case 'notch':
			b0 = 1;
			b1 = -2 * cosW0;
			b2 = 1;
			a0 = 1 + alpha;
			a1 = -2 * cosW0;
			a2 = 1 - alpha;
			break;
		case 'allpass':
			b0 = 1 - alpha;
			b1 = -2 * cosW0;
			b2 = 1 + alpha;
			a0 = 1 + alpha;
			a1 = -2 * cosW0;
			a2 = 1 - alpha;
			break;
		case 'peaking':
			b0 = 1 + alpha * a;
			b1 = -2 * cosW0;
			b2 = 1 - alpha * a;
			a0 = 1 + alpha / a;
			a1 = -2 * cosW0;
			a2 = 1 - alpha / a;
			break;
		case 'lowshelf': {
			const shelfAlpha = (sinW0 / 2) * Math.sqrt(2);
			const twoSqrtA = 2 * Math.sqrt(a) * shelfAlpha;
			b0 = a * (a + 1 - (a - 1) * cosW0 + twoSqrtA);
			b1 = 2 * a * (a - 1 - (a + 1) * cosW0);
			b2 = a * (a + 1 - (a - 1) * cosW0 - twoSqrtA);
			a0 = a + 1 + (a - 1) * cosW0 + twoSqrtA;
			a1 = -2 * (a - 1 + (a + 1) * cosW0);
			a2 = a + 1 + (a - 1) * cosW0 - twoSqrtA;
			break;
		}
		case 'highshelf': {
			const shelfAlpha = (sinW0 / 2) * Math.sqrt(2);
			const twoSqrtA = 2 * Math.sqrt(a) * shelfAlpha;
			b0 = a * (a + 1 + (a - 1) * cosW0 + twoSqrtA);
			b1 = -2 * a * (a - 1 + (a + 1) * cosW0);
			b2 = a * (a + 1 + (a - 1) * cosW0 - twoSqrtA);
			a0 = a + 1 - (a - 1) * cosW0 + twoSqrtA;
			a1 = 2 * (a - 1 - (a + 1) * cosW0);
			a2 = a + 1 - (a - 1) * cosW0 - twoSqrtA;
			break;
		}
	}

	return {
		b0: b0 / a0,
		b1: b1 / a0,
		b2: b2 / a0,
		a1: a1 / a0,
		a2: a2 / a0,
	};
}

export class VirtualBiquadFilterNode extends VirtualAudioNode {
	#type: VirtualBiquadFilterType = 'lowpass';
	readonly frequency: VirtualAudioParam;
	readonly detune: VirtualAudioParam;
	readonly Q: VirtualAudioParam;
	readonly gain: VirtualAudioParam;

	constructor(
		context: VirtualBaseAudioContext,
		options: VirtualBiquadFilterOptions | null = {},
	) {
		const opts = options ?? {};
		super(context, 1, 1, opts);
		const rawType = opts.type;
		if (rawType) {
			this.type = rawType;
		}
		const rawFreq = opts.frequency;
		const freqNum = rawFreq !== undefined ? Number(rawFreq) : 350;
		const initialFreq = Number.isFinite(freqNum) ? freqNum : 350;
		const rawDetune = opts.detune;
		const detuneNum = rawDetune !== undefined ? Number(rawDetune) : 0;
		const initialDetune = Number.isFinite(detuneNum) ? detuneNum : 0;
		const rawQ = opts.Q;
		const qNum = rawQ !== undefined ? Number(rawQ) : 1;
		const initialQ = Number.isFinite(qNum) ? qNum : 1;
		const rawGain = opts.gain;
		const gainNum = rawGain !== undefined ? Number(rawGain) : 0;
		const initialGain = Number.isFinite(gainNum) ? gainNum : 0;
		this.frequency = new VirtualAudioParam(
			initialFreq,
			10,
			context.sampleRate / 2,
		);
		this.detune = new VirtualAudioParam(initialDetune, -153600, 153600);
		this.Q = new VirtualAudioParam(initialQ, -FLOAT32_MAX, FLOAT32_MAX);
		this.gain = new VirtualAudioParam(initialGain, -40, 40);
	}

	get type(): VirtualBiquadFilterType {
		return this.#type;
	}

	set type(value: VirtualBiquadFilterType) {
		const valid: VirtualBiquadFilterType[] = [
			'lowpass',
			'highpass',
			'bandpass',
			'lowshelf',
			'highshelf',
			'peaking',
			'notch',
			'allpass',
		];
		const t = String(value);
		if (!valid.includes(t as VirtualBiquadFilterType)) {
			throw new TypeError(`Invalid BiquadFilterType: ${t}`);
		}
		this.#type = t as VirtualBiquadFilterType;
	}

	getFrequencyResponse(
		frequencyHz: Float32Array,
		magResponse: Float32Array,
		phaseResponse: Float32Array,
	): void {
		if (
			frequencyHz.length !== magResponse.length ||
			frequencyHz.length !== phaseResponse.length
		) {
			throw new VirtualAudioRtcDOMException(
				'frequencyHz, magResponse, and phaseResponse must have equal length',
				'InvalidAccessError',
			);
		}
		const effectiveFreq =
			this.frequency.value * detuneToRatio(this.detune.value);
		const coeffs = computeBiquadCoeffs(
			this.#type,
			effectiveFreq,
			this.context.sampleRate,
			this.Q.value,
			this.gain.value,
		);

		const wScale = (2 * Math.PI) / this.context.sampleRate;
		const { b0, b1, b2, a1, a2 } = coeffs;
		for (let i = 0; i < frequencyHz.length; i++) {
			const w = frequencyHz[i] * wScale;
			const cos1 = Math.cos(w);
			const sin1 = -Math.sin(w);
			const cos2 = cos1 * cos1 - sin1 * sin1;
			const sin2 = 2 * sin1 * cos1;

			const numR = b0 + b1 * cos1 + b2 * cos2;
			const numI = b1 * sin1 + b2 * sin2;
			const denR = 1 + a1 * cos1 + a2 * cos2;
			const denI = a1 * sin1 + a2 * sin2;

			const denMagSq = denR * denR + denI * denI;
			if (denMagSq === 0) {
				magResponse[i] = 0;
				phaseResponse[i] = 0;
				continue;
			}
			const invDen = 1 / denMagSq;
			const hr = (numR * denR + numI * denI) * invDen;
			const hi = (numI * denR - numR * denI) * invDen;
			magResponse[i] = Math.sqrt(hr * hr + hi * hi);
			phaseResponse[i] = Math.atan2(hi, hr);
		}
	}

	protected override _process(
		numChannels: number,
		length: number,
		sampleRate: number,
		startTime: number,
		cache: Map<VirtualAudioNode, Float32Array[]>,
		visiting: Set<VirtualAudioNode>,
	): Float32Array[] {
		const inputs = this._renderInputs(
			numChannels,
			length,
			sampleRate,
			startTime,
			cache,
			visiting,
		);
		const out: Float32Array[] = [];
		if (
			!this.frequency._hasEvents() &&
			!this.detune._hasEvents() &&
			!this.Q._hasEvents() &&
			!this.gain._hasEvents()
		) {
			const detuneVal = this.detune._getValueAtTime(startTime);
			const f =
				detuneVal === 0
					? this.frequency._getValueAtTime(startTime)
					: this.frequency._getValueAtTime(startTime) *
						detuneToRatio(detuneVal);
			const q = this.Q._getValueAtTime(startTime);
			const g = this.gain._getValueAtTime(startTime);
			const { b0, b1, b2, a1, a2 } = computeBiquadCoeffs(
				this.#type,
				f,
				sampleRate,
				q,
				g,
			);
			for (let ch = 0; ch < numChannels; ch++) {
				const src = inputs[ch];
				const dst = new Float32Array(length);
				let x1 = 0;
				let x2 = 0;
				let y1 = 0;
				let y2 = 0;
				for (let i = 0; i < length; i++) {
					const x0 = src[i];
					const y0 = b0 * x0 + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
					dst[i] = y0;
					x2 = x1;
					x1 = x0;
					y2 = y1;
					y1 = y0;
				}
				out.push(dst);
			}
			return out;
		}
		for (let ch = 0; ch < numChannels; ch++) {
			const src = inputs[ch];
			const dst = new Float32Array(length);
			let x1 = 0;
			let x2 = 0;
			let y1 = 0;
			let y2 = 0;
			let prevF = NaN;
			let prevQ = NaN;
			let prevG = NaN;
			let b0 = 0;
			let b1 = 0;
			let b2 = 0;
			let a1 = 0;
			let a2 = 0;
			for (let i = 0; i < length; i++) {
				const t = startTime + i / sampleRate;
				const detuneVal = this.detune._getValueAtTime(t);
				const f =
					detuneVal === 0
						? this.frequency._getValueAtTime(t)
						: this.frequency._getValueAtTime(t) * detuneToRatio(detuneVal);
				const q = this.Q._getValueAtTime(t);
				const g = this.gain._getValueAtTime(t);
				if (f !== prevF || q !== prevQ || g !== prevG) {
					prevF = f;
					prevQ = q;
					prevG = g;
					const c = computeBiquadCoeffs(this.#type, f, sampleRate, q, g);
					b0 = c.b0;
					b1 = c.b1;
					b2 = c.b2;
					a1 = c.a1;
					a2 = c.a2;
				}
				const x0 = src[i];
				const y0 = b0 * x0 + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
				dst[i] = y0;
				x2 = x1;
				x1 = x0;
				y2 = y1;
				y1 = y0;
			}
			out.push(dst);
		}
		return out;
	}
}

// ---------------------------------------------------------------------------
// 6. WebAudio: BaseAudioContext, AudioContext, OfflineAudioContext
// ---------------------------------------------------------------------------

export type VirtualAudioContextState = 'suspended' | 'running' | 'closed';

export class VirtualOfflineAudioCompletionEvent extends VirtualAudioRtcEvent {
	readonly renderedBuffer: VirtualAudioBuffer;

	constructor(renderedBuffer: VirtualAudioBuffer) {
		super('complete');
		this.renderedBuffer = renderedBuffer;
	}
}

function tryDecodePcmWav(arrayBuffer: ArrayBuffer): VirtualAudioBuffer | null {
	if (arrayBuffer.byteLength < 44) return null;
	const view = new DataView(arrayBuffer);
	const riff =
		String.fromCharCode(
			view.getUint8(0),
			view.getUint8(1),
			view.getUint8(2),
			view.getUint8(3),
		) === 'RIFF';
	const wave =
		String.fromCharCode(
			view.getUint8(8),
			view.getUint8(9),
			view.getUint8(10),
			view.getUint8(11),
		) === 'WAVE';
	if (!riff || !wave) return null;

	let offset = 12;
	let numChannels = 1;
	let sampleRate = 44100;
	let bitsPerSample = 16;
	let dataOffset = -1;
	let dataSize = 0;

	while (offset + 8 <= arrayBuffer.byteLength) {
		const chunkId = String.fromCharCode(
			view.getUint8(offset),
			view.getUint8(offset + 1),
			view.getUint8(offset + 2),
			view.getUint8(offset + 3),
		);
		const chunkSize = view.getUint32(offset + 4, true);
		const bodyStart = offset + 8;
		if (chunkId === 'fmt ' && chunkSize >= 16) {
			numChannels = view.getUint16(bodyStart + 2, true);
			sampleRate = view.getUint32(bodyStart + 4, true);
			bitsPerSample = view.getUint16(bodyStart + 14, true);
		} else if (chunkId === 'data') {
			dataOffset = bodyStart;
			dataSize = Math.min(chunkSize, arrayBuffer.byteLength - bodyStart);
			break;
		}
		offset = bodyStart + chunkSize + (chunkSize % 2);
	}

	if (dataOffset < 0 || numChannels < 1 || bitsPerSample < 8) return null;
	const bytesPerSample = bitsPerSample / 8;
	const totalFrames = Math.floor(dataSize / (numChannels * bytesPerSample));
	if (totalFrames < 1) return null;

	const buffer = new VirtualAudioBuffer({
		numberOfChannels: numChannels,
		length: totalFrames,
		sampleRate,
	});
	let pos = dataOffset;
	for (let frame = 0; frame < totalFrames; frame++) {
		for (let ch = 0; ch < numChannels; ch++) {
			let sample = 0;
			if (bitsPerSample === 8) {
				sample = (view.getUint8(pos) - 128) / 128;
				pos += 1;
			} else if (bitsPerSample === 16) {
				sample = view.getInt16(pos, true) / 32768;
				pos += 2;
			} else if (bitsPerSample === 32) {
				sample = view.getFloat32(pos, true);
				pos += 4;
			}
			buffer.getChannelData(ch)[frame] = sample;
		}
	}
	return buffer;
}

export class VirtualBaseAudioContext extends VirtualAudioRtcEventTarget {
	readonly destination: VirtualAudioDestinationNode;
	readonly sampleRate: number;
	readonly _audioCtxId: number = 0;
	onstatechange: ((event: VirtualAudioRtcEvent) => void) | null = null;

	protected _state: VirtualAudioContextState = 'suspended';
	protected _currentTime = 0;
	readonly #sources = new Set<VirtualAudioScheduledSourceNode>();
	readonly #scriptProcessors = new Set<VirtualScriptProcessorNode>();

	constructor(sampleRate = 44100, maxChannelCount = 2) {
		super();
		if (
			!Number.isFinite(sampleRate) ||
			sampleRate < 3000 ||
			sampleRate > 768000
		) {
			throw new VirtualAudioRtcDOMException(
				'sampleRate out of supported range',
				'NotSupportedError',
			);
		}
		this.sampleRate = sampleRate;
		this.destination = new VirtualAudioDestinationNode(this, maxChannelCount);
	}

	get state(): VirtualAudioContextState {
		return this._state;
	}

	get currentTime(): number {
		return this._currentTime;
	}

	createBuffer(
		numberOfChannels: number,
		length: number,
		sampleRate: number,
	): VirtualAudioBuffer {
		return new VirtualAudioBuffer({ numberOfChannels, length, sampleRate });
	}

	createBufferSource(): VirtualAudioBufferSourceNode {
		return new VirtualAudioBufferSourceNode(this);
	}

	createGain(): VirtualGainNode {
		return new VirtualGainNode(this);
	}

	createStereoPanner(): VirtualStereoPannerNode {
		return new VirtualStereoPannerNode(this);
	}

	createPanner(): VirtualPannerNode {
		return new VirtualPannerNode(this);
	}

	createOscillator(): VirtualOscillatorNode {
		return new VirtualOscillatorNode(this);
	}

	createAnalyser(): VirtualAnalyserNode {
		return new VirtualAnalyserNode(this);
	}

	createBiquadFilter(): VirtualBiquadFilterNode {
		return new VirtualBiquadFilterNode(this);
	}

	createScriptProcessor(
		bufferSize = 4096,
		numberOfInputChannels = 2,
		numberOfOutputChannels = 2,
	): VirtualScriptProcessorNode {
		const node = new VirtualScriptProcessorNode(
			this,
			bufferSize,
			numberOfInputChannels,
			numberOfOutputChannels,
		);
		this.#scriptProcessors.add(node);
		return node;
	}

	createPeriodicWave(
		real: Float32Array | readonly number[],
		imag: Float32Array | readonly number[],
		constraints?: { disableNormalization?: boolean },
	): VirtualPeriodicWave {
		return new VirtualPeriodicWave(this, {
			real,
			imag,
			disableNormalization: constraints?.disableNormalization,
		});
	}

	async decodeAudioData(
		audioData: ArrayBuffer,
		successCallback?: (decodedData: VirtualAudioBuffer) => void,
		errorCallback?: (error: Error) => void,
	): Promise<VirtualAudioBuffer> {
		if (!(audioData instanceof ArrayBuffer) || audioData.byteLength === 0) {
			const err = new VirtualAudioRtcDOMException(
				'Unable to decode empty audio data',
				'EncodingError',
			);
			errorCallback?.(err);
			throw err;
		}
		const wav = tryDecodePcmWav(audioData);
		const decoded =
			wav ??
			new VirtualAudioBuffer({
				numberOfChannels: 1,
				length: Math.max(1, Math.min(this.sampleRate, audioData.byteLength)),
				sampleRate: this.sampleRate,
			});
		successCallback?.(decoded);
		return decoded;
	}

	/** @internal */
	_registerSource(source: VirtualAudioScheduledSourceNode): void {
		this.#sources.add(source);
	}

	/** @internal */
	_emitHostCommand(
		_cmd: Record<string, unknown>,
		_transfer?: Transferable[],
	): void {
		// Implemented by VirtualAudioContext when a host audio hook is attached.
	}

	/** @internal */
	_collectOutputChain(startNode: VirtualAudioNode): {
		gainId?: number;
		pannerId?: number;
		chainNodeIds: number[];
	} {
		const chainNodeIds: number[] = [];
		let gainId: number | undefined;
		let pannerId: number | undefined;
		const visited = new Set<VirtualAudioNode>([startNode]);
		const queue: VirtualAudioNode[] = [];
		for (const next of startNode._outputNodes) {
			if (!visited.has(next)) {
				visited.add(next);
				queue.push(next);
			}
		}
		for (let head = 0; head < queue.length; head++) {
			const cur = queue[head];
			if (cur instanceof VirtualGainNode) {
				if (gainId === undefined) gainId = cur._audioNodeId;
				chainNodeIds.push(cur._audioNodeId);
			} else if (
				cur instanceof VirtualStereoPannerNode ||
				cur instanceof VirtualPannerNode
			) {
				if (pannerId === undefined) pannerId = cur._audioNodeId;
				chainNodeIds.push(cur._audioNodeId);
			}
			for (const next of cur._outputNodes) {
				if (!visited.has(next)) {
					visited.add(next);
					queue.push(next);
				}
			}
		}
		return { gainId, pannerId, chainNodeIds };
	}

	/** @internal */
	protected _setState(next: VirtualAudioContextState): void {
		if (this._state === next) return;
		this._state = next;
		this.dispatchEvent(new VirtualAudioRtcEvent('statechange'));
	}

	/** @internal */
	protected _notifySourcesEnd(endTime: number): void {
		for (const src of this.#sources) {
			src._notifyRenderEnd(endTime);
		}
	}

	/** @internal */
	protected _stepScriptProcessors(playbackTime: number): void {
		for (const sp of this.#scriptProcessors) {
			if (sp._outputNodes.size > 0 || sp._inputNodes.size > 0) {
				sp._stepVirtualAudioProcess(playbackTime);
			}
		}
	}
}

export interface VirtualAudioContextOptions {
	sampleRate?: number;
	latencyHint?: 'balanced' | 'interactive' | 'playback' | number;
	onHostCommand?: (
		cmd: Record<string, unknown>,
		transfer?: Transferable[],
	) => void;
	onHostDecode?: (
		ctxId: number,
		bufferId: number,
		data: ArrayBuffer,
	) => Promise<VirtualAudioBuffer | null>;
}

export class VirtualAudioContext extends VirtualBaseAudioContext {
	readonly baseLatency: number;
	readonly outputLatency: number;
	override readonly _audioCtxId: number;
	readonly #onHostCommand?: (
		cmd: Record<string, unknown>,
		transfer?: Transferable[],
	) => void;
	readonly #onHostDecode?: (
		ctxId: number,
		bufferId: number,
		data: ArrayBuffer,
	) => Promise<VirtualAudioBuffer | null>;

	constructor(options: VirtualAudioContextOptions | null = {}) {
		const opts = options ?? {};
		const sampleRate = Number(opts.sampleRate ?? 44100);
		super(sampleRate, 2);
		this._audioCtxId = nextAudioContextId++;
		this._state = 'running';
		this.baseLatency = 128 / sampleRate;
		this.outputLatency = 0;
		this.#onHostCommand = opts.onHostCommand;
		this.#onHostDecode = opts.onHostDecode;
		if (this.#onHostCommand) {
			this.#onHostCommand({
				type: 'audio_ctx_create',
				ctxId: this._audioCtxId,
				sampleRate: this.sampleRate,
				latencyHint: opts.latencyHint,
			});
		}
	}

	/** @internal */
	override _emitHostCommand(
		cmd: Record<string, unknown>,
		transfer?: Transferable[],
	): void {
		this.#onHostCommand?.(cmd, transfer);
	}

	override async decodeAudioData(
		audioData: ArrayBuffer,
		successCallback?: (decodedData: VirtualAudioBuffer) => void,
		errorCallback?: (error: Error) => void,
	): Promise<VirtualAudioBuffer> {
		if (!this.#onHostCommand) {
			return super.decodeAudioData(audioData, successCallback, errorCallback);
		}
		if (!(audioData instanceof ArrayBuffer) || audioData.byteLength === 0) {
			const err = new VirtualAudioRtcDOMException(
				'Unable to decode empty audio data',
				'EncodingError',
			);
			errorCallback?.(err);
			throw err;
		}
		const bufferId = nextAudioBufferId++;
		const copy = audioData.slice(0);
		this.#onHostCommand(
			{
				type: 'audio_decode',
				ctxId: this._audioCtxId,
				bufferId,
				data: copy,
			},
			[copy],
		);
		let decoded: VirtualAudioBuffer | null = null;
		if (this.#onHostDecode) {
			try {
				decoded = await this.#onHostDecode(
					this._audioCtxId,
					bufferId,
					audioData,
				);
			} catch {
				decoded = null;
			}
		}
		if (!decoded) {
			const wav = tryDecodePcmWav(audioData);
			if (wav) {
				decoded = new VirtualAudioBuffer(
					{
						numberOfChannels: wav.numberOfChannels,
						length: wav.length,
						sampleRate: wav.sampleRate,
					},
					bufferId,
					false,
				);
				for (let ch = 0; ch < wav.numberOfChannels; ch++) {
					decoded.getChannelData(ch).set(wav.getChannelData(ch));
				}
			} else {
				decoded = new VirtualAudioBuffer(
					{
						numberOfChannels: 1,
						length: Math.max(
							1,
							Math.min(this.sampleRate, audioData.byteLength),
						),
						sampleRate: this.sampleRate,
					},
					bufferId,
					false,
				);
			}
		}
		successCallback?.(decoded);
		return decoded;
	}

	async resume(): Promise<void> {
		if (this._state === 'closed') {
			throw new VirtualAudioRtcDOMException(
				'Cannot resume a closed AudioContext',
				'InvalidStateError',
			);
		}
		this._setState('running');
		this._emitHostCommand({
			type: 'audio_ctx_resume',
			ctxId: this._audioCtxId,
		});
	}

	async suspend(): Promise<void> {
		if (this._state === 'closed') {
			throw new VirtualAudioRtcDOMException(
				'Cannot suspend a closed AudioContext',
				'InvalidStateError',
			);
		}
		this._setState('suspended');
		this._emitHostCommand({
			type: 'audio_ctx_suspend',
			ctxId: this._audioCtxId,
		});
	}

	async close(): Promise<void> {
		this._setState('closed');
		this._emitHostCommand({
			type: 'audio_ctx_close',
			ctxId: this._audioCtxId,
		});
	}

	getOutputTimestamp(): { contextTime: number; performanceTime: number } {
		return {
			contextTime: this._currentTime,
			performanceTime: this._currentTime * 1000,
		};
	}

	advanceTime(seconds: number): void {
		if (this._state !== 'running' || !Number.isFinite(seconds) || seconds < 0) {
			return;
		}
		const prevTime = this._currentTime;
		this._currentTime += seconds;
		this._stepScriptProcessors(prevTime);
		this._notifySourcesEnd(this._currentTime);
	}
}

export interface VirtualOfflineAudioContextOptions {
	numberOfChannels?: number;
	length: number;
	sampleRate: number;
}

export class VirtualOfflineAudioContext extends VirtualBaseAudioContext {
	get [Symbol.toStringTag](): string {
		return 'OfflineAudioContext';
	}
	readonly length: number;
	readonly #numberOfChannels: number;
	#renderingStarted = false;
	oncomplete: ((event: VirtualOfflineAudioCompletionEvent) => void) | null =
		null;

	constructor(options: VirtualOfflineAudioContextOptions);
	constructor(numberOfChannels: number, length: number, sampleRate: number);
	constructor(
		arg1: number | VirtualOfflineAudioContextOptions,
		arg2?: number,
		arg3?: number,
	) {
		let numberOfChannels: number;
		let length: number;
		let sampleRate: number;
		if (typeof arg1 === 'object' && arg1 !== null) {
			numberOfChannels = Math.floor(Number(arg1.numberOfChannels ?? 1));
			length = Math.floor(Number(arg1.length));
			sampleRate = Number(arg1.sampleRate);
		} else {
			numberOfChannels = Math.floor(arg1);
			length = Math.floor(arg2 ?? 0);
			sampleRate = Number(arg3 ?? 0);
		}
		if (
			!Number.isInteger(numberOfChannels) ||
			numberOfChannels < 1 ||
			numberOfChannels > 32
		) {
			throw new VirtualAudioRtcDOMException(
				'numberOfChannels must be between 1 and 32',
				'NotSupportedError',
			);
		}
		if (!Number.isFinite(length) || length < 1) {
			throw new VirtualAudioRtcDOMException(
				'length must be at least 1',
				'NotSupportedError',
			);
		}
		super(sampleRate, numberOfChannels);
		this.#numberOfChannels = numberOfChannels;
		this.length = length;
	}

	async startRendering(): Promise<VirtualAudioBuffer> {
		if (this.#renderingStarted) {
			throw new VirtualAudioRtcDOMException(
				'startRendering has already been called',
				'InvalidStateError',
			);
		}
		this.#renderingStarted = true;
		this._setState('running');

		const cache = new Map<VirtualAudioNode, Float32Array[]>();
		const visiting = new Set<VirtualAudioNode>();
		const renderedChannels = this.destination._render(
			this.#numberOfChannels,
			this.length,
			this.sampleRate,
			0,
			cache,
			visiting,
		);

		const outputBuffer = new VirtualAudioBuffer({
			numberOfChannels: this.#numberOfChannels,
			length: this.length,
			sampleRate: this.sampleRate,
		});
		for (let ch = 0; ch < this.#numberOfChannels; ch++) {
			outputBuffer.getChannelData(ch).set(renderedChannels[ch]);
		}

		this._currentTime = this.length / this.sampleRate;
		this._notifySourcesEnd(this._currentTime);
		this._setState('closed');
		this.dispatchEvent(new VirtualOfflineAudioCompletionEvent(outputBuffer));
		return outputBuffer;
	}

	async suspend(suspendTime: number): Promise<void> {
		const time = Number(suspendTime);
		if (!Number.isFinite(time) || time < 0) {
			throw new VirtualAudioRtcDOMException(
				'suspendTime must be non-negative',
				'InvalidStateError',
			);
		}
		this._setState('suspended');
	}

	async resume(): Promise<void> {
		if (this._state === 'closed') {
			throw new VirtualAudioRtcDOMException(
				'Cannot resume a closed OfflineAudioContext',
				'InvalidStateError',
			);
		}
		this._setState('running');
	}
}

// ---------------------------------------------------------------------------
// 7. Media Capture: VirtualMediaStreamTrack and VirtualMediaStream
// ---------------------------------------------------------------------------

export type VirtualMediaStreamTrackKind = 'audio' | 'video';
export type VirtualMediaStreamTrackState = 'live' | 'ended';

export interface VirtualMediaStreamTrackInit {
	id?: string;
	kind?: VirtualMediaStreamTrackKind;
	label?: string;
	enabled?: boolean;
	muted?: boolean;
	contentHint?: string;
	settings?: Record<string, unknown>;
	constraints?: Record<string, unknown>;
}

export class VirtualMediaStreamTrack extends VirtualAudioRtcEventTarget {
	readonly id: string;
	readonly kind: VirtualMediaStreamTrackKind;
	readonly label: string;
	enabled: boolean;
	contentHint: string;

	#muted: boolean;
	#readyState: VirtualMediaStreamTrackState = 'live';
	#settings: Record<string, unknown>;
	#constraints: Record<string, unknown>;

	onended: ((event: VirtualAudioRtcEvent) => void) | null = null;
	onmute: ((event: VirtualAudioRtcEvent) => void) | null = null;
	onunmute: ((event: VirtualAudioRtcEvent) => void) | null = null;

	constructor(init: VirtualMediaStreamTrackInit | null = {}) {
		super();
		const opts = init ?? {};
		this.id =
			opts.id !== undefined && opts.id !== null
				? String(opts.id)
				: generateVirtualUuid();
		this.kind = opts.kind ?? 'audio';
		this.label =
			opts.label !== undefined && opts.label !== null
				? String(opts.label)
				: this.kind === 'video'
					? 'Virtual Video Track'
					: 'Virtual Audio Track';
		this.enabled = Boolean(opts.enabled ?? true);
		this.#muted = Boolean(opts.muted ?? false);
		this.contentHint = String(opts.contentHint ?? '');
		this.#constraints = opts.constraints ? { ...opts.constraints } : {};
		const settings: Record<string, unknown> =
			this.kind === 'video'
				? {
						deviceId: `virtual-${this.kind}-device`,
						width: 1280,
						height: 720,
						frameRate: 30,
					}
				: {
						deviceId: `virtual-${this.kind}-device`,
						sampleRate: 48000,
						channelCount: 1,
					};
		if (opts.settings) Object.assign(settings, opts.settings);
		this.#settings = settings;
	}

	get muted(): boolean {
		return this.#muted;
	}

	get readyState(): VirtualMediaStreamTrackState {
		return this.#readyState;
	}

	stop(): void {
		if (this.#readyState === 'ended') return;
		this.#readyState = 'ended';
	}

	clone(): VirtualMediaStreamTrack {
		const copy = new VirtualMediaStreamTrack({
			kind: this.kind,
			label: this.label,
			enabled: this.enabled,
			muted: this.#muted,
			contentHint: this.contentHint,
			settings: { ...this.#settings },
			constraints: { ...this.#constraints },
		});
		if (this.#readyState === 'ended') {
			copy.stop();
		}
		return copy;
	}

	getCapabilities(): Record<string, unknown> {
		if (this.kind === 'video') {
			return {
				deviceId: this.#settings.deviceId,
				width: { min: 1, max: 3840 },
				height: { min: 1, max: 2160 },
				frameRate: { min: 1, max: 60 },
			};
		}
		return {
			deviceId: this.#settings.deviceId,
			sampleRate: { min: 8000, max: 96000 },
			channelCount: { min: 1, max: 2 },
		};
	}

	getConstraints(): Record<string, unknown> {
		return { ...this.#constraints };
	}

	getSettings(): Record<string, unknown> {
		return { ...this.#settings };
	}

	async applyConstraints(
		constraints: Record<string, unknown> | null = {},
	): Promise<void> {
		const next = constraints ?? {};
		this.#constraints = { ...next };
		for (const k in next) {
			if (!Object.prototype.hasOwnProperty.call(next, k)) continue;
			const v = next[k];
			if (
				typeof v === 'number' ||
				typeof v === 'string' ||
				typeof v === 'boolean'
			) {
				this.#settings[k] = v;
			}
		}
	}

	/** @internal */
	_setMuted(muted: boolean): void {
		if (this.#muted === muted) return;
		this.#muted = muted;
		this.dispatchEvent(new VirtualAudioRtcEvent(muted ? 'mute' : 'unmute'));
	}

	/** @internal */
	_endFromSource(): void {
		if (this.#readyState === 'ended') return;
		this.#readyState = 'ended';
		this.dispatchEvent(new VirtualAudioRtcEvent('ended'));
	}
}

export class VirtualMediaStreamTrackEvent extends VirtualAudioRtcEvent {
	readonly track: VirtualMediaStreamTrack;

	constructor(type: string, init: { track: VirtualMediaStreamTrack }) {
		if (!init || typeof init !== 'object' || !init.track) {
			throw new TypeError(
				"Failed to construct 'MediaStreamTrackEvent': member 'track' is required.",
			);
		}
		super(type);
		this.track = init.track;
	}
}

export class VirtualMediaStream extends VirtualAudioRtcEventTarget {
	get [Symbol.toStringTag](): string {
		return 'MediaStream';
	}
	readonly id: string;
	readonly #tracks: VirtualMediaStreamTrack[] = [];

	onaddtrack: ((event: VirtualMediaStreamTrackEvent) => void) | null = null;
	onremovetrack: ((event: VirtualMediaStreamTrackEvent) => void) | null = null;
	onactive: ((event: VirtualAudioRtcEvent) => void) | null = null;
	oninactive: ((event: VirtualAudioRtcEvent) => void) | null = null;

	constructor(
		streamOrTracks?: VirtualMediaStream | readonly VirtualMediaStreamTrack[],
	) {
		super();
		this.id = generateVirtualUuid();
		if (streamOrTracks instanceof VirtualMediaStream) {
			for (const t of streamOrTracks.getTracks()) {
				this.#tracks.push(t);
			}
		} else if (Array.isArray(streamOrTracks)) {
			for (const t of streamOrTracks) {
				if (!this.#tracks.includes(t)) {
					this.#tracks.push(t);
				}
			}
		}
	}

	get active(): boolean {
		return this.#tracks.some((t) => t.readyState === 'live');
	}

	getTracks(): VirtualMediaStreamTrack[] {
		return [...this.#tracks];
	}

	getAudioTracks(): VirtualMediaStreamTrack[] {
		return this.#tracks.filter((t) => t.kind === 'audio');
	}

	getVideoTracks(): VirtualMediaStreamTrack[] {
		return this.#tracks.filter((t) => t.kind === 'video');
	}

	getTrackById(trackId: string): VirtualMediaStreamTrack | null {
		const id = String(trackId);
		return this.#tracks.find((t) => t.id === id) ?? null;
	}

	addTrack(track: VirtualMediaStreamTrack): void {
		if (this.#tracks.includes(track)) return;
		const wasActive = this.active;
		this.#tracks.push(track);
		this.dispatchEvent(new VirtualMediaStreamTrackEvent('addtrack', { track }));
		if (!wasActive && this.active) {
			this.dispatchEvent(new VirtualAudioRtcEvent('active'));
		}
	}

	removeTrack(track: VirtualMediaStreamTrack): void {
		const idx = this.#tracks.indexOf(track);
		if (idx === -1) return;
		const wasActive = this.active;
		this.#tracks.splice(idx, 1);
		this.dispatchEvent(
			new VirtualMediaStreamTrackEvent('removetrack', { track }),
		);
		if (wasActive && !this.active) {
			this.dispatchEvent(new VirtualAudioRtcEvent('inactive'));
		}
	}

	clone(): VirtualMediaStream {
		const tracks = this.#tracks;
		const len = tracks.length;
		const clonedTracks = new Array<VirtualMediaStreamTrack>(len);
		for (let i = 0; i < len; i++) {
			clonedTracks[i] = tracks[i].clone();
		}
		return new VirtualMediaStream(clonedTracks);
	}
}

// ---------------------------------------------------------------------------
// 8. WebRTC: SessionDescription, IceCandidate, DataChannel, PeerConnection
// ---------------------------------------------------------------------------

export type VirtualRTCSdpType = 'offer' | 'pranswer' | 'answer' | 'rollback';

export interface VirtualRTCSessionDescriptionInit {
	type: VirtualRTCSdpType;
	sdp?: string;
}

export class VirtualRTCSessionDescription {
	get [Symbol.toStringTag](): string {
		return 'RTCSessionDescription';
	}
	readonly type: VirtualRTCSdpType;
	readonly sdp: string;

	constructor(init: VirtualRTCSessionDescriptionInit) {
		const type = init ? String(init.type) : '';
		if (
			!init ||
			(type !== 'offer' &&
				type !== 'pranswer' &&
				type !== 'answer' &&
				type !== 'rollback')
		) {
			throw new TypeError(`Invalid RTCSdpType: ${type}`);
		}
		this.type = type;
		const rawSdp = init.sdp;
		this.sdp = rawSdp !== undefined ? String(rawSdp) : '';
	}

	toJSON(): { type: VirtualRTCSdpType; sdp: string } {
		return {
			type: this.type,
			sdp: this.sdp,
		};
	}
}

export interface VirtualRTCIceCandidateInit {
	candidate?: string;
	sdpMid?: string | null;
	sdpMLineIndex?: number | null;
	usernameFragment?: string | null;
}

export class VirtualRTCIceCandidate {
	get [Symbol.toStringTag](): string {
		return 'RTCIceCandidate';
	}
	readonly candidate: string;
	readonly sdpMid: string | null;
	readonly sdpMLineIndex: number | null;
	readonly usernameFragment: string | null;
	readonly foundation: string | null;
	readonly component: 'rtp' | 'rtcp' | null;
	readonly priority: number | null;
	readonly address: string | null;
	readonly protocol: 'udp' | 'tcp' | null;
	readonly port: number | null;
	readonly type: 'host' | 'srflx' | 'prflx' | 'relay' | null;
	readonly tcpType: 'active' | 'passive' | 'so' | null;
	readonly relatedAddress: string | null;
	readonly relatedPort: number | null;

	constructor(init: VirtualRTCIceCandidateInit | null = {}) {
		const opts = init ?? {};
		const rawCandidate = opts.candidate;
		const rawSdpMid = opts.sdpMid;
		const rawSdpMLineIndex = opts.sdpMLineIndex;
		const rawUsernameFragment = opts.usernameFragment;
		if (
			rawSdpMid === undefined &&
			rawSdpMLineIndex === undefined &&
			rawCandidate === undefined
		) {
			if (init !== null) {
				throw new TypeError('sdpMid and sdpMLineIndex cannot both be null');
			}
			this.candidate = '';
			this.sdpMid = null;
			this.sdpMLineIndex = null;
		} else {
			if (rawSdpMid === null && rawSdpMLineIndex === null) {
				throw new TypeError('sdpMid and sdpMLineIndex cannot both be null');
			}
			this.candidate = rawCandidate !== undefined ? String(rawCandidate) : '';
			this.sdpMid =
				rawSdpMid !== undefined && rawSdpMid !== null
					? String(rawSdpMid)
					: null;
			if (rawSdpMLineIndex !== undefined && rawSdpMLineIndex !== null) {
				const idx = Number(rawSdpMLineIndex);
				this.sdpMLineIndex = Number.isFinite(idx)
					? Math.trunc(idx) & 0xffff
					: 0;
			} else {
				this.sdpMLineIndex = null;
			}
		}
		this.usernameFragment =
			rawUsernameFragment !== undefined && rawUsernameFragment !== null
				? String(rawUsernameFragment)
				: null;

		let foundation: string | null = null;
		let component: 'rtp' | 'rtcp' | null = null;
		let protocol: 'udp' | 'tcp' | null = null;
		let priority: number | null = null;
		let address: string | null = null;
		let port: number | null = null;
		let type: 'host' | 'srflx' | 'prflx' | 'relay' | null = null;
		let tcpType: 'active' | 'passive' | 'so' | null = null;
		let relatedAddress: string | null = null;
		let relatedPort: number | null = null;

		const trimmed = this.candidate.trim();
		if (trimmed.startsWith('candidate:')) {
			const parts: string[] = [];
			const len = trimmed.length;
			let i = 10;
			while (i < len) {
				while (i < len && trimmed.charCodeAt(i) <= 32) i++;
				if (i >= len) break;
				const s = i;
				while (i < len && trimmed.charCodeAt(i) > 32) i++;
				parts.push(trimmed.slice(s, i));
			}
			if (parts.length >= 8) {
				foundation = parts[0] || null;
				component = parts[1] === '1' ? 'rtp' : parts[1] === '2' ? 'rtcp' : null;
				const rawProto = parts[2];
				if (rawProto === 'udp' || rawProto === 'UDP') {
					protocol = 'udp';
				} else if (rawProto === 'tcp' || rawProto === 'TCP') {
					protocol = 'tcp';
				} else if (rawProto && rawProto.length === 3) {
					const proto = rawProto.toLowerCase();
					protocol = proto === 'udp' || proto === 'tcp' ? proto : null;
				} else {
					protocol = null;
				}
				const prio = Number(parts[3]);
				priority = Number.isFinite(prio) ? prio : null;
				address = parts[4] || null;
				const portNum = Number(parts[5]);
				port = Number.isFinite(portNum) ? portNum : null;
				if (parts[6] === 'typ') {
					const t = parts[7];
					if (t === 'host' || t === 'srflx' || t === 'prflx' || t === 'relay') {
						type = t;
					}
				}
				for (let i = 8; i + 1 < parts.length; i += 2) {
					if (parts[i] === 'raddr') relatedAddress = parts[i + 1];
					else if (parts[i] === 'rport') {
						const rp = Number(parts[i + 1]);
						relatedPort = Number.isFinite(rp) ? rp : null;
					} else if (parts[i] === 'tcptype') {
						const tt = parts[i + 1];
						if (tt === 'active' || tt === 'passive' || tt === 'so') {
							tcpType = tt;
						}
					}
				}
			}
		}

		this.foundation = foundation;
		this.component = component;
		this.priority = priority;
		this.address = address;
		this.protocol = protocol;
		this.port = port;
		this.type = type;
		this.tcpType = tcpType;
		this.relatedAddress = relatedAddress;
		this.relatedPort = relatedPort;
	}

	toJSON(): VirtualRTCIceCandidateInit {
		return {
			candidate: this.candidate,
			sdpMid: this.sdpMid,
			sdpMLineIndex: this.sdpMLineIndex,
			usernameFragment: this.usernameFragment,
		};
	}
}

export type VirtualRTCDataChannelState =
	'connecting' | 'open' | 'closing' | 'closed';

export interface VirtualRTCDataChannelInit {
	ordered?: boolean;
	maxPacketLifeTime?: number | null;
	maxRetransmits?: number | null;
	protocol?: string;
	negotiated?: boolean;
	id?: number | null;
}

export class VirtualRTCMessageEvent extends VirtualAudioRtcEvent {
	readonly data: string | ArrayBuffer;

	constructor(data: string | ArrayBuffer) {
		super('message');
		this.data = data;
	}
}

export class VirtualRTCDataChannel extends VirtualAudioRtcEventTarget {
	readonly label: string;
	readonly ordered: boolean;
	readonly maxPacketLifeTime: number | null;
	readonly maxRetransmits: number | null;
	readonly protocol: string;
	readonly negotiated: boolean;
	readonly id: number | null;

	binaryType: 'blob' | 'arraybuffer' = 'arraybuffer';
	bufferedAmountLowThreshold = 0;

	#readyState: VirtualRTCDataChannelState = 'connecting';
	#bufferedAmount = 0;
	#peerChannel: VirtualRTCDataChannel | null = null;
	#bytesSent = 0;
	#messagesSent = 0;

	onopen: ((event: VirtualAudioRtcEvent) => void) | null = null;
	onclosing: ((event: VirtualAudioRtcEvent) => void) | null = null;
	onclose: ((event: VirtualAudioRtcEvent) => void) | null = null;
	onmessage: ((event: VirtualRTCMessageEvent) => void) | null = null;
	onerror: ((event: VirtualAudioRtcEvent) => void) | null = null;
	onbufferedamountlow: ((event: VirtualAudioRtcEvent) => void) | null = null;

	constructor(label: string, init: VirtualRTCDataChannelInit | null = {}) {
		super();
		const opts = init ?? {};
		this.label = String(label);
		this.ordered = Boolean(opts.ordered ?? true);
		const rawMaxPacketLifeTime = opts.maxPacketLifeTime;
		if (rawMaxPacketLifeTime !== undefined && rawMaxPacketLifeTime !== null) {
			const n = Number(rawMaxPacketLifeTime);
			this.maxPacketLifeTime = Number.isFinite(n)
				? Math.trunc(n) & 0xffff
				: null;
		} else {
			this.maxPacketLifeTime = null;
		}
		const rawMaxRetransmits = opts.maxRetransmits;
		if (rawMaxRetransmits !== undefined && rawMaxRetransmits !== null) {
			const n = Number(rawMaxRetransmits);
			this.maxRetransmits = Number.isFinite(n) ? Math.trunc(n) & 0xffff : null;
		} else {
			this.maxRetransmits = null;
		}
		this.protocol = String(opts.protocol ?? '');
		this.negotiated = Boolean(opts.negotiated);
		const rawId = opts.id;
		if (rawId !== undefined && rawId !== null) {
			const n = Number(rawId);
			this.id = Number.isFinite(n) ? Math.trunc(n) & 0xffff : null;
		} else {
			this.id = null;
		}
	}

	get readyState(): VirtualRTCDataChannelState {
		return this.#readyState;
	}

	get bufferedAmount(): number {
		return this.#bufferedAmount;
	}

	send(data: string | ArrayBuffer | ArrayBufferView): void {
		if (this.#readyState !== 'open') {
			throw new VirtualAudioRtcDOMException(
				'RTCDataChannel.readyState is not "open"',
				'InvalidStateError',
			);
		}
		let payload: string | ArrayBuffer;
		let byteLen: number;
		if (typeof data === 'string') {
			payload = data;
			byteLen = encodeUtf8Bytes(data).byteLength;
		} else {
			const copied = cloneBytes(data);
			payload = copied.buffer.slice(0) as ArrayBuffer;
			byteLen = copied.byteLength;
		}

		const prevBuffered = this.#bufferedAmount;
		this.#bufferedAmount += byteLen;
		this.#bytesSent += byteLen;
		this.#messagesSent += 1;

		const peer = this.#peerChannel;
		queueMicrotask(() => {
			this.#bufferedAmount = Math.max(0, this.#bufferedAmount - byteLen);
			if (
				prevBuffered > this.bufferedAmountLowThreshold &&
				this.#bufferedAmount <= this.bufferedAmountLowThreshold
			) {
				this.dispatchEvent(new VirtualAudioRtcEvent('bufferedamountlow'));
			}
			if (peer && peer.#readyState === 'open') {
				peer.dispatchEvent(new VirtualRTCMessageEvent(payload));
			}
		});
	}

	close(): void {
		if (this.#readyState === 'closed' || this.#readyState === 'closing') {
			return;
		}
		const peer = this.#peerChannel;
		this.#readyState = 'closing';
		this.dispatchEvent(new VirtualAudioRtcEvent('closing'));
		this.#readyState = 'closed';
		this.#peerChannel = null;
		this.dispatchEvent(new VirtualAudioRtcEvent('close'));

		if (peer && peer.#readyState !== 'closed') {
			peer.#peerChannel = null;
			peer.close();
		}
	}

	/** @internal */
	_linkPeer(peer: VirtualRTCDataChannel): void {
		this.#peerChannel = peer;
		if (this.#readyState === 'connecting') {
			this.#readyState = 'open';
			this.dispatchEvent(new VirtualAudioRtcEvent('open'));
		}
	}

	/** @internal */
	_getStatsSummary(): Record<string, unknown> {
		return {
			type: 'data-channel',
			id: `dc-${this.id ?? this.label}`,
			label: this.label,
			state: this.#readyState,
			messagesSent: this.#messagesSent,
			bytesSent: this.#bytesSent,
		};
	}
}

export class VirtualRTCDataChannelEvent extends VirtualAudioRtcEvent {
	readonly channel: VirtualRTCDataChannel;

	constructor(type: string, init: { channel: VirtualRTCDataChannel }) {
		if (!init || typeof init !== 'object' || !init.channel) {
			throw new TypeError(
				"Failed to construct 'RTCDataChannelEvent': member 'channel' is required.",
			);
		}
		super(type);
		this.channel = init.channel;
	}
}

export class VirtualRTCPeerConnectionIceEvent extends VirtualAudioRtcEvent {
	readonly candidate: VirtualRTCIceCandidate | null;

	constructor(
		type: string,
		init: { candidate?: VirtualRTCIceCandidate | null } | null = {},
	) {
		super(type);
		const opts = init ?? {};
		this.candidate = opts.candidate ?? null;
	}
}

export class VirtualRTCRtpSender {
	track: VirtualMediaStreamTrack | null;
	#streams: VirtualMediaStream[];
	#parameters: Record<string, unknown> = {
		encodings: [{}],
		headerExtensions: [],
		codecs: [],
		rtcp: { cname: 'virtual-cname', reducedSize: true },
	};

	constructor(
		track: VirtualMediaStreamTrack | null,
		streams: VirtualMediaStream[] = [],
	) {
		this.track = track;
		this.#streams = [...streams];
	}

	async replaceTrack(withTrack: VirtualMediaStreamTrack | null): Promise<void> {
		if (
			withTrack !== null &&
			this.track !== null &&
			withTrack.kind !== this.track.kind
		) {
			throw new TypeError('Replacement track kind must match existing track');
		}
		this.track = withTrack;
	}

	getParameters(): Record<string, unknown> {
		return { ...this.#parameters };
	}

	async setParameters(parameters: Record<string, unknown>): Promise<void> {
		this.#parameters = { ...this.#parameters, ...parameters };
	}

	setStreams(...streams: VirtualMediaStream[]): void {
		this.#streams = [...streams];
	}

	/** @internal */
	_getStreams(): VirtualMediaStream[] {
		return [...this.#streams];
	}

	async getStats(): Promise<Map<string, Record<string, unknown>>> {
		const stats = new Map<string, Record<string, unknown>>();
		if (this.track) {
			stats.set(`outbound-rtp-${this.track.id}`, {
				type: 'outbound-rtp',
				id: `outbound-rtp-${this.track.id}`,
				kind: this.track.kind,
				packetsSent: 0,
				bytesSent: 0,
			});
		}
		return stats;
	}
}

export class VirtualRTCRtpReceiver {
	readonly track: VirtualMediaStreamTrack;
	#parameters: Record<string, unknown> = {
		headerExtensions: [],
		codecs: [],
		rtcp: { cname: 'virtual-remote-cname', reducedSize: true },
	};

	constructor(track: VirtualMediaStreamTrack) {
		this.track = track;
	}

	getParameters(): Record<string, unknown> {
		return { ...this.#parameters };
	}

	getContributingSources(): unknown[] {
		return [];
	}

	getSynchronizationSources(): unknown[] {
		return [];
	}

	async getStats(): Promise<Map<string, Record<string, unknown>>> {
		const stats = new Map<string, Record<string, unknown>>();
		stats.set(`inbound-rtp-${this.track.id}`, {
			type: 'inbound-rtp',
			id: `inbound-rtp-${this.track.id}`,
			kind: this.track.kind,
			packetsReceived: 0,
			bytesReceived: 0,
		});
		return stats;
	}
}

export class VirtualRTCTrackEvent extends VirtualAudioRtcEvent {
	readonly receiver: VirtualRTCRtpReceiver;
	readonly track: VirtualMediaStreamTrack;
	readonly streams: readonly VirtualMediaStream[];

	constructor(
		type: string,
		init: {
			receiver: VirtualRTCRtpReceiver;
			track: VirtualMediaStreamTrack;
			streams?: readonly VirtualMediaStream[];
		},
	) {
		super(type);
		this.receiver = init.receiver;
		this.track = init.track;
		const rawStreams = init.streams;
		this.streams = rawStreams ? [...rawStreams] : [];
	}
}

export type VirtualRTCSignalingState =
	| 'stable'
	| 'have-local-offer'
	| 'have-remote-offer'
	| 'have-local-pranswer'
	| 'have-remote-pranswer'
	| 'closed';

export type VirtualRTCIceGatheringState = 'new' | 'gathering' | 'complete';

export type VirtualRTCIceConnectionState =
	| 'new'
	| 'checking'
	| 'connected'
	| 'completed'
	| 'failed'
	| 'disconnected'
	| 'closed';

export type VirtualRTCPeerConnectionState =
	'new' | 'connecting' | 'connected' | 'disconnected' | 'failed' | 'closed';

export class VirtualRTCSignalingContext {
	readonly #peers = new Map<string, WeakRef<VirtualRTCPeerConnection>>();

	register(token: string, pc: VirtualRTCPeerConnection): void {
		this.#peers.set(token, new WeakRef(pc));
	}

	lookup(token: string): VirtualRTCPeerConnection | null {
		const ref = this.#peers.get(token);
		if (!ref) return null;
		const pc = ref.deref() ?? null;
		if (!pc) {
			this.#peers.delete(token);
		}
		return pc;
	}

	unregister(token: string): void {
		this.#peers.delete(token);
	}
}

const defaultSignalingContext = new VirtualRTCSignalingContext();

export interface VirtualRTCConfiguration {
	iceServers?: Array<{
		urls: string | string[];
		username?: string;
		credential?: string;
	}>;
	iceTransportPolicy?: 'all' | 'relay';
	bundlePolicy?: 'balanced' | 'max-compat' | 'max-bundle';
	rtcpMuxPolicy?: 'require';
	signalingContext?: VirtualRTCSignalingContext;
}

export class VirtualRTCPeerConnection extends VirtualAudioRtcEventTarget {
	#configuration: VirtualRTCConfiguration;
	#signalingContext: VirtualRTCSignalingContext;
	#peerToken: string;
	#remotePeer: VirtualRTCPeerConnection | null = null;

	#signalingState: VirtualRTCSignalingState = 'stable';
	#iceGatheringState: VirtualRTCIceGatheringState = 'new';
	#iceConnectionState: VirtualRTCIceConnectionState = 'new';
	#connectionState: VirtualRTCPeerConnectionState = 'new';

	#currentLocalDescription: VirtualRTCSessionDescription | null = null;
	#pendingLocalDescription: VirtualRTCSessionDescription | null = null;
	#currentRemoteDescription: VirtualRTCSessionDescription | null = null;
	#pendingRemoteDescription: VirtualRTCSessionDescription | null = null;

	readonly #senders: VirtualRTCRtpSender[] = [];
	readonly #receivers: VirtualRTCRtpReceiver[] = [];
	readonly #dataChannels: VirtualRTCDataChannel[] = [];
	readonly #remoteIceCandidates: VirtualRTCIceCandidate[] = [];
	readonly #linkedChannelIds = new Set<number>();
	readonly #deliveredTrackIds = new Set<string>();
	#nextChannelId = 0;

	onconnectionstatechange: ((event: VirtualAudioRtcEvent) => void) | null =
		null;
	ondatachannel: ((event: VirtualRTCDataChannelEvent) => void) | null = null;
	onicecandidate: ((event: VirtualRTCPeerConnectionIceEvent) => void) | null =
		null;
	onicecandidateerror: ((event: VirtualAudioRtcEvent) => void) | null = null;
	oniceconnectionstatechange: ((event: VirtualAudioRtcEvent) => void) | null =
		null;
	onicegatheringstatechange: ((event: VirtualAudioRtcEvent) => void) | null =
		null;
	onnegotiationneeded: ((event: VirtualAudioRtcEvent) => void) | null = null;
	onsignalingstatechange: ((event: VirtualAudioRtcEvent) => void) | null = null;
	ontrack: ((event: VirtualRTCTrackEvent) => void) | null = null;

	constructor(configuration: VirtualRTCConfiguration | null = {}) {
		super();
		const cfg = configuration ?? {};
		this.#configuration = { ...cfg };
		this.#signalingContext = cfg.signalingContext ?? defaultSignalingContext;
		const rawId = generateVirtualUuid();
		this.#peerToken =
			rawId.slice(0, 8) +
			rawId.slice(9, 13) +
			rawId.slice(14, 18) +
			rawId.slice(19, 23) +
			rawId.slice(24);
		this.#signalingContext.register(this.#peerToken, this);
	}

	get signalingState(): VirtualRTCSignalingState {
		return this.#signalingState;
	}

	get iceGatheringState(): VirtualRTCIceGatheringState {
		return this.#iceGatheringState;
	}

	get iceConnectionState(): VirtualRTCIceConnectionState {
		return this.#iceConnectionState;
	}

	get connectionState(): VirtualRTCPeerConnectionState {
		return this.#connectionState;
	}

	get canTrickleIceCandidates(): boolean | null {
		return this.remoteDescription ? true : null;
	}

	get currentLocalDescription(): VirtualRTCSessionDescription | null {
		return this.#currentLocalDescription;
	}

	get pendingLocalDescription(): VirtualRTCSessionDescription | null {
		return this.#pendingLocalDescription;
	}

	get localDescription(): VirtualRTCSessionDescription | null {
		return this.#pendingLocalDescription ?? this.#currentLocalDescription;
	}

	get currentRemoteDescription(): VirtualRTCSessionDescription | null {
		return this.#currentRemoteDescription;
	}

	get pendingRemoteDescription(): VirtualRTCSessionDescription | null {
		return this.#pendingRemoteDescription;
	}

	get remoteDescription(): VirtualRTCSessionDescription | null {
		return this.#pendingRemoteDescription ?? this.#currentRemoteDescription;
	}

	getConfiguration(): VirtualRTCConfiguration {
		return { ...this.#configuration };
	}

	setConfiguration(configuration: VirtualRTCConfiguration | null = {}): void {
		this.#assertNotClosed();
		this.#configuration = configuration
			? { ...this.#configuration, ...configuration }
			: { ...this.#configuration };
	}

	async createOffer(): Promise<VirtualRTCSessionDescription> {
		this.#assertNotClosed();
		return new VirtualRTCSessionDescription({
			type: 'offer',
			sdp: this.#buildSdp('offer'),
		});
	}

	async createAnswer(): Promise<VirtualRTCSessionDescription> {
		this.#assertNotClosed();
		if (
			this.#signalingState !== 'have-remote-offer' &&
			this.#signalingState !== 'have-local-pranswer'
		) {
			throw new VirtualAudioRtcDOMException(
				`Cannot createAnswer in signalingState "${this.#signalingState}"`,
				'InvalidStateError',
			);
		}
		return new VirtualRTCSessionDescription({
			type: 'answer',
			sdp: this.#buildSdp('answer'),
		});
	}

	async setLocalDescription(
		description?: VirtualRTCSessionDescriptionInit,
	): Promise<void> {
		this.#assertNotClosed();
		const desc = description
			? new VirtualRTCSessionDescription(description)
			: this.#signalingState === 'have-remote-offer'
				? await this.createAnswer()
				: await this.createOffer();

		if (desc.type === 'offer') {
			this.#pendingLocalDescription = desc;
			this.#setSignalingState('have-local-offer');
		} else if (desc.type === 'answer') {
			if (
				this.#signalingState !== 'have-remote-offer' &&
				this.#signalingState !== 'have-local-pranswer'
			) {
				throw new VirtualAudioRtcDOMException(
					`Failed to set local answer sdp: Called in wrong state: ${this.#signalingState}`,
					'InvalidStateError',
				);
			}
			this.#currentLocalDescription = desc;
			this.#pendingLocalDescription = null;
			this.#currentRemoteDescription =
				this.#pendingRemoteDescription ?? this.#currentRemoteDescription;
			this.#pendingRemoteDescription = null;
			this.#setSignalingState('stable');
		} else if (desc.type === 'pranswer') {
			this.#pendingLocalDescription = desc;
			this.#setSignalingState('have-local-pranswer');
		} else if (desc.type === 'rollback') {
			this.#pendingLocalDescription = null;
			this.#setSignalingState('stable');
			return;
		}

		this.#startIceGathering();
		this.#tryEstablishPeerLink();
	}

	async setRemoteDescription(
		description: VirtualRTCSessionDescriptionInit,
	): Promise<void> {
		this.#assertNotClosed();
		const desc = new VirtualRTCSessionDescription(description);

		const remoteToken = this.#extractPeerToken(desc.sdp);
		if (remoteToken && remoteToken !== this.#peerToken) {
			const peer = this.#signalingContext.lookup(remoteToken);
			if (peer) {
				this.#remotePeer = peer;
			}
		}

		if (desc.type === 'offer') {
			this.#pendingRemoteDescription = desc;
			this.#setSignalingState('have-remote-offer');
		} else if (desc.type === 'answer') {
			if (
				this.#signalingState !== 'have-local-offer' &&
				this.#signalingState !== 'have-remote-pranswer'
			) {
				throw new VirtualAudioRtcDOMException(
					`Failed to set remote answer sdp: Called in wrong state: ${this.#signalingState}`,
					'InvalidStateError',
				);
			}
			this.#currentRemoteDescription = desc;
			this.#pendingRemoteDescription = null;
			this.#currentLocalDescription =
				this.#pendingLocalDescription ?? this.#currentLocalDescription;
			this.#pendingLocalDescription = null;
			this.#setSignalingState('stable');
		} else if (desc.type === 'pranswer') {
			if (
				this.#signalingState !== 'have-local-offer' &&
				this.#signalingState !== 'have-remote-pranswer'
			) {
				throw new VirtualAudioRtcDOMException(
					`Failed to set remote pranswer sdp: Called in wrong state: ${this.#signalingState}`,
					'InvalidStateError',
				);
			}
			this.#pendingRemoteDescription = desc;
			this.#setSignalingState('have-remote-pranswer');
		} else if (desc.type === 'rollback') {
			this.#pendingRemoteDescription = null;
			this.#setSignalingState('stable');
			return;
		}

		this.#tryEstablishPeerLink();
	}

	async addIceCandidate(
		candidate?: VirtualRTCIceCandidate | VirtualRTCIceCandidateInit | null,
	): Promise<void> {
		this.#assertNotClosed();
		if (!this.remoteDescription) {
			throw new VirtualAudioRtcDOMException(
				'Cannot addIceCandidate before remoteDescription is set',
				'InvalidStateError',
			);
		}
		if (!candidate) {
			return;
		}
		const ice =
			candidate instanceof VirtualRTCIceCandidate
				? candidate
				: new VirtualRTCIceCandidate(candidate);
		if (ice.candidate === '') {
			return;
		}
		this.#remoteIceCandidates.push(ice);
	}

	createDataChannel(
		label: string,
		options: VirtualRTCDataChannelInit | null = {},
	): VirtualRTCDataChannel {
		this.#assertNotClosed();
		const opts = options ?? {};
		if (
			opts.maxRetransmits !== undefined &&
			opts.maxRetransmits !== null &&
			opts.maxPacketLifeTime !== undefined &&
			opts.maxPacketLifeTime !== null
		) {
			throw new TypeError(
				'Both maxPacketLifeTime and maxRetransmits cannot be set.',
			);
		}
		const id = opts.id ?? this.#nextChannelId++;
		const channel = new VirtualRTCDataChannel(label, { ...opts, id });
		this.#dataChannels.push(channel);

		if (this.#connectionState === 'connected' && this.#remotePeer) {
			this.#linkDataChannelWithPeer(channel, this.#remotePeer);
		} else {
			queueMicrotask(() => {
				if (this.#signalingState !== 'closed') {
					this.dispatchEvent(new VirtualAudioRtcEvent('negotiationneeded'));
				}
			});
		}

		return channel;
	}

	addTrack(
		track: VirtualMediaStreamTrack,
		...streams: VirtualMediaStream[]
	): VirtualRTCRtpSender {
		this.#assertNotClosed();
		if (this.#senders.some((s) => s.track === track)) {
			throw new VirtualAudioRtcDOMException(
				'Track has already been added to this RTCPeerConnection',
				'InvalidAccessError',
			);
		}
		const sender = new VirtualRTCRtpSender(track, streams);
		this.#senders.push(sender);
		queueMicrotask(() => {
			if (this.#signalingState !== 'closed') {
				this.dispatchEvent(new VirtualAudioRtcEvent('negotiationneeded'));
			}
		});
		return sender;
	}

	removeTrack(sender: VirtualRTCRtpSender): void {
		this.#assertNotClosed();
		if (!this.#senders.includes(sender)) {
			throw new VirtualAudioRtcDOMException(
				'Sender does not belong to this RTCPeerConnection',
				'InvalidAccessError',
			);
		}
		sender.track = null;
	}

	getSenders(): VirtualRTCRtpSender[] {
		return [...this.#senders];
	}

	getReceivers(): VirtualRTCRtpReceiver[] {
		return [...this.#receivers];
	}

	restartIce(): void {
		if (this.#signalingState === 'closed') return;
		this.#setIceGatheringState('new');
		this.#startIceGathering();
	}

	async getStats(
		selector?: VirtualMediaStreamTrack | null,
	): Promise<Map<string, Record<string, unknown>>> {
		const report = new Map<string, Record<string, unknown>>();
		let dataChannelsOpened = 0;
		let dataChannelsClosed = 0;
		const dcs = this.#dataChannels;
		for (let i = 0; i < dcs.length; i++) {
			const state = dcs[i].readyState;
			if (state === 'open') dataChannelsOpened++;
			else if (state === 'closed') dataChannelsClosed++;
		}
		report.set('peer-connection', {
			type: 'peer-connection',
			id: 'peer-connection',
			timestamp: Date.now(),
			dataChannelsOpened,
			dataChannelsClosed,
		});
		for (const dc of this.#dataChannels) {
			const summary = dc._getStatsSummary();
			report.set(String(summary.id), summary);
		}
		for (const sender of this.#senders) {
			if (selector && sender.track !== selector) continue;
			const sStats = await sender.getStats();
			for (const [k, v] of sStats) {
				report.set(k, v);
			}
		}
		for (const receiver of this.#receivers) {
			if (selector && receiver.track !== selector) continue;
			const rStats = await receiver.getStats();
			for (const [k, v] of rStats) {
				report.set(k, v);
			}
		}
		return report;
	}

	close(): void {
		if (this.#signalingState === 'closed') return;
		this.#signalingContext.unregister(this.#peerToken);
		for (const dc of this.#dataChannels) {
			try {
				dc.close();
			} catch {
				// Ignore data channel close errors during teardown.
			}
		}
		this.#setSignalingState('closed');
		this.#setIceConnectionState('closed');
		this.#setConnectionState('closed');
		this.#remotePeer = null;
	}

	#assertNotClosed(): void {
		if (this.#signalingState === 'closed') {
			throw new VirtualAudioRtcDOMException(
				'RTCPeerConnection is closed',
				'InvalidStateError',
			);
		}
	}

	#setSignalingState(state: VirtualRTCSignalingState): void {
		if (this.#signalingState === state) return;
		this.#signalingState = state;
		this.dispatchEvent(new VirtualAudioRtcEvent('signalingstatechange'));
	}

	#setIceGatheringState(state: VirtualRTCIceGatheringState): void {
		if (this.#iceGatheringState === state) return;
		this.#iceGatheringState = state;
		this.dispatchEvent(new VirtualAudioRtcEvent('icegatheringstatechange'));
	}

	#setIceConnectionState(state: VirtualRTCIceConnectionState): void {
		if (this.#iceConnectionState === state) return;
		this.#iceConnectionState = state;
		this.dispatchEvent(new VirtualAudioRtcEvent('iceconnectionstatechange'));
	}

	#setConnectionState(state: VirtualRTCPeerConnectionState): void {
		if (this.#connectionState === state) return;
		this.#connectionState = state;
		this.dispatchEvent(new VirtualAudioRtcEvent('connectionstatechange'));
	}

	#buildSdp(kind: 'offer' | 'answer'): string {
		const lines = [
			'v=0',
			`o=stomp-virtual ${this.#peerToken} 2 IN IP4 127.0.0.1`,
			's=-',
			't=0 0',
			`a=msid-semantic: WMS`,
		];
		if (this.#dataChannels.length > 0 || kind === 'answer') {
			lines.push(
				'm=application 9 UDP/DTLS/SCTP webrtc-datachannel',
				'c=IN IP4 0.0.0.0',
				'a=mid:0',
				'a=sctp-port:5000',
			);
		}
		for (let i = 0; i < this.#senders.length; i++) {
			const track = this.#senders[i].track;
			if (!track) continue;
			lines.push(
				`m=${track.kind} 9 UDP/TLS/RTP/SAVPF 111`,
				'c=IN IP4 0.0.0.0',
				`a=mid:${i + 1}`,
				`a=msid:- ${track.id}`,
			);
		}
		return `${lines.join('\r\n')}\r\n`;
	}

	#extractPeerToken(sdp: string): string | null {
		const match = /^o=stomp-virtual\s+([a-f0-9]+)\s+/m.exec(sdp);
		return match ? match[1] : null;
	}

	#startIceGathering(): void {
		if (this.#iceGatheringState === 'complete') return;
		this.#setIceGatheringState('gathering');
		const ufrag = this.#peerToken.slice(0, 8);
		const candidate = new VirtualRTCIceCandidate({
			candidate: `candidate:1 1 udp 2122260223 127.0.0.1 54400 typ host`,
			sdpMid: '0',
			sdpMLineIndex: 0,
			usernameFragment: ufrag,
		});
		queueMicrotask(() => {
			if (this.#signalingState === 'closed') return;
			this.dispatchEvent(
				new VirtualRTCPeerConnectionIceEvent('icecandidate', { candidate }),
			);
			this.#setIceGatheringState('complete');
			this.dispatchEvent(
				new VirtualRTCPeerConnectionIceEvent('icecandidate', {
					candidate: null,
				}),
			);
		});
	}

	#tryEstablishPeerLink(): void {
		if (
			this.#signalingState !== 'stable' ||
			!this.#currentLocalDescription ||
			!this.#currentRemoteDescription
		) {
			return;
		}
		const peer = this.#remotePeer;
		if (!peer || peer.#signalingState === 'closed') return;

		if (this.#connectionState !== 'connected') {
			this.#setIceConnectionState('connected');
			this.#setConnectionState('connected');
		}
		if (peer.#connectionState !== 'connected') {
			peer.#setIceConnectionState('connected');
			peer.#setConnectionState('connected');
		}

		// Pair all local data channels to the remote peer and vice versa.
		for (const dc of this.#dataChannels) {
			this.#linkDataChannelWithPeer(dc, peer);
		}
		for (const dc of peer.#dataChannels) {
			peer.#linkDataChannelWithPeer(dc, this);
		}

		// Deliver remote tracks to each peer.
		this.#deliverTracksToPeer(peer);
		peer.#deliverTracksToPeer(this);
	}

	#linkDataChannelWithPeer(
		localChannel: VirtualRTCDataChannel,
		peer: VirtualRTCPeerConnection,
	): void {
		const cid = localChannel.id ?? 0;
		if (this.#linkedChannelIds.has(cid)) return;
		this.#linkedChannelIds.add(cid);

		const remoteChannel = new VirtualRTCDataChannel(localChannel.label, {
			ordered: localChannel.ordered,
			maxPacketLifeTime: localChannel.maxPacketLifeTime,
			maxRetransmits: localChannel.maxRetransmits,
			protocol: localChannel.protocol,
			negotiated: localChannel.negotiated,
			id: localChannel.id,
		});
		peer.#dataChannels.push(remoteChannel);
		peer.#linkedChannelIds.add(cid);

		queueMicrotask(() => {
			if (
				this.#signalingState === 'closed' ||
				peer.#signalingState === 'closed'
			) {
				return;
			}
			localChannel._linkPeer(remoteChannel);
			remoteChannel._linkPeer(localChannel);
			peer.dispatchEvent(
				new VirtualRTCDataChannelEvent('datachannel', {
					channel: remoteChannel,
				}),
			);
		});
	}

	#deliverTracksToPeer(peer: VirtualRTCPeerConnection): void {
		for (const sender of this.#senders) {
			const track = sender.track;
			if (!track || peer.#deliveredTrackIds.has(track.id)) continue;
			peer.#deliveredTrackIds.add(track.id);
			const remoteTrack = track.clone();
			const receiver = new VirtualRTCRtpReceiver(remoteTrack);
			peer.#receivers.push(receiver);
			const streams = sender._getStreams();
			queueMicrotask(() => {
				if (peer.#signalingState === 'closed') return;
				peer.dispatchEvent(
					new VirtualRTCTrackEvent('track', {
						receiver,
						track: remoteTrack,
						streams,
					}),
				);
			});
		}
	}
}

// ---------------------------------------------------------------------------
// 9. MediaStream Recording: VirtualMediaBlob, VirtualBlobEvent, VirtualMediaRecorder
// ---------------------------------------------------------------------------

export class VirtualMediaBlob {
	readonly size: number;
	readonly type: string;
	readonly #bytes: Uint8Array;

	constructor(parts: Array<Uint8Array | string> = [], type = '') {
		const chunks: Uint8Array[] = [];
		let total = 0;
		for (const part of parts) {
			const bytes =
				typeof part === 'string' ? encodeUtf8Bytes(part) : new Uint8Array(part);
			chunks.push(bytes);
			total += bytes.byteLength;
		}
		const merged = new Uint8Array(total);
		let offset = 0;
		for (const c of chunks) {
			merged.set(c, offset);
			offset += c.byteLength;
		}
		this.#bytes = merged;
		this.size = merged.byteLength;
		if (typeof type === 'string') {
			switch (type) {
				case '':
				case 'text/plain':
				case 'text/html':
				case 'application/json':
				case 'application/octet-stream':
				case 'image/png':
				case 'image/jpeg':
				case 'image/webp':
				case 'audio/mpeg':
				case 'audio/ogg':
				case 'audio/webm':
				case 'video/mp4':
				case 'video/webm':
					this.type = type;
					break;
				default:
					this.type = type.toLowerCase();
					break;
			}
		} else {
			this.type = String(type).toLowerCase();
		}
	}

	async arrayBuffer(): Promise<ArrayBuffer> {
		return this.#bytes.buffer.slice(0) as ArrayBuffer;
	}

	async bytes(): Promise<Uint8Array> {
		return new Uint8Array(this.#bytes);
	}

	async text(): Promise<string> {
		return decodeUtf8Bytes(this.#bytes);
	}

	slice(start = 0, end = this.size, contentType = ''): VirtualMediaBlob {
		const size = this.size;
		const rawStart = Number(start);
		const s0 = Number.isNaN(rawStart)
			? 0
			: Number.isFinite(rawStart)
				? Math.trunc(rawStart)
				: rawStart;
		const rawEnd = Number(end);
		const e0 = Number.isNaN(rawEnd)
			? 0
			: Number.isFinite(rawEnd)
				? Math.trunc(rawEnd)
				: rawEnd;
		const s = s0 < 0 ? Math.max(size + s0, 0) : Math.min(s0, size);
		const e = e0 < 0 ? Math.max(size + e0, 0) : Math.min(e0, size);
		const sliced = this.#bytes.slice(s, Math.max(s, e));
		return new VirtualMediaBlob([sliced], contentType);
	}
}

export class VirtualBlobEvent extends VirtualAudioRtcEvent {
	readonly data: VirtualMediaBlob;
	readonly timecode: number;

	constructor(
		type: string,
		init: { data: VirtualMediaBlob; timecode?: number },
	) {
		super(type);
		this.data = init.data;
		this.timecode = init.timecode ?? Date.now();
	}
}

export type VirtualRecordingState = 'inactive' | 'recording' | 'paused';

export interface VirtualMediaRecorderOptions {
	mimeType?: string;
	audioBitsPerSecond?: number;
	videoBitsPerSecond?: number;
	bitsPerSecond?: number;
}

function isSupportedMediaRecorderMime(mime: string): boolean {
	switch (mime) {
		case '':
		case 'audio/webm':
		case 'audio/webm;codecs=opus':
		case 'audio/ogg':
		case 'audio/ogg;codecs=opus':
		case 'audio/mp4':
		case 'video/webm':
		case 'video/webm;codecs=vp8':
		case 'video/webm;codecs=vp9':
		case 'video/webm;codecs=vp8,opus':
		case 'video/webm;codecs=vp9,opus':
		case 'video/mp4':
			return true;
		default:
			return false;
	}
}

function isAsciiWs(c: number): boolean {
	return c === 32 || c === 9 || c === 10 || c === 13 || c === 12 || c === 11;
}

function normalizeMimeForCheck(mimeType: string): string {
	if (typeof mimeType === 'string') {
		switch (mimeType) {
			case '':
			case 'audio/webm':
			case 'audio/ogg':
			case 'audio/mp4':
			case 'audio/mpeg':
			case 'audio/wav':
			case 'video/webm':
			case 'video/mp4':
			case 'video/ogg':
			case 'application/octet-stream':
				return mimeType;
			default:
				break;
		}
	}
	const s = String(mimeType).trim().toLowerCase();
	const len = s.length;
	let out = '';
	let i = 0;
	let start = 0;
	while (i < len) {
		const c = s.charCodeAt(i);
		if (c === 59 || c === 61) {
			let l = i;
			while (l > start && isAsciiWs(s.charCodeAt(l - 1))) l--;
			let r = i + 1;
			while (r < len && isAsciiWs(s.charCodeAt(r))) r++;
			if (l !== i || r !== i + 1) {
				out += s.slice(start, l) + s[i];
				start = r;
				i = r;
				continue;
			}
		}
		i++;
	}
	return start === 0 ? s : out + s.slice(start);
}

export class VirtualMediaRecorder extends VirtualAudioRtcEventTarget {
	readonly stream: VirtualMediaStream;
	readonly mimeType: string;
	readonly videoBitsPerSecond: number;
	readonly audioBitsPerSecond: number;

	#state: VirtualRecordingState = 'inactive';
	#chunkSeq = 0;
	#timerId: ReturnType<typeof setInterval> | null = null;

	ondataavailable: ((event: VirtualBlobEvent) => void) | null = null;
	onerror: ((event: VirtualAudioRtcEvent) => void) | null = null;
	onpause: ((event: VirtualAudioRtcEvent) => void) | null = null;
	onresume: ((event: VirtualAudioRtcEvent) => void) | null = null;
	onstart: ((event: VirtualAudioRtcEvent) => void) | null = null;
	onstop: ((event: VirtualAudioRtcEvent) => void) | null = null;

	static isTypeSupported(mimeType: string): boolean {
		return isSupportedMediaRecorderMime(normalizeMimeForCheck(mimeType));
	}

	constructor(
		stream: VirtualMediaStream,
		options: VirtualMediaRecorderOptions | null = {},
	) {
		super();
		const opts = options ?? {};
		const requestedMime = String(opts.mimeType ?? '');
		if (requestedMime && !VirtualMediaRecorder.isTypeSupported(requestedMime)) {
			throw new VirtualAudioRtcDOMException(
				`Unsupported MediaRecorder mimeType: ${requestedMime}`,
				'NotSupportedError',
			);
		}
		this.stream = stream;
		this.mimeType =
			requestedMime ||
			(stream.getVideoTracks().length > 0 ? 'video/webm' : 'audio/webm');
		const fallbackBps = opts.bitsPerSecond;
		const audioBps = Number(opts.audioBitsPerSecond ?? fallbackBps ?? 128000);
		const videoBps = Number(opts.videoBitsPerSecond ?? fallbackBps ?? 2500000);
		this.audioBitsPerSecond =
			Number.isFinite(audioBps) && audioBps >= 0 ? audioBps : 128000;
		this.videoBitsPerSecond =
			Number.isFinite(videoBps) && videoBps >= 0 ? videoBps : 2500000;
	}

	get state(): VirtualRecordingState {
		return this.#state;
	}

	start(timeslice?: number): void {
		if (this.#state !== 'inactive') {
			throw new VirtualAudioRtcDOMException(
				'MediaRecorder is already recording or paused',
				'InvalidStateError',
			);
		}
		this.#state = 'recording';
		this.#chunkSeq = 0;
		this.dispatchEvent(new VirtualAudioRtcEvent('start'));

		if (timeslice !== undefined) {
			const ms = Number(timeslice);
			if (Number.isFinite(ms) && ms > 0) {
				this.#timerId = setInterval(
					() => {
						if (this.#state === 'recording') {
							this.#emitChunk();
						}
					},
					Math.min(0x7fffffff, Math.max(1, Math.floor(ms))),
				);
			}
		}
	}

	pause(): void {
		if (this.#state === 'inactive') {
			throw new VirtualAudioRtcDOMException(
				'MediaRecorder is inactive',
				'InvalidStateError',
			);
		}
		if (this.#state === 'paused') return;
		this.#state = 'paused';
		this.dispatchEvent(new VirtualAudioRtcEvent('pause'));
	}

	resume(): void {
		if (this.#state === 'inactive') {
			throw new VirtualAudioRtcDOMException(
				'MediaRecorder is inactive',
				'InvalidStateError',
			);
		}
		if (this.#state === 'recording') return;
		this.#state = 'recording';
		this.dispatchEvent(new VirtualAudioRtcEvent('resume'));
	}

	requestData(): void {
		if (this.#state === 'inactive') {
			throw new VirtualAudioRtcDOMException(
				'MediaRecorder is inactive',
				'InvalidStateError',
			);
		}
		this.#emitChunk();
	}

	stop(): void {
		if (this.#state === 'inactive') {
			throw new VirtualAudioRtcDOMException(
				'MediaRecorder is inactive',
				'InvalidStateError',
			);
		}
		if (this.#timerId !== null) {
			clearInterval(this.#timerId);
			this.#timerId = null;
		}
		this.#state = 'inactive';
		this.#emitChunk();
		this.dispatchEvent(new VirtualAudioRtcEvent('stop'));
	}

	#emitChunk(): void {
		this.#chunkSeq += 1;
		const trackCount = this.stream.getTracks().length;
		const payload = encodeUtf8Bytes(
			`stomp-media-chunk:${this.#chunkSeq}:${this.mimeType}:${trackCount}`,
		);
		const blob = new VirtualMediaBlob([payload], this.mimeType);
		this.dispatchEvent(
			new VirtualBlobEvent('dataavailable', {
				data: blob,
				timecode: Date.now(),
			}),
		);
	}
}

const WEB_AUDIO_RTC_TO_STRING_TAGS: ReadonlyArray<
	readonly [{ prototype: object }, string]
> = [
	[VirtualAudioRtcDOMException, 'DOMException'],
	[VirtualAudioRtcEvent, 'Event'],
	[VirtualAudioRtcEventTarget, 'EventTarget'],
	[VirtualAudioParam, 'AudioParam'],
	[VirtualPeriodicWave, 'PeriodicWave'],
	[VirtualAudioNode, 'AudioNode'],
	[VirtualAudioDestinationNode, 'AudioDestinationNode'],
	[VirtualGainNode, 'GainNode'],
	[VirtualStereoPannerNode, 'StereoPannerNode'],
	[VirtualPannerNode, 'PannerNode'],
	[VirtualAudioScheduledSourceNode, 'AudioScheduledSourceNode'],
	[VirtualOscillatorNode, 'OscillatorNode'],
	[VirtualAudioBufferSourceNode, 'AudioBufferSourceNode'],
	[VirtualAudioProcessingEvent, 'AudioProcessingEvent'],
	[VirtualScriptProcessorNode, 'ScriptProcessorNode'],
	[VirtualAnalyserNode, 'AnalyserNode'],
	[VirtualBiquadFilterNode, 'BiquadFilterNode'],
	[VirtualOfflineAudioCompletionEvent, 'OfflineAudioCompletionEvent'],
	[VirtualBaseAudioContext, 'BaseAudioContext'],
	[VirtualAudioContext, 'AudioContext'],
	[VirtualMediaStreamTrack, 'MediaStreamTrack'],
	[VirtualMediaStreamTrackEvent, 'MediaStreamTrackEvent'],
	[VirtualRTCMessageEvent, 'MessageEvent'],
	[VirtualRTCDataChannel, 'RTCDataChannel'],
	[VirtualRTCDataChannelEvent, 'RTCDataChannelEvent'],
	[VirtualRTCPeerConnectionIceEvent, 'RTCPeerConnectionIceEvent'],
	[VirtualRTCRtpSender, 'RTCRtpSender'],
	[VirtualRTCRtpReceiver, 'RTCRtpReceiver'],
	[VirtualRTCTrackEvent, 'RTCTrackEvent'],
	[VirtualRTCSignalingContext, 'RTCSignalingContext'],
	[VirtualRTCPeerConnection, 'RTCPeerConnection'],
	[VirtualMediaBlob, 'Blob'],
	[VirtualBlobEvent, 'BlobEvent'],
	[VirtualMediaRecorder, 'MediaRecorder'],
];

for (const [ctor, tag] of WEB_AUDIO_RTC_TO_STRING_TAGS) {
	Object.defineProperty(ctor.prototype, Symbol.toStringTag, {
		value: tag,
		configurable: true,
	});
}

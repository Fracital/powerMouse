// Comfort noise (RFC 3389): what a sender that leaves silence out sends in
// its place, a level and the shape of the background noise, which the
// receiver plays as noise until speech comes again rather than leave the
// track dead silent (docs/webrtc-over-wisp.md, section 16). The level is
// in -dBov, the shape reflection coefficients of an all-pole filter.

/** the most coefficients a description is read with (WebRTC's limit) */
const MAX_ORDER = 12;
/**
 * How fast the noise moves to a new description, for each 10 ms made:
 * the part of the old one kept (WebRTC's 0.8, and 0.6 for the first
 * block of a new period of noise)
 */
const KEEP = 0.8;
const KEEP_NEW = 0.6;
/**
 * Chrome plays the noise this many dB below the level a packet states
 * (measured on 152 and 156 from levels 20 to 80: -22.5 dBFS for 20,
 * -52.7 for 50, -63.0 for 60)
 */
const PLAYED_BELOW = 2.6;
let powerLut: Float64Array | null = null;
function levelToPower(level: number): number {
	if (level >= 0 && level < 128 && (level | 0) === level) {
		if (!powerLut) {
			powerLut = new Float64Array(128);
			for (let i = 0; i < 128; i++)
				powerLut[i] = 10 ** (-(i + PLAYED_BELOW) / 10);
		}
		return powerLut[level];
	}
	return 10 ** (-(level + PLAYED_BELOW) / 10);
}

/** what a comfort noise packet says */
export interface NoiseDescription {
	/** the noise's level in -dBov, 0 the loudest */
	level: number;
	/** the reflection coefficients, between -1 and 1 */
	reflections: number[];
}

export function parseNoise(payload: Uint8Array): NoiseDescription | null {
	if (!payload.length) return null;
	const reflections: number[] = [];
	const order = Math.min(payload.length - 1, MAX_ORDER);
	// RFC 3389, 4: a coefficient's byte is 127 for 0 and steps by 1/128
	for (let at = 1; at <= order; at++)
		reflections.push((payload[at] - 127) / 128);
	return { level: payload[0] & 0x7f, reflections };
}

/** the predictor of a filter given by its reflection coefficients (the step-up recursion) */
function predictor(
	reflections: ArrayLike<number>,
	a: Float64Array,
	previous: Float64Array,
): Float64Array {
	const count = reflections.length;
	a[0] = 1;
	for (let order = 1; order <= count; order++) {
		const k = reflections[order - 1];
		for (let i = 0; i < order; i++) previous[i] = a[i];
		for (let i = 1; i < order; i++)
			a[i] = previous[i] + k * previous[order - i];
		a[order] = k;
	}
	return a;
}

/**
 * Noise to a description, at any rate: white noise through the
 * description's filter, scaled so that its power is the level's. The
 * filter's state carries over from one call to the next, and a new
 * description is moved to over a few blocks of 10 ms, as WebRTC's decoder
 * does.
 */
export class ComfortNoise {
	#rate: number;
	#target: NoiseDescription | null = null;
	/** what is being made now: the power and the coefficients, moving to the target's */
	#used: { power: number; reflections: Float64Array } | null = null;
	#state = new Float64Array(MAX_ORDER);
	#targetRef = new Float64Array(MAX_ORDER);
	#predA = new Float64Array(MAX_ORDER + 1);
	#predPrev = new Float64Array(MAX_ORDER + 1);
	/** a seeded generator: noise is noise, it needs no secret */
	#seed = 0x2545f491;
	#hasSpare = false;
	#spare = 0;

	constructor(rate: number) {
		this.#rate = rate;
	}

	get active(): boolean {
		return this.#target !== null;
	}

	/** a comfort noise packet arrived */
	update(description: NoiseDescription) {
		this.#target = description;
	}

	/** speech again: the noise stops, and the next one starts afresh */
	stop() {
		this.#target = null;
		this.#used = null;
		this.#state.fill(0);
		this.#hasSpare = false;
		this.#spare = 0;
	}

	#gauss(): number {
		// Marsaglia polar over an inline xorshift generator, keeping the spare sample
		if (this.#hasSpare) {
			this.#hasSpare = false;
			return this.#spare;
		}
		let x = this.#seed;
		let u: number;
		let v: number;
		let s: number;
		do {
			x ^= x << 13;
			x ^= x >>> 17;
			x ^= x << 5;
			u = ((x >>> 0) + 1) / 2147483648.5 - 1;
			x ^= x << 13;
			x ^= x >>> 17;
			x ^= x << 5;
			v = ((x >>> 0) + 1) / 2147483648.5 - 1;
			s = u * u + v * v;
		} while (s >= 1 || s === 0);
		this.#seed = x >>> 0;
		const mul = Math.sqrt((-2 * Math.log(s)) / s);
		this.#spare = v * mul;
		this.#hasSpare = true;
		return u * mul;
	}

	/** `frames` samples of the noise, between -1 and 1 */
	make(frames: number): Float32Array<ArrayBuffer> {
		const out = new Float32Array(frames);
		const target = this.#target;
		if (!target) return out;
		const power = levelToPower(target.level);
		const targetRef = this.#targetRef;
		const srcRef = target.reflections;
		const srcLen = srcRef.length < MAX_ORDER ? srcRef.length : MAX_ORDER;
		for (let i = 0; i < srcLen; i++) targetRef[i] = srcRef[i];
		for (let i = srcLen; i < MAX_ORDER; i++) targetRef[i] = 0;
		const block = Math.max(1, Math.round(this.#rate / 100));
		const predA = this.#predA;
		const predPrev = this.#predPrev;
		const state = this.#state;
		for (let from = 0; from < frames; from += block) {
			let keep = KEEP;
			if (!this.#used) {
				// a new period of noise starts at its description
				this.#used = { power, reflections: new Float64Array(targetRef) };
				keep = KEEP_NEW;
			}
			const used = this.#used;
			const usedRef = used.reflections;
			const invKeep = 1 - keep;
			used.power = used.power * keep + power * invKeep;
			for (let i = 0; i < MAX_ORDER; i++)
				usedRef[i] = usedRef[i] * keep + targetRef[i] * invKeep;
			predictor(usedRef, predA, predPrev);
			// white noise through the filter comes out with its power
			// divided by the prediction gain
			let gain = 1;
			for (let i = 0; i < MAX_ORDER; i++) {
				const k = usedRef[i];
				gain *= 1 - k * k;
			}
			const scale = Math.sqrt(used.power * gain);
			const end = Math.min(frames, from + block);
			for (let at = from; at < end; at++) {
				let sample = scale * this.#gauss();
				for (let i = 1; i <= MAX_ORDER; i++) sample -= predA[i] * state[i - 1];
				for (let i = MAX_ORDER - 1; i > 0; i--) state[i] = state[i - 1];
				state[0] = sample;
				out[at] = sample > 1 ? 1 : sample < -1 ? -1 : sample;
			}
		}
		return out;
	}
}

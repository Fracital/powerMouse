// A stream of sound at one rate as a stream at another, as soon as it can
// be: 16 input samples late (0.36 ms at 44.1 kHz), so that the output of
// each input block is made with it, the block's last sample's included
// (a filter centred on each output sample needs the 16 input samples
// after it: made on time, the last of a block's output waits for the next
// block, 10 ms later). WebCodecs' Opus encoder takes only Opus's own rates without delay:
// given 44.1 kHz (a fake capture device's, and many microphones' and
// output devices'), 22.05, 32 or 96 kHz, it held each frame 10 to 40 ms
// past its last sample before handing it out, so the worker gives it 48
// kHz made here. The filter is Chrome's SincResampler's (media/base): a
// windowed sinc of 32 taps, a Blackman window, its cutoff 0.9 of the lower
// rate's Nyquist frequency, the taps for a fraction of a sample between 32
// precomputed fractions interpolated.

const TAPS = 32;
const HALF = TAPS / 2;
const FRACTIONS = 32;
/** the window's alpha (Chrome's 0.16: a Blackman window) */
const ALPHA = 0.16;
const CUTOFF = 0.9;

function kernels(scale: number): Float32Array {
	const table = new Float32Array((FRACTIONS + 1) * TAPS);
	const a0 = (1 - ALPHA) / 2;
	const a2 = ALPHA / 2;
	for (let fraction = 0; fraction <= FRACTIONS; fraction++) {
		const offset = fraction / FRACTIONS;
		for (let tap = 0; tap < TAPS; tap++) {
			// the tap's distance from the output sample, in input samples
			const x = tap - (HALF - 1) - offset;
			const t = (tap + 1 - offset) / TAPS;
			const window =
				a0 - 0.5 * Math.cos(2 * Math.PI * t) + a2 * Math.cos(4 * Math.PI * t);
			const sinc =
				x === 0 ? scale : Math.sin(Math.PI * scale * x) / (Math.PI * x);
			table[fraction * TAPS + tap] = window * sinc;
		}
	}
	return table;
}

export class Resampler {
	#step: number;
	#table: Float32Array;
	#channels: number;
	/** each channel's input still needed: from 15 samples before the next output's place */
	#held: Float32Array[];
	#length: number;
	/** where the next output sample is, in input samples from the first held */
	#at: number;
	constructor(from: number, to: number, channels: number) {
		this.#step = from / to;
		this.#table = kernels(Math.min(1, to / from) * CUTOFF);
		this.#channels = channels;
		// the first output is 16 samples before the first input sample:
		// silence before it
		const held: Float32Array<ArrayBuffer>[] = new Array(channels);
		for (let c = 0; c < channels; c++) held[c] = new Float32Array(4096);
		this.#held = held;
		this.#length = TAPS - 1;
		this.#at = HALF - 1;
	}

	/** `frames` samples of each channel, one plane after the other; returns the same at the new rate */
	push(
		input: Float32Array,
		frames: number,
	): { samples: Float32Array<ArrayBuffer>; frames: number } {
		const channels = this.#channels;
		if (this.#length + frames > this.#held[0].length)
			this.#held = this.#held.map((plane) => {
				const grown = new Float32Array((this.#length + frames) * 2);
				grown.set(plane.subarray(0, this.#length));
				return grown;
			});
		for (let channel = 0; channel < channels; channel++) {
			const plane = this.#held[channel];
			const srcOffset = channel * frames;
			if (srcOffset === 0 && input.length === frames) {
				plane.set(input, this.#length);
			} else {
				plane.set(input.subarray(srcOffset, srcOffset + frames), this.#length);
			}
		}
		this.#length += frames;
		const step = this.#step;
		const table = this.#table;
		// outputs whose last tap has come
		let made = 0;
		let at = this.#at;
		while (Math.floor(at) + HALF < this.#length) {
			made++;
			at += step;
		}
		const out = new Float32Array(made * channels);
		if (channels === 2) {
			const held0 = this.#held[0];
			const held1 = this.#held[1];
			let position = this.#at;
			for (let index = 0; index < made; index++, position += step) {
				const base = Math.floor(position);
				const place = (position - base) * FRACTIONS;
				const fraction = Math.floor(place);
				const mix = place - fraction;
				const low = fraction * TAPS;
				const high = low + TAPS;
				const first = base - (HALF - 1);
				if (mix === 0) {
					let sum0 = 0;
					let sum1 = 0;
					for (let tap = 0; tap < TAPS; tap += 4) {
						const l0 = table[low + tap];
						const l1 = table[low + tap + 1];
						const l2 = table[low + tap + 2];
						const l3 = table[low + tap + 3];
						sum0 +=
							held0[first + tap] * l0 +
							held0[first + tap + 1] * l1 +
							held0[first + tap + 2] * l2 +
							held0[first + tap + 3] * l3;
						sum1 +=
							held1[first + tap] * l0 +
							held1[first + tap + 1] * l1 +
							held1[first + tap + 2] * l2 +
							held1[first + tap + 3] * l3;
					}
					out[index] = sum0;
					out[made + index] = sum1;
					continue;
				}
				let lowSum0 = 0;
				let highSum0 = 0;
				let lowSum1 = 0;
				let highSum1 = 0;
				for (let tap = 0; tap < TAPS; tap += 4) {
					const l0 = table[low + tap];
					const l1 = table[low + tap + 1];
					const l2 = table[low + tap + 2];
					const l3 = table[low + tap + 3];
					const h0 = table[high + tap];
					const h1 = table[high + tap + 1];
					const h2 = table[high + tap + 2];
					const h3 = table[high + tap + 3];
					const a0 = held0[first + tap];
					const a1 = held0[first + tap + 1];
					const a2 = held0[first + tap + 2];
					const a3 = held0[first + tap + 3];
					lowSum0 += a0 * l0 + a1 * l1 + a2 * l2 + a3 * l3;
					highSum0 += a0 * h0 + a1 * h1 + a2 * h2 + a3 * h3;
					const b0 = held1[first + tap];
					const b1 = held1[first + tap + 1];
					const b2 = held1[first + tap + 2];
					const b3 = held1[first + tap + 3];
					lowSum1 += b0 * l0 + b1 * l1 + b2 * l2 + b3 * l3;
					highSum1 += b0 * h0 + b1 * h1 + b2 * h2 + b3 * h3;
				}
				out[index] = lowSum0 + (highSum0 - lowSum0) * mix;
				out[made + index] = lowSum1 + (highSum1 - lowSum1) * mix;
			}
		} else {
			for (let channel = 0; channel < channels; channel++) {
				const held = this.#held[channel];
				const outOffset = channel * made;
				let position = this.#at;
				for (let index = 0; index < made; index++, position += step) {
					const base = Math.floor(position);
					const place = (position - base) * FRACTIONS;
					const fraction = Math.floor(place);
					const mix = place - fraction;
					const low = fraction * TAPS;
					const high = low + TAPS;
					const first = base - (HALF - 1);
					if (mix === 0) {
						let sum = 0;
						for (let tap = 0; tap < TAPS; tap += 4) {
							sum +=
								held[first + tap] * table[low + tap] +
								held[first + tap + 1] * table[low + tap + 1] +
								held[first + tap + 2] * table[low + tap + 2] +
								held[first + tap + 3] * table[low + tap + 3];
						}
						out[outOffset + index] = sum;
						continue;
					}
					let lowSum = 0;
					let highSum = 0;
					for (let tap = 0; tap < TAPS; tap += 4) {
						const s0 = held[first + tap];
						const s1 = held[first + tap + 1];
						const s2 = held[first + tap + 2];
						const s3 = held[first + tap + 3];
						lowSum +=
							s0 * table[low + tap] +
							s1 * table[low + tap + 1] +
							s2 * table[low + tap + 2] +
							s3 * table[low + tap + 3];
						highSum +=
							s0 * table[high + tap] +
							s1 * table[high + tap + 1] +
							s2 * table[high + tap + 2] +
							s3 * table[high + tap + 3];
					}
					out[outOffset + index] = lowSum + (highSum - lowSum) * mix;
				}
			}
		}
		// what the next output needs is kept
		const drop = Math.floor(at) - (HALF - 1);
		if (drop > 0) {
			for (const plane of this.#held) plane.copyWithin(0, drop, this.#length);
			this.#length -= drop;
			at -= drop;
		}
		this.#at = at;
		return { samples: out, frames: made };
	}
}

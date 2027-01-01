import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadResampler() {
	const result = await esbuild.build({
		entryPoints: ['src/rtc/resample.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url =
		'data:text/javascript;base64,' + Buffer.from(code).toString('base64');
	return await import(url);
}

test('Resampler preserves output parity across integer and fractional ratios', async () => {
	const { Resampler } = await loadResampler();

	const refResample = (from, to, channels, blocks) => {
		const TAPS = 32;
		const HALF = TAPS / 2;
		const FRACTIONS = 32;
		const ALPHA = 0.16;
		const CUTOFF = 0.9;
		const scale = Math.min(1, to / from) * CUTOFF;
		const table = new Float32Array((FRACTIONS + 1) * TAPS);
		const a0 = (1 - ALPHA) / 2;
		const a2 = ALPHA / 2;
		for (let f = 0; f <= FRACTIONS; f++) {
			const offset = f / FRACTIONS;
			for (let tap = 0; tap < TAPS; tap++) {
				const x = tap - (HALF - 1) - offset;
				const t = (tap + 1 - offset) / TAPS;
				const win =
					a0 - 0.5 * Math.cos(2 * Math.PI * t) + a2 * Math.cos(4 * Math.PI * t);
				const sinc =
					x === 0 ? scale : Math.sin(Math.PI * scale * x) / (Math.PI * x);
				table[f * TAPS + tap] = win * sinc;
			}
		}
		const step = from / to;
		let held = Array.from({ length: channels }, () => new Float32Array(4096));
		let length = TAPS - 1;
		let at = HALF - 1;
		return blocks.map(({ input, frames }) => {
			if (length + frames > held[0].length) {
				held = held.map((plane) => {
					const grown = new Float32Array((length + frames) * 2);
					grown.set(plane.subarray(0, length));
					return grown;
				});
			}
			for (let ch = 0; ch < channels; ch++) {
				held[ch].set(input.subarray(ch * frames, (ch + 1) * frames), length);
			}
			length += frames;
			let made = 0;
			let nextAt = at;
			while (Math.floor(nextAt) + HALF < length) {
				made++;
				nextAt += step;
			}
			const out = new Float32Array(made * channels);
			for (let ch = 0; ch < channels; ch++) {
				const plane = held[ch];
				let pos = at;
				for (let i = 0; i < made; i++, pos += step) {
					const base = Math.floor(pos);
					const place = (pos - base) * FRACTIONS;
					const fraction = Math.floor(place);
					const mix = place - fraction;
					const low = fraction * TAPS;
					const high = low + TAPS;
					const first = base - (HALF - 1);
					let lowSum = 0;
					let highSum = 0;
					for (let tap = 0; tap < TAPS; tap++) {
						const sample = plane[first + tap];
						lowSum += sample * table[low + tap];
						highSum += sample * table[high + tap];
					}
					out[ch * made + i] = lowSum + (highSum - lowSum) * mix;
				}
			}
			const drop = Math.floor(nextAt) - (HALF - 1);
			if (drop > 0) {
				for (const plane of held) plane.copyWithin(0, drop, length);
				length -= drop;
				nextAt -= drop;
			}
			at = nextAt;
			return { samples: out, frames: made };
		});
	};

	const cases = [
		{ from: 44100, to: 48000, ch: 2, frames: 441 },
		{ from: 96000, to: 48000, ch: 2, frames: 960 },
		{ from: 22050, to: 48000, ch: 1, frames: 221 },
	];

	for (const c of cases) {
		const blocks = Array.from({ length: 6 }, (_, b) => {
			const input = new Float32Array(c.frames * c.ch);
			for (let ch = 0; ch < c.ch; ch++) {
				for (let i = 0; i < c.frames; i++) {
					input[ch * c.frames + i] =
						Math.sin(
							(2 * Math.PI * (440 + ch * 170) * (b * c.frames + i)) / c.from,
						) * 0.5;
				}
			}
			return { input, frames: c.frames };
		});

		const inst = new Resampler(c.from, c.to, c.ch);
		const expected = refResample(c.from, c.to, c.ch, blocks);
		let maxErr = 0;

		for (let b = 0; b < blocks.length; b++) {
			const actual = inst.push(blocks[b].input, blocks[b].frames);
			assert.equal(actual.frames, expected[b].frames);
			assert.equal(actual.samples.length, expected[b].samples.length);
			for (let i = 0; i < actual.samples.length; i++) {
				const err = Math.abs(actual.samples[i] - expected[b].samples[i]);
				if (err > maxErr) maxErr = err;
			}
		}

		assert.ok(maxErr < 1e-5, `${c.from}->${c.to} ${c.ch}ch maxErr=${maxErr}`);
	}
});

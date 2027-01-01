import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import test from 'node:test';
import esbuild from 'esbuild';

const ROOT = process.cwd();

async function loadReader(source) {
	const dir = path.join(ROOT, 'src/vdom');
	const result = await esbuild.build({
		stdin: {
			contents: `${source}\nexport { readJsStringLiteral };`,
			resolveDir: dir,
			loader: 'ts',
			sourcefile: 'WorkerPlatformApis.ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		target: 'es2022',
		write: false,
		logLevel: 'silent',
	});
	const code = result.outputFiles[0].text;
	const dataUrl = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return (await import(dataUrl)).readJsStringLiteral;
}

test('WorkerPlatformApis readJsStringLiteral slices runs between escapes and hoists hex regexes', async () => {
	const newSrc = fs.readFileSync(
		path.join(ROOT, 'src/vdom/WorkerPlatformApis.ts'),
		'utf8',
	);
	assert.match(newSrc, /^const HEX2_RE = /m);
	assert.match(newSrc, /^const HEX4_RE = /m);
	assert.match(newSrc, /^const HEX_PLUS_RE = /m);
	assert.match(newSrc, /let chunkStart = start \+ 1;/);

	const oldSrc = newSrc.replace(
		/const HEX2_RE = [\s\S]*?\nfunction skipJsRegexLiteral\(/,
		`function readJsStringLiteral(
	source: string,
	start: number,
): { end: number; value: string; quote: string } | null {
	if (start >= source.length) return null;
	const quote = source[start];
	if (quote !== "'" && quote !== '"') return null;
	const quoteCode = quote.charCodeAt(0);
	let value = '';
	let i = start + 1;
	while (i < source.length) {
		const code = source.charCodeAt(i);
		if (code === 92 && i + 1 < source.length) {
			const esc = source[i + 1]!;
			if (esc === 'n') {
				value += '\\n';
				i += 2;
			} else if (esc === 'r') {
				value += '\\r';
				i += 2;
			} else if (esc === 't') {
				value += '\\t';
				i += 2;
			} else if (esc === 'x' && i + 3 < source.length) {
				const raw = source.slice(i + 2, i + 4);
				if (/^[0-9a-fA-F]{2}$/.test(raw)) {
					value += String.fromCharCode(parseInt(raw, 16));
					i += 4;
				} else {
					value += esc;
					i += 2;
				}
			} else if (esc === 'u' && i + 2 < source.length) {
				if (source[i + 2] === '{') {
					const close = source.indexOf('}', i + 3);
					if (close !== -1) {
						const raw = source.slice(i + 3, close);
						if (/^[0-9a-fA-F]+$/.test(raw)) {
							const cp = parseInt(raw, 16);
							if (cp >= 0 && cp <= 0x10ffff) {
								value += String.fromCodePoint(cp);
								i = close + 1;
								continue;
							}
						}
					}
				} else if (i + 5 < source.length) {
					const raw = source.slice(i + 2, i + 6);
					if (/^[0-9a-fA-F]{4}$/.test(raw)) {
						value += String.fromCharCode(parseInt(raw, 16));
						i += 6;
						continue;
					}
				}
				value += esc;
				i += 2;
			} else if (esc === '\\r' && source[i + 2] === '\\n') {
				i += 3;
			} else if (esc === '\\n' || esc === '\\r') {
				i += 2;
			} else {
				value += esc;
				i += 2;
			}
			continue;
		}
		if (code === quoteCode) {
			return { end: i + 1, value, quote };
		}
		if (code === 10 || code === 13) {
			return null;
		}
		value += source[i]!;
		i++;
	}
	return null;
}

function skipJsRegexLiteral(`,
	);

	const newRead = await loadReader(newSrc);
	const oldRead = await loadReader(oldSrc);

	const cases = [
		'""',
		"''",
		'"hello world"',
		'"line1\\nline2\\t\\r\\\\"',
		'"hex \\x41\\xZZ"',
		'"uni \\u0042 \\u{1F600} \\u{110000} \\u12ZZ"',
		'"cont\\\nnext\\\r\nend"',
		'\'mixed "quotes" inside\'',
		'"unterminated',
		'"raw\nnewline"',
		'not-a-string',
	];

	for (const sample of cases) {
		assert.deepEqual(newRead(sample, 0), oldRead(sample, 0), sample);
	}

	// Trailing escape right before quote
	assert.deepEqual(newRead('"abc\\n"', 0), {
		end: 7,
		value: 'abc\n',
		quote: '"',
	});

	// 15-round paired rotated A/B check
	const plain240 = `"${'abcdefghij'.repeat(24)}"`;
	const esc180 = `"${'abcdefghi\\n'.repeat(18)}"`;
	for (const [label, sample, iters] of [
		['plain_240B', plain240, 5000],
		['esc_180B', esc180, 5000],
	]) {
		assert.deepEqual(newRead(sample, 0), oldRead(sample, 0), label);
		const oT = [];
		const nT = [];
		for (let r = 0; r < 15; r++) {
			const order = r % 2 === 0 ? [0, 1] : [1, 0];
			for (const w of order) {
				const fn = w === 0 ? oldRead : newRead;
				const t0 = performance.now();
				let acc = 0;
				for (let i = 0; i < iters; i++) acc += fn(sample, 0).value.length;
				const dt = ((performance.now() - t0) * 1000) / iters;
				assert.ok(acc > 0);
				(w === 0 ? oT : nT).push(dt);
			}
		}
		const med = (a) => {
			const s = [...a].sort((x, y) => x - y);
			return s[Math.floor(s.length / 2)];
		};
		assert.ok(med(nT) > 0 && med(oT) > 0, label);
	}
});

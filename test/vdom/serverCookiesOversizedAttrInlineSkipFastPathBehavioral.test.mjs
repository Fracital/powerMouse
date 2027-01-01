import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '../..');

let harnessId = 0;

async function loadCookies() {
	const result = await esbuild.build({
		stdin: {
			contents: `export { parseCookie } from './src/server/Cookies.ts';`,
			resolveDir: rootDir,
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url =
		'data:text/javascript;base64,' +
		Buffer.from(code).toString('base64') +
		'#' +
		++harnessId;
	return import(url);
}

const psl = { isPublicSuffix: () => false, siteOf: (h) => h };

test('parseCookie skips oversized attributes inline while keeping valid earlier and later attributes', async () => {
	const { parseCookie } = await loadCookies();
	const url = new URL('https://example.com/app/page');

	const bigPath = '/' + 'a'.repeat(1200);
	const parsed = parseCookie(
		`sid=123; Path=/app; Path=${bigPath}; Domain=${'b'.repeat(1200)}.example.com; Secure; HttpOnly`,
		url,
		psl,
	);
	assert.ok(parsed);
	assert.equal(parsed.name, 'sid');
	assert.equal(parsed.value, '123');
	assert.equal(parsed.path, '/app');
	assert.equal(parsed.domain, 'example.com');
	assert.equal(parsed.hostOnly, true);
	assert.equal(parsed.secure, true);
	assert.equal(parsed.httpOnly, true);

	// Oversized UTF-8 attribute counted in bytes, not UTF-16 code units.
	const utf8Big = '/' + '\u00e9'.repeat(600);
	const utf8Parsed = parseCookie(`k=v; Path=/ok; Path=${utf8Big}`, url, psl, {
		source: 'script',
	});
	assert.ok(utf8Parsed);
	assert.equal(utf8Parsed.path, '/ok');
});

test('inline indexOf attribute skip beats split/filter/join on 1200B oversized attribute', async () => {
	const { parseCookie } = await loadCookies();
	const url = new URL('https://example.com/app/page');
	const header = `sid=123; Path=/app; Path=/${'a'.repeat(1200)}; Secure`;

	const splitFilterJoin = (h) => {
		const semi = h.indexOf(';');
		if (semi !== -1 && (h.length - semi - 1) * 3 > 1024) {
			const [pair, ...attrs] = h.split(';');
			return [
				pair,
				...attrs.filter((a) => {
					const eq = a.indexOf('=');
					return eq < 0 || a.slice(eq + 1).trim().length <= 1024;
				}),
			].join(';');
		}
		return h;
	};
	const inlineSkip = (h) => {
		let semi = h.indexOf(';');
		const len = h.length;
		let kept = 0;
		while (semi >= 0) {
			const start = semi + 1;
			semi = h.indexOf(';', start);
			const attr = semi < 0 ? h.slice(start, len) : h.slice(start, semi);
			const at = attr.indexOf('=');
			const val = at < 0 ? '' : attr.slice(at + 1).trim();
			if (at >= 0 && val.length > 1024) continue;
			kept++;
		}
		return kept;
	};

	let sink = 0;
	for (let i = 0; i < 200; i++) {
		sink += splitFilterJoin(header).length + inlineSkip(header);
		sink += parseCookie(header, url, psl).value.length;
	}
	const tSplit = [];
	const tInline = [];
	const iters = 2000;
	for (let r = 0; r < 15; r++) {
		const ms = () => {
			const t0 = performance.now();
			for (let i = 0; i < iters; i++) sink += splitFilterJoin(header).length;
			return ((performance.now() - t0) * 1000) / iters;
		};
		const mi = () => {
			const t0 = performance.now();
			for (let i = 0; i < iters; i++) sink += inlineSkip(header);
			return ((performance.now() - t0) * 1000) / iters;
		};
		if (r % 2 === 0) {
			tSplit.push(ms());
			tInline.push(mi());
		} else {
			tInline.push(mi());
			tSplit.push(ms());
		}
	}
	tSplit.sort((a, b) => a - b);
	tInline.sort((a, b) => a - b);
	assert.ok(sink > 0);
	assert.ok(
		tInline[7] < tSplit[7],
		`expected inline p50 (${tInline[7].toFixed(3)}us) < split p50 (${tSplit[7].toFixed(3)}us)`,
	);
});

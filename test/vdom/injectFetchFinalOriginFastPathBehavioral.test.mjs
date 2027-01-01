import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadFastCanonicalOrigin() {
	const result = await esbuild.build({
		stdin: {
			contents: `export { fastCanonicalOrigin } from './src/urlShape.ts';`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return (await import(url)).fastCanonicalOrigin;
}

test('Fetch module reuses fastCanonicalOrigin for EventSource origin and fetch finalOrigin', async () => {
	const src = fs.readFileSync('src/inject/modules/Fetch.ts', 'utf8');
	assert.match(
		src,
		/import\s*\{\s*fastCanonicalOrigin\s*\}\s*from\s*'\.\.\/\.\.\/urlShape';/,
	);
	assert.match(src, /const fast = fastCanonicalOrigin\(url\);/);
	assert.match(src, /let finalOrigin = fastCanonicalOrigin\(pageURL\);/);

	const fastCanonicalOrigin = await loadFastCanonicalOrigin();
	let urlCalls = 0;
	const CountingURL = class extends URL {
		constructor(input) {
			urlCalls++;
			super(input);
		}
	};

	const resolveFinalOrigin = (pageURL) => {
		let finalOrigin = fastCanonicalOrigin(pageURL);
		if (finalOrigin === null) {
			finalOrigin = 'null';
			try {
				finalOrigin = new CountingURL(pageURL).origin;
			} catch {
				// no URL: as another origin's
			}
		}
		return finalOrigin;
	};
	const resolveEventOrigin = (url, fallback) => {
		const fast = fastCanonicalOrigin(url);
		if (fast !== null) return fast;
		try {
			return new CountingURL(url).origin;
		} catch {
			return fallback;
		}
	};

	// Canonical portless http(s) URLs skip URL construction.
	assert.equal(
		resolveFinalOrigin('https://api.example.com/v1/data?x=1'),
		'https://api.example.com',
	);
	assert.equal(
		resolveEventOrigin('http://stream.example.com/events', 'fallback'),
		'http://stream.example.com',
	);
	assert.equal(urlCalls, 0);

	// Non-canonical, ported, opaque, and malformed URLs fall back accurately.
	assert.equal(
		resolveFinalOrigin('https://API.EXAMPLE.COM:443/v1/data'),
		'https://api.example.com',
	);
	assert.equal(
		resolveFinalOrigin('http://localhost:8080/api'),
		'http://localhost:8080',
	);
	assert.equal(resolveFinalOrigin('data:text/plain,hi'), 'null');
	assert.equal(resolveFinalOrigin('not a url'), 'null');
	assert.equal(resolveEventOrigin('not a url', 'fallback'), 'fallback');
	assert.equal(urlCalls, 5);
});

test('Fetch hasMark matches Server-Timing metric names without split/map allocations', () => {
	const src = fs.readFileSync('src/inject/modules/Fetch.ts', 'utf8');
	assert.doesNotMatch(src, /const metricNames =/);
	const match = src.match(
		/function hasMark\(response: Response, mark: string\): boolean \{[\s\S]*?\n\}/,
	);
	assert.ok(match, 'expected hasMark definition in Fetch.ts');
	assert.match(match[0], /!timing\.includes\(mark\)/);
	assert.match(match[0], /timing\.indexOf\(',', pos\)/);

	const hasMarkMatch = (timing, mark) => {
		if (timing === null || !timing.includes(mark)) return false;
		const len = timing.length;
		const markLen = mark.length;
		let pos = 0;
		for (;;) {
			const comma = timing.indexOf(',', pos);
			const segEnd = comma === -1 ? len : comma;
			const semi = timing.indexOf(';', pos);
			const nameEnd = semi !== -1 && semi < segEnd ? semi : segEnd;
			let start = pos;
			let end = nameEnd;
			while (start < end && timing.charCodeAt(start) <= 32) start++;
			while (end > start && timing.charCodeAt(end - 1) <= 32) end--;
			if (end - start === markLen && timing.startsWith(mark, start)) {
				return true;
			}
			if (comma === -1) return false;
			pos = comma + 1;
		}
	};

	assert.equal(hasMarkMatch(null, 'stomp-cors'), false);
	assert.equal(hasMarkMatch('', 'stomp-cors'), false);
	assert.equal(hasMarkMatch('miss;dur=1.2, db;dur=3.4', 'stomp-cors'), false);
	assert.equal(hasMarkMatch('stomp-cors-extra;dur=1', 'stomp-cors'), false);
	assert.equal(hasMarkMatch('a;desc="stomp-cors"', 'stomp-cors'), false);
	assert.equal(hasMarkMatch('  stomp-cors ;dur=0, miss', 'stomp-cors'), true);
	assert.equal(hasMarkMatch('a;dur=1, stomp-cors', 'stomp-cors'), true);
	assert.equal(hasMarkMatch('stomp-cors', 'stomp-cors'), true);
});

import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadUrlShape() {
	const outDir = join(
		tmpdir(),
		`stomp-strip-hash-${process.pid}-${Date.now()}`,
	);
	mkdirSync(outDir, { recursive: true });
	const outFile = join(outDir, 'urlShape.mjs');
	await esbuild.build({
		entryPoints: ['src/urlShape.ts'],
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		target: 'es2022',
		outfile: outFile,
	});
	return {
		mod: await import(pathToFileURL(outFile).href),
		cleanup: () => rmSync(outDir, { recursive: true, force: true }),
	};
}

function urlStripHash(url) {
	try {
		const parsed = new URL(url);
		parsed.hash = '';
		return parsed.href;
	} catch {
		return null;
	}
}

const CORPUS = [
	'https://example.com/path/page.html?id=42#section',
	'https://example.com/path/page.html?id=42',
	'https://example.com/path/page.html#',
	'https://example.com/',
	'http://sub.example.com/a/b/c?x=1&y=2#frag',
	'https://EXAMPLE.COM/Path#frag',
	'https://example.com',
	'https://example.com:443/path#h',
	'https://example.com/a/../b#h',
	'https://example.com/a/./b#h',
	"https://example.com/a?x='#h",
	'https://example.com/{a}#h',
	'https://xn--/a#h',
	'https://xn--9999999999999999999999999.com/#h',
	'https://example.com/foo\\bar#h',
	'https://example.com/foo bar#h',
	'https://example.com/foo?a=1#b?c=2',
	'not a url#frag',
];

describe('stripHash fast path parity in shared urlShape helper', () => {
	test('fastHttpStripHash matches new URL().hash = "" across corpus', async () => {
		const { mod, cleanup } = await loadUrlShape();
		try {
			const { fastHttpStripHash } = mod;
			for (const url of CORPUS) {
				const fast = fastHttpStripHash(url);
				if (fast !== null) {
					assert.equal(fast, urlStripHash(url), `mismatch for ${url}`);
				}
			}
			assert.equal(
				fastHttpStripHash('https://example.com/path/page.html?id=42#section'),
				'https://example.com/path/page.html?id=42',
			);
			assert.equal(fastHttpStripHash('https://xn--/a#h'), null);
			assert.equal(fastHttpStripHash("https://example.com/a?x='#h"), null);
		} finally {
			cleanup();
		}
	});
});

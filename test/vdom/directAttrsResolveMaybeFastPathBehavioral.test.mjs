import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadAttrs() {
	const result = await esbuild.build({
		entryPoints: ['src/direct/attrs.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

const { parseSrcset, resolveMaybe } = await loadAttrs();

describe('direct/attrs resolveMaybe fast path parity', () => {
	test('matches new URL(raw.trim(), base).href across canonical and edge cases', () => {
		const bases = [
			'https://example.com/dir/page.html',
			'http://localhost:8080/app/',
			'https://EXAMPLE.COM/dir/',
			'http://example.com:80/',
			'https://example.com:443/',
			'http://127.0.0.1:8080/',
		];
		const inputs = [
			'https://cdn.example.com/img/a.png',
			'http://cdn.example.com/a/b.jpg',
			'https://example.com/a..b.png',
			'https://example.com',
			'https://example.com:443/a.png',
			'https://EXAMPLE.COM/a.png',
			'https://127.0.0.1/a.png',
			'http://0x7f.0.0.1/a.png',
			'https://example.com./a.png',
			'https://example.com/a/../b.png',
			'https://example.com/a/./b.png',
			'https://example.com/a?x=1',
			'https://example.com/a#frag',
			'https://example.com/a\\b',
			'https://example.com/a b',
			'/assets/hero.webp',
			'/',
			'/a/b/c.png',
			'/a/../b.png',
			'/a/./b.png',
			'/a?q=1',
			'/a\\b',
			'//cdn.example.com/x.png',
			'  /trimmed/path.png  ',
			'relative/img.png',
		];
		for (const base of bases) {
			for (const raw of inputs) {
				const expected = new URL(raw.trim(), base).href;
				assert.equal(
					resolveMaybe(raw, base),
					expected,
					`mismatch for raw=${JSON.stringify(raw)} base=${JSON.stringify(base)}`,
				);
			}
		}
		assert.equal(resolveMaybe('', bases[0]), null);
		assert.equal(resolveMaybe('   ', bases[0]), null);
		assert.equal(resolveMaybe('data:image/png;base64,AA==', bases[0]), null);
		assert.equal(resolveMaybe('blob:https://example.com/1', bases[0]), null);
		assert.equal(resolveMaybe('#anchor', bases[0]), null);
		assert.equal(resolveMaybe('javascript:void(0)', bases[0]), null);
	});

	test('parseSrcset resolves 4 canonical absolute and relative candidates', () => {
		const base = 'https://example.com/blog/post';
		const abs = parseSrcset(
			'https://cdn.example.com/1.webp 1x, https://cdn.example.com/2.webp 2x, https://cdn.example.com/3.webp 3x, https://cdn.example.com/4.webp 4x',
			base,
		);
		assert.deepEqual(
			abs.map((c) => c.url),
			[
				'https://cdn.example.com/1.webp',
				'https://cdn.example.com/2.webp',
				'https://cdn.example.com/3.webp',
				'https://cdn.example.com/4.webp',
			],
		);
		const rel = parseSrcset(
			'/i/1.webp 1x, /i/2.webp 2x, /i/3.webp 3x, /i/4.webp 4x',
			base,
		);
		assert.deepEqual(
			rel.map((c) => c.url),
			[
				'https://example.com/i/1.webp',
				'https://example.com/i/2.webp',
				'https://example.com/i/3.webp',
				'https://example.com/i/4.webp',
			],
		);
	});
});

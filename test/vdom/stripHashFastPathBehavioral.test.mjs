import assert from 'node:assert/strict';
import fs from 'node:fs';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function extractFn(filePath, fnName) {
	const src = fs.readFileSync(filePath, 'utf8');
	const start = src.indexOf(`function ${fnName}(`);
	assert.ok(start >= 0, `missing ${fnName} in ${filePath}`);
	let depth = 0;
	let parenDepth = 0;
	let inParams = false;
	let paramsDone = false;
	let open = false;
	let end = -1;
	for (let i = start; i < src.length; i++) {
		const ch = src[i];
		if (!paramsDone) {
			if (ch === '(') {
				parenDepth++;
				inParams = true;
			} else if (ch === ')') {
				parenDepth--;
				if (inParams && parenDepth === 0) paramsDone = true;
			}
			continue;
		}
		if (!open) {
			if (ch === '{' && (src[i + 1] === '\n' || src[i + 1] === '\r')) {
				depth = 1;
				open = true;
			}
			continue;
		}
		if (ch === '{') depth++;
		else if (ch === '}') {
			depth--;
			if (depth === 0) {
				end = i + 1;
				break;
			}
		}
	}
	assert.ok(end > start, `unterminated ${fnName} in ${filePath}`);
	const snippet = `export ${src.slice(start, end)}`;
	const out = await esbuild.transform(snippet, {
		loader: 'ts',
		format: 'esm',
	});
	const mod = await import(
		`data:text/javascript;base64,${Buffer.from(out.code).toString('base64')}#${Math.random()}`
	);
	return mod[fnName];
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

describe('stripHash fast path parity across server modules', () => {
	for (const filePath of [
		'src/server/extensions/registry.ts',
		'src/server/loadGrants.ts',
		'src/server/called.ts',
	]) {
		test(`${filePath} fastHttpStripHash matches new URL().href with hash cleared`, async () => {
			const fast = await extractFn(filePath, 'fastHttpStripHash');
			for (const url of CORPUS) {
				const fastResult = fast(url);
				const expected = urlStripHash(url);
				if (fastResult !== null) {
					assert.equal(fastResult, expected, `${filePath} mismatch for ${url}`);
				}
			}
			assert.equal(
				fast('https://example.com/path/page.html?id=42#section'),
				'https://example.com/path/page.html?id=42',
			);
			assert.equal(fast('https://xn--/a#h'), null);
			assert.equal(fast('https://example.com'), null);
			assert.equal(fast('https://example.com/a/../b#h'), null);
		});
	}

	test('src/server/edgeBundle.ts fastNormalizeCacheUrl matches new URL() origin and href', async () => {
		const fast = await extractFn(
			'src/server/edgeBundle.ts',
			'fastNormalizeCacheUrl',
		);
		for (const url of CORPUS) {
			const fastResult = fast(url);
			if (fastResult !== null) {
				const parsed = new URL(url);
				parsed.hash = '';
				assert.deepEqual(fastResult, {
					key: `${parsed.origin}\0${parsed.href}`,
					origin: parsed.origin,
					href: parsed.href,
				});
			}
		}
		assert.deepEqual(fast('https://example.com/path/page.html?id=42#section'), {
			key: 'https://example.com\0https://example.com/path/page.html?id=42',
			origin: 'https://example.com',
			href: 'https://example.com/path/page.html?id=42',
		});
		assert.equal(fast('https://xn--/a#h'), null);
	});
});

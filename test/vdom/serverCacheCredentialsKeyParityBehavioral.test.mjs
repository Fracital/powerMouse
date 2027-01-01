import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

const bundle = await esbuild.build({
	stdin: {
		contents: `
			export { credentialsKey } from './src/server/cache.ts';
		`,
		resolveDir: process.cwd(),
		loader: 'ts',
	},
	bundle: true,
	format: 'esm',
	platform: 'node',
	write: false,
});

const mod = await import(
	`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`
);

const { credentialsKey } = mod;

function legacyCredentialsKey(headers) {
	const text = `${headers.get('cookie') || ''}\n${headers.get('authorization') || ''}`;
	if (text === '\n') return '';
	let a = 0x811c9dc5;
	let b = 0x01000193;
	for (let i = 0; i < text.length; i++) {
		const code = text.charCodeAt(i);
		a = Math.imul(a ^ code, 0x01000193);
		b = Math.imul(b ^ code, 0x811c9dc5) + 0x9e3779b9;
	}
	return `${(a >>> 0).toString(36)}${(b >>> 0).toString(36)}`;
}

describe('src/server/cache.ts credentialsKey parity', () => {
	test('matches legacy hash exactly across empty, cookie-only, auth-only, and large inputs', () => {
		const cases = [
			new Headers(),
			new Headers({ cookie: 'sid=abc; theme=dark' }),
			new Headers({ authorization: 'Bearer tok_123456' }),
			new Headers({
				cookie: 'a=1; b=2',
				authorization: 'Basic dXNlcjpwYXNz',
			}),
			new Headers({
				cookie: 'k='.padEnd(4096, 'x'),
				authorization: 'Bearer ' + 'y'.repeat(1024),
			}),
		];

		for (const headers of cases) {
			assert.equal(credentialsKey(headers), legacyCredentialsKey(headers));
		}
		assert.equal(credentialsKey(new Headers()), '');
		// Separator preserves distinction between cookie='ab', auth='' and cookie='a', auth='b'.
		assert.notEqual(
			credentialsKey(new Headers({ cookie: 'ab' })),
			credentialsKey(new Headers({ cookie: 'a', authorization: 'b' })),
		);
	});
});

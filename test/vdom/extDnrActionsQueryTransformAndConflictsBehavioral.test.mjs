import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '../..');

let harnessId = 0;

async function loadActions() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					modifiedQuery,
					transformUrl,
					upgradeUrl,
					applyRequestHeaders,
				} from './src/extensions/dnr/actions.ts';
			`,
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
		Buffer.from(code, 'utf8').toString('base64') +
		`#${++harnessId}`;
	return await import(url);
}

test('modifiedQuery handles remove, replaceOnly, add, and valueless params', async () => {
	const { modifiedQuery } = await loadActions();

	assert.equal(modifiedQuery('a=1&b=2', {}), null);
	assert.equal(
		modifiedQuery('a=1', {
			addOrReplaceParams: [{ key: 'missing', value: '9', replaceOnly: true }],
		}),
		null,
	);
	assert.equal(
		modifiedQuery('a=1&b=2&c=3', {
			removeParams: ['b', 'z'],
			addOrReplaceParams: [
				{ key: 'a', value: '10' },
				{ key: 'd', value: '4' },
				{ key: 'e', value: '5', replaceOnly: true },
			],
		}),
		'a=10&c=3&d=4',
	);
	// Valueless and empty pieces normalize to `key=` when another param changes.
	assert.equal(modifiedQuery('flag&&b=2', { removeParams: ['b'] }), 'flag=&=');
});

test('transformUrl and upgradeUrl preserve canonical URL components and reject invalid results', async () => {
	const { transformUrl, upgradeUrl } = await loadActions();

	assert.equal(
		transformUrl(new URL('http://example.com:8080/old?x=1#h'), {
			scheme: 'ws',
			clearPort: true,
			path: 'a b?c#d',
			query: 'k=1#2',
			clearFragment: true,
		}),
		'ws://example.com/a%20b%3Fc%23d?k=1%232',
	);

	// IPv6 host without brackets is wrapped automatically.
	assert.equal(
		transformUrl(new URL('https://example.com/p'), {
			host: '2001:db8::1',
		}),
		'https://[2001:db8::1]/p',
	);

	// Trailing bare '?' is kept when query is unmodified.
	assert.equal(
		transformUrl(new URL('https://example.com/p?#top'), {
			clearFragment: true,
		}),
		'https://example.com/p?',
	);

	assert.equal(
		transformUrl(new URL('https://example.com/p'), { host: 'bad host' }),
		null,
	);

	assert.equal(
		upgradeUrl(new URL('http://example.com:8080/a?b=1')),
		'https://example.com:8080/a?b=1',
	);
	assert.equal(
		upgradeUrl(new URL('ftp://files.example.com/f')),
		'https://files.example.com/f',
	);
	assert.equal(upgradeUrl(new URL('https://example.com/a')), null);
	assert.equal(upgradeUrl(new URL('ws://example.com/s')), null);
});

test('applyRequestHeaders enforces delimiters, no-op removes, and cross-extension conflicts', async () => {
	const { applyRequestHeaders } = await loadActions();

	const headers = new Headers({
		cookie: 'a=1',
		'x-keep': 'orig',
	});

	const actions = [
		{
			extensionId: 'ext-1',
			requestHeaders: [
				{ header: 'cookie', operation: 'append', value: 'b=2' },
				{ header: 'x-missing', operation: 'remove' },
				{ header: 'x-keep', operation: 'set', value: 'v1' },
			],
		},
		{
			extensionId: 'ext-1',
			requestHeaders: [
				// Same extension may append after its own set (if appendable header).
				{ header: 'cookie', operation: 'append', value: 'c=3' },
			],
		},
		{
			extensionId: 'ext-2',
			requestHeaders: [
				// Conflicts with ext-1's append on cookie (set after append disallowed).
				{ header: 'cookie', operation: 'set', value: 'override=1' },
				// Conflicts with ext-1's set on x-keep (different extension).
				{ header: 'x-keep', operation: 'remove' },
			],
		},
	];

	const res = applyRequestHeaders(headers, actions);
	assert.equal(headers.get('cookie'), 'a=1; b=2; c=3');
	assert.equal(headers.get('x-keep'), 'v1');
	assert.equal(res.removed.size, 0);
	assert.equal(res.applied.length, 2);
});

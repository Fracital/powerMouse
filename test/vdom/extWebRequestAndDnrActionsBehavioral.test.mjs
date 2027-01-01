import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadModule(entryPoint) {
	const result = await esbuild.build({
		entryPoints: [entryPoint],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

const { webRequestType, WebRequests } = await loadModule(
	'src/server/extensions/webRequest.ts',
);
const { modifiedQuery, transformUrl, upgradeUrl } = await loadModule(
	'src/extensions/dnr/actions.ts',
);

describe('src/server/extensions/webRequest', () => {
	test('maps fetch destinations and tracks register/forget flags', async () => {
		assert.equal(webRequestType('document', true, true), 'main_frame');
		assert.equal(webRequestType('document', true, false), 'sub_frame');
		assert.equal(webRequestType('iframe', false, false), 'sub_frame');
		assert.equal(webRequestType('style', false, false), 'stylesheet');
		assert.equal(webRequestType('script', false, false), 'script');
		assert.equal(webRequestType('worker', false, false), 'other');
		assert.equal(webRequestType('image', false, false), 'image');
		assert.equal(webRequestType('font', false, false), 'font');
		assert.equal(webRequestType('embed', false, false), 'object');
		assert.equal(webRequestType('video', false, false), 'media');
		assert.equal(webRequestType('report', false, false), 'csp_report');
		assert.equal(webRequestType('websocket', false, false), 'websocket');
		assert.equal(webRequestType('', true, true), 'main_frame');
		assert.equal(webRequestType('', false, false), 'xmlhttprequest');
		assert.equal(webRequestType('unknown', false, false), 'other');

		const wr = new WebRequests();
		assert.equal(wr.any, false);
		assert.equal(wr.completes, false);

		await wr.register(
			'ctx1',
			'ch1',
			'ext1',
			[{ event: 'onCompleted', urls: ['<all_urls>'], blocking: false }],
			false,
		);
		assert.equal(wr.any, true);
		assert.equal(wr.completes, true);

		await wr.register(
			'ctx1',
			'ch1',
			'ext1',
			[{ event: 'onBeforeRequest', urls: ['<all_urls>'], blocking: false }],
			false,
		);
		assert.equal(wr.any, true);
		assert.equal(wr.completes, false);

		await wr.forget('ext1');
		assert.equal(wr.any, false);
		assert.equal(wr.completes, false);
	});
});

describe('src/extensions/dnr/actions', () => {
	test('modifies queries, transforms URLs, and upgrades http/ftp schemes', () => {
		assert.equal(
			modifiedQuery('a=1&b=2&flag', {
				removeParams: ['b'],
				addOrReplaceParams: [
					{ key: 'a', value: '9', replaceOnly: true },
					{ key: 'missing', value: 'no', replaceOnly: true },
					{ key: 'c', value: '3', replaceOnly: false },
				],
			}),
			'a=9&flag=&c=3',
		);
		assert.equal(modifiedQuery('a=1', {}), null);

		assert.equal(
			transformUrl(new URL('https://example.com/old'), {
				host: '::1',
				path: '/a b?c#d',
				query: 'k=1#2',
			}),
			'https://[::1]/a%20b%3Fc%23d?k=1%232',
		);
		assert.equal(
			transformUrl(new URL('https://example.com/p?'), {}),
			'https://example.com/p?',
		);

		assert.equal(
			upgradeUrl(new URL('http://site.example/a?b=1')),
			'https://site.example/a?b=1',
		);
		assert.equal(
			upgradeUrl(new URL('ftp://files.example/x')),
			'https://files.example/x',
		);
		assert.equal(upgradeUrl(new URL('https://site.example/a')), null);
	});
});

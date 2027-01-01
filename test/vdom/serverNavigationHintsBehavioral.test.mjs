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

const {
	recordNavigationHint,
	peekNavigationHint,
	takeNavigationHint,
	awaitNavigationHint,
	noteHostNavigation,
	recordNavigationChain,
	navigationChain,
	recordNavigationInitiator,
	takeNavigationInitiator,
} = await loadModule('src/server/navigationHints.ts');

describe('src/server/navigationHints', () => {
	test('records, peeks, takes, and strips fragments on navigation hints', async () => {
		const url = 'https://app.example/dashboard';
		const hint = {
			origin: 'https://ref.example',
			activated: true,
			directory: '/stomp/k1/',
			nested: false,
			own: true,
		};

		recordNavigationHint(`${url}#section`, hint);
		assert.equal(peekNavigationHint(url)?.origin, 'https://ref.example');
		assert.equal(takeNavigationHint(url)?.activated, true);
		assert.equal(takeNavigationHint(url), null);

		const waitPromise = awaitNavigationHint(url, 200);
		queueMicrotask(() => recordNavigationHint(url, hint));
		assert.equal((await waitPromise)?.origin, 'https://ref.example');

		noteHostNavigation('https://typed.example/');
		assert.equal(
			await awaitNavigationHint('https://typed.example/', 200),
			null,
		);
	});

	test('merges navigation chains by directive and consumes initiators once', () => {
		const url = 'https://flow.example/start';
		recordNavigationChain(
			`${url}#a`,
			[['form-action', "'self'"]],
			undefined,
			'c-1',
			false,
		);
		recordNavigationChain(
			url,
			[['frame-src', 'https:']],
			['https://parent.example'],
			'c-2',
			true,
			"default-src 'self'",
		);
		const chain = navigationChain(url);
		assert.ok(chain !== null);
		assert.equal(chain.policies.length, 2);
		assert.deepEqual(chain.ancestors, ['https://parent.example']);
		assert.equal(chain.required, "default-src 'self'");

		const initUrl = 'https://popup.example/target';
		recordNavigationInitiator(`${initUrl}#hash`, {
			referrer: '/stomp/k1/html/https://a.example/',
			policy: 'strict-origin-when-cross-origin',
			origin: 'https://a.example',
			activated: true,
		});
		assert.equal(takeNavigationInitiator(initUrl)?.origin, 'https://a.example');
		assert.equal(takeNavigationInitiator(initUrl), null);
	});
});

import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadNavigationRefusal() {
	const result = await esbuild.build({
		entryPoints: [path.resolve('src/inject/dom/navigationRefusal.ts')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
		plugins: [
			{
				name: 'stub-native-errors',
				setup(build) {
					build.onResolve({ filter: /^\.\.\/nativeErrors$/ }, () => ({
						path: 'stub:nativeErrors',
						namespace: 'stub',
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
						contents: 'export function withStack(err) { return err; }',
						loader: 'js',
					}));
				},
			},
		],
	});
	const code = result.outputFiles[0].text;
	const encoded = Buffer.from(code, 'utf8').toString('base64');
	return import(`data:text/javascript;base64,${encoded}`);
}

function makeClient({ opaqueRequests = false } = {}) {
	return {
		opaqueRequests,
		baseHref: 'https://example.com/dir/page',
		url: { url: new URL('https://example.com/dir/page') },
		global: { DOMException },
	};
}

test('navigationRefusal formats Chrome-compatible SecurityError for intercept and redirect', async () => {
	const { navigationRefusal } = await loadNavigationRefusal();

	const interceptErr = navigationRefusal(
		makeClient(),
		false,
		'https://other.example/',
	);
	assert.equal(interceptErr.name, 'SecurityError');
	assert.match(interceptErr.message, /execute 'intercept' on 'NavigateEvent'/);
	assert.match(interceptErr.message, /origin 'https:\/\/example\.com'/);

	const redirectErr = navigationRefusal(
		makeClient({ opaqueRequests: true }),
		true,
		'https://other.example/',
	);
	assert.equal(redirectErr.name, 'SecurityError');
	assert.match(
		redirectErr.message,
		/execute 'redirect' on 'NavigationPrecommitController'/,
	);
	assert.match(redirectErr.message, /origin 'null'/);
});

test('precommitRedirect handles empty args, invalid URLs, allowed rewrites, and state-before-URL checks', async () => {
	const { precommitRedirect } = await loadNavigationRefusal();
	const client = makeClient();
	const calls = [];
	const target = function (...args) {
		calls.push(args);
		if (args[0] === 'http://[') {
			throw new DOMException('bad url', 'SyntaxError');
		}
		return 'ok';
	};

	// Empty args pass through.
	assert.equal(
		precommitRedirect(
			client,
			[target, {}, []],
			() => true,
			(u) => u.href,
		),
		'ok',
	);
	assert.deepEqual(calls.pop(), []);

	// Unparseable URL stringifies and passes through.
	const passthroughCalls = [];
	const passthroughTarget = (...args) => {
		passthroughCalls.push(args);
		return 'forwarded';
	};
	assert.equal(
		precommitRedirect(
			client,
			[passthroughTarget, {}, ['http://[']],
			() => true,
			(u) => u.href,
		),
		'forwarded',
	);
	assert.deepEqual(passthroughCalls.pop(), ['http://[']);

	// Rewritable URL passes routed URL and preserves options arg.
	const opts = { history: 'replace' };
	assert.equal(
		precommitRedirect(
			client,
			[target, {}, ['next', opts]],
			() => true,
			(u) => `routed:${u.href}`,
		),
		'ok',
	);
	assert.deepEqual(calls.pop(), ['routed:https://example.com/dir/next', opts]);

	// Disallowed URL checks state with 'http://[' and throws SecurityError on SyntaxError.
	assert.throws(
		() =>
			precommitRedirect(
				client,
				[target, {}, ['https://evil.example/']],
				() => false,
				(u) => u.href,
			),
		(err) => err.name === 'SecurityError',
	);

	// Non-SyntaxError from controller state check is rethrown instead of SecurityError.
	const badStateTarget = () => {
		throw new DOMException('inactive', 'InvalidStateError');
	};
	assert.throws(
		() =>
			precommitRedirect(
				client,
				[badStateTarget, {}, ['https://evil.example/']],
				() => false,
				(u) => u.href,
			),
		(err) => err.name === 'InvalidStateError',
	);
});

import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

const repoRoot = process.cwd();

async function bundleAndImport(relEntry) {
	const result = await esbuild.build({
		entryPoints: [repoRoot + '/' + relEntry],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}#${Math.random()}`
	);
}

test('protocolHandler validates allowlisted schemes, web+ prefix, and %s placeholder', async () => {
	const { protocolHandler } = await bundleAndImport(
		'src/inject/dom/protocolHandlers.ts',
	);
	const g = { DOMException };

	assert.equal(
		protocolHandler(g, 'registerProtocolHandler', [
			'mailto',
			'https://mail.test/?to=%s',
		]),
		undefined,
	);
	assert.equal(
		protocolHandler(g, 'registerProtocolHandler', [
			'MAILTO',
			'https://mail.test/?to=%s',
		]),
		undefined,
	);
	assert.equal(
		protocolHandler(g, 'unregisterProtocolHandler', [
			'web+custom',
			'https://app.test/?u=%s',
		]),
		undefined,
	);

	// Prototype key, unknown scheme, and invalid web+ suffix throw SecurityError.
	for (const bad of ['http', 'toString', 'web+', 'web+123', 'web+foo-bar']) {
		assert.throws(
			() =>
				protocolHandler(g, 'registerProtocolHandler', [
					bad,
					'https://app.test/?u=%s',
				]),
			(err) => err.name === 'SecurityError',
		);
	}

	// Missing %s throws SyntaxError.
	assert.throws(
		() =>
			protocolHandler(g, 'registerProtocolHandler', [
				'mailto',
				'https://mail.test/',
			]),
		(err) => err.name === 'SyntaxError',
	);
});

test('navigationRefusal and precommitRedirect format errors and probe controller state', async () => {
	const { navigationRefusal, precommitRedirect } = await bundleAndImport(
		'src/inject/dom/navigationRefusal.ts',
	);
	const client = {
		baseHref: 'https://app.test/dir/page.html',
		opaqueRequests: false,
		url: { url: new URL('https://app.test/dir/page.html') },
		global: { DOMException },
	};

	const interceptErr = navigationRefusal(client, false, 'https://other.test/');
	assert.equal(interceptErr.name, 'SecurityError');
	assert.match(interceptErr.message, /execute 'intercept'/);
	assert.match(interceptErr.message, /origin 'https:\/\/app\.test'/);

	client.opaqueRequests = true;
	const redirectErr = navigationRefusal(client, true, 'https://other.test/');
	assert.equal(redirectErr.name, 'SecurityError');
	assert.match(redirectErr.message, /execute 'redirect'/);
	assert.match(redirectErr.message, /origin 'null'/);

	const calls = [];
	const target = (...args) => {
		calls.push(args);
		if (args[0] === 'http://[') {
			throw new DOMException('bad url', 'SyntaxError');
		}
		return 'ok';
	};

	// Empty args pass straight through.
	assert.equal(
		precommitRedirect(
			client,
			[target, null, []],
			() => true,
			() => 'x',
		),
		'ok',
	);
	assert.deepEqual(calls[0], []);

	// Rewritable relative URL resolves against baseHref and calls plain().
	assert.equal(
		precommitRedirect(
			client,
			[target, null, ['next.html', { history: 'push' }]],
			(u) => u.origin === 'https://app.test',
			(u) => `/routed/${u.pathname}`,
		),
		'ok',
	);
	assert.deepEqual(calls[1], ['/routed//dir/next.html', { history: 'push' }]);

	// Non-rewritable URL probes with http://[; SyntaxError becomes navigationRefusal.
	assert.throws(
		() =>
			precommitRedirect(
				client,
				[target, null, ['https://evil.test/x']],
				() => false,
				() => 'unused',
			),
		(err) =>
			err.name === 'SecurityError' &&
			/https:\/\/evil\.test\/x/.test(err.message),
	);

	// Controller state error from probe propagates instead of navigationRefusal.
	const stateTarget = () => {
		throw new DOMException('already committed', 'InvalidStateError');
	};
	assert.throws(
		() =>
			precommitRedirect(
				client,
				[stateTarget, null, ['https://evil.test/x']],
				() => false,
				() => 'unused',
			),
		(err) => err.name === 'InvalidStateError',
	);
});

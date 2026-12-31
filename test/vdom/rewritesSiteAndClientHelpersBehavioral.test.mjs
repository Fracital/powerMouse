import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadRewrites() {
	const result = await esbuild.build({
		entryPoints: [path.resolve('src/server/rewrites.ts')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const encoded = Buffer.from(code, 'utf8').toString('base64');
	return import(`data:text/javascript;base64,${encoded}`);
}

const plainCodec = {
	encode: (s) => s,
	decode: (s) => s,
};

test('siteBetween classifies same-origin, same-site, schemeful cross-site, and private registries', async () => {
	const { siteBetween } = await loadRewrites();

	assert.equal(
		siteBetween(
			new URL('https://app.example.com/a'),
			new URL('https://app.example.com/b'),
		),
		'same-origin',
	);
	assert.equal(
		siteBetween(
			new URL('https://a.example.com/'),
			new URL('https://b.example.com/'),
		),
		'same-site',
	);
	assert.equal(
		siteBetween(
			new URL('http://a.example.com/'),
			new URL('https://a.example.com/'),
		),
		'cross-site',
	);
	assert.equal(
		siteBetween(new URL('https://a.example/'), new URL('https://b.example/')),
		'cross-site',
	);
	assert.equal(
		siteBetween(
			new URL('https://alice.github.io/'),
			new URL('https://bob.github.io/'),
		),
		'cross-site',
	);
	assert.equal(
		siteBetween(
			new URL('https://127.0.0.1:8080/'),
			new URL('https://127.0.0.1:9090/'),
		),
		'same-site',
	);
	assert.equal(
		siteBetween(new URL('https://127.0.0.1/'), new URL('https://127.0.0.2/')),
		'cross-site',
	);
});

test('clientTopSiteOf and clientShieldsHostOf resolve client facts safely', async () => {
	const { clientTopSiteOf, clientShieldsHostOf } = await loadRewrites();
	const prevLocation = globalThis.location;
	const prevClients = globalThis.clients;
	try {
		globalThis.location = { origin: 'https://proxy.example' };
		globalThis.clients = {
			async get(id) {
				if (id === 'missing') return undefined;
				return {
					id,
					url: 'https://proxy.example/stomp/html/https://sub.site.example/frame',
				};
			},
		};
		assert.equal(await clientTopSiteOf('missing', '/stomp/', plainCodec), null);
		assert.equal(
			await clientShieldsHostOf('missing', '/stomp/', plainCodec),
			null,
		);
		assert.equal(
			await clientTopSiteOf('c-1', '/stomp/', plainCodec),
			'https://site.example',
		);
		assert.equal(
			await clientShieldsHostOf('c-1', '/stomp/', plainCodec),
			'sub.site.example',
		);
	} finally {
		globalThis.location = prevLocation;
		globalThis.clients = prevClients;
	}
});

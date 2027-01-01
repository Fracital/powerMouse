import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const root = path.resolve(import.meta.dirname, '../..');

async function loadBundle(entrySource) {
	const result = await esbuild.build({
		stdin: {
			contents: entrySource,
			resolveDir: root,
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);
}

const b64url = (buf) =>
	buf
		.toString('base64')
		.replace(/\+/g, '-')
		.replace(/\//g, '_')
		.replace(/=+$/, '');

test('integrityHolds: strongest algorithm wins, multiple digests OR, invalid marks pass', async () => {
	const { integrityHolds } = await loadBundle(
		`export * from './src/server/integrity.ts';`,
	);
	const body = new TextEncoder().encode('console.log("ok")');
	const sha256 = b64url(crypto.createHash('sha256').update(body).digest());
	const sha384 = b64url(crypto.createHash('sha384').update(body).digest());
	const wrong384 = b64url(crypto.createHash('sha384').update('nope').digest());

	assert.equal(await integrityHolds(body, ''), true);
	assert.equal(await integrityHolds(body, 'malformed-entry'), true);
	assert.equal(await integrityHolds(body, `256-${sha256}`), true);
	// stronger algorithm overrides matching weaker digest
	assert.equal(
		await integrityHolds(body, `256-${sha256}.384-${wrong384}`),
		false,
	);
	// any matching digest of the strongest algorithm passes
	assert.equal(
		await integrityHolds(body, `384-${wrong384}.384-${sha384}`),
		true,
	);
});

test('loadGrants: served channel announce/take, replay rejection, wrong client/url, and close', async () => {
	const { servedLoadClient, openLoadChannel, takeLoadGrant, tellLoadClient } =
		await loadBundle(`export * from './src/server/loadGrants.ts';`);

	const token = 'abcdefghij012345ABCDEF';
	const makeFakePort = () => ({
		onmessage: null,
		closed: false,
		posted: [],
		postMessage(msg) {
			if (this.closed) throw new Error('closed');
			this.posted.push(msg);
		},
		close() {
			this.closed = true;
		},
	});

	// unserved client without challenge nonce is rejected
	const unserved = makeFakePort();
	const origSelf = globalThis.self;
	globalThis.self = {
		clients: {
			get: async () => undefined,
		},
	};
	try {
		assert.equal(openLoadChannel('unknown-client', unserved), false);
		assert.equal(unserved.closed, true);

		servedLoadClient('c1');
		const port = makeFakePort();
		assert.equal(openLoadChannel('c1', port), true);
		assert.deepEqual(port.posted, [true]);

		// second channel for the same client is rejected and closed
		const dup = makeFakePort();
		assert.equal(openLoadChannel('c1', dup), false);
		assert.equal(dup.closed, true);

		assert.equal(tellLoadClient('c1', { ping: 1 }), true);
		assert.equal(tellLoadClient('missing', { ping: 1 }), false);

		port.onmessage({
			data: { token, url: 'https://cdn.example/img.png#orig', load: 'image' },
		});
		// matching client and fragment-stripped URL returns grant once
		assert.equal(
			await takeLoadGrant(token, 'c1', 'https://cdn.example/img.png#other'),
			'image',
		);
		// replay returns null immediately
		assert.equal(
			await takeLoadGrant(token, 'c1', 'https://cdn.example/img.png'),
			null,
		);

		// wrong client consumes the grant and returns null
		const tok2 = 'klmnopqrst678901UVWXYZ';
		port.onmessage({
			data: { token: tok2, url: 'https://cdn.example/a.png', load: 'image' },
		});
		assert.equal(
			await takeLoadGrant(tok2, 'c2', 'https://cdn.example/a.png'),
			null,
		);

		// closing channel via null message detaches client
		port.onmessage({ data: null });
		assert.equal(port.closed, true);
		assert.equal(tellLoadClient('c1', { ping: 2 }), false);
	} finally {
		if (origSelf === undefined) delete globalThis.self;
		else globalThis.self = origSelf;
	}
});

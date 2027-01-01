import assert from 'node:assert/strict';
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

test('colorScheme: schemeOf and frameColorScheme across inner window, computed style, and fallback', async () => {
	const { frameColorScheme, schemeOf } = await loadBundle(
		`export * from './src/controller/colorScheme.ts';`,
	);

	assert.equal(schemeOf('light'), 'light');
	assert.equal(schemeOf('dark'), 'dark');
	assert.equal(schemeOf('auto'), undefined);
	assert.equal(schemeOf(null), undefined);

	// readable inner contentWindow uses matchMedia on inner
	const elInner = {
		contentWindow: { id: 'inner' },
		ownerDocument: {
			defaultView: {
				matchMedia() {
					return { matches: this.id === 'inner' };
				},
			},
		},
	};
	assert.equal(frameColorScheme(elInner), 'dark');

	// cross-origin frame falls back to computed color-scheme token list
	const makeEl = (colorScheme, parentDark = false) => ({
		contentWindow: null,
		ownerDocument: {
			defaultView: {
				getComputedStyle: () => ({ colorScheme }),
				matchMedia: () => ({ matches: parentDark }),
			},
		},
	});
	assert.equal(frameColorScheme(makeEl('dark', false)), 'dark');
	assert.equal(frameColorScheme(makeEl('light', true)), 'light');
	assert.equal(frameColorScheme(makeEl('  DARK  only ', false)), 'dark');
	assert.equal(frameColorScheme(makeEl('light dark', true)), 'dark');
	assert.equal(frameColorScheme(makeEl('normal', false)), 'light');
});

test('transport/streamCredit: namesStreamCredit and serverStreamLimit INFO packet parsing', async () => {
	const { namesStreamCredit, serverStreamLimit, STREAM_CREDIT, STREAM_LIMIT } =
		await loadBundle(`export * from './src/transport/streamCredit.ts';`);

	const makeInfo = (exts) => {
		let size = 7;
		for (const [, data] of exts) size += 5 + data.length;
		const buf = new Uint8Array(size);
		buf[0] = 0x05; // INFO on stream 0
		let at = 7;
		for (const [id, data] of exts) {
			buf[at] = id;
			const len = data.length;
			buf[at + 1] = len & 0xff;
			buf[at + 2] = (len >>> 8) & 0xff;
			buf[at + 3] = (len >>> 16) & 0xff;
			buf[at + 4] = (len >>> 24) & 0xff;
			buf.set(data, at + 5);
			at += 5 + len;
		}
		return buf;
	};

	const creditPkt = makeInfo([[STREAM_CREDIT, new Uint8Array(0)]]);
	assert.equal(namesStreamCredit(creditPkt), true);
	assert.equal(serverStreamLimit(creditPkt), null);

	const limitPkt = makeInfo([
		[STREAM_LIMIT, new Uint8Array([0x20, 0x00, 0x00, 0x00])],
	]);
	assert.equal(namesStreamCredit(limitPkt), false);
	assert.equal(serverStreamLimit(limitPkt), 32);

	// 0 means unlimited -> returns null
	const unlimitedPkt = makeInfo([[STREAM_LIMIT, new Uint8Array([0, 0, 0, 0])]]);
	assert.equal(serverStreamLimit(unlimitedPkt), null);

	// non-zero stream id or short packet ignored
	const bad = creditPkt.slice();
	bad[1] = 1;
	assert.equal(namesStreamCredit(bad), false);
	assert.equal(namesStreamCredit(new Uint8Array([0x05, 0, 0])), false);
});

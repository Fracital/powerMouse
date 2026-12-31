import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModule() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					VDOM_TOK_START_TAG,
					VDOM_TOK_END_TAG,
					VDOM_TOK_TEXT,
					VDOM_TOK_COMMENT,
					VDOM_TOK_DOCTYPE,
					forEachVdomHtmlToken,
					decodeVdomHtmlTokens,
				} from './src/vdom/vdomCoreWasm.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		write: false,
		platform: 'node',
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

function encodeTokens(mod) {
	const enc = new TextEncoder();
	const parts = [];
	const pushU8 = (v) => parts.push(v & 0xff);
	const pushU16 = (v) => parts.push(v & 0xff, (v >>> 8) & 0xff);
	const pushU32 = (v) =>
		parts.push(
			v & 0xff,
			(v >>> 8) & 0xff,
			(v >>> 16) & 0xff,
			(v >>> 24) & 0xff,
		);
	const pushBytes = (s) => {
		const b = enc.encode(s);
		for (const x of b) parts.push(x);
	};

	pushU32(5); // 5 tokens
	// DOCTYPE
	pushU8(mod.VDOM_TOK_DOCTYPE);
	pushU16(4);
	pushBytes('html');
	// START_TAG <div id="main" />
	pushU8(mod.VDOM_TOK_START_TAG);
	pushU16(3);
	pushBytes('div');
	pushU8(1); // selfClosing
	pushU16(1); // attrCount
	pushU16(2);
	pushBytes('id');
	pushU32(4);
	pushBytes('main');
	// TEXT
	pushU8(mod.VDOM_TOK_TEXT);
	pushU32(2);
	pushBytes('hi');
	// COMMENT
	pushU8(mod.VDOM_TOK_COMMENT);
	pushU32(1);
	pushBytes('c');
	// END_TAG
	pushU8(mod.VDOM_TOK_END_TAG);
	pushU16(3);
	pushBytes('div');

	return new Uint8Array(parts);
}

test('decodeVdomHtmlTokens decodes all five token kinds and handles short buffers', async () => {
	const mod = await loadModule();
	assert.deepEqual(mod.decodeVdomHtmlTokens(new Uint8Array(2)), []);

	const buf = encodeTokens(mod);
	const tokens = mod.decodeVdomHtmlTokens(buf);
	assert.equal(tokens.length, 5);
	assert.deepEqual(tokens[0], { kind: mod.VDOM_TOK_DOCTYPE, name: 'html' });
	assert.deepEqual(tokens[1], {
		kind: mod.VDOM_TOK_START_TAG,
		name: 'div',
		attrs: [['id', 'main']],
		selfClosing: true,
	});
	assert.deepEqual(tokens[2], { kind: mod.VDOM_TOK_TEXT, text: 'hi' });
	assert.deepEqual(tokens[3], { kind: mod.VDOM_TOK_COMMENT, text: 'c' });
	assert.deepEqual(tokens[4], { kind: mod.VDOM_TOK_END_TAG, name: 'div' });
});

test('forEachVdomHtmlToken advances cleanly when visitor skips attributes', async () => {
	const mod = await loadModule();
	const buf = encodeTokens(mod);
	const visited = [];
	mod.forEachVdomHtmlToken(buf, (tok) => {
		if (tok.kind === mod.VDOM_TOK_START_TAG) {
			visited.push(`start:${tok.readName()}:${tok.attrCount}`);
			// Intentionally do not call nextAttr().
		} else if (tok.kind === mod.VDOM_TOK_TEXT) {
			visited.push(`text:${tok.readText()}`);
		} else if (tok.kind === mod.VDOM_TOK_END_TAG) {
			visited.push(`end:${tok.readName()}`);
		}
	});
	assert.deepEqual(visited, ['start:div:1', 'text:hi', 'end:div']);
});

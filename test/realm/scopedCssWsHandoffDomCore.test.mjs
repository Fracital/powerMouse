import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					parseDeclarations,
					makeSafeCssPrefix,
					namespaceCustomPropertyName,
					evaluateMediaQuery,
					scopeCSS,
				} from './src/vdom/ScopedCSS.ts';
				export {
					WS_HANDOFF_OP_TEXT,
					WS_HANDOFF_OP_BINARY,
					encodeHandoffWireFrame,
					encodeClosePayload,
					decodeClosePayload,
					HandoffWireStreamDecoder,
				} from './src/vdom/wsHandoff.ts';
				export {
					VirtualRange,
					VirtualAbortController,
					VirtualAbortSignal,
				} from './src/vdom/mdnDomCore.ts';
				export { VirtualDocument } from './src/vdom/VirtualDOM.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(url);
}

test('ScopedCSS parses declarations, namespaces custom properties, evaluates media queries, and scopes rules', async () => {
	const {
		parseDeclarations,
		makeSafeCssPrefix,
		namespaceCustomPropertyName,
		evaluateMediaQuery,
		scopeCSS,
	} = await loadModules();

	const decls = parseDeclarations(
		'color: red !important; content: "a;b:c"; background: url(x.png)',
	);
	assert.equal(decls.length, 3);
	assert.equal(decls[0].property, 'color');
	assert.equal(decls[0].value, 'red');
	assert.equal(decls[0].important, true);
	assert.equal(decls[1].property, 'content');
	assert.equal(decls[1].value, '"a;b:c"');

	const prefix = makeSafeCssPrefix('tab-1/abc');
	assert.ok(prefix.length > 0);
	assert.ok(/^[A-Za-z0-9_-]+$/.test(prefix));
	assert.ok(namespaceCustomPropertyName('--theme-bg', prefix).startsWith('--'));

	const env = {
		width: 1024,
		height: 768,
		colorScheme: 'dark',
		mediaType: 'screen',
	};
	assert.equal(evaluateMediaQuery('(min-width: 800px)', env), true);
	assert.equal(evaluateMediaQuery('(max-width: 600px)', env), false);
	assert.equal(evaluateMediaQuery('(prefers-color-scheme: dark)', env), true);
	assert.equal(evaluateMediaQuery('not (max-width: 600px)', env), true);

	const scoped = scopeCSS(
		'.box { --theme-bg: blue; color: var(--theme-bg); }',
		{
			instanceId: 'tab-1/abc',
			namespaceCustomProps: true,
		},
	);
	assert.ok(typeof scoped.css === 'string' && scoped.css.includes('color'));
	assert.ok(scoped.css.includes(`--${prefix}-theme-bg`));
});

test('wsHandoff wire codec handles fragmentation, close payloads, and oversized frames', async () => {
	const {
		WS_HANDOFF_OP_TEXT,
		WS_HANDOFF_OP_BINARY,
		encodeHandoffWireFrame,
		encodeClosePayload,
		decodeClosePayload,
		HandoffWireStreamDecoder,
	} = await loadModules();

	const enc = new TextEncoder();
	const dec = new TextDecoder();

	const f1 = new Uint8Array(
		encodeHandoffWireFrame(WS_HANDOFF_OP_TEXT, enc.encode('hello')),
	);
	const f2 = new Uint8Array(
		encodeHandoffWireFrame(WS_HANDOFF_OP_BINARY, new Uint8Array([1, 2, 3, 4])),
	);
	const combined = new Uint8Array(f1.byteLength + f2.byteLength);
	combined.set(f1, 0);
	combined.set(f2, f1.byteLength);

	const stream = new HandoffWireStreamDecoder();
	assert.deepEqual(stream.push(new Uint8Array(0)), []);
	const out = [];
	for (let i = 0; i < combined.byteLength; i += 3) {
		out.push(...stream.push(combined.subarray(i, i + 3)));
	}
	assert.equal(out.length, 2);
	assert.equal(out[0].opcode, WS_HANDOFF_OP_TEXT);
	assert.equal(dec.decode(out[0].payload), 'hello');
	assert.equal(out[1].opcode, WS_HANDOFF_OP_BINARY);
	assert.deepEqual(Array.from(out[1].payload), [1, 2, 3, 4]);

	assert.deepEqual(decodeClosePayload(new Uint8Array(0)), {
		code: 1005,
		reason: '',
	});
	assert.deepEqual(decodeClosePayload(new Uint8Array([0x03])), {
		code: 1005,
		reason: '',
	});
	const closeBytes = encodeClosePayload(1000, 'bye-utf8-\u2713');
	assert.deepEqual(decodeClosePayload(closeBytes), {
		code: 1000,
		reason: 'bye-utf8-\u2713',
	});

	const badHeader = new Uint8Array(5);
	badHeader[0] = WS_HANDOFF_OP_BINARY;
	new DataView(badHeader.buffer).setUint32(1, 0x7fffffff, true);
	assert.throws(() => new HandoffWireStreamDecoder().push(badHeader), {
		name: 'RangeError',
	});
});

test('VirtualRange validates offset bounds and VirtualAbortController/AbortSignal.any propagate reasons', async () => {
	const {
		VirtualDocument,
		VirtualRange,
		VirtualAbortController,
		VirtualAbortSignal,
	} = await loadModules();

	const doc = new VirtualDocument();
	const parent = doc.createElement('div');
	const text = doc.createTextNode('abcdef');
	parent.appendChild(text);
	doc.appendChild(parent);

	const range = new VirtualRange(doc);
	range.setStart(text, 2);
	range.setEnd(text, 5);
	assert.equal(range.collapsed, false);
	assert.equal(range.startOffset, 2);
	assert.equal(range.endOffset, 5);

	// Moving start past end collapses the range to start.
	range.setStart(text, 6);
	assert.equal(range.collapsed, true);
	assert.equal(range.endOffset, 6);

	for (const bad of [-1, 7, Number.NaN, Number.POSITIVE_INFINITY]) {
		assert.throws(() => range.setStart(text, bad), {
			name: 'IndexSizeError',
		});
		assert.throws(() => range.setEnd(text, bad), {
			name: 'IndexSizeError',
		});
	}

	const detached = doc.createElement('span');
	assert.throws(() => range.setStartBefore(detached), {
		name: 'InvalidNodeTypeError',
	});

	const ctrl = new VirtualAbortController();
	let onabortCalls = 0;
	let listenerCalls = 0;
	ctrl.signal.onabort = () => {
		onabortCalls += 1;
	};
	ctrl.signal.addEventListener('abort', () => {
		listenerCalls += 1;
	});
	ctrl.abort();
	ctrl.abort('second-ignored');
	assert.equal(ctrl.signal.aborted, true);
	assert.equal(ctrl.signal.reason.name, 'AbortError');
	assert.equal(onabortCalls, 1);
	assert.equal(listenerCalls, 1);
	assert.throws(() => ctrl.signal.throwIfAborted(), { name: 'AbortError' });

	const preAborted = VirtualAbortSignal.abort('already');
	const c1 = new VirtualAbortController();
	assert.equal(VirtualAbortSignal.any([c1.signal, preAborted]).aborted, true);
	assert.equal(
		VirtualAbortSignal.any([c1.signal, preAborted]).reason,
		'already',
	);

	const a = new VirtualAbortController();
	const b = new VirtualAbortController();
	const combined = VirtualAbortSignal.any([a.signal, b.signal]);
	assert.equal(combined.aborted, false);
	b.abort('b-first');
	a.abort('a-second');
	assert.equal(combined.aborted, true);
	assert.equal(combined.reason, 'b-first');

	for (const badMs of [-5, Number.NaN, Number.POSITIVE_INFINITY]) {
		assert.throws(() => VirtualAbortSignal.timeout(badMs), TypeError);
	}
});

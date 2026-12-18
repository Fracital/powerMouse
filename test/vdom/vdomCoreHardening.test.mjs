import assert from 'node:assert/strict';
import test from 'node:test';
import {
	decodeMutationBatch,
	decodeVdomHtmlTokens,
	decodeWireFrame,
	encodeMutationBatch,
	encodeWireFrame,
	isVdomCoreWasmReady,
	lz4CompressWasm,
	lz4DecompressWasm,
	MUTATION_OP,
	MutationRing,
	parseHTMLDocument,
	preloadVdomCoreWasm,
	tokenizeHtmlWasm,
	VDOM_TOK_COMMENT,
	VDOM_TOK_DOCTYPE,
	VDOM_TOK_START_TAG,
	VDOM_TOK_TEXT,
	VirtualDocument,
	WIRE_FLAG_LZ4,
	WIRE_HEADER_BYTES,
	WIRE_OP,
} from '../../dist/vdom.mjs';

test('WireProtocol: default MUTATIONS uncompressed, opts.compress compresses MUTATIONS & TLV >= 4KB', () => {
	const raw = new Uint8Array(1024);
	for (let i = 0; i < raw.length; i++) raw[i] = i & 0xff;
	const mutFrame = encodeWireFrame(WIRE_OP.MUTATIONS, raw, { seq: 9 });
	assert.equal(mutFrame.byteLength, WIRE_HEADER_BYTES + raw.byteLength);
	const mutDec = decodeWireFrame(mutFrame);
	assert.equal(mutDec.flags & WIRE_FLAG_LZ4, 0);
	assert.deepEqual(Array.from(mutDec.payload), Array.from(raw));

	// Repetitive TLV payload >= 4 KB (after interning) with compress: true uses LZ4.
	const bigPayload = {
		items: Array.from({ length: 24 }, (_, i) => ({
			op: 'SET_ATTR',
			name: 'data-value',
			value:
				`item-${i}-` + 'https://example.com/repeated/path/segment/'.repeat(8),
			idx: i,
		})),
	};
	const uncomp = encodeWireFrame(WIRE_OP.POST_MESSAGE, bigPayload);
	const comp = encodeWireFrame(WIRE_OP.POST_MESSAGE, bigPayload, {
		compress: true,
	});
	assert.ok(
		comp.byteLength < uncomp.byteLength,
		`expected compressed (${comp.byteLength}) < uncompressed (${uncomp.byteLength})`,
	);
	const dec = decodeWireFrame(comp);
	assert.notEqual(dec.flags & WIRE_FLAG_LZ4, 0);
	assert.deepEqual(dec.payload, bigPayload);

	// Small TLV payload (< 4 KB) stays uncompressed even with compress: true.
	const small = encodeWireFrame(
		WIRE_OP.POST_MESSAGE,
		{ msg: 'hi'.repeat(100) },
		{ compress: true },
	);
	const smallDec = decodeWireFrame(small);
	assert.equal(smallDec.flags & WIRE_FLAG_LZ4, 0);
});

test('WireProtocol: skips interning strings > 256 chars without desyncing short refs', () => {
	const longA = 'A'.repeat(300);
	const longB = 'B'.repeat(257) + '\u{1f680}';
	const short1 = 'repeated-short-key';
	const short2 = 'another-short-value';
	const payload = {
		a1: longA,
		s1: short1,
		a2: longA,
		b1: longB,
		s2: short2,
		s1Again: short1,
		s2Again: short2,
		arr: [short1, longA, short2, longB, short1],
	};
	const buf = encodeWireFrame(WIRE_OP.EVENT, payload);
	const dec = decodeWireFrame(buf);
	assert.deepEqual(dec.payload, payload);
});

test('WireProtocol: clears sharedStrings and recovers cleanly after encode error', () => {
	const cyclic = { label: 'keep-ok' };
	cyclic.self = cyclic;
	const buf = encodeWireFrame(WIRE_OP.EVENT, cyclic);
	const dec = decodeWireFrame(buf);
	assert.equal(dec.payload.label, 'keep-ok');

	const bad = {
		a: 'alpha',
		get boom() {
			throw new Error('boom');
		},
	};
	assert.throws(() => encodeWireFrame(WIRE_OP.EVENT, bad), /boom/);
	const ok = decodeWireFrame(
		encodeWireFrame(WIRE_OP.EVENT, { a: 'alpha', b: 'alpha' }),
	);
	assert.deepEqual(ok.payload, { a: 'alpha', b: 'alpha' });
});

test('MutationRing: decodeMutationBatch accepts Uint8Array subarray with non-zero byteOffset', () => {
	const cmds = [
		{ op: MUTATION_OP.CREATE_EL, nodeId: 1, tagName: 'div' },
		{
			op: MUTATION_OP.SET_ATTR,
			nodeId: 1,
			name: 'class',
			value: 'alpha beta',
		},
		{ op: MUTATION_OP.CREATE_TEXT, nodeId: 2, text: 'hello \u2603' },
		{ op: MUTATION_OP.APPEND, parentId: 1, childId: 2 },
	];
	const batchBuf = encodeMutationBatch(cmds);
	const padded = new Uint8Array(batchBuf.byteLength + 17);
	padded.fill(0xee);
	padded.set(new Uint8Array(batchBuf), 7);
	const sub = padded.subarray(7, 7 + batchBuf.byteLength);
	assert.equal(sub.byteOffset, 7);
	assert.deepEqual(decodeMutationBatch(sub), cmds);
});

test('MutationRing: SAB contiguous and wrap-around zero-copy drain + oversized shrink', () => {
	const ring = new MutationRing({
		capacityBytes: 1024,
		useSharedArrayBuffer: true,
	});
	assert.equal(ring.mode, 'sab');
	for (let round = 0; round < 30; round++) {
		const cmd = {
			op: MUTATION_OP.SET_TEXT,
			nodeId: round + 1,
			text: `payload-${round}-` + 'x'.repeat(80),
		};
		assert.equal(ring.push(cmd), true);
		const drained = ring.drain();
		assert.deepEqual(drained, [cmd]);
	}

	const huge = {
		op: MUTATION_OP.SET_SHEET,
		sheetId: 7,
		cssText: '/*c*/body{color:red}'.repeat(16000),
	};
	const encoded = encodeMutationBatch([huge]);
	const decoded = decodeMutationBatch(encoded);
	assert.deepEqual(decoded, [huge]);
});

test('vdomCoreWasm: rawtext parity, svg title, oversized page clear_out, preload guard', async () => {
	const ready = await preloadVdomCoreWasm();
	assert.equal(ready, true);
	assert.equal(isVdomCoreWasmReady(), true);

	const html =
		'<!DOCTYPE html><!--c--><svg><title><span>ok</span></title><foreignObject><title><b>raw</b></title></foreignObject></svg><iframe><div>x</div></iframe>';
	const toks = decodeVdomHtmlTokens(tokenizeHtmlWasm(html));
	assert.equal(toks[0].kind, VDOM_TOK_DOCTYPE);
	assert.equal(toks[1].kind, VDOM_TOK_COMMENT);
	const names = toks
		.filter((t) => t.kind === VDOM_TOK_START_TAG)
		.map((t) => t.name);
	assert.deepEqual(names, [
		'svg',
		'title',
		'span',
		'foreignobject',
		'title',
		'iframe',
		'div',
	]);
	const rawForeignTitle = toks.find(
		(t) => t.kind === VDOM_TOK_TEXT && t.text === '<b>raw</b>',
	);
	assert.ok(rawForeignTitle);

	const sample = new TextEncoder().encode(
		'hello world from lz4 block test! '.repeat(12000),
	);
	const comp = lz4CompressWasm(sample);
	assert.ok(comp && comp.byteLength < sample.byteLength);
	const dec = lz4DecompressWasm(comp, sample.byteLength + 16);
	assert.deepEqual(dec, sample);
});

test('VirtualDOM: shadowRoot leak fix, dispose clears pendingRemovedFromHost, baseURI cache', () => {
	const doc = new VirtualDocument({ url: 'https://example.com/app/' });
	doc.parseHTML('<html><head></head><body></body></html>');

	const host = doc.createElement('x-card');
	const sr = host.attachShadow({ mode: 'open' });
	assert.equal(
		doc._shadowRoots.size,
		0,
		'detached host shadowRoot not tracked',
	);

	doc.body.appendChild(host);
	assert.equal(doc._shadowRoots.size, 1, 'connected host shadowRoot tracked');

	doc.body.removeChild(host);
	assert.equal(
		doc._shadowRoots.size,
		0,
		'disconnected host shadowRoot pruned from _shadowRoots',
	);

	doc.body.appendChild(host);
	assert.equal(
		doc._shadowRoots.size,
		1,
		'reconnected host shadowRoot restored to _shadowRoots',
	);
	assert.equal(sr.host, host);

	assert.equal(doc.baseURI, 'https://example.com/app/');
	const base = doc.createElement('base');
	base.setAttribute('href', 'https://cdn.example.net/assets/');
	doc.head.appendChild(base);
	assert.equal(doc.baseURI, 'https://cdn.example.net/assets/');
	base.setAttribute('href', 'https://static.example.org/v2/');
	assert.equal(doc.baseURI, 'https://static.example.org/v2/');
	doc.head.removeChild(base);
	assert.equal(doc.baseURI, 'https://example.com/app/');

	doc.dispose();
	assert.equal(doc._shadowRoots.size, 0);
	assert.equal(doc.pendingRemovedFromHost.size, 0);
});

test('VirtualDOM: hasClass zero-alloc boundary checks and querySelector fast paths', () => {
	const doc = new VirtualDocument({ url: 'https://example.com/' });
	doc.parseHTML(
		'<html><body><div id="wrap" class="foo foobar\tbaz\nqux"><span id="target" class="bar">hi</span><p class="bar">p</p><!--cmt--></div></body></html>',
	);
	const wrap = doc.getElementById('wrap');
	assert.equal(wrap.hasClass('foo'), true);
	assert.equal(wrap.hasClass('foobar'), true);
	assert.equal(wrap.hasClass('bar'), false);
	assert.equal(wrap.hasClass('baz'), true);
	assert.equal(wrap.hasClass('qux'), true);
	assert.equal(wrap.hasClass(''), false);

	assert.equal(doc.querySelector('#target')?.tagName, 'SPAN');
	assert.equal(wrap.querySelector('#target')?.tagName, 'SPAN');
	assert.equal(wrap.querySelector('#wrap'), null);
	assert.equal(doc.querySelectorAll('#target').length, 1);
	assert.equal(doc.querySelectorAll('.bar').length, 2);
	assert.equal(doc.querySelectorAll('span').length, 1);
	assert.equal(doc.querySelector('SPAN')?.id, 'target');
});

test('VirtualDOM: WASM parseHTML >= 4KB parity on SVG, template, entities, comments, rawtext', () => {
	const pad = '<div class="pad">item</div>'.repeat(220);
	const html = `<!DOCTYPE html><html><head><title>A &amp; B</title><style>.x{content:"</style>";}</style></head><body><!--hi--><svg><title><span>tip</span></title><foreignObject><title><b>raw</b></title></foreignObject></svg><template id="t"><p class="in-tpl">a &lt; b</p></template><textarea>1 &amp; 2</textarea><script>if(a<b){x="</div>";}</script><div id="after" data-v="x&amp;y">${pad}</div></body></html>`;
	assert.ok(html.length >= 4096);
	assert.equal(isVdomCoreWasmReady(), true);

	const doc = parseHTMLDocument(html, 'https://example.com/');
	assert.equal(doc.title, 'A & B');
	const svgTitle = doc.querySelector('svg title');
	assert.ok(svgTitle);
	assert.equal(svgTitle.namespaceURI, 'http://www.w3.org/2000/svg');
	assert.equal(svgTitle.querySelector('span')?.textContent, 'tip');

	const foTitle = doc.querySelector('foreignobject title');
	assert.ok(foTitle);
	assert.equal(foTitle.textContent, '<b>raw</b>');

	const tpl = doc.getElementById('t');
	assert.ok(tpl?.content);
	assert.equal(tpl.content.querySelector('.in-tpl')?.textContent, 'a < b');

	assert.equal(doc.querySelector('textarea')?.textContent, '1 & 2');
	assert.equal(
		doc.querySelector('script')?.textContent,
		'if(a<b){x="</div>";}',
	);
	assert.equal(doc.getElementById('after')?.getAttribute('data-v'), 'x&y');
	assert.equal(doc.querySelectorAll('.pad').length, 220);

	const out = doc.serialize();
	assert.ok(out.includes('data-v="x&amp;y"'));
	assert.ok(out.includes('<!--hi-->'));

	const after = doc.getElementById('after');
	after.innerHTML = '<span>only</span>';
	assert.equal(after.childNodes.length, 1);
	assert.equal(after.textContent, 'only');
});

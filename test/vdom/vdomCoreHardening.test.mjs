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

test('WireProtocol: MUTATIONS compresses >= 256B by default, compress: false skips, TLV compresses >= 4KB', () => {
	const raw = new Uint8Array(1024);
	for (let i = 0; i < raw.length; i++) raw[i] = i & 0xff;
	const mutComp = encodeWireFrame(WIRE_OP.MUTATIONS, raw, { seq: 9 });
	assert.ok(mutComp.byteLength < WIRE_HEADER_BYTES + raw.byteLength);
	const mutCompDec = decodeWireFrame(mutComp);
	assert.notEqual(mutCompDec.flags & WIRE_FLAG_LZ4, 0);
	assert.deepEqual(Array.from(mutCompDec.payload), Array.from(raw));

	const mutFrame = encodeWireFrame(WIRE_OP.MUTATIONS, raw, {
		seq: 9,
		compress: false,
	});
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

test('VirtualAnimation: applies final keyframe on fill forwards/both, reverse, property-indexed, and commitStyles', () => {
	const doc = new VirtualDocument({ url: 'https://example.com/' });
	doc.parseHTML(
		'<html><body><div id="hero" style="opacity: 0;"></div></body></html>',
	);
	const mutations = [];
	doc.setMutationSink((m) => mutations.push(m));
	const hero = doc.getElementById('hero');

	// Array keyframes with fill: 'forwards'
	const anim1 = hero.animate([{ opacity: 0 }, { opacity: 1 }], {
		duration: 300,
		fill: 'forwards',
	});
	anim1.finish();
	assert.equal(hero.style.getPropertyValue('opacity'), '1');
	assert.ok(
		mutations.some(
			(m) =>
				m.kind === 'setStyle' &&
				m.nodeId === hero.nodeId &&
				m.name === 'opacity' &&
				m.value === '1',
		),
	);

	// Property-indexed keyframes with fill: 'both' and camelCase CSS prop
	const anim2 = hero.animate(
		{
			opacity: [0.2, 0.9],
			backgroundColor: ['rgb(0, 0, 0)', 'rgb(255, 0, 0)'],
			transform: ['translateY(20px)', 'translateY(0px)'],
		},
		{ duration: 0, fill: 'both' },
	);
	assert.equal(anim2.playState, 'finished');
	assert.equal(hero.style.getPropertyValue('opacity'), '0.9');
	assert.equal(
		hero.style.getPropertyValue('background-color'),
		'rgb(255, 0, 0)',
	);
	assert.equal(hero.style.getPropertyValue('transform'), 'translateY(0px)');

	// Direction: 'reverse' selects start keyframe
	const anim3 = hero.animate([{ opacity: 0.25 }, { opacity: 1 }], {
		duration: 100,
		fill: 'forwards',
		direction: 'reverse',
	});
	anim3.finish();
	assert.equal(hero.style.getPropertyValue('opacity'), '0.25');

	// Direction: 'alternate-reverse' with 1 iteration selects start keyframe
	const anim4 = hero.animate([{ opacity: 0.1 }, { opacity: 0.8 }], {
		duration: 100,
		fill: 'forwards',
		direction: 'alternate-reverse',
		iterations: 1,
	});
	anim4.finish();
	assert.equal(hero.style.getPropertyValue('opacity'), '0.1');

	// fill: 'none' does not apply on finish, commitStyles() applies and emits mutation
	mutations.length = 0;
	const anim5 = hero.animate([{ opacity: 0 }, { opacity: 0.75 }], {
		duration: 100,
		fill: 'none',
	});
	anim5.finish();
	assert.equal(hero.style.getPropertyValue('opacity'), '0.1');
	anim5.commitStyles();
	assert.equal(hero.style.getPropertyValue('opacity'), '0.75');
	assert.ok(
		mutations.some(
			(m) =>
				m.kind === 'setStyle' &&
				m.nodeId === hero.nodeId &&
				m.name === 'opacity' &&
				m.value === '0.75',
		),
	);
});

test('VirtualShadowRoot.adoptedStyleSheets: ObservableArray mutators and iterable setter notify', () => {
	const doc = new VirtualDocument({ url: 'https://example.com/' });
	doc.parseHTML('<html><body><x-widget></x-widget></body></html>');
	const notified = [];
	doc.setShadowAdoptedStyleSheetsHook((sr) => notified.push(sr));
	const sr = doc.querySelector('x-widget').attachShadow({ mode: 'open' });

	const s1 = { id: 1 };
	const s2 = { id: 2 };
	const s3 = { id: 3 };
	const s4 = { id: 4 };

	const ref = sr.adoptedStyleSheets;
	sr.adoptedStyleSheets.push(s1, s2);
	assert.equal(notified.length, 1);
	assert.deepEqual([...sr.adoptedStyleSheets], [s1, s2]);

	sr.adoptedStyleSheets.pop();
	assert.equal(notified.length, 2);

	sr.adoptedStyleSheets.unshift(s3);
	assert.equal(notified.length, 3);

	sr.adoptedStyleSheets.shift();
	assert.equal(notified.length, 4);

	sr.adoptedStyleSheets.splice(0, 1, s2, s4);
	assert.equal(notified.length, 5);

	sr.adoptedStyleSheets.reverse();
	assert.equal(notified.length, 6);

	sr.adoptedStyleSheets.sort((a, b) => a.id - b.id);
	assert.equal(notified.length, 7);

	sr.adoptedStyleSheets[0] = s3;
	assert.equal(notified.length, 8);
	assert.equal(sr.adoptedStyleSheets[0], s3);

	sr.adoptedStyleSheets = new Set([s1, s4]);
	assert.equal(notified.length, 9);
	assert.equal(sr.adoptedStyleSheets, ref);
	assert.deepEqual([...sr.adoptedStyleSheets], [s1, s4]);
});

test('HTML edge cases: unclosed end tag at EOF and SVG innerHTML >= 4KB title', () => {
	const toks = decodeVdomHtmlTokens(tokenizeHtmlWasm('hello</foo'));
	assert.equal(toks.length, 1);
	assert.equal(toks[0].kind, VDOM_TOK_TEXT);
	assert.equal(toks[0].text, 'hello</foo');

	const doc = new VirtualDocument({ url: 'https://example.com/' });
	doc.parseHTML('<html><body><svg id="s"></svg></body></html>');
	const svg = doc.getElementById('s');
	const pad = '<g></g>'.repeat(700);
	svg.innerHTML = `<title><span>svg-tip</span></title>${pad}`;
	const title = svg.querySelector('title');
	assert.ok(title);
	assert.equal(title.querySelector('span')?.textContent, 'svg-tip');
});

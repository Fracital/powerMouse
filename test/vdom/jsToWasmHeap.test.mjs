import assert from 'node:assert/strict';
import test from 'node:test';
import {
	compileJsToWasm,
	createVirtualDomWasmHost,
	decodePageBundleStream,
	decodeWasmHeapPayload,
	deriveResponseKey,
	encodePageBundleFrame,
	encodeWasmHeapPayload,
	ENTRY_WASM_HEAP,
	fnv1a64UrlHash,
	parseHTMLDocument,
	PB_ENTRY_TYPE,
	restoreWasmRuntime,
	runWasmRuntime,
	snapshotWasmRuntime,
	VirtualEvent,
} from '../../dist/vdom.mjs';

test('JS-to-WASM AOT compile, server boot, PBv1 ENTRY_WASM_HEAP XOR wire roundtrip, and client instant restore', async () => {
	const html =
		'<!doctype html><html><body><div id="count">init</div><button id="btn">Go</button></body></html>';
	const bootJs = `
		let clicks = 41;
		const state = { items: ["a", "b"], total: 10 };
		const el = document.getElementById("count");
		const btn = document.getElementById("btn");
		btn.addEventListener("click", () => {
			clicks++;
			state.total += clicks;
			state.items.push("item-" + clicks);
			el.textContent = "clicks=" + clicks + ",total=" + state.total;
		});
	`;

	// 1. Compile JS directly to valid WebAssembly binary
	const compiled = compileJsToWasm(bootJs, { scriptUrl: 'boot.js' });
	assert.equal(compiled.wasmBinary[0], 0x00);
	assert.equal(compiled.wasmBinary[1], 0x61);
	assert.equal(compiled.wasmBinary[2], 0x73);
	assert.equal(compiled.wasmBinary[3], 0x6d);
	assert.equal(compiled.wasmBinary[4], 0x01);
	assert.equal(WebAssembly.validate(compiled.wasmBinary), true);

	// 2. Run __stomp_main() on server VirtualDOM
	const serverDoc = parseHTMLDocument(html, { url: 'https://example.com/' });
	const serverRuntime = runWasmRuntime(compiled, serverDoc);
	assert.equal(serverRuntime.listeners.length, 1);
	assert.equal(serverDoc.getElementById('count').textContent, 'init');

	// 3. Snapshot linear memory (single flat memcpy)
	const snapshot = snapshotWasmRuntime(serverRuntime);
	assert.ok(snapshot.heapTop > 1024);
	assert.equal(snapshot.heapBytes.byteLength, snapshot.heapTop);
	assert.equal(snapshot.listeners.length, 1);

	// 4. Encode over PBv1 16-byte XOR wire format as ENTRY_WASM_HEAP (11)
	assert.equal(ENTRY_WASM_HEAP, 11);
	assert.equal(PB_ENTRY_TYPE.WASM_HEAP, 11);
	const reqKey = new Uint8Array(16);
	for (let i = 0; i < 16; i++) reqKey[i] = (i * 17 + 3) & 0xff;
	const respKey = deriveResponseKey(reqKey);

	const payload = encodeWasmHeapPayload(snapshot);
	const frame = encodePageBundleFrame(
		{
			entryType: ENTRY_WASM_HEAP,
			status: 200,
			urlHash: fnv1a64UrlHash('https://example.com/boot.js'),
			finalUrl: 'https://example.com/boot.js',
			contentType: 'application/octet-stream',
			payload,
		},
		respKey,
	);

	const decodedStream = await decodePageBundleStream(frame, respKey);
	assert.ok(decodedStream.wasmHeapEntry);
	assert.equal(decodedStream.wasmHeapEntry.entryType, ENTRY_WASM_HEAP);

	const wireSnapshot = decodeWasmHeapPayload(
		decodedStream.wasmHeapEntry.payload,
	);
	assert.equal(wireSnapshot.heapTop, snapshot.heapTop);
	assert.deepEqual(wireSnapshot.heapBytes, snapshot.heapBytes);
	assert.deepEqual(wireSnapshot.listeners, snapshot.listeners);

	// 5. Restore into a brand-new client VirtualDOM + WebAssembly.Instance WITHOUT calling __stomp_main()
	const clientDoc = parseHTMLDocument(html, { url: 'https://example.com/' });
	const clientRuntime = restoreWasmRuntime(wireSnapshot, clientDoc);
	assert.equal(clientRuntime.getHeapTop(), snapshot.heapTop);
	assert.equal(clientDoc.getElementById('count').textContent, 'init');

	// 6. Dispatch clicks on client #btn and verify restored mutable closure + heap object state
	const clientBtn = clientDoc.getElementById('btn');
	clientBtn.dispatchEvent(new VirtualEvent('click', { bubbles: true }));
	assert.equal(
		clientDoc.getElementById('count').textContent,
		'clicks=42,total=52',
	);

	clientBtn.dispatchEvent(new VirtualEvent('click', { bubbles: true }));
	assert.equal(
		clientDoc.getElementById('count').textContent,
		'clicks=43,total=95',
	);

	// Server DOM must remain completely isolated and untouched
	assert.equal(serverDoc.getElementById('count').textContent, 'init');
});

test('JS-to-WASM language subset: loops, conditionals, closures, objects, arrays, and console.log', () => {
	const html = '<!doctype html><html><body><div id="out"></div></body></html>';
	const source = `
		function makeAdder(base) {
			let acc = base;
			return function(delta) {
				acc += delta;
				return acc;
			};
		}
		const add = makeAdder(10);
		const arr = [1, 2, 3];
		arr.push(4);
		let sum = 0;
		for (let i = 0; i < arr.length; i++) {
			if (arr[i] === 2) continue;
			sum += arr[i];
		}
		let w = 0;
		while (w < 5) {
			w++;
			if (w === 3) break;
		}
		const obj = { k: "ok" };
		obj["n"] = add(5) + add(2);
		const flag = (sum === 8 && w === 3) ? "yes" : "no";
		const out = document.getElementById("out");
		out.textContent = flag + ":" + obj.k + ":" + obj.n + ":" + (17 % 5);
		console.log("done", flag, obj.n);
	`;

	const compiled = compileJsToWasm(source, { scriptUrl: 'subset.js' });
	const doc = parseHTMLDocument(html);
	const rt = runWasmRuntime(compiled, doc);

	// add(5) -> 15, add(2) -> 17, 15 + 17 = 32; 17 % 5 = 2
	assert.equal(doc.getElementById('out').textContent, 'yes:ok:32:2');
	assert.deepEqual(rt.logs, ['done yes 32']);
});

test('1:1 JS debugging parity: exact V8-style JS stack trace from nested WASM function calls', () => {
	const source = [
		'function inner(x) {', // line 1
		'  if (x > 0) {', // line 2
		'    throw new Error("boom:" + x);', // line 3
		'  }', // line 4
		'}', // line 5
		'function outer(v) {', // line 6
		'  return inner(v + 1);', // line 7
		'}', // line 8
		'outer(41);', // line 9
	].join('\n');

	const compiled = compileJsToWasm(source, { scriptUrl: 'app.js' });
	const doc = parseHTMLDocument('<!doctype html><html><body></body></html>');

	let caught = null;
	try {
		runWasmRuntime(compiled, doc);
	} catch (err) {
		caught = err;
	}

	assert.ok(caught instanceof Error);
	assert.equal(caught.message, 'boom:42');
	assert.ok(
		caught.stack.includes('Error: boom:42'),
		`Expected error header in stack:\n${caught.stack}`,
	);
	assert.ok(
		caught.stack.includes('at inner (app.js:3:5)'),
		`Expected inner frame at app.js:3:5 in stack:\n${caught.stack}`,
	);
	assert.ok(
		caught.stack.includes('at outer (app.js:7:10)'),
		`Expected outer frame at app.js:7:10 in stack:\n${caught.stack}`,
	);
	assert.ok(
		caught.stack.includes('at app.js:9:1'),
		`Expected top-level frame at app.js:9:1 in stack:\n${caught.stack}`,
	);
});

test('1:1 Function.prototype.toString() parity before and after WASM heap snapshot/restore', () => {
	const html =
		'<!doctype html><html><body><button id="go">Go</button><span id="res"></span></body></html>';
	const handlerSrc = '(n) => { count += 1; res.textContent = "n=" + count; }';
	const source = `
		let count = 5;
		const res = document.getElementById("res");
		const go = document.getElementById("go");
		go.addEventListener("click", ${handlerSrc});
	`;

	const compiled = compileJsToWasm(source, { scriptUrl: 'parity.js' });
	const serverDoc = parseHTMLDocument(html);
	const serverRt = runWasmRuntime(compiled, serverDoc);

	const ptr = serverRt.listeners[0].closurePtr;
	const serverHandle = serverRt.getWasmClosureHandle(ptr);
	assert.equal(serverHandle.toString(), handlerSrc);

	// Round-trip through binary wire payload and restore on client
	const snap = snapshotWasmRuntime(serverRt);
	const wireDecoded = decodeWasmHeapPayload(encodeWasmHeapPayload(snap));
	const clientDoc = parseHTMLDocument(html);
	const clientRt = restoreWasmRuntime(wireDecoded, clientDoc);

	const clientHandle = clientRt.getWasmClosureHandle(ptr);
	assert.equal(clientHandle.toString(), handlerSrc);

	// Calling the handle directly mutates restored WASM heap + client DOM
	clientHandle();
	assert.equal(clientDoc.getElementById('res').textContent, 'n=6');
});

test('Hyper-optimized direct VDOM (createElement/appendChild/setAttribute) + bridged JS globals survive snapshot/restore', () => {
	const html =
		'<!doctype html><html><body><ul id="list"></ul><button id="add">Add</button></body></html>';
	const source = `
		let seq = 1;
		const list = document.getElementById("list");
		const add = document.getElementById("add");
		add.addEventListener("click", () => {
			const prefix = window.appPrefix;
			const label = formatLabel(prefix, seq);
			const li = document.createElement("li");
			li.setAttribute("data-seq", seq);
			li.textContent = label;
			list.appendChild(li);
			window.lastAdded = label;
			seq++;
		});
	`;

	const compiled = compileJsToWasm(source, { scriptUrl: 'vdom-bridge.js' });

	// Server boot
	const serverDoc = parseHTMLDocument(html);
	const serverHost = createVirtualDomWasmHost(serverDoc, {
		globals: {
			appPrefix: 'srv',
			formatLabel: (p, n) => `${p}#${n}`,
		},
	});
	const serverRt = runWasmRuntime(compiled, serverHost);
	const snap = snapshotWasmRuntime(serverRt);

	// Client restore with client-side globals
	const clientDoc = parseHTMLDocument(html);
	const clientHost = createVirtualDomWasmHost(clientDoc, {
		globals: {
			appPrefix: 'item',
			formatLabel: (p, n) => `${p}-${n * 10}`,
		},
	});
	restoreWasmRuntime(snap, clientHost);

	const addBtn = clientDoc.getElementById('add');
	addBtn.dispatchEvent(new VirtualEvent('click', { bubbles: true }));
	addBtn.dispatchEvent(new VirtualEvent('click', { bubbles: true }));

	const list = clientDoc.getElementById('list');
	assert.equal(list.children.length, 2);
	assert.equal(list.children[0].tagName, 'LI');
	assert.equal(list.children[0].getAttribute('data-seq'), '1');
	assert.equal(list.children[0].textContent, 'item-10');
	assert.equal(list.children[1].getAttribute('data-seq'), '2');
	assert.equal(list.children[1].textContent, 'item-20');
	assert.equal(clientHost.globals.lastAdded, 'item-20');
});

test('Microsecond benchmark: WASM linear-memory snapshot & instant restore', () => {
	const html =
		'<!doctype html><html><body><div id="count">0</div><button id="btn">Click</button></body></html>';
	const bootJs = `
		let clicks = 41;
		const state = { items: ["a", "b", "c"], total: 10 };
		const el = document.getElementById("count");
		const btn = document.getElementById("btn");
		btn.addEventListener("click", () => {
			clicks++;
			state.total += clicks;
			el.textContent = "clicks=" + clicks + ",total=" + state.total;
		});
	`;

	const compiled = compileJsToWasm(bootJs, { scriptUrl: 'bench.js' });
	const serverDoc = parseHTMLDocument(html);
	const serverRt = runWasmRuntime(compiled, serverDoc);

	// Warmup
	const warmSnap = snapshotWasmRuntime(serverRt);
	restoreWasmRuntime(warmSnap, parseHTMLDocument(html));

	const iterations = 200;
	const snapT0 = performance.now();
	let lastSnap = warmSnap;
	for (let i = 0; i < iterations; i++) {
		lastSnap = snapshotWasmRuntime(serverRt);
	}
	const snapTotalMs = performance.now() - snapT0;
	const snapAvgUs = (snapTotalMs * 1000) / iterations;

	const clientDocs = Array.from({ length: iterations }, () =>
		parseHTMLDocument(html),
	);
	const restoreT0 = performance.now();
	let lastClientRt = null;
	for (let i = 0; i < iterations; i++) {
		lastClientRt = restoreWasmRuntime(lastSnap, clientDocs[i]);
	}
	const restoreTotalMs = performance.now() - restoreT0;
	const restoreAvgUs = (restoreTotalMs * 1000) / iterations;

	// Verify restored instance works immediately
	clientDocs[iterations - 1]
		.getElementById('btn')
		.dispatchEvent(new VirtualEvent('click', { bubbles: true }));
	assert.equal(
		clientDocs[iterations - 1].getElementById('count').textContent,
		'clicks=42,total=52',
	);
	assert.ok(lastClientRt);

	console.log(
		`[JsToWasm bench] compile=${compiled.compileMs.toFixed(2)}ms wasm=${compiled.wasmBinary.byteLength}B heap=${lastSnap.heapTop}B snapshot_avg=${snapAvgUs.toFixed(1)}us (${(snapAvgUs / 1000).toFixed(4)}ms) restore_avg=${restoreAvgUs.toFixed(1)}us (${(restoreAvgUs / 1000).toFixed(4)}ms)`,
	);

	// Snapshot should be sub-millisecond (typically ~2-20us) and restore well under 5ms
	assert.ok(
		snapAvgUs < 1000,
		`Expected snapshot avg < 1000us, got ${snapAvgUs.toFixed(1)}us`,
	);
	assert.ok(
		restoreAvgUs < 5000,
		`Expected restore avg < 5000us, got ${restoreAvgUs.toFixed(1)}us`,
	);
});

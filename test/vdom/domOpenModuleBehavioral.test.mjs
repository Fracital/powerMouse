import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadOpenModule() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { default as OpenModule } from './src/inject/dom/modules/Open.ts';
				export { opens } from './src/inject/dom/deferred';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		write: false,
		platform: 'node',
		plugins: [
			{
				name: 'open-stubs',
				setup(build) {
					const stubs = [
						[/inject\/Module$/, 'Module'],
						[/Client$/, 'Client'],
						[/deferred$/, 'deferred'],
						[/heldClicks$/, 'heldClicks'],
						[/links$/, 'links'],
					];
					for (const [filter, path] of stubs) {
						build.onResolve({ filter }, () => ({ path, namespace: 'stub' }));
					}
					build.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => {
						const defs = {
							Module: `export default class Module { constructor(client) { this.client = client; } }`,
							Client: `
								export default class DocumentClient {}
								export function addDocumentOpenListener() {}
							`,
							deferred: `
								export const opens = [];
								export function deferred(name) {
									if (name === 'linkOpens') {
										return (_client, _clicks, event, link, target, sandboxed) => {
											opens.push({ event, link, target, sandboxed });
										};
									}
									throw new Error('unexpected deferred: ' + name);
								}
							`,
							heldClicks: `export function heldClicks() { return { held: () => false, hold: () => {} }; }`,
							links: `
								export const SAME_FRAME = ['', '_self'];
								export function baseTarget(doc) { return doc._baseTarget ?? ''; }
								export function clickedLink(_g, ev) { return ev._link; }
							`,
						};
						return { loader: 'js', contents: defs[args.path] ?? '' };
					});
				},
			},
		],
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

test('OpenModule routes jsStarts, delegates new-tab clicks to linkOpens, and swallows codeRefusal errors', async () => {
	const { OpenModule, opens } = await loadOpenModule();
	opens.length = 0;

	const listeners = new Map();
	const jsStartsCalls = [];
	const codeRefusal = new Error('refused');
	const client = {
		config: { openTab: true },
		sandboxFlags: null,
		codeRefusal,
		global: {
			document: { _baseTarget: '' },
			addEventListener(type, fn, capture) {
				if (capture) listeners.set(type, fn);
			},
		},
		jsStarts: (...args) => jsStartsCalls.push(args),
		hasFrameNamed: (n) => n === 'sub',
		namedWindow: () => null,
	};

	new OpenModule(client).apply();
	const onClick = listeners.get('click');
	const onAux = listeners.get('auxclick');
	const onError = listeners.get('error');

	const link = (attrs) => ({ getAttribute: (n) => attrs[n] ?? null });

	// target=_blank click invokes jsStarts then linkOpens
	const l1 = link({ target: '_blank', href: 'https://b.example/' });
	onClick({ type: 'click', button: 0, defaultPrevented: false, _link: l1 });
	assert.equal(jsStartsCalls.length, 1);
	assert.equal(jsStartsCalls[0][0], '_blank');
	assert.equal(opens.length, 1);
	assert.equal(opens[0].target, '_blank');

	// Same-frame and named frame clicks skip linkOpens
	onClick({
		type: 'click',
		button: 0,
		defaultPrevented: false,
		_link: link({ target: '_self', href: 'https://a.example/x' }),
	});
	onClick({
		type: 'click',
		button: 0,
		defaultPrevented: false,
		_link: link({ target: 'sub', href: 'https://a.example/y' }),
	});
	assert.equal(opens.length, 1);

	// Middle click (auxclick button=1) opens even for _self target
	const l4 = link({ target: '_self', href: 'https://c.example/' });
	onAux({ type: 'auxclick', button: 1, defaultPrevented: false, _link: l4 });
	assert.equal(opens.length, 2);

	// Cancelled click still calls jsStarts but does not open
	const l5 = link({ target: '_blank', href: 'javascript:1' });
	onClick({ type: 'click', button: 0, defaultPrevented: true, _link: l5 });
	assert.equal(jsStartsCalls.length, 4);
	assert.equal(opens.length, 2);

	// Error listener suppresses only client.codeRefusal
	let stopped = 0;
	let prevented = 0;
	onError({
		error: codeRefusal,
		stopImmediatePropagation: () => stopped++,
		preventDefault: () => prevented++,
	});
	assert.equal(stopped, 1);
	assert.equal(prevented, 1);

	onError({
		error: new Error('other'),
		stopImmediatePropagation: () => stopped++,
		preventDefault: () => prevented++,
	});
	assert.equal(stopped, 1);
	assert.equal(prevented, 1);
});

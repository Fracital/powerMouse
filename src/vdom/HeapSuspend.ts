/**
 * AST Scope-Lifting, 2-Pass Cyclic Heap Graph Suspension, and Client Heap
 * Resurrection (`src/vdom/HeapSuspend.ts`).
 *
 * Enables real Edge SSR + Resumable Hydration:
 * 1. `liftScopesForSuspend(source, scriptId)` rewrites guest scripts using an
 *    Acorn ES AST so lexical variables live in explicit heap `ScopeFrame`
 *    objects (`{ __stomp_scope__: 1, $parent: parentScope, ...vars }`) and closures
 *    register into a deterministic function table (`__stomp_fn_table__`)
 *    tagged with `[SYM_CLOSURE] = { fnId, scope, boundThis }`.
 * 2. `suspendHeap(options)` performs a 2-pass object-ID graph walk over user
 *    globals, ScopeFrames, closures (including `BytecodeEngine` upvalue
 *    closures), DOM node references (`{ $tag: 'dom', id }`), DOM event listener
 *    tables, pending timers, cyclic Objects/Arrays, Map, Set, Date, RegExp,
 *    URL, TypedArray/ArrayBuffer, and Error.
 * 3. `resumeHeap(options)` performs a 2-pass resurrection into a fresh client
 *    realm without re-running boot scripts, restoring exact closure state,
 *    DOM node references, event listeners, and pending timers.
 */

import { parse as parseAst, type Node as AcornNode } from 'acorn';
import {
	VirtualDocument,
	VirtualElement,
	VirtualNode,
	type VirtualEventListener,
} from './VirtualDOM';

export const SYM_CLOSURE = Symbol.for('stomp.closure');
export const STOMP_FN_TABLE_KEY = '__stomp_fn_table__';
export const STOMP_FN_SOURCES_KEY = '__stomp_fn_sources__';
export const STOMP_MAKE_CLOSURE_KEY = '__stomp_make_closure__';
export const STOMP_REGISTER_FN_KEY = '__stomp_register_fn__';
export const STOMP_CLOSURE_META_KEY = '__stomp_closure__';
export const STOMP_SCOPE_TAG_KEY = '__stomp_scope__';
export const SSR_NODE_ID_ATTR = 'data-stomp-ssr-node';

export interface ClosureMeta {
	fnId: string;
	scope: Record<string, unknown> | null;
	boundThis?: unknown;
	name?: string;
}

export interface LiftScopesResult {
	code: string;
	lifted: boolean;
	fnIds: string[];
	reason?: string;
}

export type HeapValue =
	| null
	| boolean
	| number
	| string
	| { $tag: 'undef' }
	| { $tag: 'num'; v: 'NaN' | 'Infinity' | '-Infinity' | '-0' }
	| { $tag: 'bigint'; v: string }
	| { $tag: 'sym'; key?: string }
	| { $tag: 'dom'; id: number }
	| { $tag: 'doc' }
	| { $tag: 'win' }
	| { $tag: 'ref'; id: number };

export type HeapObjectRecord =
	| { k: 'obj'; props: Array<[string, HeapValue]>; isScope?: boolean }
	| { k: 'arr'; items: HeapValue[] }
	| { k: 'map'; entries: Array<[HeapValue, HeapValue]> }
	| { k: 'set'; values: HeapValue[] }
	| { k: 'date'; ms: number }
	| { k: 'regexp'; source: string; flags: string }
	| { k: 'url'; href: string }
	| { k: 'err'; name: string; message: string; stack?: string }
	| { k: 'buf'; b64: string }
	| { k: 'ta'; ctor: string; b64: string }
	| {
			k: 'closure';
			fnId: string;
			scope: HeapValue;
			boundThis?: HeapValue;
			name?: string;
	  }
	| {
			k: 'bc_closure';
			protoId: string;
			upvalues: HeapValue[];
	  };

export interface SerializedDomListener {
	/** Positive VirtualNode.nodeId, `0` for `document`, `-1` for `window`. */
	nodeId: number;
	type: string;
	listener: HeapValue;
	capture: boolean;
	once: boolean;
	passive: boolean;
}

export interface SerializedHeapTimer {
	kind: 'timeout' | 'interval';
	delayMs: number;
	remainingMs: number;
	callback: HeapValue;
	args: HeapValue[];
}

export interface SerializedHeapSnapshot {
	version: 1;
	objects: HeapObjectRecord[];
	globals: Record<string, HeapValue>;
	fnSources: Record<string, string>;
	domListeners: SerializedDomListener[];
	timers: SerializedHeapTimer[];
}

export interface TrackedTimerRecord {
	id: unknown;
	kind: 'timeout' | 'interval';
	delayMs: number;
	scheduledAt: number;
	callback: unknown;
	args: unknown[];
}

export interface SuspendHeapOptions {
	globalObject: Record<string, unknown>;
	document: VirtualDocument;
	baselineGlobalKeys: ReadonlySet<string>;
	pendingTimers?: readonly TrackedTimerRecord[];
	now?: number;
	maxObjects?: number;
}

export interface ResumeHeapOptions {
	globalObject: Record<string, unknown>;
	document: VirtualDocument;
	evalInRealm: (code: string, filename?: string) => unknown;
	heap: SerializedHeapSnapshot;
	scheduleTimer?: (
		kind: 'timeout' | 'interval',
		delayMs: number,
		callback: (...args: unknown[]) => void,
		args: unknown[],
	) => void;
}

export interface ResumeHeapResult {
	resurrectedObjects: number;
	resurrectedGlobals: number;
	resurrectedListeners: number;
	resurrectedTimers: number;
	registeredFunctions: number;
}

const INTERNAL_GLOBAL_KEYS = new Set([
	STOMP_FN_TABLE_KEY,
	STOMP_FN_SOURCES_KEY,
	STOMP_MAKE_CLOSURE_KEY,
	STOMP_REGISTER_FN_KEY,
	STOMP_CLOSURE_META_KEY,
	STOMP_SCOPE_TAG_KEY,
	'__stomp_env__',
	'__stomp_exports__',
]);

const TYPED_ARRAY_CTORS = [
	'Int8Array',
	'Uint8Array',
	'Uint8ClampedArray',
	'Int16Array',
	'Uint16Array',
	'Int32Array',
	'Uint32Array',
	'Float32Array',
	'Float64Array',
	'BigInt64Array',
	'BigUint64Array',
] as const;

function bytesToBase64(bytes: Uint8Array): string {
	let binary = '';
	for (let i = 0; i < bytes.byteLength; i++) {
		binary += String.fromCharCode(bytes[i]);
	}
	return globalThis.btoa(binary);
}

function base64ToBytes(b64: string): Uint8Array {
	const binary = globalThis.atob(b64);
	const out = new Uint8Array(binary.length);
	for (let i = 0; i < binary.length; i++) {
		out[i] = binary.charCodeAt(i);
	}
	return out;
}

/**
 * Install the deterministic function table and closure factory helpers into a
 * guest realm's `globalThis`. Safe to call multiple times (idempotent).
 */
export function installHeapSuspendRuntime(
	globalObj: Record<string, unknown>,
	evalInRealm?: (code: string, filename?: string) => unknown,
): void {
	if (typeof globalObj[STOMP_MAKE_CLOSURE_KEY] === 'function') {
		return;
	}
	if (evalInRealm) {
		evalInRealm(
			`(function(g) {
				const SYM = Symbol.for('stomp.closure');
				if (!g.${STOMP_FN_TABLE_KEY}) g.${STOMP_FN_TABLE_KEY} = Object.create(null);
				if (!g.${STOMP_FN_SOURCES_KEY}) g.${STOMP_FN_SOURCES_KEY} = Object.create(null);
				g.${STOMP_REGISTER_FN_KEY} = function(fnId, factory, src) {
					g.${STOMP_FN_TABLE_KEY}[fnId] = factory;
					if (typeof src === 'string') g.${STOMP_FN_SOURCES_KEY}[fnId] = src;
					return factory;
				};
				g.${STOMP_MAKE_CLOSURE_KEY} = function(fnId, scope, boundThis, name) {
					const fn = function(...args) {
						const factory = g.${STOMP_FN_TABLE_KEY}[fnId];
						if (typeof factory !== 'function') {
							throw new TypeError('Missing resurrected function ' + fnId);
						}
						const self = boundThis !== undefined ? boundThis : this;
						return factory.call(self, scope, ...args);
					};
					const meta = { fnId, scope, boundThis, name: name || '' };
					try {
						Object.defineProperty(fn, SYM, { value: meta, configurable: true });
						Object.defineProperty(fn, '${STOMP_CLOSURE_META_KEY}', {
							value: meta,
							configurable: true,
							enumerable: false,
						});
						if (name) {
							Object.defineProperty(fn, 'name', { value: name, configurable: true });
						}
					} catch {}
					return fn;
				};
			})(globalThis);`,
			'stomp-heap-suspend-runtime.js',
		);
		return;
	}

	const fnTable: Record<
		string,
		(
			this: unknown,
			scope: Record<string, unknown> | null,
			...args: unknown[]
		) => unknown
	> = Object.create(null);
	const fnSources: Record<string, string> = Object.create(null);

	globalObj[STOMP_FN_TABLE_KEY] = fnTable;
	globalObj[STOMP_FN_SOURCES_KEY] = fnSources;
	globalObj[STOMP_REGISTER_FN_KEY] = (
		fnId: string,
		factory: (
			this: unknown,
			scope: Record<string, unknown> | null,
			...args: unknown[]
		) => unknown,
		src?: string,
	) => {
		fnTable[fnId] = factory;
		if (typeof src === 'string') {
			fnSources[fnId] = src;
		}
		return factory;
	};
	globalObj[STOMP_MAKE_CLOSURE_KEY] = (
		fnId: string,
		scope: Record<string, unknown> | null,
		boundThis?: unknown,
		name?: string,
	) => {
		const fn = function (this: unknown, ...args: unknown[]): unknown {
			const factory = fnTable[fnId];
			if (typeof factory !== 'function') {
				throw new TypeError(`Missing resurrected function ${fnId}`);
			}
			const self = boundThis !== undefined ? boundThis : this;
			return factory.call(self, scope, ...args);
		};
		const meta: ClosureMeta = { fnId, scope, boundThis, name: name || '' };
		Object.defineProperty(fn, SYM_CLOSURE, { value: meta, configurable: true });
		Object.defineProperty(fn, STOMP_CLOSURE_META_KEY, {
			value: meta,
			configurable: true,
			enumerable: false,
		});
		if (name) {
			try {
				Object.defineProperty(fn, 'name', { value: name, configurable: true });
			} catch {
				// Ignore non-configurable name.
			}
		}
		return fn;
	};
}

// ---------------------------------------------------------------------------
// AST Scope-Lifting Transform (`liftScopesForSuspend`)
// ---------------------------------------------------------------------------

interface AnyNode extends AcornNode {
	type: string;
	[key: string]: unknown;
}

interface ScopeInfo {
	id: number;
	varName: string;
	parent: ScopeInfo | null;
	bindings: Set<string>;
	functionDecls: Map<string, AnyNode>;
	hasNestedFunction: boolean;
	isFunctionScope: boolean;
	isProgram: boolean;
	lifted: boolean;
}

interface Patch {
	start: number;
	end: number;
	text: string;
}

function collectPatternNames(
	pattern: AnyNode | null | undefined,
	out: Set<string>,
): void {
	if (!pattern) return;
	switch (pattern.type) {
		case 'Identifier':
			out.add(String(pattern.name));
			break;
		case 'AssignmentPattern':
			collectPatternNames(pattern.left as AnyNode, out);
			break;
		case 'RestElement':
			collectPatternNames(pattern.argument as AnyNode, out);
			break;
		case 'ArrayPattern':
			for (const el of (pattern.elements as Array<AnyNode | null>) ?? []) {
				if (el) collectPatternNames(el, out);
			}
			break;
		case 'ObjectPattern':
			for (const prop of (pattern.properties as AnyNode[]) ?? []) {
				if (prop.type === 'RestElement') {
					collectPatternNames(prop.argument as AnyNode, out);
				} else {
					collectPatternNames(prop.value as AnyNode, out);
				}
			}
			break;
	}
}

function walkAstChildren(
	node: AnyNode,
	visit: (child: AnyNode, key: string) => void,
): void {
	for (const key of Object.keys(node)) {
		if (key === 'type' || key === 'start' || key === 'end' || key === 'loc') {
			continue;
		}
		const val = node[key];
		if (!val) continue;
		if (Array.isArray(val)) {
			for (const item of val) {
				if (
					item &&
					typeof item === 'object' &&
					typeof (item as AnyNode).type === 'string'
				) {
					visit(item as AnyNode, key);
				}
			}
		} else if (
			typeof val === 'object' &&
			typeof (val as AnyNode).type === 'string'
		) {
			visit(val as AnyNode, key);
		}
	}
}

function applyPatches(
	source: string,
	baseStart: number,
	baseEnd: number,
	patches: Patch[],
): string {
	const sorted = patches
		.filter((p) => p.start >= baseStart && p.end <= baseEnd)
		.sort((a, b) => b.start - a.start || b.end - a.end);
	let out = source.slice(baseStart, baseEnd);
	let lastStart = baseEnd + 1;
	for (const p of sorted) {
		// Skip overlapping inner patches already subsumed by an outer replacement.
		if (p.end > lastStart) continue;
		const relStart = p.start - baseStart;
		const relEnd = p.end - baseStart;
		out = out.slice(0, relStart) + p.text + out.slice(relEnd);
		lastStart = p.start;
	}
	return out;
}

/**
 * AST-driven scope-lifting transform for guest scripts.
 *
 * Lifts lexical variables in scopes that contain nested functions into explicit
 * heap ScopeFrame objects (`{ __stomp_scope__: 1, $parent: parentScope, ... }`) and
 * lowers every function/arrow expression into a deterministic registered
 * factory (`__stomp_register_fn__`) + closure wrapper (`__stomp_make_closure__`).
 */
export function liftScopesForSuspend(
	source: string,
	scriptId: string,
): LiftScopesResult {
	if (!source || !source.trim()) {
		return { code: source, lifted: false, fnIds: [] };
	}

	let ast: AnyNode;
	try {
		ast = parseAst(source, {
			ecmaVersion: 'latest',
			sourceType: 'script',
			allowReturnOutsideFunction: true,
		}) as unknown as AnyNode;
	} catch (err) {
		return {
			code: source,
			lifted: false,
			fnIds: [],
			reason: err instanceof Error ? err.message : String(err),
		};
	}

	// Pass 1: Build scope tree for Program and all Function nodes.
	let nextScopeId = 0;
	const nodeScopes = new WeakMap<AnyNode, ScopeInfo>();

	const makeScope = (
		parent: ScopeInfo | null,
		isFunctionScope: boolean,
		isProgram: boolean,
	): ScopeInfo => {
		const id = nextScopeId++;
		return {
			id,
			varName: `$s${id}`,
			parent,
			bindings: new Set<string>(),
			functionDecls: new Map<string, AnyNode>(),
			hasNestedFunction: false,
			isFunctionScope,
			isProgram,
			lifted: false,
		};
	};

	const rootScope = makeScope(null, false, true);
	nodeScopes.set(ast, rootScope);

	const markAncestorsHaveNestedFn = (scope: ScopeInfo | null): void => {
		let cur = scope;
		while (cur) {
			cur.hasNestedFunction = true;
			cur = cur.parent;
		}
	};

	const analyzeNode = (node: AnyNode, currentScope: ScopeInfo): void => {
		switch (node.type) {
			case 'VariableDeclaration': {
				const kind = String(node.kind);
				const targetScope =
					kind === 'var' ? findVarScope(currentScope) : currentScope;
				for (const decl of (node.declarations as AnyNode[]) ?? []) {
					collectPatternNames(decl.id as AnyNode, targetScope.bindings);
					if (decl.init) {
						analyzeNode(decl.init as AnyNode, currentScope);
					}
				}
				return;
			}
			case 'FunctionDeclaration': {
				const fnIdNode = node.id as AnyNode | null;
				if (fnIdNode?.name) {
					const name = String(fnIdNode.name);
					currentScope.bindings.add(name);
					currentScope.functionDecls.set(name, node);
				}
				markAncestorsHaveNestedFn(currentScope);
				const fnScope = makeScope(currentScope, true, false);
				nodeScopes.set(node, fnScope);
				for (const param of (node.params as AnyNode[]) ?? []) {
					collectPatternNames(param, fnScope.bindings);
					analyzeNode(param, fnScope);
				}
				if (node.body) {
					analyzeNode(node.body as AnyNode, fnScope);
				}
				return;
			}
			case 'FunctionExpression':
			case 'ArrowFunctionExpression': {
				markAncestorsHaveNestedFn(currentScope);
				const fnScope = makeScope(currentScope, true, false);
				nodeScopes.set(node, fnScope);
				if (node.type === 'FunctionExpression' && node.id) {
					fnScope.bindings.add(String((node.id as AnyNode).name));
				}
				for (const param of (node.params as AnyNode[]) ?? []) {
					collectPatternNames(param, fnScope.bindings);
					analyzeNode(param, fnScope);
				}
				if (node.body) {
					analyzeNode(node.body as AnyNode, fnScope);
				}
				return;
			}
			case 'ClassDeclaration': {
				const idNode = node.id as AnyNode | null;
				if (idNode?.name) {
					currentScope.bindings.add(String(idNode.name));
				}
				walkAstChildren(node, (c) => analyzeNode(c, currentScope));
				return;
			}
			default:
				walkAstChildren(node, (c) => analyzeNode(c, currentScope));
		}
	};

	const findVarScope = (scope: ScopeInfo): ScopeInfo => {
		let cur: ScopeInfo | null = scope;
		while (cur && !cur.isFunctionScope && !cur.isProgram) {
			cur = cur.parent;
		}
		return cur ?? rootScope;
	};

	for (const stmt of (ast.body as AnyNode[]) ?? []) {
		analyzeNode(stmt, rootScope);
	}

	if (!rootScope.hasNestedFunction) {
		return { code: source, lifted: false, fnIds: [] };
	}

	// Mark scopes that contain nested functions (and have bindings) as lifted.
	const allScopes: ScopeInfo[] = [];
	const collectScopes = (node: AnyNode): void => {
		const sc = nodeScopes.get(node);
		if (sc) {
			if (sc.hasNestedFunction && (sc.bindings.size > 0 || sc.isProgram)) {
				sc.lifted = true;
			}
			allScopes.push(sc);
		}
		walkAstChildren(node, (c) => collectScopes(c));
	};
	collectScopes(ast);

	// Resolve an identifier name to a lifted scope access expression relative to `fromLiftedScope`.
	const resolveLiftedRef = (
		name: string,
		lexicalScope: ScopeInfo,
		activeScopeParam: ScopeInfo | null,
	): string | null => {
		// Walk lexical chain to find owning scope.
		let owner: ScopeInfo | null = lexicalScope;
		while (owner) {
			if (owner.bindings.has(name)) {
				if (!owner.lifted) {
					return null;
				}
				if (!activeScopeParam) {
					return `${owner.varName}.${name}`;
				}
				// Walk up $parent pointers from activeScopeParam to owner.
				let cur: ScopeInfo | null = activeScopeParam;
				let chain = activeScopeParam.varName;
				while (cur) {
					if (cur === owner) {
						return `${chain}.${name}`;
					}
					// Only lifted scopes have $parent chain entries.
					let nextParent: ScopeInfo | null = cur.parent;
					while (nextParent && !nextParent.lifted) {
						nextParent = nextParent.parent;
					}
					cur = nextParent;
					chain += '.$parent';
				}
				return `${owner.varName}.${name}`;
			}
			owner = owner.parent;
		}
		return null;
	};

	const nearestLiftedScope = (scope: ScopeInfo | null): ScopeInfo | null => {
		let cur = scope;
		while (cur && !cur.lifted) {
			cur = cur.parent;
		}
		return cur;
	};

	const registeredFactories: string[] = [];
	const fnIds: string[] = [];
	let fnSeq = 0;

	const emitLiftedPattern = (
		pattern: AnyNode,
		lexicalScope: ScopeInfo,
		activeLifted: ScopeInfo | null,
		innerPatches: Patch[],
	): string => {
		switch (pattern.type) {
			case 'Identifier': {
				const name = String(pattern.name);
				return resolveLiftedRef(name, lexicalScope, activeLifted) ?? name;
			}
			case 'AssignmentPattern': {
				const left = emitLiftedPattern(
					pattern.left as AnyNode,
					lexicalScope,
					activeLifted,
					innerPatches,
				);
				const rightPatches: Patch[] = [];
				rewriteNode(
					pattern.right as AnyNode,
					lexicalScope,
					activeLifted,
					rightPatches,
				);
				const right = applyPatches(
					source,
					(pattern.right as AnyNode).start,
					(pattern.right as AnyNode).end,
					rightPatches,
				);
				return `${left} = ${right}`;
			}
			case 'RestElement': {
				const arg = emitLiftedPattern(
					pattern.argument as AnyNode,
					lexicalScope,
					activeLifted,
					innerPatches,
				);
				return `...${arg}`;
			}
			case 'ArrayPattern': {
				const els = ((pattern.elements as Array<AnyNode | null>) ?? []).map(
					(el) =>
						el
							? emitLiftedPattern(el, lexicalScope, activeLifted, innerPatches)
							: '',
				);
				return `[${els.join(', ')}]`;
			}
			case 'ObjectPattern': {
				const props = ((pattern.properties as AnyNode[]) ?? []).map((prop) => {
					if (prop.type === 'RestElement') {
						return emitLiftedPattern(
							prop,
							lexicalScope,
							activeLifted,
							innerPatches,
						);
					}
					const keyNode = prop.key as AnyNode;
					const keyText = prop.computed
						? `[${rewriteSlice(keyNode, lexicalScope, activeLifted)}]`
						: source.slice(keyNode.start, keyNode.end);
					const valText = emitLiftedPattern(
						prop.value as AnyNode,
						lexicalScope,
						activeLifted,
						innerPatches,
					);
					return `${keyText}: ${valText}`;
				});
				return `{ ${props.join(', ')} }`;
			}
			default:
				return source.slice(pattern.start, pattern.end);
		}
	};

	const rewriteSlice = (
		node: AnyNode,
		lexicalScope: ScopeInfo,
		activeLifted: ScopeInfo | null,
	): string => {
		const localPatches: Patch[] = [];
		rewriteNode(node, lexicalScope, activeLifted, localPatches);
		return applyPatches(source, node.start, node.end, localPatches);
	};

	const liftFunctionNode = (
		node: AnyNode,
		parentLexicalScope: ScopeInfo,
		parentActiveLifted: ScopeInfo | null,
	): { fnId: string; closureExpr: string } => {
		const fnId = `${scriptId}#fn${fnSeq++}`;
		fnIds.push(fnId);
		const fnScope = nodeScopes.get(node)!;
		const isArrow = node.type === 'ArrowFunctionExpression';
		const isAsync = Boolean(node.async);
		const isGenerator = Boolean(node.generator);
		const fnName =
			node.id && typeof (node.id as AnyNode).name === 'string'
				? String((node.id as AnyNode).name)
				: '';

		const outerParamScope = nearestLiftedScope(parentLexicalScope);
		const outerParamName = outerParamScope ? outerParamScope.varName : '$sP';

		// Build parameter list string.
		const params = (node.params as AnyNode[]) ?? [];
		const paramTexts: string[] = [outerParamName];
		const paramNames: string[] = [];
		for (const p of params) {
			const pSet = new Set<string>();
			collectPatternNames(p, pSet);
			for (const pn of pSet) paramNames.push(pn);
			paramTexts.push(rewriteSlice(p, parentLexicalScope, parentActiveLifted));
		}

		// Determine active lifted scope inside function body.
		const bodyActiveLifted = fnScope.lifted ? fnScope : outerParamScope;
		const bodyNode = node.body as AnyNode;

		// Rewrite body.
		let bodyCode: string;
		const hoistedDecls: string[] = [];
		if (bodyNode.type === 'BlockStatement') {
			const bodyPatches: Patch[] = [];
			for (const stmt of (bodyNode.body as AnyNode[]) ?? []) {
				if (stmt.type === 'FunctionDeclaration' && stmt.id) {
					const declName = String((stmt.id as AnyNode).name);
					const liftedDecl = liftFunctionNode(stmt, fnScope, bodyActiveLifted);
					const targetRef =
						resolveLiftedRef(declName, fnScope, bodyActiveLifted) ?? declName;
					hoistedDecls.push(
						`${targetRef === declName ? `var ${declName}` : targetRef} = ${liftedDecl.closureExpr};`,
					);
					bodyPatches.push({ start: stmt.start, end: stmt.end, text: '' });
				} else {
					rewriteNode(stmt, fnScope, bodyActiveLifted, bodyPatches);
				}
			}
			const innerText = applyPatches(
				source,
				bodyNode.start + 1,
				bodyNode.end - 1,
				bodyPatches,
			);
			const scopeInit = fnScope.lifted
				? `const ${fnScope.varName} = { ${STOMP_SCOPE_TAG_KEY}: 1, $parent: ${outerParamScope ? outerParamName : 'null'}${
						paramNames.length > 0 ? `, ${paramNames.join(', ')}` : ''
					} };\n`
				: '';
			const hoistText =
				hoistedDecls.length > 0 ? `${hoistedDecls.join('\n')}\n` : '';
			bodyCode = `{\n${scopeInit}${hoistText}${innerText}\n}`;
		} else {
			// Arrow expression body.
			const exprText = rewriteSlice(bodyNode, fnScope, bodyActiveLifted);
			if (fnScope.lifted) {
				const scopeInit = `const ${fnScope.varName} = { ${STOMP_SCOPE_TAG_KEY}: 1, $parent: ${outerParamScope ? outerParamName : 'null'}${
					paramNames.length > 0 ? `, ${paramNames.join(', ')}` : ''
				} };`;
				bodyCode = `{ ${scopeInit} return (${exprText}); }`;
			} else {
				bodyCode = `{ return (${exprText}); }`;
			}
		}

		const factoryCode = `${isAsync ? 'async ' : ''}function${isGenerator ? '*' : ''}(${paramTexts.join(', ')}) ${bodyCode}`;
		registeredFactories.push(
			`${STOMP_REGISTER_FN_KEY}(${JSON.stringify(fnId)}, ${factoryCode}, ${JSON.stringify(factoryCode)});`,
		);

		const scopeArg = outerParamScope ? outerParamScope.varName : 'null';
		const thisArg = isArrow ? 'this' : 'undefined';
		const closureExpr = `${STOMP_MAKE_CLOSURE_KEY}(${JSON.stringify(fnId)}, ${scopeArg}, ${thisArg}, ${JSON.stringify(fnName)})`;
		return { fnId, closureExpr };
	};

	const rewriteNode = (
		node: AnyNode,
		lexicalScope: ScopeInfo,
		activeLifted: ScopeInfo | null,
		patches: Patch[],
		parent?: AnyNode,
		parentKey?: string,
	): void => {
		switch (node.type) {
			case 'FunctionExpression':
			case 'ArrowFunctionExpression': {
				const { closureExpr } = liftFunctionNode(
					node,
					lexicalScope,
					activeLifted,
				);
				patches.push({ start: node.start, end: node.end, text: closureExpr });
				return;
			}
			case 'FunctionDeclaration': {
				// Nested FunctionDeclaration inside a block.
				const declName = node.id ? String((node.id as AnyNode).name) : '';
				const { closureExpr } = liftFunctionNode(
					node,
					lexicalScope,
					activeLifted,
				);
				if (declName) {
					const ref = resolveLiftedRef(declName, lexicalScope, activeLifted);
					patches.push({
						start: node.start,
						end: node.end,
						text: ref
							? `${ref} = ${closureExpr};`
							: `var ${declName} = ${closureExpr};`,
					});
				}
				return;
			}
			case 'VariableDeclaration': {
				const decls = (node.declarations as AnyNode[]) ?? [];
				const kind = String(node.kind);
				const targetScope =
					kind === 'var' ? findVarScope(lexicalScope) : lexicalScope;
				if (!targetScope.lifted) {
					for (const decl of decls) {
						if (decl.init) {
							rewriteNode(
								decl.init as AnyNode,
								lexicalScope,
								activeLifted,
								patches,
							);
						}
					}
					return;
				}
				const isForInOrOf =
					(parent?.type === 'ForInStatement' ||
						parent?.type === 'ForOfStatement') &&
					parentKey === 'left';
				const isForInit =
					parent?.type === 'ForStatement' && parentKey === 'init';

				if (isForInOrOf && decls.length === 1) {
					const lhs = emitLiftedPattern(
						decls[0].id as AnyNode,
						lexicalScope,
						activeLifted,
						patches,
					);
					patches.push({ start: node.start, end: node.end, text: lhs });
					return;
				}

				const exprs: string[] = [];
				for (const decl of decls) {
					const idNode = decl.id as AnyNode;
					const lhs = emitLiftedPattern(
						idNode,
						lexicalScope,
						activeLifted,
						patches,
					);
					if (decl.init) {
						const rhs = rewriteSlice(
							decl.init as AnyNode,
							lexicalScope,
							activeLifted,
						);
						exprs.push(`(${lhs} = ${rhs})`);
					} else if (idNode.type === 'Identifier') {
						exprs.push(`(${lhs} = void 0)`);
					}
				}
				const joined = exprs.length > 0 ? exprs.join(', ') : 'void 0';
				const endsWithSemi = source[node.end - 1] === ';';
				patches.push({
					start: node.start,
					end: node.end,
					text: isForInit ? joined : `${joined}${endsWithSemi ? ';' : ''}`,
				});
				return;
			}
			case 'Identifier': {
				// Skip non-reference identifier positions.
				if (parent) {
					if (
						parent.type === 'MemberExpression' &&
						parentKey === 'property' &&
						!parent.computed
					) {
						return;
					}
					if (
						(parent.type === 'Property' ||
							parent.type === 'MethodDefinition') &&
						parentKey === 'key' &&
						!parent.computed
					) {
						if (parent.type === 'Property' && parent.shorthand) {
							const ref = resolveLiftedRef(
								String(node.name),
								lexicalScope,
								activeLifted,
							);
							if (ref) {
								patches.push({
									start: node.start,
									end: node.end,
									text: `${String(node.name)}: ${ref}`,
								});
							}
						}
						return;
					}
					if (
						parent.type === 'LabeledStatement' ||
						parent.type === 'BreakStatement' ||
						parent.type === 'ContinueStatement'
					) {
						return;
					}
					if (parent.type === 'CatchClause' && parentKey === 'param') {
						return;
					}
					if (parent.type === 'ClassDeclaration' && parentKey === 'id') {
						return;
					}
				}
				const ref = resolveLiftedRef(
					String(node.name),
					lexicalScope,
					activeLifted,
				);
				if (ref) {
					patches.push({ start: node.start, end: node.end, text: ref });
				}
				return;
			}
			case 'Property': {
				if (node.shorthand && node.key && node.value) {
					const keyNode = node.key as AnyNode;
					if (keyNode.type === 'Identifier') {
						const ref = resolveLiftedRef(
							String(keyNode.name),
							lexicalScope,
							activeLifted,
						);
						if (ref) {
							patches.push({
								start: node.start,
								end: node.end,
								text: `${String(keyNode.name)}: ${ref}`,
							});
						}
					}
					return;
				}
				walkAstChildren(node, (c, k) =>
					rewriteNode(c, lexicalScope, activeLifted, patches, node, k),
				);
				return;
			}
			default:
				walkAstChildren(node, (c, k) =>
					rewriteNode(c, lexicalScope, activeLifted, patches, node, k),
				);
		}
	};

	// Rewrite Program statements.
	const rootPatches: Patch[] = [];
	const rootHoistedDecls: string[] = [];
	const rootActive = rootScope.lifted ? rootScope : null;

	for (const stmt of (ast.body as AnyNode[]) ?? []) {
		if (stmt.type === 'FunctionDeclaration' && stmt.id) {
			const declName = String((stmt.id as AnyNode).name);
			const liftedDecl = liftFunctionNode(stmt, rootScope, rootActive);
			const ref = resolveLiftedRef(declName, rootScope, rootActive);
			rootHoistedDecls.push(
				`${ref ? ref : `var ${declName}`} = ${liftedDecl.closureExpr};`,
			);
			rootPatches.push({ start: stmt.start, end: stmt.end, text: '' });
		} else {
			rewriteNode(stmt, rootScope, rootActive, rootPatches, ast, 'body');
		}
	}

	const transformedBody = applyPatches(source, 0, source.length, rootPatches);
	const headerParts: string[] = [];
	if (registeredFactories.length > 0) {
		headerParts.push(registeredFactories.join('\n'));
	}
	if (rootScope.lifted) {
		headerParts.push(
			`const ${rootScope.varName} = { ${STOMP_SCOPE_TAG_KEY}: 1, $parent: null };`,
		);
	}
	if (rootHoistedDecls.length > 0) {
		headerParts.push(rootHoistedDecls.join('\n'));
	}

	const finalCode = `${headerParts.join('\n')}\n${transformedBody}`;
	return {
		code: finalCode,
		lifted: true,
		fnIds,
	};
}

// ---------------------------------------------------------------------------
// 2-Pass Cyclic Heap Graph Serializer (`suspendHeap`)
// ---------------------------------------------------------------------------

function getClosureMeta(fn: unknown): ClosureMeta | null {
	if (typeof fn !== 'function') return null;
	const rec = fn as unknown as Record<string | symbol, unknown>;
	const meta = (rec[SYM_CLOSURE] ?? rec[STOMP_CLOSURE_META_KEY]) as
		ClosureMeta | undefined;
	if (meta && typeof meta === 'object' && typeof meta.fnId === 'string') {
		return meta;
	}
	return null;
}

function getBytecodeClosureMeta(
	fn: unknown,
): { protoId: string; upvalues: unknown[] } | null {
	if (!fn || (typeof fn !== 'function' && typeof fn !== 'object')) return null;
	const rec = fn as unknown as Record<string, unknown>;
	if (
		typeof rec.__stomp_bc_proto_id__ === 'string' &&
		Array.isArray(rec.upvalues)
	) {
		return {
			protoId: rec.__stomp_bc_proto_id__,
			upvalues: rec.upvalues,
		};
	}
	return null;
}

function getVirtualNodeId(val: unknown): number | null {
	if (!val || typeof val !== 'object') return null;
	if (val instanceof VirtualDocument) return 0;
	if (val instanceof VirtualNode) return val.nodeId;
	const rec = val as Record<string, unknown>;
	if (
		typeof rec.nodeId === 'number' &&
		typeof rec.nodeType === 'number' &&
		'ownerDocument' in rec
	) {
		return rec.nodeId;
	}
	return null;
}

function isTypedArrayView(val: unknown): val is ArrayBufferView {
	if (!ArrayBuffer.isView(val) || val instanceof DataView) return false;
	return true;
}

/**
 * Perform a 2-pass cyclic heap graph walk and serialize user globals,
 * ScopeFrames, closures, DOM node refs, DOM event listeners, and pending timers.
 */
export function suspendHeap(
	options: SuspendHeapOptions,
): SerializedHeapSnapshot {
	const {
		globalObject,
		document: doc,
		baselineGlobalKeys,
		pendingTimers = [],
		now = Date.now(),
		maxObjects = 4096,
	} = options;

	const objects: HeapObjectRecord[] = [];
	const seen = new Map<object, number>();
	const referencedFnIds = new Set<string>();

	const fnSourcesTable =
		(globalObject[STOMP_FN_SOURCES_KEY] as
			Record<string, string> | undefined) ?? {};

	const encodeValue = (val: unknown): HeapValue => {
		if (val === null) return null;
		if (val === undefined) return { $tag: 'undef' };
		const t = typeof val;
		if (t === 'boolean' || t === 'string') return val as boolean | string;
		if (t === 'number') {
			const n = val as number;
			if (Number.isNaN(n)) return { $tag: 'num', v: 'NaN' };
			if (n === Infinity) return { $tag: 'num', v: 'Infinity' };
			if (n === -Infinity) return { $tag: 'num', v: '-Infinity' };
			if (Object.is(n, -0)) return { $tag: 'num', v: '-0' };
			return n;
		}
		if (t === 'bigint') {
			return { $tag: 'bigint', v: (val as bigint).toString() };
		}
		if (t === 'symbol') {
			const key = Symbol.keyFor(val as symbol);
			return key !== undefined ? { $tag: 'sym', key } : { $tag: 'undef' };
		}

		// Reference types (object or function).
		if (val === globalObject) return { $tag: 'win' };
		if (val === doc) return { $tag: 'doc' };

		const domNodeId = getVirtualNodeId(val);
		if (domNodeId !== null) {
			return domNodeId === 0 ? { $tag: 'doc' } : { $tag: 'dom', id: domNodeId };
		}

		const objRef = val as object;
		const existing = seen.get(objRef);
		if (existing !== undefined) {
			return { $tag: 'ref', id: existing };
		}
		if (objects.length >= maxObjects) {
			return { $tag: 'undef' };
		}

		// Functions: serialize lifted closures or BytecodeClosures; skip native functions.
		if (t === 'function') {
			const meta = getClosureMeta(val);
			if (meta) {
				const id = objects.length;
				seen.set(objRef, id);
				const rec: HeapObjectRecord = {
					k: 'closure',
					fnId: meta.fnId,
					scope: null,
					...(meta.name ? { name: meta.name } : {}),
				};
				objects.push(rec);
				referencedFnIds.add(meta.fnId);
				rec.scope = encodeValue(meta.scope);
				if (meta.boundThis !== undefined) {
					rec.boundThis = encodeValue(meta.boundThis);
				}
				return { $tag: 'ref', id };
			}
			const bcMeta = getBytecodeClosureMeta(val);
			if (bcMeta) {
				const id = objects.length;
				seen.set(objRef, id);
				const rec: HeapObjectRecord = {
					k: 'bc_closure',
					protoId: bcMeta.protoId,
					upvalues: [],
				};
				objects.push(rec);
				rec.upvalues = bcMeta.upvalues.map((u) => encodeValue(u));
				return { $tag: 'ref', id };
			}
			return { $tag: 'undef' };
		}

		// Cross-realm-safe built-in structured types via Object.prototype.toString.
		const tag = Object.prototype.toString.call(val);
		if (val instanceof Date || tag === '[object Date]') {
			const id = objects.length;
			seen.set(objRef, id);
			objects.push({
				k: 'date',
				ms: Date.prototype.getTime.call(val),
			});
			return { $tag: 'ref', id };
		}
		if (val instanceof RegExp || tag === '[object RegExp]') {
			const id = objects.length;
			seen.set(objRef, id);
			const re = val as RegExp;
			objects.push({ k: 'regexp', source: re.source, flags: re.flags });
			return { $tag: 'ref', id };
		}
		if (val instanceof URL || tag === '[object URL]') {
			const id = objects.length;
			seen.set(objRef, id);
			objects.push({ k: 'url', href: String((val as URL).href) });
			return { $tag: 'ref', id };
		}
		if (val instanceof Error || tag === '[object Error]') {
			const id = objects.length;
			seen.set(objRef, id);
			const err = val as Error;
			objects.push({
				k: 'err',
				name: String(err.name),
				message: String(err.message),
				...(typeof err.stack === 'string' ? { stack: err.stack } : {}),
			});
			return { $tag: 'ref', id };
		}
		if (val instanceof ArrayBuffer || tag === '[object ArrayBuffer]') {
			const id = objects.length;
			seen.set(objRef, id);
			objects.push({
				k: 'buf',
				b64: bytesToBase64(new Uint8Array(val as ArrayBuffer)),
			});
			return { $tag: 'ref', id };
		}
		if (isTypedArrayView(val)) {
			const id = objects.length;
			seen.set(objRef, id);
			const ctorName =
				(val.constructor as { name?: string } | undefined)?.name ??
				'Uint8Array';
			const bytes = new Uint8Array(val.buffer, val.byteOffset, val.byteLength);
			objects.push({ k: 'ta', ctor: ctorName, b64: bytesToBase64(bytes) });
			return { $tag: 'ref', id };
		}

		// Cross-realm / same-realm Map, Set, Array, plain Object / ScopeFrame.
		if (val instanceof Map || tag === '[object Map]') {
			const id = objects.length;
			seen.set(objRef, id);
			const rec: HeapObjectRecord = { k: 'map', entries: [] };
			objects.push(rec);
			for (const [mk, mv] of (val as Map<unknown, unknown>).entries()) {
				rec.entries.push([encodeValue(mk), encodeValue(mv)]);
			}
			return { $tag: 'ref', id };
		}
		if (val instanceof Set || tag === '[object Set]') {
			const id = objects.length;
			seen.set(objRef, id);
			const rec: HeapObjectRecord = { k: 'set', values: [] };
			objects.push(rec);
			for (const sv of (val as Set<unknown>).values()) {
				rec.values.push(encodeValue(sv));
			}
			return { $tag: 'ref', id };
		}
		if (Array.isArray(val)) {
			const id = objects.length;
			seen.set(objRef, id);
			const rec: HeapObjectRecord = { k: 'arr', items: [] };
			objects.push(rec);
			for (let i = 0; i < val.length; i++) {
				rec.items.push(encodeValue(val[i]));
			}
			return { $tag: 'ref', id };
		}

		// Plain object or ScopeFrame.
		const rawObj = val as Record<string, unknown>;
		const id = objects.length;
		seen.set(objRef, id);
		const isScope = rawObj[STOMP_SCOPE_TAG_KEY] === 1;
		const rec: HeapObjectRecord = {
			k: 'obj',
			props: [],
			...(isScope ? { isScope: true } : {}),
		};
		objects.push(rec);
		let keys: string[];
		try {
			keys = Object.keys(rawObj);
		} catch {
			keys = [];
		}
		for (const k of keys) {
			let propVal: unknown;
			try {
				propVal = rawObj[k];
			} catch {
				continue;
			}
			rec.props.push([k, encodeValue(propVal)]);
		}
		return { $tag: 'ref', id };
	};

	// 1. Capture user-defined global properties on `window` / `globalThis`.
	const globals: Record<string, HeapValue> = {};
	for (const key of Object.keys(globalObject)) {
		if (baselineGlobalKeys.has(key) || INTERNAL_GLOBAL_KEYS.has(key)) continue;
		let val: unknown;
		try {
			val = globalObject[key];
		} catch {
			continue;
		}
		if (
			typeof val === 'function' &&
			!getClosureMeta(val) &&
			!getBytecodeClosureMeta(val)
		) {
			continue;
		}
		globals[key] = encodeValue(val);
	}

	// 2. Capture all serializable DOM event listeners on every VirtualNode (and document).
	const domListeners: SerializedDomListener[] = [];
	const collectListenersFrom = (
		target: { _getEventListeners?: VirtualDocument['_getEventListeners'] },
		nodeId: number,
	): void => {
		if (typeof target._getEventListeners !== 'function') return;
		const list = target._getEventListeners();
		for (const entry of list) {
			if (
				!getClosureMeta(entry.listener) &&
				!getBytecodeClosureMeta(entry.listener)
			) {
				continue;
			}
			const encoded = encodeValue(entry.listener);
			if (
				encoded &&
				typeof encoded === 'object' &&
				'$tag' in encoded &&
				encoded.$tag === 'ref'
			) {
				domListeners.push({
					nodeId,
					type: entry.type,
					listener: encoded,
					capture: entry.capture,
					once: entry.once,
					passive: entry.passive,
				});
			}
		}
	};

	collectListenersFrom(doc, 0);
	const walkDom = (node: VirtualNode): void => {
		if (node.nodeId > 0) {
			collectListenersFrom(node, node.nodeId);
		}
		const children = node.childNodes;
		for (let i = 0; i < children.length; i++) {
			walkDom(children[i]);
		}
	};
	walkDom(doc);

	// 3. Capture pending timers with serializable closure callbacks.
	const timers: SerializedHeapTimer[] = [];
	for (const t of pendingTimers) {
		if (!getClosureMeta(t.callback) && !getBytecodeClosureMeta(t.callback)) {
			continue;
		}
		const encodedCb = encodeValue(t.callback);
		if (
			encodedCb &&
			typeof encodedCb === 'object' &&
			'$tag' in encodedCb &&
			encodedCb.$tag === 'ref'
		) {
			const elapsed = Math.max(0, now - t.scheduledAt);
			const remainingMs = Math.max(0, Math.round(t.delayMs - elapsed));
			timers.push({
				kind: t.kind,
				delayMs: t.delayMs,
				remainingMs,
				callback: encodedCb,
				args: t.args.map((a) => encodeValue(a)),
			});
		}
	}

	// 4. Collect transitive `fnSources` referenced by any serialized closure (including nested closures created later).
	const fnSources: Record<string, string> = {};
	const fnQueue = Array.from(referencedFnIds);
	const visitedFnIds = new Set<string>();
	const fnIdRefRe = /__stomp_make_closure__\("([^"]+)"/g;
	while (fnQueue.length > 0) {
		const fnId = fnQueue.pop()!;
		if (visitedFnIds.has(fnId)) continue;
		visitedFnIds.add(fnId);
		const src = fnSourcesTable[fnId];
		if (typeof src === 'string') {
			fnSources[fnId] = src;
			fnIdRefRe.lastIndex = 0;
			let m: RegExpExecArray | null;
			while ((m = fnIdRefRe.exec(src)) !== null) {
				if (!visitedFnIds.has(m[1])) {
					fnQueue.push(m[1]);
				}
			}
		}
	}

	return {
		version: 1,
		objects,
		globals,
		fnSources,
		domListeners,
		timers,
	};
}

// ---------------------------------------------------------------------------
// 2-Pass Client Heap Resurrection (`resumeHeap`)
// ---------------------------------------------------------------------------

/**
 * Stamp `data-stomp-ssr-node="<nodeId>"` onto every element in `doc` so client
 * resurrection can map serialized `{ $tag: 'dom', id }` references back to the
 * exact live `VirtualElement` instances after parsing the SSR HTML snapshot.
 */
export function stampSsrNodeIds(doc: VirtualDocument): number {
	let count = 0;
	const walk = (node: VirtualNode): void => {
		if (node instanceof VirtualElement && node.nodeId > 0) {
			node.setAttribute(SSR_NODE_ID_ATTR, String(node.nodeId));
			count += 1;
		}
		const children = node.childNodes;
		for (let i = 0; i < children.length; i++) {
			walk(children[i]);
		}
	};
	walk(doc);
	return count;
}

/**
 * Build a map from server `ssrNodeId` -> live client `VirtualElement` by
 * scanning `data-stomp-ssr-node` attributes in the parsed client document.
 */
export function buildSsrNodeMap(
	doc: VirtualDocument,
): Map<number, VirtualElement> {
	const map = new Map<number, VirtualElement>();
	const walk = (node: VirtualNode): void => {
		if (node instanceof VirtualElement) {
			const raw = node.getAttribute(SSR_NODE_ID_ATTR);
			if (raw !== null) {
				const id = Number(raw);
				if (Number.isInteger(id) && id > 0) {
					map.set(id, node);
				}
			}
		}
		const children = node.childNodes;
		for (let i = 0; i < children.length; i++) {
			walk(children[i]);
		}
	};
	walk(doc);
	return map;
}

/**
 * 2-pass client heap resurrection:
 * - Registers serialized `fnSources` into `__stomp_fn_table__` in the client realm.
 * - Pass 1: allocates all object/array/Map/Set/ScopeFrame/TypedArray/Date/RegExp
 *   shells and resolves `{ $tag: 'dom', id }` to live `VirtualElement`s.
 * - Pass 2: wires cyclic references, instantiates closures bound to their
 *   resurrected `ScopeFrame`, populates user globals, re-attaches all DOM event
 *   listeners, and re-arms pending timers with remaining ms.
 */
export function resumeHeap(options: ResumeHeapOptions): ResumeHeapResult {
	const {
		globalObject,
		document: doc,
		evalInRealm,
		heap,
		scheduleTimer,
	} = options;

	installHeapSuspendRuntime(globalObject, evalInRealm);

	// Register every serialized function factory inside the client realm.
	let registeredFunctions = 0;
	for (const [fnId, src] of Object.entries(heap.fnSources)) {
		try {
			evalInRealm(
				`${STOMP_REGISTER_FN_KEY}(${JSON.stringify(fnId)}, (${src}), ${JSON.stringify(src)});`,
				`stomp-resume:${fnId}`,
			);
			registeredFunctions += 1;
		} catch {
			// Skip malformed function source rather than crashing hydration.
		}
	}

	const ssrNodeMap = buildSsrNodeMap(doc);
	const makeClosure = globalObject[STOMP_MAKE_CLOSURE_KEY] as (
		fnId: string,
		scope: Record<string, unknown> | null,
		boundThis?: unknown,
		name?: string,
	) => (...args: unknown[]) => unknown;

	const shells = new Array<unknown>(heap.objects.length);

	// Pass 1: Allocate all non-closure shells first so ScopeFrame objects exist
	// before closures capture them.
	for (let i = 0; i < heap.objects.length; i++) {
		const rec = heap.objects[i];
		switch (rec.k) {
			case 'obj':
				shells[i] = {};
				break;
			case 'arr':
				shells[i] = [];
				break;
			case 'map':
				shells[i] = new Map();
				break;
			case 'set':
				shells[i] = new Set();
				break;
			case 'date':
				shells[i] = new Date(rec.ms);
				break;
			case 'regexp':
				shells[i] = new RegExp(rec.source, rec.flags);
				break;
			case 'url':
				try {
					shells[i] = new URL(rec.href);
				} catch {
					shells[i] = rec.href;
				}
				break;
			case 'err': {
				const err = new Error(rec.message);
				err.name = rec.name;
				if (rec.stack) err.stack = rec.stack;
				shells[i] = err;
				break;
			}
			case 'buf': {
				const bytes = base64ToBytes(rec.b64);
				const buf = new ArrayBuffer(bytes.byteLength);
				new Uint8Array(buf).set(bytes);
				shells[i] = buf;
				break;
			}
			case 'ta': {
				const bytes = base64ToBytes(rec.b64);
				const buf = new ArrayBuffer(bytes.byteLength);
				new Uint8Array(buf).set(bytes);
				const ctorName = TYPED_ARRAY_CTORS.includes(
					rec.ctor as (typeof TYPED_ARRAY_CTORS)[number],
				)
					? rec.ctor
					: 'Uint8Array';
				const Ctor = (
					globalThis as unknown as Record<
						string,
						new (b: ArrayBuffer) => ArrayBufferView
					>
				)[ctorName];
				shells[i] =
					typeof Ctor === 'function' ? new Ctor(buf) : new Uint8Array(buf);
				break;
			}
			case 'closure':
			case 'bc_closure':
				shells[i] = undefined;
				break;
		}
	}

	const resolveValue = (val: HeapValue): unknown => {
		if (val === null || typeof val !== 'object') return val;
		switch (val.$tag) {
			case 'undef':
				return undefined;
			case 'num':
				if (val.v === 'NaN') return NaN;
				if (val.v === 'Infinity') return Infinity;
				if (val.v === '-Infinity') return -Infinity;
				return -0;
			case 'bigint':
				return BigInt(val.v);
			case 'sym':
				return val.key !== undefined ? Symbol.for(val.key) : undefined;
			case 'dom':
				return ssrNodeMap.get(val.id) ?? null;
			case 'doc':
				return doc;
			case 'win':
				return globalObject;
			case 'ref':
				return shells[val.id];
		}
	};

	// Pass 1b: Instantiate closures now that all ScopeFrame & DOM shells exist.
	for (let i = 0; i < heap.objects.length; i++) {
		const rec = heap.objects[i];
		if (rec.k === 'closure') {
			const scopeObj = resolveValue(rec.scope) as Record<
				string,
				unknown
			> | null;
			const boundThis =
				rec.boundThis !== undefined ? resolveValue(rec.boundThis) : undefined;
			shells[i] = makeClosure(rec.fnId, scopeObj, boundThis, rec.name);
		} else if (rec.k === 'bc_closure') {
			const upvalues = rec.upvalues.map((u) => resolveValue(u));
			const placeholder = () => undefined;
			Object.defineProperty(placeholder, '__stomp_bc_proto_id__', {
				value: rec.protoId,
				configurable: true,
			});
			Object.defineProperty(placeholder, 'upvalues', {
				value: upvalues,
				configurable: true,
			});
			shells[i] = placeholder;
		}
	}

	// Pass 2: Populate properties, array items, Map entries, Set values (wires all cycles!).
	for (let i = 0; i < heap.objects.length; i++) {
		const rec = heap.objects[i];
		switch (rec.k) {
			case 'obj': {
				const target = shells[i] as Record<string, unknown>;
				for (const [k, v] of rec.props) {
					target[k] = resolveValue(v);
				}
				break;
			}
			case 'arr': {
				const target = shells[i] as unknown[];
				for (const item of rec.items) {
					target.push(resolveValue(item));
				}
				break;
			}
			case 'map': {
				const target = shells[i] as Map<unknown, unknown>;
				for (const [mk, mv] of rec.entries) {
					target.set(resolveValue(mk), resolveValue(mv));
				}
				break;
			}
			case 'set': {
				const target = shells[i] as Set<unknown>;
				for (const sv of rec.values) {
					target.add(resolveValue(sv));
				}
				break;
			}
		}
	}

	// Hydrate user globals onto the client realm's globalThis.
	let resurrectedGlobals = 0;
	for (const [k, v] of Object.entries(heap.globals)) {
		try {
			globalObject[k] = resolveValue(v);
			resurrectedGlobals += 1;
		} catch {
			// Skip read-only globals.
		}
	}

	// Re-attach all serialized DOM event listeners to their exact live VirtualNodes.
	let resurrectedListeners = 0;
	for (const entry of heap.domListeners) {
		const listener = resolveValue(entry.listener);
		if (typeof listener !== 'function') continue;
		const target =
			entry.nodeId === 0 ? doc : (ssrNodeMap.get(entry.nodeId) ?? null);
		if (!target) continue;
		target.addEventListener(entry.type, listener as VirtualEventListener, {
			capture: entry.capture,
			once: entry.once,
			passive: entry.passive,
		});
		resurrectedListeners += 1;
	}

	// Re-arm all serialized pending timers with their remaining ms.
	let resurrectedTimers = 0;
	for (const timer of heap.timers) {
		const cb = resolveValue(timer.callback);
		if (typeof cb !== 'function') continue;
		const args = timer.args.map((a) => resolveValue(a));
		const delay = Math.max(0, timer.remainingMs);
		if (scheduleTimer) {
			scheduleTimer(timer.kind, delay, cb as (...a: unknown[]) => void, args);
		} else {
			const fnName = timer.kind === 'interval' ? 'setInterval' : 'setTimeout';
			const realmTimer = globalObject[fnName];
			if (typeof realmTimer === 'function') {
				(realmTimer as (...a: unknown[]) => unknown)(cb, delay, ...args);
			}
		}
		resurrectedTimers += 1;
	}

	return {
		resurrectedObjects: heap.objects.length,
		resurrectedGlobals,
		resurrectedListeners,
		resurrectedTimers,
		registeredFunctions,
	};
}

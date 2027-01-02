// Microkernel subsystem framework for Stomp.
// Zero side effects on import or while idle. In web mode, rendering delegates
// to real browser Shadow DOM APIs; in native mode, a native renderer and
// desktop shell attach directly to the kernel.

import type { ExecutionMode } from '../realm/BytecodeEngine';

export type KernelMode = 'web' | 'native';

export type KernelState =
	'idle' | 'booting' | 'running' | 'shutting-down' | 'stopped';

export interface KernelExecutionConfig {
	/** Enable AOT bytecode compilation passes (constant folding, dead-branch elimination). */
	aot: boolean;
	/** Enable Tier 2 JIT promotion for hot functions. */
	jit: boolean;
	/** Resolved StompVM/BytecodeEngine execution mode. */
	executionMode: ExecutionMode;
	/** Call + loop-backedge threshold before Tier 2 JIT promotion. */
	hotThreshold: number;
	/** Enable ESTG v1 binary cachedData serialization and reload. */
	cachedData: boolean;
}

export interface ShadowHostLike {
	shadowRoot?: unknown;
	attachShadow?: (init: { mode: 'open' | 'closed' }) => unknown;
}

export interface WebRenderDelegate {
	readonly kind: 'web-shadow-dom';
	attachShadow(host: ShadowHostLike, mode?: 'open' | 'closed'): unknown;
	getAttachedCount(): number;
}

export interface NativeRendererHandle {
	readonly name: string;
	readonly version?: string;
	mount?(): void | Promise<void>;
	paint?(frame: unknown): void;
	dispose?(): void | Promise<void>;
}

export interface NativeRenderDelegate {
	readonly kind: 'native-shell';
	readonly shellName: string;
	attachRenderer(renderer: NativeRendererHandle): void;
	getRenderer(): NativeRendererHandle | null;
	isAttached(): boolean;
}

export type KernelRenderDelegate = WebRenderDelegate | NativeRenderDelegate;

export interface SubsystemContext {
	readonly kernel: StompKernel;
	readonly mode: KernelMode;
	readonly execution: Readonly<KernelExecutionConfig>;
	readonly renderDelegate: KernelRenderDelegate;
	getSubsystem<T extends KernelSubsystem = KernelSubsystem>(
		name: string,
	): T | undefined;
}

export interface KernelSubsystem {
	readonly name: string;
	readonly version?: string;
	readonly dependencies?: readonly string[];
	/** Optional list of kernel modes this subsystem runs in. Omit to run in all modes. */
	readonly modes?: readonly KernelMode[];
	init?(ctx: SubsystemContext): void | Promise<void>;
	start?(ctx: SubsystemContext): void | Promise<void>;
	stop?(ctx: SubsystemContext): void | Promise<void>;
	dispose?(ctx: SubsystemContext): void | Promise<void>;
	serializeState?(): unknown;
	restoreState?(state: unknown, ctx: SubsystemContext): void | Promise<void>;
}

export interface KernelEvent {
	type:
		| 'register'
		| 'boot'
		| 'shutdown'
		| 'hot-reload'
		| 'hot-reload-rollback'
		| 'error';
	mode: KernelMode;
	subsystem?: string;
	timestamp: number;
	detail?: unknown;
}

export interface KernelOptions {
	mode?: KernelMode;
	execution?: Partial<KernelExecutionConfig>;
	nativeRenderer?: NativeRendererHandle;
	shellName?: string;
	onEvent?: (event: KernelEvent) => void;
}

export interface KernelStats {
	mode: KernelMode;
	state: KernelState;
	subsystemCount: number;
	activeSubsystems: string[];
	execution: KernelExecutionConfig;
	bootCount: number;
	hotReloadCount: number;
}

/** Resolves default-on AOT/JIT execution settings for StompKernel. */
export function resolveKernelExecutionConfig(
	input: Partial<KernelExecutionConfig> = {},
): KernelExecutionConfig {
	const aot = input.aot ?? true;
	const jit = input.jit ?? true;
	const hotThreshold = input.hotThreshold ?? 20;
	const cachedData = input.cachedData ?? true;

	let executionMode: ExecutionMode;
	if (input.executionMode !== undefined) {
		executionMode = input.executionMode;
	} else if (aot && jit) {
		executionMode = 'tiered';
	} else if (aot && !jit) {
		executionMode = 'bytecode';
	} else {
		executionMode = 'native';
	}

	return {
		aot,
		jit,
		executionMode,
		hotThreshold,
		cachedData,
	};
}

function createWebRenderDelegate(): WebRenderDelegate {
	const attached = new WeakSet<ShadowHostLike>();
	let count = 0;
	return {
		kind: 'web-shadow-dom',
		attachShadow(host: ShadowHostLike, mode: 'open' | 'closed' = 'open') {
			if (host.shadowRoot) {
				return host.shadowRoot;
			}
			if (typeof host.attachShadow !== 'function') {
				throw new TypeError(
					'Web render delegate requires a host element with attachShadow()',
				);
			}
			const root = host.attachShadow({ mode });
			if (!attached.has(host)) {
				attached.add(host);
				count++;
			}
			return root;
		},
		getAttachedCount(): number {
			return count;
		},
	};
}

function createNativeRenderDelegate(
	shellName: string,
	initialRenderer?: NativeRendererHandle,
): NativeRenderDelegate {
	let current: NativeRendererHandle | null = initialRenderer ?? null;
	return {
		kind: 'native-shell',
		shellName,
		attachRenderer(renderer: NativeRendererHandle): void {
			current = renderer;
		},
		getRenderer(): NativeRendererHandle | null {
			return current;
		},
		isAttached(): boolean {
			return current !== null;
		},
	};
}

export class StompKernel {
	readonly mode: KernelMode;
	readonly execution: Readonly<KernelExecutionConfig>;
	readonly renderDelegate: KernelRenderDelegate;

	#state: KernelState = 'idle';
	#subsystems = new Map<string, KernelSubsystem>();
	#bootOrder: string[] = [];
	#activeSubsystems = new Set<string>();
	#bootCount = 0;
	#hotReloadCount = 0;
	#onEvent?: (event: KernelEvent) => void;

	constructor(options: KernelOptions = {}) {
		this.mode = options.mode ?? 'web';
		this.execution = Object.freeze(
			resolveKernelExecutionConfig(options.execution),
		);
		this.renderDelegate =
			this.mode === 'native'
				? createNativeRenderDelegate(
						options.shellName ?? 'stomp-desktop',
						options.nativeRenderer,
					)
				: createWebRenderDelegate();
		this.#onEvent = options.onEvent;
	}

	get state(): KernelState {
		return this.#state;
	}

	/** Registers a subsystem without starting it. */
	registerSubsystem<T extends KernelSubsystem>(subsystem: T): T {
		if (!subsystem || typeof subsystem.name !== 'string' || !subsystem.name) {
			throw new TypeError('Subsystem must have a non-empty string name');
		}
		if (this.#subsystems.has(subsystem.name)) {
			throw new Error(`Subsystem '${subsystem.name}' is already registered`);
		}
		this.#subsystems.set(subsystem.name, subsystem);
		this.#emit('register', subsystem.name);
		return subsystem;
	}

	/** Looks up a registered subsystem by name. */
	getSubsystem<T extends KernelSubsystem = KernelSubsystem>(
		name: string,
	): T | undefined {
		return this.#subsystems.get(name) as T | undefined;
	}

	/** Lists all registered subsystem names. */
	listSubsystems(): string[] {
		const n = this.#subsystems.size;
		if (n === 0) return [];
		if (n === 1) return [this.#subsystems.keys().next().value!];
		const out: string[] = new Array(n);
		let i = 0;
		for (const k of this.#subsystems.keys()) out[i++] = k;
		return out;
	}

	/** Returns runtime stats without mutating kernel state. */
	stats(): KernelStats {
		const activeN = this.#activeSubsystems.size;
		let activeSubsystems: string[];
		if (activeN === 0) activeSubsystems = [];
		else if (activeN === 1)
			activeSubsystems = [this.#activeSubsystems.values().next().value!];
		else {
			activeSubsystems = new Array(activeN);
			let i = 0;
			for (const name of this.#activeSubsystems) activeSubsystems[i++] = name;
		}
		return {
			mode: this.mode,
			state: this.#state,
			subsystemCount: this.#subsystems.size,
			activeSubsystems,
			execution: { ...this.execution },
			bootCount: this.#bootCount,
			hotReloadCount: this.#hotReloadCount,
		};
	}

	/** Boots all mode-compatible registered subsystems in topological dependency order. */
	async boot(): Promise<void> {
		if (this.#state === 'running') return;
		if (this.#state === 'booting' || this.#state === 'shutting-down') {
			throw new Error(`Cannot boot kernel while in state '${this.#state}'`);
		}

		this.#state = 'booting';
		const ctx = this.#createContext();
		const started: string[] = [];

		try {
			const order = this.#resolveBootOrder();
			if (this.renderDelegate.kind === 'native-shell') {
				const renderer = this.renderDelegate.getRenderer();
				if (renderer && typeof renderer.mount === 'function') {
					await renderer.mount();
				}
			}

			for (const name of order) {
				const sub = this.#subsystems.get(name)!;
				if (sub.init) {
					await sub.init(ctx);
				}
				if (sub.start) {
					await sub.start(ctx);
				}
				started.push(name);
				this.#activeSubsystems.add(name);
			}

			this.#bootOrder = order;
			this.#bootCount++;
			this.#state = 'running';
			this.#emit('boot', undefined, { order: [...order] });
		} catch (err) {
			// Roll back any subsystems already started during a failed boot.
			for (let i = started.length - 1; i >= 0; i--) {
				const name = started[i];
				const sub = this.#subsystems.get(name);
				this.#activeSubsystems.delete(name);
				if (!sub) continue;
				try {
					if (sub.stop) await sub.stop(ctx);
					if (sub.dispose) await sub.dispose(ctx);
				} catch {
					// Keep rolling back remaining subsystems.
				}
			}
			this.#bootOrder = [];
			this.#state = 'stopped';
			this.#emit('error', undefined, err);
			throw err;
		}
	}

	/** Stops and disposes all active subsystems in reverse boot order. */
	async shutdown(): Promise<void> {
		if (this.#state === 'idle' || this.#state === 'stopped') {
			return;
		}
		this.#state = 'shutting-down';
		const ctx = this.#createContext();
		const errors: unknown[] = [];

		for (let i = this.#bootOrder.length - 1; i >= 0; i--) {
			const name = this.#bootOrder[i];
			const sub = this.#subsystems.get(name);
			this.#activeSubsystems.delete(name);
			if (!sub) continue;
			try {
				if (sub.stop) await sub.stop(ctx);
			} catch (err) {
				errors.push(err);
			}
			try {
				if (sub.dispose) await sub.dispose(ctx);
			} catch (err) {
				errors.push(err);
			}
		}

		if (this.renderDelegate.kind === 'native-shell') {
			const renderer = this.renderDelegate.getRenderer();
			if (renderer && typeof renderer.dispose === 'function') {
				try {
					await renderer.dispose();
				} catch (err) {
					errors.push(err);
				}
			}
		}

		this.#bootOrder = [];
		this.#activeSubsystems.clear();
		this.#state = 'stopped';
		this.#emit('shutdown');

		if (errors.length > 0) {
			throw errors[0];
		}
	}

	/**
	 * Hot-reloads a registered subsystem in place while preserving serialized
	 * state. Automatically rolls back to the previous subsystem on failure.
	 */
	async hotReloadSubsystem<T extends KernelSubsystem>(
		name: string,
		nextSubsystem: T,
	): Promise<T> {
		const prev = this.#subsystems.get(name);
		if (!prev) {
			throw new Error(`Cannot hot-reload unknown subsystem '${name}'`);
		}
		if (nextSubsystem.name !== name) {
			throw new Error(
				`Replacement subsystem name '${nextSubsystem.name}' does not match '${name}'`,
			);
		}
		if (nextSubsystem.modes && !nextSubsystem.modes.includes(this.mode)) {
			throw new Error(
				`Replacement subsystem '${name}' is incompatible with kernel mode '${this.mode}'`,
			);
		}

		// If kernel is not running, swap the registration directly.
		if (this.#state !== 'running' || !this.#activeSubsystems.has(name)) {
			this.#subsystems.set(name, nextSubsystem);
			this.#hotReloadCount++;
			this.#emit('hot-reload', name, { version: nextSubsystem.version });
			return nextSubsystem;
		}

		const ctx = this.#createContext();
		let savedState: unknown = undefined;
		if (typeof prev.serializeState === 'function') {
			savedState = prev.serializeState();
		}

		if (prev.stop) {
			await prev.stop(ctx);
		}

		try {
			if (nextSubsystem.init) {
				await nextSubsystem.init(ctx);
			}
			if (
				savedState !== undefined &&
				typeof nextSubsystem.restoreState === 'function'
			) {
				await nextSubsystem.restoreState(savedState, ctx);
			}
			if (nextSubsystem.start) {
				await nextSubsystem.start(ctx);
			}

			this.#subsystems.set(name, nextSubsystem);
			if (prev.dispose) {
				await prev.dispose(ctx);
			}
			this.#hotReloadCount++;
			this.#emit('hot-reload', name, { version: nextSubsystem.version });
			return nextSubsystem;
		} catch (err) {
			// Dispose failed replacement and restore previous subsystem.
			try {
				if (nextSubsystem.stop) await nextSubsystem.stop(ctx);
				if (nextSubsystem.dispose) await nextSubsystem.dispose(ctx);
			} catch {
				// Ignore cleanup errors on failed replacement.
			}
			try {
				if (prev.start) {
					await prev.start(ctx);
				}
			} catch {
				// Best-effort rollback of previous subsystem.
			}
			this.#emit('hot-reload-rollback', name, err);
			throw err;
		}
	}

	#createContext(): SubsystemContext {
		return {
			kernel: this,
			mode: this.mode,
			execution: this.execution,
			renderDelegate: this.renderDelegate,
			getSubsystem: <T extends KernelSubsystem = KernelSubsystem>(
				name: string,
			): T | undefined => this.getSubsystem<T>(name),
		};
	}

	#resolveBootOrder(): string[] {
		const eligible = new Set<string>();
		for (const [name, sub] of this.#subsystems) {
			if (!sub.modes || sub.modes.includes(this.mode)) {
				eligible.add(name);
			}
		}

		const visited = new Set<string>();
		const visiting = new Set<string>();
		const order: string[] = [];

		const visit = (name: string): void => {
			if (visited.has(name)) return;
			if (visiting.has(name)) {
				throw new Error(
					`Circular subsystem dependency detected involving '${name}'`,
				);
			}
			const sub = this.#subsystems.get(name);
			if (!sub || !eligible.has(name)) {
				throw new Error(
					`Missing or mode-incompatible dependency '${name}' for mode '${this.mode}'`,
				);
			}

			visiting.add(name);
			if (sub.dependencies) {
				for (const dep of sub.dependencies) {
					if (!this.#subsystems.has(dep)) {
						throw new Error(
							`Subsystem '${name}' depends on unregistered subsystem '${dep}'`,
						);
					}
					if (!eligible.has(dep)) {
						throw new Error(
							`Subsystem '${name}' depends on '${dep}', which is disabled in '${this.mode}' mode`,
						);
					}
					visit(dep);
				}
			}
			visiting.delete(name);
			visited.add(name);
			order.push(name);
		};

		for (const name of eligible) {
			visit(name);
		}
		return order;
	}

	#emit(type: KernelEvent['type'], subsystem?: string, detail?: unknown): void {
		if (!this.#onEvent) return;
		this.#onEvent({
			type,
			mode: this.mode,
			subsystem,
			timestamp: Date.now(),
			detail,
		});
	}
}

export function createKernel(options?: KernelOptions): StompKernel {
	return new StompKernel(options);
}

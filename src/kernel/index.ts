// Tree-shakeable zero-side-effect entrypoint for the Stomp microkernel,
// built-in HMR engine, and kernel-level tab manager.

export {
	createKernel,
	resolveKernelExecutionConfig,
	StompKernel,
	type KernelEvent,
	type KernelExecutionConfig,
	type KernelMode,
	type KernelOptions,
	type KernelRenderDelegate,
	type KernelState,
	type KernelStats,
	type KernelSubsystem,
	type NativeRenderDelegate,
	type NativeRendererHandle,
	type ShadowHostLike,
	type SubsystemContext,
	type WebRenderDelegate,
} from './Kernel';

export {
	extractModuleDependencies,
	HmrEngine,
	type HmrEngineOptions,
	type HmrHotApi,
	type HmrLoadOptions,
	type HmrModuleSnapshot,
	type HmrRollbackEvent,
	type HmrSwapEvent,
	type HmrUpdateResult,
} from './HmrEngine';

export {
	generateStompHomepageHtml,
	STOMP_HOMEPAGE_URL,
	TabManager,
	type CreateTabOptions,
	type FreezeBackgroundOptions,
	type NavigateOptions,
	type StompHomepageOptions,
	type TabChangeEvent,
	type TabManagerOptions,
	type TabRecord,
	type TabState,
} from './TabManager';

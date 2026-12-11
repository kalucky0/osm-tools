import type { IdContext, IdNamespace } from '../types/id';

export type IdReadyCallback = (iD: IdNamespace, context: IdContext) => void;

/**
 * Waits until iD's UI has finished rendering `.top-toolbar` and `context.surface()`
 * inside the iD container, then invokes `onReady` once.
 */
function waitForIdUI(iD: IdNamespace, context: IdContext, onReady: IdReadyCallback) {
  let called = false;

  const isReady = (): boolean => {
    try {
      const container = context.containerNode?.();
      if (!container) return false;
      const toolbar = container.querySelector('.top-toolbar');
      const modesGroup = container.querySelector('.top-toolbar .toolbar-item.old-modes');
      const surface = context.surface?.()?.node?.();
      return Boolean(toolbar && modesGroup && surface && context.graph?.());
    } catch {
      return false;
    }
  };

  const finish = () => {
    if (called) return;
    called = true;
    observer.disconnect();
    clearInterval(pollTimer);
    onReady(iD, context);
  };

  const observer = new MutationObserver(() => {
    if (isReady()) finish();
  });

  if (document.documentElement) {
    observer.observe(document.documentElement, { childList: true, subtree: true });
  } else {
    document.addEventListener(
      'DOMContentLoaded',
      () => {
        if (isReady()) {
          finish();
        } else if (document.documentElement) {
          observer.observe(document.documentElement, { childList: true, subtree: true });
        }
      },
      { once: true },
    );
  }

  const pollTimer = window.setInterval(() => {
    if (isReady()) finish();
  }, 250);

  if (isReady()) finish();
}

/**
 * Hooks into the iD editor at `document_start` (MAIN world) so we capture the live
 * `coreContext` instance even on production openstreetmap.org where `window.context`
 * is not exposed globally. Also supports fallback detection if iD is already loaded.
 */
export function hookIntoIdEditor(onReady: IdReadyCallback): void {
  if (window.__osmToolsInitialized) return;
  window.__osmToolsInitialized = true;

  let captured = false;
  const handleCaptured = (rawID: IdNamespace, context: IdContext) => {
    if (captured) return;
    captured = true;
    waitForIdUI(rawID, context, onReady);
  };

  function wrapIdNamespace(rawID: IdNamespace): IdNamespace {
    if (!rawID || typeof rawID.coreContext !== 'function') {
      return rawID;
    }

    const originalCoreContext = rawID.coreContext;
    const wrappedCoreContext = function (this: unknown, ...args: unknown[]): IdContext {
      const ctx = originalCoreContext.apply(this, args as []);

      if (ctx && typeof ctx.init === 'function') {
        const originalInit = ctx.init;
        ctx.init = function (this: unknown, ...initArgs: unknown[]): IdContext {
          const result = originalInit.apply(this, initArgs as []);
          handleCaptured(rawID, ctx);
          return result;
        };
      }

      return ctx;
    };

    // Use an empty plain object as Proxy target to avoid ES Module Namespace
    // non-configurable/non-writable Proxy invariant errors.
    return new Proxy({} as Record<PropertyKey, unknown>, {
      get(_target, prop) {
        if (prop === 'coreContext') return wrappedCoreContext;
        return Reflect.get(rawID as unknown as object, prop);
      },
      has(_target, prop) {
        return prop in (rawID as unknown as object);
      },
      ownKeys() {
        return Reflect.ownKeys(rawID as unknown as object);
      },
      getOwnPropertyDescriptor(_target, prop) {
        const desc = Reflect.getOwnPropertyDescriptor(rawID as unknown as object, prop);
        if (!desc) return undefined;
        return { ...desc, configurable: true };
      },
    }) as unknown as IdNamespace;
  }

  // Case 1: iD is already present (e.g., standalone dev page or late injection)
  if (window.iD) {
    const existingCtx = window.context ?? window.id;
    if (existingCtx && typeof existingCtx.graph === 'function') {
      handleCaptured(window.iD, existingCtx);
      return;
    }
    const wrapped = wrapIdNamespace(window.iD);
    try {
      window.iD = wrapped;
    } catch {
      // Ignore if non-writable
    }
    return;
  }

  // Case 2: Running at document_start before iD.js assigns window.iD
  let currentID: IdNamespace | undefined;
  try {
    Object.defineProperty(window, 'iD', {
      configurable: true,
      enumerable: true,
      get() {
        return currentID;
      },
      set(val: IdNamespace | undefined) {
        currentID = val ? wrapIdNamespace(val) : val;
      },
    });
  } catch {
    // Fallback polling if window.iD cannot be defined
    const fallbackTimer = window.setInterval(() => {
      const ctx = window.context ?? window.id;
      if (window.iD && ctx && typeof ctx.graph === 'function') {
        clearInterval(fallbackTimer);
        handleCaptured(window.iD, ctx);
      }
    }, 300);
  }
}

// One initialization per realm. Route modules import only this small loader,
// and workers can start it before they receive any keys.
// The static import in the runtime keeps the vendor asset identical to the
// one used by the master-key and streaming workers in production.
function initialize() {
  return import('./sodium-runtime').then(({ initializeSodium }) => initializeSodium());
}

let pending: ReturnType<typeof initialize> | undefined;
export function loadSodium() {
  return (pending ??= initialize().catch((error: unknown) => {
    pending = undefined;
    throw error;
  }));
}

export function warmUpSodium() {
  // Speculative fetch. A failed preload must not prevent a later attempt.
  void loadSodium().catch(() => {});
}

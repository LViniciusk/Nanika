import { createPool } from '@/shared/lib/transfers/pool';
export { createPool };

const MIB = 1024 * 1024;

export function uploadPolicy(deviceMemory?: number, effectiveType?: string, saveData = false) {
  // Smaller acknowledgements avoid long periods without progress on slower connections.
  if (effectiveType && ['slow-2g', '2g', '3g'].includes(effectiveType)) {
    return { concurrency: 1, frameSize: 4 * MIB, frames: 1 };
  }
  if (saveData || (deviceMemory && deviceMemory <= 2))
    return { concurrency: 1, frameSize: 8 * MIB, frames: 1 };
  if (deviceMemory && deviceMemory <= 4) return { concurrency: 2, frameSize: 16 * MIB, frames: 3 };
  return { concurrency: 3, frameSize: 32 * MIB, frames: 4 };
}

const device =
  typeof navigator === 'undefined'
    ? undefined
    : (navigator as Navigator & {
        deviceMemory?: number;
        connection?: { effectiveType?: string; saveData?: boolean };
      });
function currentPolicy() {
  return uploadPolicy(
    device?.deviceMemory,
    device?.connection?.effectiveType,
    device?.connection?.saveData,
  );
}
export const policy = currentPolicy();
// A later network change may lower the window for a new/resumed session.
// Never exceed the memory reserved for each slot on page load.
export function googleFrameSize() {
  return Math.min(policy.frameSize, currentPolicy().frameSize);
}
export const scheduleFolderUpload = createPool(policy.concurrency).run;
// One reservation per active Google upload. Speculative encryption uses spare slots only.
export const googleFramePool = createPool(policy.frames);

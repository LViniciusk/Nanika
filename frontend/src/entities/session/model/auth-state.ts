import { ref, computed, type ComputedRef } from 'vue';

export type AppStatus = 'loading' | 'unauthenticated' | 'onboarding' | 'locked' | 'unlocked';

export interface UserInfo {
  email: string;
  name: string;
  picture: string;
}

export interface AuthState {
  status: ComputedRef<AppStatus>;
  user: ComputedRef<UserInfo | null>;
  isAuthenticated: ComputedRef<boolean>;
  isOnboarding: ComputedRef<boolean>;
  isLocked: ComputedRef<boolean>;
  isUnlocked: ComputedRef<boolean>;
  setLoading: () => void;
  setAuthenticated: (user: UserInfo, isVaultInitialized: boolean) => void;
  lock: () => void;
  setUnauthenticated: () => void;
  bindVaultUnlocked: (check: () => boolean) => void;
  setOnLockListener: (listener: () => void) => void;
  setVaultInitialized: (initialized: boolean) => void;
  updateUserProfile: (changes: Partial<Pick<UserInfo, 'name' | 'picture'>>) => void;
}

export function createAuthState(): AuthState {
  const internalStatus = ref<'loading' | 'unauthenticated' | 'authenticated'>('loading');
  const internalUser = ref<UserInfo | null>(null);
  const internalVaultInitialized = ref<boolean>(false);
  let vaultUnlockedCheck: (() => boolean) | null = null;
  let lockListener: (() => void) | null = null;

  function bindVaultUnlocked(check: () => boolean): void {
    vaultUnlockedCheck = check;
  }

  function setOnLockListener(listener: () => void): void {
    lockListener = listener;
  }

  function setVaultInitialized(initialized: boolean): void {
    internalVaultInitialized.value = initialized;
  }

  const status = computed<AppStatus>(() => {
    if (internalStatus.value === 'loading') return 'loading';
    if (internalStatus.value === 'unauthenticated') return 'unauthenticated';
    if (!internalVaultInitialized.value) return 'onboarding';
    if (vaultUnlockedCheck && vaultUnlockedCheck()) return 'unlocked';
    return 'locked';
  });

  const user = computed<UserInfo | null>(() => internalUser.value);

  const isAuthenticated = computed<boolean>(() => internalStatus.value === 'authenticated');

  const isOnboarding = computed<boolean>(() => status.value === 'onboarding');
  const isLocked = computed<boolean>(() => status.value === 'locked');
  const isUnlocked = computed<boolean>(() => status.value === 'unlocked');

  function setLoading(): void {
    internalStatus.value = 'loading';
  }

  function setAuthenticated(nextUser: UserInfo, isVaultInitialized: boolean): void {
    internalUser.value = { ...nextUser };
    internalVaultInitialized.value = isVaultInitialized;
    internalStatus.value = 'authenticated';
  }

  function lock(): void {
    if (isAuthenticated.value) {
      lockListener?.();
    }
  }

  function setUnauthenticated(): void {
    internalStatus.value = 'unauthenticated';
    internalUser.value = null;
    internalVaultInitialized.value = false;
  }

  function updateUserProfile(changes: Partial<Pick<UserInfo, 'name' | 'picture'>>): void {
    if (!internalUser.value) return;
    internalUser.value = { ...internalUser.value, ...changes };
  }

  return {
    status,
    user,
    isAuthenticated,
    isOnboarding,
    isLocked,
    isUnlocked,
    setLoading,
    setAuthenticated,
    lock,
    setUnauthenticated,
    updateUserProfile,
    bindVaultUnlocked,
    setOnLockListener,
    setVaultInitialized,
  };
}

export const authState = createAuthState();

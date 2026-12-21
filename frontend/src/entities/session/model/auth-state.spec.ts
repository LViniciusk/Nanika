import { describe, it, expect, beforeEach } from 'vitest';
import { createAuthState, type AuthState } from './auth-state';

describe('AuthState', () => {
  let authState: AuthState;

  beforeEach(() => {
    authState = createAuthState();
  });

  it('starts in loading status with no user', () => {
    expect(authState.status.value).toBe('loading');
    expect(authState.user.value).toBeNull();
    expect(authState.isAuthenticated.value).toBe(false);
    expect(authState.isOnboarding.value).toBe(false);
    expect(authState.isLocked.value).toBe(false);
    expect(authState.isUnlocked.value).toBe(false);
  });

  it('transitions to unauthenticated when cleared', () => {
    authState.setUnauthenticated();
    expect(authState.status.value).toBe('unauthenticated');
    expect(authState.user.value).toBeNull();
    expect(authState.isAuthenticated.value).toBe(false);
  });

  it('transitions to locked when authenticated with vault initialized', () => {
    const user = {
      email: 'alice@example.com',
      name: 'Alice',
      picture: 'https://example.com/pic.png',
    };
    authState.setAuthenticated(user, true);

    expect(authState.status.value).toBe('locked');
    expect(authState.user.value).toEqual(user);
    expect(authState.isAuthenticated.value).toBe(true);
    expect(authState.isLocked.value).toBe(true);
    expect(authState.isOnboarding.value).toBe(false);
    expect(authState.isUnlocked.value).toBe(false);
  });

  it('transitions to onboarding when authenticated with uninitialized vault', () => {
    const user = { email: 'bob@example.com', name: 'Bob', picture: '' };
    authState.setAuthenticated(user, false);

    expect(authState.status.value).toBe('onboarding');
    expect(authState.user.value).toEqual(user);
    expect(authState.isAuthenticated.value).toBe(true);
    expect(authState.isOnboarding.value).toBe(true);
    expect(authState.isLocked.value).toBe(false);
    expect(authState.isUnlocked.value).toBe(false);
  });

  it('clears user and sets unauthenticated on logout', () => {
    const user = { email: 'charlie@example.com', name: 'Charlie', picture: '' };
    authState.setAuthenticated(user, true);
    expect(authState.isAuthenticated.value).toBe(true);

    authState.setUnauthenticated();
    expect(authState.status.value).toBe('unauthenticated');
    expect(authState.user.value).toBeNull();
    expect(authState.isAuthenticated.value).toBe(false);
    expect(authState.isLocked.value).toBe(false);
    expect(authState.isOnboarding.value).toBe(false);
  });

  it('transitions to locked from locked via lock() and retains user', () => {
    const user = { email: 'dave@example.com', name: 'Dave', picture: '' };
    authState.setAuthenticated(user, true);
    authState.lock();

    expect(authState.status.value).toBe('locked');
    expect(authState.user.value).toEqual(user);
    expect(authState.isLocked.value).toBe(true);
  });
});

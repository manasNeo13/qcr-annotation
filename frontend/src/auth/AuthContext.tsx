import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { api } from '../api';
import { UNAUTHORIZED_EVENT, authStore } from '../api/client';
import type { User } from '../types';

interface AuthState {
  user: User | null;
  token: string | null;
}

interface AuthContextValue extends AuthState {
  isAuthenticated: boolean;
  login: (email: string, password: string) => Promise<void>;
  /** After a successful password change: store the fresh token. */
  passwordChanged: (token: string) => void;
  logout: () => void;
}

const AuthContext = createContext<AuthContextValue | null>(null);

function readStored(): AuthState {
  try {
    const raw = authStore.get();
    if (raw) return JSON.parse(raw);
  } catch {
    /* ignore */
  }
  return { user: null, token: null };
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<AuthState>(readStored);

  const save = useCallback((next: AuthState) => {
    authStore.set(JSON.stringify(next));
    setState(next);
  }, []);

  const logout = useCallback(() => {
    authStore.clear();
    setState({ user: null, token: null });
  }, []);

  const login = useCallback(
    async (email: string, password: string) => {
      const { token, user } = await api.login(email, password);
      save({ token, user });
    },
    [save],
  );

  const passwordChanged = useCallback(
    (token: string) => save({ ...readStored(), token }),
    [save],
  );

  useEffect(() => {
    window.addEventListener(UNAUTHORIZED_EVENT, logout);
    return () => {
      window.removeEventListener(UNAUTHORIZED_EVENT, logout);
    };
  }, [logout]);

  const value = useMemo(
    () => ({ ...state, isAuthenticated: !!state.token, login, passwordChanged, logout }),
    [state, login, passwordChanged, logout],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

// eslint-disable-next-line react-refresh/only-export-components
export function useAuth() {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used inside <AuthProvider>');
  return ctx;
}

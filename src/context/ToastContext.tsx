import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
} from 'react';
import { AlertCircle, CheckCircle2, Info, X } from 'lucide-react';

export type ToastVariant = 'error' | 'info' | 'success';

export interface ToastInput {
  id?: string;
  variant?: ToastVariant;
  title?: string;
  message: string;
  durationMs?: number;
}

interface ToastItem extends ToastInput {
  id: string;
  variant: ToastVariant;
}

interface ToastContextValue {
  showToast: (toast: ToastInput) => void;
  dismissToast: (id: string) => void;
}

const ToastContext = createContext<ToastContextValue | undefined>(undefined);

export function ToastProvider({ children }: { children: React.ReactNode }) {
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const timersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(
    new Map()
  );

  const dismissToast = useCallback((id: string) => {
    const existingTimer = timersRef.current.get(id);
    if (existingTimer) {
      clearTimeout(existingTimer);
      timersRef.current.delete(id);
    }
    setToasts((prev) => prev.filter((item) => item.id !== id));
  }, []);

  const showToast = useCallback(
    (input: ToastInput) => {
      const id = input.id || `toast-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      const variant: ToastVariant = input.variant || 'info';
      const durationMs = input.durationMs ?? 5500;

      const prevTimer = timersRef.current.get(id);
      if (prevTimer) {
        clearTimeout(prevTimer);
      }

      setToasts((prev) => {
        const filtered = prev.filter((item) => item.id !== id);
        return [...filtered.slice(-2), { ...input, id, variant }];
      });

      if (durationMs > 0) {
        const timer = setTimeout(() => {
          dismissToast(id);
        }, durationMs);
        timersRef.current.set(id, timer);
      }
    },
    [dismissToast]
  );

  useEffect(() => {
    return () => {
      for (const timer of timersRef.current.values()) {
        clearTimeout(timer);
      }
      timersRef.current.clear();
    };
  }, []);

  return (
    <ToastContext.Provider value={{ showToast, dismissToast }}>
      {children}
      {toasts.length > 0 ? (
        <div
          aria-live="polite"
          aria-atomic="true"
          className="pointer-events-none fixed right-4 bottom-4 z-50 flex w-full max-w-sm flex-col gap-2.5 pl-4"
        >
          {toasts.map((toast) => {
            const palette =
              toast.variant === 'error'
                ? 'border-red-200 bg-white text-[var(--pd-ink)]'
                : toast.variant === 'success'
                  ? 'border-[var(--pd-primary)]/30 bg-white text-[var(--pd-ink)]'
                  : 'border-[var(--pd-border-strong)] bg-white text-[var(--pd-ink)]';
            const Icon =
              toast.variant === 'error'
                ? AlertCircle
                : toast.variant === 'success'
                  ? CheckCircle2
                  : Info;
            const iconColor =
              toast.variant === 'error'
                ? 'text-red-600'
                : toast.variant === 'success'
                  ? 'text-[var(--pd-primary)]'
                  : 'text-[var(--pd-ink-muted)]';

            return (
              <div
                key={toast.id}
                role={toast.variant === 'error' ? 'alert' : 'status'}
                className={`pointer-events-auto flex items-start gap-3 rounded-xl border p-3.5 shadow-lg ${palette}`}
              >
                <Icon className={`mt-0.5 h-4 w-4 shrink-0 ${iconColor}`} />
                <div className="min-w-0 flex-1">
                  {toast.title ? (
                    <p className="text-xs font-semibold text-[var(--pd-ink)]">
                      {toast.title}
                    </p>
                  ) : null}
                  <p className="text-xs leading-relaxed text-[var(--pd-ink-muted)]">
                    {toast.message}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => dismissToast(toast.id)}
                  className="rounded p-0.5 text-[var(--pd-ink-subtle)] hover:bg-[var(--pd-surface-muted)] hover:text-[var(--pd-ink)] cursor-pointer"
                  aria-label="Dismiss notification"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
            );
          })}
        </div>
      ) : null}
    </ToastContext.Provider>
  );
}

export function useToast() {
  const ctx = useContext(ToastContext);
  if (!ctx) throw new Error('useToast must be used inside ToastProvider');
  return ctx;
}

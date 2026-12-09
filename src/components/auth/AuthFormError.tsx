import React from 'react';
import { AlertCircle, CheckCircle2, Info } from 'lucide-react';
import { cn } from '../ui';

export function authFieldErrorId(fieldId: string): string {
  return `${fieldId}-error`;
}

export function authInputErrorClass(hasError: boolean): string {
  return hasError
    ? 'border-red-500 focus:border-red-600 focus:ring-red-500/20'
    : '';
}

export function getFieldA11yProps(
  fieldId: string,
  error?: string | null
): {
  'aria-invalid'?: true;
  'aria-describedby'?: string;
} {
  if (!error) return {};
  return {
    'aria-invalid': true,
    'aria-describedby': authFieldErrorId(fieldId),
  };
}

interface AuthFieldErrorProps {
  id?: string;
  message?: string | null;
  className?: string;
}

export function AuthFieldError({ id, message, className }: AuthFieldErrorProps) {
  if (!message) return null;
  return (
    <p
      id={id}
      role="alert"
      aria-live="polite"
      className={cn(
        'mt-1.5 flex items-start gap-1.5 text-xs font-medium text-red-700',
        className
      )}
    >
      <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-red-600" />
      <span>{message}</span>
    </p>
  );
}

interface AuthFormErrorProps {
  message?: string | null;
  variant?: 'error' | 'success' | 'info';
  className?: string;
  action?: React.ReactNode;
}

export function AuthFormError({
  message,
  variant = 'error',
  className,
  action,
}: AuthFormErrorProps) {
  if (!message) return null;

  const styles = {
    error: 'border-red-200 bg-red-50 text-red-800',
    success:
      'border-[var(--pd-primary)]/25 bg-[var(--pd-primary-soft)] text-[var(--pd-primary)]',
    info: 'border-[var(--pd-border-strong)] bg-[var(--pd-surface-muted)] text-[var(--pd-ink)]',
  }[variant];

  const Icon =
    variant === 'success'
      ? CheckCircle2
      : variant === 'info'
        ? Info
        : AlertCircle;

  const iconColor =
    variant === 'success'
      ? 'text-[var(--pd-primary)]'
      : variant === 'info'
        ? 'text-[var(--pd-ink-muted)]'
        : 'text-red-600';

  return (
    <div
      role={variant === 'error' ? 'alert' : 'status'}
      aria-live={variant === 'error' ? 'assertive' : 'polite'}
      className={cn(
        'rounded-lg border px-3.5 py-2.5 text-xs leading-relaxed',
        styles,
        className
      )}
    >
      <div className="flex items-start gap-2">
        <Icon className={cn('mt-0.5 h-4 w-4 shrink-0', iconColor)} />
        <div className="min-w-0 flex-1">
          <p className="font-medium">{message}</p>
          {action ? <div className="mt-1.5">{action}</div> : null}
        </div>
      </div>
    </div>
  );
}

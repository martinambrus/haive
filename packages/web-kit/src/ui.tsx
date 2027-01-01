import Link from 'next/link.js';
import {
  forwardRef,
  type ButtonHTMLAttributes,
  type InputHTMLAttributes,
  type LabelHTMLAttributes,
  type HTMLAttributes,
  type ComponentProps,
} from 'react';
import { cn } from './cn.js';

type ButtonVariant = 'primary' | 'secondary' | 'ghost' | 'destructive';
type ButtonSize = 'sm' | 'md' | 'lg';

interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
  size?: ButtonSize;
}

// Every variant carries a disabled treatment, not just `primary`. The base
// class sets `disabled:cursor-not-allowed`, which only reveals itself on hover
// — so a disabled `destructive` button rendered in full bg-red-600 and read as
// live. An inert control that looks active is worse than one that does nothing:
// the user clicks, nothing happens, and the button is what lied.
const buttonVariants: Record<ButtonVariant, string> = {
  primary:
    'bg-indigo-500 text-white hover:bg-indigo-400 disabled:bg-indigo-700 disabled:opacity-70',
  secondary:
    'bg-neutral-800 text-neutral-100 hover:bg-neutral-700 border border-neutral-700 disabled:bg-neutral-900 disabled:text-neutral-500 disabled:opacity-70',
  ghost: 'bg-transparent text-neutral-100 hover:bg-neutral-800 disabled:text-neutral-500',
  destructive:
    'bg-red-600 text-white hover:bg-red-500 disabled:bg-red-900 disabled:text-red-200/60 disabled:opacity-70',
};

const buttonSizes: Record<ButtonSize, string> = {
  sm: 'h-8 px-3 text-sm',
  md: 'h-10 px-4 text-sm',
  lg: 'h-12 px-6 text-base',
};

// `whitespace-nowrap` is not cosmetic: every size sets a FIXED height, so a label
// that wraps overflows its own box instead of growing it. A squeezed flex row is
// what triggers it, and it renders as text spilling over the button's border.
function buttonClasses(variant: ButtonVariant, size: ButtonSize, className?: string) {
  return cn(
    'inline-flex items-center justify-center gap-2 whitespace-nowrap rounded-md font-medium transition-colors disabled:cursor-not-allowed',
    buttonVariants[variant],
    buttonSizes[size],
    className,
  );
}

/** A navigation action styled like Button, with one interactive element. */
export function LinkButton({
  variant = 'primary',
  size = 'md',
  className,
  disabled = false,
  onClick,
  tabIndex,
  ...props
}: ComponentProps<typeof Link> & {
  variant?: ButtonVariant;
  size?: ButtonSize;
  disabled?: boolean;
}) {
  const appearance = cn(
    buttonClasses(variant, size, className),
    disabled && 'cursor-not-allowed opacity-50',
  );
  if (disabled) {
    // Next Link requires a destination. Use a plain anchor with none, stripping
    // navigation-only props while preserving anchor, ARIA and data attributes.
    const {
      href: _href,
      as: _as,
      replace: _replace,
      scroll: _scroll,
      shallow: _shallow,
      passHref: _passHref,
      prefetch: _prefetch,
      locale: _locale,
      legacyBehavior: _legacyBehavior,
      onNavigate: _onNavigate,
      transitionTypes: _transitionTypes,
      ...anchorProps
    } = props;
    return (
      <a
        {...anchorProps}
        role={props.role ?? 'link'}
        className={appearance}
        aria-disabled="true"
        tabIndex={-1}
        onClick={(event) => event.preventDefault()}
      />
    );
  }
  return <Link {...props} className={appearance} tabIndex={tabIndex} onClick={onClick} />;
}

export const Button = forwardRef<HTMLButtonElement, ButtonProps>(
  ({ className, variant = 'primary', size = 'md', ...props }, ref) => (
    <button ref={ref} className={buttonClasses(variant, size, className)} {...props} />
  ),
);
Button.displayName = 'Button';

export const Input = forwardRef<HTMLInputElement, InputHTMLAttributes<HTMLInputElement>>(
  ({ className, ...props }, ref) => (
    <input
      ref={ref}
      className={cn(
        'h-10 w-full rounded-md border border-neutral-800 bg-neutral-950 px-3 text-sm text-neutral-100 outline-none ring-0 placeholder:text-neutral-500 focus:border-indigo-500 focus:ring-1 focus:ring-indigo-500',
        className,
      )}
      {...props}
    />
  ),
);
Input.displayName = 'Input';

export const Label = forwardRef<HTMLLabelElement, LabelHTMLAttributes<HTMLLabelElement>>(
  ({ className, ...props }, ref) => (
    <label ref={ref} className={cn('text-sm font-medium text-neutral-300', className)} {...props} />
  ),
);
Label.displayName = 'Label';

export function Card({ className, ...props }: HTMLAttributes<HTMLDivElement>) {
  return (
    <div
      className={cn(
        'rounded-lg border border-neutral-800 bg-neutral-900/50 p-6 shadow-sm',
        className,
      )}
      {...props}
    />
  );
}

export function CardHeader({ className, ...props }: HTMLAttributes<HTMLDivElement>) {
  return <div className={cn('mb-4 flex flex-col gap-1', className)} {...props} />;
}

export function CardTitle({ className, ...props }: HTMLAttributes<HTMLHeadingElement>) {
  return <h2 className={cn('text-xl font-semibold text-neutral-50', className)} {...props} />;
}

export function CardDescription({ className, ...props }: HTMLAttributes<HTMLParagraphElement>) {
  return <p className={cn('text-sm text-neutral-400', className)} {...props} />;
}

type BadgeVariant = 'default' | 'success' | 'warning' | 'error' | 'info';

const badgeVariants: Record<BadgeVariant, string> = {
  default: 'bg-neutral-800 text-neutral-200',
  success: 'bg-emerald-900/60 text-emerald-300 border-emerald-800/60',
  warning: 'bg-amber-900/60 text-amber-300 border-amber-800/60',
  error: 'bg-red-900/60 text-red-300 border-red-800/60',
  info: 'bg-sky-900/60 text-sky-300 border-sky-800/60',
};

// Same fixed-shape reason as Button: a `rounded-full` pill that wraps becomes an
// oval blob, so a badge never breaks its own line — the row it sits in wraps.
export function Badge({
  className,
  variant = 'default',
  ...props
}: HTMLAttributes<HTMLSpanElement> & { variant?: BadgeVariant }) {
  return (
    <span
      className={cn(
        'inline-flex items-center whitespace-nowrap rounded-full border border-neutral-700 px-2 py-0.5 text-xs font-medium',
        badgeVariants[variant],
        className,
      )}
      {...props}
    />
  );
}

/** The error banner on ~80 call sites.
 *
 *  `role="alert"` because the component MOUNTS when the error appears — a null message renders
 *  nothing — which is exactly the condition a live region is for: the failure is announced instead
 *  of sitting silently below a form the user is still looking at the top of. */
export function FormError({ message }: { message: string | null }) {
  if (!message) return null;
  return (
    <div
      role="alert"
      className="rounded-md border border-red-900 bg-red-950/40 px-3 py-2 text-sm text-red-300"
    >
      {message}
    </div>
  );
}

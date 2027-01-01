import { forwardRef, type ButtonHTMLAttributes } from 'react';
import { buttonClass, type Variant } from './button-class';

type Props = ButtonHTMLAttributes<HTMLButtonElement> & { variant?: Variant };

export const Button = forwardRef<HTMLButtonElement, Props>(
  ({ className, variant = 'primary', type = 'button', ...props }, ref) => (
    <button
      ref={ref}
      type={type}
      className={buttonClass(variant, className)}
      {...props}
    />
  ),
);
Button.displayName = 'Button';

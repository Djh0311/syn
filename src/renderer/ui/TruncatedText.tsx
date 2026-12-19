import type { ElementType, HTMLAttributes, ReactNode } from "react";
import { cn } from "./primitives";

export type TruncatedTextProps<T extends ElementType = "span"> = {
  as?: T;
  text: string;
  title?: string;
  children?: ReactNode;
  className?: string;
} & Omit<HTMLAttributes<HTMLElement>, "title" | "children" | "className">;

/**
 * Single-line truncated text that always exposes its full text on hover via a native `title` attribute.
 */
export function TruncatedText<T extends ElementType = "span">({
  as,
  text,
  title,
  children,
  className,
  ...rest
}: TruncatedTextProps<T>) {
  const Component = (as ?? "span") as ElementType;
  const resolvedTitle = title ?? text;
  return (
    <Component title={resolvedTitle || undefined} className={cn("truncate", className)} {...rest}>
      {children ?? text}
    </Component>
  );
}

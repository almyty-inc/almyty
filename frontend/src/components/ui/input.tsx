import * as React from "react"

import { cn } from "@/lib/utils"

export interface InputProps
  extends React.InputHTMLAttributes<HTMLInputElement> {}

const Input = React.forwardRef<HTMLInputElement, InputProps>(
  ({ className, type, onWheel, ...props }, ref) => {
    return (
      <input
        type={type}
        className={cn(
          "flex h-10 w-full rounded-lg border border-input bg-field px-3 py-2 text-sm ring-offset-background transition-colors duration-[120ms] file:border-0 file:bg-transparent file:text-sm file:font-medium placeholder:text-[color:var(--am-text-placeholder)] hover:bg-field-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 read-only:bg-[var(--am-field-read-only)] disabled:cursor-not-allowed disabled:bg-[var(--am-field-disabled)] disabled:opacity-70 aria-[invalid=true]:border-destructive pointer-coarse:h-11",
          className
        )}
        ref={ref}
        // A focused number field stepped its value with the mouse wheel while
        // the page scrolled past it (an always-on timer's 60 became 56). The
        // wheel takes the focus away instead, so it only ever scrolls the page.
        // React's wheel listener is passive, so preventDefault cannot stop it.
        onWheel={(e) => {
          if (type === "number" && document.activeElement === e.currentTarget) e.currentTarget.blur()
          onWheel?.(e)
        }}
        {...props}
      />
    )
  }
)
Input.displayName = "Input"

export { Input }
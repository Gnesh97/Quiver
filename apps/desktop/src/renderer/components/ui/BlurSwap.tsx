import { Fragment, useState, type ReactNode } from "react"
import { cn } from "@/lib/utils"

export function BlurSwap({
  valueKey,
  children,
  className,
}: {
  valueKey: string | number
  children: ReactNode
  className?: string
}) {
  const [swap, setSwap] = useState({ valueKey, count: 0 })

  if (!Object.is(swap.valueKey, valueKey)) {
    setSwap({ valueKey, count: swap.count + 1 })
  }

  return (
    <Fragment key={swap.count}>
      <span
        key={String(valueKey)}
        className={cn("inline-flex items-center", swap.count > 0 && "q-blur-swap", className)}
      >
        {children}
      </span>
    </Fragment>
  )
}

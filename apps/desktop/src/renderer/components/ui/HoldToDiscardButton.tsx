import { useLayoutEffect, useRef, useState } from "react"
import { Button } from "@/components/ui/button"
import { cn } from "@/lib/utils"

export interface HoldController {
  start(): void
  cancel(): void
  dispose(): void
  isHolding(): boolean
}

export function createHoldController({
  holdMs,
  onComplete,
  onStateChange,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
}: {
  holdMs: number
  onComplete: () => void
  onStateChange?: (holding: boolean) => void
  setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>
  clearTimer?: (id: ReturnType<typeof setTimeout>) => void
}): HoldController {
  let timer: ReturnType<typeof setTimeout> | undefined
  let disposed = false

  function cancel() {
    if (timer === undefined) return
    clearTimer(timer)
    timer = undefined
    onStateChange?.(false)
  }

  return {
    start() {
      if (disposed || timer !== undefined) return

      timer = setTimer(() => {
        timer = undefined
        onStateChange?.(false)
        onComplete()
      }, holdMs)
      onStateChange?.(true)
    },
    cancel,
    dispose() {
      disposed = true
      cancel()
    },
    isHolding: () => timer !== undefined,
  }
}

export function HoldToDiscardButton({
  label = "Hold to discard",
  ariaLabel,
  title,
  disabled = false,
  holdMs = 1400,
  onDiscard,
  className,
}: {
  label?: string
  ariaLabel?: string
  title?: string
  disabled?: boolean
  holdMs?: number
  onDiscard: () => void
  className?: string
}) {
  const [holding, setHolding] = useState(false)
  const controller = useRef<HoldController | null>(null)
  const discard = useRef(onDiscard)

  useLayoutEffect(() => {
    discard.current = onDiscard
  }, [onDiscard])

  useLayoutEffect(() => {
    if (disabled) return

    const hold = createHoldController({
      holdMs,
      onComplete: () => discard.current(),
      onStateChange: setHolding,
    })
    controller.current = hold
    return () => {
      controller.current = null
      hold.dispose()
    }
  }, [disabled, holdMs])

  const cancel = () => controller.current?.cancel()

  return (
    <Button
      type="button"
      variant="destructive"
      aria-label={ariaLabel}
      title={title}
      disabled={disabled}
      className={cn("relative overflow-hidden border-destructive/30 select-none active:scale-[0.97]", className)}
      onPointerDown={(event) => {
        if (event.button !== 0) return

        // Touch implicitly captures the pointer. Release it so leaving still cancels the hold.
        if (event.currentTarget.hasPointerCapture(event.pointerId)) {
          event.currentTarget.releasePointerCapture(event.pointerId)
        }
        controller.current?.start()
      }}
      onPointerUp={cancel}
      onPointerCancel={cancel}
      onPointerLeave={cancel}
      onKeyDown={(event) => {
        if (event.key !== " " && event.key !== "Enter") return
        event.preventDefault()
        if (!event.repeat) controller.current?.start()
      }}
      onKeyUp={(event) => {
        if (event.key === " " || event.key === "Enter") {
          event.preventDefault()
          cancel()
        }
      }}
      onBlur={cancel}
    >
      <span
        aria-hidden="true"
        className="pointer-events-none absolute inset-0 bg-destructive/25"
        style={{
          clipPath: holding ? "inset(0 0% 0 0)" : "inset(0 100% 0 0)",
          transition: holding ? `clip-path ${holdMs}ms linear` : "clip-path 200ms ease-out",
        }}
      />
      <span className="relative">{label}</span>
    </Button>
  )
}

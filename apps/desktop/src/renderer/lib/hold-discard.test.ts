import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createHoldController } from "@/components/ui/HoldToDiscardButton"

describe("hold to discard", () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it("completes once when the hold reaches its duration", () => {
    const onComplete = vi.fn()
    const onStateChange = vi.fn()
    const hold = createHoldController({ holdMs: 1400, onComplete, onStateChange })

    expect(hold.isHolding()).toBe(false)
    hold.start()
    expect(hold.isHolding()).toBe(true)
    vi.advanceTimersByTime(1399)
    expect(onComplete).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1)
    expect(onComplete).toHaveBeenCalledTimes(1)
    expect(hold.isHolding()).toBe(false)
    expect(onStateChange.mock.calls).toEqual([[true], [false]])

    vi.runAllTimers()
    expect(onComplete).toHaveBeenCalledTimes(1)
  })

  it("cancels an early release and lets a fresh hold complete", () => {
    const onComplete = vi.fn()
    const onStateChange = vi.fn()
    const hold = createHoldController({ holdMs: 1400, onComplete, onStateChange })

    hold.start()
    vi.advanceTimersByTime(700)
    hold.cancel()
    expect(hold.isHolding()).toBe(false)
    expect(onStateChange.mock.calls).toEqual([[true], [false]])
    vi.runAllTimers()
    expect(onComplete).not.toHaveBeenCalled()

    hold.start()
    vi.advanceTimersByTime(1400)
    expect(onComplete).toHaveBeenCalledTimes(1)
  })

  it("ignores repeated starts while holding", () => {
    const onComplete = vi.fn()
    const hold = createHoldController({ holdMs: 1400, onComplete })

    hold.start()
    vi.advanceTimersByTime(700)
    hold.start()
    vi.advanceTimersByTime(700)
    expect(onComplete).toHaveBeenCalledTimes(1)
    vi.runAllTimers()
    expect(onComplete).toHaveBeenCalledTimes(1)
  })

  it("disposes a pending hold and ignores future starts", () => {
    const onComplete = vi.fn()
    const hold = createHoldController({ holdMs: 1400, onComplete })

    hold.start()
    hold.dispose()
    hold.start()
    expect(hold.isHolding()).toBe(false)
    vi.runAllTimers()
    expect(onComplete).not.toHaveBeenCalled()
  })
})

import { useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import { clipUrls, manifest, posterUrl } from "../../assets/igor";
import type { IgorState } from "../../lib/igor-state";

type Slot = 0 | 1;

const FADE_MS = 120;
const HAVE_FUTURE_DATA = 3;
const layer: CSSProperties = {
  position: "absolute", inset: 0, width: "100%", height: "100%", objectFit: "contain",
  transform: "scale(1.22)", transformOrigin: "50% 35%"
};

interface IgorAvatarProps {
  state: IgorState;
  size: number;
  reduceMotion: boolean;
  onEnded: () => void;
}

export function IgorAvatar({ state, size, reduceMotion, onEnded }: IgorAvatarProps) {
  const { mode, file, durationMs } = manifest[state];
  const source = reduceMotion ? undefined : clipUrls[file];
  const oneShot = mode === "one-shot";
  const hasVideo = Boolean(source);
  const first = useRef<HTMLVideoElement>(null);
  const second = useRef<HTMLVideoElement>(null);
  const active = useRef<Slot | null>(null);
  const fade = useRef<{ timer: number; loadNext?: () => void } | null>(null);
  const [shown, setShown] = useState<Slot | null>(null);
  const onEndedRef = useRef(onEnded);

  useLayoutEffect(() => {
    onEndedRef.current = onEnded;
  }, [onEnded]);

  useLayoutEffect(() => {
    if (!hasVideo) return;
    const videos = [first.current, second.current];
    return () => {
      window.clearTimeout(fade.current?.timer);
      fade.current = null;
      active.current = null;
      videos.forEach((video) => video?.pause());
    };
  }, [hasVideo]);

  useLayoutEffect(() => {
    if (!source) {
      setShown(null);
      if (!oneShot) return;
      const timer = window.setTimeout(() => onEndedRef.current(), durationMs);
      return () => window.clearTimeout(timer);
    }

    const videos = [first.current, second.current] as const;
    const slot = active.current === 0 ? 1 : 0;
    const incoming = videos[slot];
    const outgoing = active.current === null ? null : videos[active.current];
    if (!incoming) return;

    const listeners = new AbortController();
    let fallbackTimer: number | undefined;
    let prepared = false;
    let failed = false;
    let completed = false;
    let playStarted = false;
    let playAttempt = 0;

    function finish() {
      if (!oneShot || completed) return;
      completed = true;
      onEndedRef.current();
    }

    function showPoster() {
      if (failed || completed) return;
      failed = true;
      window.clearTimeout(fade.current?.timer);
      fade.current = null;
      active.current = null;
      videos.forEach((video) => video?.pause());
      setShown(null);
      if (oneShot) fallbackTimer = window.setTimeout(finish, durationMs);
    }

    const playWhenReady = async () => {
      if (!prepared || playStarted || failed || completed ||
          document.visibilityState === "hidden" || incoming.readyState < HAVE_FUTURE_DATA) return;
      playStarted = true;
      const attempt = ++playAttempt;
      try {
        await incoming.play();
      } catch {
        if (attempt === playAttempt && !listeners.signal.aborted) showPoster();
        return;
      }
      if (attempt !== playAttempt || listeners.signal.aborted || failed || active.current === slot) return;

      active.current = slot;
      setShown(slot);
      if (outgoing) {
        fade.current = { timer: window.setTimeout(() => {
          const loadNext = fade.current?.loadNext;
          fade.current = null;
          outgoing.pause();
          loadNext?.();
        }, FADE_MS) };
      }
    };

    const options = { signal: listeners.signal };
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "hidden") {
        playAttempt += 1;
        playStarted = false;
        videos.forEach((video) => video?.pause());
      } else if (!failed && !completed) {
        if (outgoing && !outgoing.ended && active.current !== slot) void outgoing.play().catch(() => {});
        void playWhenReady();
      }
    }, options);

    const load = () => {
      if (listeners.signal.aborted) return;
      incoming.addEventListener("canplay", playWhenReady, options);
      incoming.addEventListener("error", showPoster, options);
      incoming.addEventListener("ended", () => {
        if (active.current === slot) finish();
      }, options);
      incoming.loop = !oneShot;
      incoming.src = source;
      // A new load clears media events queued for the clip that occupied this slot.
      incoming.load();
      prepared = true;
      void playWhenReady();
    };

    // Both slots remain occupied until the outgoing clip has faded out.
    if (fade.current) fade.current.loadNext = load;
    else load();

    return () => {
      listeners.abort();
      window.clearTimeout(fallbackTimer);
      if (active.current !== slot && prepared) incoming.pause();
    };
  }, [state, source, oneShot, durationMs]);

  const transition = shown === null ? undefined : `opacity ${FADE_MS}ms var(--motion-ease)`;
  return (
    <span aria-hidden="true" data-igor-state={state} style={{ display: "inline-block", flexShrink: 0, position: "relative", overflow: "hidden", width: size, height: size }}>
      <img alt="" draggable={false} src={posterUrl} style={{ ...layer, opacity: shown === null ? 1 : 0, transition }} />
      {hasVideo && [first, second].map((ref, slot) => (
        <video key={slot} ref={ref} data-igor-active={shown === slot} muted playsInline preload="auto"
          style={{ ...layer, opacity: shown === slot ? 1 : 0, transition }} />
      ))}
    </span>
  );
}

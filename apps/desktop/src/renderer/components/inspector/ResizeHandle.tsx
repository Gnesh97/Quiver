/** Drag or use the arrow keys. The panel is on the right, so moving left makes it wider. */
export function ResizeHandle({ width, onResize, onResizingChange }: {
  width: number;
  onResize: (width: number) => void;
  onResizingChange?: (resizing: boolean) => void;
}) {
  return (
    <div role="separator" aria-orientation="vertical" aria-label="Resize the Changes panel" aria-valuenow={width} tabIndex={0}
      className="w-1 shrink-0 cursor-col-resize touch-none bg-border transition-colors duration-150 hover:bg-selection focus-visible:bg-selection focus-visible:outline-none"
      onPointerDown={(event) => {
        event.preventDefault();
        event.currentTarget.setPointerCapture(event.pointerId);
        onResizingChange?.(true);
      }}
      onPointerMove={(event) => {
        if (event.currentTarget.hasPointerCapture(event.pointerId)) onResize(window.innerWidth - event.clientX);
      }}
      onPointerUp={(event) => {
        if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
        onResizingChange?.(false);
      }}
      onPointerCancel={() => onResizingChange?.(false)}
      onLostPointerCapture={() => onResizingChange?.(false)}
      onKeyDown={(event) => {
        if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
        event.preventDefault();
        onResize(width + (event.key === "ArrowLeft" ? 16 : -16));
      }}
    />
  );
}

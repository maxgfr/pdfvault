import { useState, type ReactNode } from "react";

interface Props {
  children: ReactNode;
  /** What the button says once pressed, waiting for the second press. */
  confirm: string;
  onConfirm: () => void;
  /** Whether there is anything to lose; without it the first press acts. */
  when?: boolean;
  className?: string;
  "aria-label"?: string;
}

/**
 * A button for what cannot be undone: the first press asks, in place, the
 * second one acts. Leaving it (Tab, Escape, a press elsewhere) takes the
 * question back.
 */
export function ConfirmButton({ children, confirm, onConfirm, when = true, className = "secondary small", "aria-label": name }: Props) {
  const [asked, setAsked] = useState(false);
  return (
    <>
      <button
        type="button"
        className={asked ? "danger-button small" : className}
        aria-label={asked ? undefined : name}
        title={asked ? undefined : name}
        onClick={(e) => {
          if (asked || !when) {
            // The second click of a double click is not an answer.
            if (asked && e.detail > 1) return;
            setAsked(false);
            onConfirm();
          } else setAsked(true);
        }}
        onBlur={() => setAsked(false)}
        onKeyDown={(e) => {
          if (e.key === "Escape" && asked) setAsked(false);
        }}
      >
        {asked ? confirm : children}
      </button>
      <span className="sr-only" role="status">
        {asked ? confirm : ""}
      </span>
    </>
  );
}

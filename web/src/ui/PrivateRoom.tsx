import { useEffect, useState } from "react";
import { api, setRoomPass } from "../lib/api.ts";
import { PLATFORM_TOKEN } from "../lib/brand.tsx";
import { enterRoom, useRoomPass } from "../lib/room.ts";
import { Err, short, useAction } from "../lib/ui.tsx";

/** How much of the platform token the private room asks, as the server reports it ("1,000,000"), or null when it's off. */
export function useRoomMin(): string | null {
  const [min, setMin] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    api.config().then(
      (c) => alive && setMin(c.privateRoom?.enabled && c.privateRoom.minHolding ? Number(c.privateRoom.minHolding).toLocaleString("en-US") : null),
      () => {},
    );
    return () => {
      alive = false;
    };
  }, []);
  return min;
}

/** A small lock mark for private-room requests in lists. */
export function PrivateMark() {
  return (
    <span className="pr-mark" title="Private room: only makers holding the minimum see this request">
      <svg viewBox="0 0 16 16" width="11" height="11" aria-hidden="true">
        <rect x="3" y="7" width="10" height="7" rx="1.5" fill="none" stroke="currentColor" strokeWidth="1.5" />
        <path d="M5.5 7V5a2.5 2.5 0 0 1 5 0v2" fill="none" stroke="currentColor" strokeWidth="1.5" />
      </svg>
      Private
    </span>
  );
}

/** The bar above request lists: enter the private room, or see that you're in. */
export function RoomBar() {
  const min = useRoomMin();
  const pass = useRoomPass();
  const enter = useAction(async () => {
    await enterRoom();
  });
  if (!min) return null;
  return (
    <div className={`pr-bar ${pass ? "is-in" : ""}`}>
      <span>
        <PrivateMark />
        {pass ? (
          <>
            In the private room as <span className="rm-code">{short(pass.address)}</span>. Private requests show in this list.
          </>
        ) : (
          <>
            Some requests are only for makers holding {min} ${PLATFORM_TOKEN.symbol}.
          </>
        )}
      </span>
      {pass ? (
        <button type="button" className="rm-btn sm quiet" onClick={() => setRoomPass(null)}>
          Leave
        </button>
      ) : (
        <button type="button" className="rm-btn sm" disabled={enter.busy} onClick={() => enter.run()}>
          {enter.busy ? "Sign in your wallet…" : "Enter the private room"}
        </button>
      )}
      <Err msg={enter.error} />
    </div>
  );
}

/** Shown in place of a private-room request to someone without a pass. */
export function RoomGate({ message, onEntered }: { message: string; onEntered: () => void }) {
  const enter = useAction(async () => {
    await enterRoom();
    onEntered();
  });
  return (
    <div className="narrow">
      <section className="card pr-gate">
        <PrivateMark />
        <h2>This request is in the private room.</h2>
        <p className="muted">{message}</p>
        <p className="muted small">Your wallet signs one message to prove it holds them. No transaction, no gas; the pass lasts a few hours in this tab.</p>
        <button type="button" className="btn primary" disabled={enter.busy} onClick={() => enter.run()}>
          {enter.busy ? "Sign in your wallet…" : "Enter the private room"}
        </button>
        <Err msg={enter.error} />
      </section>
    </div>
  );
}

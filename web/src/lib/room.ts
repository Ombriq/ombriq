import { useEffect, useState } from "react";
import { api, roomPass, setRoomPass, type RoomPass } from "./api.ts";
import { connectWallet } from "./chain.ts";

/** The exact text a maker signs for a room pass (the server checks the same; backend/src/room.ts). */
export const roomMessage = (address: string, issuedAt: number) => `Ombriq private room\nWallet: ${address}\nIssued: ${issuedAt}`;

/**
 * Enter the private room: the connected wallet signs one message (no transaction, no gas), the desk checks its
 * holding and gives this tab a pass for a few hours.
 */
export async function enterRoom(): Promise<RoomPass> {
  const { wallet, account } = await connectWallet();
  const issuedAt = Math.floor(Date.now() / 1000);
  const signature = await wallet.signMessage({ account, message: roomMessage(account, issuedAt) });
  const p = await api.roomPass({ address: account, issuedAt, signature });
  setRoomPass(p);
  return p;
}

/** This tab's room pass, kept up to date when it is entered or left. */
export function useRoomPass(): RoomPass | null {
  const [p, setP] = useState(roomPass);
  useEffect(() => {
    const on = () => setP(roomPass());
    window.addEventListener("ombriq:room", on);
    const t = setInterval(on, 60_000);
    return () => {
      window.removeEventListener("ombriq:room", on);
      clearInterval(t);
    };
  }, []);
  return p;
}

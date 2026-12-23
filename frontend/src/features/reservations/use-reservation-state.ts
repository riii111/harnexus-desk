import { useEffect, useState } from "react";

import type { ReservationCandidate } from "./conditions";

export type SavedProposal = {
  slotId: string;
  startsAt: string;
  endsAt: string;
  expiresAt: string;
  slotLimit: number;
  continuationLimit: number;
  target: string;
  stopCondition: string;
  grant: {
    purpose: string;
    scope: string;
    repositories: string[];
    issues: string[];
    operations: string[];
  };
};
export type Reservation = {
  revision: string;
  status: string;
  operationId: string;
  proposal: SavedProposal;
};
export type Candidate = ReservationCandidate & { reservation: Reservation | null };
export type Snapshot = {
  candidates: Candidate[];
  selected: string[] | null;
  available: number;
  slot: {
    id: string;
    startsAt: string;
    endsAt: string;
    expiresAt: string;
    limit: number;
    maxContinuations: number;
  };
};

async function getState(): Promise<Snapshot> {
  const response = await fetch("state", { cache: "no-store" });
  if (!response.ok) throw Error("照会できません");

  return response.json() as Promise<Snapshot>;
}

export function useReservationState() {
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [error, setError] = useState("");

  async function refresh() {
    try {
      setSnapshot(await getState());
      setError("");

      return true;
    } catch {
      setSnapshot(null);
      setError("状態を照会できません。操作はできません。");

      return false;
    }
  }

  useEffect(() => {
    let active = true;
    getState().then(
      (value) => {
        if (active) setSnapshot(value);
      },
      () => {
        if (active) setError("状態を照会できません。操作はできません。");
      },
    );

    return () => {
      active = false;
    };
  }, []);

  return { snapshot, error, setError, refresh };
}

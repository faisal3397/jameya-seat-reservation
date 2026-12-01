import { Injectable } from '@nestjs/common';
import { SeatsRepository } from './seats.repository';

interface Entry {
  seatsLeft: number;
  loadedAtMs: number;
}

export const SEATS_LEFT_TTL_MS = 5000;

/**
 * In-memory count of available seats per Jameya, used as a fast pre-check
 * before the reserve transaction. When a Jameya is sold out, requests are
 * turned away without touching a database transaction.
 *
 * This is only a hint. It is refreshed from the database every 5 seconds and
 * adjusted locally on hold and release, so it can be briefly wrong in either
 * direction. Correctness never depends on it: the row lock and the partial
 * unique index in the reserve transaction are the source of truth. If it says
 * "seats left" when there are none, the transaction answers SEAT_TAKEN; if it
 * says "none left" when one was just released, the next refresh fixes it.
 *
 * Production runs several instances, so this counter would live in Redis to be
 * shared between them.
 */
@Injectable()
export class SeatsLeftCache {
  private readonly entries = new Map<string, Entry>();
  // One refresh per Jameya at a time, so a burst of requests does not issue a
  // burst of identical count queries.
  private readonly refreshing = new Map<string, Promise<Entry>>();

  constructor(private readonly seats: SeatsRepository) {}

  async hasSeatsLeft(jameyaId: string): Promise<boolean> {
    const entry = await this.getEntry(jameyaId);
    return entry.seatsLeft > 0;
  }

  onSeatHeld(jameyaId: string): void {
    const entry = this.entries.get(jameyaId);
    if (entry) {
      entry.seatsLeft = Math.max(0, entry.seatsLeft - 1);
    }
  }

  onSeatReleased(jameyaId: string): void {
    const entry = this.entries.get(jameyaId);
    if (entry) {
      entry.seatsLeft += 1;
    }
  }

  clear(): void {
    this.entries.clear();
  }

  private async getEntry(jameyaId: string): Promise<Entry> {
    const cached = this.entries.get(jameyaId);
    if (cached && Date.now() - cached.loadedAtMs < SEATS_LEFT_TTL_MS) {
      return cached;
    }
    let pending = this.refreshing.get(jameyaId);
    if (!pending) {
      pending = this.refresh(jameyaId).finally(() => this.refreshing.delete(jameyaId));
      this.refreshing.set(jameyaId, pending);
    }
    return pending;
  }

  private async refresh(jameyaId: string): Promise<Entry> {
    const entry = { seatsLeft: await this.seats.countAvailable(jameyaId), loadedAtMs: Date.now() };
    this.entries.set(jameyaId, entry);
    return entry;
  }
}

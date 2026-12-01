import { Injectable } from '@nestjs/common';
import { Queryable } from '../database/database.service';

export type AuditEntityType = 'seat' | 'reservation' | 'payment';

export interface AuditEntry {
  entityType: AuditEntityType;
  entityId: string;
  action: string;
  actor: string;
  details?: Record<string, unknown>;
}

/**
 * Writes the audit trail. Callers pass their transaction client so the audit
 * row commits or rolls back together with the state change it describes.
 */
@Injectable()
export class AuditService {
  async record(db: Queryable, entry: AuditEntry): Promise<void> {
    await db.query(
      `INSERT INTO audit_log (entity_type, entity_id, action, actor, details)
       VALUES ($1, $2, $3, $4, $5)`,
      [entry.entityType, entry.entityId, entry.action, entry.actor, entry.details ?? {}],
    );
  }
}

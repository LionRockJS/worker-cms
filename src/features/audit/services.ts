// The audit feature's runtime service entry.
//
// src/generated/services.ts includes this only when the feature is enabled, so
// an install without it keeps recording audit events and simply never archives
// or prunes them. Core calls the neutral dispatcher in src/features/services.ts
// and never imports this module.

import { routeReports } from './security-reports';
import type { FeatureServiceEntry } from '../services';
import type { Env } from '../../types';
import { sweepAuditEvents } from './sweep';
import { monitorAuditOutages } from './outages';

export const auditServices: FeatureServiceEntry = {
  id: 'audit',
  monitor: monitorAuditOutages,
  scheduledDuringWriteContainment: true,

  /**
   * One bounded archive-and-prune pass per cron tick. Silent when there is
   * nothing to do, so the scheduled handler's log stays readable.
   */
  async scheduled(env: Env): Promise<string | null> {
    // G7 (A.6.8): route reports the submit could not, and escalate stale ones.
    let reports = '';
    try {
      const result = await routeReports(env);
      if (result.routed || result.escalated || result.open) reports = `security reports: ${JSON.stringify(result)}`;
    } catch (error) {
      console.error('security report routing failed', error);
    }
    const result = await sweepAuditEvents(env);
    if (result.skipped) return reports || null;
    return [`audit sweep: ${JSON.stringify(result)}`, reports].filter(Boolean).join(', ');
  },
};

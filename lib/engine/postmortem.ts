import { diagnose } from './diagnosis';
import { downstreamOf, watchedUntil, type Fleet, type FleetIncident } from './fleet';
import { formatDuration, formatUptime } from './format';
import { SLO_WINDOW_MS } from './slo';
import { summarize } from './timeline';
import { MINUTE } from './types';

const stamp = (ms: number) => `${new Date(ms).toISOString().slice(0, 16).replace('T', ' ')} UTC`;

/**
 * A first draft of the postmortem, written from recorded data. It states only
 * what was measured; the parts only people know are left as prompts.
 */
export function postmortem(fleet: Fleet, incident: FleetIncident): string {
  const service = fleet.services.find((s) => s.id === incident.serviceId);
  if (!service) return '';
  const end = incident.resolvedAt ?? fleet.now;
  // Judge at the moment evidence was fullest: just before recovery.
  const at = incident.resolvedAt ? incident.resolvedAt - 1 : fleet.now;
  const diagnosis = diagnose(fleet, service.id, at);
  const root = fleet.services.find((s) => s.id === diagnosis?.rootId) ?? service;
  const lost = summarize(service.intervals, incident.startedAt, end, watchedUntil(service, fleet.now)).downMs;
  const allowed = SLO_WINDOW_MS * (1 - service.sloTarget / 100);
  const month = summarize(service.intervals, end - SLO_WINDOW_MS, end, watchedUntil(service, fleet.now));

  const events = fleet.services
    .filter((s) => s.id === service.id || s.id === root.id || downstreamOf(fleet.services, root.id).some((d) => d.id === s.id))
    .flatMap((s) =>
      s.intervals
        .filter((i) => i.from >= incident.startedAt - 90 * MINUTE && i.from <= end + 30 * MINUTE)
        .map((i) => ({
          at: i.from,
          text:
            i.status === 'UP' ? `${s.name} recovered`
            : i.status === 'DOWN' ? `${s.name} went down`
            : i.status === 'DEGRADED' ? `${s.name} became degraded`
            : `Checks on ${s.name} stopped running`,
        }))
    )
    .concat(
      (fleet.deploys ?? [])
        .filter((d) => (d.serviceId === service.id || d.serviceId === root.id) && d.at >= incident.startedAt - 90 * MINUTE && d.at <= end + 30 * MINUTE)
        .map((d) => ({ at: d.at, text: `${d.version} deployed to ${fleet.services.find((s) => s.id === d.serviceId)!.name}` }))
    )
    .sort((a, b) => a.at - b.at);

  const top = diagnosis?.hypotheses[0];
  const runnerUp = diagnosis?.hypotheses[1];
  const affected = downstreamOf(fleet.services, root.id).filter((s) =>
    s.intervals.some((i) => i.status === 'DOWN' && i.from < end && (i.to ?? Infinity) > incident.startedAt - 15 * MINUTE)
  );

  const lines = [
    `# ${incident.summary}`,
    '',
    `${stamp(incident.startedAt)} to ${incident.resolvedAt ? stamp(incident.resolvedAt) : 'ongoing'} (${formatDuration(end - incident.startedAt)})`,
    '',
    '## Impact',
    '',
    `- ${service.name} was down for ${formatDuration(Math.max(lost, 1000))}.`,
    `- That is ${Math.round((lost / allowed) * 100)}% of its 30-day error budget (${service.sloTarget}% target, ${formatDuration(allowed)} allowed).`,
    `- 30-day uptime at the end of the incident: ${formatUptime(month.ratio)}.`,
    affected.length ? `- Also down in the same period: ${affected.filter((s) => s.id !== service.id).map((s) => s.name).join(', ') || 'nothing else'}.` : '- No other monitored service was affected.',
    '',
    '## Timeline',
    '',
    ...events.map((e) => `- ${stamp(e.at)}: ${e.text}`),
    '',
    '## Probable cause',
    '',
  ];

  if (diagnosis && top) {
    lines.push(`${top.title}.`, '');
    lines.push(...top.evidence.filter((e) => e.weight > 0).map((e) => `- ${e.text}`));
    if (runnerUp && runnerUp.share > 0.1) {
      lines.push('', `Also considered: ${runnerUp.title.charAt(0).toLowerCase()}${runnerUp.title.slice(1)}. ${runnerUp.evidence[0]?.text ?? ''}.`);
    }
  } else {
    lines.push('Not enough data was recorded to suggest a cause.');
  }

  lines.push(
    '',
    '## To fill in',
    '',
    '- What changed just before this started?',
    '- How was it noticed, and could it have been sooner?',
    '- What fixed it?',
    '- What will stop it happening again, who owns that, and by when?',
    ''
  );
  return lines.join('\n');
}

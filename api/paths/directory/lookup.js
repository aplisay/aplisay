import { lookupDirectory, kindOf } from '../../../lib/directory/agent-views.js';
import { loadIndex } from '../../../lib/pbx/directory-views.js';
import { extensionStatus } from '../../../lib/pbx/extension-status.js';
import { busyNow } from '../../../lib/pbx/live-busy.js';
import { hasCapability } from '../../../lib/capabilities.js';
import { busyStatusReleased } from '../../../lib/pbx/release.js';

// How long the matches wait for their availability, which is then left out.
const AVAILABILITY_BUDGET_MS = 500;

/** Each match with an extension of the phone system gains whether its people are free. */
async function withAvailability(organisationId, matches) {
  if (!busyStatusReleased()) return matches;
  const index = await loadIndex(organisationId, { statuses: true });
  if (!index || !hasCapability(index.organisation, 'phoneSystem') || index.organisation.busyStatusVisible === false) return matches;
  const extensionIds = matches.map((match) => index.extensionByEntry.get(match.id)?.id).filter(Boolean);
  const busy = await busyNow(organisationId, index, extensionIds);
  return matches.map((match) => {
    const extension = index.extensionByEntry.get(match.id);
    if (!extension || extension.type === 'connection') return match;
    const status = extensionStatus(index, extension.id, busy);
    if (!status || status.status === 'unknown') return match;
    const { mobileDoNotDisturb, mobileOnAnotherCall } = status;
    const availability = status.kind === 'personal'
      ? { status: status.status, ...(mobileDoNotDisturb && { mobileDoNotDisturb }), ...(mobileOnAnotherCall && { mobileOnAnotherCall }) }
      : { members: { free: status.members.free, busy: status.members.busy, unreachable: status.members.unreachable } };
    return { ...match, availability };
  });
}
import { directoryContext, attempt, sendNotFound } from '../../../lib/pbx/route-helpers.js';
import { DIRECTORY_TAG, organisationIdQuery, errorResponses, ref } from '../../../lib/pbx/api-docs.js';

export default function (logger) {
  const get = (req, res) => attempt(res, logger, async () => {
    const ctx = await directoryContext(req, res, 'directory', 'lookup');
    if (!ctx) return;
    const answer = await lookupDirectory(ctx.organisation.id, {
      query: typeof req.query.query === 'string' ? req.query.query : '',
      kind: kindOf(req.query.kind),
      limit: req.query.limit,
    });
    if (!answer) return sendNotFound(res);
    let timer;
    const late = new Promise((resolve) => { timer = setTimeout(() => resolve(null), AVAILABILITY_BUDGET_MS); });
    const matches = await Promise.race([withAvailability(ctx.organisation.id, answer.matches).catch(() => null), late]);
    clearTimeout(timer);
    res.send(matches ? { ...answer, matches } : answer);
  });
  get.apiDoc = {
    summary: 'Search the directory as an agent sees it.',
    description: 'The answer of the agent tool `directory_lookup`. A person\'s numbers and every email address are left out. '
      + 'A team or service shows its numbers only when it says to. With no query, the first entries by name. '
      + 'With the phone system on, a match whose entry has an extension of the phone system gains `availability`: '
      + '`{ status }` for a person (`free`, `busy`, `do_not_disturb`, `unreachable`) or `{ members: { free, busy, unreachable } }` for a team or service. '
      + 'A person also has `mobileDoNotDisturb` or `mobileOnAnotherCall`, true, when the app on their mobile says so: a call to the person still rings it. '
      + 'It is left out when the organisation hides busy status, or when it is not worked out in time.',
    operationId: 'lookupDirectory',
    tags: [DIRECTORY_TAG],
    parameters: [
      { in: 'query', name: 'query', required: false, schema: { type: 'string' }, description: 'A name, role, department or topic, as a caller says it.' },
      { in: 'query', name: 'kind', required: false, schema: { type: 'string', enum: ['person', 'team', 'service'] } },
      { in: 'query', name: 'limit', required: false, schema: { type: 'integer', minimum: 1, maximum: 50, default: 8 } },
      organisationIdQuery,
    ],
    responses: { 200: { description: 'The matches, best first', content: { 'application/json': { schema: ref('DirectoryLookup') } } }, ...errorResponses },
  };
  return { GET: get };
}

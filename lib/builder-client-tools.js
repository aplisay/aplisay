/**
 * Builtins of a text agent that the chat's client answers. The chat session
 * pauses, sends the calls in one `client_tools` frame, and resumes with the
 * results of the client's `client_tools_result` frame (lib/text-chat.js).
 *
 * The first group reads and changes the phone system. The client makes the
 * changes, as the person signed in to it, so that person's permissions apply
 * and the client can hold a change until the agent set it belongs to goes live.
 *
 * The second group lets one conversation work on several agent sets, which
 * only the client can list and open as that person. `list_teams` reads the
 * organisation's sets. `open_team` and `new_team` answer with a set to work
 * on. `show_on_map` moves the page's focus and carries no data.
 *
 * The third group simulates a call on the client's page. `simulate_call`
 * starts one, and `simulate_choose` picks one option of its open question.
 * The client asks POST /directory/simulate itself, as that person, and adds
 * what it knows of each agent. Nothing is changed, and the server reads
 * neither the input nor the answer.
 */
const PHONE_SYSTEM_TOOLS = [
  'list_directory', 'list_phones', 'upsert_extension', 'remove_extension', 'upsert_person', 'remove_person', 'route_number',
];
const TEAM_TOOLS = ['list_teams', 'open_team', 'new_team', 'show_on_map'];
const SIMULATION_TOOLS = ['simulate_call', 'simulate_choose'];

export const CLIENT_TOOL_PLATFORMS = [...PHONE_SYSTEM_TOOLS, ...TEAM_TOOLS, ...SIMULATION_TOOLS];

const names = new Set(CLIENT_TOOL_PLATFORMS);

export const isClientTool = (platform) => names.has(platform);

/** One of the second group. A session whose agent has any of them saves only the sets it holds (lib/text-chat.js). */
export const isTeamTool = (platform) => TEAM_TOOLS.includes(platform);

/** Whether the answer carries the set the session works on next: its document, with its versions. */
export const opensTeam = (platform) => platform === 'open_team' || platform === 'new_team';

/** Whether the answer may carry set documents. Their versions are taken out before the model sees it. */
export const answersWithTeams = (platform) => platform === 'list_teams' || opensTeam(platform);

/** What the session's transcript says a call asked the client for. Nothing for a read, a move of the page's focus, or a simulated call. */
export function clientToolNote(platform) {
  if (platform.startsWith('list_') || platform === 'show_on_map' || SIMULATION_TOOLS.includes(platform)) return null;
  return TEAM_TOOLS.includes(platform) ? 'asked for a team' : 'asked for a phone system change';
}

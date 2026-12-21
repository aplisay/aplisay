/**
 * Builtins of a text agent that the chat's client answers. The chat session
 * pauses, sends the calls in one `client_tools` frame, and resumes with the
 * results of the client's `client_tools_result` frame (lib/text-chat.js).
 *
 * They read and change the phone system. The client makes the changes, as the
 * person signed in to it, so that person's permissions apply and the client can
 * hold a change until the agent set it belongs to goes live.
 */
export const CLIENT_TOOL_PLATFORMS = [
  'list_directory', 'list_phones', 'upsert_extension', 'remove_extension', 'upsert_person', 'remove_person', 'route_number',
];

const names = new Set(CLIENT_TOOL_PLATFORMS);

export const isClientTool = (platform) => names.has(platform);

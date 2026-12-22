import OpenAiCompatible from './openai-compatible.js';
const { KIMI_KEY } = process.env;

/**
 * Moonshot AI (Kimi) via the OpenAI-compatible international API
 * (api.moonshot.ai). Automatic prefix caching (cached tokens reported as
 * usage.cached_tokens — handled in the base class), strict tool-argument
 * schemas by default. Sampling parameters are fixed on K3 and custom
 * temperature is hard-rejected on k2.x, so it is never forwarded (base
 * default).
 *
 * K3 generation: 1M context, thinking always on with the reasoning returned
 * as reasoning_content, which the base class replays with the assistant
 * message as Moonshot requires. The K2 generation (262K context) retires at
 * the end of December 2026 and has been closed to new accounts since
 * November 2026: its rows stay listed so an agent saved on one still shows a
 * listed model.
 *
 * @class Kimi
 * @extends {OpenAiCompatible}
 */
class Kimi extends OpenAiCompatible {

  static allModels = [
    ['kimi-k3.1-pro', 'Moonshot Kimi K3.1 Pro'],
    ['kimi-k3.1-pro-highspeed', 'Moonshot Kimi K3.1 Pro (high-speed)'],
    ['kimi-k3', 'Moonshot Kimi K3'],
    ['kimi-k2.7-code', 'Moonshot Kimi K2.7 Code (retires end of December 2026)'],
    ['kimi-k2.7-code-highspeed', 'Moonshot Kimi K2.7 Code (high-speed, retires end of December 2026)'],
    ['kimi-k2.6', 'Moonshot Kimi K2.6 (retires end of December 2026)'],
    ['kimi-k2.5', 'Moonshot Kimi K2.5 (deprecated)'],
  ].map(([name, description]) => ([`${this.name.toLowerCase()}/${name}`, description]));

  static get needKey() {
    return { KIMI_KEY };
  }

  static baseURL = 'https://api.moonshot.ai/v1';
  static apiKeyEnv = 'KIMI_KEY';
  static maxTokensParam = 'max_completion_tokens';
  static provider = 'moonshot';
}

export default Kimi;

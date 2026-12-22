import OpenAiCompatible from './openai-compatible.js';
const { DEEPSEEK_KEY } = process.env;

/**
 * DeepSeek via its OpenAI-compatible API (api.deepseek.com). `deepseek-flash`
 * and `deepseek-v4-pro` are the ids DeepSeek documents: Flash is its alias for
 * the current V4.1 Flash release, V4 Pro the larger model. Both think by
 * default. `deepseek-chat` and `deepseek-reasoner` are the older aliases,
 * which DeepSeek's documentation no longer lists; `deepseek-chat` stays first
 * as the no-model fallback in the constructor. Automatic context caching
 * reports cached tokens via usage.prompt_cache_hit_tokens, handled in the
 * base class.
 *
 * @class Deepseek
 * @extends {OpenAiCompatible}
 */
class Deepseek extends OpenAiCompatible {

  static allModels = [
    ['deepseek-chat', 'DeepSeek Chat (older alias)'],
    ['deepseek-flash', 'DeepSeek Flash (latest V4.1 Flash)'],
    ['deepseek-v4-pro', 'DeepSeek V4 Pro'],
    ['deepseek-reasoner', 'DeepSeek Reasoner (older alias)'],
  ].map(([name, description]) => ([`${this.name.toLowerCase()}/${name}`, description]));

  static get needKey() {
    return { DEEPSEEK_KEY };
  }

  static baseURL = 'https://api.deepseek.com/v1';
  static apiKeyEnv = 'DEEPSEEK_KEY';
  static provider = 'deepseek';
}

export default Deepseek;

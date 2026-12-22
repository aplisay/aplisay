import OpenAiCompatible from './openai-compatible.js';
const { OPENROUTER_KEY } = process.env;

/**
 * OpenRouter — one key, many vendors' models over the OpenAI-compatible
 * surface. The curated catalogue below is the tool-calling set worth
 * offering for agentic work: the July-2026 rows, and under them the
 * December-2026 successors (each verified against /api/v1/models
 * ?supported_parameters=tools); extend via OPENROUTER_MODELS
 * ("id|description,id|description"). Model ids contain their vendor segment
 * ('moonshotai/kimi-k2.6'), which the base class's model setter preserves.
 *
 * Requests carrying tools are automatically routed only to tool-capable
 * providers; `require_parameters` is set as well so a provider that would
 * silently drop request params is never picked.
 *
 * Billing: usage.prompt_tokens includes cache reads and cache writes for
 * anthropic/* too, although Anthropic's own input_tokens excludes them. Checked
 * against the reported cost on live requests, see #309.
 *
 * @class OpenRouter
 * @extends {OpenAiCompatible}
 */
class OpenRouter extends OpenAiCompatible {

  static allModels = [
    ['moonshotai/kimi-k2.7-code', 'Kimi K2.7 Code (OpenRouter)'],
    ['moonshotai/kimi-k2.6', 'Kimi K2.6 (OpenRouter)'],
    ['deepseek/deepseek-v4-pro', 'DeepSeek V4 Pro (OpenRouter)'],
    ['deepseek/deepseek-v4-flash', 'DeepSeek V4 Flash (OpenRouter)'],
    ['qwen/qwen3.7-max', 'Qwen 3.7 Max (OpenRouter)'],
    ['z-ai/glm-5.2', 'Zhipu GLM 5.2 (OpenRouter)'],
    ['minimax/minimax-m3', 'MiniMax M3 (OpenRouter)'],
    ['meta-llama/llama-4-maverick', 'Llama 4 Maverick (OpenRouter)'],
    ['google/gemini-3.5-flash', 'Gemini 3.5 Flash (OpenRouter)'],
    ['openai/gpt-5.6-terra', 'GPT-5.6 Terra (OpenRouter)'],
    ['anthropic/claude-sonnet-5', 'Claude Sonnet 5 (OpenRouter)'],
    ['moonshotai/kimi-k3.1-pro', 'Kimi K3.1 Pro (OpenRouter)'],
    ['deepseek/deepseek-v4.1-flash', 'DeepSeek V4.1 Flash (OpenRouter)'],
    ['deepseek/deepseek-v4-pro-0813', 'DeepSeek V4 Pro 0813 (OpenRouter)'],
    ['qwen/qwen4-max', 'Qwen 4 Max (OpenRouter)'],
    ['z-ai/glm-5.4', 'Zhipu GLM 5.4 (OpenRouter)'],
    ['z-ai/glm-5.3', 'Zhipu GLM 5.3 (OpenRouter)'],
    ['minimax/minimax-m4', 'MiniMax M4 (OpenRouter)'],
    ['mistralai/mistral-large-4-0', 'Mistral Large 4 (OpenRouter)'],
    ['meta/muse-spark-1.3', 'Meta Muse Spark 1.3 (OpenRouter)'],
    ['google/gemini-helium', 'Gemini Helium (OpenRouter)'],
    ['openai/gpt-6.1-terra', 'GPT-6.1 Terra (OpenRouter)'],
    ['anthropic/claude-sonnet-5.6', 'Claude Sonnet 5.6 (OpenRouter)'],
    ...(process.env.OPENROUTER_MODELS || '')
      .split(',')
      .map((row) => row.trim())
      .filter(Boolean)
      .map((row) => {
        const [id, description] = row.split('|').map((s) => s.trim());
        return [id, description || `${id} (OpenRouter)`];
      }),
  ].map(([name, description]) => ([`${this.name.toLowerCase()}/${name}`, description]));

  static get needKey() {
    return { OPENROUTER_KEY };
  }

  static baseURL = 'https://openrouter.ai/api/v1';
  static apiKeyEnv = 'OPENROUTER_KEY';
  static extraHeaders = {
    'HTTP-Referer': 'https://aplisay.com',
    'X-OpenRouter-Title': 'Aplisay llm-agent',
  };
  // OpenRouter normalises max_tokens across vendors.
  static maxTokensParam = 'max_tokens';
  static provider = 'openrouter';

  requestBody(tools) {
    const body = super.requestBody(tools);
    if (tools.length) {
      // Never route to a provider that would silently ignore request params.
      body.provider = { require_parameters: true };
    }
    const effort = this._options?.effort;
    if (effort) body.reasoning = { effort };
    return body;
  }
}

export default OpenRouter;

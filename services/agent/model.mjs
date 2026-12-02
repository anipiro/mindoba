// The language model behind the agent. Kept behind one small interface
// (`complete`) so the loop can be tested without a network call.
import Anthropic from '@anthropic-ai/sdk';

const FALLBACK_CAPABLE = /^claude-(opus-5|sonnet-5-5|fable-5)/;

export function createClaudeModel() {
  const client = new Anthropic(); // reads ANTHROPIC_API_KEY (or an `ant auth login` profile)
  const model = process.env.AGENT_MODEL || 'claude-opus-5-5';
  const effort = process.env.AGENT_EFFORT || 'medium';

  return {
    name: model,
    /** @returns {Promise<Anthropic.Message>} */
    async complete({ system, tools, messages }) {
      const request = {
        model,
        max_tokens: 16000,
        system: [{ type: 'text', text: system, cache_control: { type: 'ephemeral' } }],
        tools,
        messages,
        thinking: { type: 'adaptive', display: 'summarized' },
        output_config: { effort },
      };
      if (FALLBACK_CAPABLE.test(model) && process.env.AGENT_FALLBACKS !== 'off') {
        // If a safety classifier declines the request, the API re-runs it on a fallback model.
        return client.beta.messages.create({ ...request, betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' });
      }
      return client.messages.create(request);
    },
  };
}

/** Turns an SDK error into a short message the console can show. */
export function describeModelError(error) {
  if (error instanceof Anthropic.AuthenticationError) return 'Anthropic API გასაღები არასწორია. შეამოწმე ANTHROPIC_API_KEY ფაილში .env.';
  if (error instanceof Anthropic.RateLimitError) return 'მოდელის ლიმიტი ამოიწურა. სცადე ცოტა ხანში.';
  if (error instanceof Anthropic.BadRequestError) return `მოდელმა მოთხოვნა არ მიიღო: ${error.message}`;
  if (error instanceof Anthropic.APIConnectionError) return 'მოდელთან კავშირი ვერ დამყარდა. შეამოწმე ინტერნეტი.';
  if (error instanceof Anthropic.APIError) return `მოდელის შეცდომა ${error.status}: ${error.message}`;
  if (/api[_ ]?key|authToken|credentials/i.test(error.message || '')) {
    return 'Anthropic API გასაღები არ არის მითითებული. დაამატე ANTHROPIC_API_KEY ფაილში .env და გადატვირთე.';
  }
  return error.message || String(error);
}

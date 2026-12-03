// The one place that talks to Claude. Returns schema-checked JSON plus what the call
// cost, so every AI call ends up in the Spend tab like any other paid call.
import Anthropic from '@anthropic-ai/sdk';
import { zodOutputFormat } from '@anthropic-ai/sdk/helpers/zod';
import type * as z from 'zod';

export interface JsonRequest<T> {
  model: string;
  system: string;
  user: string;
  schema: z.ZodType<T>;
  effort: 'low' | 'medium' | 'high';
  maxTokens: number;
}

export interface Llm {
  json<T>(req: JsonRequest<T>): Promise<{ data: T; usd: number }>;
}

// $ per million tokens (input, output). Haiku's price is for prompts under 100K tokens,
// which every call here is.
const PRICE: Record<string, [number, number]> = {
  'claude-haiku-5-5': [0.10, 0.50],
  'claude-sonnet-5-5': [2, 10],
  'claude-opus-5-5': [4, 20],
};

export class ClaudeLlm implements Llm {
  private client: Anthropic;

  constructor(apiKey?: string) {
    this.client = new Anthropic({ apiKey, maxRetries: 3 });
  }

  async json<T>(req: JsonRequest<T>): Promise<{ data: T; usd: number }> {
    let res;
    const call = () => this.client.messages.parse({
      model: req.model,
      max_tokens: req.maxTokens,
      system: req.system,
      messages: [{ role: 'user', content: req.user }],
      output_config: { effort: req.effort, format: zodOutputFormat(req.schema as any) },
    });
    try {
      try {
        res = await call();
      } catch (e) {
        // One answer outside the schema (an enum value not in the list) used to lose the post:
        // a real agency request ended "unclassified" on 26 Nov. One more try, then give up.
        if (!/Failed to parse structured output/i.test(String((e as any)?.message ?? e))) throw e;
        res = await call();
      }
    } catch (e) {
      if (e instanceof Anthropic.AuthenticationError) throw new Error('Claude API key rejected: check ANTHROPIC_API_KEY in .env');
      if (e instanceof Anthropic.APIError && /credit balance/i.test(e.message)) {
        throw new Error('Claude API has no credits: add credits at platform.claude.com -> Settings -> Billing');
      }
      throw e;
    }
    const [pin, pout] = PRICE[req.model] ?? [0, 0];
    const usd = (res.usage.input_tokens * pin + res.usage.output_tokens * pout) / 1e6;
    if (res.stop_reason === 'refusal') throw new Error(`${req.model} declined this request`);
    if (res.stop_reason === 'max_tokens') throw new Error(`${req.model} ran out of output tokens (max_tokens ${req.maxTokens})`);
    if (res.parsed_output == null) throw new Error(`${req.model} returned no parseable JSON`);
    return { data: res.parsed_output as T, usd };
  }
}

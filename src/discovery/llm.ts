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
  /** Throws AiUnavailableError when no call can work (no credits, key rejected). Optional: fakes skip it. */
  ready?(model: string): Promise<void>;
}

/**
 * Claude cannot answer any call: no credits or a rejected key. Not a problem with one post, so
 * the callers stop asking and leave the rest for the next run instead of marking every post
 * "AI could not judge" (14 Dec 2026: the credits ran out; a run would have bought its posts and
 * then lost every one of them that way).
 */
export class AiUnavailableError extends Error {}

/** The client's errors that no retry and no other post can fix, as AiUnavailableError. */
function unavailable(e: unknown): AiUnavailableError | null {
  if (e instanceof Anthropic.AuthenticationError) return new AiUnavailableError('Claude API key rejected: check ANTHROPIC_API_KEY');
  if (e instanceof Anthropic.PermissionDeniedError) return new AiUnavailableError(`Claude API refused this key: ${e.message.slice(0, 160)}`);
  if (e instanceof Anthropic.APIError && /credit balance/i.test(e.message)) {
    return new AiUnavailableError('Claude API has no credits: add credits at platform.claude.com -> Settings -> Billing');
  }
  return null;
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

  /**
   * One tiny call (a one-token answer, a fraction of a cent) before any paid search, so a run
   * with no Claude credits or a bad key stops before Apify bills a single post.
   */
  async ready(model: string): Promise<void> {
    try {
      await this.client.messages.create({ model, max_tokens: 1, messages: [{ role: 'user', content: 'ok' }] });
    } catch (e) {
      throw unavailable(e) ?? e;
    }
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
      throw unavailable(e) ?? e;
    }
    const [pin, pout] = PRICE[req.model] ?? [0, 0];
    const usd = (res.usage.input_tokens * pin + res.usage.output_tokens * pout) / 1e6;
    if (res.stop_reason === 'refusal') throw new Error(`${req.model} declined this request`);
    if (res.stop_reason === 'max_tokens') throw new Error(`${req.model} ran out of output tokens (max_tokens ${req.maxTokens})`);
    if (res.parsed_output == null) throw new Error(`${req.model} returned no parseable JSON`);
    return { data: res.parsed_output as T, usd };
  }
}

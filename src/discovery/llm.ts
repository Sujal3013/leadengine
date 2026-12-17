// The one place that talks to Claude. Returns schema-checked JSON plus what the call
// cost, so every AI call ends up in the Spend tab like any other paid call.
import Anthropic from '@anthropic-ai/sdk';
import { zodOutputFormat } from '@anthropic-ai/sdk/helpers/zod';
import * as z from 'zod';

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

/**
 * The SDK (1.3.0) moves every `enum` of a schema into the description text, so Claude was told the
 * allowed words but not held to them: an answer such as "agency or freelance" failed the check, cost a
 * second call and could lose the post (4 posts of Nov-Dec 2026, and jobs the same way). The API itself
 * supports enum in output_config.format; this puts the lists back.
 */
export function strictFormat<T>(schema: z.ZodType<T>) {
  const format = zodOutputFormat(schema as any);
  const restore = (from: any, to: any): void => {
    if (!from || !to || typeof from !== 'object' || typeof to !== 'object') return;
    if (Array.isArray(from.enum) && to.type === 'string') to.enum = from.enum;
    for (const k of ['properties', '$defs']) for (const [name, v] of Object.entries(from[k] ?? {})) restore(v, to[k]?.[name]);
    if (from.items) restore(from.items, to.items);
    (from.anyOf ?? from.oneOf ?? []).forEach((v: any, i: number) => restore(v, to.anyOf?.[i]));
  };
  restore(z.toJSONSchema(schema as any, { reused: 'ref' }), format.schema);
  return format;
}

export class ClaudeLlm implements Llm {
  private client: Anthropic;
  /** The API refused a schema with its enums: the SDK's own form is used from then on. */
  private looseFormat = false;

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
      output_config: { effort: req.effort, format: this.looseFormat ? zodOutputFormat(req.schema as any) : strictFormat(req.schema) },
    });
    try {
      try {
        res = await call();
      } catch (e) {
        if (!this.looseFormat && e instanceof Anthropic.BadRequestError && /schema|output_config|enum/i.test(e.message)) {
          this.looseFormat = true;
          res = await call();
        // One answer outside the schema (an enum value not in the list) used to lose the post:
        // a real agency request ended "unclassified" on 26 Nov. One more try, then give up.
        } else if (!/Failed to parse structured output/i.test(String((e as any)?.message ?? e))) throw e;
        else res = await call();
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

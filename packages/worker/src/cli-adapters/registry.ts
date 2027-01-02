import { AmpAdapter } from './amp.js';
import { AntigravityAdapter } from './antigravity.js';
import type { BaseCliAdapter } from './base-adapter.js';
import { ClaudeCodeAdapter } from './claude-code.js';
import { CodexAdapter } from './codex.js';
import { GeminiAdapter } from './gemini.js';
import { GrokAdapter } from './grok.js';
import { MuseCodeAdapter } from './muse-code.js';
import { MuseAdapter } from './muse.js';
import { OllamaAdapter } from './ollama.js';
import { OpenRouterAdapter } from './openrouter.js';
import type { CliProviderName } from './types.js';
import { ZaiAdapter } from './zai.js';

export class CliAdapterRegistry {
  private readonly adapters = new Map<CliProviderName, BaseCliAdapter>();

  constructor() {
    this.register(new ClaudeCodeAdapter());
    this.register(new CodexAdapter());
    this.register(new GeminiAdapter());
    this.register(new AmpAdapter());
    this.register(new ZaiAdapter());
    this.register(new AntigravityAdapter());
    this.register(new OllamaAdapter());
    this.register(new MuseAdapter());
    this.register(new MuseCodeAdapter());
    this.register(new GrokAdapter());
    this.register(new OpenRouterAdapter());
  }

  private register(adapter: BaseCliAdapter): void {
    this.adapters.set(adapter.providerName, adapter);
  }

  get(providerName: CliProviderName): BaseCliAdapter {
    const adapter = this.adapters.get(providerName);
    if (!adapter) {
      throw new Error(`Unknown CLI provider: ${providerName}`);
    }
    return adapter;
  }

  has(providerName: CliProviderName): boolean {
    return this.adapters.has(providerName);
  }

  list(): BaseCliAdapter[] {
    return Array.from(this.adapters.values());
  }

  names(): CliProviderName[] {
    return Array.from(this.adapters.keys());
  }
}

export const cliAdapterRegistry = new CliAdapterRegistry();

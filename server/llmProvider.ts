export type AIProviderType = 'openrouter' | 'tt_llm';

export interface TTLLMConfig {
  endpointUrl: string;
  modelName: string;
  apiKey: string;
  authHeaderName?: string;
  authScheme?: string;
  temperature?: number;
  maxTokens?: number;
  timeoutMs?: number;
  supportsVision?: boolean;
  fallbackToDefault?: boolean;
  extraHeadersJson?: string;
}

export interface LLMProviderSettings {
  provider: AIProviderType;
  ttLlm: TTLLMConfig;
}

export function getServerTTLLMDefaults(): TTLLMConfig {
  return {
    endpointUrl: (process.env.TT_LLM_ENDPOINT || '').trim(),
    modelName: (process.env.TT_LLM_MODEL || '').trim(),
    apiKey: (process.env.TT_LLM_API_KEY || '').trim(),
    authHeaderName: (process.env.TT_LLM_AUTH_HEADER || 'Authorization').trim(),
    authScheme:
      process.env.TT_LLM_AUTH_SCHEME !== undefined
        ? process.env.TT_LLM_AUTH_SCHEME.trim()
        : 'Bearer',
    temperature: 0.2,
    maxTokens: 3000,
    timeoutMs: 30000,
    supportsVision: false,
    fallbackToDefault: false,
    extraHeadersJson: '',
  };
}

export function resolveTTLLMConfig(clientConfig?: Partial<TTLLMConfig>): TTLLMConfig {
  const defaults = getServerTTLLMDefaults();
  const c = clientConfig || {};

  const tempRaw = Number(c.temperature);
  const maxTokRaw = Number(c.maxTokens);
  const timeoutRaw = Number(c.timeoutMs);

  return {
    endpointUrl: String(c.endpointUrl || '').trim() || defaults.endpointUrl,
    modelName: String(c.modelName || '').trim() || defaults.modelName,
    apiKey: String(c.apiKey || '').trim() || defaults.apiKey,
    authHeaderName: String(c.authHeaderName || '').trim() || defaults.authHeaderName || 'Authorization',
    authScheme:
      c.authScheme !== undefined
        ? String(c.authScheme).trim()
        : defaults.authScheme ?? 'Bearer',
    temperature: Number.isFinite(tempRaw) ? Math.min(Math.max(tempRaw, 0), 1.5) : 0.2,
    maxTokens: Number.isFinite(maxTokRaw) && maxTokRaw >= 64 ? Math.min(Math.round(maxTokRaw), 32000) : 3000,
    timeoutMs: Number.isFinite(timeoutRaw) && timeoutRaw >= 3000 ? Math.min(Math.round(timeoutRaw), 120000) : 30000,
    supportsVision: Boolean(c.supportsVision),
    fallbackToDefault: Boolean(c.fallbackToDefault),
    extraHeadersJson: String(c.extraHeadersJson || '').trim(),
  };
}

export function normalizeChatCompletionsEndpoint(rawUrl: string): string {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) return '';

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Geçersiz Kurumsal LLM Endpoint URL formatı: "${trimmed}". Örn: https://llm.sirket.com.tr/v1/chat/completions`);
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Kurumsal LLM Endpoint URL yalnızca http:// veya https:// protokolünü destekler.');
  }

  const lowerPath = parsed.pathname.toLowerCase();
  // Keep explicit OpenAI, Azure OpenAI (?api-version), Ollama (/api/chat), or vLLM completion paths intact
  if (
    lowerPath.includes('/chat/completions') ||
    lowerPath.endsWith('/completions') ||
    lowerPath.includes('/api/chat') ||
    lowerPath.includes('/api/generate') ||
    parsed.searchParams.has('api-version')
  ) {
    return parsed.toString();
  }

  const cleanPath = parsed.pathname.replace(/\/+$/, '');
  if (cleanPath.endsWith('/v1') || cleanPath.endsWith('/openai')) {
    parsed.pathname = `${cleanPath}/chat/completions`;
  } else {
    parsed.pathname = `${cleanPath}/v1/chat/completions`;
  }
  return parsed.toString();
}

export function isTTLLMActive(llmSettings?: Partial<LLMProviderSettings>): boolean {
  return llmSettings?.provider === 'tt_llm';
}

function stripThinkingBlocks(text: string): string {
  // Some reasoning LLMs emit <think>...</think> before JSON
  return text.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
}

export async function callTTLLM({
  systemPrompt,
  userPrompt,
  temperature,
  ttLlmConfig,
  imageBase64,
  imageMimeType,
  maxTokensOverride,
  forceJson = true,
}: {
  systemPrompt: string;
  userPrompt: string;
  temperature?: number;
  ttLlmConfig?: Partial<TTLLMConfig>;
  imageBase64?: string;
  imageMimeType?: string;
  maxTokensOverride?: number;
  forceJson?: boolean;
}): Promise<{ text: string; modelUsed: string; endpointUsed: string }> {
  const resolved = resolveTTLLMConfig(ttLlmConfig);

  if (!resolved.endpointUrl) {
    throw new Error('Kurumsal LLM Endpoint URL girilmemiş. Lütfen Ayarlar > AI / LLM Modeli sekmesinden Endpoint adresini tanımlayın.');
  }
  if (!resolved.modelName) {
    throw new Error('Kurumsal LLM Model Adı girilmemiş. Lütfen Ayarlar > AI / LLM Modeli sekmesinden model adını tanımlayın.');
  }

  const endpointUsed = normalizeChatCompletionsEndpoint(resolved.endpointUrl);
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };

  if (resolved.apiKey) {
    const headerName = resolved.authHeaderName || 'Authorization';
    const scheme = resolved.authScheme || '';
    headers[headerName] = scheme ? `${scheme} ${resolved.apiKey}` : resolved.apiKey;
  }

  if (resolved.extraHeadersJson) {
    try {
      const parsedExtra = JSON.parse(resolved.extraHeadersJson);
      if (parsedExtra && typeof parsedExtra === 'object' && !Array.isArray(parsedExtra)) {
        for (const [k, v] of Object.entries(parsedExtra)) {
          if (k && v !== undefined && v !== null) {
            headers[String(k).trim()] = String(v);
          }
        }
      }
    } catch {
      throw new Error('Kurumsal LLM Ek HTTP Başlıkları (Extra Headers) geçerli bir JSON nesnesi olmalıdır.');
    }
  }

  const jsonRuleSuffix = forceJson
    ? '\n\nÖNEMLİ KURAL: Yanıtınız YALNIZCA geçerli bir JSON içermelidir. Markdown kod blokları (```json veya ```), açıklama metni, selamlama veya kapanış cümlesi EKLEMEYİN.'
    : '';

  const userContent: any =
    imageBase64 && imageMimeType && resolved.supportsVision
      ? [
          { type: 'text', text: userPrompt },
          {
            type: 'image_url',
            image_url: {
              url: imageBase64.startsWith('data:')
                ? imageBase64
                : `data:${imageMimeType};base64,${imageBase64}`,
            },
          },
        ]
      : userPrompt;

  const effectiveTemp =
    typeof temperature === 'number' && Number.isFinite(temperature)
      ? temperature
      : resolved.temperature ?? 0.2;

  const effectiveMaxTokens = maxTokensOverride ?? resolved.maxTokens ?? 3000;
  const timeoutMs = resolved.timeoutMs ?? 30000;

  const bodyPayload: Record<string, any> = {
    model: resolved.modelName,
    messages: [
      {
        role: 'system',
        content: `${systemPrompt}${jsonRuleSuffix}`,
      },
      {
        role: 'user',
        content: userContent,
      },
    ],
    temperature: effectiveTemp,
    max_tokens: effectiveMaxTokens,
    stream: false,
  };

  console.log(`[Kurumsal LLM API] Invoking model '${resolved.modelName}' at '${endpointUsed}'...`);

  let response: Response;
  try {
    response = await fetch(endpointUsed, {
      method: 'POST',
      headers,
      body: JSON.stringify(bodyPayload),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err: any) {
    const code = err?.cause?.code || err?.code || '';
    const msg = String(err?.message || err);
    if (err?.name === 'TimeoutError' || err?.name === 'AbortError' || msg.toLowerCase().includes('timeout')) {
      throw new Error(
        `Kurumsal LLM isteği zaman aşımına uğradı (${Math.round(timeoutMs / 1000)} sn). Endpoint yanıt süresini veya ağ erişimini kontrol edin.`
      );
    }
    if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') {
      throw new Error(
        `Kurumsal LLM sunucu adresi çözülemedi (${endpointUsed}). Eğer bu kurum içi (VPN/Intranet) bir adres ise uygulamanın şirket ağı içinde çalıştırılması gerekir.`
      );
    }
    if (code === 'ECONNREFUSED' || code === 'ECONNRESET') {
      throw new Error(`Kurumsal LLM sunucusuna bağlantı reddedildi (${endpointUsed}). Servisin ayakta olduğundan ve portun erişilebilir olduğundan emin olun.`);
    }
    throw new Error(`Kurumsal LLM bağlantı hatası (${endpointUsed}): ${msg}`);
  }

  if (!response.ok) {
    const rawErr = await response.text().catch(() => '');
    let parsedErr = rawErr;
    try {
      const parsed = JSON.parse(rawErr);
      parsedErr = parsed.error?.message || parsed.message || parsed.detail || rawErr;
    } catch {}

    if (response.status === 401 || response.status === 403) {
      throw new Error(`Kurumsal LLM kimlik doğrulama hatası (HTTP ${response.status}): API Key veya Auth Header bilgisini kontrol edin. ${parsedErr}`.trim());
    }
    if (response.status === 404) {
      throw new Error(`Kurumsal LLM endpoint veya model bulunamadı (HTTP 404): "${endpointUsed}" / "${resolved.modelName}". ${parsedErr}`.trim());
    }
    throw new Error(`Kurumsal LLM HTTP ${response.status} hatası: ${String(parsedErr || response.statusText).slice(0, 300)}`);
  }

  const data: any = await response.json().catch(async () => {
    const txt = await response.text().catch(() => '');
    throw new Error(`Kurumsal LLM geçerli JSON HTTP gövdesi döndürmedi: ${txt.slice(0, 200)}`);
  });

  const rawContent =
    data?.choices?.[0]?.message?.content ??
    data?.choices?.[0]?.text ??
    data?.message?.content ??
    data?.response ??
    data?.output_text ??
    '';

  const content = stripThinkingBlocks(String(rawContent || ''));
  if (!content) {
    throw new Error(`Kurumsal LLM ('${resolved.modelName}') boş yanıt döndürdü.`);
  }

  const actualModel = data?.model || resolved.modelName;
  console.log(`[Kurumsal LLM API] SUCCESS using model '${actualModel}'!`);
  return { text: content, modelUsed: actualModel, endpointUsed };
}

/**
 * SSE Streaming Response Parser
 * 
 * Purpose: Handle both OpenAI-compatible streaming (SSE) and plain JSON responses
 * Auto-detects response format based on Content-Type and first chunk analysis
 * 
 * Features:
 * - Automatic SSE streaming detection
 * - Backwards compatible with non-streaming JSON mode
 * - Real-time token usage tracking
 * - Comprehensive logging for debugging
 * 
 * Usage:
 * const { content, usage } = await parseLLMResponse(response);
 * // Or with streaming callback:
 * const { content, usage } = await parseLLMStream(stream(), {
 *   onToken: (token: string) => console.log(token),
 * });
 */

/** Interface untuk parsed LLM response data */
function completionText(value: unknown): string {
  if (typeof value === "string") return value;
  if (!Array.isArray(value)) return "";
  return value.map(part => {
    if (typeof part === "string") return part;
    if (part && (!part.type || part.type === "text" || part.type === "output_text")
      && typeof part.text === "string") return part.text;
    return "";
  }).join("");
}

export interface ParsedLLMResponse {
  content: string;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    total_tokens?: number;
    prompt_tokens_details?: { cached_tokens?: number };
    completion_tokens_details?: { reasoning_tokens?: number };
  };
  finishReason?: string;
  /** Length of separate reasoning/thinking stream content when reported by the provider. */
  reasoningLength?: number;
  mode: "streaming" | "json" | "unknown";
}

export class LLMStreamInterruptedError extends Error {
  constructor(
    readonly partialContent: string,
    readonly usage?: ParsedLLMResponse["usage"],
  ) {
    super("The provider response stream ended before completion.");
    this.name = "LLMStreamInterruptedError";
  }
}

/** Options untuk parsing response */
export interface ParseOptions {
  onToken?: (chunk: string) => void;           // Callback per token/stream chunk
  onActivity?: () => void;                     // Callback on any raw SSE chunk received (resets idle timers)
  onError?: (error: Error) => void;            // Error handler
  logDebug?: boolean;                          // Enable debug logging
  preferStreaming?: boolean;                   // Force streaming mode (default: auto-detect)
}

/** Helper untuk detect streaming response dari headers atau content */
const detectStreamingMode = async (response: Response, options: ParseOptions): Promise<"streaming" | "json"> => {
  const contentType = response.headers.get("content-type") ?? "";
  if (contentType.includes("application/json")) return "json";
  if (contentType.includes("text/event-stream") || contentType.includes("application/x-ndjson") || options.preferStreaming) return "streaming";
  // Sniff a clone so the parser still receives the first network chunk.
  const reader = response.clone().body?.getReader();
  if (!reader) return "json";
  let preview = "";
  const decoder = new TextDecoder();
  try {
    for (let count = 0; count < 16 && preview.trim().length < 6; count++) {
      const { value, done } = await reader.read();
      if (done) break;
      preview += decoder.decode(value, { stream: true });
    }
    return /^\s*(?:data:|event:|:)/.test(preview) ? "streaming" : "json";
  } finally {
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
};

async function parseStream(body: ReadableStream<Uint8Array>, options: ParseOptions): Promise<ParsedLLMResponse> {
  const decoder = new TextDecoder();
  const reader = body.getReader();
  let content = "", buffer = "", finished = false;
  let reasoningLength = 0;
  let finishReason: string | undefined;
  let usage: Partial<NonNullable<ParsedLLMResponse["usage"]>> = {};
  const consumeLine = (line: string) => {
    const trimmed = line.trim();
    if (trimmed === "[DONE]" || trimmed === "data: [DONE]") { finished = true; return; }
    const payload = trimmed.startsWith("data:") ? trimmed.slice(5).trim() : trimmed.startsWith("{") ? trimmed : "";
    if (!payload) return;
    let event: {
      choices?: {
        delta?: { content?: string; reasoning_content?: string; reasoning?: string };
        message?: { content?: string; reasoning_content?: string; reasoning?: string };
        finish_reason?: string | null;
      }[];
      usage?: typeof usage;
    };
    try { event = JSON.parse(payload); }
    catch { if (options.logDebug) console.warn("[SSE Parser] Skipped malformed SSE event"); return; }
    const choice = event.choices?.[0];
    const token = completionText(choice?.delta?.content ?? choice?.message?.content);
    if (token) { content += token; options.onToken?.(token); }
    const reasoningToken =
      choice?.delta?.reasoning_content ??
      choice?.delta?.reasoning ??
      choice?.message?.reasoning_content ??
      choice?.message?.reasoning;
    if (typeof reasoningToken === "string") reasoningLength += reasoningToken.length;
    if (typeof choice?.finish_reason === "string") finishReason = choice.finish_reason;
    if (event.usage) usage = event.usage;
  };
  try {
    while (!finished) {
      const { value, done } = await reader.read();
      if (done) {
        buffer += decoder.decode();
        if (buffer.trim()) consumeLine(buffer);
        break;
      }
      options.onActivity?.();
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) { consumeLine(line); if (finished) break; }
    }
    if (finished) await reader.cancel();
    return {
      content,
      ...(Object.keys(usage).length ? { usage } : {}),
      ...(finishReason ? { finishReason } : {}),
      ...(reasoningLength > 0 ? { reasoningLength } : {}),
      mode: "streaming",
    };
  } catch (error) {
    if (error instanceof Error && error.name === "AbortError") {
      options.onError?.(new Error("The provider response timed out."));
      throw error;
    }
    options.onError?.(new Error("The provider response stream was interrupted."));
    throw new LLMStreamInterruptedError(content, Object.keys(usage).length ? usage : undefined);
  } finally { reader.releaseLock(); }
}

/** Parse plain JSON response (non-streaming) */
async function parseJson(
  response: Response,
  options: ParseOptions
): Promise<ParsedLLMResponse> {
  if (options.logDebug) {
    console.log("[SSE Parser] Parsing as JSON mode...");
  }
  
  try {
    const json = await response.json();
    
    // Extract content from structure
    const choice = json.choices?.[0];
    let content = "";
    let reasoningLength = 0;
    
    if (choice) {
      // Try different fields depending on response format
      content = completionText(choice.content ?? choice.message?.content ?? choice.delta?.content);
      const reasoning =
        choice.message?.reasoning_content ??
        choice.message?.reasoning ??
        choice.delta?.reasoning_content ??
        choice.delta?.reasoning ??
        "";
      if (typeof reasoning === "string") reasoningLength = reasoning.length;
    }
    
    // Extract usage stats
    const usage: ParsedLLMResponse["usage"] = json.usage ?? undefined;
    const finishReason = typeof choice?.finish_reason === "string" ? choice.finish_reason : undefined;
    
    if (options.logDebug) {
      console.log(`[SSE Parser] JSON complete: ${content.length} chars, ${usage?.total_tokens?.toLocaleString() ?? "unreported"} tokens`);
    }
    
    return {
      content,
      usage: usage as ParsedLLMResponse['usage'],
      ...(finishReason ? { finishReason } : {}),
      ...(reasoningLength > 0 ? { reasoningLength } : {}),
      mode: "json"
    };
    
  } catch (error) {
    const errorMsg = error instanceof Error ? error.message : String(error);
    
    if (options.onError) {
      options.onError(new Error(`JSON parse error: ${errorMsg}`));
    } else {
      console.error("[SSE Parser] Failed to parse JSON:", error);
    }
    
    throw new Error(`Failed to parse JSON response: ${errorMsg}`);
  }
}

/**
 * Main parser function - auto-detects response type and parses accordingly
 * @param response Fetch Response object from LLM API call
 * @param options Optional configuration for parsing behavior
 * @returns Promise resolving to parsed content and metadata
 */
export async function parseLLMResponse(
  response: Response,
  options: ParseOptions = {}
): Promise<ParsedLLMResponse> {
  const defaultOptions: ParseOptions = {
    logDebug: false,
    onError: (err) => console.error(err),
    ...options
  };
  
  // Detect streaming mode automatically
  const mode = await detectStreamingMode(response, defaultOptions);
  
  try {
    if (mode === "streaming") {
      // Parse as SSE stream
      return await parseStream(response.body!, defaultOptions);
    } else {
      // Parse as JSON
      return await parseJson(response, defaultOptions);
    }
  } catch (error) {
    if (error instanceof LLMStreamInterruptedError || (error instanceof Error && error.name === "AbortError")) throw error;
    // Re-throw with context about which mode failed
    const modeMsg = mode === "streaming" ? "streaming" : "JSON";
    throw new Error(`Failed to parse response (${modeMsg} mode): ${error instanceof Error ? error.message : String(error)}`);
  }
}

/**
 * Convenience function to fetch and parse in one call
 * @param url Target URL
 * @param init Fetch options
 * @param parseOptions Additional parsing options
 */
export async function fetchAndParseLLM(
  url: string,
  init: RequestInit,
  parseOptions: ParseOptions = {}
): Promise<ParsedLLMResponse> {
  const { publicProviderFetch } = await import("./provider-network");
  const response = await publicProviderFetch(url, init);
  
  if (!response.ok) {
    const text = await response.text();
    throw new Error(`HTTP ${response.status}: ${text.slice(0, 200)}`);
  }
  
  return parseLLMResponse(response, parseOptions);
}

/**
 * Experimental: Parse streaming response line-by-line with progress callback
 * Useful for showing loading state during long generations
 * @deprecated Use parseLLMResponse instead - this function has compatibility issues
 */
export async function* streamLLMResponse(
  _response: Response,
  _options: ParseOptions & {
    onProgress?: (current: string, complete: () => void) => void;
  } = {}
): AsyncGenerator<string, ParsedLLMResponse, unknown> {
  void _options;
  throw new Error("streamLLMResponse is deprecated and not fully compatible yet");
}

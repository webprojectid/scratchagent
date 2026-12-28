import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { z } from "zod";
import { jsonrepair } from "jsonrepair";
import { NextResponse } from "next/server";
import * as technicalClaims from "../src/lib/technical-claims";
import * as review from "../src/lib/generation-review";
import * as jsonEnvelope from "../src/lib/generation-json";
import * as productSpec from "../src/lib/product-spec";
import * as taskSpec from "../src/lib/task-spec";
import * as patches from "../src/lib/generation-patch";
import * as outputContract from "../src/lib/generation-output";
import * as generationFallback from "../src/lib/generation-fallback";
import * as llmReasoning from "../src/lib/llm-reasoning";
import * as limits from "../src/lib/plan-limits";
import * as quality from "../src/lib/generation-quality";
import * as requirementsQuality from "../src/lib/requirements-quality";
import * as scopeQuality from "../src/lib/scope-quality";
import * as architectureQuality from "../src/lib/architecture-quality";
import * as qaLabels from "../src/lib/qa-labels";
import * as checkpoints from "../src/lib/generation-checkpoint";
import * as contracts from "../src/lib/generation-contract";
import { LLMStreamInterruptedError, parseLLMResponse } from "../src/lib/sse-parser";
import { renderProductSpec } from "../src/lib/product-document";
import { renderPrdMd } from "../src/lib/zip";
import {
  computeSmoothProgress,
  formatElapsedTime,
  resolveMonotonicStageIndex,
  resolveProgressWindow,
} from "../src/lib/generate-progress";
import type { GenerateResult } from "../src/lib/generate";
import type { Plan } from "../src/lib/types";

type RecordedRequest = {
  model: string;
  stage: string;
  body: {
    model: string;
    max_tokens?: number;
    reasoning_effort?: string;
    stream?: boolean;
    messages: { role: string; content: string }[];
  };
};

function stageOf(systemPrompt: string): string {
  if (systemPrompt.includes("cross-section correctness")) return "review";
  if (systemPrompt.includes("principal product manager")) return "discovery";
  if (systemPrompt.includes("senior product manager")) return "outline";
  if (systemPrompt.includes("product architect")) return "subfeatures";
  if (systemPrompt.includes("solution architect")) return "architecture";
  if (systemPrompt.includes("database architect")) return "database";
  if (systemPrompt.includes("technical lead")) return "tasks";
  return "requirements";
}

function loadGenerateWithHandler(
  handler: (req: RecordedRequest) => Response | Promise<Response>,
  models = ["deepseek-test"],
) {
  llmReasoning.clearReasoningCapabilityCache();
  const requests: RecordedRequest[] = [];
  const fixtureModule = {
    exports: {} as {
      generatePlanStructure: (
        brief: string,
        prefs: { mode: "auto" },
        answers: unknown,
        tier: string,
        handoff?: { language: "en" | "id" },
        runtime?: { preferNonStream?: boolean; fastFree?: boolean; startedAtMs?: number; skipReviewAfterMs?: number },
      ) => Promise<GenerateResult>;
    },
  };
  const output = ts.transpileModule(readFileSync("src/lib/generate.ts", "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const mocks: Record<string, unknown> = {
    "./technical-claims": technicalClaims,
    "./generation-review": review,
    "./generation-json": jsonEnvelope,
    "./product-spec": productSpec,
    "./task-spec": taskSpec,
    "./generation-patch": patches,
    "./generation-output": outputContract,
    "./generation-fallback": generationFallback,
    "./llm-reasoning": llmReasoning,
    "./generation-checkpoint": checkpoints,
    "./generation-contract": contracts,
    "./provider-network": {
      publicProviderFetch: async (_url: string, init: RequestInit) => {
        const body = JSON.parse(String(init.body)) as RecordedRequest["body"];
        const req: RecordedRequest = {
          model: body.model,
          stage: stageOf(body.messages[0]?.content ?? ""),
          body,
        };
        requests.push(req);
        return handler(req);
      },
    },
    "./account-preferences": {
      defaultHandoff: { language: "en" },
      legacyHandoff: { language: "en" },
      handoffInstructions: () => "",
    },
    zod: { z },
    jsonrepair: { jsonrepair },
    "./arch-fallback": {
      applyArchFallback: (_plan: unknown, architecture: string, databaseSchema: string) => ({
        architecture,
        databaseSchema,
        usedFallback: architecture && databaseSchema ? [] : ["missing"],
      }),
      extractMermaidLoose: () => null,
      hasMermaidDiagram: () => true,
      normalizeMermaidFences: (value: string) => value,
    },
    "./llm-config": {
      isExhaustedError: () => false,
      resolveLlmProviders: async () => [{ baseUrl: "https://provider.invalid/v1", apiKey: "synthetic", models }],
    },
    "./plan-limits": limits,
    "./generation-quality": quality,
    "./requirements-quality": requirementsQuality,
    "./scope-quality": scopeQuality,
    "./architecture-quality": architectureQuality,
    "./qa-labels": qaLabels,
    "./sse-parser": { LLMStreamInterruptedError, parseLLMResponse },
  };
  runInNewContext(output, {
    module: fixtureModule,
    exports: fixtureModule.exports,
    require: (name: string) => {
      if (!(name in mocks)) throw new Error(`Unexpected dependency: ${name}`);
      return mocks[name];
    },
    process: { env: {} },
    console: { log() {}, warn() {}, error() {} },
    Response,
    Error,
    AbortController,
    setTimeout,
    clearTimeout,
    Date,
    Math,
    crypto: { randomUUID },
  });
  return { requests, generate: fixtureModule.exports };
}

test("reasoning helpers provide generous headroom and detect unsupported parameters and starvation", () => {
  llmReasoning.clearReasoningCapabilityCache();
  assert.equal(llmReasoning.reasoningEffortForStage("architecture"), "low");
  assert.equal(llmReasoning.reasoningEffortForStage("architecture", true), "low");
  assert.equal(llmReasoning.stageMaxTokens("architecture", false), 8192);
  assert.equal(llmReasoning.stageMaxTokens("architecture", false, true), 16384);
  assert.equal(llmReasoning.stageMaxTokens("database", false, true), 24576);
  assert.equal(llmReasoning.stageMaxTokens("architecture", true), 12288);
  assert.equal(llmReasoning.stageMaxTokens("database", false), 12288);
  assert.equal(llmReasoning.stageMaxTokens("database", true), 16384);
  assert.equal(llmReasoning.stageMaxTokens("tasks", false), 16384);

  assert.equal(
    llmReasoning.isUnsupportedReasoningParamError(400, '{"error":"Unknown parameter: reasoning_effort"}'),
    true,
  );
  assert.equal(
    llmReasoning.isUnsupportedReasoningParamError(422, '{"detail":"extra_forbidden for reasoning_effort"}'),
    true,
  );
  assert.equal(llmReasoning.isUnsupportedReasoningParamError(500, "reasoning_effort"), false);
  assert.equal(llmReasoning.isUnsupportedReasoningParamError(400, "rate limit exceeded"), false);

  assert.equal(
    llmReasoning.isReasoningStarved({
      finishReason: "length",
      content: "",
      reasoningTokens: 8192,
      tokensOut: 8192,
    }),
    true,
  );
  assert.equal(
    llmReasoning.isReasoningStarved({
      finishReason: "length",
      content: "",
      reasoningLength: 4200,
    }),
    true,
  );
  assert.equal(
    llmReasoning.isReasoningStarved({
      finishReason: "stop",
      content: '{"ok":true}',
      reasoningTokens: 4000,
      tokensOut: 4500,
    }),
    false,
  );

  assert.equal(llmReasoning.supportsReasoningEffort("https://api.invalid/v1", "model-a"), true);
  llmReasoning.markReasoningEffortUnsupported("https://api.invalid/v1/", "MODEL-A");
  assert.equal(llmReasoning.supportsReasoningEffort("https://api.invalid/v1", "model-a"), false);
});

test("SSE and JSON parsers track reasoningLength without mixing reasoning prose into JSON content", async () => {
  const ssePayload = [
    'data: {"choices":[{"delta":{"reasoning_content":"Thinking about schema..."}}]}\n\n',
    'data: {"choices":[{"delta":{"content":"{\\"ok\\":true}"}}]}\n\n',
    'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n',
    "data: [DONE]\n\n",
  ].join("");
  const sseParsed = await parseLLMResponse(
    new Response(ssePayload, { headers: { "Content-Type": "text/event-stream" } }),
  );
  assert.equal(sseParsed.content, '{"ok":true}');
  assert.equal(sseParsed.reasoningLength, "Thinking about schema...".length);

  const jsonParsed = await parseLLMResponse(
    new Response(
      JSON.stringify({
        choices: [{ message: { content: '{"ok":true}', reasoning_content: "Brief thought" }, finish_reason: "stop" }],
      }),
      { headers: { "Content-Type": "application/json" } },
    ),
  );
  assert.equal(jsonParsed.content, '{"ok":true}');
  assert.equal(jsonParsed.reasoningLength, "Brief thought".length);
});

test("fast Free mode sends reasoning_effort, downgrades cleanly on HTTP 400, and produces real LLM requirements in 2 waves", async () => {
  let rejectedOnce = false;
  const { requests, generate } = loadGenerateWithHandler((req) => {
    if (!rejectedOnce && req.body.reasoning_effort) {
      rejectedOnce = true;
      return new Response(JSON.stringify({ error: "Unknown parameter: reasoning_effort" }), {
        status: 400,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (req.stage === "discovery") {
      return Response.json({
        choices: [
          {
            finish_reason: "stop",
            message: {
              content: JSON.stringify({
                title: "DeskBook",
                problem: "Coworking operators need conflict-free desk reservations and attendance tracking.",
                audiences: ["Desk member", "Space operator"],
                outcomes: ["Members reserve desks without double bookings", "Operators verify check-ins quickly"],
                requirements: [
                  { id: "R01", statement: "Members browse available desks by date and reserve a slot." },
                  { id: "R02", statement: "System blocks overlapping reservations for the same desk." },
                  { id: "R03", statement: "Operators check members in and view daily occupancy." },
                  { id: "R04", statement: "Members cancel upcoming reservations and free the desk." },
                ],
                decisions: [{ id: "D01", topic: "Cancellation cutoff", status: "open", value: "Confirm cutoff window before launch." }],
                entities: [
                  { name: "desks", fields: ["id", "label", "zone"] },
                  { name: "reservations", fields: ["id", "desk_id", "member_id", "slot_date", "status"] },
                ],
                assumptions: ["Email magic links are proposed for sign-in."],
                stack: ["Next.js", "PostgreSQL", "Vercel"],
              }),
            },
          },
        ],
      });
    }
    if (req.stage === "subfeatures") {
      return Response.json({
        choices: [
          {
            finish_reason: "stop",
            message: {
              content: JSON.stringify({
                title: "DeskBook",
                assumptions: ["Email magic links are proposed for sign-in."],
                stack: ["Next.js", "PostgreSQL", "Vercel"],
                features: [
                  {
                    requirement_ids: ["R01"],
                    title: "Desk Catalog & Availability",
                    icon: "📅",
                    description: "Members browse zones and filter open desks by date.",
                    tujuan: "Show accurate available desks per date.",
                    selesai_bila: ["Open desks render for selected date", "Occupied desks are marked unavailable"],
                    priority: "high",
                    sub_features: [
                      { requirement_ids: ["R01"], title: "Date availability filter", tujuan: "Filter open desks", selesai_bila: ["Filters by date", "Shows empty state when full"] },
                      { requirement_ids: ["R01"], title: "Zone layout listing", tujuan: "Browse desks by zone", selesai_bila: ["Groups desks by zone", "Shows desk amenities"] },
                      { requirement_ids: ["R01"], title: "Desk detail drawer", tujuan: "Inspect desk specs", selesai_bila: ["Displays equipment tags", "Shows next open date"] },
                    ],
                  },
                  {
                    requirement_ids: ["R02"],
                    title: "Atomic Desk Reservation",
                    icon: "🔒",
                    description: "Members reserve an open desk with server-enforced conflict prevention.",
                    tujuan: "Prevent double bookings atomically.",
                    selesai_bila: ["Valid booking returns confirmation code", "Concurrent duplicate returns conflict error"],
                    priority: "high",
                    sub_features: [
                      { requirement_ids: ["R02"], title: "Reservation submission", tujuan: "Create reservation", selesai_bila: ["Persists reservation row", "Returns booking ID"] },
                      { requirement_ids: ["R02"], title: "Overlap rejection", tujuan: "Block collisions", selesai_bila: ["Rejects active overlap", "Preserves original booking"] },
                      { requirement_ids: ["R02"], title: "Booking confirmation view", tujuan: "Show confirmed booking", selesai_bila: ["Shows date and desk code", "Allows calendar export"] },
                    ],
                  },
                  {
                    requirement_ids: ["R03"],
                    title: "Operator Check-In Console",
                    icon: "✅",
                    description: "Operators mark member arrivals and inspect live desk occupancy.",
                    tujuan: "Track actual attendance per day.",
                    selesai_bila: ["Check-in updates reservation state", "Daily occupancy count matches checked-in desks"],
                    priority: "medium",
                    sub_features: [
                      { requirement_ids: ["R03"], title: "Daily arrival roster", tujuan: "View today bookings", selesai_bila: ["Lists confirmed bookings", "Searches by member email"] },
                      { requirement_ids: ["R03"], title: "One-click check-in", tujuan: "Mark arrival", selesai_bila: ["Records check-in timestamp", "Rejects cancelled bookings"] },
                      { requirement_ids: ["R03"], title: "Occupancy summary", tujuan: "Monitor zone usage", selesai_bila: ["Counts occupied vs open desks", "Updates immediately on check-in"] },
                    ],
                  },
                  {
                    requirement_ids: ["R04"],
                    title: "Self-Service Cancellation",
                    icon: "↩️",
                    description: "Members cancel upcoming reservations so desks return to inventory.",
                    tujuan: "Release unused desks cleanly.",
                    selesai_bila: ["Cancelled desk becomes bookable again", "Non-owner cancellation is denied"],
                    priority: "medium",
                    sub_features: [
                      { requirement_ids: ["R04"], title: "Member booking history", tujuan: "View own bookings", selesai_bila: ["Shows upcoming and past rows", "Hides other members"] },
                      { requirement_ids: ["R04"], title: "Cancel reservation action", tujuan: "Cancel owned booking", selesai_bila: ["Marks reservation cancelled", "Reopens desk slot"] },
                    ],
                  },
                ],
              }),
            },
          },
        ],
      });
    }
    if (req.stage === "architecture") {
      return Response.json({
        choices: [
          {
            finish_reason: "stop",
            message: {
              content: JSON.stringify({
                paragraphs: [
                  "The browser client communicates with Next.js route handlers that verify the member or operator session before accessing PostgreSQL.",
                  "Reservation writes run inside a single PostgreSQL transaction protected by a unique active-slot constraint so overlapping bookings fail cleanly with HTTP 409.",
                ],
                mermaid: "flowchart TD\n  Browser --> API[Next.js API]\n  API --> DB[(PostgreSQL)]",
              }),
            },
          },
        ],
      });
    }
    if (req.stage === "database") {
      return Response.json({
        choices: [
          {
            finish_reason: "stop",
            message: {
              content: JSON.stringify({
                invariants: [
                  "UNIQUE (desk_id, slot_date) WHERE status IN ('confirmed', 'checked_in') prevents double bookings.",
                  "API handlers verify session ownership before cancelling a member reservation.",
                ],
                tables: [
                  { name: "desks", purpose: "Stores bookable desks and zone metadata.", fields: ["id uuid PK", "label text NOT NULL", "zone text NOT NULL"], constraints: ["UNIQUE(label)"], relationships: [], supporting: false, requirementIds: ["R01"], parentEntities: [] },
                  { name: "reservations", purpose: "Tracks member reservations and check-in state.", fields: ["id uuid PK", "desk_id uuid FK", "member_id uuid NOT NULL", "slot_date date NOT NULL", "status text NOT NULL"], constraints: ["UNIQUE(desk_id, slot_date) WHERE status IN ('confirmed','checked_in')"], relationships: ["reservations.desk_id -> desks.id"], supporting: false, requirementIds: ["R02", "R03", "R04"], parentEntities: [] },
                ],
                mermaid: "erDiagram\n  desks ||--o{ reservations : books",
              }),
            },
          },
        ],
      });
    }
    if (req.stage === "requirements") {
      return Response.json({
        choices: [
          {
            finish_reason: "stop",
            message: {
              content: JSON.stringify({
                user_flow: [
                  { title: "Reserve an open desk", requirementIds: ["R01", "R02"], steps: ["Member selects date and open desk", "API inserts confirmed reservation or returns 409 conflict"] },
                  { title: "Operator check-in & member cancel", requirementIds: ["R03", "R04"], steps: ["Operator checks in arriving member", "Member cancels upcoming slot to release desk"] },
                ],
                requirements: {
                  fungsional: [
                    "[R01] Members filter available desks by date and zone.",
                    "[R02] Server rejects overlapping active reservations for the same desk.",
                    "[R03] Operators record member check-ins from the daily roster.",
                    "[R04] Members cancel their own upcoming reservations.",
                    "[R02] Confirmed reservations display a stable booking reference.",
                    "[R03] Occupancy summary recalculates after check-in or cancellation.",
                  ],
                  non_fungsional: [
                    "Concurrent booking writes enforce uniqueness in PostgreSQL without partial records.",
                    "Role and ownership checks run server-side on every write handler.",
                    "Validation errors return specific field feedback without mutating stored rows.",
                    "Database timestamps store UTC values with workspace timezone display.",
                  ],
                },
                tech_stack: [
                  { name: "Next.js", desc: "Fullstack web UI and authenticated route handlers." },
                  { name: "PostgreSQL", desc: "Transactional storage with partial unique slot constraints." },
                ],
              }),
            },
          },
        ],
      });
    }
    throw new Error(`Unexpected stage: ${req.stage}`);
  });

  let checkpoint = checkpoints.emptyGenerationCheckpoint();
  let waves = 0;
  let result: { done: true; value: GenerateResult } | { done: false } = { done: false };
  for (let i = 0; i < 5; i++) {
    waves++;
    result = await checkpoints.runGenerationSlice(
      checkpoint,
      async (saved) => { checkpoint = structuredClone(saved); },
      () => generate.generatePlanStructure(
        "Build DeskBook, a coworking desk reservation and operator check-in web app.",
        { mode: "auto" },
        [],
        "free",
        { language: "en" },
        { preferNonStream: true, fastFree: true },
      ),
      { concurrency: 3 },
    );
    if (result.done) break;
  }

  assert.equal(result.done, true);
  assert.equal(waves, 2, "Fast Free PRD completes in exactly 2 checkpoint waves");
  if (!result.done) return;
  assert.equal(result.value.title, "DeskBook");
  assert.equal(result.value.features.length, 4);
  assert.equal(result.value.warnings.length, 0);
  assert.match(result.value.productSpec?.problem ?? "", /conflict-free desk reservations/i);
  assert.equal(result.value.userFlow.length, 2);
  assert.equal(result.value.requirements.fungsional.length, 6);
  assert.equal(result.value.techStack.length, 2);
  type ReasoningBody = RecordedRequest["body"] & { enable_thinking?: boolean };
  // Wave 1 fires discovery + subfeatures concurrently before the first HTTP 400 returns;
  // the immediate retry (requests[2]) and all Wave 2 requests omit reasoning params from cache.
  assert.equal(requests[0].body.reasoning_effort, "low");
  assert.equal((requests[0].body as ReasoningBody).enable_thinking, false);
  assert.ok(requests.slice(2).every((r) => r.body.reasoning_effort === undefined && (r.body as ReasoningBody).enable_thinking === undefined));
  // English brief must not include the Indonesian KBBI translation ban block.
  assert.doesNotMatch(requests[2].body.messages[1].content, /JANGAN "pratinjau"/);
});

test("reasoning starvation on finish_reason=length retries with bumped max_tokens and compact prompt without patch bloat", async () => {
  let archCalls = 0;
  const { requests, generate } = loadGenerateWithHandler((req) => {
    if (req.stage === "discovery") {
      return Response.json({
        choices: [{
          finish_reason: "stop",
          message: {
            content: JSON.stringify({
              title: "QuickNotes",
              problem: "Users need fast personal markdown notes.",
              audiences: ["Note author"],
              outcomes: ["Authors save notes reliably"],
              requirements: [{ id: "R01", statement: "Save personal notes" }, { id: "R02", statement: "Edit personal notes" }],
              decisions: [],
              entities: [{ name: "notes", fields: ["id", "user_id"] }],
              assumptions: [],
              stack: ["Next.js", "PostgreSQL"],
            }),
          },
        }],
      });
    }
    if (req.stage === "subfeatures") {
      return Response.json({
        choices: [
          {
            finish_reason: "stop",
            message: {
              content: JSON.stringify({
                title: "QuickNotes",
                assumptions: [],
                stack: ["Next.js", "PostgreSQL"],
                features: Array.from({ length: 4 }, (_, i) => ({
                  requirement_ids: [`R0${i + 1}`],
                  title: `Workflow ${i + 1}`,
                  icon: "📝",
                  description: `Handle workflow ${i + 1}`,
                  tujuan: `Complete workflow ${i + 1}`,
                  selesai_bila: ["Saves record", "Rejects invalid input"],
                  priority: "high",
                  sub_features: [
                    { requirement_ids: [`R0${i + 1}`], title: `Cap ${i + 1}A`, tujuan: "Goal A", selesai_bila: ["Done A", "Err A"] },
                    { requirement_ids: [`R0${i + 1}`], title: `Cap ${i + 1}B`, tujuan: "Goal B", selesai_bila: ["Done B", "Err B"] },
                    { requirement_ids: [`R0${i + 1}`], title: `Cap ${i + 1}C`, tujuan: "Goal C", selesai_bila: ["Done C", "Err C"] },
                  ],
                })),
              }),
            },
          },
        ],
      });
    }
    if (req.stage === "architecture") {
      archCalls++;
      if (archCalls === 1) {
        // Simulate SSE stream burning 100% of max_tokens on reasoning_content with empty content
        const sseStarved = [
          'data: {"choices":[{"delta":{"reasoning_content":"long thinking..."}}]}\n\n',
          'data: {"choices":[{"delta":{},"finish_reason":"length"}],"usage":{"prompt_tokens":1200,"completion_tokens":8192,"completion_tokens_details":{"reasoning_tokens":8192}}}\n\n',
          "data: [DONE]\n\n",
        ].join("");
        return new Response(sseStarved, { headers: { "Content-Type": "text/event-stream" } });
      }
      return Response.json({
        choices: [
          {
            finish_reason: "stop",
            message: {
              content: JSON.stringify({
                paragraphs: ["Browser UI calls authenticated Next.js API routes.", "PostgreSQL persists owned notes safely."],
                mermaid: "flowchart TD\n  UI --> API --> DB[(Postgres)]",
              }),
            },
          },
        ],
      });
    }
    if (req.stage === "database") {
      return Response.json({
        choices: [
          {
            finish_reason: "stop",
            message: {
              content: JSON.stringify({
                invariants: ["Notes belong to an authenticated user."],
                tables: [
                  { name: "users", purpose: "Accounts", fields: ["id uuid PK"], constraints: [], relationships: [], supporting: false, requirementIds: ["R01"], parentEntities: [] },
                  { name: "notes", purpose: "Owned notes", fields: ["id uuid PK", "user_id uuid FK"], constraints: [], relationships: ["notes.user_id -> users.id"], supporting: false, requirementIds: ["R01"], parentEntities: [] },
                ],
                mermaid: "erDiagram\n  users ||--o{ notes : owns",
              }),
            },
          },
        ],
      });
    }
    return Response.json({
      choices: [
        {
          finish_reason: "stop",
          message: {
            content: JSON.stringify({
              user_flow: [{ title: "Create note", requirementIds: ["R01"], steps: ["User submits note", "Server persists note"] }],
              requirements: { fungsional: ["[R01] Create note", "[R02] Edit note"], non_fungsional: ["Owner-only access"] },
              tech_stack: [{ name: "Next.js", desc: "Web app" }],
            }),
          },
        },
      ],
    });
  });

  const plan = await generate.generatePlanStructure(
    "Build QuickNotes for personal markdown notes.",
    { mode: "auto" },
    [],
    "free",
    { language: "en" },
    { fastFree: true },
  );
  const archReqs = requests.filter((r) => r.stage === "architecture");
  assert.equal(archReqs.length, 2);
  assert.equal(archReqs[0].body.max_tokens, 8192);
  assert.equal(archReqs[1].body.max_tokens, 12288, "Truncation retry bumps max_tokens headroom");
  assert.match(archReqs[1].body.messages[1].content, /output limit before completing JSON/i);
  assert.doesNotMatch(archReqs[1].body.messages[1].content, /<rejected-draft>/);
  assert.doesNotMatch(archReqs[1].body.messages[1].content, /use a small patch/i);
  assert.ok(plan.usage.requests?.some((r) => r.validationIssues?.some((i) => /Reasoning tokens consumed/i.test(i))));
});

for (const [tier, workers] of [["free", 3], ["pro", 4]] as const) {
test(`generate-all bounds concurrent task calls for ${tier} while preserving phase order`, async () => {
  const plan = {
    id: "fixture-conc", tier,
    userId: "owner",
    status: "generating",
    features: Array.from({ length: 6 }, () => ({ subFeatures: [{ tasks: [] as unknown[] }] })),
  };
  let inFlight = 0;
  let peakInFlight = 0;
  const startedOrder: number[] = [];
  let background: (() => Promise<void>) | undefined;
  const mocks: Record<string, unknown> = {
    "@/lib/write-origin": { writeOriginGate: () => null },
    "@/lib/generation-lease": { claimGeneration: async () => "lease", ownsGeneration: async () => true, releaseGeneration: async () => {} },
    "@/lib/generated-plan": { finalizeGeneratedPlan: async () => { plan.status = "ready"; } },
    "next/server": { NextResponse, after: (work: typeof background) => { background = work; } },
    "@/lib/api-auth": { getRequestUser: async () => ({ userId: "owner", via: "session" }), accessPlan: async () => ({ plan: structuredClone(plan) }) },
    "@/lib/storage": { getPlan: async () => structuredClone(plan) },
  };
  const fixtureModule = { exports: {} as { POST: (request: Request, context: unknown) => Promise<Response> } };
  const source = ts.transpileModule(readFileSync("src/app/api/plans/[planId]/generate-all/route.ts", "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  runInNewContext(source, {
    module: fixtureModule,
    exports: fixtureModule.exports,
    require: (name: string) => { if (!(name in mocks)) throw new Error(name); return mocks[name]; },
    URL,
    AbortSignal,
    Date,
    Math,
    console,
    fetch: async (_url: string, init: RequestInit) => {
      const idx = JSON.parse(String(init.body)).featureIndex as number;
      startedOrder.push(idx);
      inFlight++;
      peakInFlight = Math.max(peakInFlight, inFlight);
      await new Promise((r) => setTimeout(r, 15));
      inFlight--;
      plan.features[idx].subFeatures[0].tasks.push({ ref: `T${idx}` });
      return Response.json({ ok: true });
    },
  });
  await fixtureModule.exports.POST(
    new Request("https://example.test/api/plans/fixture-conc/generate-all", { method: "POST" }),
    { params: Promise.resolve({ planId: "fixture-conc" }) },
  );
  assert.ok(background);
  await background();
  assert.deepEqual(startedOrder, [0, 1, 2, 3, 4, 5]);
  assert.equal(peakInFlight, workers, "Task workers match the tier limit");
  assert.equal(plan.status, "ready", "generate-all finalizes plan automatically once all phases receive tasks");
});

}

test("Pro packs sub-features into focused batches before architecture grounding and skips optional review when structure time budget is exceeded", async () => {
  const proCount = limits.structureLimits("pro").features[0];
  const proSubMin = limits.structureLimits("pro").subFeatures[0];
  const proFeatures = Array.from({ length: proCount }, (_, i) => ({
    requirement_ids: [`R${String(i + 1).padStart(2, "0")}`],
    title: `Kelola ruang kerja ${i + 1}`,
    icon: "⚡",
    description: `Pengguna dapat mengelola bagian ${i + 1} dan melihat perubahan data yang tersimpan.`,
    tujuan: `Pastikan proses bagian ${i + 1} selesai dengan hasil yang bisa diperiksa pengguna.`,
    selesai_bila: [
      `Pengguna dapat menyimpan perubahan pada bagian ${i + 1} dan melihat hasil terbaru.`,
      `Masukan tidak sah pada bagian ${i + 1} menampilkan alasan tanpa menyimpan data.`,
    ],
    priority: "high",
  }));
  const archText =
    "Pemilik akun membuka ruang kerja dan mengirim perubahan ke API bersama identitas ruang kerja.\n\nAPI memeriksa sesi dan pemilik sebelum menulis transaksi ke database.\n\n```mermaid\nflowchart TD\n  A[Pemilik] --> B[API]\n  B --> C[(Database)]\n```";
  const dbText =
    "Tabel accounts menyimpan id UUID PRIMARY KEY dan email TEXT UNIQUE. Tabel workspaces menyimpan id UUID PRIMARY KEY dan owner_id UUID REFERENCES accounts(id). Tabel workspace_sections menyimpan id UUID PRIMARY KEY, workspace_id UUID REFERENCES workspaces(id), dan version INTEGER NOT NULL. UPDATE memeriksa id serta version agar perubahan bersamaan ditolak dengan aman.";
  const { requests, generate } = loadGenerateWithHandler((req) => {
    if (req.stage === "discovery") {
      return Response.json({
        choices: [{
          finish_reason: "stop",
          message: {
            content: JSON.stringify({
              problem: "Pengguna membutuhkan ruang kerja tersimpan",
              audiences: ["Pemilik akun"],
              outcomes: ["Perubahan dapat dibuka kembali"],
              requirements: proFeatures.map((f) => ({
                id: f.requirement_ids[0],
                statement: f.description,
                sourceQuote: "Kelola akun",
                priority: "must",
                verification: ["success", "failure"],
                dependsOn: [],
              })),
              decisions: [],
              entities: ["accounts", "workspaces", "workspace_sections"].map((name) => ({ name, fields: ["id"] })),
              states: [],
              outOfScope: [],
              metrics: [{ name: "Keberhasilan simpan", definition: "Rasio simpan berhasil", measurement: "Event simpan", target: "Konfirmasi target" }],
              risks: [{ risk: "Perubahan bersamaan", mitigation: "Periksa versi sebelum simpan", owner: "Backend lead" }],
              rollout: { stages: ["Pilot"], releaseChecks: ["Uji versi"], rollback: ["Batasi tulis baru"] },
            }),
          },
        }],
      });
    }
    if (req.stage === "outline") {
      return Response.json({
        choices: [{
          finish_reason: "stop",
          message: { content: JSON.stringify({ title: "RuangKerja", assumptions: [], stack: ["Next.js", "PostgreSQL"], features: proFeatures }) },
        }],
      });
    }
    if (req.stage === "subfeatures") {
      const match = req.body.messages[1].content.match(/Generate sub-features ONLY for these phases: (\[[\s\S]*?\])\. Keep each feature title/);
      assert.ok(match);
      const batch = JSON.parse(match[1]) as { title: string; subfeatureRange: [number, number] }[];
      return Response.json({
        choices: [{
          finish_reason: "stop",
          message: {
            content: JSON.stringify({
              features: batch.map((feat) => ({
                title: feat.title,
                sub_features: Array.from({ length: feat.subfeatureRange[0] }, (_, idx) => ({
                  title: `${feat.title} langkah ${idx + 1}`,
                  requirement_ids: proFeatures.find((f) => f.title === feat.title)!.requirement_ids,
                  tujuan: `Pastikan langkah ${idx + 1} pada ${feat.title} menyimpan hasil dengan benar.`,
                  selesai_bila: [
                    `Pengguna dapat menyimpan langkah ${idx + 1} dan melihat hasil terbaru.`,
                    `Masukan salah pada langkah ${idx + 1} tidak mengubah data tersimpan.`,
                  ],
                })),
              })),
            }),
          },
        }],
      });
    }
    if (req.stage === "architecture") {
      return Response.json({
        choices: [{
          finish_reason: "stop",
          message: {
            content: JSON.stringify({
              paragraphs: archText.replace(/```mermaid[\s\S]*?```/, "").trim().split(/\n\n/),
              mermaid: "flowchart TD\n  A[Pemilik] --> B[API]\n  B --> C[(Database)]",
            }),
          },
        }],
      });
    }
    if (req.stage === "database") {
      return Response.json({
        choices: [{
          finish_reason: "stop",
          message: {
            content: JSON.stringify({
              invariants: ["UNIQUE workspace_id title mencegah duplikasi", "Version check menolak tulis basi", "Foreign key menjaga kepemilikan"],
              tables: ["accounts", "workspaces", "workspace_sections"].map((name) => ({
                name,
                purpose: dbText,
                fields: ["id UUID PRIMARY KEY"],
                constraints: [],
                relationships: [],
              })),
              mermaid: "erDiagram\n  accounts ||--o{ workspaces : owns\n  workspaces ||--o{ workspace_sections : contains",
            }),
          },
        }],
      });
    }
    if (req.stage === "requirements") {
      return Response.json({
        choices: [{
          finish_reason: "stop",
          message: {
            content: JSON.stringify({
              user_flow: [
                { requirementIds: proFeatures.map((f) => f.requirement_ids[0]), title: "Buat ruang kerja", steps: ["Pemilik mengisi nama ruang kerja", "Sistem menyimpan ruang kerja"] },
                { title: "Gagal simpan", steps: ["Pemilik mengirim nama tidak valid", "Sistem menolak dengan pesan jelas"] },
              ],
              requirements: {
                fungsional: proFeatures.map((f, i) => `[${f.requirement_ids[0]}] Pemilik akun dapat menyimpan perubahan bagian ${i + 1} dan membaca hasilnya.`),
                non_fungsional: Array.from({ length: 4 }, (_, i) => `Sistem mencatat penolakan perubahan bagian ${i + 1} pada audit log akun.`),
              },
              tech_stack: [{ name: "PostgreSQL", desc: "Menyimpan relasi akun dan ruang kerja." }],
            }),
          },
        }],
      });
    }
    throw new Error(`Optional review should have been skipped when budget exceeded, got: ${req.stage}`);
  });

  const plan = await generate.generatePlanStructure(
    `Kelola akun dan ruang kerja. ${"Kebutuhan rinci pengguna dan data tersimpan. ".repeat(40)}`,
    { mode: "auto" },
    [],
    "pro",
    { language: "id" },
    { preferNonStream: true, startedAtMs: Date.now() - 160_000, skipReviewAfterMs: 150_000 },
  );

  const subfeatureCalls = requests.filter((r) => r.stage === "subfeatures");
  assert.ok(subfeatureCalls.length <= 5, `Expected at most 5 focused Pro subfeature batches, got ${subfeatureCalls.length}`);
  const lastSubIdx = requests.map((r) => r.stage).lastIndexOf("subfeatures");
  const firstArchIdx = requests.findIndex((r) => r.stage === "architecture");
  assert.ok(firstArchIdx > lastSubIdx, "Pro grounds architecture/database/requirements sequentially after sub-features resolve");
  assert.equal(requests[firstArchIdx].body.max_tokens, 16384, "Pro deepReasoning gives architecture 16384 token headroom");
  assert.equal(requests.filter((r) => r.stage === "review").length, 0);
  assert.equal(plan.features.length, proCount);
  assert.equal(plan.features[0].subFeatures.length, proSubMin);
});

test("renderProductSpec and renderPrdMd surface domain entities, state lifecycles, and multi-phase numbering before tasks generate", () => {
  const samplePlan: Plan = {
    id: "plan-pro-ui",
    title: "CourtPulse",
    brief: "Build CourtPulse court reservation system.",
    createdAt: "2026-12-04T00:00:00.000Z",
    status: "ready",
    tier: "pro",
    generationSettings: {
      language: "en",
      agentTarget: "generic",
      exportFormat: "zip",
      detailLevel: "detailed",
      scopeMode: "mvp",
    },
    asumsi: ["UTC storage with venue local display."],
    stack: ["Next.js", "PostgreSQL"],
    architecture: "Layered Next.js route handlers.",
    databaseSchema: "PostgreSQL with exclusion constraints.",
    userFlow: [{ title: "Reserve court", requirementIds: ["R01"], steps: ["Pick slot", "Confirm booking"] }],
    requirements: {
      fungsional: ["[R01] Prevent overlapping court bookings"],
      nonFungsional: ["Server-side session verification"],
    },
    techStack: [{ name: "PostgreSQL", desc: "Transactional booking ledger" }],
    productSpec: {
      problem: "Players and venue staff need double-booking-free court reservations.",
      audiences: ["Player", "Venue owner"],
      outcomes: ["Zero double bookings"],
      requirements: [
        {
          id: "R01",
          statement: "Reject overlapping active reservations for the same court and time slot.",
          sourceQuote: "automatic double-booking prevention",
          priority: "must",
          verification: ["valid booking succeeds", "overlapping slot returns 409"],
          dependsOn: [],
        },
      ],
      decisions: [],
      entities: [
        { name: "courts", fields: ["id", "venue_id", "surface_type", "hourly_rate_cents"] },
        { name: "bookings", fields: ["id", "court_id", "player_id", "slot_range", "status"] },
      ],
      states: [
        { entity: "bookings", values: ["pending_payment", "confirmed", "checked_in", "cancelled"] },
      ],
      outOfScope: ["Native mobile app"],
      metrics: [{ name: "Conflict rate", definition: "Overlapping active bookings", measurement: "DB audit", target: "0" }],
      risks: [{ risk: "Race condition", mitigation: "DB unique slot index", owner: "Backend lead" }],
      rollout: { stages: ["Pilot venue"], releaseChecks: ["Concurrency test"], rollback: ["Disable online checkout"] },
    },
    features: [
      {
        id: "f1",
        slug: "phase-1",
        title: "Court Discovery",
        icon: "🎾",
        description: "Browse courts by date.",
        tujuan: "Show open slots.",
        selesaiBila: ["Open slots render"],
        subFeatures: [{ id: "sf1", title: "Slot grid", tujuan: "Render grid", selesaiBila: ["Shows slots"], tasks: [] }],
      },
      {
        id: "f2",
        slug: "phase-2",
        title: "Atomic Booking",
        icon: "🔒",
        description: "Lock selected slot.",
        tujuan: "Prevent collisions.",
        selesaiBila: ["Returns 409 on collision"],
        subFeatures: [{ id: "sf2", title: "Hold checkout", tujuan: "Create hold", selesaiBila: ["Saves hold"], tasks: [] }],
      },
    ],
  };

  const specMd = renderProductSpec(samplePlan);
  assert.match(specMd, /### Canonical domain entities/);
  assert.match(specMd, /\*\*courts\*\*: id, venue_id, surface_type, hourly_rate_cents/);
  assert.match(specMd, /### State lifecycles/);
  assert.match(specMd, /\*\*bookings\*\*: pending_payment -> confirmed -> checked_in -> cancelled/);

  const prdMd = renderPrdMd(samplePlan);
  assert.match(prdMd, /### Phase 1/);
  assert.match(prdMd, /### Phase 2/);
});

test("architecture Mermaid extraction and calendar-day phrasing avoid false-positive repair loops", () => {
  const adapted = outputContract.normalizeGenerationOutput("architecture", {
    paragraphs: [
      "Browser calls API.",
      "API writes to PostgreSQL.\n\n```mermaid\nflowchart TD\n  Browser --> API --> DB\n```",
      "",
      "   ",
    ],
  }) as { paragraphs: string[]; mermaid?: string };
  assert.equal(adapted.paragraphs.length, 2);
  assert.match(adapted.mermaid ?? "", /flowchart TD/);
  assert.doesNotMatch(adapted.paragraphs[1], /```mermaid/);

  assert.deepEqual(
    productSpec.validateContractText(
      [
        "A day with zero available court-hours returns an explicit not applicable result instead of a division error.",
        "A day with no bookings shows zero values with an explicit no activity message.",
        "Deleting an hours row that would leave future bookings outside operating hours returns 409.",
        "The server rejects duplicate court plus day_of_week rows, keeping one hour window per court per day.",
        "Hour and blackout resolution converts venue-local wall-clock times through the venue timezone using offset-aware conversions, so transitions that add or remove an hour do not duplicate slots.",
        "When both a court-level and a venue-level active hours row exist for a day, the result follows the configured precedence rule.",
        "A venue-local day that includes a daylight saving transition returns one day boundary pair and counts each booking once.",
        "Boundary times near a day change are judged against venue-local time rather than server UTC.",
        "A weekday marked is_closed is reported as closed with no available slots, distinct from a day with zero bookings.",
      ],
      "Build CourtPulse for court reservations.",
    ),
    [],
  );

  const normalizedDiscovery = outputContract.normalizeGenerationOutput("discovery", {
    problem: "Problem",
    audiences: ["A"],
    outcomes: ["O"],
    requirements: [{ id: "R01", statement: "S", sourceQuote: "S", priority: "must", verification: ["success"] }],
    decisions: [],
    entities: [{ name: "bookings", fields: Array.from({ length: 20 }, (_, i) => `f_${i}`) }],
    states: [],
    outOfScope: [],
    metrics: Array.from({ length: 7 }, (_, i) => ({ name: `m${i}`, definition: "d", measurement: "m", target: "t" })),
    risks: Array.from({ length: 10 }, (_, i) => ({ risk: `r${i}`, mitigation: "m", owner: "o" })),
    rollout: {
      stages: ["s1"],
      releaseChecks: Array.from({ length: 11 }, (_, i) => `check ${i}`),
      rollback: ["rb1"],
    },
  }) as { rollout: { releaseChecks: string[] }; metrics: unknown[]; risks: unknown[]; entities: { fields: string[] }[] };
  assert.equal(normalizedDiscovery.rollout.releaseChecks.length, 8);
  assert.equal(normalizedDiscovery.metrics.length, 5);
  assert.equal(normalizedDiscovery.risks.length, 8);
  assert.equal(normalizedDiscovery.entities[0].fields.length, 16);
});

test("generate progress window glides monotonically across Free and Pro waves without freezing or moving backward", () => {
  const freeWave1 = resolveProgressWindow({ activeStage: "discovery", completedSections: [], completedCount: 0, tier: "free" }, false);
  const p0 = computeSmoothProgress(6, freeWave1, 0);
  const p15 = computeSmoothProgress(p0, freeWave1, 15_000);
  const p45 = computeSmoothProgress(p15, freeWave1, 45_000);
  assert.ok(p15 > p0 && p45 > p15, `Expected smooth monotonic rise: ${p0} -> ${p15} -> ${p45}`);
  assert.ok(p45 <= freeWave1.ceiling, "Never overshoots active wave ceiling");

  // Transition into Wave 2 advances floor smoothly without ever dipping below previous progress
  const freeWave2 = resolveProgressWindow({ activeStage: "architecture", completedSections: ["discovery", "subfeatures"], completedCount: 2, tier: "free" }, false);
  const pWave2Start = computeSmoothProgress(p45, freeWave2, 0);
  assert.ok(pWave2Start >= p45, "Never moves backward on stage transition");

  // Pro tracks 4 waves distinctly and hits 100% on completion
  const proWave3 = resolveProgressWindow({ activeStage: "subfeatures", completedSections: ["discovery", "outline", "subfeatures"], completedCount: 3, tier: "pro" }, false);
  assert.ok(proWave3.floor >= 44 && proWave3.ceiling <= 70);
  const doneWindow = resolveProgressWindow({ activeStage: "database", completedSections: [], completedCount: 5, tier: "pro" }, true);
  assert.equal(computeSmoothProgress(88, doneWindow, 0), 100);

  // Stage index stays strictly monotonic with effectivePct (never rolls back from 4 -> 3)
  let stage = 0;
  for (const samplePct of [6, 18, 34, 42, 35, 58, 72, 88, 96]) {
    const next = resolveMonotonicStageIndex(stage, samplePct, 10, false);
    assert.ok(next >= stage, `Stage rolled back from ${stage} to ${next}`);
    stage = next;
  }
  assert.equal(resolveMonotonicStageIndex(3, 25, 10, false), 3, "Never moves backward from stage 4 (index 3) to stage 3 (index 2)");
  assert.equal(resolveMonotonicStageIndex(stage, 96, 10, true), 9);
  assert.equal(formatElapsedTime(65_000), "1:05");
});

test("alignFastPlanRequirements prevents duplicate cloned requirements and assigns accurate owning phases", () => {
  const discoveryReqs: productSpec.ProductSpec["requirements"] = [
    { id: "R01", statement: "Owner can create, edit, archive, and categorize menu products with integer prices.", sourceQuote: "menu", priority: "must", dependsOn: [], verification: ["success"] },
    { id: "R02", statement: "Cashier can create an order, add active products, change quantities, and view subtotal.", sourceQuote: "order", priority: "must", dependsOn: [], verification: ["success"] },
    { id: "R03", statement: "Cashier can record a completed payment for an order and transition order to paid.", sourceQuote: "payment", priority: "must", dependsOn: [], verification: ["success"] },
    { id: "R04", statement: "System generates a printable receipt with order reference, totals, and payment method.", sourceQuote: "receipt", priority: "must", dependsOn: [], verification: ["success"] },
    { id: "R05", statement: "Owner can filter paid orders by date range and view gross sales reports.", sourceQuote: "report", priority: "must", dependsOn: [], verification: ["success"] },
    { id: "R06", statement: "Track ingredient inventory stock and decrement recipe stock when an order is paid.", sourceQuote: "stock", priority: "could", dependsOn: [], verification: ["success"] },
  ];
  const parallelPhases = [
    {
      title: "Store Setup and Menu Catalog",
      description: "Configure store settings and manage menu product catalog.",
      tujuan: "Maintain active menu products.",
      requirement_ids: ["R01", "R02", "R03", "R04"],
      sub_features: [{ title: "Product CRUD", tujuan: "Create and edit products", requirement_ids: ["R01"] }],
    },
    {
      title: "Order Taking and Cart",
      description: "Cashiers add items to cart, change quantities, and inspect subtotal.",
      tujuan: "Build active cashier orders.",
      requirement_ids: ["R05", "R06"],
      sub_features: [{ title: "Cart quantities", tujuan: "Update order line quantities", requirement_ids: ["R05"] }],
    },
    {
      title: "Checkout, Payment, and Receipts",
      description: "Settle orders via payment methods and generate printable receipts.",
      tujuan: "Record payments and print receipts.",
      requirement_ids: ["R08", "R09", "R10", "R11"],
      sub_features: [
        { title: "Payment settlement", tujuan: "Record payment and mark order paid", requirement_ids: ["R09"] },
        { title: "Receipt printer", tujuan: "Generate printable receipt view", requirement_ids: ["R10"] },
      ],
    },
    {
      title: "Shift and Cash Drawer Control",
      description: "Cashiers open shifts with starting float and close shifts against counted cash.",
      tujuan: "Reconcile cashier drawers.",
      requirement_ids: ["R12", "R13", "R14"],
      sub_features: [{ title: "Shift open/close", tujuan: "Record starting float and closing count", requirement_ids: ["R12"] }],
    },
    {
      title: "Inventory and Recipe Depletion",
      description: "Track ingredient stock and deplete recipes when orders are paid.",
      tujuan: "Maintain accurate ingredient stock.",
      requirement_ids: ["R15", "R16", "R17"],
      sub_features: [{ title: "Ingredient stock ledger", tujuan: "Decrement ingredient inventory", requirement_ids: ["R15"] }],
    },
    {
      title: "Owner Reporting and Staff Administration",
      description: "Filter paid sales reports and manage staff accounts.",
      tujuan: "Give owners daily sales reports.",
      requirement_ids: ["R18", "R19"],
      sub_features: [{ title: "Sales summary report", tujuan: "Filter paid orders by date", requirement_ids: ["R18"] }],
    },
  ];

  const aligned = productSpec.alignFastPlanRequirements(discoveryReqs, parallelPhases, "Coffee shop cashier POS");
  // 6 discovery requirements + 1 unique uncovered shift requirement = 7 (zero duplicated R09..R19 clones!)
  assert.equal(aligned.length, 7);
  const uniqueStatements = new Set(aligned.map((r) => r.statement.toLowerCase()));
  assert.equal(uniqueStatements.size, aligned.length, "All requirement statements must be unique");
  // Accurate semantic owning phases
  assert.deepEqual(parallelPhases[0].requirement_ids, ["R01"]);
  assert.deepEqual(parallelPhases[1].requirement_ids, ["R02"]);
  assert.deepEqual(parallelPhases[2].requirement_ids, ["R03", "R04"]);
  assert.deepEqual(parallelPhases[3].requirement_ids, ["R07"]);
  assert.deepEqual(parallelPhases[4].requirement_ids, ["R06"]);
  assert.deepEqual(parallelPhases[5].requirement_ids, ["R05"]);
  // Sub-features inherit valid owning-phase IDs
  assert.deepEqual(parallelPhases[2].sub_features[0].requirement_ids, ["R03"]);
  assert.deepEqual(parallelPhases[2].sub_features[1].requirement_ids, ["R04"]);
});

for (const tier of ["free", "pro"] as const) {
  test(tier + " does not save template sections when the AI gateway is down", async () => {
    const { generate, requests } = loadGenerateWithHandler(() => new Response("Origin unavailable", { status: 530 }));
    const checkpoint = checkpoints.emptyGenerationCheckpoint();
    await assert.rejects(checkpoints.runGenerationSlice(checkpoint, async () => {}, () =>
      generate.generatePlanStructure("Plan a library reservation app", { mode: "auto" }, [], tier,
        { language: "en" }, { fastFree: tier === "free", startedAtMs: Date.now() }), { concurrency: 6 }),
      {name: "ProviderConfigurationError"});
    assert.equal(requests.length, tier === "free" ? 2 : 1);
    assert.equal(Object.keys(checkpoint.entries).length, 0);
  });
}
